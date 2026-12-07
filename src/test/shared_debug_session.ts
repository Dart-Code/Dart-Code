import { Test } from "mocha";
import { DebuggerType } from "../shared/enums";
import { DartDebugClient } from "./dart_debug_client";
import { createDebugClient, startDebugger, terminateAndCleanupDebugClient, waitAllThrowIfTerminates } from "./debug_helpers";

/**
 * Subset of outgoing DAP request fields inspected via `DebugAdapterTracker.onWillReceiveMessage`.
 * Intercepted because shared tests send `setBreakpoints` and `continue` directly on `dc` rather
 * than only through `SharedDebugSession` helpers.
 */
interface DebugRequestMessage {
	/** DAP request arguments for commands like `setBreakpoints`. */
	arguments?: {
		/** Breakpoint list being applied; empty/omitted clears breakpoints for the source file. */
		breakpoints?: unknown[];
		/** Target source descriptor containing the file path for breakpoint requests. */
		source?: {
			path?: string;
		};
	};
	/** DAP request command name (such as `"setBreakpoints"` or `"continue"`). */
	command?: string;
}

/**
 * Configuration options for {@link SharedDebugSession}.
 */
export interface SharedDebugSessionOptions {
	/** Optional cleanup callback invoked after terminating/discarding a debug session (e.g., killing `flutter_tester`). */
	afterTerminate?: () => Promise<unknown>;
	/** Debugger type passed to {@link createDebugClient} and {@link terminateAndCleanupDebugClient}. */
	debuggerType: DebuggerType;
	/** Optional launch configuration overrides forwarded to {@link startDebugger}. */
	extraConfiguration?: Parameters<typeof startDebugger>[2];
	/** Callback invoked whenever a new shared {@link DartDebugClient} is created so the test suite's `dc` reference stays current. */
	onClient: (client: DartDebugClient) => void;
	/** Entry-point script or launch target passed to {@link startDebugger}. */
	script: Parameters<typeof startDebugger>[1];
	/** Promise factory resolving once the launched debug session is ready for tests (e.g., `client.flutterAppStarted()`). */
	waitForReady: (client: DartDebugClient) => Promise<unknown>;
}

/**
 * Shares a single launched {@link DartDebugClient} across multiple Mocha tests without merging
 * their test bodies.
 *
 * Constructing an instance inside a Mocha `describe(...)` block immediately creates a nested
 * `"shared session"` suite with its own `beforeEach`, `afterEach`, and `after` hooks. Calling
 * {@link SharedDebugSession.it} appends tests directly to that nested suite, keeping tests at
 * their original file locations while executing them contiguously after outer standalone tests
 * (avoiding interleaving with outer per-test teardown) with no separate registration step. Outer
 * `beforeEach` hooks can check {@link SharedDebugSession.ownsTest} to skip creating or tearing
 * down a per-test debug client.
 *
 * The session launches lazily on the first shared test, tracks paused state, touched breakpoint
 * files, and in-flight hot reloads across direct `dc` calls, resets state between passing tests by
 * clearing breakpoints and resuming (plus awaiting any pending reload), and discards the session
 * whenever a test fails, hits an intermediate Mocha retry (`state === undefined`), or errors during
 * cleanup.
 */
export class SharedDebugSession {
	/** Nested `"shared session"` Mocha suite holding all tests registered via {@link it}. */
	private readonly suite: Mocha.Suite;
	/** Active shared debug client, or `undefined` before first launch or after termination/discard. */
	private client: DartDebugClient | undefined;
	/** Coalesced startup promise so concurrent callers wait on the same initial launch. */
	private startPromise: Promise<DartDebugClient> | undefined;
	/** Whether the isolate is currently stopped at a breakpoint/pause event. */
	private isPaused = false;
	/** In-flight `hotReload()` promise started by {@link startReload}, awaited on {@link resume} or `afterEach` cleanup. */
	private pendingReload: Promise<unknown> | undefined;
	/** Source file paths that currently have breakpoints set during this session, cleared in `afterEach`. */
	private readonly breakpointFiles = new Set<string>();

	/**
	 * Creates the nested `"shared session"` suite and attaches session lifecycle hooks.
	 *
	 * @param options Session launch, readiness, and teardown configuration.
	 */
	constructor(private readonly options: SharedDebugSessionOptions) {
		const cleanup = (testState?: Mocha.Test["state"]) => this.cleanupAfterTest(testState);
		this.suite = describe("shared session", () => {
			beforeEach("ensure shared debug session", () => this.ensureRunning());
			afterEach("clean up shared debug session", function () {
				return cleanup(this.currentTest?.state);
			});
			after("terminate shared debug session", () => this.discard("passed"));
		});
	}

	/**
	 * Registers a test directly on the nested `"shared session"` Mocha suite.
	 *
	 * @param title Test title passed to Mocha's `Test`.
	 * @param fn Test callback; omit for a pending (skipped) test.
	 * @returns The created Mocha `Test` instance.
	 */
	public it(title: string, fn?: Mocha.Func | Mocha.AsyncFunc): Mocha.Test {
		const test = new Test(title, this.suite.isPending() ? undefined : fn);
		test.file = this.suite.file;
		this.suite.addTest(test);
		return test;
	}

	/**
	 * Returns whether `test` belongs to this shared session suite.
	 *
	 * Outer `beforeEach` hooks use this to skip creating a fresh per-test debug client or scheduling
	 * per-test process cleanup while shared tests are running. Checking `test?.parent` also covers
	 * cloned test instances created by Mocha retries.
	 *
	 * @param test Mocha runnable (typically `this.currentTest` in an outer hook).
	 * @returns `true` if `test` is directly inside this session's nested suite.
	 */
	public ownsTest(test: Mocha.Runnable | undefined): boolean {
		return test?.parent === this.suite;
	}

	/**
	 * Starts a hot reload without awaiting completion, tracking it until {@link resume} or `afterEach` cleanup.
	 *
	 * Needed because `hotReload()` does not resolve until the frame finishes building, which blocks
	 * whenever a test intentionally stops at a breakpoint inside `build()`.
	 */
	public async startReload(): Promise<void> {
		const client = await this.ensureRunning();
		if (this.pendingReload)
			await this.pendingReload;

		const reload = client.hotReload();
		// Suppress unhandled rejection if another assertion fails first; resume/cleanup awaits it.
		void reload.catch(() => undefined);
		this.pendingReload = reload;
	}

	/**
	 * Sets a single breakpoint, triggers a hot reload, and waits until that breakpoint is hit.
	 *
	 * @param expectedLocation Breakpoint file path and 1-based line expected to stop.
	 */
	public async hitBreakpoint(expectedLocation: { line: number; path: string }): Promise<void> {
		const client = await this.ensureRunning();
		await waitAllThrowIfTerminates(
			client,
			client.assertStoppedLocation("breakpoint", expectedLocation),
			client.setBreakpointsRequest({
				breakpoints: [{ line: expectedLocation.line }],
				source: { path: expectedLocation.path },
			}).then(() => this.startReload()),
		);
	}

	/**
	 * Resumes execution if paused and awaits any in-flight hot reload started via {@link startReload}.
	 */
	public async resume(): Promise<void> {
		const client = await this.ensureRunning();
		const reload = this.pendingReload;
		this.pendingReload = undefined;
		if (!this.isPaused && !reload)
			return;

		await waitAllThrowIfTerminates(
			client,
			...(this.isPaused ? [client.resume()] : []),
			...(reload ? [reload] : []),
		);
	}

	/**
	 * Resets per-session tracking state without modifying `this.client`.
	 */
	private resetState(): void {
		this.isPaused = false;
		this.pendingReload = undefined;
		this.breakpointFiles.clear();
	}

	/**
	 * Subscribes to DAP events and outgoing client requests on `client` to track paused state and breakpoints.
	 *
	 * @param client Newly created shared debug client.
	 */
	private attachListeners(client: DartDebugClient): void {
		client.on("stopped", () => {
			this.isPaused = true;
		});
		client.on("continued", () => {
			this.isPaused = false;
		});
		client.on("terminated", () => {
			if (this.client === client)
				this.resetState();
		});
		// Inspect outgoing requests so tests calling dc.setBreakpointsRequest/dc.resume directly stay tracked.
		client.currentTrackers.push({
			onWillReceiveMessage: (message: DebugRequestMessage) => {
				if (message.command === "setBreakpoints" && message.arguments?.source?.path) {
					if (message.arguments.breakpoints?.length)
						this.breakpointFiles.add(message.arguments.source.path);
					else
						this.breakpointFiles.delete(message.arguments.source.path);
				} else if (message.command === "continue")
					this.isPaused = false;
			},
		});
	}

	/**
	 * Returns the live shared debug client, launching a fresh session if none is active or the prior one terminated.
	 *
	 * @returns A launched and ready {@link DartDebugClient}.
	 */
	private async ensureRunning(): Promise<DartDebugClient> {
		if (this.client && !this.client.hasTerminated)
			return this.client;

		if (this.startPromise)
			return this.startPromise;

		this.startPromise = this.startSession();
		try {
			return await this.startPromise;
		} finally {
			this.startPromise = undefined;
		}
	}

	/**
	 * Creates, configures, and launches a new shared debug client and waits until `waitForReady` settles.
	 *
	 * @returns The launched {@link DartDebugClient}.
	 */
	private async startSession(): Promise<DartDebugClient> {
		this.resetState();
		const client = createDebugClient(this.options.debuggerType, { autoCleanup: false });
		this.client = client;
		this.options.onClient(client);
		this.attachListeners(client);

		const config = await startDebugger(client, this.options.script, this.options.extraConfiguration);
		await waitAllThrowIfTerminates(
			client,
			client.configurationSequence(),
			this.options.waitForReady(client),
			client.launch(config),
		);
		return client;
	}

	/**
	 * Terminates and cleans up the current shared debug client and runs `afterTerminate`, forcing the
	 * next shared test (if any) to start from a clean session.
	 *
	 * @param testResult Status passed to {@link terminateAndCleanupDebugClient}.
	 */
	private async discard(testResult: "passed" | "failed"): Promise<void> {
		const client = this.client;
		this.client = undefined;
		this.resetState();
		if (!client)
			return;

		await terminateAndCleanupDebugClient(client, this.options.debuggerType, testResult);
		await this.options.afterTerminate?.();
	}

	/**
	 * Restores the shared session to a clean unpaused state after a passing/skipped test, or discards
	 * it on failure, intermediate Mocha retries, or cleanup errors.
	 *
	 * @param testState Mocha's `this.currentTest?.state` in `afterEach`.
	 */
	private async cleanupAfterTest(testState?: Mocha.Test["state"]): Promise<void> {
		if (!this.client)
			return;

		// Treat anything other than passed/pending (including undefined on Mocha retries) as a failure.
		if (testState !== "passed" && testState !== "pending") {
			await this.discard("failed");
			return;
		}

		const client = this.client;
		if (client.hasTerminated) {
			this.resetState();
			this.client = undefined;
			return;
		}

		try {
			if (this.breakpointFiles.size > 0) {
				const paths = [...this.breakpointFiles];
				this.breakpointFiles.clear();
				await waitAllThrowIfTerminates(
					client,
					...paths.map((filePath) => client.setBreakpointsRequest({ breakpoints: [], source: { path: filePath } })),
				);
			}

			if (this.isPaused || this.pendingReload)
				await this.resume();
		} catch (error) {
			await this.discard("failed");
			throw error;
		}
	}
}
