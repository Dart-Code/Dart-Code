import { strict as assert } from "assert";
import { EventEmitter } from "events";
import * as fs from "fs";
import * as path from "path";
import { PassThrough } from "stream";
import { dartVMPath, flutterPath, isWin } from "../../../shared/constants";
import { EventEmitter as SharedEventEmitter } from "../../../shared/events";
import { CancellationToken, SpawnedProcess } from "../../../shared/interfaces";
import { nullLogger } from "../../../shared/logging";
import { prepareSpawnCommand, quoteAndEscapeArg, quoteWindowsBatArg, runProcess, safeKill, safeSpawn } from "../../../shared/processes";
import { mkDirRecursive } from "../../../shared/utils/fs";
import { customScriptExt, defer, fixPath, getRandomTempFolder, sb, tryDelete } from "../../helpers";
import { ChildProcessSpawnStub } from "../../mocks/child_process_spawn_stub";

const tempFolder = getRandomTempFolder();

describe("safeSpawn", () => {
	testExecution("abc");
	testExecution("a b c");
	testExecution("a(b)c");
	testExecution("a 'b' c");
	testExecution("a !$%()_+ -= []{} @~;'# ,. c");

	it("forwards special characters, quotes, and paths cleanly through wrapper scripts", async () => {
		const scriptDir = getRandomTempFolder();
		defer("Delete forwarder script directory", () => tryDelete(scriptDir));
		const scriptPath = path.join(scriptDir, `forwarder.${customScriptExt}`);
		const contents = isWin
			? `@ECHO OFF\r\n@"${process.execPath}" -e "process.stdout.write(JSON.stringify(process.argv.slice(1)))" %*\r\n`
			: `#!/usr/bin/env bash\nexec "${process.execPath}" -e 'process.stdout.write(JSON.stringify(process.argv.slice(1)))' "$@"\n`;
		fs.writeFileSync(scriptPath, contents);
		fs.chmodSync(scriptPath, "775");

		const testArgs = [
			"abc",
			"a b c",
			"a \"b\" c",
			"a\" & echo extra",
			"a\" && echo extra",
			"a\" | echo extra",
			"a\" || echo extra",
			"a\"<in>out",
			"a\"^&echo extra",
			"a\\\" & echo extra",
			"C:\\path with spaces\\",
			"\\\\wsl.localhost\\Ubuntu-24.04\\home\\user\\",
			"%PATH%",
			"%OS%&echo extra",
			`"%OS%"`,
			`a\\"%OS%\\"`,
			"%%OS%%",
			"%OS%%PATH%",
			"--git-url=https://example.com/a%20b/c%20d?x=1&y=2",
			"--path=C:\\src\\my app\\",
			"a !$%()_+ -= []{} @~;'# ,. c",
			"a `b` c",
			"",
		];

		const procResult = await runProcess(
			nullLogger,
			scriptPath,
			testArgs,
			undefined,
			{ ELECTRON_RUN_AS_NODE: "1" },
			safeSpawn,
		);
		assert.equal(procResult.exitCode, 0, `Wrong exit code: ${JSON.stringify(procResult)}`);
		assert.deepStrictEqual(JSON.parse(procResult.stdout), testArgs);
	});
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

describe("quoteWindowsBatArg", () => {
	it("quotes basic strings, spaces, empty strings, and existing special-character filenames", () => {
		assert.equal(quoteWindowsBatArg("abc"), `"abc"`);
		assert.equal(quoteWindowsBatArg("a b c"), `"a b c"`);
		assert.equal(quoteWindowsBatArg(""), `""`);
		assert.equal(quoteWindowsBatArg("   "), `"   "`);
		assert.equal(quoteWindowsBatArg("\t"), `"\t"`);
		assert.equal(quoteWindowsBatArg("a !$%()_+ -= []{} @~;'# ,. c"), `"a !$%()_+ -= []{} @~;'# ,. c"`);
		assert.equal(quoteWindowsBatArg("a `b` c"), `"a \`b\` c"`);
	});

	it("keeps quotes and cmd.exe operators inside quoted argument boundaries", () => {
		assert.equal(quoteWindowsBatArg(`a"b`), `"a""b"`);
		assert.equal(quoteWindowsBatArg(`"`), `""""`);
		assert.equal(quoteWindowsBatArg(`""`), `""""""`);
		assert.equal(quoteWindowsBatArg(`a"&b`), `"a""&b"`);
		assert.equal(quoteWindowsBatArg(`a"&&b`), `"a""&&b"`);
		assert.equal(quoteWindowsBatArg(`a"|b`), `"a""|b"`);
		assert.equal(quoteWindowsBatArg(`a"||b`), `"a""||b"`);
		assert.equal(quoteWindowsBatArg(`a"<in`), `"a""<in"`);
		assert.equal(quoteWindowsBatArg(`a">out`), `"a"">out"`);
		assert.equal(quoteWindowsBatArg(`a"^&b`), `"a""^&b"`);
		assert.equal(quoteWindowsBatArg(`a") & b`), `"a"") & b"`);
		assert.equal(quoteWindowsBatArg(`"&b`), `"""&b"`);
		assert.equal(quoteWindowsBatArg(`&b"`), `"&b"""`);
		assert.equal(quoteWindowsBatArg("a < b > c | d & e ^ f"), `"a < b > c | d & e ^ f"`);
	});

	it("preserves trailing backslashes, backslashes before quotes, Windows paths, UNC paths, and WSL paths", () => {
		assert.equal(quoteWindowsBatArg("C:\\Program Files\\Dart\\"), `"C:\\Program Files\\Dart\\\\"`);
		assert.equal(quoteWindowsBatArg("C:\\foo\\\\"), `"C:\\foo\\\\\\\\"`);
		assert.equal(quoteWindowsBatArg(`a\\"b`), `"a\\\\""b"`);
		assert.equal(quoteWindowsBatArg(`a\\\\"b`), `"a\\\\\\\\""b"`);
		assert.equal(quoteWindowsBatArg(`a\\" & b`), `"a\\\\"" & b"`);
		assert.equal(quoteWindowsBatArg(`a"\\b`), `"a""\\b"`);
		assert.equal(quoteWindowsBatArg("C:\\dir\\file.dart"), `"C:\\dir\\file.dart"`);
		assert.equal(quoteWindowsBatArg("\\\\server\\share\\dir\\file.dart"), `"\\\\server\\share\\dir\\file.dart"`);
		assert.equal(quoteWindowsBatArg("\\\\wsl.localhost\\Ubuntu-24.04\\home\\user\\project\\"), `"\\\\wsl.localhost\\Ubuntu-24.04\\home\\user\\project\\\\"`);
		assert.equal(quoteWindowsBatArg("\\\\wsl$\\Ubuntu\\home\\user\\project"), `"\\\\wsl$\\Ubuntu\\home\\user\\project"`);
	});

	it("escapes paired percent sequences outside quotes while preserving single percents and URLs", () => {
		assert.equal(quoteWindowsBatArg("%PATH%"), `^%"PATH"^%`);
		assert.equal(quoteWindowsBatArg("%VAR%"), `^%"VAR"^%`);
		assert.equal(quoteWindowsBatArg("foo%PATH%bar"), `"foo"^%"PATH"^%"bar"`);
		assert.equal(quoteWindowsBatArg("%PATH%&echo b"), `^%"PATH"^%"&echo b"`);
		assert.equal(quoteWindowsBatArg("%PATH&echo b%"), `^%"PATH&echo b"^%`);
		assert.equal(quoteWindowsBatArg("a\\%PATH%"), `"a\\\\"^%"PATH"^%`);
		assert.equal(quoteWindowsBatArg(`"%OS%"`), `""""^%"OS"^%""""`);
		assert.equal(quoteWindowsBatArg(`a\\"%OS%\\"`), `"a\\\\"""^%"OS"^%"\\\\"""`);
		assert.equal(quoteWindowsBatArg("%%OS%%"), `^%^%"OS"^%^%`);
		assert.equal(quoteWindowsBatArg("%OS%%PATH%"), `^%"OS"^%^%"PATH"^%`);
		assert.equal(quoteWindowsBatArg("--git-url=https://example.com/a%20b/c%20d"), `"--git-url=https://example.com/a"^%"20b/c"^%"20d"`);
		assert.equal(quoteWindowsBatArg("100%"), `"100%"`);
		assert.equal(quoteWindowsBatArg("%%"), `"%%"`);
	});

	it("preserves legitimate URLs and flag arguments", () => {
		assert.equal(quoteWindowsBatArg("--git-url=https://github.com/Dart-Code/Dart-Code.git?a=1&b=2"), `"--git-url=https://github.com/Dart-Code/Dart-Code.git?a=1&b=2"`);
		assert.equal(quoteWindowsBatArg("--path=C:\\src\\my app\\"), `"--path=C:\\src\\my app\\\\"`);
	});

	it("rejects CR, LF, and NUL characters", () => {
		for (const badArg of ["foo\rbar", "foo\nbar", "foo\r\nbar", "foo\0bar"])
			assert.throws(() => quoteWindowsBatArg(badArg), /unsupported control characters/i);
	});
});

describe("quoteAndEscapeArg", () => {
	it("delegates to Windows .bat quoting on Windows and preserves legacy POSIX quoting elsewhere, including Array.prototype.map", () => {
		const inputs = [`a"b`, "a`b", `a"<b`, "C:\\dir\\"];
		const expected = isWin
			? inputs.map(quoteWindowsBatArg)
			: [`"a\\"b"`, `"a\\\`b"`, `"a\\"<b"`, `"C:\\dir\\"`];
		assert.deepStrictEqual(inputs.map(quoteAndEscapeArg), expected);
	});
});

describe("prepareSpawnCommand", () => {
	describe("Windows", () => {
		it("quotes .bat executable paths and args with shell: true", () => {
			assert.deepStrictEqual(
				prepareSpawnCommand("flutter.bat", ["--version"], { isWin: true }),
				{ args: [`"--version"`], binPath: "flutter.bat", shell: true },
			);
			assert.deepStrictEqual(
				prepareSpawnCommand("C:\\flutter sdk\\bin\\flutter.bat", ["pub", "get", "C:\\my app\\"], { isWin: true }),
				{ args: [`"pub"`, `"get"`, `"C:\\my app\\\\"`], binPath: `"C:\\flutter sdk\\bin\\flutter.bat"`, shell: true },
			);
			assert.deepStrictEqual(
				prepareSpawnCommand("\\\\wsl.localhost\\Ubuntu\\flutter\\bin\\FLUTTER.BAT", ["doctor"], { isWin: true }),
				{ args: [`"doctor"`], binPath: `"\\\\wsl.localhost\\Ubuntu\\flutter\\bin\\FLUTTER.BAT"`, shell: true },
			);
		});

		it("escapes paired percent sequences in .bat executable paths", () => {
			assert.deepStrictEqual(
				prepareSpawnCommand("C:\\Users\\%PATH%\\flutter.bat", ["--version"], { isWin: true }),
				{ args: [`"--version"`], binPath: `"C:\\Users\\"^%"PATH"^%"\\flutter.bat"`, shell: true },
			);
		});

		it("rejects quotes and control characters in .bat executable paths", () => {
			for (const badBinPath of [`C:\\foo"bar\\flutter.bat`, "C:\\foo\rbar\\flutter.bat", "C:\\foo\nbar\\flutter.bat", "C:\\foo\0bar\\flutter.bat"])
				assert.throws(() => prepareSpawnCommand(badBinPath, ["--version"], { isWin: true }), /unsupported characters/i);
		});

		it("rejects CR, LF, and NUL in .bat arguments", () => {
			for (const badArg of ["a\rb", "a\nb", "a\0b"])
				assert.throws(() => prepareSpawnCommand("flutter.bat", [badArg], { isWin: true }), /unsupported control characters/i);
		});

		it("does not use shell or alter arguments for non-.bat executables on Windows", () => {
			const rawArgs = [`a" & b`, "line1\nline2", "%PATH%", "C:\\dir\\"];
			assert.deepStrictEqual(
				prepareSpawnCommand("C:\\dart-sdk\\bin\\dart.exe", rawArgs, { isWin: true }),
				{ args: rawArgs, binPath: "C:\\dart-sdk\\bin\\dart.exe", shell: false },
			);
			assert.deepStrictEqual(
				prepareSpawnCommand("git", ["status"], { isWin: true }),
				{ args: ["status"], binPath: "git", shell: false },
			);
		});
	});

	describe("non-Windows (Linux, macOS, WSL, remote)", () => {
		it("spawns directly without shell or argument rewriting even for .bat filenames", () => {
			const rawArgs = [`a" & b`, "line1\nline2", "$HOME", "%PATH%", "a`b", "path\\"];
			assert.deepStrictEqual(
				prepareSpawnCommand("/home/user/flutter/bin/flutter", rawArgs, { isWin: false }),
				{ args: rawArgs, binPath: "/home/user/flutter/bin/flutter", shell: false },
			);
			assert.deepStrictEqual(
				prepareSpawnCommand("/mnt/c/flutter/bin/flutter.bat", rawArgs, { isWin: false }),
				{ args: rawArgs, binPath: "/mnt/c/flutter/bin/flutter.bat", shell: false },
			);
		});
	});
});
