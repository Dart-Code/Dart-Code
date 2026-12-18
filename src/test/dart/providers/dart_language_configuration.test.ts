import { strict as assert } from "assert";
import * as vs from "vscode";
import { activate, currentDoc, positionOf, select, setConfigForTest, setTestContent, waitForEditorChange, waitForResult } from "../../helpers";

describe("DartLanguageConfiguration", () => {
	beforeEach("activate", () => activate());

	/**
	 * Replaces the active test document with `contentWithCaret` (placing the cursor at `^`),
	 * simulates pressing Enter, and asserts the resulting document text matches `expectedContent`.
	 */
	async function assertEnterBehavior(contentWithCaret: string, expectedContent: string): Promise<void> {
		const initialContent = contentWithCaret.replace("^", "");
		await setTestContent(initialContent);
		const pos = positionOf(contentWithCaret);
		select(new vs.Range(pos, pos));
		await waitForEditorChange(() => vs.commands.executeCommand("type", { text: "\n" }));
		await waitForResult(
			() => currentDoc().getText().replace(/\r/g, "") === expectedContent,
			"Document content did not match expected after pressing Enter",
			500,
			false,
		);
		assert.equal(currentDoc().getText().replace(/\r/g, ""), expectedContent);
	}

	describe("with default automaticCommentSlashes (tripleSlash)", () => {
		it("preserves space after // when multiple words follow the cursor", async () => {
			await assertEnterBehavior(
				"void main() {\n  // first ^second third\n}\n",
				"void main() {\n  // first \n  // second third\n}\n",
			);
			await assertEnterBehavior(
				"// first ^second third\n",
				"// first \n// second third\n",
			);
		});

		it("preserves space after // when splitting inside a word before multiple words", async () => {
			await assertEnterBehavior(
				"void main() {\n  // first^second third\n}\n",
				"void main() {\n  // first\n  // second third\n}\n",
			);
		});

		it("preserves space after // when cursor is right after '// ' before multiple words", async () => {
			await assertEnterBehavior(
				"void main() {\n  // ^foo bar\n}\n",
				"void main() {\n  // \n  // foo bar\n}\n",
			);
		});

		it("preserves space after // when a single word with a trailing space follows the cursor", async () => {
			await assertEnterBehavior(
				"void main() {\n  // first ^second \n}\n",
				"void main() {\n  // first \n  // second \n}\n",
			);
		});

		it("preserves space after // when a single word follows the cursor", async () => {
			await assertEnterBehavior(
				"void main() {\n  // first ^second\n}\n",
				"void main() {\n  // first \n  // second\n}\n",
			);
		});

		it("does not duplicate space when a space immediately follows the cursor", async () => {
			await assertEnterBehavior(
				"void main() {\n  // first^ second third\n}\n",
				"void main() {\n  // first\n  // second third\n}\n",
			);
			await assertEnterBehavior(
				"void main() {\n  //^ foo bar\n}\n",
				"void main() {\n  //\n  // foo bar\n}\n",
			);
		});

		it("does not insert an extra space when original // comment had no space after //", async () => {
			await assertEnterBehavior(
				"void main() {\n  //first ^second third\n}\n",
				"void main() {\n  //first \n  //second third\n}\n",
			);
			await assertEnterBehavior(
				"void main() {\n  //^foo bar\n}\n",
				"void main() {\n  //\n  //foo bar\n}\n",
			);
		});

		it("does not insert // when pressing Enter at the end of a // comment", async () => {
			await assertEnterBehavior(
				"void main() {\n  // first second^\n}\n",
				"void main() {\n  // first second\n  \n}\n",
			);
		});

		it("continues /// comments at the end of the line", async () => {
			await assertEnterBehavior(
				"/// first second^\n",
				"/// first second\n/// \n",
			);
		});
	});

	describe("with automaticCommentSlashes set to none", () => {
		beforeEach(async () => {
			await setConfigForTest("dart", "automaticCommentSlashes", "none");
		});

		it("preserves space after // when breaking a // comment before multiple words", async () => {
			await assertEnterBehavior(
				"void main() {\n  // first ^second third\n}\n",
				"void main() {\n  // first \n  // second third\n}\n",
			);
		});

		it("does not insert slashes at the end of // or /// comments", async () => {
			await assertEnterBehavior(
				"void main() {\n  // first second^\n}\n",
				"void main() {\n  // first second\n  \n}\n",
			);
			await assertEnterBehavior(
				"/// first second^\n",
				"/// first second\n\n",
			);
		});
	});

	describe("with automaticCommentSlashes set to all", () => {
		beforeEach(async () => {
			await setConfigForTest("dart", "automaticCommentSlashes", "all");
		});

		it("continues // comments at the end of the line and inside comments", async () => {
			await assertEnterBehavior(
				"void main() {\n  // first second^\n}\n",
				"void main() {\n  // first second\n  // \n}\n",
			);
			await assertEnterBehavior(
				"void main() {\n  // first ^second third\n}\n",
				"void main() {\n  // first \n  // second third\n}\n",
			);
		});
	});
});
