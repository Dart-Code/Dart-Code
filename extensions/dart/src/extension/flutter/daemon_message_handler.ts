import { OutputChannel, window } from "vscode";
import { LogCategory, LogSeverity } from "../../../../../src/shared/enums";
import { DaemonLog, DaemonLogMessage, ShowMessage } from "../../../../../src/shared/flutter/daemon_interfaces";
import { IAmDisposable, IFlutterDaemon, Logger } from "../../../../../src/shared/interfaces";
import { EmittingLogger } from "../../../../../src/shared/logging";
import { getOutputChannel } from "../commands/channels";

/**
 * Creates or reuses the "flutter daemon" output channel and forwards process-level `LogCategory.FlutterDaemon`
 * entries (spawn command, errors/warnings, exit status, and non-JSON stdout) so startup failures before the
 * JSON protocol connects are visible.
 */
export function setUpDaemonLogChannel(logger: EmittingLogger, context: { subscriptions: IAmDisposable[] }): OutputChannel {
	const channel = getOutputChannel("flutter daemon", true);

	// TODO(dantup): Convert this to a VS Code LogOutputChannel backed by logger.onLog:
	//   https://github.com/Dart-Code/Dart-Code/issues/6650
	context.subscriptions.push(logger.onLog((m) => {
		if (m.category !== LogCategory.FlutterDaemon)
			return;

		if (m.severity === LogSeverity.Error || m.severity === LogSeverity.Warn) {
			const prefix = m.severity === LogSeverity.Error ? "[ERR] " : "[WARN] ";
			for (const line of m.message.trimEnd().split(/\r?\n/))
				channel.appendLine(line ? `${prefix}${line}` : "");
		} else if (m.message.startsWith("Spawning ")) {
			channel.appendLine(m.message.trimEnd());
		} else if (m.message.startsWith("<== ") && !m.message.startsWith("<== [{")) {
			channel.appendLine(m.message.slice(4).trimEnd());
		}
	}));

	return channel;
}

export function setUpDaemonMessageHandler(logger: Logger, context: { subscriptions: IAmDisposable[] }, daemon: IFlutterDaemon, channel = getOutputChannel("flutter daemon", true)) {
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

	context.subscriptions.push(daemon.registerForDaemonLog((l: DaemonLog) => {
		if (showShouldOutput(l))
			channel.show(true);
		const prefix = l.error && l.log ? "[ERR] " : "";
		channel.appendLine(`${prefix}${l.log}`);
	}));
	context.subscriptions.push(daemon.registerForDaemonLogMessage((l: DaemonLogMessage) => {
		if (showShouldOutput(l))
			channel.show(true);
		const prefix = l.level === "error"
			? "[ERR] "
			: l.level === "warning"
				? "[WARN]" : "";
		channel.appendLine(`${prefix}${l.message}`);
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
