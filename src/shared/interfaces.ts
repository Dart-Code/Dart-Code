import * as child_process from "child_process";
import * as stream from "stream";
import { DaemonCapabilities } from "./capabilities/flutter";
import { LogCategory, LogSeverity } from "./enums";
import { Event } from "./events";
import * as f from "./flutter/daemon_interfaces";
import { UnknownResponse } from "./services/interfaces";
import { WorkspaceContext } from "./workspace";

export interface SdkSearchResults {
	// The fully resolved path to the SDK.
	sdkPath?: string;
	// The original path (before following symlinks) that led us to [sdkPath].
	originalPath?: string;
	candidatePaths: string[];
	sdkInitScript: string | undefined;
}

export interface SdkSearchResult {
	// The fully resolved path to the SDK.
	sdkPath: string;
	// The original path (before following symlinks) that led us to [sdkPath].
	originalPath: string;
}

export interface Sdks {
	readonly dart?: string;
	readonly dartVersion?: string;
	readonly flutter?: string;
	readonly flutterVersion?: string;
	readonly dartSdkIsFromFlutter: boolean;
	readonly isPreReleaseSdk: boolean;
}

export interface DartSdks extends Sdks {
	readonly dart: string;
}

export interface FlutterSdks extends Sdks {
	readonly flutter: string;
}

export interface DartWorkspaceContext extends WorkspaceContext {
	readonly sdks: DartSdks;
}

// TODO(dantup): Move capabilities onto here?
export interface FlutterWorkspaceContext extends WorkspaceContext {
	readonly sdks: FlutterSdks;
}

export interface WritableWorkspaceConfig {
	// All fields here should handle undefined, and the default (undefined) state
	// should be what is expected from a standard workspace without any additional
	// config.

	startDevToolsServerEagerly?: boolean;
	startDevToolsFromDaemon?: boolean;
	disableAnalytics?: boolean;
	/// Whether to disable automatically running "pub get" such as to fetch packages, or for "pub deps"
	/// that might create .dart_tool folders where they are not wanted.
	disableAutomaticPub?: boolean;
	/// Whether to disable DTD for this workspace.
	disableDartToolingDaemon?: boolean;
	disableSdkUpdateChecks?: boolean;
	disableStartupPrompts?: boolean;
	flutterDaemonScript?: CustomScript;
	flutterDevToolsScript?: CustomScript;
	flutterDoctorScript?: CustomScript;
	flutterRunScript?: CustomScript;
	flutterSdkHome?: string;
	flutterTestScript?: CustomScript;
	flutterToolsScript?: CustomScript;
	flutterVersion?: string;
	forceFlutterWorkspace?: boolean;
	forceFlutterDebug?: boolean;
	skipFlutterInitialization?: boolean;
	omitTargetFlag?: boolean;
	defaultDartSdk?: string;
	restartMacDaemonMessage?: string;
	localDeviceCommandAdviceMessage?: string;
	localMacWarningMessage?: string;
	/// Whether or not we can use pkg:test for running tests. This means the tool supports
	/// arguments like "--plain-name", "--name".
	///
	/// true: definitely does support it (Bazel)
	/// false: definitely does not support it (Dart SDK)
	/// undefined: only if there's a pubspec
	supportsPackageTest?: boolean;
	/// Similar to [supportsPackageTest], but whether we can successfully run
	/// commands like "dart run test:test --version".
	supportsDartRunTest?: boolean;
}

export type WorkspaceConfig = Readonly<WritableWorkspaceConfig>;
export interface CustomScript {
	script: string | undefined;
	replacesArgs: number | undefined;
}

export interface DartProjectTemplate {
	readonly name: string;
	readonly label: string;
	readonly description: string;
	readonly categories: string[];
	readonly entrypoint: string;
}

export interface FlutterProjectTemplate {
	readonly id: string;
	readonly empty?: boolean;
}

export interface FlutterCreateTriggerData {
	readonly sample?: string;
	readonly template?: string;
	readonly empty?: boolean;
	/** Platforms selected for this project only, overriding the stored defaults. */
	readonly platforms?: string[];
	/** Organization for this project only, overriding the stored default. */
	readonly organization?: string;
	/** Android language for this project only, overriding the stored default. */
	readonly androidLanguage?: "java" | "kotlin";
	/** iOS language for this project only, overriding the stored default. */
	readonly iosLanguage?: "objc" | "swift";
	/** Offline mode for this project only, overriding the stored defaults. */
	readonly offline?: boolean;
}

/**
 * In-memory copy of the `flutter create` settings being edited during a single
 * project creation flow. Values are initialized from the stored defaults and
 * only persisted back to VS Code settings if the user opts to save them as
 * defaults; otherwise they are carried to the new project via the trigger file.
 */
export interface FlutterCreateSettingsDraft {
	organization?: string;
	androidLanguage?: "java" | "kotlin";
	iosLanguage?: "objc" | "swift";
	offline?: boolean;
	/** Explicit platform selection for this project; `undefined` inherits the stored default. */
	platforms?: string[];
	/** The stored defaults at the start of the project-creation flow. */
	initialValues?: {
		organization?: string;
		androidLanguage?: "java" | "kotlin";
		iosLanguage?: "objc" | "swift";
		offline?: boolean;
		platforms?: string[];
	};
	/** Persist the inline platform picker choice only after project creation commits. */
	persistPlatformPromptChoice?: boolean;
	/** Whether edits should also be persisted as defaults for future projects. */
	saveChangesAsDefaults: boolean;
}

export interface FlutterProjectNamePromptResult {
	name?: string;
	/** Whether the user opened the settings editor during the name prompt. */
	openedSettingsEditor: boolean;
}

export interface Logger {
	info(message: string, category?: LogCategory): void;
	warn(message: unknown, category?: LogCategory): void;
	error(error: unknown, category?: LogCategory): void;
}

export interface LogMessage {
	readonly message: string;
	readonly severity: LogSeverity;
	readonly category: LogCategory;
	readonly timestamp?: number;
	toLine(maxLength: number): string;
}

/**
 * A disposable that is synchronous (or at least, can be treated as such).
 */
export interface IAmDisposable {
	dispose(): void;
}

/**
 * A disposable that may be async.
 */
export interface IAmDisposableAsync {
	dispose(): void | Promise<void>;
}

export interface CancellationToken {
	isCancellationRequested: boolean;
	onCancellationRequested: Event<unknown>;
}

export interface IFlutterDaemon extends IAmDisposable {
	capabilities: DaemonCapabilities;

	enablePlatformGlobally(platformType: string): Promise<void>;
	checkIfPlatformGloballyDisabled(platformType: string): Promise<boolean>;

	deviceEnable(): Thenable<UnknownResponse | undefined>;
	getEmulators(): Thenable<f.FlutterEmulator[]>;
	launchEmulator(emulatorId: string, coldBoot: boolean): Thenable<void>;
	createEmulator(name?: string): Thenable<{ success: boolean, emulatorName: string, error: string }>;
	getSupportedPlatforms(projectRoot: string): Thenable<f.SupportedPlatformsResponse>;
	serveDevTools(): Thenable<f.ServeDevToolsResponse>;
	shutdown(): Thenable<void>

	registerForDaemonConnected(subscriber: (notification: f.DaemonConnected) => void): IAmDisposable;
	registerForDeviceAdded(subscriber: (notification: f.Device) => void): IAmDisposable;
	registerForDeviceRemoved(subscriber: (notification: f.Device) => void): IAmDisposable;
	registerForDaemonLogMessage(subscriber: (notification: f.DaemonLogMessage) => void): IAmDisposable;
	registerForDaemonLog(subscriber: (notification: f.DaemonLog) => void): IAmDisposable;
	registerForDaemonShowMessage(subscriber: (notification: f.ShowMessage) => void): IAmDisposable;
}

export type Emulator = (f.FlutterEmulator & { type: "emulator" }) | CustomEmulator;

export interface CustomEmulator {
	id: string;
	type: "custom-emulator";
	// eslint-disable-next-line @typescript-eslint/no-redundant-type-constituents
	category: "custom" | f.Category;
	platformType?: undefined | f.PlatformType;
	name: string;
	executable: string;
	args?: string[];
	env?: Record<string, string>;
}

export interface EmulatorCreator {
	id?: undefined;
	type: "emulator-creator";
	platformType: "android";
}

export interface PlatformEnabler {
	id?: undefined;
	type: "platform-enabler";
	platformType: f.PlatformType;
	projectRoot: string;
}

export interface FlutterCreateCommandArgs {
	packagePath?: string;
	packageName?: string;
	triggerData?: FlutterCreateTriggerData;
	platform?: string;
}

export interface CustomEmulatorDefinition {
	id: string;
	name: string;
	executable: string;
	args?: string[];
}


export interface FlutterRawSurveyData {
	uniqueId: string;
	title: string;
	url: string;
	startDate: string;
	endDate: string;
}

export interface FlutterSurveyData {
	uniqueId: string;
	title: string;
	url: string;
	startDate: number;
	endDate: number;
}

export type SpawnedProcess = child_process.ChildProcess & {
	stdin: stream.Writable,
	stdout: stream.Readable,
	stderr: stream.Readable,
};

export interface OpenedFileInformation {
	readonly contents: string;
	readonly selectionOffset: number;
	readonly selectionLength: number;
}

export interface DevToolsPage {
	id: string;
	commandSuffix: string;
	routeId?: (flutterVersion: string | undefined) => string;
	title: string;
	requiresFlutter?: boolean;
	requiredDartSdkVersion?: string;
	// Page can be opened without a VM Service.
	isStaticTool?: boolean;
}

export interface LegacyWidgetErrorInspectData {
	errorDescription: string;
	devToolsUrl: string;
	inspectorReference: string;
}

export interface DevToolsDeepLinkData {
	summary: string;
	deepLinkUrl: string;
}

export interface Range {
	start: Position;
	end: Position;
}

export interface Position {
	// Zero-based line number.
	line: number;
	// Zero-based line number.
	character: number;
}

export interface Analytics {
	logFlutterSurveyShown(): void;
	logFlutterSurveyClicked(): void;
	logFlutterSurveyDismissed(): void;
}

export interface MyCancellationToken {
	isCancellationRequested: boolean;
}

export interface CustomDevToolsConfig {
	args?: string[];
	path?: string;
	env?: Record<string, string>;
	legacy?: boolean; // devtools_tool instead of dt
}

export interface GetSDKCommandConfig {
	executable: string;
	args?: string[];
	cwd?: string,
	env?: Record<string, string>;
}

export interface GetSDKCommandResult {
	path?: string,
	error?: string,
}
