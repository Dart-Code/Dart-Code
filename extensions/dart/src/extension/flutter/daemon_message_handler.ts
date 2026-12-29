import { LogOutputChannel, window } from "vscode";
import { LogCategory, LogSeverity } from "../../../../../src/shared/enums";
import { DaemonLog, DaemonLogMessage, ShowMessage } from "../../../../../src/shared/flutter/daemon_interfaces";
import { IAmDisposable, IFlutterDaemon } from "../../../../../src/shared/interfaces";
import { EmittingLogger } from "../../../../../src/shared/logging";
import { getLogOutputChannel } from "../commands/channels";

function isDaemonProtocolTraffic(line: string): boolean {
	const text = line.trimStart();
	return text.startsWith("==>") || text.startsWith("<==");
}

function containsToolEnv(line: string): boolean {
	return line.includes("toolEnv");
}

function writeDaemonLogLine(channel: LogOutputChannel, severity: LogSeverity, line: string): void {
	if (containsToolEnv(line))
		return;
	if (isDaemonProtocolTraffic(line)) {
		channel.trace(line);
		return;
	}
	switch (severity) {
		case LogSeverity.Error:
			channel.error(line ? `[ERR] ${line}` : "");
			break;
		case LogSeverity.Warn:
			channel.warn(line);
			break;
		case LogSeverity.Info:
			channel.info(line);
			break;
	}
}

function writeDaemonMessage(channel: LogOutputChannel, level: string, line: string): void {
	if (containsToolEnv(line))
		return;
	switch (level) {
		case "error":
			channel.error(line);
			break;
		case "warning":
			channel.warn(line);
			break;
		default:
			channel.info(line);
			break;
	}
}

export function setUpDaemonMessageHandler(logger: EmittingLogger, context: { subscriptions: IAmDisposable[] }, daemon: IFlutterDaemon) {
	function showShouldOutput(log: DaemonLog | DaemonLogMessage): boolean {
		const isError = "error" in log ? log.error : log.level === "error";
		if (!isError)
			return false;

		const message = "error" in log ? log.log : log.message;

		// The daemon reports lots of errors during normal operation, so we only
		// show the error for some specific known things.
		const knownErrorStrings = [
			"Android emulator stderr",
			"Address these issues and try again",
			"requires hardware acceleration",
			// If we ever need to add to this list, consider updating Flutter to pass
			// some flag to separate errors that should be shown to users from those
			// that are normal (for example adb errors are printed normally during
			// a device connection).
		];
		return !!knownErrorStrings.find((s) => message.includes(s));
	}

	const channel = getLogOutputChannel("flutter daemon", true);

	// Forward FlutterDaemon logs (including raw stderr and process termination)
	// into the "flutter daemon" log channel so startup failures before the JSON protocol connects are visible.
	// Raw JSON-RPC traffic stays at trace so the default view is not filled with protocol dumps.
	context.subscriptions.push(logger.onLog((m) => {
		if (m.category !== LogCategory.FlutterDaemon)
			return;
		for (const line of m.message.trimEnd().split(/\r?\n/))
			writeDaemonLogLine(channel, m.severity, line);
	}));

	context.subscriptions.push(daemon.registerForDaemonLog((l: DaemonLog) => {
		if (showShouldOutput(l))
			channel.show(true);
		const prefix = l.error && l.log ? "[ERR] " : "";
		channel.info(`${prefix}${l.log}`);
	}));
	context.subscriptions.push(daemon.registerForDaemonLogMessage((l: DaemonLogMessage) => {
		if (showShouldOutput(l))
			channel.show(true);
		const prefix = l.level === "error"
			? "[ERR] "
			: l.level === "warning"
				? "[WARN]" : "";
		writeDaemonMessage(channel, l.level, `${prefix}${l.message}`);
	}));
	context.subscriptions.push(daemon.registerForDaemonShowMessage((l: ShowMessage) => {
		const title = l.title.trim().endsWith(".") ? l.title.trim() : `${l.title.trim()}.`;
		const message = `${title} ${l.message}`.trim();
		switch (l.level) {
			case "info":
				void window.showInformationMessage(message);
				break;
			case "warning":
				void window.showWarningMessage(message);
				break;
			case "error":
				void window.showErrorMessage(message);
				break;
			default:
				logger.warn(`Unexpected daemon.showMessage type: ${String(l.level)}`);
		}
	}));
}
