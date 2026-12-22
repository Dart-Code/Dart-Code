import { strict as assert } from "assert";
import * as vs from "vscode";
import * as ls from "vscode-languageclient";
import { fsPath } from "../../../shared/utils/fs";
import { activate, closeAllOpenFiles, currentEditor, helloWorldGoodbyeFile, helloWorldMainFile, helloWorldPubspec, openFile, sb } from "../../helpers";

describe("go_to_location", () => {
	beforeEach("activate", () => activate());

	async function testCommand(targetLocation: vs.Location | ls.Location) {
		await vs.commands.executeCommand("dart.goToLocation", targetLocation);
		const editor = currentEditor();
		assert.equal(editor.document.uri.toString(), helloWorldMainFile.toString());
		assert.equal(editor.selection.start.line, 0);
		assert.equal(editor.selection.start.character, 0);
		assert.equal(editor.selection.end.line, 1);
		assert.equal(editor.selection.end.character, 1);
	}

	it("navigates to expected location for a VS Code location", async () => {
		await closeAllOpenFiles();

		const targetRange = new vs.Range(new vs.Position(0, 0), new vs.Position(1, 1));
		const targetLocation = new vs.Location(helloWorldMainFile, targetRange);

		await testCommand(targetLocation);
	});

	it("navigates to expected location for an LSP location", async () => {
		await closeAllOpenFiles();

		const targetRange: ls.Range = { start: { line: 0, character: 0 }, end: { line: 1, character: 1 } };
		const targetLocation: ls.Location = { uri: helloWorldMainFile.toString(), range: targetRange };

		await testCommand(targetLocation);
	});

	it("navigates within the already active editor without re-opening it", async () => {
		await closeAllOpenFiles();

		const editor = await openFile(helloWorldMainFile);
		editor.selection = new vs.Selection(new vs.Position(0, 0), new vs.Position(0, 0));
		const showTextDocument = sb.spy(vs.window, "showTextDocument");
		const targetRange: ls.Range = { start: { line: 4, character: 2 }, end: { line: 4, character: 7 } };
		const targetLocation: ls.Location = { uri: helloWorldMainFile.toString(), range: targetRange };

		await vs.commands.executeCommand("dart.goToLocation", targetLocation);

		assert.ok(showTextDocument.notCalled);
		assert.equal(currentEditor(), editor);
		assert.equal(editor.selection.start.line, 4);
		assert.equal(editor.selection.start.character, 2);
		assert.equal(editor.selection.end.line, 4);
		assert.equal(editor.selection.end.character, 7);
	});

	it("reuses an existing tab in another column", async () => {
		await closeAllOpenFiles();

		await openFile(helloWorldMainFile, vs.ViewColumn.Two);
		await openFile(helloWorldPubspec, vs.ViewColumn.Two);
		await openFile(helloWorldGoodbyeFile, vs.ViewColumn.One);

		const targetRange: ls.Range = { start: { line: 0, character: 0 }, end: { line: 1, character: 1 } };
		const targetLocation: ls.Location = { uri: helloWorldMainFile.toString(), range: targetRange };

		await testCommand(targetLocation);

		assert.equal(currentEditor().viewColumn, vs.ViewColumn.Two);
		const activeFiles = vs.window.tabGroups.all.map((group) => {
			const activeTab = group.tabs.find((tab) => tab.isActive && tab.input instanceof vs.TabInputText);
			return activeTab?.input instanceof vs.TabInputText ? fsPath(activeTab.input.uri) : undefined;
		});
		assert.deepStrictEqual(activeFiles, [
			fsPath(helloWorldGoodbyeFile),
			fsPath(helloWorldMainFile),
		]);
	});
});
