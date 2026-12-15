import { DebugProtocol } from "@vscode/debugprotocol";
import { strict as assert } from "assert";
import { EventEmitter } from "events";
import * as sinon from "sinon";
import { DebuggerType } from "../../../shared/enums";
import * as utils from "../../../shared/utils";
import { DartDebugClient } from "../../dart_debug_client";
import * as debugHelpers from "../../debug_helpers";
import { defer, logger, sb } from "../../helpers";
import { SharedDebugSession } from "../../shared_debug_session";

interface FakeSharedClient {
	client: DartDebugClient;
	emitStopped: (reason?: string) => void;
	emitTerminated: () => void;
	hotReloadHandler?: () => Promise<void>;
	resumeCalls: number;
	resumeHandler?: () => Promise<DebugProtocol.ContinueResponse>;
	setBreakpointsCalls: DebugProtocol.SetBreakpointsArguments[];
	setBreakpointsHandler?: (args: DebugProtocol.SetBreakpointsArguments) => Promise<DebugProtocol.SetBreakpointsResponse>;
}

function fakeResponse<T extends DebugProtocol.Response>(command: string, body: T["body"]): T {
	return {
		body,
		command,
		// eslint-disable-next-line camelcase
		request_seq: 0,
		seq: 0,
		success: true,
		type: "response",
	} as T;
}

const fakeContinueResponse = () => fakeResponse<DebugProtocol.ContinueResponse>("continue", { allThreadsContinued: true });
const fakeSetBreakpointsResponse = () => fakeResponse<DebugProtocol.SetBreakpointsResponse>("setBreakpoints", { breakpoints: [] });
const fakeTerminateResponse = () => fakeResponse<DebugProtocol.TerminateResponse>("terminate", undefined);

function createFakeSharedClient(): FakeSharedClient {
	const emitter = new EventEmitter();
	let hotReloadHandler: (() => Promise<void>) | undefined;
	let resumeHandler: (() => Promise<DebugProtocol.ContinueResponse>) | undefined;
	let setBreakpointsHandler: ((args: DebugProtocol.SetBreakpointsArguments) => Promise<DebugProtocol.SetBreakpointsResponse>) | undefined;
	const setBreakpointsCalls: DebugProtocol.SetBreakpointsArguments[] = [];

	const client = Object.assign(emitter, {
		configurationSequence: () => Promise.resolve(),
		continueRequest: () => Promise.resolve(fakeContinueResponse()),
		hasStarted: true,
		hasTerminated: false,
		hotReload: () => hotReloadHandler ? hotReloadHandler() : Promise.resolve(),
		launch: () => Promise.resolve(),
		resume: () => {
			fake.resumeCalls++;
			return resumeHandler
				? resumeHandler()
				: Promise.resolve(fakeContinueResponse());
		},
		setBreakpointsRequest: (args: DebugProtocol.SetBreakpointsArguments) => {
			setBreakpointsCalls.push(args);
			return setBreakpointsHandler
				? setBreakpointsHandler(args)
				: Promise.resolve(fakeSetBreakpointsResponse());
		},
		stop: () => Promise.resolve(),
		stopAdapter: () => Promise.resolve(),
		terminateRequest: () => {
			fake.emitTerminated();
			return Promise.resolve(fakeTerminateResponse());
		},
		waitForEvent: (eventType: string) => new Promise<DebugProtocol.Event>((resolve) => {
			emitter.once(eventType, (event: DebugProtocol.Event) => resolve(event));
		}),
	}) as unknown as DartDebugClient;

	const fake: FakeSharedClient = {
		client,
		emitStopped: (reason = "breakpoint") => {
			const event: DebugProtocol.StoppedEvent = { body: { reason }, event: "stopped", seq: 0, type: "event" };
			emitter.emit("stopped", event);
		},
		emitTerminated: () => {
			client.hasTerminated = true;
			const event: DebugProtocol.TerminatedEvent = { event: "terminated", seq: 0, type: "event" };
			emitter.emit("terminated", event);
		},
		get hotReloadHandler() { return hotReloadHandler; },
		set hotReloadHandler(handler) { hotReloadHandler = handler; },
		resumeCalls: 0,
		get resumeHandler() { return resumeHandler; },
		set resumeHandler(handler) { resumeHandler = handler; },
		setBreakpointsCalls,
		get setBreakpointsHandler() { return setBreakpointsHandler; },
		set setBreakpointsHandler(handler) { setBreakpointsHandler = handler; },
	};

	return fake;
}

function setupSharedSessionHarness(options?: { cleanupTimeoutSeconds?: number }) {
	const createdClients: FakeSharedClient[] = [];
	const terminateCalls: Array<{ client: debugHelpers.CleanableDebugClient; testResult?: string }> = [];
	const warnMessages: string[] = [];
	const state = { afterTerminateCount: 0, dc: undefined as DartDebugClient | undefined };
	let currentWarnSpy: sinon.SinonSpy | undefined;
	let currentWithTimeoutSpy: sinon.SinonSpy | undefined;
	const withTimeoutCalls: Array<{ message: string; seconds: number | undefined }> = [];

	beforeEach("stub SharedDebugSession helpers", () => {
		sb.stub(debugHelpers, "createDebugClient").callsFake(() => {
			const fake = createFakeSharedClient();
			createdClients.push(fake);
			return fake.client;
		});
		sb.stub(debugHelpers, "startDebugger").resolves({
			dartSdkPath: "/dart-sdk",
			debugExternalPackageLibraries: false,
			debugSdkLibraries: false,
			evaluateGettersInDebugViews: true,
			evaluateToStringInDebugViews: true,
			maxLogLineLength: 2000,
			name: "Test",
			request: "launch",
			showDartDeveloperLogs: false,
			showGettersInDebugViews: true,
			type: "dart",
		});
		sb.stub(debugHelpers, "terminateAndCleanupDebugClient").callsFake((client, _debuggerType, testResult) => {
			terminateCalls.push({ client, testResult });
			return Promise.resolve();
		});
		currentWarnSpy = sb.spy(logger, "warn");
		currentWithTimeoutSpy = sb.spy(utils, "withTimeout");
	});

	afterEach("capture SharedDebugSession cleanup logs and timeouts", () => {
		if (currentWarnSpy) {
			for (const call of currentWarnSpy.getCalls())
				warnMessages.push(String(call.args[0]));
		}
		if (currentWithTimeoutSpy) {
			for (const call of currentWithTimeoutSpy.getCalls()) {
				const args = call.args as unknown[];
				const message = typeof args[1] === "string" ? args[1] : "";
				const seconds = typeof args[2] === "number" ? args[2] : undefined;
				withTimeoutCalls.push({ message, seconds });
			}
		}
	});

	const shared = new SharedDebugSession({
		afterTerminate: () => {
			state.afterTerminateCount++;
			return Promise.resolve();
		},
		cleanupTimeoutSeconds: options?.cleanupTimeoutSeconds,
		debuggerType: DebuggerType.Dart,
		onClient: (client) => {
			state.dc = client;
		},
		script: "bin/main.dart",
		waitForReady: () => Promise.resolve(),
	});

	return {
		createdClients,
		getDc: (): DartDebugClient => {
			assert.ok(state.dc, "Expected shared debug client proxy to be bound");
			return state.dc;
		},
		shared,
		state,
		terminateCalls,
		warnMessages,
		withTimeoutCalls,
	};
}

async function triggerStartReload(dc: DartDebugClient): Promise<void> {
	const clock = sb.useFakeTimers({ shouldClearNativeTimers: true, toFake: ["setTimeout", "clearTimeout"] });
	defer("Restore fake timers", () => clock.restore());
	const reloadPromise = dc.startReload();
	await clock.tickAsync(500);
	await reloadPromise;
	// Restore before returning so SharedDebugSession's afterEach (which runs before defer hooks) uses real timers.
	clock.restore();
}

describe("SharedDebugSession", () => {
	describe("when intermediate reset succeeds and final test finishes", () => {
		const harness = setupSharedSessionHarness();
		let test1Ran = false;

		harness.shared.it("resets breakpoints, resumes, and awaits reload between passing tests", async () => {
			test1Ran = true;
			const fake = harness.createdClients[0];
			let resolveReload: (() => void) | undefined;
			fake.hotReloadHandler = () => new Promise<void>((resolve) => {
				resolveReload = resolve;
			});
			fake.resumeHandler = () => {
				resolveReload?.();
				return Promise.resolve(fakeContinueResponse());
			};

			const dc = harness.getDc();
			await dc.setBreakpointsRequest({ breakpoints: [{ line: 10 }], source: { path: "main.dart" } });
			await triggerStartReload(dc);
			fake.emitStopped("breakpoint");
		});

		harness.shared.it("reuses the session and skips reset after the final runnable test", async () => {
			const expectedClientIndex = test1Ran ? 0 : harness.createdClients.length - 1;
			const fake = harness.createdClients[expectedClientIndex];
			if (test1Ran) {
				assert.equal(harness.createdClients.length, 1);
				assert.equal(harness.terminateCalls.length, 0);
				assert.equal(fake.resumeCalls, 1);
				assert.equal(fake.setBreakpointsCalls.length, 2);
				assert.deepStrictEqual(fake.setBreakpointsCalls[1].breakpoints, []);
				assert.equal(harness.withTimeoutCalls.length, 1);
				assert.equal(harness.withTimeoutCalls[0].message, "Timed out resetting shared debug session");
				assert.equal(harness.withTimeoutCalls[0].seconds, 30);
			}

			// Leave a breakpoint, paused state, and unresolved reload on the final test.
			fake.hotReloadHandler = () => new Promise<void>(() => undefined);
			const dc = harness.getDc();
			await dc.setBreakpointsRequest({ breakpoints: [{ line: 20 }], source: { path: "main.dart" } });
			await triggerStartReload(dc);
			fake.emitStopped("breakpoint");
		});

		after("verify final test skipped reset and discarded cleanly", () => {
			if (!test1Ran)
				return;
			const fake = harness.createdClients[0];
			assert.equal(fake.resumeCalls, 1);
			// Only Test 1's set, Test 1's cleanup clear, and Test 2's set (no Test 2 cleanup clear).
			assert.equal(fake.setBreakpointsCalls.length, 3);
			assert.equal(harness.terminateCalls.length, 1);
			assert.equal(harness.terminateCalls[0].client, fake.client);
			assert.equal(harness.terminateCalls[0].testResult, "passed");
			assert.equal(harness.state.afterTerminateCount, 1);
			assert.equal(harness.warnMessages.length, 0);
		});
	});

	describe("when cleanup times out on an unresolved pending reload", () => {
		const harness = setupSharedSessionHarness({ cleanupTimeoutSeconds: 0.02 });
		let test1Ran = false;

		harness.shared.it("passes first test while pending reload never resolves", async () => {
			test1Ran = true;
			const fake = harness.createdClients[0];
			fake.hotReloadHandler = () => new Promise<void>(() => undefined);

			const dc = harness.getDc();
			await dc.setBreakpointsRequest({ breakpoints: [{ line: 10 }], source: { path: "main.dart" } });
			await triggerStartReload(dc);
			fake.emitStopped("breakpoint");
		});

		harness.shared.it("logs warning, discards wedged session, and starts fresh for the next test", () => {
			if (!test1Ran)
				return;
			assert.equal(harness.createdClients.length, 2);
			assert.equal(harness.terminateCalls.length, 1);
			assert.equal(harness.terminateCalls[0].client, harness.createdClients[0].client);
			assert.equal(harness.terminateCalls[0].testResult, "failed");
			assert.equal(harness.state.afterTerminateCount, 1);
			assert.equal(harness.warnMessages.length, 1);
			assert.match(harness.warnMessages[0], /Failed to reset shared debug session.*Timed out resetting shared debug session/);
		});
	});

	describe("when cleanup times out on setBreakpointsRequest", () => {
		const harness = setupSharedSessionHarness({ cleanupTimeoutSeconds: 0.02 });
		let test1Ran = false;
		let resolveStaleSetBreakpoints: ((response: DebugProtocol.SetBreakpointsResponse) => void) | undefined;

		harness.shared.it("passes first test before setBreakpointsRequest hangs in cleanup", async () => {
			test1Ran = true;
			const fake = harness.createdClients[0];
			const dc = harness.getDc();
			await dc.setBreakpointsRequest({ breakpoints: [{ line: 10 }], source: { path: "main.dart" } });
			fake.emitStopped("breakpoint");
			fake.setBreakpointsHandler = () => new Promise<DebugProtocol.SetBreakpointsResponse>((resolve) => {
				resolveStaleSetBreakpoints = resolve;
			});
		});

		harness.shared.it("discards hung session and starts fresh for the next test", async () => {
			if (!test1Ran)
				return;
			assert.equal(harness.createdClients.length, 2);
			assert.equal(harness.terminateCalls.length, 1);
			assert.equal(harness.terminateCalls[0].testResult, "failed");
			assert.equal(harness.warnMessages.length, 1);
			assert.match(harness.warnMessages[0], /Timed out resetting shared debug session/);

			// Late resolution of the timed-out setBreakpointsRequest must not resume the discarded client.
			resolveStaleSetBreakpoints?.(fakeSetBreakpointsResponse());
			await Promise.resolve();
			await Promise.resolve();
			assert.equal(harness.createdClients[0].resumeCalls, 0);
		});
	});

	describe("when cleanup times out on resume", () => {
		const harness = setupSharedSessionHarness({ cleanupTimeoutSeconds: 0.02 });
		let test1Ran = false;

		harness.shared.it("passes first test while resume hangs in cleanup", () => {
			test1Ran = true;
			const fake = harness.createdClients[0];
			fake.emitStopped("breakpoint");
			fake.resumeHandler = () => new Promise<DebugProtocol.ContinueResponse>(() => undefined);
		});

		harness.shared.it("discards hung session and starts fresh for the next test", () => {
			if (!test1Ran)
				return;
			assert.equal(harness.createdClients.length, 2);
			assert.equal(harness.terminateCalls.length, 1);
			assert.equal(harness.terminateCalls[0].testResult, "failed");
			assert.equal(harness.warnMessages.length, 1);
			assert.match(harness.warnMessages[0], /Timed out resetting shared debug session/);
		});
	});

	describe("when cleanup fails with a reload error", () => {
		const harness = setupSharedSessionHarness();
		let test1Ran = false;

		harness.shared.it("passes first test before pending reload rejects in cleanup", async () => {
			test1Ran = true;
			const fake = harness.createdClients[0];
			let rejectReload: ((error: Error) => void) | undefined;
			fake.hotReloadHandler = () => new Promise<void>((_, reject) => {
				rejectReload = reject;
			});
			fake.resumeHandler = () => {
				rejectReload?.(new Error("DWDS reload failed"));
				return Promise.resolve(fakeContinueResponse());
			};

			const dc = harness.getDc();
			await triggerStartReload(dc);
			fake.emitStopped("breakpoint");
		});

		harness.shared.it("logs warning, discards failed session, and starts fresh for the next test", () => {
			if (!test1Ran)
				return;
			assert.equal(harness.createdClients.length, 2);
			assert.equal(harness.terminateCalls.length, 1);
			assert.equal(harness.terminateCalls[0].testResult, "failed");
			assert.equal(harness.warnMessages.length, 1);
			assert.match(harness.warnMessages[0], /DWDS reload failed/);
		});
	});

	describe("when only statically pending tests remain", () => {
		const harness = setupSharedSessionHarness({ cleanupTimeoutSeconds: 0.02 });
		let test1Ran = false;

		harness.shared.it("treats the last runnable test as final and skips reset", async () => {
			test1Ran = true;
			const fake = harness.createdClients[0];
			fake.hotReloadHandler = () => new Promise<void>(() => undefined);
			const dc = harness.getDc();
			await dc.setBreakpointsRequest({ breakpoints: [{ line: 10 }], source: { path: "main.dart" } });
			await triggerStartReload(dc);
			fake.emitStopped("breakpoint");
		});

		harness.shared.it("statically skipped test");

		after("verify session discarded without resetting", () => {
			if (!test1Ran)
				return;
			const fake = harness.createdClients[0];
			assert.equal(fake.resumeCalls, 0);
			assert.equal(fake.setBreakpointsCalls.length, 1);
			assert.equal(harness.terminateCalls.length, 1);
			assert.equal(harness.terminateCalls[0].testResult, "passed");
			assert.equal(harness.warnMessages.length, 0);
		});
	});

	describe("when a test fails and retries", () => {
		const harness = setupSharedSessionHarness({ cleanupTimeoutSeconds: 0.02 });
		let attempt = 0;

		harness.shared.it("discards failed attempt and skips reset after final passing retry", async function () {
			this.retries(1);
			if (attempt === 0) {
				attempt++;
				throw new Error("Simulated transient failure");
			}
			assert.equal(harness.createdClients.length, 2);
			assert.equal(harness.terminateCalls.length, 1);
			assert.equal(harness.terminateCalls[0].client, harness.createdClients[0].client);
			assert.equal(harness.terminateCalls[0].testResult, "failed");

			// Leave a breakpoint, paused state, and unresolved reload on the final passing retry.
			const fake = harness.createdClients[1];
			fake.hotReloadHandler = () => new Promise<void>(() => undefined);
			const dc = harness.getDc();
			await dc.setBreakpointsRequest({ breakpoints: [{ line: 10 }], source: { path: "main.dart" } });
			await triggerStartReload(dc);
			fake.emitStopped("breakpoint");
		});

		after("verify passing retry skipped reset and discarded as passed", () => {
			if (attempt === 0)
				return;
			const fake = harness.createdClients[1];
			assert.equal(fake.resumeCalls, 0);
			assert.equal(fake.setBreakpointsCalls.length, 1);
			assert.equal(harness.withTimeoutCalls.length, 0);
			assert.equal(harness.terminateCalls.length, 2);
			assert.equal(harness.terminateCalls[1].client, fake.client);
			assert.equal(harness.terminateCalls[1].testResult, "passed");
			assert.equal(harness.warnMessages.length, 0);
		});
	});
});
