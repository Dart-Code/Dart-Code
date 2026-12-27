import * as vs from "vscode";
import { ClientCapabilities, FeatureState, StaticFeature } from "vscode-languageclient/node";
import { ClosingLabelsParams, PublishClosingLabelsNotification } from "../../../../../src/shared/analysis/lsp/custom_protocol";
import { IAmDisposable } from "../../../../../src/shared/interfaces";
import { disposeAll } from "../../../../../src/shared/utils";
import { DocumentCache } from "../../../../../src/shared/utils/document_cache";
import { findVisibleEditor } from "../../../../../src/shared/vscode/editors";
import { ClosingLabelsClient } from "../../../../../src/shared/vscode/interfaces";
import { config } from "../config";

const validLastCharacters = [")", "]"];

export class ClosingLabelsFeature implements StaticFeature {
	public clear() { }

	public fillClientCapabilities(capabilities: ClientCapabilities): void {
		capabilities.experimental ??= {};
		const experimental = capabilities.experimental as { closingLabels?: Record<string, never> };
		// In Oct 2026, we switched to preferring a capability for these instead
		// of initializationOption.
		experimental.closingLabels =
			config.closingLabels
				? {}
				: undefined;
	}

	public getState(): FeatureState {
		return { kind: "static" };
	}

	public initialize() { }
}

export class LspClosingLabelsDecorations implements IAmDisposable {
	private subscriptions: IAmDisposable[] = [];
	private closingLabels = new DocumentCache<ClosingLabelsParams>();
	private editors = new DocumentCache<vs.TextEditor>();
	private updateTimeouts = new DocumentCache<NodeJS.Timeout>();

	private decorationType: vs.TextEditorDecorationType;
	private closingLabelsPrefix: string;

	private buildDecorationType(): vs.TextEditorDecorationType {
		return vs.window.createTextEditorDecorationType({
			after: {
				color: new vs.ThemeColor("dart.closingLabels"),
				fontStyle: config.closingLabelsTextStyle,
				margin: "2px",
			},
			rangeBehavior: vs.DecorationRangeBehavior.ClosedOpen,
		});
	}

	/** Cancels and removes any pending debounced update timer for `uri`. */
	private clearUpdateTimeout(uri: vs.Uri): void {
		const timeout = this.updateTimeouts.get(uri);
		if (timeout !== undefined) {
			clearTimeout(timeout);
			this.updateTimeouts.delete(uri);
		}
	}

	constructor(private readonly analyzer: ClosingLabelsClient) {
		this.closingLabelsPrefix = config.closingLabelsPrefix;
		this.decorationType = this.buildDecorationType();

		this.subscriptions.push(this.analyzer.onNotification(PublishClosingLabelsNotification.type, (n) => {
			const uri = vs.Uri.parse(n.uri);
			this.closingLabels.set(uri, n);
			// Fire an update if it was for a visible editor.
			const editor = findVisibleEditor(uri);
			if (editor) {
				// Delay this so if we're getting lots of updates we don't flicker.
				this.clearUpdateTimeout(uri);
				this.updateTimeouts.set(uri, setTimeout(() => this.update(uri), 500).unref());
			}
		}));

		this.subscriptions.push(vs.window.onDidChangeVisibleTextEditors(() => this.updateAll()));
		this.subscriptions.push(vs.workspace.onDidCloseTextDocument((td) => {
			this.clearUpdateTimeout(td.uri);
			this.closingLabels.delete(td.uri);
			this.editors.delete(td.uri);
		}));
		this.subscriptions.push(vs.workspace.onDidChangeConfiguration((e) => {
			let needsUpdate = false;
			if (e.affectsConfiguration("dart.closingLabelsPrefix")) {
				needsUpdate = true;
				this.closingLabelsPrefix = config.closingLabelsPrefix;
			}
			if (e.affectsConfiguration("dart.closingLabels") || e.affectsConfiguration("dart.closingLabelsTextStyle")) {
				needsUpdate = true;
				this.decorationType.dispose();
				this.decorationType = this.buildDecorationType();
			}
			if (needsUpdate) {
				this.updateAll();
			}
		}));

		this.updateAll();
	}

	private updateAll() {
		for (const editor of vs.window.visibleTextEditors)
			this.update(editor.document.uri);
	}

	private update(uri: vs.Uri) {
		this.clearUpdateTimeout(uri);
		if (!this.closingLabels.has(uri))
			return;

		const editor = findVisibleEditor(uri);
		if (!editor) return;

		const decorations: Record<number, vs.DecorationOptions & { renderOptions: { after: { contentText: string } } }> = {};
		for (const r of this.closingLabels.get(uri)?.labels ?? []) {
			const labelRange = this.analyzer.protocol2CodeConverter.asRange(r.range);

			// Ensure the label we got looks like a sensible range, otherwise the outline info
			// might be stale (eg. we sent two updates, and the outline from in between them just
			// arrived). In this case, we'll just bail and do nothing, assuming a future update will
			// have the correct info.
			const finalCharacterPosition = labelRange.end;
			if (finalCharacterPosition.character < 1)
				return;

			const finalCharacterRange = new vs.Range(finalCharacterPosition.translate({ characterDelta: -1 }), finalCharacterPosition);
			const finalCharacterText = editor.document.getText(finalCharacterRange);
			if (!validLastCharacters.includes(finalCharacterText))
				return;

			// Get the end of the line where we'll show the labels.
			const endOfLine = editor.document.lineAt(finalCharacterPosition).range.end;

			const existingDecorationForLine = decorations[endOfLine.line];
			if (existingDecorationForLine) {
				existingDecorationForLine.renderOptions.after.contentText = this.closingLabelsPrefix + r.label + " " + existingDecorationForLine.renderOptions.after.contentText;
			} else {
				const dec = {
					range: new vs.Range(labelRange.start, endOfLine),
					renderOptions: { after: { contentText: this.closingLabelsPrefix + r.label } },
				};
				decorations[endOfLine.line] = dec;
			}
		}

		this.editors.set(uri, editor);
		editor.setDecorations(this.decorationType, Object.values(decorations));
	}

	public dispose() {
		for (const timeout of this.updateTimeouts.values())
			clearTimeout(timeout);
		this.updateTimeouts.clear();
		this.closingLabels.clear();

		for (const editor of this.editors.values()) {
			try {
				editor.setDecorations(this.decorationType, []);
			} catch {
				// It's possible the editor was closed, but there
				// doesn't seem to be a way to tell.
			}
		}
		this.editors.clear();
		this.decorationType.dispose();
		disposeAll(this.subscriptions);
	}
}
