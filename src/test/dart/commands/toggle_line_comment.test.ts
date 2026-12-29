import { strict as assert } from "assert";
import * as vs from "vscode";
import { activate, closeAllOpenFiles, defer, ensureTestContent, rangeOf, sb, select, setTestContent, waitForEditorChange } from "../../helpers";

describe("toggle line comment", () => {
	beforeEach("activate", () => activate());

	it("adds doubles to uncommented code", async () => {
		await setTestContent(`
foo() {
  print('foo');
}

bar() {
  print('bar');
}
		`);
		select(rangeOf(`|foo() {
  print('foo');
}|`));

		await waitForEditorChange(() => vs.commands.executeCommand("dart.toggleLineComment"));
		await ensureTestContent(`
// foo() {
//   print('foo');
// }

bar() {
  print('bar');
}
		`);
	});

	it("adds doubles to make triples", async () => {
		await setTestContent(`
// foo() {
//   print('foo');
// }

bar() {
  print('bar');
}
		`);
		select(rangeOf(`|// foo() {
//   print('foo');
// }|`));

		await waitForEditorChange(() => vs.commands.executeCommand("dart.toggleLineComment"));
		await ensureTestContent(`
/// foo() {
///   print('foo');
/// }

bar() {
  print('bar');
}
		`);
	});

	it("removes triples", async () => {
		await setTestContent(`
/// foo() {
///   print('foo');
/// }

bar() {
  print('bar');
}
		`);
		select(rangeOf(`|/// foo() {
///   print('foo');
/// }|`));

		await waitForEditorChange(() => vs.commands.executeCommand("dart.toggleLineComment"));
		await ensureTestContent(`
foo() {
  print('foo');
}

bar() {
  print('bar');
}
		`);
	});

	it("supports multiple selections", async () => {
		await setTestContent(`
foo() {
  print('foo');
}

bar() {
  print('bar');
}
		`);
		select(
			rangeOf(`||print('foo`),
			rangeOf(`||print('bar`),
		);

		await waitForEditorChange(() => vs.commands.executeCommand("dart.toggleLineComment"));
		await ensureTestContent(`
foo() {
  // print('foo');
}

bar() {
  // print('bar');
}
		`);
	});

	it("does nothing when there is no active editor", async () => {
		await closeAllOpenFiles();
		assert.equal(vs.window.activeTextEditor, undefined);

		const onDidChangeTextDocument = sb.spy();
		const subscription = vs.workspace.onDidChangeTextDocument(onDidChangeTextDocument);
		defer("Dispose text document change listener", () => subscription.dispose());
		const showErrorMessage = sb.spy(vs.window, "showErrorMessage");

		await vs.commands.executeCommand("dart.toggleLineComment");

		assert.equal(vs.window.activeTextEditor, undefined);
		assert.equal(onDidChangeTextDocument.called, false);
		assert.equal(showErrorMessage.called, false);
	});

	it("handles blank lines, mixed comment prefixes, and multiple selections on the same line", async () => {
		await setTestContent(`
  // foo() {

  print('foo');
  // }
		`);
		select(
			rangeOf(`|// foo() {

  print('foo');
  // }|`),
			rangeOf(`|print|`),
		);

		await waitForEditorChange(() => vs.commands.executeCommand("dart.toggleLineComment"));
		await ensureTestContent(`
  // // foo() {

  // print('foo');
  // // }
		`);

		select(
			rangeOf(`|// // foo() {

  // print('foo');
  // // }|`),
			rangeOf(`|print|`),
		);
		await waitForEditorChange(() => vs.commands.executeCommand("dart.toggleLineComment"));
		await ensureTestContent(`
  /// // foo() {

  /// print('foo');
  /// // }
		`);

		select(
			rangeOf(`|/// // foo() {

  /// print('foo');
  /// // }|`),
			rangeOf(`|print|`),
		);
		await waitForEditorChange(() => vs.commands.executeCommand("dart.toggleLineComment"));
		await ensureTestContent(`
  // foo() {

  print('foo');
  // }
		`);
	});

	it("preserves indentation when toggling double-slash comments with differing indentation", async () => {
		await setTestContent(`
// outer

  // inner

void foo() {
  // outer indented
    // inner indented
}
		`);
		select(
			rangeOf(`|// outer

  // inner|`),
			rangeOf(`|// outer indented
    // inner indented|`),
		);

		await waitForEditorChange(() => vs.commands.executeCommand("dart.toggleLineComment"));
		await ensureTestContent(`
/// outer

  /// inner

void foo() {
  /// outer indented
    /// inner indented
}
		`);

		select(
			rangeOf(`|/// outer

  /// inner|`),
			rangeOf(`|/// outer indented
    /// inner indented|`),
		);

		await waitForEditorChange(() => vs.commands.executeCommand("dart.toggleLineComment"));
		await ensureTestContent(`
outer

  inner

void foo() {
  outer indented
    inner indented
}
		`);
	});
});
