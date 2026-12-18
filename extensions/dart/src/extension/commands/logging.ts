import * as fs from "fs";
import * as path from "path";
import * as vs from "vscode";
import { captureLogsMaxLineLength } from "../../../../../src/shared/constants";
import { DART_IS_CAPTURING_LOGS_CONTEXT } from "../../../../../src/shared/constants.contexts";
import { LogCategory } from "../../../../../src/shared/enums";
import { IAmDisposable } from "../../../../../src/shared/interfaces";
import { captureLogs, EmittingLogger } from "../../../../../src/shared/logging";
import { disposeAll, PromiseCompleter } from "../../../../../src/shared/utils";
import { createFolderForFile, forceWindowsDriveLetterToUppercase, fsPath } from "../../../../../src/shared/utils/fs";
import { hasFlutterExtension } from "../../../../../src/shared/vscode/extension_utils";
import { WorkspaceContext } from "../../../../../src/shared/workspace";
import { analysisServerLogCategories, debuggingLogCategories, extensionsLogCategories, flutterLogCategories, getExtensionLogPath, getLogHeader, userSelectableLogCategories } from "../utils/log";

export let isLogging = false;

export class LoggingCommands implements IAmDisposable {
	private disposables: IAmDisposable[] = [];
	private readonly activeLogCompleters = new Set<PromiseCompleter<void>>();
	private readonly activeLogFilenames = new Set<string>();
	private onCaptureLogsEmitter = new vs.EventEmitter<boolean>();
	public readonly onCaptureLogs = this.onCaptureLogsEmitter.event;
	private isDisposed = false;

	constructor(private readonly logger: EmittingLogger, private extensionLogPath: string, private readonly workspaceContext: WorkspaceContext) {
		this.disposables.push(
			this.onCaptureLogsEmitter,
			vs.commands.registerCommand("dart.startLogging", this.startLoggingViaPicker.bind(this)),
			vs.commands.registerCommand("dart.startLoggingDebugging", this.startLoggingDebugging.bind(this)),
			vs.commands.registerCommand("dart.startLoggingAnalysisServer", this.startLoggingAnalysisServer.bind(this)),
			vs.commands.registerCommand("dart.startLoggingAnalysisServerTimings", this.startLoggingAnalysisServerTimings.bind(this)),
			vs.commands.registerCommand("dart.startLoggingExtensionOnly", this.startLoggingExtensionOnly.bind(this)),
			vs.commands.registerCommand("dart.openExtensionLog", this.openExtensionLog.bind(this)),
			vs.commands.registerCommand("dart.stopLogging", this.stopLogging.bind(this)),
		);
	}

	private async startLoggingViaPicker(): Promise<string | undefined> {
		const isFlutter = this.workspaceContext.hasAnyFlutterProjects || hasFlutterExtension;
		const logCategories = Object.keys(userSelectableLogCategories)
			.filter((k) => isFlutter || !flutterLogCategories.includes(userSelectableLogCategories[k]));
		const selectedLogCategories = await vs.window.showQuickPick(
			logCategories.map((k) => ({
				label: k,
				logCategory: userSelectableLogCategories[k],
				picked: true,
			})),
			{
				canPickMany: true,
				placeHolder: "Select which categories to include in the log",
			},
		);
		if (!selectedLogCategories?.length)
			return;

		return this.startLogging(selectedLogCategories.map((s) => s.logCategory));
	}

	private async startLoggingDebugging(): Promise<string | undefined> {
		return this.startLogging(debuggingLogCategories);
	}

	private async startLoggingAnalysisServer(): Promise<string | undefined> {
		return this.startLogging(analysisServerLogCategories);
	}

	private async startLoggingAnalysisServerTimings(): Promise<string | undefined> {
		return this.startLogging([LogCategory.AnalyzerTiming]);
	}

	private async startLoggingExtensionOnly(): Promise<string | undefined> {
		return this.startLogging(extensionsLogCategories);
	}

	/**
	 * Starts capturing extension logs for `categoriesToLog` until cancelled or stopped.
	 */
	private async startLogging(categoriesToLog: LogCategory[]): Promise<string | undefined> {
		if (this.isDisposed)
			return undefined;

		const logFolder = forceWindowsDriveLetterToUppercase(this.extensionLogPath);
		const logFilename = this.generateUniqueFilename(logFolder);
		const logUri = vs.Uri.file(logFilename);
		createFolderForFile(logFilename);

		const allLoggedCategories = [LogCategory.General].concat(categoriesToLog);

		const logger = captureLogs(this.logger, fsPath(logUri), getLogHeader(), captureLogsMaxLineLength, allLoggedCategories);
		this.disposables.push(logger);
		const completer = new PromiseCompleter<void>();
		this.activeLogCompleters.add(completer);
		this.activeLogFilenames.add(logFilename);

		const isFlutter = this.workspaceContext.hasAnyFlutterProjects || hasFlutterExtension;
		try {
			this.setLoggingState(true, !isLogging);
			await vs.window.withProgress(
				{
					cancellable: true,
					location: vs.ProgressLocation.Notification,
					title: `${isFlutter ? "Dart and Flutter" : "Dart"} logs are being captured. Reproduce your issue then click Cancel.`,
				},
				(_, token) => {
					if (token.isCancellationRequested)
						completer.resolve();
					token.onCancellationRequested(() => completer.resolve());
					return completer.promise;
				},
			);
		} finally {
			this.activeLogCompleters.delete(completer);
			// Skip context/event updates if already disposed so teardown cannot overwrite a new instance after reload.
			if (!this.isDisposed && this.activeLogCompleters.size === 0)
				this.setLoggingState(false, isLogging);
			const index = this.disposables.indexOf(logger);
			if (index !== -1)
				this.disposables.splice(index, 1);
			await logger.dispose();
			this.activeLogFilenames.delete(logFilename);
		}

		if (this.isDisposed)
			return undefined;

		const doc = await vs.workspace.openTextDocument(logUri);
		await vs.window.showTextDocument(doc);

		return logFilename;
	}

	private async openExtensionLog(): Promise<void> {
		const doc = await vs.workspace.openTextDocument(vs.Uri.file(getExtensionLogPath()));
		await vs.window.showTextDocument(doc);
	}

	private stopLogging(): void {
		for (const completer of this.activeLogCompleters)
			completer.resolve();
	}

	/**
	 * Updates `isLogging`, fires `onCaptureLogs` when needed, and updates the VS Code context key.
	 */
	private setLoggingState(isCapturing: boolean, fireEvent: boolean): void {
		isLogging = isCapturing;
		if (fireEvent)
			this.onCaptureLogsEmitter.fire(isCapturing);
		void vs.commands.executeCommand("setContext", DART_IS_CAPTURING_LOGS_CONTEXT, isCapturing);
	}

	/**
	 * Generates a unique log filename in `logFolder`, appending a numeric suffix (`-2`, `-3`, ...)
	 * if the timestamped file already exists or is actively being captured.
	 */
	private generateUniqueFilename(logFolder: string): string {
		const pad = (s: string | number) => `0${s.toString()}`.slice(-2);
		const now = new Date();
		const formattedDate = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}-${pad(now.getMinutes())}-${pad(now.getSeconds())}`;
		let suffix = 1;
		while (true) {
			const filename = `Dart-Code-Log-${formattedDate}${suffix === 1 ? "" : `-${suffix}`}.txt`;
			const fullPath = path.join(logFolder, filename);
			if (!this.activeLogFilenames.has(fullPath) && !fs.existsSync(fullPath))
				return fullPath;
			suffix++;
		}
	}

	/**
	 * Stops any active log capture, resets the logging state and context, and disposes resources.
	 */
	public dispose(): void {
		this.isDisposed = true;
		const wasLogging = isLogging || this.activeLogCompleters.size > 0;
		this.stopLogging();
		this.activeLogCompleters.clear();
		this.setLoggingState(false, wasLogging);
		disposeAll(this.disposables);
	}
}
