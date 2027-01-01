import { strict as assert } from "assert";
import * as sinon from "sinon";
import * as vs from "vscode";
import { FlutterOutline } from "../../../shared/analysis/lsp/custom_protocol";
import { ExtensionRestartReason } from "../../../shared/constants";
import { activate, currentEditor, defer, flutterHelloWorldCounterAppFile, flutterHelloWorldMainFile, getExpectedFlutterOutline, getPackages, openFile, privateApi, rangeOf, sb, setConfigForTest, setTestContent, waitForNextAnalysis, waitForResult } from "../../helpers";

describe("flutter_ui_guides_decorations", () => {
	before("get packages", () => getPackages());
	beforeEach("activate", () => activate());
	after("reload extension to disable UI guides", async () => {
		// setConfigForTest() restores settings in afterEach; reload once after the suite if UI guides are still active.
		if (privateApi.flutterUiGuideDecorations)
			await vs.commands.executeCommand("_dart.reloadExtension", ExtensionRestartReason.Test);
	});

	async function enableUiGuides(customTracking = false) {
		await setConfigForTest("dart", "previewFlutterUiGuides", true);
		await setConfigForTest("dart", "previewFlutterUiGuidesCustomTracking", customTracking);
		await vs.commands.executeCommand("_dart.reloadExtension", ExtensionRestartReason.Test);
		await activate();
	}

	function trackUiGuideDecorationTypes() {
		const realCreateDecorationType = vs.window.createTextEditorDecorationType.bind(vs.window);
		const created: Array<{ decorationType: vs.TextEditorDecorationType; disposeSpy: sinon.SinonSpy }> = [];
		sb.stub(vs.window, "createTextEditorDecorationType").callsFake((options) => {
			const decorationType = realCreateDecorationType(options);
			// Identify FlutterUiGuideDecorations' borderDecoration by its OpenOpen rangeBehavior without after/gutter options.
			if (options.rangeBehavior !== vs.DecorationRangeBehavior.OpenOpen || options.after || options.gutterIconPath)
				return decorationType;

			const disposeSpy = sb.spy();
			const wrapped: vs.TextEditorDecorationType = {
				key: decorationType.key,
				dispose: () => {
					disposeSpy();
					decorationType.dispose();
				},
			};
			created.push({ decorationType: wrapped, disposeSpy });
			return wrapped;
		});
		return created;
	}

	function spyBuildDecorations() {
		const uiGuides = privateApi.flutterUiGuideDecorations;
		assert.ok(uiGuides);
		const spy = sb.spy(uiGuides, "buildDecorations");
		return () => spy.lastCall?.returnValue as vs.DecorationOptions[] | undefined;
	}

	/**
	 * Renders a visual representation of the document with UI guide decorations
	 * overlaid at their visual positions.
	 */
	function renderDocumentWithGuides(doc: vs.TextDocument, decorations: vs.DecorationOptions[], tabSize = 1): string {
		const guidesByLine = new Map<number, { anchor: number, text: string }>();
		for (const d of decorations) {
			guidesByLine.set(d.range.start.line, {
				anchor: d.range.start.character,
				text: d.renderOptions?.before?.contentText ?? "",
			});
		}

		const lines: string[] = [];
		for (let lineNum = 0; lineNum < doc.lineCount; lineNum++) {
			const rawLine = doc.lineAt(lineNum).text;
			const expandedLine = tabSize > 1 ? rawLine.replace(/\t/g, " ".repeat(tabSize)) : rawLine;
			const guide = guidesByLine.get(lineNum);
			if (!guide) {
				lines.push(expandedLine);
				continue;
			}

			// Compute the visual column of the anchor point when tabs are expanded.
			const prefixBeforeAnchor = rawLine.slice(0, guide.anchor);
			const visualAnchor = (tabSize > 1 ? prefixBeforeAnchor.replace(/\t/g, " ".repeat(tabSize)) : prefixBeforeAnchor).length;
			const chars = expandedLine.padEnd(visualAnchor + guide.text.length, " ").split("");
			for (let i = 0; i < guide.text.length; i++) {
				const guideChar = guide.text[i];
				if (guideChar !== "\xa0")
					chars[visualAnchor + i] = guideChar;
			}
			lines.push(chars.join("").trimEnd());
		}
		return lines.join("\n");
	}

	it("renders expected UI guides for widgets", async () => {
		await enableUiGuides(false);

		const getDecorations = spyBuildDecorations();

		await waitForNextAnalysis(() => setTestContent(`
import 'package:flutter/material.dart';

Widget build() {
  return Column(
    children: [
      Padding(
        padding: const EdgeInsets.all(8.0),
        child: Text('First'),
      ),

      Container(
        child:
      Text('Outdented'),
      ),
    ],
  );
}
		`.trim()));

		await waitForResult(() => !!getDecorations()?.length, "Wait for UI guide decorations");
		const rendered = renderDocumentWithGuides(currentEditor().document, getDecorations()!);

		assert.equal(rendered, `
import 'package:flutter/material.dart';

Widget build() {
  return Column(
  │ children: [
  ├───Padding(
  │   │ padding: const EdgeInsets.all(8.0),
  │   ╰─child: Text('First'),
  │   ),
  │
  ╰───Container(
        child:
      Text('Outdented'),
      ),
    ],
  );
}
		`.trim());
	});

	it("adjusts guide padding for tabs", async () => {
		await enableUiGuides(false);

		const editor = currentEditor();
		const origTabSize = editor.options.tabSize;
		defer("Restore editor tabSize", () => {
			editor.options.tabSize = origTabSize;
		});
		editor.options.tabSize = 4;
		const getDecorations = spyBuildDecorations();

		await waitForNextAnalysis(() => setTestContent([
			"import 'package:flutter/material.dart';",
			"",
			"Widget build() {",
			"\treturn Column(",
			"\t\tchildren: [",
			"\t\t\tText('A'),",
			"\t\t\tText('B'),",
			"\t\t],",
			"\t);",
			"}",
		].join("\n")));

		await waitForResult(() => !!getDecorations()?.length, "Wait for tab-adjusted UI guide decorations");
		const rendered = renderDocumentWithGuides(editor.document, getDecorations()!, 4);

		assert.equal(rendered, `
import 'package:flutter/material.dart';

Widget build() {
    return Column(
    │   children: [
    ├───────Text('A'),
    ╰───────Text('B'),
        ],
    );
}
		`.trim());
	});

	it("bails out when outline length does not match document length and updates when switching active editor", async () => {
		await enableUiGuides(false);

		await waitForNextAnalysis(() => setTestContent(`
import 'package:flutter/material.dart';

Widget build() {
  return Center(
    child: Text('Hello'),
  );
}
		`.trim()));

		const editor = currentEditor();
		const outline = JSON.parse(JSON.stringify(await getExpectedFlutterOutline(editor.document))) as FlutterOutline;

		const uiGuides = privateApi.flutterUiGuideDecorations!;
		const spy = sb.spy(uiGuides, "renderGuides");

		// Call buildFromOutline with an outline whose end offset does not match document length (smaller than document length).
		outline.range.end.line = 1;
		outline.range.end.character = 0;
		uiGuides.buildFromOutline(editor, outline);
		assert.equal(spy.called, false);

		// Switching active text editor triggers onDidChangeActiveTextEditor -> buildForTextEditor.
		await waitForNextAnalysis(async () => {
			await openFile(flutterHelloWorldMainFile);
		});
		await openFile(flutterHelloWorldCounterAppFile);
		const mainEditor = await openFile(flutterHelloWorldMainFile);
		await waitForResult(() => spy.calledWith(mainEditor, sinon.match.any), "Wait for renderGuides on mainEditor");
	});

	it("bails out without throwing when stale outline end position is past EOF after deleting lines or characters", async () => {
		await enableUiGuides(false);

		await waitForNextAnalysis(() => setTestContent(`
import 'package:flutter/material.dart';

Widget build() {
  return Column(
    children: [
      Text('Top'),
    ],
  );
}

Widget extraBuild() {
  return Container(
    child: Text('Bottom'),
  );
}
		`.trim()));

		const staleOutlineWithDeletedLines = JSON.parse(JSON.stringify(await getExpectedFlutterOutline(currentEditor().document))) as FlutterOutline;

		// Delete trailing lines at EOF so the cached outline's end line and bottom widget lines are past EOF.
		await waitForNextAnalysis(() => setTestContent(`
import 'package:flutter/material.dart';

Widget build() {
  return Column(
    children: [
      Text('Top'),
    ],
  );
}
		`.trim()));

		const editor = currentEditor();
		assert.ok(staleOutlineWithDeletedLines.range.end.line >= editor.document.lineCount);
		assert.ok(staleOutlineWithDeletedLines.children?.some((c) => c.codeRange.start.line >= editor.document.lineCount));

		// Wait for the shortened document's Flutter outline to settle before spying on renderGuides
		// so the async publishFlutterOutline notification doesn't trip the spy.
		const staleOutlineWithDeletedChars = JSON.parse(JSON.stringify(await getExpectedFlutterOutline(editor.document))) as FlutterOutline;

		const uiGuides = privateApi.flutterUiGuideDecorations!;
		const spy = sb.spy(uiGuides, "renderGuides");

		uiGuides.buildFromOutline(editor, staleOutlineWithDeletedLines);
		assert.equal(spy.called, false);

		// Also verify out-of-bounds character offset on the last line bails out cleanly.
		const expectedEnd = editor.document.positionAt(editor.document.getText().length);
		staleOutlineWithDeletedChars.range.end = {
			character: expectedEnd.character + 10,
			line: expectedEnd.line,
		};

		uiGuides.buildFromOutline(editor, staleOutlineWithDeletedChars);
		assert.equal(spy.called, false);
	});

	it("tracks widget guide positions across edits when previewFlutterUiGuidesCustomTracking is enabled", async () => {
		await enableUiGuides(true);

		const getDecorations = spyBuildDecorations();

		await waitForNextAnalysis(() => setTestContent(`
import 'package:flutter/material.dart';

Widget build() {
  return Column(
    children: [
      Padding(
        padding: const EdgeInsets.all(8.0),
        child: Text('First'),
      ),
      Text('Second'),
    ],
  );
}
		`.trim()));

		await waitForResult(() => !!getDecorations()?.length, "Wait for initial UI guide decorations");
		const editor = currentEditor();
		assert.equal(renderDocumentWithGuides(editor.document, getDecorations()!), `
import 'package:flutter/material.dart';

Widget build() {
  return Column(
  │ children: [
  ├───Padding(
  │   │ padding: const EdgeInsets.all(8.0),
  │   ╰─child: Text('First'),
  │   ),
  ╰───Text('Second'),
    ],
  );
}
		`.trim());

		// Insert a newline at the top of the document and verify WidgetGuideTracker immediately shifts guides down by 1 line.
		const uiGuides = privateApi.flutterUiGuideDecorations!;
		const updatedGuidesSpy = sb.spy(uiGuides, "buildFromUpdatedGuides");

		await editor.edit((eb) => eb.insert(new vs.Position(0, 0), "// comment\n"));
		assert.equal(updatedGuidesSpy.calledOnce, true);

		assert.equal(renderDocumentWithGuides(editor.document, getDecorations()!), `
// comment
import 'package:flutter/material.dart';

Widget build() {
  return Column(
  │ children: [
  ├───Padding(
  │   │ padding: const EdgeInsets.all(8.0),
  │   ╰─child: Text('First'),
  │   ),
  ╰───Text('Second'),
    ],
  );
}
		`.trim());

		// Delete a range spanning one of the child widgets so its positions are removed from the tracker while the other remains.
		updatedGuidesSpy.resetHistory();
		await editor.edit((eb) => eb.delete(rangeOf("|      Text('Second'),\n|", editor.document)));
		assert.equal(updatedGuidesSpy.calledOnce, true);
		assert.equal(renderDocumentWithGuides(editor.document, getDecorations()!), `
// comment
import 'package:flutter/material.dart';

Widget build() {
  return Column(
  │ children: [
  ╰───Padding(
      │ padding: const EdgeInsets.all(8.0),
      ╰─child: Text('First'),
      ),
    ],
  );
}
		`.trim());

		// Clean up by disabling UI guides and reloading so dispose() is called on FlutterUiGuideDecorations and WidgetGuideTracker.
		const uiGuidesDisposeSpy = sb.spy(uiGuides, "dispose");
		const trackerDisposeSpy = sb.spy(uiGuides.tracker!, "dispose");
		updatedGuidesSpy.resetHistory();

		await setConfigForTest("dart", "previewFlutterUiGuides", false);
		await vs.commands.executeCommand("_dart.reloadExtension", ExtensionRestartReason.Test);

		assert.equal(uiGuidesDisposeSpy.calledOnce, true);
		assert.equal(trackerDisposeSpy.calledOnce, true);
		assert.equal(privateApi.flutterUiGuideDecorations, undefined);

		// Verify subsequent edits do not trigger the disposed tracker or update guides.
		await editor.edit((eb) => eb.insert(new vs.Position(0, 0), "// post-dispose edit\n"));
		assert.equal(updatedGuidesSpy.called, false);
	});

	it("disposes border decoration type across extension reloads and ignores post-dispose updates", async () => {
		const created = trackUiGuideDecorationTypes();
		await enableUiGuides(false);

		assert.equal(created.length, 1);
		assert.equal(created[0].disposeSpy.callCount, 0);

		const getDecorations = spyBuildDecorations();
		await waitForNextAnalysis(() => setTestContent(`
import 'package:flutter/material.dart';

Widget build() {
  return Center(
    child: Text('Hello'),
  );
}
		`.trim()));
		await waitForResult(() => !!getDecorations()?.length, "Wait for UI guide decorations before reload");

		// Reload while UI guides remain enabled: the pre-reload decoration type must be disposed
		// and a fresh one created, and guides re-render cleanly for the open editor.
		await vs.commands.executeCommand("_dart.reloadExtension", ExtensionRestartReason.Test);
		await privateApi.initialAnalysis;
		await privateApi.currentAnalysis();

		assert.equal(created[0].disposeSpy.calledOnce, true);
		assert.equal(created.length, 2);
		assert.equal(created[1].disposeSpy.callCount, 0);

		const reloadedUiGuides = privateApi.flutterUiGuideDecorations;
		assert.ok(reloadedUiGuides);
		const reloadedBuildSpy = sb.spy(reloadedUiGuides, "buildDecorations");
		const outline = await getExpectedFlutterOutline(currentEditor().document);

		// Disposing manually should dispose the border decoration once and make subsequent updates no-ops.
		reloadedUiGuides.dispose();
		reloadedUiGuides.dispose();
		assert.equal(created[1].disposeSpy.calledOnce, true);

		reloadedBuildSpy.resetHistory();
		reloadedUiGuides.renderGuides(currentEditor(), []);
		reloadedUiGuides.buildFromOutline(currentEditor(), outline);
		assert.equal(reloadedBuildSpy.called, false);

		// Reload with UI guides disabled and verify no new UI guide decoration type is created
		// and the manually disposed decoration type is not disposed a second time.
		await setConfigForTest("dart", "previewFlutterUiGuides", false);
		await vs.commands.executeCommand("_dart.reloadExtension", ExtensionRestartReason.Test);
		assert.equal(created[1].disposeSpy.calledOnce, true);
		assert.equal(created.length, 2);
		assert.equal(privateApi.flutterUiGuideDecorations, undefined);
	});
});
