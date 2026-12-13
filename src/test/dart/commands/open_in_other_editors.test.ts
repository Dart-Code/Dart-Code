import { strict as assert } from "assert";
import * as fs from "fs";
import * as path from "path";
import * as vs from "vscode";
import { androidStudioPaths, flutterPath, isMac, isWin } from "../../../shared/constants";
import { fsPath } from "../../../shared/utils/fs";
import { activate, defer, fixPath, getRandomTempFolder, privateApi, sb, tryDelete } from "../../helpers";
import { ChildProcessSpawnStub } from "../../mocks/child_process_spawn_stub";

// External editor binaries are deliberately stubbed; tests verify their actual invocation.
describe("OpenInOtherEditorCommands", () => {
	before("activate", () => activate());

	function makeTempDir(): string {
		const dir = getRandomTempFolder();
		defer("Remove editor test directory", () => tryDelete(dir));
		return dir;
	}

	function makeAndroidStudioDir(...executablePaths: string[]): string {
		const dir = makeTempDir();
		for (const executablePath of executablePaths) {
			const fullPath = path.join(dir, executablePath);
			fs.mkdirSync(path.dirname(fullPath), { recursive: true });
			fs.writeFileSync(fullPath, "");
		}
		return dir;
	}

	describe("flutter.openInXcode", () => {
		it("opens the .xcodeproj with Xcode", async () => {
			const folder = makeTempDir();
			const folderPath = fsPath(vs.Uri.file(folder));
			const project = path.join(folderPath, "MyApp.xcodeproj");
			fs.mkdirSync(project);
			const open = ChildProcessSpawnStub.open();

			await vs.commands.executeCommand("flutter.openInXcode", vs.Uri.file(folder));

			open.assertCalls([
				{ cwd: folderPath, bin: "open", args: ["-b", "com.apple.dt.Xcode", project] },
			]);
		});

		it("prefers .xcworkspace over .xcodeproj", async () => {
			const folder = makeTempDir();
			const folderPath = fsPath(vs.Uri.file(folder));
			fs.mkdirSync(path.join(folderPath, "MyApp.xcodeproj"));
			const workspace = path.join(folderPath, "MyApp.xcworkspace");
			fs.mkdirSync(workspace);
			const open = ChildProcessSpawnStub.open();

			await vs.commands.executeCommand("flutter.openInXcode", vs.Uri.file(folder));

			open.assertCalls([
				{ cwd: folderPath, bin: "open", args: ["-b", "com.apple.dt.Xcode", workspace] },
			]);
		});

		it("shows an error when no Xcode project exists", async () => {
			const folder = makeTempDir();
			const folderPath = fsPath(vs.Uri.file(folder));
			const showErrorMessage = sb.stub(vs.window, "showErrorMessage").resolves(undefined);
			const open = ChildProcessSpawnStub.open();

			await vs.commands.executeCommand("flutter.openInXcode", vs.Uri.file(folder));

			assert.ok(showErrorMessage.calledOnceWithExactly(`Unable to find an Xcode project in your '${path.basename(folderPath)}' folder`));
			open.assertCalls([]);
		});

		it("ignores files that only have Xcode project extensions", async () => {
			const folder = makeTempDir();
			const folderPath = fsPath(vs.Uri.file(folder));
			fs.writeFileSync(path.join(folderPath, "NotAProject.xcodeproj"), "");
			const showErrorMessage = sb.stub(vs.window, "showErrorMessage").resolves(undefined);
			const open = ChildProcessSpawnStub.open();

			await vs.commands.executeCommand("flutter.openInXcode", vs.Uri.file(folder));

			assert.ok(showErrorMessage.calledOnceWithExactly(`Unable to find an Xcode project in your '${path.basename(folderPath)}' folder`));
			open.assertCalls([]);
		});
	});

	describe("flutter.openInAndroidStudio", () => {
		const fakeFlutterSdk = fixPath("/fake/flutter-sdk");

		it("rejects when no Flutter SDK is available", async () => {
			sb.stub(privateApi.workspaceContext.sdks, "flutter").value(undefined);
			const folder = makeTempDir();
			const flutterConfig = ChildProcessSpawnStub.flutterConfig();
			const studio = ChildProcessSpawnStub.androidStudio();
			const open = ChildProcessSpawnStub.open();

			await assert.rejects(
				Promise.resolve(vs.commands.executeCommand("flutter.openInAndroidStudio", vs.Uri.file(folder))),
				/Cannot find Android Studio without a Flutter SDK/,
			);
			flutterConfig.assertCalls([]);
			studio.assertCalls([]);
			open.assertCalls([]);
		});

		it("shows an error when android-studio-dir is not configured", async () => {
			sb.stub(privateApi.workspaceContext.sdks, "flutter").value(fakeFlutterSdk);
			const folder = makeTempDir();
			const folderPath = fsPath(vs.Uri.file(folder));
			const showErrorMessage = sb.stub(vs.window, "showErrorMessage").resolves(undefined);
			const flutterConfig = ChildProcessSpawnStub.flutterConfig({ stdout: "{}" });
			const studio = ChildProcessSpawnStub.androidStudio();
			const open = ChildProcessSpawnStub.open();

			await vs.commands.executeCommand("flutter.openInAndroidStudio", vs.Uri.file(folder));

			assert.ok(showErrorMessage.calledOnceWithExactly("Unable to find Android Studio"));
			flutterConfig.assertCalls([
				{ cwd: folderPath, bin: path.join(fakeFlutterSdk, flutterPath), args: ["config", "--machine"] },
			]);
			studio.assertCalls([]);
			open.assertCalls([]);
		});

		it("launches the preferred studio executable when configured", async () => {
			const studioDir = makeAndroidStudioDir(...androidStudioPaths);
			sb.stub(privateApi.workspaceContext.sdks, "flutter").value(fakeFlutterSdk);
			const folder = makeTempDir();
			const folderPath = fsPath(vs.Uri.file(folder));
			const flutterConfig = ChildProcessSpawnStub.flutterConfig({
				stdout: JSON.stringify({ "android-studio-dir": studioDir }),
			});
			const studio = ChildProcessSpawnStub.androidStudio();
			const open = ChildProcessSpawnStub.open();

			await vs.commands.executeCommand("flutter.openInAndroidStudio", vs.Uri.file(folder));

			flutterConfig.assertCalls([
				{ cwd: folderPath, bin: path.join(fakeFlutterSdk, flutterPath), args: ["config", "--machine"] },
			]);
			studio.assertCalls([
				{ cwd: folderPath, bin: path.join(studioDir, androidStudioPaths[0]), args: [folderPath] },
			]);
			open.assertCalls([]);
		});

		it("falls back to studio.sh when studio is unavailable", async function () {
			if (isWin)
				this.skip();

			const studioDir = makeAndroidStudioDir(androidStudioPaths[1]);
			sb.stub(privateApi.workspaceContext.sdks, "flutter").value(fakeFlutterSdk);
			const folder = makeTempDir();
			const folderPath = fsPath(vs.Uri.file(folder));
			const flutterConfig = ChildProcessSpawnStub.flutterConfig({
				stdout: JSON.stringify({ "android-studio-dir": studioDir }),
			});
			const studio = ChildProcessSpawnStub.androidStudio();
			const open = ChildProcessSpawnStub.open();

			await vs.commands.executeCommand("flutter.openInAndroidStudio", vs.Uri.file(folder));

			flutterConfig.assertCalls([
				{ cwd: folderPath, bin: path.join(fakeFlutterSdk, flutterPath), args: ["config", "--machine"] },
			]);
			studio.assertCalls([
				{ cwd: folderPath, bin: path.join(studioDir, androidStudioPaths[1]), args: [folderPath] },
			]);
			open.assertCalls([]);
		});

		it("uses open -a for a configured macOS .app/Contents path", async function () {
			if (!isMac)
				this.skip();

			const appDir = path.join(makeTempDir(), "Android Studio.app");
			const contentsDir = path.join(appDir, "Contents");
			fs.mkdirSync(contentsDir, { recursive: true });
			sb.stub(privateApi.workspaceContext.sdks, "flutter").value(fakeFlutterSdk);
			const folder = makeTempDir();
			const folderPath = fsPath(vs.Uri.file(folder));
			const flutterConfig = ChildProcessSpawnStub.flutterConfig({
				stdout: JSON.stringify({ "android-studio-dir": contentsDir }),
			});
			const studio = ChildProcessSpawnStub.androidStudio();
			const open = ChildProcessSpawnStub.open();

			await vs.commands.executeCommand("flutter.openInAndroidStudio", vs.Uri.file(folder));

			flutterConfig.assertCalls([
				{ cwd: folderPath, bin: path.join(fakeFlutterSdk, flutterPath), args: ["config", "--machine"] },
			]);
			open.assertCalls([
				{ cwd: folderPath, bin: "open", args: ["-a", appDir, folderPath] },
			]);
			studio.assertCalls([]);
		});

		it("shows an error when the studio executable is missing", async () => {
			const studioDir = makeAndroidStudioDir();
			sb.stub(privateApi.workspaceContext.sdks, "flutter").value(fakeFlutterSdk);
			const folder = makeTempDir();
			const folderPath = fsPath(vs.Uri.file(folder));
			const showErrorMessage = sb.stub(vs.window, "showErrorMessage").resolves(undefined);
			const flutterConfig = ChildProcessSpawnStub.flutterConfig({
				stdout: JSON.stringify({ "android-studio-dir": studioDir }),
			});
			const studio = ChildProcessSpawnStub.androidStudio();
			const open = ChildProcessSpawnStub.open();

			await vs.commands.executeCommand("flutter.openInAndroidStudio", vs.Uri.file(folder));

			assert.ok(showErrorMessage.calledOnceWithExactly("Unable to locate Android Studio executable"));
			flutterConfig.assertCalls([
				{ cwd: folderPath, bin: path.join(fakeFlutterSdk, flutterPath), args: ["config", "--machine"] },
			]);
			studio.assertCalls([]);
			open.assertCalls([]);
		});

		it("rejects when flutter config fails", async () => {
			sb.stub(privateApi.workspaceContext.sdks, "flutter").value(fakeFlutterSdk);
			const folder = makeTempDir();
			const folderPath = fsPath(vs.Uri.file(folder));
			const flutterConfig = ChildProcessSpawnStub.flutterConfig({
				exitCode: 1, stderr: "config failed",
			});
			const studio = ChildProcessSpawnStub.androidStudio();
			const open = ChildProcessSpawnStub.open();

			await assert.rejects(
				Promise.resolve(vs.commands.executeCommand("flutter.openInAndroidStudio", vs.Uri.file(folder))),
				/Failed to run "flutter config --machine"/,
			);
			flutterConfig.assertCalls([
				{ cwd: folderPath, bin: path.join(fakeFlutterSdk, flutterPath), args: ["config", "--machine"] },
			]);
			studio.assertCalls([]);
			open.assertCalls([]);
		});
	});
});
