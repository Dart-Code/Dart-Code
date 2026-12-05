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
	private _busy = false;
	readonly changed = new EventEmitter<boolean>();
	set busy(value: boolean) {
		if (this._busy === value)
			return;
		this._busy = value;
		this.changed.fire(value);
	}
	get busy(): boolean { return this._busy; }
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
	private lastStatuses: PubPackageStatus[] = [];
	private isDisposed = false;

	constructor(
		private readonly logger: Logger,
		private readonly workspaceContext: DartWorkspaceContext,
		private readonly getExcludedFolders: (folder: vs.WorkspaceFolder | undefined) => string[],
	) {
		this.item.name = "Pub Status";
		this.disposables.push(this.workspaceContext.events.onPackageMapChange.listen(() => this.scheduleRefresh(true)));
		this.disposables.push(pubPackageCommandState.changed.listen((busy) => {
			if (!busy)
				this.scheduleRefresh();
			else
				this.updateDisplay();
		}));
		this.disposables.push(vs.commands.registerCommand("dart.pubStatus.actions", () => this.showActions()));
		this.scheduleRefresh();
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
		if (this.isDisposed)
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
		if (this.isDisposed || !config.enablePub || this.workspaceContext.config.disableAutomaticPub)
			return;

		const projectFolders = await getAllProjectFolders(this.logger, this.getExcludedFolders, { requirePubspec: true, searchDepth: config.projectSearchDepth });
		const folderUris = uniq(projectFolders)
			.map((folder) => vs.Uri.file(folder))
			.filter((uri) => config.for(uri).promptToGetPackages);

		const statuses = getPubWorkspaceStatus(this.workspaceContext.sdks, this.logger, folderUris);
		this.lastStatuses = statuses;
		this.updateDisplay();
	}

	private updateDisplay(): void {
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
		if (upgradeUris.length > 0)
			picks.push({ label: "Run 'pub upgrade'", description: "for projects with an outdated SDK" });
		else
			picks.push({ label: "Run 'pub upgrade'", description: "choose a project" });
		picks.push({ label: "Run 'pub get'", description: outOfSyncUris.length > 0 ? "for out-of-sync projects" : "choose a project" });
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
