import { strict as assert } from "assert";
import * as fs from "fs";
import * as path from "path";
import * as sinon from "sinon";
import * as vs from "vscode";
import { FLUTTER_CREATE_PROJECT_TRIGGER_FILE, flutterCreateAvailablePlatforms } from "../../../shared/constants";
import { FlutterCreateTriggerData } from "../../../shared/interfaces";
import { fsPath } from "../../../shared/utils/fs";
import { FlutterSampleSnippet } from "../../../shared/vscode/interfaces";
import { attachLoggingWhenExtensionAvailable, defer, ext, getRandomTempFolder, privateApi, sb, setConfigForTest, stubCreateInputBox, stubCreateInputBoxActions, stubCreateQuickPickActions, tryDelete } from "../../helpers";

describe("test environment", () => {
	it("has opened the correct folder", () => {
		const wfs = vs.workspace.workspaceFolders ?? [];
		assert.equal(wfs.length, 1);
		assert.ok(
			fsPath(wfs[0].uri).endsWith(path.sep + "empty"),
			`${fsPath(wfs[0].uri)} doesn't end with ${path.sep}empty`,
		);
	});
});

describe("extension", () => {
	// Skipped due to https://github.com/microsoft/vscode/issues/266221
	it.skip("did not activate", () => {
		assert.equal(ext.isActive, false);
	});
});

// Note: We can only really have one "real" test here because it'll activate the extension.
// Other tests must go in their own folders and be listed in test_all/launch.json individually.

describe("command", () => {
	it("Flutter: Create New Project can be invoked and creates app trigger file", async () => {
		await projectContainsTriggerFileForExpectedTemplate("flutter.createProject", "app", "application");
	});

	it("Flutter: Create New Project can be invoked and creates module trigger file", async () => {
		await projectContainsTriggerFileForExpectedTemplate("flutter.createProject", "module", "module");
	});

	it("Flutter: Create New Project can be invoked and creates package trigger file", async () => {
		await projectContainsTriggerFileForExpectedTemplate("flutter.createProject", "package", "package");
	});

	it("Flutter: Create New Project can be invoked and creates plugin trigger file", async () => {
		await projectContainsTriggerFileForExpectedTemplate("flutter.createProject", "plugin", "plugin");
	});

	it("Flutter: Create New Project can be invoked and creates skeleton trigger file", async function () {
		// Skip this test if skeleton template is not supported
		if (!privateApi?.flutterCapabilities?.supportsSkeleton)
			this.skip();

		await projectContainsTriggerFileForExpectedTemplate("flutter.createProject", "skeleton", "application");
	});

	it("Flutter: Create New Project can be invoked and creates empty application trigger file", async () => {
		await projectContainsTriggerFileForExpectedTemplate("flutter.createProject", "app", "application", true);
	});

	it("Flutter: Create New Project can select platforms for just this project", async () => {
		const selectedPlatforms = ["android", "web"];
		// Clear the current setting.
		await setConfigForTest("dart", "flutterCreatePlatforms", undefined);

		// Run the create flow, selecting some specific platforms.
		const triggerData = await projectContainsTriggerFileForExpectedTemplate("flutter.createProject", "app", "application", undefined, selectedPlatforms);

		// The selection applies to this project only, via the trigger file; the
		// stored defaults are not modified (https://github.com/Dart-Code/Dart-Code/issues/4285).
		assert.deepEqual(triggerData?.platforms, selectedPlatforms);
		assert.equal(vs.workspace.getConfiguration("dart").inspect("flutterCreatePlatforms")?.globalValue, undefined);
	});

	it("Flutter: Create New Project keeps asking for platforms next time by default", async () => {
		const selectedPlatforms = ["android", "web"];
		await setConfigForTest("dart", "flutterCreatePlatforms", undefined);
		await setConfigForTest("dart", "flutterCreatePromptForPlatforms", true);

		const triggerData = await projectContainsTriggerFileForExpectedTemplate(
			"flutter.createProject",
			"app",
			"application",
			undefined,
			selectedPlatforms,
			false, // useOptionsAutomaticallyNextTime
		);

		assert.deepEqual(triggerData?.platforms, selectedPlatforms);
		assert.equal(vs.workspace.getConfiguration("dart").inspect("flutterCreatePlatforms")?.globalValue, undefined);
		assert.equal(vs.workspace.getConfiguration("dart").get("flutterCreatePromptForPlatforms"), true);
	});

	it("Flutter: Create New Project stops asking for platforms next time if checked", async () => {
		const selectedPlatforms = ["android", "web"];
		await setConfigForTest("dart", "flutterCreatePlatforms", undefined);
		await setConfigForTest("dart", "flutterCreatePromptForPlatforms", true);

		const triggerData = await projectContainsTriggerFileForExpectedTemplate(
			"flutter.createProject",
			"app",
			"application",
			undefined,
			selectedPlatforms,
			true, // useOptionsAutomaticallyNextTime
		);

		// "Don't ask next time" persists both the prompt preference and the
		// selected platforms as defaults for future projects.
		assert.deepEqual(triggerData?.platforms, selectedPlatforms);
		assert.deepEqual(vs.workspace.getConfiguration("dart").inspect("flutterCreatePlatforms")?.globalValue, selectedPlatforms);
		assert.equal(vs.workspace.getConfiguration("dart").get("flutterCreatePromptForPlatforms"), false);
	});

	it("Flutter: Create New Project uses the persisted platforms without prompting on the next creation", async () => {
		const selectedPlatforms = ["android", "web"];
		await setConfigForTest("dart", "flutterCreatePlatforms", undefined);
		await setConfigForTest("dart", "flutterCreatePromptForPlatforms", true);

		// Return the expected project type from the prompt for both create flows.
		const showQuickPick = sb.stub(vs.window, "showQuickPick");
		showQuickPick.resolves({ template: { id: "app" } });
		// Only the first flow shows the platform selector (with "Don't ask next
		// time" checked); the second flow must not consume any quick pick actions.
		stubCreateQuickPickActions([
			{ kind: "multi", labels: [...selectedPlatforms, "Don't ask next time"] },
		]);

		// Choose a different temp folder for each project so the same name can be reused.
		const showOpenDialog = sb.stub(vs.window, "showOpenDialog");
		const tempFolder1 = getRandomTempFolder();
		const tempFolder2 = getRandomTempFolder();
		showOpenDialog.onCall(0).resolves([vs.Uri.file(tempFolder1)]);
		showOpenDialog.onCall(1).resolves([vs.Uri.file(tempFolder2)]);
		stubCreateInputBox("my_test_flutter_proj");

		// Intercept executeCommand for openFolder so we don't spawn a new instance of Code!
		const executeCommand = sb.stub(vs.commands, "executeCommand").callThrough();
		const openFolder = executeCommand.withArgs("vscode.openFolder", sinon.match.any).resolves();
		await vs.commands.executeCommand("flutter.createProject");
		await vs.commands.executeCommand("flutter.createProject");

		const readTriggerData = (folder: string): FlutterCreateTriggerData =>
			JSON.parse(fs.readFileSync(path.join(folder, "my_test_flutter_proj", FLUTTER_CREATE_PROJECT_TRIGGER_FILE)).toString()) as FlutterCreateTriggerData;

		// Both projects get the selected platforms: the first via the one-off
		// selection, the second via the defaults it persisted.
		assert.deepEqual(readTriggerData(tempFolder1).platforms, selectedPlatforms);
		assert.deepEqual(readTriggerData(tempFolder2).platforms, selectedPlatforms);
		assert.deepEqual(vs.workspace.getConfiguration("dart").inspect("flutterCreatePlatforms")?.globalValue, selectedPlatforms);
		assert.equal(vs.workspace.getConfiguration("dart").get("flutterCreatePromptForPlatforms"), false);
		assert.equal(openFolder.callCount, 2);
	});

	it("Flutter: Create New Project can select all platforms to override a stored subset for this project", async () => {
		await setConfigForTest("dart", "flutterCreatePlatforms", ["ios"]);
		await setConfigForTest("dart", "flutterCreatePromptForPlatforms", true);

		const triggerData = await projectContainsTriggerFileForExpectedTemplate(
			"flutter.createProject",
			"app",
			"application",
			undefined,
			[...flutterCreateAvailablePlatforms],
		);

		// Selecting every platform is an explicit per-project override: it must
		// not collapse back to the stored subset via the trigger file.
		assert.deepEqual(triggerData?.platforms, flutterCreateAvailablePlatforms);
		assert.deepEqual(vs.workspace.getConfiguration("dart").inspect("flutterCreatePlatforms")?.globalValue, ["ios"]);
	});

	it("Flutter: Create New Project aborts when the platform selector accepts an empty selection", async () => {
		await setConfigForTest("dart", "flutterCreatePromptForPlatforms", true);

		// Return the expected project type from the prompt.
		const showQuickPick = sb.stub(vs.window, "showQuickPick");
		showQuickPick.resolves({ template: { id: "app" } });
		// Accept the platform selector with nothing selected; requireSelection
		// treats this like a cancel.
		stubCreateQuickPickActions([{ kind: "multi", labels: [] }]);

		// Choose a random temp folder for the project output.
		const showOpenDialog = sb.stub(vs.window, "showOpenDialog");
		const tempFolder = getRandomTempFolder();
		showOpenDialog.resolves([vs.Uri.file(tempFolder)]);

		stubCreateInputBox("my_test_flutter_proj");

		// Intercept executeCommand for openFolder so we don't spawn a new instance of Code!
		const executeCommand = sb.stub(vs.commands, "executeCommand").callThrough();
		const openFolder = executeCommand.withArgs("vscode.openFolder", sinon.match.any).resolves();
		const projectFolderUri: string | undefined = await vs.commands.executeCommand("flutter.createProject");

		assert.equal(projectFolderUri, undefined);
		assert.ok(!openFolder.called);
		assert.ok(!fs.existsSync(path.join(tempFolder, "my_test_flutter_proj")));
	});

	it("Flutter: Create New Project keeps settings-cog edits project-scoped by default", async () => {
		await setConfigForTest("dart", "flutterCreateOrganization", undefined);
		await setConfigForTest("dart", "flutterCreatePromptForPlatforms", true);

		// Return the expected project type from the prompt.
		const showQuickPick = sb.stub(vs.window, "showQuickPick");
		showQuickPick.resolves({ template: { id: "app" } });
		// Open the cog, edit Organization, then cancel out of the settings menu.
		// No platform selector action is queued: opening the cog skips the
		// inline platform prompt entirely.
		stubCreateQuickPickActions([
			{ kind: "top-level-setting", label: "Organization" },
			{ kind: "cancel" },
		]);
		sb.stub(vs.window, "showInputBox").resolves("com.project.only");

		const showOpenDialog = sb.stub(vs.window, "showOpenDialog");
		const tempFolder = getRandomTempFolder();
		showOpenDialog.resolves([vs.Uri.file(tempFolder)]);

		stubCreateInputBoxActions([
			{ kind: "settings" },
			{ kind: "accept", value: "cog_project" },
		]);

		const executeCommand = sb.stub(vs.commands, "executeCommand").callThrough();
		const openFolder = executeCommand.withArgs("vscode.openFolder", sinon.match.any).resolves();
		const projectFolderUri: string | undefined = await vs.commands.executeCommand("flutter.createProject");

		assert.ok(projectFolderUri);
		assert.ok(openFolder.calledOnce);

		const triggerFile = path.join(fsPath(vs.Uri.parse(projectFolderUri)), FLUTTER_CREATE_PROJECT_TRIGGER_FILE);
		const triggerData = JSON.parse(fs.readFileSync(triggerFile).toString()) as FlutterCreateTriggerData;
		assert.equal(triggerData.organization, "com.project.only");
		// The edit applies to this project only; the stored default is untouched.
		assert.equal(vs.workspace.getConfiguration("dart").get("flutterCreateOrganization"), null);
	});

	it("Flutter: Create New Project persists settings-cog edits when 'all future projects' is selected", async () => {
		await setConfigForTest("dart", "flutterCreateOrganization", undefined);
		await setConfigForTest("dart", "flutterCreateAndroidLanguage", undefined);
		await setConfigForTest("dart", "flutterCreateIOSLanguage", undefined);
		await setConfigForTest("dart", "offline", undefined);
		await setConfigForTest("dart", "flutterCreatePlatforms", undefined);

		const showQuickPick = sb.stub(vs.window, "showQuickPick");
		showQuickPick.resolves({ template: { id: "app" } });
		stubCreateQuickPickActions([
			{ kind: "top-level-setting", label: "Organization" },
			{ kind: "top-level-setting", label: "Apply changes to" },
			{ kind: "top-level-setting", label: "Android Language" },
			{ kind: "enum", label: "java" },
			{ kind: "cancel" },
		]);
		sb.stub(vs.window, "showInputBox").resolves("com.project.default");

		const showOpenDialog = sb.stub(vs.window, "showOpenDialog");
		const tempFolder = getRandomTempFolder();
		defer("delete temp folder", () => tryDelete(tempFolder));
		showOpenDialog.resolves([vs.Uri.file(tempFolder)]);

		stubCreateInputBoxActions([
			{ kind: "settings" },
			{ kind: "accept", value: "cog_project" },
		]);

		const executeCommand = sb.stub(vs.commands, "executeCommand").callThrough();
		const openFolder = executeCommand.withArgs("vscode.openFolder", sinon.match.any).resolves();
		const projectFolderUri: string | undefined = await vs.commands.executeCommand("flutter.createProject");

		assert.ok(projectFolderUri);
		assert.ok(openFolder.calledOnce);

		const triggerFile = path.join(fsPath(vs.Uri.parse(projectFolderUri)), FLUTTER_CREATE_PROJECT_TRIGGER_FILE);
		const triggerData = JSON.parse(fs.readFileSync(triggerFile).toString()) as FlutterCreateTriggerData;
		assert.equal(triggerData.organization, "com.project.default");
		assert.equal(triggerData.androidLanguage, "java");
		// Edits made both before and after toggling persisted as defaults for future projects.
		assert.equal(vs.workspace.getConfiguration("dart").get("flutterCreateOrganization"), "com.project.default");
		assert.equal(vs.workspace.getConfiguration("dart").get("flutterCreateAndroidLanguage"), "java");
		// Untouched defaults must not be written into global settings.
		assert.equal(vs.workspace.getConfiguration("dart").inspect("flutterCreateIOSLanguage")?.globalValue, undefined);
		assert.equal(vs.workspace.getConfiguration("dart").inspect("offline")?.globalValue, undefined);
		assert.equal(vs.workspace.getConfiguration("dart").inspect("flutterCreatePlatforms")?.globalValue, undefined);
	});

	it("Flutter: Create New Project clears empty organization default and persists remaining settings-cog edits", async () => {
		await setConfigForTest("dart", "flutterCreateOrganization", "com.stored");
		await setConfigForTest("dart", "flutterCreateAndroidLanguage", undefined);
		await setConfigForTest("dart", "flutterCreateIOSLanguage", undefined);
		await setConfigForTest("dart", "offline", undefined);
		await setConfigForTest("dart", "flutterCreatePlatforms", undefined);

		const showQuickPick = sb.stub(vs.window, "showQuickPick");
		showQuickPick.onCall(0).resolves({ template: { id: "app" } });
		showQuickPick.onCall(1).resolves({ label: "enable" } satisfies vs.QuickPickItem);
		stubCreateQuickPickActions([
			{ kind: "top-level-setting", label: "Organization" },
			{ kind: "top-level-setting", label: "iOS Language" },
			{ kind: "enum", label: "objc" },
			{ kind: "top-level-setting", label: "Offline Mode" },
			{ kind: "top-level-setting", label: "Platforms" },
			{ kind: "multi", labels: ["web"] },
			{ kind: "top-level-setting", label: "Apply changes to" },
			{ kind: "cancel" },
		]);
		sb.stub(vs.window, "showInputBox").resolves("");

		const showOpenDialog = sb.stub(vs.window, "showOpenDialog");
		const tempFolder = getRandomTempFolder();
		defer("delete temp folder", () => tryDelete(tempFolder));
		showOpenDialog.resolves([vs.Uri.file(tempFolder)]);

		stubCreateInputBoxActions([
			{ kind: "settings" },
			{ kind: "accept", value: "cog_project" },
		]);

		const executeCommand = sb.stub(vs.commands, "executeCommand").callThrough();
		const openFolder = executeCommand.withArgs("vscode.openFolder", sinon.match.any).resolves();
		const projectFolderUri: string | undefined = await vs.commands.executeCommand("flutter.createProject");

		assert.ok(projectFolderUri);
		assert.ok(openFolder.calledOnce);

		const triggerFile = path.join(fsPath(vs.Uri.parse(projectFolderUri)), FLUTTER_CREATE_PROJECT_TRIGGER_FILE);
		const triggerData = JSON.parse(fs.readFileSync(triggerFile).toString()) as FlutterCreateTriggerData;
		assert.equal(triggerData.organization, "");
		assert.equal(triggerData.iosLanguage, "objc");
		assert.equal(triggerData.offline, true);
		assert.deepEqual(triggerData.platforms, ["web"]);
		// Empty organization clears the stored default; edited settings persist; untouched ones stay unset.
		assert.equal(vs.workspace.getConfiguration("dart").inspect("flutterCreateOrganization")?.globalValue, undefined);
		assert.equal(vs.workspace.getConfiguration("dart").get("flutterCreateIOSLanguage"), "objc");
		assert.equal(vs.workspace.getConfiguration("dart").get("offline"), true);
		assert.deepEqual(vs.workspace.getConfiguration("dart").inspect("flutterCreatePlatforms")?.globalValue, ["web"]);
		assert.equal(vs.workspace.getConfiguration("dart").inspect("flutterCreateAndroidLanguage")?.globalValue, undefined);
	});

	it("Flutter: Create New Project defers settings persistence if the name prompt is cancelled", async () => {
		await setConfigForTest("dart", "flutterCreateOrganization", undefined);
		const showQuickPick = sb.stub(vs.window, "showQuickPick");
		showQuickPick.resolves({ template: { id: "app" } });
		stubCreateQuickPickActions([
			{ kind: "top-level-setting", label: "Apply changes to" },
			{ kind: "top-level-setting", label: "Organization" },
			{ kind: "cancel" },
		]);
		sb.stub(vs.window, "showInputBox").resolves("com.cancelled");

		const showOpenDialog = sb.stub(vs.window, "showOpenDialog");
		const folder = getRandomTempFolder();
		showOpenDialog.resolves([vs.Uri.file(folder)]);
		stubCreateInputBoxActions([{ kind: "settings" }, { kind: "cancel" }]);

		const executeCommand = sb.stub(vs.commands, "executeCommand").callThrough();
		const openFolder = executeCommand.withArgs("vscode.openFolder", sinon.match.any).resolves();
		const result: string | undefined = await vs.commands.executeCommand("flutter.createProject");

		assert.equal(result, undefined);
		assert.ok(!openFolder.called);
		assert.equal(vs.workspace.getConfiguration("dart").inspect("flutterCreateOrganization")?.globalValue, undefined);
	});

	it("Flutter: Create New Project normalizes all-platform opt-out from a stored subset", async () => {
		await setConfigForTest("dart", "flutterCreatePlatforms", ["ios"]);
		await setConfigForTest("dart", "flutterCreatePromptForPlatforms", true);

		const trigger = await projectContainsTriggerFileForExpectedTemplate(
			"flutter.createProject", "app", "application", undefined,
			[...flutterCreateAvailablePlatforms],
			true,
		);

		assert.deepEqual(trigger?.platforms, flutterCreateAvailablePlatforms);
		assert.equal(vs.workspace.getConfiguration("dart").inspect("flutterCreatePlatforms")?.globalValue, undefined);
		assert.equal(vs.workspace.getConfiguration("dart").get("flutterCreatePromptForPlatforms"), false);
	});

	it("Flutter: Create New Project aborts when the name prompt is cancelled", async () => {
		const showQuickPick = sb.stub(vs.window, "showQuickPick");
		showQuickPick.resolves({ template: { id: "app" } });

		const showOpenDialog = sb.stub(vs.window, "showOpenDialog");
		const tempFolder = getRandomTempFolder();
		showOpenDialog.resolves([vs.Uri.file(tempFolder)]);

		stubCreateInputBoxActions([{ kind: "cancel" }]);

		const executeCommand = sb.stub(vs.commands, "executeCommand").callThrough();
		const openFolder = executeCommand.withArgs("vscode.openFolder", sinon.match.any).resolves();
		const projectFolderUri: string | undefined = await vs.commands.executeCommand("flutter.createProject");

		assert.equal(projectFolderUri, undefined);
		assert.ok(!openFolder.called);
	});

	it("Flutter: Create New Project aborts when the platform selector is cancelled", async () => {
		await setConfigForTest("dart", "flutterCreatePromptForPlatforms", true);

		// Return the expected project type from the prompt.
		const showQuickPick = sb.stub(vs.window, "showQuickPick");
		showQuickPick.resolves({ template: { id: "app" } });
		// Cancel (hide) the platform selector.
		stubCreateQuickPickActions([{ kind: "cancel" }]);

		// Choose a random temp folder for the project output.
		const showOpenDialog = sb.stub(vs.window, "showOpenDialog");
		const tempFolder = getRandomTempFolder();
		showOpenDialog.resolves([vs.Uri.file(tempFolder)]);

		stubCreateInputBox("my_test_flutter_proj");

		// Intercept executeCommand for openFolder so we don't spawn a new instance of Code!
		const executeCommand = sb.stub(vs.commands, "executeCommand").callThrough();
		const openFolder = executeCommand.withArgs("vscode.openFolder", sinon.match.any).resolves();
		const projectFolderUri: string | undefined = await vs.commands.executeCommand("flutter.createProject");

		assert.equal(projectFolderUri, undefined);
		assert.ok(!openFolder.called);
		assert.ok(!fs.existsSync(path.join(tempFolder, "my_test_flutter_proj")));
	});

	it("Flutter: Create New Project uses stored defaults on the next creation after a one-off selection", async () => {
		const selectedPlatforms = ["android", "web"];
		await setConfigForTest("dart", "flutterCreatePlatforms", ["ios"]);
		await setConfigForTest("dart", "flutterCreatePromptForPlatforms", true);

		// Return the expected project type from the prompt for both create flows.
		const showQuickPick = sb.stub(vs.window, "showQuickPick");
		showQuickPick.resolves({ template: { id: "app" } });
		// Queue both flows' platform selector interactions: the first selects
		// android+web, the second accepts the pre-checked defaults (ios).
		stubCreateQuickPickActions([
			{ kind: "multi", labels: selectedPlatforms },
			{ kind: "accept-selected" },
		]);

		// Choose a different temp folder for each project so the same name can be reused.
		const showOpenDialog = sb.stub(vs.window, "showOpenDialog");
		const tempFolder1 = getRandomTempFolder();
		const tempFolder2 = getRandomTempFolder();
		showOpenDialog.onCall(0).resolves([vs.Uri.file(tempFolder1)]);
		showOpenDialog.onCall(1).resolves([vs.Uri.file(tempFolder2)]);
		stubCreateInputBox("my_test_flutter_proj");

		// Intercept executeCommand for openFolder so we don't spawn a new instance of Code!
		const executeCommand = sb.stub(vs.commands, "executeCommand").callThrough();
		const openFolder = executeCommand.withArgs("vscode.openFolder", sinon.match.any).resolves();
		await vs.commands.executeCommand("flutter.createProject");
		await vs.commands.executeCommand("flutter.createProject");

		const readTriggerData = (folder: string): FlutterCreateTriggerData =>
			JSON.parse(fs.readFileSync(path.join(folder, "my_test_flutter_proj", FLUTTER_CREATE_PROJECT_TRIGGER_FILE)).toString()) as FlutterCreateTriggerData;

		// The first project gets the one-off selection; the second gets the
		// persisted defaults that were never modified.
		assert.deepEqual(readTriggerData(tempFolder1).platforms, selectedPlatforms);
		assert.deepEqual(readTriggerData(tempFolder2).platforms, ["ios"]);
		assert.deepEqual(vs.workspace.getConfiguration("dart").inspect("flutterCreatePlatforms")?.globalValue, ["ios"]);
		assert.equal(openFolder.callCount, 2);
	});

	it("Flutter: Create Sample Project can be invoked and creates trigger file", async () => {
		const showQuickPick = sb.stub(vs.window, "showQuickPick");
		type SnippetOption = vs.QuickPickItem & { snippet: FlutterSampleSnippet };
		// TODO: Remove "material.IconButton" without the suffix after the next stable Flutter release (the one after v1.2).
		showQuickPick.callsFake((items: SnippetOption[]) => items.find((s) => s.snippet.id === "material.IconButton" || s.snippet.id === "material.IconButton.1"));

		// Intercept executeCommand for openFolder so we don't spawn a new instance of Code!
		const executeCommand = sb.stub(vs.commands, "executeCommand").callThrough();
		const openFolder = executeCommand.withArgs("vscode.openFolder", sinon.match.any).resolves();
		const sampleFolderUri: string | undefined = await vs.commands.executeCommand("_dart.flutter.createSampleProject");

		assert.ok(sampleFolderUri);
		assert.ok(showQuickPick.calledOnce);
		assert.ok(openFolder.calledOnce);
		const triggerFile = path.join(fsPath(vs.Uri.parse(sampleFolderUri)), FLUTTER_CREATE_PROJECT_TRIGGER_FILE);
		assert.ok(fs.existsSync(triggerFile));

		const jsonString: string | undefined = fs.readFileSync(triggerFile).toString().trim();
		const json = jsonString ? JSON.parse(jsonString) as FlutterCreateTriggerData : undefined;

		// TODO: Remove next line and uncomment the following one after the next stable Flutter release (the one after v1.2).
		assert.equal(json?.sample === "material.IconButton" || json?.sample === "material.IconButton.1", true);
		// assert.equal(recordedSampleId, "material.IconButton.1");
	});
});

async function projectContainsTriggerFileForExpectedTemplate(commandToExecute: string, expectedTemplate: string, expectedName: string, empty?: boolean, selectedPlatforms?: string[], useOptionsAutomaticallyNextTime?: boolean): Promise<FlutterCreateTriggerData | undefined> {
	attachLoggingWhenExtensionAvailable();

	// Return the expected project type from the prompt.
	const showQuickPick = sb.stub(vs.window, "showQuickPick");
	showQuickPick.resolves({ template: { id: expectedTemplate, empty } });
	const selectedQuickPickLabels = selectedPlatforms ? [...selectedPlatforms] : undefined;
	if (selectedQuickPickLabels && useOptionsAutomaticallyNextTime)
		selectedQuickPickLabels.push("Don't ask next time");
	stubCreateQuickPickActions([selectedQuickPickLabels ? { kind: "multi", labels: selectedQuickPickLabels } : { kind: "accept-selected" }]);

	// Choose a random temp folder for the project output.
	const showOpenDialog = sb.stub(vs.window, "showOpenDialog");
	const tempFolder = getRandomTempFolder();
	showOpenDialog.resolves([vs.Uri.file(tempFolder)]);

	const inputBox = stubCreateInputBox("my_test_flutter_proj");

	// Create some folders in the temp folder to check the default name is correctly incremented.
	fs.mkdirSync(path.join(tempFolder, `flutter_${expectedName}_1`));
	fs.mkdirSync(path.join(tempFolder, `flutter_${expectedName}_2`));

	// Intercept executeCommand for openFolder so we don't spawn a new instance of Code!
	const executeCommand = sb.stub(vs.commands, "executeCommand").callThrough();
	const openFolder = executeCommand.withArgs("vscode.openFolder", sinon.match.any).resolves();
	const projectFolderUri: string | undefined = await vs.commands.executeCommand(commandToExecute);

	assert.ok(projectFolderUri);
	assert.equal(inputBox.promptedValue, `flutter_${expectedName}_3`);
	assert.ok(showOpenDialog.calledOnce);
	assert.ok(openFolder.calledOnce);

	const triggerFile = path.join(fsPath(vs.Uri.parse(projectFolderUri)), FLUTTER_CREATE_PROJECT_TRIGGER_FILE);
	assert.ok(fs.existsSync(triggerFile));

	const jsonString: string | undefined = fs.readFileSync(triggerFile).toString().trim();
	const json = jsonString ? JSON.parse(jsonString) as FlutterCreateTriggerData : undefined;

	assert.equal(json?.template, expectedTemplate);
	assert.equal(json?.empty, empty);

	return json;
}
