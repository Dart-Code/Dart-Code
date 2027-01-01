import { commands, env, ExtensionContext, LanguageStatusItem, TabInputText, TextEditor, Uri, window, workspace } from "vscode";
import { DartCapabilities } from "../../../../../src/shared/capabilities/dart";
import { CommandSource, ExtensionRestartReason, restartReasonManual } from "../../../../../src/shared/constants";
import { DTD_AVAILABLE } from "../../../../../src/shared/constants.contexts";
import { DebuggerType } from "../../../../../src/shared/enums";
import { Device } from "../../../../../src/shared/flutter/daemon_interfaces";
import { DartSdks, IAmDisposable, Logger } from "../../../../../src/shared/interfaces";
import { ProcessExitCodes } from "../../../../../src/shared/processes";
import { DartToolingDaemon } from "../../../../../src/shared/services/tooling_daemon";
import { ActiveLocation, DtdError, DtdErrorCode, EditorDebugSession, EditorDevice, EventKind, Service, ServiceMethod, Stream, SuccessResult } from "../../../../../src/shared/services/tooling_daemon_services";
import { disposeAll, isValidAlphanumericIdentifier, nullToUndefined, PromiseCompleter } from "../../../../../src/shared/utils";
import { forceWindowsDriveLetterToUppercaseInUriString, uriComparisonString } from "../../../../../src/shared/utils/fs";
import { ANALYSIS_FILTERS } from "../../../../../src/shared/vscode/constants";
import { FlutterDeviceManager } from "../../../../../src/shared/vscode/device_manager";
import { DartDebugSessionInformation } from "../../../../../src/shared/vscode/interfaces";
import { getLanguageStatusItem } from "../../../../../src/shared/vscode/status_bar";
import { envUtils, getDartWorkspaceFolders } from "../../../../../src/shared/vscode/utils";
import { DebugCommands, debugSessionChanged, debugSessions, debugSessionStarted, debugSessionStopped } from "../commands/debug";
import { config } from "../config";
import { DevToolsLocation } from "../sdk/dev_tools/manager";
import { promptToReloadExtension } from "../utils";
import { getToolEnv } from "../utils/processes";

export class VsCodeDartToolingDaemon extends DartToolingDaemon {
	private readonly statusBarItem: Omit<LanguageStatusItem, "dispose"> | undefined;
	private readonly editorServices: EditorServices;
	private sendActiveLocationDebounceTimer: NodeJS.Timeout | undefined;
	public debugCommandsCompleter = new PromiseCompleter<DebugCommands>();

	constructor(
		context: Pick<ExtensionContext, "subscriptions">,
		logger: Logger,
		sdks: DartSdks,
		dartCapabilities: DartCapabilities,
		workingDirectory: string | undefined,
		deviceManager: FlutterDeviceManager | undefined,
		// Optional flag to skip global UI registration (command, status bar item,
		// context key, and reload prompts) for isolated test daemons.
		private readonly registerGlobalUi = true,
	) {
		const additionalArgs = config.toolingDaemonAdditionalArgs;
		super(
			logger,
			sdks,
			dartCapabilities,
			workingDirectory,
			additionalArgs,
			config.maxLogLineLength,
			getToolEnv,
			registerGlobalUi
				? (log, options) => promptToReloadExtension(log, {
					...options,
					additionalArgsSettings: additionalArgs?.length ? ["dart.toolingDaemonAdditionalArgs"] : undefined,
				})
				: () => Promise.resolve(),
		);
		context.subscriptions.push(this);

		this.editorServices = new EditorServices(this, deviceManager);
		this.disposables.push(this.editorServices);

		if (this.registerGlobalUi) {
			this.statusBarItem = getLanguageStatusItem("dart.toolingDaemon", ANALYSIS_FILTERS);
			this.setUpStatusBarAndCommand(this.statusBarItem);
		}

		// Subscribe to event + send current/initial folders.
		this.disposables.push(workspace.onDidChangeWorkspaceFolders(() => this.sendWorkspaceRootsToDaemon()));
		this.sendWorkspaceRootsToDaemon();

		// Handle sending the current active location.
		this.disposables.push(window.onDidChangeActiveTextEditor((e) => this.queueActiveLocationChange(e)));
		this.disposables.push(window.onDidChangeTextEditorSelection((e) => this.queueActiveLocationChange(e.textEditor)));
		this.disposables.push(workspace.onDidChangeTextDocument((e) => {
			// If the active document changed, this is implicitly a location change because
			// the document is different now.
			if (e.document === window.activeTextEditor?.document)
				this.queueActiveLocationChange(window.activeTextEditor);
		}));
		this.queueActiveLocationChange(window.activeTextEditor);

		// Register services that we support. Failures during shutdown (when the
		// connection is gone and pending requests are rejected) are expected and
		// shouldn't produce error logging.
		void this.connected.then((connectionInfo) => {
			if (connectionInfo && !this.isShuttingDown)
				return this.registerServices();
		}).catch((e) => {
			if (!this.isShuttingDown)
				logger.error(e);
		});
	}

	private setUpStatusBarAndCommand(statusBarItem: Omit<LanguageStatusItem, "dispose">) {
		const copyUriCommand = {
			command: "dart.copyDtdUri",
			title: "copy uri",
			tooltip: "Copies the DTD endpoint URI to the clipboard",
		};

		this.disposables.push(commands.registerCommand("dart.copyDtdUri", async () => {
			await env.clipboard.writeText((await this.dtdUri) ?? "<dtd not available>");

			statusBarItem.command = { ...copyUriCommand, title: "copied!" };
			setTimeout(() => statusBarItem.command = copyUriCommand, 1000);
		}));

		statusBarItem.name = "Dart Tooling Daemon";
		statusBarItem.text = "Dart Tooling Daemon Starting…";
		void this.connected.then((connectionInfo) => {
			if (connectionInfo && !this.isShuttingDown) {
				void commands.executeCommand("setContext", DTD_AVAILABLE, true);
				statusBarItem.text = "Dart Tooling Daemon";
				statusBarItem.command = copyUriCommand;
			}
		});
	}

	private async registerServices() {
		if (!this.hasOpenSocket || this.isShuttingDown)
			return;

		await Promise.all([
			this.editorServices.register(),
		]);
	}

	protected async handleOpen() {
		super.handleOpen();
		if (this.isShuttingDown)
			return;

		this.onServiceRegistered(async (event) => {
			const serviceMethod = event.service ? `${event.service}.${event.method}` : event.method;
			try {
				if (serviceMethod as ServiceMethod === ServiceMethod.registerVmService) {
					await this.setUpVmServiceRegistrations();
				}
			} catch (e) {
				this.logger.error(`Failed handling registration of ${serviceMethod} service method: ${String(e)}`);
			}
		});

		await this.tryCallMethod(ServiceMethod.streamListen, { streamId: "Service" });
	}

	public async setUpVmServiceRegistrations() {
		// Wait for debugCommands to be provided. This is almost certainly already available
		// before this code ever runs, but the sequence of setup in extension.ts means we don't
		// have a reference for it when this class is constructed.
		const debugCommands = await this.debugCommandsCompleter.promise;
		if (!this.hasOpenSocket || this.isShuttingDown)
			return;

		// Handle when VM Service URIs become available (this is not the same as a debug session starting
		// because we cannot register until we have the VM Service URI).
		this.disposables.push(debugCommands.onDebugSessionVmServiceAvailable(async (session) => {
			const vmServiceUri = session.vmServiceUri;
			if (vmServiceUri) {
				const name = session.session.name;
				await this.registerVmService({ vmServiceUri, name });
			}
		}));
		// Handle when a debug session stops. It's possible DTD has already handled the VM Service closing
		// but in the case of something like a detach, that might not happen.
		this.disposables.push(debugSessionStopped(async (session) => {
			const vmServiceUri = session?.vmServiceUri;
			if (vmServiceUri) {
				await this.unregisterVmService(vmServiceUri);
			}
		}));

		// Also handle existing debug sessions that may have started prior to the service registration happening.
		for (const session of debugSessions) {
			const vmServiceUri = session.vmServiceUri;
			if (vmServiceUri) {
				const name = session.session.name;
				await this.registerVmService({ vmServiceUri, name });
			}
		}
	}


	protected async registerVmService({ name, vmServiceUri }: { name: string, vmServiceUri: string }): Promise<void> {
		// `await this.connected` resolves to the initial connection object even
		// if the socket has since closed, so check the live connection instead.
		await this.connected;
		if (!this.hasOpenSocket || !this.connection || this.isShuttingDown)
			return;

		const secret = this.connection.dtdSecret;
		let exposedUri: string | undefined;
		try {
			exposedUri = await envUtils.exposeUrl(vmServiceUri, this.logger);
		} catch (e) {
			if (!this.isShuttingDown)
				this.logger.error(`Failed to expose VM Service URI ${vmServiceUri}: ${String(e)}`);
			return;
		}
		if (!this.hasOpenSocket || this.isShuttingDown)
			return;
		if (vmServiceUri === exposedUri)
			exposedUri = undefined;
		await this.tryCallMethod(ServiceMethod.registerVmService, {
			exposedUri,
			name,
			secret,
			uri: vmServiceUri,
		});
	}

	protected async unregisterVmService(vmServiceUri: string): Promise<void> {
		await this.connected;
		if (!this.hasOpenSocket || !this.connection || this.isShuttingDown)
			return;

		const secret = this.connection.dtdSecret;
		await this.tryCallMethod(ServiceMethod.unregisterVmService, {
			secret,
			uri: vmServiceUri,
		});
	}

	protected handleWebSocketClose() {
		// Once the WebSocket closes, this daemon instance never reconnects, so
		// tear down EditorServices immediately to avoid sending events on a dead socket.
		this.clearSendActiveLocationDebounceTimer();
		this.editorServices.dispose();
		super.handleWebSocketClose();
	}

	protected handleProcessExit(codes: ProcessExitCodes) {
		// If we failed to start up, overwrite the "Starting..." label and provide a restart option.
		if (this.statusBarItem) {
			this.statusBarItem.text = "Dart Tooling Daemon Terminated";
			this.statusBarItem.command = {
				arguments: [ExtensionRestartReason.ToolingDaemonStatusBar],
				command: "_dart.reloadExtension",
				title: "restart",
			};
		}
		super.handleProcessExit(codes);
	}

	private sendWorkspaceRootsToDaemon() {
		const workspaceFolderRootUris = getDartWorkspaceFolders().map((wf) => wf.uri.toString());
		void this.sendWorkspaceFolders(workspaceFolderRootUris);
	}

	private queueActiveLocationChange(editor: TextEditor | undefined) {
		// We currently assume we only want this when we're on an SDK with LSP over DTD support.
		if (!this.dartCapabilities.supportsLspOverDtd) return;

		if (this.sendActiveLocationDebounceTimer)
			clearTimeout(this.sendActiveLocationDebounceTimer);
		this.sendActiveLocationDebounceTimer = setTimeout(() => this.updateActiveLocation(editor), config.dtdEditorActiveLocationDelay);
	}

	/**
	 * Checks whether an editor is a "real" text editor that appears in the main tabbed area.
	 *
	 * Editors like output panes or test diff results will return `false`.
	 */
	private isRealEditor(editor: TextEditor) {
		const uriToCompare = uriComparisonString(editor.document.uri);
		const matchingTabInput = window.tabGroups.all
			.flatMap((group) => group.tabs)
			.map((tab) => tab.input)
			.filter((input) => input instanceof TabInputText)
			.find((input) => uriComparisonString(input.uri) === uriToCompare);
		return !!matchingTabInput;
	}

	private updateActiveLocation(editor: TextEditor | undefined) {
		// Exclude any editors that are not real editors (output panes, test result diffs etc.).
		if (editor && !this.isRealEditor(editor))
			return;

		// Usually we only send the change if the editor whose selection changed is still
		// the active editor. However, if the active editor is a "non-editor" (for example an Output pane
		// or embedded Widget Inspector), we will still allow this, to support selection changes triggered
		// by the inspector when the inspector retains focus.
		if (window.activeTextEditor && editor !== window.activeTextEditor && this.isRealEditor(window.activeTextEditor))
			return;

		const activeLocation = this.editorServices.activeLocation = this.getActiveLocation(editor);
		void this.sendActiveLocation(activeLocation);
	}

	private getActiveLocation(editor: TextEditor | undefined): ActiveLocation {
		let document = editor?.document;
		// Never send any no-file URIs because no DTD client would expect VS Code custom
		// URIs, unsaved files, etc.
		if (document?.uri.scheme !== "file")
			document = undefined;

		return {
			selections: editor?.selections.map((s) => ({
				active: {
					character: s.active.character,
					line: s.active.line,
				},
				anchor: {
					character: s.anchor.character,
					line: s.anchor.line,
				},
			})) ?? [],
			textDocument: document
				? {
					uri: forceWindowsDriveLetterToUppercaseInUriString(document.uri.toString()),
					version: document.version,
				}
				: undefined,
		};
	}

	private clearSendActiveLocationDebounceTimer() {
		if (this.sendActiveLocationDebounceTimer) {
			clearTimeout(this.sendActiveLocationDebounceTimer);
			this.sendActiveLocationDebounceTimer = undefined;
		}
	}

	public dispose() {
		this.clearSendActiveLocationDebounceTimer();
		if (this.registerGlobalUi)
			void commands.executeCommand("setContext", DTD_AVAILABLE, false);
		super.dispose();
	}
}

class EditorServices implements IAmDisposable {
	protected readonly disposables: IAmDisposable[] = [];
	private disposed = false;

	public activeLocation: ActiveLocation = {
		textDocument: undefined,
		selections: [],
	};

	constructor(
		private readonly daemon: DartToolingDaemon,
		private readonly deviceManager: FlutterDeviceManager | undefined,
	) { }

	async register(): Promise<void> {
		if (this.disposed)
			return;

		if (this.deviceManager) {
			this.disposables.push(this.deviceManager.onDeviceAdded(async (device) => {
				const supportedTypes = await this.deviceManager?.getSupportedPlatformsForWorkspace();
				if (this.disposed)
					return;
				const isSupported = (d: Device) => this.deviceManager?.isSupported(supportedTypes, d) ?? true;
				this.daemon.sendEvent(Stream.Editor, { kind: EventKind.deviceAdded, device: this.asDtdEditorDevice(device, isSupported(device)) });
			}, this));
			this.disposables.push(this.deviceManager.onDeviceRemoved((deviceId) => {
				this.daemon.sendEvent(Stream.Editor, { kind: EventKind.deviceRemoved, deviceId });
			}, this));
			this.disposables.push(this.deviceManager.onDeviceChanged(async (device) => {
				const supportedTypes = await this.deviceManager?.getSupportedPlatformsForWorkspace();
				if (this.disposed)
					return;
				const isSupported = (d: Device) => this.deviceManager?.isSupported(supportedTypes, d) ?? true;
				this.daemon.sendEvent(Stream.Editor, { kind: EventKind.deviceChanged, device: this.asDtdEditorDevice(device, isSupported(device)) });
			}, this));
			this.disposables.push(this.deviceManager.onCurrentDeviceChanged((device) => {
				this.daemon.sendEvent(Stream.Editor, { kind: EventKind.deviceSelected, deviceId: device?.id });
			}, this));
		}

		this.disposables.push(debugSessionStarted((session) => {
			this.daemon.sendEvent(Stream.Editor, { kind: EventKind.debugSessionStarted, debugSession: this.asDtdEditorDebugSession(session) });
		}, this));
		this.disposables.push(debugSessionStopped((session) => {
			this.daemon.sendEvent(Stream.Editor, { kind: EventKind.debugSessionStopped, debugSessionId: session.session.id });
		}, this));
		this.disposables.push(debugSessionChanged((session) => {
			this.daemon.sendEvent(Stream.Editor, { kind: EventKind.debugSessionChanged, debugSession: this.asDtdEditorDebugSession(session) });
		}, this));

		try {
			await Promise.all([
				this.deviceManager
					? this.daemon.registerService(Service.Editor, "getDevices", undefined, async () => {
						const supportedTypes = await this.deviceManager?.getSupportedPlatformsForWorkspace();
						const isSupported = (d: Device) => this.deviceManager?.isSupported(supportedTypes, d) ?? true;
						return {
							devices: this.deviceManager?.getDevicesSortedByName().map((d) => this.asDtdEditorDevice(d, isSupported(d))) ?? [],
							selectedDeviceId: this.deviceManager?.currentDevice?.id,
							type: "GetDevicesResult",
						};
					})
					: undefined,
				this.daemon.registerService(Service.Editor, "getActiveLocation", undefined, () => ({
					...this.activeLocation,
					type: "ActiveLocation",
				})),
				this.daemon.registerService(Service.Editor, "navigateToCode", undefined, (params: unknown) => this.navigateToCode(params)),
				this.daemon.registerService(Service.Editor, "getDebugSessions", undefined, () => ({
					debugSessions: debugSessions.map((d) => this.asDtdEditorDebugSession(d)),
					type: "GetDebugSessionsResult",
				})),
				this.deviceManager
					? this.daemon.registerService(Service.Editor, "selectDevice", undefined, (params: unknown) => this.selectDevice(params))
					: undefined,
				this.deviceManager
					? this.daemon.registerService(Service.Editor, "enablePlatformType", undefined, (params: unknown) => this.enablePlatformType(params))
					: undefined,
				this.daemon.registerService(Service.Editor, "hotReload", undefined, (params: unknown) => this.hotReloadOrRestart("hotReload", params)),
				this.daemon.registerService(Service.Editor, "hotRestart", undefined, (params: unknown) => this.hotReloadOrRestart("hotRestart", params)),
				this.daemon.registerService(
					Service.Editor, "openDevToolsPage",
					{
						supportsForceExternal: true,
					},
					(params: unknown) => this.openDevToolsPage(params),
				),
			]);
		} catch (e) {
			// Clean up listeners registered above so a failed registration cannot leave
			// active handlers behind that later call sendEvent() on a closed socket.
			this.dispose();
			throw e;
		}
	}

	public dispose(): void {
		this.disposed = true;
		disposeAll(this.disposables);
	}

	/**
	 * Validates that incoming JSON-RPC params are a non-null, non-array object.
	 */
	private asParamsObject(params: unknown, allowOmitted = false): object {
		if (allowOmitted && (params === undefined || params === null))
			return {};
		if (!params || typeof params !== "object" || Array.isArray(params))
			throw new DtdError(DtdErrorCode.invalidParams, "Invalid params: expected a parameter object.");
		return params;
	}

	/**
	 * Reads an own property from a validated parameter object.
	 */
	private getParamValue(params: object, name: string): unknown {
		return Object.hasOwn(params, name) ? Reflect.get(params, name) : undefined;
	}

	/**
	 * Reads an optional typed parameter, normalizing `null` to `undefined`.
	 */
	private getOptionalValue<T>(params: object, name: string, isExpectedType: (value: unknown) => value is T, expectedDescription: string): T | undefined {
		const value = this.getParamValue(params, name);
		if (value === undefined || value === null)
			return undefined;
		if (!isExpectedType(value))
			throw new DtdError(DtdErrorCode.invalidParams, `Invalid '${name}' parameter: ${expectedDescription}.`);
		return value;
	}

	/**
	 * Reads an optional identifier parameter, preserving `undefined` and `null` while rejecting invalid values.
	 */
	private getOptionalIdentifier(params: object, name: string): string | null | undefined {
		const value = this.getParamValue(params, name);
		if (value !== undefined && value !== null && !isValidAlphanumericIdentifier(value))
			throw new DtdError(DtdErrorCode.invalidParams, `Invalid '${name}' parameter: must be a non-empty identifier starting with an alphanumeric character and containing only letters, digits, underscores, or hyphens.`);
		return value;
	}

	/**
	 * Reads a required identifier parameter.
	 */
	private getRequiredIdentifier(params: object, name: string): string {
		const value = this.getOptionalIdentifier(params, name);
		if (value === undefined || value === null)
			throw new DtdError(DtdErrorCode.invalidParams, `Invalid '${name}' parameter: expected a non-empty identifier.`);
		return value;
	}

	/**
	 * Reads a required non-empty string parameter.
	 */
	private getRequiredNonEmptyString(params: object, name: string): string {
		const value = this.getOptionalValue(params, name, isString, "expected a non-empty string");
		if (!value)
			throw new DtdError(DtdErrorCode.invalidParams, `Invalid '${name}' parameter: expected a non-empty string.`);
		return value;
	}

	private async selectDevice(params: unknown): Promise<SuccessResult> {
		const paramsObj = this.asParamsObject(params, true);
		const deviceId = this.getOptionalValue(paramsObj, "deviceId", isString, "expected a string");
		await this.deviceManager?.selectDeviceById(deviceId);
		return { type: "Success" };
	}

	private async enablePlatformType(params: unknown): Promise<SuccessResult> {
		const paramsObj = this.asParamsObject(params);
		const platformType = this.getRequiredIdentifier(paramsObj, "platformType");
		await this.deviceManager?.enablePlatformType(platformType, undefined);
		return { type: "Success" };
	}

	private async hotReloadOrRestart(command: "hotReload" | "hotRestart", params: unknown): Promise<SuccessResult> {
		const paramsObj = this.asParamsObject(params);
		const debugSessionId = this.getRequiredNonEmptyString(paramsObj, "debugSessionId");
		const session = debugSessions.find((s) => s.session.id === debugSessionId);
		if (session)
			await session.session.customRequest(command, { reason: restartReasonManual });
		return { type: "Success" };
	}

	private async openDevToolsPage(params: unknown): Promise<SuccessResult> {
		const paramsObj = this.asParamsObject(params, true);
		const debugSessionId = this.getOptionalValue(paramsObj, "debugSessionId", isString, "expected a string");
		const page = this.getOptionalIdentifier(paramsObj, "page");
		const forceExternal = this.getOptionalValue(paramsObj, "forceExternal", isBoolean, "expected a boolean");
		const requiresDebugSession = this.getOptionalValue(paramsObj, "requiresDebugSession", isBoolean, "expected a boolean");
		const prefersDebugSession = this.getOptionalValue(paramsObj, "prefersDebugSession", isBoolean, "expected a boolean");

		const location: DevToolsLocation | undefined = forceExternal ? "external" : undefined;
		await commands.executeCommand(
			"dart.openDevTools",
			{
				commandSource: CommandSource.dtdServiceRequest,
				debugSessionId,
				location,
				pageId: page,
				prefersDebugSession,
				requiresDebugSession,
			});
		return { type: "Success" };
	}

	private async navigateToCode(params: unknown): Promise<SuccessResult> {
		const paramsObj = this.asParamsObject(params);
		const uriString = this.getRequiredNonEmptyString(paramsObj, "uri");
		const line = this.getOptionalValue(paramsObj, "line", isNonNegativeInteger, "expected a non-negative integer");
		const column = this.getOptionalValue(paramsObj, "column", isNonNegativeInteger, "expected a non-negative integer");

		let uri: Uri;
		try {
			uri = Uri.parse(uriString, true);
		} catch {
			throw new DtdError(DtdErrorCode.invalidParams, "Invalid 'uri' parameter: expected a valid URI.");
		}
		if (uri.scheme !== "file")
			throw new DtdError(DtdErrorCode.unsupportedUriScheme, `Unsupported URI scheme: ${uri.scheme}`);

		await commands.executeCommand("_dart.jumpToLineColInUri", uri, line, column);

		return { type: "Success" };
	}

	private asDtdEditorDevice(device: Device, supported: boolean): EditorDevice {
		return {
			category: nullToUndefined(device.category),
			emulator: !!device.emulator,
			emulatorId: nullToUndefined(device.emulatorId),
			ephemeral: !!device.ephemeral,
			id: device.id,
			name: this.deviceManager?.friendlyNameForDevice(device) ?? device.name,
			platform: device.platform,
			platformType: nullToUndefined(device.platformType),
			rawDeviceName: device.name,
			supported,
		};
	}

	private asDtdEditorDebugSession(session: DartDebugSessionInformation): EditorDebugSession {
		return {
			debuggerType: DebuggerType[session.debuggerType],
			flutterDeviceId: session.flutterDeviceId,
			flutterMode: session.flutterMode,
			id: session.session.id,
			name: session.session.name,
			projectRootPath: session.projectRootPath,
			vmServiceUri: session.vmServiceUri,
		};
	}
}

function isString(value: unknown): value is string {
	return typeof value === "string";
}

function isBoolean(value: unknown): value is boolean {
	return typeof value === "boolean";
}

function isNonNegativeInteger(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && value >= 0;
}
