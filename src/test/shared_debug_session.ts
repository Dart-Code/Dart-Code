import { DebuggerType } from "../shared/enums";
import { DartDebugClient } from "./dart_debug_client";
import { createDebugClient, startDebugger, terminateAndCleanupDebugClient, waitAllThrowIfTerminates } from "./debug_helpers";

interface QueuedTest {
	fn: (this: Mocha.Context) => Promise<unknown> | void;
	runLast?: boolean;
	title: string;
}

interface DebugOutputEvent {
	body?: {
		category?: string;
		output?: string;
	};
}

interface DebugRequestMessage {
	arguments?: {
		breakpoints?: unknown[];
		source?: {
			path?: string;
		};
	};
	command?: string;
}

/** Configuration for a Mocha-native shared debug session across tests. */
export interface SharedDebugSessionOptions {
	afterTerminate?: () => Promise<unknown>;
	debuggerType: DebuggerType;
	extraConfiguration?: Parameters<typeof startDebugger>[2];
	onClient: (client: DartDebugClient) => void;
	script: Parameters<typeof startDebugger>[1];
	waitForReady: (client: DartDebugClient) => Promise<unknown>;
}

/** Shares a single debug session across multiple Mocha tests with per-test cleanup and failure recovery. */
export class SharedDebugSession {
	private client: DartDebugClient | undefined;
	private startPromise: Promise<DartDebugClient> | undefined;
	private isPaused = false;
	private pendingReload: Promise<unknown> | undefined;
	private readonly breakpointFiles = new Set<string>();
	private readonly outputByCategory = new Map<string, string>();
	private readonly tests: QueuedTest[] = [];
	private readonly ownedTests = new Set<Mocha.Test>();

	constructor(private readonly options: SharedDebugSessionOptions) {}

	/** Queues a test to run inside the shared session suite. */
	public it(title: string, fn: (this: Mocha.Context) => Promise<unknown> | void, options?: { runLast?: boolean }): void {
		this.tests.push({ fn, runLast: options?.runLast, title });
	}

	/** Returns whether a Mocha test belongs to this shared session suite. */
	public ownsTest(test: Mocha.Runnable | undefined): boolean {
		return !!test && this.ownedTests.has(test as Mocha.Test);
	}

	/** Registers all queued tests together in a nested suite so lifecycle hooks stay contiguous. */
	public registerTests(): void {
		const cleanup = (testState?: Mocha.Test["state"]) => this.cleanupAfterTest(testState);
		const orderedTests = [
			...this.tests.filter((t) => !t.runLast),
			...this.tests.filter((t) => t.runLast),
		];
		describe("shared session", () => {
			beforeEach("ensure shared debug session", () => this.ensureRunning());
			afterEach("clean up shared debug session", function () {
				return cleanup(this.currentTest?.state);
			});
			after("terminate shared debug session", () => this.discard("passed"));

			for (const testDef of orderedTests) {
				const mochaTest = it(testDef.title, function () {
					return testDef.fn.call(this);
				});
				this.ownedTests.add(mochaTest);
			}
		});
	}

	/** Asserts that output for a category contains text, including output captured earlier in the session. */
	public async assertOutputContains(category: string, text: string): Promise<void> {
		const client = await this.ensureRunning();
		const normalizedText = text.replace(/\r\n/g, "\n");
		if (this.hasOutput(category, normalizedText))
			return;

		let onOutput: (() => void) | undefined;
		try {
			await waitAllThrowIfTerminates(
				client,
				new Promise<void>((resolve) => {
					onOutput = () => {
						if (!this.hasOutput(category, normalizedText))
							return;
						resolve();
					};
					client.on("output", onOutput);
				}),
			);
		} finally {
			if (onOutput)
				client.off("output", onOutput);
		}
	}

	/** Starts a hot reload without awaiting completion, tracking it until resume or cleanup. */
	public async startReload(): Promise<void> {
		const client = await this.ensureRunning();
		if (this.pendingReload)
			await this.pendingReload;

		const reload = client.hotReload();
		// Suppress unhandled rejection if another assertion fails first; resume/cleanup awaits it.
		void reload.catch(() => undefined);
		this.pendingReload = reload;
	}

	/** Sets a single breakpoint, starts a hot reload, and waits until the breakpoint is hit. */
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

	/** Resumes execution if paused and awaits any in-flight hot reload started by this session. */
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

	/** Terminates and cleans up the shared debug session cleanly. */
	public async terminate(): Promise<void> {
		await this.discard("passed");
	}

	private hasOutput(category: string, normalizedText: string): boolean {
		return (this.outputByCategory.get(category) ?? "").includes(normalizedText);
	}

	private resetState(): void {
		this.isPaused = false;
		this.pendingReload = undefined;
		this.breakpointFiles.clear();
		this.outputByCategory.clear();
	}

	private attachListeners(client: DartDebugClient): void {
		client.on("output", (event: DebugOutputEvent) => {
			const category = event.body?.category ?? "console";
			const output = event.body?.output?.replace(/\r\n/g, "\n");
			if (output)
				this.outputByCategory.set(category, (this.outputByCategory.get(category) ?? "") + output);
		});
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

	private async discard(testResult: "passed" | "failed"): Promise<void> {
		const client = this.client;
		this.client = undefined;
		this.resetState();
		if (!client)
			return;

		await terminateAndCleanupDebugClient(client, this.options.debuggerType, testResult);
		await this.options.afterTerminate?.();
	}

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
