import { strict as assert } from "assert";
import * as vs from "vscode";
import { activate, currentDoc, ensureLocation, positionOf, rangeOf, setTestContent } from "../../helpers";

describe("dart_implementation_provider", () => {
	beforeEach("activate", () => activate());

	// Most functionality is tested in the server; we just test the basics here.
	it("returns direct class implementations", async () => {
		await setTestContent(`
			abstract class A {
				void b();
			}
			class B extends A {
				void b() {}
			}
			class C extends A {
				void b() {}
			}
		`);
		const doc = currentDoc();
		const impls = await vs.commands.executeCommand<vs.Location[]>("vscode.executeImplementationProvider", doc.uri, positionOf("abstract class ^A"));

		assert.ok(impls);
		assert.equal(impls.length, 2);
		ensureLocation(impls, doc.uri, rangeOf("class |B| extends A"));
		ensureLocation(impls, doc.uri, rangeOf("class |C| extends A"));
	});
});
