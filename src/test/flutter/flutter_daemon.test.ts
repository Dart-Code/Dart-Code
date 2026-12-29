import { strict as assert } from "assert";
import * as path from "path";
import * as vs from "vscode";
import { flutterPath, showLogAction, tenMinutesInMs, twentySecondsInMs, twoMinutesInMs } from "../../shared/constants";
import { LogCategory } from "../../shared/enums";
import * as f from "../../shared/flutter/daemon_interfaces";
import { PromiseCompleter } from "../../shared/utils";
import { fsPath } from "../../shared/utils/fs";
import { InternalExtensionApi } from "../../shared/vscode/interfaces";
import { activate, defer, fakeCancellationToken, privateApi, sb, setConfigForTest, tryDelete, waitForResult } from "../helpers";
import { ChildProcessSpawnStub } from "../mocks/child_process_spawn_stub";
import { emulatedAndroidMobile } from "./flutter_test_devices";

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

	it("shows an upgrade warning when Flutter is reported as out of date", async () => {
		const showWarningMessage = sb.stub(vs.window, "showWarningMessage");
		showWarningMessage.onFirstCall().resolves("Upgrade Flutter");
		showWarningMessage.onSecondCall().resolves(undefined);
		const executeCommand = sb.stub(vs.commands, "executeCommand").resolves();

		await daemon.handleMessage("WARNING: Your installation of Flutter is 42 days old\n");

		assert.deepStrictEqual(showWarningMessage.firstCall.args, ["Your installation of Flutter is 42 days old.", "Upgrade Flutter"]);
		assert.ok(executeCommand.calledOnceWithExactly("flutter.upgrade"));

		await daemon.handleMessage("WARNING: Your installation of Flutter is 100 days old\n");

		assert.deepStrictEqual(showWarningMessage.secondCall.args, ["Your installation of Flutter is 100 days old.", "Upgrade Flutter"]);
		assert.equal(executeCommand.callCount, 1);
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

	it("reuses the active startup progress notification for subsequent startup messages", async () => {
		const report = sb.stub();
		// eslint-disable-next-line @typescript-eslint/require-await -- Keep exceptions async.
		const withProgress = sb.stub(vs.window, "withProgress").callsFake(async (_options, task) => {
			void task({ report }, fakeCancellationToken);
			return undefined;
		});

		await daemon.handleMessage("Building flutter tool\n");
		await daemon.handleMessage("Downloading Dart SDK\n");

		assert.equal(withProgress.calledOnce, true);
		assert.equal(report.callCount, 2);
		assert.deepStrictEqual(report.firstCall.args, [{ message: "Building flutter tool\n" }]);
		assert.deepStrictEqual(report.secondCall.args, [{ message: "Downloading Dart SDK\n" }]);
	});

	it("does not surface the normal device daemon startup banner as progress", async () => {
		const withProgress = sb.stub(vs.window, "withProgress");

		await daemon.handleMessage("Starting device daemon\n");

		assert.equal(withProgress.notCalled, true);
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
			daemonResponsiveCompleter: PromiseCompleter<void>;
			daemonResponsive: Promise<void>;
			pingIntervalId?: NodeJS.Timeout;
			process?: { stdin: NodeJS.WritableStream };
		}
		const internals = daemon as unknown as DaemonInternals;
		const originalIsShuttingDown = internals.isShuttingDown;
		const originalCompleter = internals.daemonInitializedCompleter;
		const originalInitialized = internals.daemonInitialized;
		const originalTimerId = internals.daemonInitializedTimerId;
		const originalResponsiveCompleter = internals.daemonResponsiveCompleter;
		const originalResponsive = internals.daemonResponsive;
		const originalPingIntervalId = internals.pingIntervalId;
		defer("restore daemon shutdown state", () => {
			clearTimeout(internals.daemonInitializedTimerId);
			internals.isShuttingDown = originalIsShuttingDown;
			internals.daemonInitializedCompleter = originalCompleter;
			internals.daemonInitialized = originalInitialized;
			internals.daemonInitializedTimerId = originalTimerId;
			internals.daemonResponsiveCompleter = originalResponsiveCompleter;
			internals.daemonResponsive = originalResponsive;
			internals.pingIntervalId = originalPingIntervalId;
		});

		const pendingCompleter = new PromiseCompleter<void>();
		const responsiveCompleter = new PromiseCompleter<void>();
		internals.isShuttingDown = false;
		internals.daemonInitializedCompleter = pendingCompleter;
		internals.daemonInitialized = pendingCompleter.promise;
		internals.daemonInitializedTimerId = setTimeout(() => pendingCompleter.resolve(), 60000).unref();
		internals.daemonResponsiveCompleter = responsiveCompleter;
		internals.daemonResponsive = responsiveCompleter.promise;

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
			processExited: boolean;
			processExitCompleter: PromiseCompleter<{ code: number | null, signal: NodeJS.Signals | null }>;
			processExit: Promise<{ code: number | null, signal: NodeJS.Signals | null }>;
			hasShownTerminatedError: boolean;
			lastShownTerminatedError?: number;
			startPing: (customMessage?: string) => void;
			handleExit: (code: number | null, signal: NodeJS.Signals | null) => void;
			handleClose: (code: number | null, signal: NodeJS.Signals | null) => void;
		}
		ChildProcessSpawnStub.flutterDaemon({ manual: true });
		const { daemon: testDaemon } = createIsolatedDaemon();
		const internals = testDaemon as unknown as PingDaemonInternals;

		const showInfo = sb.stub(vs.window, "showInformationMessage").resolves(undefined);
		const showWarning = sb.stub(vs.window, "showWarningMessage").resolves(undefined);

		// 1. Clean remote exit (code 0): pre-exit startup requests settle quietly, and next ping reports lost connection once.
		const startupEmulatorsPromise = testDaemon.getEmulators();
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
			daemonResponsiveCompleter: PromiseCompleter<void>;
			daemonResponsive: Promise<void>;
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
		const originalResponsiveCompleter = internals.daemonResponsiveCompleter;
		const originalResponsive = internals.daemonResponsive;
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
			internals.daemonResponsiveCompleter = originalResponsiveCompleter;
			internals.daemonResponsive = originalResponsive;
			daemon.capabilities.version = originalCapabilitiesVersion;
			internals.additionalPidsToTerminate.length = originalAdditionalPidsLength;
		});

		const initCompleter = new PromiseCompleter<void>();
		const responsiveCompleter = new PromiseCompleter<void>();
		internals.isShuttingDown = false;
		internals.processExited = false;
		internals.hasLoggedDaemonTimeout = false;
		internals.daemonInitializedCompleter = initCompleter;
		internals.daemonInitialized = initCompleter.promise;
		internals.daemonInitializedTimerId = undefined;
		internals.daemonResponsiveCompleter = responsiveCompleter;
		internals.daemonResponsive = responsiveCompleter.promise;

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

	function createIsolatedDaemon(options?: { isolateLogger?: boolean; portFromLocalExtension?: number }) {
		assert.ok(privateApi.createFlutterDaemonForTest, "Expected createFlutterDaemonForTest to be defined");
		const channel = privateApi.getOutputChannel("flutter daemon");
		const loggedLines = spyDaemonLogLines(channel);
		const testDaemon = privateApi.createFlutterDaemonForTest(options);
		defer("dispose test daemon", () => testDaemon.dispose());

		const getAppendedDaemonLines = () => {
			const lines = loggedLines();
			if (!options?.isolateLogger)
				return lines;
			const dividerIndex = lines.lastIndexOf("--");
			return dividerIndex >= 0 ? lines.slice(dividerIndex + 2) : lines;
		};

		return { daemon: testDaemon.daemon, dispose: () => testDaemon.dispose(), getAppendedDaemonLines };
	}

	/**
	 * Simulates a daemon connection handshake (`daemon.connected` with `pid`, followed by a
	 * `device.enable` response), disposes the daemon, and returns spies for `process.kill`
	 * and the spawned child process's `kill()`.
	 */
	async function connectAndDisposeDaemon(spawn: ChildProcessSpawnStub, pid: number, options?: { portFromLocalExtension?: number }) {
		sb.stub(vs.commands, "executeCommand").resolves();
		const processKillStub = sb.stub(process, "kill").callThrough().withArgs(pid).returns(true);
		const { daemon: testDaemon, dispose } = createIsolatedDaemon(options);
		const proc = spawn.processes[0];
		assert.ok(proc, "Expected daemon process to have been spawned");
		const procKillSpy = sb.spy(proc, "kill");

		proc.stdout.emit("data", Buffer.from(`${JSON.stringify([{ event: "daemon.connected", params: { version: "0.6.1", pid } }])}\n`));
		await waitForResult(() => testDaemon.capabilities.version === "0.6.1");

		// Acknowledge device.enable so its startup timeout timers clear cleanly.
		proc.stdout.emit("data", Buffer.from(`${JSON.stringify([{ id: "1" }])}\n`));
		await dispose();

		return { procKillSpy, processKillStub };
	}

	function stubPromptAndShowLog() {
		const existingDocUris = new Set(vs.workspace.textDocuments.map((d) => d.uri.toString()));
		const showWarningMessage = sb.stub(vs.window, "showWarningMessage");
		showWarningMessage.onFirstCall().resolves(showLogAction);
		showWarningMessage.onSecondCall().resolves(undefined);
		const showTextDocument = sb.stub(vs.window, "showTextDocument").resolves(undefined);
		const findShownLogDocs = () => vs.workspace.textDocuments.filter((d) => !existingDocUris.has(d.uri.toString()) && path.basename(fsPath(d.uri)).startsWith("log-"));
		defer("Delete shown log file", () => findShownLogDocs().forEach((doc) => tryDelete(fsPath(doc.uri))));

		const getShownLogText = (): string => {
			const doc = findShownLogDocs()[0];
			assert.ok(doc, "Expected Show Log to open a log TextDocument");
			return doc.getText();
		};

		return { showWarningMessage, showTextDocument, getShownLogText };
	}

	it("logs stderr and termination error on startup failure with flutterAdditionalArgs", async () => {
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

		assert.equal(
			showWarningMessage.firstCall.args[0],
			"The Flutter Daemon failed to start. Please review the log and check your [dart.flutterAdditionalArgs](command:workbench.action.openSettings?%22@id:dart.flutterAdditionalArgs%22) setting.",
		);
		assert.equal(spawn.calls.length, 1);
		assert.equal(ChildProcessSpawnStub.includesArg(spawn.calls[0].args, "--dart-define-from-file=.env"), true);
		assert.equal(ChildProcessSpawnStub.includesArg(spawn.calls[0].args, "daemon"), true);

		const lines = getAppendedDaemonLines();
		assert.equal(lines.length, 4);
		assert.deepStrictEqual(lines.slice(0, 3), [
			"[ERR] Could not find an option named \"--dart-define-from-file\".",
			"",
			"[ERR] Run 'flutter -h' (or 'flutter <command> -h') for available flutter commands and options.",
		]);
		assert.equal(lines[3].startsWith("[ERR] Process ") && lines[3].endsWith("terminated! 64, null"), true);

		const logText = getShownLogText();
		assert.equal(logText.includes("Spawning ") && logText.includes("--dart-define-from-file=.env"), true);
		assert.equal(logText.includes("Could not find an option named \"--dart-define-from-file\"."), true);
		assert.equal(logText.includes("terminated! 64, null"), true);
	});

	it("waits for close to flush late stderr and unterminated stdout before prompting to reload", async () => {
		const spawn = ChildProcessSpawnStub.flutterDaemon({ manual: true });
		const { showWarningMessage, showTextDocument, getShownLogText } = stubPromptAndShowLog();
		const { getAppendedDaemonLines } = createIsolatedDaemon();
		const proc = spawn.processes[0];

		proc.emit("exit", 64, null);
		assert.equal(showWarningMessage.notCalled, true);

		proc.stderr.emit("data", Buffer.from("late stderr error\n"));
		proc.stdout.emit("data", Buffer.from("unhandled stdout without newline"));
		proc.emit("close", 64, null);

		await waitForResult(() => showWarningMessage.calledTwice && showTextDocument.calledOnce);

		assert.equal(
			showWarningMessage.firstCall.args[0],
			"The Flutter Daemon failed to start. Please review the log and file an issue on GitHub.",
		);
		const lines = getAppendedDaemonLines();
		assert.equal(lines.includes("[ERR] late stderr error"), true);
		assert.equal(lines.includes("unhandled stdout without newline"), false);
		assert.equal(lines.some((l) => l.startsWith("[ERR] Process ") && l.endsWith("terminated! 64, null")), true);

		const logText = getShownLogText();
		assert.equal(logText.includes("terminated! 64, null"), true);
		assert.equal(logText.includes("late stderr error"), true);
		assert.equal(logText.includes("unhandled stdout without newline"), true);
	});

	it("logs process spawn errors to the output channel and at error level", async () => {
		ChildProcessSpawnStub.flutterDaemon({ error: new Error("spawn ENOENT") });
		sb.stub(vs.window, "showWarningMessage").resolves(undefined);
		const loggerErrorSpy = sb.spy(privateApi.logger, "error");
		const { getAppendedDaemonLines } = createIsolatedDaemon();

		await waitForResult(() => getAppendedDaemonLines().includes("[ERR] Process errored! Error: spawn ENOENT"));

		assert.equal(loggerErrorSpy.calledWithExactly("Process errored! Error: spawn ENOENT", LogCategory.FlutterDaemon), true);
	});

	it("settles processExit and initialization callers on async spawn errors for local daemon", async () => {
		ChildProcessSpawnStub.flutterDaemon({ error: Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" }) });
		const showWarning = sb.stub(vs.window, "showWarningMessage").resolves(undefined);
		const { daemon: localDaemon } = createIsolatedDaemon();

		const localEmulatorsPromise = localDaemon.getEmulators();
		const localPlatformsPromise = localDaemon.getSupportedPlatforms("/fake/project");

		assert.deepStrictEqual(await localDaemon.processExit, { code: -2, signal: null });
		assert.deepStrictEqual(await localEmulatorsPromise, []);
		assert.deepStrictEqual(await localPlatformsPromise, { platforms: [], platformTypes: {} });
		await waitForResult(() => showWarning.calledOnce);
		assert.equal(
			showWarning.firstCall.args[0],
			"The Flutter Daemon failed to start. Please review the log and file an issue on GitHub.",
		);
	});

	it("settles processExit and initialization callers and clears ping timer on async spawn errors for remote daemon", async () => {
		const clock = sb.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
		defer("restore fake timers", () => clock.restore());
		ChildProcessSpawnStub.nc({ error: Object.assign(new Error("spawn nc ENOENT"), { code: "ENOENT" }) });
		const showWarning = sb.stub(vs.window, "showWarningMessage").resolves(undefined);
		const showError = sb.stub(vs.window, "showErrorMessage").resolves(undefined);
		const showInfo = sb.stub(vs.window, "showInformationMessage").resolves(undefined);

		const { daemon: remoteDaemon } = createIsolatedDaemon({ portFromLocalExtension: 34051 });
		const remoteEmulatorsPromise = remoteDaemon.getEmulators();

		assert.deepStrictEqual(await remoteDaemon.processExit, { code: -2, signal: null });
		assert.deepStrictEqual(await remoteEmulatorsPromise, []);
		await waitForResult(() => showError.calledOnce && showWarning.calledOnce);
		assert.ok((showError.firstCall.args[0] as string).includes("Remote daemon startup had an error"));

		await clock.tickAsync(60 * 1000);
		assert.equal(showInfo.called, false);
	});

	it("waits for close and triggers unclean-exit recovery when local daemon is killed by a signal during startup", async () => {
		const spawn = ChildProcessSpawnStub.flutterDaemon({ manual: true });
		const { showWarningMessage, showTextDocument, getShownLogText } = stubPromptAndShowLog();
		const { daemon: localDaemon, getAppendedDaemonLines } = createIsolatedDaemon();
		const proc = spawn.processes[0];

		const localEmulatorsPromise = localDaemon.getEmulators();
		const localPlatformsPromise = localDaemon.getSupportedPlatforms("/fake/project");

		proc.signalCode = "SIGKILL";
		proc.emit("exit", null, "SIGKILL");
		assert.equal(showWarningMessage.notCalled, true);
		assert.deepStrictEqual(await localEmulatorsPromise, []);
		assert.deepStrictEqual(await localPlatformsPromise, { platforms: [], platformTypes: {} });

		proc.stderr.emit("data", Buffer.from("late stderr before close\n"));
		proc.stdout.emit("data", Buffer.from("unterminated stdout before close"));
		proc.emit("close", null, "SIGKILL");

		await waitForResult(() => showWarningMessage.calledTwice && showTextDocument.calledOnce);
		assert.equal(
			showWarningMessage.firstCall.args[0],
			"The Flutter Daemon failed to start. Please review the log and file an issue on GitHub.",
		);
		const lines = getAppendedDaemonLines();
		assert.equal(lines.includes("[ERR] late stderr before close"), true);
		assert.equal(lines.some((l) => l.startsWith("[ERR] Process ") && l.endsWith("terminated! null, SIGKILL")), true);

		const logText = getShownLogText();
		assert.equal(logText.includes("terminated! null, SIGKILL"), true);
		assert.equal(logText.includes("late stderr before close"), true);
		assert.equal(logText.includes("unterminated stdout before close"), true);
	});

	it("triggers terminated reload prompt when local daemon is killed by a signal after startup", async () => {
		sb.stub(vs.commands, "executeCommand").resolves();
		const spawn = ChildProcessSpawnStub.flutterDaemon({ manual: true });
		const showWarning = sb.stub(vs.window, "showWarningMessage").resolves(undefined);
		const { daemon: localDaemon, getAppendedDaemonLines } = createIsolatedDaemon();
		const proc = spawn.processes[0];

		// dispose() unconditionally calls process.kill() on recorded additionalPidsToTerminate, even after exit.
		sb.stub(process, "kill").callThrough().withArgs(999998).returns(true);
		proc.stdout.emit("data", Buffer.from(`${JSON.stringify([{ event: "daemon.connected", params: { version: "0.6.1", pid: 999998 } }])}\n`));
		await waitForResult(() => localDaemon.capabilities.version === "0.6.1");
		proc.stdout.emit("data", Buffer.from(`${JSON.stringify([{ id: "1" }])}\n`));

		proc.signalCode = "SIGKILL";
		proc.emit("exit", null, "SIGKILL");
		proc.emit("close", null, "SIGKILL");

		await waitForResult(() => showWarning.calledOnce);
		assert.equal(
			showWarning.firstCall.args[0],
			"The Flutter Daemon has terminated. Please review the log and file an issue on GitHub.",
		);
		assert.equal(getAppendedDaemonLines().some((l) => l.startsWith("[ERR] Process ") && l.endsWith("terminated! null, SIGKILL")), true);
	});

	it("clears ping timer on exit and triggers unclean-exit recovery on close when remote daemon is killed by a signal", async () => {
		const clock = sb.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
		defer("restore fake timers", () => clock.restore());
		const spawn = ChildProcessSpawnStub.nc({ manual: true });
		const showWarning = sb.stub(vs.window, "showWarningMessage").resolves(undefined);
		const showInfo = sb.stub(vs.window, "showInformationMessage").resolves(undefined);
		const { daemon: remoteDaemon, getAppendedDaemonLines } = createIsolatedDaemon({ portFromLocalExtension: 34051 });
		const proc = spawn.processes[0];

		const remoteEmulatorsPromise = remoteDaemon.getEmulators();

		proc.signalCode = "SIGKILL";
		proc.emit("exit", null, "SIGKILL");
		assert.deepStrictEqual(await remoteEmulatorsPromise, []);
		assert.equal(showWarning.called, false);

		// Confirm ping timer was already cleared between `exit` and `close`.
		await clock.tickAsync(60 * 1000);
		assert.equal(showInfo.called, false);
		assert.equal(showWarning.called, false);

		proc.emit("close", null, "SIGKILL");
		await waitForResult(() => showWarning.calledOnce);
		assert.equal(
			showWarning.firstCall.args[0],
			"The Flutter Daemon failed to start. Please review the log and file an issue on GitHub.",
		);
		assert.equal(getAppendedDaemonLines().some((l) => l.startsWith("[ERR] Process ") && l.endsWith("terminated! null, SIGKILL")), true);

		await clock.tickAsync(60 * 1000);
		assert.equal(showInfo.called, false);
	});

	it("does not prompt or log error severity when disposed daemon exits via SIGTERM", async () => {
		const spawn = ChildProcessSpawnStub.flutterDaemon({ manual: true });
		const showWarning = sb.stub(vs.window, "showWarningMessage").resolves(undefined);
		const loggerErrorSpy = sb.spy(privateApi.logger, "error");
		const loggerInfoSpy = sb.spy(privateApi.logger, "info");
		const { dispose, getAppendedDaemonLines } = createIsolatedDaemon();
		const proc = spawn.processes[0];

		await dispose();
		proc.signalCode = "SIGTERM";
		proc.emit("exit", null, "SIGTERM");
		proc.emit("close", null, "SIGTERM");

		assert.equal(showWarning.called, false);
		assert.equal(getAppendedDaemonLines().some((l) => l.includes("terminated! null, SIGTERM")), false);
		assert.equal(loggerErrorSpy.getCalls().some((c) => String(c.args[0]).includes("terminated! null, SIGTERM")), false);
		assert.equal(loggerInfoSpy.getCalls().some((c) => String(c.args[0]).includes("terminated! null, SIGTERM") && c.args[1] === LogCategory.FlutterDaemon), true);
	});

	it("logs synchronous spawn errors to the output channel", () => {
		const syncError = new Error("Process argument contains unsupported control characters (CR, LF, or NUL) for Windows batch execution.");
		ChildProcessSpawnStub.flutterDaemon({ syncError });
		const { getAppendedDaemonLines } = createIsolatedDaemon({ isolateLogger: true });

		const lines = getAppendedDaemonLines();
		assert.equal(lines.includes(`[ERR] Failed to spawn process! ${String(syncError)}`), true);
		assert.equal(lines.includes(`[ERR] Process errored! ${String(syncError)}`), true);
	});

	it("does not track or kill remote daemon PID locally when connected via portFromLocalExtension", async () => {
		const spawn = ChildProcessSpawnStub.nc({ manual: true });

		const { procKillSpy, processKillStub } = await connectAndDisposeDaemon(spawn, 91123, { portFromLocalExtension: 34051 });

		spawn.assertCalls([{ cwd: undefined, bin: "nc", args: ["localhost", "34051"] }]);
		assert.equal(processKillStub.called, false);
		assert.equal(procKillSpy.calledOnce, true);
	});

	it("does not track or kill remote daemon PID locally when connected via forceFlutterWorkspace and dart.daemonPort", async () => {
		sb.stub(privateApi.workspaceContext, "config").value({ ...privateApi.workspaceContext.config, forceFlutterWorkspace: true });
		sb.stub(privateApi.config, "daemonPort").get(() => 42945);
		const spawn = ChildProcessSpawnStub.nc({ manual: true });

		const { procKillSpy, processKillStub } = await connectAndDisposeDaemon(spawn, 91179);

		spawn.assertCalls([{ cwd: undefined, bin: "nc", args: ["localhost", "42945"] }]);
		assert.equal(processKillStub.called, false);
		assert.equal(procKillSpy.calledOnce, true);
	});

	it("tracks and kills local daemon PID on dispose", async () => {
		const spawn = ChildProcessSpawnStub.flutterDaemon({ manual: true });

		const { procKillSpy, processKillStub } = await connectAndDisposeDaemon(spawn, 91123);

		assert.equal(spawn.calls.length, 1);
		assert.equal(processKillStub.calledOnceWithExactly(91123), true);
		assert.equal(procKillSpy.calledOnce, true);
	});

	it("prompts to reload once and rethrows when writing a daemon request fails", async () => {
		const spawn = ChildProcessSpawnStub.flutterDaemon({ manual: true });
		// FlutterDaemon.sendMessage omits severity, so promptToReloadExtension uses showInformationMessage.
		const showInfo = sb.stub(vs.window, "showInformationMessage").resolves(undefined);
		const showWarning = sb.stub(vs.window, "showWarningMessage").resolves(undefined);
		const { daemon: localDaemon } = createIsolatedDaemon();
		const proc = spawn.processes[0];
		sb.stub(proc.stdin, "write").throws(new Error("write EPIPE"));

		await assert.rejects(Promise.resolve(localDaemon.serveDevTools()), /write EPIPE/);
		assert.equal(showInfo.calledOnce, true);
		assert.equal(showInfo.firstCall.args[0], "The Flutter Daemon has terminated.");
		assert.equal(showWarning.notCalled, true);

		await assert.rejects(Promise.resolve(localDaemon.serveDevTools()), /write EPIPE/);
		assert.equal(showInfo.calledOnce, true);

		proc.exitCode = 1;
		proc.emit("exit", 1, null);
		proc.emit("close", 1, null);
		assert.equal(showWarning.notCalled, true);
		assert.equal(showInfo.calledOnce, true);
	});

	it("prompts once per 10-minute window when requests are sent after the daemon exits", async () => {
		// Start at a non-zero timestamp because showTerminatedError checks truthiness of lastShownTerminatedError.
		const clock = sb.useFakeTimers({ now: 1_000_000, toFake: ["Date"] });
		defer("restore fake timers", () => clock.restore());
		const spawn = ChildProcessSpawnStub.flutterDaemon({ manual: true });
		const showWarning = sb.stub(vs.window, "showWarningMessage").resolves(undefined);
		const { daemon: localDaemon } = createIsolatedDaemon();
		const proc = spawn.processes[0];

		proc.exitCode = 0;
		proc.emit("exit", 0, null);
		proc.emit("close", 0, null);
		assert.equal(showWarning.notCalled, true);

		await assert.rejects(Promise.resolve(localDaemon.getEmulators()), /process has already exited/);
		assert.equal(showWarning.calledOnce, true);
		assert.equal(
			showWarning.firstCall.args[0],
			"The Flutter Daemon is not running. Please review the log and file an issue on GitHub.",
		);

		clock.tick(tenMinutesInMs - 1);
		await assert.rejects(Promise.resolve(localDaemon.getEmulators()), /process has already exited/);
		assert.equal(showWarning.calledOnce, true);

		clock.tick(1);
		await assert.rejects(Promise.resolve(localDaemon.getEmulators()), /process has already exited/);
		assert.equal(showWarning.calledTwice, true);

		await localDaemon.shutdown();
		clock.tick(tenMinutesInMs);
		await assert.rejects(Promise.resolve(localDaemon.serveDevTools()), /process has already exited/);
		assert.equal(showWarning.calledTwice, true);
	});

	it("records local daemon PID but skips initialization for daemon.connected during shutdown", async () => {
		const spawn = ChildProcessSpawnStub.flutterDaemon({ manual: true });
		// daemon.connected records the PID before checking isShuttingDown, so stub process.kill for teardown.
		const processKillStub = sb.stub(process, "kill").callThrough().withArgs(999997).returns(true);
		const { daemon: localDaemon, dispose } = createIsolatedDaemon();
		const writeSpy = sb.spy(spawn.processes[0].stdin, "write");

		await localDaemon.shutdown();
		await localDaemon.handleMessage(`${JSON.stringify([{ event: "daemon.connected", params: { version: "0.6.1", pid: 999997 } }])}\n`);
		await dispose();

		assert.equal(processKillStub.calledOnceWithExactly(999997), true);
		assert.equal(localDaemon.capabilities.version, "0.0.0");
		assert.equal(writeSpy.notCalled, true);
	});

	it("forwards emulator, DevTools, and device.removed protocol messages", async () => {
		const spawn = ChildProcessSpawnStub.flutterDaemon({ manual: true });
		const { daemon: localDaemon } = createIsolatedDaemon();
		const proc = spawn.processes[0];

		const recordedRequests: Array<{ id: string; method: string; params?: unknown }> = [];
		let stdinBuffer = "";
		proc.stdin.on("data", (chunk: Buffer | string) => {
			stdinBuffer += chunk.toString();
			const lines = stdinBuffer.split(/\r?\n/);
			stdinBuffer = lines.pop() ?? "";
			for (const line of lines) {
				if (!line.trim())
					continue;
				const parsed = JSON.parse(line) as Array<{ id: string; method: string; params?: unknown }>;
				for (const req of parsed) {
					recordedRequests.push(req);
					let response: Record<string, unknown>;
					if (req.method === "emulator.create")
						response = { id: req.id, result: { success: true, emulatorName: "my_avd", error: "" } };
					else if (req.method === "devtools.serve")
						response = { id: req.id, result: { host: "127.0.0.1", port: "9100" } };
					else
						response = { id: req.id };
					proc.stdout.emit("data", Buffer.from(`${JSON.stringify([response])}\n`));
				}
			}
		});

		await localDaemon.launchEmulator("pixel_7", true);
		const created = await localDaemon.createEmulator("my_avd");
		const devTools = await localDaemon.serveDevTools();

		assert.deepStrictEqual(
			recordedRequests.map(({ method, params }) => ({ method, params })),
			[
				{ method: "emulator.launch", params: { emulatorId: "pixel_7", coldBoot: true } },
				{ method: "emulator.create", params: { name: "my_avd" } },
				{ method: "devtools.serve", params: undefined },
			],
		);
		assert.deepStrictEqual(created, { success: true, emulatorName: "my_avd", error: "" });
		assert.deepStrictEqual(devTools, { host: "127.0.0.1", port: "9100" });

		const removedDevices: f.Device[] = [];
		const sub = localDaemon.registerForDeviceRemoved((d) => removedDevices.push(d));
		defer("dispose device removed sub", () => sub.dispose());

		proc.stdout.emit("data", Buffer.from(`${JSON.stringify([{ event: "device.removed", params: emulatedAndroidMobile }])}\n`));
		await waitForResult(() => removedDevices.length === 1);
		assert.deepStrictEqual(removedDevices, [emulatedAndroidMobile]);
	});

	describe("daemon message handler", () => {
		async function sendDaemonNotification(event: string, params: Record<string, unknown>): Promise<void> {
			await daemon.handleMessage(`${JSON.stringify([{ event, params }])}\n`);
		}

		it("routes daemon.log events to the flutter daemon output channel and only reveals it for known actionable errors", async () => {
			const channel = privateApi.getOutputChannel("flutter daemon");
			const loggedLines = spyDaemonLogLines(channel);
			const show = sb.stub(channel, "show");

			await sendDaemonNotification("daemon.log", { error: false, log: "Device scan complete" });
			await sendDaemonNotification("daemon.log", { error: false, log: "Android emulator stderr ignored when not an error" });
			await sendDaemonNotification("daemon.log", { error: true, log: "adb: device offline" });
			await sendDaemonNotification("daemon.log", { error: true, log: "" });
			assert.equal(show.called, false);

			await sendDaemonNotification("daemon.log", { error: true, log: "Android emulator stderr: failed to start" });

			assert.deepStrictEqual(
				loggedLines(),
				[
					"Device scan complete",
					"Android emulator stderr ignored when not an error",
					"[ERR] adb: device offline",
					"",
					"[ERR] Android emulator stderr: failed to start",
				],
			);
			assert.equal(show.calledOnceWithExactly(true), true);
		});

		it("routes daemon.logMessage events with level prefixes and only reveals output for known actionable errors", async () => {
			const channel = privateApi.getOutputChannel("flutter daemon");
			const loggedLines = spyDaemonLogLines(channel);
			const show = sb.stub(channel, "show");

			await sendDaemonNotification("daemon.logMessage", { level: "info", message: "Daemon ready" });
			await sendDaemonNotification("daemon.logMessage", { level: "warning", message: "Slow device response" });
			await sendDaemonNotification("daemon.logMessage", { level: "error", message: "Transient tooling error" });
			assert.equal(show.called, false);

			await sendDaemonNotification("daemon.logMessage", { level: "error", message: "Emulator requires hardware acceleration" });
			assert.equal(show.callCount, 1);

			await sendDaemonNotification("daemon.logMessage", { level: "error", message: "Address these issues and try again." });

			assert.deepStrictEqual(
				loggedLines(),
				[
					"Daemon ready",
					"[WARN]Slow device response",
					"[ERR] Transient tooling error",
					"[ERR] Emulator requires hardware acceleration",
					"[ERR] Address these issues and try again.",
				],
			);
			assert.equal(show.callCount, 2);
			assert.equal(show.alwaysCalledWithExactly(true), true);
		});

		it("displays daemon.showMessage notifications by level, formats titles, and warns on unexpected levels", async () => {
			const showInfo = sb.stub(vs.window, "showInformationMessage").resolves(undefined);
			const showWarning = sb.stub(vs.window, "showWarningMessage").resolves(undefined);
			const showError = sb.stub(vs.window, "showErrorMessage").resolves(undefined);
			const warnSpy = sb.spy(privateApi.logger, "warn");

			await sendDaemonNotification("daemon.showMessage", { level: "info", title: "  Flutter update ", message: "Version 3.30 is available." });
			await sendDaemonNotification("daemon.showMessage", { level: "warning", title: "Device warning. ", message: "Reconnect the cable." });
			await sendDaemonNotification("daemon.showMessage", { level: "error", title: "Daemon failure", message: "Unable to connect." });
			await sendDaemonNotification("daemon.showMessage", { level: "unexpected", title: "Ignored", message: "Unknown level." });

			assert.equal(showInfo.calledOnceWithExactly("Flutter update. Version 3.30 is available."), true);
			assert.equal(showWarning.calledOnceWithExactly("Device warning. Reconnect the cable."), true);
			assert.equal(showError.calledOnceWithExactly("Daemon failure. Unable to connect."), true);
			assert.equal(warnSpy.calledOnceWithExactly("Unexpected daemon.showMessage type: unexpected"), true);
		});

		it("keeps raw daemon protocol traffic at trace and omits toolEnv", () => {
			const channel = privateApi.getOutputChannel("flutter daemon");
			const loggedLines = spyDaemonLogLines(channel);

			privateApi.logger.info("Spawning flutter with args [\"daemon\"]", LogCategory.FlutterDaemon);
			privateApi.logger.info("..  with {\"toolEnv\":{\"FLUTTER_ROOT\":\"/flutter\"}}", LogCategory.FlutterDaemon);
			privateApi.logger.info("==> [{\"method\":\"daemon.version\"}]", LogCategory.FlutterDaemon);
			privateApi.logger.info("<== [{\"event\":\"daemon.connected\"}]", LogCategory.FlutterDaemon);
			privateApi.logger.info("Device scan complete", LogCategory.FlutterDaemon);
			privateApi.logger.error("Failed to spawn process", LogCategory.FlutterDaemon);

			assert.equal(loggedLines().filter((line) => line.trimStart().startsWith("==>") || line.trimStart().startsWith("<==")).length, 2);
			assert.equal(loggedLines().some((line) => line.includes("toolEnv")), false);
			assert.deepStrictEqual(loggedLines(), [
				"Spawning flutter with args [\"daemon\"]",
				"==> [{\"method\":\"daemon.version\"}]",
				"<== [{\"event\":\"daemon.connected\"}]",
				"Device scan complete",
				"[ERR] Failed to spawn process",
			]);
		});
	});
});

function spyDaemonLogLines(channel: vs.OutputChannel): () => string[] {
	const lines: string[] = [];
	const record = (line: string) => lines.push(line);
	const logChannel = channel as vs.OutputChannel & {
		info?: (line: string) => void,
		warn?: (line: string) => void,
		error?: (line: string) => void,
		trace?: (line: string) => void,
	};
	if (logChannel.info)
		sb.stub(logChannel, "info").callsFake(record);
	if (logChannel.warn)
		sb.stub(logChannel, "warn").callsFake(record);
	if (logChannel.error)
		sb.stub(logChannel, "error").callsFake(record);
	if (logChannel.trace)
		sb.stub(logChannel, "trace").callsFake(record);
	sb.stub(channel, "appendLine").callsFake(record);
	return () => lines;
}
