import { strict as assert } from "assert";
import { EventEmitter } from "events";
import * as vs from "vscode";
import { DebuggerType } from "../../../shared/enums";
import { IAmDisposable } from "../../../shared/interfaces";
import { disposeAll } from "../../../shared/utils";
import { fsPath } from "../../../shared/utils/fs";
import { DartDebugClient } from "../../dart_debug_client";
import { CleanableDebugClient, terminateAndCleanupDebugClient } from "../../debug_helpers";
import { activate, closeAllOpenFiles, closeFile, defer, delay, forceDocumentCloseEvents, helloWorldMainFile, openFile, privateApi, runDeferredFunctions, sb, shouldDeleteTestLog } from "../../helpers";

describe("helpers", () => {
	beforeEach("activate emptyFile", () => activate());

	it("closeFile forces VS Code to run onDidCloseTextDocument", async () => {
		// Ensure there are no existing docs that could interfere with our numbers, since
		// we check for an exact count.
		await closeAllOpenFiles();
		await forceDocumentCloseEvents();
		await delay(100);

		let openEvents = 0;
		let closeEvents = 0;

		const disposables: IAmDisposable[] = [];
		defer("dispose", () => disposeAll(disposables));

		disposables.push(vs.workspace.onDidOpenTextDocument((e) => {
			if (e.uri.scheme === "file" && fsPath(e.uri) === fsPath(helloWorldMainFile))
				openEvents++;
		}));

		disposables.push(vs.workspace.onDidCloseTextDocument((e) => {
			if (e.uri.scheme === "file" && fsPath(e.uri) === fsPath(helloWorldMainFile))
				closeEvents++;
		}));

		const NUMBER_FILE_OPENS = 2;
		for (let i = 0; i < NUMBER_FILE_OPENS; i++) {
			await openFile(helloWorldMainFile);
			await closeFile(helloWorldMainFile);
		}
		await delay(100);

		assert.equal(openEvents, NUMBER_FILE_OPENS);
		assert.equal(closeEvents, NUMBER_FILE_OPENS);
	});

	it("DartDebugClient.stopAdapter ends active session once and is idempotent", () => {
		const dc = new DartDebugClient(
			DebuggerType.Dart,
			{},
			privateApi.debugCommands,
			privateApi.testCoordinator,
			[],
			privateApi.dartCapabilities,
		);
		const onWillStopSession = sb.stub();
		dc.currentTrackers.push({ onWillStopSession });
		const session: vs.DebugSession = {
			configuration: {
				dartCodeDebugSessionID: "test-session-id",
				name: "Test",
				request: "launch",
				type: "dart",
			},
			customRequest: () => Promise.resolve(undefined),
			getDebugProtocolBreakpoint: () => Promise.resolve(undefined),
			id: "test-session",
			name: "Test",
			type: "dart",
			workspaceFolder: undefined,
		};
		dc.currentSession = session;

		const debugCommandsEnd = sb.stub(privateApi.debugCommands, "handleDebugSessionEnd");
		const coordinatorEnd = sb.stub(privateApi.testCoordinator, "handleDebugSessionEnd");
		const controllerEnd = privateApi.testController
			? sb.stub(privateApi.testController, "handleDebugSessionEnd")
			: undefined;

		dc.stopAdapter();
		dc.stopAdapter();
		dc.emit("terminated");

		assert.equal(onWillStopSession.callCount, 1);
		assert.equal(debugCommandsEnd.callCount, 1);
		assert.equal(debugCommandsEnd.firstCall.args[0], session);
		assert.equal(coordinatorEnd.callCount, 1);
		assert.deepEqual(coordinatorEnd.firstCall.args, ["test-session", "test-session-id"]);
		if (controllerEnd) {
			assert.equal(controllerEnd.callCount, 1);
			assert.equal(controllerEnd.firstCall.args[0], session);
		}
	});
});

describe("shouldDeleteTestLog", () => {
	it("deletes logs on CI only when passed or pending", () => {
		assert.equal(shouldDeleteTestLog(true, "passed"), true);
		assert.equal(shouldDeleteTestLog(true, "pending"), true);
		assert.equal(shouldDeleteTestLog(true, "failed"), false);
		assert.equal(shouldDeleteTestLog(true, undefined), false);
		assert.equal(shouldDeleteTestLog(false, "passed"), false);
		assert.equal(shouldDeleteTestLog(false, "pending"), false);
		assert.equal(shouldDeleteTestLog(false, "failed"), false);
		assert.equal(shouldDeleteTestLog(false, undefined), false);
	});
});

describe("runDeferredFunctions", () => {
	it("passes original state to all callbacks when none throw", async () => {
		const seenStates: Array<string | undefined> = [];
		await runDeferredFunctions("afterEach", [
			{
				callback: (state) => { seenStates.push(state); },
				description: "first",
			},
			{
				callback: (state) => { seenStates.push(state); },
				description: "second",
			},
		], "passed");

		assert.deepEqual(seenStates, ["passed", "passed"]);
	});

	for (const initialState of ["passed", undefined] as const) {
		it(`passes "failed" to subsequent callbacks after an earlier error (initial state: ${String(initialState)})`, async () => {
			const seenStates: Array<string | undefined> = [];
			const firstError = new Error("cleanup boom");

			await assert.rejects(
				() => runDeferredFunctions("afterEach", [
					{
						callback: (state) => {
							seenStates.push(state);
							throw firstError;
						},
						description: "failing cleanup",
					},
					{
						callback: (state) => {
							seenStates.push(state);
						},
						description: "log cleanup",
					},
				], initialState),
				(err) => err === firstError,
			);

			assert.deepEqual(seenStates, [initialState, "failed"]);
		});
	}
});

describe("terminateAndCleanupDebugClient", () => {
	function createFakeCleanableDebugClient(options: { hasStarted?: boolean, hasTerminated?: boolean } = {}) {
		const emitter = new EventEmitter();
		const terminateRequest = sb.stub().resolves();
		const stop = sb.stub().resolves();
		const stopAdapter = sb.stub();
		const client = {
			emitTerminated: () => {
				client.hasTerminated = true;
				emitter.emit("terminated");
			},
			hasStarted: options.hasStarted ?? true,
			hasTerminated: options.hasTerminated ?? false,
			on: (event: "terminated", listener: () => void) => emitter.on(event, listener),
			stop,
			stopAdapter,
			terminateRequest,
		} satisfies CleanableDebugClient & { emitTerminated: () => void };
		return client;
	}

	it("skips shutdown when debug client never started", async () => {
		const dc = createFakeCleanableDebugClient({ hasStarted: false });
		await terminateAndCleanupDebugClient(dc, DebuggerType.Dart, "passed", 0.05);

		assert.equal(dc.terminateRequest.called, false);
		assert.equal(dc.stop.called, false);
		assert.equal(dc.stopAdapter.called, false);
	});

	it("calls stop without terminateRequest when already terminated", async () => {
		const dc = createFakeCleanableDebugClient({ hasStarted: true, hasTerminated: true });
		await terminateAndCleanupDebugClient(dc, DebuggerType.Dart, "passed", 0.05);

		assert.equal(dc.terminateRequest.called, false);
		assert.equal(dc.stop.calledOnce, true);
		assert.equal(dc.stopAdapter.called, false);
	});

	it("calls terminateRequest then stop when terminated fires before timeout", async () => {
		const dc = createFakeCleanableDebugClient({ hasStarted: true, hasTerminated: false });
		dc.terminateRequest.callsFake(() => {
			dc.emitTerminated();
			return Promise.resolve();
		});

		await terminateAndCleanupDebugClient(dc, DebuggerType.Dart, "passed", 0.5);

		assert.equal(dc.terminateRequest.calledOnce, true);
		assert.equal(dc.stop.calledOnce, true);
		assert.equal(dc.stopAdapter.called, false);
	});

	it("force-kills adapter and rethrows on timeout when test passed", async () => {
		const dc = createFakeCleanableDebugClient({ hasStarted: true, hasTerminated: false });

		await assert.rejects(
			() => terminateAndCleanupDebugClient(dc, DebuggerType.Dart, "passed", 0.05),
			/Timed out terminating and cleaning up! within 0\.05s/,
		);

		assert.equal(dc.terminateRequest.calledOnce, true);
		assert.equal(dc.stopAdapter.calledOnce, true);
		assert.equal(dc.stop.called, false);
	});

	for (const testResult of ["failed", undefined] as const) {
		it(`force-kills adapter and suppresses timeout error when testResult is ${String(testResult)}`, async () => {
			const dc = createFakeCleanableDebugClient({ hasStarted: true, hasTerminated: false });

			await terminateAndCleanupDebugClient(dc, DebuggerType.Dart, testResult, 0.05);

			assert.equal(dc.terminateRequest.calledOnce, true);
			assert.equal(dc.stopAdapter.calledOnce, true);
			assert.equal(dc.stop.called, false);
		});
	}
});
