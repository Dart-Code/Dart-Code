import * as vs from "vscode";
import { activate, currentDoc, ensureTestContent, executeSortMembersCodeAction, getExpectedOutline, privateApi, select, setTestContent, waitForEditorChange, waitForNextAnalysis } from "../../helpers";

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
		await waitForNextAnalysis(async () => {
			await setTestContent("int b;\nint a;\n");
			// Place the cursor on code rather than the trailing empty line so VS Code's
			// CodeActionOracle does not emit `undefined` at 250ms and immediately cancel an
			// in-flight `editor.action.codeAction` request when `editor.lightbulb.enabled` is `"onCode"`.
			select(new vs.Range(0, 0, 0, 0));
		});
		// Guard against `waitForNextAnalysis` resolving on the previous test's revert analysis:
		// wait until the server has published the outline for the updated content and finished analyzing.
		await getExpectedOutline();
		await privateApi.currentAnalysis();

		// Retry if VS Code's CodeActionOracle auto-trigger still cancels an in-flight request.
		const startVersion = currentDoc().version;
		for (let attempt = 0; attempt < 3 && currentDoc().version === startVersion; attempt++)
			await waitForEditorChange(() => vs.commands.executeCommand("dart.sortMembers"));

		await ensureTestContent("int a;\nint b;\n");
	});
});
