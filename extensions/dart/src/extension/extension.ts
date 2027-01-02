import * as os from "os";
import * as path from "path";
import * as process from "process";
import * as vs from "vscode";
import { DartCapabilities } from "../../../../src/shared/capabilities/dart";
import { FlutterCapabilities } from "../../../../src/shared/capabilities/flutter";
import { ExtensionRestartReason, dartCodeConfigurationPathEnvironmentVariableName, dartPlatformName, defaultDartCodeConfigurationPath, fiveSecondsInMs, flutterExtensionIdentifier, isDartCodeTestRun, isMac, platformDisplayName, setFlutterDev, showLogAction } from "../../../../src/shared/constants";
import { DART_PLATFORM_NAME, DART_PROJECT_LOADED, FLUTTER_PROJECT_LOADED, FLUTTER_PROPERTY_EDITOR_SUPPORTED_CONTEXT, FLUTTER_SUPPORTS_ATTACH, GO_TO_IMPORTS_SUPPORTED_CONTEXT, IS_RUNNING_LOCALLY_CONTEXT, OBSERVATORY_SUPPORTED_CONTEXT, PROJECT_LOADED, SDK_IS_PRE_RELEASE, WEB_PROJECT_LOADED } from "../../../../src/shared/constants.contexts";
import { LogCategory } from "../../../../src/shared/enums";
import { WebClient } from "../../../../src/shared/fetch";
import { DartWorkspaceContext, FlutterSdks, FlutterWorkspaceContext, IAmDisposable, IAmDisposableAsync, Logger, WritableWorkspaceConfig } from "../../../../src/shared/interfaces";
import { EmittingLogger, RingLog, captureLogs, logToConsole } from "../../../../src/shared/logging";
import { PubApi } from "../../../../src/shared/pub/api";
import { internalApiSymbol } from "../../../../src/shared/symbols";
import { TestSessionCoordinator } from "../../../../src/shared/test/coordinator";
import { TestModel } from "../../../../src/shared/test/test_model";
import { disposeAll, disposeAllAsync, withTimeout } from "../../../../src/shared/utils";
import { fsPath, getRandomInt } from "../../../../src/shared/utils/fs";
import { runWhenReadyOrAfterTimeout } from "../../../../src/shared/utils/promises";
import { AutoLaunch } from "../../../../src/shared/vscode/autolaunch";
import { DART_LANGUAGE, DART_MODE } from "../../../../src/shared/vscode/constants";
import { FlutterDeviceManager } from "../../../../src/shared/vscode/device_manager";
import { PublicDartExtensionApi } from "../../../../src/shared/vscode/extension_api";
import { extensionVersion, isDevExtension } from "../../../../src/shared/vscode/extension_utils";
import { InternalExtensionApi } from "../../../../src/shared/vscode/interfaces";
import { McpTools } from "../../../../src/shared/vscode/mcp";
import { locateBestProjectRoot } from "../../../../src/shared/vscode/project";
import { getPubWorkspaceFolderOrPackageFolderPath } from "../../../../src/shared/vscode/pub";
import { DartFileUriLinkProvider } from "../../../../src/shared/vscode/terminal/file_uri_link_provider";
import { DartPackageUriLinkProvider } from "../../../../src/shared/vscode/terminal/package_uri_link_provider";
import { checkForStandardDartSdkUpdates } from "../../../../src/shared/vscode/update_check";
import { DartUriHandler } from "../../../../src/shared/vscode/uri_handlers/uri_handler";
import { ProjectFinder, clearCaches, createWatcher, envUtils, getDartWorkspaceFolders, hostKind, isRunningLocally, warnIfPathCaseMismatch } from "../../../../src/shared/vscode/utils";
import { Context } from "../../../../src/shared/vscode/workspace";
import { WorkspaceContext } from "../../../../src/shared/workspace";
import { LspAnalyzer, setAnalysisServerStartReason } from "./analysis/analyzer";
import { FileChangeWarnings } from "./analysis/file_change_warnings";
import { Analytics } from "./analytics";
import { PublicDartExtensionApiImpl, extensionApiModel } from "./api/extension_api";
import { FlutterDartPadSamplesCodeLensProvider } from "./code_lens/flutter_dartpad_samples";
import { MainCodeLensProvider } from "./code_lens/main_code_lens_provider";
import { TestCodeLensProvider } from "./code_lens/test_code_lens_provider";
import { AddDependencyCommand } from "./commands/add_dependency";
import { AddSdkToPathCommands } from "./commands/add_sdk_to_path";
import { AnalyzerCommands } from "./commands/analyzer";
import { getOutputChannel, getOutputChannelNames } from "./commands/channels";
import { DartCommands } from "./commands/dart";
import { DebugCommands, debugSessions } from "./commands/debug";
import { EditCommands } from "./commands/edit";
import { FlutterCommands } from "./commands/flutter";
import { LoggingCommands } from "./commands/logging";
import { OpenInOtherEditorCommands } from "./commands/open_in_other_editors";
import { PackageCommands } from "./commands/packages";
import { commandState, SdkCommands, setupSdkVersionWatcher } from "./commands/sdk";
import { SettingsCommands } from "./commands/settings";
import { TestCommands, isInImplementationFileThatCanHaveTest, isInTestFileThatHasImplementation } from "./commands/test";
import { config } from "./config";
import { DartTaskProvider } from "./dart/dart_task_provider";
import { HotReloadOnSaveHandler } from "./dart/hot_reload_save_handler";
import { VsCodeDartToolingDaemon } from "./dart/tooling_daemon";
import { FlutterIconDecorations } from "./decorations/flutter_icon_decorations";
import { FlutterUiGuideDecorations } from "./decorations/flutter_ui_guides_decorations";
import { DiagnosticReport } from "./diagnostic_report";
import { KnownExperiments, getExperiments } from "./experiments";
import { setUpDaemonMessageHandler } from "./flutter/daemon_message_handler";
import { FlutterDaemon } from "./flutter/flutter_daemon";
import { FlutterProjectWatcher } from "./flutter/flutter_project_watcher";
import { FlutterTaskProvider } from "./flutter/flutter_task_provider";
import { GenerateLocalizationsOnSaveHandler } from "./flutter/generate_localizations_on_save_handler";
import { WidgetPreviewEmbeddedView, WidgetPreviewSidebarView } from "./flutter/widget_preview/webviews";
import { FlutterWidgetPreviewManager } from "./flutter/widget_preview/widget_preview_manager";
import { LspClosingLabelsDecorations } from "./lsp/closing_labels_decorations";
import { LspGoToAugmentationCommand, LspGoToAugmentedCommand, LspGoToImportsCommand, LspGoToLocationCommand, LspGoToSuperCommand } from "./lsp/go_to";
import { TestDiscoverer } from "./lsp/test_discoverer";
import { DartLanguageConfiguration } from "./providers/dart_language_configuration";
import { DartDebugDefaultExceptionPauseModeFactory } from "./providers/debug_adapter_default_exception_pause_mode";
import { DartDebugAdapterDescriptorFactory } from "./providers/debug_adapter_descriptor_factory";
import { DartDebugForcedAnsiColorSupportFactory } from "./providers/debug_adapter_forced_ansi_color_support";
import { DartDebugForcedDebugModeFactory } from "./providers/debug_adapter_forced_debug_mode_factory";
import { DartDebugForcedSingleThreadFactory } from "./providers/debug_adapter_forced_single_thread";
import { DartDebugAdapterGlobalEvaluationContextFactory } from "./providers/debug_adapter_global_evaluation_context_factory";
import { DartDebugAdapterHexViewFactory } from "./providers/debug_adapter_hex_view_factory";
import { DartDebugAdapterLaunchStatusFactory } from "./providers/debug_adapter_launch_status_factory";
import { DartDebugAdapterLoggerFactory } from "./providers/debug_adapter_logger_factory";
import { DartDebugAdapterRemoveErrorShowUserFactory } from "./providers/debug_adapter_remove_error_showUser_factory";
import { DartDebugTestNameFilterHintFactory } from "./providers/debug_adapter_test_name_filter_hint_factory";
import { DebugConfigProvider, DynamicDebugConfigProvider, InitialLaunchJsonDebugConfigProvider } from "./providers/debug_config_provider";
import { DartMcpServerDefinitionProvider } from "./providers/mcp_server_definition_provider";
import { SnippetCompletionItemProvider } from "./providers/snippet_completion_item_provider";
import { PubGlobal } from "./pub/global";
import { ExtensionRecommentations } from "./recommendations/recommendations";
import { DevToolsManager } from "./sdk/dev_tools/manager";
import { ensureFlutterInitialized, FlutterInitializationTarget } from "./sdk/flutter";
import { StatusBarVersionTracker } from "./sdk/status_bar_version_tracker";
import { SdkUtils } from "./sdk/utils";
import { VsCodeTestController } from "./test/vs_test_controller";
import { handleNewProjects, showUserPrompts as showUserPromptsImpl } from "./user_prompts";
import * as util from "./utils";
import { promptToReloadExtension } from "./utils";
import { addToLogHeader, clearLogHeader, getExtensionLogPath, getLogHeader } from "./utils/log";
import { getToolEnv, resetToolEnv, safeToolSpawn, setFlutterRoot, setupToolEnv } from "./utils/processes";
import { getFolderToRunCommandIn, getProjectSelection } from "./utils/vscode/projects";
import { FlutterPostMessageSidebar } from "./views/devtools/legacy_post_message_sidebar/sidebar";
import { PropertyEditor } from "./views/devtools/property_editor";
import { FlutterDtdSidebar } from "./views/devtools/sidebar";
import { SidebarDevTools } from "./views/devtools/sidebar_devtools";
import { DartPackagesProvider } from "./views/packages_view";

let maybeAnalyzer: LspAnalyzer | undefined;
let flutterDaemon: FlutterDaemon | undefined;
let deviceManager: FlutterDeviceManager | undefined;
const dartCapabilities = DartCapabilities.empty;
const flutterCapabilities = FlutterCapabilities.empty;

let maybeAnalytics: Analytics | undefined;
const extensionTotalSessionStart = Date.now(); // Set for overall session.
let extensionThisSessionStart = extensionTotalSessionStart; // Reset during every activation.

let previousSettingsObject: Record<string, string | number | boolean | undefined> | undefined;
let pendingConfigReloadTimer: NodeJS.Timeout | undefined;
let startupPackageCheck: IAmDisposable | undefined;
let pendingSdkConfigChangeTimestamp: number | undefined;
let reloadPromise: Promise<void> | undefined;
let experiments: KnownExperiments;

const loggers: IAmDisposableAsync[] = [];
let ringLogger: IAmDisposable | undefined;
const logger = new EmittingLogger();
let extensionLog: IAmDisposableAsync | undefined;
let currentExtensionLogPath: string | undefined;
const exportedApi: PublicDartExtensionApi & { [internalApiSymbol]?: InternalExtensionApi } = new PublicDartExtensionApiImpl();

const basePrivateApi = {
	clearCaches,
	commandState,
	config,
	createClosingLabelsDecorations: (client) => new LspClosingLabelsDecorations(client),
	createGenerateLocalizationsOnSaveHandler: () => new GenerateLocalizationsOnSaveHandler(),
	createHotReloadOnSaveHandler: () => new HotReloadOnSaveHandler(),
	dartCapabilities,
	debugSessions,
	ensureFlutterInitialized: (target: FlutterInitializationTarget) => ensureFlutterInitialized(logger, target),
	envUtils,
	extensionApiModel,
	flutterCapabilities,
	getExperiments,
	getFolderToRunCommandIn,
	getLogHeader,
	getOutputChannel,
	getOutputChannelNames,
	getProjectSelection,
	getToolEnv,
	handleNewProjects: () => handleNewProjects(logger),
	get isInImplementationFileThatCanHaveTest() { return isInImplementationFileThatCanHaveTest; },
	get isInTestFileThatHasImplementation() { return isInTestFileThatHasImplementation; },
	logger,
	safeToolSpawn,
	setupSdkVersionWatcher: (dartSdkPath) => setupSdkVersionWatcher(logger, dartSdkPath),
} satisfies Partial<InternalExtensionApi>;

type SessionPrivateApi = Omit<InternalExtensionApi, keyof typeof basePrivateApi>;

// Keep a running in-memory buffer of last 500 log events we can give to the
// user when something crashed even if they don't have disk-logging enabled.
export const ringLog: RingLog = new RingLog(500);

// A key used to access state tied to this "session" to work around a possible VS Code bug that persists
// state unexpectedly accross sessions.
//
// https://github.com/microsoft/vscode/issues/240207
export const perSessionWebviewStateKey = `webviewState_${(new Date()).getTime()}_${getRandomInt(1, 1000)}`;

export async function activate(context: vs.ExtensionContext, isRestart = false) {
	extensionThisSessionStart = Date.now();

	// Ring logger is only set up once and persists over silent restarts.
	ringLogger ??= logger.onLog((message) => ringLog.log(message, 800));

	if (isDevExtension)
		context.subscriptions.push(logToConsole(logger));

	// Clear any caches, for example projects that we detected. We might be reloading because
	// a Flutter project was added to a Dart-only workspace.
	clearCaches();
	clearSessionState();

	void vs.commands.executeCommand("setContext", IS_RUNNING_LOCALLY_CONTEXT, isRunningLocally);
	buildLogHeaders();
	const newExtensionLogPath = getExtensionLogPath();
	if (extensionLog && currentExtensionLogPath !== newExtensionLogPath) {
		await tryCleanup(() => extensionLog?.dispose());
		extensionLog = undefined;
	}
	currentExtensionLogPath = newExtensionLogPath;
	extensionLog ??= setupLog(newExtensionLogPath, LogCategory.General, false);

	const webClient = new WebClient(extensionVersion);

	util.logTime("Code called activate");

	// Wire up a reload command that will re-initialise everything.
	// If a reload is requested while a reload is already in progress, coalesce into
	// `reloadPromise` so we don't run `deactivate`/`activate` in parallel or spawn a
	// new set of processes only to immediately tear them down again.
	context.subscriptions.push(vs.commands.registerCommand("_dart.reloadExtension", (reason?: ExtensionRestartReason, data?: string) => {
		if (reloadPromise) {
			logger.info(`Skipping overlapping extension reload (${reason}, ${data}) because a reload is already in progress.`);
			return reloadPromise;
		}
		reloadPromise = (async () => {
			try {
				reason ??= ExtensionRestartReason.Unknown;
				logger.warn(`Performing extension reload (${reason}, ${data})...`);
				maybeAnalytics?.logExtensionRestart(reason, data);
				setAnalysisServerStartReason(reason);
				await deactivate(true, reason);
				await disposeAllAsync(context.subscriptions);
				maybeAnalytics = undefined;
				await activate(context, true);
				logger.info("Done reloading extension!");
			} finally {
				reloadPromise = undefined;
			}
		})();
		return reloadPromise;
	}));

	// Configure if using flutter-dev.
	setFlutterDev(config.useFlutterDev);

	previousSettingsObject = getSettingsThatRequireRestart();

	util.logTime();
	const analytics = new Analytics(logger);
	maybeAnalytics = analytics;
	// Push after creating so disposeAllAsync(context.subscriptions) cleans up Analytics after deactivate() logs deactivation telemetry.
	context.subscriptions.push(analytics);

	// Helper to set the tool env using current analytics/env settings.
	const setEnvHelper = () => setupToolEnv({ suppressAnalytics: analytics.isSuppressed, envOverrides: config.env });
	setEnvHelper(); // Set initial values.

	// Rebuild toolEnv when related config changes. This needs to be set up before the SDK search, since it
	// is what causes the config reload when the SDK paths are selected during "Locate SDK".
	context.subscriptions.push(vs.workspace.onDidChangeConfiguration((e) => {
		config.reload();
		if (e.affectsConfiguration("dart.env") || e.affectsConfiguration("dart.allowAnalytics") || e.affectsConfiguration("telemetry.telemetryLevel"))
			setEnvHelper();
	}));

	const sdkUtils = new SdkUtils(logger, context, analytics);
	const workspaceContextUnverified = await sdkUtils.scanWorkspace();
	extensionApiModel.setSdks(workspaceContextUnverified.sdks);
	analytics.workspaceContext = workspaceContextUnverified;
	setEnvHelper(); // analytics.workspaceContext could affect suppression.
	util.logTime("initWorkspace");

	// Set up log files.
	setupLog(config.analyzerLogFile, LogCategory.Analyzer);
	setupLog(config.flutterDaemonLogFile, LogCategory.FlutterDaemon);
	setupLog(config.flutterWidgetPreviewLogFile, LogCategory.FlutterWidgetPreview);
	setupLog(config.toolingDaemonLogFile, LogCategory.DartToolingDaemon);
	setupLog(config.devToolsLogFile, LogCategory.DevTools);

	if (!workspaceContextUnverified.sdks.dart || (workspaceContextUnverified.hasAnyFlutterProjects && !workspaceContextUnverified.sdks.flutter)) {
		// Don't set anything else up; we can't work like this!
		setPrivateApi();
		sdkUtils.handleMissingSdks(workspaceContextUnverified);
		return;
	}

	const workspaceContext = workspaceContextUnverified as DartWorkspaceContext;
	const extContext = Context.for(context, logger, workspaceContext);
	const sdks = workspaceContext.sdks;
	const writableConfig = workspaceContext.config as WritableWorkspaceConfig;

	// TODO(dantup): This is legacy and should be removed.
	void vs.commands.executeCommand("setContext", SDK_IS_PRE_RELEASE, sdks.isPreReleaseSdk);


	// Record the Flutter SDK path for FLUTTER_ROOT which will be used in the tool env.
	if (workspaceContext.hasAnyFlutterProjects && workspaceContext.sdks.flutter) {
		setFlutterRoot(workspaceContext.sdks.flutter);
		setEnvHelper(); // Update
	}

	const rebuildLogHeaders = () => buildLogHeaders(logger, workspaceContext);

	// Add the PATHs to the Terminal environment so if the user runs commands
	// there they match the versions (and can be resolved, if not already on PATH).
	//
	// We do not set other env vars (such as the `DASH__` vars, or anything else
	// that ends up in toolEnv) because the terminal is just considered a
	// terminal.
	if (config.addSdkToTerminalPath) {
		const baseSdk = workspaceContext.hasAnyFlutterProjects
			? sdks.flutter
			: sdks.dart;
		const envPathPrefix = [baseSdk, "bin", path.delimiter].join(path.sep);
		context.environmentVariableCollection.prepend("PATH", envPathPrefix);
	} else {
		// Since the value persists (which we want, so upon reload we don't miss
		// any terminals that were already restored before we activated), we need
		// to explicitly remove the path when the setting is disabled.
		context.environmentVariableCollection.clear();
	}

	// TODO: Move these capabilities into WorkspaceContext.
	if (sdks.dartVersion) {
		dartCapabilities.version = sdks.dartVersion;
		analytics.sdkVersion = sdks.dartVersion;
		void checkForStandardDartSdkUpdates(logger, config, workspaceContext, webClient);
	}

	if (sdks.flutterVersion) {
		flutterCapabilities.version = sdks.flutterVersion;
		analytics.flutterSdkVersion = sdks.flutterVersion;

		// If we're going to pass the DevTools URL to Flutter, we need to eagerly start it
		// so it's already running.
		if (workspaceContext.hasAnyFlutterProjects && config.shareDevToolsWithFlutter) {
			writableConfig.startDevToolsServerEagerly = true;
		}
	}

	try {
		if (!experiments)
			experiments = getExperiments(logger, workspaceContext, extContext);
	} catch (e) {
		logger.error(e);
	}

	// Build log headers now we know analyzer type.
	rebuildLogHeaders();

	// Show the SDK version in the status bar.
	if (sdks.dartVersion)
		context.subscriptions.push(new StatusBarVersionTracker(workspaceContext));

	void vs.commands.executeCommand("setContext", GO_TO_IMPORTS_SUPPORTED_CONTEXT, dartCapabilities.supportsGoToImports);
	void vs.commands.executeCommand("setContext", OBSERVATORY_SUPPORTED_CONTEXT, dartCapabilities.supportsObservatory);

	// Fire up Flutter daemon if required.
	if (workspaceContext.hasAnyFlutterProjects && sdks.flutter) {
		let runIfNoDevices;
		let hasRunNoDevicesMessage = false;
		let portFromLocalExtension;
		if (workspaceContext.config.forceFlutterWorkspace && workspaceContext.config.restartMacDaemonMessage) {
			runIfNoDevices = () => {
				if (!hasRunNoDevicesMessage) {
					const instruction = workspaceContext.config.restartMacDaemonMessage;
					void promptToReloadExtension(logger, {
						prompt: `${instruction} (Settings currently expect port: ${config.daemonPort}.)`,
						buttonText: `Reopen this workspace`,
						restartReason: ExtensionRestartReason.RestartMacDaemonMessage,
					});
					hasRunNoDevicesMessage = true;
				}
			};
		}

		if (workspaceContext.config.forceFlutterWorkspace && !isRunningLocally) {
			let resultFromLocalExtension = null;

			const command = vs.commands.executeCommand<string>("flutter-local-device-exposer.startDaemon", { script: workspaceContext.config.flutterToolsScript?.script, command: "expose_devices", workingDirectory: workspaceContext.config.flutterSdkHome });

			try {
				resultFromLocalExtension = await withTimeout(command, `The local extension to expose devices timed out. ${workspaceContext.config.localDeviceCommandAdviceMessage ?? ""}`, 10);
			} catch (e) {
				// Command won't be available if dartlocaldevice isn't installed.
				logger.error(e);
			}
			if (resultFromLocalExtension !== null) {
				const resultMessage = resultFromLocalExtension.toString();
				const results = /Device daemon is available on remote port: (\d+)/i.exec(resultMessage);
				if (results !== null && results?.length > 1) {
					portFromLocalExtension = parseInt(results[1]);
				} else if (resultMessage !== null) {
					const displayError = `The local extension to expose devices failed: ${resultMessage}. ${workspaceContext.config.localDeviceCommandAdviceMessage ?? ""}`;
					void vs.window.showErrorMessage(displayError);
				}
			}
		}

		flutterDaemon = new FlutterDaemon(logger, analytics, workspaceContext as FlutterWorkspaceContext, flutterCapabilities, runIfNoDevices, portFromLocalExtension);
		deviceManager = new FlutterDeviceManager(logger, flutterDaemon, config, workspaceContext, extContext, runIfNoDevices, portFromLocalExtension, util.getExcludedFolders);
		context.subscriptions.push(deviceManager);
		context.subscriptions.push(flutterDaemon);

		setUpDaemonMessageHandler(logger, context, flutterDaemon);
		flutterDaemon.start();
		// Exposed for use in user-tasks.
		context.subscriptions.push(vs.commands.registerCommand("flutter.getSelectedDeviceId", () => deviceManager?.currentDevice?.id));

		context.subscriptions.push(vs.commands.registerCommand("flutter.selectDevice", deviceManager.showDevicePicker.bind(deviceManager)));
		context.subscriptions.push(vs.commands.registerCommand("flutter.launchEmulator", deviceManager.promptForAndLaunchEmulator.bind(deviceManager)));
	}

	if (workspaceContext.config.forceFlutterWorkspace && isRunningLocally && isMac && workspaceContext.config.localMacWarningMessage) {
		void vs.window.showInformationMessage(workspaceContext.config.localMacWarningMessage.toString());
	}

	const addSdkToPathCommands = new AddSdkToPathCommands(logger, context, workspaceContext, analytics);
	context.subscriptions.push(addSdkToPathCommands);
	const projectFinder = new ProjectFinder(logger, util.getExcludedFolders);
	const pubApi = new PubApi(webClient);
	const pubGlobal = new PubGlobal(logger, extContext, sdks, pubApi);
	const sdkCommands = new SdkCommands(logger, extContext, workspaceContext, dartCapabilities);
	const dartCommands = new DartCommands(logger, extContext, workspaceContext, sdkUtils, dartCapabilities, analytics);
	const flutterCommands = new FlutterCommands(logger, extContext, workspaceContext, sdkUtils, dartCapabilities, flutterCapabilities, deviceManager, analytics);
	const packageCommands = new PackageCommands(logger, extContext, workspaceContext, dartCapabilities);
	const addDependencyCommand = new AddDependencyCommand(logger, extContext, workspaceContext, dartCapabilities, pubApi, analytics);
	context.subscriptions.push(sdkCommands);
	context.subscriptions.push(dartCommands);
	context.subscriptions.push(flutterCommands);
	context.subscriptions.push(packageCommands);
	context.subscriptions.push(addDependencyCommand);

	// Handle new projects before creating the analyer to avoid a few issues with
	// showing errors while packages are fetched, plus issues like
	// https://github.com/Dart-Code/Dart-Code/issues/2793 which occur if the analyzer
	// is created too early.
	if (!isRestart)
		await handleNewProjects(logger);

	// Dart Tooling Daemon.
	// Set the working directory to the first Dart project's folder (or first workspace folder) as a workaround
	// for https://github.com/dart-lang/sdk/issues/64641 because DTD uses its working directory as the project root,
	// and otherwise it would inherit whatever the CWD was when VS Code was launched (which could be a different
	// project if we used File -> Open).
	const dartWorkspaceFolders = getDartWorkspaceFolders();
	const dtdWorkingDirectory = workspaceContext.firstDartProject
		?? (dartWorkspaceFolders.length ? fsPath(dartWorkspaceFolders[0].uri) : undefined);
	const dartToolingDaemon = dartCapabilities.supportsToolingDaemon && !workspaceContext.config.disableDartToolingDaemon
		? new VsCodeDartToolingDaemon(context, logger, sdks, dartCapabilities, dtdWorkingDirectory, deviceManager)
		: undefined;
	void dartToolingDaemon?.dtdUri.then((uri) => extensionApiModel.setDtdUri(uri));

	// Fire up the analyzer process.
	const analyzer = new LspAnalyzer(logger, sdks, dartCapabilities, workspaceContext, dartToolingDaemon, analytics);
	maybeAnalyzer = analyzer;
	context.subscriptions.push(analyzer);

	// Set up the extension API.
	extensionApiModel.setAnalyzer(analyzer);
	extensionApiModel.setProjectFinder(projectFinder);
	extensionApiModel.setSdkCommands(sdkCommands);

	void analyzer.onReady.then(() => {
		if (config.analyzerVmServicePort) {
			void vs.window.showInformationMessage("The Dart Analysis server is running with the debugger accessible. Unset the dart.analyzerVmServicePort setting when no longer required.");
		}
	});

	// Log analysis server first analysis completion time when it completes.
	let analysisStartTime: Date;
	const analysisCompleteEvents = analyzer.onAnalysisStatusChange((status) => {
		// Analysis started for the first time.
		if (status.isAnalyzing && !analysisStartTime) {
			analysisStartTime = new Date();
		}

		// Analysis ends for the first time.
		if (!status.isAnalyzing && analysisStartTime) {
			analysisCompleteEvents.dispose();
		}
	});

	// Set up providers.
	// TODO: Do we need to push all these to subscriptions?!
	context.subscriptions.push(new LspClosingLabelsDecorations(analyzer.client));

	if (config.showMainCodeLens) {
		const codeLensProvider = new MainCodeLensProvider(logger, analyzer);
		context.subscriptions.push(codeLensProvider);
		context.subscriptions.push(vs.languages.registerCodeLensProvider(DART_MODE, codeLensProvider));
	}
	if (config.showTestCodeLens) {
		const codeLensProvider = new TestCodeLensProvider(logger, analyzer);
		context.subscriptions.push(codeLensProvider);
		context.subscriptions.push(vs.languages.registerCodeLensProvider(DART_MODE, codeLensProvider));
	}
	if (config.showDartPadSampleCodeLens && sdks.flutter) {
		const codeLensProvider = new FlutterDartPadSamplesCodeLensProvider(logger, analyzer, sdks as FlutterSdks);
		context.subscriptions.push(codeLensProvider);
		context.subscriptions.push(vs.languages.registerCodeLensProvider(DART_MODE, codeLensProvider));
	}

	const loggingCommands = new LoggingCommands(logger, context.logPath, workspaceContext);
	context.subscriptions.push(loggingCommands);


	const extensionRecommendations = new ExtensionRecommentations(logger, analytics, extContext);

	const devTools = new DevToolsManager(logger, extContext, analytics, dartToolingDaemon, dartCapabilities, flutterCapabilities, extensionRecommendations);
	context.subscriptions.push(devTools);

	// Initialize Widget Preview if enabled+supported.
	const flutterSdk = workspaceContext.sdks.flutter;
	const flutterWidgetPreviewBehavior = config.flutterWidgetPreview;
	if (flutterWidgetPreviewBehavior !== "disabled"
		&& (
			// Preview enabled and supportsWidgetPreview (3.36)
			(config.experimentalFlutterWidgetPreview && flutterCapabilities.supportsWidgetPreview) ||
			// Or supportsWidgetPreviewByDefault (3.38 beta)
			flutterCapabilities.supportsWidgetPreviewByDefault
		)
		&& flutterSdk
		&& vs.workspace.workspaceFolders?.length) {
		// TODO(dantup): Support multiple projects better.
		// https://github.com/flutter/flutter/issues/173550
		const firstFlutterProject = workspaceContext.firstFlutterProject;
		if (firstFlutterProject) {
			const flutterProjectOrWorkspace = getPubWorkspaceFolderOrPackageFolderPath(firstFlutterProject);
			context.subscriptions.push(new FlutterWidgetPreviewManager(logger, flutterSdk, dartToolingDaemon?.dtdUri, () => workspaceContext.config.startDevToolsServerEagerly ? devTools?.devtoolsUrl : undefined, flutterProjectOrWorkspace, config.flutterWidgetPreviewLocation, flutterWidgetPreviewBehavior));
		}
	}

	// Debug commands.
	const debugCommands = new DebugCommands(logger, analyzer.fileTracker, extContext, workspaceContext, dartCapabilities, flutterCapabilities, devTools, loggingCommands, dartToolingDaemon);
	context.subscriptions.push(debugCommands);
	dartToolingDaemon?.debugCommandsCompleter.resolve(debugCommands);

	// Task handlers.
	const dartTaskProvider = new DartTaskProvider(logger, context, sdks);
	context.subscriptions.push(vs.tasks.registerTaskProvider(DartTaskProvider.type, dartTaskProvider));
	if (workspaceContext.hasAnyFlutterProjects)
		context.subscriptions.push(vs.tasks.registerTaskProvider(FlutterTaskProvider.type, new FlutterTaskProvider(logger, context, sdks, flutterCapabilities)));

	// Snippets are language-specific
	context.subscriptions.push(vs.languages.registerCompletionItemProvider(DART_MODE, new SnippetCompletionItemProvider("snippets/dart.json", () => true)));
	context.subscriptions.push(vs.languages.registerCompletionItemProvider(DART_MODE, new SnippetCompletionItemProvider("snippets/flutter.json", (uri) => util.isInsideFlutterProject(uri))));

	context.subscriptions.push(DartLanguageConfiguration.register(DART_LANGUAGE));

	context.subscriptions.push(new FileChangeWarnings());
	context.subscriptions.push(new DiagnosticReport(logger, workspaceContext, rebuildLogHeaders));

	util.logTime("All other stuff before debugger..");

	const testModel = new TestModel(
		logger,
		workspaceContext,
		config,
		() => (vs.workspace.workspaceFolders ?? []).map((wf) => ({ name: wf.name, uri: wf.uri, path: fsPath(wf.uri) })),
		(projectPath: string) => {
			const wf = vs.workspace.getWorkspaceFolder(vs.Uri.file(projectPath));
			return wf ? { name: wf.name, uri: wf.uri, path: fsPath(wf.uri) } : undefined;
		}
	);
	const testCoordinator = new TestSessionCoordinator(logger, testModel, analyzer.fileTracker);
	const testDiscoverer = new TestDiscoverer(logger, analyzer.fileTracker, testModel);
	context.subscriptions.push(testDiscoverer);
	const vsCodeTestController = vs.tests?.createTestController !== undefined // Feature-detect for Theia
		? new VsCodeTestController(logger, testModel, testDiscoverer)
		: undefined;
	if (vsCodeTestController)
		context.subscriptions.push(vsCodeTestController);
	context.subscriptions.push(
		testCoordinator,
		vs.debug.onDidStartDebugSession((session) => {
			vsCodeTestController?.handleDebugSessionStart(session);
			testCoordinator.handleDebugSessionStart(session.id, session.configuration.dartCodeDebugSessionID as string | undefined, session.configuration.cwd as string | undefined);
		}),
		vs.debug.onDidReceiveDebugSessionCustomEvent((e) => {
			// Record coverage before forwarding test notifications in case custom events arrive
			// ahead of onDidStartDebugSession (https://github.com/microsoft/vscode/issues/71651).
			if (e.event === "dart.testNotification")
				vsCodeTestController?.handleDebugSessionStart(e.session);
			testCoordinator.handleDebugSessionCustomEvent(e.session.id, e.session.configuration.dartCodeDebugSessionID as string | undefined, e.event, e.body, e.session.configuration.cwd as string | undefined);
		}),
		vs.debug.onDidTerminateDebugSession((session) => {
			testCoordinator.handleDebugSessionEnd(session.id, session.configuration.dartCodeDebugSessionID as string | undefined);
			vsCodeTestController?.handleDebugSessionEnd(session);
		}),
		vs.workspace.onDidChangeConfiguration((e) => {
			if (e.affectsConfiguration("dart.showSkippedTests"))
				testModel.handleSkippedTestsConfigChange();
		}),
	);

	new AnalyzerCommands(context, logger, analyzer, analytics);

	// Set up debug stuff.
	const debugProvider = new DebugConfigProvider(logger, workspaceContext, pubGlobal, testModel, flutterDaemon, deviceManager, devTools, flutterCapabilities);
	context.subscriptions.push(vs.debug.registerDebugConfigurationProvider("dart", debugProvider));

	// Debug trackers
	const globalEvaluationContext = new DartDebugAdapterGlobalEvaluationContextFactory();
	context.subscriptions.push(vs.debug.registerDebugAdapterTrackerFactory("dart", globalEvaluationContext));
	const hexFormatter = new DartDebugAdapterHexViewFactory(logger);
	context.subscriptions.push(hexFormatter);
	context.subscriptions.push(vs.debug.registerDebugAdapterTrackerFactory("dart", hexFormatter));
	const forcedDebugMode = new DartDebugForcedDebugModeFactory();
	context.subscriptions.push(vs.debug.registerDebugAdapterTrackerFactory("dart", forcedDebugMode));
	const forcedAnsiColors = new DartDebugForcedAnsiColorSupportFactory();
	context.subscriptions.push(vs.debug.registerDebugAdapterTrackerFactory("dart", forcedAnsiColors));
	const forcedSingleThread = new DartDebugForcedSingleThreadFactory();
	context.subscriptions.push(vs.debug.registerDebugAdapterTrackerFactory("dart", forcedSingleThread));
	const removeErrorShowUser = new DartDebugAdapterRemoveErrorShowUserFactory();
	context.subscriptions.push(vs.debug.registerDebugAdapterTrackerFactory("dart", removeErrorShowUser));
	const launchStatus = new DartDebugAdapterLaunchStatusFactory();
	context.subscriptions.push(vs.debug.registerDebugAdapterTrackerFactory("dart", launchStatus));
	const defaultExceptionPauseMode = new DartDebugDefaultExceptionPauseModeFactory();
	context.subscriptions.push(vs.debug.registerDebugAdapterTrackerFactory("dart", defaultExceptionPauseMode));
	const testNameFilterHint = new DartDebugTestNameFilterHintFactory(vsCodeTestController);
	context.subscriptions.push(vs.debug.registerDebugAdapterTrackerFactory("dart", testNameFilterHint));
	// Logger goes last, so it logs any mutations made by the above.
	const debugLogger = new DartDebugAdapterLoggerFactory(logger);
	context.subscriptions.push(vs.debug.registerDebugAdapterTrackerFactory("dart", debugLogger));
	const trackerFactories = [globalEvaluationContext, hexFormatter, forcedDebugMode, forcedAnsiColors, forcedSingleThread, removeErrorShowUser, launchStatus, defaultExceptionPauseMode, testNameFilterHint, debugLogger];

	const debugAdapterDescriptorFactory = new DartDebugAdapterDescriptorFactory(analytics, sdks, logger, extContext, workspaceContext);
	context.subscriptions.push(vs.debug.registerDebugAdapterDescriptorFactory("dart", debugAdapterDescriptorFactory));
	// Also the providers for the initial configs.
	const initialDebugProvider = new InitialLaunchJsonDebugConfigProvider(logger, workspaceContext);
	const dynamicDebugProvider = new DynamicDebugConfigProvider(logger, deviceManager);
	if (vs.DebugConfigurationProviderTriggerKind) { // Temporary workaround for GitPod/Theia not having this enum.
		context.subscriptions.push(vs.debug.registerDebugConfigurationProvider("dart", initialDebugProvider, vs.DebugConfigurationProviderTriggerKind.Initial));
		context.subscriptions.push(vs.debug.registerDebugConfigurationProvider("dart", dynamicDebugProvider, vs.DebugConfigurationProviderTriggerKind.Dynamic));
	}

	const flutterUiGuideDecorations = workspaceContext.hasAnyFlutterProjects && config.previewFlutterUiGuides
		? new FlutterUiGuideDecorations(analyzer)
		: undefined;
	if (flutterUiGuideDecorations)
		context.subscriptions.push(flutterUiGuideDecorations);

	if (workspaceContext.hasAnyFlutterProjects && config.flutterGutterIcons)
		context.subscriptions.push(new FlutterIconDecorations(logger, analyzer));

	// Handle config changes so we can reanalyze if necessary.
	context.subscriptions.push(vs.workspace.onDidChangeConfiguration((e) => debouncedHandleConfigurationChange(e)));

	// Wire up handling of On-Save handlers.
	const hotReloadOnSaveHandler = new HotReloadOnSaveHandler();
	context.subscriptions.push(hotReloadOnSaveHandler);
	if (workspaceContext.hasAnyFlutterProjects && sdks.flutter) {
		context.subscriptions.push(new GenerateLocalizationsOnSaveHandler());
	}

	// Register URI handler.
	context.subscriptions.push(vs.window.registerUriHandler(new DartUriHandler(flutterCapabilities)));

	context.subscriptions.push(new OpenInOtherEditorCommands(logger, sdks));
	context.subscriptions.push(new SettingsCommands());
	context.subscriptions.push(new TestCommands(logger, workspaceContext, vsCodeTestController));
	context.subscriptions.push(new LspGoToLocationCommand(analyzer));
	context.subscriptions.push(new LspGoToSuperCommand(analyzer));
	context.subscriptions.push(new LspGoToAugmentedCommand(analyzer));
	context.subscriptions.push(new LspGoToAugmentationCommand(analyzer));
	context.subscriptions.push(new LspGoToImportsCommand(analyzer));

	// Set up commands for Dart editors.
	context.subscriptions.push(new EditCommands());

	const packageLinkProvider = new DartPackageUriLinkProvider(
		logger,
		workspaceContext,
		locateBestProjectRoot,
		util.getExcludedFolders,
		config.projectSearchDepth,
	);
	const fileLinkProvider = new DartFileUriLinkProvider();
	if (vs.window.registerTerminalLinkProvider) { // Workaround for GitPod/Theia not having this.
		context.subscriptions.push(vs.window.registerTerminalLinkProvider(packageLinkProvider));
		context.subscriptions.push(vs.window.registerTerminalLinkProvider(fileLinkProvider));
	}

	if (vs.languages.registerDocumentLinkProvider) {
		context.subscriptions.push(vs.languages.registerDocumentLinkProvider({ scheme: "vscode-test-data" }, packageLinkProvider));
		context.subscriptions.push(vs.languages.registerDocumentLinkProvider({ scheme: "vscode-test-data" }, fileLinkProvider));
	}

	// Register our view providers.
	const dartPackagesProvider = new DartPackagesProvider(logger, projectFinder, workspaceContext);
	context.subscriptions.push(dartPackagesProvider);
	const packagesTreeView = vs.window.createTreeView("dartDependencyTree", { treeDataProvider: dartPackagesProvider });
	context.subscriptions.push(packagesTreeView);

	if (dartToolingDaemon && dartCapabilities.supportsDevToolsDtdSidebar)
		context.subscriptions.push(new FlutterDtdSidebar(devTools, dartCapabilities, logger));
	else
		context.subscriptions.push(new FlutterPostMessageSidebar(devTools, deviceManager, dartCapabilities, logger));

	let mcpServerProvider: DartMcpServerDefinitionProvider | undefined;
	if (vs.lm.registerMcpServerDefinitionProvider) {
		try {
			mcpServerProvider = new DartMcpServerDefinitionProvider(sdks, dartCapabilities);
			context.subscriptions.push(mcpServerProvider);
			context.subscriptions.push(vs.lm.registerMcpServerDefinitionProvider("dart-sdk-mcp-servers", mcpServerProvider));
		} catch (e) {
			// This is required to swallow the exception on VS Code v1.100 and prevent failure to activate.
			// https://github.com/Dart-Code/Dart-Code/issues/5573
			logger.warn("Failed to register MCP server provider, ignoring - see https://github.com/Dart-Code/Dart-Code/issues/5573");
			logger.warn(e);
		}
	}
	if (vs.lm.registerTool as unknown) { // Since we didn't bump the min VS Code version, check for this explicitly.
		try {
			context.subscriptions.push(new McpTools(dartCapabilities, dartToolingDaemon));
		} catch (e) {
			// This is required to swallow the exception on older VS Code versions
			// and prevent failure to activate.
			// https://github.com/Dart-Code/Dart-Code/issues/5570
			logger.warn("Failed to register LM Tool, ignoring - see https://github.com/Dart-Code/Dart-Code/issues/5570");
			logger.warn(e);
		}
	}

	if (dartToolingDaemon && (dartCapabilities.supportsDevToolsPropertyEditor || config.experimentalPropertyEditor)) {
		void vs.commands.executeCommand("setContext", FLUTTER_PROPERTY_EDITOR_SUPPORTED_CONTEXT, true);
		context.subscriptions.push(new PropertyEditor(devTools, dartCapabilities, logger));
	} else {
		void vs.commands.executeCommand("setContext", FLUTTER_PROPERTY_EDITOR_SUPPORTED_CONTEXT, false);
	}

	context.subscriptions.push(vs.commands.registerCommand("dart.package.openFile", (filePath: string) => {
		if (!filePath) return;

		vs.workspace.openTextDocument(filePath).then((document) => {
			void vs.window.showTextDocument(document, { preview: true });
		}, (error) => logger.error(error));
	}));

	// Warn the user if they've opened a folder with mismatched casing.
	if (vs.workspace.workspaceFolders?.length) {
		for (const wf of vs.workspace.workspaceFolders) {
			if (warnIfPathCaseMismatch(logger, fsPath(wf.uri), "the open workspace folder", "re-open the folder using the File Open dialog"))
				break;
		}
	}

	// Prompt user for any special config we might want to set.
	const showUserPrompts = () => showUserPromptsImpl(logger, extContext, webClient, analytics, workspaceContext, dartCapabilities, extensionRecommendations);
	if (!isRestart && !isDartCodeTestRun)
		void showUserPrompts();

	// Turn on all the commands.
	setCommandVisiblity(true, workspaceContext);
	void vs.commands.executeCommand("setContext", DART_PLATFORM_NAME, dartPlatformName);

	// Prompt for pub get/upgrade if required.
	function checkForPackages() {
		startupPackageCheck?.dispose();
		startupPackageCheck = undefined;
		// Don't prompt for package updates in the Fuchsia tree/Dart SDK repo.
		if (workspaceContext.config.disableAutomaticPub)
			return;
		void packageCommands.fetchPackagesOrPrompt(undefined, { alwaysPrompt: true, upgradeOnSdkChange: true });
	}
	// Defer the initial package check until initial analysis completes (or a short fallback
	// timeout elapses, e.g. on large workspaces or if the analyzer fails to start) so it does
	// not compete with the LSP startup handshake.
	startupPackageCheck?.dispose();
	startupPackageCheck = undefined;
	if (!workspaceContext.config.disableAutomaticPub) {
		startupPackageCheck = runWhenReadyOrAfterTimeout(analyzer.onInitialAnalysis, fiveSecondsInMs, () => {
			if (!analyzer.isDisposed)
				checkForPackages();
		});
		context.subscriptions.push(startupPackageCheck);
	}

	// If we're not already in Flutter mode, watch for Flutter projects being added.
	if (!workspaceContext.hasAnyFlutterProjects)
		context.subscriptions.push(new FlutterProjectWatcher(logger, workspaceContext));

	// Begin activating dependant packages.
	if (workspaceContext.shouldLoadFlutterExtension) {
		const flutterExtension = vs.extensions.getExtension(flutterExtensionIdentifier);
		if (flutterExtension) {
			logger.info(`Activating Flutter extension for ${workspaceContext.workspaceTypeDescription} project...`);
			// Do NOT await this.. the Flutter extension needs to wait for the Dart extension to finish activating
			// so that it can call its exported API, therefore we'll deadlock if we wait for the Flutter extension
			// to finish activating.
			void flutterExtension.activate()
				// Then rebuild log because it includes whether we activated Flutter.
				.then(() => rebuildLogHeaders(), (e) => logger.error(e));
		}
	}

	if (!isRestart)
		analytics.logExtensionActivated();

	// Handle changes to the workspace.
	// Set the roots, handling project changes that might affect SDKs.
	context.subscriptions.push(vs.workspace.onDidChangeWorkspaceFolders(async () => {
		// First check if something changed that will affect our SDK, in which case
		// we'll perform a silent restart so that we do new SDK searches.
		const newWorkspaceContext = await sdkUtils.scanWorkspace();
		if (
			newWorkspaceContext.hasAnyFlutterProjects !== workspaceContext.hasAnyFlutterProjects
			|| newWorkspaceContext.hasProjectsInFuchsiaTree !== workspaceContext.hasProjectsInFuchsiaTree
		) {
			void util.promptToReloadExtension(logger, { restartReason: ExtensionRestartReason.ChangeWorkspaceFolders });
			return;
		}

		workspaceContext.events.onPackageMapChange.fire();
		checkForPackages();
	}));

	context.subscriptions.push(createWatcher("**/.dart_tool/package_config.json", workspaceContext.events.onPackageMapChange));
	workspaceContext.events.onPackageMapChange.fire();

	context.subscriptions.push(workspaceContext.events.onPackageMapChange.listen(() => clearCaches()));

	// Use || so an empty environment variable still falls back to defaultDartCodeConfigurationPath.
	const dartCodeConfigurationPath = process.env[dartCodeConfigurationPathEnvironmentVariableName] || defaultDartCodeConfigurationPath; // eslint-disable-line @typescript-eslint/prefer-nullish-coalescing
	context.subscriptions.push(new AutoLaunch(dartCodeConfigurationPath, logger, deviceManager));

	// Only expose the private APIs during test runs. These are not for use by other extensions, but
	// by our tests to access the internals of things that aren't otherwise exposed.
	setPrivateApi({
		addDependencyCommand,
		addSdkToPathCommands,
		analyzer,
		context: extContext,
		createAddDependencyCommandForTest: (extensionStorageUri) => new AddDependencyCommand(logger, extContext, workspaceContext, dartCapabilities, pubApi, analytics, extensionStorageUri),
		createFlutterDaemonForTest: workspaceContext.hasAnyFlutterProjects && sdks.flutter
			? (options?: { isolateLogger?: boolean; portFromLocalExtension?: number }) => {
				const subscriptions: IAmDisposable[] = [];
				const daemonLogger = options?.isolateLogger ? new EmittingLogger() : logger;
				const daemon = new FlutterDaemon(daemonLogger, analytics, workspaceContext as FlutterWorkspaceContext, flutterCapabilities, undefined, options?.portFromLocalExtension);
				if (options?.isolateLogger)
					setUpDaemonMessageHandler(daemonLogger, { subscriptions }, daemon);
				daemon.start();
				return {
					daemon,
					dispose: async () => {
						disposeAll(subscriptions);
						if (options?.isolateLogger)
							daemonLogger.dispose();
						await daemon.dispose();
					},
				};
			}
			: undefined,
		createFlutterProjectWatcher: () => new FlutterProjectWatcher(logger, workspaceContext),
		createToolingDaemonForTest: dartCapabilities.supportsToolingDaemon
			? (options?: { withDeviceManager?: boolean }) => {
				const daemon = new VsCodeDartToolingDaemon(
					{ subscriptions: [] },
					logger,
					sdks,
					dartCapabilities,
					dtdWorkingDirectory,
					options?.withDeviceManager ? deviceManager : undefined,
					false,
				);
				return {
					daemon,
					dispose: () => daemon.dispose(),
				};
			}
			: undefined,
		createWidgetPreviewManagerForTest: sdks.flutter
			? (options) => {
				const flutterSdkPath = sdks.flutter;
				if (!flutterSdkPath)
					throw new Error("Flutter SDK is required");
				const firstFlutterProject = workspaceContext.firstFlutterProject;
				const firstWorkspaceFolder = vs.workspace.workspaceFolders?.[0];
				const defaultWorkingDir = firstFlutterProject
					? getPubWorkspaceFolderOrPackageFolderPath(firstFlutterProject)
					: (firstWorkspaceFolder ? fsPath(firstWorkspaceFolder.uri) : "");
				return new FlutterWidgetPreviewManager(
					logger,
					flutterSdkPath,
					options.dtdUri ?? dartToolingDaemon?.dtdUri,
					options.getDevToolsServerUri ?? (() => options.devtoolsServerUri ?? (workspaceContext.config.startDevToolsServerEagerly ? devTools?.devtoolsUrl : undefined)),
					options.tempWorkingDirectory ?? defaultWorkingDir,
					options.location,
					options.behavior,
				);
			}
			: undefined,
		currentAnalysis: () => withTimeout(analyzer.onCurrentAnalysisComplete, "In-progress analysis did not complete", 120),
		dartCommands,
		dartTaskProvider,
		debugAdapterDescriptorFactory,
		debugCommands,
		debugProvider,
		devTools,
		deviceManager,
		dynamicDebugProvider,
		fileTracker: analyzer.fileTracker,
		flutterCommands,
		flutterDaemon,
		flutterUiGuideDecorations,
		hotReloadOnSaveHandler,
		initialAnalysis: analyzer.onInitialAnalysis,
		initialDebugProvider,
		interactiveRefactors: analyzer.refactors,
		mcpServerProvider,
		nextAnalysis: () => withTimeout(analyzer.onNextAnalysisComplete, "Next analysis did not complete", 120),
		packageCommands,
		packagesTreeProvider: dartPackagesProvider,
		pubGlobal,
		sdkUtils,
		showUserPrompts,
		testController: vsCodeTestController,
		testCoordinator,
		testDiscoverer,
		testModel,
		testNameFilterHintTrackerFactory: testNameFilterHint,
		toolingDaemon: dartToolingDaemon,
		trackerFactories,
		webClient,
		webViewsForTest: {
			createFlutterDtdSidebar: () => new FlutterDtdSidebar(devTools, dartCapabilities, logger),
			createLegacyPostMessageSidebar: () => new FlutterPostMessageSidebar(devTools, deviceManager, dartCapabilities, logger),
			createPropertyEditor: () => new PropertyEditor(devTools, dartCapabilities, logger),
			createSidebarDevTools: (page) => new SidebarDevTools(page, devTools, dartCapabilities, logger),
			createWidgetPreviewEmbeddedView: (previewUrls, pageTitle) => new WidgetPreviewEmbeddedView(logger, previewUrls, pageTitle),
			createWidgetPreviewSidebarView: (previewUrls) => new WidgetPreviewSidebarView(() => { }, previewUrls),
		},
		workspaceContext,
	});

	return exportedApi;
}

function setupLog(logFile: string | undefined, category: LogCategory, autoDispose = true) {
	if (logFile) {
		const fileLogger = captureLogs(logger, logFile, getLogHeader(), config.maxLogLineLength, [category]);
		if (autoDispose)
			loggers.push(fileLogger);
		return fileLogger;
	}
}

function buildLogHeaders(headerLogger?: Logger, workspaceContext?: WorkspaceContext) {
	clearLogHeader();
	addToLogHeader(() => `Dart Code extension: ${extensionVersion}`);
	addToLogHeader(() => {
		const ext = vs.extensions.getExtension(flutterExtensionIdentifier);
		if (!ext)
			return "Flutter extension: not installed";
		const packageJson = ext.packageJSON as { version?: string };
		return `Flutter extension: ${packageJson.version} (${ext.isActive ? "" : "not "}activated)`;
	});
	addToLogHeader(() => ``);
	addToLogHeader(() => `App: ${vs.env.appName}`);
	if (vs.env.appHost)
		addToLogHeader(() => `App Host: ${vs.env.appHost}`);
	if (vs.env.remoteName)
		addToLogHeader(() => `Remote: ${vs.env.remoteName}`);
	if (hostKind)
		addToLogHeader(() => `Host Kind: ${hostKind}`);
	addToLogHeader(() => `Version: ${platformDisplayName} ${vs.version}`);
	if (workspaceContext) {
		addToLogHeader(() => ``);
		addToLogHeader(() => `Workspace type: ${workspaceContext.workspaceTypeDescription} (LSP)${vs.workspace.workspaceFolders && vs.workspace.workspaceFolders.length > 1 ? " (Multiroot)" : ""}`);
		addToLogHeader(() => `Workspace name: ${vs.workspace.name}`);
		const sdks = workspaceContext.sdks;
		addToLogHeader(() => ``);
		addToLogHeader(() => `Dart (${sdks.dartVersion}): ${sdks.dart}`);
		const deviceInfo = deviceManager?.currentDevice ? `${deviceManager?.currentDevice?.name} (${deviceManager?.currentDevice?.platform}/${deviceManager?.currentDevice?.platformType})` : `No device`;
		addToLogHeader(() => `Flutter (${sdks.flutterVersion}): ${sdks.flutter} (${deviceInfo})`);
	}
	addToLogHeader(() => ``);
	if (process.env.HTTP_PROXY || process.env.NO_PROXY)
		addToLogHeader(() => `HTTP_PROXY: ${process.env.HTTP_PROXY}, NO_PROXY: ${process.env.NO_PROXY}`);

	// Any time the log headers are rebuilt, we should re-log them.
	headerLogger?.info(getLogHeader());
}


function debouncedHandleConfigurationChange(e: vs.ConfigurationChangeEvent) {
	if (e.affectsConfiguration("dart.sdkPath") || e.affectsConfiguration("dart.flutterSdkPath"))
		pendingSdkConfigChangeTimestamp ??= Date.now();
	clearTimeout(pendingConfigReloadTimer);
	pendingConfigReloadTimer = setTimeout(handleConfigurationChange, config.configChangeDebounceDelayMs);
}

function handleConfigurationChange() {
	pendingConfigReloadTimer = undefined;
	const sdkChangeTimestamp = pendingSdkConfigChangeTimestamp ?? Date.now();
	pendingSdkConfigChangeTimestamp = undefined;

	// TODOs
	// SDK
	const prevObject = previousSettingsObject;
	// TODO(dantup): Could we switch this to using `affectsConfiguration`?
	const newObject = getSettingsThatRequireRestart();
	const changedSettingsNames = prevObject
		? Object.keys(prevObject).filter((k) => prevObject[k] !== newObject[k])
		: [];
	previousSettingsObject = newObject;

	if (prevObject && changedSettingsNames.length > 0) {
		logger.warn(`Configuration changed, reloading:`);
		for (const changedSettingsName of changedSettingsNames)
			logger.info(`    Setting ${changedSettingsName} changed from "${prevObject[changedSettingsName]}" to "${newObject[changedSettingsName]}"`);
		changedSettingsNames.sort();

		// If the SDK path changed and it's been < 1s since we started activating, it suggests something may be changing the SDK path automatically and
		// could be negatively affecting performance (we'll start an analysis server, terminate it, start another). In this case, prompt users to try
		// file issues so we can try to track down what's causing it.
		if (changedSettingsNames.includes("sdkPath") || changedSettingsNames.includes("flutterSdkPath")) {
			const sessionDurationMs = sdkChangeTimestamp - extensionThisSessionStart;
			if (sessionDurationMs <= 1500) {
				const ringLogContents = ringLog.toString();
				const tempLogPath = path.join(os.tmpdir(), `log-${getRandomInt(0x1000, 0x10000).toString(16)}.txt`);

				void vs.window.showWarningMessage(`Your SDK path changed unexpectedly during startup. Please review the log and file an issue on GitHub.`, showLogAction).then(async (action) => {
					if (action === showLogAction) {
						const logContents = `
Your SDK path changed unexpectedly during startup.

Please file an issue at https://github.com/Dart-Code/Dart-Code/issues/new?template=BLANK_ISSUE&title=SDK%20path%20changed%20during%20startup

${ringLogContents.split("\n").filter((l) => l.includes("[General]") || l.includes("[Warn]") || l.includes("[Error]")).join("\n")}
						`.trim();
						await util.openLogContents(undefined, logContents, tempLogPath);
					}
				});
			}
		}

		const restartData = getConfigurationChangeRestartData(changedSettingsNames, prevObject, newObject);
		void util.promptToReloadExtension(logger, { restartReason: ExtensionRestartReason.ConfigurationChange, restartData });
	}
}

function getConfigurationChangeRestartData(changedSettingsNames: string[], prevObject: Record<string, string | number | boolean | undefined>, newObject: Record<string, string | number | boolean | undefined>): string {
	const restartData = changedSettingsNames.join(",");
	if (restartData !== "flutterSdkPath")
		return restartData;

	return `${restartData}:${describeSdkPathChange(prevObject.flutterSdkPath, newObject.flutterSdkPath)}`;
}

function describeSdkPathChange(prev: string | number | boolean | undefined, next: string | number | boolean | undefined): string {
	// Change detection uses `!==`, so these should never be equal. If they are, that's a bug in the detection.
	if (prev === next)
		return "unchangedValue";
	if (typeof prev !== "string" && prev !== undefined || typeof next !== "string" && next !== undefined)
		return "unexpectedType";

	// Distinguish undefined from empty, since both are falsy but still trigger a restart.
	if (prev === undefined)
		return next === "" ? "nullToEmpty" : "nullToValue";
	if (next === undefined)
		return prev === "" ? "emptyToNull" : "valueToNull";
	if (prev === "")
		return "emptyToValue";
	if (next === "")
		return "valueToEmpty";

	const isUri = (s: string) => /^file:/i.test(s);
	if (isUri(prev) && !isUri(next))
		return "uriToPath";
	if (!isUri(prev) && isUri(next))
		return "pathToUri";

	const normaliseSlashes = (s: string) => s.replace(/\\/g, "/");
	const stripTrailingSlashes = (s: string) => s.replace(/[\\/]+$/, "");

	if (normaliseSlashes(prev) === normaliseSlashes(next))
		return "sameValueDifferentSlashDirections";
	if (stripTrailingSlashes(prev) === stripTrailingSlashes(next))
		return "sameValueDifferentTrailingSlash";
	if (prev.toLowerCase() === next.toLowerCase())
		return "sameValueDifferentCasing";
	return "differentValues";
}

function getSettingsThatRequireRestart(): Record<string, string | number | boolean | undefined> {
	return {
		sdkPath: config.sdkPath,
		sdkPathsLength: config.sdkPaths?.length,
		analyzerPath: config.analyzerPath,
		analyzerDiagnosticsPort: config.analyzerDiagnosticsPort,
		analyzerVmServicePort: config.analyzerVmServicePort,
		analyzerInstrumentationLogFile: config.analyzerInstrumentationLogFile,
		analyzerSessionLogFile: config.analyzerSessionLogFile,
		analyzerLogFile: config.analyzerLogFile,
		devToolsLogFile: config.devToolsLogFile,
		extensionLogFile: config.extensionLogFile,
		flutterDaemonLogFile: config.flutterDaemonLogFile,
		flutterWidgetPreviewLogFile: config.flutterWidgetPreviewLogFile,
		toolingDaemonLogFile: config.toolingDaemonLogFile,
		analyzerAdditionalArgs: config.analyzerAdditionalArgs?.join(","),
		analyzerVmAdditionalArgs: config.analyzerVmAdditionalArgs?.join(","),
		flutterSdkPath: config.flutterSdkPath,
		flutterSdkPathsLength: config.flutterSdkPaths?.length,
		flutterSelectDeviceWhenConnected: config.flutterSelectDeviceWhenConnected,
		closingLabels: config.closingLabels,
		showMainCodeLens: config.showMainCodeLens,
		showTestCodeLens: config.showTestCodeLens,
		flutterAdbConnectOnChromeOs: config.flutterAdbConnectOnChromeOs,
	};
}

export async function deactivate(isRestart = false, reason: ExtensionRestartReason | undefined): Promise<void> {
	logger.info(`Extension deactivate was called (isRestart: ${isRestart})`);

	// Cancel any pending config-change reload timer and startup package check, and clear
	// `previousSettingsObject` so config-change events firing during deactivation do not
	// schedule another reload.
	clearTimeout(pendingConfigReloadTimer);
	pendingConfigReloadTimer = undefined;
	pendingSdkConfigChangeTimestamp = undefined;
	previousSettingsObject = undefined;
	startupPackageCheck?.dispose();
	startupPackageCheck = undefined;

	// Record session durations.
	const sessionEndTimestamp = Date.now();
	const sessionDurationMs = sessionEndTimestamp - extensionThisSessionStart; // Always record _this_ duration.
	const totalSessionDurationMs = isRestart ? undefined : sessionEndTimestamp - extensionTotalSessionStart; // Only record totals for non-restarts.
	maybeAnalytics?.logExtensionDeactivate({ sessionDurationMs, totalSessionDurationMs, reason });

	extensionApiModel.clear();

	const analyzer = maybeAnalyzer;
	const daemon = flutterDaemon;
	clearSessionState();
	// Clear session-scoped privateApi properties only on permanent deactivation. During a restart,
	// activate() replaces them once ready (or clears them on a missing-SDK early exit); clearing
	// them here would transiently expose undefined (e.g. analyzer) to tests polling for a reload.
	if (!isRestart)
		setPrivateApi();

	const loggersToDispose = [...loggers];
	loggers.length = 0;
	await Promise.allSettled([
		tryCleanup(() => setCommandVisiblity(false)),
		tryCleanup(() => analyzer?.dispose()),
		tryCleanup(() => daemon?.shutdown()),
		tryCleanup(() => vs.commands.executeCommand("setContext", FLUTTER_SUPPORTS_ATTACH, false)),
		...loggersToDispose.map((l) => tryCleanup(() => l.dispose())),
	]);
	logger.info(`Extension cleanup done`);

	// Pump for any log events that might need to be written to the loggers.
	await new Promise((resolve) => setTimeout(resolve, 100));

	if (!isRestart) {
		logger.info(`Closing all loggers...`);
		await new Promise((resolve) => setTimeout(resolve, 50));
		await Promise.allSettled([
			tryCleanup(() => logger.dispose()),
			tryCleanup(() => ringLogger?.dispose()),
			tryCleanup(() => extensionLog?.dispose()),
		]);
		extensionLog = undefined;
		currentExtensionLogPath = undefined;
		maybeAnalytics = undefined;
		await new Promise((resolve) => setTimeout(resolve, 50));
	} else {
		logger.info(`Restarting...`);
		await new Promise((resolve) => setTimeout(resolve, 300));
	}
}

/**
 * Clears session-scoped module state so deactivated or partial-activation instances and `FLUTTER_ROOT`
 * cannot leak across `_dart.reloadExtension` reloads or early missing-SDK exits.
 */
function clearSessionState() {
	maybeAnalyzer = undefined;
	flutterDaemon = undefined;
	deviceManager = undefined;
	resetToolEnv();
}

/**
 * Updates `exportedApi[internalApiSymbol]` in place during test runs.
 * Passing `sessionApi` replaces all own properties with `basePrivateApi` plus `sessionApi`.
 * Omitting `sessionApi` clears session-scoped properties while keeping `basePrivateApi`
 * (or returns early if the object has not been initialized yet).
 */
function setPrivateApi(sessionApi?: SessionPrivateApi) {
	if (!isDartCodeTestRun)
		return;

	const exportedApiRecord = exportedApi as unknown as Record<string, unknown>;
	const existing = exportedApiRecord[internalApiSymbol] as Record<string, unknown> | undefined;
	if (!existing && !sessionApi)
		return;

	const internalApi = existing ?? {};
	exportedApiRecord[internalApiSymbol] = internalApi;
	for (const key of Object.getOwnPropertyNames(internalApi))
		Reflect.deleteProperty(internalApi, key);
	Object.defineProperties(internalApi, Object.getOwnPropertyDescriptors(basePrivateApi));
	if (sessionApi)
		Object.defineProperties(internalApi, Object.getOwnPropertyDescriptors(sessionApi));
}

function setCommandVisiblity(enable: boolean, workspaceContext?: WorkspaceContext) {
	void vs.commands.executeCommand("setContext", PROJECT_LOADED, enable);
	void vs.commands.executeCommand("setContext", DART_PROJECT_LOADED, enable && workspaceContext?.hasAnyStandardDartProjects);
	void vs.commands.executeCommand("setContext", FLUTTER_PROJECT_LOADED, enable && workspaceContext?.hasAnyFlutterProjects);
	void vs.commands.executeCommand("setContext", WEB_PROJECT_LOADED, enable && workspaceContext?.hasAnyWebProjects);
}

/// Calls a cleanup function in a try/catch to ensure we never throw and logs any error to the logger
/// and the console.
async function tryCleanup(f: () => void | Promise<void> | Thenable<void>): Promise<void> {
	try {
		await f();
	} catch (e) {
		try {
			console.error(`Error cleaning up during extension shutdown: ${String(e)}`);
			logger.error(`Error cleaning up during extension shutdown: ${String(e)}`);
		} catch { }
	}
}

