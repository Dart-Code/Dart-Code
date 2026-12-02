import { ConfigurationTarget, Uri, workspace, WorkspaceConfiguration } from "vscode";
import { CustomDevToolsConfig, GetSDKCommandConfig } from "../../../../src/shared/interfaces";
import { NullAsUndefined, nullToUndefined } from "../../../../src/shared/utils";
import { prepareLogFilePath } from "../../../../src/shared/utils/fs";
import { defaultTestFileMappings, TestFileMappings } from "../../../../src/shared/utils/test_file_mappings";
import { resolvePaths } from "../../../../src/shared/vscode/utils";
import { DevToolsLocations, DevToolsLocationsWithDefault } from "./sdk/dev_tools/manager";
import { insertWorkspaceName } from "./utils";

class Config {
	private config: WorkspaceConfiguration;

	// TODO(dantup): We might not need defaults here, they are read from package.json!

	constructor() {
		this.config = workspace.getConfiguration("dart");
	}

	public reload() {
		this.config = workspace.getConfiguration("dart");
	}

	private getConfig<T>(key: string, defaultValue: T): NullAsUndefined<T> {
		const value = this.config.get<T>(key, defaultValue);
		return nullToUndefined(value);
	}

	private getWorkspaceConfig<T>(key: string): NullAsUndefined<T> {
		const c = this.config.inspect<T>(key);

		if (c?.workspaceValue)
			return c.workspaceValue;

		if (c?.workspaceFolderValue) {
			return c.workspaceFolderValue;
		}

		return undefined as NullAsUndefined<T>;
	}

	private hasExplicitSetting(key: string): boolean {
		const result = this.config.inspect(key);
		return result?.globalValue !== undefined
			|| result?.workspaceValue !== undefined
			|| result?.workspaceValue !== undefined;
	}

	private async setConfig<T>(key: string, value: T, target: ConfigurationTarget): Promise<void> {
		await this.config.update(key, value, target);
	}

	private getLogFileConfig(key: string): undefined | string {
		return prepareLogFilePath(insertWorkspaceName(resolvePaths(this.getConfig<null | string>(key, null))));
	}

	private getUnmergedObjectConfig<T extends object>(key: string, defaultValue: T): T {
		const inspected = this.config.inspect<T>(key);
		for (const candidate of [inspected?.workspaceFolderValue, inspected?.workspaceValue, inspected?.globalValue, inspected?.defaultValue]) {
			if (candidate && typeof candidate === "object" && !Array.isArray(candidate))
				return candidate;
		}
		return defaultValue;
	}

	get addSdkToTerminalPath(): boolean { return this.getConfig<boolean>("addSdkToTerminalPath", true); }
	get allowAnalytics(): boolean { return this.getConfig<boolean>("allowAnalytics", true); }
	get allowFlutterForcedDebugMode(): boolean { return this.getConfig<boolean>("allowFlutterForcedDebugMode", true); }
	get allowTestsOutsideTestFolder(): boolean { return this.getConfig<boolean>("allowTestsOutsideTestFolder", false); }
	get analyzerAdditionalArgs(): string[] { return this.getConfig<string[]>("analyzerAdditionalArgs", []); }
	get analyzerDiagnosticsPort(): undefined | number { return this.getConfig<null | number>("analyzerDiagnosticsPort", null); }
	get analyzerInstrumentationLogFile(): undefined | string { return this.getLogFileConfig("analyzerInstrumentationLogFile"); }
	get analyzerSessionLogFile(): undefined | string { return this.getLogFileConfig("analyzerSessionLogFile"); }
	get analyzerLogFile(): undefined | string { return this.getLogFileConfig("analyzerLogFile"); }
	get analyzerPath(): undefined | string { return resolvePaths(this.getConfig<null | string>("analyzerPath", null)); }
	get analyzerSshHost(): undefined | string { return this.getConfig<null | string>("analyzerSshHost", null); }
	get analyzerVmAdditionalArgs(): string[] { return this.getConfig<string[]>("analyzerVmAdditionalArgs", []); }
	get analyzerVmServicePort(): undefined | number { return this.getConfig<null | number>("analyzerVmServicePort", null); }
	get autoImportCompletions(): boolean { return this.getConfig<boolean>("autoImportCompletions", true); }
	get automaticCommentSlashes(): "none" | "tripleSlash" | "all" { return this.getConfig<"none" | "tripleSlash" | "all">("automaticCommentSlashes", "tripleSlash"); }
	get buildRunnerAdditionalArgs(): string[] { return this.getConfig<string[]>("buildRunnerAdditionalArgs", []); }
	get checkForSdkUpdates(): boolean { return this.getConfig<boolean>("checkForSdkUpdates", true); }
	get cliConsole(): "debugConsole" | "terminal" | "externalTerminal" { return this.getConfig<"debugConsole" | "terminal" | "externalTerminal">("cliConsole", "debugConsole"); }
	get closeDevTools(): "never" | "ifOpened" | "always" { return this.getConfig<"never" | "ifOpened" | "always">("closeDevTools", "never"); }
	get closingLabels(): boolean { return this.getConfig<boolean>("closingLabels", true); }
	get closingLabelsPrefix(): string { return this.getConfig<string>("closingLabelsPrefix", " // "); }
	get closingLabelsTextStyle(): string { return this.getConfig<string>("closingLabelsTextStyle", "normal"); }
	get completionBudgetMilliseconds(): number | undefined { return this.getConfig<number | undefined>("completionBudgetMilliseconds", undefined); }
	get coverageExcludePatterns(): string[] { return this.getConfig<string[]>("coverageExcludePatterns", []); }
	get customDartDapPath(): undefined | string { return resolvePaths(this.getConfig<null | string>("customDartDapPath", null)); }
	get customDevToolsUri(): undefined | string { return this.getConfig<undefined | string>("customDevToolsUri", undefined); }
	get customDevTools(): undefined | CustomDevToolsConfig { return this.getConfig<null | CustomDevToolsConfig>("customDevTools", null); }
	get customFlutterDapPath(): undefined | string { return resolvePaths(this.getConfig<null | string>("customFlutterDapPath", null)); }
	get dapLogFile(): undefined | string { return this.getLogFileConfig("dapLogFile"); }
	get daemonPort(): undefined | number { return this.getConfig<null | number>("daemonPort", null); }
	get debugExtensionBackendProtocol(): "sse" | "ws" { return this.getConfig<"sse" | "ws">("debugExtensionBackendProtocol", "ws"); }
	get debugExternalPackageLibraries(): boolean { return this.getConfig<boolean>("debugExternalPackageLibraries", false); }
	get debugSdkLibraries(): boolean { return this.getConfig<boolean>("debugSdkLibraries", false); }
	get defaultExceptionPauseMode(): "none" | "unhandled" | "all" { return this.getConfig<"none" | "unhandled" | "all">("defaultExceptionPauseMode", "unhandled"); }
	get devToolsBrowser(): "chrome" | "default" { return this.getConfig<"chrome" | "default">("devToolsBrowser", "chrome"); }
	get devToolsLocation(): DevToolsLocationsWithDefault {
		const defaultValue: DevToolsLocationsWithDefault = { default: "beside" };
		const configValue = this.getConfig<DevToolsLocations | "beside" | "active" | "external" | "sidebar">("devToolsLocation", defaultValue);
		if (!configValue)
			return defaultValue;

		// Legacy string value.
		if (typeof configValue === "string")
			return { default: configValue };

		// Otherwise, user defined (but force default value).
		return {
			default: "beside", // Ensure default if not user-supplied.
			...configValue,
		};
	}
	get devToolsLogFile(): undefined | string { return this.getLogFileConfig("devToolsLogFile"); }
	get devToolsPort(): undefined | number { return this.getConfig<null | number>("devToolsPort", null); }
	get devToolsReuseWindows(): boolean { return this.getConfig<boolean>("devToolsReuseWindows", true); }
	get devToolsTheme(): "dark" | "light" { return this.getConfig<"dark" | "light">("devToolsTheme", "dark"); }
	get documentation(): undefined | string { return this.getConfig<null | string>("documentation", null); }
	get enablePub(): boolean { return this.getConfig<boolean>("enablePub", true); }
	get enableSdkFormatter(): boolean { return this.getConfig<boolean>("enableSdkFormatter", true); }
	get enableServerSnippets(): boolean { return this.getConfig<boolean>("enableServerSnippets", true); }
	get enableSnippets(): boolean { return this.getConfig<boolean>("enableSnippets", true); }
	get env(): object { return this.getConfig<object>("env", {}); }
	get evaluateToStringInDebugViews(): boolean { return this.getConfig<boolean>("evaluateToStringInDebugViews", true); }

	get mcpServer(): boolean { return this.getConfig<boolean>("mcpServer", true); }
	get mcpServerLogFile(): undefined | string { return this.getLogFileConfig("mcpServerLogFile"); }
	get mcpServerTools(): Record<string, boolean> { return this.getConfig<Record<string, boolean>>("mcpServerTools", {/* defaults from package.json */ }); }

	get experimentalRefactors(): boolean { return this.getConfig<boolean>("experimentalRefactors", false); }
	get interactiveForms(): boolean { return this.getConfig<boolean>("interactiveForms", true); }
	get extensionLogFile(): undefined | string { return this.getLogFileConfig("extensionLogFile"); }
	get flutterAdbConnectOnChromeOs(): boolean { return this.getConfig<boolean>("flutterAdbConnectOnChromeOs", false); }
	get flutterCreateAndroidLanguage(): "java" | "kotlin" { return this.getConfig<"java" | "kotlin">("flutterCreateAndroidLanguage", "kotlin"); }
	get flutterCreateIOSLanguage(): "objc" | "swift" { return this.getConfig<"objc" | "swift">("flutterCreateIOSLanguage", "swift"); }
	get flutterCreateOffline(): boolean { return this.getConfig<boolean>("flutterCreateOffline", false); }
	get flutterCreateOrganization(): undefined | string { return this.getConfig<null | string>("flutterCreateOrganization", null); }
	get flutterCreatePlatforms(): string[] | undefined { return this.getConfig<string[] | undefined>("flutterCreatePlatforms", undefined); }
	get flutterCreatePromptForPlatforms(): boolean { return this.getConfig<boolean>("flutterCreatePromptForPlatforms", true); }
	get flutterCustomEmulators(): Array<{ id: string, name: string, executable: string, args?: string[] }> { return this.getConfig<Array<{ id: string, name: string, executable: string, args?: string[] }>>("flutterCustomEmulators", []); }
	get flutterDaemonLogFile(): undefined | string { return this.getLogFileConfig("flutterDaemonLogFile"); }
	get flutterGenerateLocalizationsOnSave(): "never" | "manual" | "manualIfDirty" | "all" | "allIfDirty" { return this.getConfig<"never" | "manual" | "manualIfDirty" | "all" | "allIfDirty">("flutterGenerateLocalizationsOnSave", "never"); }
	get flutterGutterIcons(): boolean { return this.getConfig<boolean>("flutterGutterIcons", true); }
	get flutterHotReloadOnSave(): "never" | "manual" | "manualIfDirty" | "all" | "allIfDirty" {
		const value = this.getConfig<"never" | "manual" | "manualIfDirty" | "all" | "allIfDirty" | "always" | true | false>("flutterHotReloadOnSave", "manual");
		// Convert the legacy values to new values, if required.
		if (value === true)
			return "manual";
		else if (value === false)
			return "never";
		else if (value === "always")
			return "all";
		else
			return value;
	}
	get flutterRememberSelectedDevice(): boolean { return this.getConfig<boolean>("flutterRememberSelectedDevice", true); }
	get flutterScreenshotPath(): undefined | string { return resolvePaths(this.getConfig<null | string>("flutterScreenshotPath", null)); }
	get flutterSdkPath(): undefined | string { return resolvePaths(this.getConfig<null | string>("flutterSdkPath", null)); }
	get flutterSdkPaths(): string[] { return this.getConfig<string[]>("flutterSdkPaths", []).map(resolvePaths); }
	get flutterSelectDeviceWhenConnected(): boolean { return this.getConfig<boolean>("flutterSelectDeviceWhenConnected", true); }
	get flutterShowEmulators(): "local" | "always" | "never" { return this.getConfig<"local" | "always" | "never">("flutterShowEmulators", "local"); }
	get flutterShowWebServerDevice(): "remote" | "always" { return this.getConfig<"remote" | "always">("flutterShowWebServerDevice", "remote"); }
	get flutterWebRenderer(): "flutter-default" | "canvaskit" | "html" | "auto" { return this.getConfig<"flutter-default" | "canvaskit" | "html" | "auto">("flutterWebRenderer", "flutter-default"); }
	get flutterWidgetPreviewLogFile(): undefined | string { return this.getLogFileConfig("flutterWidgetPreviewLogFile"); }
	get getDartSdkCommand(): undefined | GetSDKCommandConfig { return this.getConfig<null | GetSDKCommandConfig>("getDartSdkCommand", null); }
	get getFlutterSdkCommand(): undefined | GetSDKCommandConfig { return this.getConfig<null | GetSDKCommandConfig>("getFlutterSdkCommand", null); }
	get hotReloadOnSave(): "never" | "manual" | "manualIfDirty" | "all" | "allIfDirty" {
		const value = this.getConfig<"never" | "manual" | "manualIfDirty" | "all" | "allIfDirty" | "always">("hotReloadOnSave", "never");
		if (value === "always")
			return "all";
		else
			return value;
	}
	get hotReloadProgress(): "notification" | "statusBar" { return this.getConfig<"notification" | "statusBar">("hotReloadProgress", "notification"); }
	get includeDependenciesInWorkspaceSymbols(): boolean { return this.getConfig<boolean>("includeDependenciesInWorkspaceSymbols", true); }
	get lspCachingMiddleware(): boolean { return this.getConfig<boolean>("lspCachingMiddleware", true); }
	get lspSnippetTextEdits(): boolean { return this.getConfig<boolean>("lspSnippetTextEdits", true); }
	get maxCompletionItems(): undefined | number { return this.getConfig<null | number>("maxCompletionItems", null); }
	get maxLogLineLength(): number { return this.getConfig<number>("maxLogLineLength", 2000); }
	get normalizeFileCasing(): boolean { return this.getConfig<boolean>("normalizeFileCasing", false); }
	get notifyAnalyzerErrors(): boolean { return this.getConfig<boolean>("notifyAnalyzerErrors", true); }
	get offline(): boolean { return this.getConfig<boolean>("offline", false); }
	get onlyAnalyzeProjectsWithOpenFiles(): boolean { return this.getConfig<boolean>("onlyAnalyzeProjectsWithOpenFiles", false); }
	get openDevTools(): "never" | "flutter" | "always" { return this.getConfig<"never" | "flutter" | "always">("openDevTools", "never"); }
	get openTestView(): Array<"testRunStart" | "testFailure"> { return this.getConfig<Array<"testRunStart" | "testFailure">>("openTestView", ["testRunStart"]); }
	get previewCommitCharacters(): boolean { return this.getConfig<boolean>("previewCommitCharacters", false); }
	get experimentalDtdHandlers(): boolean { return this.getConfig<boolean>("experimentalDtdHandlers", false); }
	get experimentalPropertyEditor(): boolean { return this.getConfig<boolean>("experimentalPropertyEditor", false); }
	get experimentalFlutterWidgetPreview(): boolean { return this.getConfig<boolean>("experimentalFlutterWidgetPreview", false); }
	// TODO(dantup): Consider making this eager by default once more polished.
	get flutterWidgetPreview(): "startEagerly" | "startLazily" | "disabled" { return this.getConfig<"startEagerly" | "startLazily" | "disabled">("flutterWidgetPreview", "startLazily"); }
	get flutterWidgetPreviewLocation(): "beside" | "sidebar" { return this.getConfig<"beside" | "sidebar">("flutterWidgetPreviewLocation", "sidebar"); }
	get dynamicTestTracking(): boolean { return this.getConfig<boolean>("dynamicTestTracking", true); }
	get dtdEditorActiveLocationDelay(): number { return this.getConfig<number>("dtdEditorActiveLocationDelay", 200); }
	get previewFlutterUiGuides(): boolean { return this.getConfig<boolean>("previewFlutterUiGuides", false); }
	get previewFlutterUiGuidesCustomTracking(): boolean { return this.getConfig<boolean>("previewFlutterUiGuidesCustomTracking", false); }
	get previewHotReloadOnSaveWatcher(): boolean { return this.getConfig<boolean>("previewHotReloadOnSaveWatcher", false); }
	get projectSearchDepth(): number { return this.getConfig<number>("projectSearchDepth", 5); }
	get promptToRunIfErrors(): boolean { return this.getConfig<boolean>("promptToRunIfErrors", true); }
	get renameFilesWithClasses(): "never" | "prompt" | "always" { return this.getConfig<"never" | "prompt" | "always">("renameFilesWithClasses", "never"); }
	get runPubGetOnNestedProjects(): "none" | "both" | "above" | "below" { return this.getConfig<"none" | "both" | "above" | "below">("runPubGetOnNestedProjects", "none"); }
	get runPubConcurrently(): boolean { return this.getConfig<boolean>("runPubConcurrently", true); }
	get sdkPath(): undefined | string { return resolvePaths(this.getConfig<null | string>("sdkPath", null)); }
	get sdkPaths(): string[] { return this.getConfig<string[]>("sdkPaths", []).map(resolvePaths); }
	get sdkSwitchingTarget(): "workspace" | "global" { return this.getConfig<"workspace" | "global">("sdkSwitchingTarget", "workspace"); }
	get shareDevToolsWithFlutter(): boolean { return this.getConfig<boolean>("shareDevToolsWithFlutter", true); }
	get showDartPadSampleCodeLens(): boolean { return this.getConfig<boolean>("showDartPadSampleCodeLens", true); }
	get showDebuggerNumbersAsHex(): boolean { return this.getConfig<boolean>("showDebuggerNumbersAsHex", false); }
	get showDevToolsDebugToolBarButtons(): boolean { return this.getConfig<boolean>("showDevToolsDebugToolBarButtons", true); }
	get showExtensionRecommendations(): boolean { return this.getConfig<boolean>("showExtensionRecommendations", true); }
	get showInspectorNotificationsForWidgetErrors(): boolean { return this.getConfig<boolean>("showInspectorNotificationsForWidgetErrors", true); }
	get showMainCodeLens(): boolean { return this.getConfig<boolean>("showMainCodeLens", true); }
	get showSkippedTests(): boolean { return this.getConfig<boolean>("showSkippedTests", true); }
	get showTestCodeLens(): boolean { return this.getConfig<boolean>("showTestCodeLens", true); }
	get showTodos(): boolean | string[] { return this.getConfig<boolean | string[]>("showTodos", true); }
	get testInvocationMode(): "name" | "line" | "auto" { return this.getConfig<"name" | "line" | "auto">("testInvocationMode", "name"); }
	get toolingDaemonLogFile(): undefined | string { return this.getLogFileConfig("toolingDaemonLogFile"); }
	get toolingDaemonAdditionalArgs(): string[] { return this.getConfig<string[]>("toolingDaemonAdditionalArgs", []); }
	get updateImportsOnRename(): boolean { return this.getConfig<boolean>("updateImportsOnRename", true); }
	get useFlutterDev(): boolean { return this.getConfig<boolean>("useFlutterDev", false); }
	get warnWhenEditingFilesInPubCache(): boolean { return this.getConfig<boolean>("warnWhenEditingFilesInPubCache", true); }
	get warnWhenEditingFilesOutsideWorkspace(): boolean { return this.getConfig<boolean>("warnWhenEditingFilesOutsideWorkspace", true); }
	get webDaemonLogFile(): undefined | string { return this.getLogFileConfig("webDaemonLogFile"); }

	// Helpers
	get useDevToolsDarkTheme() { return this.devToolsTheme === "dark"; }
	get openTestViewOnFailure() { return this.openTestView.includes("testFailure"); }
	get openTestViewOnStart() { return this.openTestView.includes("testRunStart"); }

	get workspaceSdkPath(): undefined | string { return resolvePaths(this.getWorkspaceConfig<null | string>("sdkPath")); }
	get workspaceFlutterSdkPath(): undefined | string { return resolvePaths(this.getWorkspaceConfig<null | string>("flutterSdkPath")); }
	get workspaceGetDartSdkCommand(): undefined | GetSDKCommandConfig { return this.getWorkspaceConfig<null | GetSDKCommandConfig>("getDartSdkCommand"); }
	get workspaceGetFlutterSdkCommand(): undefined | GetSDKCommandConfig { return this.getWorkspaceConfig<null | GetSDKCommandConfig>("getFlutterSdkCommand"); }

	get hasExplicitShowTodosSetting(): boolean {
		return this.hasExplicitSetting("showTodos");
	}

	// Options that can be set programatically.
	public setShowDebuggerNumbersAsHex(value: true | undefined): Promise<void> { return this.setConfig("showDebuggerNumbersAsHex", value, ConfigurationTarget.Global); }
	public setCheckForSdkUpdates(value: boolean): Promise<void> { return this.setConfig("checkForSdkUpdates", value, ConfigurationTarget.Global); }
	public setFlutterCreateOrganization(value: string | undefined): Promise<void> { return this.setConfig("flutterCreateOrganization", value, ConfigurationTarget.Global); }
	public setFlutterCreateAndroidLanguage(value: "java" | "kotlin" | undefined): Promise<void> { return this.setConfig("flutterCreateAndroidLanguage", value, ConfigurationTarget.Global); }
	public setFlutterCreateIOSLanguage(value: "objc" | "swift" | undefined): Promise<void> { return this.setConfig("flutterCreateIOSLanguage", value, ConfigurationTarget.Global); }
	public setFlutterCreatePlatforms(value: string[] | undefined): Promise<void> { return this.setConfig("flutterCreatePlatforms", value, ConfigurationTarget.Global); }
	public setFlutterCreatePromptForPlatforms(value: boolean | undefined): Promise<void> { return this.setConfig("flutterCreatePromptForPlatforms", value, ConfigurationTarget.Global); }
	public setFlutterSdkPath(value: string | undefined, target: ConfigurationTarget): Promise<void> { return this.setConfig("flutterSdkPath", value, target); }
	public setGlobalDartSdkPath(value: string): Promise<void> { return this.setConfig("sdkPath", value, ConfigurationTarget.Global); }
	public setGlobalDebugSdkLibraries(value: boolean): Promise<void> { return this.setConfig("debugSdkLibraries", value, ConfigurationTarget.Global); }
	public setGlobalDebugExternalPackageLibraries(value: boolean): Promise<void> { return this.setConfig("debugExternalPackageLibraries", value, ConfigurationTarget.Global); }
	public setGlobalFlutterSdkPath(value: string): Promise<void> { return this.setConfig("flutterSdkPath", value, ConfigurationTarget.Global); }
	public setOffline(value: boolean | undefined): Promise<void> { return this.setConfig("offline", value, ConfigurationTarget.Global); }
	public setOpenDevTools(value: "never" | "flutter" | "always" | undefined): Promise<void> { return this.setConfig("openDevTools", value, ConfigurationTarget.Global); }
	public setShowInspectorNotificationsForWidgetErrors(value: boolean): Promise<void> { return this.setConfig("showInspectorNotificationsForWidgetErrors", value, ConfigurationTarget.Global); }
	public setShowTodos(value: boolean, target: ConfigurationTarget): Promise<void> { return this.setConfig("showTodos", value, target); }
	public setSdkPath(value: string | undefined, target: ConfigurationTarget): Promise<void> { return this.setConfig("sdkPath", value, target); }
	public setWarnWhenEditingFilesOutsideWorkspace(value: boolean): Promise<void> { return this.setConfig("warnWhenEditingFilesOutsideWorkspace", value, ConfigurationTarget.Global); }
	public setWarnWhenEditingFilesInPubCache(value: boolean): Promise<void> { return this.setConfig("warnWhenEditingFilesInPubCache", value, ConfigurationTarget.Global); }

	// Experiments that aren't in package.json.
	// get experimentalMacroSupport(): boolean { return this.getConfig<boolean>("experimentalMacroSupport", false); }
	get configChangeDebounceDelayMs(): number { return this.getConfig<number>("configChangeDebounceDelayMs", 2000); }

	public readonly resolved = new ResolvedConfig();

	public for(uri?: Uri): ResourceConfig {
		return new ResourceConfig(uri);
	}
}

class ResolvedConfig {
	private readonly dummyDartFile = Uri.parse("untitled:foo.dart");

	private readonly dartConfig = workspace.getConfiguration("", this.dummyDartFile).get<Record<string, unknown>>("[dart]");

	public getAppliedConfig<T>(section: string, key: string, isResourceScoped = true): T | undefined {
		const dartValue = this.dartConfig ? this.dartConfig[`${section}.${key}`] : undefined;
		return dartValue !== undefined && dartValue !== null
			? dartValue as T
			: workspace.getConfiguration(section, isResourceScoped ? this.dummyDartFile : undefined).get(key);
	}
}

export class ResourceConfig {
	public uri?: Uri;
	public config: WorkspaceConfiguration;

	constructor(uri?: Uri) {
		this.uri = uri;
		this.config = workspace.getConfiguration("dart", this.uri);
	}

	private getConfig<T>(key: string, defaultValue: T): NullAsUndefined<T> {
		return nullToUndefined(this.config.get<T>(key, defaultValue));
	}

	private getLogFileConfig(key: string): undefined | string {
		return prepareLogFilePath(insertWorkspaceName(resolvePaths(this.getConfig<null | string>(key, null))));
	}

	private getUnmergedObjectConfig<T extends object>(key: string, defaultValue: T): T {
		const inspected = this.config.inspect<T>(key);
		for (const candidate of [inspected?.workspaceFolderValue, inspected?.workspaceValue, inspected?.globalValue, inspected?.defaultValue]) {
			if (candidate && typeof candidate === "object" && !Array.isArray(candidate))
				return candidate;
		}
		return defaultValue;
	}

	get analysisExcludedFolders(): string[] { return this.getConfig<string[]>("analysisExcludedFolders", []); }
	get analyzerInstrumentationLogFile(): undefined | string { return this.getLogFileConfig("analyzerInstrumentationLogFile"); }
	get analyzerSessionLogFile(): undefined | string { return this.getLogFileConfig("analyzerSessionLogFile"); }
	get analyzerLogFile(): undefined | string { return this.getLogFileConfig("analyzerLogFile"); }
	get analyzerPath(): undefined | string { return resolvePaths(this.getConfig<null | string>("analyzerPath", null)); }
	get cliAdditionalArgs(): string[] { return this.getConfig<string[]>("cliAdditionalArgs", []); }
	get completeFunctionCalls(): boolean { return this.getConfig<boolean>("completeFunctionCalls", true); }
	get customDartDapPath(): undefined | string { return resolvePaths(this.getConfig<null | string>("customDartDapPath", null)); }
	get customDevTools(): undefined | CustomDevToolsConfig { return this.getConfig<null | CustomDevToolsConfig>("customDevTools", null); }
	get customFlutterDapPath(): undefined | string { return resolvePaths(this.getConfig<null | string>("customFlutterDapPath", null)); }
	get daemonPort(): undefined | number { return this.getConfig<null | number>("daemonPort", null); }
	get dapLogFile(): undefined | string { return this.getLogFileConfig("dapLogFile"); }
	get devToolsLogFile(): undefined | string { return this.getLogFileConfig("devToolsLogFile"); }
	get enableCompletionCommitCharacters(): boolean { return this.getConfig<boolean>("enableCompletionCommitCharacters", false); }
	get evaluateGettersInDebugViews(): boolean { return this.getConfig<boolean>("evaluateGettersInDebugViews", true); }
	get extensionLogFile(): undefined | string { return this.getLogFileConfig("extensionLogFile"); }
	get flutterAdditionalArgs(): string[] { return this.getConfig<string[]>("flutterAdditionalArgs", []); }
	get flutterAttachAdditionalArgs(): string[] { return this.getConfig<string[]>("flutterAttachAdditionalArgs", []); }
	get flutterDaemonLogFile(): undefined | string { return this.getLogFileConfig("flutterDaemonLogFile"); }
	get flutterRunAdditionalArgs(): string[] { return this.getConfig<string[]>("flutterRunAdditionalArgs", []); }
	get flutterScreenshotPath(): undefined | string { return resolvePaths(this.getConfig<null | string>("flutterScreenshotPath", null)); }
	get flutterSdkPath(): undefined | string { return resolvePaths(this.getConfig<null | string>("flutterSdkPath", null)); }
	get flutterSdkPaths(): string[] { return this.getConfig<string[]>("flutterSdkPaths", []).map(resolvePaths); }
	get flutterTestAdditionalArgs(): string[] { return this.getConfig<string[]>("flutterTestAdditionalArgs", []); }
	get hotReloadPatterns(): string[] { return this.getConfig<string[]>("hotReloadPatterns", []); }
	get insertArgumentPlaceholders(): boolean { return this.getConfig<boolean>("insertArgumentPlaceholders", true); }
	get lineLength(): number { return this.getConfig<number>("lineLength", 80); }
	get promptToGetPackages(): boolean { return this.getConfig<boolean>("promptToGetPackages", true); }
	get pubAdditionalArgs(): string[] { return this.getConfig<string[]>("pubAdditionalArgs", []); }
	get runPubGetOnPubspecChanges(): "always" | "prompt" | "never" {
		let value = this.getConfig<"always" | "prompt" | "never" | boolean>("runPubGetOnPubspecChanges", "always");
		if (value === true)
			value = "always";
		if (value === false)
			value = "never";
		return value;
	}
	get sdkPath(): undefined | string { return resolvePaths(this.getConfig<null | string>("sdkPath", null)); }
	get sdkPaths(): string[] { return this.getConfig<string[]>("sdkPaths", []).map(resolvePaths); }
	get showDartDeveloperLogs(): boolean { return this.getConfig<boolean>("showDartDeveloperLogs", true); }
	get showGettersInDebugViews(): boolean { return this.getConfig<boolean>("showGettersInDebugViews", true); }
	get suppressTestTimeouts(): "never" | "debug" | "always" { return this.getConfig<"never" | "debug" | "always">("suppressTestTimeouts", "debug"); }
	get testAdditionalArgs(): string[] { return this.getConfig<string[]>("testAdditionalArgs", []); }
	get testFileMappings(): TestFileMappings { return this.getUnmergedObjectConfig<TestFileMappings>("testFileMappings", defaultTestFileMappings); }
	get toolingDaemonLogFile(): undefined | string { return this.getLogFileConfig("toolingDaemonLogFile"); }
	get vmAdditionalArgs(): string[] { return this.getConfig<string[]>("vmAdditionalArgs", []); }
	get webDaemonLogFile(): undefined | string { return this.getLogFileConfig("webDaemonLogFile"); }
}

export const config = new Config();
