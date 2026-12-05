import * as path from "path";
import * as vs from "vscode";
import { fsPath } from "../../../shared/utils/fs";
import { activate, currentDoc, ensureLocation, helloWorldFolder, positionOf, rangeOf } from "../../helpers";

const testFile = vs.Uri.file(path.join(fsPath(helloWorldFolder), "lib/go_to_implementation.dart"));

describe("dart_implementation_provider", () => {
	beforeEach("activate everythingFile", () => activate(testFile));

	async function getImplementationsAt(searchText: string): Promise<vs.Location[]> {
		const position = positionOf(searchText);
		const definitionResults = await vs.commands.executeCommand<vs.Location[]>("vscode.executeImplementationProvider", currentDoc().uri, position);

		return definitionResults || [];
	}

	// The full matrix of `textDocument/implementation` cases is covered by the
	// Dart SDK's `pkg/analysis_server/test/lsp/implementation_test.dart`, so
	// only a single end-to-end smoke test remains here to verify the client
	// wiring (https://github.com/Dart-Code/Dart-Code/issues/6544).
	it("returns direct class implementations", async () => {
		const impls = await getImplementationsAt("abstract class ^A");
		ensureLocation(impls, testFile, rangeOf("class |B| extends A"));
		ensureLocation(impls, testFile, rangeOf("class |C| extends A"));
	});
});
