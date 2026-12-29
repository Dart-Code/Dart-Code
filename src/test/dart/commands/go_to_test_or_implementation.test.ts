import { strict as assert } from "assert";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as sinon from "sinon";
import * as vs from "vscode";
import { noAction } from "../../../shared/constants";
import { createFolderForFile, fsPath } from "../../../shared/utils/fs";
import { createTestFileAction, defaultTestFileContents } from "../../../shared/utils/test";
import { activate, createTempTestFile, currentDoc, currentEditor, defer, emptyFile, helloWorldFolder, helloWorldGoToLibFile, helloWorldGoToLibSrcFile, helloWorldGoToTestFile, helloWorldGoToTestSrcFile, helloWorldMainFile, helloWorldMainLibFile, helloWorldTestMainFile, helloWorldTestTreeFile, openFile, privateApi, sb, setConfigForTest, tryDelete, waitForResult } from "../../helpers";

for (const commandName of ["dart.goToTestOrImplementationFile", "dart.findTestOrImplementationFile"] as const) {
	describe(commandName, () => {

		beforeEach("activate", () => activate());
		after("clean up", () => setupTestFiles());

		it("can jump from lib/ implementation file to test/ file", async () => {
			setupTestFiles({
				libFile: true,
				libSrcFile: true,
				testFile: true,
				testSrcFile: true,
			});
			await openFile(helloWorldGoToLibFile);

			// Allow some time to check, because of async stuff.
			await waitForResult(() => privateApi.isInTestFileThatHasImplementation === false && privateApi.isInImplementationFileThatCanHaveTest === true);

			await vs.commands.executeCommand(commandName);

			assert.equal(currentDoc().uri.toString(), helloWorldGoToTestFile.toString());
		});

		it("can jump from lib/src/ implementation file to test/src/ file", async () => {
			setupTestFiles({
				libFile: true,
				libSrcFile: true,
				testFile: true,
				testSrcFile: true,
			});
			await openFile(helloWorldGoToLibSrcFile);

			// Allow some time to check, because of async stuff.
			await waitForResult(() => privateApi.isInTestFileThatHasImplementation === false && privateApi.isInImplementationFileThatCanHaveTest === true);

			await vs.commands.executeCommand(commandName);

			assert.equal(currentDoc().uri.toString(), helloWorldGoToTestSrcFile.toString());
		});

		it("can jump from lib/src/ implementation file to test/ test file", async () => {
			setupTestFiles({
				libFile: true,
				libSrcFile: true,
				testFile: true,
				testSrcFile: false,
			});

			await openFile(helloWorldGoToLibSrcFile);

			// Allow some time to check, because of async stuff.
			await waitForResult(() => privateApi.isInTestFileThatHasImplementation === false && privateApi.isInImplementationFileThatCanHaveTest === true);

			await vs.commands.executeCommand(commandName);

			assert.equal(currentDoc().uri.toString(), helloWorldGoToTestFile.toString());
		});

		it("can jump from test/ file to lib/ implementation file", async () => {
			setupTestFiles({
				libFile: true,
				libSrcFile: true,
				testFile: true,
				testSrcFile: true,
			});
			await openFile(helloWorldGoToTestFile);

			// Allow some time to check, because of async stuff.
			await waitForResult(() => privateApi.isInTestFileThatHasImplementation === true && privateApi.isInImplementationFileThatCanHaveTest === false);

			await vs.commands.executeCommand(commandName);

			assert.equal(currentDoc().uri.toString(), helloWorldGoToLibFile.toString());
		});

		it("can jump from test/ file to lib/src/ implementation file", async () => {
			setupTestFiles({
				libFile: false,
				libSrcFile: true,
				testFile: true,
				testSrcFile: true,
			});
			await openFile(helloWorldGoToTestFile);

			// Allow some time to check, because of async stuff.
			await waitForResult(() => privateApi.isInTestFileThatHasImplementation === true && privateApi.isInImplementationFileThatCanHaveTest === false);

			await vs.commands.executeCommand(commandName);

			assert.equal(currentDoc().uri.toString(), helloWorldGoToLibSrcFile.toString());
		});

		it("can jump from test/src file to lib/src implementation file", async () => {
			setupTestFiles({
				libFile: true,
				libSrcFile: true,
				testFile: true,
				testSrcFile: true,
			});
			await openFile(helloWorldGoToTestSrcFile);

			// Allow some time to check, because of async stuff.
			await waitForResult(() => privateApi.isInTestFileThatHasImplementation === true && privateApi.isInImplementationFileThatCanHaveTest === false);

			await vs.commands.executeCommand(commandName);

			assert.equal(currentDoc().uri.toString(), helloWorldGoToLibSrcFile.toString());
		});

		it("treats _test.dart files in lib/ as implementations when allowTestsOutsideTestFolder is disabled", async () => {
			await setConfigForTest("dart", "allowTestsOutsideTestFolder", false);

			const projectRoot = fsPath(helloWorldFolder);
			const implFile = vs.Uri.file(path.join(projectRoot, "lib", "src", "normality_test.dart"));
			const testFile = vs.Uri.file(path.join(projectRoot, "test", "src", "normality_test_test.dart"));
			const unrelatedImplFile = vs.Uri.file(path.join(projectRoot, "lib", "src", "normality.dart"));
			createTempTestFile(fsPath(implFile));
			createTempTestFile(fsPath(testFile));

			// Without an unrelated lib/src/normality.dart file.
			await openFile(implFile);
			await waitForResult(() => privateApi.isInTestFileThatHasImplementation === false && privateApi.isInImplementationFileThatCanHaveTest === true);
			await vs.commands.executeCommand(commandName);
			assert.equal(currentDoc().uri.toString(), testFile.toString());

			// Even when an unrelated lib/src/normality.dart exists, direction still treats lib/src/normality_test.dart as implementation.
			createTempTestFile(fsPath(unrelatedImplFile));
			await openFile(implFile);
			await waitForResult(() => privateApi.isInTestFileThatHasImplementation === false && privateApi.isInImplementationFileThatCanHaveTest === true);
			await vs.commands.executeCommand(commandName);
			assert.equal(currentDoc().uri.toString(), testFile.toString());
		});

		it("can jump between colocated lib/ implementation and test files when allowTestsOutsideTestFolder is enabled", async () => {
			await setConfigForTest("dart", "allowTestsOutsideTestFolder", true);

			const colocatedDir = path.join(fsPath(helloWorldFolder), "lib", "goto_colocated");
			const implFile = vs.Uri.file(path.join(colocatedDir, "foo.dart"));
			const testFile = vs.Uri.file(path.join(colocatedDir, "foo_test.dart"));
			defer("Delete colocated goto folder", () => tryDelete(colocatedDir));
			createTempTestFile(fsPath(implFile));
			createTempTestFile(fsPath(testFile));

			await openFile(implFile);
			await waitForResult(() => privateApi.isInTestFileThatHasImplementation === false && privateApi.isInImplementationFileThatCanHaveTest === true);
			await vs.commands.executeCommand(commandName);
			assert.equal(currentDoc().uri.toString(), testFile.toString());

			await waitForResult(() => privateApi.isInTestFileThatHasImplementation === true && privateApi.isInImplementationFileThatCanHaveTest === false);
			await vs.commands.executeCommand(commandName);
			assert.equal(currentDoc().uri.toString(), implFile.toString());
		});

		it("can jump between nested sibling lib/ and test/ directories without a nested pubspec", async () => {
			const toolsDir = path.join(fsPath(helloWorldFolder), "tools");
			const nestedImplFile = vs.Uri.file(path.join(toolsDir, "lib", "widget.dart"));
			const nestedTestFile = vs.Uri.file(path.join(toolsDir, "test", "widget_test.dart"));
			const nestedSrcImplFile = vs.Uri.file(path.join(toolsDir, "lib", "src", "nested_widget.dart"));
			const nestedSrcCollapsedTestFile = vs.Uri.file(path.join(toolsDir, "test", "nested_widget_test.dart"));
			defer("Delete tools folder", () => tryDelete(toolsDir));
			createTempTestFile(fsPath(nestedImplFile));
			createTempTestFile(fsPath(nestedTestFile));
			createTempTestFile(fsPath(nestedSrcImplFile));
			createTempTestFile(fsPath(nestedSrcCollapsedTestFile));

			await openFile(nestedImplFile);
			await waitForResult(() => privateApi.isInTestFileThatHasImplementation === false && privateApi.isInImplementationFileThatCanHaveTest === true);
			await vs.commands.executeCommand(commandName);
			assert.equal(currentDoc().uri.toString(), nestedTestFile.toString());

			await waitForResult(() => privateApi.isInTestFileThatHasImplementation === true && privateApi.isInImplementationFileThatCanHaveTest === false);
			await vs.commands.executeCommand(commandName);
			assert.equal(currentDoc().uri.toString(), nestedImplFile.toString());

			await openFile(nestedSrcImplFile);
			await waitForResult(() => privateApi.isInTestFileThatHasImplementation === false && privateApi.isInImplementationFileThatCanHaveTest === true);
			await vs.commands.executeCommand(commandName);
			assert.equal(currentDoc().uri.toString(), nestedSrcCollapsedTestFile.toString());

			await waitForResult(() => privateApi.isInTestFileThatHasImplementation === true && privateApi.isInImplementationFileThatCanHaveTest === false);
			await vs.commands.executeCommand(commandName);
			assert.equal(currentDoc().uri.toString(), nestedSrcImplFile.toString());
		});


		if (commandName === "dart.goToTestOrImplementationFile") {

			it("command is available when in a file with a test", async () => {
				await openFile(helloWorldMainLibFile);

				// Allow some time to check, because of async stuff.
				await waitForResult(() => privateApi.isInTestFileThatHasImplementation === false && privateApi.isInImplementationFileThatCanHaveTest === true);

				// Also ensure the command exists.
				const command = (await vs.commands.getCommands(true)).filter((id) => id === commandName);
				assert.ok(command);
				assert.ok(command.length);
			});

			it("command is available when in a file with a matching implementation", async () => {
				await openFile(helloWorldTestMainFile);

				// Allow some time to check, because of async stuff.
				await waitForResult(() => privateApi.isInTestFileThatHasImplementation === true && privateApi.isInImplementationFileThatCanHaveTest === false);

				// Also ensure the command exists.
				const command = (await vs.commands.getCommands(true)).filter((id) => id === commandName);
				assert.ok(command);
				assert.ok(command.length);
			});

			it("command is not available for an unmatched test file", async () => {
				await openFile(helloWorldTestTreeFile);

				// Allow some time to check, because of async stuff.
				await waitForResult(() => privateApi.isInTestFileThatHasImplementation === false && privateApi.isInImplementationFileThatCanHaveTest === false);

				// Also ensure the command exists.
				const command = (await vs.commands.getCommands(true)).filter((id) => id === commandName);
				assert.ok(command);
				assert.ok(command.length);
			});

			it("command is available for an unmatched implementation file", async () => {
				await openFile(emptyFile);

				// Allow some time to check, because of async stuff.
				await waitForResult(() => privateApi.isInTestFileThatHasImplementation === false && privateApi.isInImplementationFileThatCanHaveTest === true);

				// Also ensure the command exists.
				const command = (await vs.commands.getCommands(true)).filter((id) => id === commandName);
				assert.ok(command);
				assert.ok(command.length);
			});

			it("can create a test file that doesn't already exist", async () => {
				const implFile = vs.Uri.file(path.join(fsPath(helloWorldFolder), "lib", "unmatched.dart"));
				const testFile = vs.Uri.file(path.join(fsPath(helloWorldFolder), "test", "unmatched_test.dart"));
				const testFilePath = fsPath(testFile);
				const testFileRelativePath = "test/unmatched_test.dart";
				createTempTestFile(fsPath(implFile));
				tryDelete(testFilePath);
				defer("Delete test file for implementation", () => tryDelete(testFilePath));

				const showInformationMessage = sb.stub(vs.window, "showInformationMessage");
				const createNewTestFilePrompt = showInformationMessage
					.withArgs(`Would you like to create a test file at ${testFileRelativePath}?`, sinon.match.any)
					.resolves(createTestFileAction(testFileRelativePath));

				await openFile(implFile);

				// Allow some time to check, because of async stuff.
				await waitForResult(() => privateApi.isInTestFileThatHasImplementation === false && privateApi.isInImplementationFileThatCanHaveTest === true);

				// Also ensure the file doesn't already exist.
				assert.ok(!fs.existsSync(testFilePath));

				// Run the command as if we clicked it in the context menu.
				await vs.commands.executeCommand("dart.goToTests", implFile);

				// Check we were prompted and created the file.
				assert.ok(createNewTestFilePrompt.calledOnce);
				assert.ok(fs.existsSync(testFilePath));

				// Check the file has the correct contents.
				const actual = fs.readFileSync(testFilePath, "utf8");
				const expected = defaultTestFileContents(false, "unmatched");
				assert.equal(actual, expected.contents);

				// Check the file is open and has the correct selection.
				const e = currentEditor();
				assert.equal(e.document.uri.toString(), testFile.toString());
				assert.equal(e.document.offsetAt(e.selection.start), expected.selectionOffset);
				assert.equal(e.document.offsetAt(e.selection.end) - e.document.offsetAt(e.selection.start), expected.selectionLength);
			});

			it("does not create a test file when declining the creation prompt", async () => {
				const implFile = vs.Uri.file(path.join(fsPath(helloWorldFolder), "lib", "unmatched.dart"));
				const testFile = vs.Uri.file(path.join(fsPath(helloWorldFolder), "test", "unmatched_test.dart"));
				const testFilePath = fsPath(testFile);
				const testFileRelativePath = "test/unmatched_test.dart";
				createTempTestFile(fsPath(implFile));
				tryDelete(testFilePath);
				defer("Delete test file for implementation", () => tryDelete(testFilePath));

				const showInformationMessage = sb.stub(vs.window, "showInformationMessage");
				const createNewTestFilePrompt = showInformationMessage
					.withArgs(`Would you like to create a test file at ${testFileRelativePath}?`, sinon.match.any)
					.resolves(noAction);

				await openFile(implFile);
				await waitForResult(() => privateApi.isInTestFileThatHasImplementation === false && privateApi.isInImplementationFileThatCanHaveTest === true);

				await vs.commands.executeCommand("dart.goToTests", implFile);

				assert.ok(createNewTestFilePrompt.calledOnce);
				assert.ok(!fs.existsSync(testFilePath));
				assert.equal(currentDoc().uri.toString(), implFile.toString());
			});

			it("does not prompt to create an implementation file for an unmatched test file", async () => {
				const showInformationMessage = sb.stub(vs.window, "showInformationMessage");

				await openFile(helloWorldTestTreeFile);
				await waitForResult(() => privateApi.isInTestFileThatHasImplementation === false && privateApi.isInImplementationFileThatCanHaveTest === false);

				await vs.commands.executeCommand(commandName);

				assert.ok(showInformationMessage.notCalled);
				assert.equal(currentDoc().uri.toString(), helloWorldTestTreeFile.toString());
			});
		}

		if (commandName === "dart.findTestOrImplementationFile") {
			const implementationFile = vs.Uri.file(path.join(fsPath(helloWorldFolder), "lib", "my_implementation.dart"));
			const implementationFilePath = fsPath(implementationFile);
			const testFile = vs.Uri.file(path.join(fsPath(helloWorldFolder), "test", "my_implementation_test.dart"));
			const testFilePath = fsPath(testFile);

			it("can search for a test file if not found", async () => {
				createTempTestFile(implementationFilePath);
				tryDelete(testFile);
				assert.ok(fs.existsSync(implementationFilePath));
				assert.ok(!fs.existsSync(testFilePath));

				const executeCommand = sb.stub(vs.commands, "executeCommand").callThrough();
				const quickOpenCommand = executeCommand.withArgs("workbench.action.quickOpen").resolves();

				await openFile(implementationFile);
				await vs.commands.executeCommand(commandName);

				// Check we were prompted and created the file.
				assert.ok(quickOpenCommand.calledOnce);
				assert.equal(quickOpenCommand.args[0].length, 2); // First arg is command name.
				assert.equal(quickOpenCommand.args[0][1], "my_implementation_test.dart");
			});

			it("can search for an implementation file if not found", async () => {
				createTempTestFile(testFilePath);
				tryDelete(implementationFile);
				assert.ok(fs.existsSync(testFilePath));
				assert.ok(!fs.existsSync(implementationFilePath));

				const executeCommand = sb.stub(vs.commands, "executeCommand").callThrough();
				const quickOpenCommand = executeCommand.withArgs("workbench.action.quickOpen").resolves();

				await openFile(testFile);
				await vs.commands.executeCommand(commandName);

				// Check we were prompted and created the file.
				assert.ok(quickOpenCommand.calledOnce);
				assert.equal(quickOpenCommand.args[0].length, 2); // First arg is command name.
				assert.equal(quickOpenCommand.args[0][1], "my_implementation.dart");
			});
		}
	});
}

describe("dart.testFileMappings", () => {
	const projectRoot = fsPath(helloWorldFolder);
	const customLibDir = path.join(projectRoot, "lib", "goto_custom");
	const customUnitTestsDir = path.join(projectRoot, "test", "unit_tests");
	const customGoldenTestsDir = path.join(projectRoot, "test", "golden_tests");
	const customSpecsDir = path.join(projectRoot, "tests");

	beforeEach("activate", () => activate());

	it("can jump between lib/ and a custom nested test directory", async () => {
		await setConfigForTest("dart", "testFileMappings", {
			"lib/${dir}/${name}.dart": ["test/unit_tests/${dir}/${name}_test.dart"],
		});

		const implFile = vs.Uri.file(path.join(customLibDir, "nested", "widget.dart"));
		const testFile = vs.Uri.file(path.join(customUnitTestsDir, "goto_custom", "nested", "widget_test.dart"));
		defer("Delete custom lib folder", () => tryDelete(customLibDir));
		defer("Delete custom unit tests folder", () => tryDelete(customUnitTestsDir));
		createTempTestFile(fsPath(implFile));
		createTempTestFile(fsPath(testFile));

		await openFile(implFile);
		await waitForResult(() => privateApi.isInTestFileThatHasImplementation === false && privateApi.isInImplementationFileThatCanHaveTest === true);
		await vs.commands.executeCommand("dart.goToTestOrImplementationFile");
		assert.equal(currentDoc().uri.toString(), testFile.toString());

		await waitForResult(() => privateApi.isInTestFileThatHasImplementation === true && privateApi.isInImplementationFileThatCanHaveTest === false);
		await vs.commands.executeCommand("dart.goToTestOrImplementationFile");
		assert.equal(currentDoc().uri.toString(), implFile.toString());
	});

	it("can create a missing test file in a custom test directory", async () => {
		await setConfigForTest("dart", "testFileMappings", {
			"lib/${dir}/${name}.dart": ["test/unit_tests/${dir}/${name}_test.dart"],
		});

		const implFile = vs.Uri.file(path.join(customLibDir, "created_widget.dart"));
		const testFile = vs.Uri.file(path.join(customUnitTestsDir, "goto_custom", "created_widget_test.dart"));
		const testFilePath = fsPath(testFile);
		const testFileRelativePath = "test/unit_tests/goto_custom/created_widget_test.dart";

		defer("Delete custom lib folder", () => tryDelete(customLibDir));
		defer("Delete custom unit tests folder", () => tryDelete(customUnitTestsDir));
		createTempTestFile(fsPath(implFile));
		tryDelete(testFilePath);

		const showInformationMessage = sb.stub(vs.window, "showInformationMessage");
		const createNewTestFilePrompt = showInformationMessage
			.withArgs(`Would you like to create a test file at ${testFileRelativePath}?`, sinon.match.any)
			.resolves(createTestFileAction(testFileRelativePath));

		await openFile(implFile);
		await waitForResult(() => privateApi.isInTestFileThatHasImplementation === false && privateApi.isInImplementationFileThatCanHaveTest === true);
		await vs.commands.executeCommand("dart.goToTests", implFile);

		assert.ok(createNewTestFilePrompt.calledOnce);
		assert.ok(fs.existsSync(testFilePath));
		const expected = defaultTestFileContents(false, "created widget");
		assert.equal(fs.readFileSync(testFilePath, "utf8"), expected.contents);
		const editor = currentEditor();
		assert.equal(editor.document.uri.toString(), testFile.toString());
		assert.equal(editor.document.offsetAt(editor.selection.start), expected.selectionOffset);
		assert.equal(editor.document.offsetAt(editor.selection.end) - editor.document.offsetAt(editor.selection.start), expected.selectionLength);
	});

	it("opens the first existing candidate across multiple test patterns and creates the first when none exist", async () => {
		await setConfigForTest("dart", "testFileMappings", {
			"lib/${dir}/${name}.dart": [
				"test/unit_tests/${dir}/${name}_test.dart",
				"test/golden_tests/${dir}/${name}_golden_test.dart",
			],
		});

		const implFile = vs.Uri.file(path.join(customLibDir, "multi.dart"));
		const unitTestFile = vs.Uri.file(path.join(customUnitTestsDir, "goto_custom", "multi_test.dart"));
		const goldenTestFile = vs.Uri.file(path.join(customGoldenTestsDir, "goto_custom", "multi_golden_test.dart"));
		defer("Delete custom lib folder", () => tryDelete(customLibDir));
		defer("Delete custom unit tests folder", () => tryDelete(customUnitTestsDir));
		defer("Delete custom golden tests folder", () => tryDelete(customGoldenTestsDir));
		createTempTestFile(fsPath(implFile));
		createTempTestFile(fsPath(unitTestFile));
		createTempTestFile(fsPath(goldenTestFile));

		// Both exist -> opens first candidate (unit test).
		await openFile(implFile);
		await waitForResult(() => privateApi.isInImplementationFileThatCanHaveTest === true);
		await vs.commands.executeCommand("dart.goToTestOrImplementationFile");
		assert.equal(currentDoc().uri.toString(), unitTestFile.toString());

		// Delete first -> falls through to second candidate (golden test).
		tryDelete(unitTestFile);
		await openFile(implFile);
		await vs.commands.executeCommand("dart.goToTestOrImplementationFile");
		assert.equal(currentDoc().uri.toString(), goldenTestFile.toString());

		// Both test files jump back to implementation.
		await waitForResult(() => privateApi.isInTestFileThatHasImplementation === true && privateApi.isInImplementationFileThatCanHaveTest === false);
		await vs.commands.executeCommand("dart.goToTestOrImplementationFile");
		assert.equal(currentDoc().uri.toString(), implFile.toString());

		createTempTestFile(fsPath(unitTestFile));
		await openFile(unitTestFile);
		await waitForResult(() => privateApi.isInTestFileThatHasImplementation === true && privateApi.isInImplementationFileThatCanHaveTest === false);
		await vs.commands.executeCommand("dart.goToTestOrImplementationFile");
		assert.equal(currentDoc().uri.toString(), implFile.toString());

		// Neither exists -> prompts to create the first candidate.
		tryDelete(unitTestFile);
		tryDelete(goldenTestFile);
		const firstRelativePath = "test/unit_tests/goto_custom/multi_test.dart";
		const showInformationMessage = sb.stub(vs.window, "showInformationMessage");
		const createPrompt = showInformationMessage
			.withArgs(`Would you like to create a test file at ${firstRelativePath}?`, sinon.match.any)
			.resolves(createTestFileAction(firstRelativePath));

		await openFile(implFile);
		await vs.commands.executeCommand("dart.goToTestOrImplementationFile");
		assert.ok(createPrompt.calledOnce);
		assert.ok(fs.existsSync(fsPath(unitTestFile)));
	});

	it("supports single string shorthand mapping values", async () => {
		await setConfigForTest("dart", "testFileMappings", {
			"lib/${dir}/${name}.dart": "test/unit_tests/${dir}/${name}_test.dart",
		});

		const implFile = vs.Uri.file(path.join(customLibDir, "shorthand.dart"));
		const testFile = vs.Uri.file(path.join(customUnitTestsDir, "goto_custom", "shorthand_test.dart"));
		defer("Delete custom lib folder", () => tryDelete(customLibDir));
		defer("Delete custom unit tests folder", () => tryDelete(customUnitTestsDir));
		createTempTestFile(fsPath(implFile));
		createTempTestFile(fsPath(testFile));

		await openFile(implFile);
		await waitForResult(() => privateApi.isInImplementationFileThatCanHaveTest === true);
		await vs.commands.executeCommand("dart.goToTestOrImplementationFile");
		assert.equal(currentDoc().uri.toString(), testFile.toString());
	});

	it("detects test direction for custom test filenames not ending with _test.dart", async () => {
		await setConfigForTest("dart", "testFileMappings", {
			"lib/${dir}/${name}.dart": ["tests/${dir}/${name}_spec.dart"],
		});

		const implFile = vs.Uri.file(path.join(customLibDir, "spec_target.dart"));
		const specFile = vs.Uri.file(path.join(customSpecsDir, "goto_custom", "spec_target_spec.dart"));
		defer("Delete custom lib folder", () => tryDelete(customLibDir));
		defer("Delete custom specs folder", () => tryDelete(customSpecsDir));
		createTempTestFile(fsPath(implFile));
		createTempTestFile(fsPath(specFile));

		await openFile(specFile);
		await waitForResult(() => privateApi.isInTestFileThatHasImplementation === true && privateApi.isInImplementationFileThatCanHaveTest === false);
		await vs.commands.executeCommand("dart.goToTestOrImplementationFile");
		assert.equal(currentDoc().uri.toString(), implFile.toString());
	});

	it("does not shallow-merge defaults and allows workspace config to override global config", async () => {
		await setConfigForTest("dart", "testFileMappings", {
			"lib/${dir}/${name}.dart": ["test/unit_tests/${dir}/${name}_test.dart"],
		});

		// bin/main.dart would match default "${dir}/${name}.dart", so it should be unmatched here.
		await openFile(helloWorldMainFile);
		await waitForResult(() => privateApi.isInTestFileThatHasImplementation === false && privateApi.isInImplementationFileThatCanHaveTest === false);
		// Executing the command on an unmatched file should be a safe no-op.
		await vs.commands.executeCommand("dart.goToTestOrImplementationFile");
		assert.equal(currentDoc().uri.toString(), helloWorldMainFile.toString());

		// Add a distinct key at global scope and confirm bin/main.dart now matches.
		await setConfigForTest("dart", "testFileMappings", {
			"bin/${dir}/${name}.dart": ["test/bin/${dir}/${name}_test.dart"],
			"lib/${dir}/${name}.dart": ["test/unit_tests/${dir}/${name}_test.dart"],
		});
		await waitForResult(() => privateApi.isInImplementationFileThatCanHaveTest === true);

		// Workspace config should replace global config without merging global keys.
		const conf = vs.workspace.getConfiguration("dart");
		const previousWorkspaceValue = conf.inspect("testFileMappings")?.workspaceValue;
		await conf.update("testFileMappings", {
			"lib/${dir}/${name}.dart": ["test/golden_tests/${dir}/${name}_golden_test.dart"],
		}, vs.ConfigurationTarget.Workspace);
		defer("Restore workspace testFileMappings config", () => conf.update("testFileMappings", previousWorkspaceValue, vs.ConfigurationTarget.Workspace));

		// The distinct global "bin/..." key must no longer match once workspace config is set.
		await waitForResult(() => privateApi.isInTestFileThatHasImplementation === false && privateApi.isInImplementationFileThatCanHaveTest === false);

		const implFile = vs.Uri.file(path.join(customLibDir, "scoped.dart"));
		const unitTestFile = vs.Uri.file(path.join(customUnitTestsDir, "goto_custom", "scoped_test.dart"));
		const goldenTestFile = vs.Uri.file(path.join(customGoldenTestsDir, "goto_custom", "scoped_golden_test.dart"));
		defer("Delete custom lib folder", () => tryDelete(customLibDir));
		defer("Delete custom unit tests folder", () => tryDelete(customUnitTestsDir));
		defer("Delete custom golden tests folder", () => tryDelete(customGoldenTestsDir));
		createTempTestFile(fsPath(implFile));
		createTempTestFile(fsPath(unitTestFile));
		createTempTestFile(fsPath(goldenTestFile));

		await openFile(implFile);
		await waitForResult(() => privateApi.isInImplementationFileThatCanHaveTest === true);
		await vs.commands.executeCommand("dart.goToTestOrImplementationFile");
		assert.equal(currentDoc().uri.toString(), goldenTestFile.toString());
	});

	it("uses configured target filenames when searching with dart.findTestOrImplementationFile", async () => {
		await setConfigForTest("dart", "testFileMappings", {
			"lib/${dir}/${name}.dart": ["test/golden_tests/${dir}/${name}_golden_test.dart"],
		});

		const implFile = vs.Uri.file(path.join(customLibDir, "my_implementation.dart"));
		const goldenTestFile = vs.Uri.file(path.join(customGoldenTestsDir, "goto_custom", "my_implementation_golden_test.dart"));
		defer("Delete custom lib folder", () => tryDelete(customLibDir));
		defer("Delete custom golden tests folder", () => tryDelete(customGoldenTestsDir));

		createTempTestFile(fsPath(implFile));
		tryDelete(goldenTestFile);
		const executeCommand = sb.stub(vs.commands, "executeCommand").callThrough();
		const quickOpenCommand = executeCommand.withArgs("workbench.action.quickOpen").resolves();

		await openFile(implFile);
		await vs.commands.executeCommand("dart.findTestOrImplementationFile");
		assert.ok(quickOpenCommand.calledOnce);
		assert.equal(quickOpenCommand.args[0][1], "my_implementation_golden_test.dart");

		quickOpenCommand.resetHistory();
		tryDelete(implFile);
		createTempTestFile(fsPath(goldenTestFile));

		await openFile(goldenTestFile);
		await vs.commands.executeCommand("dart.findTestOrImplementationFile");
		assert.ok(quickOpenCommand.calledOnce);
		assert.equal(quickOpenCommand.args[0][1], "my_implementation.dart");
	});

	it("updates editor context live when dart.testFileMappings changes", async () => {
		await openFile(helloWorldMainFile);
		await waitForResult(() => privateApi.isInTestFileThatHasImplementation === false && privateApi.isInImplementationFileThatCanHaveTest === true);

		await setConfigForTest("dart", "testFileMappings", {});
		await waitForResult(() => privateApi.isInTestFileThatHasImplementation === false && privateApi.isInImplementationFileThatCanHaveTest === false);
	});

	it("treats flattened / lossy mappings as forward-only and still supports quick open search", async () => {
		const implDir = path.join(customLibDir, "widgets");
		const nestedImplFile = vs.Uri.file(path.join(implDir, "button.dart"));
		const unrelatedTopLevelImplFile = vs.Uri.file(path.join(projectRoot, "lib", "button.dart"));
		const flattenedTestFile = vs.Uri.file(path.join(projectRoot, "test", "button_test.dart"));
		const flattenedSpecFile = vs.Uri.file(path.join(customSpecsDir, "button_spec.dart"));

		await setConfigForTest("dart", "testFileMappings", {
			"lib/${dir}/${name}.dart": ["test/${name}_test.dart"],
		});
		defer("Delete custom lib folder", () => tryDelete(customLibDir));
		createTempTestFile(fsPath(nestedImplFile));
		createTempTestFile(fsPath(unrelatedTopLevelImplFile));
		createTempTestFile(fsPath(flattenedTestFile));

		// Forward jump opens the flattened test file.
		await openFile(nestedImplFile);
		await waitForResult(() => privateApi.isInTestFileThatHasImplementation === false && privateApi.isInImplementationFileThatCanHaveTest === true);
		await vs.commands.executeCommand("dart.goToTestOrImplementationFile");
		assert.equal(currentDoc().uri.toString(), flattenedTestFile.toString());

		// Reverse jump must not synthesize or open unrelated lib/button.dart.
		await waitForResult(() => privateApi.isInTestFileThatHasImplementation === false && privateApi.isInImplementationFileThatCanHaveTest === false);
		await vs.commands.executeCommand("dart.goToTestOrImplementationFile");
		assert.equal(currentDoc().uri.toString(), flattenedTestFile.toString());

		// Find Test/Implementation File still searches for the target implementation filename.
		const executeCommand = sb.stub(vs.commands, "executeCommand").callThrough();
		const quickOpenCommand = executeCommand.withArgs("workbench.action.quickOpen").resolves();
		await vs.commands.executeCommand("dart.findTestOrImplementationFile");
		assert.ok(quickOpenCommand.calledOnce);
		assert.equal(quickOpenCommand.args[0][1], "button.dart");

		// Also verify non-_test.dart flattened mappings trigger Quick Open search in reverse.
		await setConfigForTest("dart", "testFileMappings", {
			"lib/${dir}/${name}.dart": ["tests/${name}_spec.dart"],
		});
		defer("Delete custom specs folder", () => tryDelete(customSpecsDir));
		createTempTestFile(fsPath(flattenedSpecFile));

		quickOpenCommand.resetHistory();
		await openFile(flattenedSpecFile);
		await waitForResult(() => privateApi.isInTestFileThatHasImplementation === false && privateApi.isInImplementationFileThatCanHaveTest === false);
		await vs.commands.executeCommand("dart.findTestOrImplementationFile");
		assert.ok(quickOpenCommand.calledOnce);
		assert.equal(quickOpenCommand.args[0][1], "button.dart");

		// Preserves implementation basename affixes for flattened tests.
		await setConfigForTest("dart", "testFileMappings", {
			"lib/${dir}/ui_${name}_widget.dart": ["test/${name}_test.dart"],
		});
		quickOpenCommand.resetHistory();
		await openFile(flattenedTestFile);
		await waitForResult(() => privateApi.isInTestFileThatHasImplementation === false && privateApi.isInImplementationFileThatCanHaveTest === false);
		await vs.commands.executeCommand("dart.findTestOrImplementationFile");
		assert.ok(quickOpenCommand.calledOnce);
		assert.equal(quickOpenCommand.args[0][1], "ui_button_widget.dart");
	});

	it("jumps forward and back with repeated ${dir} containing separator directories", async () => {
		await setConfigForTest("dart", "testFileMappings", {
			"lib/${dir}/${name}.dart": ["test/${dir}/fixtures/${dir}/${name}_test.dart"],
		});

		const libUiDir = path.join(projectRoot, "lib", "ui");
		const testUiDir = path.join(projectRoot, "test", "ui");
		const testFixturesDir = path.join(projectRoot, "test", "fixtures");
		const nestedImplFile = vs.Uri.file(path.join(libUiDir, "fixtures", "widgets", "button.dart"));
		const nestedTestFile = vs.Uri.file(path.join(testUiDir, "fixtures", "widgets", "fixtures", "ui", "fixtures", "widgets", "button_test.dart"));
		const rootImplFile = vs.Uri.file(path.join(projectRoot, "lib", "button.dart"));
		const rootTestFile = vs.Uri.file(path.join(testFixturesDir, "button_test.dart"));

		defer("Delete lib/ui folder", () => tryDelete(libUiDir));
		defer("Delete test/ui folder", () => tryDelete(testUiDir));
		defer("Delete test/fixtures folder", () => tryDelete(testFixturesDir));
		createTempTestFile(fsPath(nestedImplFile));
		createTempTestFile(fsPath(nestedTestFile));
		createTempTestFile(fsPath(rootImplFile));
		createTempTestFile(fsPath(rootTestFile));

		// Non-empty repeated ${dir} containing "fixtures".
		await openFile(nestedImplFile);
		await waitForResult(() => privateApi.isInTestFileThatHasImplementation === false && privateApi.isInImplementationFileThatCanHaveTest === true);
		await vs.commands.executeCommand("dart.goToTestOrImplementationFile");
		assert.equal(currentDoc().uri.toString(), nestedTestFile.toString());

		await waitForResult(() => privateApi.isInTestFileThatHasImplementation === true && privateApi.isInImplementationFileThatCanHaveTest === false);
		await vs.commands.executeCommand("dart.goToTestOrImplementationFile");
		assert.equal(currentDoc().uri.toString(), nestedImplFile.toString());

		// Empty ${dir}.
		await openFile(rootImplFile);
		await waitForResult(() => privateApi.isInTestFileThatHasImplementation === false && privateApi.isInImplementationFileThatCanHaveTest === true);
		await vs.commands.executeCommand("dart.goToTestOrImplementationFile");
		assert.equal(currentDoc().uri.toString(), rootTestFile.toString());

		await waitForResult(() => privateApi.isInTestFileThatHasImplementation === true && privateApi.isInImplementationFileThatCanHaveTest === false);
		await vs.commands.executeCommand("dart.goToTestOrImplementationFile");
		assert.equal(currentDoc().uri.toString(), rootImplFile.toString());
	});

	it("jumps forward and back with repeated ${dir} followed by a literal digit", async () => {
		await setConfigForTest("dart", "testFileMappings", {
			"lib/${dir}/${name}.dart": ["test/${dir}/${dir}2/${name}_test.dart"],
		});

		const libUiDir = path.join(projectRoot, "lib", "ui");
		const testUiDir = path.join(projectRoot, "test", "ui");
		const implFile = vs.Uri.file(path.join(libUiDir, "button.dart"));
		const testFile = vs.Uri.file(path.join(testUiDir, "ui2", "button_test.dart"));
		defer("Delete lib/ui folder", () => tryDelete(libUiDir));
		defer("Delete test/ui folder", () => tryDelete(testUiDir));
		createTempTestFile(fsPath(implFile));
		createTempTestFile(fsPath(testFile));

		await openFile(implFile);
		await waitForResult(() => privateApi.isInTestFileThatHasImplementation === false && privateApi.isInImplementationFileThatCanHaveTest === true);
		await vs.commands.executeCommand("dart.goToTestOrImplementationFile");
		assert.equal(currentDoc().uri.toString(), testFile.toString());

		await waitForResult(() => privateApi.isInTestFileThatHasImplementation === true && privateApi.isInImplementationFileThatCanHaveTest === false);
		await vs.commands.executeCommand("dart.goToTestOrImplementationFile");
		assert.equal(currentDoc().uri.toString(), implFile.toString());
	});

	it("lets explicit implementation mappings win even when allowTestsOutsideTestFolder is enabled", async () => {
		await setConfigForTest("dart", "allowTestsOutsideTestFolder", true);
		await setConfigForTest("dart", "testFileMappings", {
			"lib/connection_test.dart": ["test/connection_spec.dart"],
		});

		const implFile = vs.Uri.file(path.join(projectRoot, "lib", "connection_test.dart"));
		const specFile = vs.Uri.file(path.join(projectRoot, "test", "connection_spec.dart"));
		defer("Delete lib/connection_test.dart", () => tryDelete(implFile));
		defer("Delete test/connection_spec.dart", () => tryDelete(specFile));
		createTempTestFile(fsPath(implFile));
		createTempTestFile(fsPath(specFile));

		await openFile(implFile);
		await waitForResult(() => privateApi.isInTestFileThatHasImplementation === false && privateApi.isInImplementationFileThatCanHaveTest === true);
		await vs.commands.executeCommand("dart.goToTestOrImplementationFile");
		assert.equal(currentDoc().uri.toString(), specFile.toString());

		await waitForResult(() => privateApi.isInTestFileThatHasImplementation === true && privateApi.isInImplementationFileThatCanHaveTest === false);
		await vs.commands.executeCommand("dart.goToTestOrImplementationFile");
		assert.equal(currentDoc().uri.toString(), implFile.toString());
	});

	it("jumps forward and back with leading **/ in custom mappings on nested folders", async () => {
		await setConfigForTest("dart", "testFileMappings", {
			"**/lib/${dir}/${name}.dart": ["**/test/unit_tests/${dir}/${name}_test.dart"],
		});

		const toolsDir = path.join(projectRoot, "tools");
		const implFile = vs.Uri.file(path.join(toolsDir, "lib", "widget.dart"));
		const testFile = vs.Uri.file(path.join(toolsDir, "test", "unit_tests", "widget_test.dart"));
		defer("Delete tools folder", () => tryDelete(toolsDir));
		createTempTestFile(fsPath(implFile));
		createTempTestFile(fsPath(testFile));

		await openFile(implFile);
		await waitForResult(() => privateApi.isInTestFileThatHasImplementation === false && privateApi.isInImplementationFileThatCanHaveTest === true);
		await vs.commands.executeCommand("dart.goToTestOrImplementationFile");
		assert.equal(currentDoc().uri.toString(), testFile.toString());

		await waitForResult(() => privateApi.isInTestFileThatHasImplementation === true && privateApi.isInImplementationFileThatCanHaveTest === false);
		await vs.commands.executeCommand("dart.goToTestOrImplementationFile");
		assert.equal(currentDoc().uri.toString(), implFile.toString());
	});

	it("jumps from a colocated spec to its implementation even after an earlier broad lib rule", async () => {
		await setConfigForTest("dart", "testFileMappings", {
			"lib/${dir}/${name}.dart": ["test/${dir}/${name}_test.dart"],
			"lib/widgets/button.dart": ["lib/widgets/button_spec.dart"],
		});

		const widgetsDir = path.join(projectRoot, "lib", "widgets");
		const implFile = vs.Uri.file(path.join(widgetsDir, "button.dart"));
		const specFile = vs.Uri.file(path.join(widgetsDir, "button_spec.dart"));
		defer("Delete lib/widgets folder", () => tryDelete(widgetsDir));
		createTempTestFile(fsPath(implFile));
		createTempTestFile(fsPath(specFile));

		await openFile(specFile);
		await waitForResult(() => privateApi.isInTestFileThatHasImplementation === true && privateApi.isInImplementationFileThatCanHaveTest === false);
		await vs.commands.executeCommand("dart.goToTestOrImplementationFile");
		assert.equal(currentDoc().uri.toString(), implFile.toString());

		await waitForResult(() => privateApi.isInTestFileThatHasImplementation === false && privateApi.isInImplementationFileThatCanHaveTest === true);
		await vs.commands.executeCommand("dart.goToTestOrImplementationFile");
		assert.equal(currentDoc().uri.toString(), specFile.toString());
	});

	it("jumps forward and back between nested sibling lib and test folders inside a test directory", async () => {
		const fixturesDir = path.join(projectRoot, "test", "fixtures");
		const implFile = vs.Uri.file(path.join(fixturesDir, "lib", "button.dart"));
		const testFile = vs.Uri.file(path.join(fixturesDir, "test", "button_test.dart"));
		defer("Delete test/fixtures folder", () => tryDelete(fixturesDir));
		createTempTestFile(fsPath(implFile));
		createTempTestFile(fsPath(testFile));

		await openFile(implFile);
		await waitForResult(() => privateApi.isInTestFileThatHasImplementation === false && privateApi.isInImplementationFileThatCanHaveTest === true);
		await vs.commands.executeCommand("dart.goToTestOrImplementationFile");
		assert.equal(currentDoc().uri.toString(), testFile.toString());

		await waitForResult(() => privateApi.isInTestFileThatHasImplementation === true && privateApi.isInImplementationFileThatCanHaveTest === false);
		await vs.commands.executeCommand("dart.goToTestOrImplementationFile");
		assert.equal(currentDoc().uri.toString(), implFile.toString());
	});

	it("supports filename-only mappings for loose Dart files outside a project or workspace", async () => {
		await setConfigForTest("dart", "testFileMappings", {
			"${name}.dart": ["${name}_spec.dart"],
		});

		const looseDir = fs.mkdtempSync(path.join(os.tmpdir(), "dart-code-loose-"));
		const implFile = vs.Uri.file(path.join(looseDir, "button.dart"));
		const specFile = vs.Uri.file(path.join(looseDir, "button_spec.dart"));
		defer("Delete loose temp folder", () => tryDelete(looseDir));
		createTempTestFile(fsPath(implFile));
		createTempTestFile(fsPath(specFile));

		await openFile(implFile);
		await waitForResult(() => privateApi.isInTestFileThatHasImplementation === false && privateApi.isInImplementationFileThatCanHaveTest === true);
		await vs.commands.executeCommand("dart.goToTestOrImplementationFile");
		assert.equal(currentDoc().uri.toString(), specFile.toString());

		await waitForResult(() => privateApi.isInTestFileThatHasImplementation === true && privateApi.isInImplementationFileThatCanHaveTest === false);
		await vs.commands.executeCommand("dart.goToTestOrImplementationFile");
		assert.equal(currentDoc().uri.toString(), implFile.toString());
	});

	it("evaluates filename-only rules ahead of catch-all rules for loose Dart files", async () => {
		await setConfigForTest("dart", "testFileMappings", {
			"${name}.dart": ["${name}_spec.dart"],
			"**/${name}.dart": ["**/${name}_test.dart"],
		});

		const looseDir = fs.mkdtempSync(path.join(os.tmpdir(), "dart-code-loose-"));
		const implFile = vs.Uri.file(path.join(looseDir, "button.dart"));
		const specFile = vs.Uri.file(path.join(looseDir, "button_spec.dart"));
		defer("Delete loose temp folder", () => tryDelete(looseDir));
		createTempTestFile(fsPath(implFile));
		createTempTestFile(fsPath(specFile));

		await openFile(implFile);
		await waitForResult(() => privateApi.isInTestFileThatHasImplementation === false && privateApi.isInImplementationFileThatCanHaveTest === true);
		await vs.commands.executeCommand("dart.goToTestOrImplementationFile");
		assert.equal(currentDoc().uri.toString(), specFile.toString());

		await waitForResult(() => privateApi.isInTestFileThatHasImplementation === true && privateApi.isInImplementationFileThatCanHaveTest === false);
		await vs.commands.executeCommand("dart.goToTestOrImplementationFile");
		assert.equal(currentDoc().uri.toString(), implFile.toString());
	});
});


function setupTestFiles(files?: {
	libFile: boolean,
	libSrcFile: boolean,
	testFile: boolean,
	testSrcFile: boolean,
}): void {
	if (!files) {
		tryDelete(path.join(fsPath(helloWorldFolder), "lib", "goto"));
		tryDelete(path.join(fsPath(helloWorldFolder), "lib", "src"));
		tryDelete(path.join(fsPath(helloWorldFolder), "test", "goto"));
		tryDelete(path.join(fsPath(helloWorldFolder), "test", "src"));
		return;
	}
	const fileStates = [
		[helloWorldGoToLibFile, files.libFile],
		[helloWorldGoToLibSrcFile, files.libSrcFile],
		[helloWorldGoToTestFile, files.testFile],
		[helloWorldGoToTestSrcFile, files.testSrcFile],
	] as const;
	for (const [file, shouldExist] of fileStates) {
		if (shouldExist) {
			createFolderForFile(fsPath(file));
			fs.writeFileSync(fsPath(file), "");
		} else {
			tryDelete(file);
		}
	}
}
