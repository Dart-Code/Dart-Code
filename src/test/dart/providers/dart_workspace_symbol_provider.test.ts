import * as vs from "vscode";
import { activate, ensureWorkspaceSymbol, everythingFile, getWorkspaceSymbols } from "../../helpers";

describe("workspace_symbol_provider", () => {

	beforeEach("activate", () => activate());

	// Workspace symbols are a pure LSP passthrough: names, kinds, containers,
	// locations and package-dependency resolution are all produced by the
	// analysis server and covered upstream in
	// pkg/analysis_server/test/lsp/workspace_symbols_test.dart. A single
	// smoke test verifies the end-to-end wiring
	// (https://github.com/Dart-Code/Dart-Code/issues/6544).
	it("returns symbols from the workspace", async () => {
		const symbols = await getWorkspaceSymbols("mytest");

		ensureWorkspaceSymbol(symbols, "MyTestClass", vs.SymbolKind.Class, undefined, everythingFile);
		ensureWorkspaceSymbol(symbols, "myTestNumField", vs.SymbolKind.Field, "MyTestClass", everythingFile);
	});
});
