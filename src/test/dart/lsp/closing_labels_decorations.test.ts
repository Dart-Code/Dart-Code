import { strict as assert } from "assert";
import * as sinon from "sinon";
import * as vs from "vscode";
import { ClosingLabelsParams, PublishClosingLabelsNotification } from "../../../shared/analysis/lsp/custom_protocol";
import { ClosingLabelsClient } from "../../../shared/vscode/interfaces";
import { lspToRange } from "../../../shared/vscode/utils";
import { activateWithoutAnalysis, defer, fixPath, privateApi, sb } from "../../helpers";

interface MockDecorationType {
	options: vs.DecorationRenderOptions;
	dispose: sinon.SinonSpy<[], void>;
}

interface MockEditor {
	editor: vs.TextEditor;
	document: vs.TextDocument;
	setDecorations: sinon.SinonSpy<[vs.TextEditorDecorationType, readonly vs.DecorationOptions[]], void>;
}

describe("LspClosingLabelsDecorations", () => {
	beforeEach("activate without analysis", () => activateWithoutAnalysis(null));

	function createMockEditor(uri: vs.Uri, lines: string[], setDecorationsImpl?: () => void): MockEditor {
		const lineAt = (lineOrPos: number | vs.Position): vs.TextLine => {
			const line = typeof lineOrPos === "number" ? lineOrPos : lineOrPos.line;
			const text = lines[line] ?? "";
			const range = new vs.Range(line, 0, line, text.length);
			return {
				firstNonWhitespaceCharacterIndex: text.search(/\S|$/),
				isEmptyOrWhitespace: text.trim().length === 0,
				lineNumber: line,
				range,
				rangeIncludingLineBreak: range,
				text,
			};
		};
		const getText = (range?: vs.Range): string => {
			if (!range)
				return lines.join("\n");
			if (range.start.line === range.end.line)
				return (lines[range.start.line] ?? "").slice(range.start.character, range.end.character);
			const parts = [(lines[range.start.line] ?? "").slice(range.start.character)];
			for (let line = range.start.line + 1; line < range.end.line; line++)
				parts.push(lines[line] ?? "");
			parts.push((lines[range.end.line] ?? "").slice(0, range.end.character));
			return parts.join("\n");
		};
		const document = {
			getText,
			lineAt,
			uri,
		} as unknown as vs.TextDocument;
		const setDecorations = setDecorationsImpl
			? sb.spy(setDecorationsImpl) as unknown as sinon.SinonSpy<[vs.TextEditorDecorationType, readonly vs.DecorationOptions[]], void>
			: sb.spy() as sinon.SinonSpy<[vs.TextEditorDecorationType, readonly vs.DecorationOptions[]], void>;
		const editor = {
			document,
			setDecorations,
		} as unknown as vs.TextEditor;
		return { document, editor, setDecorations };
	}

	function createHarness(initialEditors: MockEditor[] = []) {
		const clock = sb.useFakeTimers({ shouldClearNativeTimers: true, toFake: ["setTimeout", "clearTimeout"] });
		defer("Restore fake timers", () => clock.restore());

		let visibleEditors = initialEditors.map((e) => e.editor);
		const onDidChangeVisibleTextEditorsEmitter = new vs.EventEmitter<readonly vs.TextEditor[]>();
		const onDidCloseTextDocumentEmitter = new vs.EventEmitter<vs.TextDocument>();
		const onDidChangeConfigurationEmitter = new vs.EventEmitter<vs.ConfigurationChangeEvent>();
		defer("Dispose test emitters", () => {
			onDidChangeVisibleTextEditorsEmitter.dispose();
			onDidCloseTextDocumentEmitter.dispose();
			onDidChangeConfigurationEmitter.dispose();
		});

		sb.stub(vs.window, "visibleTextEditors").get(() => visibleEditors);
		sb.stub(vs.window, "onDidChangeVisibleTextEditors").callsFake(onDidChangeVisibleTextEditorsEmitter.event);
		sb.stub(vs.workspace, "onDidCloseTextDocument").callsFake(onDidCloseTextDocumentEmitter.event);
		sb.stub(vs.workspace, "onDidChangeConfiguration").callsFake(onDidChangeConfigurationEmitter.event);

		const createdDecorationTypes: MockDecorationType[] = [];
		sb.stub(vs.window, "createTextEditorDecorationType").callsFake((options) => {
			const dispose = sb.spy(() => undefined);
			const decorationType: MockDecorationType = { dispose, options };
			createdDecorationTypes.push(decorationType);
			return decorationType as unknown as vs.TextEditorDecorationType;
		});

		const notificationHandlers: Array<(params: ClosingLabelsParams) => void> = [];
		const notificationDispose = sb.spy();
		const client: ClosingLabelsClient = {
			onNotification: (type, handler) => {
				if (type.method === PublishClosingLabelsNotification.type.method)
					notificationHandlers.push(handler);
				return { dispose: notificationDispose };
			},
			protocol2CodeConverter: {
				asRange: (range) => lspToRange(range),
			},
		};

		assert.ok(privateApi.createClosingLabelsDecorations);
		const decorations = privateApi.createClosingLabelsDecorations(client);
		defer("Dispose closing labels decorations", () => decorations.dispose());

		return {
			clock,
			createdDecorationTypes,
			decorations,
			notificationDispose,
			emitClosingLabels(params: ClosingLabelsParams) {
				for (const handler of notificationHandlers)
					handler(params);
			},
			fireCloseDocument(doc: vs.TextDocument) {
				onDidCloseTextDocumentEmitter.fire(doc);
			},
			fireConfigChange(affectedKeys: string[]) {
				onDidChangeConfigurationEmitter.fire({
					affectsConfiguration: (section: string) => affectedKeys.includes(section),
				});
			},
			setVisibleEditors(editors: MockEditor[]) {
				visibleEditors = editors.map((e) => e.editor);
				onDidChangeVisibleTextEditorsEmitter.fire(visibleEditors);
			},
		};
	}

	function makeUri(filename = "main.dart"): vs.Uri {
		return vs.Uri.file(fixPath(`/fake/project/lib/${filename}`));
	}

	function makeLabel(label: string, startLine: number, startCharacter: number, endLine: number, endCharacter: number) {
		return {
			label,
			range: {
				end: { character: endCharacter, line: endLine },
				start: { character: startCharacter, line: startLine },
			},
		};
	}

	it("cancels pending debounced updates on dispose", () => {
		const uri = makeUri();
		const mockEditor = createMockEditor(uri, ["Widget build() {", "  return Text('hi');", "}"]);
		const harness = createHarness([mockEditor]);

		harness.emitClosingLabels({
			labels: [makeLabel("Text", 1, 9, 1, 19)],
			uri: uri.toString(),
		});
		assert.equal(mockEditor.setDecorations.callCount, 0);

		harness.decorations.dispose();
		assert.equal(harness.clock.countTimers(), 0);
		harness.clock.tick(600);

		assert.equal(mockEditor.setDecorations.callCount, 0);
		assert.equal(harness.createdDecorationTypes[0].dispose.callCount, 1);
		assert.equal(harness.notificationDispose.callCount, 1);
	});

	it("cancels pending debounced updates and drops cached editor when a document closes", () => {
		const uri = makeUri();
		const mockEditor = createMockEditor(uri, ["final a = Foo(", ");"]);
		const harness = createHarness([mockEditor]);

		// Pending update should be cancelled when the document closes before 500ms.
		harness.emitClosingLabels({
			labels: [makeLabel("Foo", 0, 10, 1, 1)],
			uri: uri.toString(),
		});
		harness.fireCloseDocument(mockEditor.document);
		assert.equal(harness.clock.countTimers(), 0);
		harness.clock.tick(600);
		assert.equal(mockEditor.setDecorations.callCount, 0);

		// A previously decorated editor should not be touched on dispose after its document closes.
		harness.emitClosingLabels({
			labels: [makeLabel("Foo", 0, 10, 1, 1)],
			uri: uri.toString(),
		});
		harness.clock.tick(500);
		assert.equal(mockEditor.setDecorations.callCount, 1);

		harness.fireCloseDocument(mockEditor.document);
		harness.decorations.dispose();
		assert.equal(mockEditor.setDecorations.callCount, 1);
	});

	it("debounces rapid notifications and concatenates multiple labels on the same line", () => {
		sb.stub(privateApi.config, "closingLabelsPrefix").get(() => " // ");
		const uri = makeUri();
		const mockEditor = createMockEditor(uri, [
			"final a = Outer(",
			"  Inner(1))",
		]);
		const harness = createHarness([mockEditor]);

		harness.emitClosingLabels({
			labels: [makeLabel("Stale", 1, 2, 1, 10)],
			uri: uri.toString(),
		});
		harness.clock.tick(400);
		assert.equal(mockEditor.setDecorations.callCount, 0);

		harness.emitClosingLabels({
			labels: [
				makeLabel("Inner", 1, 2, 1, 10),
				makeLabel("Outer", 0, 10, 1, 11),
			],
			uri: uri.toString(),
		});
		harness.clock.tick(400);
		assert.equal(mockEditor.setDecorations.callCount, 0);

		harness.clock.tick(100);
		assert.equal(mockEditor.setDecorations.callCount, 1);
		const [, options] = mockEditor.setDecorations.firstCall.args;
		assert.equal(options.length, 1);
		assert.equal(options[0].renderOptions?.after?.contentText, " // Outer  // Inner");
	});

	it("skips stale label ranges without calling setDecorations", () => {
		const uri = makeUri();
		const mockEditor = createMockEditor(uri, ["final a = 123;"]);
		const harness = createHarness([mockEditor]);

		// end.character < 1.
		harness.emitClosingLabels({
			labels: [makeLabel("Foo", 0, 0, 0, 0)],
			uri: uri.toString(),
		});
		harness.clock.tick(500);
		assert.equal(mockEditor.setDecorations.callCount, 0);

		// Character before range.end is not ')' or ']'.
		harness.emitClosingLabels({
			labels: [makeLabel("Foo", 0, 10, 0, 13)],
			uri: uri.toString(),
		});
		harness.clock.tick(500);
		assert.equal(mockEditor.setDecorations.callCount, 0);
	});

	it("updates immediately on visible editor change and cancels redundant pending timer", () => {
		const uri = makeUri();
		const mockEditor = createMockEditor(uri, ["final a = [1, 2];"]);
		const harness = createHarness([mockEditor]);

		harness.emitClosingLabels({
			labels: [makeLabel("<int>", 0, 10, 0, 16)],
			uri: uri.toString(),
		});
		assert.equal(mockEditor.setDecorations.callCount, 0);

		harness.setVisibleEditors([mockEditor]);
		assert.equal(mockEditor.setDecorations.callCount, 1);

		harness.clock.tick(600);
		assert.equal(mockEditor.setDecorations.callCount, 1);
	});

	it("updates prefix and decoration type on configuration changes", () => {
		let prefix = " // ";
		let textStyle = "normal";
		sb.stub(privateApi.config, "closingLabelsPrefix").get(() => prefix);
		sb.stub(privateApi.config, "closingLabelsTextStyle").get(() => textStyle);

		const uri = makeUri();
		const mockEditor = createMockEditor(uri, ["final a = Foo();"]);
		const harness = createHarness([mockEditor]);

		harness.emitClosingLabels({
			labels: [makeLabel("Foo", 0, 10, 0, 15)],
			uri: uri.toString(),
		});
		harness.clock.tick(500);
		assert.equal(mockEditor.setDecorations.callCount, 1);
		assert.equal(harness.createdDecorationTypes.length, 1);
		assert.equal(mockEditor.setDecorations.lastCall.args[1][0].renderOptions?.after?.contentText, " // Foo");

		// Prefix change updates labels without recreating the decoration type.
		prefix = " -> ";
		harness.fireConfigChange(["dart.closingLabelsPrefix"]);
		assert.equal(harness.createdDecorationTypes.length, 1);
		assert.equal(harness.createdDecorationTypes[0].dispose.callCount, 0);
		assert.equal(mockEditor.setDecorations.callCount, 2);
		assert.equal(mockEditor.setDecorations.lastCall.args[1][0].renderOptions?.after?.contentText, " -> Foo");

		// Text style change disposes the old decoration type and creates a new one.
		textStyle = "italic";
		harness.fireConfigChange(["dart.closingLabelsTextStyle"]);
		assert.equal(harness.createdDecorationTypes.length, 2);
		assert.equal(harness.createdDecorationTypes[0].dispose.callCount, 1);
		assert.equal(harness.createdDecorationTypes[1].options.after?.fontStyle, "italic");
		assert.equal(mockEditor.setDecorations.callCount, 3);
		assert.strictEqual(mockEditor.setDecorations.lastCall.args[0], harness.createdDecorationTypes[1]);
	});

	it("clears decorations on tracked editors on dispose and ignores throws from closed editors", () => {
		const uri1 = makeUri("one.dart");
		const uri2 = makeUri("two.dart");
		let shouldThrow = false;
		const editor1 = createMockEditor(uri1, ["final a = Foo();"], () => {
			if (shouldThrow)
				throw new Error("Editor closed");
		});
		const editor2 = createMockEditor(uri2, ["final b = Bar();"]);
		const harness = createHarness([editor1, editor2]);

		harness.emitClosingLabels({
			labels: [makeLabel("Foo", 0, 10, 0, 15)],
			uri: uri1.toString(),
		});
		harness.emitClosingLabels({
			labels: [makeLabel("Bar", 0, 10, 0, 15)],
			uri: uri2.toString(),
		});
		harness.clock.tick(500);
		assert.equal(editor1.setDecorations.callCount, 1);
		assert.equal(editor2.setDecorations.callCount, 1);

		shouldThrow = true;
		harness.decorations.dispose();

		assert.equal(editor1.setDecorations.callCount, 2);
		assert.deepEqual(editor1.setDecorations.lastCall.args[1], []);
		assert.equal(editor2.setDecorations.callCount, 2);
		assert.deepEqual(editor2.setDecorations.lastCall.args[1], []);
		assert.equal(harness.createdDecorationTypes[0].dispose.callCount, 1);
		assert.equal(harness.notificationDispose.callCount, 1);
	});
});
