import { strict as assert } from "assert";
import * as path from "path";
import * as sinon from "sinon";
import * as vs from "vscode";
import { executableNames } from "../../shared/constants";
import { fsPath, getRandomInt } from "../../shared/utils/fs";
import { waitFor } from "../../shared/utils/promises";
import { activate, createTempTestFile, defer, delay, flutterHelloWorldExampleFolder, flutterHelloWorldFolder, flutterHelloWorldMainFile, helloWorldFolder, openFile, sb, setConfigForTest, setTestContent, waitForResult } from "../helpers";

describe("generate localizations on save", () => {
	before("activate", () => activate());

	it("runs gen_l10n when saving a dirty arb file in a Flutter project", async () => {
		await setConfigForTest("dart", "flutterGenerateLocalizationsOnSave", "manual");
		const arbFile = createTempFile(flutterHelloWorldFolder, ".arb", "{}\n");
		const executeCommand = sb.stub(vs.commands, "executeCommand").callThrough();
		const genL10nCommand = executeCommand.withArgs("flutter.task.genl10n", sinon.match.any).resolves();

		const editor = await openFile(arbFile);
		await setTestContent('{"hello": "Hello"}\n');
		await editor.document.save();

		await waitFor(() => genL10nCommand.calledOnce);
		assert.equal(genL10nCommand.firstCall.args.length, 2);
		assert.equal(genL10nCommand.firstCall.args[0], "flutter.task.genl10n");
		const genL10nUri = genL10nCommand.firstCall.args[1] as vs.Uri;
		assert.equal(fsPath(genL10nUri), fsPath(arbFile));
	});

	it("runs gen_l10n in the saved arb file's project when another project's file is active", async () => {
		await setConfigForTest("dart", "flutterGenerateLocalizationsOnSave", "manual");
		const arbFile = createTempFile(flutterHelloWorldExampleFolder, ".arb", "{}\n");
		const showQuickPick = sb.stub(vs.window, "showQuickPick").resolves(undefined);
		const executeTask = sb.stub(vs.tasks, "executeTask").resolves(undefined);
		defer("close editors", () => vs.commands.executeCommand("workbench.action.closeAllEditors"));

		await openFile(arbFile, vs.ViewColumn.One);
		await setTestContent('{"hello": "Hello"}\n');
		await openFile(flutterHelloWorldMainFile, vs.ViewColumn.Two);
		await vs.commands.executeCommand("workbench.action.files.saveAll");

		await waitForResult(() => executeTask.calledOnce);
		assert.equal(showQuickPick.callCount, 0);
		assertGenL10nTask(executeTask.firstCall.args[0], fsPath(flutterHelloWorldExampleFolder));
	});

	it("runs gen_l10n in the saved arb file's project when no file editor is active", async () => {
		await setConfigForTest("dart", "flutterGenerateLocalizationsOnSave", "all");
		const arbFile = createTempFile(flutterHelloWorldExampleFolder, ".arb", "{}\n");
		const showQuickPick = sb.stub(vs.window, "showQuickPick").resolves(undefined);
		const executeTask = sb.stub(vs.tasks, "executeTask").resolves(undefined);
		defer("close editors", () => vs.commands.executeCommand("workbench.action.closeAllEditors"));

		const editor = await openFile(arbFile);
		await setTestContent('{"hello": "Hello"}\n');
		// Open a non-file Settings view so activeTextEditor is undefined when saving.
		await vs.commands.executeCommand("workbench.action.openSettings2");
		await waitForResult(() => vs.window.activeTextEditor === undefined);
		await editor.document.save();

		await waitForResult(() => executeTask.calledOnce);
		assert.equal(showQuickPick.callCount, 0);
		assertGenL10nTask(executeTask.firstCall.args[0], fsPath(flutterHelloWorldExampleFolder));
	});

	it("debounces multiple arb saves per project and runs once per project on Save All", async () => {
		await setConfigForTest("dart", "flutterGenerateLocalizationsOnSave", "manualIfDirty");
		const rootArbFile = createTempFile(flutterHelloWorldFolder, ".arb", "{}\n");
		const exampleArbFile1 = createTempFile(flutterHelloWorldExampleFolder, ".arb", "{}\n");
		const exampleArbFile2 = createTempFile(flutterHelloWorldExampleFolder, ".arb", "{}\n");
		const showQuickPick = sb.stub(vs.window, "showQuickPick").resolves(undefined);
		const executeTask = sb.stub(vs.tasks, "executeTask").resolves(undefined);
		defer("close editors", () => vs.commands.executeCommand("workbench.action.closeAllEditors"));

		await openFile(rootArbFile);
		await setTestContent('{"hello": "Root"}\n');
		await openFile(exampleArbFile1);
		await setTestContent('{"hello": "Example 1"}\n');
		await openFile(exampleArbFile2);
		await setTestContent('{"hello": "Example 2"}\n');

		await vs.commands.executeCommand("workbench.action.files.saveAll");

		await waitForResult(() => executeTask.callCount === 2);
		// Wait past the 200ms debounce window to ensure the two example saves stay collapsed into one run.
		await delay(300);
		assert.equal(executeTask.callCount, 2);
		assert.equal(showQuickPick.callCount, 0);

		const tasks = executeTask.getCalls().map((call) => call.args[0]);
		tasks.sort((a, b) => (getProcessExecution(a).options?.cwd ?? "").localeCompare(getProcessExecution(b).options?.cwd ?? ""));
		const expectedCwds = ["", fsPath(flutterHelloWorldExampleFolder)].sort();
		assertGenL10nTask(tasks[0], expectedCwds[0]);
		assertGenL10nTask(tasks[1], expectedCwds[1]);
	});

	it("does not run gen_l10n when the setting is never", async () => {
		await setConfigForTest("dart", "flutterGenerateLocalizationsOnSave", "never");
		const arbFile = createTempFile(flutterHelloWorldFolder, ".arb", "{}\n");
		const executeCommand = sb.stub(vs.commands, "executeCommand").callThrough();
		const genL10nCommand = executeCommand.withArgs("flutter.task.genl10n", sinon.match.any).resolves();

		const editor = await openFile(arbFile);
		await setTestContent('{"hello": "Hello"}\n');
		await editor.document.save();

		await delay(300); // Wait some time to allow for the command to run if it would.
		assert.ok(genL10nCommand.notCalled);
	});

	it("does not run gen_l10n when saving a non-arb file in a Flutter project", async () => {
		await setConfigForTest("dart", "flutterGenerateLocalizationsOnSave", "all");
		const textFile = createTempFile(flutterHelloWorldFolder, ".txt", "before\n");
		const executeCommand = sb.stub(vs.commands, "executeCommand").callThrough();
		const genL10nCommand = executeCommand.withArgs("flutter.task.genl10n", sinon.match.any).resolves();

		const editor = await openFile(textFile);
		await setTestContent("after\n");
		await editor.document.save();

		await delay(300); // Wait some time to allow for the command to run if it would.
		assert.ok(genL10nCommand.notCalled);
	});

	it("does not run gen_l10n when saving an arb file outside a Flutter project", async () => {
		await setConfigForTest("dart", "flutterGenerateLocalizationsOnSave", "all");
		const arbFile = createTempFile(helloWorldFolder, ".arb", "{}\n");
		const executeCommand = sb.stub(vs.commands, "executeCommand").callThrough();
		const genL10nCommand = executeCommand.withArgs("flutter.task.genl10n", sinon.match.any).resolves();

		const editor = await openFile(arbFile);
		await setTestContent('{"hello": "Hello"}\n');
		await editor.document.save();

		await delay(300); // Wait some time to allow for the command to run if it would.
		assert.ok(genL10nCommand.notCalled);
	});
});

function getProcessExecution(task: vs.Task): vs.ProcessExecution {
	assert.ok(task.execution instanceof vs.ProcessExecution, "Expected ProcessExecution");
	return task.execution;
}

function assertGenL10nTask(task: vs.Task, expectedCwd: string): void {
	const execution = getProcessExecution(task);
	assert.ok(execution.process.endsWith(executableNames.flutter), `Task execution process was ${execution.process}`);
	assert.deepEqual(execution.args, ["gen-l10n"]);
	assert.equal(execution.options?.cwd, expectedCwd);
}

function createTempFile(projectFolder: vs.Uri, extension: string, content: string): vs.Uri {
	const filePath = path.join(fsPath(projectFolder), `gen_localizations_${getRandomInt(0, 100000)}${extension}`);
	createTempTestFile(filePath, content);
	return vs.Uri.file(filePath);
}
