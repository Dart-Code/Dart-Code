import * as vs from "vscode";
import { activate, currentDoc, ensureLocation, positionOf, rangeOf, setTestContent } from "../../helpers";

describe("dart_implementation_provider", () => {
	beforeEach("activate everythingFile", () => activate());

	// The full matrix of `textDocument/implementation` cases is covered by the
	// Dart SDK's `pkg/analysis_server/test/lsp/implementation_test.dart`, so
	// only a single end-to-end smoke test remains here to verify the client
	// wiring (https://github.com/Dart-Code/Dart-Code/issues/6544).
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

		ensureLocation(impls || [], doc.uri, rangeOf("class |B| extends A"));
		ensureLocation(impls || [], doc.uri, rangeOf("class |C| extends A"));
	});
});
