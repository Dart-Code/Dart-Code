import * as vs from "vscode";
import { activate, checkCurrentEditorSelectionIsPosition, currentEditor, helloWorldMainFile, privateApi, rangeOf, waitForResult } from "../../helpers";

describe("go_to_imports", () => {
	beforeEach("activate and wait for outline", async function () {
		await activate(helloWorldMainFile);
		if (!privateApi.dartCapabilities.supportsGoToImports)
			this.skip();
		await waitForResult(() => !!privateApi.fileTracker.getOutlineFor(helloWorldMainFile));
	});

	it("navigates to the import directive for an imported symbol", async () => {
		const editor = currentEditor();
		const logRange = rangeOf("|log|(\"Logging from dart:developer!\");");
		editor.selection = new vs.Selection(logRange.start, logRange.end);

		await vs.commands.executeCommand("dart.goToImports");

		await waitForResult(() => checkCurrentEditorSelectionIsPosition(
			helloWorldMainFile,
			rangeOf("|import 'dart:developer';|").start,
		));
	});
});
