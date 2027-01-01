import { strict as assert } from "assert";
import * as path from "path";
import * as vs from "vscode";
import { Outline } from "../../../shared/analysis/lsp/custom_protocol";
import { disposeAll } from "../../../shared/utils";
import { fsPath } from "../../../shared/utils/fs";
import { activate, addLaunchConfigsForTest, defer, extApi, getCodeLens, getExpectedOutline, getPackages, helloWorldFolder, helloWorldMainFile, helloWorldTestFolder, helloWorldTestMainFile, openFile, positionOf, privateApi, sb, waitForResult } from "../../helpers";

describe("main_code_lens", () => {
	before("get packages", () => getPackages());
	beforeEach("activate", () => activate());

	it("includes run/debug actions for main function", async function () {
		const editor = await openFile(helloWorldMainFile);
		await waitForResult(() => !!privateApi.fileTracker.getOutlineFor(helloWorldMainFile));

		const fileCodeLens = await getCodeLens(editor.document);
		const targetPos = positionOf(`main^() async {`);

		const codeLensForTarget = fileCodeLens.filter((cl) => cl.range.start.line === targetPos.line);
		assert.equal(codeLensForTarget.length, 2);

		// If there's no command, skip the test. This happens very infrequently and appears to be a VS Code
		// race condition. Rather than failing our test runs, skip.
		// TODO: Remove this if https://github.com/microsoft/vscode/issues/79805 gets a reliable fix.
		if (!codeLensForTarget[0].command)
			this.skip();

		const runAction = codeLensForTarget.find((cl) => cl.command!.title === "Run")!;
		assert.equal(runAction.command!.command, "dart.startWithoutDebugging");
		const runArg = runAction.command!.arguments![0] as { resource: vs.Uri };
		assert.equal(fsPath(runArg.resource), fsPath(helloWorldMainFile));

		const debugAction = codeLensForTarget.find((cl) => cl.command!.title === "Debug");
		assert.equal(debugAction!.command!.command, "dart.startDebugging");
		const debugArg = debugAction!.command!.arguments![0] as { resource: vs.Uri };
		assert.equal(fsPath(debugArg.resource), fsPath(helloWorldMainFile));
	});

	it("uses default templates for run/debug actions for main function", async function () {
		const editor = await openFile(helloWorldMainFile);
		await waitForResult(() => !!privateApi.fileTracker.getOutlineFor(helloWorldMainFile));

		const fileCodeLens = await getCodeLens(editor.document);
		const targetPos = positionOf(`main^() async {`);

		const codeLensForTarget = fileCodeLens.filter((cl) => cl.range.start.line === targetPos.line);
		assert.equal(codeLensForTarget.length, 2);

		// If there's no command, skip the test. This happens very infrequently and appears to be a VS Code
		// race condition. Rather than failing our test runs, skip.
		// TODO: Remove this if https://github.com/microsoft/vscode/issues/79805 gets a reliable fix.
		if (!codeLensForTarget[0].command)
			this.skip();

		const runAction = codeLensForTarget.find((cl) => cl.command!.title === "Run")!;
		const runArg = runAction.command!.arguments![0] as { launchTemplate: { env: Record<string, string> } };
		assert.equal(runArg.launchTemplate.env.LAUNCH_ENV_VAR, "default");

		const debugAction = codeLensForTarget.find((cl) => cl.command!.title === "Debug")!;
		const debugArg = debugAction.command!.arguments![0] as { launchTemplate: { env: Record<string, string> } };
		assert.equal(debugArg.launchTemplate.env.LAUNCH_ENV_VAR, "noDebugExplicitlyFalse");
	});

	for (const debugType of [
		{ type: "run", name: "Run" },
		{ type: "debug", name: "Debug" },
	]) {
		for (const testConfig of [
			{ type: "file", fileUri: helloWorldMainFile, lensLocation: "main^() async {" },
			{ type: "test-file", fileUri: helloWorldTestMainFile, lensLocation: "main^() {" },
		]) {
			it(`includes custom templated ${debugType.type} actions from launch templates for ${testConfig.type}`, async function () {
				await addLaunchConfigsForTest(
					vs.workspace.workspaceFolders![0].uri,
					[
						{
							codeLens: {
								for: [`${debugType.type}-${testConfig.type}`],
								title: `${debugType.name} (terminal)`,
							},
							console: "terminal",
							name: "Run in Terminal",
							request: "launch",
							type: "dart",
						},
					],
				);

				const editor = await openFile(testConfig.fileUri);
				await waitForResult(() => !!privateApi.fileTracker.getOutlineFor(testConfig.fileUri));

				const fileCodeLens = await getCodeLens(editor.document);
				const targetPos = positionOf(testConfig.lensLocation);

				const codeLensForTarget = fileCodeLens.filter((cl) => cl.range.start.line === targetPos.line);
				assert.equal(codeLensForTarget.length, 3);

				// If there's no command, skip the test. This happens very infrequently and appears to be a VS Code
				// race condition. Rather than failing our test runs, skip.
				// TODO: Remove this if https://github.com/microsoft/vscode/issues/79805 gets a reliable fix.
				if (!codeLensForTarget[0].command)
					this.skip();

				const action = codeLensForTarget.find((cl) => cl.command!.title === `${debugType.name} (terminal)`)!;
				assert.equal(action.command!.command, debugType.type === "debug" ? "dart.startDebugging" : "dart.startWithoutDebugging");
				const arg = action.command!.arguments![0] as { resource: vs.Uri; launchTemplate: { console: string } };
				assert.equal(fsPath(arg.resource), fsPath(testConfig.fileUri));
				assert.equal(arg.launchTemplate.console, "terminal");
			});

			it(`replaces default ${debugType.type} action with custom templated actions from launch templates for ${testConfig.type}`, async function () {
				await addLaunchConfigsForTest(
					vs.workspace.workspaceFolders![0].uri,
					[
						{
							codeLens: {
								for: [`${debugType.type}-${testConfig.type}`],
								title: "${debugType}",
							},
							console: "terminal",
							name: "test_config",
							request: "launch",
							type: "dart",
						},
					],
				);

				const editor = await openFile(testConfig.fileUri);
				await waitForResult(() => !!privateApi.fileTracker.getOutlineFor(testConfig.fileUri));

				const fileCodeLens = await getCodeLens(editor.document);
				const targetPos = positionOf(testConfig.lensLocation);

				const codeLensForTarget = fileCodeLens.filter((cl) => cl.range.start.line === targetPos.line);
				assert.equal(codeLensForTarget.length, 2);

				// If there's no command, skip the test. This happens very infrequently and appears to be a VS Code
				// race condition. Rather than failing our test runs, skip.
				// TODO: Remove this if https://github.com/microsoft/vscode/issues/79805 gets a reliable fix.
				if (!codeLensForTarget[0].command)
					this.skip();

				const action = codeLensForTarget.find((cl) => cl.command!.title === `${debugType.name}`)!;
				assert.equal(action.command!.command, debugType.type === "debug" ? "dart.startDebugging" : "dart.startWithoutDebugging");
				const arg = action.command!.arguments![0] as { resource: vs.Uri; launchTemplate: { console: string } };
				assert.equal(fsPath(arg.resource), fsPath(testConfig.fileUri));
				assert.equal(arg.launchTemplate.console, "terminal");
			});
		}
	}

	for (const testConfig of [
		{ fileUri: helloWorldMainFile, lensLocation: "main^() async {", expectMatch: false },
		{ fileUri: helloWorldTestMainFile, lensLocation: "main^() {", expectMatch: true },
	]) {
		for (const pathThatMatchesTestButNotLib of [
			// All of these are valid entries in "codeLens.path" that should match the main test file ("test/basic_test.dart") but not
			// the main lib file ("bin/main.dart").
			"test",
			"**/basic_test.dart",
			"**/*_test.dart",
			"**/**_test.dart",
			"**/**_test.*",
		]) {
			it(`with a path of "${pathThatMatchesTestButNotLib}" ${testConfig.expectMatch ? "matches" : "does not match"} "${vs.workspace.asRelativePath(testConfig.fileUri)}"`, async () => {
				await addLaunchConfigsForTest(
					vs.workspace.workspaceFolders![0].uri,
					[
						{
							codeLens: {
								for: ["run-file", "run-test-file"],
								path: pathThatMatchesTestButNotLib,
								title: "Run (terminal)",
							},
							console: "terminal",
							name: "Run in Terminal",
							request: "launch",
							type: "dart",
						},
					],
				);

				const editor = await openFile(testConfig.fileUri);
				await waitForResult(() => !!privateApi.fileTracker.getOutlineFor(testConfig.fileUri));

				const fileCodeLens = await getCodeLens(editor.document);
				const targetPos = positionOf(testConfig.lensLocation);

				const codeLensForTarget = fileCodeLens.filter((cl) => cl.range.start.line === targetPos.line);
				const codeLensNames = codeLensForTarget.map((cl) => cl.command!.title);
				const expected = testConfig.expectMatch
					? ["Run", "Debug", "Run (terminal)"]
					: ["Run", "Debug"];
				assert.deepStrictEqual(codeLensNames, expected);
			});
		}
	}

	describe("suppression via API", () => {
		it("suppresses main code lenses for a project folder", async () => {
			const disposable = extApi.features.codeLens.suppress([helloWorldFolder], { main: true });

			try {
				const editor = await openFile(helloWorldMainFile);
				await waitForResult(() => !!privateApi.fileTracker.getOutlineFor(helloWorldMainFile));

				const fileCodeLens = await getCodeLens(editor.document);
				const targetPos = positionOf("main^() async {");

				const codeLensForTarget = fileCodeLens.filter((cl) => cl.range.start.line === targetPos.line);
				assert.equal(codeLensForTarget.length, 0);
			} finally {
				disposable.dispose();
			}
		});

		it("suppresses main code lenses but allows override for test folder", async () => {
			const disposables = [
				extApi.features.codeLens.suppress([helloWorldFolder], { main: true }),
				extApi.features.codeLens.suppress([helloWorldTestFolder], { main: false }),
			];

			try {
				// Test that main file is suppressed
				const mainEditor = await openFile(helloWorldMainFile);
				await waitForResult(() => !!privateApi.fileTracker.getOutlineFor(helloWorldMainFile));

				const mainCodeLens = await getCodeLens(mainEditor.document);
				const targetPos = positionOf("main^() async {");
				const mainLenses = mainCodeLens.filter((cl) => cl.range.start.line === targetPos.line);
				assert.equal(mainLenses.length, 0);

				// Test that test file is NOT suppressed.
				const testEditor = await openFile(helloWorldTestMainFile);
				await waitForResult(() => !!privateApi.fileTracker.getOutlineFor(helloWorldTestMainFile));

				const testCodeLens = await getCodeLens(testEditor.document);
				const testPos = positionOf("main^() {");
				const testLenses = testCodeLens.filter((cl) => cl.range.start.line === testPos.line);
				assert.equal(testLenses.length, 2);
			} finally {
				disposeAll(disposables);
			}
		});

		it("allows stacking multiple suppressions with latest match winning", async () => {
			const disposables = [
				extApi.features.codeLens.suppress([helloWorldFolder], { main: true }),
				extApi.features.codeLens.suppress([helloWorldFolder], { main: false }),
			];

			try {
				const editor = await openFile(helloWorldMainFile);
				await waitForResult(() => !!privateApi.fileTracker.getOutlineFor(helloWorldMainFile));

				const fileCodeLens = await getCodeLens(editor.document);
				const targetPos = positionOf("main^() async {");

				const codeLensForTarget = fileCodeLens.filter((cl) => cl.range.start.line === targetPos.line);
				assert.equal(codeLensForTarget.length, 2);
			} finally {
				disposeAll(disposables);
			}
		});

		it("removes suppression when disposed", async () => {
			const disposable = extApi.features.codeLens.suppress([helloWorldFolder], { main: true });
			defer("dispose suppression", () => disposable.dispose());

			// First verify suppression works
			let editor = await openFile(helloWorldMainFile);
			await waitForResult(() => !!privateApi.fileTracker.getOutlineFor(helloWorldMainFile));
			let fileCodeLens = await getCodeLens(editor.document);
			let targetPos = positionOf("main^() async {");
			let codeLensForTarget = fileCodeLens.filter((cl) => cl.range.start.line === targetPos.line);
			assert.equal(codeLensForTarget.length, 0);

			// Dispose and verify it's restored
			disposable.dispose();

			editor = await openFile(helloWorldMainFile);
			await waitForResult(() => !!privateApi.fileTracker.getOutlineFor(helloWorldMainFile));
			fileCodeLens = await getCodeLens(editor.document);
			targetPos = positionOf("main^() async {");
			codeLensForTarget = fileCodeLens.filter((cl) => cl.range.start.line === targetPos.line);
			assert.equal(codeLensForTarget.length, 2);
		});

		it("does not suppress when main option is undefined", async () => {
			const disposable = extApi.features.codeLens.suppress([helloWorldFolder], { test: true });

			try {
				const editor = await openFile(helloWorldMainFile);
				await waitForResult(() => !!privateApi.fileTracker.getOutlineFor(helloWorldMainFile));

				const fileCodeLens = await getCodeLens(editor.document);
				const targetPos = positionOf("main^() async {");

				const codeLensForTarget = fileCodeLens.filter((cl) => cl.range.start.line === targetPos.line);
				assert.equal(codeLensForTarget.length, 2);
			} finally {
				disposable.dispose();
			}
		});

		it("preserves earlier suppression when a later matching rule has an undefined option", async () => {
			const disposables = [
				extApi.features.codeLens.suppress([helloWorldFolder], { main: true }),
				extApi.features.codeLens.suppress([helloWorldFolder], { main: undefined, test: true }),
			];
			defer("dispose suppressions", () => disposeAll(disposables));

			const editor = await openFile(helloWorldMainFile);
			await waitForResult(() => !!privateApi.fileTracker.getOutlineFor(helloWorldMainFile));

			const fileCodeLens = await getCodeLens(editor.document);
			const targetPos = positionOf("main^() async {");

			const codeLensForTarget = fileCodeLens.filter((cl) => cl.range.start.line === targetPos.line);
			assert.equal(codeLensForTarget.length, 0);
		});
	});

	it("logs staleness when outline end position is past EOF", async () => {
		const editor = await openFile(helloWorldMainFile);
		const freshOutline = await getExpectedOutline(editor.document);
		const expectedEnd = editor.document.positionAt(editor.document.getText().length);
		const filename = path.basename(fsPath(helloWorldMainFile));

		const staleOutline = JSON.parse(JSON.stringify(freshOutline)) as Outline;
		staleOutline.range.end.line = editor.document.lineCount + 2;
		staleOutline.range.end.character = 1;

		const getOutlineStub = sb.stub(privateApi.fileTracker, "getOutlineFor").returns(staleOutline);
		const loggerSpy = sb.spy(privateApi.logger, "info");

		await getCodeLens(editor.document);
		assert.ok(loggerSpy.calledWithMatch(`Outline for ${filename} ends at ${staleOutline.range.end.line}:${staleOutline.range.end.character} but expected ${expectedEnd.line}:${expectedEnd.character}, so main CodeLens may be stale`));

		// Also verify out-of-bounds character offset on the last line is detected.
		staleOutline.range.end.line = expectedEnd.line;
		staleOutline.range.end.character = expectedEnd.character + 5;
		loggerSpy.resetHistory();

		await getCodeLens(editor.document);
		assert.ok(loggerSpy.calledWithMatch(`Outline for ${filename} ends at ${staleOutline.range.end.line}:${staleOutline.range.end.character} but expected ${expectedEnd.line}:${expectedEnd.character}, so main CodeLens may be stale`));

		// Matching outline does not log staleness.
		getOutlineStub.returns(freshOutline);
		loggerSpy.resetHistory();

		await getCodeLens(editor.document);
		assert.equal(loggerSpy.calledWithMatch("so main CodeLens may be stale"), false);
	});
});
