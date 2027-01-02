import { strict as assert } from "assert";
import * as fs from "fs";
import * as path from "path";
import * as sinon from "sinon";
import * as vs from "vscode";
import { defaultLaunchJson, ExtensionRestartReason, FLUTTER_CREATE_PROJECT_TRIGGER_FILE, flutterCreateAvailablePlatforms } from "../../../shared/constants";
import { DebuggerType } from "../../../shared/enums";
import { FlutterCreateSettingsDraft } from "../../../shared/interfaces";
import { RunProcessResult } from "../../../shared/processes";
import { PromiseCompleter } from "../../../shared/utils";
import { fsPath } from "../../../shared/utils/fs";
import { PickableSetting } from "../../../shared/vscode/input";
import { startFakeDebugSession } from "../../debug_helpers";
import { activate, defer, fixPath, flutterHelloWorldExampleFolder, flutterHelloWorldFolder, getRandomTempFolder, privateApi, sb, setConfigForTest, stubCreateInputBoxActions, stubCreateQuickPickActions, stubOpenFolder, waitForResult } from "../../helpers";
import { ChildProcessSpawnStub } from "../../mocks/child_process_spawn_stub";

describe("flutter commands", () => {
	before("activate", () => activate());

	function stubNoActiveEditors() {
		sb.stub(vs.window, "activeTextEditor").value(undefined);
		sb.stub(vs.window, "visibleTextEditors").value([]);
	}

	function stubFolderQuickPick(expectedPlaceholder: string, targetFolder: string | undefined) {
		return sb.stub(vs.window, "showQuickPick").callsFake((items: readonly vs.QuickPickItem[], options?: vs.QuickPickOptions) => {
			assert.equal(options?.placeHolder, expectedPlaceholder);
			if (!targetFolder)
				return Promise.resolve(undefined);
			const match = items.find((item) => "path" in item && item.path === targetFolder);
			assert.ok(match, `Expected folder picker to include ${targetFolder}`);
			return Promise.resolve(match);
		});
	}

	describe("flutterClean", () => {
		it("runs flutter clean directly for a provided project URI", async () => {
			const runFlutterInFolder = sb.stub(privateApi.flutterCommands, "runFlutterInFolder").resolves({ exitCode: 0, stdout: "", stderr: "" });
			const showQuickPick = sb.stub(vs.window, "showQuickPick");

			await vs.commands.executeCommand("flutter.clean", flutterHelloWorldExampleFolder);

			assert.ok(showQuickPick.notCalled);
			assert.ok(runFlutterInFolder.calledOnce);
			assert.equal(runFlutterInFolder.firstCall.args[0], fsPath(flutterHelloWorldExampleFolder));
			assert.deepEqual(runFlutterInFolder.firstCall.args[1], ["clean"]);
		});

		it("prompts for a Flutter folder when no URI is provided and cleans the selected project", async () => {
			stubNoActiveEditors();
			const runFlutterInFolder = sb.stub(privateApi.flutterCommands, "runFlutterInFolder").resolves({ exitCode: 0, stdout: "", stderr: "" });
			const targetFolder = fsPath(flutterHelloWorldExampleFolder);
			const showQuickPick = stubFolderQuickPick('Select the folder to run "flutter clean" in', targetFolder);

			await vs.commands.executeCommand("flutter.clean");

			assert.ok(showQuickPick.calledOnce);
			assert.ok(runFlutterInFolder.calledOnce);
			assert.equal(runFlutterInFolder.firstCall.args[0], targetFolder);
			assert.deepEqual(runFlutterInFolder.firstCall.args[1], ["clean"]);
		});

		it("does nothing when no URI is provided and folder selection is cancelled", async () => {
			stubNoActiveEditors();
			const runFlutterInFolder = sb.stub(privateApi.flutterCommands, "runFlutterInFolder").resolves(undefined);
			const showQuickPick = stubFolderQuickPick('Select the folder to run "flutter clean" in', undefined);

			await vs.commands.executeCommand("flutter.clean");

			assert.ok(showQuickPick.calledOnce);
			assert.ok(runFlutterInFolder.notCalled);
		});
	});

	describe("flutterScreenshot", () => {
		beforeEach(() => {
			privateApi.flutterCommands.flutterScreenshotPath = undefined;
			defer("reset flutterScreenshotPath", () => {
				privateApi.flutterCommands.flutterScreenshotPath = undefined;
			});
		});

		function createActiveFlutterDebugSession() {
			const session = startFakeDebugSession({ debuggerType: DebuggerType.Flutter, name: "Fake Debug Session (flutter command tests)" });
			session.configuration.cwd = fsPath(flutterHelloWorldFolder);
			session.configuration.deviceId = "emulator-5554";
			sb.stub(vs.debug, "activeDebugSession").value(session);
			return session;
		}

		it("uses the configured output folder and active debug session", async () => {
			const screenshotFolder = getRandomTempFolder();
			const runFlutterInFolder = sb.stub(privateApi.flutterCommands, "runFlutterInFolder").resolves(undefined);
			createActiveFlutterDebugSession();

			await setConfigForTest("dart", "flutterScreenshotPath", screenshotFolder);
			const showInformationMessage = sb.stub(vs.window, "showInformationMessage").resolves(undefined);
			const showOpenDialog = sb.stub(vs.window, "showOpenDialog");

			await vs.commands.executeCommand("flutter.screenshot");

			assert.ok(showOpenDialog.notCalled);
			assert.ok(runFlutterInFolder.calledOnce);
			assert.equal(runFlutterInFolder.firstCall.args[0], fsPath(flutterHelloWorldFolder));
			assert.deepEqual(runFlutterInFolder.firstCall.args[1], [
				"screenshot",
				"-d",
				"emulator-5554",
				"-o",
				path.join(screenshotFolder, "flutter_1.png"),
			]);
			assert.equal(runFlutterInFolder.firstCall.args[2], "screenshot");
			assert.ok(showInformationMessage.calledOnceWithExactly(`Screenshots will be saved to ${screenshotFolder}`, "Show Folder"));
		});

		it("prompts for a folder using fsPath when unset, reveals it if requested, and caches it for the session", async () => {
			const tempFolder = getRandomTempFolder();
			const screenshotFolder = fsPath(vs.Uri.file(path.join(tempFolder, "screenshots")));
			const runFlutterInFolder = sb.stub(privateApi.flutterCommands, "runFlutterInFolder").resolves(undefined);
			createActiveFlutterDebugSession();

			// Construct a URI whose `path` mimics a Windows URI path (`/c:/...`) while `fsPath` is valid
			// so this test catches accidentally reading `.path` on any platform.
			const realUri = vs.Uri.file(screenshotFolder);
			const selectedUri: vs.Uri = {
				authority: realUri.authority,
				fragment: realUri.fragment,
				fsPath: screenshotFolder,
				path: "/c:/Users/Test/Screenshots",
				query: realUri.query,
				scheme: realUri.scheme,
				toJSON: () => realUri.toString(),
				toString: (skipEncoding?: boolean) => realUri.toString(skipEncoding),
				with: (change) => realUri.with(change),
			};
			const showOpenDialog = sb.stub(vs.window, "showOpenDialog").resolves([selectedUri]);
			const showInformationMessage = sb.stub(vs.window, "showInformationMessage").resolves("Show Folder");
			const executeCommand = sb.stub(vs.commands, "executeCommand").callThrough();
			const revealFileInOS = executeCommand.withArgs("revealFileInOS", sinon.match.any).resolves();

			await vs.commands.executeCommand("flutter.screenshot");
			await vs.commands.executeCommand("flutter.screenshot");

			assert.ok(showOpenDialog.calledOnce);
			assert.equal(fs.existsSync(screenshotFolder), true);
			assert.equal(privateApi.flutterCommands.flutterScreenshotPath, screenshotFolder);
			assert.ok(runFlutterInFolder.calledTwice);
			for (const call of runFlutterInFolder.getCalls()) {
				assert.equal(call.args[0], fsPath(flutterHelloWorldFolder));
				assert.deepEqual(call.args[1], [
					"screenshot",
					"-d",
					"emulator-5554",
					"-o",
					path.join(screenshotFolder, "flutter_1.png"),
				]);
			}
			assert.ok(showInformationMessage.calledOnceWithExactly(`Screenshots will be saved to ${screenshotFolder}`, "Show Folder"));
			assert.ok(revealFileInOS.calledOnceWithExactly("revealFileInOS", sinon.match((uri: unknown) => uri instanceof vs.Uri && fsPath(uri) === screenshotFolder)));
		});

		it("does nothing when folder selection is cancelled", async () => {
			const runFlutterInFolder = sb.stub(privateApi.flutterCommands, "runFlutterInFolder").resolves(undefined);
			createActiveFlutterDebugSession();
			const showOpenDialog = sb.stub(vs.window, "showOpenDialog").resolves(undefined);
			const showInformationMessage = sb.stub(vs.window, "showInformationMessage").resolves(undefined);

			await vs.commands.executeCommand("flutter.screenshot");

			assert.ok(showOpenDialog.calledOnce);
			assert.ok(runFlutterInFolder.notCalled);
			assert.ok(showInformationMessage.notCalled);
			assert.equal(privateApi.flutterCommands.flutterScreenshotPath, undefined);
		});

		it("does not cache the selected folder if directory creation fails", async () => {
			const tempFolder = getRandomTempFolder();
			const blockerFile = path.join(tempFolder, "not_a_dir");
			fs.writeFileSync(blockerFile, "");
			const uncreatableFolder = path.join(blockerFile, "screenshots");
			const validFolder = fsPath(vs.Uri.file(path.join(tempFolder, "valid_screenshots")));

			const runFlutterInFolder = sb.stub(privateApi.flutterCommands, "runFlutterInFolder").resolves(undefined);
			createActiveFlutterDebugSession();
			const showOpenDialog = sb.stub(vs.window, "showOpenDialog");
			showOpenDialog.onFirstCall().resolves([vs.Uri.file(uncreatableFolder)]);
			showOpenDialog.onSecondCall().resolves([vs.Uri.file(validFolder)]);
			sb.stub(vs.window, "showInformationMessage").resolves(undefined);

			await assert.rejects(() => Promise.resolve(vs.commands.executeCommand("flutter.screenshot")));
			assert.equal(privateApi.flutterCommands.flutterScreenshotPath, undefined);
			assert.ok(runFlutterInFolder.notCalled);

			await vs.commands.executeCommand("flutter.screenshot");
			assert.ok(showOpenDialog.calledTwice);
			assert.ok(runFlutterInFolder.calledOnce);
			assert.deepEqual(runFlutterInFolder.firstCall.args[1], [
				"screenshot",
				"-d",
				"emulator-5554",
				"-o",
				path.join(validFolder, "flutter_1.png"),
			]);
			assert.equal(privateApi.flutterCommands.flutterScreenshotPath, validFolder);
		});

		it("shows an error without prompting when there is no active Flutter debug session", async () => {
			const runFlutterInFolder = sb.stub(privateApi.flutterCommands, "runFlutterInFolder").resolves(undefined);
			sb.stub(vs.debug, "activeDebugSession").value(undefined);
			const showErrorMessage = sb.stub(vs.window, "showErrorMessage").resolves(undefined);
			const showOpenDialog = sb.stub(vs.window, "showOpenDialog");

			await vs.commands.executeCommand("flutter.screenshot");

			assert.ok(showErrorMessage.calledOnceWithExactly("You must have an active Flutter debug session to take screenshots"));
			assert.ok(showOpenDialog.notCalled);
			assert.ok(runFlutterInFolder.notCalled);
		});

		it("shows an error without prompting when the active debug session is not a Dart session", async () => {
			const runFlutterInFolder = sb.stub(privateApi.flutterCommands, "runFlutterInFolder").resolves(undefined);
			const nonDartSession: vs.DebugSession = {
				configuration: { name: "Node", request: "launch", type: "node" },
				customRequest: () => Promise.resolve(undefined),
				getDebugProtocolBreakpoint: () => Promise.resolve(undefined),
				id: "fake-node",
				name: "Node",
				type: "node",
				workspaceFolder: undefined,
			};
			sb.stub(vs.debug, "activeDebugSession").value(nonDartSession);
			const showErrorMessage = sb.stub(vs.window, "showErrorMessage").resolves(undefined);
			const showOpenDialog = sb.stub(vs.window, "showOpenDialog");

			await vs.commands.executeCommand("flutter.screenshot");

			assert.ok(showErrorMessage.calledOnceWithExactly("The active debug session is not a Flutter app"));
			assert.ok(showOpenDialog.notCalled);
			assert.ok(runFlutterInFolder.notCalled);
		});

		it("updates the cached folder and notifies again when dart.flutterScreenshotPath changes", async () => {
			const folder1 = getRandomTempFolder();
			const folder2 = getRandomTempFolder();
			const runFlutterInFolder = sb.stub(privateApi.flutterCommands, "runFlutterInFolder").resolves(undefined);
			createActiveFlutterDebugSession();
			const showInformationMessage = sb.stub(vs.window, "showInformationMessage").resolves(undefined);

			await setConfigForTest("dart", "flutterScreenshotPath", folder1);
			await vs.commands.executeCommand("flutter.screenshot");

			assert.equal(privateApi.flutterCommands.flutterScreenshotPath, folder1);
			assert.ok(showInformationMessage.calledOnceWithExactly(`Screenshots will be saved to ${folder1}`, "Show Folder"));

			await setConfigForTest("dart", "flutterScreenshotPath", folder2);
			await vs.commands.executeCommand("flutter.screenshot");

			assert.equal(privateApi.flutterCommands.flutterScreenshotPath, folder2);
			assert.ok(showInformationMessage.calledTwice);
			assert.deepEqual(showInformationMessage.secondCall.args, [`Screenshots will be saved to ${folder2}`, "Show Folder"]);
			assert.equal(runFlutterInFolder.secondCall.args[1].at(-1), path.join(folder2, "flutter_1.png"));
		});

		it("falls back to the current device when the debug session has no deviceId", async () => {
			const deviceManager = privateApi.deviceManager;
			assert.ok(deviceManager);
			const screenshotFolder = getRandomTempFolder();
			const session = createActiveFlutterDebugSession();
			session.configuration.deviceId = undefined;
			sb.stub(deviceManager, "currentDevice").value({ id: "chrome" });
			await setConfigForTest("dart", "flutterScreenshotPath", screenshotFolder);
			const runFlutterInFolder = sb.stub(privateApi.flutterCommands, "runFlutterInFolder").resolves(undefined);
			sb.stub(vs.window, "showInformationMessage").resolves(undefined);

			await vs.commands.executeCommand("flutter.screenshot");

			assert.deepEqual(runFlutterInFolder.firstCall.args[1], [
				"screenshot",
				"-d",
				"chrome",
				"-o",
				path.join(screenshotFolder, "flutter_1.png"),
			]);
		});

		it("omits -d when neither the debug session nor device manager has a device", async () => {
			const deviceManager = privateApi.deviceManager;
			assert.ok(deviceManager);
			const screenshotFolder = getRandomTempFolder();
			const session = createActiveFlutterDebugSession();
			session.configuration.deviceId = undefined;
			sb.stub(deviceManager, "currentDevice").value(undefined);
			await setConfigForTest("dart", "flutterScreenshotPath", screenshotFolder);
			const runFlutterInFolder = sb.stub(privateApi.flutterCommands, "runFlutterInFolder").resolves(undefined);
			sb.stub(vs.window, "showInformationMessage").resolves(undefined);

			await vs.commands.executeCommand("flutter.screenshot");

			assert.deepEqual(runFlutterInFolder.firstCall.args[1], [
				"screenshot",
				"-o",
				path.join(screenshotFolder, "flutter_1.png"),
			]);
		});
	});

	describe("when Flutter SDK is unavailable", () => {
		for (const commandId of ["flutter.doctor", "flutter.upgrade", "flutter.createProject", "_dart.flutter.createSampleProject"]) {
			it(`${commandId} shows the Flutter activation failure`, async () => {
				const sdkUtils = privateApi.sdkUtils;
				assert.ok(sdkUtils);
				sb.stub(privateApi.workspaceContext.sdks, "flutter").value(undefined);
				const showFlutterActivationFailure = sb.stub(sdkUtils, "showFlutterActivationFailure");
				const runFlutterInFolder = sb.stub(privateApi.flutterCommands, "runFlutterInFolder");
				const showQuickPick = sb.stub(vs.window, "showQuickPick");

				await vs.commands.executeCommand(commandId);

				assert.ok(showFlutterActivationFailure.calledOnceWithExactly(commandId));
				assert.ok(runFlutterInFolder.notCalled);
				assert.ok(showQuickPick.notCalled);
			});
		}
	});

	it("flutterUpgrade runs flutter upgrade and prompts to reload the extension", async () => {
		const runFlutterInFolder = sb.stub(privateApi.flutterCommands, "runFlutterInFolder").resolves({ exitCode: 0, stdout: "", stderr: "" });
		const executeCommand = sb.stub(vs.commands, "executeCommand").callThrough();
		const reloadExtension = executeCommand.withArgs("_dart.reloadExtension", ExtensionRestartReason.AfterFlutterUpgrade, sinon.match.any).resolves();

		await vs.commands.executeCommand("flutter.upgrade");

		assert.ok(runFlutterInFolder.calledOnce);
		assert.deepEqual(runFlutterInFolder.firstCall.args[1], ["upgrade"]);
		assert.equal(runFlutterInFolder.firstCall.args[2], "flutter");
		assert.equal(runFlutterInFolder.firstCall.args[3], true);
		assert.ok(reloadExtension.calledOnce);
	});

	it("flutterUpgrade ignores a second invocation while an upgrade is already in progress", async () => {
		const completer = new PromiseCompleter<RunProcessResult | undefined>();
		const runFlutterInFolder = sb.stub(privateApi.flutterCommands, "runFlutterInFolder").returns(completer.promise);
		const executeCommand = sb.stub(vs.commands, "executeCommand").callThrough();
		const reloadExtension = executeCommand.withArgs("_dart.reloadExtension", ExtensionRestartReason.AfterFlutterUpgrade, sinon.match.any).resolves();

		const firstUpgrade = vs.commands.executeCommand("flutter.upgrade");
		defer("complete in-flight flutterUpgrade", async () => {
			if (!completer.isComplete)
				completer.resolve({ cancelled: true, exitCode: 1, stdout: "", stderr: "" });
			await firstUpgrade;
		});
		await waitForResult(() => runFlutterInFolder.calledOnce);
		await vs.commands.executeCommand("flutter.upgrade");

		assert.ok(runFlutterInFolder.calledOnce);
		assert.ok(reloadExtension.notCalled);

		completer.resolve({ exitCode: 0, stdout: "", stderr: "" });
		await firstUpgrade;

		assert.ok(runFlutterInFolder.calledOnce);
		assert.ok(reloadExtension.calledOnce);
	});

	it("flutterUpgrade does not reload the extension when cancelled", async () => {
		const runFlutterInFolder = sb.stub(privateApi.flutterCommands, "runFlutterInFolder");
		runFlutterInFolder.onFirstCall().resolves({ cancelled: true, exitCode: 1, stdout: "", stderr: "" });
		runFlutterInFolder.onSecondCall().resolves({ exitCode: 0, stdout: "", stderr: "" });
		const executeCommand = sb.stub(vs.commands, "executeCommand").callThrough();
		const reloadExtension = executeCommand.withArgs("_dart.reloadExtension", ExtensionRestartReason.AfterFlutterUpgrade, sinon.match.any).resolves();

		await vs.commands.executeCommand("flutter.upgrade");
		assert.ok(runFlutterInFolder.calledOnce);
		assert.ok(reloadExtension.notCalled);

		// Verify isUpgradingFlutter is reset so a subsequent upgrade runs and reloads normally.
		await vs.commands.executeCommand("flutter.upgrade");
		assert.ok(runFlutterInFolder.calledTwice);
		assert.ok(reloadExtension.calledOnce);
	});

	it("flutterCreate adds configured languages, org, offline mode, platform and template options", async () => {
		const projectFolder = getRandomTempFolder();
		const runFlutterInFolder = sb.stub(privateApi.flutterCommands, "runFlutterInFolder").resolves({ exitCode: 0, stdout: "", stderr: "" });

		await setConfigForTest("dart", "offline", true);
		await setConfigForTest("dart", "flutterCreatePlatforms", ["android", "ios"]);
		await setConfigForTest("dart", "flutterCreateOrganization", "com.example.test");
		await setConfigForTest("dart", "flutterCreateIOSLanguage", "objc");
		await setConfigForTest("dart", "flutterCreateAndroidLanguage", "java");
		sb.stub(privateApi.flutterCapabilities, "supportsIOSLanguage").get(() => true);

		const res = await vs.commands.executeCommand<RunProcessResult>("_flutter.create", {
			packageName: "sample_app",
			packagePath: projectFolder,
			platform: "web",
			triggerData: { empty: true, template: "app" },
		});

		assert.equal(res.exitCode, 0);
		assert.ok(runFlutterInFolder.calledOnce);
		assert.equal(runFlutterInFolder.firstCall.args[0], projectFolder);
		assert.deepEqual(runFlutterInFolder.firstCall.args[1], [
			"create",
			"--offline",
			"--platforms",
			"web",
			"--project-name",
			"sample_app",
			"--org",
			"com.example.test",
			"--ios-language",
			"objc",
			"--android-language",
			"java",
			"--template",
			"app",
			"--overwrite",
			"--empty",
			".",
		]);
	});

	it("flutterCreate skips platform flags for templates that do not support platforms", async () => {
		const projectFolder = getRandomTempFolder();
		const runFlutterInFolder = sb.stub(privateApi.flutterCommands, "runFlutterInFolder").resolves({ exitCode: 0, stdout: "", stderr: "" });

		await setConfigForTest("dart", "offline", false);
		await setConfigForTest("dart", "flutterCreatePlatforms", ["android", "ios"]);
		await setConfigForTest("dart", "flutterCreateOrganization", undefined);
		await setConfigForTest("dart", "flutterCreateIOSLanguage", "objc");
		await setConfigForTest("dart", "flutterCreateAndroidLanguage", "kotlin");
		sb.stub(privateApi.flutterCapabilities, "supportsIOSLanguage").get(() => false);

		await vs.commands.executeCommand("_flutter.create", {
			packagePath: projectFolder,
			triggerData: { template: "module" },
		});

		assert.ok(runFlutterInFolder.calledOnce);
		assert.deepEqual(runFlutterInFolder.firstCall.args[1], [
			"create",
			"--template",
			"module",
			"--overwrite",
			".",
		]);
	});

	it("flutterCreate prefers triggerData platforms over stored defaults", async () => {
		const projectFolder = getRandomTempFolder();
		const runFlutterInFolder = sb.stub(privateApi.flutterCommands, "runFlutterInFolder").resolves({ exitCode: 0, stdout: "", stderr: "" });

		await setConfigForTest("dart", "offline", false);
		await setConfigForTest("dart", "flutterCreatePlatforms", ["android", "ios"]);
		await setConfigForTest("dart", "flutterCreateOrganization", undefined);
		await setConfigForTest("dart", "flutterCreateIOSLanguage", "swift");
		await setConfigForTest("dart", "flutterCreateAndroidLanguage", "kotlin");

		await vs.commands.executeCommand("_flutter.create", {
			packagePath: projectFolder,
			triggerData: { template: "app", platforms: ["web", "windows"] },
		});

		assert.ok(runFlutterInFolder.calledOnce);
		assert.deepEqual(runFlutterInFolder.firstCall.args[1], [
			"create",
			"--platforms",
			"web",
			"--platforms",
			"windows",
			"--template",
			"app",
			"--overwrite",
			".",
		]);
	});

	it("flutterCreate prefers the platform argument over triggerData platforms", async () => {
		const projectFolder = getRandomTempFolder();
		const runFlutterInFolder = sb.stub(privateApi.flutterCommands, "runFlutterInFolder").resolves({ exitCode: 0, stdout: "", stderr: "" });

		await setConfigForTest("dart", "offline", false);
		await setConfigForTest("dart", "flutterCreatePlatforms", ["android", "ios"]);
		await setConfigForTest("dart", "flutterCreateOrganization", undefined);
		await setConfigForTest("dart", "flutterCreateIOSLanguage", "swift");
		await setConfigForTest("dart", "flutterCreateAndroidLanguage", "kotlin");

		await vs.commands.executeCommand("_flutter.create", {
			packagePath: projectFolder,
			platform: "linux",
			triggerData: { template: "app", platforms: ["web"] },
		});

		assert.ok(runFlutterInFolder.calledOnce);
		assert.deepEqual(runFlutterInFolder.firstCall.args[1], [
			"create",
			"--platforms",
			"linux",
			"--template",
			"app",
			"--overwrite",
			"--empty",
			".",
		]);
	});

	it("flutterCreate prefers triggerData offline over stored defaults, including false", async () => {
		const projectFolder = getRandomTempFolder();
		const runFlutterInFolder = sb.stub(privateApi.flutterCommands, "runFlutterInFolder").resolves({ exitCode: 0, stdout: "", stderr: "" });

		// Stored defaults would enable offline mode, but the trigger file opts out.
		await setConfigForTest("dart", "offline", true);
		await setConfigForTest("dart", "flutterCreateOrganization", undefined);
		await setConfigForTest("dart", "flutterCreateIOSLanguage", "swift");
		await setConfigForTest("dart", "flutterCreateAndroidLanguage", "kotlin");

		await vs.commands.executeCommand("_flutter.create", {
			packagePath: projectFolder,
			triggerData: { template: "app", offline: false },
		});

		assert.ok(runFlutterInFolder.calledOnce);
		assert.ok(!runFlutterInFolder.firstCall.args[1].includes("--offline"));
	});

	it("flutterCreate uses triggerData offline when stored defaults do not enable it", async () => {
		const projectFolder = getRandomTempFolder();
		const runFlutterInFolder = sb.stub(privateApi.flutterCommands, "runFlutterInFolder").resolves({ exitCode: 0, stdout: "", stderr: "" });

		await setConfigForTest("dart", "offline", false);
		await setConfigForTest("dart", "flutterCreateOrganization", undefined);
		await setConfigForTest("dart", "flutterCreateIOSLanguage", "swift");
		await setConfigForTest("dart", "flutterCreateAndroidLanguage", "kotlin");

		await vs.commands.executeCommand("_flutter.create", {
			packagePath: projectFolder,
			triggerData: { template: "app", offline: true },
		});

		assert.ok(runFlutterInFolder.calledOnce);
		assert.ok(runFlutterInFolder.firstCall.args[1].includes("--offline"));
	});

	it("flutterCreate prefers triggerData organization and languages over stored defaults", async () => {
		const projectFolder = getRandomTempFolder();
		const runFlutterInFolder = sb.stub(privateApi.flutterCommands, "runFlutterInFolder").resolves({ exitCode: 0, stdout: "", stderr: "" });

		await setConfigForTest("dart", "offline", false);
		await setConfigForTest("dart", "flutterCreateOrganization", "com.stored");
		await setConfigForTest("dart", "flutterCreateIOSLanguage", "swift");
		await setConfigForTest("dart", "flutterCreateAndroidLanguage", "kotlin");
		sb.stub(privateApi.flutterCapabilities, "supportsIOSLanguage").get(() => true);

		await vs.commands.executeCommand("_flutter.create", {
			packagePath: projectFolder,
			triggerData: { template: "app", organization: "com.project", iosLanguage: "objc", androidLanguage: "java" },
		});

		assert.ok(runFlutterInFolder.calledOnce);
		assert.deepEqual(runFlutterInFolder.firstCall.args[1], [
			"create",
			"--org",
			"com.project",
			"--ios-language",
			"objc",
			"--android-language",
			"java",
			"--template",
			"app",
			"--overwrite",
			".",
		]);
	});

	it("flutterCreate prefers triggerData default languages and empty organization over stored defaults", async () => {
		const projectFolder = getRandomTempFolder();
		const runFlutterInFolder = sb.stub(privateApi.flutterCommands, "runFlutterInFolder").resolves({ exitCode: 0, stdout: "", stderr: "" });

		await setConfigForTest("dart", "offline", false);
		await setConfigForTest("dart", "flutterCreateOrganization", "com.stored");
		await setConfigForTest("dart", "flutterCreateIOSLanguage", "objc");
		await setConfigForTest("dart", "flutterCreateAndroidLanguage", "java");
		sb.stub(privateApi.flutterCapabilities, "supportsIOSLanguage").get(() => true);

		await vs.commands.executeCommand("_flutter.create", {
			packagePath: projectFolder,
			triggerData: { template: "app", organization: "", iosLanguage: "swift", androidLanguage: "kotlin" },
		});

		assert.ok(runFlutterInFolder.calledOnce);
		assert.deepEqual(runFlutterInFolder.firstCall.args[1], [
			"create",
			"--template",
			"app",
			"--overwrite",
			".",
		]);
	});

	it("flutterCreate prompts for a Flutter folder when packagePath is omitted", async () => {
		stubNoActiveEditors();
		const targetFolder = fsPath(flutterHelloWorldExampleFolder);
		const runFlutterInFolder = sb.stub(privateApi.flutterCommands, "runFlutterInFolder").resolves({ exitCode: 0, stdout: "", stderr: "" });
		const showQuickPick = stubFolderQuickPick('Select the folder to run "flutter create" in', targetFolder);

		await vs.commands.executeCommand("_flutter.create", { triggerData: { template: "app" } });

		assert.ok(showQuickPick.calledOnce);
		assert.ok(runFlutterInFolder.calledOnce);
		assert.equal(runFlutterInFolder.firstCall.args[0], targetFolder);
		assert.equal(runFlutterInFolder.firstCall.args[1][0], "create");
	});

	it("flutterCreate does nothing when packagePath is omitted and folder selection is cancelled", async () => {
		stubNoActiveEditors();
		const runFlutterInFolder = sb.stub(privateApi.flutterCommands, "runFlutterInFolder").resolves(undefined);
		const showQuickPick = stubFolderQuickPick('Select the folder to run "flutter create" in', undefined);

		await vs.commands.executeCommand("_flutter.create", {});

		assert.ok(showQuickPick.calledOnce);
		assert.ok(runFlutterInFolder.notCalled);
	});

	it("writeDefaultLaunchJson writes the default launch.json when one does not exist", () => {
		const projectFolder = getRandomTempFolder();

		privateApi.flutterCommands.writeDefaultLaunchJson(projectFolder);

		const launchJsonPath = path.join(projectFolder, ".vscode", "launch.json");
		assert.equal(fs.readFileSync(launchJsonPath, "utf8"), defaultLaunchJson);
	});

	it("getFlutterTemplates includes the skeleton template when supported", () => {
		sb.stub(privateApi.flutterCapabilities, "supportsSkeleton").get(() => true);

		const templates = privateApi.flutterCommands.getFlutterTemplates() as Array<{ label: string }>;

		assert.ok(templates.some((template) => template.label === "Skeleton Application"));
	});

	it("getFlutterTemplates omits the skeleton template when unsupported", () => {
		sb.stub(privateApi.flutterCapabilities, "supportsSkeleton").get(() => false);

		const templates = privateApi.flutterCommands.getFlutterTemplates() as Array<{ label: string }>;

		assert.ok(!templates.some((template) => template.label === "Skeleton Application"));
	});

	it("getFlutterCreateSettingsEditMetadata exposes the draft flutter create settings", async () => {
		await setConfigForTest("dart", "flutterCreateOrganization", undefined);
		await setConfigForTest("dart", "flutterCreateAndroidLanguage", "kotlin");
		await setConfigForTest("dart", "flutterCreateIOSLanguage", "swift");
		await setConfigForTest("dart", "offline", false);
		await setConfigForTest("dart", "flutterCreatePlatforms", undefined);

		const draft: FlutterCreateSettingsDraft = {
			androidLanguage: "kotlin",
			iosLanguage: "swift",
			offline: false,
			platforms: undefined,
			saveChangesAsDefaults: false,
		};
		const settings = privateApi.flutterCommands.getFlutterCreateSettingsEditMetadata(draft);
		const organizationSetting = settings[0] as Extract<PickableSetting, { settingKind: "STRING" | "ENUM" }>;
		const platformsSetting = settings[4] as Extract<PickableSetting, { settingKind: "MULTI_ENUM" }>;
		const applyToSetting = settings[6] as Extract<PickableSetting, { settingKind: "TOGGLE" }>;

		assert.equal(settings.length, 7);
		assert.deepEqual(settings.map((setting) => setting.label), [
			"Organization",
			"Android Language",
			"iOS Language",
			"Offline Mode",
			"Platforms",
			"",
			"Apply changes to",
		]);
		assert.equal(settings[5].kind, vs.QuickPickItemKind.Separator);
		assert.equal(organizationSetting.settingKind, "STRING");
		assert.equal(organizationSetting.currentValue, "com.example");
		assert.equal(platformsSetting.settingKind, "MULTI_ENUM");
		assert.equal(platformsSetting.description, "all");
		assert.deepEqual(platformsSetting.currentValue, flutterCreateAvailablePlatforms);
		assert.deepEqual(platformsSetting.enumValues, flutterCreateAvailablePlatforms);
		assert.equal(applyToSetting.currentValue, "this project only");

		// Edits update the in-memory draft only; VS Code settings are untouched.
		await organizationSetting.setValue("com.example.changed");
		await platformsSetting.setValue([...flutterCreateAvailablePlatforms]);
		await applyToSetting.setValue();

		assert.equal(draft.organization, "com.example.changed");
		assert.deepEqual(draft.platforms, flutterCreateAvailablePlatforms);
		assert.equal(draft.saveChangesAsDefaults, true);
		await applyToSetting.setValue();
		assert.equal(draft.saveChangesAsDefaults, false);
		assert.equal(vs.workspace.getConfiguration("dart").get("flutterCreateOrganization"), null);
		assert.equal(vs.workspace.getConfiguration("dart").inspect("flutterCreatePlatforms")?.globalValue, undefined);
	});

	describe("settings editor", () => {
		function newDraft(overrides?: Partial<FlutterCreateSettingsDraft>): FlutterCreateSettingsDraft {
			return {
				androidLanguage: "kotlin",
				iosLanguage: "swift",
				offline: false,
				platforms: undefined,
				saveChangesAsDefaults: false,
				...overrides,
			};
		}

		it("updates the organization in the draft without persisting", async () => {
			const projectFolder = getRandomTempFolder();
			await setConfigForTest("dart", "flutterCreateOrganization", undefined);
			const draft = newDraft();
			stubCreateInputBoxActions([
				{ kind: "settings" },
				{ kind: "accept", value: "valid_project" },
			]);
			stubCreateQuickPickActions([
				{ kind: "top-level-setting", label: "Organization" },
				{ kind: "cancel" },
			]);
			const showInputBox = sb.stub(vs.window, "showInputBox").resolves("com.example.changed");

			const result = await privateApi.flutterCommands.promptForNameWithSettings("valid_project", projectFolder, draft);

			assert.equal(result.name, "valid_project");
			assert.equal(result.openedSettingsEditor, true);
			assert.ok(showInputBox.calledOnce);
			assert.equal(draft.organization, "com.example.changed");
			// The edit is project-scoped: the stored default is untouched.
			assert.equal(vs.workspace.getConfiguration("dart").get("flutterCreateOrganization"), null);
		});

		it("updates enum settings in the draft without persisting", async () => {
			const projectFolder = getRandomTempFolder();
			await setConfigForTest("dart", "flutterCreateAndroidLanguage", "kotlin");
			await setConfigForTest("dart", "flutterCreateIOSLanguage", "swift");
			const draft = newDraft();
			stubCreateInputBoxActions([
				{ kind: "settings" },
				{ kind: "accept", value: "enum_project" },
			]);
			stubCreateQuickPickActions([
				{ kind: "top-level-setting", label: "Android Language" },
				{ kind: "enum", label: "java" },
				{ kind: "top-level-setting", label: "iOS Language" },
				{ kind: "enum", label: "objc" },
				{ kind: "cancel" },
			]);

			const result = await privateApi.flutterCommands.promptForNameWithSettings("enum_project", projectFolder, draft);

			assert.equal(result.name, "enum_project");
			assert.equal(draft.androidLanguage, "java");
			assert.equal(draft.iosLanguage, "objc");
			assert.equal(vs.workspace.getConfiguration("dart").get("flutterCreateAndroidLanguage"), "kotlin");
			assert.equal(vs.workspace.getConfiguration("dart").get("flutterCreateIOSLanguage"), "swift");
		});

		it("updates boolean settings in the draft without persisting", async () => {
			const projectFolder = getRandomTempFolder();
			await setConfigForTest("dart", "offline", false);
			const draft = newDraft();
			stubCreateInputBoxActions([
				{ kind: "settings" },
				{ kind: "accept", value: "offline_project" },
			]);
			stubCreateQuickPickActions([
				{ kind: "top-level-setting", label: "Offline Mode" },
				{ kind: "cancel" },
			]);
			const showQuickPick = sb.stub(vs.window, "showQuickPick").resolves({ label: "enable" } satisfies vs.QuickPickItem);

			const result = await privateApi.flutterCommands.promptForNameWithSettings("offline_project", projectFolder, draft);

			assert.equal(result.name, "offline_project");
			assert.ok(showQuickPick.calledOnce);
			assert.equal(draft.offline, true);
			assert.equal(vs.workspace.getConfiguration("dart").get("offline"), false);
		});

		it("updates multi-enum settings in the draft without persisting", async () => {
			const projectFolder = getRandomTempFolder();
			await setConfigForTest("dart", "flutterCreatePlatforms", undefined);
			const draft = newDraft();
			stubCreateInputBoxActions([
				{ kind: "settings" },
				{ kind: "accept", value: "platform_project" },
			]);
			stubCreateQuickPickActions([
				{ kind: "top-level-setting", label: "Platforms" },
				{ kind: "multi", labels: ["android", "web"] },
				{ kind: "cancel" },
			]);

			const result = await privateApi.flutterCommands.promptForNameWithSettings("platform_project", projectFolder, draft);

			assert.equal(result.name, "platform_project");
			assert.deepEqual(draft.platforms, ["android", "web"]);
			assert.equal(vs.workspace.getConfiguration("dart").get("flutterCreatePlatforms"), null);
		});

		it("toggles 'Apply changes to' in the draft without persisting", async () => {
			const projectFolder = getRandomTempFolder();
			const draft = newDraft();
			stubCreateInputBoxActions([
				{ kind: "settings" },
				{ kind: "accept", value: "toggle_project" },
			]);
			stubCreateQuickPickActions([
				{ kind: "top-level-setting", label: "Apply changes to" },
				{ kind: "cancel" },
			]);

			const result = await privateApi.flutterCommands.promptForNameWithSettings("toggle_project", projectFolder, draft);

			assert.equal(result.name, "toggle_project");
			assert.equal(draft.saveChangesAsDefaults, true);
		});

		it("treats accepting the platforms setting with nothing selected as a cancel", async () => {
			const projectFolder = getRandomTempFolder();
			const draft = newDraft({ platforms: ["ios"] });
			stubCreateInputBoxActions([
				{ kind: "settings" },
				{ kind: "accept", value: "empty_platform_project" },
			]);
			stubCreateQuickPickActions([
				{ kind: "top-level-setting", label: "Platforms" },
				// Accept with an empty selection: requireSelection treats this as a
				// cancel, returning to the settings menu where we then cancel out.
				{ kind: "multi", labels: [] },
				{ kind: "cancel" },
			]);

			const result = await privateApi.flutterCommands.promptForNameWithSettings("empty_platform_project", projectFolder, draft);

			assert.equal(result.name, "empty_platform_project");
			// The empty accept was rejected, so the draft keeps its previous value.
			assert.deepEqual(draft.platforms, ["ios"]);
		});

		it("does not update draft values when cancelling enum or multi-enum sub-pickers", async () => {
			const projectFolder = getRandomTempFolder();
			const draft = newDraft({ androidLanguage: "kotlin", platforms: ["ios"] });
			const setValueSpies: sinon.SinonSpy[] = [];
			const origGetMetadata = privateApi.flutterCommands.getFlutterCreateSettingsEditMetadata.bind(privateApi.flutterCommands);
			sb.stub(privateApi.flutterCommands, "getFlutterCreateSettingsEditMetadata").callsFake((d) =>
				origGetMetadata(d).map((item) => {
					if ("settingKind" in item && (item.label === "Android Language" || item.label === "Platforms"))
						setValueSpies.push(sb.spy(item, "setValue"));
					return item;
				}),
			);
			stubCreateInputBoxActions([
				{ kind: "settings" },
				{ kind: "accept", value: "cancelled_subpicker_project" },
			]);
			stubCreateQuickPickActions([
				{ kind: "top-level-setting", label: "Android Language" },
				{ kind: "cancel" },
				{ kind: "top-level-setting", label: "Platforms" },
				{ kind: "cancel" },
				{ kind: "cancel" },
			]);

			const result = await privateApi.flutterCommands.promptForNameWithSettings("cancelled_subpicker_project", projectFolder, draft);

			assert.equal(result.name, "cancelled_subpicker_project");
			assert.equal(result.openedSettingsEditor, true);
			assert.ok(setValueSpies.length > 0);
			assert.ok(setValueSpies.every((spy) => spy.notCalled));
			assert.equal(draft.androidLanguage, "kotlin");
			assert.deepEqual(draft.platforms, ["ios"]);
		});

		it("continues after cancelling the settings editor", async () => {
			const projectFolder = getRandomTempFolder();
			const draft = newDraft();
			stubCreateInputBoxActions([
				{ kind: "settings" },
				{ kind: "accept", value: "cancel_project" },
			]);
			stubCreateQuickPickActions([{ kind: "cancel" }]);

			const result = await privateApi.flutterCommands.promptForNameWithSettings("cancel_project", projectFolder, draft);

			assert.equal(result.name, "cancel_project");
			assert.equal(result.openedSettingsEditor, true);
		});
	});

	describe("createFlutterProject", () => {
		it("aborts when template selection is cancelled", async () => {
			sb.stub(vs.window, "showQuickPick").resolves(undefined);
			const showOpenDialog = sb.stub(vs.window, "showOpenDialog");
			const openFolder = stubOpenFolder();

			const result = await vs.commands.executeCommand("flutter.createProject");

			assert.equal(result, undefined);
			assert.ok(showOpenDialog.notCalled);
			assert.ok(openFolder.notCalled);
		});

		it("aborts when parent folder selection is cancelled", async () => {
			sb.stub(vs.window, "showQuickPick").resolves({ label: "Application", template: { id: "app" } });
			sb.stub(vs.window, "showOpenDialog").resolves(undefined);
			const openFolder = stubOpenFolder();

			const result = await vs.commands.executeCommand("flutter.createProject");

			assert.equal(result, undefined);
			assert.ok(openFolder.notCalled);
		});

		it("shows an error and aborts when the target project folder already exists", async () => {
			const parentFolder = getRandomTempFolder();
			const existingFolder = path.join(parentFolder, "existing_app");
			fs.mkdirSync(existingFolder);
			sb.stub(vs.window, "showQuickPick").resolves({ label: "Package", template: { id: "package" } });
			sb.stub(vs.window, "showOpenDialog").resolves([vs.Uri.file(parentFolder)]);
			// Stub promptForNameWithSettings directly because input validation rejects existing folders.
			sb.stub(privateApi.flutterCommands, "promptForNameWithSettings").resolves({ name: "existing_app", openedSettingsEditor: false });
			const showErrorMessage = sb.stub(vs.window, "showErrorMessage").resolves(undefined);
			const openFolder = stubOpenFolder();

			const result = await vs.commands.executeCommand("flutter.createProject");

			assert.equal(result, undefined);
			assert.ok(showErrorMessage.calledOnceWithExactly(`A folder named existing_app already exists in ${parentFolder}`));
			assert.ok(openFolder.notCalled);
			assert.equal(fs.existsSync(path.join(existingFolder, FLUTTER_CREATE_PROJECT_TRIGGER_FILE)), false);
		});

		it("writes dart.flutterSdkPath to .vscode/settings.json when workspaceFlutterSdkPath is configured", async () => {
			const parentFolder = getRandomTempFolder();
			const customFlutterSdk = fixPath("/fake/custom-flutter-sdk");
			sb.stub(privateApi.config, "workspaceFlutterSdkPath").get(() => customFlutterSdk);
			sb.stub(vs.window, "showQuickPick").resolves({ label: "Package", template: { id: "package" } });
			sb.stub(vs.window, "showOpenDialog").resolves([vs.Uri.file(parentFolder)]);
			stubCreateInputBoxActions([{ kind: "accept", value: "custom_sdk_app" }]);
			const openFolder = stubOpenFolder();

			const projectUri = await vs.commands.executeCommand<vs.Uri | undefined>("flutter.createProject");

			const expectedProjectFolder = path.join(parentFolder, "custom_sdk_app");
			assert.ok(projectUri);
			assert.equal(fsPath(projectUri), expectedProjectFolder);
			assert.ok(openFolder.calledOnce);
			assert.equal(fs.existsSync(path.join(expectedProjectFolder, FLUTTER_CREATE_PROJECT_TRIGGER_FILE)), true);
			const settings = JSON.parse(fs.readFileSync(path.join(expectedProjectFolder, ".vscode", "settings.json"), "utf8")) as Record<string, string>;
			assert.deepEqual(settings, { "dart.flutterSdkPath": customFlutterSdk });
		});
	});

	describe("createFlutterSampleProject", () => {
		it("shows an error when retrieving Flutter documentation snippets fails", async () => {
			const spawn = ChildProcessSpawnStub.flutterCreateListSamples({ exitCode: 1, stderr: "list-samples failed" });
			const showErrorMessage = sb.stub(vs.window, "showErrorMessage").resolves(undefined);
			const showQuickPick = sb.stub(vs.window, "showQuickPick");
			const openFolder = stubOpenFolder();

			const result = await vs.commands.executeCommand("_dart.flutter.createSampleProject");

			assert.equal(result, undefined);
			assert.equal(spawn.calls.length, 1);
			assert.ok(showErrorMessage.calledOnceWithExactly("Unable to retrieve Flutter documentation snippets"));
			assert.ok(showQuickPick.notCalled);
			assert.ok(openFolder.notCalled);
		});

		it("shows sorted snippets with stripped markdown and aborts when selection is cancelled", async () => {
			const snippets = [
				{
					description: "A [text](https://example.com) button.",
					element: "TextButton",
					file: "material.TextButton.1.dart",
					id: "material.TextButton.1",
					library: "material",
					package: "flutter",
					sourceLine: 20,
					sourcePath: "lib/src/material/text_button.dart",
				},
				{
					description: "An [AppBar] sample.",
					element: "AppBar",
					file: "material.AppBar.1.dart",
					id: "material.AppBar.1",
					library: "material",
					package: "flutter",
					sourceLine: 10,
					sourcePath: "lib/src/material/app_bar.dart",
				},
			];
			let capturedOutputPath: string | undefined;
			const spawn = ChildProcessSpawnStub.flutterCreateListSamples((outputPath) => {
				capturedOutputPath = outputPath;
				if (!outputPath)
					return { exitCode: 1 };
				fs.writeFileSync(outputPath, JSON.stringify(snippets));
				return { exitCode: 0 };
			});
			const showQuickPick = sb.stub(vs.window, "showQuickPick").resolves(undefined);
			const openFolder = stubOpenFolder();

			const result = await vs.commands.executeCommand("_dart.flutter.createSampleProject");

			assert.equal(result, undefined);
			assert.equal(spawn.calls.length, 1);
			assert.ok(capturedOutputPath, "Expected --list-samples output path argument");
			assert.ok(showQuickPick.calledOnce);
			const items = showQuickPick.firstCall.args[0] as vs.QuickPickItem[];
			assert.deepEqual(items.map((item) => item.label), ["AppBar", "TextButton"]);
			assert.deepEqual(items.map((item) => item.description), ["flutter/material", "flutter/material"]);
			assert.deepEqual(items.map((item) => item.detail), ["An AppBar sample.", "A text button."]);
			assert.ok(openFolder.notCalled);
		});
	});
});
