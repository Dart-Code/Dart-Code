import { strict as assert } from "assert";
import * as path from "path";
import * as sinon from "sinon";
import * as vs from "vscode";
import { ExtensionRestartReason, platformEol } from "../../../shared/constants";
import { DART_IS_CAPTURING_LOGS_CONTEXT } from "../../../shared/constants.contexts";
import { LogCategory } from "../../../shared/enums";
import { fsPath } from "../../../shared/utils/fs";
import { activate, defer, logger, privateApi, sb, tryDelete, waitForResult } from "../../helpers";

// Use CommonJS require so Sinon can spy on fs.createWriteStream directly.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const fs = require("fs") as typeof import("fs");

describe("capture logs command", () => {
	beforeEach("activate", () => activate());

	async function configureLog(...logCategories: LogCategory[]) {
		// When prompted for categories, pick just Analyzer.
		const showQuickPick = sb.stub(vs.window, "showQuickPick");
		if (logCategories?.length)
			showQuickPick.resolves(logCategories.map((c) => ({ logCategory: c })));
		else
			showQuickPick.resolves(undefined);
		const withProgress = sb.spy(vs.window, "withProgress");

		// Start the logging but don't await it (it doesn't complete until we stop the logging!).
		const loggingCommand = vs.commands.executeCommand<string | undefined>("dart.startLogging");

		// Wait until the command has called for the filename and options (otherwise we'll send our log before
		// the logger is set up because the above call is async).
		await waitForResult(() => showQuickPick.called);

		return {
			loggingCommand,
			showQuickPick,
			stopLogging: async () => {
				await vs.commands.executeCommand("dart.stopLogging");
				// Wait for the logging command to finish.
				const logFilename = (await loggingCommand)!;
				if (logFilename)
					defer("Delete test log file", () => tryDelete(logFilename));
				return logFilename;
			},
			withProgress,
		};
	}

	function getCapturingLogsContextValues(executeCommand: sinon.SinonSpy): unknown[] {
		return executeCommand.getCalls()
			.filter((call) => call.args[0] === "setContext" && call.args[1] === DART_IS_CAPTURING_LOGS_CONTEXT)
			.map((call) => {
				const args: unknown[] = call.args;
				return args[2];
			});
	}

	function logWithCommand(command: string) {
		// Start the logging but don't await it (it doesn't complete until we stop the logging!).
		const loggingCommand = vs.commands.executeCommand<string>(command);

		return {
			loggingCommand,
			stopLogging: async () => {
				await vs.commands.executeCommand("dart.stopLogging");
				// Wait for the logging command to finish.
				const logFilename = await loggingCommand;
				if (logFilename)
					defer("Delete test log file", () => tryDelete(logFilename));
				return logFilename;
			},
		};
	}

	/**
	 * Spies on `fs.createWriteStream` and defers deleting any captured log files created
	 * during the test (for commands that reject or return `undefined` instead of a path).
	 */
	function deferDeleteCreatedLogs(): void {
		const createWriteStream = sb.spy(fs, "createWriteStream");
		defer("Delete test log file", () => {
			for (const call of createWriteStream.getCalls()) {
				const filePath: unknown = call.args[0];
				if (typeof filePath === "string" && path.basename(filePath).startsWith("Dart-Code-Log-"))
					tryDelete(filePath);
			}
		});
	}

	it("writes to the correct file", async () => {
		const log = await configureLog(LogCategory.Analyzer);

		logger.info("This is a test"); // Should be logged
		logger.info("This is an analyzer event", LogCategory.Analyzer); // Should be logged
		logger.info("This is an flutter daemon event", LogCategory.FlutterDaemon); // Should not be logged
		logger.error("This is an flutter daemon ERROR event", LogCategory.FlutterDaemon); // Should be logged because it's an error.

		const logFilename = await log.stopLogging();

		assert.ok(fs.existsSync(logFilename));
		const lines = fs.readFileSync(logFilename).toString().trim().split("\n").map((l) => l.trim());
		const lastLine = lines[lines.length - 1];
		assert.ok(lines.find((l) => l.endsWith("Log file started")), `Did not find 'Log file started' in ${platformEol}${lines.join(platformEol)}`);
		assert.ok(lines.find((l) => l.includes("This is a test")), `Did not find 'This is a test' in ${platformEol}${lines.join(platformEol)}`);
		assert.ok(lines.find((l) => l.includes("This is an analyzer event")), `Did not find 'This is an analyzer event' in ${platformEol}${lines.join(platformEol)}`);
		assert.equal(lines.some((l) => l.includes("This is an flutter daemon event")), false, `Found 'This is an flutter daemon event' in ${platformEol}${lines.join(platformEol)}`);
		assert.ok(lines.find((l) => l.includes("This is an flutter daemon ERROR event")), `Did not find 'This is an flutter daemon ERROR event' in ${platformEol}${lines.join(platformEol)}`);
		assert.ok(lastLine.endsWith("Log file ended"), `Last line of log was '${lastLine}' instead of 'Log file ended'`);

		// Ensure the log file was opened.
		assert.equal(fsPath(vs.window.activeTextEditor!.document.uri), logFilename);
	});

	it("does not start logging if cancelled", async () => {
		const log = await configureLog();

		// Wait for the logging command to finish (which it should automatically because we aborted).
		const logFilename = await log.loggingCommand;

		assert.ok(!logFilename);
	});

	it("only logs the specified categories", async () => {
		const log = await configureLog(LogCategory.Analyzer);

		logger.info("This is a test"); // Should be logged
		logger.info("This is an analyzer event", LogCategory.Analyzer); // Should be logged
		logger.info("This is a flutter daemon event", LogCategory.FlutterDaemon); // Should not be logged

		const logFilename = await log.stopLogging();

		assert.ok(fs.existsSync(logFilename));
		const lines = fs.readFileSync(logFilename).toString().trim().split("\n").map((l) => l.trim());
		assert.ok(lines.find((l) => l.includes("This is a test")), `Did not find 'This is a test' in ${platformEol}${lines.join(platformEol)}`);
		assert.ok(lines.find((l) => l.includes("This is an analyzer event")), `Did not find 'This is an analyzer event' in ${platformEol}${lines.join(platformEol)}`);
		assert.equal(lines.some((l) => l.includes("This is a flutter daemon event")), false, `Found 'This is a flutter daemon event' in ${platformEol}${lines.join(platformEol)}`);
	});

	it("only logs analyzer when using Analyzer logging", async () => {
		const log = logWithCommand("dart.startLoggingAnalysisServer");

		logger.info("This is a test"); // Should be logged
		logger.info("This is an analyzer event", LogCategory.Analyzer); // Should be logged
		logger.info("This is a flutter daemon event", LogCategory.FlutterDaemon); // Should not be logged

		const logFilename = await log.stopLogging();

		assert.ok(fs.existsSync(logFilename));
		const lines = fs.readFileSync(logFilename).toString().trim().split("\n").map((l) => l.trim());
		assert.ok(lines.find((l) => l.includes("This is a test")), `Did not find 'This is a test' in ${platformEol}${lines.join(platformEol)}`);
		assert.ok(lines.find((l) => l.includes("This is an analyzer event")), `Did not find 'This is an analyzer event' in ${platformEol}${lines.join(platformEol)}`);
		assert.equal(lines.some((l) => l.includes("This is a flutter daemon event")), false, `Found 'This is a flutter daemon event' in ${platformEol}${lines.join(platformEol)}`);
	});

	it("only logs debugging when using Debugging logging", async () => {
		const log = logWithCommand("dart.startLoggingDebugging");

		logger.info("This is a test"); // Should be logged
		logger.info("This is a vm service event", LogCategory.VmService); // Should be logged
		logger.info("This is a dap event", LogCategory.DAP); // Should be logged
		logger.info("This is an analyzer event", LogCategory.Analyzer); // Should not be logged

		const logFilename = await log.stopLogging();

		assert.ok(fs.existsSync(logFilename));
		const lines = fs.readFileSync(logFilename).toString().trim().split("\n").map((l) => l.trim());
		assert.ok(lines.find((l) => l.includes("This is a test")), `Did not find 'This is a test' in ${platformEol}${lines.join(platformEol)}`);
		assert.ok(lines.find((l) => l.includes("This is a vm service event")), `Did not find 'This is a vm service event' in ${platformEol}${lines.join(platformEol)}`);
		assert.ok(lines.find((l) => l.includes("This is a dap event")), `Did not find 'This is a dap event' in ${platformEol}${lines.join(platformEol)}`);
		assert.equal(lines.some((l) => l.includes("This is an analyzer event")), false, `Found 'This is an analyzer event' in ${platformEol}${lines.join(platformEol)}`);
	});

	it("only logs extension when using ExtensionOnly logging", async () => {
		const log = logWithCommand("dart.startLoggingExtensionOnly");

		logger.info("This is a test"); // Should be logged
		logger.info("This is a devtools event", LogCategory.DevTools); // Should be logged
		logger.info("This is an analyzer event", LogCategory.Analyzer); // Should not be logged

		const logFilename = await log.stopLogging();

		assert.ok(fs.existsSync(logFilename));
		const lines = fs.readFileSync(logFilename).toString().trim().split("\n").map((l) => l.trim());
		assert.ok(lines.find((l) => l.includes("This is a test")), `Did not find 'This is a test' in ${platformEol}${lines.join(platformEol)}`);
		assert.ok(lines.find((l) => l.includes("This is a devtools event")), `Did not find 'This is a devtools event' in ${platformEol}${lines.join(platformEol)}`);
		assert.equal(lines.some((l) => l.includes("This is an analyzer event")), false, `Found 'This is an analyzer event' in ${platformEol}${lines.join(platformEol)}`);
	});

	it("always logs WARN and ERROR log to General", async () => {
		const log = await configureLog(LogCategory.General);

		logger.info("This is a test"); // Should be logged
		logger.info("This is a flutter daemon event", LogCategory.FlutterDaemon); // Should not be logged
		logger.warn("This is a flutter daemon WARN event", LogCategory.FlutterDaemon); // Should be logged because it's a warning.
		logger.error("This is a flutter daemon ERROR event", LogCategory.FlutterDaemon); // Should be logged because it's an error.

		const logFilename = await log.stopLogging();

		assert.ok(fs.existsSync(logFilename));
		const lines = fs.readFileSync(logFilename).toString().trim().split("\n").map((l) => l.trim());
		assert.ok(lines.find((l) => l.includes("This is a test")), `Did not find 'This is a test' in ${platformEol}${lines.join(platformEol)}`);
		assert.equal(lines.some((l) => l.includes("This is a flutter daemon event")), false, `Unexpectedly found 'This is a flutter daemon event' in ${platformEol}${lines.join(platformEol)}`);
		assert.ok(lines.find((l) => l.includes("This is a flutter daemon WARN event")), `Did not find 'This is a flutter daemon WARN event' in ${platformEol}${lines.join(platformEol)}`);
		assert.ok(lines.find((l) => l.includes("This is a flutter daemon ERROR event")), `Did not find 'This is a flutter daemon ERROR event' in ${platformEol}${lines.join(platformEol)}`);
	});

	it("excludes Flutter categories and uses Dart in progress title when Flutter is not used", async () => {
		const log = await configureLog(LogCategory.Analyzer);
		await waitForResult(() => log.withProgress.called);
		await log.stopLogging();

		const items = log.showQuickPick.firstCall.args[0] as vs.QuickPickItem[];
		const labels = items.map((i) => i.label);
		assert.ok(labels.includes("Analysis Server"));
		assert.ok(!labels.some((l) => l.startsWith("Flutter ")), `Unexpectedly found Flutter categories in ${labels.join(", ")}`);
		assert.equal(log.withProgress.firstCall.args[0].title, "Dart logs are being captured. Reproduce your issue then click Cancel.");
	});

	it("includes Flutter categories and uses Dart and Flutter in progress title when Flutter is used", async () => {
		sb.stub(privateApi.workspaceContext, "hasAnyFlutterProjects").value(true);
		const log = await configureLog(LogCategory.Analyzer);
		await waitForResult(() => log.withProgress.called);
		await log.stopLogging();

		const items = log.showQuickPick.firstCall.args[0] as vs.QuickPickItem[];
		const labels = items.map((i) => i.label);
		assert.ok(labels.includes("Flutter Device Daemon"));
		assert.ok(labels.includes("Flutter Run"));
		assert.ok(labels.includes("Flutter Test"));
		assert.ok(labels.includes("Flutter Widget Preview"));
		assert.equal(log.withProgress.firstCall.args[0].title, "Dart and Flutter logs are being captured. Reproduce your issue then click Cancel.");
	});

	it("formats the log filename with 1-indexed month and day of month", async () => {
		const clock = sb.useFakeTimers({
			now: new Date(2026, 0, 5, 8, 7, 6).getTime(),
			toFake: ["Date"],
		});

		const janLog = logWithCommand("dart.startLoggingExtensionOnly");
		const janFilename = await janLog.stopLogging();
		assert.ok(fs.existsSync(janFilename));
		assert.equal(path.basename(janFilename), "Dart-Code-Log-2026-01-05 08-07-06.txt");

		clock.setSystemTime(new Date(2026, 11, 17, 21, 4, 39).getTime());
		const decLog = logWithCommand("dart.startLoggingExtensionOnly");
		const decFilename = await decLog.stopLogging();
		assert.ok(fs.existsSync(decFilename));
		assert.equal(path.basename(decFilename), "Dart-Code-Log-2026-12-17 21-04-39.txt");
	});

	it("sets and resets the capturing logs context when starting and stopping via dart.stopLogging", async () => {
		const executeCommand = sb.spy(vs.commands, "executeCommand");
		const setSendLogsToClient = sb.spy(privateApi.debugCommands, "setSendLogsToClient");

		const log = logWithCommand("dart.startLoggingExtensionOnly");
		await waitForResult(() => getCapturingLogsContextValues(executeCommand).length === 1);
		assert.deepEqual(getCapturingLogsContextValues(executeCommand), [true]);
		assert.equal(setSendLogsToClient.calledOnceWithExactly(true), true);

		const logFilename = await log.stopLogging();
		assert.ok(fs.existsSync(logFilename));
		assert.deepEqual(getCapturingLogsContextValues(executeCommand), [true, false]);
		assert.equal(setSendLogsToClient.calledWithExactly(false), true);
	});

	it("resets the capturing logs context when cancelled via the progress notification", async () => {
		const executeCommand = sb.spy(vs.commands, "executeCommand");
		const setSendLogsToClient = sb.spy(privateApi.debugCommands, "setSendLogsToClient");
		const tokenSource = new vs.CancellationTokenSource();
		defer("Dispose cancellation token source", () => tokenSource.dispose());

		sb.stub(vs.window, "withProgress").callsFake((_options, task) => task({ report: () => { } }, tokenSource.token));

		const loggingCommand = vs.commands.executeCommand<string | undefined>("dart.startLoggingExtensionOnly");
		await waitForResult(() => getCapturingLogsContextValues(executeCommand).length === 1);
		assert.deepEqual(getCapturingLogsContextValues(executeCommand), [true]);

		tokenSource.cancel();
		const logFilename = await loggingCommand;
		if (logFilename)
			defer("Delete test log file", () => tryDelete(logFilename));
		assert.ok(logFilename && fs.existsSync(logFilename));
		assert.ok(fs.readFileSync(logFilename, "utf8").includes("Log file ended"));
		assert.deepEqual(getCapturingLogsContextValues(executeCommand), [true, false]);
		assert.equal(setSendLogsToClient.calledWithExactly(false), true);
	});

	it("resets the capturing logs context if withProgress rejects", async () => {
		deferDeleteCreatedLogs();
		const executeCommand = sb.spy(vs.commands, "executeCommand");
		const setSendLogsToClient = sb.spy(privateApi.debugCommands, "setSendLogsToClient");
		sb.stub(vs.window, "withProgress").rejects(new Error("Progress failed"));

		await assert.rejects(Promise.resolve(vs.commands.executeCommand("dart.startLoggingExtensionOnly")), /Progress failed/);

		assert.deepEqual(getCapturingLogsContextValues(executeCommand), [true, false]);
		assert.equal(setSendLogsToClient.calledWithExactly(false), true);
	});

	it("keeps the capturing logs context active while overlapping log captures remain running", async () => {
		const clock = sb.useFakeTimers({
			now: new Date(2026, 0, 5, 8, 7, 6).getTime(),
			toFake: ["Date"],
		});
		const executeCommand = sb.spy(vs.commands, "executeCommand");
		const setSendLogsToClient = sb.spy(privateApi.debugCommands, "setSendLogsToClient");
		const tokenSource1 = new vs.CancellationTokenSource();
		const tokenSource2 = new vs.CancellationTokenSource();
		defer("Dispose cancellation token source 1", () => tokenSource1.dispose());
		defer("Dispose cancellation token source 2", () => tokenSource2.dispose());

		const withProgress = sb.stub(vs.window, "withProgress");
		withProgress.onFirstCall().callsFake((_options, task) => task({ report: () => { } }, tokenSource1.token));
		withProgress.onSecondCall().callsFake((_options, task) => task({ report: () => { } }, tokenSource2.token));

		const loggingCommand1 = vs.commands.executeCommand<string | undefined>("dart.startLoggingExtensionOnly");
		await waitForResult(() => withProgress.callCount === 1);

		clock.tick(1000);
		const loggingCommand2 = vs.commands.executeCommand<string | undefined>("dart.startLoggingAnalysisServer");
		await waitForResult(() => withProgress.callCount === 2);

		assert.equal(getCapturingLogsContextValues(executeCommand).includes(false), false);

		// Stopping the first capture must leave context active while the second is still running.
		tokenSource1.cancel();
		const logFilename1 = await loggingCommand1;
		if (logFilename1)
			defer("Delete test log file 1", () => tryDelete(logFilename1));
		assert.ok(logFilename1 && fs.existsSync(logFilename1));
		assert.equal(getCapturingLogsContextValues(executeCommand).includes(false), false);
		assert.equal(setSendLogsToClient.calledWithExactly(false), false);

		// Stopping the remaining capture must reset the context.
		await vs.commands.executeCommand("dart.stopLogging");
		const logFilename2 = await loggingCommand2;
		if (logFilename2)
			defer("Delete test log file 2", () => tryDelete(logFilename2));
		assert.ok(logFilename2 && fs.existsSync(logFilename2));
		assert.equal(getCapturingLogsContextValues(executeCommand).at(-1), false);
		assert.equal(setSendLogsToClient.calledWithExactly(false), true);
	});

	it("resets the capturing logs context and stops active capture on extension reload", async () => {
		deferDeleteCreatedLogs();
		const executeCommand = sb.spy(vs.commands, "executeCommand");
		const setSendLogsToClient = sb.spy(privateApi.debugCommands, "setSendLogsToClient");
		const withProgress = sb.spy(vs.window, "withProgress");

		const loggingCommand = vs.commands.executeCommand<string | undefined>("dart.startLoggingExtensionOnly");
		await waitForResult(() => withProgress.called && getCapturingLogsContextValues(executeCommand).length === 1);
		assert.deepEqual(getCapturingLogsContextValues(executeCommand), [true]);

		await vs.commands.executeCommand("_dart.reloadExtension", ExtensionRestartReason.Test);

		// Reloading must resolve the active capture, reset context to false, and notify debug listeners.
		const logFilename = await loggingCommand;
		assert.equal(logFilename, undefined);
		assert.deepEqual(getCapturingLogsContextValues(executeCommand), [true, false]);
		assert.equal(setSendLogsToClient.calledWithExactly(false), true);

		// Verify logging works normally after reload as well.
		executeCommand.resetHistory();
		const postReloadLog = logWithCommand("dart.startLoggingExtensionOnly");
		await waitForResult(() => getCapturingLogsContextValues(executeCommand).length === 1);
		const postReloadFilename = await postReloadLog.stopLogging();
		assert.ok(postReloadFilename && fs.existsSync(postReloadFilename));
		assert.deepEqual(getCapturingLogsContextValues(executeCommand), [true, false]);
	});

	it("assigns unique log filenames when overlapping captures start in the same second", async () => {
		sb.useFakeTimers({
			now: new Date(2026, 2, 10, 11, 12, 13).getTime(),
			toFake: ["Date"],
		});
		const withProgress = sb.spy(vs.window, "withProgress");

		const loggingCommand1 = vs.commands.executeCommand<string | undefined>("dart.startLoggingExtensionOnly");
		const loggingCommand2 = vs.commands.executeCommand<string | undefined>("dart.startLoggingAnalysisServer");
		const loggingCommand3 = vs.commands.executeCommand<string | undefined>("dart.startLoggingDebugging");
		await waitForResult(() => withProgress.callCount === 3);

		logger.info("Same-second general event");
		logger.info("Same-second devtools event", LogCategory.DevTools);
		logger.info("Same-second analyzer event", LogCategory.Analyzer);
		logger.info("Same-second vm service event", LogCategory.VmService);

		await vs.commands.executeCommand("dart.stopLogging");
		const [logFilename1, logFilename2, logFilename3] = await Promise.all([
			loggingCommand1,
			loggingCommand2,
			loggingCommand3,
		]);
		defer("Delete same-second overlapping log files", () => {
			if (logFilename1) tryDelete(logFilename1);
			if (logFilename2) tryDelete(logFilename2);
			if (logFilename3) tryDelete(logFilename3);
		});

		assert.ok(logFilename1 && fs.existsSync(logFilename1));
		assert.ok(logFilename2 && fs.existsSync(logFilename2));
		assert.ok(logFilename3 && fs.existsSync(logFilename3));
		assert.equal(path.basename(logFilename1), "Dart-Code-Log-2026-03-10 11-12-13.txt");
		assert.equal(path.basename(logFilename2), "Dart-Code-Log-2026-03-10 11-12-13-2.txt");
		assert.equal(path.basename(logFilename3), "Dart-Code-Log-2026-03-10 11-12-13-3.txt");

		const content1 = fs.readFileSync(logFilename1, "utf8");
		const content2 = fs.readFileSync(logFilename2, "utf8");
		const content3 = fs.readFileSync(logFilename3, "utf8");
		for (const content of [content1, content2, content3]) {
			const lines = content.trim().split("\n").map((l) => l.trim());
			assert.equal(lines.filter((l) => l.endsWith("Log file started")).length, 1);
			assert.equal(lines.filter((l) => l.endsWith("Log file ended")).length, 1);
			assert.ok(lines[lines.length - 1].endsWith("Log file ended"));
			assert.ok(content.includes("Same-second general event"));
		}

		assert.ok(content1.includes("Same-second devtools event"));
		assert.ok(!content1.includes("Same-second analyzer event"));
		assert.ok(content2.includes("Same-second analyzer event"));
		assert.ok(!content2.includes("Same-second devtools event"));
		assert.ok(content3.includes("Same-second vm service event"));
		assert.ok(!content3.includes("Same-second analyzer event"));
	});

	it("assigns unique log filenames when sequential captures start in the same second", async () => {
		sb.useFakeTimers({
			now: new Date(2026, 2, 10, 11, 12, 14).getTime(),
			toFake: ["Date"],
		});
		const withProgress = sb.spy(vs.window, "withProgress");

		const loggingCommand1 = vs.commands.executeCommand<string | undefined>("dart.startLoggingExtensionOnly");
		await waitForResult(() => withProgress.callCount === 1);
		logger.info("First sequential capture");
		await vs.commands.executeCommand("dart.stopLogging");
		const logFilename1 = await loggingCommand1;
		defer("Delete first sequential log file", () => {
			if (logFilename1) tryDelete(logFilename1);
		});

		const loggingCommand2 = vs.commands.executeCommand<string | undefined>("dart.startLoggingExtensionOnly");
		await waitForResult(() => withProgress.callCount === 2);
		logger.info("Second sequential capture");
		await vs.commands.executeCommand("dart.stopLogging");
		const logFilename2 = await loggingCommand2;
		defer("Delete second sequential log file", () => {
			if (logFilename2) tryDelete(logFilename2);
		});

		assert.ok(logFilename1 && fs.existsSync(logFilename1));
		assert.ok(logFilename2 && fs.existsSync(logFilename2));
		assert.equal(path.basename(logFilename1), "Dart-Code-Log-2026-03-10 11-12-14.txt");
		assert.equal(path.basename(logFilename2), "Dart-Code-Log-2026-03-10 11-12-14-2.txt");

		const content1 = fs.readFileSync(logFilename1, "utf8");
		const content2 = fs.readFileSync(logFilename2, "utf8");
		assert.ok(content1.includes("First sequential capture"));
		assert.ok(!content1.includes("Second sequential capture"));
		assert.ok(content2.includes("Second sequential capture"));
		assert.ok(!content2.includes("First sequential capture"));
	});
});
