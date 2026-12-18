import { strict as assert } from "assert";
import * as vs from "vscode";
import { Outline } from "../../../shared/analysis/lsp/custom_protocol";
import { disposeAll } from "../../../shared/utils";
import { activate, addLaunchConfigsForTest, defer, extApi, getCodeLens, getExpectedOutline, getPackages, helloWorldExampleSubFolderProjectTestFile, helloWorldFolder, helloWorldTestFolder, helloWorldTestMainFile, openFile, positionOf, privateApi, sb, waitForResult } from "../../helpers";

describe("test_code_lens", () => {
	before("get packages", () => getPackages());
	beforeEach("activate", () => activate());

	it("includes run/debug actions for tests", async function () {
		const editor = await openFile(helloWorldTestMainFile);
		await waitForResult(() => !!privateApi.fileTracker.getOutlineFor(helloWorldTestMainFile));

		const fileCodeLens = await getCodeLens(editor.document);
		const targetPos = positionOf(`test^(".split() splits`);

		const codeLensForTarget = fileCodeLens.filter((cl) => cl.range.start.line === targetPos.line);
		assert.equal(codeLensForTarget.length, 2);

		// If there's no command, skip the test. This happens very infrequently and appears to be a VS Code
		// race condition. Rather than failing our test runs, skip.
		// TODO: Remove this if https://github.com/microsoft/vscode/issues/79805 gets a reliable fix.
		if (!codeLensForTarget[0].command)
			this.skip();

		const runAction = codeLensForTarget.find((cl) => cl.command!.title === "Run")!;
		assert.equal(runAction.command!.command, "_dart.startWithoutDebuggingTestFromOutline");
		const runTest = runAction.command!.arguments![0] as { fullName: string; isGroup: boolean };
		assert.equal(runTest.fullName, "String .split() splits the string on the delimiter");
		assert.equal(runTest.isGroup, false);

		const debugAction = codeLensForTarget.find((cl) => cl.command!.title === "Debug");
		assert.equal(debugAction!.command!.command, "_dart.startDebuggingTestFromOutline");
		const debugTest = debugAction!.command!.arguments![0] as { fullName: string; isGroup: boolean };
		assert.equal(debugTest.fullName, "String .split() splits the string on the delimiter");
		assert.equal(debugTest.isGroup, false);
	});

	it("includes run/debug actions for groups", async () => {
		const editor = await openFile(helloWorldTestMainFile);
		await waitForResult(() => !!privateApi.fileTracker.getOutlineFor(helloWorldTestMainFile));

		const fileCodeLens = await getCodeLens(editor.document);
		const groupPos = positionOf("group^(");

		const codeLensForGroup = fileCodeLens.filter((cl) => cl.range.start.line === groupPos.line);
		assert.equal(codeLensForGroup.length, 2);

		const runAction = codeLensForGroup.find((cl) => cl.command!.title === "Run");
		assert.equal(runAction!.command!.command, "_dart.startWithoutDebuggingTestFromOutline");
		const runGroup = runAction!.command!.arguments![0] as { fullName: string; isGroup: boolean };
		assert.equal(runGroup.fullName, "String");
		assert.equal(runGroup.isGroup, true);

		const debugAction = codeLensForGroup.find((cl) => cl.command!.title === "Debug");
		assert.equal(debugAction!.command!.command, "_dart.startDebuggingTestFromOutline");
		const debugGroup = debugAction!.command!.arguments![0] as { fullName: string; isGroup: boolean };
		assert.equal(debugGroup.fullName, "String");
		assert.equal(debugGroup.isGroup, true);
	});

	for (const debugType of [
		{ type: "run", name: "Run" },
		{ type: "debug", name: "Debug" },
	]) {
		const launchConfigs = [
			{
				codeLens: {
					for: [`${debugType.type}-test`],
					title: `${debugType.name} (browser)`,
				},
				env: { MY_VAR: "FOO" },
				name: "Run in Browser",
				request: "launch",
				type: "dart",
			},
		];
		it(`includes custom ${debugType.type} actions from launch templates for tests`, async function () {
			await addLaunchConfigsForTest(vs.workspace.workspaceFolders![0].uri, launchConfigs);

			const editor = await openFile(helloWorldTestMainFile);
			await waitForResult(() => !!privateApi.fileTracker.getOutlineFor(helloWorldTestMainFile));

			const fileCodeLens = await getCodeLens(editor.document);
			const targetPos = positionOf(`test^(".split() splits`);

			const codeLensForTarget = fileCodeLens.filter((cl) => cl.range.start.line === targetPos.line);
			assert.equal(codeLensForTarget.length, 3, `Didn't get 3 launch configs, got: ${JSON.stringify(codeLensForTarget, undefined, 4)}`);

			// If there's no command, skip the test. This happens very infrequently and appears to be a VS Code
			// race condition. Rather than failing our test runs, skip.
			// TODO: Remove this if https://github.com/microsoft/vscode/issues/79805 gets a reliable fix.
			if (!codeLensForTarget[0].command)
				this.skip();

			const action = codeLensForTarget.find((cl) => cl.command!.title === `${debugType.name} (browser)`);
			assert.equal(action!.command!.command, debugType.type === "debug" ? "_dart.startDebuggingTestFromOutline" : "_dart.startWithoutDebuggingTestFromOutline");
			const testNode = action!.command!.arguments![0] as { fullName: string; isGroup: boolean };
			const launchTemplate = action!.command!.arguments![1] as { env: Record<string, string> };
			assert.equal(testNode.fullName, "String .split() splits the string on the delimiter");
			assert.equal(testNode.isGroup, false);
			assert.deepStrictEqual(launchTemplate.env, { MY_VAR: "FOO" });
		});

		it(`includes custom ${debugType.type} actions from launch templates for groups`, async function () {
			await addLaunchConfigsForTest(vs.workspace.workspaceFolders![0].uri, launchConfigs);

			const editor = await openFile(helloWorldTestMainFile);
			await waitForResult(() => !!privateApi.fileTracker.getOutlineFor(helloWorldTestMainFile));

			const fileCodeLens = await getCodeLens(editor.document);
			const groupPos = positionOf("group^(");

			const codeLensForGroup = fileCodeLens.filter((cl) => cl.range.start.line === groupPos.line);
			assert.equal(codeLensForGroup.length, 3);

			// If there's no command, skip the test. This happens very infrequently and appears to be a VS Code
			// race condition. Rather than failing our test runs, skip.
			// TODO: Remove this if https://github.com/microsoft/vscode/issues/79805 gets a reliable fix.
			if (!codeLensForGroup[0].command)
				this.skip();

			const action = codeLensForGroup.find((cl) => cl.command!.title === `${debugType.name} (browser)`);
			assert.equal(action!.command!.command, debugType.type === "debug" ? "_dart.startDebuggingTestFromOutline" : "_dart.startWithoutDebuggingTestFromOutline");
			const groupNode = action!.command!.arguments![0] as { fullName: string; isGroup: boolean };
			const launchTemplate = action!.command!.arguments![1] as { env: Record<string, string> };
			assert.equal(groupNode.fullName, "String");
			assert.equal(groupNode.isGroup, true);
			assert.deepStrictEqual(launchTemplate.env, { MY_VAR: "FOO" });
		});
	}

	describe("suppression via API", () => {
		it("suppresses test code lenses for a project folder", async () => {
			const disposable = extApi.features.codeLens.suppress([helloWorldFolder], { test: true });

			try {
				const editor = await openFile(helloWorldTestMainFile);
				await waitForResult(() => !!privateApi.fileTracker.getOutlineFor(helloWorldTestMainFile));

				const fileCodeLens = await getCodeLens(editor.document);
				const targetPos = positionOf(`test^(".split() splits`);

				const codeLensForTarget = fileCodeLens.filter((cl) => cl.range.start.line === targetPos.line);
				assert.equal(codeLensForTarget.length, 0);
			} finally {
				disposable.dispose();
			}
		});

		it("suppresses test code lenses but allows override for specific folders", async () => {
			const disposables = [
				extApi.features.codeLens.suppress([helloWorldFolder], { test: true }),
				extApi.features.codeLens.suppress([helloWorldTestFolder], { test: false }),
			];
			defer("dispose suppressions", () => disposeAll(disposables));

			// Test that a test file in helloWorldFolder outside helloWorldTestFolder IS suppressed.
			const suppressedEditor = await openFile(helloWorldExampleSubFolderProjectTestFile);
			await waitForResult(() => !!privateApi.fileTracker.getOutlineFor(helloWorldExampleSubFolderProjectTestFile));

			const suppressedCodeLens = await getCodeLens(suppressedEditor.document);
			const suppressedTargetPos = positionOf(`test^("printer",`);
			const suppressedLenses = suppressedCodeLens.filter((cl) => cl.range.start.line === suppressedTargetPos.line);
			assert.equal(suppressedLenses.length, 0);

			// Test that test file is NOT suppressed.
			const testEditor = await openFile(helloWorldTestMainFile);
			await waitForResult(() => !!privateApi.fileTracker.getOutlineFor(helloWorldTestMainFile));

			const testCodeLens = await getCodeLens(testEditor.document);
			const targetPos = positionOf(`test^(".split() splits`);
			const testLenses = testCodeLens.filter((cl) => cl.range.start.line === targetPos.line);
			assert.equal(testLenses.length, 2);

			// Sanity-check that the suppressed file actually has test CodeLenses when unsuppressed.
			disposeAll(disposables);
			const unsuppressedEditor = await openFile(helloWorldExampleSubFolderProjectTestFile);
			const unsuppressedCodeLens = await getCodeLens(unsuppressedEditor.document);
			const unsuppressedLenses = unsuppressedCodeLens.filter((cl) => cl.range.start.line === suppressedTargetPos.line);
			assert.equal(unsuppressedLenses.length, 2);
		});

		it("allows stacking multiple suppressions with latest match winning", async () => {
			const disposables = [
				extApi.features.codeLens.suppress([helloWorldFolder], { test: true }),
				extApi.features.codeLens.suppress([helloWorldFolder], { test: false }),
			];

			try {
				const editor = await openFile(helloWorldTestMainFile);
				await waitForResult(() => !!privateApi.fileTracker.getOutlineFor(helloWorldTestMainFile));

				const fileCodeLens = await getCodeLens(editor.document);
				const targetPos = positionOf(`test^(".split() splits`);

				const codeLensForTarget = fileCodeLens.filter((cl) => cl.range.start.line === targetPos.line);
				assert.equal(codeLensForTarget.length, 2);
			} finally {
				disposeAll(disposables);
			}
		});

		it("removes suppression when disposed", async () => {
			const disposable = extApi.features.codeLens.suppress([helloWorldFolder], { test: true });
			defer("dispose suppression", () => disposable.dispose());

			// First verify suppression works
			let editor = await openFile(helloWorldTestMainFile);
			await waitForResult(() => !!privateApi.fileTracker.getOutlineFor(helloWorldTestMainFile));
			let fileCodeLens = await getCodeLens(editor.document);
			let targetPos = positionOf(`test^(".split() splits`);
			let codeLensForTarget = fileCodeLens.filter((cl) => cl.range.start.line === targetPos.line);
			assert.equal(codeLensForTarget.length, 0);

			// Dispose and verify it's restored
			disposable.dispose();

			editor = await openFile(helloWorldTestMainFile);
			await waitForResult(() => !!privateApi.fileTracker.getOutlineFor(helloWorldTestMainFile));
			fileCodeLens = await getCodeLens(editor.document);
			targetPos = positionOf(`test^(".split() splits`);
			codeLensForTarget = fileCodeLens.filter((cl) => cl.range.start.line === targetPos.line);
			assert.equal(codeLensForTarget.length, 2);
		});

		it("does not suppress when test option is undefined", async () => {
			const disposable = extApi.features.codeLens.suppress([helloWorldFolder], { main: true });

			try {
				const editor = await openFile(helloWorldTestMainFile);
				await waitForResult(() => !!privateApi.fileTracker.getOutlineFor(helloWorldTestMainFile));

				const fileCodeLens = await getCodeLens(editor.document);
				const targetPos = positionOf(`test^(".split() splits`);

				const codeLensForTarget = fileCodeLens.filter((cl) => cl.range.start.line === targetPos.line);
				assert.equal(codeLensForTarget.length, 2);
			} finally {
				disposable.dispose();
			}
		});

		it("suppresses both tests and groups when test is suppressed", async () => {
			const disposable = extApi.features.codeLens.suppress([helloWorldFolder], { test: true });

			try {
				const editor = await openFile(helloWorldTestMainFile);
				await waitForResult(() => !!privateApi.fileTracker.getOutlineFor(helloWorldTestMainFile));

				const fileCodeLens = await getCodeLens(editor.document);

				// Check test
				const targetPos = positionOf(`test^(".split() splits`);
				const codeLensForTarget = fileCodeLens.filter((cl) => cl.range.start.line === targetPos.line);
				assert.equal(codeLensForTarget.length, 0);

				// Check group
				const groupPos = positionOf("group^(");
				const codeLensForGroup = fileCodeLens.filter((cl) => cl.range.start.line === groupPos.line);
				assert.equal(codeLensForGroup.length, 0);
			} finally {
				disposable.dispose();
			}
		});
	});

	it("waits for updated outline instead of returning stale out-of-range CodeLenses after EOF deletion", async () => {
		const editor = await openFile(helloWorldTestMainFile);
		const freshOutline = await getExpectedOutline(editor.document);

		const staleOutline = JSON.parse(JSON.stringify(freshOutline)) as Outline;
		const deletedLine = editor.document.lineCount + 1;
		staleOutline.range.end.line = deletedLine + 2;
		staleOutline.range.end.character = 1;
		const mainNode = staleOutline.children?.find((c) => c.element.name === "main");
		assert.ok(mainNode?.children);
		mainNode.children.push({
			children: undefined,
			codeRange: { start: { line: deletedLine, character: 2 }, end: { line: deletedLine + 1, character: 4 } },
			element: {
				kind: "UNIT_TEST_TEST",
				name: "deleted test",
				range: { start: { line: deletedLine, character: 2 }, end: { line: deletedLine, character: 10 } },
			},
			range: { start: { line: deletedLine, character: 2 }, end: { line: deletedLine + 1, character: 4 } },
		});

		const waitSpy = sb.spy(privateApi.fileTracker, "waitForOutlineWithLength");
		let staleReads = 0;
		sb.stub(privateApi.fileTracker, "getOutlineFor").callsFake(() => (!waitSpy.called || ++staleReads <= 2 ? staleOutline : freshOutline));

		const fileCodeLens = await getCodeLens(editor.document);
		assert.ok(staleReads >= 3, `Expected stale outlines to be rejected before returning CodeLenses (staleReads=${staleReads})`);
		assert.ok(fileCodeLens.length > 0);
		assert.ok(fileCodeLens.every((cl) => cl.range.start.line < editor.document.lineCount), "Returned out-of-range CodeLenses past EOF");
	});
});
