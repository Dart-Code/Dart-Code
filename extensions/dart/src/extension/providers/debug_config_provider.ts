import * as fs from "fs";
import * as path from "path";
import * as vs from "vscode";
import { CancellationToken, DebugConfiguration, DebugConfigurationProvider, ProviderResult, Uri, window, workspace, WorkspaceFolder } from "vscode";
import { FlutterCapabilities } from "../../../../../src/shared/capabilities/flutter";
import { fiveSecondsInMs, isDartCodeTestRun, runAnywayAction, showErrorsAction } from "../../../../../src/shared/constants";
import { HAS_LAST_DEBUG_CONFIG, HAS_LAST_TEST_DEBUG_CONFIG } from "../../../../../src/shared/constants.contexts";
import { DartVsCodeLaunchArgs } from "../../../../../src/shared/debugging/interfaces";
import { DebuggerType, debuggerTypeFromString, VmServiceExtension } from "../../../../../src/shared/enums";
import { Device } from "../../../../../src/shared/flutter/daemon_interfaces";
import { getFutterWebRenderer } from "../../../../../src/shared/flutter/utils";
import { DartWorkspaceContext, IFlutterDaemon, Logger } from "../../../../../src/shared/interfaces";
import { SuiteData, TestModel } from "../../../../../src/shared/test/test_model";
import { getPackageTestCapabilitiesForDartProject } from "../../../../../src/shared/test/version";
import { isWebDevice } from "../../../../../src/shared/utils";
import { findCommonAncestorFolder, forceWindowsDriveLetterToUppercase, fsPath, isFlutterProjectFolder, isWithinPath, isWithinPathOrEqual } from "../../../../../src/shared/utils/fs";
import { getProgramPath, hasTestFilter } from "../../../../../src/shared/utils/test";
import { FlutterDeviceManager } from "../../../../../src/shared/vscode/device_manager";
import { getActiveRealFileEditor } from "../../../../../src/shared/vscode/editors";
import { hasFlutterExtension } from "../../../../../src/shared/vscode/extension_utils";
import { locateBestProjectRoot } from "../../../../../src/shared/vscode/project";
import { getAllProjectFolders, isDartWorkspaceFolder, isInsideFolderNamed, isRunningLocally, warnIfPathCaseMismatch } from "../../../../../src/shared/vscode/utils";
import { debugSessions, LastDebugSession, LastTestDebugSession } from "../commands/debug";
import { isLogging } from "../commands/logging";
import { convertVmServiceWsUriToHttp } from "../commands/vm_service_picker";
import { config, ResourceConfig } from "../config";
import { PubGlobal } from "../pub/global";
import { WebDev } from "../pub/webdev";
import { DevToolsManager } from "../sdk/dev_tools/manager";
import { ensureDebugLaunchUniqueId, getExcludedFolders, insertSessionName, isTestFileOrFolder, isTestFolder, isValidEntryFile, projectCanUsePackageTest } from "../utils";
import { getGlobalFlutterArgs, getToolEnv } from "../utils/processes";

export class DebugConfigProvider implements DebugConfigurationProvider {
	constructor(private readonly logger: Logger, private readonly wsContext: DartWorkspaceContext, private readonly pubGlobal: PubGlobal, private readonly testModel: TestModel, private readonly daemon: IFlutterDaemon | undefined, private readonly deviceManager: FlutterDeviceManager | undefined, private readonly devTools: DevToolsManager, private readonly flutterCapabilities: FlutterCapabilities) { }

	public resolveDebugConfiguration(folder: WorkspaceFolder | undefined, debugConfig: DebugConfiguration, _token?: CancellationToken): ProviderResult<DebugConfiguration> {
		ensureDebugLaunchUniqueId(debugConfig);
		debugConfig.type = debugConfig.type || "dart";
		debugConfig.request = debugConfig.request || "launch";

		return debugConfig;
	}

	private warnOnUnresolvedVariables(property: string, input?: string): boolean {
		if (!input) return false;
		const v = this.getUnresolvedVariable(input);

		if (v) {
			this.logger.error(`Launch config property '${property}' has unresolvable variable ${v}`);
			void window.showErrorMessage(`Launch config property '${property}' has unresolvable variable ${v}`);
			return true;
		}
		return false;
	}

	/** Gets the first unresolved variable from the given string. */
	private getUnresolvedVariable(input?: string): string | undefined {
		if (!input) return undefined;
		const matches = /\${\w+}/.exec(input);
		return matches ? matches[0] : undefined;
	}

	public async resolveDebugConfigurationWithSubstitutedVariables(folder: WorkspaceFolder | undefined, debugConfig: DebugConfiguration & DartVsCodeLaunchArgs, token?: CancellationToken): Promise<DebugConfiguration | undefined | null> {
		// Capture a pre-setup snapshot for "Rerun Last Debug/Test Session" before mutating
		// `debugConfig` so reruns re-resolve cleanly (fresh session ID, active device, and
		// non-duplicated name suffixes and toolArgs).
		const rerunDebugConfig = structuredClone(debugConfig);
		delete rerunDebugConfig.dartCodeDebugSessionID;
		delete rerunDebugConfig.programQuery;
		delete rerunDebugConfig.suppressPromptsForBatch;

		ensureDebugLaunchUniqueId(debugConfig);
		const isAttachRequest = debugConfig.request === "attach";
		const logger = this.logger;
		const editor = getActiveRealFileEditor();
		let openFile = editor
			? fsPath(editor.document.uri)
			: undefined;
		// If we're launching for a given workspace folder and the open file is inside it, then disregard the
		// open file. Otherwise, we might try to launch something from then open file's project when the user
		// expected the selected one.
		// https://github.com/Dart-Code/Dart-Code/issues/5670
		if (openFile && folder && isDartWorkspaceFolder(folder) && !isWithinPath(openFile, fsPath(folder.uri)))
			openFile = undefined;

		logger.info(`Starting debug session...`);
		if (folder)
			logger.info(`    workspace: ${fsPath(folder.uri)}`);
		if (debugConfig.program)
			logger.info(`    program  : ${debugConfig.program}`);
		if (debugConfig.cwd)
			logger.info(`    cwd      : ${debugConfig.cwd}`);

		// Split off any querystring from program because there's a lot of path
		// manipulation that may not handle it. We'll put it back on at the end.
		debugConfig.programQuery = debugConfig.program?.includes("?") ? "?" + debugConfig.program.split("?")[1] : undefined;
		debugConfig.program = debugConfig.program ? getProgramPath(debugConfig.program) : undefined;

		if (this.warnOnUnresolvedVariables("program", debugConfig.program) || this.warnOnUnresolvedVariables("cwd", debugConfig.cwd)) {
			// Warning is shown from inside warnOnUnresolvedVariables.
			return null; // null means open launch.json.
		}

		this.configureProgramAndCwd(debugConfig, folder, openFile);

		// If we still don't have an entry point, the user will have to provide it.
		if (!isAttachRequest && !debugConfig.program) {
			this.logger.warn("No program was set in launch config");
			const exampleEntryPoint = this.wsContext.hasAnyFlutterProjects ? "lib/main.dart" : "bin/main.dart";
			void window.showInformationMessage(`Set the 'program' value in your launch config (eg '${exampleEntryPoint}') then launch again`);
			return null; // null means open launch.json.
		}

		const argsHaveTestFilter = (!!debugConfig.programQuery) || hasTestFilter((debugConfig.toolArgs ?? []).concat(debugConfig.args ?? []));
		const isTest = !!debugConfig.program && isTestFileOrFolder(debugConfig.program);
		const { debuggerType, projectRoot } = this.selectDebuggerType(debugConfig, argsHaveTestFilter, isTest, logger);
		const isFlutter = debuggerType === DebuggerType.Flutter || debuggerType === DebuggerType.FlutterTest;
		const isIntegrationTest = !!debugConfig.program && isInsideFolderNamed(debugConfig.program, "integration_test");

		// Handle detecting a Flutter app, but the extension has loaded in Dart-only mode.
		if (isFlutter && !this.wsContext.hasAnyFlutterProjects) {
			this.logger.warn("Tried to launch Flutter project in non-Flutter workspace");
			void window.showErrorMessage(`Unable to launch Flutter project in a Dart-only workspace. Please open a folder closer to your Flutter project root or increase the value of the "dart.projectSearchDepth" setting.`);
			return undefined; // undefined means abort
		}

		// Handle test_driver tests that can be pointed at an existing running instrumented app.
		if (debuggerType === DebuggerType.FlutterTest && isInsideFolderNamed(debugConfig.program, "test_driver") && !debugConfig.env?.VM_SERVICE_URL) {
			const runningInstrumentedApps = debugSessions.filter((s) => s.loadedServiceExtensions.includes(VmServiceExtension.Driver));
			if (runningInstrumentedApps.length === 0) {
				return this.errorWithoutOpeningLaunchConfig("Could not find a running Flutter app that was instrumented with enableFlutterDriverExtension. Run your instrumented app before running driver tests.");
			} else if (runningInstrumentedApps.length > 1) {
				return this.errorWithoutOpeningLaunchConfig("More than one Flutter app instrumented with enableFlutterDriverExtension is running. Please run only one app before running driver tests.");
			} else {
				const app = runningInstrumentedApps[0];
				// This shouldn't really be possible as we wouldn't find an instrumented app without having its VM Service connection.
				if (!app.vmServiceUri)
					return this.errorWithoutOpeningLaunchConfig("The Flutter app instrumented with enableFlutterDriverExtension is not fully initialised yet.");

				// Restart the app for clean state before the test run.
				await app.session.customRequest("hotRestart");
				debugConfig.env ??= {};
				debugConfig.env.VM_SERVICE_URL = app.vmServiceUri;
			}
		}

		if (debuggerType === DebuggerType.WebTest) {
			// TODO: IMPORTANT! When removing this if statement, add WebTest to
			// the call to TestResultsProvider.flagSuiteStart below!
			logger.error("Tests in web projects are not currently supported");
			void window.showErrorMessage("Tests in web projects are not currently supported");
			return undefined; // undefined means silent (don't open launch.json).
		}

		if (debuggerType === DebuggerType.FlutterTest && isTestFolder(debugConfig.program) && !debugConfig.noDebug) {
			// When running `flutter test (folder)`, multiple debug sessions are created - one for each file. This is
			// different to how `pub run test (folder)` works (one debug session, which each file in an isolate). The
			// debugger does not currently support multiple VM service sessions so we have to downgrade this to noDebug.
			logger.warn("Setting noDebug=true for Flutter test run because it's a folder");
			debugConfig.noDebug = true;
		}

		// If we're attaching to Dart, ensure we get a VM service URI.
		if (isAttachRequest && !debugConfig.vmServiceInfoFile) {
			// For attaching, the VM service address must be specified. If it's not provided already, prompt for it.
			if (!isFlutter) { // TEMP Condition because there's no point asking yet as the user doesn't know how to get this..
				// Use || so an empty vmServiceUri in launch.json still falls back to observatoryUri.
				debugConfig.vmServiceUri = await this.getFullVmServiceUri(debugConfig.vmServiceUri || debugConfig.observatoryUri); // eslint-disable-line @typescript-eslint/prefer-nullish-coalescing
			} else if (debugConfig.vmServiceUri) {
				// `flutter attach --debug-uri` treats the URI path as an HTTP base and
				// appends `/ws` itself (desktop devices pass `debugUri.path` straight to
				// `buildVMServiceUri`), so convert WebSocket URIs (e.g. from DTD discovery)
				// back to their HTTP base form.
				debugConfig.vmServiceUri = convertVmServiceWsUriToHttp(debugConfig.vmServiceUri);
			}

			if (!debugConfig.vmServiceUri && !isFlutter) {
				logger.warn("No VM service URI/port was provided");
				void window.showInformationMessage("You must provide a VM service URI/port to attach a debugger");
				return undefined; // undefined means silent (don't open launch.json).
			}
		}

		if (token?.isCancellationRequested)
			return;

		const suppressPrompts = debugConfig.suppressPrompts ?? debugConfig.suppressPromptsForBatch;
		const requiresDevice = !isAttachRequest
			&& (debuggerType === DebuggerType.Flutter || (debuggerType === DebuggerType.FlutterTest && isIntegrationTest));
		// Flutter attaches don't require a device (so we skip platform validation/prompting),
		// but still use the selected/configured device when available (e.g. to pass `-d` to `flutter attach`).
		// Non-integration `flutter test` runs on flutter_tester without needing a daemon device.
		const shouldPrepareDevice = requiresDevice || debuggerType === DebuggerType.Flutter;
		let deviceToLaunchOn = shouldPrepareDevice ? await this.prepareLaunchDevice(debugConfig) : undefined;
		if (deviceToLaunchOn === "UNABLE_TO_LAUNCH")
			return undefined;
		if (requiresDevice) {
			if (this.deviceManager && this.daemon && deviceToLaunchOn?.id !== "flutter-tester") {
				let supportedPlatforms = this.daemon.capabilities.providesPlatformTypes && projectRoot
					? (await this.deviceManager.tryGetSupportedPlatformTypes(projectRoot))
					: undefined;

				if (!suppressPrompts) {
					// If the current device is not valid, prompt the user.
					if (!this.deviceManager.isSupported(supportedPlatforms, deviceToLaunchOn))
						deviceToLaunchOn = await this.deviceManager.showDevicePicker(supportedPlatforms, projectRoot);

					// Refresh the supported platforms, as the we may have enabled new platforms during
					// the call to showDevicePicker.
					supportedPlatforms = this.daemon.capabilities.providesPlatformTypes && projectRoot
						? (await this.deviceManager.tryGetSupportedPlatformTypes(projectRoot))
						: undefined;
				}

				// If we still don't have a valid device, show an error.
				if (!this.deviceManager.isSupported(supportedPlatforms, deviceToLaunchOn)) {
					if (!suppressPrompts) {
						if (deviceToLaunchOn) {
							logger.warn(`Unable to launch because ${deviceToLaunchOn.id} is not valid for this project (${deviceToLaunchOn.platformType} is not allowed according to [${supportedPlatforms?.join(", ")}])`);
							void window.showInformationMessage("Cannot launch without a valid device for this project");
						} else {
							logger.warn("Unable to launch due to no active device");
							void window.showInformationMessage("Cannot launch without an active device");
						}
					}
					return undefined; // undefined means silent (don't open launch.json).
				}
			}
		}

		if (token?.isCancellationRequested)
			return;

		// Ensure we have any require dependencies.
		if (!(await this.installDependencies(debuggerType, this.pubGlobal))) {
			return undefined;
		}

		if (token?.isCancellationRequested)
			return;

		await this.setupDebugConfig(folder, debugConfig, debuggerType, isFlutter, isAttachRequest, isTest, deviceToLaunchOn, this.deviceManager);

		// Debugger always uses uppercase drive letters to ensure our paths have them regardless of where they came from.
		debugConfig.program = forceWindowsDriveLetterToUppercase(debugConfig.program);
		debugConfig.cwd = forceWindowsDriveLetterToUppercase(debugConfig.cwd);

		// If we're launching (not attaching) then check there are no errors before we launch.
		if (!isAttachRequest && debugConfig.cwd && config.promptToRunIfErrors && !suppressPrompts) {
			if (await this.checkIfProjectHasErrors(debugConfig))
				return undefined; // undefined means silent (don't open launch.json).
		}

		if (token?.isCancellationRequested)
			return;

		const didWarnAboutCwd = debugConfig.cwd && path.isAbsolute(debugConfig.cwd)
			? warnIfPathCaseMismatch(logger, debugConfig.cwd, "the launch script working directory", "check the 'cwd' field in your launch configuration file (.vscode/launch.json)")
			: false;
		if (!didWarnAboutCwd && debugConfig.program && path.isAbsolute(debugConfig.program))
			warnIfPathCaseMismatch(logger, debugConfig.program, "the launch script", "check the 'program' field in your launch configuration file (.vscode/launch.json)");

		if (debuggerType === DebuggerType.FlutterTest /* || debuggerType === DebuggerType.WebTest */ || debuggerType === DebuggerType.DartTest) {
			// Recompute filter status after setupDebugConfig has appended settings-based
			// args (such as dart.testAdditionalArgs / dart.flutterTestAdditionalArgs).
			const isRunningWholeSuite = !debugConfig.programQuery && !hasTestFilter((debugConfig.toolArgs ?? []).concat(debugConfig.args ?? []));
			// Flag suite starts for `program` plus any additional test file/folder paths supplied
			// internally by multi-suite runs (TestCommands.runAllTestsWithoutDebugging).
			// We intentionally do not parse arbitrary `args` for extra paths to avoid having to
			// know about all `dart test` / `flutter test` CLI flags and their values.
			const targetPaths = [debugConfig.program, ...(debugConfig.additionalTestPaths ?? [])]
				.filter((p): p is string => !!p)
				.map((p) => path.normalize(p));
			// Look up exact file targets via O(1) map lookups first so large multi-file
			// runs (e.g. subset runs or runs with suite exclusions) avoid quadratic
			// path.relative scans across all discovered suites, falling back to
			// containment checks only for remaining (folder) targets.
			const targetFolders: string[] = [];
			const suitesToFlag = new Set<SuiteData>();
			for (const targetPath of targetPaths) {
				const exactSuite = this.testModel.suites.getForPath(targetPath);
				if (exactSuite)
					suitesToFlag.add(exactSuite);
				else
					targetFolders.push(targetPath);
			}
			if (targetFolders.length) {
				for (const suite of this.testModel.suites.values()) {
					if (!suitesToFlag.has(suite) && targetFolders.some((folderPath) => isWithinPathOrEqual(suite.path, folderPath)))
						suitesToFlag.add(suite);
				}
			}
			for (const suite of suitesToFlag)
				this.testModel.flagSuiteStart(suite, isRunningWholeSuite);
		}

		debugConfig.debuggerType = debuggerType;
		if (debugConfig.programQuery) {
			debugConfig.program += debugConfig.programQuery;
			delete debugConfig.programQuery;
		}

		// Preserve resolved `program` (including any reattached `programQuery`) and `cwd`
		// on the pre-setup snapshot: when omitted, `configureProgramAndCwd` infers them from
		// the active editor, so leaving them unset would rerun whatever file/project is open
		// later instead of the original session. Internal `additionalTestPaths` is also kept
		// on the snapshot for suite flagging before being stripped from the launched config.
		if (debugConfig.program)
			rerunDebugConfig.program = debugConfig.program;
		if (debugConfig.cwd)
			rerunDebugConfig.cwd = debugConfig.cwd;

		LastDebugSession.workspaceFolder = folder;
		LastDebugSession.debugConfig = rerunDebugConfig;
		void vs.commands.executeCommand("setContext", HAS_LAST_DEBUG_CONFIG, true);

		// Stash the config to support the "rerun last test(s)" command.
		if (isTest) {
			LastTestDebugSession.workspaceFolder = folder;
			LastTestDebugSession.debugConfig = structuredClone(rerunDebugConfig);
			void vs.commands.executeCommand("setContext", HAS_LAST_TEST_DEBUG_CONFIG, true);
		}

		delete debugConfig.additionalTestPaths;
		delete debugConfig.coverageFileIsTemporary;
		delete debugConfig.suppressPromptsForBatch;

		logger.info(`Debug session starting...\n    ${JSON.stringify(debugConfig, undefined, 4).replace(/\n/g, "\n    ")}`);

		return debugConfig;
	}

	private async prepareLaunchDevice(debugConfig: DebugConfiguration & DartVsCodeLaunchArgs): Promise<Device | undefined | "UNABLE_TO_LAUNCH"> {
		if (!this.deviceManager)
			return;

		const logger = this.logger;

		// Default to current device.
		let deviceToLaunchOn = this.deviceManager?.currentDevice;

		// If the debug config has an emulatorId, use that emulator.
		const emulatorId = debugConfig.emulatorId;
		const deviceId = debugConfig.deviceId;
		if (typeof emulatorId === "string") {
			deviceToLaunchOn = this.deviceManager?.findBestEmulatorDevice(emulatorId);

			// If we didn't have such a device, try to launch the emulator.
			if (!deviceToLaunchOn) {
				const emulator = await this.deviceManager?.findBestEmulator(emulatorId);
				if (!emulator) {
					logger.warn(`Unable to launch because emulator ${emulatorId} could not be found`);
					void window.showInformationMessage(`Emulator "${emulatorId}" was not found`);
					return "UNABLE_TO_LAUNCH";
				}
				await this.deviceManager?.launchEmulator(emulator, false);
				deviceToLaunchOn = this.deviceManager?.getDeviceByEmulatorId(emulator.id);
			}
		} else if (typeof deviceId === "string") {
			deviceToLaunchOn = await this.deviceManager?.waitForBestDevice(deviceId, fiveSecondsInMs);
			if (!deviceToLaunchOn) {
				logger.warn(`Unable to launch because device ${deviceId} could not be found`);
				void window.showInformationMessage(`Device "${deviceId}" was not found`);
				return "UNABLE_TO_LAUNCH";
			}
		}

		return deviceToLaunchOn;
	}

	private async checkIfProjectHasErrors(debugConfig: vs.DebugConfiguration & DartVsCodeLaunchArgs) {
		const logger = this.logger;
		logger.info("Checking for errors before launching");

		const isDartError = (d: vs.Diagnostic) => d.source === "dart" && d.severity === vs.DiagnosticSeverity.Error;
		const dartErrors = vs.languages
			.getDiagnostics()
			.filter((file) => file[1].find(isDartError));

		// Check if any are inside our CWD.
		const firstRelevantDiagnostic = dartErrors.find((fd) => {
			const file = fsPath(fd[0]);
			return isWithinPath(file, debugConfig.cwd!)
				// Ignore errors in test folder unless it's the file we're running.
				&& ((!isInsideFolderNamed(file, "test") && !isInsideFolderNamed(file, "integration_test")) || file === debugConfig.program);
		});

		if (firstRelevantDiagnostic) {
			logger.warn("Project has errors, prompting user");
			const firstRelevantError = firstRelevantDiagnostic[1].find(isDartError)!;
			const range = firstRelevantError.range;
			logger.warn(`    ${fsPath(firstRelevantDiagnostic[0])}:${range.start.line}:${range.start.character}`);
			logger.warn(`    ${firstRelevantError.message.split("\n")[0].trim()}`);
			const action = await window.showErrorMessage(
				"Errors exist in your project.",
				{ modal: true },
				runAnywayAction,
				showErrorsAction
			);
			if (action === runAnywayAction) {
				logger.info("Running anyway!");
				// Do nothing, we'll just carry on.
			} else {
				logger.info("Aborting!");
				if (action === showErrorsAction)
					void vs.commands.executeCommand("workbench.action.showErrorsWarnings");
				return true;
			}
		}

		return false;
	}

	protected selectDebuggerType(debugConfig: vs.DebugConfiguration & DartVsCodeLaunchArgs & { debuggerType?: DebuggerType | string }, argsHaveTestFilter: boolean, isTest: boolean, logger: Logger): { debuggerType: DebuggerType, projectRoot: string | undefined } {
		const projectRoot = debugConfig.projectRootPath ?? debugConfig.cwd;
		if (debugConfig.debuggerType !== undefined) {
			// User can specify the numbers or the names.
			const specifiedDebuggerType = typeof debugConfig.debuggerType === "string"
				? debuggerTypeFromString(debugConfig.debuggerType)
				: debugConfig.debuggerType;

			if (specifiedDebuggerType !== undefined && Object.values(DebuggerType).includes(specifiedDebuggerType)) {
				logger.info(`Debugger type is explicitly set in launch configuration as "${debugConfig.debuggerType}", so using "${DebuggerType[specifiedDebuggerType]}".`);
				return { debuggerType: specifiedDebuggerType, projectRoot };
			}
		}

		const isIntegrationTest = debugConfig.program && isInsideFolderNamed(debugConfig.program, "integration_test");

		let debuggerType = DebuggerType.Dart;
		let firstPathSegment: string | undefined;
		if (projectRoot && debugConfig.program && isWithinPath(debugConfig.program, projectRoot)) {
			const relativePath = debugConfig.program ? path.relative(projectRoot, debugConfig.program) : undefined;
			firstPathSegment = relativePath?.split(path.sep)[0];
		}
		if (firstPathSegment === "bin" || firstPathSegment === "tool" || firstPathSegment === ".dart_tool") {
			logger.info(`Program is 'bin', 'tool', '.dart_tool' so will use Dart debugger`);
		} else if (isFlutterProjectFolder(projectRoot) || this.wsContext.config.forceFlutterDebug) {
			debuggerType = DebuggerType.Flutter;
		} else if (firstPathSegment === "web") {
			debuggerType = DebuggerType.Web;
		} else {
			logger.info(`Program (${debugConfig.program}) not recognised as Flutter or Web, will use Dart debugger`);
		}
		logger.info(`Detected launch project as ${DebuggerType[debuggerType]}`);

		if (isTest)
			logger.info(`Detected launch project as a Test project`);
		const canUsePackageTest = isTest && projectRoot && projectCanUsePackageTest(projectRoot, this.wsContext.config);
		if (isTest && !canUsePackageTest)
			logger.info(`Project does not appear to support 'pub run test', will use VM directly`);
		if (isTest) {
			switch (debuggerType) {
				case DebuggerType.Dart:
					if (canUsePackageTest)
						debuggerType = DebuggerType.DartTest;
					break;
				case DebuggerType.Flutter:
					if (isIntegrationTest) {
						// Integration tests always use "flutter test".
						debuggerType = DebuggerType.FlutterTest;
					} else if (debugConfig.runTestsOnDevice && argsHaveTestFilter) {
						// TODO: Remove argsHaveTestFilter now that "flutter test" supports running tests on device (integration tests).
						// Non-integration tests set to run on device but have a test name filter will also have
						// to run with "flutter test".
						void vs.window.showWarningMessage("Running with 'flutter test' as 'runTestsOnDevice' is not supported for individual tests.");
						logger.info(`runTestsOnDevice is set but args have test filter so will still use Flutter`);
						debuggerType = DebuggerType.FlutterTest;
					} else if (debugConfig.runTestsOnDevice) {
						// Anything else (eg. Non-integration tests without a test name filter) is allowed to
						// run on a device if specified.
						logger.info(`runTestsOnDevice is set, so will use Flutter instead of FlutterTest`);
					} else {
						// Otherwise, default is to use "flutter test".
						debuggerType = DebuggerType.FlutterTest;
					}
					break;
				case DebuggerType.Web:
					debuggerType = DebuggerType.WebTest;
					break;
				default:
					logger.info("Unknown debuggerType, unable to switch to test debugger");
			}
		}
		logger.info(`Using ${DebuggerType[debuggerType]} debug adapter for this session`);
		return { debuggerType, projectRoot };
	}

	protected configureProgramAndCwd(debugConfig: DartVsCodeLaunchArgs, folder: WorkspaceFolder | undefined, openFile: string | undefined) {
		const logger = this.logger;
		const isAttachRequest = debugConfig.request === "attach";

		// Try to infer a default working directory:
		//
		//   1. Provided by the user
		//   2. Inferred from the likely entry point (`program ?? openFile`)
		//   3. From the active workspace folder for this launch configuration (only if no explicit entry point)
		//   4. A common ancestor from the workspace folders
		//
		// The default may be overwritten further down if we locate a project root
		// while walking up the tree from the `program`.

		let defaultCwd = debugConfig.cwd;
		if (!defaultCwd) {
			const likelyEntryPoint = debugConfig.program ?? openFile;
			if (likelyEntryPoint && path.isAbsolute(likelyEntryPoint)) {
				// If we have an explicit program, always use that to try and get a cwd.
				folder = workspace.getWorkspaceFolder(Uri.file(likelyEntryPoint));
				if (folder) {
					defaultCwd = fsPath(folder.uri);
					logger.info(`Setting cwd based on likely entry point: ${defaultCwd}`);
				}
			} else if (folder) {
				// Otherwise, if we had no entry point but did have an active workspace folder, use that.
				defaultCwd = fsPath(folder.uri);
				logger.info(`Setting cwd based on active workspace folder: ${defaultCwd}`);
			}

			// If none of those searches found a good cwd, try to infer one from our active workspace
			// folders.
			if (!defaultCwd && vs.workspace.workspaceFolders && vs.workspace.workspaceFolders.length >= 1) {
				if (vs.workspace.workspaceFolders.length === 1) {
					folder = vs.workspace.workspaceFolders[0];
					defaultCwd = fsPath(folder.uri);
					logger.info(`Setting folder/defaultCwd based single open folder: ${defaultCwd}`);
				} else {
					const workspaceFolderPaths = vs.workspace.workspaceFolders.map((wf) => fsPath(wf.uri));
					defaultCwd = findCommonAncestorFolder(workspaceFolderPaths);
				}
				if (defaultCwd)
					logger.info(`Setting defaultCwd based on common ancestor of open folders: ${defaultCwd}`);
				else
					logger.info(`Unable to infer defaultCwd from open workspace (no common ancestor)`);
			}
		}

		// Convert any relative paths to absolute paths (if possible).
		if (defaultCwd && !path.isAbsolute(defaultCwd) && folder) {
			debugConfig.cwd = path.join(fsPath(folder.uri), defaultCwd);
			this.logger.info(`Converted defaultCwd to absolute path: ${defaultCwd}`);
		}
		if (debugConfig.cwd && !path.isAbsolute(debugConfig.cwd) && folder) {
			debugConfig.cwd = path.join(fsPath(folder.uri), debugConfig.cwd);
			this.logger.info(`Converted cwd to absolute path: ${debugConfig.cwd}`);
		}
		if (debugConfig.program && !path.isAbsolute(debugConfig.program) && (debugConfig.cwd || folder)) {
			// Use || so an empty cwd in launch.json still falls back to the workspace folder path.
			debugConfig.program = path.join(debugConfig.cwd || fsPath(folder!.uri), debugConfig.program); // eslint-disable-line @typescript-eslint/prefer-nullish-coalescing
			this.logger.info(`Converted program to absolute path: ${debugConfig.program}`);
		}

		if (!isAttachRequest) {
			// If there's no program set, try to guess one.
			if (!debugConfig.program) {
				// Use || so an empty cwd in launch.json still falls back to defaultCwd.
				const preferredFolder = debugConfig.cwd || defaultCwd; // eslint-disable-line @typescript-eslint/prefer-nullish-coalescing

				// If we have a folder specified, we should only consider open files if it's inside it.
				const preferredFile = !preferredFolder || (!!openFile && isWithinPath(openFile, preferredFolder)) ? openFile : undefined;
				debugConfig.program = this.guessBestEntryPoint(preferredFile, preferredFolder);
			}
		}

		// Compute a best project root and store it against the config. This can be used to pass to tools like
		// DevTools to ensure we have the right root regardless of the actual cwd we end up using.
		// We allow this to be outside of the project to support some use cases of spawning utility scripts from outside
		// this project (https://github.com/Dart-Code/Dart-Code/issues/4867).
		const bestProjectRoot = debugConfig.program ? locateBestProjectRoot(debugConfig.program, true) : undefined;
		debugConfig.projectRootPath = bestProjectRoot;

		// If we don't have a cwd then find the best one from the project root.
		if (!debugConfig.cwd && defaultCwd) {
			debugConfig.cwd = defaultCwd;
			this.logger.info(`Using workspace as cwd: ${debugConfig.cwd}`);

			// If we have an entry point, see if we can make this more specific by finding a project root.
			if (bestProjectRoot && isWithinPath(bestProjectRoot, defaultCwd)) {
				debugConfig.cwd = bestProjectRoot;
				this.logger.info(`Found better project root to use as cwd: ${debugConfig.cwd}`);
			}
		}

		// Ensure we have a full path.
		if (debugConfig.program && debugConfig.cwd && !path.isAbsolute(debugConfig.program))
			debugConfig.program = path.join(debugConfig.cwd, debugConfig.program);

		if (debugConfig.program && path.isAbsolute(debugConfig.program) && !this.wsContext.config.omitTargetFlag) {
			if (!fs.existsSync(debugConfig.program)) {
				this.logger.warn(`Launch config references non-existent file ${debugConfig.program}`);
				void window.showWarningMessage(`Your launch config references a program that does not exist. If you have problems launching, check the "program" field in your ".vscode/launch.json" file.`);
			}
		}
	}

	private errorWithoutOpeningLaunchConfig(message: string) {
		this.logger.error(message);
		void window.showErrorMessage(message);
		return undefined; // undefined means silent (don't open launch.json).
	}

	private installDependencies(debuggerType: DebuggerType, pubGlobal: PubGlobal) {
		return debuggerType === DebuggerType.Web
			? new WebDev(pubGlobal).installIfRequired()
			: true;
	}

	private guessBestEntryPoint(openFile: string | undefined, folder: string | undefined): string | undefined {
		// For certain open files, assume the user wants to run them.
		if (isValidEntryFile(openFile)) {
			this.logger.info(`Using open file as entry point: ${openFile}`);
			return openFile;
		}

		// Use the open file as a clue to find the best project root, then search from there.
		const projectRoot = (openFile ? locateBestProjectRoot(openFile) : undefined) ?? folder;
		if (projectRoot) {
			const projectFolderName = path.basename(projectRoot);
			const commonLaunchPaths = [
				path.join(projectRoot, "lib", "main.dart"),
				path.join(projectRoot, "bin", "main.dart"),
				path.join(projectRoot, "bin", `${projectFolderName}.dart`),
			];
			for (const launchPath of commonLaunchPaths) {
				if (fs.existsSync(launchPath)) {
					this.logger.info(`Using found common entry point: ${launchPath}`);
					return launchPath;
				}
			}

			// If we don't have a bin folder, or a lib/main.dart, or a web folder, then
			// see if we have an example and try that.
			if (!fs.existsSync(path.join(projectRoot, "bin"))
				&& !fs.existsSync(path.join(projectRoot, "web"))
				&& fs.existsSync(path.join(projectRoot, "example")))
				return this.guessBestEntryPoint(undefined, path.join(projectRoot, "example"));
		}

		// Finally, if we don't have any workspace folder open, assume the user just wants to
		// run this file.
		if (!workspace.workspaceFolders?.length)
			return openFile;
	}

	private async getFullVmServiceUri(vmServiceUriOrPort: string | undefined): Promise<string | undefined> {
		// Use ||= so an empty string still prompts the user for a VM Service URI.
		vmServiceUriOrPort ||= await vs.commands.executeCommand("dart.promptForVmService"); // eslint-disable-line @typescript-eslint/prefer-nullish-coalescing
		vmServiceUriOrPort = vmServiceUriOrPort?.trim();

		// If the input is just a number, treat is as a localhost port.
		if (vmServiceUriOrPort && /^[0-9]+$/.exec(vmServiceUriOrPort))
			vmServiceUriOrPort = `http://127.0.0.1:${vmServiceUriOrPort}`;

		return vmServiceUriOrPort;
	}

	private async setupDebugConfig(folder: WorkspaceFolder | undefined, debugConfig: DartVsCodeLaunchArgs, debuggerType: DebuggerType, isFlutter: boolean, isAttach: boolean, isTest: boolean, device: Device | undefined, deviceManager: FlutterDeviceManager | undefined): Promise<void> {
		const conf = config.for(folder?.uri);

		if (!debugConfig.name)
			debugConfig.name = isFlutter ? "Flutter" : "Dart";

		if (isFlutter && device) {
			const deviceLabel = deviceManager ? deviceManager.labelForDevice(device) : device.name;

			// Append the device name onto the session name to make it easier to start a config on multiple devices.
			// https://github.com/Dart-Code/Dart-Code/issues/4491
			debugConfig.name += ` (${deviceLabel})`;

			debugConfig.deviceId = device.id;
			debugConfig.deviceName = `${deviceLabel} (${device.platform})`;
		}

		if (isFlutter && !isTest && !isAttach && debugConfig.noDebug
			&& this.flutterCapabilities.requiresForcedDebugModeForNoDebug
			&& config.allowFlutterForcedDebugMode
		) {
			// Force debug mode in the adapter to get a VM Service connection.
			debugConfig.forceEnableDebugging = true;
		}

		debugConfig.toolEnv = getToolEnv();
		debugConfig.sendLogsToClient = isLogging || isDartCodeTestRun;
		debugConfig.sendCustomProgressEvents = true;
		debugConfig.allowAnsiColorOutput = true;
		// Use || so an empty cwd still falls back to the workspace folder path.
		debugConfig.cwd = debugConfig.cwd || (folder && fsPath(folder.uri)); // eslint-disable-line @typescript-eslint/prefer-nullish-coalescing
		debugConfig.additionalProjectPaths ??= vs.workspace.workspaceFolders?.map((wf) => fsPath(wf.uri));
		debugConfig.args ??= [];
		debugConfig.vmAdditionalArgs ??= conf.vmAdditionalArgs;
		debugConfig.toolArgs = await this.buildToolArgs(debuggerType, debugConfig, conf);
		debugConfig.vmServicePort = debugConfig.vmServicePort ?? 0;
		debugConfig.dartSdkPath = this.wsContext.sdks.dart!;
		// Use || so an empty webDaemonLogFile in launch.json still falls back to the setting.
		debugConfig.webDaemonLogFile = insertSessionName(debugConfig, debugConfig.webDaemonLogFile || conf.webDaemonLogFile); // eslint-disable-line @typescript-eslint/prefer-nullish-coalescing
		debugConfig.maxLogLineLength = debugConfig.maxLogLineLength || config.maxLogLineLength;
		debugConfig.debugSdkLibraries = debugConfig.debugSdkLibraries ?? !!config.debugSdkLibraries;
		debugConfig.debugExternalPackageLibraries = debugConfig.debugExternalPackageLibraries ?? config.debugExternalPackageLibraries;
		debugConfig.showDartDeveloperLogs = conf.showDartDeveloperLogs;
		debugConfig.evaluateGettersInDebugViews = debugConfig.evaluateGettersInDebugViews || conf.evaluateGettersInDebugViews;
		debugConfig.showGettersInDebugViews = debugConfig.showGettersInDebugViews || conf.showGettersInDebugViews;
		debugConfig.evaluateToStringInDebugViews = debugConfig.evaluateToStringInDebugViews || config.evaluateToStringInDebugViews;
		debugConfig.daemonPort = config.daemonPort;

		if (!isFlutter && !isAttach && !isTest && debugConfig.console === undefined && config.cliConsole !== undefined)
			debugConfig.console = config.cliConsole;
		else if (isFlutter && (debugConfig.console === "terminal" || debugConfig.console === "externalTerminal"))
			void vs.window.showWarningMessage(`Flutter projects do not support "terminal" or "externalTerminal" for the "console" setting of a launch configuration. This setting will be ignored.`);

		if (isFlutter && this.wsContext.sdks.flutter) {
			debugConfig.flutterSdkPath = this.wsContext.sdks.flutter;
			debugConfig.omitTargetFlag = this.wsContext.config.omitTargetFlag;
			debugConfig.useInspectorNotificationsForWidgetErrors = config.showInspectorNotificationsForWidgetErrors;
			if (!debugConfig.customTool) {
				const customScript = isAttach ? this.wsContext.config.flutterToolsScript : isTest
					? this.wsContext.config.flutterTestScript
					: this.wsContext.config.flutterRunScript;
				debugConfig.customTool = customScript?.script;
				debugConfig.customToolReplacesArgs = customScript?.replacesArgs;
			}
		}
	}

	/**
	 * Builds arguments to be passed to tools (Dart VM or Flutter tool) for a given launch config.
	 *
	 * Arguments included here are usually based on convenience flags that are supported in launch.json, and are
	 * just mapped to standard arguments in an array.
	 *
	 * All arguments built here should be things that the user recognises based on the app they are trying to launch
	 * or settings they have configured. It should not include things that are specifically required by the debugger
	 * (for example, enabling the VM Service or starting paused). Those items should be handled inside the Debug Adapter.
	 */
	protected async buildToolArgs(debuggerType: DebuggerType, debugConfig: DartVsCodeLaunchArgs, conf: ResourceConfig): Promise<string[]> {
		const args = [...(debugConfig.toolArgs ?? [])];

		switch (debuggerType) {
			case DebuggerType.Dart:
				this.addDartToolArgs(args, debugConfig, conf);
				break;
			case DebuggerType.DartTest:
				this.addDartTestToolArgs(args, debugConfig, conf);
				break;
			case DebuggerType.Flutter:
				await this.addFlutterToolArgs(args, debugConfig, conf);
				break;
			case DebuggerType.FlutterTest:
				this.addFlutterTestToolArgs(args, debugConfig, conf);
				break;
			case DebuggerType.Web:
			case DebuggerType.WebTest:
				// Web debuggers do not add tool arguments here.
				break;
		}

		return args;
	}

	/** Adds Dart CLI tool arguments to `args` after user-supplied arguments. */
	protected addDartToolArgs(args: string[], debugConfig: DartVsCodeLaunchArgs, conf: ResourceConfig): void {
		args.push(...conf.cliAdditionalArgs);

		if (debugConfig.enableAsserts !== false) // undefined = on
			this.addArgIfNotExist(args, ["--enable-asserts"], ["--no-enable-asserts"]);
	}

	/** Adds `dart test` tool arguments to `args` after user-supplied arguments. */
	protected addDartTestToolArgs(args: string[], debugConfig: DartVsCodeLaunchArgs, conf: ResourceConfig): void {
		args.push(...conf.testAdditionalArgs);

		if (conf.suppressTestTimeouts === "always" || (conf.suppressTestTimeouts === "debug" && !debugConfig.noDebug)) {
			if (!this.hasArg(args, "--timeout", true) && !this.hasArg(args, "--ignore-timeouts")) {
				// Check whether package:test supports --ignore-timeouts.
				let useIgnoreTimeouts = false;
				if (debugConfig.cwd) {
					const testCapabilities = getPackageTestCapabilitiesForDartProject(this.logger, this.wsContext, debugConfig.cwd);
					useIgnoreTimeouts = testCapabilities.supportsIgnoreTimeouts;
				}
				if (useIgnoreTimeouts)
					args.push("--ignore-timeouts");
				else
					args.push("--timeout", "1d");
			}
		}
	}

	/** Adds Flutter run/attach tool arguments to `args` after user-supplied arguments. */
	protected async addFlutterToolArgs(args: string[], debugConfig: DartVsCodeLaunchArgs, conf: ResourceConfig): Promise<void> {
		const isDebug = debugConfig.noDebug !== true;
		const isAttach = debugConfig.request === "attach";
		const isWeb = isWebDevice(debugConfig.deviceId);

		args.push(...conf.flutterAdditionalArgs);
		if (isAttach)
			args.push(...conf.flutterAttachAdditionalArgs);
		else
			args.push(...conf.flutterRunAdditionalArgs);
		for (const arg of getGlobalFlutterArgs())
			this.addArgIfNotExist(args, [arg]);

		if (debugConfig.deviceId)
			this.addArgIfNotExist(args, ["-d", debugConfig.deviceId], ["--device-id"]);

		if (!isAttach) {
			const hasExplicitMode = ["--debug", "--profile", "--release", "--jit-release"].some((flag) => this.hasArg(args, flag));
			if (!hasExplicitMode && (debugConfig.flutterMode === "profile" || debugConfig.flutterMode === "release"))
				args.push(`--${debugConfig.flutterMode}`);

			const isReleaseMode = this.hasArg(args, "--release") || this.hasArg(args, "--jit-release");
			if (!isReleaseMode && debugConfig.vmServicePort && isDebug)
				this.addArgIfNotExist(args, ["--host-vmservice-port", debugConfig.vmServicePort.toString()], ["--vm-service-port"]);

			if (debugConfig.flutterPlatform && debugConfig.flutterPlatform !== "default")
				this.addArgIfNotExist(args, ["--target-platform", debugConfig.flutterPlatform]);

			if (debugConfig.deviceId === "web-server") {
				this.addArgIfNotExist(args, ["--web-server-debug-protocol", "ws"]);
				if (config.debugExtensionBackendProtocol) {
					this.addArgIfNotExist(args, ["--web-server-debug-backend-protocol", config.debugExtensionBackendProtocol]);
					this.addArgIfNotExist(args, ["--web-server-debug-injected-client-protocol", config.debugExtensionBackendProtocol]);
				}
			}
			if (!isRunningLocally)
				this.addArgIfNotExist(args, ["--web-allow-expose-url"], ["--no-web-allow-expose-url"]);

			if (isWeb) {
				const renderer = getFutterWebRenderer(this.flutterCapabilities, config.flutterWebRenderer);
				if (renderer)
					this.addArgIfNotExist(args, ["--web-renderer", renderer]);
			}
		}

		const daemonPort = this.deviceManager?.daemonPortOverride ?? conf.daemonPort;
		if (this.wsContext.config.forceFlutterWorkspace && daemonPort)
			this.addArgIfNotExist(args, ["--daemon-connection-port", daemonPort.toString()]);

		if (config.shareDevToolsWithFlutter && !this.hasArg(args, "--devtools-server-address", true) && !this.hasArg(args, "--no-devtools")) {
			this.logger.info("Getting DevTools server address to pass to Flutter...");
			try {
				const devtoolsUrl = await this.devTools.devtoolsUrl;
				if (devtoolsUrl)
					args.push("--devtools-server-address", devtoolsUrl.toString());
				else if (!isDartCodeTestRun) // Suppress warning on test runs as they're fast and can launch before the server starts.
					this.logger.warn("DevTools server unavailable, not sending --devtools-server-address!");
			} catch (e) {
				this.logger.error(`Failed to get DevTools server address ${String(e)}`);
			}
		}

		if (isLogging || isDartCodeTestRun)
			this.addArgIfNotExist(args, ["-v"], ["--verbose", "-vv"]);
	}

	/** Adds `flutter test` tool arguments to `args` after user-supplied arguments. */
	protected addFlutterTestToolArgs(args: string[], debugConfig: DartVsCodeLaunchArgs, conf: ResourceConfig): void {
		args.push(...conf.flutterAdditionalArgs);
		args.push(...conf.flutterTestAdditionalArgs);
		for (const arg of getGlobalFlutterArgs())
			this.addArgIfNotExist(args, [arg]);

		if (debugConfig.deviceId)
			this.addArgIfNotExist(args, ["-d", debugConfig.deviceId], ["--device-id"]);

		if (conf.suppressTestTimeouts === "always" || (conf.suppressTestTimeouts === "debug" && !debugConfig.noDebug))
			this.addArgIfNotExist(args, ["--timeout", "1d"], ["--ignore-timeouts"]);
	}

	/**
	 * Checks whether `args` already specifies `option`, matching `--option=value`
	 * forms for long flags and `-o<value>` forms when `takesValue` is true for
	 * short flags. Values consumed by pass-through flag options are skipped so
	 * forwarded app or browser flags are not mistaken for Dart/Flutter CLI flags.
	 */
	protected hasArg(args: string[], option: string, takesValue = false): boolean {
		for (let i = 0; i < args.length; i++) {
			const arg = args[i];
			// Skip the next token when this option forwards arbitrary "-" flags to the app or browser.
			if (arg === "--dart-entrypoint-args" || arg === "-a" || arg === "--web-browser-flag") {
				i++;
				continue;
			}

			if (option.startsWith("--")) {
				if (arg === option || arg.startsWith(`${option}=`))
					return true;
				continue;
			}
			if (takesValue && option.startsWith("-")) {
				if (arg.startsWith(option))
					return true;
				continue;
			}
			if (arg === option)
				return true;
		}

		return false;
	}

	/** Appends `toAdd` to `args` unless `toAdd[0]` or any of `aliases` is already present. */
	protected addArgIfNotExist(args: string[], toAdd: [string] | [string, string], aliases: string[] = []): void {
		const takesValue = toAdd.length > 1;
		if (!this.hasArg(args, toAdd[0], takesValue) && !aliases.some((alias) => this.hasArg(args, alias, takesValue)))
			args.push(...toAdd);
	}
}

export class InitialLaunchJsonDebugConfigProvider implements DebugConfigurationProvider {
	constructor(private readonly logger: Logger, private readonly wsContext: DartWorkspaceContext) { }

	public async provideDebugConfigurations(folder: WorkspaceFolder | undefined, _token?: CancellationToken): Promise<DebugConfiguration[]> {
		const results: DebugConfiguration[] = [];

		const projectFolders = folder
			? await getAllProjectFolders(this.logger, getExcludedFolders, { requirePubspec: true, searchDepth: config.projectSearchDepth, workspaceFolders: [folder] })
			: [];
		const rootFolder = folder ? fsPath(folder.uri) : undefined;

		if (projectFolders.length) {
			for (const projectFolder of projectFolders) {
				const isFlutter = isFlutterProjectFolder(projectFolder);
				const name = path.basename(projectFolder);
				// Compute cwd, using undefined instead of empty if rootFolder === projectFolder
				const cwd = rootFolder ? path.relative(rootFolder, projectFolder) || undefined : undefined;

				if (isFlutter) {
					results.push({
						name,
						cwd,
						request: "launch",
						type: "dart",
					});
					results.push({
						name: `${name} (profile mode)`,
						cwd,
						request: "launch",
						type: "dart",
						flutterMode: "profile",
					});
					results.push({
						name: `${name} (release mode)`,
						cwd,
						request: "launch",
						type: "dart",
						flutterMode: "release",
					});
				} else {
					results.push({
						name,
						cwd,
						request: "launch",
						type: "dart",
					});
				}
			}
		} else {
			const isFlutter = this.wsContext.hasAnyFlutterProjects || hasFlutterExtension;
			results.push({
				name: isFlutter ? "Dart & Flutter" : "Dart",
				request: "launch",
				type: "dart",
			});
		}

		return results;
	}
}

export class DynamicDebugConfigProvider implements DebugConfigurationProvider {
	constructor(private readonly logger: Logger, private readonly deviceManager: FlutterDeviceManager | undefined) { }

	public async provideDebugConfigurations(folder: WorkspaceFolder | undefined, _token?: CancellationToken): Promise<DebugConfiguration[]> {
		const results: DebugConfiguration[] = [];

		const rootFolder = folder ? fsPath(folder.uri) : undefined;
		const projectFolders = folder
			? await getAllProjectFolders(this.logger, getExcludedFolders, { requirePubspec: true, searchDepth: config.projectSearchDepth, workspaceFolders: [folder] })
			: [];
		for (const projectFolder of projectFolders) {
			const isFlutter = isFlutterProjectFolder(projectFolder);
			const name = path.basename(projectFolder);
			// Compute cwd, using undefined instead of empty if rootFolder === projectFolder
			const cwd = rootFolder ? path.relative(rootFolder, projectFolder) || undefined : undefined;
			const exists = (p: string) => projectFolder && fs.existsSync(path.join(projectFolder, p));

			if (isFlutter && exists("lib/main.dart") && this.deviceManager) {
				results.push({
					name: `${name} (Flutter)`,
					program: "lib/main.dart",
					cwd,
					request: "launch",
					type: "dart",
				});
				const devices = await this.deviceManager.getValidDevicesForProject(projectFolder);
				for (const device of devices) {
					const deviceLabel = this.deviceManager?.labelForDevice(device);
					results.push({
						name: `${name} (Flutter ${deviceLabel})`,
						program: "lib/main.dart",
						cwd,
						deviceId: device.id,
						request: "launch",
						type: "dart",
					});
				}
				results.push({
					name: `${name} (Flutter profile mode)`,
					program: "lib/main.dart",
					cwd,
					request: "launch",
					type: "dart",
					flutterMode: "profile",
				});
				results.push({
					name: `${name} (Flutter release mode)`,
					program: "lib/main.dart",
					cwd,
					request: "launch",
					type: "dart",
					flutterMode: "release",
				});
			}
			if (!isFlutter && exists("web")) {
				results.push({
					name: `${name} (Dart Web)`,
					program: "web",
					cwd,
					request: "launch",
					type: "dart",
				});
			}
			if (exists("bin/main.dart")) {
				results.push({
					name: `${name} (Dart)`,
					program: "bin/main.dart",
					cwd,
					request: "launch",
					type: "dart",
				});
			}
			if (exists("test")) {
				results.push({
					name: `${name} (${isFlutter ? "Flutter" : "Dart"} Tests)`,
					program: "test",
					cwd,
					request: "launch",
					type: "dart",
				});
			}
			if (isFlutter && exists("integration_test")) {
				results.push({
					name: `${name} (${isFlutter ? "Flutter" : "Dart"} Integration Tests)`,
					program: "integration_test",
					cwd,
					request: "launch",
					type: "dart",
				});
			}
		}
		return results;
	}
}
