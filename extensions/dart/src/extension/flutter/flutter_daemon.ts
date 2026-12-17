import * as child_process from "child_process";
import * as path from "path";
import * as vs from "vscode";
import { ProgressLocation } from "vscode";
import { DaemonCapabilities, FlutterCapabilities } from "../../../../../src/shared/capabilities/flutter";
import { ExtensionRestartReason, flutterPath, isChromeOS, isDartCodeTestRun, isMac, tenMinutesInMs, twentySecondsInMs, twoMinutesInMs } from "../../../../../src/shared/constants";
import { FLUTTER_SUPPORTS_ATTACH } from "../../../../../src/shared/constants.contexts";
import { LogCategory } from "../../../../../src/shared/enums";
import * as f from "../../../../../src/shared/flutter/daemon_interfaces";
import { FlutterWorkspaceContext, IAmDisposable, IFlutterDaemon, Logger, SpawnedProcess } from "../../../../../src/shared/interfaces";
import { CategoryLogger, logProcess } from "../../../../../src/shared/logging";
import { UnknownNotification, UnknownResponse } from "../../../../../src/shared/services/interfaces";
import { StdIOService } from "../../../../../src/shared/services/stdio_service";
import { PromiseCompleter, usingCustomScript, withTimeout } from "../../../../../src/shared/utils";
import { resolvedPromise } from "../../../../../src/shared/utils/promises";
import { isRunningLocally } from "../../../../../src/shared/vscode/utils";
import { Analytics } from "../analytics";
import { config } from "../config";
import { promptToReloadExtension } from "../utils";
import { getFlutterConfigValue } from "../utils/misc";
import { getGlobalFlutterArgs, getToolEnv, runToolProcess, safeToolSpawn } from "../utils/processes";

export class FlutterDaemon extends StdIOService<UnknownNotification> implements IFlutterDaemon {
	public startTime: Date | undefined;
	private get hasStarted() { return !!this.startTime; };
	private hasShownTerminatedError = false;
	private hasLoggedDaemonTimeout = false;
	public startupReporter: vs.Progress<{ message?: string; increment?: number }> | undefined;
	private daemonResponsiveCompleter = new PromiseCompleter<void>();
	private daemonResponsive = this.daemonResponsiveCompleter.promise;
	private daemonInitializedCompleter = new PromiseCompleter<void>();
	private daemonInitialized = this.daemonInitializedCompleter.promise;
	private daemonInitializedTimerId?: NodeJS.Timeout;
	private pingIntervalId?: NodeJS.Timeout;
	public capabilities: DaemonCapabilities = DaemonCapabilities.empty;
	private didSpawnWithAdditionalArgs = false;
	private hasDaemonLogSubscriber = false;
	private readonly pendingDaemonLogs: f.DaemonLog[] = [];
	private stderrBuffer = "";
	private pendingUncleanExitCode: number | null | undefined;
	private uncleanExitTimerId?: NodeJS.Timeout;
	private hasReportedUncleanExit = false;

	constructor(logger: Logger, private readonly analytics: Analytics, private readonly workspaceContext: FlutterWorkspaceContext, flutterCapabilities: FlutterCapabilities, private readonly runIfNoDevices?: () => void, portFromLocalExtension?: number) {
		super(new CategoryLogger(logger, LogCategory.FlutterDaemon), config.maxLogLineLength, true, true);

		const folder = workspaceContext.sdks.flutter;

		this.registerForDaemonConnected((e) => {
			this.additionalPidsToTerminate.push(e.pid);
			if (this.isShuttingDown || this.isDisposed)
				return;

			this.capabilities.version = e.version;
			void vs.commands.executeCommand("setContext", FLUTTER_SUPPORTS_ATTACH, this.capabilities.canFlutterAttach);

			// Delay marking as initialized for a few seconds to see whether it helps prevent
			// the first emulator requests from hanging.
			// https://github.com/Dart-Code/Dart-Code/issues/5793
			const completer = this.daemonInitializedCompleter;
			const markInitializedAfterDelay = () => {
				if (!this.isShuttingDown && !this.isDisposed && !this.processExited)
					this.daemonInitializedTimerId = setTimeout(() => completer.resolve(), 2000).unref();
			};
			void this.deviceEnable().then(markInitializedAfterDelay, markInitializedAfterDelay);
		});

		const daemonArgs = [];

		const showWebServer = config.flutterShowWebServerDevice === "always" || !isRunningLocally;
		if (showWebServer)
			daemonArgs.push("--show-web-server-device");

		if (isDartCodeTestRun)
			daemonArgs.push("--show-test-device");

		if (portFromLocalExtension) {
			this.createNcProcess(portFromLocalExtension);
			this.startPing();
		} else if (workspaceContext.config.forceFlutterWorkspace && config.daemonPort) {
			this.createNcProcess(config.daemonPort);
			this.startPing(workspaceContext.config.restartMacDaemonMessage);
		} else {
			const execution = usingCustomScript(
				path.join(workspaceContext.sdks.flutter, flutterPath),
				["daemon"].concat(daemonArgs),
				workspaceContext.config?.flutterDaemonScript,
			);

			const flutterAdditionalArgs = config.for(vs.Uri.file(folder)).flutterAdditionalArgs;
			this.didSpawnWithAdditionalArgs = !!flutterAdditionalArgs.length;
			const args = getGlobalFlutterArgs().concat(flutterAdditionalArgs).concat(execution.args);
			this.createProcess(folder, execution.executable, args, { toolEnv: getToolEnv() });
		}

		if (isChromeOS && config.flutterAdbConnectOnChromeOs) {
			logger.info("Running ADB Connect on Chrome OS");
			const adbConnectProc = safeToolSpawn(undefined, "adb", ["connect", "100.115.92.2:5555"]);
			logProcess(logger, LogCategory.General, adbConnectProc);
		}
	}

	public startPing(customMessage?: string) {
		const prompt = customMessage ?? "The daemon connection was lost. Reload the extension to restart the daemon.";
		this.pingIntervalId = setInterval(async () => {
			try {
				if (this.processExited || !this.process?.stdin.writable)
					throw new Error("The daemon connection was lost");
				await withTimeout(this.daemonVersion(), "The daemon connection was lost", 10);
			} catch (e) {
				clearInterval(this.pingIntervalId);
				this.pingIntervalId = undefined;
				this.logger.error(e);
				if (!this.hasShownTerminatedError && !this.isShuttingDown) {
					this.hasShownTerminatedError = true;
					void promptToReloadExtension(this.logger, { prompt, restartReason: ExtensionRestartReason.FlutterDaemonTerminatedPing });
				}
			}
		}, 60 * 1000).unref();
	}

	/**
	 * Emits a log entry to `daemon.log` subscribers (which populate the "flutter daemon" output channel),
	 * buffering early entries until the first subscriber attaches so startup output is not lost.
	 */
	private emitDaemonLog(log: string, error = false): void {
		const entry: f.DaemonLog = { error, log };
		if (!this.hasDaemonLogSubscriber) {
			if (this.pendingDaemonLogs.length < 100)
				this.pendingDaemonLogs.push(entry);
			return;
		}
		void this.notify(this.daemonLogSubscriptions, entry);
	}

	protected override createProcess(workingDirectory: string | undefined, binPath: string, args: string[], envOverrides: { envOverrides?: Record<string, string | undefined>, toolEnv?: Record<string, string | undefined> }) {
		if (!this.isDisposed)
			this.emitDaemonLog(`Spawning ${binPath} with args ${JSON.stringify(args)}`);
		super.createProcess(workingDirectory, binPath, args, envOverrides);
	}

	// This is for the case where a user has started a flutter daemon process on their local machine where devices are available, and
	// has forwarded this port to the remote machine where the Dart extension is running. Netcat is used to access the local devices,
	// instead of starting another daemon process on the remote machine.
	protected createNcProcess(port: number) {
		this.description = "nc";
		const args = ["localhost", port.toString()];
		this.emitDaemonLog(`Spawning nc with args ${JSON.stringify(args)}`);
		this.process = child_process.spawn("nc", args) satisfies SpawnedProcess;

		this.registerProcessListeners(this.process);
		this.process.on("error", (error) => {
			void vs.window.showErrorMessage(`Remote daemon startup had an error: ${error}. Check the instructions for using dart.daemonPort`);
			this.handleError(error);
		});
	}

	protected override handleStdErr(data: Buffer | string) {
		super.handleStdErr(data);
		this.emitStdErrLines(data.toString(), false);
	}

	/**
	 * Buffers partial `stderr` chunks so each complete line (or remaining tail on `flush`) is emitted once to `daemon.log`.
	 */
	private emitStdErrLines(chunk: string, flush: boolean): void {
		this.stderrBuffer += chunk;
		if (!this.stderrBuffer)
			return;

		const lines = this.stderrBuffer.split("\n");
		this.stderrBuffer = flush ? "" : (lines.pop() ?? "");
		for (const line of lines) {
			const cleaned = line.endsWith("\r") ? line.slice(0, -1) : line;
			this.emitDaemonLog(cleaned, true);
		}
	}

	protected override handleError(error: unknown) {
		super.handleError(error);
		this.emitDaemonLog(`Process errored! ${String(error)}`, true);
	}

	private clearStartupTimers() {
		clearTimeout(this.daemonInitializedTimerId);
		this.daemonInitializedTimerId = undefined;
		this.daemonInitializedCompleter.resolve();
		this.daemonResponsiveCompleter.resolve();
	}

	private clearUncleanExitTimer() {
		clearTimeout(this.uncleanExitTimerId);
		this.uncleanExitTimerId = undefined;
		this.pendingUncleanExitCode = undefined;
	}

	protected handleExit(code: number | null, signal: NodeJS.Signals | null) {
		super.handleExit(code, signal);
		this.clearStartupTimers();

		if (code && !this.isShuttingDown) {
			// Stop remote ping watchdog right away so it cannot race while waiting for `close`.
			clearInterval(this.pingIntervalId);
			this.pingIntervalId = undefined;
			this.pendingUncleanExitCode = code;
			// Wait for `close` so trailing stdout/stderr is flushed to the output channel and ring log
			// before `promptToReloadExtension` snapshots the log, with a short fallback in case a child
			// process inherited stdio handles and delays `close`.
			this.uncleanExitTimerId = setTimeout(() => this.finishUncleanExit(code, signal), 1000).unref();
		}
	}

	protected override handleClose(code: number | null, signal: NodeJS.Signals | null) {
		const exitCode = code ?? this.pendingUncleanExitCode;
		this.clearUncleanExitTimer();
		super.handleClose(code, signal);
		this.emitStdErrLines("", true);
		if (exitCode && !this.isShuttingDown && !this.isDisposed)
			this.finishUncleanExit(exitCode, signal);
	}

	private finishUncleanExit(code: number, signal: NodeJS.Signals | null) {
		this.clearUncleanExitTimer();
		if (this.isShuttingDown || this.isDisposed)
			return;

		if (!this.hasReportedUncleanExit) {
			this.hasReportedUncleanExit = true;
			this.processMessageBuffer(true);
			this.emitStdErrLines("", true);
			this.emitDaemonLog(`Process exited with code ${code}${signal ? ` (${signal})` : ""}`, true);
		}
		this.handleUncleanExit();
	}

	private handleUncleanExit() {
		clearInterval(this.pingIntervalId);
		this.pingIntervalId = undefined;
		if (this.hasShownTerminatedError)
			return;
		if (this.runIfNoDevices) {
			this.hasShownTerminatedError = true;
			this.runIfNoDevices();
		} else {
			this.showTerminatedError(this.hasStarted ? "has terminated" : "failed to start");
		}
	}

	protected notifyRequestAfterExit() {
		this.showTerminatedError("is not running");
	}

	private lastShownTerminatedError: number | undefined;
	private readonly noRepeatTerminatedErrorThresholdMs = tenMinutesInMs;
	private showTerminatedError(message: string) {
		if (this.isShuttingDown)
			return;

		// Don't show this notification if we've shown it recently.
		if (this.lastShownTerminatedError && Date.now() - this.lastShownTerminatedError < this.noRepeatTerminatedErrorThresholdMs)
			return;

		this.lastShownTerminatedError = Date.now();

		// This flag is set here, but checked in handleUncleanExit because explicit calls
		// here can override hasShownTerminationError, for example to show the error when
		// something tries to interact with the API (`notifyRequestAfterExit`).
		this.hasShownTerminatedError = true;
		void promptToReloadExtension(this.logger, {
			prompt: `The Flutter Daemon ${message}. Please review the log and file an issue on GitHub.`,
			severity: "WARNING",
			offerLog: true,
			specificLog: config.flutterDaemonLogFile,
			restartReason: ExtensionRestartReason.FlutterDaemonTerminatedExit,
			restartData: this.didSpawnWithAdditionalArgs ? "hasAdditionalArgs" : "noAdditionalArgs",
		});
	}

	public async dispose(): Promise<void> {
		this.isShuttingDown = true;
		this.clearStartupTimers();
		this.clearUncleanExitTimer();
		clearInterval(this.pingIntervalId);
		this.pingIntervalId = undefined;

		await super.dispose();
	}

	protected sendMessage(json: string) {
		try {
			super.sendMessage(json);
		} catch (e) {
			if (!this.hasShownTerminatedError && !this.isShuttingDown) {
				this.hasShownTerminatedError = true;
				void promptToReloadExtension(this.logger, {
					prompt: "The Flutter Daemon has terminated.",
					offerLog: true,
					specificLog: config.flutterDaemonLogFile,
					restartReason: ExtensionRestartReason.FlutterDaemonTerminatedSend,
				});
			}
			throw e;
		}
	}

	protected shouldHandleMessage(message: string): boolean {
		// Everything in flutter is wrapped in [] so we can tell what to handle.
		if (message.startsWith("[{") && message.endsWith("}]")) {
			// When we get the first message to handle, complete the status notifications.
			if (!this.hasStarted) {
				this.startTime = new Date();
				this.daemonResponsiveCompleter.resolve();
			}
			return true;
		}
		return false;
	}

	private static readonly outOfDateWarning = new RegExp("WARNING: .* Flutter is (\\d+) days old");
	private static readonly newVersionMessage = "A new version of Flutter is available";
	public hasShownStartupError = false;
	protected async processUnhandledMessage(message: string): Promise<void> {
		const trimmedMessage = message.trimEnd();
		if (trimmedMessage)
			this.emitDaemonLog(trimmedMessage);

		let upgradeMessage: string | undefined;
		const matches = FlutterDaemon.outOfDateWarning.exec(message);
		if (matches?.length === 2)
			upgradeMessage = `Your installation of Flutter is ${matches[1]} days old.`;
		else if (message.includes(FlutterDaemon.newVersionMessage))
			upgradeMessage = "A new version of Flutter is available";

		if (upgradeMessage) {
			if (await vs.window.showWarningMessage(upgradeMessage, "Upgrade Flutter"))
				void vs.commands.executeCommand("flutter.upgrade");
			return;
		}

		if (!this.hasShownStartupError && message.startsWith("Flutter requires")) {
			this.logger.error(message, LogCategory.FlutterDaemon);
			void vs.window.showErrorMessage(message);
			this.hasShownStartupError = true;
			return;
		}

		// Show as progress message, this is likely "Building flutter tool" or "downloading Dart SDK" messages.
		if (
			(message.startsWith("Building ") || message.startsWith("Downloading ") || message.startsWith("Starting ") || message.startsWith("Running "))
			&& !message.startsWith("Starting device daemon") // Don't show this one as it happens for normal startups too.
		) {
			if (!this.hasStarted) {
				if (this.startupReporter) {
					this.startupReporter.report({ message });
				} else {
					void vs.window.withProgress({
						location: ProgressLocation.Notification,
						title: "Flutter Setup",
					}, (progressReporter) => {
						this.startupReporter = progressReporter;
						this.startupReporter.report({ message });
						return this.daemonResponsive;
					});
				}
			}
		}
	}

	public async enablePlatformGlobally(platformType: string): Promise<void> {
		const flutterSdkPath = this.workspaceContext.sdks.flutter;
		const binPath = path.join(flutterSdkPath, flutterPath);
		const args = ["config", `--enable-${platformType}`];
		await runToolProcess(this.logger, flutterSdkPath, binPath, args);
	}

	public async checkIfPlatformGloballyDisabled(platformType: string): Promise<boolean> {
		const flutterSdkPath = this.workspaceContext.sdks.flutter;
		const value = await getFlutterConfigValue(this.logger, flutterSdkPath, flutterSdkPath, `enable-${platformType}`);
		// Only consider it disabled if it's specifically false (if it's not present, don't assume).
		return value === false;
	}

	// TODO: Can we code-gen all this like the analysis server?

	protected async handleNotification(evt: UnknownNotification): Promise<void> {
		switch (evt.event) {
			case "daemon.connected":
				await this.notify(this.daemonConnectedSubscriptions, evt.params as f.DaemonConnected);
				break;
			case "device.added":
				await this.notify(this.deviceAddedSubscriptions, evt.params as f.Device);
				break;
			case "device.removed":
				await this.notify(this.deviceRemovedSubscriptions, evt.params as f.Device);
				break;
			case "daemon.logMessage":
				await this.notify(this.daemonLogMessageSubscriptions, evt.params as f.DaemonLogMessage);
				break;
			case "daemon.log":
				await this.notify(this.daemonLogSubscriptions, evt.params as f.DaemonLog);
				break;
			case "daemon.showMessage":
				await this.notify(this.daemonShowMessageSubscriptions, evt.params as f.ShowMessage);
				break;
		}
	}

	// Subscription lists.

	private daemonConnectedSubscriptions: Array<(notification: f.DaemonConnected) => void> = [];
	private deviceAddedSubscriptions: Array<(notification: f.Device) => void> = [];
	private deviceRemovedSubscriptions: Array<(notification: f.Device) => void> = [];
	private daemonLogMessageSubscriptions: Array<(notification: f.DaemonLogMessage) => void> = [];
	private daemonLogSubscriptions: Array<(notification: f.DaemonLog) => void> = [];
	private daemonShowMessageSubscriptions: Array<(notification: f.ShowMessage) => void> = [];

	// Request methods.

	public daemonVersion(): Thenable<string> {
		return this.sendRequest("daemon.version");
	}

	public deviceEnable(): Promise<UnknownResponse | undefined> {
		return this.withRecordedTimeout<UnknownResponse | undefined>("device.enable", this.sendRequest("device.enable"), undefined);
	}

	/**
	 * Waits for daemon initialization and returns whether the caller should proceed with sending its request.
	 *
	 * If the daemon exited while waiting (`!wasExited && this.processExited`), returns `false` so startup
	 * callers woken by `handleExit()` resolving `daemonInitializedCompleter` settle quietly instead of
	 * falling through to `sendRequest()` and triggering a spurious `notifyRequestAfterExit()` prompt.
	 * Callers invoked *after* exit (`wasExited === true`) still return `true` so explicit post-exit actions
	 * (such as opening the device picker after a crash) still reach `sendRequest()` and re-show the prompt.
	 */
	private async canSendAfterInitialization(): Promise<boolean> {
		const wasExited = this.processExited;
		await this.daemonInitialized;
		return !this.isShuttingDown && !this.isDisposed && (wasExited || !this.processExited);
	}

	public async getEmulators(): Promise<f.FlutterEmulator[]> {
		if (!await this.canSendAfterInitialization())
			return [];
		return this.withRecordedTimeout("emulator.getEmulators", this.sendRequest("emulator.getEmulators"), []);
	}

	public launchEmulator(emulatorId: string, coldBoot: boolean): Thenable<void> {
		return this.sendRequest("emulator.launch", { emulatorId, coldBoot });
	}

	public createEmulator(name?: string): Thenable<{ success: boolean, emulatorName: string, error: string }> {
		return this.sendRequest("emulator.create", { name });
	}

	public async getSupportedPlatforms(projectRoot: string): Promise<f.SupportedPlatformsResponse> {
		if (!await this.canSendAfterInitialization())
			return { platforms: [], platformTypes: {} };
		return this.withRecordedTimeout("daemon.getSupportedPlatforms", this.sendRequest("daemon.getSupportedPlatforms", { projectRoot }), { platforms: [], platformTypes: {} });
	}

	public serveDevTools(): Thenable<f.ServeDevToolsResponse> {
		return this.sendRequest("devtools.serve");
	}

	public async shutdown(): Promise<void> {
		this.isShuttingDown = true;
		this.clearStartupTimers();
		this.clearUncleanExitTimer();
		clearInterval(this.pingIntervalId);
		this.pingIntervalId = undefined;
		if (!this.hasStarted || this.hasShownTerminatedError || this.processExited || this.isDisposed || !this.process?.stdin.writable)
			return resolvedPromise;
		// It's possible this shutdown will never complete, because if dispose() is also called, the process will be terminated.
		// Since this is only called during shutdown, we should not hang here, because it will slow down VS Code exiting.
		// https://github.com/Dart-Code/Dart-Code/issues/6015
		await Promise.race([
			this.sendRequest("daemon.shutdown"),
			this.processExit,
		]);
	}

	private async withRecordedTimeout<T>(requestMethod: string, promise: Thenable<T>, defaultValue: T): Promise<T> {
		const callerTimeoutMs = twentySecondsInMs;
		const hangTimeoutMs = twoMinutesInMs;
		let hangTimeoutTimer: NodeJS.Timeout | undefined;

		// Only treat a slow response as a daemon hang if we've fully started up and
		// have not already recorded a timeout for this session.
		const shouldRecordTimeouts = this.hasStarted && !this.hasLoggedDaemonTimeout && !this.isShuttingDown && !this.processExited;
		if (shouldRecordTimeouts) {
			hangTimeoutTimer = setTimeout(() => {
				const uptimeSeconds = this.startTime ? (Date.now() - this.startTime.getTime()) / 1000 : -1;

				// Always write to the log.
				this.logger.error(`Request "${requestMethod}" to daemon was not responded to within ${(hangTimeoutMs / 1000).toFixed(0)}s. Daemon has been up for ${uptimeSeconds}s when this timeout fired.`);

				const stillShouldRecordTimeouts = this.hasStarted && !this.hasLoggedDaemonTimeout && !this.isShuttingDown && !this.processExited;
				if (stillShouldRecordTimeouts) {
					this.hasLoggedDaemonTimeout = true;
					this.analytics.logErrorFlutterDaemonTimeout(requestMethod);

					if (isMac) {
						void promptToReloadExtension(this.logger, {
							prompt: `The Flutter daemon did not respond to a request within ${(hangTimeoutMs / 1000).toFixed(0)}s. Please post any "FlutterDaemon" errors from the log to [this GitHub issue](https://github.com/Dart-Code/Dart-Code/issues/5793#issuecomment-3527504661).`,
							offerLog: true,
							severity: "WARNING",
							specificLog: config.flutterDaemonLogFile,
							restartReason: ExtensionRestartReason.FlutterDaemonTimeout
						});
					}
				}
			}, hangTimeoutMs).unref();
		}

		return new Promise<T>((resolve, reject) => {
			// If we hit the timeout, return the default value.
			const defaultTimer = setTimeout(() => resolve(defaultValue), callerTimeoutMs).unref();

			promise.then(
				(result) => {
					clearTimeout(defaultTimer);
					clearTimeout(hangTimeoutTimer);
					resolve(result);
				},
				(e: Error) => {
					clearTimeout(defaultTimer);
					clearTimeout(hangTimeoutTimer);
					reject(e);
				},
			);
		});
	}

	// Subscription methods.

	public registerForDaemonConnected(subscriber: (notification: f.DaemonConnected) => void): IAmDisposable {
		return this.subscribe(this.daemonConnectedSubscriptions, subscriber);
	}

	public registerForDeviceAdded(subscriber: (notification: f.Device) => void): IAmDisposable {
		return this.subscribe(this.deviceAddedSubscriptions, subscriber);
	}

	public registerForDeviceRemoved(subscriber: (notification: f.Device) => void): IAmDisposable {
		return this.subscribe(this.deviceRemovedSubscriptions, subscriber);
	}

	public registerForDaemonLogMessage(subscriber: (notification: f.DaemonLogMessage) => void): IAmDisposable {
		return this.subscribe(this.daemonLogMessageSubscriptions, subscriber);
	}

	public registerForDaemonLog(subscriber: (notification: f.DaemonLog) => void): IAmDisposable {
		const subscription = this.subscribe(this.daemonLogSubscriptions, subscriber);
		if (!this.hasDaemonLogSubscriber) {
			this.hasDaemonLogSubscriber = true;
			for (const entry of this.pendingDaemonLogs.splice(0))
				subscriber(entry);
		}
		return subscription;
	}

	public registerForDaemonShowMessage(subscriber: (notification: f.ShowMessage) => void): IAmDisposable {
		return this.subscribe(this.daemonShowMessageSubscriptions, subscriber);
	}
}
