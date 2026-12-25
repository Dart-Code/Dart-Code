import * as path from "path";
import * as vs from "vscode";
import { DartCapabilities } from "../../../../../src/shared/capabilities/dart";
import { FlutterCapabilities } from "../../../../../src/shared/capabilities/flutter";
import { CommandSource, debugLaunchProgressId, debugTerminatingProgressId, devToolsPages, doNotAskAgainAction, doNotShowAgainAction, moreInfoAction, widgetInspectorPage } from "../../../../../src/shared/constants";
import { isInDartDebugSessionContext, isInFlutterDebugModeDebugSessionContext, isInFlutterProfileModeDebugSessionContext, isInFlutterReleaseModeDebugSessionContext } from "../../../../../src/shared/constants.contexts";
import { DebugOption, DebuggerType, LogCategory, LogSeverity, VmService, VmServiceExtension, debugOptionNames } from "../../../../../src/shared/enums";
import { DartWorkspaceContext, DevToolsDeepLinkData, IAmDisposable, LegacyWidgetErrorInspectData, LogMessage, Logger } from "../../../../../src/shared/interfaces";
import { DartToolingDaemon } from "../../../../../src/shared/services/tooling_daemon";
import { PromiseCompleter, disposeAll } from "../../../../../src/shared/utils";
import { fsPath, isFlutterProjectFolder, isWithinPath } from "../../../../../src/shared/utils/fs";
import { ANALYSIS_FILTERS } from "../../../../../src/shared/vscode/constants";
import { getLaunchConfigDefaultTemplate } from "../../../../../src/shared/vscode/debugger";
import { DartDebugSessionInformation, ProgressMessage } from "../../../../../src/shared/vscode/interfaces";
import { locateBestProjectRoot } from "../../../../../src/shared/vscode/project";
import { getLanguageStatusItem } from "../../../../../src/shared/vscode/status_bar";
import { showDevToolsNotificationIfAppropriate } from "../../../../../src/shared/vscode/user_prompts";
import { envUtils } from "../../../../../src/shared/vscode/utils";
import { Context } from "../../../../../src/shared/vscode/workspace";
import { FileTracker } from "../analysis/file_tracker";
import { config } from "../config";
import { VmServiceExtensions, timeDilationNormal, timeDilationSlow } from "../flutter/vm_service_extensions";
import { DevToolsLocation, DevToolsManager } from "../sdk/dev_tools/manager";
import { isDartFile, isValidEntryFile } from "../utils";
import { getFolderToRunCommandIn } from "../utils/vscode/projects";
import { LoggingCommands } from "./logging";
import { promptForVmService } from "./vm_service_picker";

export const debugSessions: DartDebugSessionInformation[] = [];
const debugSessionsChangedEmitter = new vs.EventEmitter<void>();
export const debugSessionsChanged = debugSessionsChangedEmitter.event;
const debugSessionStartedEmitter = new vs.EventEmitter<DartDebugSessionInformation>();
export const debugSessionStarted = debugSessionStartedEmitter.event;
const debugSessionStoppedEmitter = new vs.EventEmitter<DartDebugSessionInformation>();
export const debugSessionStopped = debugSessionStoppedEmitter.event;
const debugSessionChangedEmitter = new vs.EventEmitter<DartDebugSessionInformation>();
export const debugSessionChanged = debugSessionChangedEmitter.event;

const CURRENT_FILE_RUNNABLE = "dart-code:currentFileIsRunnable";

// Workaround for https://github.com/microsoft/vscode/issues/100115
const dynamicDebugSessionName = "Dart ";

// As a workaround for https://github.com/Microsoft/vscode/issues/71651 we
// will keep any events that arrive before their session "started" and then
// replace them when the start event comes through.
let pendingCustomEvents: vs.DebugSessionCustomEvent[] = [];

export let isInFlutterDebugModeDebugSession = false;
export let isInFlutterProfileModeDebugSession = false;

export class LastDebugSession {
	public static workspaceFolder?: vs.WorkspaceFolder;
	public static debugConfig?: vs.DebugConfiguration;
}

export class LastTestDebugSession {
	public static workspaceFolder?: vs.WorkspaceFolder;
	public static debugConfig?: vs.DebugConfiguration;
}

export class DebugCommands implements IAmDisposable {
	protected readonly disposables: IAmDisposable[] = [];
	public readonly debugOptions = vs.window.createStatusBarItem("dartStatusDebugOptions", vs.StatusBarAlignment.Left, 0);
	public currentDebugOption = DebugOption.MyCode;
	private debugMetrics = vs.window.createStatusBarItem("dartStatusDebugMetrics", vs.StatusBarAlignment.Right, 0);
	private readonly debugSessionsStatusItem = getLanguageStatusItem("dart.debugSessions", ANALYSIS_FILTERS);
	private onWillHotRestartEmitter = new vs.EventEmitter<void>();
	public readonly onWillHotRestart = this.onWillHotRestartEmitter.event;
	private onDebugSessionVmServiceAvailableEmitter = new vs.EventEmitter<DartDebugSessionInformation>();
	public readonly onDebugSessionVmServiceAvailable = this.onDebugSessionVmServiceAvailableEmitter.event;
	public readonly vmServices: VmServiceExtensions;
	public suppressFlutterWidgetErrors = false;

	public isInspectingWidget = false;
	public autoCancelNextInspectWidgetMode = false;
	private autoCancelInspectWidgetTimer: NodeJS.Timeout | undefined;

	public hasPromptedAboutDebugSettings = false;

	/// The ID of the currently-shown hot reload progress indicator.
	private currentHotReloadProgressId: string | undefined;

	/// The ID of the currently-shown hot restart progress indicator.
	private currentHotRestartProgressId: string | undefined;

	constructor(
		private readonly logger: Logger,
		private readonly fileTracker: FileTracker,
		private context: Context,
		private workspaceContext: DartWorkspaceContext,
		private readonly dartCapabilities: DartCapabilities,
		readonly flutterCapabilities: FlutterCapabilities,
		private readonly devTools: DevToolsManager,
		private readonly logging: LoggingCommands,
		public toolingDaemon: Pick<DartToolingDaemon, "getVmServices"> | undefined,
	) {
		this.vmServices = new VmServiceExtensions(logger, this, workspaceContext, flutterCapabilities);
		this.devTools.debugCommands = this;
		this.debugOptions.name = "Dart Debug Options";
		this.disposables.push(this.debugOptions);
		this.debugMetrics.name = "Dart Debug Metrics";
		this.disposables.push(this.debugMetrics);
		this.debugSessionsStatusItem.name = "Dart Debug Sessions";
		this.updateDebugSessionsStatus();

		this.disposables.push(vs.debug.onDidChangeBreakpoints((e) => this.handleBreakpointChange(e)));
		this.disposables.push(vs.debug.onDidStartDebugSession((s) => this.handleDebugSessionStart(s)));
		this.disposables.push(vs.debug.onDidReceiveDebugSessionCustomEvent((e) => this.handleDebugSessionCustomEvent(e)));
		this.disposables.push(vs.debug.onDidTerminateDebugSession((s) => this.handleDebugSessionEnd(s)));
		this.disposables.push(this.logging.onCaptureLogs((isCapturing) => this.setSendLogsToClient(isCapturing)));

		// Handle enabling Run/Debug buttons for the file if an entry point or have a main() method.
		if (this.fileTracker)
			this.disposables.push(this.fileTracker.onOutline(() => this.updateRunnableContexts()));
		this.disposables.push(vs.window.onDidChangeActiveTextEditor(() => this.updateRunnableContexts()));
		// Run for current open editor.
		this.updateRunnableContexts();

		this.disposables.push(vs.commands.registerCommand("flutter.overridePlatform", () => this.vmServices.overridePlatform()));
		this.disposables.push(vs.commands.registerCommand("flutter.toggleDebugPainting", () => this.vmServices.toggle(VmServiceExtension.DebugPaint)));
		this.disposables.push(vs.commands.registerCommand("flutter.togglePerformanceOverlay", () => this.vmServices.toggle(VmServiceExtension.PerformanceOverlay)));
		this.disposables.push(vs.commands.registerCommand("flutter.toggleBrightness", () => this.vmServices.toggle(VmServiceExtension.BrightnessOverride, "Brightness.dark", "Brightness.light")));
		this.disposables.push(vs.commands.registerCommand("flutter.toggleRepaintRainbow", () => this.vmServices.toggle(VmServiceExtension.RepaintRainbow)));
		this.disposables.push(vs.commands.registerCommand("flutter.toggleDebugModeBanner", () => this.vmServices.toggle(VmServiceExtension.DebugBanner)));
		this.disposables.push(vs.commands.registerCommand("flutter.togglePaintBaselines", () => this.vmServices.toggle(VmServiceExtension.PaintBaselines)));
		this.disposables.push(vs.commands.registerCommand("flutter.toggleSlowAnimations", () => this.vmServices.toggle(VmServiceExtension.SlowAnimations, timeDilationNormal, timeDilationSlow)));
		this.disposables.push(vs.commands.registerCommand("flutter.inspectWidget", () => this.setInspectWidgetMode(true, false)));
		this.disposables.push(vs.commands.registerCommand("flutter.inspectWidget.autoCancel", () => this.setInspectWidgetMode(true, true)));
		this.disposables.push(vs.commands.registerCommand("flutter.cancelInspectWidget", () => this.setInspectWidgetMode(false, false)));

		this.disposables.push(vs.commands.registerCommand("dart.openObservatory", async () => {
			const session = await this.getDebugSession();
			if (session && !session.session.configuration.noDebug && session.observatoryUri) {
				await envUtils.openInBrowser(session.observatoryUri);
			} else if (session) {
				logger.warn("Cannot start Observatory for session without debug/observatoryUri");
			}
		}));
		this.disposables.push(vs.commands.registerCommand("dart.copyVmServiceUri", async () => {
			const options: Array<vs.QuickPickItem & { session: DartDebugSessionInformation, vmServiceUri: string }> = [];

			function addOption(session: DartDebugSessionInformation, vmServiceUri: string, vmServiceKindDescription: string | undefined) {
				const description = [
					session.session.workspaceFolder?.name,
					session.session.configuration.deviceName,
					`Started ${session.sessionStart.toLocaleTimeString()}`,
				].filter((part) => part).join(", ");
				options.push(
					{
						// TODO: add both vm service uri and description here somewhere
						description,
						detail: vmServiceKindDescription ? `${vmServiceUri} (${vmServiceKindDescription})` : vmServiceUri,
						label: session.session.name,
						session,
						vmServiceUri,
					}
				);
			}

			for (const debugSession of debugSessions) {
				const vmServiceUri = debugSession.vmServiceUri;
				let exposedVmServiceUri = debugSession.clientVmServiceUri ?? (vmServiceUri ? await envUtils.exposeUrl(vmServiceUri, this.logger) : undefined);
				if (exposedVmServiceUri === vmServiceUri)
					exposedVmServiceUri = undefined;

				if (vmServiceUri)
					addOption(debugSession, vmServiceUri, exposedVmServiceUri ? "Local URI on the remote machine" : undefined);
				if (exposedVmServiceUri)
					addOption(debugSession, exposedVmServiceUri, "The URI exposed to the client");
			}

			if (options.length === 0) {
				await vs.window.showInformationMessage(
					debugSessions.length === 0
						? "No Dart/Flutter debug session available"
						: "No running Dart/Flutter debug sessions have VM Service connections available"
				);
				return;
			}

			const selectedOption = options.length === 1 ? options[0] : await vs.window.showQuickPick(options, { placeHolder: "Which debug session / VM Service URI?" });
			if (!selectedOption)
				return;

			await vs.env.clipboard.writeText(selectedOption.vmServiceUri);
		}));
		this.disposables.push(vs.commands.registerCommand("dart.openDevTools.external", () => vs.commands.executeCommand("dart.openDevTools", { commandSource: CommandSource.commandPalette, location: "external" as DevToolsLocation })));
		this.disposables.push(vs.commands.registerCommand("_dart.openDevTools.touchBar", () => vs.commands.executeCommand("dart.openDevTools", { commandSource: CommandSource.touchbar })));
		devToolsPages.forEach((page) => {
			void vs.commands.executeCommand("setContext", `dart-code:devToolsSupports${page.commandSuffix}`, this.devTools.isPageAvailable(true, page));
			this.disposables.push(vs.commands.registerCommand(`dart.openDevTools${page.commandSuffix}`, async (options?: { debugSessionId?: string, triggeredAutomatically?: boolean }): Promise<{ url: string, dispose: () => void } | undefined> => {
				options = Object.assign({}, options, { pageId: page.id });
				return vs.commands.executeCommand("dart.openDevTools", options);
			}));
		});
		this.disposables.push(vs.commands.registerCommand("flutter.openDevTools.sidebar", () => vs.commands.executeCommand("flutter.openDevTools", { commandSource: CommandSource.sidebarTitle })));
		this.disposables.push(vs.commands.registerCommand("flutter.openDevTools", async (options?: { debugSessionId?: string, triggeredAutomatically?: boolean, pageId?: string, commandSource?: string }): Promise<{ url: string, dispose: () => void } | undefined> =>
			vs.commands.executeCommand("dart.openDevTools", options)));
		this.disposables.push(vs.commands.registerCommand("dart.openDevTools", async (options?: { debugSessionId?: string, triggeredAutomatically?: boolean, pageId?: string, location?: DevToolsLocation, commandSource?: string, requiresDebugSession?: boolean, prefersDebugSession?: boolean }): Promise<{ url: string, dispose: () => void } | undefined> => {
			const commandSource = options?.commandSource ?? CommandSource.commandPalette;
			const pageId = options?.pageId;
			const location = options?.location;
			const triggeredAutomatically = options?.triggeredAutomatically;
			let requiresDebugSession = options?.requiresDebugSession;
			let prefersDebugSession = options?.prefersDebugSession;

			// Check whether we'll need a Debug Session to open this page.
			// If we weren't given an explicit `requiresDebugSession` then require it only if we have a page ID
			// _and_ we are not known to be a static page (that is, we're a page we don't recognise or a page
			// we know to _not_ be static).
			// Ideally we'll never fall into this, because the call will always have a requiresDebugSession
			const page = devToolsPages.find((p) => p.id === pageId);
			const isKnownStaticPage = page?.isStaticTool;
			requiresDebugSession = requiresDebugSession ?? (!!pageId && !isKnownStaticPage);

			// Also, _prefer_ a debug session if we haven't been told but we know we're not a static page.
			prefersDebugSession = prefersDebugSession ?? !isKnownStaticPage;

			// As a workaround for https://github.com/Dart-Code/Dart-Code/issues/5208, if this is
			// a request to launch an extension and neither flag was set, then rather than defaulting
			// to `requires` (and not `prefers`), fall back to just prefering.
			if (
				pageId && pageId.endsWith("_ext")
				&& options?.requiresDebugSession === undefined
				&& options?.prefersDebugSession === undefined
				&& requiresDebugSession
			) {
				requiresDebugSession = false;
				prefersDebugSession = true;
			}

			let session: DartDebugSessionInformation | undefined;
			if (requiresDebugSession || (prefersDebugSession && debugSessions.length)) {
				session = options?.debugSessionId
					? debugSessions.find((s) => s.session.id === options.debugSessionId)
					: await this.getDebugSession();
				if (!session)
					return; // User cancelled or specified session was gone
			}

			// Only show a notification if we were not triggered automatically.
			const notify = !options || triggeredAutomatically !== true;

			if (!session || session?.vmServiceUri) {
				return this.devTools.spawn(session as DartDebugSessionInformation & { vmServiceUri: string }, { notify, pageId, commandSource, location, triggeredAutomatically }, true);
			} else if (session.session.configuration.noDebug) {
				void vs.window.showInformationMessage("You must start your app with debugging in order to use DevTools.");
			} else if (session.configuration.args?.includes("--wasm") || session.configuration.toolArgs?.includes("--wasm")) {
				void vs.window.showInformationMessage(`DevTools is not available for an app built with Wasm.`);
			} else if (session.flutterMode && session.flutterDeviceId) {
				void vs.window.showInformationMessage(`DevTools is not available for an app running in ${session.flutterMode} mode on device '${session.flutterDeviceId}'.`);
			} else if (session.hasStarted) {
				void vs.window.showInformationMessage("DevTools is not available for an app running in this mode.");
			} else {
				void vs.window.showInformationMessage("This debug session is not ready yet.");
			}
		}));

		// Misc custom debug commands.
		this.disposables.push(vs.commands.registerCommand("_dart.hotReload.touchBar", (args: unknown) => vs.commands.executeCommand("_dart.hotReload.withSave", args)));
		this.disposables.push(vs.commands.registerCommand("flutter.hotReload", (args: unknown) => vs.commands.executeCommand("dart.hotReload", args)));
		this.disposables.push(vs.commands.registerCommand("_dart.hotReload.withSave", async () => {
			try {
				const hasDirtyFiles = !!vs.workspace.textDocuments.find((td) => td.isDirty);
				if (hasDirtyFiles) {
					// Trigger save, but don't wait more than 100ms because if the user has configured codeActionsOnSave this might
					// take a while. A request for a better API is here:
					//   https://github.com/microsoft/vscode/issues/191639
					await Promise.race([
						vs.workspace.saveAll(false),
						new Promise((resolve) => setTimeout(resolve, 100)),
					]);
				}
			} finally {
				await vs.commands.executeCommand("dart.hotReload");
			}
		}));
		this.disposables.push(vs.commands.registerCommand("dart.hotReload", async (args?: { onlyDart?: boolean; onlyFlutter?: boolean; reason?: string }) => {
			if (!debugSessions.length)
				return;
			const onlyDart = !!args?.onlyDart;
			const onlyFlutter = !!args?.onlyFlutter;

			await Promise.all(debugSessions.map(async (s) => {
				const shouldReload = onlyDart
					? (s.debuggerType === DebuggerType.Dart || s.debuggerType === DebuggerType.Web)
					: onlyFlutter
						// When performing auto-hot-reloads for Flutter apps, only do so
						// if the app has finished initializing.
						? (s.debuggerType === DebuggerType.Flutter && s.hasStarted)
						: true;
				if (shouldReload)
					await s.session.customRequest("hotReload", args);
			}));
		}));
		this.disposables.push(vs.commands.registerCommand("flutter.hotRestart", async (args?: unknown) => {
			if (!debugSessions.length)
				return;
			this.onWillHotRestartEmitter.fire();
			await Promise.all(debugSessions.map((s) => s.session.customRequest("hotRestart", args)));
		}));
		this.disposables.push(vs.commands.registerCommand("dart.startDebugging", async (arg: vs.Uri | { resource: vs.Uri, launchTemplate?: Record<string, unknown> }) => {
			const resource = "resource" in arg ? arg.resource : arg;
			let launchTemplate = "launchTemplate" in arg ? arg.launchTemplate : undefined;
			launchTemplate ??= getLaunchConfigDefaultTemplate(resource, true);

			const launchConfig: vs.DebugConfiguration = Object.assign(
				{
					name: dynamicDebugSessionName,
					noDebug: false,
					request: "launch",
					type: "dart",
				},
				launchTemplate,
				{
					program: fsPath(resource),
				},
			);
			await vs.debug.startDebugging(vs.workspace.getWorkspaceFolder(resource), launchConfig);
		}));
		this.disposables.push(vs.commands.registerCommand("dart.startWithoutDebugging", async (arg: vs.Uri | { resource: vs.Uri, launchTemplate?: Record<string, unknown> }) => {
			const resource = "resource" in arg ? arg.resource : arg;
			let launchTemplate = "launchTemplate" in arg ? arg.launchTemplate : undefined;
			launchTemplate ??= getLaunchConfigDefaultTemplate(resource, false);

			const launchConfig: vs.DebugConfiguration = Object.assign(
				{
					name: dynamicDebugSessionName,
					noDebug: true,
					request: "launch",
					type: "dart",
				},
				launchTemplate,
				{
					program: fsPath(resource),
				},
			);
			await vs.debug.startDebugging(vs.workspace.getWorkspaceFolder(resource), launchConfig);
		}));
		this.disposables.push(vs.commands.registerCommand("dart.createLaunchConfiguration", this.createLaunchConfiguration.bind(this)));
		this.disposables.push(vs.commands.registerCommand("dart.rerunLastDebugSession", async () => {
			if (LastDebugSession.debugConfig) {
				await vs.debug.startDebugging(LastDebugSession.workspaceFolder, structuredClone(LastDebugSession.debugConfig));
			} else {
				void vs.window.showErrorMessage("There is no previous debug session to run.");
			}
		}));
		this.disposables.push(vs.commands.registerCommand("dart.rerunLastTestDebugSession", async () => {
			if (LastTestDebugSession.debugConfig) {
				await vs.debug.startDebugging(LastTestDebugSession.workspaceFolder, structuredClone(LastTestDebugSession.debugConfig));
			} else {
				void vs.window.showErrorMessage("There is no previous test session to run.");
			}
		}));

		// Attach commands.
		this.disposables.push(vs.commands.registerCommand("dart.attach", async () => {
			await vs.debug.startDebugging(undefined, {
				// Force the Dart debugger so this command doesn't fall back to Flutter attach in Flutter workspaces.
				debuggerType: DebuggerType.Dart,
				name: "Dart: Attach to Process",
				request: "attach",
				type: "dart",
			});
		}));
		this.disposables.push(vs.commands.registerCommand("flutter.attachProcess", async () => {
			await this.attachToFlutter({
				name: "Flutter: Attach to Process",
				request: "attach",
				type: "dart",
				vmServiceUri: "${command:dart.promptForVmService}",
			});
		}));
		this.disposables.push(vs.commands.registerCommand("flutter.runProfileMode", async () => {
			await vs.debug.startDebugging(undefined, {
				flutterMode: "profile",
				name: "Flutter: Run in Profile Mode",
				openDevTools: "performance",
				request: "launch",
				type: "dart",
			});
			if (!this.context.globalState.hasNotifiedAboutProfileModeDefaultConfiguration) {
				this.context.globalState.hasNotifiedAboutProfileModeDefaultConfiguration = true;
				void vs.window.showInformationMessage("Profiling Flutter app with default configuration. To customize this, create a launch configuration (and include 'flutterMode': 'profile').");
			}
		}));
		this.disposables.push(vs.commands.registerCommand("flutter.runReleaseMode", async () => {
			await vs.debug.startDebugging(undefined, {
				flutterMode: "release",
				name: "Flutter: Run in Release Mode",
				request: "launch",
				type: "dart",
			});
		}));
		this.disposables.push(vs.commands.registerCommand("flutter.attach", async () => {
			await this.attachToFlutter({
				name: "Flutter: Attach to Device",
				request: "attach",
				type: "dart",
			});
		}));
		this.disposables.push(vs.commands.registerCommand("dart.promptForVmService", async (defaultValueOrConfig: string | vs.DebugConfiguration | undefined): Promise<string | undefined> => {
			const defaultValue = typeof defaultValueOrConfig === "string" ? defaultValueOrConfig : undefined;
			return promptForVmService({
				activeSessions: debugSessions,
				dartCapabilities: this.dartCapabilities,
				defaultValue,
				toolingDaemon: this.toolingDaemon,
			});
		}));

		// Debug options.
		if (config.debugSdkLibraries && config.debugExternalPackageLibraries)
			this.currentDebugOption = DebugOption.MyCodePackagesSdk;
		else if (config.debugSdkLibraries)
			this.currentDebugOption = DebugOption.MyCodeSdk;
		else if (config.debugExternalPackageLibraries)
			this.currentDebugOption = DebugOption.MyCodePackages;
		this.disposables.push(vs.commands.registerCommand("_dart.toggleDebugOptions", this.toggleDebugOptions.bind(this)));
		this.debugOptions.text = `Debug ${debugOptionNames[this.currentDebugOption]}`;
		this.debugOptions.tooltip = `Controls whether to step into or stop at breakpoints in only files in this workspace or also those in SDK and/or external Pub packages`;
		this.debugOptions.command = "_dart.toggleDebugOptions";
	}

	/**
	 * Starts a Flutter attach debug session.
	 *
	 * Attach requests do not infer a `program` for `DebugConfigProvider` to narrow `cwd` from,
	 * and `flutter attach` requires `cwd` to be a Flutter project folder, so we resolve a Flutter
	 * project root (outside forced-Flutter workspaces such as Bazel where `pubspec.yaml` may not
	 * exist) and explicitly set `debuggerType` to `DebuggerType.Flutter`.
	 */
	private async attachToFlutter(debugConfig: vs.DebugConfiguration): Promise<void> {
		let cwd: string | undefined;
		let workspaceFolder: vs.WorkspaceFolder | undefined;
		if (!this.workspaceContext.config.forceFlutterWorkspace) {
			cwd = await getFolderToRunCommandIn(this.logger, "Select the Flutter project to attach to", { flutterOnly: true });
			if (!cwd)
				return;
			workspaceFolder = vs.workspace.getWorkspaceFolder(vs.Uri.file(cwd));
		}

		const attachConfig: vs.DebugConfiguration = {
			...debugConfig,
			debuggerType: DebuggerType.Flutter,
		};
		if (cwd)
			attachConfig.cwd = cwd;

		await vs.debug.startDebugging(workspaceFolder, attachConfig);
	}

	private async createLaunchConfiguration(resourceUri: vs.Uri) {
		if (resourceUri?.scheme !== "file")
			return;

		const entryScriptPath = fsPath(resourceUri);
		if (!isDartFile(entryScriptPath))
			return;

		const workspaceFolder = vs.workspace.getWorkspaceFolder(resourceUri);
		if (!workspaceFolder)
			return;

		const workspaceFolderPath = fsPath(workspaceFolder.uri);
		const projectFolderPath = locateBestProjectRoot(entryScriptPath) ?? workspaceFolderPath;
		const relativeCwdPath = path.relative(workspaceFolderPath, projectFolderPath);
		const relativeEntryScriptPath = path.relative(projectFolderPath, entryScriptPath);


		const projectType = isFlutterProjectFolder(projectFolderPath) ? "Flutter" : "Dart";
		const name = `${projectType} (${relativeEntryScriptPath})`;
		const newLaunchConfig = {
			name,
			type: "dart",
			request: "launch",
			cwd: relativeCwdPath ? relativeCwdPath : undefined,
			program: relativeEntryScriptPath,
		};

		// Add to the launch.json config.
		const launchFile = vs.workspace.getConfiguration("launch", workspaceFolder);
		// If we're in a code-workspace that already has workspace-level launch configs,
		// we should add to that. Otherwise add directly to the workspace folder.
		const configInspect = launchFile.inspect<vs.DebugConfiguration[]>("configurations");
		const workspaceConfigs = configInspect?.workspaceValue ?? [];
		const workspaceFolderConfigs = configInspect?.workspaceFolderValue ?? [];
		const hasWorkspaceConfigs = !!vs.workspace.workspaceFile && !!workspaceConfigs.length;
		const configs = hasWorkspaceConfigs ? workspaceConfigs : workspaceFolderConfigs;
		const target = hasWorkspaceConfigs ? vs.ConfigurationTarget.Workspace : vs.ConfigurationTarget.WorkspaceFolder;
		configs.push(newLaunchConfig);
		await launchFile.update("configurations", configs, target);

		// Open the correct file based on workspace or workspace folder.
		if (hasWorkspaceConfigs) {
			void vs.commands.executeCommand("workbench.action.openWorkspaceConfigFile");
		} else {
			const launchConfig = path.join(workspaceFolderPath, ".vscode", "launch.json");
			void vs.workspace.openTextDocument(launchConfig).then((doc) => vs.window.showTextDocument(doc));
		}
	}

	public async getDebugSession(): Promise<DartDebugSessionInformation | undefined> {
		if (debugSessions.length === 0) {
			this.logger.info("No debug session to use!");
			return undefined;
		} else if (debugSessions.length === 1) {
			this.logger.info("Using only available debug session");
			return debugSessions[0];
		} else {
			this.logger.info("Multiple debug sessions available, will prompt user:");

			const sessions = debugSessions.map((s) => ({
				description: s.session.workspaceFolder ? s.session.workspaceFolder.name : undefined,
				detail: s.configuration.deviceName ?? `Started ${s.sessionStart.toLocaleTimeString()}`,
				label: s.session.name,
				session: s,
			}));

			for (const session of sessions)
				this.logger.info(`${session.label} ${session.description} (${session.detail})`);

			const selectedItem = await vs.window.showQuickPick(sessions, { placeHolder: "Which debug session?" });

			return selectedItem?.session;
		}
	}

	public handleBreakpointChange(e: vs.BreakpointsChangeEvent): void {
		if (this.hasPromptedAboutDebugSettings)
			return;

		for (const bp of e.added)
			this.promptAboutDebuggerSettingsIfBreakpointOutsideWorkspace(bp);
	}

	public promptAboutDebuggerSettingsIfBreakpointOutsideWorkspace(e: vs.Breakpoint): void {
		if (this.hasPromptedAboutDebugSettings || this.context.profileState.breakpointInNonDebuggableFileDoNotShowAgain || !(e instanceof vs.SourceBreakpoint) || !e.enabled)
			return;

		// Don't consider non-files or non-Dart files.
		if (e.location.uri.scheme !== "file" || !fsPath(e.location.uri).toLocaleLowerCase().endsWith(".dart"))
			return;

		// If it's inside the workspace we don't want to prompt.
		if (vs.workspace.getWorkspaceFolder(e.location.uri))
			return;

		const isSdkBreakpoint = isWithinPath(fsPath(e.location.uri), this.workspaceContext.sdks.dart);

		if (isSdkBreakpoint && config.debugSdkLibraries)
			return;
		if (!isSdkBreakpoint && config.debugExternalPackageLibraries)
			return;

		this.hasPromptedAboutDebugSettings = true;
		const message = `You have a breakpoint outside of your workspace but debug settings are set to 'my code'. Would you like to change settings? You can also change this from the status bar while debugging.`;

		const debugJustMyCodeAction = "Debug my code";
		const debugEverything = "Debug all code";
		void vs.window.showWarningMessage(message, debugJustMyCodeAction, debugEverything, doNotAskAgainAction).then((choice) => {
			if (choice === doNotAskAgainAction)
				this.context.profileState.breakpointInNonDebuggableFileDoNotShowAgain = true;
			if (choice !== debugEverything)
				return;

			this.currentDebugOption = DebugOption.MyCodePackagesSdk;
			this.applyNewDebugOption();
		});
	}

	private updateDebugSessionsStatus(): void {
		if (!debugSessions.length) {
			this.debugSessionsStatusItem.text = "No Debug Sessions";
			this.debugSessionsStatusItem.command = undefined;
			return;
		}

		this.debugSessionsStatusItem.text = `${debugSessions.length} Debug Session${debugSessions.length === 1 ? "" : "s"}`;
		this.debugSessionsStatusItem.command = {
			command: "dart.copyVmServiceUri",
			title: "copy vm service",
		};
	}

	public handleDebugSessionStart(s: vs.DebugSession): DartDebugSessionInformation | undefined {
		if (s.type !== "dart")
			return;

		const session = new DartDebugSessionInformation(s);
		// If we're the first fresh debug session, reset all settings to default.
		// Subsequent launches will inherit the "current" values.
		if (debugSessions.length === 0)
			this.vmServices.resetToDefaults();
		debugSessions.push(session);
		this.updateDebugSessionsStatus();
		debugSessionStartedEmitter.fire(session);
		debugSessionsChangedEmitter.fire();

		if (session.debuggerType === DebuggerType.Flutter || session.debuggerType === DebuggerType.Web) {
			// TODO(dantup): Can these use session.flutterMode in preference?
			const isProfileMode = session.configuration.toolArgs?.includes("--profile");
			const isReleaseMode = session.configuration.toolArgs?.includes("--release");

			if (isReleaseMode) {
				void vs.commands.executeCommand("setContext", isInFlutterReleaseModeDebugSessionContext, true);
			} else if (isProfileMode) {
				isInFlutterProfileModeDebugSession = true;
				void vs.commands.executeCommand("setContext", isInFlutterProfileModeDebugSessionContext, true);
			} else {
				isInFlutterDebugModeDebugSession = true;
				void vs.commands.executeCommand("setContext", isInFlutterDebugModeDebugSessionContext, true);
			}
		} else if (session.debuggerType === DebuggerType.Dart) {
			void vs.commands.executeCommand("setContext", isInDartDebugSessionContext, true);
		}

		// Process any queued events that came in before the session start
		// event.
		const eventsToProcess = pendingCustomEvents.filter((e) => e.session.id === s.id);
		pendingCustomEvents = pendingCustomEvents.filter((e) => e.session.id !== s.id);

		eventsToProcess.forEach((e) => {
			this.logger.info(`Processing delayed event ${e.event} for session ${e.session.id}`);
			void this.handleCustomEventWithSession(session, e);
		});

		this.debugOptions.show();

		return session;
	}

	public handleDebugSessionCustomEvent(e: vs.DebugSessionCustomEvent): void {
		if (this.handleCustomEvent(e))
			return;

		const session = debugSessions.find((ds) => ds.session.id === e.session.id);
		if (!session) {
			this.logger.info(`Did not find session ${e.session.id} to handle ${e.event}. There were ${debugSessions.length} sessions:\n${debugSessions.map((ds) => `  ${ds.session.id}`).join("\n")}`);
			this.logger.info(`Event will be queued and processed when the session start event fires`);
			pendingCustomEvents.push(e);
			return;
		}
		void this.handleCustomEventWithSession(session, e);
	}

	public handleDebugSessionEnd(s: vs.DebugSession): void {
		const sessionIndex = debugSessions.findIndex((ds) => ds.session.id === s.id);
		if (sessionIndex === -1)
			return;

		// Grab the session and remove it from the list so we don't try to interact with it anymore.
		const session = debugSessions[sessionIndex];
		session.hasEnded = true;
		debugSessions.splice(sessionIndex, 1);
		this.updateDebugSessionsStatus();
		debugSessionStoppedEmitter.fire(session);
		debugSessionsChangedEmitter.fire();

		// Close any in-progress progress notifications.
		for (const progressId of Object.keys(session.progress))
			session.progress[progressId]?.complete();

		// If this was the last session terminating, then remove all the flags for which service extensions are supported.
		// Really we should track these per-session, but the changes of them being different given we only support one
		// SDK at a time are practically zero.
		if (debugSessions.length === 0) {
			this.vmServices.markAllServicesUnloaded();
			this.vmServices.markAllServiceExtensionsUnloaded();
			this.vmServices.resetToDefaults();
			this.debugOptions.hide();
			this.debugMetrics.hide();
			isInFlutterDebugModeDebugSession = false;
			isInFlutterProfileModeDebugSession = false;
			for (const debugContext of [
				isInDartDebugSessionContext,
				isInFlutterDebugModeDebugSessionContext,
				isInFlutterProfileModeDebugSessionContext,
				isInFlutterReleaseModeDebugSessionContext,
			])
				void vs.commands.executeCommand("setContext", debugContext, false);
		}
	}

	private handleCustomEvent(e: vs.DebugSessionCustomEvent): boolean {
		const event = e.event;
		const body = e.body as Record<string, unknown>;
		if (event === "dart.log") {
			const message = body as unknown as LogMessage;
			const logMessage = `[${e.session.name}] ${message.message}`;
			const category = message.category ?? (logMessage.includes("[VM]") ? LogCategory.VmService : LogCategory.DAP);
			switch (message.severity) {
				case LogSeverity.Warn:
					this.logger.warn(logMessage, category);
					break;
				case LogSeverity.Error:
					this.logger.error(logMessage, category);
					break;
				case LogSeverity.Info:
				default:
					// DAP event payloads are untyped at runtime, so omitted or unknown severities default to info.
					this.logger.info(logMessage, category);
			}
		} else if (event === "dart.hotRestartRequest") {
			// This event comes back when the user restarts with the Restart button
			// (eg. it wasn't intiated from our extension, so we don't get to log it
			// in the command).
			this.onWillHotRestartEmitter.fire();
		} else if (event === "dart.debugMetrics") {
			const memory = body.memory as { current: number, total: number };
			const message = `${Math.ceil(memory.current / 1024 / 1024)}MB of ${Math.ceil(memory.total / 1024 / 1024)}MB`;
			this.debugMetrics.text = message;
			this.debugMetrics.tooltip = "This is the amount of memory being consumed by your applications heaps (out of what has been allocated).\n\nNote: memory usage shown in debug builds may not be indicative of usage in release builds. Use profile builds for more accurate figures when testing memory usage.";
			this.debugMetrics.show();
		} else if (event === "dart.toolEvent") {
			const kind = body.kind as string;
			const data = body.data as Record<string, unknown>;
			switch (kind) {
				case "navigate": {
					const uri = (data.resolvedFileUri ?? data.resolvedUri ?? data.fileUri ?? data.uri ?? data.file) as string | undefined;
					const line = data.line as number | undefined;
					const col = data.column as number | undefined;
					const isFlutterInspectorNavigation = data.source === "flutter.inspector";
					if (uri && uri.startsWith("file://") && line && col) {
						// Only navigate if it's not from inspector, or is from inspector but we're not in full-width mode.
						const navigate = !isFlutterInspectorNavigation || this.devTools.getDevToolsLocation(widgetInspectorPage.id) !== "active";
						if (navigate)
							void vs.commands.executeCommand("_dart.jumpToLineColInUri", vs.Uri.parse(uri), line, col, true);
						if (isFlutterInspectorNavigation)
							this.scheduleAutoCancelInspectWidget();
					}
					break;
				}
				default:
					return false;
			}

		} else if (event === "dart.navigate") {
			if (body.file && body.line && body.column) {
				// Only navigate if it's not from inspector, or is from inspector but we're not in full-width mode.
				const navigate = !body.fromInspector || this.devTools.getDevToolsLocation(widgetInspectorPage.id) !== "active";
				if (navigate)
					void vs.commands.executeCommand("_dart.jumpToLineColInUri", vs.Uri.parse(body.file as string), body.line, body.column, body.inOtherEditorColumn);
				this.scheduleAutoCancelInspectWidget();
			}
		} else {
			// Not handled, will fall through in the caller.
			return false;
		}
		return true;
	}

	private async handleCustomEventWithSession(session: DartDebugSessionInformation, customEvent: vs.DebugSessionCustomEvent) {
		this.vmServices.handleDebugEvent(session, customEvent)
			.catch((e) => this.logger.error(e));

		const event = customEvent.event;
		const body = customEvent.body as Record<string, unknown>;

		if (event === "dart.webLaunchUrl") {
			const launched = !!body.launched;
			if (!launched && !session.session.configuration.suppressWebServerDeviceBrowserLaunch) {
				try {
					await envUtils.openInBrowser(body.url as string, this.logger);
				} catch {
					this.logger.error(`Failed to launch URL from Flutter app.webLaunchUrl event: ${String(body.url)}`);
				}
			}
		} else if (event === "dart.exposeUrl") {
			const originalUrl = body.url as string;
			try {
				const exposedUrl = await envUtils.exposeUrl(originalUrl, this.logger);
				await session.session.customRequest("exposeUrlResponse", { originalUrl, exposedUrl });
			} catch (e) {
				this.logger.error(`Failed to expose URL ${originalUrl}: ${String(e)}`);
				await session.session.customRequest("exposeUrlResponse", { originalUrl, exposedUrl: originalUrl });
			}
		} else if (event === "flutter.forwardedEvent") {
			const forwardedEvent = body.event as string;
			const params = body.params as Record<string, unknown>;
			switch (forwardedEvent) {
				case "app.webLaunchUrl": {
					const url = params.url as string;
					const launched = !!params.launched;
					if (!launched && !session.session.configuration.suppressWebServerDeviceBrowserLaunch) {
						try {
							await envUtils.openInBrowser(url, this.logger);
						} catch {
							this.logger.error(`Failed to launch URL from Flutter app.webLaunchUrl event: ${url}`);
						}
					}
					break;
				}
				case "app.warning": {
					const warningId = params.warningId as string;
					const warningText = params.warning as string;
					if (!warningId || !warningText) {
						this.logger.warn(`Received app.warning event with missing 'warningId' or 'warning' fields: ${JSON.stringify(params)}`);
						break;
					}

					if (this.context.globalState.getAppWarningDoNotShow(warningId))
						break;

					const url = params.url as string | undefined;

					const buttons = url ? [moreInfoAction] : [];
					buttons.push(doNotShowAgainAction);

					const userAction = await vs.window.showWarningMessage(warningText, ...buttons);
					if (url && userAction === moreInfoAction) {
						try {
							await envUtils.openInBrowser(url, this.logger);
						} catch (e) {
							this.logger.error(`Failed to launch URL from Flutter app.warning event: ${url}: ${String(e)}`);
						}
					} else if (userAction === doNotShowAgainAction) {
						this.context.globalState.setAppWarningDoNotShow(warningId, true);
					}
					break;
				}
			}
		} else if (event === "flutter.forwardedRequest") {
			const id = body.id;
			const method = body.method as string;
			const params = body.params as Record<string, unknown>;
			let result;
			let error;
			try {
				switch (method) {
					case "app.exposeUrl": {
						const originalUrl = params.url as string;
						let url;
						try {
							url = await envUtils.exposeUrl(originalUrl, this.logger);
						} catch (e) {
							this.logger.error(`Failed to expose URL ${originalUrl}: ${String(e)}`);
							url = originalUrl;
						}
						result = { url };
						break;
					}
				}
			} catch (e) {
				error = String(e);
			}
			void session.session.customRequest("flutter.sendForwardedRequestResponse", { id, result, error });
		} else if (event === "dart.debuggerUris") {
			session.observatoryUri = body.observatoryUri as string | undefined;
			session.vmServiceUri = body.vmServiceUri as string | undefined;
			session.clientVmServiceUri = body.clientVmServiceUri as string | undefined;
			this.onDebugSessionVmServiceAvailableEmitter.fire(session);
			debugSessionChangedEmitter.fire(session);
			debugSessionsChangedEmitter.fire();

			// Open or prompt for DevTools when appropriate.
			const debuggerType = session.debuggerType;
			if (debuggerType === DebuggerType.Dart || debuggerType === DebuggerType.Flutter || debuggerType === DebuggerType.Web) {
				if (session.session.configuration.openDevTools) {
					const pageId = session.session.configuration.openDevTools as string;
					if (pageId) {
						void vs.commands.executeCommand("dart.openDevTools", { debugSessionId: session.session.id, triggeredAutomatically: true, pageId, commandSource: CommandSource.launchConfiguration });
					} else {
						void vs.window.showWarningMessage(`Debug configuration contain an invalid DevTools page '${pageId}' in 'openDevTools'`);
					}
				} else if (config.openDevTools !== "never") {
					const shouldLaunch = debuggerType !== DebuggerType.Dart || config.openDevTools === "always";
					if (shouldLaunch) {
						// If embedded DevTools is enabled and it's a Flutter app, assume the user wants the Widget inspector.
						// Otherwise, DevTools will be launched externally (since it's not clear which page they may want).
						const page = debuggerType === DebuggerType.Flutter ? widgetInspectorPage : null;
						const location = page ? undefined : "external";
						void vs.commands.executeCommand("dart.openDevTools", { debugSessionId: session.session.id, triggeredAutomatically: true, pageId: page?.id, location, commandSource: CommandSource.onDebugAutomatic });
					}
				} else if (debuggerType === DebuggerType.Flutter) {
					void showDevToolsNotificationIfAppropriate(this.context).then((res) => {
						if (res.shouldAlwaysOpen)
							void config.setOpenDevTools("flutter");
					});
				}
			}
		} else if (event === "dart.progressStart") {
			const progressId = body.progressId as string | undefined;
			if (!progressId) return;

			// When a debug session is restarted by VS Code (eg. not handled by the DA), the session-end event
			// will not fire so we need to clean up the "Terminating debug session" message manually. Doing it here
			// means it will vanish at the same time as the new one appears, so there are no gaps in progress indicators.
			if (progressId === debugLaunchProgressId) {
				session.progress[debugTerminatingProgressId]?.complete();
				delete session.progress[debugTerminatingProgressId];
			}

			const isHotReload = progressId?.toLowerCase().includes("reload");
			const isHotRestart = progressId?.toLowerCase().includes("restart");
			const progressLocation = (isHotRestart || isHotReload) && config.hotReloadProgress === "statusBar" ? vs.ProgressLocation.Window : vs.ProgressLocation.Notification;

			// Complete any existing one with this ID.
			session.progress[progressId]?.complete();

			// For hot reload / hot restart because we show toast notifications, we want to collapse any
			// overlapping notifications into a single one to avoid them stacking up when they are debounced
			// by Flutter. To do this, we will keep the first one active, and just reassign it into the ID
			// of the latest one, and not start a new progress notification.
			if (isHotReload) {
				if (this.currentHotReloadProgressId) {
					const currentHotReload = session.progress[this.currentHotReloadProgressId];
					if (currentHotReload && !currentHotReload.isComplete) {
						// Take over the previous progress.
						session.progress[progressId] = currentHotReload;
						delete session.progress[this.currentHotReloadProgressId];

						this.currentHotReloadProgressId = progressId;
						return;
					}
				}
				this.currentHotReloadProgressId = progressId;
			} else if (isHotRestart) {
				if (this.currentHotRestartProgressId) {
					const currentHotRestart = session.progress[this.currentHotRestartProgressId];
					if (currentHotRestart && !currentHotRestart.isComplete) {
						// Take over the previous progress.
						session.progress[progressId] = currentHotRestart;
						delete session.progress[this.currentHotRestartProgressId];

						this.currentHotRestartProgressId = progressId;
						return;
					}
				}
				this.currentHotRestartProgressId = progressId;
			}

			await vs.window.withProgress(
				// TODO: This was previously Window to match what we'd get using DAP progress
				// notifications but users prefer larger notifications as they're easier to
				// see (especially when it comes to things like waiting for debug extension).
				// https://github.com/Dart-Code/Dart-Code/issues/2597
				// If this is changed back, ensure the waiting-for-debug-extension notification
				// is still displayed with additional description.
				{ location: progressLocation, title: body.title as string | undefined },
				(progress) => {
					// Build a new progress and store it in the session.
					const completer = new PromiseCompleter<void>();
					session.progress[progressId] = new ProgressMessage(progress, completer);
					if (body.message)
						session.progress[progressId]?.report(body.message as string);
					return completer.promise;
				},
			);
		} else if (event === "dart.progressUpdate") {
			session.progress[body.progressId as string]?.report(body.message as string);
		} else if (event === "dart.progressEnd") {
			const progressId = body.progressId as string;
			const progress = session.progress[progressId];
			if (progress) {
				delete session.progress[progressId];
				if (body.message) {
					progress.report(body.message as string);
					await new Promise((resolve) => setTimeout(resolve, 400));
				}
				progress.complete();
			}
		} else if (event === "dart.flutter.widgetErrorInspectData") { // Legacy DAP deep links
			if (this.suppressFlutterWidgetErrors || !config.showInspectorNotificationsForWidgetErrors)
				return;

			const data = customEvent.body as LegacyWidgetErrorInspectData;
			if (data.devToolsUrl !== (await this.devTools.devtoolsUrl))
				return;

			// To avoid spam, when we show this dialog we will set a flag that prevents any more
			// of these types of dialogs until it is dismissed or 5 seconds have passed.
			this.suppressFlutterWidgetErrors = true;
			const timer = setTimeout(() => this.suppressFlutterWidgetErrors = false, 5000);

			const inspectAction = `Inspect Widget`;
			const choice = await vs.window.showWarningMessage(data.errorDescription, inspectAction, doNotAskAgainAction);
			if (choice === inspectAction && session.vmServiceUri) {
				void this.devTools.spawn(
					session as DartDebugSessionInformation & { vmServiceUri: string },
					{
						inspectorRef: data.inspectorReference,
						pageId: widgetInspectorPage.id,
					},
					true,
				);
			} else if (choice === doNotAskAgainAction) {
				void config.setShowInspectorNotificationsForWidgetErrors(false);
			}
			clearTimeout(timer);
			this.suppressFlutterWidgetErrors = false;
		} else if (event === "dart.flutter.devToolsDeepLink") { // New DAP deep links
			if (this.suppressFlutterWidgetErrors || !config.showInspectorNotificationsForWidgetErrors)
				return;

			// "event":"dart.flutter.devToolsDeepLink",
			// "body":{
			//   "summary":"A RenderFlex overflowed by 266 pixels on the right.",
			//   "deepLinkUrl":"http://example.org/#/inspector?uri&inspectorRef=inspector-0"
			// }
			const data = customEvent.body as DevToolsDeepLinkData;

			// To avoid spam, when we show this dialog we will set a flag that prevents any more
			// of these types of dialogs until it is dismissed or 5 seconds have passed.
			this.suppressFlutterWidgetErrors = true;
			const timer = setTimeout(() => this.suppressFlutterWidgetErrors = false, 5000);

			const inspectAction = `Inspect Widget`;
			const choice = await vs.window.showWarningMessage(data.summary, inspectAction, doNotAskAgainAction);
			if (choice === inspectAction && session.vmServiceUri) {
				const link = this.parseDeepLinkUri(data.deepLinkUrl);
				if (link) {
					void this.devTools.spawn(
						session as DartDebugSessionInformation & { vmServiceUri: string },
						{
							inspectorRef: link.inspectorRef,
							pageId: link.pageId,
						},
						true,
					);
				}
			} else if (choice === doNotAskAgainAction) {
				void config.setShowInspectorNotificationsForWidgetErrors(false);
			}
			clearTimeout(timer);
			this.suppressFlutterWidgetErrors = false;
		} else if (event === "flutter.appStarted") {
			session.hasStarted = true;
			debugSessionChangedEmitter.fire(session);
			debugSessionsChangedEmitter.fire();
			// In noDebug mode, we won't see services registered but we can tell if Hot Reload
			// is available.
			if (session.supportsHotReload)
				this.vmServices.handleServiceRegistered(VmService.HotReload, VmService.HotReload);
		} else if (event === "flutter.appStart") {
			session.flutterMode = body?.mode as string | undefined;
			session.flutterDeviceId = body?.deviceId as string | undefined;
			session.supportsHotReload = body?.supportsRestart as boolean | undefined;
			debugSessionChangedEmitter.fire(session);
			debugSessionsChangedEmitter.fire();
		}
	}

	private parseDeepLinkUri(deepLinkUrl: string): { pageId: string, inspectorRef: string | undefined } | undefined {
		try {
			// http://example.org/#/inspector?uri&inspectorRef=inspector-0
			const url = new URL(deepLinkUrl.replace("#/", ""));
			const pageId = url.pathname.split("/")[1];
			const inspectorRef = url.searchParams.get("inspectorRef") ?? undefined;
			if (pageId) {
				return { pageId, inspectorRef };
			}
			return undefined;
		} catch {
			this.logger.error(`Failed to parse DevTools deep link URL: ${deepLinkUrl}`);
			return undefined;
		}
	}

	private toggleDebugOptions() {
		// -1 is because we skip the last combination when toggling since it seems uncommon.
		this.currentDebugOption = (this.currentDebugOption + 1) % (debugOptionNames.length - 1);
		this.applyNewDebugOption();
	}

	public applyNewDebugOption() {
		this.debugOptions.text = `Debug ${debugOptionNames[this.currentDebugOption]}`;

		const debugExternalPackageLibraries = this.currentDebugOption === DebugOption.MyCodePackages || this.currentDebugOption === DebugOption.MyCodePackagesSdk;
		const debugSdkLibraries = this.currentDebugOption === DebugOption.MyCodeSdk || this.currentDebugOption === DebugOption.MyCodePackagesSdk;

		void config.setGlobalDebugExternalPackageLibraries(debugExternalPackageLibraries);
		void config.setGlobalDebugSdkLibraries(debugSdkLibraries);

		debugSessions.forEach((session) => {
			void session.session.customRequest("updateDebugOptions", {
				debugExternalPackageLibraries,
				debugSdkLibraries,
			});
		});
	}

	public setSendLogsToClient(enabled: boolean) {
		// Only send values for sessions that didn't already have logging enabled.
		debugSessions.filter((d) => !d.session.configuration.sendLogsToClient).forEach(async (session) => {
			try {
				await session.session.customRequest("updateSendLogsToClient", {
					enabled,
				});
			} catch {
				// Older SDKs don't support this, so just do nothing.
			}
		});
	}

	private updateRunnableContexts(): void {
		const editor = vs.window.activeTextEditor;
		const documentUri = editor?.document.uri;
		if (documentUri?.scheme !== "file")
			return;

		const documentPath = fsPath(documentUri);
		// Try simple check first to avoid possible out-of-sync outline.
		let isRunnable = isValidEntryFile(documentPath);

		if (!isRunnable) {
			const outline = this.fileTracker.getOutlineFor(documentUri);
			isRunnable = !!outline?.children?.find((c) => c.element.name === "main");
		}

		void vs.commands.executeCommand("setContext", CURRENT_FILE_RUNNABLE, isRunnable);
	}

	private setInspectWidgetMode(enable: boolean, autoCancel = false): void {
		this.clearAutoCancelInspectWidgetTimer();
		this.autoCancelNextInspectWidgetMode = autoCancel;
		void this.vmServices.toggle(VmServiceExtension.InspectorSelectMode, enable, enable);
	}

	/**
	 * Resets Widget Inspector selection state and cancels any pending auto-cancel timer.
	 */
	public resetInspectWidgetState(): void {
		this.isInspectingWidget = false;
		this.autoCancelNextInspectWidgetMode = false;
		this.clearAutoCancelInspectWidgetTimer();
	}

	private clearAutoCancelInspectWidgetTimer(): void {
		if (this.autoCancelInspectWidgetTimer) {
			clearTimeout(this.autoCancelInspectWidgetTimer);
			this.autoCancelInspectWidgetTimer = undefined;
		}
	}

	private scheduleAutoCancelInspectWidget(): void {
		if (!this.isInspectingWidget || !this.autoCancelNextInspectWidgetMode)
			return;

		this.clearAutoCancelInspectWidgetTimer();
		// Add a short delay because this will remove the visible selection.
		this.autoCancelInspectWidgetTimer = setTimeout(() => {
			this.autoCancelInspectWidgetTimer = undefined;
			void vs.commands.executeCommand("flutter.cancelInspectWidget");
		}, 1000);
	}

	public dispose(): void {
		this.clearAutoCancelInspectWidgetTimer();
		disposeAll(this.disposables);
	}
}
