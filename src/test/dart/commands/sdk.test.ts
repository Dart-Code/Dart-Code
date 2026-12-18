import { strict as assert } from "assert";
import * as sinon from "sinon";
import * as vs from "vscode";
import { fsPath } from "../../../shared/utils/fs";
import { PublicRunResult } from "../../../shared/vscode/extension_api";
import { OperationProgress } from "../../../shared/vscode/interfaces";
import { activateWithoutAnalysis, defer, extApi, helloWorldFolder, privateApi, sb, waitForResult } from "../../helpers";
import { ChildProcessSpawnStub, FakeProcess } from "../../mocks/child_process_spawn_stub";

describe("sdk command execution", () => {
	before("activate", () => activateWithoutAnalysis(null));

	function createOperationProgress(): { operationProgress: OperationProgress; progressReport: sinon.SinonSpy; tokenSource: vs.CancellationTokenSource } {
		const tokenSource = new vs.CancellationTokenSource();
		defer("Dispose cancellation token source", () => tokenSource.dispose());
		const progressReport = sb.spy();
		return {
			operationProgress: {
				cancellationToken: tokenSource.token,
				progressReporter: { report: progressReport },
			},
			progressReport,
			tokenSource,
		};
	}

	function createManualPubStub() {
		const spawn = ChildProcessSpawnStub.dartPub({ manual: true });
		const settledProcesses = new Set<FakeProcess>();
		const closeProcess = (proc: FakeProcess, code: number | null, signal: NodeJS.Signals | null = null) => {
			if (settledProcesses.has(proc))
				return;
			settledProcesses.add(proc);
			proc.exitCode = code;
			proc.signalCode = signal;
			proc.emit("exit", code, signal);
			proc.emit("close", code, signal);
		};
		const errorProcess = (proc: FakeProcess, error: Error) => {
			if (settledProcesses.has(proc))
				return;
			settledProcesses.add(proc);
			proc.emit("error", error);
		};
		defer("Close any remaining faked pub processes", () => {
			for (const proc of spawn.processes)
				closeProcess(proc, 1, null);
		});

		return { closeProcess, errorProcess, spawn };
	}

	function flushMicrotasks(): Promise<void> {
		return new Promise((resolve) => setImmediate(resolve));
	}

	it("terminates the running child process when cancelled via token and does not auto-show output", async () => {
		const { closeProcess, spawn } = createManualPubStub();
		const channel = privateApi.getOutputChannel("dart (package:hello_world)");
		const channelShow = sb.spy(channel, "show");

		const { operationProgress, tokenSource } = createOperationProgress();
		const runPromise = privateApi.packageCommands.upgradePackagesForUri(helloWorldFolder, operationProgress);

		await waitForResult(() => spawn.processes.length === 1);
		const proc = spawn.processes[0];
		const killSpy = sb.spy(proc, "kill");

		tokenSource.cancel();
		assert.equal(killSpy.calledOnce, true);

		closeProcess(proc, null, "SIGTERM");
		const result = await runPromise;
		assert.equal(result?.exitCode, 1);
		assert.equal(result?.cancelled, true);

		await flushMicrotasks();
		assert.equal(channelShow.called, false);
	});

	it("does not auto-show output if a cancelled child process exits with a non-zero exit code", async () => {
		const { closeProcess, spawn } = createManualPubStub();
		const channel = privateApi.getOutputChannel("dart (package:hello_world)");
		const channelShow = sb.spy(channel, "show");

		const { operationProgress, tokenSource } = createOperationProgress();
		const runPromise = privateApi.packageCommands.upgradePackagesForUri(helloWorldFolder, operationProgress);

		await waitForResult(() => spawn.processes.length === 1);
		const proc = spawn.processes[0];
		const killSpy = sb.spy(proc, "kill");

		tokenSource.cancel();
		assert.equal(killSpy.calledOnce, true);

		closeProcess(proc, 1);
		const result = await runPromise;
		assert.equal(result?.exitCode, 1);
		assert.equal(result?.cancelled, true);

		await flushMicrotasks();
		assert.equal(channelShow.called, false);

		// Verify runningCommands was cleaned up by starting another run cleanly.
		const next = createOperationProgress();
		const nextRunPromise = privateApi.packageCommands.upgradePackagesForUri(helloWorldFolder, next.operationProgress);
		await waitForResult(() => spawn.processes.length === 2);
		assert.equal(next.progressReport.calledWith({ message: "terminating previous command..." }), false);
		closeProcess(spawn.processes[1], 0);
		const nextResult = await nextRunPromise;
		assert.equal(nextResult?.exitCode, 0);
		assert.equal(nextResult?.cancelled, undefined);
	});

	it("returns undefined immediately without spawning when given an already-cancelled token", async () => {
		const { spawn } = createManualPubStub();
		const { operationProgress, tokenSource } = createOperationProgress();
		tokenSource.cancel();

		const result = await privateApi.packageCommands.upgradePackagesForUri(helloWorldFolder, operationProgress);

		assert.equal(result, undefined);
		assert.equal(spawn.calls.length, 0);
	});

	it("terminates the previous child process when re-running the same command in the same folder", async () => {
		const { closeProcess, spawn } = createManualPubStub();
		const channel = privateApi.getOutputChannel("dart (package:hello_world)");
		const channelShow = sb.spy(channel, "show");

		const first = createOperationProgress();
		const run1 = privateApi.packageCommands.upgradePackagesForUri(helloWorldFolder, first.operationProgress);

		await waitForResult(() => spawn.processes.length === 1);
		const proc1 = spawn.processes[0];
		const kill1 = sb.spy(proc1, "kill");

		const second = createOperationProgress();
		const run2 = privateApi.packageCommands.upgradePackagesForUri(helloWorldFolder, second.operationProgress);

		await waitForResult(() => kill1.calledOnce);
		assert.equal(second.progressReport.calledWith({ message: "terminating previous command..." }), true);
		assert.equal(spawn.processes.length, 1);

		closeProcess(proc1, null, "SIGTERM");
		const result1 = await run1;
		assert.equal(result1?.exitCode, 1);
		assert.equal(result1?.cancelled, true);

		await waitForResult(() => spawn.processes.length === 2);
		assert.equal(channelShow.called, false);
		assert.equal(second.progressReport.calledWith({ message: "package:hello_world..." }), true);

		closeProcess(spawn.processes[1], 0);
		const result2 = await run2;
		assert.equal(result2?.exitCode, 0);
		assert.equal(result2?.cancelled, undefined);
	});

	it("deduplicates unstarted queued runs and unblocks when a queued run is cancelled before parent closes", async () => {
		const { closeProcess, spawn } = createManualPubStub();

		const first = createOperationProgress();
		const run1 = privateApi.packageCommands.upgradePackagesForUri(helloWorldFolder, first.operationProgress);
		await waitForResult(() => spawn.processes.length === 1);
		const proc1 = spawn.processes[0];
		const kill1 = sb.spy(proc1, "kill");

		const second = createOperationProgress();
		const run2 = privateApi.packageCommands.upgradePackagesForUri(helloWorldFolder, second.operationProgress);
		await waitForResult(() => kill1.calledOnce);

		// A third run while an unstarted, uncancelled follow-up is queued should bail immediately.
		const third = createOperationProgress();
		const result3 = await privateApi.packageCommands.upgradePackagesForUri(helloWorldFolder, third.operationProgress);
		assert.equal(result3, undefined);
		assert.equal(spawn.processes.length, 1);

		// Cancelling the queued follow-up allows a fourth run to queue behind it while parent is still open.
		second.tokenSource.cancel();
		const fourth = createOperationProgress();
		const run4 = privateApi.packageCommands.upgradePackagesForUri(helloWorldFolder, fourth.operationProgress);
		await waitForResult(() => fourth.progressReport.calledWith({ message: "terminating previous command..." }));

		closeProcess(proc1, null, "SIGTERM");
		assert.equal((await run1)?.exitCode, 1);
		assert.equal(await run2, undefined);

		await waitForResult(() => spawn.processes.length === 2);
		closeProcess(spawn.processes[1], 0);
		assert.equal((await run4)?.exitCode, 0);
	});

	it("allows new runs after a queued follow-up is cancelled and the parent finishes", async () => {
		const { closeProcess, spawn } = createManualPubStub();

		const first = createOperationProgress();
		const run1 = privateApi.packageCommands.upgradePackagesForUri(helloWorldFolder, first.operationProgress);
		await waitForResult(() => spawn.processes.length === 1);
		const proc1 = spawn.processes[0];
		const kill1 = sb.spy(proc1, "kill");

		const second = createOperationProgress();
		const run2 = privateApi.packageCommands.upgradePackagesForUri(helloWorldFolder, second.operationProgress);
		await waitForResult(() => kill1.calledOnce);

		second.tokenSource.cancel();
		closeProcess(proc1, null, "SIGTERM");

		assert.equal((await run1)?.exitCode, 1);
		assert.equal(await run2, undefined);
		assert.equal(spawn.processes.length, 1);

		const next = createOperationProgress();
		const runNext = privateApi.packageCommands.upgradePackagesForUri(helloWorldFolder, next.operationProgress);
		await waitForResult(() => spawn.processes.length === 2);
		assert.equal(next.progressReport.calledWith({ message: "terminating previous command..." }), false);
		closeProcess(spawn.processes[1], 0);
		assert.equal((await runNext)?.exitCode, 0);
	});

	it("does not terminate or report terminating when re-running after normal completion", async () => {
		const { closeProcess, spawn } = createManualPubStub();

		const first = createOperationProgress();
		const run1 = privateApi.packageCommands.upgradePackagesForUri(helloWorldFolder, first.operationProgress);
		await waitForResult(() => spawn.processes.length === 1);
		const proc1 = spawn.processes[0];
		const kill1 = sb.spy(proc1, "kill");
		closeProcess(proc1, 0);
		assert.equal((await run1)?.exitCode, 0);

		const second = createOperationProgress();
		const run2 = privateApi.packageCommands.upgradePackagesForUri(helloWorldFolder, second.operationProgress);
		await waitForResult(() => spawn.processes.length === 2);
		closeProcess(spawn.processes[1], 0);
		assert.equal((await run2)?.exitCode, 0);

		assert.equal(kill1.called, false);
		assert.equal(second.progressReport.calledWith({ message: "terminating previous command..." }), false);
	});

	it("shows output channel when a non-cancelled command fails", async () => {
		const { closeProcess, spawn } = createManualPubStub();
		const channel = privateApi.getOutputChannel("dart (package:hello_world)");
		const channelShow = sb.spy(channel, "show");

		const { operationProgress } = createOperationProgress();
		const runPromise = privateApi.packageCommands.upgradePackagesForUri(helloWorldFolder, operationProgress);
		await waitForResult(() => spawn.processes.length === 1);

		closeProcess(spawn.processes[0], 1);
		const result = await runPromise;
		assert.equal(result?.exitCode, 1);
		assert.equal(result?.cancelled, undefined);

		await waitForResult(() => channelShow.calledOnceWithExactly(true));
	});

	it("resolves cleanly on async spawn error and cleans up running state", async () => {
		const { closeProcess, errorProcess, spawn } = createManualPubStub();
		const channel = privateApi.getOutputChannel("dart (package:hello_world)");
		const channelShow = sb.spy(channel, "show");

		const first = createOperationProgress();
		const run1 = privateApi.packageCommands.upgradePackagesForUri(helloWorldFolder, first.operationProgress);
		await waitForResult(() => spawn.processes.length === 1);
		const proc1 = spawn.processes[0];
		const kill1 = sb.spy(proc1, "kill");

		errorProcess(proc1, new Error("spawn dart ENOENT"));
		const result1 = await run1;
		assert.equal(result1?.exitCode, 1);
		await waitForResult(() => channelShow.calledOnceWithExactly(true));

		const second = createOperationProgress();
		const run2 = privateApi.packageCommands.upgradePackagesForUri(helloWorldFolder, second.operationProgress);
		await waitForResult(() => spawn.processes.length === 2);
		assert.equal(kill1.called, false);
		assert.equal(second.progressReport.calledWith({ message: "terminating previous command..." }), false);

		closeProcess(spawn.processes[1], 0);
		assert.equal((await run2)?.exitCode, 0);
	});

	it("waits for close instead of settling on exit before starting a queued replacement", async () => {
		const { closeProcess, spawn } = createManualPubStub();

		const first = createOperationProgress();
		const run1 = privateApi.packageCommands.upgradePackagesForUri(helloWorldFolder, first.operationProgress);
		let run1Completed = false;
		void run1.then(() => run1Completed = true);

		await waitForResult(() => spawn.processes.length === 1);
		const proc1 = spawn.processes[0];
		const kill1 = sb.spy(proc1, "kill");

		const second = createOperationProgress();
		const run2 = privateApi.packageCommands.upgradePackagesForUri(helloWorldFolder, second.operationProgress);
		await waitForResult(() => kill1.calledOnce);

		// Simulate a Windows shell wrapper exiting while its child process still holds stdio open.
		const clock = sb.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		defer("Restore fake timers", () => clock.restore());
		proc1.exitCode = 1;
		proc1.signalCode = "SIGTERM";
		proc1.emit("exit", null, "SIGTERM");
		await clock.tickAsync(500);

		assert.equal(run1Completed, false);
		assert.equal(spawn.processes.length, 1);

		clock.restore();
		closeProcess(proc1, null, "SIGTERM");
		const result1 = await run1;
		assert.equal(result1?.exitCode, 1);
		assert.equal(result1?.cancelled, true);

		await waitForResult(() => spawn.processes.length === 2);
		closeProcess(spawn.processes[1], 0);
		const result2 = await run2;
		assert.equal(result2?.exitCode, 0);
		assert.equal(result2?.cancelled, undefined);
	});

	it("cancels process through default withProgress cancellation token", async () => {
		const { closeProcess, spawn } = createManualPubStub();
		const tokenSource = new vs.CancellationTokenSource();
		defer("Dispose cancellation token source", () => tokenSource.dispose());

		const withProgress = sb.stub(vs.window, "withProgress").callsFake(
			(_options, task) => task({ report: sb.spy() }, tokenSource.token),
		);

		const runPromise = privateApi.packageCommands.upgradePackagesForUri(helloWorldFolder);

		await waitForResult(() => spawn.processes.length === 1);
		assert.equal(withProgress.calledOnce, true);

		const proc = spawn.processes[0];
		const killSpy = sb.spy(proc, "kill");
		tokenSource.cancel();
		assert.equal(killSpy.calledOnce, true);

		closeProcess(proc, null, "SIGTERM");
		const result = await runPromise;
		assert.equal(result?.exitCode, 1);
	});

	it("terminates an unparented child process when cancelled synchronously during spawn", async () => {
		const { operationProgress, tokenSource } = createOperationProgress();
		const channel = privateApi.getOutputChannel("dart (package:hello_world)");
		const channelShow = sb.spy(channel, "show");

		ChildProcessSpawnStub.dartPub(() => {
			tokenSource.cancel();
			return { stdout: "should not complete" };
		});

		const result = await privateApi.packageCommands.upgradePackagesForUri(helloWorldFolder, operationProgress);

		// FakeProcess emits SIGTERM with exitCode 1 and no stdout only when proc.kill() was called.
		assert.equal(result?.exitCode, 1);
		assert.equal(result?.stdout, "");
		await flushMicrotasks();
		assert.equal(channelShow.called, false);
	});

	it("does not append dividers or show the output channel when withProgress starts already cancelled", async () => {
		const { spawn } = createManualPubStub();
		const channel = privateApi.getOutputChannel("dart (package:hello_world)");
		const channelAppendLine = sb.spy(channel, "appendLine");
		const channelShow = sb.spy(channel, "show");

		const tokenSource = new vs.CancellationTokenSource();
		defer("Dispose cancellation token source", () => tokenSource.dispose());
		tokenSource.cancel();

		sb.stub(vs.window, "withProgress").callsFake(
			(_options, task) => task({ report: sb.spy() }, tokenSource.token),
		);

		const result = await privateApi.packageCommands.upgradePackagesForUri(helloWorldFolder);

		assert.equal(result, undefined);
		assert.equal(spawn.calls.length, 0);
		assert.equal(channelAppendLine.called, false);
		assert.equal(channelShow.called, false);
	});

	it("cleans up running state and unblocks queued runs when spawn throws synchronously", async () => {
		const tokenSource = new vs.CancellationTokenSource();
		defer("Dispose cancellation token source", () => tokenSource.dispose());
		sb.stub(vs.window, "withProgress").callsFake(
			(_options, task) => task({ report: sb.spy() }, tokenSource.token),
		);

		let queuedRunPromise: Promise<PublicRunResult | undefined> | undefined;
		let callCount = 0;
		const spawn = ChildProcessSpawnStub.dartPub(() => {
			callCount++;
			if (callCount === 1) {
				// Re-entrantly queue a second run while the first is still inside spawn(),
				// then throw synchronously so the follow-up must unblock via parent rejection.
				queuedRunPromise = extApi.sdk.runPub(fsPath(helloWorldFolder), ["upgrade"]);
				return { syncError: new Error("sync spawn failed") };
			}
			return { manual: true };
		});
		defer("Close any remaining faked pub processes", () => {
			for (const proc of spawn.processes) {
				if (proc.exitCode === null && proc.signalCode === null)
					proc.emit("close", 1, null);
			}
		});

		await assert.rejects(
			extApi.sdk.runPub(fsPath(helloWorldFolder), ["upgrade"]),
			/sync spawn failed/,
		);
		assert.ok(queuedRunPromise);

		await waitForResult(() => spawn.processes.length === 1);
		spawn.processes[0].exitCode = 0;
		spawn.processes[0].emit("close", 0, null);
		assert.equal((await queuedRunPromise)?.exitCode, 0);

		// Verify runningCommands is clean after both the rejected parent and completed follow-up.
		const afterPromise = extApi.sdk.runPub(fsPath(helloWorldFolder), ["upgrade"]);
		await waitForResult(() => spawn.processes.length === 2);
		spawn.processes[1].exitCode = 0;
		spawn.processes[1].emit("close", 0, null);
		assert.equal((await afterPromise)?.exitCode, 0);
	});
});
