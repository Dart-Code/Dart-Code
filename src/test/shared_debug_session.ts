import { DebugProtocol } from "@vscode/debugprotocol";
import * as vs from "vscode";
import { DartVsCodeLaunchArgs } from "../shared/debugging/interfaces";
import { DebuggerType } from "../shared/enums";
import { withTimeout } from "../shared/utils";
import { DartDebugClient } from "./dart_debug_client";
import { ILocation, IPartialLocation } from "./debug_client_ms";
import { createDebugClient, startDebugger, terminateAndCleanupDebugClient, waitAllThrowIfTerminates } from "./debug_helpers";
import { delay, privateApi } from "./helpers";

/**
 * Configuration options for a Mocha-native shared debug session.
 */
export interface SharedDebugSessionOptions {
	debuggerType: DebuggerType;
	script: vs.Uri;
	extraConfiguration?: Record<string, unknown>;
	reloadMode: "hotReload" | "hotRestart";
	waitForReady?: (dc: DartDebugClient) => Promise<void>;
	afterTerminate?: () => Promise<void>;
	createClient?: () => DartDebugClient;
	startClient?: (dc: DartDebugClient) => Promise<DartVsCodeLaunchArgs & DebugProtocol.LaunchRequestArguments>;
	cleanupClient?: (dc: DartDebugClient, testResult?: "failed" | "passed" | "pending") => Promise<void>;
	resetExistingSessions?: () => void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function defaultResetExistingSessions(): void {
	if (privateApi && privateApi.debugSessions.length > 0) {
		privateApi.logger.warn(`Some debug sessions are already running before test started:`);
		for (const debugSession of privateApi.debugSessions) {
			privateApi.logger.warn(`  Session: ${debugSession.session.name}`);
		}
		privateApi.logger.warn(`Resetting to avoid them affecting future tests`);
		privateApi.debugSessions.length = 0;
	}
}

/**
 * Manages a single debug session reused across multiple Mocha tests in a suite.
 *
 * Launching is deferred until the first non-skipped test accesses the session so
 * skipped suites do not spawn debuggers and Mocha retries can re-launch cleanly.
 */
export class SharedDebugSession {
	private dc?: DartDebugClient;
	private startingPromise?: Promise<DartDebugClient>;
	private usedInCurrentTest = false;
	private isPaused = false;
	private pendingReload?: Promise<void>;
	private readonly touchedBreakpointSources = new Set<string>();
	private readonly perTestListenerCleanups: Array<() => void> = [];
	private readonly outputByCategory = new Map<string, string>();
	private allOutput = "";
	private readonly outputWaiters = new Set<() => void>();

	constructor(private readonly options: SharedDebugSessionOptions) { }

	/**
	 * Marks the start of a test without launching the debug session eagerly.
	 */
	public beginTest(): void {
		this.usedInCurrentTest = false;
	}

	/**
	 * Returns the running debug client, launching it lazily if needed.
	 */
	public async ensureRunning(): Promise<DartDebugClient> {
		this.usedInCurrentTest = true;

		if (this.startingPromise)
			return this.startingPromise;

		if (this.dc && !this.dc.hasTerminated)
			return this.dc;

		this.startingPromise = this.launchSession();
		try {
			return await this.startingPromise;
		} finally {
			this.startingPromise = undefined;
		}
	}

	private async launchSession(): Promise<DartDebugClient> {
		if (this.dc?.hasTerminated)
			await this.discardSession("failed");

		const resetExistingSessions = this.options.resetExistingSessions ?? defaultResetExistingSessions;
		resetExistingSessions();

		const createClient = this.options.createClient ?? (() => createDebugClient(this.options.debuggerType, { autoCleanup: false }));
		const dc = createClient();
		this.clearSessionState();
		this.attachTracker(dc);
		this.dc = dc;

		try {
			const startClient = this.options.startClient ?? ((client) => startDebugger(client, this.options.script, this.options.extraConfiguration));
			const config = await startClient(dc);
			const launchPromises: Array<Promise<unknown>> = [
				dc.configurationSequence(),
				dc.launch(config),
			];
			if (this.options.waitForReady)
				launchPromises.push(this.options.waitForReady(dc));

			await waitAllThrowIfTerminates(dc, ...launchPromises);
		} catch (e) {
			await this.discardSession("failed");
			throw e;
		}

		return dc;
	}

	/**
	 * Asserts that output received during the current shared session contains `text`.
	 */
	public async assertSessionOutputContains(category: string | undefined, text: string): Promise<void> {
		await this.ensureRunning();

		const textLF = text.replace(/\r/g, "");
		const textCRLF = textLF.replace(/\n/g, "\r\n");
		const getCurrentOutput = () => category ? (this.outputByCategory.get(category) ?? "") : this.allOutput;
		const matches = () => {
			const output = getCurrentOutput();
			return output.includes(textLF) || output.includes(textCRLF);
		};

		if (matches())
			return;

		let cleanup = () => { };
		await withTimeout(
			new Promise<void>((resolve) => {
				const check = () => {
					if (matches())
						resolve();
				};
				this.outputWaiters.add(check);
				cleanup = () => this.outputWaiters.delete(check);
			}),
			() => `Didn't find text "${text}" in ${category}\nGot: ${getCurrentOutput()}`,
		).finally(() => cleanup());
	}

	/**
	 * Sets a single breakpoint and reloads/restarts the shared session until it stops there.
	 *
	 * Unlike `DebugClient.hitBreakpoint`, this does not assert breakpoint verification metadata
	 * (passing `verified` is disallowed via `Omit<ILocation, "verified">`).
	 */
	public hitBreakpoint(location: Omit<ILocation, "verified">, expectedStopLocation?: IPartialLocation): Promise<DartDebugClient> {
		if (!location.path)
			throw new Error("SharedDebugSession.hitBreakpoint requires location.path");

		return this.hitBreakpoints(
			location.path,
			[{ column: location.column, line: location.line }],
			expectedStopLocation ?? location,
		);
	}

	/**
	 * Sets breakpoints in `sourcePath`, triggers reload/restart, and waits to stop at `expectedStopLocation`.
	 */
	public async hitBreakpoints(
		sourcePath: string,
		breakpoints: DebugProtocol.SourceBreakpoint[],
		expectedStopLocation: IPartialLocation,
	): Promise<DartDebugClient> {
		const dc = await this.ensureRunning();
		await this.awaitPendingReloadIfUnpaused(dc);

		await dc.setBreakpointsRequest({
			breakpoints,
			source: { path: sourcePath },
		});

		const reloadPromise = this.triggerReload(dc);
		// Attach a no-op catch handler so if assertStoppedLocation rejects first,
		// a later rejection from reloadPromise does not become unhandled.
		void reloadPromise.catch(() => undefined);
		this.pendingReload = reloadPromise;

		const reloadFailed = reloadPromise.then(() => new Promise<never>(() => {
			// Keep pending on success so assertStoppedLocation controls completion.
		}));

		const stopPromise = dc.assertStoppedLocation("breakpoint", expectedStopLocation);
		// Attach a no-op catch handler so if reloadFailed or termination rejects first,
		// a later timeout from assertStoppedLocation does not become unhandled.
		void stopPromise.catch(() => undefined);

		await waitAllThrowIfTerminates(
			dc,
			Promise.race([
				reloadFailed,
				stopPromise,
			]),
		);

		return dc;
	}

	/**
	 * Triggers a hot reload or hot restart (according to `reloadMode`) and waits for it to finish.
	 */
	public async reload(): Promise<void> {
		const dc = await this.ensureRunning();
		await this.awaitPendingReloadIfUnpaused(dc);
		await waitAllThrowIfTerminates(dc, this.triggerReload(dc));
	}

	/**
	 * Resumes the debuggee and waits for any in-flight reload triggered by `hitBreakpoint` to finish.
	 */
	public async resume(): Promise<void> {
		const dc = this.requireRunningClient("resume");
		const pendingReload = this.pendingReload;
		this.pendingReload = undefined;

		if (pendingReload)
			await waitAllThrowIfTerminates(dc, dc.resume(), pendingReload);
		else
			await waitAllThrowIfTerminates(dc, dc.resume());
	}

	/**
	 * Registers a listener on the active debug client that is automatically removed after the test.
	 */
	public on<T = unknown>(event: string, listener: (arg: T) => void): void {
		const dc = this.requireRunningClient("register an event listener");
		dc.on(event, listener);
		this.perTestListenerCleanups.push(() => dc.removeListener(event, listener));
	}

	/**
	 * Explicitly terminates the shared debug session and cleans up its adapter/processes.
	 */
	public async terminate(): Promise<void> {
		const dc = this.dc;
		this.removePerTestListeners();
		this.clearSessionState();
		if (!dc)
			return;

		let testResult: "passed" | "failed" = "passed";
		try {
			if (!dc.hasTerminated) {
				await waitAllThrowIfTerminates(
					dc,
					dc.waitForEvent("terminated"),
					dc.terminateRequest(),
				);
			}
		} catch (e) {
			testResult = "failed";
			throw e;
		} finally {
			try {
				await this.runCleanup(dc, testResult);
			} finally {
				await this.options.afterTerminate?.();
			}
		}
	}

	/**
	 * Resets transient per-test state after a passing test, or discards the session on failure/retry.
	 */
	public async endTest(state?: "failed" | "passed" | "pending"): Promise<void> {
		const usedInCurrentTest = this.usedInCurrentTest;
		this.usedInCurrentTest = false;
		this.removePerTestListeners();

		if (!this.dc || !usedInCurrentTest)
			return;

		const didPassOrSkip = state === "passed" || state === "pending";
		if (!didPassOrSkip) {
			await this.discardSession(state);
			return;
		}

		if (this.dc.hasTerminated) {
			await this.discardSession(state);
			return;
		}

		try {
			await this.resetToRunning(this.dc);
		} catch (e) {
			await this.discardSession("failed");
			throw e;
		}
	}

	/**
	 * Terminates and cleans up any active debug session when the suite finishes.
	 */
	public async dispose(): Promise<void> {
		await this.discardSession("passed");
	}

	private requireRunningClient(action: string): DartDebugClient {
		this.usedInCurrentTest = true;
		if (!this.dc || this.dc.hasTerminated)
			throw new Error(`Cannot ${action} because no shared debug session is running`);
		return this.dc;
	}

	private attachTracker(dc: DartDebugClient): void {
		dc.currentTrackers.push({
			onDidSendMessage: (message: unknown) => {
				if (!isRecord(message) || message.type !== "event" || typeof message.event !== "string")
					return;

				const body = isRecord(message.body) ? message.body : undefined;
				if (message.event === "stopped") {
					if (body?.reason !== "entry")
						this.isPaused = true;
				} else if (message.event === "continued" || message.event === "terminated") {
					this.isPaused = false;
				} else if (message.event === "output" && typeof body?.output === "string") {
					const category = typeof body.category === "string" ? body.category : "console";
					this.outputByCategory.set(category, (this.outputByCategory.get(category) ?? "") + body.output);
					this.allOutput += body.output;
					this.notifyOutputWaiters();
				}
			},
			onWillReceiveMessage: (message: unknown) => {
				if (!isRecord(message) || typeof message.command !== "string")
					return;

				if (message.command === "continue") {
					this.isPaused = false;
				} else if (message.command === "setBreakpoints" && isRecord(message.arguments)) {
					const source = isRecord(message.arguments.source) ? message.arguments.source : undefined;
					const sourcePath = typeof source?.path === "string" ? source.path : undefined;
					if (sourcePath) {
						const breakpoints = Array.isArray(message.arguments.breakpoints) ? message.arguments.breakpoints : [];
						if (breakpoints.length > 0)
							this.touchedBreakpointSources.add(sourcePath);
						else
							this.touchedBreakpointSources.delete(sourcePath);
					}
				}
			},
		});
	}

	private notifyOutputWaiters(): void {
		for (const waiter of [...this.outputWaiters])
			waiter();
	}

	private async awaitPendingReloadIfUnpaused(dc: DartDebugClient): Promise<void> {
		if (this.isPaused)
			throw new Error("Cannot trigger reload while debuggee is still paused from a previous breakpoint");
		if (!this.pendingReload)
			return;

		const pendingReload = this.pendingReload;
		this.pendingReload = undefined;
		await waitAllThrowIfTerminates(dc, pendingReload);
	}

	private async triggerReload(dc: DartDebugClient): Promise<void> {
		if (this.options.reloadMode === "hotRestart") {
			// If we restart too fast, things fail :-/
			await delay(500);
			await Promise.all([
				dc.assertOutputContains("stdout", "Restarted app"),
				dc.customRequest("hotRestart"),
			]);
		} else {
			await dc.hotReload();
		}
	}

	private async resetToRunning(dc: DartDebugClient): Promise<void> {
		if (this.touchedBreakpointSources.size > 0) {
			const sources = [...this.touchedBreakpointSources];
			this.touchedBreakpointSources.clear();
			await waitAllThrowIfTerminates(
				dc,
				Promise.all(sources.map((sourcePath) => dc.setBreakpointsRequest({
					breakpoints: [],
					source: { path: sourcePath },
				}))),
			);
		}

		const pendingReload = this.pendingReload;
		this.pendingReload = undefined;

		const resumeActions: Array<Promise<unknown>> = [];
		if (this.isPaused)
			resumeActions.push(dc.resume());
		if (pendingReload)
			resumeActions.push(pendingReload);

		if (resumeActions.length > 0)
			await waitAllThrowIfTerminates(dc, ...resumeActions);
	}

	private removePerTestListeners(): void {
		for (const removeListener of this.perTestListenerCleanups)
			removeListener();
		this.perTestListenerCleanups.length = 0;
	}

	private clearSessionState(): void {
		this.dc = undefined;
		this.isPaused = false;
		this.pendingReload = undefined;
		this.touchedBreakpointSources.clear();
		this.outputByCategory.clear();
		this.allOutput = "";
		this.outputWaiters.clear();
	}

	private runCleanup(dc: DartDebugClient, testResult?: "failed" | "passed" | "pending"): Promise<void> {
		const cleanupClient = this.options.cleanupClient ?? ((client, result) => terminateAndCleanupDebugClient(client, this.options.debuggerType, result));
		return cleanupClient(dc, testResult);
	}

	private async discardSession(testResult?: "failed" | "passed" | "pending"): Promise<void> {
		const dc = this.dc;
		this.removePerTestListeners();
		this.clearSessionState();

		if (!dc)
			return;

		try {
			await this.runCleanup(dc, testResult);
		} finally {
			await this.options.afterTerminate?.();
		}
	}
}

/**
 * Registers Mocha hooks on the enclosing `describe` block to manage a `SharedDebugSession`.
 */
export function useSharedDebugSession(options: SharedDebugSessionOptions): SharedDebugSession {
	const session = new SharedDebugSession(options);

	beforeEach("reset shared debug session test state", () => {
		session.beginTest();
	});

	afterEach("clean up shared debug session after test", async function () {
		await session.endTest(this.currentTest?.state);
	});

	after("terminate shared debug session", () => session.dispose());

	return session;
}
