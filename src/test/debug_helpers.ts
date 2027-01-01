import { DebugProtocol } from "@vscode/debugprotocol";
import { strict as assert } from "assert";
import * as fs from "fs";
import * as path from "path";
import { CancellationToken, commands, debug, DebugAdapterExecutable, DebugAdapterTrackerFactory, DebugConfiguration, DebugSession, TestItem, TestRunRequest, Uri, window, workspace, WorkspaceFolder } from "vscode";
import { vmServiceListeningBannerPattern } from "../../extensions/dart/src/debug/constants";
import { dartVMPath, flutterPath, isWin } from "../shared/constants";
import { DartVsCodeLaunchArgs } from "../shared/debugging/interfaces";
import { DebuggerType, LogCategory, VmServiceExtension } from "../shared/enums";
import { SpawnedProcess } from "../shared/interfaces";
import { logProcess } from "../shared/logging";
import { safeKill } from "../shared/processes";
import { escapeRegExp, withTimeout } from "../shared/utils";
import { fsPath } from "../shared/utils/fs";
import { TestOutlineInfo, TestOutlineVisitor } from "../shared/utils/outline";
import { getProgramPath } from "../shared/utils/test";
import { isInsideFolderNamed } from "../shared/vscode/utils";
import { DartDebugClient } from "./dart_debug_client";
import { currentTestName, defer, delay, fakeCancellationToken, findSuiteNode, getExpectedOutline, getLaunchConfiguration, logger, openFile, privateApi, sb, testProjectsFolder, waitForResult, watchPromise } from "./helpers";

// Use || so an empty FLUTTER_TEST_DEVICE_ID environment variable still falls back to "flutter-tester".
export const flutterTestDeviceId = process.env.FLUTTER_TEST_DEVICE_ID || "flutter-tester"; // eslint-disable-line @typescript-eslint/prefer-nullish-coalescing
export const flutterTestDeviceIsWeb = flutterTestDeviceId === "chrome" || flutterTestDeviceId === "web-server";

/**
 * Waits for {@link deviceId} (defaulting to {@link flutterTestDeviceId}) to be reported by the Flutter daemon.
 */
export async function waitForFlutterTestDevice(deviceId = flutterTestDeviceId, timeoutMilliseconds = 90000): Promise<void> {
	const deviceManager = privateApi.deviceManager;
	if (!deviceManager)
		throw new Error("Cannot wait for Flutter test device because deviceManager is not initialized");
	if (deviceManager.getDevice(deviceId))
		return;
	logger.info(`Waiting for Flutter test device "${deviceId}"...`, LogCategory.CI);
	await waitForResult(
		() => !!deviceManager.getDevice(deviceId),
		`Flutter test device "${deviceId}" did not become available`,
		timeoutMilliseconds,
	);
}

/**
 * Returns whether the target script or program for a test launch is inside an `integration_test` folder.
 */
function isIntegrationTestTarget(script?: Uri | string, extraConfiguration?: Record<string, unknown>): boolean {
	const program = typeof extraConfiguration?.program === "string" && extraConfiguration.program
		? extraConfiguration.program
		: undefined;
	const target = program ?? script ?? window.activeTextEditor?.document.uri;
	if (!target)
		return false;
	if (typeof target !== "string")
		return isInsideFolderNamed(target, "integration_test");

	const targetPath = getProgramPath(target);
	const workspaceFolder = workspace.workspaceFolders?.[0]
		? fsPath(workspace.workspaceFolders[0].uri)
		: undefined;
	const rawCwd = typeof extraConfiguration?.cwd === "string" && extraConfiguration.cwd
		? extraConfiguration.cwd
		: undefined;
	let baseFolder = workspaceFolder;
	if (rawCwd)
		baseFolder = path.isAbsolute(rawCwd) || !workspaceFolder ? rawCwd : path.join(workspaceFolder, rawCwd);
	const resolvedPath = !path.isAbsolute(targetPath) && baseFolder
		? path.join(baseFolder, targetPath)
		: targetPath;
	return isInsideFolderNamed(resolvedPath, "integration_test");
}

export async function startDebugger(dc: DartDebugClient, script?: Uri | string, extraConfiguration?: Record<string, unknown>): Promise<DebugConfiguration & DartVsCodeLaunchArgs & DebugProtocol.LaunchRequestArguments> {
	const needsFlutterDevice = dc.debuggerType === DebuggerType.Flutter
		|| (dc.debuggerType === DebuggerType.FlutterTest && (isIntegrationTestTarget(script, extraConfiguration) || !!extraConfiguration?.runTestsOnDevice));
	if (needsFlutterDevice) {
		extraConfiguration = Object.assign(
			{ deviceId: flutterTestDeviceId },
			extraConfiguration,
		);
	}
	const config = await getLaunchConfiguration(script, extraConfiguration);
	if (!config)
		throw new Error(`Could not get launch configuration (got ${config})`);

	await watchPromise("startDebugger->start", dc.start());
	return config satisfies DebugConfiguration & DartVsCodeLaunchArgs & DebugProtocol.LaunchRequestArguments;
}

export interface CleanableDebugClient {
	hasStarted: boolean;
	hasTerminated: boolean;
	on(event: "terminated", listener: () => void): unknown;
	terminateRequest(): Promise<unknown>;
	stop(): Promise<unknown>;
	stopAdapter(): Promise<unknown> | void;
}

export async function terminateAndCleanupDebugClient(
	dc: CleanableDebugClient,
	debuggerType: DebuggerType,
	testResult?: "failed" | "passed" | "pending",
	terminateTimeoutSeconds = 50,
): Promise<void> {
	if (!dc.hasStarted) {
		logger.info(`Skipping shutdown because it never started`);
		return;
	}
	let terminateError: Error | undefined;
	if (!dc.hasTerminated) {
		// Wait for a terminated event with a timeout.
		const terminatedEvent = new Promise<void>((resolve) => dc.on("terminated", resolve));
		try {
			dc.terminateRequest().catch((e) => logger.warn(e));
			// Tests may require a second terminateRequest because they first print "waiting for test to finish...".
			if (debuggerType === DebuggerType.DartTest || debuggerType === DebuggerType.FlutterTest || debuggerType === DebuggerType.WebTest) {
				await Promise.race([delay(300), terminatedEvent]);
				// If we still hasn't terminated, send the second.
				if (!dc.hasTerminated) {
					dc.terminateRequest().catch((e) => logger.warn(e));
					await Promise.race([delay(300), terminatedEvent]);
				}
			}
		} catch (e) {
			logger.warn(e);
		}
		try {
			await withTimeout(terminatedEvent, "Timed out terminating and cleaning up!", terminateTimeoutSeconds);
		} catch (e) {
			terminateError = e instanceof Error ? e : new Error(String(e));
			logger.error(`Error terminating debug adapter: ${String(e)}`);
		}
	}

	if (terminateError) {
		// Force-kill the hung adapter (and its process tree) instead of sending
		// disconnectRequest, which may also hang.
		try {
			await dc.stopAdapter();
		} catch (e) {
			logger.warn(e);
		}
	} else {
		try {
			// Bound dc.stop() because disconnectRequest() has no timeout and can hang after termination.
			await withTimeout(dc.stop(), "Timed out stopping debug client!", 5);
		} catch (e) {
			logger.warn(e);
			// Force-kill the adapter process if disconnectRequest() timed out or failed.
			try {
				await dc.stopAdapter();
			} catch (e2) {
				logger.warn(e2);
			}
		}
	}

	// Only fail the cleanup hook if the test itself passed; otherwise preserve the original
	// test failure and allow Mocha retries to continue without aborting the suite.
	if (terminateError && testResult === "passed")
		throw terminateError;
}

export function createDebugClient(debuggerType: DebuggerType, { autoCleanup = true }: { autoCleanup?: boolean } = {}) {
	const descriptor = privateApi.debugAdapterDescriptorFactory.descriptorForType(debuggerType);
	const trackerFactories = privateApi.trackerFactories as DebugAdapterTrackerFactory[];
	const dc = descriptor instanceof DebugAdapterExecutable
		? new DartDebugClient(
			debuggerType,
			{
				args: descriptor.args.slice(1),
				executable: descriptor.args[0],
				runtime: descriptor.command,
			},
			privateApi.debugCommands,
			privateApi.testCoordinator,
			trackerFactories,
		)
		: undefined;
	if (!dc)
		throw Error(`Unknown debug descriptor type ${descriptor.constructor.name}`);

	dc.defaultTimeout = 120000;
	const thisDc = dc;
	if (autoCleanup)
		defer("Terminate and clean up debug client/adapter", (testResult) => terminateAndCleanupDebugClient(thisDc, debuggerType, testResult));
	return thisDc;
}

export function startFakeDebugSession(options?: {
	debuggerType?: DebuggerType;
	hasStarted?: boolean;
	id?: string;
	name?: string;
	configuration?: Partial<DebugConfiguration & DartVsCodeLaunchArgs>;
}): DebugSession & { hotReloadCount: number; hotRestartCount: number } {
	const debuggerType = options?.debuggerType;
	const configuration = {
		debuggerType,
		name: options?.name ?? "Fake Debug Session",
		request: "launch",
		type: "dart",
		...options?.configuration,
	};

	let hotReloadCount = 0;
	let hotRestartCount = 0;
	const session = {
		configuration,
		id: options?.id ?? `fake-${debuggerType ?? "session"}`,
		name: configuration.name,
		type: configuration.type,
		workspaceFolder: undefined,
		getDebugProtocolBreakpoint() { return Promise.resolve(undefined); },
		// eslint-disable-next-line @typescript-eslint/require-await -- Keep exceptions async.
		async customRequest(command: string) {
			if (command === "hotReload")
				hotReloadCount++;
			else if (command === "hotRestart")
				hotRestartCount++;
		},
		get hotReloadCount() { return hotReloadCount; },
		get hotRestartCount() { return hotRestartCount; },
	} as DebugSession & { hotReloadCount: number; hotRestartCount: number };

	const dartSession = privateApi.debugCommands.handleDebugSessionStart(session);
	if (options?.hasStarted && dartSession)
		dartSession.hasStarted = true;
	defer("Remove fake debug session", () => privateApi.debugCommands.handleDebugSessionEnd(session));

	return session;
}

export type ResolvedDartDebugConfig = DebugConfiguration & DartVsCodeLaunchArgs & { dartCodeDebugSessionID?: string; debuggerType?: DebuggerType };

/**
 * Runs a launch configuration through both `resolveDebugConfiguration` and
 * `resolveDebugConfigurationWithSubstitutedVariables` on `DebugConfigProvider`.
 */
export async function resolveWithProvider(folder: WorkspaceFolder | undefined, config: DebugConfiguration): Promise<ResolvedDartDebugConfig | undefined | null> {
	const preResolved = await privateApi.debugProvider.resolveDebugConfiguration?.(folder, Object.assign({}, config));
	if (!preResolved)
		return preResolved;
	return await privateApi.debugProvider.resolveDebugConfigurationWithSubstitutedVariables?.(folder, preResolved) as ResolvedDartDebugConfig | undefined | null;
}

/**
 * Stubs `debug.startDebugging` to run each config through {@link resolveWithProvider}
 * and append any resolved config to {@link resolvedConfigs}.
 */
export function stubStartDebuggingWithResolution(resolvedConfigs: ResolvedDartDebugConfig[]) {
	return sb.stub(debug, "startDebugging").callsFake(async (folder, nameOrConfig) => {
		if (typeof nameOrConfig === "string")
			return false;
		const resolved = await resolveWithProvider(folder, nameOrConfig);
		if (resolved)
			resolvedConfigs.push(resolved);
		return !!resolved;
	});
}

/*
 * Runs an action that would call `debug.startDebugging` and returns every launch
 * configuration it tried to start, without spawning a debug session.
 *
 * The stub resolves `false` on purpose. Test commands only finish after the session
 * terminates when start reports success, and a stub never produces that event.
 */
export async function captureStartDebuggingConfigs(start: () => Thenable<unknown>): Promise<Array<DebugConfiguration & DartVsCodeLaunchArgs>> {
	const startDebugging = sb.stub(debug, "startDebugging").resolves(false);
	await start();
	assert.ok(startDebugging.called);
	return startDebugging.getCalls().map((call) => call.args[1] as DebugConfiguration & DartVsCodeLaunchArgs);
}

/*
 * Runs the CodeLens outline command for one discovered test and returns the launch
 * configuration that would have been started.
 */
export async function captureTestDebugConfiguration(fileUri: Uri, selectTest: (test: TestOutlineInfo) => boolean): Promise<DebugConfiguration & DartVsCodeLaunchArgs> {
	const editor = await openFile(fileUri);
	const outline = await getExpectedOutline(editor.document);

	const visitor = new TestOutlineVisitor(logger, fsPath(fileUri));
	visitor.visit(outline);
	const test = visitor.tests.find(selectTest);
	if (!test)
		throw new Error(`Did not find a matching test in ${fileUri.toString()}`);

	const configs = await captureStartDebuggingConfigs(() => commands.executeCommand("_dart.startWithoutDebuggingTestFromOutline", test, undefined));
	assert.equal(configs.length, 1);
	return configs[0];
}

/*
 * Runs the VS Code test controller for the supplied request and returns every launch
 * configuration that would have been started. `isDebug` selects the Debug profile.
 */
export async function captureTestDebugConfigurations(createRequest: () => TestRunRequest, isDebug = false, token: CancellationToken = fakeCancellationToken): Promise<Array<DebugConfiguration & DartVsCodeLaunchArgs>> {
	const controller = privateApi.testController!;
	return captureStartDebuggingConfigs(() => controller.runTests(isDebug, false, createRequest(), token));
}

/*
 * Runs the VS Code test controller for items chosen from one suite and returns the
 * single launch configuration that would have been started.
 */
export async function captureTestDebugConfigurationForItems(fileUri: Uri, selectItems: (suiteNode: TestItem) => TestItem[], isDebug = false): Promise<DebugConfiguration & DartVsCodeLaunchArgs> {
	const editor = await openFile(fileUri);
	await getExpectedOutline(editor.document);
	// The test tree is cleared between tests, so rebuild the suite from the cached outline.
	privateApi.testDiscoverer?.forceUpdate(fileUri);

	const suiteNode = findSuiteNode(fsPath(fileUri));
	if (!suiteNode)
		throw new Error(`Unable to find suite node for ${fileUri.toString()}`);

	const configs = await captureTestDebugConfigurations(() => new TestRunRequest(selectItems(suiteNode)), isDebug);
	assert.equal(configs.length, 1);
	return configs[0];
}

/** Waits for all the provided promises, but throws if the debugger terminates before they complete. */
export function waitAllThrowIfTerminates(dc: DartDebugClient, ...promises: Array<Promise<unknown>>): Promise<void> {
	if (dc.hasTerminated) {
		// Attach no-op handlers so already-started promises cannot trigger unhandled rejections.
		for (const promise of promises)
			void promise.catch(() => undefined);
		return Promise.reject(new Error("Debug session already terminated"));
	}
	return new Promise<void>((resolve, reject) => {
		let timeout: NodeJS.Timeout | undefined;
		// Clean up the listener and grace timer so they do not leak when promises settle first.
		const cleanup = () => {
			dc.off("terminated", onTerminated);
			if (timeout) {
				clearTimeout(timeout);
				timeout = undefined;
			}
		};
		const onTerminated = () => {
			// Wait a small amount to allow other awaited tasks to complete.
			timeout = setTimeout(() => {
				cleanup();
				reject(new Error("Terminated while waiting for other promises!"));
			}, 500);
		};
		dc.once("terminated", onTerminated);
		Promise.all(promises).finally(cleanup).then(() => resolve(), reject);
	});
}

export function ensureVariable(variables: DebugProtocol.Variable[], evaluateName: string | undefined, name: string, value: string | { starts?: string, ends?: string }) {
	assert.ok(variables?.length, "No variables given to search");
	const foundVariable = variables.find((v) => v.name === name);
	assert.ok(
		foundVariable,
		`Couldn't find variable ${name} in\n`
		+ variables.map((v) => `        ${v.name}: ${v.value}`).join("\n"),
	);
	assert.equal(foundVariable.evaluateName, evaluateName);
	if (typeof value === "string")
		assert.equal(foundVariable.value, value);
	else {
		if (value.starts)
			assert.equal(foundVariable.value.slice(0, value.starts.length), value.starts);
		if (value.ends)
			assert.equal(foundVariable.value.slice(-value.ends.length), value.ends);
	}
}

export function ensureNoVariable(variables: DebugProtocol.Variable[], name: string) {
	assert.ok(variables, "No variables given to search");
	const foundVariable = variables.find((v) => v.name === name);
	assert.ok(!foundVariable, `Found unexpected variable ${name}!`);
}

export function ensureVariableWithIndex(variables: DebugProtocol.Variable[], index: number, evaluateName: string | undefined, name: string, value: string | { starts?: string, ends?: string }) {
	assert.ok(variables?.length, "No variables given to search");
	const foundIndex = variables.findIndex((v) => v.name === name);
	assert.equal(index, foundIndex, `Found variable ${name} at index ${foundIndex} but expected ${index}`);
	ensureVariable(variables, evaluateName, name, value);
}

export async function ensureVariableEvaluateName(dc: DartDebugClient, variable: DebugProtocol.Variable, { frameId }: { frameId?: number } = {}) {
	const evaluateName = variable.evaluateName;
	if (!evaluateName)
		return;
	frameId ??= await dc.getTopFrameId();
	const evaluateResult = (await dc.evaluateRequest({ expression: evaluateName, frameId })).body;
	assert.ok(evaluateResult);
	if (variable.value.endsWith("…\"")) {
		// If the value was truncated, the evaluate responses should be longer
		const prefix = variable.value.slice(1, -2); // Strip quotes
		assert.ok(evaluateResult.result.length > prefix.length);
		assert.equal(evaluateResult.result.slice(1, prefix.length + 1), prefix);
	} else {
		// Otherwise it should be the same.
		assert.equal(evaluateResult.result, variable.value);
	}
	assert.equal(!!evaluateResult.variablesReference, !!variable.variablesReference);
}

interface MapEntry {
	key: {
		evaluateName: string | undefined;
		name: string;
		value: string;
	};
	value: {
		evaluateName: string | undefined;
		name: string;
		value: string;
	};
}

export async function ensureMapEntries(mapEntries: DebugProtocol.Variable[], entries: MapEntry[], dc: DartDebugClient) {
	assert.ok(mapEntries);
	// Fetch the children for all entries concurrently.
	const fetchedEntries = await Promise.all(mapEntries.map(async (mapEntry) => {
		const variable = await dc.getVariables(mapEntry.variablesReference);

		const key = variable[0];
		const value = variable[1];
		assert.ok(key, "Didn't get Key variable");
		assert.ok(value, "Didn't get Value variable");
		return { key, value };
	}));

	const keyValues = fetchedEntries.map(({ key, value }) => `${key.value}=${value.value}`);
	for (const entry of entries) {
		const found = fetchedEntries.some(({ key, value }) =>
			key.name === entry.key.name
			&& key.value === entry.key.value
			&& key.evaluateName === entry.key.evaluateName
			&& value.evaluateName === entry.value.evaluateName
			&& value.name === entry.value.name
			&& value.value === entry.value.value);
		assert.ok(found, `Didn't find map entry for ${entry.key.value}=${entry.value.value}\nGot:\n  ${keyValues.join("\n  ")})`);
	}
}

export async function getVariablesTree(dc: DartDebugClient, variablesReference: number): Promise<string[]> {
	let outputLines: string[] = [];
	for (const variable of await dc.getVariables(variablesReference)) {
		// Ignore types that recurse indefinitely, or we just don't want to check
		// in tests.
		if (variable.name === "runtimeType" || variable.name === "hashCode")
			continue;
		outputLines.push(`${variable.name}=${variable.value}`);
		if (variable.variablesReference) {
			const childLines = await getVariablesTree(dc, variable.variablesReference);
			outputLines = outputLines.concat(childLines.map((l) => `  ${l}`));
		}
	}
	return outputLines;
}

export function spawnDartProcessPaused(program: Uri, cwd: Uri, ...vmArgs: string[]): DartProcess {
	const programPath = fsPath(program);
	const cwdPath = fsPath(cwd);
	const dartPath = path.join(privateApi.workspaceContext.sdks.dart, dartVMPath);
	const debugArgs = [
		"--enable-vm-service=0",
		"--pause_isolates_on_start=true",
	];
	const allArgs = [
		...debugArgs,
		...vmArgs,
		programPath,
	];
	logger.info(`Spawning ${dartPath} in ${cwdPath} with args ${JSON.stringify(allArgs)}`);
	const process = privateApi.safeToolSpawn(
		cwdPath,
		dartPath,
		allArgs,
	);
	logProcess(logger, LogCategory.CI, process);
	const dartProcess = new DartProcess(process);
	defer("Kill spawned Dart process", () => {
		if (!dartProcess.hasExited)
			safeKill(dartProcess.process);
	});
	return dartProcess;
}

export async function spawnFlutterProcess(script: string | Uri): Promise<DartProcess> {
	const config = await getLaunchConfiguration(script, { deviceId: "flutter-tester" });
	if (!config)
		throw new Error(`Could not get launch configuration (got ${config})`);
	const binPath = path.join(config.flutterSdkPath!, flutterPath);
	const args = [
		"run",
		"-d",
		config.deviceId as string,
		"--start-paused",
	];
	const process = privateApi.safeToolSpawn(config.cwd, binPath, args);
	logger.info(`(PROC ${process.pid}) Spawned ${binPath} ${args.join(" ")} in ${config.cwd}`, LogCategory.CommandProcesses);
	logProcess(logger, LogCategory.CI, process);
	const flutterProcess = new DartProcess(process);
	defer("Kill spawned Flutter process", () => {
		// TODO: This may not be terminating correctly, as it may terminate the
		// shell process and not the child processes.
		if (!flutterProcess.hasExited)
			safeKill(flutterProcess.process);
	});
	return flutterProcess;
}

class DartProcess {
	public readonly vmServiceUri: Promise<string>;
	public readonly exitCode: Promise<number | null>;
	public get hasExited() { return this.exited; }
	private exited = false;

	constructor(public readonly process: SpawnedProcess) {
		this.vmServiceUri = new Promise((resolve, reject) => {
			process.stdout.on("data", (data: Buffer | string) => {
				const match = vmServiceListeningBannerPattern.exec(data.toString());
				if (match)
					resolve(match[1]);
			});
			// Reject if the process fails or exits before printing the banner instead of hanging indefinitely.
			process.once("exit", (code, signal) => reject(new Error(`Process exited before printing VM service URI (code=${code}, signal=${signal}).`)));
			process.once("error", reject);
		});
		// Callers such as --write-service-info tests may ignore vmServiceUri, so avoid unhandled rejections.
		void this.vmServiceUri.catch(() => undefined);
		this.exitCode = new Promise<number | null>((resolve) => {
			process.on("exit", (code) => { this.exited = true; resolve(code); });
		});
	}
}

export async function killFlutterTester(): Promise<void> {
	// privateApi may be unavailable if the test was skipped (eg. Flutter Bazel on
	// Windows), so we can't call privateApi.safeToolSpawn here (though also should
	// not need to).
	if (!privateApi)
		return;

	let foundLingeringProcess = false;
	await new Promise<void>((resolve) => {
		const proc = isWin
			? privateApi.safeToolSpawn(undefined, "taskkill", ["/IM", "flutter_tester.exe", "/F"])
			: privateApi.safeToolSpawn(undefined, "pkill", ["-f", `[f]lutter_tester.*${escapeRegExp(fs.realpathSync(testProjectsFolder))}`]);
		// Resolve on spawn error so teardown cannot hang if taskkill/pkill fails to launch.
		proc.on("error", (error) => {
			logger.warn(`Failed to terminate lingering flutter_tester processes: ${error?.message}`, LogCategory.CI);
			resolve();
		});
		proc.on("exit", (code: number) => {
			if (isWin ? code !== 128 : code === 0) {
				foundLingeringProcess = true;
				logger.warn(`flutter_tester process(s) remained after test (${currentTestName}). These have been terminated to avoid affecting future tests, ` +
					`but may indicate something is not cleaning up correctly`, LogCategory.CI);
			}
			resolve();
		});
	});

	// Only dump running processes on POSIX when pkill actually terminated lingering flutter_tester processes.
	if (!isWin && foundLingeringProcess) {
		await new Promise<void>((resolve) => {
			const proc2 = privateApi.safeToolSpawn(undefined, "ps", ["-x"]);

			proc2.stdout.setEncoding("utf8");
			proc2.stdout.on("data", (data: Buffer | string) => logger.info(data.toString()));
			proc2.stderr.setEncoding("utf8");
			proc2.stderr.on("data", (data: Buffer | string) => logger.info(data.toString()));
			// Resolve on spawn error so teardown cannot hang if ps fails to launch.
			proc2.on("error", (error) => {
				logger.info(error?.message);
				resolve();
			});

			proc2.on("exit", () => resolve());
		});
	}
}

export function isSdkFrame(frame: DebugProtocol.StackFrame) {
	return frame.source?.name?.startsWith("dart:");
}

export function isExternalPackage(frame: DebugProtocol.StackFrame) {
	return frame.source?.name && frame.source.name.startsWith("package:") && !isLocalPackage(frame);
}

export function isLocalPackage(frame: DebugProtocol.StackFrame) {
	return frame.source?.name && frame.source.name.startsWith("package:") &&
		// Packages known to be local (from our test projects).
		(frame.source.name.includes("my_package")
			|| frame.source.name.includes("hello_world")
			|| frame.source.name.includes("example"));
}

export function isUserCode(frame: DebugProtocol.StackFrame) {
	return frame.source?.name
		&& !frame.source.name.startsWith("dart:")
		&& (!frame.source.name.startsWith("package:") || isLocalPackage(frame));
}

export function ensureFrameCategories(frames: DebugProtocol.StackFrame[], presentationHint: string | undefined, origin: string | undefined) {
	assert.notEqual(frames.length, 0);
	for (const frame of frames) {
		assert.equal(frame.source!.presentationHint, presentationHint);
		assert.equal(frame.source!.origin, origin);
	}
}

export async function ensureServiceExtensionValue(id: VmServiceExtension, expected: unknown, dc: DartDebugClient) {
	const value = await privateApi.debugCommands.vmServices.getCurrentServiceExtensionValue(dc.currentSession, id);
	assert.equal(value, expected);
}

export function sdkPathForFile(file: string) {
	return path.join(privateApi.workspaceContext.sdks.dart, isWin ? file.replace(/\//g, "\\") : file);
}

