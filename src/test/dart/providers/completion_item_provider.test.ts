import { strict as assert } from "assert";
import * as vs from "vscode";
import { fsPath } from "../../../shared/utils/fs";
import { acceptFirstSuggestion, activate, defer, ensureCompletion, ensureInsertReplaceRanges as ensureRanges, ensureTestContent, ensureTestContentWithSelection, everythingFile, getCompletionsAt, helloWorldPartFile, helloWorldPartWrapperFile, openFile, privateApi, rangeOf, select, setTestContent } from "../../helpers";

describe("completion_item_provider", () => {
	beforeEach("activate", () => activate());

	// Most functionality is tested in the server; we just test the basics and VS Code acceptance here.
	it("fully populates a completion", async () => {
		await openFile(everythingFile);
		const completions = await getCompletionsAt(`ret^urn str`);

		const cl = ensureCompletion(completions, vs.CompletionItemKind.Method, "methodWithArgsAndReturnValue(…)", "methodWithArgsAndReturnValue");
		assert.equal(cl.additionalTextEdits, undefined); // Tested in the unimported imports test.
		assert.equal(cl.command!.command, "editor.action.triggerParameterHints");
		assert.equal(cl.commitCharacters, undefined); // TODO: ??
		assert.equal(cl.detail, "(int i) → int"); // No auto import message here
		assert.equal((cl.insertText as vs.SnippetString).value, "methodWithArgsAndReturnValue(${0:i})");
		assert.notEqual(cl.preselect, true);
		ensureRanges(cl.range, "|ret|urn str", "|return| str");
	});

	it("inserts full text for overrides", async function () {
		if (privateApi.dartCapabilities.hasOverrideCompletionIssue)
			// https://github.com/Dart-Code/Dart-Code/issues/5652
			this.skip();

		await setTestContent(`
abstract class Person {
  String get fullName;
}

class Student extends Person {
  fullNam //
}
	`);
		select(rangeOf("fullNam|| //"));

		await acceptFirstSuggestion();
		const expectedBody = "throw UnimplementedError()";

		await ensureTestContentWithSelection(`
abstract class Person {
  String get fullName;
}

class Student extends Person {
  @override
  // TODO: implement fullName
  String get fullName => |${expectedBody}|; //
}
	`);
	});

	describe("with not-imported completions", () => {
		it("insert imports automatically when completing unimported symbols", async () => {
			await setTestContent(`
main() {
  final a = ProcessRes
}
		`);
			select(rangeOf("ProcessRes||"));

			await acceptFirstSuggestion();
			await ensureTestContentWithSelection(`
import 'dart:io';

main() {
  final a = ProcessResult(|pid|, exitCode, stdout, stderr)
}
		`);
		});

		it("inserts imports into the library file while inserting code into the part file", async () => {
			defer("Revert modified part wrapper file", async () => {
				const doc = vs.workspace.textDocuments.find((d) => d.uri.scheme === "file" && fsPath(d.uri) === fsPath(helloWorldPartWrapperFile));
				if (doc?.isDirty) {
					if (vs.window.activeTextEditor?.document !== doc)
						await openFile(doc.uri);
					await vs.commands.executeCommand("workbench.action.files.revert");
				}
			});
			await openFile(helloWorldPartFile);
			await setTestContent(`
part of 'part_wrapper.dart';

main() {
  final a = ProcessRes
}
		`);
			select(rangeOf("ProcessRes||"));

			await acceptFirstSuggestion();
			await ensureTestContentWithSelection(`
part of 'part_wrapper.dart';

main() {
  final a = ProcessResult(|pid|, exitCode, stdout, stderr)
}
		`);

			// Now ensure the import was added to the wrapper file.
			await openFile(helloWorldPartWrapperFile);
			await ensureTestContent(`
import 'dart:io';

part 'part.dart';
					`);
		});
	});
});
