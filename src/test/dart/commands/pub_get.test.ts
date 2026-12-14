import { strict as assert } from "assert";
import * as path from "path";
import * as sinon from "sinon";
import * as vs from "vscode";
import { fsPath } from "../../../shared/utils/fs";
import { ChildProcessSpawnStub } from "../../mocks/child_process_spawn_stub";
import { activate, defer, delay, helloWorldFolder, helloWorldPubspec, openFile, privateApi, sb, setConfigForTest, setTestContent, tryDelete, waitForResult } from "../../helpers";

describe("pub get", () => {
	before("activate", () => activate());
	before("skip if Pub issue", function () {
		if (privateApi.dartCapabilities.hasPackageConfigTimestampIssue)
			this.skip();
	});

	function pubspecIn(relativeDir: string): vs.Uri {
		return vs.Uri.file(path.join(fsPath(helloWorldFolder), relativeDir, "pubspec.yaml"));
	}

	describe("handlePubspecChange", () => {
		// These tests run before any test that saves a pubspec in the editor below, so
		// no prior manual save reason can cause the build-folder check to be skipped.

		it("ignores pubspecs in hidden folders", () => {
			const fetchPackagesOrPrompt = sb.stub(privateApi.pubStatusManager, "fetchPackagesOrPrompt").resolves();
			const infoLogs = sb.spy(privateApi.logger, "info");

			privateApi.pubStatusManager.handlePubspecChange(pubspecIn(".hidden"));

			assert.ok(infoLogs.getCalls().some((call) => String(call.args[0]).includes("Skipping pubspec change for ignored folder")));
			assert.ok(fetchPackagesOrPrompt.notCalled);
		});

		it("ignores pubspecs in build folders that were not saved in the editor", () => {
			const fetchPackagesOrPrompt = sb.stub(privateApi.pubStatusManager, "fetchPackagesOrPrompt").resolves();
			const infoLogs = sb.spy(privateApi.logger, "info");

			privateApi.pubStatusManager.handlePubspecChange(pubspecIn("build"));

			assert.ok(infoLogs.getCalls().some((call) => String(call.args[0]).includes("Skipping pubspec change for ignored folder")));
			assert.ok(fetchPackagesOrPrompt.notCalled);
		});

		it("does not fetch when automatic pub get is disabled", async () => {
			await setConfigForTest("dart", "runPubGetOnPubspecChanges", "never");
			const fetchPackagesOrPrompt = sb.stub(privateApi.pubStatusManager, "fetchPackagesOrPrompt").resolves();
			const infoLogs = sb.spy(privateApi.logger, "info");

			privateApi.pubStatusManager.handlePubspecChange(helloWorldPubspec);

			assert.ok(infoLogs.getCalls().some((call) => String(call.args[0]).includes('Automatically running "pub get" is disabled')));
			assert.ok(fetchPackagesOrPrompt.notCalled);
		});

		it("does not fetch when the workspace suppresses automatic pub", () => {
			sb.stub(privateApi.workspaceContext, "config").value({ ...privateApi.workspaceContext.config, disableAutomaticPub: true });
			const fetchPackagesOrPrompt = sb.stub(privateApi.pubStatusManager, "fetchPackagesOrPrompt").resolves();
			const infoLogs = sb.spy(privateApi.logger, "info");

			privateApi.pubStatusManager.handlePubspecChange(helloWorldPubspec);

			assert.ok(infoLogs.getCalls().some((call) => String(call.args[0]).includes('Workspace suppresses automatic "pub"')));
			assert.ok(fetchPackagesOrPrompt.notCalled);
		});

		it("does not fetch while project creation is in progress", () => {
			privateApi.commandState.numProjectCreationsInProgress++;
			defer("Reset project creation count", () => privateApi.commandState.numProjectCreationsInProgress--);
			const fetchPackagesOrPrompt = sb.stub(privateApi.pubStatusManager, "fetchPackagesOrPrompt").resolves();
			const infoLogs = sb.spy(privateApi.logger, "info");

			privateApi.pubStatusManager.handlePubspecChange(helloWorldPubspec);

			assert.ok(infoLogs.getCalls().some((call) => String(call.args[0]).includes("Skipping package fetch because project creation is in progress")));
			assert.ok(fetchPackagesOrPrompt.notCalled);
		});
	});

	it("runs automatically when pubspec is saved", async () => {
		const fetchPackagesOrPrompt = sb.stub(privateApi.pubStatusManager, "fetchPackagesOrPrompt").withArgs(sinon.match.any, sinon.match.any).resolves();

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

		const fetchPackagesOrPrompt = sb.stub(privateApi.pubStatusManager, "fetchPackagesOrPrompt").withArgs(sinon.match.any, sinon.match.any).resolves();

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

		const fetchPackagesOrPrompt = sb.stub(privateApi.pubStatusManager, "fetchPackagesOrPrompt").withArgs(sinon.match.any, sinon.match.any).resolves();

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

	describe("pubspec create and delete", () => {
		function pubspecContents(name: string): string {
			return `name: ${name}\nenvironment:\n  sdk: ^3.0.0\ndependencies:\n  meta: any\n`;
		}

		async function writePubspec(dir: string, name = "temp_pubspec_project"): Promise<vs.Uri> {
			const folderUri = vs.Uri.file(dir);
			await vs.workspace.fs.createDirectory(folderUri);
			const pubspecUri = vs.Uri.file(path.join(dir, "pubspec.yaml"));
			await vs.workspace.fs.writeFile(pubspecUri, Buffer.from(pubspecContents(name)));
			return pubspecUri;
		}

		it("schedules a pub check when a pubspec is created, but not when it is deleted", async () => {
			const dir = path.join(fsPath(helloWorldFolder), "temp_pubspec_project");
			defer("Remove created project", () => tryDelete(dir));

			const fetchPackagesOrPrompt = sb.stub(privateApi.pubStatusManager, "fetchPackagesOrPrompt").resolves();
			const infoLogs = sb.spy(privateApi.logger, "info");

			const pubspecUri = await writePubspec(dir);
			await waitForResult(() => infoLogs.getCalls().some((call) => String(call.args[0]).includes("was created")));
			// The debounce is 1s for non-editor events.
			await waitForResult(() => fetchPackagesOrPrompt.calledOnce);

			fetchPackagesOrPrompt.resetHistory();
			await vs.workspace.fs.delete(pubspecUri);
			await waitForResult(() => infoLogs.getCalls().some((call) => String(call.args[0]).includes("was deleted")));

			// Give any (incorrectly) scheduled debounce time to fire.
			await delay(1500);
			assert.ok(fetchPackagesOrPrompt.notCalled);
		});

		it("invalidates the cached project list when a pubspec is created", async () => {
			sb.stub(vs.window, "showInformationMessage").resolves(undefined);
			ChildProcessSpawnStub.dartOrFlutterPub();
			const infoLogs = sb.spy(privateApi.logger, "info");

			// Wait for startup package checking to finish before populating the cache.
			await waitForResult(async () => {
				await privateApi.pubStatusManager.fetchPackagesOrPrompt(undefined, { alwaysPrompt: true });
				return infoLogs.getCalls().some((call) => String(call.args[0]).includes("Found pub status for"));
			}, "Initial project cache was not populated", 15000);
			infoLogs.resetHistory();

			const dirA = path.join(fsPath(helloWorldFolder), "cache_invalidation_a");
			const dirB = path.join(fsPath(helloWorldFolder), "cache_invalidation_b");
			defer("Clear project folder cache", () => privateApi.clearCaches());
			defer("Remove cache test projects", () => {
				tryDelete(dirA);
				tryDelete(dirB);
			});

			await writePubspec(dirA, "cache_invalidation_a");
			await writePubspec(dirB, "cache_invalidation_b");

			// The watcher clears the cache and schedules a debounced fetch. The
			// "Found pub status" log lists every project requiring pub, so it
			// proves the fresh scan discovered the newly created projects.
			await waitForResult(() => infoLogs.getCalls().some((call) => {
				const message = String(call.args[0]);
				return message.includes("Found pub status for") && message.includes("cache_invalidation_a") && message.includes("cache_invalidation_b");
			}), "Project status log did not include the new projects", 15000);

			const deletedPubspec = pubspecIn("cache_invalidation_a");
			await vs.workspace.fs.delete(deletedPubspec);
			await waitForResult(() => infoLogs.getCalls().some((call) => String(call.args[0]).includes("was deleted") && String(call.args[0]).includes("cache_invalidation_a")), "Expected pubspec deletion event", 15000);
			await waitForResult(async () => {
				infoLogs.resetHistory();
				await privateApi.pubStatusManager.fetchPackagesOrPrompt(undefined, { alwaysPrompt: true });
				return infoLogs.getCalls().some((call) => {
					const message = String(call.args[0]);
					return message.includes("Found pub status for") && !message.includes("cache_invalidation_a") && message.includes("cache_invalidation_b");
				});
			}, "Deleted pubspec remained in project cache", 15000);
		});

		it("coalesces rapid pubspec changes into a single debounced fetch", async () => {
			const clock = sb.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			const fetchPackagesOrPrompt = sb.stub(privateApi.pubStatusManager, "fetchPackagesOrPrompt").resolves();

			privateApi.pubStatusManager.handlePubspecChange(helloWorldPubspec);
			privateApi.pubStatusManager.handlePubspecChange(helloWorldPubspec);
			privateApi.pubStatusManager.handlePubspecChange(helloWorldPubspec);

			// Direct calls are synchronous; advance the one-second debounce deterministically.
			await clock.tickAsync(1001);
			assert.ok(fetchPackagesOrPrompt.calledOnce);
		});

		describe("ignored folders", () => {
			for (const folder of [".hidden", "build"]) {
				it(`ignores created and deleted pubspecs in ${folder} folders`, () => {
					const fetchPackagesOrPrompt = sb.stub(privateApi.pubStatusManager, "fetchPackagesOrPrompt").resolves();
					const infoLogs = sb.spy(privateApi.logger, "info");
					const pubspec = pubspecIn(folder);

					privateApi.pubStatusManager.handlePubspecCreated(pubspec);
					privateApi.pubStatusManager.handlePubspecDeleted(pubspec);

					const skipLogs = infoLogs.getCalls().filter((call) => String(call.args[0]).includes("Skipping pubspec change for ignored folder"));
					assert.strictEqual(skipLogs.length, 2);
					assert.ok(fetchPackagesOrPrompt.notCalled);
				});
			}
		});
	});
});
