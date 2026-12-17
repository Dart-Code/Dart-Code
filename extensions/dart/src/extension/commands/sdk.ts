import * as fs from "fs";
import * as path from "path";
import * as vs from "vscode";
import { DartCapabilities } from "../../../../../src/shared/capabilities/dart";
import { dartVMPath, ExtensionRestartReason, fiveSecondsInMs, flutterPath, thirtySecondsInMs } from "../../../../../src/shared/constants";
import { LogCategory } from "../../../../../src/shared/enums";
import { CustomScript, DartSdks, DartWorkspaceContext, IAmDisposable, Logger, SpawnedProcess } from "../../../../../src/shared/interfaces";
import { logProcess } from "../../../../../src/shared/logging";
import { getPubExecutionInfo, RunProcessResult, safeKill } from "../../../../../src/shared/processes";
import { disposeAll, nullToUndefined, PromiseCompleter, usingCustomScript } from "../../../../../src/shared/utils";
import { fsPath } from "../../../../../src/shared/utils/fs";
import { getPackageOrFolderDisplayName } from "../../../../../src/shared/vscode/display_names";
import { OperationProgress } from "../../../../../src/shared/vscode/interfaces";
import { DartSdkManager, FlutterSdkManager } from "../../../../../src/shared/vscode/sdk_manager";
import { Context } from "../../../../../src/shared/vscode/workspace";
import { config } from "../config";
import * as util from "../utils";
import { getGlobalFlutterArgs, safeToolSpawn } from "../utils/processes";
import { getFolderToRunCommandIn } from "../utils/vscode/projects";
import * as channels from "./channels";

const packageNameRegex = new RegExp("^[a-z][a-z0-9_]*$");

// TODO: Find a better way/place for this.
export const commandState = {
	numProjectCreationsInProgress: 0,
	promptToReloadOnVersionChanges: true,
};

export class BaseSdkCommands implements IAmDisposable {
	protected readonly sdks: DartSdks;
	protected readonly disposables: IAmDisposable[] = [];

	// A map of any in-progress commands so we can terminate them if we want to run another.
	private runningCommands: Record<string, ChainedProcess | undefined> = {};

	constructor(protected readonly logger: Logger, protected readonly context: Context, protected readonly workspace: DartWorkspaceContext, protected readonly dartCapabilities: DartCapabilities) {
		this.sdks = workspace.sdks;
	}

	protected async runCommandForWorkspace(
		handler: (folder: string, args: string[], packageOrFolderDisplayName: string, alwaysShowOutput: boolean, operationProgress?: OperationProgress) => Promise<RunProcessResult | undefined>,
		placeHolder: string,
		args: string[],
		selection: vs.Uri | undefined,
		alwaysShowOutput = false,
		operationProgress?: OperationProgress,
		{ onlyShowWorkspaceRoots = false }: { onlyShowWorkspaceRoots?: boolean; } = {}
	): Promise<RunProcessResult | undefined> {
		const folderToRunCommandIn = await getFolderToRunCommandIn(this.logger, placeHolder, { selection, onlyShowWorkspaceRoots });
		if (!folderToRunCommandIn)
			return;


		const packageOrFolderDisplayName = getPackageOrFolderDisplayName(folderToRunCommandIn);
		return handler(folderToRunCommandIn, args, packageOrFolderDisplayName, alwaysShowOutput, operationProgress);
	}

	public runFlutter(args: string[], selection: vs.Uri | undefined, alwaysShowOutput = false, operationProgress?: OperationProgress, { onlyShowWorkspaceRoots = false }: { onlyShowWorkspaceRoots?: boolean; } = {}): Promise<RunProcessResult | undefined> {
		return this.runCommandForWorkspace(this.runFlutterInFolder.bind(this), `Select the folder to run "flutter ${args.join(" ")}" in`, args, selection, alwaysShowOutput, operationProgress, { onlyShowWorkspaceRoots });
	}

	public runFlutterInFolder(folder: string, args: string[], packageOrFolderDisplayName: string | undefined, alwaysShowOutput = false, operationProgress?: OperationProgress, customScript?: CustomScript): Promise<RunProcessResult | undefined> {
		if (!this.sdks.flutter)
			throw new Error("Flutter SDK not available");

		const execution = usingCustomScript(
			path.join(this.sdks.flutter, flutterPath),
			args,
			customScript,
		);

		const allArgs = getGlobalFlutterArgs()
			.concat(config.for(vs.Uri.file(folder)).flutterAdditionalArgs)
			.concat(execution.args);

		return this.runCommandInFolder(packageOrFolderDisplayName, folder, execution.executable, allArgs, alwaysShowOutput, operationProgress);
	}

	public runPub(args: string[], selection: vs.Uri | undefined, alwaysShowOutput = false, operationProgress?: OperationProgress, { onlyShowWorkspaceRoots = false }: { onlyShowWorkspaceRoots?: boolean; } = {}): Promise<RunProcessResult | undefined> {
		return this.runCommandForWorkspace(this.runPubInFolder.bind(this), `Select the folder to run "pub ${args.join(" ")}" in`, args, selection, alwaysShowOutput, operationProgress, { onlyShowWorkspaceRoots });
	}

	protected runPubInFolder(folder: string, args: string[], packageOrFolderDisplayName: string, alwaysShowOutput = false, operationProgress?: OperationProgress): Promise<RunProcessResult | undefined> {
		if (!this.sdks.dart)
			throw new Error("Dart SDK not available");

		args = args.concat(...config.for(vs.Uri.file(folder)).pubAdditionalArgs);

		const pubExecution = getPubExecutionInfo(this.sdks.dart, args);

		return this.runCommandInFolder(packageOrFolderDisplayName, folder, pubExecution.executable, pubExecution.args, alwaysShowOutput, operationProgress);
	}

	protected async runCommandInFolder(packageOrFolderDisplayName: string | undefined, folder: string, binPath: string, args: string[], alwaysShowOutput: boolean, operationProgress?: OperationProgress): Promise<RunProcessResult | undefined> {
		if (operationProgress?.cancellationToken.isCancellationRequested)
			return undefined;

		packageOrFolderDisplayName ??= path.basename(folder);
		const commandName = path.basename(binPath).split(".")[0]; // Trim file extension.

		// Figure out if there's already one of this command running, in which case we'll chain off the
		// end of it.
		const commandId = `${folder}|${commandName}|${args.join(",")}`;
		const existingProcess = this.runningCommands[commandId];
		if (existingProcess && !existingProcess.hasStarted && !existingProcess.isCancelled) {
			// We already have a queued version of this command so there's no value in queueing another;
			// just bail.
			return undefined;
		}

		const runWithProgress = async (progress: vs.Progress<{ message?: string; increment?: number }>, token: vs.CancellationToken) => {
			if (token.isCancellationRequested)
				return undefined;

			const currentExistingProcess = this.runningCommands[commandId];
			if (currentExistingProcess && !currentExistingProcess.hasStarted && !currentExistingProcess.isCancelled)
				return undefined;

			const channelName =
				commandName === packageOrFolderDisplayName
					? commandName
					: `${commandName} (${packageOrFolderDisplayName})`;
			const channel = channels.getOutputChannel(channelName, true);
			if (alwaysShowOutput)
				channel.show();

			if (currentExistingProcess) {
				progress.report({ message: "terminating previous command..." });
				currentExistingProcess.cancel();
			} else {
				channel.clear();
			}

			const chainedProcess = new ChainedProcess(this.logger, (currentProcess) => {
				channel.appendLine(`[${packageOrFolderDisplayName}] ${commandName} ${args.join(" ")}`);
				progress.report({ message: `${packageOrFolderDisplayName}...` });
				const proc = safeToolSpawn(folder, binPath, args);
				channels.runProcessInOutputChannel(proc, channel);
				this.logger.info(`(PROC ${proc.pid}) Spawned ${binPath} ${args.join(" ")} in ${folder}`, LogCategory.CommandProcesses);
				logProcess(this.logger, LogCategory.CommandProcesses, proc);

				// If we complete with a non-zero code, or don't complete within 30s, we should show
				// the output pane (unless the command was cancelled).
				let showOutputTimeout: NodeJS.Timeout | undefined;
				const timedOutPromise = new Promise<boolean>((resolve) => {
					showOutputTimeout = setTimeout(() => resolve(true), thirtySecondsInMs).unref();
				});
				void Promise.race([
					currentProcess.completed.then((result) => result !== undefined && result.exitCode !== 0, () => true),
					timedOutPromise,
				]).then((showOutput) => {
					clearTimeout(showOutputTimeout);
					if (showOutput && !currentProcess.isCancelled)
						channel.show(true);
				});

				return proc;
			}, currentExistingProcess);
			this.runningCommands[commandId] = chainedProcess;
			const cancelSubscription = token.onCancellationRequested(() => chainedProcess.cancel());

			try {
				if (token.isCancellationRequested)
					chainedProcess.cancel();
				chainedProcess.start();
				return await chainedProcess.completed;
			} finally {
				cancelSubscription.dispose();
				if (this.runningCommands[commandId] === chainedProcess)
					delete this.runningCommands[commandId];
			}
		};

		if (operationProgress)
			return runWithProgress(operationProgress.progressReporter ?? { report: () => undefined }, operationProgress.cancellationToken);

		return await vs.window.withProgress({
			cancellable: true,
			location: vs.ProgressLocation.Notification,
			title: `${commandName} ${args.join(" ")}`,
		}, (progress, token) => runWithProgress(progress, token));
	}

	protected async pickNewProjectParentFolder(): Promise<string | undefined> {
		// If already in a workspace, set the default folder to something nearby.
		const folders = await vs.window.showOpenDialog({
			canSelectFolders: true,
			defaultUri: this.context.profileState.lastUsedNewProjectPath ? vs.Uri.file(this.context.profileState.lastUsedNewProjectPath) : undefined,
			openLabel: "Select a folder to create the project in",
		});
		if (folders?.length !== 1)
			return undefined;
		const folderPath = fsPath(folders[0]);
		this.context.profileState.lastUsedNewProjectPath = folderPath;
		return folderPath;
	}

	protected validateProjectName(input: string, folderDir: string, kind: "Dart" | "Flutter", bannedNames: string[]) {
		if (!packageNameRegex.test(input))
			return `${kind} project names should be all lowercase, with underscores to separate words`;

		if (bannedNames.includes(input))
			return `You may not use ${input} as the name for a ${kind.toLowerCase()} project`;

		if (fs.existsSync(path.join(folderDir, input)))
			return `A project with this name already exists within the selected directory`;
	}

	public dispose(): void {
		for (const commandId of Object.keys(this.runningCommands))
			this.runningCommands[commandId]?.cancel();
		this.runningCommands = {};
		disposeAll(this.disposables);
	}
}

export class SdkCommands extends BaseSdkCommands {
	constructor(logger: Logger, context: Context, workspace: DartWorkspaceContext, dartCapabilities: DartCapabilities) {
		super(logger, context, workspace, dartCapabilities);
		const dartSdkManager = new DartSdkManager(this.logger, config, this.workspace.sdks);
		this.disposables.push(vs.commands.registerCommand("dart.changeSdk", () => dartSdkManager.changeSdk()));
		if (workspace.hasAnyFlutterProjects) {
			const flutterSdkManager = new FlutterSdkManager(this.logger, config, workspace.sdks);
			this.disposables.push(vs.commands.registerCommand("dart.changeFlutterSdk", () => flutterSdkManager.changeSdk()));
		}

		// Monitor version files for SDK upgrades.
		void this.setupVersionWatcher();
	}

	/// Public wrapper used by the extension API.
	public async runDartCommand(folder: string, args: string[], options?: { alwaysShowOutput?: boolean }): Promise<RunProcessResult | undefined> {
		if (!this.sdks.dart)
			throw new Error("Dart SDK not available");

		const alwaysShowOutput = options?.alwaysShowOutput ?? false;
		const dartExecutable = path.join(this.sdks.dart, dartVMPath);

		return this.runCommandInFolder(undefined, folder, dartExecutable, args, alwaysShowOutput);
	}

	private async setupVersionWatcher() {
		// On Windows, the watcher sometimes fires even if the file wasn't modified (could be when
		// accessed), so we need to filter those out. We can't just check the modified time is "recent"
		// because the unzip preserves the modification dates of the SDK. Instead, we'll capture the mtime
		// of the file at start, and then fire only if that time actually changes.
		const versionFile = path.join(this.sdks.dart, "version");
		const getModifiedTimeMs = async () => {
			try {
				return (await fs.promises.stat(versionFile)).mtime.getTime();
			} catch (error) {
				this.logger.warn(`Failed to check modification time on version file. ${String(error)}`);
				return;
			}
		};
		let lastModifiedTime = await getModifiedTimeMs();
		// If we couldn't get the initial modified time, we can't track this.
		if (!lastModifiedTime)
			return;

		const watcher = fs.watch(versionFile, { persistent: false }, async () => {
			if (!commandState.promptToReloadOnVersionChanges)
				return;

			const newModifiedTime = await getModifiedTimeMs();

			// Bail if we couldn't get a new modified time, or it was the same as the last one.
			if (!newModifiedTime || newModifiedTime === lastModifiedTime)
				return;

			lastModifiedTime = newModifiedTime;

			// Ensure we don't fire too often as some OSes may generate multiple events.
			commandState.promptToReloadOnVersionChanges = false;
			// Allow it again in 60 seconds.
			setTimeout(() => commandState.promptToReloadOnVersionChanges = true, 60000).unref();

			// Wait a short period before prompting.
			setTimeout(() => util.promptToReloadExtension(this.logger, {
				prompt: "Your Dart SDK has been updated. Reload using the new SDK?",
				restartReason: ExtensionRestartReason.AfterSdkVersionFileChange,
			}), 1000);
		});

		this.disposables.push({ dispose() { watcher.close(); } });
	}
}

export function markProjectCreationStarted(): void {
	commandState.numProjectCreationsInProgress++;
}
export function markProjectCreationEnded(): void {
	// File system watcher events for files written during `dart create` or `flutter create`
	// (such as `example/pubspec.yaml` in a plugin project) may arrive in the extension host
	// slightly after the creation process exits. Delay decrementing the counter so those
	// late events still see project creation as in-progress and don't trigger a redundant
	// automatic `pub get`.
	setTimeout(() => commandState.numProjectCreationsInProgress--, fiveSecondsInMs).unref();
}

/**
 * Represents a spawned SDK command process that can chain after an existing invocation
 * and terminate its underlying child process when cancelled.
 */
class ChainedProcess {
	private static processNumber = 1;
	public processNumber = ChainedProcess.processNumber++;
	private completer: PromiseCompleter<RunProcessResult | undefined> = new PromiseCompleter<RunProcessResult | undefined>();
	public readonly completed = this.completer.promise;
	private process: SpawnedProcess | undefined;
	private _isCancelled = false;
	private hasCompleted = false;
	private hasScheduled = false;
	private isSpawning = false;
	public get hasStarted(): boolean {
		return this.process !== undefined || this.isSpawning;
	}
	public get isCancelled(): boolean {
		return this._isCancelled;
	}

	constructor(
		private readonly logger: Logger,
		private readonly spawn: (chainedProcess: ChainedProcess) => SpawnedProcess,
		private readonly parent: ChainedProcess | undefined,
	) { }

	/**
	 * Starts this process immediately, or chains it to start once its parent completes.
	 */
	public start(): void {
		if (this.hasScheduled)
			throw new Error(`${this.processNumber} Can't start an already started process!`);
		this.hasScheduled = true;

		// We'll either start immediately, or if given a parent process only when it completes.
		if (this.parent)
			void this.parent.completed.then(() => this.spawnProcess(), () => this.spawnProcess());
		else
			this.spawnProcess();
	}

	/**
	 * Spawns the underlying child process, or resolves immediately with `undefined` if already cancelled.
	 */
	private spawnProcess(): void {
		if (this.process)
			throw new Error(`${this.processNumber} Can't start an already started process!`);
		if (this._isCancelled) {
			this.complete(undefined);
			return;
		}
		this.isSpawning = true;
		try {
			this.process = this.spawn(this);
		} catch (e) {
			this.hasCompleted = true;
			this.completer.reject(e instanceof Error ? e : new Error(String(e)));
			return;
		} finally {
			this.isSpawning = false;
		}
		this.process.stdout?.setEncoding("utf8");
		this.process.stderr?.setEncoding("utf8");

		const stdoutChunks: string[] = [];
		const stderrChunks: string[] = [];

		this.process.stdout?.on("data", (data: Buffer | string) => stdoutChunks.push(data.toString()));
		this.process.stderr?.on("data", (data: Buffer | string) => stderrChunks.push(data.toString()));

		let exitTimer: NodeJS.Timeout | undefined;
		const finish = (code: number | null) => {
			clearTimeout(exitTimer);
			this.complete({
				exitCode: nullToUndefined(code) ?? 1, // null means terminated by signal.
				stderr: stderrChunks.join(""),
				stdout: stdoutChunks.join(""),
			});
		};

		this.process.on("close", finish);
		// Also fall back to "exit" after a short delay in case a spawned child (such as a
		// Windows `.bat` wrapper's grandchild) inherits stdio and keeps the streams open.
		this.process.on("exit", (code) => {
			if (!this.hasCompleted) {
				clearTimeout(exitTimer);
				exitTimer = setTimeout(() => finish(code), 250).unref();
			}
		});
		// Handle async spawn errors such as ENOENT where "close" may never fire.
		this.process.on("error", () => finish(1));

		// Handle re-entrant cancellation triggered synchronously during spawn().
		if (this._isCancelled && !this.hasCompleted)
			this.terminateProcess();
	}

	/**
	 * Marks this command as cancelled and terminates its child process if already started.
	 */
	public cancel(): void {
		if (this._isCancelled || this.hasCompleted)
			return;

		this._isCancelled = true;
		this.terminateProcess();
	}

	private terminateProcess(): void {
		if (this.hasCompleted || !this.process)
			return;

		// Log before safeKill() so logs stay chronological if termination emits "close" synchronously.
		if (this.process.pid && this.process.pid > 0)
			this.logger.info(`(PROC ${this.process.pid}) Terminating process...`, LogCategory.CommandProcesses);
		safeKill(this.process);
	}

	private complete(result: RunProcessResult | undefined): void {
		if (this.hasCompleted)
			return;

		this.hasCompleted = true;
		this.completer.resolve(result);
	}
}
