import { strict as assert } from "assert";
import * as vs from "vscode";
import { activate, currentDoc, ensureLocation, everythingFile, getDefinition, getPackages, positionOf, rangeFor, rangeOf, uriFor } from "../../helpers";

describe("dart_reference_provider", () => {

	// Ensure packages have been fetched for everything.dart.
	before("get packages", () => getPackages());
	beforeEach("activate everythingFile", () => activate(everythingFile));

	async function getReferencesFor(searchText: string): Promise<vs.Location[]> {
		const position = positionOf(searchText);
		return await vs.commands.executeCommand<vs.Location[]>("vscode.executeReferenceProvider", currentDoc().uri, position);
	}

	it("returns expected location for definition of field reference", async () => {
		const definition = await getDefinition(positionOf("a.myTestNum^Field"));
		assert.deepStrictEqual(uriFor(definition).toString(), currentDoc().uri.toString());
		assert.deepStrictEqual(rangeFor(definition), rangeOf("|num? myTestNumField|;"));
	});

	it("returns expected location for references of field reference", async () => {
		const references = await getReferencesFor("void meth^odTakingString(String a)");
		assert.ok(references);
		assert.equal(references.length, 3);
		const expectedUri = currentDoc().uri;
		ensureLocation(references, expectedUri, rangeOf(`b.|methodTakingString|("Hello")`));
		ensureLocation(references, expectedUri, rangeOf(`b.|methodTakingString|("World!")`));
		// Expect the declaration itself, since VS includes them by default.
		ensureLocation(references, expectedUri, rangeOf("void |methodTakingString|(String a)"));
	});
});
