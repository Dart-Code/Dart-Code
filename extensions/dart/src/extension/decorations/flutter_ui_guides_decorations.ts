import * as vs from "vscode";
import * as lsp from "../../../../../src/shared/analysis/lsp/custom_protocol";
import { IAmDisposable } from "../../../../../src/shared/interfaces";
import { disposeAll, flatMap } from "../../../../../src/shared/utils";
import { fsPath } from "../../../../../src/shared/utils/fs";
import { positionsEqual } from "../../../../../src/shared/utils/positions";
import { SingleDocumentPositionTracker } from "../../../../../src/shared/vscode/trackers";
import { LspAnalyzer } from "../analysis/analyzer";
import { config } from "../config";

const nonBreakingSpace = "\xa0";
const verticalLine = "│";
const horizontalLine = "─";
const bottomCorner = "╰";
const middleCorner = "├";

export class FlutterUiGuideDecorations implements IAmDisposable {
	protected disposables: IAmDisposable[] = [];
	public tracker: WidgetGuideTracker | undefined;

	private readonly borderDecoration = vs.window.createTextEditorDecorationType({
		rangeBehavior: vs.DecorationRangeBehavior.OpenOpen,
	});
	private readonly initialBuildImmediate: NodeJS.Immediate;
	private isDisposed = false;

	constructor(private readonly analyzer: LspAnalyzer) {
		this.disposables.push(this.borderDecoration);
		// Update any editor that becomes active.
		this.disposables.push(vs.window.onDidChangeActiveTextEditor((e) => this.buildForTextEditor(e)));

		if (config.previewFlutterUiGuidesCustomTracking) {
			this.tracker = new WidgetGuideTracker();
			this.disposables.push(this.tracker);

			// Subscribe to updates from the tracker so we can update on keypress without
			// waiting for new Outlines.
			this.disposables.push(this.tracker.onGuidesChanged(([doc, guides]) => this.buildFromUpdatedGuides(doc, guides)));
		}

		// Update the current visible editor when we were registered.
		this.initialBuildImmediate = setImmediate(() => {
			if (!this.isDisposed)
				this.buildForTextEditor(vs.window.activeTextEditor);
		});

		// Whenever we get a new Flutter Outline, if it's for the active document,
		// update that too.
		this.disposables.push(this.analyzer.fileTracker.onFlutterOutline((op) => {
			const editor = vs.window.activeTextEditor;
			if (editor?.document && fsPath(editor.document.uri) === fsPath(vs.Uri.parse(op.uri)))
				this.buildFromOutline(editor, op.outline);
		}));
	}

	public buildFromUpdatedGuides(doc: vs.TextDocument, guides: WidgetGuide[]) {
		if (vs.window.activeTextEditor?.document === doc)
			this.renderGuides(vs.window.activeTextEditor, guides);
	}

	public renderGuides(editor: vs.TextEditor, guides: WidgetGuide[]) {
		if (this.isDisposed)
			return;
		const color = new vs.ThemeColor("dart.flutterUiGuides");
		const guidesByLine: Record<number, WidgetGuide[]> = {};
		for (const guide of guides) {
			for (let line = guide.start.line; line <= guide.end.line; line++) {
				guidesByLine[line] = guidesByLine[line] || [];
				guidesByLine[line].push(guide);
			}
		}
		const decorations = this.buildDecorations(editor.document, editor.options.tabSize as number, guidesByLine, color);
		editor.setDecorations(this.borderDecoration, decorations);
	}

	/**
	 * Builds zero-width `before` editor decorations for each line that has guides,
	 * anchored at the leftmost guide column (or column 0 if the line is shorter),
	 * masking columns from the first non-whitespace character to the end of the line
	 * and expanding tab characters by `tabSize` so guides stay visually aligned.
	 */
	public buildDecorations(doc: vs.TextDocument, tabSize: number, guidesByLine: Record<number, WidgetGuide[]>, color: vs.ThemeColor): vs.DecorationOptions[] {
		const decorations: vs.DecorationOptions[] = [];
		for (const line of Object.keys(guidesByLine).map((k) => parseInt(k, 10))) {
			const lineInfo = doc.lineAt(line);

			const firstGuideChar = Math.min(...guidesByLine[line].map((g) => Math.min(g.start.character, g.end.character)));
			const lastGuideChar = Math.max(...guidesByLine[line].map((g) => Math.max(g.start.character, g.end.character)));
			const lastLineCharacter = lineInfo.range.end.character;
			const anchorPoint = Math.max(lastLineCharacter < firstGuideChar ? 0 : firstGuideChar, 0);

			const decorationString: string[] = new Array<string>(lastGuideChar).fill(nonBreakingSpace);
			for (const guide of guidesByLine[line]) {
				if (line !== guide.end.line) {
					// Draw a vertical line in empty columns, or upgrade an earlier sibling's ending bottom corner to a middle corner so the stem continues.
					if (decorationString[guide.start.character] === nonBreakingSpace)
						decorationString[guide.start.character] = verticalLine;
					else if (decorationString[guide.start.character] === bottomCorner)
						decorationString[guide.start.character] = middleCorner;
				} else {
					for (let c = guide.start.character; c <= guide.end.character; c++) {
						if (c === guide.start.character) {
							decorationString[c] = bottomCorner;
						} else {
							decorationString[c] = horizontalLine;
						}
					}
				}
			}

			// For any characters that have users text in them, we should not
			// render any guides.
			decorationString.fill(nonBreakingSpace, lineInfo.firstNonWhitespaceCharacterIndex, lineInfo.range.end.character);

			decorationString.splice(0, anchorPoint);

			// For any tabs in the document string, we need to multiply up the characters
			// by the tab width, since everything up to this point is based on the text line
			// character indexes, but rendering needs to obey tab size.
			const tabAdjustedDecorationString: string[] = [];
			for (let i = 0; i < decorationString.length; i++) {
				tabAdjustedDecorationString.push(decorationString[i]);
				if (lineInfo.text[anchorPoint + i] === "\t") {
					const padCharacter =
						decorationString[i] === horizontalLine || decorationString[i] === bottomCorner || decorationString[i] === middleCorner
							? horizontalLine
							: nonBreakingSpace;
					for (let c = 0; c < tabSize - 1; c++)
						tabAdjustedDecorationString.push(padCharacter);
				}
			}

			decorations.push({
				range: new vs.Range(
					new vs.Position(line, anchorPoint),
					new vs.Position(line, anchorPoint),
				),
				renderOptions: {
					before: {
						color,
						contentText: tabAdjustedDecorationString.join(""),
						fontStyle: "normal",
						margin: "0 1px 0 -1px",
						width: "0",
					},
				},
			});
		}
		return decorations;
	}

	protected firstNonWhitespace(document: vs.TextDocument, lineNumber: number): vs.Position {
		return new vs.Position(
			lineNumber,
			document.lineAt(lineNumber).firstNonWhitespaceCharacterIndex,
		);
	}

	public dispose() {
		this.isDisposed = true;
		clearImmediate(this.initialBuildImmediate);
		disposeAll(this.disposables);
	}

	protected buildForTextEditor(editor: vs.TextEditor | undefined): void {
		if (editor?.document)
			this.buildFromOutline(editor, this.analyzer.fileTracker.getFlutterOutlineFor(editor.document.uri));
	}

	public buildFromOutline(editor: vs.TextEditor, outline: lsp.FlutterOutline | undefined): void {
		if (this.isDisposed)
			return;
		if (this.tracker)
			this.tracker.clear();
		if (!editor?.document || !outline)
			return;

		// Check that the outline we got looks like it still matches the document.
		// If the end positions are different, just bail without doing anything since
		// there have probably been new edits and we'll get a new outline soon.
		// Compare against `document.positionAt(length)` rather than `document.offsetAt(...)`
		// because `offsetAt` clamps out-of-bounds positions past EOF to `document.getText().length`.
		const expectedEnd = editor.document.positionAt(editor.document.getText().length);
		if (!positionsEqual(outline.range.end, expectedEnd))
			return;

		const guides = this.extractGuides(editor.document, outline);
		if (this.tracker)
			this.tracker.trackDoc(editor.document, guides);
		this.renderGuides(editor, guides);
	}

	/**
	 * Recursively walks a Flutter outline tree and builds guides from each
	 * `NEW_INSTANCE` node to its direct children starting on later lines.
	 */
	private extractGuides(document: vs.TextDocument, node: lsp.FlutterOutline): WidgetGuide[] {
		let guides: WidgetGuide[] = [];
		if (node.kind === "NEW_INSTANCE") {
			const parentLine = node.codeRange.start.line;
			const childLines = node.children?.map((c) => c.codeRange.start.line).filter((cl) => cl > parentLine);
			if (childLines) {
				const startPos = this
					.firstNonWhitespace(document, parentLine);
				childLines.forEach((childLine) => {
					const firstCodeChar = this.firstNonWhitespace(document, childLine);
					guides.push(new WidgetGuide(startPos, firstCodeChar));
				});
			}
		}

		// Recurse down the tree to include children (and they'll include their
		// children, etc.).
		if (node.children)
			guides = guides.concat(flatMap(node.children, (c) => this.extractGuides(document, c)));

		return guides;
	}
}


class WidgetGuide {
	constructor(public readonly start: vs.Position, public readonly end: vs.Position) { }
}

class WidgetGuideTracker implements IAmDisposable {
	private readonly disposables: IAmDisposable[] = [];
	private readonly tracker: SingleDocumentPositionTracker = new SingleDocumentPositionTracker();
	private readonly guideMap: Map<WidgetGuide, [vs.Position, vs.Position]> = new Map<WidgetGuide, [vs.Position, vs.Position]>();

	private onGuidesChangedEmitter = new vs.EventEmitter<[vs.TextDocument, WidgetGuide[]]>();
	public readonly onGuidesChanged = this.onGuidesChangedEmitter.event;

	constructor() {
		this.disposables.push(this.onGuidesChangedEmitter);
		this.disposables.push(this.tracker);

		this.tracker.onPositionsChanged(([doc, positions]) => {
			// Map all our original positions onto new positions based on their
			// new offsets.
			const newGuides: WidgetGuide[] = [];
			for (const guide of this.guideMap.keys()) {
				const data = this.guideMap.get(guide)!;
				const currentStartPos = data[0];
				const currentEndPos = data[1];

				const newStartPos = positions.get(currentStartPos);
				const newEndPos = positions.get(currentEndPos);
				if (newStartPos && newEndPos)
					newGuides.push(new WidgetGuide(newStartPos, newEndPos));
			}

			this.onGuidesChangedEmitter.fire([doc, newGuides]);
		});
	}

	public clear(): void {
		this.guideMap.clear();
		this.tracker.clear();
	}

	public trackDoc(document: vs.TextDocument, guides: WidgetGuide[]): void {
		// Stash all guides as tuples containing their positions.
		this.guideMap.clear();
		for (const guide of guides)
			this.guideMap.set(guide, [guide.start, guide.end]);

		// Extract a flat list of positions to track.
		const positions = flatMap([...this.guideMap.values()], (g) => [g[0], g[1]]);
		this.tracker.trackDoc(document, positions);
	}

	public dispose() {
		disposeAll(this.disposables);
	}
}
