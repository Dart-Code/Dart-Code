import { DebugProtocol } from "@vscode/debugprotocol";
import { strict as assert } from "assert";
import { EventEmitter } from "events";
import * as vs from "vscode";
import { DartVsCodeLaunchArgs } from "../../../shared/debugging/interfaces";
import { DebuggerType } from "../../../shared/enums";
import { DartDebugClient } from "../../dart_debug_client";
import { IPartialLocation } from "../../debug_client_ms";
import { waitAllThrowIfTerminates } from "../../debug_helpers";
import { delay, helloWorldMainFile } from "../../helpers";
import { SharedDebugSession, SharedDebugSessionOptions } from "../../shared_debug_session";

class FakeDebugClient extends EventEmitter {
	public hasStarted = false;
	public hasTerminated = false;
	public currentTrackers: vs.DebugAdapterTracker[] = [];
	public setBreakpointsCalls: DebugProtocol.SetBreakpointsArguments[] = [];
	public customRequests: Array<{ command: string; args?: unknown }> = [];
	public resumeCount = 0;
	public hotReloadCount = 0;
	public terminateCount = 0;

	public onConfigurationSequence?: () => Promise<void>;
	public onLaunch?: () => Promise<void>;
	public onHotReload?: () => Promise<void>;
	public onCustomRequest?: (command: string, args?: unknown) => Promise<void>;
	public onResume?: () => Promise<void>;
	public onAssertStoppedLocation?: (reason: string, expected: IPartialLocation) => Promise<void>;
	public onTerminateRequest?: () => Promise<void>;

	public emitDapEvent(event: string, body?: unknown): void {
		const message = { body, event, seq: 1, type: "event" };
		for (const tracker of this.currentTrackers)
			tracker.onDidSendMessage?.(message);
		if (event === "terminated")
			this.hasTerminated = true;
		this.emit(event, message);
	}

	public sendWillReceive(command: string, args?: unknown): void {
		for (const tracker of this.currentTrackers)
			tracker.onWillReceiveMessage?.({ arguments: args, command });
	}

	public configurationSequence(): Promise<void> {
		return this.onConfigurationSequence ? this.onConfigurationSequence() : Promise.resolve();
	}

	public launch(_args: DebugProtocol.LaunchRequestArguments): Promise<void> {
		return this.onLaunch ? this.onLaunch() : Promise.resolve();
	}

	public setBreakpointsRequest(args: DebugProtocol.SetBreakpointsArguments): Promise<DebugProtocol.SetBreakpointsResponse> {
		this.sendWillReceive("setBreakpoints", args);
		this.setBreakpointsCalls.push(args);
		return Promise.resolve({
			body: { breakpoints: [] },
			command: "setBreakpoints",
			// eslint-disable-next-line camelcase
			request_seq: 1,
			seq: 1,
			success: true,
			type: "response",
		});
	}

	public hotReload(): Promise<void> {
		this.hotReloadCount++;
		return this.onHotReload ? this.onHotReload() : Promise.resolve();
	}

	public customRequest(command: string, args?: unknown): Promise<DebugProtocol.Response> {
		this.customRequests.push({ args, command });
		const action = this.onCustomRequest ? this.onCustomRequest(command, args) : Promise.resolve();
		return action.then(() => ({
			command,
			// eslint-disable-next-line camelcase
			request_seq: 1,
			seq: 1,
			success: true,
			type: "response",
		}));
	}

	public resume(): Promise<DebugProtocol.ContinueResponse> {
		this.sendWillReceive("continue", {});
		this.resumeCount++;
		const action = this.onResume ? this.onResume() : Promise.resolve();
		return action.then(() => {
			this.emitDapEvent("continued", { allThreadsContinued: true, threadId: 1 });
			return {
				body: { allThreadsContinued: true },
				command: "continue",
				// eslint-disable-next-line camelcase
				request_seq: 1,
				seq: 1,
				success: true,
				type: "response",
			};
		});
	}

	public assertStoppedLocation(reason: string, expected: IPartialLocation): Promise<void> {
		return this.onAssertStoppedLocation ? this.onAssertStoppedLocation(reason, expected) : Promise.resolve();
	}

	public assertOutputContains(category: string | undefined, text: string): Promise<DebugProtocol.OutputEvent> {
		let output = "";
		return new Promise<DebugProtocol.OutputEvent>((resolve) => {
			const handler = (event: DebugProtocol.OutputEvent) => {
				if (!category || (event.body.category ?? "console") === category) {
					output += event.body.output;
					if (output.includes(text)) {
						this.removeListener("output", handler);
						resolve(event);
					}
				}
			};
			this.on("output", handler);
		});
	}

	public waitForEvent(eventType: string): Promise<DebugProtocol.Event> {
		return new Promise<DebugProtocol.Event>((resolve) => {
			this.once(eventType, (event: DebugProtocol.Event) => resolve(event));
		});
	}

	public terminateRequest(): Promise<DebugProtocol.TerminateResponse> {
		this.terminateCount++;
		const action = this.onTerminateRequest
			? this.onTerminateRequest()
			: Promise.resolve().then(() => this.emitDapEvent("terminated"));
		return action.then(() => ({
			command: "terminate",
			// eslint-disable-next-line camelcase
			request_seq: 1,
			seq: 1,
			success: true,
			type: "response",
		}));
	}
}

function createHarness(overrides: Partial<SharedDebugSessionOptions> = {}) {
	const createdClients: FakeDebugClient[] = [];
	const cleanupResults: Array<{ client: FakeDebugClient; testResult?: "failed" | "passed" | "pending" }> = [];
	let afterTerminateCalls = 0;

	const session = new SharedDebugSession({
		afterTerminate: () => {
			afterTerminateCalls++;
			return Promise.resolve();
		},
		cleanupClient: (dc, testResult) => {
			cleanupResults.push({ client: dc as unknown as FakeDebugClient, testResult });
			return Promise.resolve();
		},
		createClient: () => {
			const client = new FakeDebugClient();
			client.hasStarted = true;
			createdClients.push(client);
			return client as unknown as DartDebugClient;
		},
		debuggerType: DebuggerType.Flutter,
		reloadMode: "hotReload",
		resetExistingSessions: () => { },
		script: helloWorldMainFile,
		startClient: () => Promise.resolve({} as DartVsCodeLaunchArgs & DebugProtocol.LaunchRequestArguments),
		...overrides,
	});

	return {
		cleanupResults,
		createdClients,
		getAfterTerminateCalls: () => afterTerminateCalls,
		session,
	};
}

describe("SharedDebugSession", () => {
	it("does not launch a client when tests never use the session", async () => {
		const { createdClients, session } = createHarness();

		session.beginTest();
		await session.endTest("pending");
		await session.dispose();

		assert.equal(createdClients.length, 0);
	});

	it("reuses a single launched client across passing tests and cleans up on dispose", async () => {
		const { cleanupResults, createdClients, getAfterTerminateCalls, session } = createHarness();

		session.beginTest();
		const dc1 = await session.ensureRunning();
		await session.endTest("passed");

		session.beginTest();
		const dc2 = await session.ensureRunning();
		await session.endTest("passed");

		assert.equal(createdClients.length, 1);
		assert.equal(dc1, dc2);
		assert.equal(cleanupResults.length, 0);

		await session.dispose();

		assert.equal(cleanupResults.length, 1);
		assert.equal(cleanupResults[0].testResult, "passed");
		assert.equal(getAfterTerminateCalls(), 1);
	});

	it("clears touched breakpoints, resumes paused state, awaits pending reload, and removes scoped listeners after passing test", async () => {
		const { createdClients, session } = createHarness();

		session.beginTest();
		const dc = await session.ensureRunning() as unknown as FakeDebugClient;

		let resolveReload!: () => void;
		dc.onHotReload = () => new Promise<void>((resolve) => {
			resolveReload = resolve;
			dc.emitDapEvent("stopped", { reason: "breakpoint", threadId: 1 });
		});
		dc.onResume = () => {
			resolveReload();
			return Promise.resolve();
		};

		let listenerCalls = 0;
		session.on("customEvent", () => {
			listenerCalls++;
		});

		await session.hitBreakpoint({ line: 10, path: "/test/main.dart" });
		// Set another breakpoint directly in a second file to verify tracker captures it too.
		await dc.setBreakpointsRequest({
			breakpoints: [{ line: 20 }],
			source: { path: "/test/other.dart" },
		});

		dc.emit("customEvent", {});
		assert.equal(listenerCalls, 1);

		await session.endTest("passed");

		// Both touched files should have had their breakpoints cleared.
		assert.deepStrictEqual(
			dc.setBreakpointsCalls.slice(-2),
			[
				{ breakpoints: [], source: { path: "/test/main.dart" } },
				{ breakpoints: [], source: { path: "/test/other.dart" } },
			],
		);
		assert.equal(dc.resumeCount, 1);
		assert.equal(createdClients.length, 1);

		// Listener registered via session.on() must be detached after endTest.
		dc.emit("customEvent", {});
		assert.equal(listenerCalls, 1);

		await session.dispose();
	});

	for (const failureState of ["failed", undefined] as const) {
		it(`discards the session when endTest receives ${String(failureState)} so subsequent tests get a fresh client`, async () => {
			const { cleanupResults, createdClients, getAfterTerminateCalls, session } = createHarness();

			session.beginTest();
			const dc1 = await session.ensureRunning();
			await session.endTest(failureState);

			assert.equal(cleanupResults.length, 1);
			assert.equal(cleanupResults[0].testResult, failureState);
			assert.equal(getAfterTerminateCalls(), 1);

			session.beginTest();
			const dc2 = await session.ensureRunning();
			assert.equal(createdClients.length, 2);
			assert.notEqual(dc1, dc2);

			await session.endTest("passed");
			await session.dispose();
		});
	}

	it("matches buffered startup output and asynchronously arriving output by category", async () => {
		const { session } = createHarness({
			waitForReady: (dc) => {
				const fake = dc as unknown as FakeDebugClient;
				fake.emitDapEvent("output", { category: "console", output: "Launching app...\r\n" });
				fake.emitDapEvent("output", { category: "stdout", output: "Hello, world!\n" });
				return Promise.resolve();
			},
		});

		session.beginTest();
		const dc = await session.ensureRunning() as unknown as FakeDebugClient;

		// Matches already-buffered startup output (including LF vs CRLF normalization).
		await session.assertSessionOutputContains("console", "Launching app...\n");
		await session.assertSessionOutputContains("stdout", "Hello, world!");
		await session.assertSessionOutputContains(undefined, "Hello, world!");

		// Matches output emitted later.
		const delayedOutput = session.assertSessionOutputContains("stderr", "Late warning");
		dc.emitDapEvent("output", { category: "stderr", output: "Late warning\n" });
		await delayedOutput;

		await session.endTest("passed");
		await session.dispose();
	});

	it("surfaces reload failures in hitBreakpoints without hanging", async () => {
		const { session } = createHarness();

		session.beginTest();
		const dc = await session.ensureRunning() as unknown as FakeDebugClient;
		dc.onHotReload = () => Promise.reject(new Error("Hot reload failed"));
		dc.onAssertStoppedLocation = () => new Promise<void>(() => { /* never stops */ });

		await assert.rejects(
			() => session.hitBreakpoints("/test/main.dart", [{ line: 10 }], { line: 10, path: "/test/main.dart" }),
			/Hot reload failed/,
		);

		await session.endTest("failed");
		await session.dispose();
	});

	it("supports hotRestart reloadMode", async () => {
		const { session } = createHarness({ reloadMode: "hotRestart" });

		session.beginTest();
		const dc = await session.ensureRunning() as unknown as FakeDebugClient;
		dc.onCustomRequest = (command) => {
			if (command === "hotRestart")
				dc.emitDapEvent("output", { category: "stdout", output: "Restarted app\n" });
			return Promise.resolve();
		};

		await session.reload();
		assert.deepStrictEqual(dc.customRequests, [{ args: undefined, command: "hotRestart" }]);

		await session.endTest("passed");
		await session.dispose();
	});

	it("allows terminate() mid-suite and relaunches on subsequent ensureRunning()", async () => {
		const { cleanupResults, createdClients, getAfterTerminateCalls, session } = createHarness();

		session.beginTest();
		const dc1 = await session.ensureRunning() as unknown as FakeDebugClient;
		await session.terminate();
		await session.endTest("passed");

		assert.equal(dc1.terminateCount, 1);
		assert.equal(cleanupResults.length, 1);
		assert.equal(getAfterTerminateCalls(), 1);

		session.beginTest();
		const dc2 = await session.ensureRunning();
		assert.equal(createdClients.length, 2);
		assert.notEqual(dc1, dc2);

		await session.endTest("passed");
		await session.dispose();
	});

	it("coalesces concurrent ensureRunning() calls onto a single launch", async () => {
		let resolveLaunch!: () => void;
		let startCount = 0;
		const { createdClients, session } = createHarness({
			startClient: () => {
				startCount++;
				return new Promise((resolve) => {
					resolveLaunch = () => resolve({} as DartVsCodeLaunchArgs & DebugProtocol.LaunchRequestArguments);
				});
			},
		});

		session.beginTest();
		const p1 = session.ensureRunning();
		const p2 = session.ensureRunning();

		// Both concurrent callers should wait for launch to finish rather than returning early.
		let p2Settled = false;
		void p2.then(() => { p2Settled = true; });
		await delay(20);
		assert.equal(p2Settled, false);
		assert.equal(startCount, 1);
		assert.equal(createdClients.length, 1);

		resolveLaunch();
		const [dc1, dc2] = await Promise.all([p1, p2]);
		assert.equal(dc1, dc2);
		assert.equal(startCount, 1);

		await session.endTest("passed");
		await session.dispose();
	});

	it("does not carry over usedInCurrentTest to a subsequent test when beginTest() was skipped", async () => {
		const { cleanupResults, createdClients, session } = createHarness();

		session.beginTest();
		const dc1 = await session.ensureRunning() as unknown as FakeDebugClient;
		await session.endTest("passed");
		assert.equal(createdClients.length, 1);
		assert.equal(cleanupResults.length, 0);

		// Simulate an earlier beforeEach skipping/throwing before beginTest() runs,
		// followed by Mocha still invoking afterEach(endTest).
		await session.endTest("failed");
		assert.equal(cleanupResults.length, 0);

		session.beginTest();
		const dc2 = await session.ensureRunning();
		assert.equal(dc2, dc1);
		assert.equal(createdClients.length, 1);

		await session.endTest("passed");
		await session.dispose();
	});

	it("rejects reload when paused even if no pendingReload is active", async () => {
		const { session } = createHarness();

		session.beginTest();
		const dc = await session.ensureRunning() as unknown as FakeDebugClient;
		dc.emitDapEvent("stopped", { reason: "pause", threadId: 1 });

		await assert.rejects(
			() => session.reload(),
			/Cannot trigger reload while debuggee is still paused/,
		);

		await session.endTest("failed");
		await session.dispose();
	});

	it("fails resetToRunning promptly if the debug client terminates while clearing breakpoints", async () => {
		const { cleanupResults, session } = createHarness();

		session.beginTest();
		const dc = await session.ensureRunning() as unknown as FakeDebugClient;
		await dc.setBreakpointsRequest({
			breakpoints: [{ line: 10 }],
			source: { path: "/test/main.dart" },
		});

		dc.setBreakpointsRequest = () => {
			dc.emitDapEvent("terminated");
			return new Promise<DebugProtocol.SetBreakpointsResponse>(() => { /* hangs after crash */ });
		};

		await assert.rejects(
			() => session.endTest("passed"),
			/Terminated while waiting for other promises!/,
		);
		assert.equal(cleanupResults.length, 1);
		assert.equal(cleanupResults[0].testResult, "failed");

		await session.dispose();
	});
});

describe("waitAllThrowIfTerminates", () => {
	it("removes its terminated listener after promises settle", async () => {
		const dc = new FakeDebugClient();

		await waitAllThrowIfTerminates(dc, Promise.resolve("ok"));
		assert.equal(dc.listenerCount("terminated"), 0);

		await assert.rejects(
			() => waitAllThrowIfTerminates(dc, Promise.reject(new Error("boom"))),
			/boom/,
		);
		assert.equal(dc.listenerCount("terminated"), 0);
	});

	it("resolves cleanly when awaited promises finish within the 500ms grace period after terminated fires", async () => {
		const dc = new FakeDebugClient();

		let resolveAction!: (value: string) => void;
		const actionPromise = new Promise<string>((resolve) => {
			resolveAction = resolve;
		});

		const waitPromise = waitAllThrowIfTerminates(dc, actionPromise);
		dc.emitDapEvent("terminated");
		await delay(50);
		resolveAction("completed in time");

		await waitPromise;
		assert.equal(dc.listenerCount("terminated"), 0);
	});

	it("rejects when terminated fires while awaited promises remain pending", async () => {
		const dc = new FakeDebugClient();

		const pending = new Promise<void>(() => { /* intentionally never resolves */ });
		const waitPromise = waitAllThrowIfTerminates(dc, pending);
		await delay(10);
		dc.emitDapEvent("terminated");

		await assert.rejects(
			() => waitPromise,
			/Terminated while waiting for other promises!/,
		);
		assert.equal(dc.listenerCount("terminated"), 0);
	});
});
