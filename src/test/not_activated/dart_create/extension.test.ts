import { strict as assert } from "assert";
import * as fs from "fs";
import * as path from "path";
import * as sinon from "sinon";
import * as vs from "vscode";
import { DART_CREATE_PROJECT_TRIGGER_FILE } from "../../../shared/constants";
import { DartProjectTemplate } from "../../../shared/interfaces";
import { fsPath } from "../../../shared/utils/fs";
import { attachLoggingWhenExtensionAvailable, defer, ext, getRandomTempFolder, sb, tryDelete } from "../../helpers";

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
	it("Dart: Create New Project can be invoked and creates trigger file", async () => {
		attachLoggingWhenExtensionAvailable();

		const projectName = "my_test_dart_proj";
		const templateName = "console";
		const templateEntrypoint = "bin/__projectName__.dart";

		const showOpenDialog = sb.stub(vs.window, "showOpenDialog");
		const tempFolder = createTempFolder();
		showOpenDialog.resolves([vs.Uri.file(tempFolder)]);

		const showInputBox = sb.stub(vs.window, "showInputBox");
		showInputBox.resolves(projectName);

		// Create some folders in the temp folder to check the default name is correctly incremented.
		fs.mkdirSync(path.join(tempFolder, "dart_application_1"));
		fs.mkdirSync(path.join(tempFolder, "dart_application_2"));

		const showQuickPick = sb.stub(vs.window, "showQuickPick");
		type SnippetOption = vs.QuickPickItem & { template: DartProjectTemplate };
		showQuickPick.callsFake((items: SnippetOption[]) => items.find((t) => t.template.name === templateName));

		// Intercept executeCommand for openFolder so we don't spawn a new instance of Code!
		const executeCommand = sb.stub(vs.commands, "executeCommand").callThrough();
		const openFolder = executeCommand.withArgs("vscode.openFolder", sinon.match.any).resolves();

		await vs.commands.executeCommand("dart.createProject");

		assert.ok(showInputBox.calledOnceWith(sinon.match.has("value", "dart_application_3")));
		assert.ok(showQuickPick.calledOnce);
		assert.ok(openFolder.calledOnce);
		const triggerFile = path.join(tempFolder, projectName, DART_CREATE_PROJECT_TRIGGER_FILE);
		assert.ok(fs.existsSync(triggerFile));
		const recordedTemplateJson = fs.readFileSync(triggerFile).toString().trim();
		const recordedTemplate = JSON.parse(recordedTemplateJson) as DartProjectTemplate;
		assert.equal(recordedTemplate.name, templateName);
		assert.equal(recordedTemplate.entrypoint, templateEntrypoint);
	});
});

/** Creates a random temp folder and registers it for cleanup after the test. */
function createTempFolder(): string {
	const folder = getRandomTempFolder();
	defer("Delete temp folder", () => tryDelete(folder));
	return folder;
}
