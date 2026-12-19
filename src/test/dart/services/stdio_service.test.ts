import { strict as assert } from "assert";
import { EventEmitter } from "events";
import * as os from "os";
import * as path from "path";
import { PassThrough } from "stream";
import { SpawnedProcess } from "../../../shared/interfaces";
import { defer, logger, sb } from "../../helpers";
import { FakeProcessStdIOService } from "../../mocks/fake_stdio_service";

function createFakeSpawnedProcess(options?: { pid?: number; killed?: boolean }): SpawnedProcess {
	let killed = options?.killed ?? false;
	return Object.assign(new EventEmitter(), {
		pid: options && "pid" in options ? options.pid : 9999,
		exitCode: null,
		signalCode: null,
		get killed() { return killed; },
		stdin: new PassThrough(),
		stdout: new PassThrough(),
		stderr: new PassThrough(),
		kill: () => {
			killed = true;
			return true;
		},
	}) as unknown as SpawnedProcess;
}

describe("stdio_service", () => {

	let service: FakeProcessStdIOService<unknown>;
	beforeEach(() => service = new FakeProcessStdIOService<unknown>(true));

	const event1 = { event: "daemon.connected", params: { version: "0.5.3", pid: 4953 } };
	const event2 = { event: "daemon.connected2", params: { version: "0.5.3", pid: 4953 } };

	["\n", "\r\n", "\r"].forEach((terminator) => {
		function sendMessages(...messages: unknown[]) {
			sendRaw(...messages.map((m) => `${JSON.stringify(m)}${terminator}`));
		}

		function sendRaw(...messages: string[]) {
			const packet = messages.join("");
			service.sendStdOut(`${packet}`);
		}

		it(`handles simple JSON notifications terminated with ${JSON.stringify(terminator)}`, () => {
			sendMessages(event1);

			assert.deepStrictEqual(service.notifications, [event1]);
		});

		it(`handles batches of multiple JSON notifications separated with ${JSON.stringify(terminator)}`, () => {
			sendMessages(event1, event2);

			assert.deepStrictEqual(service.notifications, [event1, event2]);
		});

		it(`handles messages split across multiple packets terminated with ${JSON.stringify(terminator)}`, () => {
			const eventJson = JSON.stringify(event1);
			sendRaw(eventJson.substring(0, 5));
			sendRaw(eventJson.substring(5));
			sendRaw(terminator);

			assert.deepStrictEqual(service.notifications, [event1]);
		});

		it(`processes unhandled messages terminated with ${JSON.stringify(terminator)}`, () => {
			sendRaw(`this is a string${terminator}this is a string${terminator}`);

			assert.deepStrictEqual(service.unhandledMessages, [`this is a string\n`, `this is a string\n`]);
		});
	});

	it("rejects active requests and closes stdin when stdin emits EPIPE while running", async () => {
		const proc = createFakeSpawnedProcess();
		service.attachFakeProcess(proc);

		const inFlight = service.callSendRequest("test.inFlight");
		proc.stdin.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));

		await assert.rejects(inFlight, /Process stdin errored: Error: write EPIPE/);
		assert.equal(proc.stdin.writable, false);

		// Subsequent requests see closed stdin immediately.
		await assert.rejects(
			() => service.callSendRequest("test.afterEpipe"),
			/Tried to call "test\.afterEpipe" but process has already exited/,
		);

		assert.doesNotThrow(() => {
			proc.stdout.emit("error", Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }));
			proc.stderr.emit("error", Object.assign(new Error("stream destroyed"), { code: "ERR_STREAM_DESTROYED" }));
		});
	});

	it("rejects active requests when process closes unexpectedly", async () => {
		const proc = createFakeSpawnedProcess();
		service.attachFakeProcess(proc);

		const inFlight = service.callSendRequest("test.inFlight");
		proc.emit("exit", 1, null);
		proc.emit("close", 1, null);

		await assert.rejects(inFlight, /^Error: Process closed unexpectedly \(1, null\)$/);
	});

	it("rejects sendRequest if stdin.write throws synchronously", async () => {
		const proc = createFakeSpawnedProcess();
		sb.stub(proc.stdin, "write").throws(new Error("sync write failure"));
		service.attachFakeProcess(proc);

		await assert.rejects(
			() => service.callSendRequest("test.syncThrow"),
			/sync write failure/,
		);
	});

	it("allows buffered responses to resolve during dispose and cancels remaining requests on close", async () => {
		const proc = createFakeSpawnedProcess();
		const writeSpy = sb.spy(proc.stdin, "write");
		service.attachFakeProcess(proc);

		const bufferedReq = service.callSendRequest<undefined, string>("test.buffered");
		let unrespondedResolved = false;
		let unrespondedRejected = false;
		void service.callSendRequest("test.unresponded").then(
			() => { unrespondedResolved = true; },
			() => { unrespondedRejected = true; },
		);
		assert.equal(writeSpy.callCount, 2);

		await service.dispose();

		// A response already buffered in stdout before "close" still resolves its caller.
		await service.handleMessage(`${JSON.stringify({ id: "1", result: "ok" })}\n`);
		assert.equal(await bufferedReq, "ok");

		// Once stdio closes, any remaining requests are cancelled without rejecting.
		proc.emit("close", 0, "SIGTERM");
		await service.handleMessage(`${JSON.stringify({ id: "2", result: "too-late" })}\n`);
		assert.equal(unrespondedResolved, false);
		assert.equal(unrespondedRejected, false);

		// Post-dispose sendRequest rejects without calling notifyRequestAfterExit or writing to stdin.
		await assert.rejects(
			() => service.callSendRequest("test.afterDispose"),
			/Tried to call "test\.afterDispose" after service was disposed/,
		);
		assert.equal(service.notifyRequestAfterExitCount, 0);

		service.callSendMessage(`{"id":"3"}\r\n`);
		assert.equal(writeSpy.callCount, 2);

		// createProcess after dispose does not spawn a new process.
		service.callCreateProcess("nonexistent-binary");
		assert.equal(service.process, undefined);
	});

	it("guards sendRequest and sendMessage when stdin is ended or destroyed before exit fires", async () => {
		const proc = createFakeSpawnedProcess();
		service.attachFakeProcess(proc);
		proc.stdin.end();
		const writeSpy = sb.spy(proc.stdin, "write");

		await assert.rejects(
			() => service.callSendRequest("test.afterStdinEnded"),
			/Tried to call "test\.afterStdinEnded" but process has already exited/,
		);
		assert.equal(service.notifyRequestAfterExitCount, 1);

		service.callSendMessage(`{"id":"2"}\r\n`);
		assert.equal(writeSpy.notCalled, true);

		const proc2 = createFakeSpawnedProcess();
		const service2 = new FakeProcessStdIOService<unknown>(true);
		service2.attachFakeProcess(proc2);
		proc2.stdin.destroy();
		const writeSpy2 = sb.spy(proc2.stdin, "write");

		await assert.rejects(
			() => service2.callSendRequest("test.afterStdinDestroyed"),
			/Tried to call "test\.afterStdinDestroyed" but process has already exited/,
		);
		assert.equal(service2.notifyRequestAfterExitCount, 1);

		service2.callSendMessage(`{"id":"2"}\r\n`);
		assert.equal(writeSpy2.notCalled, true);
	});

	it("skips proc.kill() on dispose when process has no valid PID", async () => {
		for (const pid of [undefined, 0, -1]) {
			const proc = createFakeSpawnedProcess({ pid });
			const killSpy = sb.spy(proc, "kill");
			const invalidService = new FakeProcessStdIOService<unknown>(true);
			invalidService.attachFakeProcess(proc);

			await invalidService.dispose();

			assert.equal(killSpy.called, false, `Expected kill() not to be called for pid ${pid}`);
		}

		const validProc = createFakeSpawnedProcess({ pid: 1234 });
		const validKillSpy = sb.spy(validProc, "kill");
		const validService = new FakeProcessStdIOService<unknown>(true);
		validService.attachFakeProcess(validProc);

		await validService.dispose();

		assert.equal(validKillSpy.calledOnce, true);
	});

	it("skips proc.kill() on dispose when process is missing, already exited, or already killed", async () => {
		const infoSpy = sb.spy(logger, "info");

		await service.dispose();
		assert.equal(infoSpy.calledWithExactly("Process undefined skipped terminating because there is no process"), true);

		infoSpy.resetHistory();
		const exitedProc = createFakeSpawnedProcess({ pid: 1234 });
		const exitedKillSpy = sb.spy(exitedProc, "kill");
		const exitedService = new FakeProcessStdIOService<unknown>(true);
		exitedService.attachFakeProcess(exitedProc);
		exitedProc.emit("exit", 0, null);
		await exitedService.dispose();
		assert.equal(exitedKillSpy.called, false);
		assert.equal(infoSpy.calledWithExactly("Process undefined skipped terminating because it had already exited"), true);

		infoSpy.resetHistory();
		const killedProc = createFakeSpawnedProcess({ pid: 1234, killed: true });
		const killedKillSpy = sb.spy(killedProc, "kill");
		const killedService = new FakeProcessStdIOService<unknown>(true);
		killedService.attachFakeProcess(killedProc);
		await killedService.dispose();
		assert.equal(killedKillSpy.called, false);
		assert.equal(infoSpy.calledWithExactly("Process undefined skipped terminating because it was already killed"), true);
	});

	it("flushes trailing stdout without newline on close and logs process errors at error level", () => {
		const proc = createFakeSpawnedProcess();
		const errorSpy = sb.spy(logger, "error");
		service.attachFakeProcess(proc);

		proc.stdout.emit("data", Buffer.from("trailing stdout without newline"));
		assert.deepStrictEqual(service.unhandledMessages, []);

		proc.emit("close", 1, null);
		assert.deepStrictEqual(service.unhandledMessages, ["trailing stdout without newline\n"]);

		const err = new Error("spawn ENOENT");
		proc.emit("error", err);
		assert.equal(errorSpy.calledWithExactly(`Process errored! ${String(err)}`), true);
	});

	it("triggers handleExit and settles processExit on async spawn error followed by close without exit", async () => {
		const proc = createFakeSpawnedProcess({ pid: undefined });
		const killSpy = sb.spy(proc, "kill");
		service.attachFakeProcess(proc);

		const inFlight = service.callSendRequest("test.inFlight");
		proc.emit("error", Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" }));
		proc.emit("close", -2, null);

		await assert.rejects(inFlight, /^Error: Process closed unexpectedly \(-2, null\)$/);
		assert.deepStrictEqual(await service.processExit, { code: -2, signal: null });
		assert.equal(service.hasProcessExited, true);
		assert.deepStrictEqual(service.exitEvents, [{ code: -2, signal: null }]);

		await assert.rejects(
			() => service.callSendRequest("test.afterAsyncError"),
			/Tried to call "test\.afterAsyncError" but process has already exited/,
		);
		assert.equal(service.notifyRequestAfterExitCount, 1);

		await service.dispose();
		assert.equal(killSpy.called, false);
	});

	it("invokes handleExit only once when exit is followed by close", async () => {
		const proc = createFakeSpawnedProcess();
		service.attachFakeProcess(proc);

		proc.emit("exit", 0, null);
		proc.emit("close", 0, null);

		assert.deepStrictEqual(await service.processExit, { code: 0, signal: null });
		assert.deepStrictEqual(service.exitEvents, [{ code: 0, signal: null }]);
	});

	it("triggers handleExit when real child_process.spawn fails asynchronously with ENOENT", async () => {
		const missingBinary = path.join(os.tmpdir(), `dart-code-nonexistent-${process.pid}-${Date.now()}`);
		service.callCreateProcess(missingBinary);
		defer("dispose service", () => service.dispose());

		assert.equal(service.process?.pid, undefined);

		const exit = await service.processExit;
		assert.equal(service.hasProcessExited, true);
		assert.equal(service.exitEvents.length, 1);
		assert.equal(typeof exit.code, "number");
		assert.notEqual(exit.code, 0);
		assert.equal(exit.signal, null);
	});

	it("logs unexpected signal terminations at error level and clean exits at info level", () => {
		const errorSpy = sb.spy(logger, "error");
		const infoSpy = sb.spy(logger, "info");

		const signalProc = createFakeSpawnedProcess();
		service.attachFakeProcess(signalProc);
		signalProc.emit("exit", null, "SIGKILL");
		assert.equal(errorSpy.calledWithExactly("Process undefined terminated! null, SIGKILL"), true);

		errorSpy.resetHistory();
		infoSpy.resetHistory();

		const cleanService = new FakeProcessStdIOService<unknown>(true);
		const cleanProc = createFakeSpawnedProcess();
		cleanService.attachFakeProcess(cleanProc);
		cleanProc.emit("exit", 0, null);
		assert.equal(errorSpy.notCalled, true);
		assert.equal(infoSpy.calledWithExactly("Process undefined terminated! 0, null"), true);
	});

	it("logs signal and non-zero exits at info level after dispose", async () => {
		const errorSpy = sb.spy(logger, "error");
		const infoSpy = sb.spy(logger, "info");
		for (const [code, signal] of [[null, "SIGTERM"], [1, null]] as const) {
			errorSpy.resetHistory();
			infoSpy.resetHistory();
			const proc = createFakeSpawnedProcess();
			const disposedService = new FakeProcessStdIOService<unknown>(true);
			disposedService.attachFakeProcess(proc);

			await disposedService.dispose();
			proc.emit("exit", code, signal);

			assert.equal(errorSpy.notCalled, true, `Expected no error log for exit (${code}, ${signal}) after dispose`);
			assert.equal(infoSpy.calledWithExactly(`Process undefined terminated! ${code}, ${signal}`), true);
		}
	});
});
