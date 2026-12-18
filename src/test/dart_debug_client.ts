import { DebugProtocol } from "@vscode/debugprotocol";
import { strict as assert } from "assert";
import { ChildProcess, spawn } from "child_process";
import { Writable } from "stream";
import { DebugAdapterTracker, DebugAdapterTrackerFactory, DebugSession, DebugSessionCustomEvent, window } from "vscode";
import { isWin } from "../shared/constants";
import { DartVsCodeLaunchArgs } from "../shared/debugging/interfaces";
import { DebuggerType } from "../shared/enums";
import { safeKill } from "../shared/processes";
import { TestSessionCoordinator } from "../shared/test/coordinator";
import { Notification, Test, TestDoneNotification, TestStartNotification } from "../shared/test_protocol";
import { withTimeout } from "../shared/utils";
import { getRandomInt } from "../shared/utils/fs";
import { waitFor } from "../shared/utils/promises";
import { DebugCommandHandler } from "../shared/vscode/interfaces";
import { DebugClient, ILocation, IPartialLocation } from "./debug_client_ms";
import { currentTestName, delay, logger, privateApi, watchPromise } from "./helpers";

const customEventsToForward = ["dart.log", "dart.serviceExtensionAdded", "dart.serviceRegistered", "dart.debuggerUris", "dart.exposeUrl", "flutter.appStart", "flutter.appStarted", "flutter.serviceExtensionStateChanged", "dart.toolEvent", "dart.flutter.devToolsDeepLink"];

type DebugClientArgs = { runtime: string, executable: string, args: string[] } | { runtime?: undefined, executable?: undefined, args?: undefined };

export function isProcessAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (e) {
		// EPERM means the process or group exists even though we cannot signal it.
		return (e as NodeJS.ErrnoException | undefined)?.code === "EPERM";
	}
}

function hasProcessExited(proc: ChildProcess): boolean {
	return proc.exitCode !== null || proc.signalCode !== null;
}

function defaultRunTaskkill(pid: number): Promise<void> {
	return new Promise<void>((resolve) => {
		try {
			const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" });
			killer.once("exit", () => resolve());
			killer.once("error", (e) => {
				logger.warn(`taskkill failed for PID ${pid}: ${String(e)}`);
				resolve();
			});
		} catch (e) {
			logger.warn(`Failed to spawn taskkill for PID ${pid}: ${String(e)}`);
			resolve();
		}
	});
}

export interface KillProcessTreeOptions {
	isProcessGroupLeader?: boolean;
	platform?: NodeJS.Platform;
	runTaskkill?: (pid: number) => Promise<void>;
	timeoutSeconds?: number;
}

/**
 * Terminates `proc` and its descendant processes and waits for them to exit.
 */
export async function killProcessTree(proc: ChildProcess, options: KillProcessTreeOptions = {}): Promise<void> {
	const platform = options.platform ?? process.platform;
	const pid = proc.pid;
	const hasLiveProcessGroup = platform !== "win32" && !!options.isProcessGroupLeader && !!pid && isProcessAlive(-pid);
	if (hasProcessExited(proc) && !hasLiveProcessGroup)
		return;

	if (!pid || pid <= 0) {
		// Do not call proc.kill() when there is no valid PID; on Node.js v22.x
		// (e.g. Antigravity 1.23.2 / Node.js v22.21.1), killing a failed spawn can
		// pass an uninitialized pid (such as 0) to kill(2) and signal the caller's
		// own process group (https://github.com/nodejs/node/issues/65052).
		return;
	}

	const timeoutSeconds = options.timeoutSeconds ?? 5;
	const runTaskkill = options.runTaskkill ?? defaultRunTaskkill;

	const exitPromise = new Promise<void>((resolve) => {
		if (hasProcessExited(proc)) {
			resolve();
			return;
		}
		const onExit = () => {
			proc.removeListener("exit", onExit);
			proc.removeListener("close", onExit);
			resolve();
		};
		proc.once("exit", onExit);
		proc.once("close", onExit);
	});

	if (platform === "win32") {
		try {
			await withTimeout(runTaskkill(pid), `Timed out running taskkill for PID ${pid}`, timeoutSeconds);
		} catch (e) {
			logger.warn(String(e));
		}
		if (!hasProcessExited(proc)) {
			try {
				safeKill(proc);
			} catch { }
		}
		try {
			await withTimeout(exitPromise, `Timed out waiting for process ${pid} to exit`, timeoutSeconds);
		} catch (e) {
			logger.warn(String(e));
		}
		return;
	}

	const targetPid = options.isProcessGroupLeader ? -pid : pid;
	const signalProcess = (signal: NodeJS.Signals) => {
		try {
			process.kill(targetPid, signal);
		} catch {
			if (!hasProcessExited(proc)) {
				try {
					safeKill(proc, signal);
				} catch { }
			}
		}
	};

	signalProcess("SIGTERM");
	await Promise.race([exitPromise, delay(500)]);
	if (!hasProcessExited(proc))
		signalProcess("SIGKILL");

	try {
		await withTimeout(exitPromise, `Timed out waiting for process ${pid} to exit`, timeoutSeconds);
	} catch (e) {
		logger.warn(String(e));
	}

	if (options.isProcessGroupLeader) {
		// On POSIX, the launcher shell may exit on SIGTERM while a child ignores it, so
		// wait briefly for the process group to drain and escalate to SIGKILL if needed.
		const groupExited = await waitFor(() => !isProcessAlive(-pid), 25, Math.min(timeoutSeconds * 1000, 2000));
		if (!groupExited) {
			signalProcess("SIGKILL");
			await waitFor(() => !isProcessAlive(-pid), 25, timeoutSeconds * 1000);
		}
	}
}

export class DartDebugClient extends DebugClient {
	public currentSession?: DebugSession;
	public currentTrackers: DebugAdapterTracker[] = [];
	public hasStarted = false;
	public hasTerminated = false;
	private hasEndedSession = false;
	private readonly isProcessGroupLeader: boolean;
	private stoppingAdapterPromise?: Promise<void>;

	constructor(public readonly debuggerType: DebuggerType, daArgs: DebugClientArgs, private readonly debugCommands: DebugCommandHandler, readonly testCoordinator: TestSessionCoordinator | undefined, private readonly debugTrackerFactories: DebugAdapterTrackerFactory[]) {
		const useShell = !!daArgs.runtime?.endsWith(".sh") || !!daArgs.runtime?.endsWith(".bat");
		const runtime = useShell ? `"${daArgs.runtime}"` : daArgs.runtime;
		const executable = useShell ? `"${daArgs.executable}"` : daArgs.executable;
		const args = useShell ? daArgs.args?.map((a) => `"${a}"`) : daArgs.args;
		const detached = !isWin ? true : undefined;
		super(runtime, executable, args, "dart", { detached, shell: useShell ? true : undefined }, true);
		this.isProcessGroupLeader = !isWin;

		// Tests can attach a lot of listeners, so bump the threshold for warning.
		this.setMaxListeners(30);

		// HACK to handle incoming requests..
		const me = (this as unknown as { dispatch(body: string): void });
		const oldDispatch = me.dispatch.bind(this);
		me.dispatch = (body: string) => {
			const rawData = JSON.parse(body) as DebugProtocol.ProtocolMessage;
			for (const tracker of this.currentTrackers) {
				if (tracker.onDidSendMessage)
					tracker.onDidSendMessage(rawData);
			}
			if (rawData.type === "request") {
				const request = rawData as DebugProtocol.Request;
				this.emit(request.command, request);
			} else {
				// Re-serialize rawData so DebugAdapterTracker.onDidSendMessage mutations take effect (matching VS Code).
				oldDispatch(JSON.stringify(rawData));
			}
		};

		// Set up handlers for any custom events our tests may rely on (can't find
		// a way to just do them all 🤷‍♂️).
		customEventsToForward.forEach((evt) => this.on(evt, (e: DebugSessionCustomEvent) => this.handleCustomEvent(e)));

		// Log important events to make troubleshooting tests easier.
		this.on("output", (event: DebugProtocol.OutputEvent) => {
			logger.info(`[${event.body.category}] ${event.body.output}`);
		});
		this.on("terminated", () => {
			this.hasTerminated = true;
			logger.info(`[terminated]`);
			this.handleSessionEnd();
		});
		this.on("stopped", (event: DebugProtocol.StoppedEvent) => {
			logger.info(`[stopped] ${event.body.reason}`);
		});
		this.on("initialized", () => {
			logger.info(`[initialized]`);
		});
		this.on("runInTerminal", (request: DebugProtocol.RunInTerminalRequest) => {
			logger.info(`[runInTerminal]`);

			const terminal = window.createTerminal({
				cwd: request.arguments.cwd,
				env: request.arguments.env,
				name: request.arguments.title,
				shellArgs: request.arguments.args.slice(1),
				shellPath: request.arguments.args[0],
			});

			terminal.show();
			void terminal.processId.then((pid) => {
				this.sendResponse(request, { shellProcessId: pid });
			});
		});
		// If we were given a test provider, forward the test notifications on to
		// it as it won't receive the events normally because this is not a Code-spawned
		// debug session.
		if (testCoordinator)
			this.on("dart.testNotification", (e: DebugSessionCustomEvent) => testCoordinator.handleDebugSessionCustomEvent(this.currentSession!.id, this.currentSession!.configuration.dartCodeDebugSessionID as string | undefined, e.event, e.body, this.currentSession!.configuration.cwd as string | undefined));
	}

	private handleSessionEnd(): void {
		if (this.hasEndedSession || !this.currentSession)
			return;
		this.hasEndedSession = true;
		const session = this.currentSession;
		for (const tracker of this.currentTrackers) {
			if (tracker.onWillStopSession)
				tracker.onWillStopSession();
		}
		this.testCoordinator?.handleDebugSessionEnd(session.id, session.configuration.dartCodeDebugSessionID as string | undefined);
		this.debugCommands.handleDebugSessionEnd(session);
		privateApi?.testController?.handleDebugSessionEnd(session);
	}

	public override stopAdapter(): Promise<void> {
		this._isStopping = true;
		this.stoppingAdapterPromise ??= (async () => {
			try {
				const proc = this.adapterProcess;
				if (proc)
					await killProcessTree(proc, { isProcessGroupLeader: this.isProcessGroupLeader });
			} finally {
				await super.stopAdapter();
				this.handleSessionEnd();
			}
		})();
		return this.stoppingAdapterPromise;
	}

	public override send<T extends DebugProtocol.Response>(command: string, args?: unknown): Promise<T> {
		for (const tracker of this.currentTrackers) {
			if (tracker.onWillReceiveMessage)
				tracker.onWillReceiveMessage({ command, arguments: args });
		}
		return super.send(command, args) as Promise<T>;
	}

	public override start(port?: number): Promise<void> {
		this.hasStarted = true;
		// Reset per-session state because some tests reuse a single DartDebugClient across multiple launches.
		this.hasTerminated = false;
		this.currentTrackers.length = 0;
		this._isStopping = false;
		this.stoppingAdapterPromise = undefined;
		if (port)
			throw new Error("Do not provide a port to DartDebugClient.start!");
		return super.start();
	}

	private sendResponse(request: DebugProtocol.Request, body: unknown): void {
		// Hack: Underlying class doesn't have response support.
		const me = (this as unknown as { outputStream: Writable, sequence: number });

		const response: DebugProtocol.Response = {
			body,
			command: request.command,
			// eslint-disable-next-line camelcase
			request_seq: request.seq,
			seq: me.sequence++,
			success: true,
			type: "response",
		};

		const json = JSON.stringify(response);
		me.outputStream.write(`Content-Length: ${Buffer.byteLength(json, "utf8")}\r\n\r\n${json}`, "utf8");
	}

	private handleCustomEvent(e: DebugSessionCustomEvent) {
		this.debugCommands.handleDebugSessionCustomEvent({
			body: e.body as unknown,
			event: e.event,
			session: this.currentSession!,
		});
	}

	public override async launch(launchArgs: DartVsCodeLaunchArgs & DebugProtocol.LaunchRequestArguments): Promise<void> {
		const configuration = Object.assign(
			{
				name: "Dart & Flutter",
				request: "launch",
				type: "dart",
			},
			launchArgs,
		);
		const currentSession = this.currentSession = {
			configuration,
			customRequest: async (cmd, args) => (await this.customRequest(cmd, args)).body as unknown,
			getDebugProtocolBreakpoint: () => { throw new Error("Not implemented for tests"); },
			id: `INTEGRATION-TEST-${getRandomInt(0x1000, 0x10000).toString(16)}`,
			name: configuration.name,
			type: configuration.type,
			workspaceFolder: undefined,
		};

		// The new DAP doesn't default to breaking on any exceptions so to simplify tests
		// set it based on whether we'd in debug mode or not.
		const isDebugging = !(launchArgs.noDebug ?? false);
		if (isDebugging)
			await this.setExceptionBreakpointsRequest({ filters: ["Unhandled"] });

		// Set up logging.
		for (const trackerFactory of this.debugTrackerFactories) {
			const tracker = await trackerFactory.createDebugAdapterTracker(currentSession);
			if (tracker) {
				this.currentTrackers.push(tracker);
				if (tracker.onWillStartSession)
					tracker.onWillStartSession();
			}
		}

		this.hasEndedSession = false;
		privateApi?.testController?.handleDebugSessionStart(currentSession);
		this.debugCommands.handleDebugSessionStart(currentSession);

		// We override the base method to swap for attachRequest when required, so that
		// all the existing methods that provide useful functionality but assume launching
		// (for ex. hitBreakpoint) can be used in attach tests.
		const response = await watchPromise("launch->initializeRequest", this.initializeRequest());
		if (response.body?.supportsConfigurationDoneRequest) {
			this._supportsConfigurationDoneRequest = true;
		}
		// Attach will be paused by default and issue a step when we connect; but our tests
		// generally assume we will automatically resume.
		if (launchArgs.request === "attach") {
			logger.info("Attaching to process...");
			const stoppedEvent = watchPromise("launch->attach->waitForEvent:stopped", this.waitForEvent("stopped", "waiting for stop event on attach to paused"));
			await watchPromise("launch->attach->attachRequest", this.attachRequest(launchArgs));
			logger.info("Waiting for stopped (step/entry) event...");
			const event = await stoppedEvent as DebugProtocol.StoppedEvent;
			// Allow either step (old DC DA) or entry (SDK DA).
			if (event.body.reason !== "step")
				assert.equal(event.body.reason, "entry");
			// HACK: Put a fake delay in after attachRequest to ensure isolates become runnable and breakpoints are transmitted
			// This should help fix the tests so we can be sure they're otherwise good, before we fix this properly.
			// https://github.com/Dart-Code/Dart-Code/issues/911
			await new Promise((resolve) => setTimeout(resolve, 1000));
			// It's possible the resume will never return because the process will terminate as soon as it starts resuming
			// so we will assume that if we get a terminate the resume worked.
			logger.info("Resuming and waiting for success or terminate...");
			await watchPromise(
				"launch()->attach->terminate/resume",
				Promise.race([
					this.waitForEvent("terminated", "waiting for termination or resume completion")
						.catch(() => {
							// Swallow errors, we're only using this to avoid waiting on a resume response forever.
							// It's possible it'll time out after some period because the test finished more quickly/slowly.
						}),
					this.resume(),
				]),
			);
		} else {
			await watchPromise("launch()->launchRequest", this.launchRequest(launchArgs));
		}
	}

	public setBreakpointWithoutHitting(launchArgs: DebugProtocol.LaunchRequestArguments, location: ILocation, expectedBPLocation?: IPartialLocation): Promise<unknown> {
		return this.hitBreakpoint(launchArgs, location, undefined, expectedBPLocation, true);
	}

	public async getMainThread(): Promise<DebugProtocol.Thread> {
		// For tests, we can assume the last thread is the "main" one, as dartdev, pub etc. will all
		// be spawned first.
		const threadsResponse = await this.threadsRequest();
		const threads = threadsResponse.body.threads;
		return threads[threads.length - 1];
	}

	public async resume(): Promise<DebugProtocol.ContinueResponse> {
		const thread = await this.getMainThread();
		return this.continueRequest({ threadId: thread.id });
	}

	public async stepIn(): Promise<DebugProtocol.StepInResponse> {
		const thread = await this.getMainThread();
		return this.stepInRequest({ threadId: thread.id });
	}

	public async getStack(startFrame?: number, levels?: number): Promise<DebugProtocol.StackTraceResponse> {
		const thread = await this.getMainThread();
		return this.stackTraceRequest({ threadId: thread.id, startFrame, levels });
	}

	private lastTestThatCalledGetTopFrameId: string | undefined = undefined;

	public async getTopFrameId(): Promise<number> {
		if (this.lastTestThatCalledGetTopFrameId === currentTestName) {
			throw new Error(`Test "${this.lastTestThatCalledGetTopFrameId}" called getTopFrameId() twice. For performance, only call once and reuse the value.`);
		}
		this.lastTestThatCalledGetTopFrameId = currentTestName;

		const stack = await this.getStack();
		return stack.body.stackFrames[0].id;
	}

	public async getTopFrameVariables(scope: "Exceptions" | "Locals", { frameId }: { frameId?: number } = {}): Promise<DebugProtocol.Variable[]> {
		frameId ??= await this.getTopFrameId();
		const scopes = await this.scopesRequest({ frameId });
		const matchingScope = scopes.body.scopes.find((s) => s.name === scope);
		assert.ok(matchingScope);
		return this.getVariables(matchingScope.variablesReference);
	}

	public async getVariables(variablesReference: number): Promise<DebugProtocol.Variable[]> {
		const variables = await this.variablesRequest({ variablesReference });
		return variables.body.variables;
	}

	public async evaluateForFrame(expression: string, { frameId, context }: { frameId?: number, context?: string; } = {}): Promise<{
		result: string;
		type?: string;
		variablesReference: number;
		namedVariables?: number;
		indexedVariables?: number;
	}> {
		frameId ??= await this.getTopFrameId();
		const result = await this.evaluateRequest({ expression, frameId, context });
		return result.body;
	}

	public assertOutputContains(category: string | undefined, text: string): Promise<DebugProtocol.OutputEvent> {
		let output = "";
		let cleanup = () => { };
		const textLF = text.replace(/\r/g, "");
		const textCRLF = textLF.replace(/\n/g, "\r\n");
		return withTimeout(
			new Promise<DebugProtocol.OutputEvent>((resolve) => {
				function handleOutput(event: DebugProtocol.OutputEvent) {
					if (!category || (event.body.category ?? "console") === category) {
						output += event.body.output;
						if (output.includes(textLF) || output.includes(textCRLF)) {
							resolve(event);
						}
					}
				}
				cleanup = () => this.removeListener("output", handleOutput);
				this.on("output", handleOutput);
			}),
			() => `Didn't find text "${text}" in ${category}\nGot: ${output}`,
		).finally(() => cleanup());
	}

	public async debuggerReady(): Promise<void> {
		await this.waitForCustomEvent("dart.debuggerUris");
		await delay(100);
	}

	public async flutterAppStarted(): Promise<void> {
		await this.waitForCustomEvent("flutter.appStarted");
		await delay(100);
	}

	public waitForCustomEvent<T>(type: string, filter?: (notification: T) => boolean): Promise<T> {
		return new Promise((resolve, reject) => {
			// Clear the timeout and both listeners whenever the promise settles.
			const cleanup = () => {
				clearTimeout(timeout);
				this.removeListener(type, handler);
				this.removeListener("terminated", onTerminated);
			};
			const timeout = setTimeout(
				() => {
					cleanup();
					reject(new Error(`No customEvent '${type}' matching ${String(filter)} received after ${this.defaultTimeout} ms`));
				},
				this.defaultTimeout,
			);
			const handler = (event: DebugProtocol.Event) => {
				try {
					const notification = event.body as T;
					if (!filter || filter(notification)) {
						cleanup();
						resolve(notification);
					}
				} catch (e) {
					cleanup();
					reject(e instanceof Error ? e : new Error(String(e)));
				}
			};
			const onTerminated = () => {
				cleanup();
				reject(new Error(`Debug session terminated while waiting for customEvent '${type}'`));
			};
			this.on(type, handler);
			// Do not reject immediately when this.hasTerminated is already true; callers such as
			// dart_test.test.ts register assertPassingTest() before runWithoutDebugging() calls start().
			this.on("terminated", onTerminated);
		});
	}

	public async waitForTestNotification<T extends Notification>(type: string, filter: (notification: T) => boolean): Promise<void> {
		await this.waitForCustomEvent<T>(
			"dart.testNotification",
			(event) => event.type === type && filter(event),
		);
	}
	public async tryWaitUntilGlobalEvaluationIsAvailable(): Promise<void> {
		// We can't evaluate until the main thread is runnable (which there's no event for) so
		// just retry for a short period until it works (or times out).
		await waitFor(() => this.evaluateRequest({ expression: `"test"` }).then(() => true, () => false));
	}

	private assertTestStatus(testName: string, expectedStatus: "success" | "failure" | "error"): Promise<void> {
		let test: Test;
		return Promise.all([
			this.waitForTestNotification<TestStartNotification>(
				"testStart",
				(e) => {
					if (e.test.name === testName) {
						test = e.test;
						return true;
					} else {
						return false;
					}
				},
			),
			this.waitForTestNotification<TestDoneNotification>(
				"testDone",
				(e) => {
					if (e.testID === test?.id) {
						assert.equal(e.result, expectedStatus, `Test ${test.name} result was not as expected`);
						assert.equal(e.skipped, false, `Test ${test.name} was unexpectedly skipped`);
						return true;
					} else {
						return false;
					}
				},
			),
		]).then(() => undefined);
	}

	public assertPassingTest(testName: string) {
		return this.assertTestStatus(testName, "success");
	}

	public assertFailingTest(testName: string) {
		return this.assertTestStatus(testName, "failure");
	}

	public assertErroringTest(testName: string) {
		return this.assertTestStatus(testName, "error");
	}

	public async waitForHotReload(): Promise<void> {
		// We might get the text in either stderr or stdout depending on
		// whether an error occurred during reassemble.
		await Promise.race([
			this.assertOutputContains("stdout", "Reloaded"),
			this.assertOutputContains("stderr", "Reloaded"),
			// TODO: Remove these two when web isn't doing restarts for reloads.
			this.assertOutputContains("stdout", "Restarted"),
			this.assertOutputContains("stderr", "Restarted"),
		]);
	}

	public async hotReload(options?: { skipDelay?: boolean }): Promise<void> {
		// If we reload too fast, things fail :-/
		if (!options?.skipDelay)
			await delay(500);

		await Promise.all([
			this.waitForHotReload(),
			this.customRequest("hotReload"),
		]);
	}

	/**
	 * Triggers the session's configured reload action (hot reload by default, or e.g. `hotRestart`
	 * for `webdev`) on an already-running shared debug session without awaiting completion.
	 *
	 * Replaces the cold-start `waitForEvent("initialized")` -> `setBreakpointsRequest` ->
	 * `configurationDoneRequest` + `launch` sequence (so callers set breakpoints via
	 * `dc.setBreakpointsRequest(...).then(() => dc.startReload())`) and differs from {@link hotReload},
	 * which awaits completion of the reload.
	 *
	 * Needed because Flutter's `hotReload` request blocks until `build()` finishes, which cannot happen
	 * while a test stops at a breakpoint inside `build()`. `SharedDebugSession` tracks the in-flight
	 * reload promise and awaits it once execution resumes (before later reloads/breakpoint changes or
	 * during `afterEach` cleanup).
	 *
	 * Rejects when called on a standalone (non-shared) client because no `SharedDebugSession` is
	 * managing the background reload promise; use {@link hotReload} or `launch` in standalone tests.
	 */
	public startReload(): Promise<void> {
		return Promise.reject(new Error("dc.startReload() is only supported in a shared debug session; use dc.hotReload() in standalone tests."));
	}

	/**
	 * Sets a breakpoint on an already-running shared debug session, triggers the session's configured
	 * reload via {@link startReload}, and waits until execution stops.
	 *
	 * Replaces {@link hitBreakpoint}, which sets a breakpoint as part of launching a new debug session.
	 * Instead of launching, this updates breakpoints on the live session, kicks off a tracked reload
	 * without blocking on `build()`, and awaits `assertStoppedLocation("breakpoint", expectedStopLocation ?? location)`.
	 *
	 * Rejects when called on a standalone (non-shared) client because there is no `SharedDebugSession`
	 * to track and await the pending reload; use {@link hitBreakpoint} in standalone tests.
	 *
	 * @param _location Breakpoint file path and 1-based line to set.
	 * @param _expectedStopLocation Optional stop assertions passed to `assertStoppedLocation("breakpoint", ...)`
	 * (defaults to `location`; pass `{}` on web to avoid source-map path/line mismatches).
	 */
	public reloadToBreakpoint(
		_location: { line: number; path: string },
		_expectedStopLocation?: IPartialLocation,
	): Promise<void> {
		return Promise.reject(new Error("dc.reloadToBreakpoint() is only supported in a shared debug session; use dc.hitBreakpoint() in standalone tests."));
	}
}
