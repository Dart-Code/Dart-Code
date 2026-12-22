import { strict as assert } from "assert";
import * as path from "path";
import * as vs from "vscode";
import { fsPath } from "../../../shared/utils/fs";
import { activate, checkCurrentEditorSelectionIsPosition, closeAllOpenFiles, currentEditor, helloWorldFolder, openFile, positionOf, privateApi, rangeOf, sb, waitForResult } from "../../helpers";

const superFile = vs.Uri.file(path.join(fsPath(helloWorldFolder), "lib/go_to_super/super.dart"));
const derivedFile = vs.Uri.file(path.join(fsPath(helloWorldFolder), "lib/go_to_super/derived.dart"));

describe("go_to_super", () => {
	beforeEach("activate and wait for outline", async () => {
		await activate(derivedFile);
		await waitForResult(() => !!privateApi.fileTracker.getOutlineFor(derivedFile));
	});

	it("navigates to base class within the same file", async () => {
		const editor = currentEditor();
		const e = rangeOf("|// blahE|");
		editor.selection = new vs.Selection(e.start, e.end);
		await vs.commands.executeCommand("dart.goToSuper");
		await waitForResult(() => checkCurrentEditorSelectionIsPosition(
			derivedFile,
			rangeOf("void |blah|()", undefined, new vs.Range(positionOf("^class D"), positionOf("^// blahD"))).start,
		));
	});

	it("skips over classes with no implementation", async () => {
		const editor = currentEditor();
		const d = rangeOf("|// blahD|");
		editor.selection = new vs.Selection(d.start, d.end);
		await vs.commands.executeCommand("dart.goToSuper");
		// Check we went to B and not C (because B doesn't have an implementation).
		await waitForResult(() => checkCurrentEditorSelectionIsPosition(
			derivedFile,
			rangeOf("void |blah|()", undefined, new vs.Range(positionOf("^class B"), positionOf("^// blahB"))).start,
		));
	});

	it("can navigate to other files", async () => {
		const b = rangeOf("|// blahB|");
		currentEditor().selection = new vs.Selection(b.start, b.end);
		await vs.commands.executeCommand("dart.goToSuper");
		// Check we went to the super file.
		await waitForResult(() => checkCurrentEditorSelectionIsPosition(
			superFile,
			rangeOf("void |blah|()", undefined, new vs.Range(positionOf("^class A"), positionOf("^// blahA"))).start,
		));
	});

	it("shows a warning when there is no active Dart editor", async () => {
		await closeAllOpenFiles();
		const showWarningMessage = sb.stub(vs.window, "showWarningMessage").resolves();
		const getSuper = sb.spy(privateApi.analyzer, "getSuper");

		await vs.commands.executeCommand("dart.goToSuper");

		assert.ok(showWarningMessage.calledOnceWithExactly("No active Dart editor."));
		assert.ok(getSuper.notCalled);
	});

	it("does not navigate when the server returns no super location", async () => {
		const editor = await openFile(superFile);
		await waitForResult(() => !!privateApi.fileTracker.getOutlineFor(superFile));
		const blahRange = rangeOf("void |blah|()");
		editor.selection = new vs.Selection(blahRange.start, blahRange.end);
		const getSuper = sb.spy(privateApi.analyzer, "getSuper");
		const executeCommand = sb.spy(vs.commands, "executeCommand");

		await vs.commands.executeCommand("dart.goToSuper");

		assert.ok(getSuper.calledOnce);
		assert.equal(await getSuper.firstCall.returnValue, null);
		assert.equal(executeCommand.calledWith("editor.action.goToLocations"), false);
		assert.equal(fsPath(currentEditor().document.uri), fsPath(superFile));
		assert.ok(currentEditor().selection.isEqual(new vs.Selection(blahRange.start, blahRange.end)));
	});
});
