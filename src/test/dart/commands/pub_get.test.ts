import { strict as assert } from "assert";
import * as fs from "fs";
import * as path from "path";
import * as sinon from "sinon";
import * as vs from "vscode";
import { tenSecondsInMs } from "../../../shared/constants";
import { PromiseCompleter } from "../../../shared/utils";
import { fsPath } from "../../../shared/utils/fs";
import { activate, defer, delay, getRandomTempFolder, helloWorldFolder, helloWorldPubspec, openFile, privateApi, sb, setConfigForTest, setTestContent, waitForResult } from "../../helpers";

describe("pub get", () => {
	before("activate", () => activate());
	before("skip if Pub issue", function () {
		if (privateApi.dartCapabilities.hasPackageConfigTimestampIssue)
			this.skip();
	});

	describe("handlePubspecChange", () => {
		// These tests run before any test that saves a pubspec in the editor below, so
		// no prior manual save reason can cause the build-folder check to be skipped.

		function pubspecIn(relativeDir: string): vs.Uri {
			return vs.Uri.file(path.join(fsPath(helloWorldFolder), relativeDir, "pubspec.yaml"));
		}

		it("does not fetch when pub is disabled", async () => {
			await setConfigForTest("dart", "enablePub", false);
			const fetchPackagesOrPrompt = sb.stub(privateApi.packageCommands, "fetchPackagesOrPrompt").resolves();
			const infoLogs = sb.spy(privateApi.logger, "info");

			privateApi.packageCommands.handlePubspecChange(helloWorldPubspec);

			assert.ok(infoLogs.getCalls().every((call) => !String(call.args[0]).includes("was modified")));
			assert.ok(fetchPackagesOrPrompt.notCalled);
		});

		it("ignores pubspecs in hidden folders", () => {
			const fetchPackagesOrPrompt = sb.stub(privateApi.packageCommands, "fetchPackagesOrPrompt").resolves();
			const infoLogs = sb.spy(privateApi.logger, "info");

			privateApi.packageCommands.handlePubspecChange(pubspecIn(".hidden"));

			assert.ok(infoLogs.getCalls().some((call) => String(call.args[0]).includes("Skipping pubspec change for ignored folder")));
			assert.ok(fetchPackagesOrPrompt.notCalled);
		});

		it("ignores pubspecs in build folders that were not saved in the editor", () => {
			const fetchPackagesOrPrompt = sb.stub(privateApi.packageCommands, "fetchPackagesOrPrompt").resolves();
			const infoLogs = sb.spy(privateApi.logger, "info");

			privateApi.packageCommands.handlePubspecChange(pubspecIn("build"));

			assert.ok(infoLogs.getCalls().some((call) => String(call.args[0]).includes("Skipping pubspec change for ignored folder")));
			assert.ok(fetchPackagesOrPrompt.notCalled);
		});

		it("does not fetch when automatic pub get is disabled", async () => {
			await setConfigForTest("dart", "runPubGetOnPubspecChanges", "never");
			const fetchPackagesOrPrompt = sb.stub(privateApi.packageCommands, "fetchPackagesOrPrompt").resolves();
			const infoLogs = sb.spy(privateApi.logger, "info");

			privateApi.packageCommands.handlePubspecChange(helloWorldPubspec);

			assert.ok(infoLogs.getCalls().some((call) => String(call.args[0]).includes('Automatically running "pub get" is disabled')));
			assert.ok(fetchPackagesOrPrompt.notCalled);
		});

		it("does not fetch when the workspace suppresses automatic pub", () => {
			sb.stub(privateApi.workspaceContext, "config").value({ ...privateApi.workspaceContext.config, disableAutomaticPub: true });
			const fetchPackagesOrPrompt = sb.stub(privateApi.packageCommands, "fetchPackagesOrPrompt").resolves();
			const infoLogs = sb.spy(privateApi.logger, "info");

			privateApi.packageCommands.handlePubspecChange(helloWorldPubspec);

			assert.ok(infoLogs.getCalls().some((call) => String(call.args[0]).includes('Workspace suppresses automatic "pub"')));
			assert.ok(fetchPackagesOrPrompt.notCalled);
		});

		it("does not fetch while project creation is in progress", () => {
			privateApi.commandState.numProjectCreationsInProgress++;
			defer("Reset project creation count", () => privateApi.commandState.numProjectCreationsInProgress--);
			const fetchPackagesOrPrompt = sb.stub(privateApi.packageCommands, "fetchPackagesOrPrompt").resolves();
			const infoLogs = sb.spy(privateApi.logger, "info");

			privateApi.packageCommands.handlePubspecChange(helloWorldPubspec);

			assert.ok(infoLogs.getCalls().some((call) => String(call.args[0]).includes("Skipping package fetch because project creation is in progress")));
			assert.ok(fetchPackagesOrPrompt.notCalled);
		});
	});

	describe("runPubGetWithRelatives", () => {
		const root = fsPath(helloWorldFolder);
		const app = path.join(root, "app");
		const appExample = path.join(app, "example");
		const appWeb = path.join(root, "app_web");
		const appWebExample = path.join(appWeb, "example");
		const allProjectFolders = [root, app, appExample, appWeb, appWebExample];

		async function collectPubGetPaths(mode: "none" | "above" | "below" | "both", triggeredFolder: string): Promise<string[]> {
			sb.stub(privateApi.config, "runPubGetOnNestedProjects").get(() => mode);
			const executeCommand = sb.stub(vs.commands, "executeCommand").callThrough();
			const getPackagesCommand = executeCommand.withArgs("dart.getPackages", sinon.match.any).resolves();

			await privateApi.packageCommands.runPubGetWithRelatives(allProjectFolders, vs.Uri.file(triggeredFolder));

			assert.ok(getPackagesCommand.calledOnce);
			return (getPackagesCommand.args[0][1] as vs.Uri[]).map((u) => fsPath(u));
		}

		it("fetches only the triggered project when set to 'none'", async () => {
			const paths = await collectPubGetPaths("none", app);
			assert.deepStrictEqual(paths, [app]);
		});

		it("fetches ancestor projects without matching sibling prefix folders when set to 'above'", async () => {
			const paths = await collectPubGetPaths("above", appWeb);
			assert.deepStrictEqual(paths, [appWeb, root]);
		});

		it("fetches ancestors of nested siblings without matching sibling prefix folders when set to 'above'", async () => {
			const paths = await collectPubGetPaths("above", appWebExample);
			assert.deepStrictEqual(paths, [appWebExample, root, appWeb]);
		});

		it("fetches descendant projects without matching sibling prefix folders when set to 'below'", async () => {
			const paths = await collectPubGetPaths("below", app);
			assert.deepStrictEqual(paths, [app, appExample]);
		});

		it("fetches ancestor and descendant projects without matching sibling prefix folders when set to 'both'", async () => {
			const paths = await collectPubGetPaths("both", app);
			assert.deepStrictEqual(paths, [app, root, appExample]);
		});

		it("fetches ancestors and descendants of a sibling prefix folder without matching the shorter sibling when set to 'both'", async () => {
			const paths = await collectPubGetPaths("both", appWeb);
			assert.deepStrictEqual(paths, [appWeb, root, appWebExample]);
		});
	});

	describe("fetchPackagesOrPrompt", () => {
		beforeEach("wait for any in-progress package fetch to finish", async () => {
			// A startup package check prompt can hold isFetchingPackages for tenSecondsInMs if
			// hello_world/pubspec.yaml is newer than package_config.json.
			const workspaceFoldersStub = sb.stub(vs.workspace, "workspaceFolders").value([]);
			const infoLogs = sb.spy(privateApi.logger, "info");
			await waitForResult(async () => {
				infoLogs.resetHistory();
				await privateApi.packageCommands.fetchPackagesOrPrompt(undefined);
				return !infoLogs.getCalls().some((call) => String(call.args[0]).includes("Already running pub get, skipping!"));
			}, "in-progress package fetch did not finish", tenSecondsInMs + 2000);
			workspaceFoldersStub.restore();
			infoLogs.restore();
		});

		function setupIsolatedWorkspace(projects: Array<{ name: string; packageConfig?: string }>): void {
			const root = fsPath(vs.Uri.file(getRandomTempFolder()));
			for (const project of projects) {
				const projectDir = path.join(root, project.name);
				const pubspecPath = path.join(projectDir, "pubspec.yaml");
				fs.mkdirSync(projectDir, { recursive: true });
				fs.writeFileSync(pubspecPath, `name: ${project.name}\ndependencies:\n`);
				if (project.packageConfig !== undefined) {
					const packageConfigPath = path.join(projectDir, ".dart_tool", "package_config.json");
					fs.mkdirSync(path.dirname(packageConfigPath), { recursive: true });
					fs.writeFileSync(packageConfigPath, project.packageConfig);
					// Ensure package_config.json is newer than pubspec.yaml so status reflects generatorVersion.
					const past = new Date(Date.now() - 60_000);
					fs.utimesSync(pubspecPath, past, past);
				}
			}
			sb.stub(vs.workspace, "workspaceFolders").value([{ index: 0, name: path.basename(root), uri: vs.Uri.file(root) }]);
			privateApi.clearCaches();
			defer("clear caches", () => privateApi.clearCaches());
		}

		it("does nothing when pub is disabled", async () => {
			await setConfigForTest("dart", "enablePub", false);
			setupIsolatedWorkspace([{ name: "pkg1" }]);
			const showInformationMessage = sb.stub(vs.window, "showInformationMessage").resolves(undefined);
			const runPubGetWithRelatives = sb.stub(privateApi.packageCommands, "runPubGetWithRelatives").resolves();
			const infoLogs = sb.spy(privateApi.logger, "info");

			await privateApi.packageCommands.fetchPackagesOrPrompt(helloWorldFolder, { alwaysPrompt: true, upgradeOnSdkChange: true });

			assert.ok(infoLogs.getCalls().every((call) => !String(call.args[0]).includes("Found pub status for")));
			assert.ok(showInformationMessage.notCalled);
			assert.ok(runPubGetWithRelatives.notCalled);
		});

		it("prompts to run pub upgrade when upgradeOnSdkChange is set and a project has an older SDK version", async () => {
			setupIsolatedWorkspace([
				{ name: "pkg_old_sdk", packageConfig: JSON.stringify({ generatorVersion: "1.0.0" }) },
			]);
			const showInformationMessage = sb.stub(vs.window, "showInformationMessage").resolves(undefined);
			const runPubGetWithRelatives = sb.stub(privateApi.packageCommands, "runPubGetWithRelatives").resolves();

			await privateApi.packageCommands.fetchPackagesOrPrompt(undefined, { alwaysPrompt: true, upgradeOnSdkChange: true });

			assert.ok(showInformationMessage.calledOnce);
			assert.ok(String(showInformationMessage.firstCall.args[0]).startsWith("Your SDK has been updated since you last fetched packages for "));
			assert.equal(showInformationMessage.firstCall.args[1], "Run 'pub upgrade'");
			assert.ok(runPubGetWithRelatives.notCalled);
		});

		it("downgrades to a prompt when multiple projects are out of sync and skips concurrent calls", async () => {
			setupIsolatedWorkspace([{ name: "pkg1" }, { name: "pkg2" }]);
			const completer = new PromiseCompleter<string | undefined>();
			const showInformationMessage = sb.stub(vs.window, "showInformationMessage").returns(completer.promise);
			const runPubGetWithRelatives = sb.stub(privateApi.packageCommands, "runPubGetWithRelatives").resolves();
			const infoLogs = sb.spy(privateApi.logger, "info");

			const first = privateApi.packageCommands.fetchPackagesOrPrompt(undefined);
			defer("finish first fetch", async () => {
				completer.resolve(undefined);
				await first;
			});
			await waitForResult(() => showInformationMessage.calledOnce);

			await privateApi.packageCommands.fetchPackagesOrPrompt(undefined);
			assert.ok(infoLogs.getCalls().some((call) => String(call.args[0]).includes("Already running pub get, skipping!")));
			assert.ok(showInformationMessage.calledOnce);

			completer.resolve(undefined);
			await first;

			assert.equal(showInformationMessage.firstCall.args[1], "Run 'pub get'");
			assert.ok(runPubGetWithRelatives.notCalled);
		});
	});

	it("runs automatically when pubspec is saved", async () => {
		const fetchPackagesOrPrompt = sb.stub(privateApi.packageCommands, "fetchPackagesOrPrompt").withArgs(sinon.match.any, sinon.match.any).resolves();

		const editor = await openFile(helloWorldPubspec);
		const doc = editor.document;
		await setTestContent(doc.getText() + " # test");
		await doc.save();

		// Allow a short time for the command to be called because this is now a
		// file system watcher.
		await waitForResult(() => fetchPackagesOrPrompt.calledOnce);
	});

	it("does not run automatically if disabled", async () => {
		await setConfigForTest("dart", "runPubGetOnPubspecChanges", false);

		const fetchPackagesOrPrompt = sb.stub(privateApi.packageCommands, "fetchPackagesOrPrompt").withArgs(sinon.match.any, sinon.match.any).resolves();

		const editor = await openFile(helloWorldPubspec);
		const doc = editor.document;
		await setTestContent(doc.getText() + " # test");
		await doc.save();

		// Wait for 500ms then ensure it still hadn't run.
		await delay(500);
		assert.ok(!fetchPackagesOrPrompt.called);
	});

	it("runs delayed when pubspec is auto-saved", async () => {
		await setConfigForTest("files", "autoSave", "afterDelay");
		await setConfigForTest("files", "autoSaveDelay", 500);

		const fetchPackagesOrPrompt = sb.stub(privateApi.packageCommands, "fetchPackagesOrPrompt").withArgs(sinon.match.any, sinon.match.any).resolves();

		const editor = await openFile(helloWorldPubspec);
		const doc = editor.document;
		await setTestContent(doc.getText() + " # test");

		// Wait for 300ms and ensure it wasn't called.
		await delay(300);
		assert.ok(!fetchPackagesOrPrompt.called);

		// Wait another 300ms and make another change to test debouncing.
		await delay(300);
		await setTestContent(doc.getText() + " # test");

		// Wait for 600ms and ensure it still wasn't called (because it was pushed back to 1.5sec again).
		await delay(600);
		assert.ok(!fetchPackagesOrPrompt.called);

		// Wait for it to be called.
		await waitForResult(() => fetchPackagesOrPrompt.calledOnce);
	});
});
