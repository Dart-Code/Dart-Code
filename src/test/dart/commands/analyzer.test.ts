import { strict as assert } from "assert";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { PassThrough } from "stream";
import * as sinon from "sinon";
import * as vs from "vscode";
import * as ls from "vscode-languageclient";
import { StreamMessageReader, StreamMessageWriter } from "vscode-languageclient/node";
import { AugmentationRequest, AugmentedRequest, ConnectToDtdRequest, DiagnosticServerRequest, ImportsRequest, OpenUriNotification, ReanalyzeRequest, SuperRequest } from "../../../shared/analysis/lsp/custom_protocol";
import { Analyzer } from "../../../shared/analyzer";
import { DartCapabilities } from "../../../shared/capabilities/dart";
import { ExtensionRestartReason, getServerStartReason, showLogAction } from "../../../shared/constants";
import { SpawnedProcess } from "../../../shared/interfaces";
import { DartToolingDaemon } from "../../../shared/services/tooling_daemon";
import { fsPath } from "../../../shared/utils/fs";
import { AnalyzerUpdateDiagnosticInformationFeature, UpdateDiagnosticInformationRequest } from "../../../shared/vscode/analyzer_update_diagnostic_information";
import { activate, defer, emptyFile, ensureTestContentWithSelection, fakeCancellationToken, helloWorldFolder, helloWorldMainFile, helloWorldMainLibFile, openFile, privateApi, sb, setConfigForTest, setTestContent, tryDelete, waitForResult } from "../../helpers";
import { ChildProcessSpawnStub } from "../../mocks/child_process_spawn_stub";

describe("toggle show TODOs", () => {
	const settingName = "showTodos";
	let config: vs.WorkspaceConfiguration;

	function refresh(): void {
		config = vs.workspace.getConfiguration("dart");
	}

	beforeEach(async () => {
		await activate(helloWorldMainFile);
		refresh();
		// Clear overrides before and after each test so showTodos does not leak into hello_world/.vscode/settings.json.
		defer("Reset showTodos settings", async () => {
			refresh();
			await config.update(settingName, undefined, vs.ConfigurationTarget.Global);
			await config.update(settingName, undefined, vs.ConfigurationTarget.Workspace);
		});
		await config.update(settingName, undefined, vs.ConfigurationTarget.Global);
		await config.update(settingName, undefined, vs.ConfigurationTarget.Workspace);
		refresh();
	});

	// (multi-root) Workspaces are tested in the 'multi_root' tests. This test project is a single folder.

	it("toggles in User settings when not defined anywhere", async () => {
		// Default is true.
		refresh();
		assert.strictEqual(config.get(settingName), true);

		await vs.commands.executeCommand("dart.toggleShowTodos");
		refresh();
		assert.strictEqual(config.get(settingName), false);
		assert.strictEqual(config.inspect(settingName)?.globalValue, false);
		assert.strictEqual(config.inspect(settingName)?.workspaceValue, undefined);

		await vs.commands.executeCommand("dart.toggleShowTodos");
		refresh();
		assert.strictEqual(config.get(settingName), true);
		assert.strictEqual(config.inspect(settingName)?.globalValue, true);
		assert.strictEqual(config.inspect(settingName)?.workspaceValue, undefined);
	});

	it("toggles in User settings when defined in User settings", async () => {
		await config.update(settingName, false, vs.ConfigurationTarget.Global);
		refresh();
		assert.strictEqual(config.get(settingName), false);

		await vs.commands.executeCommand("dart.toggleShowTodos");
		refresh();
		assert.strictEqual(config.get(settingName), true);
		assert.strictEqual(config.inspect(settingName)?.globalValue, true);
		assert.strictEqual(config.inspect(settingName)?.workspaceValue, undefined);
		assert.strictEqual(config.inspect(settingName)?.workspaceFolderValue, undefined);

		await vs.commands.executeCommand("dart.toggleShowTodos");
		refresh();
		assert.strictEqual(config.get(settingName), false);
		assert.strictEqual(config.inspect(settingName)?.globalValue, false);
		assert.strictEqual(config.inspect(settingName)?.workspaceValue, undefined);
		assert.strictEqual(config.inspect(settingName)?.workspaceFolderValue, undefined);
	});

	it("toggles in User settings when defined in User settings as an array", async () => {
		await config.update(settingName, ["TODO", "HACK"], vs.ConfigurationTarget.Global);
		refresh();
		assert.deepStrictEqual(config.get(settingName), ["TODO", "HACK"]);

		await vs.commands.executeCommand("dart.toggleShowTodos");
		refresh();
		assert.strictEqual(config.get(settingName), false);
		assert.strictEqual(config.inspect(settingName)?.globalValue, false);
		assert.strictEqual(config.inspect(settingName)?.workspaceValue, undefined);
		assert.strictEqual(config.inspect(settingName)?.workspaceFolderValue, undefined);

		await vs.commands.executeCommand("dart.toggleShowTodos");
		refresh();
		assert.strictEqual(config.get(settingName), true);
		assert.strictEqual(config.inspect(settingName)?.globalValue, true);
		assert.strictEqual(config.inspect(settingName)?.workspaceValue, undefined);
		assert.strictEqual(config.inspect(settingName)?.workspaceFolderValue, undefined);
	});

	it("toggles in Workspace (Folder) settings when defined in Workspace (Folder) settings (single-root workspace)", async () => {
		await config.update(settingName, false, vs.ConfigurationTarget.Workspace);
		refresh();
		assert.strictEqual(config.get(settingName), false);

		await vs.commands.executeCommand("dart.toggleShowTodos");
		refresh();
		assert.strictEqual(config.get(settingName), true);
		assert.strictEqual(config.inspect(settingName)?.globalValue, undefined);
		assert.strictEqual(config.inspect(settingName)?.workspaceValue, true);

		await vs.commands.executeCommand("dart.toggleShowTodos");
		refresh();
		assert.strictEqual(config.get(settingName), false);
		assert.strictEqual(config.inspect(settingName)?.globalValue, undefined);
		assert.strictEqual(config.inspect(settingName)?.workspaceValue, false);
	});
});

describe("analyzer", () => {
	beforeEach("activate", () => activate(helloWorldMainFile));

	describe("OpenUriNotification", () => {
		function getOpenUriHandler(): (params: { uri: string }) => void {
			const client = privateApi.analyzer.client as unknown as { _notificationHandlers: Map<string, (params: { uri: string }) => void> };
			const handlers = client._notificationHandlers; // eslint-disable-line no-underscore-dangle
			return handlers.get(OpenUriNotification.type.method)!;
		}

		it("opens file: URIs using showTextDocument", () => {
			const showTextDocument = sb.stub(vs.window, "showTextDocument").resolves();
			const handler = getOpenUriHandler();

			handler({ uri: helloWorldMainFile.toString() });

			assert.ok(showTextDocument.calledOnce);
			assert.equal((showTextDocument.firstCall.args[0] as vs.Uri).toString(), helloWorldMainFile.toString());
		});

		it("opens http: and https: URIs using envUtils.openInBrowser", () => {
			const openInBrowser = sb.stub(privateApi.envUtils, "openInBrowser").resolves(true);
			const handler = getOpenUriHandler();

			handler({ uri: "http://example.com/foo" });
			handler({ uri: "https://example.com/bar" });

			assert.ok(openInBrowser.calledTwice);
			assert.equal(openInBrowser.firstCall.args[0], "http://example.com/foo");
			assert.equal(openInBrowser.secondCall.args[0], "https://example.com/bar");
		});

		it("logs an error for unknown URI schemes", () => {
			const loggerError = sb.spy(privateApi.logger, "error");
			const handler = getOpenUriHandler();

			handler({ uri: "ftp://example.com/file" });

			assert.ok(loggerError.calledOnce);
			assert.ok((loggerError.firstCall.args[0] as string).includes("Unable to open URI ftp://example.com/file as requested by LSP server. Unknown scheme."));
		});
	});

	describe("middleware", () => {
		function getMiddleware(): ls.Middleware {
			return privateApi.analyzer.client.clientOptions.middleware!;
		}

		it("cleans doc strings in resolveCompletionItem with string documentation", async () => {
			const middleware = getMiddleware();
			const itemString = new vs.CompletionItem("test1");
			itemString.documentation = "Doc 1\n{@template foo}\nTemplate body\n{@endtemplate}";

			const resolvedString = await middleware.resolveCompletionItem!(itemString, fakeCancellationToken, (i: vs.CompletionItem) => i);
			assert.equal(resolvedString?.documentation, "Doc 1\nTemplate body");
		});

		it("cleans doc strings in resolveCompletionItem with MarkdownString documentation", async () => {
			const middleware = getMiddleware();
			const itemMd = new vs.CompletionItem("test2");
			itemMd.documentation = new vs.MarkdownString("Doc 2\n{@template bar}\nMarkdown body\n{@endtemplate}");

			const resolvedMd = await middleware.resolveCompletionItem!(itemMd, fakeCancellationToken, (i: vs.CompletionItem) => i);
			assert.ok(resolvedMd?.documentation instanceof vs.MarkdownString);
			assert.equal((resolvedMd.documentation).value, "Doc 2\nMarkdown body");
		});

		it("preserves undefined documentation in resolveCompletionItem", async () => {
			const middleware = getMiddleware();
			const itemNoDoc = new vs.CompletionItem("test3");

			const resolvedNoDoc = await middleware.resolveCompletionItem!(itemNoDoc, fakeCancellationToken, (i: vs.CompletionItem) => i);
			assert.equal(resolvedNoDoc?.documentation, undefined);
		});

		it("cleans doc strings in provideHover", async () => {
			const middleware = getMiddleware();
			const doc = await vs.workspace.openTextDocument(helloWorldMainFile);
			const pos = new vs.Position(0, 0);
			const unknownObj = { other: 123 } as unknown as vs.MarkedString;
			const hoverResult = await middleware.provideHover!(doc, pos, fakeCancellationToken, () => ({
				contents: [
					"Hover string\n{@template s}\nS\n{@endtemplate}",
					new vs.MarkdownString("Hover md\n{@template m}\nM\n{@endtemplate}"),
					{ language: "dart", value: "void f() {}\n{@template l}\nL\n{@endtemplate}" },
					unknownObj,
				],
			}));

			assert.ok(hoverResult);
			assert.equal(hoverResult.contents[0], "Hover string\nS");
			assert.ok(hoverResult.contents[1] instanceof vs.MarkdownString);
			assert.equal((hoverResult.contents[1]).value, "Hover md\nM");
			assert.deepEqual(hoverResult.contents[2], { language: "dart", value: "void f() {}\nL" });
			assert.strictEqual(hoverResult.contents[3], unknownObj);
		});

		it("returns null in provideHover when underlying hover is null", async () => {
			const middleware = getMiddleware();
			const doc = await vs.workspace.openTextDocument(helloWorldMainFile);
			const pos = new vs.Position(0, 0);

			const nullHover = await middleware.provideHover!(doc, pos, fakeCancellationToken, () => null);
			assert.equal(nullHover, null);
		});

		it("returns undefined in provideCompletionItem when underlying result is null", async () => {
			const middleware = getMiddleware();
			const doc = await vs.workspace.openTextDocument(helloWorldMainFile);
			const pos = new vs.Position(0, 0);
			const context: vs.CompletionContext = { triggerKind: vs.CompletionTriggerKind.Invoke, triggerCharacter: undefined };

			const nullRes = await middleware.provideCompletionItem!(doc, pos, context, fakeCancellationToken, () => null);
			assert.equal(nullRes, undefined);
		});

		it("returns undefined in provideCompletionItem when cancelled with an empty incomplete list", async () => {
			const middleware = getMiddleware();
			const doc = await vs.workspace.openTextDocument(helloWorldMainFile);
			const pos = new vs.Position(0, 0);
			const context: vs.CompletionContext = { triggerKind: vs.CompletionTriggerKind.Invoke, triggerCharacter: undefined };
			const cancelledToken: vs.CancellationToken = {
				isCancellationRequested: true,
				onCancellationRequested: () => ({ dispose: () => undefined }),
			};

			const emptyListRes = await middleware.provideCompletionItem!(doc, pos, context, cancelledToken, () => new vs.CompletionList([], true));
			assert.equal(emptyListRes, undefined);
		});

		it("attaches triggerSuggest command to completion items that require re-triggering", async () => {
			const middleware = getMiddleware();
			const doc = await vs.workspace.openTextDocument(helloWorldMainFile);
			// Line 2 is blank so getWordRangeAtPosition returns undefined, covering the no-prefix path.
			const pos = new vs.Position(2, 0);
			const context: vs.CompletionContext = { triggerKind: vs.CompletionTriggerKind.Invoke, triggerCharacter: undefined };

			const importItem = new vs.CompletionItem("import '';");
			const namedArgItem = new vs.CompletionItem({ label: "namedArg: " });
			const folderWithSlash = new vs.CompletionItem("sub/", vs.CompletionItemKind.Folder);
			const folderLabelObjWithSlash = new vs.CompletionItem({ label: "sub2/" }, vs.CompletionItemKind.Folder);
			const folderWithoutSlash = new vs.CompletionItem("sub_no_slash", vs.CompletionItemKind.Folder);
			const plainItem = new vs.CompletionItem("plain");

			const list = {
				isIncomplete: undefined,
				items: [
					importItem,
					namedArgItem,
					folderWithSlash,
					folderLabelObjWithSlash,
					folderWithoutSlash,
					plainItem,
				],
			} as vs.CompletionList;

			await middleware.provideCompletionItem!(doc, pos, context, fakeCancellationToken, () => list);

			assert.equal(importItem.command?.command, "editor.action.triggerSuggest");
			assert.equal(namedArgItem.command?.command, "editor.action.triggerSuggest");
			assert.equal(folderWithSlash.command?.command, "editor.action.triggerSuggest");
			assert.equal(folderLabelObjWithSlash.command?.command, "editor.action.triggerSuggest");
			assert.equal(folderWithoutSlash.command, undefined);
			assert.equal(plainItem.command, undefined);
		});

		it("attaches triggerParameterHints command to completion items with parameter placeholders when enabled", async () => {
			await setConfigForTest("editor", "parameterHints.enabled", true);
			const middleware = getMiddleware();
			const doc = await vs.workspace.openTextDocument(helloWorldMainFile);
			const pos = new vs.Position(0, 0);
			const context: vs.CompletionContext = { triggerKind: vs.CompletionTriggerKind.Invoke, triggerCharacter: undefined };

			const sigHelpStringItem = new vs.CompletionItem("fn1");
			sigHelpStringItem.insertText = "fn1(${1:a})";
			const sigHelpSnippetItem = new vs.CompletionItem("fn2");
			sigHelpSnippetItem.insertText = new vs.SnippetString("fn2($0)");
			const sigHelpLabelFallbackItem = new vs.CompletionItem({ label: "fn3(${1:b})" });
			const plainItem = new vs.CompletionItem("plain");

			const list = new vs.CompletionList([
				sigHelpStringItem,
				sigHelpSnippetItem,
				sigHelpLabelFallbackItem,
				plainItem,
			]);

			await middleware.provideCompletionItem!(doc, pos, context, fakeCancellationToken, () => list);

			assert.equal(sigHelpStringItem.command?.command, "editor.action.triggerParameterHints");
			assert.equal(sigHelpSnippetItem.command?.command, "editor.action.triggerParameterHints");
			assert.equal(sigHelpLabelFallbackItem.command?.command, "editor.action.triggerParameterHints");
			assert.equal(plainItem.command, undefined);
		});

		it("handles array results in provideCompletionItem", async () => {
			const middleware = getMiddleware();
			const doc = await vs.workspace.openTextDocument(helloWorldMainFile);
			const context: vs.CompletionContext = { triggerKind: vs.CompletionTriggerKind.Invoke, triggerCharacter: undefined };

			const arrayItems = [new vs.CompletionItem("import '';")];
			const arrayRes = await middleware.provideCompletionItem!(doc, new vs.Position(1, 2), context, fakeCancellationToken, () => arrayItems);
			assert.strictEqual(arrayRes, arrayItems);
			assert.equal(arrayItems[0].command?.command, "editor.action.triggerSuggest");
		});

		it("appends case-only rename hint for file_names diagnostic in handleDiagnostics", () => {
			const middleware = getMiddleware();
			const range = new vs.Range(new vs.Position(0, 0), new vs.Position(0, 5));
			const fileNamesDiag = new vs.Diagnostic(range, "Bad file name.");
			fileNamesDiag.code = "file_names";
			const otherDiag = new vs.Diagnostic(range, "Other error.");
			otherDiag.code = "unused_local_variable";

			let passedDiagnostics: vs.Diagnostic[] | undefined;
			middleware.handleDiagnostics!(helloWorldMainFile, [fileNamesDiag, otherDiag], (_uri: vs.Uri, diags: vs.Diagnostic[]) => {
				passedDiagnostics = diags;
			});

			assert.equal(
				fileNamesDiag.message,
				"Bad file name.\nYou may need to close the file and restart VS Code after renaming a file by only casing.",
			);
			assert.equal(otherDiag.message, "Other error.");
			assert.deepEqual(passedDiagnostics, [fileNamesDiag, otherDiag]);
		});

		it("injects default dart configuration values in workspace.configuration middleware", async () => {
			// Our custom `workspace.configuration` middleware in `analyzer.ts` intercepts `workspace/configuration`
			// requests from the LSP server and mutates any requested `"dart"` configuration sections to:
			//   1. Override `enableSnippets` with `config.enableServerSnippets`.
			//   2. Supply default values for `maxCompletionItems` and `documentation` if not explicitly configured.
			//   3. Leave non-`"dart"` configuration sections (such as `"editor"`) unmodified.
			const middleware = getMiddleware();
			const params: ls.ConfigurationParams = {
				items: [
					{ section: "dart" },
					{ section: "dart" },
					{ section: "editor" },
				],
			};

			const results = await middleware.workspace!.configuration!(
				params,
				fakeCancellationToken,
				() => [
					// 1. A `"dart"` section where `maxCompletionItems` and `documentation` are not set by the user.
					{},
					// 2. A `"dart"` section where `maxCompletionItems` and `documentation` are explicitly set by the user.
					{ maxCompletionItems: 50, documentation: "summary" },
					// 3. A non-`"dart"` section that should be returned untouched.
					{ formatOnSave: true },
				],
			) as Array<Record<string, unknown>>;

			assert.ok(Array.isArray(results));
			const expectedDefaultMaxCompletionItems = privateApi.dartCapabilities.hasInvertedCompletionTruncationIssue ? 100000 : 1000;
			assert.equal(results[0].maxCompletionItems, expectedDefaultMaxCompletionItems);
			assert.equal(results[0].documentation, "full");
			assert.equal(typeof results[0].enableSnippets, "boolean");

			assert.equal(results[1].maxCompletionItems, 50);
			assert.equal(results[1].documentation, "summary");
			assert.equal(typeof results[1].enableSnippets, "boolean");

			assert.deepEqual(results[2], { formatOnSave: true });
		});

		it("detects Dart SDK versions affected by inverted completion truncation", () => {
			const cases: Array<[string, boolean]> = [
				["0.0.0", false],
				["3.6.9", false],
				["3.7.0-79.0.dev", false],
				["3.7.0-80.0.dev", true],
				["3.7.0", true],
				["3.8.0", true],
				["3.9.4", true],
				["3.10.0-279.0.dev", true],
				["3.10.0-280.0.dev", false],
				["3.10.0-290.1.beta", false],
				["3.10.0", false],
				["3.14.3", false],
			];

			for (const [version, expected] of cases)
				assert.equal(new DartCapabilities(version).hasInvertedCompletionTruncationIssue, expected, `Expected ${expected} for Dart ${version}`);
		});

		it("keeps a high default maxCompletionItems on affected Dart SDKs while preserving explicit overrides", async () => {
			const middleware = getMiddleware();
			const params: ls.ConfigurationParams = {
				items: [
					{ section: "dart" },
					{ section: "dart" },
				],
			};

			const cases: Array<[string, number]> = [
				["3.6.9", 1000],
				["3.9.4", 100000],
				["3.10.0", 1000],
			];

			for (const [version, expectedDefault] of cases) {
				sb.stub(privateApi.dartCapabilities, "version").value(version);
				const results = await middleware.workspace!.configuration!(
					params,
					fakeCancellationToken,
					() => [
						{},
						{ maxCompletionItems: 50 },
					],
				) as Array<Record<string, unknown>>;

				assert.equal(results[0].maxCompletionItems, expectedDefault, `Expected default ${expectedDefault} for Dart ${version}`);
				assert.equal(results[1].maxCompletionItems, 50, `Expected explicit override to win for Dart ${version}`);
			}
		});
	});

	describe("custom LSP requests", () => {
		it("getDiagnosticServerPort returns the server port", async () => {
			const sendRequest = sb.stub(privateApi.analyzer.client, "sendRequest");
			sendRequest.withArgs(DiagnosticServerRequest.type, sinon.match.any).resolves({ port: 12345 });

			const portRes = await privateApi.analyzer.getDiagnosticServerPort();
			assert.deepEqual(portRes, { port: 12345 });
		});

		it("getDiagnosticServerPort returns undefined when cancelled", async () => {
			const sendRequest = sb.stub(privateApi.analyzer.client, "sendRequest");
			// eslint-disable-next-line @typescript-eslint/require-await -- Keep exceptions async.
			sendRequest.withArgs(DiagnosticServerRequest.type, sinon.match.any).callsFake(async (_type: unknown, token: vs.CancellationToken) => {
				const cancellable = token as { cancel?: () => void };
				if (typeof cancellable.cancel === "function")
					cancellable.cancel();
				else
					Object.defineProperty(token, "isCancellationRequested", { value: true });
				throw new Error("Request cancelled");
			});

			const cancelledRes = await privateApi.analyzer.getDiagnosticServerPort();
			assert.equal(cancelledRes, undefined);
		});

		it("getDiagnosticServerPort rethrows non-cancellation errors", async () => {
			const sendRequest = sb.stub(privateApi.analyzer.client, "sendRequest");
			sendRequest.withArgs(DiagnosticServerRequest.type, sinon.match.any).rejects(new Error("Server error"));

			await assert.rejects(() => privateApi.analyzer.getDiagnosticServerPort(), /Server error/);
		});

		it("forceReanalyze sends ReanalyzeRequest", async () => {
			const sendRequest = sb.stub(privateApi.analyzer.client, "sendRequest");
			const showErrorMessage = sb.stub(vs.window, "showErrorMessage").resolves();

			sendRequest.withArgs(ReanalyzeRequest.type).resolves();
			await privateApi.analyzer.forceReanalyze();
			assert.ok(sendRequest.calledOnceWithExactly(ReanalyzeRequest.type));
			assert.ok(showErrorMessage.notCalled);
		});

		it("forceReanalyze shows an error message when ReanalyzeRequest fails", async () => {
			const sendRequest = sb.stub(privateApi.analyzer.client, "sendRequest");
			const showErrorMessage = sb.stub(vs.window, "showErrorMessage").resolves();

			sendRequest.withArgs(ReanalyzeRequest.type).rejects(new Error("Unsupported"));
			await privateApi.analyzer.forceReanalyze();
			assert.ok(showErrorMessage.calledOnceWithExactly("Reanalyze is not supported by this version of the Dart SDK's LSP server."));
		});

		it("forwards getSuper, getImports, getAugmented, and getAugmentation requests", async () => {
			const sendRequest = sb.stub(privateApi.analyzer.client, "sendRequest").resolves(null);
			const params: ls.TextDocumentPositionParams = {
				textDocument: { uri: helloWorldMainFile.toString() },
				position: { line: 0, character: 0 },
			};

			await privateApi.analyzer.getSuper(params);
			assert.ok(sendRequest.calledWithExactly(SuperRequest.type, params));

			await privateApi.analyzer.getImports(params);
			assert.ok(sendRequest.calledWithExactly(ImportsRequest.type, params));

			await privateApi.analyzer.getAugmented(params);
			assert.ok(sendRequest.calledWithExactly(AugmentedRequest.type, params));

			await privateApi.analyzer.getAugmentation(params);
			assert.ok(sendRequest.calledWithExactly(AugmentationRequest.type, params));
		});
	});

	describe("analyzer commands", () => {
		it("dart.openAnalyzerDiagnostics opens the diagnostic server URL when a port is returned", async () => {
			sb.stub(privateApi.analyzer, "getDiagnosticServerPort").resolves({ port: 12345 });
			const openInBrowser = sb.stub(privateApi.envUtils, "openInBrowser").resolves(true);

			await vs.commands.executeCommand("dart.openAnalyzerDiagnostics");

			assert.ok(openInBrowser.calledOnceWithExactly("http://127.0.0.1:12345/"));
		});

		it("dart.openAnalyzerDiagnostics does nothing when no port is returned", async () => {
			sb.stub(privateApi.analyzer, "getDiagnosticServerPort").resolves(undefined);
			const openInBrowser = sb.stub(privateApi.envUtils, "openInBrowser").resolves(true);

			await vs.commands.executeCommand("dart.openAnalyzerDiagnostics");

			assert.ok(openInBrowser.notCalled);
		});

		it("dart.forceReanalyze invokes analyzer.forceReanalyze", async () => {
			const forceReanalyze = sb.stub(privateApi.analyzer, "forceReanalyze").resolves();

			await vs.commands.executeCommand("dart.forceReanalyze");

			assert.ok(forceReanalyze.calledOnce);
		});

		it("dart.restartAnalysisServer reloads the extension and opens the captured log when Show Log is selected", async () => {
			const executeCommand = sb.stub(vs.commands, "executeCommand").callThrough();
			executeCommand.withArgs("_dart.reloadExtension", sinon.match.any).resolves();
			const showInformationMessage = sb.stub(vs.window, "showInformationMessage").resolves(showLogAction);
			const openTextDocument = sb.spy(vs.workspace, "openTextDocument");
			const showTextDocument = sb.stub(vs.window, "showTextDocument").resolves();
			defer("Delete temp restart log", () => {
				const logPath: unknown = openTextDocument.firstCall?.args[0];
				if (typeof logPath === "string")
					tryDelete(logPath);
			});

			await vs.commands.executeCommand("dart.restartAnalysisServer");

			assert.ok(executeCommand.calledWithExactly("_dart.reloadExtension", ExtensionRestartReason.AnalysisServerRestartCommand));
			assert.ok(showInformationMessage.calledOnceWithExactly("The Dart Analysis Server has been restarted", showLogAction));
			await waitForResult(() => showTextDocument.calledOnce);
			assert.ok(openTextDocument.calledOnce);
			const logPath: unknown = openTextDocument.firstCall.args[0];
			assert.equal(typeof logPath, "string");
			if (typeof logPath === "string")
				assert.ok(fs.readFileSync(logPath, "utf8").startsWith("The Dart Analysis Server was restarted. Below is a log of the most recent "));
		});

		it("dart.restartAnalysisServer reloads the extension without opening a log when the notification is dismissed", async () => {
			const executeCommand = sb.stub(vs.commands, "executeCommand").callThrough();
			executeCommand.withArgs("_dart.reloadExtension", sinon.match.any).resolves();
			const showInformationMessage = sb.stub(vs.window, "showInformationMessage").resolves(undefined);
			const openTextDocument = sb.spy(vs.workspace, "openTextDocument");

			await vs.commands.executeCommand("dart.restartAnalysisServer");

			assert.ok(executeCommand.calledWithExactly("_dart.reloadExtension", ExtensionRestartReason.AnalysisServerRestartCommand));
			assert.ok(showInformationMessage.calledOnceWithExactly("The Dart Analysis Server has been restarted", showLogAction));
			assert.ok(openTextDocument.notCalled);
		});
	});

	describe("WorkspaceEdit conversion and unofficial snippet edits", () => {
		function getP2c() {
			return privateApi.analyzer.client.protocol2CodeConverter;
		}

		it("converts documentChanges including file ops, annotations, SnippetTextEdit with keepWhitespace, and unofficial snippets", async () => {
			const p2c = getP2c();

			assert.equal(await p2c.asWorkspaceEdit(undefined), undefined);

			const fileUri = helloWorldMainFile.toString();
			const wsEdit: ls.WorkspaceEdit = {
				changeAnnotations: {
					ann1: {
						label: "Annotation 1",
						needsConfirmation: true,
						description: "Test annotation",
					},
				},
				documentChanges: [
					ls.CreateFile.create("file:///test/new.dart", { overwrite: true }, "ann1"),
					ls.RenameFile.create("file:///test/old.dart", "file:///test/renamed.dart", { ignoreIfExists: true }, "ann1"),
					ls.DeleteFile.create("file:///test/delete.dart", { recursive: false }),
					{
						textDocument: { uri: fileUri, version: 1 },
						edits: [
							ls.AnnotatedTextEdit.replace(
								ls.Range.create(0, 0, 0, 5),
								"annotatedText",
								"ann1",
							),
							{
								range: ls.Range.create(1, 0, 1, 5),
								snippet: { kind: "snippet", value: "stdSnippet($1)" },
								annotationId: "ann1",
							},
							ls.TextEdit.replace(
								ls.Range.create(2, 0, 2, 5),
								"plainText",
							),
							{
								range: ls.Range.create(3, 0, 3, 5),
								newText: "customSnippet($0)",
								insertTextFormat: ls.InsertTextFormat.Snippet,
							} as unknown as ls.TextEdit,
						],
					},
				],
			};

			const createFileSpy = sb.spy(vs.WorkspaceEdit.prototype, "createFile");
			const renameFileSpy = sb.spy(vs.WorkspaceEdit.prototype, "renameFile");
			const deleteFileSpy = sb.spy(vs.WorkspaceEdit.prototype, "deleteFile");
			const setSpy = sb.spy(vs.WorkspaceEdit.prototype, "set");
			const result = await p2c.asWorkspaceEdit(wsEdit);
			assert.ok(result);

			const expectedMetadata: vs.WorkspaceEditEntryMetadata = { label: "Annotation 1", needsConfirmation: true, description: "Test annotation" };
			assert.ok(createFileSpy.calledOnce);
			assert.equal(createFileSpy.firstCall.args[0].toString(), vs.Uri.parse("file:///test/new.dart").toString());
			assert.deepEqual(createFileSpy.firstCall.args[1], { overwrite: true });
			assert.deepEqual(createFileSpy.firstCall.args[2], expectedMetadata);

			assert.ok(renameFileSpy.calledOnce);
			assert.equal(renameFileSpy.firstCall.args[0].toString(), vs.Uri.parse("file:///test/old.dart").toString());
			assert.equal(renameFileSpy.firstCall.args[1].toString(), vs.Uri.parse("file:///test/renamed.dart").toString());
			assert.deepEqual(renameFileSpy.firstCall.args[2], { ignoreIfExists: true });
			assert.deepEqual(renameFileSpy.firstCall.args[3], expectedMetadata);

			assert.ok(deleteFileSpy.calledOnce);
			assert.equal(deleteFileSpy.firstCall.args[0].toString(), vs.Uri.parse("file:///test/delete.dart").toString());
			assert.deepEqual(deleteFileSpy.firstCall.args[1], { recursive: false });
			assert.equal(deleteFileSpy.firstCall.args[2], undefined);

			assert.ok(setSpy.calledOnce);
			const setEdits = setSpy.firstCall.args[1] as Array<[(vs.TextEdit & { isCustomSnippet?: boolean }) | vs.SnippetTextEdit, vs.WorkspaceEditEntryMetadata | undefined]>;
			assert.equal(setEdits.length, 4);

			assert.ok(setEdits[0][0] instanceof vs.TextEdit);
			assert.equal(setEdits[0][0].newText, "annotatedText");
			assert.equal(setEdits[0][0].isCustomSnippet, undefined);
			assert.equal(setEdits[0][1]?.label, "Annotation 1");

			assert.ok(setEdits[1][0] instanceof vs.SnippetTextEdit);
			assert.equal(setEdits[1][0].snippet.value, "stdSnippet($1)");
			assert.equal(setEdits[1][0].keepWhitespace, true);
			assert.equal(setEdits[1][1]?.label, "Annotation 1");

			assert.ok(setEdits[2][0] instanceof vs.TextEdit);
			assert.equal(setEdits[2][0].newText, "plainText");
			assert.equal(setEdits[2][0].isCustomSnippet, undefined);
			assert.equal(setEdits[2][1], undefined);

			assert.ok(setEdits[3][0] instanceof vs.TextEdit);
			assert.equal(setEdits[3][0].newText, "customSnippet($0)");
			assert.equal(setEdits[3][0].isCustomSnippet, true);
			assert.equal(setEdits[3][1], undefined);
		});

		it("converts legacy changes map and marks unofficial snippet edits", async () => {
			const p2c = getP2c();
			const fileUri = helloWorldMainFile.toString();

			const wsEdit: ls.WorkspaceEdit = {
				changes: {
					[fileUri]: [
						{
							range: ls.Range.create(0, 0, 0, 3),
							newText: "legacySnippet($1)",
							insertTextFormat: ls.InsertTextFormat.Snippet,
						} as ls.TextEdit,
						ls.TextEdit.replace(ls.Range.create(1, 0, 1, 3), "legacyPlain"),
					],
				},
			};

			const result = await p2c.asWorkspaceEdit(wsEdit);
			assert.ok(result);
			const edits = result.get(helloWorldMainFile) as Array<vs.TextEdit & { isCustomSnippet?: boolean }>;
			assert.equal(edits.length, 2);
			assert.equal(edits[0].newText, "legacySnippet($1)");
			assert.equal(edits[0].isCustomSnippet, true);
			assert.equal(edits[1].newText, "legacyPlain");
			assert.equal(edits[1].isCustomSnippet, undefined);
		});

		it("throws on unknown workspace edit change type", async () => {
			const p2c = getP2c();
			const invalidEdit: ls.WorkspaceEdit = {
				documentChanges: [{ kind: "unknownChangeKind" } as unknown as ls.CreateFile],
			};

			await assert.rejects(() => p2c.asWorkspaceEdit(invalidEdit), /Unknown workspace edit change received/);
		});

		it("converts commands and code actions in asCodeActionResult", async () => {
			const p2c = getP2c();
			const fileUri = helloWorldMainFile.toString();

			const items: Array<ls.Command | ls.CodeAction> = [
				ls.Command.create("My Command", "dart.myCommand", "arg1"),
				{
					title: "Action With Edit",
					edit: {
						changes: {
							[fileUri]: [
								{
									range: ls.Range.create(0, 0, 0, 1),
									newText: "actionSnippet($0)",
									insertTextFormat: ls.InsertTextFormat.Snippet,
								} as ls.TextEdit,
							],
						},
					},
				},
				{
					title: "Action Without Edit",
				},
			];

			const results = await p2c.asCodeActionResult(items);
			assert.equal(results.length, 3);
			assert.equal((results[0] as vs.Command).command, "dart.myCommand");

			const actionWithEdit = results[1] as vs.CodeAction;
			assert.ok(actionWithEdit.edit);
			const edits = actionWithEdit.edit.get(helloWorldMainFile) as Array<vs.TextEdit & { isCustomSnippet?: boolean }>;
			assert.equal(edits.length, 1);
			assert.equal(edits[0].isCustomSnippet, true);

			const actionWithoutEdit = results[2] as vs.CodeAction;
			assert.equal(actionWithoutEdit.edit, undefined);
		});

		it("leaves edits unmarked when WorkspaceEdit has no unofficial snippets", async () => {
			const p2c = getP2c();
			const fileUri = helloWorldMainFile.toString();

			const plainOnlyResult = await p2c.asWorkspaceEdit({
				changes: {
					[fileUri]: [ls.TextEdit.replace(ls.Range.create(0, 0, 0, 1), "plainOnly")],
				},
			});
			assert.ok(plainOnlyResult);
			const plainOnlyEdits = plainOnlyResult.get(helloWorldMainFile) as Array<vs.TextEdit & { isCustomSnippet?: boolean }>;
			assert.equal(plainOnlyEdits.length, 1);
			assert.equal(plainOnlyEdits[0].isCustomSnippet, undefined);
		});

		function markCustomSnippets(edit: vs.WorkspaceEdit): void {
			for (const [, edits] of edit.entries()) {
				for (const textEdit of edits) {
					const customTextEdit = textEdit as vs.TextEdit & { isCustomSnippet?: boolean };
					customTextEdit.isCustomSnippet = true;
				}
			}
		}

		function createSnippetAction(title: string, newText: string): vs.CodeAction {
			const action = new vs.CodeAction(title);
			const edit = new vs.WorkspaceEdit();
			edit.set(helloWorldMainFile, [new vs.TextEdit(new vs.Range(0, 0, 0, 0), newText)]);
			markCustomSnippets(edit);
			action.edit = edit;
			return action;
		}

		it("rewrites single-edit custom snippets to commands and upgrades invalid 0th choice tabstops", async () => {
			const provideCodeActions = privateApi.analyzer.client.clientOptions.middleware?.provideCodeActions;
			assert.ok(provideCodeActions);

			const doc = await vs.workspace.openTextDocument(helloWorldMainFile);
			const range = new vs.Range(0, 0, 0, 0);
			const context: vs.CodeActionContext = { diagnostics: [], only: undefined, triggerKind: vs.CodeActionTriggerKind.Invoke };

			const standardCustomSnippet = createSnippetAction("Standard", "foo($1)");
			const zeroChoiceOnly = createSnippetAction("Zero choice only", "${0|a,b|}");
			const zeroChoiceWithBracedFirst = createSnippetAction("Zero choice with ${1}", "${1:x} ${0|a,b|}");
			const zeroChoiceWithBareFirst = createSnippetAction("Zero choice with $1", "$1 ${0|a,b|}");
			const unclosedZeroChoice = createSnippetAction("Unclosed zero choice", "a ${0|x");

			const results = await provideCodeActions(
				doc,
				range,
				context,
				fakeCancellationToken,
				() => [standardCustomSnippet, zeroChoiceOnly, zeroChoiceWithBracedFirst, zeroChoiceWithBareFirst, unclosedZeroChoice],
			);

			assert.ok(results);
			assert.equal(results.length, 5);

			const expectedTexts = ["foo($1)", "${1|a,b|}", "${1:x} ${0|a,b|}", "$1 ${0|a,b|}", "a ${0|x"];
			for (let i = 0; i < expectedTexts.length; i++) {
				const action = results[i] as vs.CodeAction;
				assert.equal(action.edit, undefined);
				assert.ok(action.command);
				assert.equal(action.command.command, "_dart.applySnippetTextEdit");
				assert.equal(action.command.title, "Apply edit");
				const args = action.command.arguments as unknown[] | undefined;
				assert.ok(args);
				assert.equal(args.length, 3);
				const [argDocVersion, argUri, argTextEdit] = args;
				assert.equal(argDocVersion, doc.version);
				assert.ok(argUri instanceof vs.Uri);
				assert.equal(argUri.toString(), helloWorldMainFile.toString());
				assert.ok(argTextEdit instanceof vs.TextEdit);
				assert.equal(argTextEdit.newText, expectedTexts[i]);
			}
		});

		it("leaves commands, non-snippet edits, and multi-edit actions untouched in provideCodeActions", async () => {
			const provideCodeActions = privateApi.analyzer.client.clientOptions.middleware?.provideCodeActions;
			assert.ok(provideCodeActions);

			const doc = await vs.workspace.openTextDocument(helloWorldMainFile);
			const range = new vs.Range(0, 0, 0, 0);
			const context: vs.CodeActionContext = { diagnostics: [], only: undefined, triggerKind: vs.CodeActionTriggerKind.Invoke };

			const commandItem: vs.Command = { command: "dart.someCommand", title: "Command" };
			const noEditAction = new vs.CodeAction("No edit");

			const plainEditAction = new vs.CodeAction("Plain edit");
			plainEditAction.edit = new vs.WorkspaceEdit();
			plainEditAction.edit.set(helloWorldMainFile, [new vs.TextEdit(range, "${0|a,b|}")]);

			const multiEditSameFileAction = new vs.CodeAction("Multi edit same file");
			multiEditSameFileAction.edit = new vs.WorkspaceEdit();
			multiEditSameFileAction.edit.set(helloWorldMainFile, [new vs.TextEdit(range, "a($1)"), new vs.TextEdit(range, "b($1)")]);
			markCustomSnippets(multiEditSameFileAction.edit);

			const multiFileAction = new vs.CodeAction("Multi file");
			multiFileAction.edit = new vs.WorkspaceEdit();
			multiFileAction.edit.set(helloWorldMainFile, [new vs.TextEdit(range, "a($1)")]);
			multiFileAction.edit.set(helloWorldMainLibFile, [new vs.TextEdit(range, "b($1)")]);
			markCustomSnippets(multiFileAction.edit);

			const results = await provideCodeActions(
				doc,
				range,
				context,
				fakeCancellationToken,
				() => [commandItem, noEditAction, plainEditAction, multiEditSameFileAction, multiFileAction],
			);

			assert.ok(results);
			assert.equal(results.length, 5);
			assert.strictEqual(results[0], commandItem);
			assert.equal(commandItem.command, "dart.someCommand");
			assert.equal(noEditAction.edit, undefined);
			assert.equal(noEditAction.command, undefined);
			assert.ok(plainEditAction.edit);
			assert.equal(plainEditAction.edit.get(helloWorldMainFile)[0].newText, "${0|a,b|}");
			assert.equal(plainEditAction.command, undefined);
			assert.ok(multiEditSameFileAction.edit);
			assert.equal(multiEditSameFileAction.command, undefined);
			assert.ok(multiFileAction.edit);
			assert.equal(multiFileAction.command, undefined);
		});

		it("returns an empty array in provideCodeActions when underlying result is null or undefined", async () => {
			const provideCodeActions = privateApi.analyzer.client.clientOptions.middleware?.provideCodeActions;
			assert.ok(provideCodeActions);

			const doc = await vs.workspace.openTextDocument(helloWorldMainFile);
			const range = new vs.Range(0, 0, 0, 0);
			const context: vs.CodeActionContext = { diagnostics: [], only: undefined, triggerKind: vs.CodeActionTriggerKind.Invoke };

			assert.deepStrictEqual(await provideCodeActions(doc, range, context, fakeCancellationToken, () => null), []);
			assert.deepStrictEqual(await provideCodeActions(doc, range, context, fakeCancellationToken, () => undefined), []);
		});

		it("does not apply snippet text edit when document version has changed", async () => {
			const editor = await openFile(emptyFile);
			const staleVersion = editor.document.version;
			const modifiedContent = "void main() {\n  // modified\n}\n";
			await setTestContent(modifiedContent);
			assert.notEqual(editor.document.version, staleVersion);
			const showErrorMessage = sb.stub(vs.window, "showErrorMessage").resolves();

			await vs.commands.executeCommand(
				"_dart.applySnippetTextEdit",
				staleVersion,
				emptyFile,
				new vs.TextEdit(new vs.Range(0, 0, 0, 0), "inserted($1)\n"),
			);

			assert.ok(showErrorMessage.calledOnceWithExactly("Unable to apply snippet, document was modified"));
			assert.equal(editor.document.getText().replace(/\r\n/g, "\n"), modifiedContent);
		});

		it("applies snippet text edit when document version matches", async () => {
			const editor = await openFile(emptyFile);
			await setTestContent("void main() {\n  // placeholder\n}\n");
			const currentVersion = editor.document.version;
			const showErrorMessage = sb.stub(vs.window, "showErrorMessage").resolves();

			await vs.commands.executeCommand(
				"_dart.applySnippetTextEdit",
				currentVersion,
				emptyFile,
				new vs.TextEdit(new vs.Range(1, 0, 1, 16), "  print(${1:'hi'});"),
			);

			assert.ok(showErrorMessage.notCalled);
			await ensureTestContentWithSelection("void main() {\n  print(|'hi'|);\n}\n");
		});
	});

	describe("getAnalyzerArgs", () => {
		function getConfig() {
			const testModel = privateApi.testModel as unknown as { config: Record<string, unknown> };
			return testModel.config;
		}

		it("throws and shows error when custom analyzerPath does not exist", () => {
			const missingPath = path.join(fsPath(helloWorldFolder), "non_existent_analyzer.snapshot");
			sb.stub(getConfig(), "analyzerPath").get(() => missingPath);

			const showErrorMessage = sb.stub(vs.window, "showErrorMessage").resolves();
			const errorSpy = sb.spy();
			const fakeLogger = { error: errorSpy, info: () => undefined, warn: () => undefined };
			const expectedMessage = `Could not find a Dart Analysis Server at ${missingPath}`;

			assert.throws(
				() => privateApi.analyzer.getAnalyzerArgs(fakeLogger, privateApi.dartCapabilities),
				new RegExp(`^Error: Could not find a Dart Analysis Server at ${missingPath.replace(/\\/g, "\\\\")}$`),
			);
			assert.ok(showErrorMessage.calledOnceWithExactly(expectedMessage));
			assert.ok(errorSpy.calledOnceWithExactly(expectedMessage));
		});

		it("includes configured VM service, port, log files, and additional args", () => {
			const existingAnalyzerPath = fsPath(helloWorldMainFile);
			const instrLog = path.join(os.tmpdir(), "dart_instr.log");
			const sessionLog = path.join(os.tmpdir(), "dart_session.log");

			const config = getConfig();
			sb.stub(config, "analyzerPath").get(() => existingAnalyzerPath);
			sb.stub(config, "analyzerVmServicePort").get(() => 8123);
			sb.stub(config, "analyzerVmAdditionalArgs").get(() => ["--vm-custom-flag"]);
			sb.stub(config, "analyzerDiagnosticsPort").get(() => 9123);
			sb.stub(config, "analyzerInstrumentationLogFile").get(() => instrLog);
			sb.stub(config, "analyzerSessionLogFile").get(() => sessionLog);
			sb.stub(config, "analyzerAdditionalArgs").get(() => ["--analyzer-custom-flag"]);

			const capturedArgs = privateApi.analyzer.getAnalyzerArgs(privateApi.logger, privateApi.dartCapabilities);

			assert.ok(capturedArgs);
			assert.ok(capturedArgs.includes("--enable-vm-service=8123"));
			assert.ok(capturedArgs.includes("-DSILENT_OBSERVATORY=true"));
			assert.ok(capturedArgs.includes("-DSILENT_VM_SERVICE=true"));
			assert.ok(capturedArgs.includes("--disable-service-auth-codes"));
			assert.ok(capturedArgs.includes("--no-dds"));
			assert.ok(capturedArgs.includes("--no-serve-devtools"));
			assert.ok(capturedArgs.includes("--vm-custom-flag"));
			assert.ok(capturedArgs.includes(existingAnalyzerPath));
			assert.ok(capturedArgs.includes("--lsp"));
			assert.ok(capturedArgs.includes("--port=9123"));
			assert.ok(capturedArgs.includes(`--instrumentation-log-file=${instrLog}`));
			assert.ok(capturedArgs.includes(`--session-log=${sessionLog}`));
			assert.ok(capturedArgs.includes("--analyzer-custom-flag"));
		});

		it("includes --start-reason when supported by the SDK", () => {
			const supportedArgs = privateApi.analyzer.getAnalyzerArgs(privateApi.logger, new DartCapabilities("3.15.0-99.0.dev"));
			assert.ok(supportedArgs.includes("--start-reason=clean-start"));
		});

		it("does not include --start-reason when not supported by the SDK", () => {
			const unsupportedArgs = privateApi.analyzer.getAnalyzerArgs(privateApi.logger, new DartCapabilities("3.15.0-98.0.dev"));
			assert.ok(!unsupportedArgs.some((a) => a.startsWith("--start-reason=")));
		});

		it("computes the right start reason", () => {
			assert.equal(getServerStartReason(ExtensionRestartReason.AnalysisServerRestartCommand), "manual-restart");
			assert.equal(getServerStartReason(ExtensionRestartReason.ToolingDaemonStatusBar), "manual-restart");
			assert.equal(getServerStartReason(ExtensionRestartReason.AnalysisServerCrashedManyTimes), "server-crash-manual-restart");
			assert.equal(getServerStartReason(ExtensionRestartReason.AnalyzerTerminated), "server-crash-manual-restart");
			assert.equal(getServerStartReason(ExtensionRestartReason.FlutterDaemonTerminatedExit), "other-crash-manual-restart");
			assert.equal(getServerStartReason(ExtensionRestartReason.ToolingDaemonTerminated), "other-crash-manual-restart");
			assert.equal(getServerStartReason(ExtensionRestartReason.ConfigurationChange), "clean-start");
			assert.equal(getServerStartReason(ExtensionRestartReason.AfterFlutterUpgrade), "clean-start");
			assert.equal(getServerStartReason(ExtensionRestartReason.ChangeWorkspaceFolders), "clean-start");
		});
	});

	describe("DartErrorHandler", () => {
		function createErrorHandler({ checkDisposed = () => false, checkDuringStartup = () => false }: { checkDisposed?: () => boolean; checkDuringStartup?: () => boolean } = {}): ls.ErrorHandler & { restarts: number[] } {
			const ErrorHandlerClass = privateApi.analyzer.client.clientOptions.errorHandler!.constructor as new (
				logger: typeof privateApi.logger,
				options: { checkDisposed: () => boolean; checkDuringStartup?: () => boolean },
			) => ls.ErrorHandler & { restarts: number[] };
			return new ErrorHandlerClass(privateApi.logger, { checkDisposed, checkDuringStartup });
		}

		it("continues on error before maxRestartCount and shuts down at maxRestartCount", () => {
			const handler = createErrorHandler();
			const msg: ls.Message = { jsonrpc: "2.0" };

			assert.deepEqual(handler.error(new Error("err1"), msg, 1), { action: ls.ErrorAction.Continue });
			assert.deepEqual(handler.error(new Error("err2"), msg, 2), { action: ls.ErrorAction.Shutdown });
			assert.deepEqual(handler.error(new Error("err0"), msg, 0), { action: ls.ErrorAction.Shutdown });
		});

		it("shuts down on error and does not restart on close when analyzer is disposed", () => {
			const handler = createErrorHandler({ checkDisposed: () => true });
			const msg: ls.Message = { jsonrpc: "2.0" };

			assert.deepEqual(handler.error(new Error("err1"), msg, 1), { action: ls.ErrorAction.Shutdown, handled: true });
			assert.deepEqual(handler.closed(), { action: ls.CloseAction.DoNotRestart, handled: true });
			assert.equal(handler.restarts.length, 0);
		});

		it("shows startup error with Restart Extension even while an auto-restart prompt is open", async () => {
			let resolveFirstPrompt: (() => void) | undefined;
			const firstPromptPromise = new Promise<void>((resolve) => { resolveFirstPrompt = resolve; });
			const showErrorMessage = sb.stub(vs.window, "showErrorMessage");
			showErrorMessage.onFirstCall().returns(firstPromptPromise);
			showErrorMessage.resolves();

			let isDuringStartup = false;
			const handler = createErrorHandler({ checkDuringStartup: () => isDuringStartup });

			// 1. Server crashes after initialization and is automatically restarted, leaving the Show Log toast open.
			assert.deepEqual(handler.closed(), { action: ls.CloseAction.Restart });
			assert.equal(showErrorMessage.callCount, 1);
			assert.deepEqual(showErrorMessage.firstCall.args, [
				"The Dart Analysis Server terminated unexpectedly and has been automatically restarted. Please [file an issue on GitHub](https://github.com/dart-lang/sdk/issues/new/choose) with any error from the end of the log.",
				"Show Log",
			]);

			// 2. Replacement server crashes during startup while the first toast is still open.
			//    The startup failure prompt offering "Restart Extension" must still be shown.
			isDuringStartup = true;
			assert.deepEqual(handler.closed(), { action: ls.CloseAction.DoNotRestart, handled: true });
			assert.equal(showErrorMessage.callCount, 2);
			assert.deepEqual(showErrorMessage.secondCall.args, [
				"The Dart Analyzer could not be started.",
				"Restart Extension",
				"Show Log",
			]);

			resolveFirstPrompt!();
			await new Promise((resolve) => setImmediate(resolve));
		});

		it("mentions configured analyzer additional args settings in startup failure prompt", async () => {
			const showErrorMessage = sb.stub(vs.window, "showErrorMessage").resolves();
			sb.stub(privateApi.config, "analyzerVmAdditionalArgs").get(() => ["--bad-vm-flag"]);

			const handler = createErrorHandler({ checkDuringStartup: () => true });
			assert.deepEqual(handler.closed(), { action: ls.CloseAction.DoNotRestart, handled: true });
			assert.equal(showErrorMessage.callCount, 1);
			assert.deepEqual(showErrorMessage.firstCall.args, [
				"The Dart Analyzer could not be started. Please review the log and check your [dart.analyzerVmAdditionalArgs](command:workbench.action.openSettings?%22@id:dart.analyzerVmAdditionalArgs%22) setting.",
				"Restart Extension",
				"Show Log",
			]);

			await new Promise((resolve) => setImmediate(resolve));

			sb.stub(privateApi.config, "analyzerAdditionalArgs").get(() => ["--bad-analyzer-flag"]);
			assert.deepEqual(handler.closed(), { action: ls.CloseAction.DoNotRestart, handled: true });
			assert.equal(showErrorMessage.callCount, 2);
			assert.deepEqual(showErrorMessage.secondCall.args, [
				"The Dart Analyzer could not be started. Please review the log and check your [dart.analyzerAdditionalArgs](command:workbench.action.openSettings?%22@id:dart.analyzerAdditionalArgs%22) and [dart.analyzerVmAdditionalArgs](command:workbench.action.openSettings?%22@id:dart.analyzerVmAdditionalArgs%22) settings.",
				"Restart Extension",
				"Show Log",
			]);

			await new Promise((resolve) => setImmediate(resolve));
		});

		it("restarts on close up to maxRestartCount and stops if crashing repeatedly within 3 minutes", () => {
			defer("Reset serverStartReason", () => privateApi.analyzer.setServerStartReason(undefined));

			const showErrorMessage = sb.stub(vs.window, "showErrorMessage").resolves();
			const handler = createErrorHandler();

			// First 2 closes always restart and each shows the auto-restarted prompt.
			assert.deepEqual(handler.closed(), { action: ls.CloseAction.Restart });
			assert.ok(privateApi.analyzer.getAnalyzerArgs(privateApi.logger, new DartCapabilities("3.15.0-99.0.dev")).includes("--start-reason=server-crash-automatic-restart"));
			assert.equal(showErrorMessage.callCount, 1);
			assert.deepEqual(showErrorMessage.firstCall.args, [
				"The Dart Analysis Server terminated unexpectedly and has been automatically restarted. Please [file an issue on GitHub](https://github.com/dart-lang/sdk/issues/new/choose) with any error from the end of the log.",
				"Show Log",
			]);

			assert.deepEqual(handler.closed(), { action: ls.CloseAction.Restart });
			assert.equal(showErrorMessage.callCount, 2);
			assert.deepEqual(showErrorMessage.secondCall.args, [
				"The Dart Analysis Server terminated unexpectedly and has been automatically restarted. Please [file an issue on GitHub](https://github.com/dart-lang/sdk/issues/new/choose) with any error from the end of the log.",
				"Show Log",
			]);

			// If oldest restart was > 3 minutes ago, shifts and restarts (and shows the auto-restarted prompt again).
			handler.restarts[0] = Date.now() - (4 * 60 * 1000);
			assert.deepEqual(handler.closed(), { action: ls.CloseAction.Restart });
			assert.equal(handler.restarts.length, 2);
			assert.equal(showErrorMessage.callCount, 3);
			assert.deepEqual(showErrorMessage.thirdCall.args, [
				"The Dart Analysis Server terminated unexpectedly and has been automatically restarted. Please [file an issue on GitHub](https://github.com/dart-lang/sdk/issues/new/choose) with any error from the end of the log.",
				"Show Log",
			]);

			// Next close within 3 minutes exceeds maxRestartCount and does not restart, offering "Restart Extension".
			assert.deepEqual(handler.closed(), { action: ls.CloseAction.DoNotRestart, handled: true });
			assert.equal(showErrorMessage.callCount, 4);
			assert.deepEqual(showErrorMessage.getCall(3).args, [
				"The Dart Analysis Server crashed 3 times in the last 3 minutes and will not restart. Please [file an issue on GitHub](https://github.com/dart-lang/sdk/issues/new/choose) with any error from the end of the log.",
				"Restart Extension",
				"Show Log",
			]);
		});
	});

	describe("lifecycle and DTD helpers", () => {
		it("connectToDtd handles undefined DTD and logs error on failure", async () => {
			sb.stub(privateApi.dartCapabilities, "supportsLspOverDtd").get(() => true);
			const sendRequest = sb.stub(privateApi.analyzer.client, "sendRequest").rejects(new Error("DTD error"));
			await privateApi.analyzer.connectToDtd(undefined);
			assert.ok(sendRequest.notCalled);

			const loggerError = sb.spy(privateApi.logger, "error");
			await privateApi.analyzer.connectToDtd({ dtdUri: Promise.resolve("ws://127.0.0.1:1234/ws") } as unknown as DartToolingDaemon);
			assert.ok(loggerError.calledOnce);
		});

		it("reconnects to DTD when LanguageClient restarts", async () => {
			sb.stub(privateApi.dartCapabilities, "supportsLspOverDtd").get(() => true);
			const sendRequest = sb.stub(privateApi.analyzer.client, "sendRequest").resolves(null);
			const fakeDtd = { dtdUri: Promise.resolve("ws://127.0.0.1:1234/ws") } as unknown as DartToolingDaemon;
			const analyzerWithDtd = privateApi.analyzer as unknown as { dtd: DartToolingDaemon | undefined };
			analyzerWithDtd.dtd = fakeDtd;
			defer("Restore dtd", () => analyzerWithDtd.dtd = privateApi.toolingDaemon);

			const clientWithEmitter = privateApi.analyzer.client as unknown as { _stateChangeEmitter: vs.EventEmitter<ls.StateChangeEvent> };
			const stateEmitter = clientWithEmitter._stateChangeEmitter; // eslint-disable-line no-underscore-dangle
			stateEmitter.fire({ oldState: ls.State.Running, newState: ls.State.Stopped });
			stateEmitter.fire({ oldState: ls.State.Stopped, newState: ls.State.Starting });
			stateEmitter.fire({ oldState: ls.State.Starting, newState: ls.State.Running });

			await fakeDtd.dtdUri;
			assert.ok(sendRequest.calledOnceWithExactly(ConnectToDtdRequest.type, { uri: "ws://127.0.0.1:1234/ws", registerExperimentalHandlers: true }));
		});

		it("resets busy status and fires onAnalysisStatusChange when LanguageClient stops mid-analysis", () => {
			const middleware = privateApi.analyzer.client.clientOptions.middleware!;
			const statusEvents: Array<{ isAnalyzing: boolean }> = [];
			const sub = privateApi.analyzer.onAnalysisStatusChange((e) => statusEvents.push(e));
			defer("Dispose status subscription", () => sub.dispose());
			const analyzerWithStatus = privateApi.analyzer as unknown as { statusItem: vs.LanguageStatusItem };
			const statusItem = analyzerWithStatus.statusItem;
			const clientWithEmitter = privateApi.analyzer.client as unknown as { _stateChangeEmitter: vs.EventEmitter<ls.StateChangeEvent> };
			const stateEmitter = clientWithEmitter._stateChangeEmitter; // eslint-disable-line no-underscore-dangle

			middleware.handleWorkDoneProgress!("ANALYZING", { kind: "begin", title: "Analyzing" }, () => undefined);
			assert.equal(statusItem.busy, true);
			assert.deepEqual(statusEvents, [{ isAnalyzing: true, suppressProgress: true }]);

			// Stopping while busy should clear busy and fire isAnalyzing: false.
			stateEmitter.fire({ oldState: ls.State.Running, newState: ls.State.Stopped });
			assert.equal(statusItem.busy, false);
			assert.deepEqual(statusEvents, [
				{ isAnalyzing: true, suppressProgress: true },
				{ isAnalyzing: false, suppressProgress: true },
			]);

			// Stopping again when not busy should not fire duplicate events.
			stateEmitter.fire({ oldState: ls.State.Running, newState: ls.State.Stopped });
			assert.equal(statusEvents.length, 2);
		});

		it("resends diagnostic information on server re-initialization and re-registers config listener after clear", async () => {
			const sendRequest = sb.stub(privateApi.analyzer.client, "sendRequest").resolves(undefined);

			// Grab the AnalyzerUpdateDiagnosticInformationFeature registered on the analyzer and its
			// underlying StaticFeature hook that vscode-languageclient calls during server lifecycle events.
			const updateDiag = (privateApi.analyzer as unknown as { updateDiagnosticInformation: AnalyzerUpdateDiagnosticInformationFeature }).updateDiagnosticInformation;
			const lspFeature = updateDiag.feature;
			defer("Restore diagnostic feature capabilities", () => {
				lspFeature.clear();
				lspFeature.initialize(privateApi.analyzer.client.initializeResult!.capabilities, undefined);
			});

			// 1. When the LSP server stops/crashes, LanguageClient calls clear() on all features.
			//    Verify this marks the feature as unsupported so requests are not sent while stopped.
			lspFeature.clear();
			await updateDiag.updateDiagnosticInformationIfSupported();
			assert.ok(sendRequest.notCalled);

			// 2. When the LSP server starts, LanguageClient calls initialize(serverCapabilities).
			//    Verify this automatically sends diagnostic information to the server.
			lspFeature.initialize({ experimental: { updateDiagnosticInformation: true } } as ls.ServerCapabilities, undefined);
			assert.ok(sendRequest.calledOnce);
			assert.ok(sendRequest.firstCall.calledWith(UpdateDiagnosticInformationRequest.type, sinon.match.object));

			// 3. Simulate an internal server restart (LanguageClient calls clear() then initialize()).
			//    Verify diagnostic information is sent again to the new server process.
			lspFeature.clear();
			lspFeature.initialize({ experimental: { updateDiagnosticInformation: true } } as ls.ServerCapabilities, undefined);
			assert.equal(sendRequest.callCount, 2);
			assert.ok(sendRequest.secondCall.calledWith(UpdateDiagnosticInformationRequest.type, sinon.match.object));

			// 4. Verify that initialize() re-registered the workspace.onDidChangeConfiguration listener after clear(),
			//    so changing a watched setting after a restart still triggers an update to the server.
			const currentValue = vs.workspace.getConfiguration("dart").get<boolean>("onlyAnalyzeProjectsWithOpenFiles");
			await setConfigForTest("dart", "onlyAnalyzeProjectsWithOpenFiles", !currentValue);
			await waitForResult(() => sendRequest.callCount >= 3);
			assert.ok(sendRequest.lastCall.calledWith(UpdateDiagnosticInformationRequest.type, sinon.match.object));
		});

		it("initializationFailedHandler logs warning and returns false", () => {
			const loggerWarn = sb.spy(privateApi.logger, "warn");
			const res = privateApi.analyzer.client.clientOptions.initializationFailedHandler!(new Error("init failed"));
			assert.equal(res, false);
			assert.ok(loggerWarn.calledOnce);
			assert.equal(loggerWarn.firstCall.args[0], "Failed to initialize LSP server: Error: init failed");
		});

		it("handleDisposeCleanup resolves immediately when process has already exited", async () => {
			await privateApi.analyzer.handleDisposeCleanup({ exitCode: 0, signalCode: null } as SpawnedProcess);
		});

		it("handleDisposeCleanup resolves when process exits before timeout", async () => {
			let exitCb: (() => void) | undefined;
			const exitingProc = {
				exitCode: null,
				pid: 1234,
				signalCode: null,
				once: (_event: string, cb: () => void) => { exitCb = cb; },
				kill: sb.spy(),
			};

			const p1 = privateApi.analyzer.handleDisposeCleanup(exitingProc as unknown as SpawnedProcess);
			exitCb!();
			await p1;
			assert.ok(exitingProc.kill.notCalled);
		});

		it("handleDisposeCleanup kills process if it does not exit within timeout", async () => {
			const clock = sb.useFakeTimers({ shouldClearNativeTimers: true, toFake: ["setTimeout", "clearTimeout"] });
			// Restore fake timers before other deferred cleanup hooks (such as log-capture delays) run.
			defer("restore fake timers", () => clock.restore());
			const hungProc = {
				exitCode: null,
				pid: 1234,
				signalCode: null,
				once: () => undefined,
				kill: sb.spy(),
			};
			const p2 = privateApi.analyzer.handleDisposeCleanup(hungProc as unknown as SpawnedProcess);
			clock.tick(3000);
			await p2;
			assert.ok(hungProc.kill.calledOnce);
		});

		it("handleDisposeCleanup resolves immediately without killing when process has no PID", async () => {
			const unspawnedProc = {
				exitCode: null,
				pid: undefined,
				signalCode: null,
				once: () => undefined,
				kill: sb.spy(),
			};

			await privateApi.analyzer.handleDisposeCleanup(unspawnedProc as unknown as SpawnedProcess);

			assert.ok(unspawnedProc.kill.notCalled);
		});

		it("restarting the analysis server while it is unresponsive to shutdown does not show 'Connection to server got closed' error toast", async () => {
			const showErrorMessage = sb.stub(vs.window, "showErrorMessage").resolves(undefined);
			sb.stub(vs.window, "showInformationMessage").resolves(undefined);

			const spawnServerStub = sb.stub(Object.getPrototypeOf(privateApi.analyzer) as Analyzer, "spawnServer").callThrough();
			spawnServerStub.onFirstCall().callsFake(() => {
				const serverIn = new PassThrough();
				const serverOut = new PassThrough();
				const reader = new StreamMessageReader(serverIn);
				const writer = new StreamMessageWriter(serverOut);
				reader.listen((msg: ls.Message & { id?: number; method?: string }) => {
					if (msg.method === "initialize") {
						void writer.write({
							id: msg.id!,
							jsonrpc: "2.0",
							result: {
								capabilities: {
									executeCommandProvider: { commands: ["dart.edit.codeAction.apply"] },
								},
							},
						} as ls.Message);
					} else if (msg.method === "shutdown") {
						// Simulate server being busy analyzing and killed by handleDisposeCleanup
						// while client.stop() is waiting for the shutdown response (#5285).
						serverOut.end();
						serverIn.end();
					}
				});
				return Promise.resolve({ reader: serverOut, writer: serverIn });
			});

			await vs.commands.executeCommand("_dart.reloadExtension", ExtensionRestartReason.Test);
			const busyAnalyzer = privateApi.analyzer;
			await busyAnalyzer.onReady;
			assert.equal(busyAnalyzer.client.state, ls.State.Running);

			await vs.commands.executeCommand("dart.restartAnalysisServer");
			await waitForResult(() => !!privateApi.analyzer && privateApi.analyzer !== busyAnalyzer);
			await privateApi.analyzer.onReady;

			assert.equal(busyAnalyzer.isDisposed, true);
			assert.equal(busyAnalyzer.client.state, ls.State.Stopped);
			assert.equal(privateApi.analyzer.client.state, ls.State.Running);
			assert.ok(showErrorMessage.notCalled, `Expected no error message, but got: ${JSON.stringify(showErrorMessage.args)}`);
		});

		it("reloading the extension when the server connection closes during initialize does not cause unhandled rejections or duplicate command errors", async () => {
			const unhandled: unknown[] = [];
			const onUnhandled = (reason: unknown) => unhandled.push(reason);
			process.on("unhandledRejection", onUnhandled);
			defer("Remove unhandledRejection listener", () => process.off("unhandledRejection", onUnhandled));

			sb.stub(vs.window, "showErrorMessage").resolves(undefined);

			const spawnServerStub = sb.stub(Object.getPrototypeOf(privateApi.analyzer) as Analyzer, "spawnServer").callThrough();
			spawnServerStub.onFirstCall().callsFake(() => {
				const serverIn = new PassThrough();
				const serverOut = new PassThrough();
				serverIn.on("data", () => {
					// Simulate server crashing or being killed before responding to initialize (#5826).
					serverOut.end();
					serverIn.end();
				});
				return Promise.resolve({ reader: serverOut, writer: serverIn });
			});
			defer("Recover analyzer if reload test failed", async () => {
				spawnServerStub.restore();
				if (privateApi.analyzer.client.state !== ls.State.Running) {
					await vs.commands.executeCommand("_dart.reloadExtension", ExtensionRestartReason.Test);
					await privateApi.analyzer.onReady;
				}
			});

			await vs.commands.executeCommand("_dart.reloadExtension", ExtensionRestartReason.Test);
			const failedAnalyzer = privateApi.analyzer;
			await waitForResult(() => failedAnalyzer.client.state === ls.State.StartFailed);
			await new Promise((resolve) => setImmediate(resolve));

			// Reload again onto the real server and verify it starts cleanly without duplicate command errors.
			await vs.commands.executeCommand("_dart.reloadExtension", ExtensionRestartReason.Test);
			await privateApi.analyzer.onReady;
			assert.equal(privateApi.analyzer.client.state, ls.State.Running);
			assert.deepEqual(unhandled, []);
		});

		it("spawnServer attaches error handlers to process and stdio streams so EPIPE does not throw", async () => {
			const spawn = ChildProcessSpawnStub.dartLanguageServer();
			const infoSpy = sb.spy(privateApi.logger, "info");
			const errorSpy = sb.spy(privateApi.logger, "error");

			await privateApi.analyzer.spawnServer(privateApi.logger, privateApi.workspaceContext.sdks);
			assert.equal(spawn.processes.length, 1);
			const proc = spawn.processes[0];

			assert.doesNotThrow(() => {
				proc.stdin.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
				proc.stdout.emit("error", Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }));
				proc.stderr.emit("error", Object.assign(new Error("stream destroyed"), { code: "ERR_STREAM_DESTROYED" }));
				proc.emit("error", new Error("spawn error"));
			});

			assert.ok(infoSpy.calledWithMatch("Analysis server stdin errored: Error: write EPIPE"));
			assert.ok(infoSpy.calledWithMatch("Analysis server stdout errored: Error: read ECONNRESET"));
			assert.ok(infoSpy.calledWithMatch("Analysis server stderr errored: Error: stream destroyed"));
			assert.ok(errorSpy.calledWithMatch("Analysis server errored: Error: spawn error"));

			await new Promise((resolve) => proc.once("close", resolve));
		});
	});
});

