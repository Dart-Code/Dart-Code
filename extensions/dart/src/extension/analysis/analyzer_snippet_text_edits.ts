import * as vs from "vscode";
import { ClientCapabilities, FeatureState, StaticFeature } from "vscode-languageclient";
import { LanguageClient } from "vscode-languageclient/node";
import { IAmDisposable } from "../../../../../src/shared/interfaces";
import { disposeAll } from "../../../../../src/shared/utils";
import { config } from "../config";

export class SnippetTextEditFeature implements IAmDisposable {
	private disposables: IAmDisposable[] = [];

	constructor(client: LanguageClient) {
		this.disposables.push(vs.commands.registerCommand("_dart.applySnippetTextEdit", this.applySnippetTextEdit.bind(this)));
		this.addMiddleware(client);
	}

	public get feature(): StaticFeature {
		const snippetTextEditsEnabled = config.lspSnippetTextEdits;

		return {
			clear() { },
			fillClientCapabilities(capabilities: ClientCapabilities) {
				capabilities.experimental ??= {};
				const experimental = capabilities.experimental as { snippetTextEdit?: boolean };
				if (snippetTextEditsEnabled) {
					experimental.snippetTextEdit = true;
				}
			},
			getState(): FeatureState {
				return { kind: "static" };
			},
			initialize() { },
		};
	}

	/**
	 * Rewrites single-edit code actions marked with `isCustomSnippet` into `_dart.applySnippetTextEdit`
	 * commands so they are inserted as snippets rather than plain text edits.
	 */
	public rewriteSnippetTextEditsToCommands(documentVersion: number, res: Array<vs.Command | vs.CodeAction> | null | undefined) {
		if (!res)
			return;

		for (const action of res) {
			if (!("edit" in action) || !action.edit)
				continue;

			const entries = action.edit.entries();
			if (entries.length !== 1 || entries[0][1].length !== 1)
				continue;

			const [uri, edits] = entries[0];
			const textEdit = edits[0] as vs.TextEdit & { isCustomSnippet?: boolean };
			// HACK: Check the injected "isCustomSnippet" field added in the asWorkspaceEdit overrides.
			if (!textEdit.isCustomSnippet)
				continue;

			// HACK: Work around the server producing 0th choice tabstops that are not valid until a
			// server fix lands. "Upgrade" choice from tabstop 0 to tabstop 1 when there is no tabstop 1.
			// https://github.com/Dart-Code/Dart-Code/issues/3996
			const hasZeroChoiceTabstop = textEdit.newText.includes("${0|") && textEdit.newText.includes("|}");
			const hasFirstTabstop = textEdit.newText.includes("${1") || textEdit.newText.includes("$1");
			if (hasZeroChoiceTabstop && !hasFirstTabstop)
				textEdit.newText = textEdit.newText.replace("${0|", "${1|");

			action.edit = undefined;
			action.command = {
				arguments: [documentVersion, uri, textEdit],
				command: "_dart.applySnippetTextEdit",
				title: "Apply edit",
			};
		}
	}

	private addMiddleware(client: LanguageClient) {
		const middleware = client.clientOptions.middleware ??= {};
		const previousProvideCodeActions = middleware.provideCodeActions;
		middleware.provideCodeActions = async (document, range, context, token, next) => {
			const documentVersion = document.version;
			const res = await (previousProvideCodeActions
				? previousProvideCodeActions(document, range, context, token, next)
				: next(document, range, context, token)) ?? [];

			this.rewriteSnippetTextEditsToCommands(documentVersion, res);
			return res;
		};
	}

	private async applySnippetTextEdit(documentVersion: number, uri: vs.Uri, edit: vs.TextEdit) {
		const doc = await vs.workspace.openTextDocument(uri);
		const editor = await vs.window.showTextDocument(doc);

		if (doc.version !== documentVersion) {
			void vs.window.showErrorMessage(`Unable to apply snippet, document was modified`);
			return;
		}

		const snippet = new vs.SnippetString(edit.newText);
		await editor.insertSnippet(snippet, edit.range, { keepWhitespace: true, undoStopBefore: true, undoStopAfter: true });
	}

	public dispose(): void {
		disposeAll(this.disposables);
	}
}
