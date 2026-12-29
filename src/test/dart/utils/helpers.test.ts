import { strict as assert } from "assert";
import { ChildProcess } from "child_process";
import { EventEmitter } from "events";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as sinon from "sinon";
import * as vs from "vscode";
import { isWin } from "../../../shared/constants";
import { DebuggerType } from "../../../shared/enums";
import { IAmDisposable } from "../../../shared/interfaces";
import { disposeAll, PromiseCompleter } from "../../../shared/utils";
import { fsPath } from "../../../shared/utils/fs";
import { waitFor } from "../../../shared/utils/promises";
import { DartDebugClient, isProcessAlive, killProcessTree } from "../../dart_debug_client";
import { CleanableDebugClient, terminateAndCleanupDebugClient, waitAllThrowIfTerminates } from "../../debug_helpers";
import { activate, activateWithoutAnalysis, captureDebugSessionCustomEvents, closeAllOpenFiles, closeFile, currentDoc, currentEditor, customScriptExt, defer, deferUntilLast, delay, documentEol, emptyFile, ext, fileSafeCurrentTestName, getFileSafeTestName, getPackages, getRandomTempFolder, helloWorldMainFile, isTestDoneSuccessNotification, logger, openFile, privateApi, rangeOf, runDeferredFunctions, sb, setTestContent, shouldDeleteTestLog, tryDelete } from "../../helpers";

describe("helpers", () => {
	beforeEach("activate emptyFile", () => activate());

	it("closeFile forces VS Code to run onDidCloseTextDocument", async () => {
		// Use a fresh temp file so it cannot already be open from an earlier test.
		const tempFolder = getRandomTempFolder();
		fs.mkdirSync(tempFolder, { recursive: true });
		const tempFile = vs.Uri.file(path.join(tempFolder, "close_me.dart"));
		fs.writeFileSync(fsPath(tempFile), "void main() {}\n");

		let openEvents = 0;
		let closeEvents = 0;

		const disposables: IAmDisposable[] = [];
		defer("dispose", () => disposeAll(disposables));

		disposables.push(vs.workspace.onDidOpenTextDocument((e) => {
			if (e.uri.scheme === "file" && fsPath(e.uri) === fsPath(tempFile))
				openEvents++;
		}));

		disposables.push(vs.workspace.onDidCloseTextDocument((e) => {
			if (e.uri.scheme === "file" && fsPath(e.uri) === fsPath(tempFile))
				closeEvents++;
		}));

		await openFile(tempFile);
		await closeFile(tempFile);
		await delay(100);

		assert.equal(openEvents, 1);
		assert.equal(closeEvents, 1);
	});

	it("rangeOf throws on a single | and returns the range between two |", async () => {
		await setTestContent("void main() {}");

		assert.throws(
			() => rangeOf("void |main()"),
			/Couldn't find a second \| in search text/,
		);
		const range = rangeOf("void |main|()");
		assert.deepEqual(range, new vs.Range(0, 5, 0, 9));
	});

	it("openFile skips showTextDocument when the target file is already the active editor unless a different column is requested", async () => {
		const tempFolder = getRandomTempFolder();
		fs.mkdirSync(tempFolder, { recursive: true });
		defer("close open files", closeAllOpenFiles);
		// Use explicit LF and CRLF temp files because repo fixtures are empty or checked out with CRLF on Windows.
		const lfFile = vs.Uri.file(path.join(tempFolder, "lf.dart"));
		const crlfFile = vs.Uri.file(path.join(tempFolder, "crlf.dart"));
		fs.writeFileSync(fsPath(lfFile), "void main() {}\n");
		fs.writeFileSync(fsPath(crlfFile), "void main() {}\r\n");

		await openFile(lfFile);
		assert.equal(documentEol, "\n");
		const doc = await vs.workspace.openTextDocument(crlfFile);
		const crlfEditor = await vs.window.showTextDocument(doc, { preview: false });
		assert.equal(documentEol, "\n");

		const showTextDocumentSpy = sb.spy(vs.window, "showTextDocument");

		const reusedCrlfEditor = await openFile(crlfFile);
		assert.equal(reusedCrlfEditor, crlfEditor);
		assert.equal(showTextDocumentSpy.callCount, 0);
		assert.equal(documentEol, "\r\n");

		const firstEditor = await openFile(lfFile);
		assert.equal(showTextDocumentSpy.callCount, 1);
		assert.equal(documentEol, "\n");

		const reusedEditor = await openFile(lfFile);
		assert.equal(reusedEditor, firstEditor);
		assert.equal(showTextDocumentSpy.callCount, 1);

		const sameColumnEditor = await openFile(lfFile, firstEditor.viewColumn);
		assert.equal(sameColumnEditor, firstEditor);
		assert.equal(showTextDocumentSpy.callCount, 1);

		const secondColumnEditor = await openFile(lfFile, vs.ViewColumn.Two);
		assert.equal(showTextDocumentSpy.callCount, 2);
		assert.equal(secondColumnEditor.viewColumn, vs.ViewColumn.Two);
	});

	it("activateWithoutAnalysis skips reopening when the target file is already active and clean", async () => {
		defer("close open files", closeAllOpenFiles);
		const showTextDocumentSpy = sb.spy(vs.window, "showTextDocument");

		assert.equal(await activateWithoutAnalysis(helloWorldMainFile), true);
		assert.equal(showTextDocumentSpy.callCount, 1);

		assert.equal(await activateWithoutAnalysis(helloWorldMainFile), false);
		assert.equal(showTextDocumentSpy.callCount, 1);
		assert.equal(documentEol, currentDoc().eol === vs.EndOfLine.CRLF ? "\r\n" : "\n");

		await currentEditor().edit((eb) => eb.insert(new vs.Position(0, 0), "// dirty\n"));
		assert.equal(currentDoc().isDirty, true);
		assert.equal(await activateWithoutAnalysis(helloWorldMainFile), true);
		assert.equal(currentDoc().isDirty, false);
		assert.equal(showTextDocumentSpy.callCount, 1);

		await openFile(emptyFile);
		assert.equal(await activateWithoutAnalysis(helloWorldMainFile), true);
		assert.equal(showTextDocumentSpy.callCount, 3);

		assert.equal(await activateWithoutAnalysis(null), true);
		assert.equal(await activateWithoutAnalysis(null), false);
	});

	it("DartDebugClient.stopAdapter ends active session once and is idempotent", async () => {
		const dc = new DartDebugClient(
			DebuggerType.Dart,
			{},
			privateApi.debugCommands,
			privateApi.testCoordinator,
			[],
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
		assert.ok(privateApi.testController);
		const controllerEnd = sb.stub(privateApi.testController, "handleDebugSessionEnd");

		await dc.stopAdapter();
		await dc.stopAdapter();
		dc.emit("terminated");

		assert.equal(onWillStopSession.callCount, 1);
		assert.equal(debugCommandsEnd.callCount, 1);
		assert.equal(debugCommandsEnd.firstCall.args[0], session);
		assert.equal(coordinatorEnd.callCount, 1);
		assert.deepEqual(coordinatorEnd.firstCall.args, ["test-session", "test-session-id"]);
		assert.equal(controllerEnd.callCount, 1);
		assert.equal(controllerEnd.firstCall.args[0], session);
	});

	async function startChildLauncherClient(launcherExt: string, launcherContents: string) {
		const tempDir = getRandomTempFolder();
		fs.mkdirSync(tempDir, { recursive: true });

		const pidFilePath = path.join(tempDir, "child.pid");
		const tmpPidFilePath = `${pidFilePath}.tmp`;
		const childScriptPath = path.join(tempDir, "child.js");
		fs.writeFileSync(
			childScriptPath,
			[
				"const fs = require('fs');",
				"process.on('SIGTERM', () => {});",
				`fs.writeFileSync(${JSON.stringify(tmpPidFilePath)}, String(process.pid));`,
				`fs.renameSync(${JSON.stringify(tmpPidFilePath)}, ${JSON.stringify(pidFilePath)});`,
				"setInterval(() => {}, 60000);",
			].join("\n"),
		);

		const launcherPath = path.join(tempDir, `launcher.${launcherExt}`);
		fs.writeFileSync(launcherPath, launcherContents);
		if (!isWin)
			fs.chmodSync(launcherPath, 0o755);

		const dc = new DartDebugClient(
			DebuggerType.FlutterTest,
			{
				args: [],
				executable: childScriptPath,
				runtime: launcherPath,
			},
			privateApi.debugCommands,
			privateApi.testCoordinator,
			[],
		);
		dc.defaultTimeout = 500;
		defer("Stop adapter if still alive", () => dc.stopAdapter());
		await dc.start();

		return { dc, pidFilePath };
	}

	function readChildPidAndRegisterCleanup(pidFilePath: string): number {
		const childPid = Number(fs.readFileSync(pidFilePath, "utf8").trim());
		assert.ok(Number.isFinite(childPid) && childPid > 0, `Invalid child PID: ${childPid}`);

		defer("Kill test child if still alive", () => {
			try {
				process.kill(childPid, "SIGKILL");
			} catch { }
		});
		return childPid;
	}

	it("terminates shell launcher and long-lived child process before resolving", async function () {
		this.timeout(20000);

		const launcherContents = isWin
			? [
				"@ECHO OFF",
				"SET ELECTRON_RUN_AS_NODE=1",
				`"${process.execPath}" "%~1"`,
				"EXIT /B %ERRORLEVEL%",
			].join("\r\n")
			: [
				"#!/usr/bin/env bash",
				`ELECTRON_RUN_AS_NODE=1 "${process.execPath}" "$1"`,
				"exit $?",
			].join("\n");
		const { dc, pidFilePath } = await startChildLauncherClient(customScriptExt, launcherContents);

		const pidFileCreated = await waitFor(() => fs.existsSync(pidFilePath), 25, 10000);
		assert.equal(pidFileCreated, true, "Child process did not write PID file");
		const childPid = readChildPidAndRegisterCleanup(pidFilePath);

		const shellPid = dc.adapterProcess?.pid;
		assert.ok(shellPid, "Expected adapter shell process PID");
		assert.notEqual(childPid, shellPid);
		assert.equal(isProcessAlive(childPid), true);

		await terminateAndCleanupDebugClient(dc, DebuggerType.FlutterTest, "failed", 0.05);

		assert.equal(dc.adapterProcess, undefined);
		assert.equal(isProcessAlive(shellPid), false);
		assert.equal(isProcessAlive(childPid), false);
	});

	it("terminates surviving descendants even if POSIX launcher exits first", async function () {
		if (isWin)
			return this.skip();
		this.timeout(20000);

		const launcherContents = [
			"#!/usr/bin/env bash",
			`ELECTRON_RUN_AS_NODE=1 "${process.execPath}" "$1" &`,
			"exit 0",
		].join("\n");
		const { dc, pidFilePath } = await startChildLauncherClient("sh", launcherContents);

		const launcherProc = dc.adapterProcess;
		assert.ok(launcherProc, "Expected adapter launcher process");

		const ready = await waitFor(() => fs.existsSync(pidFilePath) && launcherProc.exitCode !== null, 25, 10000);
		assert.equal(ready, true, "Child did not write PID file or launcher did not exit");
		const childPid = readChildPidAndRegisterCleanup(pidFilePath);

		assert.notEqual(launcherProc.exitCode, null);
		assert.equal(isProcessAlive(childPid), true);

		await dc.stopAdapter();

		assert.equal(dc.adapterProcess, undefined);
		assert.equal(isProcessAlive(childPid), false);
	});
});

describe("getFileSafeTestName", () => {
	it("includes retry suffix so retries do not collide on short titles", () => {
		const initial = getFileSafeTestName("short title", 0);
		const retry1 = getFileSafeTestName("short title", 1);
		const retry2 = getFileSafeTestName("short title", 2);

		assert.equal(initial, "short_title");
		assert.equal(retry1, "short_title_retry1");
		assert.equal(retry2, "short_title_retry2");
		assert.equal(new Set([initial, retry1, retry2]).size, 3);
	});

	it("truncates long titles and still appends retry suffix", () => {
		const longTitle = "x".repeat(120);
		const retry1 = getFileSafeTestName(longTitle, 1);

		assert.match(retry1, /^x{100}\d{4}_retry1$/);
	});
});

describe("retry log retention", () => {
	let originalCI: string | undefined;
	let originalTestLogsDir: string | undefined;
	let tempLogDir: string | undefined;
	let attempts = 0;
	const attemptLogNames: string[] = [];

	before("configure temporary CI log directory", async () => {
		originalCI = process.env.CI;
		originalTestLogsDir = process.env.DC_TEST_LOGS;
		if (!ext.isActive)
			await ext.activate();
		tempLogDir = fs.mkdtempSync(path.join(os.tmpdir(), "dc-retry-logs-"));
		process.env.CI = "true";
		process.env.DC_TEST_LOGS = tempLogDir;
	});

	after("restore environment and remove temporary log directory", () => {
		if (originalCI === undefined)
			delete process.env.CI;
		else
			process.env.CI = originalCI;

		if (originalTestLogsDir === undefined)
			delete process.env.DC_TEST_LOGS;
		else
			process.env.DC_TEST_LOGS = originalTestLogsDir;

		if (tempLogDir)
			tryDelete(tempLogDir);
	});

	it("keeps only the failed attempt log after retry passes", async function () {
		this.retries(1);
		assert.ok(fileSafeCurrentTestName.length < 100);
		attemptLogNames.push(fileSafeCurrentTestName);
		// Register before activateWithoutAnalysis() so this runs after setupTestLogging() deletes the passing retry log (LIFO).
		if (attempts === 1)
			deferUntilLast("Verify only failed attempt log remains", verifyOnlyFailedAttemptLogRemains);

		await activateWithoutAnalysis(null);
		attempts++;
		logger.info(`retry-log-test-attempt-${attempts}`);

		if (attempts === 1)
			throw new Error("Simulated first-attempt failure");
	});

	/** Verifies that only the failed attempt's log remains after the passing retry cleans up. */
	function verifyOnlyFailedAttemptLogRemains(testResult?: string) {
		assert.equal(testResult, "passed");
		assert.ok(tempLogDir);
		assert.equal(attempts, 2);
		assert.equal(attemptLogNames.length, 2);
		assert.notEqual(attemptLogNames[0], attemptLogNames[1]);
		assert.ok(attemptLogNames[1].endsWith("_retry1"));

		const remainingFiles = fs.readdirSync(tempLogDir);
		assert.deepEqual(remainingFiles, [`${attemptLogNames[0]}.txt`]);

		const failedLogContent = fs.readFileSync(path.join(tempLogDir, remainingFiles[0]), "utf8");
		assert.ok(failedLogContent.includes("retry-log-test-attempt-1"));
		assert.equal(failedLogContent.includes("retry-log-test-attempt-2"), false);
	}
});

describe("killProcessTree", () => {
	it("waits for win32 taskkill without calling proc.kill first", async () => {
		const fakeProc = Object.assign(new EventEmitter(), {
			exitCode: null as number | null,
			kill: sb.stub().returns(true),
			pid: 12345,
			signalCode: null as NodeJS.Signals | null,
		});
		const taskkillStarted = new PromiseCompleter<void>();
		const releaseTaskkill = new PromiseCompleter<void>();
		let receivedPid: number | undefined;
		let killCalledBeforeTaskkill: boolean | undefined;
		let taskkillDone = false;
		let resolved = false;

		const runPromise = killProcessTree(fakeProc as unknown as ChildProcess, {
			platform: "win32",
			runTaskkill: async (pid) => {
				receivedPid = pid;
				killCalledBeforeTaskkill = fakeProc.kill.called;
				taskkillStarted.resolve();
				await releaseTaskkill.promise;
				taskkillDone = true;
				fakeProc.exitCode = 1;
				fakeProc.emit("exit", 1, null);
			},
			timeoutSeconds: 2,
		}).then(() => {
			resolved = true;
		});

		await taskkillStarted.promise;
		assert.equal(receivedPid, 12345);
		assert.equal(killCalledBeforeTaskkill, false);
		assert.equal(taskkillDone, false);
		assert.equal(resolved, false);

		releaseTaskkill.resolve();
		await runPromise;
		assert.equal(taskkillDone, true);
		assert.equal(resolved, true);
		assert.equal(fakeProc.kill.called, false);
	});

	it("falls back to proc.kill if win32 taskkill leaves process running", async () => {
		const fakeProc = Object.assign(new EventEmitter(), {
			exitCode: null as number | null,
			kill: sb.stub().callsFake(() => {
				fakeProc.exitCode = 1;
				fakeProc.emit("exit", 1, null);
				return true;
			}),
			pid: 23456,
			signalCode: null as NodeJS.Signals | null,
		});

		await killProcessTree(fakeProc as unknown as ChildProcess, {
			platform: "win32",
			runTaskkill: async () => {
				await delay(10);
			},
			timeoutSeconds: 2,
		});

		assert.equal(fakeProc.kill.calledOnce, true);
	});

	it("returns without calling proc.kill when process has no PID", async () => {
		const fakeProc = Object.assign(new EventEmitter(), {
			exitCode: null as number | null,
			kill: sb.spy(),
			pid: undefined,
			signalCode: null as NodeJS.Signals | null,
		});

		await killProcessTree(fakeProc as unknown as ChildProcess);

		assert.equal(fakeProc.kill.called, false);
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

	it("logs warning and resolves when stopAdapter rejects on a failed test timeout", async () => {
		const dc = createFakeCleanableDebugClient({ hasStarted: true, hasTerminated: false });
		const stopError = new Error("stopAdapter failed");
		dc.stopAdapter.rejects(stopError);
		const warnSpy = sb.spy(logger, "warn");

		await terminateAndCleanupDebugClient(dc, DebuggerType.Dart, "failed", 0.05);

		assert.equal(dc.stopAdapter.calledOnce, true);
		assert.equal(warnSpy.calledWith(stopError), true);
	});

	it("preserves original timeout error when stopAdapter rejects on a passed test", async () => {
		const dc = createFakeCleanableDebugClient({ hasStarted: true, hasTerminated: false });
		const stopError = new Error("stopAdapter failed");
		dc.stopAdapter.rejects(stopError);
		const warnSpy = sb.spy(logger, "warn");

		await assert.rejects(
			() => terminateAndCleanupDebugClient(dc, DebuggerType.Dart, "passed", 0.05),
			/Timed out terminating and cleaning up! within 0\.05s/,
		);

		assert.equal(dc.stopAdapter.calledOnce, true);
		assert.equal(warnSpy.calledWith(stopError), true);
	});
});

describe("getPackages", () => {
	it("skips redundant dart.getPackages calls for the same URI while still fetching for different URIs", async () => {
		const tempDir = getRandomTempFolder();

		const uriA = vs.Uri.file(path.join(tempDir, "project_a"));
		const uriB = vs.Uri.file(path.join(tempDir, "project_b"));

		const executeCommand = sb.stub(vs.commands, "executeCommand").callThrough();
		const getPackagesCommand = executeCommand.withArgs("dart.getPackages", sinon.match.any).resolves(undefined);

		await getPackages(uriA);
		await getPackages(uriA);
		assert.equal(getPackagesCommand.callCount, 1);
		assert.equal(fsPath(getPackagesCommand.firstCall.args[1] as vs.Uri), fsPath(uriA));

		await getPackages(uriB);
		assert.equal(getPackagesCommand.callCount, 2);
		assert.equal(fsPath(getPackagesCommand.secondCall.args[1] as vs.Uri), fsPath(uriB));
	});
});

describe("getRandomTempFolder", () => {
	it("creates unique folders and defers deletion by default", () => {
		const tempFolder1 = getRandomTempFolder();
		const tempFolder2 = getRandomTempFolder();
		deferUntilLast("verify temp folders were deleted", () => {
			assert.equal(fs.existsSync(tempFolder1), false);
			assert.equal(fs.existsSync(tempFolder2), false);
		});

		assert.notEqual(tempFolder1, tempFolder2);
		assert.equal(fs.existsSync(tempFolder1), true);
		assert.equal(fs.existsSync(tempFolder2), true);
	});

	it("does not defer deletion when deferDelete is false", () => {
		const tempFolder = getRandomTempFolder({ deferDelete: false });
		deferUntilLast("verify temp folder still exists and clean up", () => {
			const exists = fs.existsSync(tempFolder);
			tryDelete(tempFolder);
			assert.equal(exists, true);
		});

		assert.equal(fs.existsSync(tempFolder), true);
	});
});

describe("isTestDoneSuccessNotification", () => {
	const session: vs.DebugSession = {
		configuration: { name: "Test", request: "launch", type: "dart" },
		customRequest: () => Promise.resolve(undefined),
		getDebugProtocolBreakpoint: () => Promise.resolve(undefined),
		id: "test-session",
		name: "Test",
		type: "dart",
		workspaceFolder: undefined,
	};

	it("returns true only for visible, non-skipped success notifications", () => {
		const event = (body: Record<string, unknown>): vs.DebugSessionCustomEvent => ({ body, event: "dart.testNotification", session });
		assert.equal(isTestDoneSuccessNotification(event({ hidden: false, result: "success", skipped: false, type: "testDone" })), true);
		assert.equal(isTestDoneSuccessNotification(event({ hidden: false, result: "failure", skipped: false, type: "testDone" })), false);
		assert.equal(isTestDoneSuccessNotification(event({ hidden: false, result: "error", skipped: false, type: "testDone" })), false);
		assert.equal(isTestDoneSuccessNotification(event({ hidden: false, result: "success", skipped: true, type: "testDone" })), false);
		assert.equal(isTestDoneSuccessNotification(event({ hidden: true, result: "success", skipped: false, type: "testDone" })), false);
	});
});

describe("captureDebugSessionCustomEvents", () => {
	it("propagates async rejections from startDebug immediately", async function () {
		this.timeout(2000);
		const startError = new Error("startDebug failed");

		await assert.rejects(
			() => captureDebugSessionCustomEvents(() => Promise.reject(startError)),
			(err) => err === startError,
		);
	});
});

describe("DartDebugClient.waitForCustomEvent", () => {
	function createClient() {
		return new DartDebugClient(DebuggerType.Dart, {}, privateApi.debugCommands, undefined, []);
	}

	before("ensure extension is active", async () => {
		if (!privateApi)
			await activateWithoutAnalysis(null);
	});

	it("resolves on a matching event and removes listeners", async () => {
		const dc = createClient();
		const eventType = "test.customEvent";
		const initialTerminatedListeners = dc.listenerCount("terminated");

		const promise = dc.waitForCustomEvent<{ id: number }>(eventType, (body) => body.id === 2);
		assert.equal(dc.listenerCount(eventType), 1);
		assert.equal(dc.listenerCount("terminated"), initialTerminatedListeners + 1);

		dc.emit(eventType, { body: { id: 1 } });
		assert.equal(dc.listenerCount(eventType), 1);
		assert.equal(dc.listenerCount("terminated"), initialTerminatedListeners + 1);

		dc.emit(eventType, { body: { id: 2 } });
		assert.deepEqual(await promise, { id: 2 });
		assert.equal(dc.listenerCount(eventType), 0);
		assert.equal(dc.listenerCount("terminated"), initialTerminatedListeners);
	});

	it("rejects immediately on terminated and removes listeners", async function () {
		this.timeout(2000);
		const dc = createClient();
		const eventType = "test.customEvent";
		const initialTerminatedListeners = dc.listenerCount("terminated");

		const promise = dc.waitForCustomEvent(eventType);
		assert.equal(dc.listenerCount(eventType), 1);
		assert.equal(dc.listenerCount("terminated"), initialTerminatedListeners + 1);

		dc.emit("terminated");
		await assert.rejects(
			() => promise,
			/Debug session terminated while waiting for customEvent 'test\.customEvent'/,
		);
		assert.equal(dc.listenerCount(eventType), 0);
		assert.equal(dc.listenerCount("terminated"), initialTerminatedListeners);
	});
});

describe("waitAllThrowIfTerminates", () => {
	it("rejects immediately when already terminated without unhandled sibling rejections", async function () {
		this.timeout(2000);
		if (!privateApi)
			await activateWithoutAnalysis(null);
		const dc = new DartDebugClient(DebuggerType.Dart, {}, privateApi.debugCommands, undefined, []);
		dc.hasTerminated = true;

		const unhandledRejections: unknown[] = [];
		const onUnhandledRejection = (reason: unknown) => unhandledRejections.push(reason);
		process.on("unhandledRejection", onUnhandledRejection);
		defer("remove unhandledRejection listener", () => process.off("unhandledRejection", onUnhandledRejection));

		const alreadyRejected = Promise.reject(new Error("already rejected"));
		const laterRejected = new PromiseCompleter<void>();
		await assert.rejects(
			() => waitAllThrowIfTerminates(dc, alreadyRejected, laterRejected.promise),
			/Debug session already terminated/,
		);
		laterRejected.reject(new Error("later rejected"));
		await new Promise<void>((resolve) => setImmediate(resolve));
		assert.deepEqual(unhandledRejections, []);
	});
});
