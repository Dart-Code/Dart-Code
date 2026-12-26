import { strict as assert } from "assert";
import * as path from "path";
import * as sinon from "sinon";
import * as vs from "vscode";
import { executableNames } from "../../shared/constants";
import { fsPath, getRandomInt, isWithinPath } from "../../shared/utils/fs";
import { waitFor } from "../../shared/utils/promises";
import { activate, createTempTestFile, defer, delay, flutterHelloWorldExampleFolder, flutterHelloWorldFolder, flutterHelloWorldMainFile, helloWorldFolder, openFile, privateApi, sb, setConfigForTest, setTestContent, waitForResult } from "../helpers";

type GenerateLocalizationsOnSaveSetting = "never" | "manual" | "manualIfDirty" | "all" | "allIfDirty";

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

	describe("unit tests", () => {
		function createHarness(initialSetting: GenerateLocalizationsOnSaveSetting = "never") {
			const clock = sb.useFakeTimers({ shouldClearNativeTimers: true, toFake: ["setTimeout", "clearTimeout"] });
			defer("Restore fake timers", () => clock.restore());

			const onWillSaveEmitter = new vs.EventEmitter<vs.TextDocumentWillSaveEvent>();
			const onDidSaveEmitter = new vs.EventEmitter<vs.TextDocument>();
			defer("Dispose test emitters", () => {
				onWillSaveEmitter.dispose();
				onDidSaveEmitter.dispose();
			});

			sb.stub(vs.workspace, "onWillSaveTextDocument").callsFake(onWillSaveEmitter.event);
			sb.stub(vs.workspace, "onDidSaveTextDocument").callsFake(onDidSaveEmitter.event);

			const state = { setting: initialSetting };
			sb.stub(privateApi.config, "flutterGenerateLocalizationsOnSave").get(() => state.setting);

			const executeCommand = sb.stub(vs.commands, "executeCommand").callThrough();
			const genL10nCommand = executeCommand.withArgs("flutter.task.genl10n", sinon.match.any).resolves();

			assert.ok(privateApi.createGenerateLocalizationsOnSaveHandler);
			const handler = privateApi.createGenerateLocalizationsOnSaveHandler();
			defer("Dispose GenerateLocalizationsOnSaveHandler", () => handler.dispose());

			return {
				clock,
				fireSave: (doc: vs.TextDocument, reason = vs.TextDocumentSaveReason.Manual) => {
					onWillSaveEmitter.fire({ document: doc, reason, waitUntil: () => undefined });
					onDidSaveEmitter.fire(doc);
				},
				genL10nCommand,
				handler,
				onDidSaveEmitter,
				onWillSaveEmitter,
				state,
			};
		}

		function fakeDocument(uri: vs.Uri, { isDirty = true, isUntitled = false } = {}): vs.TextDocument {
			return { isDirty, isUntitled, uri } as unknown as vs.TextDocument;
		}

		it("respects flutterGenerateLocalizationsOnSave modes for manual vs auto-saves and dirty vs clean documents", () => {
			const { clock, fireSave, genL10nCommand, onDidSaveEmitter, state } = createHarness();
			const arbUri = vs.Uri.file(path.join(fsPath(flutterHelloWorldFolder), "app_en.arb"));

			const cases: Array<{ setting: GenerateLocalizationsOnSaveSetting; reason: vs.TextDocumentSaveReason; isDirty: boolean; expectedRun: boolean }> = [
				{ expectedRun: false, isDirty: true, reason: vs.TextDocumentSaveReason.Manual, setting: "never" },
				{ expectedRun: false, isDirty: true, reason: vs.TextDocumentSaveReason.FocusOut, setting: "manual" },
				{ expectedRun: false, isDirty: true, reason: vs.TextDocumentSaveReason.AfterDelay, setting: "manual" },
				{ expectedRun: true, isDirty: false, reason: vs.TextDocumentSaveReason.Manual, setting: "manual" },
				{ expectedRun: true, isDirty: true, reason: vs.TextDocumentSaveReason.Manual, setting: "manual" },
				{ expectedRun: false, isDirty: false, reason: vs.TextDocumentSaveReason.Manual, setting: "manualIfDirty" },
				{ expectedRun: false, isDirty: true, reason: vs.TextDocumentSaveReason.FocusOut, setting: "manualIfDirty" },
				{ expectedRun: false, isDirty: true, reason: vs.TextDocumentSaveReason.AfterDelay, setting: "manualIfDirty" },
				{ expectedRun: true, isDirty: true, reason: vs.TextDocumentSaveReason.Manual, setting: "manualIfDirty" },
				{ expectedRun: true, isDirty: false, reason: vs.TextDocumentSaveReason.FocusOut, setting: "all" },
				{ expectedRun: true, isDirty: false, reason: vs.TextDocumentSaveReason.AfterDelay, setting: "all" },
				{ expectedRun: true, isDirty: true, reason: vs.TextDocumentSaveReason.Manual, setting: "all" },
				{ expectedRun: false, isDirty: false, reason: vs.TextDocumentSaveReason.Manual, setting: "allIfDirty" },
				{ expectedRun: false, isDirty: false, reason: vs.TextDocumentSaveReason.AfterDelay, setting: "allIfDirty" },
				{ expectedRun: true, isDirty: true, reason: vs.TextDocumentSaveReason.FocusOut, setting: "allIfDirty" },
				{ expectedRun: true, isDirty: true, reason: vs.TextDocumentSaveReason.AfterDelay, setting: "allIfDirty" },
			];

			for (const c of cases) {
				genL10nCommand.resetHistory();
				state.setting = c.setting;
				fireSave(fakeDocument(arbUri, { isDirty: c.isDirty }), c.reason);
				clock.tick(200);
				assert.equal(
					genL10nCommand.callCount,
					c.expectedRun ? 1 : 0,
					`Expected ${c.expectedRun ? "gen-l10n" : "no gen-l10n"} for setting=${c.setting}, reason=${c.reason}, isDirty=${c.isDirty}`,
				);
			}

			// Without a prior onWillSave event, pending state is absent so isDirty and isAutoSave default to false.
			genL10nCommand.resetHistory();
			state.setting = "manualIfDirty";
			onDidSaveEmitter.fire(fakeDocument(arbUri, { isDirty: true }));
			clock.tick(200);
			assert.equal(genL10nCommand.callCount, 0);

			state.setting = "manual";
			onDidSaveEmitter.fire(fakeDocument(arbUri, { isDirty: true }));
			clock.tick(200);
			assert.equal(genL10nCommand.callCount, 1);
		});

		it("tracks per-file dirty state independently across interleaved multi-file saves", () => {
			const { clock, genL10nCommand, onDidSaveEmitter, onWillSaveEmitter } = createHarness("manualIfDirty");
			const dirtyDoc = fakeDocument(vs.Uri.file(path.join(fsPath(flutterHelloWorldFolder), "app_en.arb")), { isDirty: true });
			const cleanDoc = fakeDocument(vs.Uri.file(path.join(fsPath(flutterHelloWorldExampleFolder), "app_fr.arb")), { isDirty: false });

			onWillSaveEmitter.fire({ document: dirtyDoc, reason: vs.TextDocumentSaveReason.Manual, waitUntil: () => undefined });
			onWillSaveEmitter.fire({ document: cleanDoc, reason: vs.TextDocumentSaveReason.Manual, waitUntil: () => undefined });
			onDidSaveEmitter.fire(dirtyDoc);
			onDidSaveEmitter.fire(cleanDoc);
			clock.tick(200);

			assert.equal(genL10nCommand.callCount, 1);
			const genL10nUri = genL10nCommand.firstCall.args[1] as vs.Uri;
			assert.equal(fsPath(genL10nUri), fsPath(dirtyDoc.uri));
		});

		it("ignores arb files in .dart_tool, in non-Flutter workspace packages, outside the workspace, untitled/non-file documents, and non-arb files", () => {
			const { clock, fireSave, genL10nCommand } = createHarness("all");

			const originalGetWorkspaceFolder = vs.workspace.getWorkspaceFolder.bind(vs.workspace);
			sb.stub(vs.workspace, "getWorkspaceFolder").callsFake((uri) =>
				isWithinPath(fsPath(uri), fsPath(helloWorldFolder))
					? { index: 1, name: "hello_world", uri: helloWorldFolder }
					: originalGetWorkspaceFolder(uri),
			);

			const nonFlutterWorkspaceArb = vs.Uri.file(path.join(fsPath(helloWorldFolder), "lib", "app_en.arb"));
			const dartToolArb = vs.Uri.file(path.join(fsPath(flutterHelloWorldFolder), ".dart_tool", "app_en.arb"));
			const outsideWorkspaceArb = vs.Uri.file(path.join(path.dirname(fsPath(flutterHelloWorldFolder)), "outside_app_en.arb"));
			const flutterArb = vs.Uri.file(path.join(fsPath(flutterHelloWorldFolder), "app_en.arb"));
			const nonFileArb = vs.Uri.from({ path: fsPath(flutterArb), scheme: "git" });
			const noExtensionFile = vs.Uri.file(path.join(fsPath(flutterHelloWorldFolder), "README"));
			const nonArbFile = vs.Uri.file(path.join(fsPath(flutterHelloWorldFolder), "notes.txt"));

			const ignoredDocs = [
				fakeDocument(dartToolArb),
				fakeDocument(outsideWorkspaceArb),
				fakeDocument(nonFlutterWorkspaceArb),
				fakeDocument(flutterArb, { isUntitled: true }),
				fakeDocument(nonFileArb),
				fakeDocument(noExtensionFile),
				fakeDocument(nonArbFile),
			];

			for (const doc of ignoredDocs)
				fireSave(doc);

			clock.tick(200);
			assert.equal(genL10nCommand.callCount, 0);
		});

		it("debounces rapid saves per project and cancels pending timers on dispose", () => {
			const { clock, fireSave, genL10nCommand, handler } = createHarness("all");
			const firstArb = fakeDocument(vs.Uri.file(path.join(fsPath(flutterHelloWorldFolder), "first.arb")));
			const secondArb = fakeDocument(vs.Uri.file(path.join(fsPath(flutterHelloWorldFolder), "second.arb")));
			const exampleArb = fakeDocument(vs.Uri.file(path.join(fsPath(flutterHelloWorldExampleFolder), "example.arb")));

			fireSave(firstArb);
			clock.tick(150);
			assert.equal(genL10nCommand.callCount, 0);

			fireSave(secondArb);
			clock.tick(199);
			assert.equal(genL10nCommand.callCount, 0);

			clock.tick(1);
			assert.equal(genL10nCommand.callCount, 1);
			assert.equal(fsPath(genL10nCommand.firstCall.args[1] as vs.Uri), fsPath(secondArb.uri));

			genL10nCommand.resetHistory();
			fireSave(firstArb);
			fireSave(exampleArb);
			handler.dispose();
			clock.tick(500);
			assert.equal(genL10nCommand.callCount, 0);

			fireSave(secondArb);
			clock.tick(500);
			assert.equal(genL10nCommand.callCount, 0);
		});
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
