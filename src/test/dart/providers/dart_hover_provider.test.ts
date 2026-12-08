import { strict as assert } from "assert";
import * as vs from "vscode";
import { versionIsAtLeast } from "../../../shared/utils";
import { activate, currentDoc, everythingFile, getPackages, positionOf, privateApi, rangeOf, setTestContent } from "../../helpers";

describe("dart_hover_provider", () => {

	// We have tests that read tooltips from external packages so we need to ensure packages have been fetched.
	before("get packages", () => getPackages());
	beforeEach("activate everythingFile", () => activate(everythingFile));

	async function getHoversAt(searchText: string): Promise<Array<{ displayText: string, documentation?: string, range: vs.Range | undefined }>> {
		const position = positionOf(searchText);
		const hoverResult = await vs.commands.executeCommand<vs.Hover[]>("vscode.executeHoverProvider", currentDoc().uri, position);

		// Our hovers are aways in the form:
		// [{ language: "dart", value: data.displayString }, data.documentation || undefined],
		if (!hoverResult || hoverResult.length === 0)
			return [];

		return hoverResult.map((h) => {

			// TODO: Once VS Code updates (and we require that version), we may be able to simplify this.
			// For the existing VS Code impl we get an array here, but for LSP we return '---' as a separator since
			// we only get a single item. To treat them the same, join with `---` then split on `---`.
			const sections = h.contents.map((c) => (typeof c === "string" ? c : c.value).trim())
				.join("\n---\n")
				.replace("\n```\n", "\n```\n---\n")
				.replace("\n---\n---\n", "\n---\n") // Hacks just to make both LSP and non-LSP end up formatted the same.
				.split("\n---\n");
			const displayText = sections[0];
			const docs = sections.slice(1).join("\n");
			assert.equal(displayText.substr(0, 7), "```dart");
			assert.equal(displayText.substr(-3), "```");
			return {
				displayText: displayText.substring(7, displayText.length - 3).trim(),
				documentation: docs,
				range: h.range,
			};
		});
	}

	// Helper to get just a single hover when exactly one is expected.
	async function getHoverAt(searchText: string): Promise<{ displayText: string, documentation?: string, range: vs.Range | undefined }> {
		const hovers = await getHoversAt(searchText);
		assert.equal(hovers.length, 1);
		return hovers[0];
	}

	function getExpectedDoc(doc: string | undefined, packagePath: string, className?: string): string {
		doc ??= "";
		const em = versionIsAtLeast(privateApi.dartCapabilities.version, "3.12.0-0") ? "*" : "_";
		return className
			? `Declared in \`${className}\` in ${em}${packagePath}${em}.\n\n${doc}`.trim()
			: packagePath
				? `Declared in ${em}${packagePath}${em}.\n\n${doc}`.trim()
				: doc;

	}

	it("does not return hovers for blank areas of the document", async () => {
		const hovers = await getHoversAt("\n^\n");
		assert.equal(hovers.length, 0);
	});

	// The full matrix of SDK hover formatting cases is covered by the Dart
	// SDK's `pkg/analysis_server/test/lsp/hover_test.dart`, so only a single
	// end-to-end smoke test remains here to verify the client wiring, plus a
	// test for the `cleanDocString` middleware that post-processes hover
	// documentation (https://github.com/Dart-Code/Dart-Code/issues/6544).
	it("returns expected information for a class", async () => {
		const hover = await getHoverAt("class My^TestClass");
		assert.equal(hover.displayText, "class MyTestClass");
		assert.equal(hover.documentation, getExpectedDoc("This is my class.", "package:hello_world/everything.dart"));
		assert.deepStrictEqual(hover.range, rangeOf("class |MyTestClass|"));
	});

	it("cleans dartdoc directives and old-style references in hover documentation", async () => {
		await setTestContent(`
/// Has a directive:
/// {@template templateName}
/// And a [:oldStyle:] reference.
class HoverDocTest {}
`);
		const hover = await getHoverAt("HoverDoc^Test");
		assert.equal(hover.displayText, "class HoverDocTest");
		assert.ok(hover.documentation, "expected hover documentation");
		assert.ok(hover.documentation.includes("And a [oldStyle] reference."), `unexpected documentation: ${hover.documentation}`);
		assert.ok(!hover.documentation.includes("{@template"), `directive was not cleaned: ${hover.documentation}`);
		assert.ok(!hover.documentation.includes("[:oldStyle:]"), `old-style reference was not cleaned: ${hover.documentation}`);
	});
});
