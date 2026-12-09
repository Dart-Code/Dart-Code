import { strict as assert } from "assert";
import * as vs from "vscode";
import { versionIsAtLeast } from "../../../shared/utils";
import { activate, currentDoc, everythingFile, positionOf, privateApi, rangeOf, setTestContent } from "../../helpers";

describe("dart_hover_provider", () => {

	beforeEach("activate everythingFile", () => activate(everythingFile));

	async function getHoversAt(searchText: string): Promise<Array<{ displayText: string, documentation?: string, range: vs.Range | undefined }>> {
		const position = positionOf(searchText);
		const hoverResult = await vs.commands.executeCommand<vs.Hover[]>("vscode.executeHoverProvider", currentDoc().uri, position);

		if (!hoverResult || hoverResult.length === 0)
			return [];

		return hoverResult.map((h) => {

			// Split the hover markdown into signature and documentation sections.
			const sections = h.contents.map((c) => (typeof c === "string" ? c : c.value).trim())
				.join("\n---\n")
				.replace("\n```\n", "\n```\n---\n")
				.replace("\n---\n---\n", "\n---\n")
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

	// Most functionality is tested in the server; we just test the basics and doc-cleaning middleware here.
	it("returns expected information for a class", async () => {
		const hover = await getHoverAt("class My^TestClass");
		assert.equal(hover.displayText, "class MyTestClass");
		const em = versionIsAtLeast(privateApi.dartCapabilities.version, "3.12.0-0") ? "*" : "_";
		assert.equal(hover.documentation, `Declared in ${em}package:hello_world/everything.dart${em}.\n\nThis is my class.`);
		assert.deepStrictEqual(hover.range, rangeOf("class |MyTestClass|"));
	});

	it("cleans dartdoc in hover documentation", async () => {
		await setTestContent(`
/// Has an icon:
/// <i class="material-icons md-36">star</i> &#x2014; a star.
/// And a [:oldStyle:] reference.
class HoverDocTest {}
`);
		const hover = await getHoverAt("HoverDoc^Test");
		assert.equal(hover.displayText, "class HoverDocTest");
		assert.ok(hover.documentation, "expected hover documentation");
		assert.match(hover.documentation, /!\[star\]\(.+\/media\/doc-icons\/material\/star%402x\.png\|width=32,height=32\)/, `icon was not rewritten: ${hover.documentation}`);
		assert.ok(hover.documentation.includes("[oldStyle]"), `old-style reference was not cleaned: ${hover.documentation}`);
		assert.ok(!hover.documentation.includes("material-icons"), `icon HTML was not cleaned: ${hover.documentation}`);
		assert.ok(!hover.documentation.includes("[:oldStyle:]"), `old-style reference was not cleaned: ${hover.documentation}`);
	});

	it("does not return hovers for blank areas of the document", async () => {
		const hovers = await getHoversAt("\n^\n");
		assert.equal(hovers.length, 0);
	});
});
