import { strict as assert } from "assert";
import * as path from "path";
import * as vs from "vscode";
import { flutterPath, showLogAction, twentySecondsInMs, twoMinutesInMs } from "../../shared/constants";
import { LogCategory } from "../../shared/enums";
import { PromiseCompleter } from "../../shared/utils";
import { fsPath } from "../../shared/utils/fs";
import { InternalExtensionApi } from "../../shared/vscode/interfaces";
import { activate, defer, fakeCancellationToken, privateApi, sb, setConfigForTest, tryDelete, waitForResult } from "../helpers";
import { ChildProcessSpawnStub } from "../mocks/child_process_spawn_stub";

describe("flutter daemon", () => {
	let daemon: NonNullable<InternalExtensionApi["flutterDaemon"]>;

	before("activate", () => activate());

	beforeEach("prepare daemon", () => {
		daemon = privateApi.flutterDaemon!;
		// Because privateApi.flutterDaemon is the live daemon started during activate(),
		// startTime is already set once connected. Reset these fields before each test so
		// we can test pre-startup progress reporting (!hasStarted) and one-time startup
		// error notifications, then restore them afterwards.
		const originalStartTime = daemon.startTime;
		const originalStartupReporter = daemon.startupReporter;
		const originalHasShownStartupError = daemon.hasShownStartupError;
		daemon.startTime = undefined;
		daemon.startupReporter = undefined;
		daemon.hasShownStartupError = false;
		defer("restore daemon state", () => {
			daemon.startTime = originalStartTime;
			daemon.startupReporter = originalStartupReporter;
			daemon.hasShownStartupError = originalHasShownStartupError;
		});
	});

	it("shows an upgrade warning for version update messages from stdout", async () => {
		const showWarningMessage = sb.stub(vs.window, "showWarningMessage").resolves("Upgrade Flutter");
		const executeCommand = sb.stub(vs.commands, "executeCommand").resolves();

		await daemon.handleMessage("A new version of Flutter is available\n");

		assert.ok(showWarningMessage.calledOnceWithExactly("A new version of Flutter is available", "Upgrade Flutter"));
		assert.ok(executeCommand.calledOnceWithExactly("flutter.upgrade"));
	});

	it("shows startup errors only once for repeated requirement failures", async () => {
		const showErrorMessage = sb.stub(vs.window, "showErrorMessage").resolves(undefined);

		await daemon.handleMessage("Flutter requires Android SDK\n");
		await daemon.handleMessage("Flutter requires Android SDK\n");

		assert.equal(showErrorMessage.callCount, 1);
		assert.equal(showErrorMessage.firstCall.args[0], "Flutter requires Android SDK\n");
	});

	it("surfaces startup work messages as progress notifications", async () => {
		const report = sb.stub();
		// eslint-disable-next-line @typescript-eslint/require-await -- Keep exceptions async.
		const withProgress = sb.stub(vs.window, "withProgress").callsFake(async (_options, task) => {
			void task({ report }, fakeCancellationToken);
			return undefined;
		});

		await daemon.handleMessage("Building flutter tool\n");

		assert.equal(withProgress.firstCall.args[0].title, "Flutter Setup");
		assert.ok(report.calledOnceWithExactly({ message: "Building flutter tool\n" }));
	});

	it("does not surface the normal device daemon startup banner as progress", async () => {
		const withProgress = sb.stub(vs.window, "withProgress");

		await daemon.handleMessage("Starting device daemon\n");

		await waitForResult(() => withProgress.notCalled);
	});

	it("enables a platform globally using flutter config", async () => {
		const spawn = ChildProcessSpawnStub.flutterConfig();
		const flutterSdkPath = privateApi.workspaceContext.sdks.flutter!;

		await daemon.enablePlatformGlobally("web");

		spawn.assertCalls([{
			cwd: flutterSdkPath,
			bin: path.join(flutterSdkPath, flutterPath),
			args: ["config", "--enable-web"],
		}]);
	});

	it("treats a globally false config value as disabled", async () => {
		const spawn = ChildProcessSpawnStub.flutterConfig({ stdout: JSON.stringify({ "enable-linux": false }) });
		const flutterSdkPath = privateApi.workspaceContext.sdks.flutter!;

		assert.equal(await daemon.checkIfPlatformGloballyDisabled("linux"), true);
		spawn.assertCalls([{
			cwd: flutterSdkPath,
			bin: path.join(flutterSdkPath, flutterPath),
			args: ["config", "--machine"],
		}]);
	});

	it("does not treat an unset global config value as disabled", async () => {
		ChildProcessSpawnStub.flutterConfig({ stdout: JSON.stringify({}) });

		assert.equal(await daemon.checkIfPlatformGloballyDisabled("linux"), false);
	});

	it("returns default values without writing to stdin if shut down before daemonInitialized resolves", async () => {
		interface DaemonInternals {
			isShuttingDown: boolean;
			daemonInitializedCompleter: PromiseCompleter<void>;
			daemonInitialized: Promise<void>;
			daemonInitializedTimerId?: NodeJS.Timeout;
			process?: { stdin: NodeJS.WritableStream };
		}
		const internals = daemon as unknown as DaemonInternals;
		const originalIsShuttingDown = internals.isShuttingDown;
		const originalCompleter = internals.daemonInitializedCompleter;
		const originalInitialized = internals.daemonInitialized;
		const originalTimerId = internals.daemonInitializedTimerId;
		defer("restore daemon shutdown state", () => {
			clearTimeout(internals.daemonInitializedTimerId);
			internals.isShuttingDown = originalIsShuttingDown;
			internals.daemonInitializedCompleter = originalCompleter;
			internals.daemonInitialized = originalInitialized;
			internals.daemonInitializedTimerId = originalTimerId;
		});

		const pendingCompleter = new PromiseCompleter<void>();
		internals.isShuttingDown = false;
		internals.daemonInitializedCompleter = pendingCompleter;
		internals.daemonInitialized = pendingCompleter.promise;
		internals.daemonInitializedTimerId = setTimeout(() => pendingCompleter.resolve(), 60000).unref();

		const writeSpy = sb.spy(internals.process!.stdin, "write");

		const emulatorsPromise = daemon.getEmulators();
		const platformsPromise = daemon.getSupportedPlatforms("/fake/project");

		// Safe on the shared daemon instance because beforeEach resets startTime = undefined
		// (!hasStarted), so shutdown() returns early after clearing startup timers.
		await daemon.shutdown();

		assert.deepStrictEqual(await emulatorsPromise, []);
		assert.deepStrictEqual(await platformsPromise, { platforms: [], platformTypes: {} });
		assert.equal(internals.daemonInitializedTimerId, undefined);
		assert.equal(writeSpy.notCalled, true);
	});

	it("prompts once via startPing on clean remote exit and suppresses duplicate ping prompt on unclean exit", async () => {
		const clock = sb.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
		defer("restore fake timers", () => clock.restore());

		interface PingDaemonInternals {
			isShuttingDown: boolean;
			processExited: boolean;
			processExitCompleter: PromiseCompleter<{ code: number | null, signal: NodeJS.Signals | null }>;
			processExit: Promise<{ code: number | null, signal: NodeJS.Signals | null }>;
			daemonInitializedCompleter: PromiseCompleter<void>;
			daemonInitialized: Promise<void>;
			daemonInitializedTimerId?: NodeJS.Timeout;
			hasShownTerminatedError: boolean;
			lastShownTerminatedError?: number;
			pingIntervalId?: NodeJS.Timeout;
			stderrBuffer: string;
			pendingUncleanExitCode: number | null | undefined;
			uncleanExitTimerId?: NodeJS.Timeout;
			hasReportedUncleanExit: boolean;
			startPing: (customMessage?: string) => void;
			handleExit: (code: number | null, signal: NodeJS.Signals | null) => void;
			handleClose: (code: number | null, signal: NodeJS.Signals | null) => void;
		}
		const internals = daemon as unknown as PingDaemonInternals;
		const originalIsShuttingDown = internals.isShuttingDown;
		const originalProcessExited = internals.processExited;
		const originalProcessExitCompleter = internals.processExitCompleter;
		const originalProcessExit = internals.processExit;
		const originalInitializedCompleter = internals.daemonInitializedCompleter;
		const originalInitialized = internals.daemonInitialized;
		const originalTimerId = internals.daemonInitializedTimerId;
		const originalHasShownTerminatedError = internals.hasShownTerminatedError;
		const originalLastShownTerminatedError = internals.lastShownTerminatedError;
		const originalPingIntervalId = internals.pingIntervalId;
		const originalStderrBuffer = internals.stderrBuffer;
		const originalPendingUncleanExitCode = internals.pendingUncleanExitCode;
		const originalUncleanExitTimerId = internals.uncleanExitTimerId;
		const originalHasReportedUncleanExit = internals.hasReportedUncleanExit;
		defer("restore daemon ping state", () => {
			clearInterval(internals.pingIntervalId);
			clearTimeout(internals.uncleanExitTimerId);
			internals.isShuttingDown = originalIsShuttingDown;
			internals.processExited = originalProcessExited;
			internals.processExitCompleter = originalProcessExitCompleter;
			internals.processExit = originalProcessExit;
			internals.daemonInitializedCompleter = originalInitializedCompleter;
			internals.daemonInitialized = originalInitialized;
			internals.daemonInitializedTimerId = originalTimerId;
			internals.hasShownTerminatedError = originalHasShownTerminatedError;
			internals.lastShownTerminatedError = originalLastShownTerminatedError;
			internals.pingIntervalId = originalPingIntervalId;
			internals.stderrBuffer = originalStderrBuffer;
			internals.pendingUncleanExitCode = originalPendingUncleanExitCode;
			internals.uncleanExitTimerId = originalUncleanExitTimerId;
			internals.hasReportedUncleanExit = originalHasReportedUncleanExit;
		});

		const showInfo = sb.stub(vs.window, "showInformationMessage").resolves(undefined);
		const showWarning = sb.stub(vs.window, "showWarningMessage").resolves(undefined);

		// 1. Clean remote exit (code 0): pre-exit startup requests settle quietly, and next ping reports lost connection once.
		const exitCompleter1 = new PromiseCompleter<{ code: number | null, signal: NodeJS.Signals | null }>();
		const initCompleter1 = new PromiseCompleter<void>();
		internals.isShuttingDown = false;
		internals.processExited = false;
		internals.processExitCompleter = exitCompleter1;
		internals.processExit = exitCompleter1.promise;
		internals.daemonInitializedCompleter = initCompleter1;
		internals.daemonInitialized = initCompleter1.promise;
		internals.daemonInitializedTimerId = undefined;
		internals.hasShownTerminatedError = false;
		internals.lastShownTerminatedError = undefined;

		const startupEmulatorsPromise = daemon.getEmulators();
		internals.startPing("Custom remote lost message");
		internals.handleExit(0, null);
		assert.deepStrictEqual(await startupEmulatorsPromise, []);
		assert.equal(showWarning.callCount, 0);
		assert.equal(showInfo.callCount, 0);

		await clock.tickAsync(60 * 1000);
		assert.equal(showWarning.callCount, 0);
		assert.equal(showInfo.callCount, 1);
		assert.equal(showInfo.firstCall.args[0], "Custom remote lost message");

		// 2. Unclean remote exit (code 1): handleUncleanExit prompts once and stops/suppresses the ping.
		const exitCompleter2 = new PromiseCompleter<{ code: number | null, signal: NodeJS.Signals | null }>();
		internals.processExited = false;
		internals.processExitCompleter = exitCompleter2;
		internals.processExit = exitCompleter2.promise;
		internals.hasShownTerminatedError = false;
		internals.lastShownTerminatedError = undefined;
		internals.hasReportedUncleanExit = false;

		internals.startPing("Custom remote lost message");
		internals.handleExit(1, null);
		internals.handleClose(1, null);
		assert.equal(showWarning.callCount, 1);
		assert.equal(showInfo.callCount, 1);

		await clock.tickAsync(60 * 1000);
		assert.equal(showWarning.callCount, 1);
		assert.equal(showInfo.callCount, 1);
	});

	function setupTimeoutDaemonTest() {
		const clock = sb.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		defer("restore fake timers", () => clock.restore());

		interface TimeoutDaemonInternals {
			isShuttingDown: boolean;
			processExited: boolean;
			hasLoggedDaemonTimeout: boolean;
			daemonInitializedCompleter: PromiseCompleter<void>;
			daemonInitialized: Promise<void>;
			daemonInitializedTimerId?: NodeJS.Timeout;
			additionalPidsToTerminate: number[];
			analytics: { logErrorFlutterDaemonTimeout: (requestMethod: string) => void };
			sendRequest: (method: string, params?: unknown) => Promise<unknown>;
		}
		const internals = daemon as unknown as TimeoutDaemonInternals;
		const originalIsShuttingDown = internals.isShuttingDown;
		const originalProcessExited = internals.processExited;
		const originalHasLoggedDaemonTimeout = internals.hasLoggedDaemonTimeout;
		const originalInitializedCompleter = internals.daemonInitializedCompleter;
		const originalInitialized = internals.daemonInitialized;
		const originalTimerId = internals.daemonInitializedTimerId;
		const originalCapabilitiesVersion = daemon.capabilities.version;
		const originalAdditionalPidsLength = internals.additionalPidsToTerminate.length;
		defer("restore daemon timeout state", () => {
			clearTimeout(internals.daemonInitializedTimerId);
			internals.isShuttingDown = originalIsShuttingDown;
			internals.processExited = originalProcessExited;
			internals.hasLoggedDaemonTimeout = originalHasLoggedDaemonTimeout;
			internals.daemonInitializedCompleter = originalInitializedCompleter;
			internals.daemonInitialized = originalInitialized;
			internals.daemonInitializedTimerId = originalTimerId;
			daemon.capabilities.version = originalCapabilitiesVersion;
			internals.additionalPidsToTerminate.length = originalAdditionalPidsLength;
		});

		const initCompleter = new PromiseCompleter<void>();
		internals.isShuttingDown = false;
		internals.processExited = false;
		internals.hasLoggedDaemonTimeout = false;
		internals.daemonInitializedCompleter = initCompleter;
		internals.daemonInitialized = initCompleter.promise;
		internals.daemonInitializedTimerId = undefined;

		sb.stub(vs.commands, "executeCommand").resolves();
		sb.stub(vs.window, "showWarningMessage").resolves(undefined);
		const logTimeout = sb.stub(internals.analytics, "logErrorFlutterDaemonTimeout");

		return { clock, internals, logTimeout };
	}

	it("times out unresponsive device.enable so daemonInitialized resolves and hang timeout is recorded", async () => {
		const { clock, internals, logTimeout } = setupTimeoutDaemonTest();
		const neverResolves = new PromiseCompleter<unknown>();
		const sendRequestStub = sb.stub(internals, "sendRequest").callsFake((method: string) => {
			if (method === "device.enable" || method === "emulator.getEmulators")
				return neverResolves.promise;
			return Promise.resolve(undefined);
		});

		await daemon.handleMessage(JSON.stringify([{ event: "daemon.connected", params: { version: "0.6.1", pid: 999999 } }]) + "\n");
		await clock.tickAsync(0);

		let emulatorsResolved = false;
		let emulatorsResult: unknown;
		const emulatorsPromise = daemon.getEmulators().then((result) => {
			emulatorsResolved = true;
			emulatorsResult = result;
			return result;
		});
		await clock.tickAsync(0);

		assert.equal(sendRequestStub.calledOnceWithExactly("device.enable"), true);
		assert.equal(emulatorsResolved, false);

		// At 20s, device.enable falls back so initialization proceeds after the 2s settle delay.
		await clock.tickAsync(twentySecondsInMs);
		assert.equal(logTimeout.notCalled, true);
		assert.equal(sendRequestStub.calledWith("emulator.getEmulators"), false);
		assert.equal(emulatorsResolved, false);

		// At 22s, initialization settles and emulator.getEmulators starts its own 20s caller fallback.
		await clock.tickAsync(2000);
		assert.equal(sendRequestStub.calledWith("emulator.getEmulators"), true);
		assert.equal(emulatorsResolved, false);

		// At 42s, getEmulators falls back to [] while both hang timers keep waiting up to 2m.
		await clock.tickAsync(twentySecondsInMs);
		assert.equal(emulatorsResolved, true);
		assert.deepStrictEqual(emulatorsResult, []);
		assert.deepStrictEqual(await emulatorsPromise, []);
		assert.equal(logTimeout.notCalled, true);

		// At 2m total, the hung device.enable request is recorded.
		await clock.tickAsync(twoMinutesInMs - twentySecondsInMs - 2000 - twentySecondsInMs);
		assert.ok(logTimeout.calledOnceWithExactly("device.enable"));
		assert.equal(internals.hasLoggedDaemonTimeout, true);

		// At 142s, emulator.getEmulators's hang timer also fires without recording a duplicate event.
		await clock.tickAsync(twentySecondsInMs + 2000);
		assert.ok(logTimeout.calledOnceWithExactly("device.enable"));
	});

	it("does not record a hang timeout when device.enable responds slowly before hangTimeoutMs", async () => {
		const { clock, internals, logTimeout } = setupTimeoutDaemonTest();
		const deviceEnableCompleter = new PromiseCompleter<unknown>();
		sb.stub(internals, "sendRequest").callsFake((method: string) => {
			if (method === "device.enable")
				return deviceEnableCompleter.promise;
			return Promise.resolve(undefined);
		});

		await daemon.handleMessage(JSON.stringify([{ event: "daemon.connected", params: { version: "0.6.1", pid: 999999 } }]) + "\n");
		await clock.tickAsync(0);

		// Caller fallback allows initialization to finish at 22s.
		await clock.tickAsync(twentySecondsInMs + 2000);
		await internals.daemonInitialized;

		// Slow response arrives before 2m hang threshold.
		deviceEnableCompleter.resolve(undefined);
		await clock.tickAsync(0);

		await clock.tickAsync(twoMinutesInMs);
		assert.equal(logTimeout.notCalled, true);
		assert.equal(internals.hasLoggedDaemonTimeout, false);
	});

	function createIsolatedDaemon() {
		assert.ok(privateApi.createFlutterDaemonForTest, "Expected createFlutterDaemonForTest to be defined");
		const channel = privateApi.getOutputChannel("flutter daemon");
		const appendLine = sb.spy(channel, "appendLine");
		const testDaemon = privateApi.createFlutterDaemonForTest();
		defer("dispose test daemon", () => testDaemon.daemon.dispose());
		const handler = testDaemon.connectMessageHandler();
		defer("dispose daemon message handler", () => handler.dispose());

		const getAppendedDaemonLines = () => {
			const lines = appendLine.getCalls().map((c) => c.args[0]);
			const dividerIndex = lines.lastIndexOf("--");
			return dividerIndex >= 0 ? lines.slice(dividerIndex + 2) : lines;
		};

		return { getAppendedDaemonLines };
	}

	function stubPromptAndShowLog() {
		const existingDocUris = new Set(vs.workspace.textDocuments.map((d) => d.uri.toString()));
		const showWarningMessage = sb.stub(vs.window, "showWarningMessage");
		showWarningMessage.onFirstCall().resolves(showLogAction);
		showWarningMessage.onSecondCall().resolves(undefined);
		const showTextDocument = sb.stub(vs.window, "showTextDocument").resolves(undefined);

		const getShownLogText = (): string => {
			const doc = vs.workspace.textDocuments.find((d) => !existingDocUris.has(d.uri.toString()) && path.basename(fsPath(d.uri)).startsWith("log-"));
			assert.ok(doc, "Expected Show Log to open a log TextDocument");
			const text = doc.getText();
			tryDelete(fsPath(doc.uri));
			return text;
		};

		return { showWarningMessage, showTextDocument, getShownLogText };
	}

	it("logs spawned command, stderr, and exit code on startup failure with flutterAdditionalArgs", async () => {
		await setConfigForTest("dart", "flutterAdditionalArgs", ["--dart-define-from-file=.env"]);
		const stderr = [
			"Could not find an option named \"--dart-define-from-file\".",
			"",
			"Run 'flutter -h' (or 'flutter <command> -h') for available flutter commands and options.",
			"",
		].join("\n");
		const spawn = ChildProcessSpawnStub.flutterDaemon({ exitCode: 64, stderr });
		const { showWarningMessage, showTextDocument, getShownLogText } = stubPromptAndShowLog();
		const { getAppendedDaemonLines } = createIsolatedDaemon();

		await waitForResult(() => showWarningMessage.calledTwice && showTextDocument.calledOnce);

		assert.equal(spawn.calls.length, 1);
		assert.equal(ChildProcessSpawnStub.includesArg(spawn.calls[0].args, "--dart-define-from-file=.env"), true);
		assert.equal(ChildProcessSpawnStub.includesArg(spawn.calls[0].args, "daemon"), true);

		const lines = getAppendedDaemonLines();
		assert.equal(lines[0].startsWith("Spawning ") && lines[0].includes("--dart-define-from-file=.env") && lines[0].includes("daemon"), true);
		assert.deepStrictEqual(lines.slice(1), [
			"[ERR] Could not find an option named \"--dart-define-from-file\".",
			"",
			"[ERR] Run 'flutter -h' (or 'flutter <command> -h') for available flutter commands and options.",
			"[ERR] Process exited with code 64",
		]);

		const logText = getShownLogText();
		assert.equal(logText.includes("Spawning ") && logText.includes("--dart-define-from-file=.env"), true);
		assert.equal(logText.includes("Could not find an option named \"--dart-define-from-file\"."), true);
		assert.equal(logText.includes("terminated! 64, null"), true);
	});

	it("flushes chunked stderr and trailing stdout/stderr when close arrives after exit", async () => {
		const spawn = ChildProcessSpawnStub.flutterDaemon({ manual: true });
		const { showWarningMessage, showTextDocument, getShownLogText } = stubPromptAndShowLog();
		const { getAppendedDaemonLines } = createIsolatedDaemon();
		const proc = spawn.processes[0];

		proc.emit("exit", 64, null);
		assert.equal(showWarningMessage.notCalled, true);

		proc.stderr.emit("data", Buffer.from("Could not "));
		proc.stderr.emit("data", Buffer.from("find option\r"));
		proc.stderr.emit("data", Buffer.from("\ntrailing stderr"));
		proc.stdout.emit("data", Buffer.from("unhandled stdout without newline"));
		proc.emit("close", 64, null);

		await waitForResult(() => showWarningMessage.calledTwice && showTextDocument.calledOnce);

		const lines = getAppendedDaemonLines();
		assert.equal(lines.includes("[ERR] Could not find option"), true);
		assert.equal(lines.includes("[ERR] trailing stderr"), true);
		assert.equal(lines.includes("unhandled stdout without newline"), true);
		assert.equal(lines.includes("[ERR] Process exited with code 64"), true);

		const logText = getShownLogText();
		assert.equal(logText.includes("terminated! 64, null"), true);
		assert.equal(logText.includes("Could not "), true);
		assert.equal(logText.includes("trailing stderr"), true);
		assert.equal(logText.includes("unhandled stdout without newline"), true);
	});

	it("reports unclean exit after fallback timeout if close is delayed and avoids duplicate report when close later fires", async () => {
		const clock = sb.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		defer("restore fake timers", () => clock.restore());

		const spawn = ChildProcessSpawnStub.flutterDaemon({ manual: true });
		const showWarningMessage = sb.stub(vs.window, "showWarningMessage").resolves(undefined);
		const { getAppendedDaemonLines } = createIsolatedDaemon();
		const proc = spawn.processes[0];

		proc.stdout.emit("data", Buffer.from("partial stdout"));
		proc.stderr.emit("data", Buffer.from("partial error"));
		proc.emit("exit", 1, null);
		assert.equal(showWarningMessage.notCalled, true);

		await clock.tickAsync(999);
		assert.equal(showWarningMessage.notCalled, true);

		await clock.tickAsync(1);
		assert.equal(showWarningMessage.callCount, 1);

		const linesAfterTimeout = getAppendedDaemonLines();
		assert.equal(linesAfterTimeout.includes("partial stdout"), true);
		assert.equal(linesAfterTimeout.includes("[ERR] partial error"), true);
		assert.equal(linesAfterTimeout.filter((l) => l === "[ERR] Process exited with code 1").length, 1);

		proc.emit("close", 1, null);
		assert.equal(showWarningMessage.callCount, 1);
		const linesAfterClose = getAppendedDaemonLines();
		assert.equal(linesAfterClose.filter((l) => l === "partial stdout").length, 1);
		assert.equal(linesAfterClose.filter((l) => l === "[ERR] Process exited with code 1").length, 1);
	});

	it("logs process spawn errors to the output channel and at error level", async () => {
		ChildProcessSpawnStub.flutterDaemon({ error: new Error("spawn ENOENT") });
		const loggerErrorSpy = sb.spy(privateApi.logger, "error");
		const { getAppendedDaemonLines } = createIsolatedDaemon();

		await waitForResult(() => getAppendedDaemonLines().includes("[ERR] Process errored! Error: spawn ENOENT"));

		assert.equal(loggerErrorSpy.calledWithExactly("Process errored! Error: spawn ENOENT", LogCategory.FlutterDaemon), true);
	});
});
