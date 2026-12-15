import * as vs from "vscode";
import { activate, currentDoc, ensureTestContent, executeSortMembersCodeAction, getExpectedOutline, privateApi, setTestContent, waitForEditorChange, waitForNextAnalysis } from "../../helpers";

describe("sort members", () => {
	beforeEach("activate", () => activate());

	it("sorts members", async () => {
		await setTestContent(`
int b;
int a;
class Person {
  int b;
  int a;
  bb() {}
  aa() {}
}
dd() {}
cc() {}
		`);

		await executeSortMembersCodeAction();

		// b&a inside the class seem sorted the wrong way?
		// https://github.com/dart-lang/sdk/issues/32683
		await ensureTestContent(`
int a;
int b;
cc() {}
dd() {}
class Person {
  int b;
  int a;
  aa() {}
  bb() {}
}
		`);
	});

	it("sorts members using command", async () => {
		await waitForNextAnalysis(() => setTestContent("int b;\nint a;\n"));
		await getExpectedOutline();
		await privateApi.currentAnalysis();

		// VS Code's CodeActionOracle debounces cursor/diagnostic changes by 250ms and can cancel
		// an in-flight `editor.action.codeAction` request if the cursor is on an empty line
		// (`editor.lightbulb.enabled` defaults to `"onCode"`), so retry if cancelled.
		const startVersion = currentDoc().version;
		for (let attempt = 0; attempt < 3 && currentDoc().version === startVersion; attempt++)
			await waitForEditorChange(() => vs.commands.executeCommand("dart.sortMembers"));

		await ensureTestContent("int a;\nint b;\n");
	});
});
