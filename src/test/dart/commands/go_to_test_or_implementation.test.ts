import { strict as assert } from "assert";
import * as fs from "fs";
import * as path from "path";
import * as sinon from "sinon";
import * as vs from "vscode";
import { createFolderForFile, fsPath } from "../../../shared/utils/fs";
import { createTestFileAction, defaultTestFileContents } from "../../../shared/utils/test";
import { activate, createTempTestFile, currentDoc, currentEditor, defer, emptyFile, helloWorldFolder, helloWorldGoToLibFile, helloWorldGoToLibSrcFile, helloWorldGoToTestFile, helloWorldGoToTestSrcFile, helloWorldMainLibFile, helloWorldTestEmptyFile, helloWorldTestMainFile, helloWorldTestTreeFile, openFile, privateApi, sb, setConfigForTest, tryDelete, waitForResult } from "../../helpers";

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
				const testFilePath = fsPath(helloWorldTestEmptyFile);
				const testFileRelativePath = "test/empty_test.dart";
				tryDelete(testFilePath);

				const showInformationMessage = sb.stub(vs.window, "showInformationMessage");
				const createNewTestFilePrompt = showInformationMessage
					.withArgs(`Would you like to create a test file at ${testFileRelativePath}?`, sinon.match.any)
					.resolves(createTestFileAction(testFileRelativePath));

				await openFile(emptyFile);

				// Allow some time to check, because of async stuff.
				await waitForResult(() => privateApi.isInTestFileThatHasImplementation === false && privateApi.isInImplementationFileThatCanHaveTest === true);

				// Also ensure the file doesn't already exist.
				assert.ok(!fs.existsSync(testFilePath));
				defer("Delete test file for implementation", () => tryDelete(testFilePath));

				// Run the command as if we clicked it in the context menu.
				await vs.commands.executeCommand("dart.goToTests", emptyFile);

				// Check we were prompted and created the file.
				assert.ok(createNewTestFilePrompt.calledOnce);
				assert.ok(fs.existsSync(testFilePath));

				// Check the file has the correct contents.
				const actual = fs.readFileSync(testFilePath, "utf8");
				const expected = defaultTestFileContents(false, "empty");
				assert.equal(actual, expected.contents);

				// Check the file is open and has the correct selection.
				const e = currentEditor();
				assert.equal(e.document.uri.toString(), helloWorldTestEmptyFile.toString());
				assert.equal(e.document.offsetAt(e.selection.start), expected.selectionOffset);
				assert.equal(e.document.offsetAt(e.selection.end) - e.document.offsetAt(e.selection.start), expected.selectionLength);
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


function setupTestFiles(files?: {
	libFile: boolean,
	libSrcFile: boolean,
	testFile: boolean,
	testSrcFile: boolean,
}): void {
	createFolderForFile(fsPath(helloWorldGoToLibFile));
	createFolderForFile(fsPath(helloWorldGoToLibSrcFile));
	createFolderForFile(fsPath(helloWorldGoToTestFile));
	createFolderForFile(fsPath(helloWorldGoToTestSrcFile));
	if (files?.libFile)
		fs.writeFileSync(fsPath(helloWorldGoToLibFile), "");
	else
		tryDelete(helloWorldGoToLibFile);
	if (files?.libSrcFile)
		fs.writeFileSync(fsPath(helloWorldGoToLibSrcFile), "");
	else
		tryDelete(helloWorldGoToLibSrcFile);
	if (files?.testFile)
		fs.writeFileSync(fsPath(helloWorldGoToTestFile), "");
	else
		tryDelete(helloWorldGoToTestFile);
	if (files?.testSrcFile)
		fs.writeFileSync(fsPath(helloWorldGoToTestSrcFile), "");
	else
		tryDelete(helloWorldGoToTestSrcFile);
}
