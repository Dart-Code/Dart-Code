import { window } from "vscode";
import { LogCategory, LogSeverity } from "../../../../../src/shared/enums";
import { DaemonLog, DaemonLogMessage, ShowMessage } from "../../../../../src/shared/flutter/daemon_interfaces";
import { IAmDisposable, IFlutterDaemon } from "../../../../../src/shared/interfaces";
import { EmittingLogger } from "../../../../../src/shared/logging";
import { getOutputChannel } from "../commands/channels";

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

	const channel = getOutputChannel("flutter daemon", true);

	// Forward FlutterDaemon errors (including raw stderr and process termination)
	// into the "flutter daemon" output channel so startup failures before the JSON protocol connects are visible.
	// TODO(dantup): Convert this to a VS Code LogOutputChannel backed by logger.onLog:
	//   https://github.com/Dart-Code/Dart-Code/issues/6650
	context.subscriptions.push(logger.onCategoryLog(LogCategory.FlutterDaemon, (m) => {
		if (m.severity !== LogSeverity.Error)
			return;
		for (const line of m.message.trimEnd().split(/\r?\n/))
			channel.appendLine(line ? `[ERR] ${line}` : "");
	}));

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
