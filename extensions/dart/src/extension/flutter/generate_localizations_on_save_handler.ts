import * as path from "path";
import { commands, TextDocumentSaveReason, Uri, workspace } from "vscode";
import { IAmDisposable } from "../../../../../src/shared/interfaces";
import { disposeAll } from "../../../../../src/shared/utils";
import { fsPath } from "../../../../../src/shared/utils/fs";
import { isWithinWorkspace, locateBestProjectRoot } from "../../../../../src/shared/vscode/project";
import { isInsideFolderNamed } from "../../../../../src/shared/vscode/utils";
import { config } from "../config";
import { isInsideFlutterProject } from "../utils";

export class GenerateLocalizationsOnSaveHandler implements IAmDisposable {
	private disposables: IAmDisposable[] = [];
	private readonly debounceDelayTimers = new Map<string, NodeJS.Timeout>();

	// Track save reason and dirty state per file so multi-file saves (Save All) do not clobber one another.
	private readonly pendingSaveState = new Map<string, { reason: TextDocumentSaveReason; isDirty: boolean }>();

	constructor() {
		this.disposables.push(workspace.onWillSaveTextDocument((e) => {
			if (!this.isGeneratableFile(e.document))
				return;

			this.pendingSaveState.set(fsPath(e.document.uri), {
				isDirty: e.document.isDirty,
				reason: e.reason,
			});
		}));
		this.disposables.push(workspace.onDidSaveTextDocument((td) => {
			this.triggerGeneration(td);
		}));
	}

	/**
	 * Schedules a debounced `flutter.task.genl10n` task for the saved `.arb` file's project
	 * when enabled by `dart.flutterGenerateLocalizationsOnSave`.
	 */
	private triggerGeneration(file: { uri: Uri, isUntitled?: boolean, languageId?: string }) {
		if (!this.isGeneratableFile(file))
			return;

		const filePath = fsPath(file.uri);
		const saveState = this.pendingSaveState.get(filePath);
		this.pendingSaveState.delete(filePath);

		const isAutoSave = saveState?.reason === TextDocumentSaveReason.FocusOut ||
			saveState?.reason === TextDocumentSaveReason.AfterDelay;
		const isDirty = saveState?.isDirty ?? false;

		const configSetting = config.flutterGenerateLocalizationsOnSave;
		if (configSetting === "never" || (isAutoSave && (configSetting === "manual" || configSetting === "manualIfDirty")))
			return;

		if (!isDirty && (configSetting === "manualIfDirty" || configSetting === "allIfDirty"))
			return;

		const commandToRun = "flutter.task.genl10n";
		const projectRoot = locateBestProjectRoot(filePath) ?? filePath;

		// Debounce per project to avoid running gen-l10n multiple times for the same project during multi-file-save (Save All).
		// Hopefully we can improve in future: https://github.com/microsoft/vscode/issues/86087
		const existingTimer = this.debounceDelayTimers.get(projectRoot);
		if (existingTimer)
			clearTimeout(existingTimer);

		this.debounceDelayTimers.set(projectRoot, setTimeout(() => {
			this.debounceDelayTimers.delete(projectRoot);
			void commands.executeCommand(commandToRun, file.uri);
		}, 200));
	}

	private isGeneratableFile(file: { uri: Uri, isUntitled?: boolean, languageId?: string }) {
		// Never do anything for files inside .dart_tool folders.
		if (isInsideFolderNamed(file.uri, ".dart_tool"))
			return false;

		// Bail out if we're in an external file, or not Dart.
		if (!isWithinWorkspace(fsPath(file.uri)) || !this.isArbDocument(file))
			return false;

		if (!isInsideFlutterProject(file.uri))
			return false;

		return true;
	}

	private isArbDocument(file: { uri: Uri, isUntitled?: boolean, languageId?: string }): boolean {
		if (file.isUntitled || !fsPath(file.uri) || file.uri.scheme !== "file")
			return false;

		const extName = path.extname(fsPath(file.uri));
		const extension = extName ? extName.substr(1) : undefined;

		return extension === "arb";
	}

	public dispose(): void | Promise<void> {
		for (const timer of this.debounceDelayTimers.values())
			clearTimeout(timer);
		this.debounceDelayTimers.clear();
		this.pendingSaveState.clear();

		disposeAll(this.disposables);
	}
}
