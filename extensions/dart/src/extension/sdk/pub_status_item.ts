import * as vs from "vscode";
import { DartWorkspaceContext, IAmDisposable, Logger } from "../../../../../src/shared/interfaces";
import { EventEmitter } from "../../../../../src/shared/events";
import { getAllProjectFolders } from "../../../../../src/shared/vscode/utils";
import { ANALYSIS_FILTERS } from "../../../../../src/shared/vscode/constants";
import { getLanguageStatusItem } from "../../../../../src/shared/vscode/status_bar";
import { PubPackageStatus, getPubWorkspaceStatus, summarizePubStatuses } from "../../../../../src/shared/vscode/pub";
import { fsPath } from "../../../../../src/shared/utils/fs";
import { disposeAll, uniq } from "../../../../../src/shared/utils";
import { getOutputChannel } from "../commands/channels";
import { config } from "../config";

/**
 * Shared state for pub get/upgrade commands so the Language Status row can
 * show a busy spinner while any package command is running (whether triggered
 * from this row, a prompt, or a command palette action).
 */
class PubPackageCommandState {
	private _activeCount = 0;
	readonly changed = new EventEmitter<boolean>();
	begin(): void {
		this._activeCount++;
		if (this._activeCount === 1)
			this.changed.fire(true);
	}
	end(): void {
		this._activeCount = Math.max(0, this._activeCount - 1);
		if (this._activeCount === 0)
			this.changed.fire(false);
	}
	get busy(): boolean { return this._activeCount > 0; }
	dispose() { this.changed.dispose(); }
}

export const pubPackageCommandState = new PubPackageCommandState();

const pubStatusDebounceMs = 500;

/**
 * Workspace-wide "Pub Status" row in the Language Status (`{}`) flyout.
 *
 * Shows whether Pub packages are up to date, out of sync (`pub get` needed),
 * or an SDK upgrade is recommended (`pub upgrade` needed), and provides a
 * consistent action menu. See https://github.com/Dart-Code/Dart-Code/issues/4262.
 */
export class PubStatusItem implements IAmDisposable {
	private readonly item = getLanguageStatusItem("dart.pubStatus", ANALYSIS_FILTERS);
	private readonly disposables: IAmDisposable[] = [];
	private dismissed = false;
	private refreshTimer: NodeJS.Timeout | undefined;
	private refreshSeq = 0;
	private lastStatuses: PubPackageStatus[] = [];
	private isDisposed = false;
	private started = false;

	constructor(
		private readonly logger: Logger,
		private readonly workspaceContext: DartWorkspaceContext,
		private readonly getExcludedFolders: (folder: vs.WorkspaceFolder | undefined) => string[],
	) {
		this.item.name = "Pub Status";
		this.disposables.push(this.workspaceContext.events.onPackageMapChange.listen(() => this.scheduleRefresh(true)));
		this.disposables.push(pubPackageCommandState.changed.listen((busy) => {
			// Reflect the spinner immediately, then refresh the status once the
			// last command finishes (its package_config writes may have changed it).
			this.updateDisplay();
			if (!busy)
				this.scheduleRefresh();
		}));
		this.disposables.push(vs.commands.registerCommand("dart.pubStatus.actions", () => this.showActions()));
		// Deliberately does not refresh on construction: the workspace scan would
		// compete with LSP startup. start() is called once the initial package
		// check runs (after initial analysis or the fallback timeout).
	}

	/**
	 * Enables the status row and performs the initial refresh. Called from the
	 * same deferred point as the startup package check so the filesystem scan
	 * does not compete with analysis startup.
	 */
	public start(): void {
		if (this.started || this.isDisposed)
			return;
		this.started = true;
		this.scheduleRefresh();
	}

	public get statusItem(): Omit<vs.LanguageStatusItem, "dispose"> {
		return this.item;
	}

	/**
	 * Called when a pubspec/pubspec_overrides file changes. Refreshes the status
	 * even when automatic "pub get" is disabled, since the status row should
	 * still reflect the workspace state.
	 */
	public notifyPubspecChanged(): void {
		this.scheduleRefresh(true);
	}

	private scheduleRefresh(resetDismissal = false): void {
		if (!this.started || this.isDisposed)
			return;
		if (resetDismissal)
			this.dismissed = false;
		if (this.refreshTimer)
			clearTimeout(this.refreshTimer);
		this.refreshTimer = setTimeout(() => {
			this.refreshTimer = undefined;
			void this.refresh();
		}, pubStatusDebounceMs);
	}

	public async refresh(): Promise<void> {
		const seq = ++this.refreshSeq;
		try {
			if (this.isDisposed || !config.enablePub || this.workspaceContext.config.disableAutomaticPub)
				return;

			const projectFolders = await getAllProjectFolders(this.logger, this.getExcludedFolders, { requirePubspec: true, searchDepth: config.projectSearchDepth });
			// A newer refresh was scheduled while we were scanning, or we were
			// disposed — discard this (potentially stale) result.
			if (this.isDisposed || seq !== this.refreshSeq)
				return;

			const folderUris = uniq(projectFolders)
				.map((folder) => vs.Uri.file(folder))
				.filter((uri) => config.for(uri).promptToGetPackages);

			const statuses = getPubWorkspaceStatus(this.workspaceContext.sdks, this.logger, folderUris);
			this.lastStatuses = statuses;
			this.updateDisplay();
		} catch (error) {
			this.logger.error(`Failed to refresh Pub status: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	private updateDisplay(): void {
		if (!this.started)
			return;
		this.item.busy = pubPackageCommandState.busy;

		if (!config.enablePub || this.workspaceContext.config.disableAutomaticPub)
			return;

		const summary = summarizePubStatuses(this.lastStatuses);
		const upgradeCount = summary.upgradeRecommended.length;
		const outOfSyncCount = summary.outOfSync.length;
		const hasWarning = upgradeCount > 0 || outOfSyncCount > 0;
		const severity = hasWarning && !this.dismissed
			? vs.LanguageStatusSeverity.Warning
			: vs.LanguageStatusSeverity.Information;

		if (this.lastStatuses.length === 0) {
			this.item.text = "Pub: No projects";
			this.item.command = undefined;
		} else if (upgradeCount > 0) {
			this.item.text = "Pub: Upgrade recommended";
			this.item.command = { command: "dart.pubStatus.actions", title: "actions" };
		} else if (outOfSyncCount === 1) {
			this.item.text = "Pub: Out of sync";
			this.item.command = { command: "dart.pubStatus.actions", title: "actions" };
		} else if (outOfSyncCount > 1) {
			this.item.text = `Pub: ${outOfSyncCount} out of sync`;
			this.item.command = { command: "dart.pubStatus.actions", title: "actions" };
		} else {
			this.item.text = "Pub: Up to date";
			this.item.command = { command: "dart.pubStatus.actions", title: "actions" };
		}
		this.item.severity = severity;
	}

	private async showActions(): Promise<void> {
		const summary = summarizePubStatuses(this.lastStatuses);
		const upgradeUris = summary.upgradeRecommended.map((s) => s.folderUri);
		const outOfSyncUris = summary.outOfSync.map((s) => s.folderUri);
		const hasWarning = upgradeUris.length > 0 || outOfSyncUris.length > 0;

		const picks: vs.QuickPickItem[] = [];
		const getPick: vs.QuickPickItem = { label: "Run 'pub get'", description: outOfSyncUris.length > 0 ? "for out-of-sync projects" : "choose a project" };
		const upgradePick: vs.QuickPickItem = { label: "Run 'pub upgrade'", description: upgradeUris.length > 0 ? "for projects with an outdated SDK" : "choose a project" };
		// "pub upgrade" is placed first only when an SDK upgrade is recommended.
		picks.push(...(upgradeUris.length > 0 ? [upgradePick, getPick] : [getPick, upgradePick]));
		picks.push({ label: "Run 'pub outdated'" });
		if (outOfSyncUris.length > 0 || upgradeUris.length > 0)
			picks.push({ label: "Show out-of-sync details" });
		if (hasWarning && !this.dismissed)
			picks.push({ label: "Dismiss warning" });

		const pick = await vs.window.showQuickPick(picks, { placeHolder: "Pub packages" });
		if (!pick)
			return;

		switch (pick.label) {
			case "Run 'pub upgrade'":
				await vs.commands.executeCommand("dart.upgradePackages", upgradeUris.length > 0 ? upgradeUris : undefined);
				break;
			case "Run 'pub get'":
				await vs.commands.executeCommand("dart.getPackages", outOfSyncUris.length > 0 ? outOfSyncUris : undefined);
				break;
			case "Run 'pub outdated'":
				await vs.commands.executeCommand("dart.listOutdatedPackages", undefined);
				break;
			case "Show out-of-sync details":
				this.showOutOfSyncDetails();
				break;
			case "Dismiss warning":
				this.dismissed = true;
				this.updateDisplay();
				break;
		}
		this.scheduleRefresh();
	}

	private showOutOfSyncDetails(): void {
		const channel = getOutputChannel("Pub Status");
		channel.clear();
		const summary = summarizePubStatuses(this.lastStatuses);
		const flagged = [...summary.upgradeRecommended, ...summary.outOfSync];
		if (!flagged.length) {
			channel.appendLine("All Pub packages are up to date.");
		} else {
			for (const status of flagged)
				channel.appendLine(`${status.pubRequired === "UPGRADE" ? "Upgrade recommended" : "Out of sync"}: ${fsPath(status.folderUri)}\n    ${status.reason ?? ""}`);
		}
		channel.show();
	}

	public dispose(): void {
		this.isDisposed = true;
		if (this.refreshTimer)
			clearTimeout(this.refreshTimer);
		disposeAll(this.disposables, this.logger);
	}
}
