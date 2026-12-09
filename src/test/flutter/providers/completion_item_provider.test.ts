import { strict as assert } from "assert";
import * as vs from "vscode";
import { activate, ensureCompletion, flutterHelloWorldCounterAppFile, getCompletionsAt, getPackages } from "../../helpers";

describe("completion_item_provider", () => {

	// We have tests that require external packages.
	before("get packages", () => getPackages());
	beforeEach("activate flutterHelloWorldCounterAppFile", () => activate(flutterHelloWorldCounterAppFile));

	// Most functionality is tested in the server; we just test icon preview doc-cleaning here.
	it("includes an icon preview in resolved icon completions", async () => {
		const completions = await getCompletionsAt("Icons.add^", { resolveCount: 100 });
		const completion = ensureCompletion(completions, vs.CompletionItemKind.Field, "add");
		const documentation = (completion.documentation as vs.MarkdownString).value;

		assert.match(documentation, /!\[add\]\(.+\/media\/doc-icons\/material\/add%402x\.png\|width=32,height=32\)/);
	});
});
