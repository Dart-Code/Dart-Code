import * as vs from "vscode";
import { FlutterOutline } from "../../../../../src/shared/analysis/lsp/custom_protocol";
import { IAmDisposable, Logger } from "../../../../../src/shared/interfaces";
import { disposeAll } from "../../../../../src/shared/utils";
import { fsPath } from "../../../../../src/shared/utils/fs";
import { docsIconPathFormat } from "../../../../../src/shared/vscode/extension_utils";
import { IconRangeComputerLsp } from "../../../../../src/shared/vscode/icon_range_computer";
import { LspAnalyzer } from "../analysis/analyzer";
import { isAnalyzable } from "../utils";

export class FlutterIconDecorations implements IAmDisposable {
	protected readonly subscriptions: IAmDisposable[] = [];
	protected activeEditor?: vs.TextEditor;
	private readonly decorationTypes = new Map<string, vs.TextEditorDecorationType>();
	private readonly computer: IconRangeComputerLsp;
	private readonly initialUpdateImmediate: NodeJS.Immediate;
	private isDisposed = false;

	constructor(logger: Logger, private readonly analyzer: LspAnalyzer) {
		this.subscriptions.push(vs.window.onDidChangeActiveTextEditor((e) => {
			this.setTrackingFile(e);
			this.update();
		}));
		this.initialUpdateImmediate = setImmediate(() => {
			if (this.isDisposed)
				return;
			this.setTrackingFile(vs.window.activeTextEditor);
			this.update();
		});
		this.computer = new IconRangeComputerLsp(logger);

		this.subscriptions.push(this.analyzer.fileTracker.onFlutterOutline((op) => {
			if (this.activeEditor && fsPath(this.activeEditor.document.uri) === fsPath(vs.Uri.parse(op.uri))) {
				this.update(op.outline);
			}
		}));
	}

	protected update(outline?: FlutterOutline) {
		if (this.isDisposed || !this.activeEditor)
			return;

		outline ??= this.analyzer.fileTracker.getFlutterOutlineFor(this.activeEditor.document.uri);

		if (!outline)
			return;

		const results = this.computer.compute(outline);

		this.render(results);
	}

	protected render(results: Record<string, vs.Range[]>) {
		if (this.isDisposed || !this.activeEditor)
			return;

		// Each icon type needs to be its own decoration, so here we update our main list
		// with any new ones we hadn't previously created.
		for (const iconName of Object.keys(results)) {
			if (!this.decorationTypes.has(iconName)) {
				const decorationType = vs.window.createTextEditorDecorationType({
					gutterIconPath: vs.Uri.parse(docsIconPathFormat.replace("$1", iconName)),
					gutterIconSize: "75%",
				});
				this.decorationTypes.set(iconName, decorationType);
				this.subscriptions.push(decorationType);
			}
		}
		for (const [iconName, decorationType] of this.decorationTypes) {
			this.activeEditor.setDecorations(decorationType, results[iconName] || []);
		}
	}

	private setTrackingFile(editor: vs.TextEditor | undefined) {
		if (!this.isDisposed && editor && isAnalyzable(editor.document))
			this.activeEditor = editor;
		else
			this.activeEditor = undefined;
	}

	public dispose() {
		this.isDisposed = true;
		clearImmediate(this.initialUpdateImmediate);
		this.activeEditor = undefined;
		this.decorationTypes.clear();
		disposeAll(this.subscriptions);
	}
}
