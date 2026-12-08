import { strict as assert } from "assert";
import * as path from "path";
import * as vs from "vscode";
import { activate, ensureWorkspaceSymbol, everythingFile, getWorkspaceSymbols } from "../../helpers";

describe("workspace_symbol_provider", () => {

	beforeEach("activate", () => activate());

	it("includes nothing given no query", async () => {
		let symbols = await getWorkspaceSymbols("");

		// Filter out markdown titles that are showing up here from a readme in
		// .dart_tool/extension_discovery despite being excluded.
		// https://github.com/microsoft/vscode/issues/304477
		symbols = symbols.filter((s) => !s.name.startsWith("#"));

		assert.deepStrictEqual(symbols, []);
	});

	// Symbol names, kinds, containers and locations (including symbols from
	// package dependencies) are produced entirely by the analysis server and
	// are covered upstream in
	// pkg/analysis_server/test/lsp/workspace_symbols_test.dart. The extension
	// is a pure LSP passthrough for this request, so a single smoke test
	// verifies the end-to-end wiring (https://github.com/Dart-Code/Dart-Code/issues/6544).
	it("returns symbols from the workspace", async () => {
		const symbols = await getWorkspaceSymbols("mytest");

		ensureWorkspaceSymbol(symbols, "MyTestClass", vs.SymbolKind.Class, undefined, everythingFile);
		ensureWorkspaceSymbol(symbols, "myTestNumField", vs.SymbolKind.Field, "MyTestClass", everythingFile);
	});

	it.skip("includes items from git dependencies", async () => {
		// Skipped due to https://github.com/Dart-Code/Dart-Code/issues/4129.
		const symbols = await getWorkspaceSymbols("ProtobufEnum");

		ensureWorkspaceSymbol(symbols, "ProtobufEnum", vs.SymbolKind.Class, undefined, { endsWith: `${path.sep}src${path.sep}protobuf${path.sep}protobuf_enum.dart` });
	});
});
