import { strict as assert } from "assert";
import * as vs from "vscode";
import { activate, ensureCompletion, flutterHelloWorldCounterAppFile, getCompletionsAt, getPackages } from "../../helpers";

describe("completion_item_provider", () => {

	// We have tests that require external packages.
	before("get packages", () => getPackages());
	beforeEach("activate flutterHelloWorldCounterAppFile", () => activate(flutterHelloWorldCounterAppFile));

	// Completion item contents (kinds, snippets, auto-import details and
	// deduplication of unimported symbols) are produced entirely by the
	// analysis server and are covered upstream in
	// pkg/analysis_server/test/lsp/completion_dart_test.dart. The remaining
	// extension-owned behaviour here is the cleanDocString middleware that
	// rewrites Material icon HTML in dartdoc into image previews when
	// completion items are resolved
	// (https://github.com/Dart-Code/Dart-Code/issues/6544).
	it("includes an icon preview in resolved icon completions", async () => {
		const completions = await getCompletionsAt("Icons.add^", { resolveCount: 100 });
		const completion = ensureCompletion(completions, vs.CompletionItemKind.Field, "add");
		const documentation = (completion.documentation as vs.MarkdownString).value;

		assert.match(documentation, /!\[add\]\(.+\/media\/doc-icons\/material\/add%402x\.png\|width=32,height=32\)/);
	});
});
