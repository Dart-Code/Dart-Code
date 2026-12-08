import { Test } from "mocha";
import { DebuggerType } from "../shared/enums";
import { DartDebugClient } from "./dart_debug_client";
import { createDebugClient, startDebugger, terminateAndCleanupDebugClient, waitAllThrowIfTerminates } from "./debug_helpers";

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
	/** Callback invoked whenever a shared client proxy is bound so the test suite's `dc` reference points to the guarded proxy. */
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
 * `beforeEach` hooks call {@link SharedDebugSession.ownsTest} to skip creating or tearing down
 * a per-test debug client.
 *
 * Before each shared test, `options.onClient` is called with a guarded `Proxy<DartDebugClient>`
 * (overwriting the suite's `dc` variable so the raw client is never in scope inside shared tests).
 * The proxy implements `dc.startReload()` and `dc.reloadToBreakpoint()`, tracks touched breakpoint
 * files (`setBreakpointsRequest`) and resume calls (`resume` / `continueRequest`), awaits any
 * settled or unpaused in-flight hot reload before subsequent `setBreakpointsRequest()` or
 * `hotReload()` calls, tracks test-added event listeners so `afterEach` removes leftovers, and
 * throws if a test accidentally calls lifecycle methods like `start()`, `launch()`,
 * `hitBreakpoint()`, or `terminateRequest()`.
 *
 * The session launches lazily on the first shared test, resets state between passing tests by
 * removing test-added listeners, clearing breakpoints, and resuming (plus awaiting any pending
 * reload), and discards the session whenever a test fails, hits an intermediate Mocha retry
 * (`state === undefined`), or errors during cleanup.
 */
export class SharedDebugSession {
	/**
	 * Lifecycle methods on `DartDebugClient` that must not be called inside shared tests:
	 * - Launch/startup/configuration methods (`start`, `initializeRequest`, `launch`, `launchRequest`,
	 *   `attachRequest`, `configurationSequence`, `configurationDoneRequest`,
	 *   `setBreakpointWithoutHitting`): the shared session is already launched and configured once by
	 *   `SharedDebugSession`, so calling these again would conflict with the live session, hang waiting
	 *   for one-time startup events like `initialized`, or mask that a test requires its own launch
	 *   configuration.
	 * - Teardown methods (`terminateRequest`, `disconnectRequest`, `stop`, `stopAdapter`): stopping the
	 *   adapter from inside a test would kill the shared session for subsequent tests (tests verifying
	 *   shutdown or termination behavior should remain standalone `it(...)` tests).
	 *
	 * `hitBreakpoint` is guarded separately in {@link createClientProxy} with a tailored message
	 * directing callers to `dc.reloadToBreakpoint()`.
	 */
	private static readonly disallowedClientMethods = new Set<PropertyKey>([
		"attachRequest",
		"configurationDoneRequest",
		"configurationSequence",
		"disconnectRequest",
		"initializeRequest",
		"launch",
		"launchRequest",
		"setBreakpointWithoutHitting",
		"start",
		"stop",
		"stopAdapter",
		"terminateRequest",
	]);

	/** Nested `"shared session"` Mocha suite holding all tests registered via {@link it}. */
	private readonly suite: Mocha.Suite;
	/** Active raw shared debug client, or `undefined` before first launch or after termination/discard. */
	private client: DartDebugClient | undefined;
	/** Guarded proxy around {@link client} handed to tests via `options.onClient`. */
	private clientProxy: DartDebugClient | undefined;
	/** Coalesced startup promise so concurrent callers wait on the same initial launch. */
	private startPromise: Promise<DartDebugClient> | undefined;
	/** Whether the isolate is currently stopped at a breakpoint/pause event. */
	private isPaused = false;
	/** In-flight `hotReload()` promise started by {@link startReload}, awaited before later reloads or in `afterEach`. */
	private pendingReload: Promise<unknown> | undefined;
	/** Source file paths that currently have breakpoints set during this session, cleared in `afterEach`. */
	private readonly breakpointFiles = new Set<string>();
	/** Event listeners registered directly by shared tests via the `dc` proxy, removed in `afterEach`. */
	private readonly testListeners: Array<{ event: string | symbol; listener: (...args: unknown[]) => void }> = [];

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
	 * Wraps `client` in a `Proxy<DartDebugClient>` implementing shared-session reload helpers,
	 * awaiting finished/unpaused reloads cleanly, tracking test listeners, and throwing if a test
	 * calls launch or termination methods managed by this session.
	 *
	 * @param client Raw shared debug client to guard.
	 * @returns Guarded {@link DartDebugClient} proxy assigned to the test suite's `dc`.
	 */
	private createClientProxy(client: DartDebugClient): DartDebugClient {
		const proxy: DartDebugClient = new Proxy(client, {
			get: (target, prop): unknown => {
				if (prop === "startReload")
					return () => this.startReload(target);
				if (prop === "reloadToBreakpoint")
					return (expectedLocation: { line: number; path: string }) => this.reloadToBreakpoint(target, expectedLocation);
				if (prop === "setBreakpointsRequest")
					return (args: Parameters<DartDebugClient["setBreakpointsRequest"]>[0]) => this.setBreakpoints(target, args);
				if (prop === "resume") {
					return () => {
						this.isPaused = false;
						return target.resume();
					};
				}
				if (prop === "continueRequest") {
					return (args: Parameters<DartDebugClient["continueRequest"]>[0]) => {
						this.isPaused = false;
						return target.continueRequest(args);
					};
				}
				if (prop === "hotReload") {
					return async () => {
						if (this.pendingReload)
							await this.awaitPendingReload(target);
						return target.hotReload();
					};
				}
				if (prop === "hitBreakpoint") {
					return () => {
						throw new Error("dc.hitBreakpoint() cannot be called in a shared debug session; use dc.reloadToBreakpoint() instead.");
					};
				}
				if (SharedDebugSession.disallowedClientMethods.has(prop)) {
					return () => {
						throw new Error(`dc.${String(prop)}() cannot be called in a shared debug session because the session lifecycle is managed by SharedDebugSession.`);
					};
				}
				if (prop === "on" || prop === "addListener" || prop === "once" || prop === "prependListener" || prop === "prependOnceListener") {
					return (event: string | symbol, listener: (...args: unknown[]) => void) => {
						this.testListeners.push({ event, listener });
						target[prop](event, listener);
						return proxy;
					};
				}
				if (prop === "off" || prop === "removeListener") {
					return (event: string | symbol, listener: (...args: unknown[]) => void) => {
						this.untrackTestListener(event, listener);
						target[prop](event, listener);
						return proxy;
					};
				}
				const value: unknown = Reflect.get(target, prop, target);
				return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
			},
		});
		return proxy;
	}

	/**
	 * Starts a hot reload without awaiting completion, tracking it until the next unpaused action
	 * or `afterEach` cleanup.
	 *
	 * Needed because `hotReload()` does not resolve until the frame finishes building, which blocks
	 * whenever a test intentionally stops at a breakpoint inside `build()`.
	 *
	 * @param client Underlying shared debug client backing the active proxy.
	 */
	private async startReload(client: DartDebugClient): Promise<void> {
		if (this.client !== client || client.hasTerminated)
			throw new Error("Shared debug session is no longer active.");

		if (this.pendingReload)
			await this.awaitPendingReload(client);

		if (this.client !== client || client.hasTerminated)
			throw new Error("Shared debug session is no longer active.");

		const reload = client.hotReload();
		// Clear once settled normally; keep rejections unhandled-safe until awaited in cleanup/later calls.
		void reload.then(
			() => {
				if (this.pendingReload === reload)
					this.pendingReload = undefined;
			},
			() => undefined,
		);
		this.pendingReload = reload;
	}

	/**
	 * Awaits any unpaused in-flight reload, records whether `args.source.path` now has breakpoints
	 * so `afterEach` can clear them, and forwards `setBreakpointsRequest` to `client`.
	 *
	 * @param client Underlying shared debug client.
	 * @param args DAP `setBreakpoints` arguments.
	 * @returns DAP `setBreakpoints` response promise.
	 */
	private async setBreakpoints(
		client: DartDebugClient,
		args: Parameters<DartDebugClient["setBreakpointsRequest"]>[0],
	): ReturnType<DartDebugClient["setBreakpointsRequest"]> {
		if (!this.isPaused && this.pendingReload)
			await this.awaitPendingReload(client);

		if (args.source.path) {
			if (args.breakpoints?.length || args.lines?.length)
				this.breakpointFiles.add(args.source.path);
			else
				this.breakpointFiles.delete(args.source.path);
		}

		return client.setBreakpointsRequest(args);
	}

	/**
	 * Sets a single breakpoint, triggers a hot reload, and waits until that breakpoint is hit.
	 *
	 * @param client Underlying shared debug client backing the active proxy.
	 * @param expectedLocation Breakpoint file path and 1-based line expected to stop.
	 */
	private async reloadToBreakpoint(client: DartDebugClient, expectedLocation: { line: number; path: string }): Promise<void> {
		if (this.client !== client || client.hasTerminated)
			throw new Error("Shared debug session is no longer active.");

		await waitAllThrowIfTerminates(
			client,
			client.assertStoppedLocation("breakpoint", expectedLocation),
			this.setBreakpoints(client, {
				breakpoints: [{ line: expectedLocation.line }],
				source: { path: expectedLocation.path },
			}).then(() => this.startReload(client)),
		);
	}

	/**
	 * Awaits and clears any tracked in-flight hot reload promise, failing fast if `client` terminates.
	 *
	 * @param client Raw shared debug client to watch for termination.
	 */
	private async awaitPendingReload(client: DartDebugClient): Promise<void> {
		const reload = this.pendingReload;
		this.pendingReload = undefined;
		if (reload)
			await waitAllThrowIfTerminates(client, reload);
	}

	/**
	 * Removes a single listener entry from {@link testListeners} when a test unsubscribes explicitly.
	 *
	 * @param event Event name passed to `off`/`removeListener`.
	 * @param listener Listener callback passed to `off`/`removeListener`.
	 */
	private untrackTestListener(event: string | symbol, listener: (...args: unknown[]) => void): void {
		const index = this.testListeners.findIndex((entry) => entry.event === event && entry.listener === listener);
		if (index !== -1)
			this.testListeners.splice(index, 1);
	}

	/**
	 * Detaches any event listeners registered by the current test via `dc` so they do not leak into
	 * subsequent tests or fire during cleanup/discard.
	 *
	 * @param client Raw shared debug client from which to remove tracked listeners.
	 */
	private removeTestListeners(client: DartDebugClient): void {
		for (const { event, listener } of this.testListeners)
			client.removeListener(event, listener);
		this.testListeners.length = 0;
	}

	/**
	 * Resets per-session tracking state without modifying `this.client` or `this.clientProxy`.
	 */
	private resetState(): void {
		this.isPaused = false;
		this.pendingReload = undefined;
		this.breakpointFiles.clear();
		this.testListeners.length = 0;
	}

	/**
	 * Subscribes to DAP lifecycle events on `client` to track paused state and unexpected termination.
	 *
	 * @param client Newly created raw shared debug client.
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
	}

	/**
	 * Returns the live shared debug client, launching a fresh session if none is active or the prior
	 * one terminated, and ensures `options.onClient` is updated with the current guarded proxy.
	 *
	 * @returns The launched and ready raw {@link DartDebugClient}.
	 */
	private async ensureRunning(): Promise<DartDebugClient> {
		if (this.client && !this.client.hasTerminated) {
			this.options.onClient(this.clientProxy!);
			return this.client;
		}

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
	 * Creates, configures, and launches a new shared debug client and binds its guarded proxy via
	 * `options.onClient`, waiting until `waitForReady` settles.
	 *
	 * @returns The launched raw {@link DartDebugClient}.
	 */
	private async startSession(): Promise<DartDebugClient> {
		this.resetState();
		const client = createDebugClient(this.options.debuggerType, { autoCleanup: false });
		this.client = client;
		this.clientProxy = this.createClientProxy(client);
		this.options.onClient(this.clientProxy);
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
		this.clientProxy = undefined;
		this.resetState();
		if (!client)
			return;

		await terminateAndCleanupDebugClient(client, this.options.debuggerType, testResult);
		await this.options.afterTerminate?.();
	}

	/**
	 * Restores the shared session to a clean unpaused state after a passing/skipped test (removing
	 * leftover test listeners, clearing breakpoints, resuming, and awaiting pending reloads), or discards
	 * the session on failure, intermediate Mocha retries, or cleanup errors.
	 *
	 * @param testState Mocha's `this.currentTest?.state` in `afterEach`.
	 */
	private async cleanupAfterTest(testState?: Mocha.Test["state"]): Promise<void> {
		if (!this.client)
			return;

		const client = this.client;
		this.removeTestListeners(client);

		// Treat anything other than passed/pending (including undefined on Mocha retries) as a failure.
		if (testState !== "passed" && testState !== "pending") {
			await this.discard("failed");
			return;
		}

		if (client.hasTerminated) {
			this.resetState();
			this.client = undefined;
			this.clientProxy = undefined;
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

			const reload = this.pendingReload;
			this.pendingReload = undefined;
			if (this.isPaused || reload) {
				await waitAllThrowIfTerminates(
					client,
					...(this.isPaused ? [client.resume()] : []),
					...(reload ? [reload] : []),
				);
			}
		} catch (error) {
			await this.discard("failed");
			throw error;
		}
	}
}
