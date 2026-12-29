import { strict as assert } from "assert";
import * as vs from "vscode";
import { platformEol } from "../../../shared/constants";
import { activate, currentDoc, currentEditor, deferUntilLast, delay, documentEol, openFile, positionOf, setConfigForTest, setTestContent } from "../../helpers";

const formattingOptions: vs.FormattingOptions = { tabSize: 2, insertSpaces: true };

describe("dart_formatting_edit_provider", () => {

	beforeEach("activate", () => activate());

	const unformattedContent = `   main ( ) {     }${platformEol}`;
	const formattedContent = `main() {}${platformEol}`;

	async function formatDocument(): Promise<void> {
		const formatResult = await vs.commands.executeCommand<vs.TextEdit[]>("vscode.executeFormatDocumentProvider", currentDoc().uri, formattingOptions);
		assert.ok(formatResult);
		assert.ok(formatResult.length);
		await currentEditor().edit((b) => formatResult.forEach((f) => b.replace(f.range, f.newText)));
	}

	async function formatOnType(searchText: string, character: string): Promise<void> {
		const position = positionOf(searchText);
		const formatResult = await vs.commands.executeCommand<vs.TextEdit[]>("vscode.executeFormatOnTypeProvider", currentDoc().uri, position, character, formattingOptions);
		assert.ok(formatResult);
		assert.ok(formatResult.length);
		await currentEditor().edit((b) => formatResult.forEach((f) => b.replace(f.range, f.newText)));
	}

	/**
	 * Replaces the current document's content, saves it, and schedules a deferred
	 * restore via the editor so saving does not dirty the tracked fixture or race
	 * with out-of-band disk writes.
	 */
	async function setAndSaveTestContent(content: string): Promise<void> {
		const doc = currentDoc();
		const originalContent = doc.getText();
		// Use deferUntilLast so setConfigForTest() restores formatOnSave to false first.
		deferUntilLast("Restore fixture file", async () => {
			const editor = vs.window.activeTextEditor?.document === doc
				? vs.window.activeTextEditor
				: await openFile(doc.uri);
			if (editor.document.getText() !== originalContent) {
				const all = new vs.Range(
					editor.document.positionAt(0),
					editor.document.positionAt(editor.document.getText().length),
				);
				await editor.edit((eb) => eb.replace(all, originalContent));
				await editor.document.save();
			}
		});
		await setTestContent(content);
		await doc.save();
	}

	it("formats the document", async () => {
		await setTestContent(unformattedContent);
		await formatDocument();
		assert.equal(currentDoc().getText(), formattedContent);
	});

	it("does not format the document on save with default test environment settings", async () => {
		// Verify the test runner's default settings (configured in helpers.ts) disable
		// formatOnSave so tests saving files are not unexpectedly formatted in IDEs
		// (such as Antigravity) that enable formatOnSave by default for end users.
		await setAndSaveTestContent(unformattedContent);
		assert.equal(currentDoc().getText(), unformattedContent);
	});

	it("formats the document on save", async () => {
		await setConfigForTest("editor", "formatOnSave", true);
		await setAndSaveTestContent(unformattedContent);
		assert.equal(currentDoc().getText(), formattedContent);
	});

	it("does not format the document if disabled", async () => {
		await setConfigForTest("editor", "formatOnSave", true);
		await setConfigForTest("dart", "enableSdkFormatter", false);
		await setAndSaveTestContent(unformattedContent);
		assert.equal(currentDoc().getText(), unformattedContent);
	});

	it("formats the document if re-enabled", async () => {
		await setConfigForTest("dart", "enableSdkFormatter", false);
		await setConfigForTest("editor", "formatOnSave", true);
		await setConfigForTest("dart", "enableSdkFormatter", true);
		await delay(100);
		await setAndSaveTestContent(unformattedContent);
		assert.equal(currentDoc().getText(), formattedContent);
	});

	it("formats the code when typing a }", async () => {
		// Currently we just format the whole doc on format as our formatter doesn't support ranges.
		await setTestContent(unformattedContent);
		await formatOnType("}^", "}");
		assert.equal(currentDoc().getText(), formattedContent);
	});

	it("formats a huge document of unicode characters without corrupting", async () => {
		// https://github.com/Dart-Code/Dart-Code/issues/2140
		// Set the test document to 130 lines of 62 commented emojis
		const largeComment = `// ${`🙈`.repeat(62)}${documentEol}`.repeat(130);
		const testCode = `${largeComment}main() {}${documentEol}`;
		// Add two blank lines so that there's a change to format
		await setTestContent(`${documentEol.repeat(2)}${testCode}`);
		await formatDocument();
		const actual = currentDoc().getText();
		assert.equal(actual, testCode);
	});
});
