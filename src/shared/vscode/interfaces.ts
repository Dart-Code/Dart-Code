import { BreakpointsChangeEvent, CancellationToken, DebugAdapterDescriptor, DebugAdapterTrackerFactory, DebugConfiguration, DebugConfigurationProvider, DebugSession, DebugSessionCustomEvent, DecorationOptions, Event, McpServerDefinitionProvider, OutputChannel, Progress, QuickPickItem, Range, StatusBarItem, Task, TestController, TestItem, TestRun, TestRunProfile, TestRunRequest, TextDocument, TextEditor, ThemeColor, TreeDataProvider, TreeItem, Uri } from "vscode";
import { NotificationType } from "vscode-languageclient";
import * as lsp from "../analysis/lsp/custom_protocol";
import { Analyzer } from "../analyzer";
import { DartCapabilities } from "../capabilities/dart";
import { FlutterCapabilities } from "../capabilities/flutter";
import { DartVsCodeLaunchArgs } from "../debugging/interfaces";
import { DebuggerType, DebugOption, VersionStatus, VmService, VmServiceExtension } from "../enums";
import { WebClient } from "../fetch";
import { SdkTypeString } from "../constants";
import { CustomScript, DartWorkspaceContext, DevToolsPage, FlutterCreateSettingsDraft, FlutterProjectNamePromptResult, FlutterProjectTemplate, GetSDKCommandConfig, GetSDKCommandResult, IAmDisposable, IFlutterDaemon, Logger, SdkSearchResults, Sdks, SpawnedProcess } from "../interfaces";
import { EmittingLogger } from "../logging";
import { ProcessExitCodes, RunProcessResult } from "../processes";
import { PubDeps } from "../pub/deps";
import { PackageMapLoader } from "../pub/package_map";
import { PackageCacheData, PathPubPackage, PickablePackage } from "../pub/pub_add";
import { DartToolingDaemon } from "../services/tooling_daemon";
import { TestSessionCoordinator } from "../test/coordinator";
import { CoverageParser } from "../test/coverage";
import { TestModel, TreeNode } from "../test/test_model";
import { PromiseCompleter } from "../utils";
import { TestFileMappings } from "../utils/test_file_mappings";
import { FlutterDeviceManager } from "./device_manager";
import { SettingsEditorItem } from "./input";
import { InteractiveRefactors } from "./interactive_refactors";
import { ProjectFinder } from "./utils";
import { Context } from "./workspace";
import { WorkspaceContext } from "../workspace";

export class DartDebugSessionInformation {
	public readonly configuration: DebugConfiguration & DartVsCodeLaunchArgs;

	public observatoryUri?: string;

	/*
	* In some environments (for ex. g3), the VM Service/DDS could be running on
	* the end user machine (eg. Mac) while the extension host is an SSH remote
	* (eg. Linux).
	*
	* `vmServiceUri` indicates a URI that is accessible to the extension host.
	* `clientVmServiceUri` indicates a URI that is already accessible on the end
	* user machine without forwarding.
	*/
	public vmServiceUri?: string;
	public clientVmServiceUri?: string;
	public readonly sessionStart: Date = new Date();

	/// Whether the Flutter app has started (if appropriate).
	// TODO(dantup): Decide if we should always set this for Dart too?
	public hasStarted = false;
	public flutterMode: string | undefined;
	public flutterDeviceId: string | undefined;
	public supportsHotReload: boolean | undefined;
	public hasEnded = false;
	public progress: Record<string, ProgressMessage> = {};
	public readonly loadedServiceExtensions: VmServiceExtension[] = [];
	public readonly debuggerType: DebuggerType;
	public readonly projectRootPath: string | undefined;
	constructor(public readonly session: DebugSession) {
		const configuration = this.configuration = session.configuration as DebugConfiguration & DartVsCodeLaunchArgs;
		this.debuggerType = configuration.debuggerType as DebuggerType;
		this.projectRootPath = configuration.projectRootPath;
	}
}

export class ProgressMessage {
	private _isComplete = false;
	constructor(private readonly reporter: Progress<{ message?: string }>, private readonly completer: PromiseCompleter<void>) { }

	public get isComplete(): boolean {
		return this._isComplete;
	}

	public report(message: string): void {
		this.reporter.report({ message });
	}

	public complete(): void {
		this._isComplete = true;
		this.completer.resolve();
	}
}

export interface AddSdkToPathCommandHandler {
	addToPath(sdkType: SdkTypeString, sdkPath: string | undefined): Promise<void>;
	promptToAddToPath(sdkType: SdkTypeString, sdkPath: string): Promise<void>;
}

export interface DebugCommandHandler {
	applyNewDebugOption(): void;
	autoCancelNextInspectWidgetMode: boolean;
	currentDebugOption: DebugOption;
	debugOptions: StatusBarItem;
	getDebugSession(): Promise<{ session: DebugSession } | undefined>;
	handleBreakpointChange(e: BreakpointsChangeEvent): void;
	hasPromptedAboutDebugSettings: boolean;
	isInspectingWidget: boolean;
	setSendLogsToClient(enabled: boolean): void;
	suppressFlutterWidgetErrors: boolean;
	toolingDaemon: Pick<DartToolingDaemon, "getVmServices"> | undefined;
	vmServices: {
		serviceIsRegistered(service: VmService): boolean;
		serviceExtensionIsLoaded(extension: VmServiceExtension): boolean;
		getCurrentServiceExtensionValue(session: unknown, id: VmServiceExtension): Promise<unknown>;
		sendExtensionValue(session: unknown, id: VmServiceExtension, value: unknown): Promise<void>;
	};
	handleDebugSessionStart(session: DebugSession): DartDebugSessionInformation | undefined;
	handleDebugSessionEnd(session: DebugSession): void;
	handleDebugSessionCustomEvent(e: DebugSessionCustomEvent): void;
}

export interface DartCommandHandler {
	getProjectKind(templateName: string): string;
	validateDartProjectName(input: string, folderDir: string): string | undefined;
}

export interface FlutterCommandHandler {
	flutterScreenshotPath?: string;
	runFlutterInFolder(folder: string, args: string[], packageOrFolderDisplayName: string | undefined, alwaysShowOutput: boolean, operationProgress?: OperationProgress, customScript?: CustomScript): Promise<RunProcessResult | undefined>;
	writeDefaultLaunchJson(projectPath: string): void;
	getFlutterTemplates(): Array<QuickPickItem & { template?: FlutterProjectTemplate }>;
	getFlutterCreateSettingsEditMetadata(draft: FlutterCreateSettingsDraft): SettingsEditorItem[];
	promptForNameWithSettings(defaultName: string, folderPath: string, draft: FlutterCreateSettingsDraft): Promise<FlutterProjectNamePromptResult>;
}

export interface ClosingLabelsClient {
	onNotification(type: NotificationType<lsp.ClosingLabelsParams>, handler: (params: lsp.ClosingLabelsParams) => void): IAmDisposable;
	protocol2CodeConverter: {
		asRange(value: lsp.ClosingLabel["range"]): Range;
	};
}

export interface InternalExtensionApi {
	addDependencyCommand: {
		cache: PackageCacheData | undefined;
		readonly hasPendingPackageNameFetchTimeout: boolean;
		readonly isDisposed: boolean;
		getPackageEntries(userInput?: string): PickablePackage[];
		promptForGitRef(): Promise<string | undefined>;
		promptForGitUrl(): PromiseLike<string | undefined>;
		promptForGitPath(): PromiseLike<string | undefined>;
		promptForPackageName(name: string): Promise<string | undefined>;
		promptForPackageInfo(): Promise<string | PickablePackage | undefined>;
		promptForPathPackageInfo(packagePath?: string): Promise<PathPubPackage | undefined>;
	},
	addSdkToPathCommands: AddSdkToPathCommandHandler;
	clearCaches: () => void;
	commandState: {
		numProjectCreationsInProgress: number;
		promptToReloadOnVersionChanges: boolean;
	};
	config: {
		allowAnalytics: boolean;
		analyzerAdditionalArgs: string[];
		analyzerPath: string | undefined;
		analyzerSshHost: string | undefined;
		analyzerVmAdditionalArgs: string[];
		buildRunnerAdditionalArgs: string[];
		closingLabelsPrefix: string;
		closingLabelsTextStyle: string;
		configChangeDebounceDelayMs: number;
		customDartDapPath: string | undefined;
		customFlutterDapPath: string | undefined;
		daemonPort: number | undefined;
		devToolsLocation: { default: "beside" | "active" | "external" | "sidebar" } & Record<string, "beside" | "active" | "external" | "sidebar" | undefined>;
		dynamicTestTracking: boolean;
		enablePub: boolean;
		env: object;
		flutterCreatePlatforms: string[] | undefined;
		flutterGenerateLocalizationsOnSave: "never" | "manual" | "manualIfDirty" | "all" | "allIfDirty";
		flutterHotReloadOnSave: "never" | "manual" | "manualIfDirty" | "all" | "allIfDirty";
		flutterScreenshotPath: string | undefined;
		flutterSdkPath: string | undefined;
		flutterSdkPaths: string[];
		for(uri?: Uri): {
			analysisExcludedFolders: string[];
			hotReloadPatterns: string[];
			runPubGetOnPubspecChanges: "always" | "prompt" | "never";
			testFileMappings: TestFileMappings;
		};
		hasExplicitShowTodosSetting: boolean;
		hotReloadOnSave: "never" | "manual" | "manualIfDirty" | "all" | "allIfDirty";
		previewHotReloadOnSaveWatcher: boolean;
		reload(): void;
		runPubGetOnNestedProjects: "none" | "both" | "above" | "below";
		sdkPath: string | undefined;
		sdkPaths: string[];
		workspaceFlutterSdkPath: string | undefined;
		workspaceGetDartSdkCommand: GetSDKCommandConfig | undefined;
		workspaceGetFlutterSdkCommand: GetSDKCommandConfig | undefined;
		workspaceSdkPath: string | undefined;
	};
	context: Context;
	currentAnalysis: () => Promise<void>;
	interactiveRefactors: InteractiveRefactors | undefined;
	isInTestFileThatHasImplementation: boolean;
	isInImplementationFileThatCanHaveTest: boolean;
	dartCapabilities: DartCapabilities;
	dartCommands: DartCommandHandler;
	dartTaskProvider: {
		provideTasks(): Promise<Task[]>;
		resolveTask(task: Task): Promise<Task>;
	};
	debugAdapterDescriptorFactory: { descriptorForType(debuggerType: DebuggerType): DebugAdapterDescriptor },
	debugCommands: DebugCommandHandler;
	devTools: {
		start(silent?: boolean): Promise<string | undefined>;
		devtoolsUrl: Thenable<string> | undefined;
		readonly dtdUri: Promise<string | undefined> | undefined;
		devToolsEmbeddedViews: Record<string, Array<{
			session: DartDebugSessionInformation | undefined;
			openedAutomatically: boolean;
			reload(): void;
			unload?(): void;
			dispose(): void;
		}> | undefined>;
		getDevToolsLocation(pageId: string | undefined | null): "beside" | "active" | "external" | "sidebar";
		handleDebugSessionEnd(session: DebugSession): void;
		handleEagerActivationAndStartup(workspaceContext: DartWorkspaceContext): Promise<void>;
		isPageAvailable(hasSession: boolean, page: DevToolsPage): boolean;
		promptForExtensionRecommendations(): Promise<void>;
		reconnectDisconnectedEmbeddedViews(session: DartDebugSessionInformation & { vmServiceUri: string }): Promise<void>;
		reloadEmbeddedViews(): void;
		routeIdForPage(page: DevToolsPage | undefined | null): string | undefined;
		spawn(session: (DartDebugSessionInformation & { vmServiceUri: string }) | undefined, options: Record<string, unknown>, forceShow: boolean): Promise<{ url: string; dispose: () => void } | undefined>;
		urlFor(page: string): Promise<string | undefined>;
	};
	trackerFactories: unknown;
	debugProvider: DebugConfigurationProvider;
	dynamicDebugProvider: DebugConfigurationProvider;
	initialDebugProvider: DebugConfigurationProvider;
	debugSessions: DartDebugSessionInformation[];
	deviceManager: FlutterDeviceManager | undefined;
	envUtils: {
		openInBrowser(url: string, logger?: Logger): Promise<boolean>;
		exposeUrl(urlString: string, logger?: unknown): Promise<string>;
	};
	fileTracker: {
		getOutlineFor(uri: Uri): lsp.Outline | undefined;
		getFlutterOutlineFor(uri: Uri): lsp.FlutterOutline | undefined;
		waitForOutline(document: TextDocument, token?: CancellationToken): Promise<lsp.Outline | undefined>;
		waitForOutlineWithLength(document: TextDocument, token?: CancellationToken): Promise<lsp.Outline | undefined>;
		waitForFlutterOutlineWithLength?: (document: TextDocument, token?: CancellationToken) => Promise<lsp.FlutterOutline | undefined>;
	};
	flutterCapabilities: FlutterCapabilities;
	flutterCommands: FlutterCommandHandler;
	flutterDaemon: (IFlutterDaemon & {
		handleMessage(message: string): Promise<void>;
		hasShownStartupError: boolean;
		processExit: Promise<ProcessExitCodes>;
		startTime: Date | undefined;
		startupReporter: Progress<{ message?: string; increment?: number }> | undefined;
	}) | undefined;
	flutterUiGuideDecorations?: {
		buildDecorations(doc: TextDocument, tabSize: number, guidesByLine: Record<number, Array<{ start: { line: number; character: number }; end: { line: number; character: number } }>>, color: ThemeColor): DecorationOptions[];
		buildFromOutline(editor: TextEditor, outline: lsp.FlutterOutline | undefined): void;
		buildFromUpdatedGuides(doc: TextDocument, guides: Array<{ start: { line: number; character: number }; end: { line: number; character: number } }>): void;
		dispose(): void;
		renderGuides(editor: TextEditor, guides: Array<{ start: { line: number; character: number }; end: { line: number; character: number } }>): void;
		tracker: { dispose(): void } | undefined;
	};
	getFolderToRunCommandIn: (logger: Logger, placeHolder: string, options?: { selection?: Uri; flutterOnly?: boolean; onlyShowWorkspaceRoots?: boolean }) => Promise<string | undefined>;
	getProjectSelection: (logger: Logger, placeHolder: string) => Promise<string[] | undefined>;
	getLogHeader: () => string;
	getOutputChannel: (name: string) => OutputChannel;
	getOutputChannelNames: () => string[];
	getToolEnv: () => Record<string, string>;
	handleNewProjects: () => Promise<void>;
	initialAnalysis: Promise<void>;
	logger: EmittingLogger;
	analyzer: Analyzer;
	nextAnalysis: () => Promise<void>;
	packageCommands: {
		fetchPackagesOrPrompt(uri: Uri | undefined, options?: { alwaysPrompt?: boolean, upgradeOnSdkChange?: boolean }): Promise<void>;
		getPackagesForUri(uri: Uri, operationProgress?: OperationProgress): Promise<RunProcessResult | undefined>;
		handlePubspecChange(uri: Uri): void;
		runPub(args: string[], selection: Uri | undefined, alwaysShowOutput?: boolean, operationProgress?: OperationProgress, options?: { onlyShowWorkspaceRoots?: boolean }): Promise<RunProcessResult | undefined>;
		runPubGetWithRelatives(allProjectFolders: string[], triggeredProjectUri: Uri): Promise<void>;
		upgradePackagesForUri(uri: Uri, operationProgress?: OperationProgress): Promise<RunProcessResult | undefined>;
	},
	packagesTreeProvider: TreeDataProvider<TreeItem> & { deps?: PubDeps, packageMapLoader?: PackageMapLoader, projectFinder?: ProjectFinder };
	pubGlobal: {
		installIfRequired(options: { packageName?: string; packageID: string; moreInfoLink?: string; requiredVersion?: string; updateSilently?: boolean; skipOptionalUpdates?: boolean; silent?: boolean; }): Promise<string | undefined>;
		checkVersionStatus(packageID: string, installedVersion: string | undefined, requiredVersion?: string): Promise<VersionStatus>;
		getInstalledVersion(packageName: string, packageID: string): Promise<string | undefined>;
		uninstall(packageID: string): Promise<void>;
	};
	safeToolSpawn: (workingDirectory: string | undefined, binPath: string, args: string[], envOverrides?: Record<string, string | undefined>) => SpawnedProcess;
	showUserPrompts: () => Promise<void>;
	testController: {
		controller: TestController;
		coverageProfile: TestRunProfile;
		runTests(debug: boolean, includeCoverage: boolean, request: TestRunRequest, token: CancellationToken): Promise<void>;
		registerTestRun(dartCodeDebugSessionID: string, run: TestRun, { wasStartedByTestRunner }: { wasStartedByTestRunner: boolean }): void;
		appendOutputForSession(dartCodeDebugSessionID: string | undefined, message: string): void;
		getLatestData(test: TestItem): TreeNode | undefined,
		handleDebugSessionStart(e: DebugSession): void,
		handleDebugSessionEnd(e: DebugSession): void,
		coverageParser: CoverageParser,
	} | undefined;
	testCoordinator: TestSessionCoordinator;
	testDiscoverer: { excludedFolders: Set<string> | undefined, forceUpdate(uri: Uri): void, ensureSuitesDiscovered(): Promise<void>, testDiscoveryPerformed: Promise<void> | undefined },
	testModel: TestModel;
	testNameFilterHintTrackerFactory: DebugAdapterTrackerFactory;
	toolingDaemon: DartToolingDaemon | undefined;
	webClient: WebClient;
	workspaceContext: DartWorkspaceContext;
	// Only available in test runs.
	createAddDependencyCommandForTest?: (extensionStorageUri?: Uri) => InternalExtensionApi["addDependencyCommand"] & IAmDisposable & {
		readonly currentFetchPromise: Promise<void> | undefined;
		readonly initialLoadPromise: Promise<void>;
	};
	createClosingLabelsDecorations?: (client: ClosingLabelsClient) => IAmDisposable;
	createFlutterDaemonForTest?: (options?: { isolateLogger?: boolean; portFromLocalExtension?: number }) => {
		daemon: NonNullable<InternalExtensionApi["flutterDaemon"]>;
		dispose(): Promise<void>;
	};
	createFlutterProjectWatcher?: () => IAmDisposable;
	createGenerateLocalizationsOnSaveHandler?: () => IAmDisposable;
	createHotReloadOnSaveHandler?: () => IAmDisposable & { readonly hasFileSystemWatcher: boolean };
	createWidgetPreviewManagerForTest?: (options: {
		location: "sidebar" | "beside";
		behavior: "startEagerly" | "startLazily";
		dtdUri?: Promise<string | undefined>;
		devtoolsServerUri?: Promise<string | undefined>;
		getDevToolsServerUri?: () => Promise<string | undefined> | undefined;
		tempWorkingDirectory?: string;
	}) => IAmDisposable & {
		showPreview(): Promise<void>;
	};
	createToolingDaemonForTest?: (options?: { withDeviceManager?: boolean }) => {
		daemon: DartToolingDaemon;
		dispose(): void;
	};
	ensureFlutterInitialized?: (target: { flutterSdkPath: string } | { initScript: string }) => Promise<void>;
	extensionApiModel?: {
		readonly analyzer: unknown;
		readonly projectFinder: unknown;
		readonly sdkCommands: unknown;
		readonly sdks: Sdks | undefined;
		setSdks(sdks: Sdks | undefined): void;
	};
	getExperiments?: (logger: Logger, workspaceContext: WorkspaceContext, context: Context) => unknown;
	hotReloadOnSaveHandler?: {
		readonly hasFileSystemWatcher: boolean;
	};
	mcpServerProvider?: McpServerDefinitionProvider;
	sdkUtils?: {
		findDartSdk(folders: string[]): SdkSearchResults;
		findFlutterSdk(folders: string[]): SdkSearchResults;
		handleMissingSdks(workspaceContext: WorkspaceContext): void;
		hasShownActivationFailure: boolean;
		runCustomGetSDKCommand(command: GetSDKCommandConfig, sdkConfigName: "dart.getDartSdkCommand" | "dart.getFlutterSdkCommand", isWorkspaceSetting: boolean): Promise<GetSDKCommandResult>;
		scanWorkspace(): Promise<WorkspaceContext>;
		searchPaths(paths: string[], executableFilename: string, postFilter?: (s: string) => boolean): SdkSearchResults;
		showDartActivationFailure(commandToReRun?: string): void;
		showFlutterActivationFailure(commandToReRun?: string): void;
		showFluttersDartSdkActivationFailure(): void;
		showSdkActivationFailure(
			sdkType: SdkTypeString,
			search: (path: string[]) => SdkSearchResults,
			downloadUrl: string,
			saveSdkPath: (path: string) => Thenable<void>,
			commandToReRun?: string,
		): Promise<void>;
	},
	setupSdkVersionWatcher?: (dartSdkPath: string) => Promise<IAmDisposable | undefined>;
	webViewsForTest?: {
		createFlutterDtdSidebar(): IAmDisposable;
		createLegacyPostMessageSidebar(): IAmDisposable;
		createPropertyEditor(): IAmDisposable;
		createSidebarDevTools(page: DevToolsPage): IAmDisposable & {
			setUrls(urls: { viewUrl: string; authUrls: string[] | undefined }, forceShow: boolean): Promise<void>;
			unload(): void;
			reload(): void;
		};
		createWidgetPreviewEmbeddedView(previewUrls: Promise<{ viewUrl: string; authUrls: string[] | undefined } | undefined>, pageTitle: string): IAmDisposable & { show(): void };
		createWidgetPreviewSidebarView(previewUrls?: Promise<{ viewUrl: string; authUrls: string[] | undefined } | undefined>): IAmDisposable & {
			show(): void;
			setPendingUrls(previewUrls: Promise<{ viewUrl: string; authUrls: string[] | undefined } | undefined>): void;
			setUrls(urls: { viewUrl: string; authUrls: string[] | undefined }): void;
			showMessage(title: string, body: string, showRetry?: boolean): void;
			readonly onDidRetry: Event<void>;
		};
	};
}

export interface FlutterSampleSnippet {
	readonly sourcePath: string;
	readonly sourceLine: number;
	readonly package: string;
	readonly library: string;
	readonly element: string;
	readonly id: string;
	readonly file: string;
	readonly description: string;
}

export interface OperationProgress {
	progressReporter: Progress<{ message?: string; increment?: number }>;
	cancellationToken: CancellationToken;
}
