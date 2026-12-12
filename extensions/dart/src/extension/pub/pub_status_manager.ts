import * as path from "path";
import * as vs from "vscode";
import { isDartCodeTestRun, tenSecondsInMs } from "../../../../../src/shared/constants";
import { DartWorkspaceContext, IAmDisposable, Logger } from "../../../../../src/shared/interfaces";
import { disposeAll, uniq } from "../../../../../src/shared/utils";
import { fsPath } from "../../../../../src/shared/utils/fs";
import { getPubWorkspaceStatus, promptToRunPubGet, promptToRunPubUpgrade, runPubGet } from "../../../../../src/shared/vscode/pub";
import { clearCaches, getAllProjectFolders, isInHiddenFolder, isInsideFolderNamed } from "../../../../../src/shared/vscode/utils";
import { config } from "../config";
import { commandState } from "../commands/sdk";

/**
 * Watches pubspec files and computes whether packages need fetching,
 * prompting or auto-running `pub get`/`pub upgrade` as configured. This is
 * deliberately separate from `PackageCommands`, which only registers and
 * executes Pub commands.
 */
export class PubStatusManager implements IAmDisposable {
	private readonly disposables: IAmDisposable[] = [];
	private isDisposed = false;
	private isFetchingPackages = false;
	private fetchResetTimer: NodeJS.Timeout | undefined;
	private runPubGetDelayTimer: NodeJS.Timeout | undefined;
	private saveReasonResetTimer: NodeJS.Timeout | undefined;

	/**
	 * The reason for the last pubspec save. Resets after 1s so watcher events can
	 * be attributed to in-IDE saves rather than external changes.
	 */
	private lastPubspecSaveReason: vs.TextDocumentSaveReason | undefined;

	constructor(
		private readonly logger: Logger,
		private readonly workspace: DartWorkspaceContext,
		private readonly getExcludedFolders: (f: vs.WorkspaceFolder | undefined) => string[],
	) {
		this.setupPubspecWatcher();
	}

	private setupPubspecWatcher() {
		// Create the watcher regardless of enablePub setting, because the handler will check
		// and then we don't have to create/destroy as settings change.
		this.disposables.push(vs.workspace.onWillSaveTextDocument((e) => {
			if (this.isDisposed)
				return;
			const name = path.basename(fsPath(e.document.uri)).toLowerCase();
			if (name === "pubspec.yaml" || name === "pubspec_overrides.yaml") {
				this.lastPubspecSaveReason = e.reason;
				if (this.saveReasonResetTimer)
					clearTimeout(this.saveReasonResetTimer);
				this.saveReasonResetTimer = setTimeout(() => this.lastPubspecSaveReason = undefined, 1000);
			}
		}));
		const watcher = vs.workspace.createFileSystemWatcher("**/pubspec{,_overrides}.yaml");
		this.disposables.push(watcher);
		watcher.onDidChange(this.handlePubspecChange.bind(this));
		watcher.onDidCreate(this.handlePubspecCreated.bind(this));
		watcher.onDidDelete(this.handlePubspecDeleted.bind(this));
	}

	/**
	 * Returns true for hidden/build pubspec events that should be ignored.
	 * `isManualSave` is true only for changes attributable to in-IDE saves.
	 */
	private isIgnoredPubspecEvent(uri: vs.Uri, isManualSave: boolean): boolean {
		// Never do anything for files inside hidden or build folders. Check the
		// path relative to the containing workspace folder so that hidden folders
		// in ancestors of the workspace folder don't ignore the whole workspace.
		if (isInHiddenFolder(uri) || (!isManualSave && isInsideFolderNamed(uri, "build"))) {
			this.logger.info(`Skipping pubspec change for ignored folder ${fsPath(uri)}`);
			return true;
		}
		return false;
	}

	/** Handles watcher changes to existing pubspec files. */
	public handlePubspecChange(uri: vs.Uri) {
		if (this.isDisposed || !config.enablePub)
			return;

		const isManualSave = !!this.lastPubspecSaveReason;
		if (this.isIgnoredPubspecEvent(uri, isManualSave))
			return;

		this.logger.info(`Pubspec ${fsPath(uri)} was modified`);
		this.schedulePubGet(uri, isManualSave);
	}

	/** Handles creation of a pubspec and invalidates discovered projects. */
	public handlePubspecCreated(uri: vs.Uri) {
		this.handlePubspecCreateOrDelete(uri, "created");
	}

	/** Handles deletion of a pubspec without running pub get for a missing file. */
	public handlePubspecDeleted(uri: vs.Uri) {
		this.handlePubspecCreateOrDelete(uri, "deleted");
	}

	/** Invalidates the project cache for pubspec creations and deletions. */
	private handlePubspecCreateOrDelete(uri: vs.Uri, kind: "created" | "deleted") {
		if (this.isDisposed || !config.enablePub)
			return;
		if (this.isIgnoredPubspecEvent(uri, false))
			return;

		clearCaches();
		this.logger.info(`Pubspec ${fsPath(uri)} was ${kind}`);
		if (kind === "created")
			this.schedulePubGet(uri, false);
	}

	/** Debounces package resolution for a pubspec change and its workspace. */
	private schedulePubGet(uri: vs.Uri, isManualSave: boolean) {
		if (this.isDisposed)
			return;
		const conf = config.for(uri);

		// Don't do anything if we're disabled.
		if (conf.runPubGetOnPubspecChanges === "never") {
			this.logger.info(`Automatically running "pub get" is disabled`);
			return;
		}

		// Or if the workspace config says we shouldn't run.
		if (this.workspace.config.disableAutomaticPub) {
			this.logger.info(`Workspace suppresses automatic "pub"`);
			return;
		}

		// Don't do anything for non-editor changes if we're in the middle of creating
		// projects, as packages may be fetched automatically.
		if (!isManualSave && commandState.numProjectCreationsInProgress > 0) {
			this.logger.info("Skipping package fetch because project creation is in progress");
			return;
		}

		// Cancel any existing delayed timer.
		if (this.runPubGetDelayTimer) {
			clearTimeout(this.runPubGetDelayTimer);
		}

		// If the save was triggered by one of the auto-save options, then debounce longer.
		const debounceDuration = isManualSave && (
			this.lastPubspecSaveReason === vs.TextDocumentSaveReason.FocusOut
			|| this.lastPubspecSaveReason === vs.TextDocumentSaveReason.AfterDelay
		) ? (isDartCodeTestRun ? 3000 : 10000) : 1000;

		const projectUri = vs.Uri.file(path.dirname(fsPath(uri)));
		this.runPubGetDelayTimer = setTimeout(() => {
			this.runPubGetDelayTimer = undefined;
			this.lastPubspecSaveReason = undefined;
			void this.fetchPackagesOrPrompt(projectUri, { alwaysPrompt: conf.runPubGetOnPubspecChanges === "prompt" });
		}, debounceDuration); // TODO: Does this need to be configurable?
	}

	public async fetchPackagesOrPrompt(triggeredByUri: vs.Uri | undefined, options?: { alwaysPrompt?: boolean, upgradeOnSdkChange?: boolean }): Promise<void> {
		if (this.isDisposed || !config.enablePub)
			return;

		if (this.isFetchingPackages) {
			this.logger.info(`Already running pub get, skipping!`);
			return;
		}
		this.isFetchingPackages = true;
		// VS Code will hide any prompt after 10seconds, so if the user didn't respond within 10s we assume this prompt is not
		// going to be responded to and should clear the flag to avoid run-pub-get-on-save not working.
		// Clear any pending reset from a previous fetch so it cannot clear the flag
		// while this fetch is still running.
		if (this.fetchResetTimer)
			clearTimeout(this.fetchResetTimer);
		const resetTimer = setTimeout(() => {
			if (this.fetchResetTimer === resetTimer) {
				this.fetchResetTimer = undefined;
				this.isFetchingPackages = false;
			}
		}, tenSecondsInMs);
		this.fetchResetTimer = resetTimer;
		resetTimer.unref();

		try {
			const forcePrompt = options?.alwaysPrompt;
			// We debounced so we might get here and have multiple projects to fetch for
			// for ex. when we change Git branch we might change many files at once. So
			// check how many there are, and if there are:
			//   0 - then just use Uri
			//   1 - then just do that one
			//   more than 1 - prompt to do all
			const projectFolders = await getAllProjectFolders(this.logger, this.getExcludedFolders, { requirePubspec: true, searchDepth: config.projectSearchDepth });
			// TODO(dantup): See if we can migrate this to use the getPubWorkspaceFolderOrPackageFolderPath/Uri and getPubWorkspaceOrPackageFolderUris helpers which might simplify this?
			const pubStatuses = getPubWorkspaceStatus(
				this.workspace.sdks,
				this.logger,
				uniq(projectFolders).map((projectFolder) => vs.Uri.file(projectFolder)).filter((uri) => config.for(uri).promptToGetPackages)
			)
				.filter((result) => result.pubRequired);
			this.logger.info(`Found pub status for ${pubStatuses.length} folders:${pubStatuses.map((result) => `\n    ${fsPath(result.folderUri)} (pubRequired?: ${result.pubRequired}, reason: ${result.reason})`).join("")}`);

			const someProjectsRequirePubUpgrade = pubStatuses.some((result) => result.pubRequired === "UPGRADE");

			if (this.isDisposed)
				return;
			if (options?.upgradeOnSdkChange && someProjectsRequirePubUpgrade)
				await promptToRunPubUpgrade(pubStatuses);
			else if (!forcePrompt && pubStatuses.length === 0 && triggeredByUri)
				await this.runPubGetWithRelatives(projectFolders, triggeredByUri);
			else if (!forcePrompt && pubStatuses.length === 1)
				await this.runPubGetWithRelatives(projectFolders, pubStatuses[0].folderUri);
			else if (pubStatuses.length)
				await promptToRunPubGet(pubStatuses);
		} finally {
			if (this.fetchResetTimer === resetTimer) {
				clearTimeout(resetTimer);
				this.fetchResetTimer = undefined;
				this.isFetchingPackages = false;
			}
		}
	}

	private async runPubGetWithRelatives(allProjectFolders: string[], triggeredProjectUri: vs.Uri) {
		const triggeredProjectFolder = fsPath(triggeredProjectUri);

		const walkDirection = config.runPubGetOnNestedProjects;

		const fetchBoth = walkDirection === "both";
		const fetchUp = walkDirection === "above" || fetchBoth;
		const fetchDown = walkDirection === "below" || fetchBoth;
		let projectsToFetch = [triggeredProjectFolder];
		if (walkDirection) {
			for (const projectFolder of allProjectFolders) {
				if (fetchUp && triggeredProjectFolder.startsWith(projectFolder))
					projectsToFetch.push(projectFolder);
				if (fetchDown && projectFolder.startsWith(triggeredProjectFolder))
					projectsToFetch.push(projectFolder);
			}
		}

		projectsToFetch = uniq(projectsToFetch);
		await runPubGet(projectsToFetch.map((projectFolder) => vs.Uri.file(projectFolder)));
	}

	public dispose() {
		this.isDisposed = true;
		if (this.fetchResetTimer)
			clearTimeout(this.fetchResetTimer);
		if (this.runPubGetDelayTimer)
			clearTimeout(this.runPubGetDelayTimer);
		if (this.saveReasonResetTimer)
			clearTimeout(this.saveReasonResetTimer);
		disposeAll(this.disposables);
	}
}
