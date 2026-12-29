import { strict as assert } from "assert";
import * as vs from "vscode";
import { isWin } from "../../../shared/constants";
import { fsPath } from "../../../shared/utils/fs";
import { InteractiveRefactors, SupportedParameterKind } from "../../../shared/vscode/interactive_refactors";
import { activate, defer, emptyFile, helloWorldMainFile, privateApi, sb } from "../../helpers";

describe("interactive refactors", () => {

	const testRefactorCommandName = "myRefactorCommand";

	beforeEach("activate", () => activate());

	it("does not rewrite unrelated code actions", () => {
		const refactors = privateApi.interactiveRefactors!;

		const codeActionWithCommand = new vs.CodeAction("e");
		codeActionWithCommand.command = {
			// Deliberately looks like a new refactor, but is missing "data".
			arguments: [{
				arguments: ["aaa"],
			}],
			command: "eee",
			title: "ee",
		};
		const codeActions: Array<vs.Command | vs.CodeAction> = [
			{ title: "a", command: "aa" },
			{ title: "b", command: "bb", arguments: ["bbb"] },
			new vs.CodeAction("d"),
			new vs.CodeAction("d", vs.CodeActionKind.Refactor),
			codeActionWithCommand,
		];
		const originalJson = JSON.stringify(codeActions);
		refactors.rewriteCommands(codeActions);
		const newJson = JSON.stringify(codeActions);
		assert.equal(newJson, originalJson);
	});

	/** Rewrites and executes `codeAction` and returns arguments passed to the test refactor command. */
	async function executeRefactor(refactors: InteractiveRefactors, codeAction: vs.CodeAction): Promise<{ arguments: unknown[] }> {
		let capturedArgs: { arguments: unknown[] } | undefined;
		refactors.rewriteCommands([codeAction]);
		const commandSub = vs.commands.registerCommand(testRefactorCommandName, (args: { arguments: unknown[] }) => { capturedArgs = args; });
		defer("Dispose test refactor command", () => commandSub.dispose());
		// eslint-disable-next-line @typescript-eslint/no-unsafe-argument
		await vs.commands.executeCommand(codeAction.command!.command, ...codeAction.command!.arguments!);
		return capturedArgs!;
	}


	/** Creates a test refactor with a single parameter with the supplied kind/defaultValue. */
	function createTestRefactor(kind: string, defaultValue: unknown, additionalArgs: Record<string, unknown> = {}) {
		const refactorTitle = "My Interactive Refactor";
		const refactorArgs = {
			arguments: [defaultValue],
			...additionalArgs,
		};
		const refactorParams = [
			{
				defaultValue,
				kind,
				parameterLabel: "My Parameter",
			},
		];

		const codeAction: vs.CodeAction & { data?: unknown } = new vs.CodeAction(refactorTitle, vs.CodeActionKind.RefactorInline);
		codeAction.command = {
			arguments: [refactorArgs],
			command: testRefactorCommandName,
			title: codeAction.title,
		};
		codeAction.data = {
			parameters: refactorParams,
		};
		return codeAction;
	}

	it("rewrites interactive refactor code actions", () => {
		const refactors = privateApi.interactiveRefactors!;
		const kind = "unknown_kind";
		const defaultValue = "aaa";

		const codeAction = createTestRefactor(kind, defaultValue, { myRefactorCustomArg: 1 });
		refactors.rewriteCommands([codeAction]);

		const rewrittenCommandName = codeAction.command!.command;
		const rewrittenArgments = codeAction.command!.arguments!;
		const rewrittenParams = rewrittenArgments[1] as Array<{ kind: string; defaultValue: unknown }>;
		const rewrittenArgsObj = rewrittenArgments[2] as { arguments: unknown[] };

		assert.equal(rewrittenCommandName, InteractiveRefactors.commandName);
		assert.equal(rewrittenArgments[0], testRefactorCommandName);
		assert.equal(rewrittenParams[0].kind, kind);
		assert.equal(rewrittenParams[0].defaultValue, defaultValue);
		assert.deepStrictEqual(rewrittenArgsObj.arguments, [defaultValue]);
	});

	it("runs using original values for unknown kinds", async () => {
		const refactors = privateApi.interactiveRefactors!;
		const kind = "unknown_kind";
		const defaultValue = "aaa";

		const codeAction = createTestRefactor(kind, defaultValue);
		const capturedArgs = await executeRefactor(refactors, codeAction);

		assert.equal(capturedArgs.arguments[0], defaultValue);
	});

	it("handles 'saveUri' parameters", async () => {
		const refactors = privateApi.interactiveRefactors!;
		const kind = SupportedParameterKind.saveUri;

		// Use emptyFile as the default.
		const defaultValue = emptyFile;

		// Provide mainFile to the prompt.
		const showSaveDialog = sb.stub(vs.window, "showSaveDialog");
		showSaveDialog.resolves(helloWorldMainFile);

		const codeAction = createTestRefactor(kind, defaultValue);
		const capturedArgs = await executeRefactor(refactors, codeAction);

		// Expect the captured args to contain the value we returned from showSaveDialog.
		assert.equal(fsPath(vs.Uri.parse(capturedArgs.arguments[0] as string)), fsPath(helloWorldMainFile));
	});

	it("normalizes casing for 'saveUri' parameter responses", async function () {
		if (!isWin)
			this.skip();

		const refactors = privateApi.interactiveRefactors!;
		const kind = SupportedParameterKind.saveUri;

		// Use emptyFile as the default.
		const defaultValue = emptyFile;

		// Provide mainFile to the prompt.
		const showSaveDialog = sb.stub(vs.window, "showSaveDialog");
		showSaveDialog.resolves(vs.Uri.file("c:\\foo\\bar"));

		const codeAction = createTestRefactor(kind, defaultValue);
		const capturedArgs = await executeRefactor(refactors, codeAction);

		// Expect the captured args to contain the normalized (uppercase drive letter) value we returned from showSaveDialog.
		assert.equal(capturedArgs.arguments[0], "file:///C%3A/foo/bar");
	});
});

