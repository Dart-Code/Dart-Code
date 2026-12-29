import { DebugProtocol } from "@vscode/debugprotocol";
import { Test } from "mocha";
import { DebuggerType, LogCategory } from "../shared/enums";
import { withTimeout } from "../shared/utils";
import { DartDebugClient } from "./dart_debug_client";
import { IPartialLocation } from "./debug_client_ms";
import { createDebugClient, startDebugger, terminateAndCleanupDebugClient, waitAllThrowIfTerminates } from "./debug_helpers";
import { delay, logger } from "./helpers";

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
	/**
	 * Optional callback invoked by `dc.startReload()` (and `dc.reloadToBreakpoint()`) to re-execute
	 * the app so breakpoints/logpoints are hit again. Defaults to `client.hotReload({ skipDelay: true })`.
	 *
	 * `SharedDebugSession` waits the pre-reload debounce delay and verifies the session is active and
	 * unpaused before invoking this callback, so custom callbacks should trigger the reload immediately
	 * without adding their own leading delay.
	 *
	 * Useful for debug adapters such as `webdev` that do not support hot reload and must trigger a
	 * `hotRestart` instead.
	 */
	reload?: (client: DartDebugClient) => Promise<unknown>;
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
 * `"shared session"` suite with `afterEach` and `after` hooks. Calling
 * {@link SharedDebugSession.it} appends wrapped tests directly to that nested suite, keeping tests
 * at their original file locations while executing them contiguously after outer standalone tests
 * (avoiding interleaving with outer per-test teardown) with no separate registration step. Outer
 * `beforeEach` hooks call {@link SharedDebugSession.ownsTest} to skip creating or tearing down
 * a per-test debug client.
 *
 * Each shared test calls `ensureRunning()` inside its wrapped test body so lazy startup runs inside
 * Mocha's retry/isolation boundary (allowing `retries: 2` on CI to retry transient launch flakes
 * without aborting remaining shared tests), and binds `options.onClient` to a guarded
 * `Proxy<DartDebugClient>` (overwriting the suite's `dc` variable so the raw client is never in
 * scope inside shared tests). The proxy implements `dc.startReload()` and
 * `dc.reloadToBreakpoint()`, tracks touched breakpoint files (`setBreakpointsRequest`) and resume
 * calls (`resume` / `continueRequest`), awaits any settled or unpaused in-flight hot reload before
 * subsequent `setBreakpointsRequest()` or `hotReload()` calls (failing fast if paused), tracks
 * test-added event listeners so `afterEach` removes leftovers, and throws if a test accidentally
 * calls lifecycle methods like `start()`, `launch()`, `hitBreakpoint()`, `restartRequest()`,
 * `removeAllListeners()`, or `terminateRequest()`.
 *
 * The session launches lazily on the first shared test, resets state between passing tests by
 * removing test-added listeners, clearing breakpoints, and resuming (plus awaiting any pending
 * reload, bounded by {@link cleanupTimeoutSeconds}), skips resetting and terminates cleanly after
 * the final runnable test in the suite, and discards the session (running `dc.stop()` and
 * `afterTerminate`) whenever a test fails, hits an intermediate Mocha retry (`state === undefined`),
 * terminates unexpectedly, or times out/errors during cleanup (logging a warning so subsequent
 * tests start from a fresh session instead of failing in `afterEach`).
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
	 * - Teardown/restart methods (`terminateRequest`, `disconnectRequest`, `restartRequest`, `stop`,
	 *   `stopAdapter`): stopping or restarting the adapter/debuggee from inside a test would kill or
	 *   disrupt the shared session for subsequent tests (tests verifying shutdown or termination
	 *   behavior should remain standalone `it(...)` tests).
	 * - Listener wipe (`removeAllListeners`): bypassing the proxy to strip all listeners would detach
	 *   `DartDebugClient`'s internal handlers and `SharedDebugSession`'s `stopped`/`continued`/`terminated`
	 *   trackers (`afterEach` already cleans up listeners registered by a test).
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
		"removeAllListeners",
		"restartRequest",
		"setBreakpointWithoutHitting",
		"start",
		"stop",
		"stopAdapter",
		"terminateRequest",
	]);

	private static readonly cleanupTimeoutSeconds = 30;
	private static readonly reloadDelayMs = 500;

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
	/** Monotonic count of non-entry `stopped` events so a delayed resume response cannot clear a newer pause. */
	private stopCount = 0;
	/** In-flight reload promise started by {@link startReload} (defaults to `client.hotReload()`), awaited before later reloads or in `afterEach`. */
	private pendingReload: Promise<unknown> | undefined;
	/** Source file paths that currently have breakpoints set during this session, cleared in `afterEach`. */
	private readonly breakpointFiles = new Set<string>();
	/** Event listeners registered directly by shared tests via the `dc` proxy, removed in `afterEach`. */
	private readonly testListeners: Array<{ event: string | symbol; listener: (...args: unknown[]) => void }> = [];

	/**
	 * Creates the nested `"shared session"` suite and attaches per-test cleanup and suite teardown hooks.
	 *
	 * @param options Session launch, readiness, and teardown configuration.
	 */
	constructor(private readonly options: SharedDebugSessionOptions) {
		const cleanup = (currentTest?: Test) => this.cleanupAfterTest(currentTest);
		this.suite = describe("shared session", () => {
			afterEach("clean up shared debug session", function () {
				return cleanup(this.currentTest);
			});
			after("terminate shared debug session", () => this.discard("passed"));
		});
	}

	/**
	 * Registers a test directly on the nested `"shared session"` Mocha suite, wrapping its body to
	 * ensure the shared session is launched and bound to `dc` within Mocha's retry boundary.
	 *
	 * @param title Test title passed to Mocha's `Test`.
	 * @param fn Test callback; omit for a pending (skipped) test.
	 * @returns The created Mocha `Test` instance.
	 */
	public it(title: string, fn?: (this: Mocha.Context) => Promise<unknown> | void): Mocha.Test {
		const ensureRunning = () => this.ensureRunning();
		const wrappedFn: Mocha.AsyncFunc | undefined = fn && !this.suite.isPending()
			? async function (this: Mocha.Context) {
				await ensureRunning();
				return fn.call(this);
			}
			: undefined;
		const test = new Test(title, wrappedFn);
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
					return (location: { line: number; path: string }, expectedStopLocation?: IPartialLocation) => this.reloadToBreakpoint(target, location, expectedStopLocation);
				if (prop === "setBreakpointsRequest")
					return (args: Parameters<DartDebugClient["setBreakpointsRequest"]>[0]) => this.setBreakpoints(target, args);
				if (prop === "resume")
					return () => this.runResume(target, () => target.resume());
				if (prop === "continueRequest")
					return (args: Parameters<DartDebugClient["continueRequest"]>[0]) => this.runResume(target, () => target.continueRequest(args));
				if (prop === "hotReload") {
					return async (options?: { skipDelay?: boolean }) => {
						await this.prepareReload(target, "hot reload", options?.skipDelay);
						return target.hotReload({ skipDelay: true });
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
				if (prop === "waitForEvent") {
					// Invoke through `proxy` so waitForEvent's internal `this.on`/`this.removeListener` calls
					// are tracked in `testListeners` and removed in `afterEach` if the wait times out or aborts.
					return (...args: Parameters<DartDebugClient["waitForEvent"]>) => target.waitForEvent.apply(proxy, args);
				}
				const value: unknown = Reflect.get(target, prop, target);
				return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
			},
		});
		return proxy;
	}

	/**
	 * Executes a resume/continue request and clears {@link isPaused} only after it succeeds,
	 * unless the session changed or a newer non-entry stop event arrived while awaiting.
	 *
	 * @param client Underlying shared debug client backing the active proxy.
	 * @param action Async resume/continue call to execute.
	 * @returns The response returned by `action`.
	 */
	private async runResume<T>(client: DartDebugClient, action: () => Promise<T>): Promise<T> {
		const stopCount = this.stopCount;
		const result = await action();
		if (this.client === client && this.stopCount === stopCount)
			this.isPaused = false;
		return result;
	}

	/**
	 * Throws if `client` is no longer the active, unpaused shared session.
	 *
	 * @param client Underlying shared debug client backing the active proxy.
	 * @param actionName Action label included in paused-state error messages.
	 */
	private ensureCanReload(client: DartDebugClient, actionName = "reload"): void {
		if (this.client !== client || client.hasTerminated)
			throw new Error("Shared debug session is no longer active.");
		if (this.isPaused)
			throw new Error(`Cannot ${actionName} while the shared debug session is paused; call dc.resume() first.`);
	}

	/**
	 * Validates that `client` is still active and unpaused, awaits any in-flight reload, waits the
	 * pre-reload debounce delay (unless `skipDelay` is true), and re-validates state so a pause or
	 * termination during the delay fails fast before any reload request is sent.
	 *
	 * @param client Underlying shared debug client backing the active proxy.
	 * @param actionName Action label included in paused-state error messages.
	 * @param skipDelay Whether to skip the pre-reload debounce delay before triggering the reload.
	 */
	private async prepareReload(client: DartDebugClient, actionName = "reload", skipDelay = false): Promise<void> {
		this.ensureCanReload(client, actionName);

		if (this.pendingReload) {
			await this.awaitPendingReload(client);
			this.ensureCanReload(client, actionName);
		}

		if (!skipDelay) {
			await delay(SharedDebugSession.reloadDelayMs);
			this.ensureCanReload(client, actionName);
		}
	}

	/**
	 * Invokes the configured reload action immediately and tracks it in {@link pendingReload} until
	 * it completes or is awaited by a subsequent unpaused call or `afterEach` cleanup.
	 *
	 * @param client Underlying shared debug client backing the active proxy.
	 * @returns The tracked reload promise.
	 */
	private triggerReload(client: DartDebugClient): Promise<unknown> {
		const reload = this.options.reload ? this.options.reload(client) : client.hotReload({ skipDelay: true });
		// Clear once settled normally; keep rejections unhandled-safe until awaited in cleanup/later calls.
		void reload.then(
			() => {
				if (this.pendingReload === reload)
					this.pendingReload = undefined;
			},
			() => undefined,
		);
		this.pendingReload = reload;
		return reload;
	}

	/**
	 * Starts the configured reload action (hot reload by default) without awaiting completion, tracking
	 * it until the next unpaused action or `afterEach` cleanup.
	 *
	 * Needed because `hotReload()` does not resolve until the frame finishes building, which blocks
	 * whenever a test intentionally stops at a breakpoint inside `build()`.
	 *
	 * @param client Underlying shared debug client backing the active proxy.
	 */
	private async startReload(client: DartDebugClient): Promise<void> {
		await this.prepareReload(client);
		void this.triggerReload(client);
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
	 * Sets a single breakpoint, triggers the configured reload, and waits until execution stops.
	 *
	 * @param client Underlying shared debug client backing the active proxy.
	 * @param location Breakpoint file path and 1-based line to set.
	 * @param expectedStopLocation Optional stop assertions passed to `assertStoppedLocation("breakpoint", ...)` (defaults to `location`).
	 */
	private async reloadToBreakpoint(
		client: DartDebugClient,
		location: { line: number; path: string },
		expectedStopLocation?: IPartialLocation,
	): Promise<void> {
		this.ensureCanReload(client, "reload to breakpoint");

		await waitAllThrowIfTerminates(
			client,
			this.setBreakpoints(client, {
				breakpoints: [{ line: location.line }],
				source: { path: location.path },
			}).then(() => this.prepareReload(client, "reload to breakpoint")),
		);

		const stopped = client.assertStoppedLocation("breakpoint", expectedStopLocation ?? location);
		// Suppress unhandled rejection if reload fails before stopped settles.
		void stopped.catch(() => undefined);

		const reload = this.triggerReload(client);
		const watchReloadFailure = reload.then(
			() => new Promise<never>(() => undefined),
			(error: unknown) => Promise.reject(error instanceof Error ? error : new Error(String(error))),
		);

		await waitAllThrowIfTerminates(
			client,
			Promise.race([stopped, watchReloadFailure]),
		);
	}

	/**
	 * Awaits and clears any tracked in-flight reload promise, failing fast if `client` terminates.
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
		client.on("stopped", (event?: DebugProtocol.StoppedEvent) => {
			if (event?.body?.reason !== "entry") {
				this.isPaused = true;
				this.stopCount++;
			}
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
	 * Returns the live shared debug client, coalescing concurrent startup calls, launching a fresh
	 * session if none is active or the prior one terminated, and ensuring `options.onClient` is
	 * updated with the current guarded proxy.
	 *
	 * @returns The launched and ready raw {@link DartDebugClient}.
	 */
	private async ensureRunning(): Promise<DartDebugClient> {
		if (this.startPromise)
			return this.startPromise;

		if (this.client && !this.client.hasTerminated) {
			this.options.onClient(this.clientProxy!);
			return this.client;
		}

		this.startPromise = this.startSession();
		try {
			return await this.startPromise;
		} finally {
			this.startPromise = undefined;
		}
	}

	/**
	 * Discards any previously terminated session, creates and launches a new shared debug client,
	 * binds its guarded proxy via `options.onClient`, and discards on startup failure so no
	 * half-started client remains assigned.
	 *
	 * @returns The launched raw {@link DartDebugClient}.
	 */
	private async startSession(): Promise<DartDebugClient> {
		if (this.client)
			await this.discard("passed");

		this.resetState();
		const client = createDebugClient(this.options.debuggerType, { autoCleanup: false });
		this.client = client;
		this.clientProxy = this.createClientProxy(client);
		this.options.onClient(this.clientProxy);
		this.attachListeners(client);

		try {
			const config = await startDebugger(client, this.options.script, this.options.extraConfiguration);
			await waitAllThrowIfTerminates(
				client,
				client.configurationSequence(),
				this.options.waitForReady(client),
				client.launch(config),
			);
			return client;
		} catch (error) {
			await this.discard("failed");
			throw error;
		}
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
	 * Returns whether any runnable (non-pending) tests remain in {@link suite} after `currentTest`.
	 *
	 * @param currentTest Completed Mocha test from `afterEach`.
	 * @returns `true` if another non-pending test follows (or `currentTest` cannot be located).
	 */
	private hasRemainingTests(currentTest?: Test): boolean {
		if (!currentTest)
			return true;
		let index = this.suite.tests.indexOf(currentTest);
		if (index === -1) {
			// Mocha clones Test on retries and links back to the original suite test via retriedTest().
			const retriedTest = (currentTest as Test & { retriedTest?: () => Test | undefined }).retriedTest?.();
			if (retriedTest)
				index = this.suite.tests.indexOf(retriedTest);
		}
		if (index === -1)
			return true;
		return this.suite.tests.slice(index + 1).some((test) => !test.isPending());
	}

	/**
	 * Clears tracked breakpoints, resumes if paused, and awaits any in-flight reload so the shared
	 * session is clean for the next test.
	 *
	 * @param client Raw shared debug client to reset.
	 */
	private async resetForNextTest(client: DartDebugClient): Promise<void> {
		if (this.breakpointFiles.size > 0) {
			const paths = [...this.breakpointFiles];
			this.breakpointFiles.clear();
			await waitAllThrowIfTerminates(
				client,
				...paths.map((filePath) => client.setBreakpointsRequest({ breakpoints: [], source: { path: filePath } })),
			);
			// Bail out if cleanup timed out and discarded/replaced this client while waiting.
			if (this.client !== client)
				return;
		}

		const reload = this.pendingReload;
		this.pendingReload = undefined;
		const wasPaused = this.isPaused;
		this.isPaused = false;
		if (wasPaused || reload) {
			await waitAllThrowIfTerminates(
				client,
				...(wasPaused ? [client.resume()] : []),
				...(reload ? [reload] : []),
			);
		}
	}

	/**
	 * Restores the shared session to a clean unpaused state between passing/skipped tests (removing
	 * leftover test listeners, clearing breakpoints, resuming, and awaiting pending reloads within
	 * {@link cleanupTimeoutSeconds}), skips resetting and terminates cleanly after the final runnable test,
	 * and discards the session with a warning if resetting times out or errors so subsequent tests
	 * start with a fresh session instead of failing in `afterEach`.
	 *
	 * @param currentTest Mocha's `this.currentTest` in `afterEach`.
	 */
	private async cleanupAfterTest(currentTest?: Test): Promise<void> {
		if (!this.client)
			return;

		const client = this.client;
		this.removeTestListeners(client);

		const testState = currentTest?.state;
		// Treat anything other than passed/pending (including undefined on Mocha retries) as a failure.
		if (testState !== "passed" && testState !== "pending") {
			await this.discard("failed");
			return;
		}

		if (client.hasTerminated || !this.hasRemainingTests(currentTest)) {
			await this.discard("passed");
			return;
		}

		try {
			await withTimeout(
				this.resetForNextTest(client),
				"Timed out resetting shared debug session",
				SharedDebugSession.cleanupTimeoutSeconds,
			);
		} catch (error) {
			logger.warn(
				`Failed to reset shared debug session after "${currentTest?.title ?? "test"}"; discarding session: ${String(error)}`,
				LogCategory.CI,
			);
			await this.discard("failed");
		}
	}
}
