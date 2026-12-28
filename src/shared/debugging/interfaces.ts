
/// Launch arguments that are passed to (and understood by) the debug adapters.
export interface DartLaunchArgs {
	additionalProjectPaths?: string[];
	allowAnsiColorOutput?: boolean;
	args?: string[];
	console?: "debugConsole" | "terminal" | "externalTerminal";
	customTool?: string,
	customToolReplacesArgs?: number,
	cwd?: string;
	dartSdkPath: string;
	daemonPort?: number;
	debugExternalPackageLibraries: boolean;
	debugSdkLibraries: boolean;
	deleteServiceInfoFile?: boolean;
	env?: Record<string, string | undefined>;
	evaluateGettersInDebugViews: boolean;
	showGettersInDebugViews: boolean;
	evaluateToStringInDebugViews: boolean;
	expectSingleTest?: boolean;
	flutterSdkPath?: string;
	maxLogLineLength: number;
	name: string;
	noDebug?: boolean;
	observatoryUri?: string; // For backwards compatibility
	omitTargetFlag?: boolean; // Flutter Bazel
	packages?: string;
	program?: string;
	request: "launch" | "attach";
	sendLogsToClient?: boolean;
	sendCustomProgressEvents?: boolean;
	showDartDeveloperLogs: boolean;
	toolEnv?: Record<string, string | undefined>;
	type: "dart";
	useInspectorNotificationsForWidgetErrors?: boolean;
	toolArgs?: string[];
	vmAdditionalArgs?: string[];
	vmServiceInfoFile?: string;
	vmServicePort?: number;
	vmServiceUri?: string;
	webDaemonLogFile?: string;
	forceEnableDebugging?: boolean; // Workaround for no VM Service. Check references to this field for info.
}

/// Launch arguments that are valid in launch.json and may be mapped into
/// DartLaunchArgs fields by the editor (in DebugConfigurationProvider).
///
/// These are not understood by the debug adapters.
export interface DartVsCodeLaunchArgs extends DartLaunchArgs {
	/**
	 * Internal-only list of additional absolute test file or folder paths (beyond `program`)
	 * passed via `args` during multi-suite non-debug runs so `DebugConfigProvider`
	 * can flag their suite starts without parsing arbitrary CLI flags from `args`.
	 *
	 * Stripped from the resolved debug configuration before launching the debug adapter
	 * (after stashing the config for "Rerun Last Test(s)").
	 */
	additionalTestPaths?: string[];
	/**
	 * Internal-only flag set by `getLaunchConfig()` when Dart-Code computed a `--name`
	 * test filter, so `DartDebugTestNameFilterHintFactory` can append a message if no tests match.
	 * Preserved on `LastTestDebugSession` for reruns and ignored by debug adapters.
	 */
	hasComputedTestNameFilter?: boolean;
	projectRootPath?: string;
	deviceId?: string;
	deviceName?: string;
	emulatorId?: string;
	enableAsserts?: boolean;
	flutterMode?: "debug" | "profile" | "release";
	flutterPlatform?: "default" | "android-arm" | "android-arm64" | "android-x86" | "android-x64";
	suppressPrompts?: boolean;
	/**
	 * Internal-only flag set for multi-suite Test Explorer launches so device and
	 * error prompts are suppressed during the batch run without disabling prompts
	 * on subsequent manual reruns (while still letting an explicit `suppressPrompts`
	 * value take precedence).
	 *
	 * Stripped from both the rerun snapshot and the resolved debug configuration
	 * before launching the debug adapter.
	 */
	suppressPromptsForBatch?: boolean;
	/**
	 * Whether Dart-Code should skip hot reload/restart requests for this session and hide its
	 * hot reload debug toolbar/touch bar buttons, command, and keybinding while this session
	 * is active. Useful for extension-managed sessions where another extension or parent debug
	 * session coordinates hot reload.
	 */
	suppressHotReload?: boolean;
	/**
	 * Whether Dart-Code should hide its DevTools debug toolbar/touch bar buttons and skip
	 * automatically opening DevTools for this session. Useful for extension-managed sessions
	 * that manage DevTools themselves.
	 */
	suppressDevTools?: boolean;
}

export interface BasicDebugConfiguration {
	name: string;
	type: string;
	request: string;
}
