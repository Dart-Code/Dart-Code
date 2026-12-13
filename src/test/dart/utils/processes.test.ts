import { strict as assert } from "assert";
import { EventEmitter } from "events";
import * as fs from "fs";
import * as path from "path";
import { PassThrough } from "stream";
import { dartVMPath, flutterPath, isWin } from "../../../shared/constants";
import { EventEmitter as SharedEventEmitter } from "../../../shared/events";
import { CancellationToken, SpawnedProcess } from "../../../shared/interfaces";
import { nullLogger } from "../../../shared/logging";
import { runProcess, safeKill, safeSpawn } from "../../../shared/processes";
import { mkDirRecursive } from "../../../shared/utils/fs";
import { customScriptExt, defer, fixPath, getRandomTempFolder, sb } from "../../helpers";
import { ChildProcessSpawnStub } from "../../mocks/child_process_spawn_stub";

const tempFolder = getRandomTempFolder();

describe("safeSpawn", () => {
	testExecution("abc");
	testExecution("a b c");
	testExecution("a(b)c");
	testExecution("a 'b' c");
	testExecution("a !$%()_+ -= []{} @~;'# ,. c");
});

function testExecution(filename: string) {
	it(`can run shell scripts with names like ${filename}`, async () => {
		mkDirRecursive(path.join(tempFolder, filename));
		const fullPath = path.join(tempFolder, filename, `${filename}.${customScriptExt}`);
		const contents = isWin
			? `
				@ECHO OFF
				SET _string=%~1
				ECHO %_string%
				`
			: `#!/usr/bin/env bash
				echo $1
				`;
		fs.writeFileSync(fullPath, contents);
		fs.chmodSync(fullPath, "775");

		// Also include the filename as arguments so we can ensure that it comes through correctly as a single argument
		// (since we only print the first argument).
		const procResult = await runProcess(nullLogger, fullPath, [filename], undefined, undefined, safeSpawn, undefined);
		const procResultJson = JSON.stringify(procResult);
		assert.equal(procResult.exitCode, 0, `Wrong exit code ${procResultJson}`);

		const outputLines = procResult.stdout.trim().split("\n").map((line) => line.trim());
		const lastLine = outputLines[outputLines.length - 1];
		assert.equal(lastLine, filename, `Output did not have expected output (${procResultJson})`);
	});
}

describe("runProcess", () => {
	it("collects stdout and stderr emitted after exit before close", async () => {
		const fakeProc = Object.assign(new EventEmitter(), {
			kill: () => true,
			pid: 9999,
			stderr: new PassThrough(),
			stdin: new PassThrough(),
			stdout: new PassThrough(),
		}) as unknown as SpawnedProcess;

		const resultPromise = runProcess(nullLogger, "dart", ["--version"], undefined, undefined, () => {
			setImmediate(() => {
				fakeProc.stdout.emit("data", Buffer.from("first "));
				fakeProc.emit("exit", 0, null);
				setImmediate(() => {
					fakeProc.stdout.emit("data", Buffer.from("second"));
					fakeProc.stderr.emit("data", Buffer.from("warn"));
					fakeProc.emit("close", 0, null);
				});
			});
			return fakeProc;
		});

		const result = await resultPromise;
		assert.equal(result.exitCode, 0);
		assert.equal(result.stdout, "first second");
		assert.equal(result.stderr, "warn");
	});

	it("does not block when a background child inherits stdio pipes", async () => {
		const script = [
			"const cp = require('child_process');",
			"const fs = require('fs');",
			"const child = cp.spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'inherit' });",
			"fs.writeSync(1, `${child.pid}\\n/opt/dart-sdk\\n`);",
			"process.exit(0);",
		].join(" ");

		const start = Date.now();
		const result = await runProcess(
			nullLogger,
			process.execPath,
			["-e", script],
			undefined,
			{ ELECTRON_RUN_AS_NODE: "1" },
			safeSpawn,
		);
		const elapsedMs = Date.now() - start;

		const lines = result.stdout.trim().split(/\r?\n/);
		const bgPid = Number(lines[0]);
		if (Number.isFinite(bgPid) && bgPid > 0)
			defer("Kill background child", () => { try { process.kill(bgPid); } catch { } });

		assert.equal(result.exitCode, 0);
		assert.equal(lines[1], "/opt/dart-sdk");
		assert.ok(elapsedMs < 5000, `Expected runProcess not to wait for inherited stdio pipes, took ${elapsedMs}ms`);
	});

	it("rejects when process emits an error", async () => {
		const fakeProc = Object.assign(new EventEmitter(), {
			kill: () => true,
			pid: 9999,
			stderr: new PassThrough(),
			stdin: new PassThrough(),
			stdout: new PassThrough(),
		}) as unknown as SpawnedProcess;

		const resultPromise = runProcess(nullLogger, "missing", [], undefined, undefined, () => {
			setImmediate(() => fakeProc.emit("error", new Error("spawn missing ENOENT")));
			return fakeProc;
		});

		await assert.rejects(resultPromise, /ENOENT/);
	});

	it("does not call proc.kill on cancellation when process has no PID", async () => {
		const killSpy = sb.spy(() => false);
		const fakeProc = Object.assign(new EventEmitter(), {
			kill: killSpy,
			pid: undefined,
			stderr: new PassThrough(),
			stdin: new PassThrough(),
			stdout: new PassThrough(),
		}) as unknown as SpawnedProcess;

		const cancelEmitter = new SharedEventEmitter<void>();
		const cancellationToken: CancellationToken = {
			isCancellationRequested: false,
			onCancellationRequested: cancelEmitter.event,
		};

		const resultPromise = runProcess(
			nullLogger,
			"missing",
			[],
			undefined,
			undefined,
			() => fakeProc,
			cancellationToken,
		);

		cancellationToken.isCancellationRequested = true;
		cancelEmitter.fire();
		assert.equal(killSpy.called, false);

		fakeProc.emit("error", new Error("spawn missing ENOENT"));
		await assert.rejects(resultPromise, /ENOENT/);
	});
});

describe("safeKill", () => {
	it("returns false and does not call kill when process or PID is missing or non-positive", () => {
		assert.equal(safeKill(undefined), false);

		for (const pid of [undefined, 0, -1]) {
			const kill = sb.spy(() => true);
			assert.equal(safeKill({ pid, kill }), false);
			assert.equal(kill.called, false);
		}
	});

	it("calls proc.kill() without arguments when signal is omitted and PID is positive", () => {
		const kill = sb.spy(() => true);
		assert.equal(safeKill({ pid: 1234, kill }), true);
		assert.equal(kill.calledOnceWithExactly(), true);
	});

	it("forwards signal to proc.kill() when PID is positive", () => {
		const kill = sb.spy((_signal?: NodeJS.Signals | number) => false);
		assert.equal(safeKill({ pid: 1234, kill }, "SIGKILL"), false);
		assert.equal(kill.calledOnceWithExactly("SIGKILL"), true);
	});
});

describe("ChildProcessSpawnStub", () => {
	const dartBin = path.join(fixPath("/fake/dart-sdk"), dartVMPath);
	const flutterBin = path.join(fixPath("/fake/flutter-sdk"), flutterPath);

	it("composes multiple active stubs in the same test", async () => {
		const configStub = ChildProcessSpawnStub.flutterConfig({ stdout: "{}" });
		const openStub = ChildProcessSpawnStub.open({ stdout: "opened" });

		const configResult = await runProcess(nullLogger, flutterBin, ["config", "--machine"], undefined, undefined, safeSpawn);
		const openResult = await runProcess(nullLogger, "open", ["-a", "Xcode"], undefined, undefined, safeSpawn);

		assert.equal(configResult.stdout, "{}");
		assert.equal(openResult.stdout, "opened");
		configStub.assertCalls([{ cwd: undefined, bin: flutterBin, args: ["config", "--machine"] }]);
		openStub.assertCalls([{ cwd: undefined, bin: "open", args: ["-a", "Xcode"] }]);
	});

	it("prefers later-registered stubs when multiple stubs match the same spawn", async () => {
		const first = ChildProcessSpawnStub.flutterConfig({ stdout: "{}" });
		const override = ChildProcessSpawnStub.flutterConfig({ exitCode: 1, stderr: "override" });

		const result = await runProcess(nullLogger, flutterBin, ["config", "--machine"], undefined, undefined, safeSpawn);

		assert.equal(result.exitCode, 1);
		assert.equal(result.stderr, "override");
		first.assertCalls([]);
		override.assertCalls([{ cwd: undefined, bin: flutterBin, args: ["config", "--machine"] }]);
	});

	it("resets active handlers when sb.restore() restores child_process.spawn", async () => {
		const stale = ChildProcessSpawnStub.dartPub({ stdout: "stale" });
		sb.restore();

		const fresh = ChildProcessSpawnStub.flutterConfig({ stdout: JSON.stringify({ fresh: true }) });
		const result = await runProcess(nullLogger, flutterBin, ["config", "--machine"], undefined, undefined, safeSpawn);

		assert.equal(result.exitCode, 0);
		assert.equal(result.stdout, JSON.stringify({ fresh: true }));
		await assert.rejects(
			runProcess(nullLogger, dartBin, ["pub", "--version"], undefined, undefined, safeSpawn),
			/ENOENT/,
		);
		stale.assertCalls([]);
		fresh.assertCalls([{ cwd: undefined, bin: flutterBin, args: ["config", "--machine"] }]);
	});
});
