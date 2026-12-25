import { strict as assert } from "assert";
import * as path from "path";
import * as vs from "vscode";
import { FlutterOutline, Outline } from "../../shared/analysis/lsp/custom_protocol";
import { fsPath } from "../../shared/utils/fs";
import { activate, closeAllOpenFiles, closeFile, defer, forceDocumentCloseEvents, getExpectedOutline, helloWorldFolder, openFile, privateApi, sb, setTestContent, waitForNextAnalysis, waitForResult } from "../helpers";

export const outlineTrackingFile = vs.Uri.file(path.join(fsPath(helloWorldFolder), "lib/outline_tracking/empty.dart"));

describe("file tracker", () => {
	beforeEach("activate", () => activate(null));

	describe("subscriptions", () => {
		beforeEach(async () => {
			await closeAllOpenFiles();
			await forceDocumentCloseEvents();
		});

		it("tracks outlines for open files", async () => {
			await waitForResult(() => !privateApi.fileTracker.getOutlineFor(outlineTrackingFile), "Outline was already present");
			await openFile(outlineTrackingFile);
			await waitForResult(() => !!privateApi.fileTracker.getOutlineFor(outlineTrackingFile), "Outline was not added");
		});

		it.skip("removes tracked outlines when files are closed", async () => {
			// TODO(dantup): This has never worked since LSP. We don't have any code to clear outlines for closed files.
			//  Need to decide whether we should do that or not.

			// Ensure the outline is present first, else the test is invalid.
			await openFile(outlineTrackingFile);
			await waitForResult(() => !!privateApi.fileTracker.getOutlineFor(outlineTrackingFile), "Outline was never present");

			// Close the file and ensure it disappears.
			await closeFile(outlineTrackingFile);
			await waitForResult(() => !privateApi.fileTracker.getOutlineFor(outlineTrackingFile), "Outline was not removed");
		});
	});

	describe("stale outline detection", () => {
		it("waitForOutlineWithLength ignores stale outlines whose end position is past EOF", async () => {
			const editor = await openFile(outlineTrackingFile);
			await waitForNextAnalysis(() => setTestContent("void main() {\n  print('hi');\n}\n"));
			const doc = editor.document;
			const freshOutline = await getExpectedOutline(doc);

			const stalePastLine = JSON.parse(JSON.stringify(freshOutline)) as Outline;
			stalePastLine.range.end.line = doc.lineCount + 2;
			stalePastLine.range.end.character = 1;

			const stalePastChar = JSON.parse(JSON.stringify(freshOutline)) as Outline;
			stalePastChar.range.end.line = doc.lineCount - 1;
			stalePastChar.range.end.character = doc.lineAt(doc.lineCount - 1).text.length + 5;

			const getOutlineStub = sb.stub(privateApi.fileTracker, "getOutlineFor");
			getOutlineStub.onCall(0).returns(stalePastLine);
			getOutlineStub.onCall(1).returns(stalePastChar);
			getOutlineStub.onCall(2).returns(freshOutline);

			const outline = await privateApi.fileTracker.waitForOutlineWithLength(doc);
			assert.strictEqual(outline, freshOutline);
			assert.equal(getOutlineStub.callCount, 3);
		});

		it("waitForOutlineWithLength returns undefined on cancellation when only stale outlines past EOF exist", async () => {
			const editor = await openFile(outlineTrackingFile);
			await waitForNextAnalysis(() => setTestContent("void main() {}"));
			const doc = editor.document;
			const freshOutline = await getExpectedOutline(doc);

			const stalePastLine = JSON.parse(JSON.stringify(freshOutline)) as Outline;
			stalePastLine.range.end.line = doc.lineCount + 2;
			stalePastLine.range.end.character = 1;

			const tokenSource = new vs.CancellationTokenSource();
			defer("Dispose cancellation token source", () => tokenSource.dispose());

			const getOutlineStub = sb.stub(privateApi.fileTracker, "getOutlineFor");
			getOutlineStub.onCall(0).returns(stalePastLine);
			getOutlineStub.onCall(1).callsFake(() => {
				tokenSource.cancel();
				return stalePastLine;
			});

			const outline = await privateApi.fileTracker.waitForOutlineWithLength(doc, tokenSource.token);
			assert.equal(outline, undefined);
			assert.equal(getOutlineStub.callCount, 2);
		});

		it("waitForFlutterOutlineWithLength ignores stale Flutter outlines whose end position is past EOF", async () => {
			const editor = await openFile(outlineTrackingFile);
			await waitForNextAnalysis(() => setTestContent("void main() {}"));
			const doc = editor.document;
			const expectedEnd = doc.positionAt(doc.getText().length);

			const makeFlutterOutline = (endLine: number, endCharacter: number): FlutterOutline => ({
				codeRange: { start: { line: 0, character: 0 }, end: { line: endLine, character: endCharacter } },
				kind: "DART_ELEMENT",
				range: { start: { line: 0, character: 0 }, end: { line: endLine, character: endCharacter } },
			});
			const stalePastLine = makeFlutterOutline(doc.lineCount + 2, 1);
			const stalePastChar = makeFlutterOutline(expectedEnd.line, expectedEnd.character + 5);
			const freshOutline = makeFlutterOutline(expectedEnd.line, expectedEnd.character);

			const getFlutterOutlineStub = sb.stub(privateApi.fileTracker, "getFlutterOutlineFor");
			getFlutterOutlineStub.onCall(0).returns(stalePastLine);
			getFlutterOutlineStub.onCall(1).returns(stalePastChar);
			getFlutterOutlineStub.onCall(2).returns(freshOutline);

			const outline = await privateApi.fileTracker.waitForFlutterOutlineWithLength!(doc);
			assert.strictEqual(outline, freshOutline);
			assert.equal(getFlutterOutlineStub.callCount, 3);
		});
	});
});
