import { strict as assert } from "assert";
import { SpawnOptions } from "child_process";
import * as fs from "fs";
import * as path from "path";
import * as sinon from "sinon";
import * as vs from "vscode";
import { addSdkToPathPrompt, addToPathInstructionsUrl, analyzerSnapshotPath, cloningFlutterMessage, copySdkBinPathToClipboardAction, DART_DOWNLOAD_URL, dartAotRuntimePath, dartVMPath, executableNames, ExtensionRestartReason, fiveSecondsInMs, FLUTTER_CREATE_PROJECT_TRIGGER_FILE, FLUTTER_DOWNLOAD_URL, flutterDartPath, flutterPath, initializingFlutterMessage, isWin, MISSING_VERSION_FILE_VERSION, noThanksAction, openInstructionsAction, openSettingsAction, showLogAction } from "../../../shared/constants";
import { GetSDKCommandConfig } from "../../../shared/interfaces";
import { PromiseCompleter } from "../../../shared/utils";
import { fsPath, pubspecContentReferencesFlutter } from "../../../shared/utils/fs";
import { WorkspaceContext } from "../../../shared/workspace";
import { activate, defer, deferUntilLast, delay, extApi, fixPath, getRandomTempFolder, helloWorldFolder, privateApi, sb, setConfigForTest, tryDelete, waitForResult } from "../../helpers";
import { ChildProcessSpawnStub, FakeSpawnResult } from "../../mocks/child_process_spawn_stub";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const childProcess = require("child_process") as typeof import("child_process");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const fileSystem = require("fs") as typeof import("fs");

describe("pubspecContentReferencesFlutter", () => {
	it("returns false for non-Flutter pubspec.yaml", () => {
		const isFlutter = pubspecContentReferencesFlutter(`
name: foo
version: 1.2.3

dependencies:
  not_a_flutter_dep:
		`);
		assert.equal(isFlutter, false);
	});

	it("returns true for standard Flutter pubspec.yaml", () => {
		const isFlutter = pubspecContentReferencesFlutter(`
name: my_project
description: A new Flutter project.
publish_to: 'none'
version: 1.0.0+1

environment:
  sdk: ">=2.14.0 <3.0.0"

dependencies:
  flutter:
    sdk: flutter
		`);
		assert.equal(isFlutter, true);
	});

	it("returns true for Flutter pubspec.yaml with extra whitespace", () => {
		const isFlutter = pubspecContentReferencesFlutter(`
name: my_project
description: A new Flutter project.
publish_to: 'none'
version: 1.0.0+1

environment:
  sdk: ">=2.14.0 <3.0.0"

dependencies:
  flutter:
    sdk:     flutter      #
		`);
		assert.equal(isFlutter, true);
	});

	it("returns true for Flutter pubspec.yaml with no whitespace", () => {
		const isFlutter = pubspecContentReferencesFlutter(`
name: my_project
description: A new Flutter project.
publish_to: 'none'
version: 1.0.0+1

environment:
  sdk: ">=2.14.0 <3.0.0"

dependencies:
  flutter:
    sdk:flutter
		`);
		assert.equal(isFlutter, true);
	});

	it("returns true for Flutter pubspec.yaml with double quotes", () => {
		const isFlutter = pubspecContentReferencesFlutter(`
name: my_project
description: A new Flutter project.
publish_to: 'none'
version: 1.0.0+1

environment:
  sdk: ">=2.14.0 <3.0.0"

dependencies:
  flutter:
    sdk: "flutter"
		`);
		assert.equal(isFlutter, true);
	});

	it("returns true for Flutter pubspec.yaml with single quotes", () => {
		const isFlutter = pubspecContentReferencesFlutter(`
name: my_project
description: A new Flutter project.
publish_to: 'none'
version: 1.0.0+1

environment:
  sdk: ">=2.14.0 <3.0.0"

dependencies:
  flutter:
    sdk: 'flutter'
		`);
		assert.equal(isFlutter, true);
	});

	it("returns false if the dependency is commented out", () => {
		const isFlutter = pubspecContentReferencesFlutter(`
name: my_project
description: A new Flutter project.
publish_to: 'none'
version: 1.0.0+1

dev_dependencies:
  # flutter:
  #   sdk: flutter
  lints: ^2.0.0
		`);
		assert.equal(isFlutter, false);
	});

	it("returns true for only sky_engine dev_dependency in pubspec.yaml", () => {
		const isFlutter = pubspecContentReferencesFlutter(`
name: my_project
description: A new Flutter project.
publish_to: 'none'
version: 1.0.0+1

environment:
  sdk: ">=2.14.0 <3.0.0"

dependencies:
  sky_engine:
    sdk: flutter
		`);
		assert.equal(isFlutter, true);
	});

	it("returns true for only flutter_test dev_dependency in pubspec.yaml", () => {
		const isFlutter = pubspecContentReferencesFlutter(`
name: my_project
description: A new Flutter project.
publish_to: 'none'
version: 1.0.0+1

environment:
  sdk: ">=2.14.0 <3.0.0"

dev_dependencies:
  flutter_test:
    sdk: flutter
		`);
		assert.equal(isFlutter, true);
	});
});


describe("runCustomGetSDKCommand", () => {
	// The script takes two inputs for testing both args and env vars:
	//
	// 1. The first argument is the exit code to return
	// 2. The "DB_TEST_DART_PATH" env variable is the SDK path to print as output
	const shellExt = isWin ? ".bat" : ".sh";
	const executable = path.join(fsPath(helloWorldFolder), "scripts", `custom_dart_path${shellExt}`);

	beforeEach("activate", async () => {
		await activate();
	});

	async function runCommand(exitCode: number, outputPath: string | undefined, overrides?: Partial<GetSDKCommandConfig>) {
		const command: GetSDKCommandConfig = {
			args: [`${exitCode}`],
			cwd: undefined,
			env: outputPath ? {
				DC_TEST_DART_PATH: outputPath,
			} : undefined,
			executable,
			...overrides,
		};
		return privateApi.sdkUtils?.runCustomGetSDKCommand(command, "dart.getDartSdkCommand", false);
	}

	it("handles valid path", async () => {
		const result = await runCommand(0, privateApi.workspaceContext.sdks.dart);
		assert.equal(result?.error, undefined);
		assert.equal(result?.path, privateApi.workspaceContext.sdks.dart);
	});

	it("handles missing SDK path", async () => {
		const result = await runCommand(0, path.join(privateApi.workspaceContext.sdks.dart, "fake"));
		assert.ok(result?.error?.includes("Path does not exist:"));
		assert.equal(result?.path, undefined);
	});

	it("handles no output", async () => {
		const result = await runCommand(0, undefined);
		assert.ok(result?.error?.includes("No output from command"));
		assert.equal(result?.path, undefined);
	});

	it("handles non-zero exit code", async () => {
		// Use a valid SDK path to ensure it's ignored.
		const result = await runCommand(123, privateApi.workspaceContext.sdks.dart);
		assert.ok(result?.error?.includes("Exited with non-zero code (123)"));
		assert.equal(result?.path, undefined);
	});

	it("opens workspace or global settings when Open Settings is clicked on error", async () => {
		const showWarningMessage = sb.stub(vs.window, "showWarningMessage").resolves(openSettingsAction);
		const executeCommand = sb.stub(vs.commands, "executeCommand").callThrough();
		const openGlobalSettings = executeCommand.withArgs("workbench.action.openSettingsJson", sinon.match.any);
		const openWorkspaceSettings = executeCommand.withArgs("workbench.action.openWorkspaceSettingsFile", sinon.match.any);

		// Exit code 1 causes runCustomGetSDKCommand to fail and show a warning notification with an "Open Settings" button.
		const command: GetSDKCommandConfig = {
			args: ["1"],
			executable,
		};

		// When isWorkspaceSetting is false, clicking "Open Settings" should open global settings.json and reveal dart.getDartSdkCommand.
		// eslint-disable-next-line @typescript-eslint/require-await -- Keep exceptions async.
		const openedGlobal = new Promise<void>((resolve) => openGlobalSettings.callsFake(async () => resolve()));
		await privateApi.sdkUtils?.runCustomGetSDKCommand(command, "dart.getDartSdkCommand", false);
		await openedGlobal;
		assert.ok(showWarningMessage.calledOnce);
		assert.ok(openGlobalSettings.calledOnceWithExactly("workbench.action.openSettingsJson", {
			revealSetting: { key: "dart.getDartSdkCommand" },
		}));

		// When isWorkspaceSetting is true, clicking "Open Settings" should open the workspace settings file and reveal dart.getFlutterSdkCommand.
		// eslint-disable-next-line @typescript-eslint/require-await -- Keep exceptions async.
		const openedWorkspace = new Promise<void>((resolve) => openWorkspaceSettings.callsFake(async () => resolve()));
		await privateApi.sdkUtils?.runCustomGetSDKCommand(command, "dart.getFlutterSdkCommand", true);
		await openedWorkspace;
		assert.equal(showWarningMessage.callCount, 2);
		assert.ok(openWorkspaceSettings.calledOnceWithExactly("workbench.action.openWorkspaceSettingsFile", {
			revealSetting: { key: "dart.getFlutterSdkCommand" },
		}));
	});

	it("uses workspaceFile directory as working directory when in a multi-root workspace", async () => {
		// In a saved multi-root workspace (where vs.workspace.workspaceFile has scheme "file"), getWorkspaceBaseDirectory()
		// should use the directory containing the .code-workspace file as the default working directory (cwd)
		// when command.cwd is not specified, rather than workspaceFolders[0].
		const fakeWorkspaceDir = getRandomTempFolder();
		const fakeWorkspaceFile = vs.Uri.file(path.join(fakeWorkspaceDir, "my.code-workspace"));
		sb.stub(vs.workspace, "workspaceFile").get(() => fakeWorkspaceFile);
		const spawnSpy = sb.spy(childProcess, "spawn");

		const result = await runCommand(0, privateApi.workspaceContext.sdks.dart);
		assert.equal(result?.path, privateApi.workspaceContext.sdks.dart);
		assert.ok(spawnSpy.calledOnce);
		// Verify that child_process.spawn was called with SpawnOptions.cwd set to the .code-workspace file's directory.
		const spawnOptions = spawnSpy.firstCall.args[2] as SpawnOptions | undefined;
		assert.equal(spawnOptions?.cwd, fakeWorkspaceDir);
	});

	it("falls back to first workspace folder when workspaceFile has untitled scheme", async () => {
		// In an unsaved multi-root workspace, vs.workspace.workspaceFile uses the "untitled" scheme and has
		// no directory on disk, so getWorkspaceBaseDirectory() must ignore it and use workspaceFolders[0].
		const secondFolder = getRandomTempFolder();
		sb.stub(vs.workspace, "workspaceFile").get(() => vs.Uri.parse("untitled:1797610395938"));
		sb.stub(vs.workspace, "workspaceFolders").get(() => [
			{ index: 0, name: "hello_world", uri: helloWorldFolder },
			{ index: 1, name: "second", uri: vs.Uri.file(secondFolder) },
		]);
		const spawnSpy = sb.spy(childProcess, "spawn");

		const resultDefaultCwd = await runCommand(0, privateApi.workspaceContext.sdks.dart, {
			executable: path.join("scripts", `custom_dart_path${shellExt}`),
		});
		assert.equal(resultDefaultCwd?.path, privateApi.workspaceContext.sdks.dart);
		assert.ok(spawnSpy.calledOnce);
		assert.equal((spawnSpy.firstCall.args[2] as SpawnOptions | undefined)?.cwd, fsPath(helloWorldFolder));

		const resultRelativeCwd = await runCommand(0, privateApi.workspaceContext.sdks.dart, {
			cwd: "scripts",
			executable: `.${path.sep}custom_dart_path${shellExt}`,
		});
		assert.equal(resultRelativeCwd?.path, privateApi.workspaceContext.sdks.dart);
		assert.equal(spawnSpy.callCount, 2);
		assert.equal((spawnSpy.secondCall.args[2] as SpawnOptions | undefined)?.cwd, path.join(fsPath(helloWorldFolder), "scripts"));
	});

	it("returns undefined path when no workspace is open", async () => {
		// When neither a file-scheme workspaceFile nor a local workspaceFolder is defined, getWorkspaceBaseDirectory()
		// returns undefined and runCustomGetSDKCommand() returns early with { path: undefined }.
		const spawnSpy = sb.spy(childProcess, "spawn");
		sb.stub(vs.workspace, "workspaceFile").get(() => undefined);
		sb.stub(vs.workspace, "workspaceFolders").get(() => undefined);

		const result = await runCommand(0, privateApi.workspaceContext.sdks.dart);
		assert.equal(result?.path, undefined);
		assert.equal(result?.error, undefined);

		// Empty untitled workspace (untitled workspaceFile with no folders) should also return early without spawning.
		sb.stub(vs.workspace, "workspaceFile").get(() => vs.Uri.parse("untitled:1797610395938"));
		sb.stub(vs.workspace, "workspaceFolders").get(() => []);
		const untitledEmptyResult = await runCommand(0, privateApi.workspaceContext.sdks.dart);
		assert.equal(untitledEmptyResult?.path, undefined);
		assert.equal(untitledEmptyResult?.error, undefined);

		// Virtual-only workspace (non-file workspace folder) should also return early without spawning.
		sb.stub(vs.workspace, "workspaceFile").get(() => undefined);
		sb.stub(vs.workspace, "workspaceFolders").get(() => [{ index: 0, name: "virtual", uri: vs.Uri.parse("vscode-vfs://github/owner/repo") }]);
		const virtualOnlyResult = await runCommand(0, privateApi.workspaceContext.sdks.dart);
		assert.equal(virtualOnlyResult?.path, undefined);
		assert.equal(virtualOnlyResult?.error, undefined);

		assert.ok(spawnSpy.notCalled);
	});
});

describe("SdkUtils", () => {
	const origSetTimeout = global.setTimeout;
	let executeCommandStub: sinon.SinonStub;
	let reloadExtensionStub: sinon.SinonStub;

	beforeEach("activate", async () => {
		await activate();

		executeCommandStub = sb.stub(vs.commands, "executeCommand").callThrough();
		reloadExtensionStub = executeCommandStub.withArgs("_dart.reloadExtension", sinon.match.any).resolves();

		const timers: NodeJS.Timeout[] = [];
		sb.stub(global, "setTimeout").callsFake(((fn: () => void, ms?: number) => {
			const timer = origSetTimeout(fn, ms);
			timers.push(timer);
			return timer;
		}) as typeof global.setTimeout);
		deferUntilLast("clear pending timers", () => timers.forEach((t) => clearTimeout(t)));
	});

	async function setWorkspaceConfigForTest(section: string, key: string, value: unknown): Promise<void> {
		const conf = vs.workspace.getConfiguration(section);
		const values = conf.inspect(key);
		const oldValue = values?.workspaceValue;
		await conf.update(key, value, vs.ConfigurationTarget.Workspace);
		defer("Restore workspace test config", () => conf.update(key, oldValue, vs.ConfigurationTarget.Workspace));
	}

	function waitForStubCall<T = void>(stub: sinon.SinonStub): Promise<T> {
		return new Promise<T>((resolve) => {
			// eslint-disable-next-line @typescript-eslint/require-await -- Keep exceptions async.
			stub.callsFake(async (arg: T) => {
				resolve(arg);
				return undefined;
			});
		});
	}

	function createTempDir() {
		return fsPath(vs.Uri.file(fs.realpathSync(getRandomTempFolder())));
	}

	function touchFile(filePath: string, content = "") {
		fs.mkdirSync(path.dirname(filePath), { recursive: true });
		fs.writeFileSync(filePath, content);
	}

	/**
	 * Creates a symlink from `linkPath` to `targetPath`, falling back to a stubbed
	 * `realpathSync` when symlink creation fails (such as on Windows without symlink privileges).
	 */
	function createSymlinkOrStub(targetPath: string, linkPath: string) {
		try {
			fs.symlinkSync(targetPath, linkPath);
		} catch {
			touchFile(linkPath);
			const origRealpathSync = fileSystem.realpathSync.bind(fileSystem);
			sb.stub(fileSystem, "realpathSync").callsFake((p: fs.PathLike) => p.toString() === linkPath ? targetPath : origRealpathSync(p));
		}
	}

	function createFakeDartSdk(sdkDir: string, { useAotRuntime = false, version = "3.5.0" } = {}) {
		touchFile(path.join(sdkDir, dartVMPath));
		touchFile(path.join(sdkDir, useAotRuntime ? dartAotRuntimePath : analyzerSnapshotPath));
		touchFile(path.join(sdkDir, "version"), version);
	}

	function createFakeFlutterSdk(sdkDir: string, { marker = "analysis_options.yaml", withDartSdk = false, withDartWrapper = false, version = "3.24.0" }: { marker?: "analysis_options.yaml" | "bin/flutter.bat" | "bin/internal/engine.version" | "none", withDartSdk?: boolean, withDartWrapper?: boolean, version?: string | null } = {}) {
		touchFile(path.join(sdkDir, flutterPath));
		if (withDartWrapper)
			touchFile(path.join(sdkDir, flutterDartPath));
		if (marker !== "none")
			touchFile(path.join(sdkDir, marker));
		if (version !== null)
			touchFile(path.join(sdkDir, "version"), version);
		if (withDartSdk)
			createFakeDartSdk(path.join(sdkDir, "bin", "cache", "dart-sdk"));
	}

	describe("searchPaths, findDartSdk, and findFlutterSdk", () => {
		const normalizePath = (p: string) => isWin ? p.toLowerCase() : p;

		it("searches without postFilter when omitted", () => {
			// When no postFilter callback is passed to searchPaths, any directory containing bin/<executable> is returned.
			const tempDir = createTempDir();
			touchFile(path.join(tempDir, "bin", executableNames.dart));

			const res = privateApi.sdkUtils!.searchPaths([tempDir], executableNames.dart);
			assert.equal(res.sdkPath, tempDir);
		});

		it("resolves symlinks when executable is a symlink to another SDK path", () => {
			// When a PATH entry contains a symlink to the dart binary inside an actual SDK directory (e.g. Homebrew),
			// searchPaths should resolve the symlink target and walk up two levels (bin/dart -> SDK root) while keeping
			// originalPath as the searched directory. Also uses dartaotruntime to cover the AOT runtime check in findDartSdk.
			const tempDir = createTempDir();
			const realSdkDir = path.join(tempDir, "real-dart-sdk");
			const linkBinDir = path.join(tempDir, "linked-bin");
			createFakeDartSdk(realSdkDir, { useAotRuntime: true });
			fs.mkdirSync(linkBinDir, { recursive: true });

			const symlinkPath = path.join(linkBinDir, executableNames.dart);
			const targetPath = path.join(realSdkDir, dartVMPath);
			createSymlinkOrStub(targetPath, symlinkPath);

			const res = privateApi.sdkUtils!.findDartSdk([linkBinDir]);
			assert.equal(res.sdkPath, realSdkDir);
			assert.equal(res.originalPath, linkBinDir);
			assert.equal(res.sdkInitScript, undefined);
		});

		it("detects package manager init script (snap/hermit) and returns init script path without walking up", () => {
			// When the flutter executable symlink resolves to a binary with a different basename (such as /usr/bin/snap),
			// searchPaths records the symlink path as sdkInitScript and does not walk up two directories.
			const tempDir = createTempDir();
			const binDir = path.join(tempDir, "snap", "bin");
			const snapBinary = path.join(tempDir, "usr", "bin", "snap");
			touchFile(snapBinary);
			fs.mkdirSync(binDir, { recursive: true });

			const flutterLink = path.join(binDir, executableNames.flutter);
			createSymlinkOrStub(snapBinary, flutterLink);

			const res = privateApi.sdkUtils!.findFlutterSdk([binDir]);
			assert.equal(res.sdkInitScript, flutterLink);
			assert.deepStrictEqual(res.candidatePaths, [flutterLink]);
			assert.equal(res.sdkPath, undefined);
		});

		it("does not falsely detect /usr/bin/flutter as a Flutter SDK at /usr unless marker files exist", () => {
			// findFlutterSdk checks for additional SDK marker files so that a standalone /usr/bin/flutter binary
			// does not cause /usr to be treated as a Flutter SDK root.
			const tempDir = createTempDir();

			// On non-Windows, flutterPath is "bin/flutter", whereas "bin/flutter.bat" is one of the marker files.
			// On Windows, flutterPath is itself "bin/flutter.bat".
			if (!isWin) {
				const usrDir = path.join(tempDir, "usr");
				createFakeFlutterSdk(usrDir, { marker: "none" });

				// Only bin/flutter exists -> should not match postFilter.
				const resInvalid = privateApi.sdkUtils!.findFlutterSdk([path.join(usrDir, "bin")]);
				assert.equal(resInvalid.sdkPath, undefined);
				assert.deepStrictEqual(resInvalid.candidatePaths, [usrDir]);
			}

			// With analysis_options.yaml -> valid.
			const sdkWithAnalysis = path.join(tempDir, "flutter-analysis");
			createFakeFlutterSdk(sdkWithAnalysis, { marker: "analysis_options.yaml" });
			assert.equal(privateApi.sdkUtils!.findFlutterSdk([sdkWithAnalysis]).sdkPath, sdkWithAnalysis);

			// With bin/flutter.bat -> valid.
			const sdkWithBat = path.join(tempDir, "flutter-bat");
			createFakeFlutterSdk(sdkWithBat, { marker: "bin/flutter.bat" });
			assert.equal(privateApi.sdkUtils!.findFlutterSdk([sdkWithBat]).sdkPath, sdkWithBat);

			// With bin/internal/engine.version -> valid.
			const sdkWithEngine = path.join(tempDir, "flutter-engine");
			createFakeFlutterSdk(sdkWithEngine, { marker: "bin/internal/engine.version" });
			assert.equal(privateApi.sdkUtils!.findFlutterSdk([sdkWithEngine]).sdkPath, sdkWithEngine);
		});

		it("deduplicates search paths while preserving first-occurrence order", () => {
			const tempDir = createTempDir();
			const emptyDir = path.join(tempDir, "empty");
			const validSdk = path.join(tempDir, "valid-sdk");
			fs.mkdirSync(path.join(emptyDir, "bin"), { recursive: true });
			createFakeDartSdk(validSdk);

			const existsSyncSpy = sb.spy(fileSystem, "existsSync");

			const result = privateApi.sdkUtils!.findDartSdk([
				emptyDir,
				`${emptyDir}${path.sep}`,
				...(isWin ? [emptyDir.toUpperCase()] : []),
				path.join(emptyDir, "bin"),
				validSdk,
			]);
			assert.equal(result.sdkPath, validSdk);
			assert.equal(result.originalPath, validSdk);

			const checkedPaths = existsSyncSpy.getCalls().map((c) => normalizePath(String(c.args[0])));
			assert.deepStrictEqual(checkedPaths, [
				normalizePath(path.join(emptyDir, executableNames.dart)),
				normalizePath(path.join(emptyDir, "bin", executableNames.dart)),
				normalizePath(path.join(validSdk, executableNames.dart)),
				normalizePath(path.join(validSdk, "bin", executableNames.dart)),
			]);

			assert.equal(privateApi.sdkUtils!.findDartSdk([validSdk, path.join(validSdk, "bin")]).originalPath, validSdk);
			assert.equal(privateApi.sdkUtils!.findDartSdk([path.join(validSdk, "bin"), validSdk]).originalPath, path.join(validSdk, "bin"));
		});

		it("short-circuits search once a valid SDK is found", () => {
			const tempDir = createTempDir();
			const firstSdk = path.join(tempDir, "first-sdk");
			const laterDir = path.join(tempDir, "later-sdk");
			createFakeDartSdk(firstSdk);
			createFakeDartSdk(laterDir);

			const existsSyncSpy = sb.spy(fileSystem, "existsSync");

			const result = privateApi.sdkUtils!.findDartSdk([firstSdk, laterDir]);
			assert.equal(result.sdkPath, firstSdk);
			assert.equal(result.originalPath, firstSdk);

			const checkedLater = existsSyncSpy.getCalls().some((c) => normalizePath(String(c.args[0])).startsWith(normalizePath(laterDir)));
			assert.equal(checkedLater, false);
		});

		it("continues past candidates failing postFilter and preserves deduplicated candidatePaths when no SDK matches", () => {
			const tempDir = createTempDir();
			const invalidSdk = path.join(tempDir, "invalid-sdk");
			const validSdk = path.join(tempDir, "valid-sdk");
			const unreachedDir = path.join(tempDir, "unreached-dir");
			touchFile(path.join(invalidSdk, dartVMPath));
			createFakeDartSdk(validSdk);
			createFakeDartSdk(unreachedDir);

			const existsSyncSpy = sb.spy(fileSystem, "existsSync");

			const matched = privateApi.sdkUtils!.findDartSdk([invalidSdk, validSdk, unreachedDir]);
			assert.equal(matched.sdkPath, validSdk);
			assert.deepStrictEqual(matched.candidatePaths, [invalidSdk, validSdk]);
			assert.equal(
				existsSyncSpy.getCalls().some((c) => normalizePath(String(c.args[0])).startsWith(normalizePath(unreachedDir))),
				false,
			);

			existsSyncSpy.resetHistory();
			const unmatched = privateApi.sdkUtils!.findDartSdk([invalidSdk, invalidSdk, path.join(invalidSdk, "bin")]);
			assert.equal(unmatched.sdkPath, undefined);
			assert.deepStrictEqual(unmatched.candidatePaths, [invalidSdk]);
			assert.deepStrictEqual(
				existsSyncSpy.getCalls().map((c) => normalizePath(String(c.args[0]))),
				[
					normalizePath(path.join(invalidSdk, executableNames.dart)),
					normalizePath(path.join(invalidSdk, "bin", executableNames.dart)),
				],
			);
		});
	});

	describe("warnIfBadConfigSdk & openSettingsFile", () => {
		it("warns when configured global dart.sdkPath does not match found SDK and opens global settings", async () => {
			// Configure an invalid global dart.sdkPath so scanWorkspace falls back to PATH and warns that
			// dart.sdkPath is invalid. Clicking "Open Settings" should open global settings.json.
			const badSdkPath = path.join(createTempDir(), "not-an-sdk");
			await setConfigForTest("dart", "sdkPath", badSdkPath);

			const showWarningMessage = sb.stub(vs.window, "showWarningMessage").resolves(openSettingsAction);
			const openGlobalSettings = executeCommandStub.withArgs("workbench.action.openSettingsJson", sinon.match.any);
			const openedSettings = waitForStubCall(openGlobalSettings);

			await privateApi.sdkUtils!.scanWorkspace();
			await openedSettings;

			assert.ok(showWarningMessage.calledOnceWithExactly(
				`The SDK configured in dart.sdkPath is not a valid SDK folder: ${badSdkPath}`,
				openSettingsAction,
			));
			assert.ok(openGlobalSettings.calledOnceWithExactly("workbench.action.openSettingsJson", {
				revealSetting: { key: "dart.sdkPath" },
			}));
		});

		it("warns when configured workspace dart.sdkPath does not match found SDK and opens workspace settings", async () => {
			// Configure an invalid workspace-level dart.sdkPath so clicking "Open Settings" on the warning
			// opens the workspace settings file instead of global settings.json.
			const badSdkPath = path.join(createTempDir(), "not-an-sdk");
			await setWorkspaceConfigForTest("dart", "sdkPath", badSdkPath);

			const showWarningMessage = sb.stub(vs.window, "showWarningMessage").resolves(openSettingsAction);
			const openWorkspaceSettings = executeCommandStub.withArgs("workbench.action.openWorkspaceSettingsFile", sinon.match.any);
			const openedSettings = waitForStubCall(openWorkspaceSettings);

			await privateApi.sdkUtils!.scanWorkspace();
			await openedSettings;

			assert.ok(showWarningMessage.calledOnceWithExactly(
				`The SDK configured in dart.sdkPath is not a valid SDK folder: ${badSdkPath}`,
				openSettingsAction,
			));
			assert.ok(openWorkspaceSettings.calledOnceWithExactly("workbench.action.openWorkspaceSettingsFile", {
				revealSetting: { key: "dart.sdkPath" },
			}));
		});

		it("does not warn when dart.sdkPath is set to an empty string", async () => {
			await setWorkspaceConfigForTest("dart", "sdkPath", "");

			const showWarningMessage = sb.stub(vs.window, "showWarningMessage").resolves();
			const wsContext = await privateApi.sdkUtils!.scanWorkspace();

			assert.ok(wsContext.sdks.dart);
			assert.equal(showWarningMessage.called, false);
		});
	});

	describe("handleMissingSdks & showSdkActivationFailure", () => {
		it("showFluttersDartSdkActivationFailure prompts to reload extension", async () => {
			// When a Flutter SDK is found but its embedded Dart SDK is missing, showFluttersDartSdkActivationFailure
			// instructs the user to run 'flutter doctor' and offers a "Reload" button that restarts the extension.
			const showInformationMessage = sb.stub(vs.window, "showInformationMessage").resolves("Reload");
			const reloaded = waitForStubCall(reloadExtensionStub);

			privateApi.sdkUtils!.showFluttersDartSdkActivationFailure();
			await reloaded;

			assert.ok(showInformationMessage.calledOnceWithExactly(
				"Could not find Dart in your Flutter SDK. Please run 'flutter doctor' in the terminal then reload the project once all issues are resolved.",
				"Reload",
				showLogAction,
			));
			assert.ok(reloadExtensionStub.calledOnceWith("_dart.reloadExtension", ExtensionRestartReason.FlutterSdkActivationFailure));
		});

		it("showDartActivationFailure locates a Dart SDK, updates global sdkPath, and reloads the extension", async () => {
			// Clicking "Locate SDK" on the missing Dart SDK error prompt opens a folder picker, validates the selected
			// folder using findDartSdk, saves it to global dart.sdkPath, and reloads the extension.
			await setConfigForTest("dart", "sdkPath", undefined);

			const tempDir = createTempDir();
			const dartSdkDir = path.join(tempDir, "dart-sdk");
			createFakeDartSdk(dartSdkDir);

			const showErrorMessage = sb.stub(vs.window, "showErrorMessage").resolves("Locate SDK");
			sb.stub(vs.window, "showOpenDialog").resolves([vs.Uri.file(dartSdkDir)]);
			const reloaded = waitForStubCall(reloadExtensionStub);

			privateApi.sdkUtils!.showDartActivationFailure();
			await reloaded;

			assert.ok(showErrorMessage.calledOnce);
			assert.equal(vs.workspace.getConfiguration("dart").inspect("sdkPath")?.globalValue, dartSdkDir);
			assert.ok(reloadExtensionStub.calledOnceWith("_dart.reloadExtension", ExtensionRestartReason.LocatedSdk));
		});

		it("showFlutterActivationFailure locates a Flutter SDK, updates global flutterSdkPath, and reloads the extension", async () => {
			// Clicking "Locate SDK" on the missing Flutter SDK error prompt opens a folder picker, validates the selected
			// folder using findFlutterSdk, saves it to global dart.flutterSdkPath, and reloads the extension.
			await setConfigForTest("dart", "flutterSdkPath", undefined);

			const tempDir = createTempDir();
			const flutterSdkDir = path.join(tempDir, "flutter-sdk");
			createFakeFlutterSdk(flutterSdkDir);

			const showErrorMessage = sb.stub(vs.window, "showErrorMessage").resolves("Locate SDK");
			sb.stub(vs.window, "showOpenDialog").resolves([vs.Uri.file(flutterSdkDir)]);
			const reloaded = waitForStubCall(reloadExtensionStub);

			privateApi.sdkUtils!.showFlutterActivationFailure();
			await reloaded;

			assert.ok(showErrorMessage.calledOnce);
			assert.equal(vs.workspace.getConfiguration("dart").inspect("flutterSdkPath")?.globalValue, flutterSdkDir);
			assert.ok(reloadExtensionStub.calledOnceWith("_dart.reloadExtension", ExtensionRestartReason.LocatedSdk));
		});

		it("Locate SDK validates via search, loops on invalid folder, saves valid SDK, reloads, and re-runs command", async () => {
			// If the user selects a folder that is not a valid SDK on the first attempt, showSdkActivationFailure
			// updates the error prompt message and loops. Selecting a valid SDK folder on the second attempt
			// saves the path, reloads the extension, and re-runs commandToReRun.
			const invalidFolder = vs.Uri.file("/invalid/sdk");
			const validFolder = vs.Uri.file("/valid/sdk");

			const showErrorMessage = sb.stub(vs.window, "showErrorMessage");
			showErrorMessage.onFirstCall().resolves("Locate SDK");
			showErrorMessage.onSecondCall().resolves("Locate SDK");

			const showOpenDialog = sb.stub(vs.window, "showOpenDialog");
			showOpenDialog.onFirstCall().resolves([invalidFolder]);
			showOpenDialog.onSecondCall().resolves([validFolder]);

			const search = sb.stub();
			search.onFirstCall().returns({ candidatePaths: [], sdkInitScript: undefined });
			search.onSecondCall().returns({ sdkPath: fsPath(validFolder), candidatePaths: [fsPath(validFolder)], sdkInitScript: undefined });

			const saveSdkPath = sb.stub().resolves();
			const rerunStub = executeCommandStub.withArgs("dart.createProject").resolves();

			await privateApi.sdkUtils!.showSdkActivationFailure(
				"Dart",
				search,
				DART_DOWNLOAD_URL,
				saveSdkPath,
				"dart.createProject",
			);

			assert.equal(showErrorMessage.callCount, 2);
			assert.ok((showErrorMessage.firstCall.args[0] as string).startsWith("Could not find a Dart SDK."));
			assert.equal(showErrorMessage.secondCall.args[0], "That folder does not appear to be a Dart SDK.");
			assert.ok(saveSdkPath.calledOnceWithExactly(fsPath(validFolder)));
			assert.ok(reloadExtensionStub.calledOnceWith("_dart.reloadExtension", ExtensionRestartReason.LocatedSdk));
			assert.ok(rerunStub.calledOnceWithExactly("dart.createProject"));
		});

		it("Locate SDK awaits extension reload before re-running commandToReRun", async () => {
			// Re-running commandToReRun must wait for _dart.reloadExtension to finish, not only for
			// promptToReloadExtension to fire it.
			const validFolder = vs.Uri.file("/valid/sdk");
			const reloadStarted = new PromiseCompleter<void>();
			const reloadCompleter = new PromiseCompleter<void>();
			reloadExtensionStub.callsFake(() => {
				reloadStarted.resolve();
				return reloadCompleter.promise;
			});

			sb.stub(vs.window, "showErrorMessage").resolves("Locate SDK");
			sb.stub(vs.window, "showOpenDialog").resolves([validFolder]);

			const search = sb.stub().returns({
				candidatePaths: [fsPath(validFolder)],
				sdkInitScript: undefined,
				sdkPath: fsPath(validFolder),
			});
			const saveSdkPath = sb.stub().resolves();
			const rerunStub = executeCommandStub.withArgs("dart.createProject").resolves();

			let finished = false;
			const promise = privateApi.sdkUtils!.showSdkActivationFailure(
				"Dart",
				search,
				DART_DOWNLOAD_URL,
				saveSdkPath,
				"dart.createProject",
			).then(() => { finished = true; });

			await reloadStarted.promise;
			await delay(50);

			assert.equal(rerunStub.called, false);
			assert.equal(finished, false);

			reloadCompleter.resolve();
			await promise;

			assert.ok(reloadExtensionStub.calledOnceWith("_dart.reloadExtension", ExtensionRestartReason.LocatedSdk));
			assert.ok(rerunStub.calledOnceWithExactly("dart.createProject"));
		});

		it("Locate SDK re-shows the original prompt when folder selection is cancelled", async () => {
			// Cancelling the folder picker should return to the original missing-SDK prompt without
			// invoking search or changing the prompt text to the invalid-folder error.
			const showErrorMessage = sb.stub(vs.window, "showErrorMessage");
			showErrorMessage.onFirstCall().resolves("Locate SDK");
			showErrorMessage.onSecondCall().resolves(undefined);

			sb.stub(vs.window, "showOpenDialog").resolves(undefined);
			const search = sb.stub();
			const saveSdkPath = sb.stub().resolves();

			const sdkUtils = privateApi.sdkUtils;
			assert.ok(sdkUtils);
			await sdkUtils.showSdkActivationFailure(
				"Dart",
				search,
				DART_DOWNLOAD_URL,
				saveSdkPath,
			);

			assert.equal(showErrorMessage.callCount, 2);
			assert.equal(showErrorMessage.secondCall.args[0], showErrorMessage.firstCall.args[0]);
			assert.equal(search.called, false);
			assert.equal(saveSdkPath.called, false);
			assert.equal(reloadExtensionStub.called, false);
		});

		it("Download SDK opens DART_DOWNLOAD_URL in browser for Dart", async () => {
			// Unlike Flutter (which attempts to clone via Git), clicking "Download SDK" for a missing Dart SDK
			// directly opens DART_DOWNLOAD_URL in the browser.
			sb.stub(vs.window, "showErrorMessage").resolves("Download SDK");
			const openInBrowser = sb.stub(privateApi.envUtils, "openInBrowser").resolves(true);

			await privateApi.sdkUtils!.showSdkActivationFailure(
				"Dart",
				() => ({ candidatePaths: [], sdkInitScript: undefined }),
				DART_DOWNLOAD_URL,
				() => Promise.resolve(),
			);

			assert.ok(openInBrowser.calledOnceWithExactly(DART_DOWNLOAD_URL));
		});

		it("Show Log opens ring log contents", async () => {
			// Clicking "Show Log" on the missing SDK error prompt opens a document containing the startup ringLog.
			const logMarker = "unique-ring-log-marker-for-show-log-test";
			privateApi.logger.info(logMarker);
			sb.stub(vs.window, "showErrorMessage").resolves(showLogAction);
			const showTextDocument = sb.stub(vs.window, "showTextDocument");
			const shownDoc = waitForStubCall<vs.TextDocument>(showTextDocument);

			await privateApi.sdkUtils!.showSdkActivationFailure(
				"Dart",
				() => ({ candidatePaths: [], sdkInitScript: undefined }),
				DART_DOWNLOAD_URL,
				() => Promise.resolve(),
			);
			const doc = await shownDoc;
			defer("Delete temp log file", () => tryDelete(fsPath(doc.uri)));

			assert.ok(showTextDocument.calledOnce);
			assert.ok(doc.getText().includes(logMarker));
		});

		it("handleMissingSdks registers fallback commands that trigger activation failure prompts with commandToReRun", () => {
			// When SDKs are missing at activation, handleMissingSdks registers fallback handlers for SDK-dependent
			// commands so invoking any of them shows the relevant missing SDK prompt and passes the command ID to re-run.
			const registeredCommands = new Map<string, (...args: unknown[]) => unknown>();
			sb.stub(vs.commands, "registerCommand").callsFake((cmd: string, cb: (...args: unknown[]) => unknown) => {
				registeredCommands.set(cmd, cb);
				return { dispose: () => undefined };
			});
			const timeoutCallbacks: Array<() => void> = [];
			(global.setTimeout as unknown as sinon.SinonStub).callsFake(((fn: () => void, ms?: number) => {
				if (ms === 500) {
					timeoutCallbacks.push(fn);
					return 0 as unknown as NodeJS.Timeout;
				}
				return origSetTimeout(fn, ms);
			}) as typeof global.setTimeout);

			const showFlutterStub = sb.stub(privateApi.sdkUtils!, "showFlutterActivationFailure");
			const showDartStub = sb.stub(privateApi.sdkUtils!, "showDartActivationFailure");

			const wc = new WorkspaceContext(
				{ dart: undefined, flutter: undefined, dartSdkIsFromFlutter: false, isPreReleaseSdk: false },
				{},
				/* hasAnyFlutterProjects */ true,
				/* hasAnyWebProjects */ false,
				/* hasAnyStandardDartProjects */ false,
				/* hasProjectsInFuchsiaTree */ false,
				undefined,
				undefined,
			);
			const sdkUtils = privateApi.sdkUtils;
			assert.ok(sdkUtils);
			const origHasShownActivationFailure = sdkUtils.hasShownActivationFailure;
			defer("restore hasShownActivationFailure", () => sdkUtils.hasShownActivationFailure = origHasShownActivationFailure);
			sdkUtils.hasShownActivationFailure = false;
			sdkUtils.handleMissingSdks(wc);

			assert.equal(registeredCommands.size, 5);

			registeredCommands.get("flutter.createProject")!();
			assert.ok(showFlutterStub.calledWithExactly("flutter.createProject"));

			registeredCommands.get("dart.createProject")!();
			assert.ok(showDartStub.calledOnceWithExactly("dart.createProject"));

			registeredCommands.get("_dart.flutter.createSampleProject")!();
			assert.ok(showFlutterStub.calledWithExactly("_dart.flutter.createSampleProject"));

			registeredCommands.get("flutter.doctor")!();
			assert.ok(showFlutterStub.calledWithExactly("flutter.doctor"));

			registeredCommands.get("flutter.upgrade")!();
			assert.ok(showFlutterStub.calledWithExactly("flutter.upgrade"));
			assert.equal(showFlutterStub.callCount, 4);

			// Because a command already showed the activation failure, the 500ms startup timeout should be a no-op.
			assert.equal(privateApi.sdkUtils!.hasShownActivationFailure, true);
			timeoutCallbacks.pop()!();
			assert.equal(showFlutterStub.callCount, 4);
			assert.equal(showDartStub.callCount, 1);
		});

		it("handleMissingSdks shows appropriate startup failure prompt on timeout depending on workspace project types", () => {
			// If no command has triggered an activation failure prompt before the 500ms startup timer fires,
			// handleMissingSdks inspects the WorkspaceContext to decide which prompt (if any) to display.
			sb.stub(vs.commands, "registerCommand").returns({ dispose: () => undefined });
			const timeoutCallbacks: Array<() => void> = [];
			(global.setTimeout as unknown as sinon.SinonStub).callsFake(((fn: () => void, ms?: number) => {
				if (ms === 500) {
					timeoutCallbacks.push(fn);
					return 0 as unknown as NodeJS.Timeout;
				}
				return origSetTimeout(fn, ms);
			}) as typeof global.setTimeout);

			const showFluttersDartStub = sb.stub(privateApi.sdkUtils!, "showFluttersDartSdkActivationFailure");
			const showFlutterStub = sb.stub(privateApi.sdkUtils!, "showFlutterActivationFailure");
			const showDartStub = sb.stub(privateApi.sdkUtils!, "showDartActivationFailure");
			const loggerErrorSpy = sb.spy(privateApi.logger, "error");

			// Case 1: Flutter project where Flutter SDK was found, but its embedded Dart SDK is missing.
			const wcFlutterNoDart = new WorkspaceContext(
				{ dart: undefined, flutter: "/flutter/sdk", dartSdkIsFromFlutter: false, isPreReleaseSdk: false },
				{},
				/* hasAnyFlutterProjects */ true,
				/* hasAnyWebProjects */ false,
				/* hasAnyStandardDartProjects */ false,
				/* hasProjectsInFuchsiaTree */ false,
				undefined,
				undefined,
			);
			const sdkUtils = privateApi.sdkUtils;
			assert.ok(sdkUtils);
			const origHasShownActivationFailure = sdkUtils.hasShownActivationFailure;
			defer("restore hasShownActivationFailure", () => sdkUtils.hasShownActivationFailure = origHasShownActivationFailure);
			sdkUtils.hasShownActivationFailure = false;
			sdkUtils.handleMissingSdks(wcFlutterNoDart);
			timeoutCallbacks.pop()!();
			assert.ok(showFluttersDartStub.calledOnce);

			// Case 2: Standard Dart project missing Dart SDK.
			const wcDartOnly = new WorkspaceContext(
				{ dart: undefined, flutter: undefined, dartSdkIsFromFlutter: false, isPreReleaseSdk: false },
				{},
				/* hasAnyFlutterProjects */ false,
				/* hasAnyWebProjects */ false,
				/* hasAnyStandardDartProjects */ true,
				/* hasProjectsInFuchsiaTree */ false,
				undefined,
				undefined,
			);
			privateApi.sdkUtils!.hasShownActivationFailure = false;
			privateApi.sdkUtils!.handleMissingSdks(wcDartOnly);
			timeoutCallbacks.pop()!();
			assert.ok(showDartStub.calledOnceWithExactly(undefined));

			// Case 3: Flutter project missing Flutter SDK.
			const wcFlutterMissing = new WorkspaceContext(
				{ dart: undefined, flutter: undefined, dartSdkIsFromFlutter: false, isPreReleaseSdk: false },
				{},
				/* hasAnyFlutterProjects */ true,
				/* hasAnyWebProjects */ false,
				/* hasAnyStandardDartProjects */ false,
				/* hasProjectsInFuchsiaTree */ false,
				undefined,
				undefined,
			);
			privateApi.sdkUtils!.hasShownActivationFailure = false;
			privateApi.sdkUtils!.handleMissingSdks(wcFlutterMissing);
			timeoutCallbacks.pop()!();
			assert.ok(showFlutterStub.calledOnceWithExactly(undefined));

			// Case 4: No Dart or Flutter projects open -> logs error and suppresses the UI prompt.
			showFluttersDartStub.resetHistory();
			showFlutterStub.resetHistory();
			showDartStub.resetHistory();
			const wcEmpty = new WorkspaceContext(
				{ dart: undefined, flutter: undefined, dartSdkIsFromFlutter: false, isPreReleaseSdk: false },
				{},
				/* hasAnyFlutterProjects */ false,
				/* hasAnyWebProjects */ false,
				/* hasAnyStandardDartProjects */ false,
				/* hasProjectsInFuchsiaTree */ false,
				undefined,
				undefined,
			);
			privateApi.sdkUtils!.hasShownActivationFailure = false;
			privateApi.sdkUtils!.handleMissingSdks(wcEmpty);
			timeoutCallbacks.pop()!();
			assert.equal(showFluttersDartStub.called, false);
			assert.equal(showFlutterStub.called, false);
			assert.equal(showDartStub.called, false);
			assert.ok(loggerErrorSpy.calledWith("No Dart or Flutter SDK was found. Suppressing prompt because it doesn't appear that a Dart/Flutter project is open."));
		});
	});

	describe("tryFlutterCloneIfGitAvailable, promptForFlutterClone, and cloneFlutterWithProgress", () => {
		it("shows error and opens setup instructions when git --version fails or errors", async () => {
			// Clicking "Download SDK" for Flutter checks whether Git is available by running "git --version"
			// (using the git binary path from the active vscode.git extension if available).
			sb.stub(vs.extensions, "getExtension").withArgs("vscode.git").returns({
				exports: { getAPI: () => ({ git: { path: "/custom/git" } }) },
				isActive: true,
			} as unknown as vs.Extension<unknown>);

			let gitResult: FakeSpawnResult = { exitCode: 1, stderr: "git not found" };
			const gitVersion = ChildProcessSpawnStub.gitVersion(() => gitResult);
			const gitClone = ChildProcessSpawnStub.gitClone();

			const openInBrowser = sb.stub(privateApi.envUtils, "openInBrowser").resolves(true);
			const showErrorMessage = sb.stub(vs.window, "showErrorMessage");

			// 1. Non-zero exit code from "git --version" -> shows error message; clicking "Setup Instructions" opens FLUTTER_DOWNLOAD_URL.
			showErrorMessage.onCall(0).resolves("Download SDK");
			showErrorMessage.onCall(1).resolves("Setup Instructions");

			await privateApi.sdkUtils!.showSdkActivationFailure(
				"Flutter",
				() => ({ candidatePaths: [], sdkInitScript: undefined }),
				FLUTTER_DOWNLOAD_URL,
				() => Promise.resolve(),
			);

			assert.deepStrictEqual(gitVersion.calls.map((c) => c.bin), ["/custom/git"]);
			gitClone.assertCalls([]);
			assert.ok(showErrorMessage.calledWithExactly(
				"Unable to clone Flutter because Git was not found. Please clone or download the Flutter SDK manually.",
				"Setup Instructions",
			));
			assert.ok(openInBrowser.calledOnceWithExactly(FLUTTER_DOWNLOAD_URL));

			// 2. Spawn error from "git --version" -> shows the same error message; dismissing it returns to the outer prompt.
			showErrorMessage.resetHistory();
			gitResult = { error: new Error("ENOENT") };
			showErrorMessage.onCall(0).resolves("Download SDK");
			showErrorMessage.onCall(1).resolves(undefined);
			showErrorMessage.onCall(2).resolves(undefined);

			await privateApi.sdkUtils!.showSdkActivationFailure(
				"Flutter",
				() => ({ candidatePaths: [], sdkInitScript: undefined }),
				FLUTTER_DOWNLOAD_URL,
				() => Promise.resolve(),
			);

			assert.equal(showErrorMessage.callCount, 3);
			assert.ok(showErrorMessage.secondCall.calledWithExactly(
				"Unable to clone Flutter because Git was not found. Please clone or download the Flutter SDK manually.",
				"Setup Instructions",
			));
		});

		it("returns to activation failure prompt when git check or folder selection is cancelled", async () => {
			// If the user cancels the "Checking for git" progress notification or cancels the folder selection dialog,
			// the clone workflow aborts without showing an error and returns to the initial "Could not find a Flutter SDK" prompt.
			let cancelGitCheck = true;
			let throwOnGitCancel = false;
			const origWithProgress = vs.window.withProgress.bind(vs.window);
			sb.stub(vs.window, "withProgress").callsFake(async <R>(options: vs.ProgressOptions, task: (progress: vs.Progress<{ message?: string; increment?: number }>, token: vs.CancellationToken) => Thenable<R>): Promise<R> => {
				if (options.title === "Checking for git" && cancelGitCheck) {
					const tokenSource = new vs.CancellationTokenSource();
					tokenSource.cancel();
					return task({ report: () => undefined }, tokenSource.token);
				}
				return origWithProgress(options, task);
			});

			ChildProcessSpawnStub.gitVersion(
				() => throwOnGitCancel ? { error: new Error("cancelled error") } : { exitCode: 0, stdout: "git version 2.40.0" },
			);
			const gitClone = ChildProcessSpawnStub.gitClone();

			const showErrorMessage = sb.stub(vs.window, "showErrorMessage");
			const showOpenDialog = sb.stub(vs.window, "showOpenDialog").resolves(undefined);

			// 1. Cancelled during "git --version" check (covers both normal exit and spawn error while cancelled).
			showErrorMessage.onCall(0).resolves("Download SDK");
			// eslint-disable-next-line @typescript-eslint/require-await -- Keep exceptions async.
			showErrorMessage.onCall(1).callsFake(async () => {
				throwOnGitCancel = true;
				return "Download SDK";
			});
			showErrorMessage.onCall(2).resolves(undefined);

			await privateApi.sdkUtils!.showSdkActivationFailure(
				"Flutter",
				() => ({ candidatePaths: [], sdkInitScript: undefined }),
				FLUTTER_DOWNLOAD_URL,
				() => Promise.resolve(),
			);

			assert.equal(showErrorMessage.callCount, 3);
			assert.equal(showOpenDialog.called, false);

			// 2. Cancelled during folder selection (showOpenDialog returns undefined).
			cancelGitCheck = false;
			throwOnGitCancel = false;
			showErrorMessage.resetHistory();
			showErrorMessage.onCall(0).resolves("Download SDK");
			showErrorMessage.onCall(1).resolves(undefined);

			await privateApi.sdkUtils!.showSdkActivationFailure(
				"Flutter",
				() => ({ candidatePaths: [], sdkInitScript: undefined }),
				FLUTTER_DOWNLOAD_URL,
				() => Promise.resolve(),
			);

			assert.equal(showErrorMessage.callCount, 2);
			assert.ok(showOpenDialog.calledOnce);
			gitClone.assertCalls([]);
		});

		it("shows error when git clone fails or errors, and suppresses error when cancelled", async () => {
			// Tests the three non-success outcomes of cloneFlutterWithProgress:
			// 1. Non-zero exit code from "git clone".
			// 2. Process spawn error from "git clone".
			// 3. User cancelling the "Cloning the Flutter SDK..." progress notification.
			let cancelClone = false;
			let cloneResult: FakeSpawnResult = { exitCode: 128, stderr: "fatal: repository not found" };
			const origWithProgress = vs.window.withProgress.bind(vs.window);
			sb.stub(vs.window, "withProgress").callsFake(async <R>(options: vs.ProgressOptions, task: (progress: vs.Progress<{ message?: string; increment?: number }>, token: vs.CancellationToken) => Thenable<R>): Promise<R> => {
				if (options.title === cloningFlutterMessage && cancelClone) {
					const tokenSource = new vs.CancellationTokenSource();
					tokenSource.cancel();
					return task({ report: () => undefined }, tokenSource.token);
				}
				return origWithProgress(options, task);
			});

			ChildProcessSpawnStub.gitVersion();
			ChildProcessSpawnStub.gitClone(() => cloneResult);

			const cloneDir = createTempDir();
			sb.stub(vs.window, "showOpenDialog").resolves([vs.Uri.file(cloneDir)]);
			const openInBrowser = sb.stub(privateApi.envUtils, "openInBrowser").resolves(true);
			const showErrorMessage = sb.stub(vs.window, "showErrorMessage");

			// 1. Non-zero exit code from git clone -> shows stderr error and setup instructions prompt.
			showErrorMessage.onCall(0).resolves("Download SDK");
			showErrorMessage.onCall(1).resolves(undefined);
			showErrorMessage.onCall(2).resolves("Setup Instructions");

			await privateApi.sdkUtils!.showSdkActivationFailure(
				"Flutter",
				() => ({ candidatePaths: [], sdkInitScript: undefined }),
				FLUTTER_DOWNLOAD_URL,
				() => Promise.resolve(),
			);

			assert.ok(showErrorMessage.calledWith("Failed to clone Flutter: fatal: repository not found"));
			assert.ok(showErrorMessage.calledWith(
				"Failed to clone Flutter using Git. Please clone or download the Flutter SDK manually.",
				"Setup Instructions",
			));
			assert.ok(openInBrowser.calledOnceWithExactly(FLUTTER_DOWNLOAD_URL));

			// 2. Spawn error from git clone -> logs error and shows manual setup message.
			const loggerErrorSpy = sb.spy(privateApi.logger, "error");
			showErrorMessage.resetHistory();
			cloneResult = { error: new Error("clone spawn error") };
			showErrorMessage.onCall(0).resolves("Download SDK");
			showErrorMessage.onCall(1).resolves(undefined);
			showErrorMessage.onCall(2).resolves(undefined);

			await privateApi.sdkUtils!.showSdkActivationFailure(
				"Flutter",
				() => ({ candidatePaths: [], sdkInitScript: undefined }),
				FLUTTER_DOWNLOAD_URL,
				() => Promise.resolve(),
			);

			assert.ok(loggerErrorSpy.calledWith('Failed to run "git clone" to download Flutter, so skipping "clone Flutter SDK" workflow: Error: clone spawn error'));
			assert.ok(showErrorMessage.calledWith(
				"Failed to clone Flutter using Git. Please clone or download the Flutter SDK manually.",
				"Setup Instructions",
			));

			// 3. Cancelled during git clone (both normal exit and error exit) -> no failure message shown.
			showErrorMessage.resetHistory();
			cancelClone = true;
			cloneResult = { exitCode: 1, stderr: "cancelled" };
			showErrorMessage.onCall(0).resolves("Download SDK");
			// eslint-disable-next-line @typescript-eslint/require-await -- Keep exceptions async.
			showErrorMessage.onCall(1).callsFake(async () => {
				cloneResult = { error: new Error("cancelled error") };
				return "Download SDK";
			});
			showErrorMessage.onCall(2).resolves(undefined);

			await privateApi.sdkUtils!.showSdkActivationFailure(
				"Flutter",
				() => ({ candidatePaths: [], sdkInitScript: undefined }),
				FLUTTER_DOWNLOAD_URL,
				() => Promise.resolve(),
			);

			assert.equal(showErrorMessage.callCount, 3);
			assert.ok(showErrorMessage.getCalls().every((c) => (c.args[0] as string).startsWith("Could not find a Flutter SDK.")));
		});

		it("clones Flutter into selected folder, sets global Flutter SDK path, initializes Flutter, and reloads extension", async () => {
			// Full happy path when clicking "Download SDK" for Flutter:
			// checks "git --version", prompts for a target directory, runs "git clone -b stable https://github.com/flutter/flutter.git",
			// saves the cloned flutter directory to global dart.flutterSdkPath, runs "flutter --help" to initialize Flutter,
			// offers to add Flutter to PATH, reloads the extension, and re-runs commandToReRun.
			await setConfigForTest("dart", "flutterSdkPath", undefined);

			const cloneDir = createTempDir();
			const expectedFlutterFolder = path.join(cloneDir, "flutter");

			const gitVersion = ChildProcessSpawnStub.gitVersion();
			const gitClone = ChildProcessSpawnStub.gitClone();
			const flutterHelp = ChildProcessSpawnStub.flutterHelp();

			sb.stub(vs.window, "showErrorMessage").resolves("Download SDK");
			sb.stub(vs.window, "showOpenDialog").resolves([vs.Uri.file(cloneDir)]);
			// Dismiss the "Add SDK to PATH" prompt with "No Thanks".
			// eslint-disable-next-line @typescript-eslint/require-await -- Keep exceptions async.
			const showInfo = sb.stub(vs.window, "showInformationMessage").callsFake(async (msg: string) => {
				if (msg === addSdkToPathPrompt("Flutter"))
					return noThanksAction;
				return undefined;
			});

			const rerunStub = executeCommandStub.withArgs("flutter.createProject").resolves();

			await privateApi.sdkUtils!.showSdkActivationFailure(
				"Flutter",
				() => ({ candidatePaths: [], sdkInitScript: undefined }),
				FLUTTER_DOWNLOAD_URL,
				() => Promise.resolve(),
				"flutter.createProject",
			);

			assert.equal(gitVersion.calls.length, 1);
			assert.ok(ChildProcessSpawnStub.includesArg(gitVersion.calls[0].args, "--version"));
			assert.equal(gitClone.calls.length, 1);
			assert.equal(gitClone.calls[0].cwd, cloneDir);
			assert.equal(gitClone.calls[0].args?.join(" "), "clone -b stable https://github.com/flutter/flutter.git");
			assert.equal(flutterHelp.calls.length, 1);
			assert.ok(ChildProcessSpawnStub.isExecutable(flutterHelp.calls[0].bin, executableNames.flutter) && ChildProcessSpawnStub.includesArg(flutterHelp.calls[0].args, "--help"));
			assert.equal(vs.workspace.getConfiguration("dart").inspect("flutterSdkPath")?.globalValue, expectedFlutterFolder);
			assert.ok(showInfo.calledWith(addSdkToPathPrompt("Flutter")));
			assert.ok(reloadExtensionStub.calledOnceWithExactly("_dart.reloadExtension", ExtensionRestartReason.AfterFlutterClone));
			assert.ok(rerunStub.calledOnceWithExactly("flutter.createProject"));
		});

		it("copies the SDK bin path to the clipboard from manual instructions after cloning Flutter", async function () {
			if (isWin || !addToPathInstructionsUrl)
				return this.skip();

			const originalShell = process.env.SHELL;
			process.env.SHELL = "/bin/fish";
			defer("restore SHELL", () => {
				if (originalShell === undefined)
					delete process.env.SHELL;
				else
					process.env.SHELL = originalShell;
			});

			await setConfigForTest("dart", "flutterSdkPath", undefined);

			const cloneDir = createTempDir();
			const expectedFlutterFolder = path.join(cloneDir, "flutter");

			ChildProcessSpawnStub.gitVersion();
			ChildProcessSpawnStub.gitClone();
			ChildProcessSpawnStub.flutterHelp();

			sb.stub(vs.window, "showErrorMessage").resolves("Download SDK");
			sb.stub(vs.window, "showOpenDialog").resolves([vs.Uri.file(cloneDir)]);
			const showInfo = sb.stub(vs.window, "showInformationMessage");
			showInfo.withArgs(addSdkToPathPrompt("Flutter"), openInstructionsAction, copySdkBinPathToClipboardAction, noThanksAction)
				.onFirstCall().resolves(copySdkBinPathToClipboardAction)
				.onSecondCall().resolves(noThanksAction);

			await vs.env.clipboard.writeText("");

			await privateApi.sdkUtils!.showSdkActivationFailure(
				"Flutter",
				() => ({ candidatePaths: [], sdkInitScript: undefined }),
				FLUTTER_DOWNLOAD_URL,
				() => Promise.resolve(),
			);

			assert.equal(await vs.env.clipboard.readText(), path.join(expectedFlutterFolder, "bin"));
		});
	});

	describe("scanWorkspace", () => {
		// Clears the environment variables that can affect SDK searching so tests are
		// independent of the machine they're run on. Callers should still set
		// process.env.PATH and stub workspace folders as required.
		function useIsolatedSdkSearch(): void {
			const originalPath = process.env.PATH;
			const originalFlutterRoot = process.env.FLUTTER_ROOT;
			process.env.PATH = "";
			delete process.env.FLUTTER_ROOT;
			defer("restore PATH and FLUTTER_ROOT", () => {
				if (originalPath === undefined)
					delete process.env.PATH;
				else
					process.env.PATH = originalPath;
				if (originalFlutterRoot === undefined)
					delete process.env.FLUTTER_ROOT;
				else
					process.env.FLUTTER_ROOT = originalFlutterRoot;
			});
		}

		function setWorkspaceFolders(folderPaths: string[]): void {
			sb.stub(vs.workspace, "workspaceFolders").get(() => folderPaths.map((folder, index) => ({
				uri: vs.Uri.file(folder),
				name: path.basename(folder),
				index,
			})));
			privateApi.clearCaches();
			defer("clear caches", () => privateApi.clearCaches());
		}

		describe("Dart SDK search precedence", () => {
			function createDartProject(parent: string, name = "dart_proj"): string {
				const projectDir = path.join(parent, name);
				touchFile(path.join(projectDir, "pubspec.yaml"), `name: ${name}\n`);
				return projectDir;
			}

			it("prefers a Fuchsia SDK over dart.sdkPath and PATH", async () => {
				useIsolatedSdkSearch();
				const tempDir = createTempDir();
				fs.mkdirSync(path.join(tempDir, ".jiri_root"), { recursive: true });
				const fuchsiaDartSdk = path.join(tempDir, "third_party/dart/tools/sdks/dart-sdk");
				createFakeDartSdk(fuchsiaDartSdk, { version: "3.7.0" });
				setWorkspaceFolders([createDartProject(tempDir)]);

				const configuredSdk = path.join(tempDir, "configured-sdk");
				createFakeDartSdk(configuredSdk, { version: "3.4.0" });
				await setConfigForTest("dart", "sdkPath", configuredSdk);
				const pathSdk = path.join(tempDir, "path-sdk");
				createFakeDartSdk(pathSdk, { version: "3.5.0" });
				process.env.PATH = path.join(pathSdk, "bin");

				const wc = await privateApi.sdkUtils!.scanWorkspace();
				assert.equal(wc.sdks.dart, fuchsiaDartSdk);
				assert.equal(wc.sdks.dartVersion, "3.7.0");
			});

			it("prefers the Flutter SDK's embedded Dart SDK over dart.sdkPath for a Flutter project", async () => {
				useIsolatedSdkSearch();
				const tempDir = createTempDir();
				const flutterSdk = path.join(tempDir, "flutter-sdk");
				createFakeFlutterSdk(flutterSdk, { withDartSdk: true });
				const embeddedDartSdk = path.join(flutterSdk, "bin", "cache", "dart-sdk");
				await setConfigForTest("dart", "flutterSdkPath", flutterSdk);

				// scanWorkspace runs "flutter --help" to initialize the Flutter SDK for Flutter projects,
				// but the fake binary is not runnable so complete it immediately.
				ChildProcessSpawnStub.flutterHelp();

				const flutterProjectDir = path.join(tempDir, "flutter_proj");
				touchFile(path.join(flutterProjectDir, FLUTTER_CREATE_PROJECT_TRIGGER_FILE));
				setWorkspaceFolders([flutterProjectDir]);

				const configuredSdk = path.join(tempDir, "configured-sdk");
				createFakeDartSdk(configuredSdk, { version: "3.4.0" });
				await setConfigForTest("dart", "sdkPath", configuredSdk);

				const wc = await privateApi.sdkUtils!.scanWorkspace();
				assert.equal(wc.sdks.dart, embeddedDartSdk);
			});

			it("follows the non-Flutter SDK precedence order", async () => {
				useIsolatedSdkSearch();
				const tempDir = createTempDir();
				setWorkspaceFolders([createDartProject(tempDir)]);

				// Create a distinct fake SDK for every search-path source so the selected
				// path (and version) proves which source won at each step.
				const configuredSdk = path.join(tempDir, "configured-sdk");
				createFakeDartSdk(configuredSdk, { version: "3.4.0" });
				const commandSdk = path.join(tempDir, "command-sdk");
				createFakeDartSdk(commandSdk, { version: "3.5.0" });
				const pathSdk = path.join(tempDir, "path-sdk");
				createFakeDartSdk(pathSdk, { version: "3.6.0" });
				const flutterSdk = path.join(tempDir, "flutter-sdk");
				createFakeFlutterSdk(flutterSdk, { withDartSdk: true });
				const embeddedDartSdk = path.join(flutterSdk, "bin", "cache", "dart-sdk");

				await setConfigForTest("dart", "sdkPath", configuredSdk);
				await setConfigForTest("dart", "getDartSdkCommand", {
					executable: process.execPath,
					args: ["-e", `console.log(${JSON.stringify(commandSdk)})`],
				});
				await setConfigForTest("dart", "flutterSdkPath", flutterSdk);

				// With PATH unset entirely, the configured SDK still wins (missing-PATH fallback).
				delete process.env.PATH;
				let wc = await privateApi.sdkUtils!.scanWorkspace();
				assert.equal(wc.sdks.dart, configuredSdk);
				assert.equal(wc.sdks.dartVersion, "3.4.0");

				// Removing dart.sdkPath falls through to dart.getDartSdkCommand, which also wins over PATH.
				await setConfigForTest("dart", "sdkPath", undefined);
				process.env.PATH = path.join(pathSdk, "bin");
				wc = await privateApi.sdkUtils!.scanWorkspace();
				assert.equal(wc.sdks.dart, commandSdk);
				assert.equal(wc.sdks.dartVersion, "3.5.0");

				// Removing the custom command falls through to PATH, which wins over the Flutter fallback.
				await setConfigForTest("dart", "getDartSdkCommand", undefined);
				wc = await privateApi.sdkUtils!.scanWorkspace();
				assert.equal(wc.sdks.dart, pathSdk);
				assert.equal(wc.sdks.dartVersion, "3.6.0");

				// With an empty PATH, the Flutter SDK's embedded Dart SDK is used as a last resort.
				process.env.PATH = "";
				wc = await privateApi.sdkUtils!.scanWorkspace();
				assert.equal(wc.sdks.dart, embeddedDartSdk);
			});

			it("prefers dart.sdkPath but falls back to the Bazel workspace's default Dart SDK", async function () {
				// Bazel flutter.json is not supported on Windows (tryProcessBazelFlutterConfig is a no-op there).
				if (isWin)
					return this.skip();

				useIsolatedSdkSearch();
				const tempDir = createTempDir();
				touchFile(path.join(tempDir, "WORKSPACE"));
				const flutterSdk = path.join(tempDir, "flutter-sdk");
				createFakeFlutterSdk(flutterSdk, { withDartSdk: false });
				const bazelDartSdk = path.join(tempDir, "dart-sdk");
				createFakeDartSdk(bazelDartSdk, { version: "3.5.0" });
				touchFile(path.join(tempDir, "dart/config/ide/flutter.json"), JSON.stringify({
					sdkHome: flutterSdk,
					defaultDartSdk: bazelDartSdk,
				}));
				setWorkspaceFolders([tempDir]);

				// A configured dart.sdkPath is a higher-priority candidate and wins over defaultDartSdk.
				const configuredSdk = path.join(tempDir, "configured-sdk");
				createFakeDartSdk(configuredSdk, { version: "3.4.0" });
				await setConfigForTest("dart", "sdkPath", configuredSdk);

				let wc = await privateApi.sdkUtils!.scanWorkspace();
				assert.equal(wc.sdks.dart, configuredSdk);
				assert.equal(wc.sdks.dartVersion, "3.4.0");

				// With the higher-priority candidate removed, defaultDartSdk is used as the fallback.
				await setConfigForTest("dart", "sdkPath", undefined);
				wc = await privateApi.sdkUtils!.scanWorkspace();
				assert.equal(wc.sdks.dart, bazelDartSdk);
				assert.equal(wc.sdks.dartVersion, "3.5.0");
			});
		});

		it("returns early when analyzerSshHost is configured", async () => {
			// When dart.analyzerSshHost is configured, the analysis server runs over SSH on a remote host,
			// so scanWorkspace skips local workspace/SDK scanning and returns a WorkspaceContext with config.sdkPath.
			await setConfigForTest("dart", "analyzerSshHost", "my-ssh-host");
			await setConfigForTest("dart", "sdkPath", "/remote/dart-sdk");

			const wc = await privateApi.sdkUtils!.scanWorkspace();
			assert.equal(wc.sdks.dart, "/remote/dart-sdk");
			assert.equal(wc.sdks.flutter, undefined);
		});

		it("handles Flutter projects, snap initialization, missing version file, and Fuchsia/Dart SDK roots", async () => {
			// Set up a workspace root that is simultaneously a Dart SDK repo (.git + README.dart-sdk + DEPS),
			// a Fuchsia tree (.jiri_root), and a Bazel workspace (WORKSPACE) containing a standard Dart project (pubspec.yaml).
			const tempDir = createTempDir();
			fs.mkdirSync(path.join(tempDir, ".git"), { recursive: true });
			touchFile(path.join(tempDir, "README.dart-sdk"));
			touchFile(path.join(tempDir, "DEPS"));
			fs.mkdirSync(path.join(tempDir, ".jiri_root"), { recursive: true });
			touchFile(path.join(tempDir, "WORKSPACE"));
			touchFile(path.join(tempDir, "pubspec.yaml"), "name: dart_proj\n");

			// Set up a second workspace folder containing FLUTTER_CREATE_PROJECT_TRIGGER_FILE so it is detected as a Flutter project.
			const flutterProj = path.join(tempDir, "flutter_proj");
			touchFile(path.join(flutterProj, FLUTTER_CREATE_PROJECT_TRIGGER_FILE));

			// Put a snap flutter symlink on PATH ahead of an uninitialized Flutter SDK directory.
			// On the first search, findFlutterSdk sees no initialized SDK and returns the snap symlink as sdkInitScript.
			const snapBinDir = path.join(tempDir, "snap", "bin");
			const snapBinary = path.join(tempDir, "usr", "bin", "snap");
			const realFlutterSdk = path.join(tempDir, "real-flutter-sdk");
			touchFile(snapBinary);
			fs.mkdirSync(snapBinDir, { recursive: true });
			const snapFlutterLink = path.join(snapBinDir, executableNames.flutter);
			createSymlinkOrStub(snapBinary, snapFlutterLink);

			// When scanWorkspace runs "<snapFlutterLink> --help" to initialize the SDK, create the Flutter SDK on disk
			// (without a version file, to also test the MISSING_VERSION_FILE_VERSION fallback for main/master builds).
			ChildProcessSpawnStub.flutterHelp(() => createFakeFlutterSdk(realFlutterSdk, { version: null, withDartSdk: true }));

			sb.stub(vs.workspace, "workspaceFolders").get(() => [
				{ uri: vs.Uri.file(tempDir), name: "root", index: 0 },
				{ uri: vs.Uri.file(flutterProj), name: "flutter_proj", index: 1 },
			]);
			privateApi.clearCaches();
			defer("clear caches", () => privateApi.clearCaches());

			useIsolatedSdkSearch();
			process.env.PATH = `${snapBinDir}${path.delimiter}${path.join(realFlutterSdk, "bin")}`;

			// Configure an invalid workspace-level dart.flutterSdkPath so warnIfBadConfigSdk is triggered once realFlutterSdk is found on PATH.
			const badFlutterPath = path.join(tempDir, "bad-flutter-sdk");
			await setWorkspaceConfigForTest("dart", "flutterSdkPath", badFlutterPath);
			const showWarningMessage = sb.stub(vs.window, "showWarningMessage").resolves(undefined);

			const wc = await privateApi.sdkUtils!.scanWorkspace();
			assert.equal(wc.hasAnyFlutterProjects, true);
			assert.equal(wc.hasAnyStandardDartProjects, true);
			assert.equal(wc.hasProjectsInFuchsiaTree, true);
			assert.equal(wc.sdks.flutter, realFlutterSdk);
			assert.equal(wc.sdks.flutterVersion, MISSING_VERSION_FILE_VERSION);
			assert.ok(showWarningMessage.calledWith(
				`The SDK configured in dart.flutterSdkPath is not a valid SDK folder: ${badFlutterPath}`,
				openSettingsAction,
			));
		});

		it("handles non-Dart workspace, forceFlutterWorkspace, and fallback Flutter initialization for Dart SDK", async () => {
			// Create a Flutter SDK whose embedded bin/cache/dart-sdk has not yet been downloaded.
			const tempDir = createTempDir();
			const flutterSdk = path.join(tempDir, "flutter-sdk");
			createFakeFlutterSdk(flutterSdk, { withDartSdk: false });

			// When scanWorkspace runs "flutter --help" to initialize Flutter, populate bin/cache/dart-sdk.
			ChildProcessSpawnStub.flutterHelp(() => createFakeDartSdk(path.join(flutterSdk, "bin", "cache", "dart-sdk")));

			// Open an empty workspace with no pubspec.yaml and no .dart files.
			sb.stub(vs.workspace, "workspaceFolders").get(() => [
				{ uri: vs.Uri.file(tempDir), name: "empty", index: 0 },
			]);
			sb.stub(vs.workspace, "findFiles").resolves([]);
			privateApi.clearCaches();
			defer("clear caches", () => privateApi.clearCaches());

			useIsolatedSdkSearch();

			await setConfigForTest("dart", "flutterSdkPath", flutterSdk);
			await setConfigForTest("dart", "sdkPath", undefined);

			// Because there are no Flutter or Dart projects in the workspace:
			// 1. Analytics, startup prompts, and SDK update checks are disabled on workspaceConfig.
			// 2. Even though no Flutter project was open (so Flutter wasn't initialized earlier in scanWorkspace),
			//    fallback initialization runs "flutter --help" to obtain a Dart SDK from flutterSdk/bin/cache/dart-sdk.
			const wc = await privateApi.sdkUtils!.scanWorkspace();
			assert.equal(wc.hasAnyFlutterProjects, false);
			assert.equal(wc.hasAnyStandardDartProjects, false);
			assert.equal(wc.config.disableAnalytics, true);
			assert.equal(wc.config.disableStartupPrompts, true);
			assert.equal(wc.config.disableSdkUpdateChecks, true);
			assert.equal(wc.sdks.dart, path.join(flutterSdk, "bin", "cache", "dart-sdk"));

			// On non-Windows platforms, adding a Bazel WORKSPACE and dart/config/ide/flutter.json causes
			// processBazelWorkspace / tryReadFlutterJson to set forceFlutterWorkspace = true and read sdkHome.
			if (!isWin) {
				touchFile(path.join(tempDir, "WORKSPACE"));
				touchFile(path.join(tempDir, "dart/config/ide/flutter.json"), JSON.stringify({
					sdkHome: flutterSdk,
				}));
				privateApi.clearCaches();
				const wcBazel = await privateApi.sdkUtils!.scanWorkspace();
				assert.equal(wcBazel.hasAnyFlutterProjects, true);
				assert.equal(wcBazel.sdks.flutter, flutterSdk);
			}
		});

		it("skips post-lookup Flutter initialization fallback when skipFlutterInitialization is set in a Bazel workspace", async function () {
			// Bazel flutter.json is not supported on Windows (tryProcessBazelFlutterConfig is a no-op there).
			if (isWin)
				return this.skip();

			useIsolatedSdkSearch();
			await setConfigForTest("dart", "sdkPath", undefined);
			await setConfigForTest("dart", "flutterSdkPath", undefined);

			const tempDir = createTempDir();
			touchFile(path.join(tempDir, "WORKSPACE"));
			const flutterSdk = path.join(tempDir, "flutter-sdk");
			createFakeFlutterSdk(flutterSdk, { withDartSdk: false });
			touchFile(path.join(tempDir, "dart/config/ide/flutter.json"), JSON.stringify({
				sdkHome: flutterSdk,
				defaultDartSdk: path.join(tempDir, "missing-dart-sdk"),
			}));
			setWorkspaceFolders([tempDir]);

			const spawn = ChildProcessSpawnStub.flutterHelp(() => createFakeDartSdk(path.join(flutterSdk, "bin", "cache", "dart-sdk")));

			const wc = await privateApi.sdkUtils!.scanWorkspace();
			assert.equal(wc.config.skipFlutterInitialization, true);
			assert.equal(wc.hasAnyFlutterProjects, true);
			assert.equal(wc.sdks.flutter, flutterSdk);
			assert.equal(wc.sdks.dart, undefined);
			spawn.assertCalls([]);
		});

		it("detects Dart SDK repository root from subfolder only when .git exists", async () => {
			let currentWorkspacePath = "";
			sb.stub(vs.workspace, "workspaceFolders").get(() => [
				{ uri: vs.Uri.file(currentWorkspacePath), name: "dart-sdk-test", index: 0 },
			]);
			sb.stub(vs.workspace, "findFiles").resolves([]);
			defer("clear caches", () => privateApi.clearCaches());

			async function scanRepoFolder(setup: { gitType?: "directory" | "file"; openRoot?: boolean }): Promise<boolean | undefined> {
				const repoRoot = createTempDir();
				const subfolder = path.join(repoRoot, "pkg", "analyzer");
				fs.mkdirSync(subfolder, { recursive: true });
				touchFile(path.join(repoRoot, "README.dart-sdk"));
				touchFile(path.join(repoRoot, "DEPS"));

				if (setup.gitType === "directory")
					fs.mkdirSync(path.join(repoRoot, ".git"), { recursive: true });
				else if (setup.gitType === "file")
					touchFile(path.join(repoRoot, ".git"), "gitdir: /some/git/worktree\n");

				currentWorkspacePath = setup.openRoot ? repoRoot : subfolder;
				privateApi.clearCaches();
				const wc = await privateApi.sdkUtils!.scanWorkspace();
				return wc.config.disableAutomaticPub;
			}

			assert.equal(await scanRepoFolder({ gitType: "directory" }), true);
			assert.equal(await scanRepoFolder({ gitType: "file" }), true);
			assert.equal(await scanRepoFolder({ gitType: "directory", openRoot: true }), true);
			assert.equal(await scanRepoFolder({ gitType: "file", openRoot: true }), true);
			assert.equal(await scanRepoFolder({ openRoot: true }), undefined);
			assert.equal(await scanRepoFolder({}), undefined);
		});

		it("detects a Flutter repo root and short-circuits pubspec scanning once both Dart and Flutter projects are found", async () => {
			const origPath = process.env.PATH;
			const origFlutterRoot = process.env.FLUTTER_ROOT;
			process.env.PATH = "";
			delete process.env.FLUTTER_ROOT;
			defer("restore PATH and FLUTTER_ROOT", () => {
				if (origPath === undefined)
					delete process.env.PATH;
				else
					process.env.PATH = origPath;
				if (origFlutterRoot === undefined)
					delete process.env.FLUTTER_ROOT;
				else
					process.env.FLUTTER_ROOT = origFlutterRoot;
			});
			await setConfigForTest("dart", "flutterSdkPath", undefined);
			await setConfigForTest("dart", "sdkPath", undefined);
			ChildProcessSpawnStub.flutterHelp();

			const repoTempDir = createTempDir();
			fs.mkdirSync(path.join(repoTempDir, "bin", "cache", "dart-sdk"), { recursive: true });
			touchFile(path.join(repoTempDir, "bin", "flutter"));

			sb.stub(vs.workspace, "workspaceFolders").get(() => [
				{ uri: vs.Uri.file(repoTempDir), name: "flutter-repo", index: 0 },
			]);
			privateApi.clearCaches();
			defer("clear caches", () => privateApi.clearCaches());

			const wcRepo = await privateApi.sdkUtils!.scanWorkspace();
			assert.equal(wcRepo.hasAnyFlutterProjects, true);
			assert.equal(wcRepo.hasAnyStandardDartProjects, false);
			assert.equal(wcRepo.firstFlutterProject, repoTempDir);

			// Now verify scanWorkspace short-circuits once a Dart and a Flutter project have both been found.
			// Place the Dart project at depth 2, Flutter project at depth 3, and third project at depth 4
			// so BFS traversal order is deterministic regardless of filesystem readdir ordering.
			const multiTempDir = createTempDir();
			const dartProj = path.join(multiTempDir, "dart_proj");
			const flutterProj = path.join(multiTempDir, "level2", "flutter_proj");
			const thirdProj = path.join(multiTempDir, "level2", "level3", "third_proj");
			touchFile(path.join(dartProj, "pubspec.yaml"), "name: dart_proj\n");
			touchFile(path.join(flutterProj, "pubspec.yaml"), "name: flutter_proj\ndependencies:\n  flutter:\n    sdk: flutter\n");
			touchFile(path.join(thirdProj, "pubspec.yaml"), "name: third_proj\n");

			sb.stub(vs.workspace, "workspaceFolders").get(() => [
				{ uri: vs.Uri.file(multiTempDir), name: "multi", index: 0 },
			]);
			privateApi.clearCaches();

			const readFileSpy = sb.spy(fileSystem, "readFileSync");
			const wcMulti = await privateApi.sdkUtils!.scanWorkspace();
			assert.equal(wcMulti.hasAnyStandardDartProjects, true);
			assert.equal(wcMulti.hasAnyFlutterProjects, true);
			assert.equal(wcMulti.firstDartProject, dartProj);
			assert.equal(wcMulti.firstFlutterProject, flutterProj);

			const readPaths = new Set(readFileSpy.getCalls().map((call) => String(call.args[0])));
			assert.equal(readPaths.has(path.join(dartProj, "pubspec.yaml")), true, "Expected Dart project pubspec.yaml to be read");
			assert.equal(readPaths.has(path.join(flutterProj, "pubspec.yaml")), true, "Expected Flutter project pubspec.yaml to be read");
			assert.equal(readPaths.has(path.join(thirdProj, "pubspec.yaml")), false, "Expected third project pubspec.yaml not to be read after short-circuit");
		});

		it("invalidates project folder cache after handleNewProjects creates a Flutter project from trigger file", async () => {
			const origPath = process.env.PATH;
			const origFlutterRoot = process.env.FLUTTER_ROOT;
			process.env.PATH = "";
			delete process.env.FLUTTER_ROOT;
			defer("restore PATH and FLUTTER_ROOT", () => {
				if (origPath === undefined)
					delete process.env.PATH;
				else
					process.env.PATH = origPath;
				if (origFlutterRoot === undefined)
					delete process.env.FLUTTER_ROOT;
				else
					process.env.FLUTTER_ROOT = origFlutterRoot;
			});
			await setConfigForTest("dart", "flutterSdkPath", undefined);
			await setConfigForTest("dart", "sdkPath", undefined);
			ChildProcessSpawnStub.flutterHelp();

			const tempDir = createTempDir();
			touchFile(path.join(tempDir, FLUTTER_CREATE_PROJECT_TRIGGER_FILE));

			sb.stub(vs.workspace, "workspaceFolders").get(() => [
				{ uri: vs.Uri.file(tempDir), name: "new_flutter_app", index: 0 },
			]);
			privateApi.clearCaches();
			defer("clear caches", () => privateApi.clearCaches());

			// Initial scanWorkspace() caches the pre-creation scan (trigger file only, no pubspec.yaml yet).
			await privateApi.sdkUtils!.scanWorkspace();
			assert.deepStrictEqual(await extApi.workspace.findProjectFolders(), []);

			// Simulate handleNewProjects() running `_flutter.create` to generate pubspec.yaml and lib/main.dart.
			executeCommandStub.withArgs("_flutter.create", sinon.match.any).callsFake(() => {
				touchFile(path.join(tempDir, "pubspec.yaml"), "name: new_flutter_app\n");
				touchFile(path.join(tempDir, "lib", "main.dart"), "void main() {}\n");
				return Promise.resolve(0);
			});
			sb.stub(vs.window, "showInformationMessage").resolves(undefined);
			sb.stub(vs.window, "showTextDocument").resolves(undefined);

			await privateApi.handleNewProjects();

			// The cache must have been invalidated so pubspec-only discovery finds the new project immediately.
			assert.deepStrictEqual(await extApi.workspace.findProjectFolders(), [tempDir]);
		});

		describe("Flutter initialization", () => {
			async function setupFlutterWorkspace({ withDartWrapper = true, version = "3.24.0", versionFile = "json" }: { withDartWrapper?: boolean; version?: string | null; versionFile?: "legacy" | "json" | "none" } = {}): Promise<string> {
				useIsolatedSdkSearch();

				const tempDir = createTempDir();
				const flutterSdk = path.join(tempDir, "flutter-sdk");
				createFakeFlutterSdk(flutterSdk, {
					withDartSdk: true,
					withDartWrapper,
					version: versionFile === "legacy" ? version : null,
				});
				if (versionFile === "json" && version !== null)
					touchFile(path.join(flutterSdk, "bin", "cache", "flutter.version.json"), JSON.stringify({ flutterVersion: version }));

				const flutterProj = path.join(tempDir, "flutter_proj");
				touchFile(path.join(flutterProj, "pubspec.yaml"), "name: flutter_proj\ndependencies:\n  flutter:\n    sdk: flutter\n");
				setWorkspaceFolders([flutterProj]);

				await setConfigForTest("dart", "flutterSdkPath", flutterSdk);
				await setConfigForTest("dart", "sdkPath", undefined);
				return flutterSdk;
			}

			it("uses bin/dart --version when bin/dart and flutter.version.json exist", async () => {
				const flutterSdk = await setupFlutterWorkspace({ versionFile: "json" });
				const dartSpawn = ChildProcessSpawnStub.flutterDartVersion();
				const flutterSpawn = ChildProcessSpawnStub.flutterHelp();

				const wc = await privateApi.sdkUtils!.scanWorkspace();

				dartSpawn.assertCalls([
					{ cwd: undefined, bin: path.join(flutterSdk, flutterDartPath), args: ["--version"] },
				]);
				flutterSpawn.assertCalls([]);
				assert.equal(wc.sdks.flutterVersion, "3.24.0");
			});

			it("uses bin/dart --version when valid legacy version exists even if flutter.version.json is corrupted", async () => {
				const flutterSdk = await setupFlutterWorkspace({ versionFile: "legacy", version: "3.24.0" });
				const dartSpawn = ChildProcessSpawnStub.flutterDartVersion();
				const flutterSpawn = ChildProcessSpawnStub.flutterHelp();

				let wc = await privateApi.sdkUtils!.scanWorkspace();
				dartSpawn.assertCalls([
					{ cwd: undefined, bin: path.join(flutterSdk, flutterDartPath), args: ["--version"] },
				]);
				flutterSpawn.assertCalls([]);
				assert.equal(wc.sdks.flutterVersion, "3.24.0");

				// Corrupt JSON alongside a valid legacy version file still falls back to legacy version in getSdkVersion().
				touchFile(path.join(flutterSdk, "bin", "cache", "flutter.version.json"), "{not valid json");
				privateApi.clearCaches();
				wc = await privateApi.sdkUtils!.scanWorkspace();
				dartSpawn.assertCalls([
					{ cwd: undefined, bin: path.join(flutterSdk, flutterDartPath), args: ["--version"] },
					{ cwd: undefined, bin: path.join(flutterSdk, flutterDartPath), args: ["--version"] },
				]);
				flutterSpawn.assertCalls([]);
				assert.equal(wc.sdks.flutterVersion, "3.24.0");
			});

			it("skips bin/dart --version and runs flutter --suppress-analytics --help when no version file exists", async () => {
				const flutterSdk = await setupFlutterWorkspace({ versionFile: "none" });
				const versionJsonPath = path.join(flutterSdk, "bin", "cache", "flutter.version.json");
				const dartSpawn = ChildProcessSpawnStub.flutterDartVersion();
				const flutterSpawn = ChildProcessSpawnStub.flutterHelp(() => touchFile(versionJsonPath, JSON.stringify({ flutterVersion: "3.50.1" })));

				const wc = await privateApi.sdkUtils!.scanWorkspace();

				dartSpawn.assertCalls([]);
				flutterSpawn.assertCalls([
					{ cwd: undefined, bin: path.join(flutterSdk, flutterPath), args: ["--suppress-analytics", "--help"] },
				]);
				assert.equal(wc.sdks.flutterVersion, "3.50.1");
			});

			it("skips bin/dart --version without error logs when flutter.version.json is corrupted and no legacy version exists", async () => {
				const flutterSdk = await setupFlutterWorkspace({ versionFile: "none" });
				const versionJsonPath = path.join(flutterSdk, "bin", "cache", "flutter.version.json");
				touchFile(versionJsonPath, "{not valid json");
				const loggerErrorSpy = sb.spy(privateApi.logger, "error");
				const dartSpawn = ChildProcessSpawnStub.flutterDartVersion();
				const flutterSpawn = ChildProcessSpawnStub.flutterHelp(() => touchFile(versionJsonPath, JSON.stringify({ flutterVersion: "3.50.1" })));

				const wc = await privateApi.sdkUtils!.scanWorkspace();

				dartSpawn.assertCalls([]);
				flutterSpawn.assertCalls([
					{ cwd: undefined, bin: path.join(flutterSdk, flutterPath), args: ["--suppress-analytics", "--help"] },
				]);
				assert.equal(wc.sdks.flutterVersion, "3.50.1");
				assert.equal(loggerErrorSpy.called, false);
			});

			it("falls back to flutter --suppress-analytics --help when bin/dart --version invalidates the version file", async () => {
				const flutterSdk = await setupFlutterWorkspace({ versionFile: "json", version: "3.24.0" });
				const versionJsonPath = path.join(flutterSdk, "bin", "cache", "flutter.version.json");
				const dartSpawn = ChildProcessSpawnStub.flutterDartVersion(() => fs.rmSync(versionJsonPath, { force: true }));
				const flutterSpawn = ChildProcessSpawnStub.flutterHelp(() => touchFile(versionJsonPath, JSON.stringify({ flutterVersion: "3.50.1" })));

				const wc = await privateApi.sdkUtils!.scanWorkspace();

				dartSpawn.assertCalls([
					{ cwd: undefined, bin: path.join(flutterSdk, flutterDartPath), args: ["--version"] },
				]);
				flutterSpawn.assertCalls([
					{ cwd: undefined, bin: path.join(flutterSdk, flutterPath), args: ["--suppress-analytics", "--help"] },
				]);
				assert.equal(wc.sdks.flutterVersion, "3.50.1");
			});

			it("falls back to flutter --suppress-analytics --help when bin/dart is missing", async () => {
				const flutterSdk = await setupFlutterWorkspace({ withDartWrapper: false, versionFile: "json" });
				const dartSpawn = ChildProcessSpawnStub.flutterDartVersion();
				const flutterSpawn = ChildProcessSpawnStub.flutterHelp();

				const wc = await privateApi.sdkUtils!.scanWorkspace();

				dartSpawn.assertCalls([]);
				flutterSpawn.assertCalls([
					{ cwd: undefined, bin: path.join(flutterSdk, flutterPath), args: ["--suppress-analytics", "--help"] },
				]);
				assert.equal(wc.sdks.flutterVersion, "3.24.0");
			});

			async function expectFallbackOnDartInitFailure(result: FakeSpawnResult, expectedWarningFragment: string): Promise<void> {
				const flutterSdk = await setupFlutterWorkspace({ versionFile: "json", version: "3.24.0" });
				const versionJsonPath = path.join(flutterSdk, "bin", "cache", "flutter.version.json");
				const showErrorMessage = sb.stub(vs.window, "showErrorMessage").resolves(undefined);
				const channelShowStub = sb.stub(privateApi.getOutputChannel("flutter initialization"), "show");
				const loggerErrorSpy = sb.spy(privateApi.logger, "error");
				const loggerWarnSpy = sb.spy(privateApi.logger, "warn");
				const dartSpawn = ChildProcessSpawnStub.flutterDartVersion(() => {
					fs.rmSync(versionJsonPath, { force: true });
					return result;
				});
				const flutterSpawn = ChildProcessSpawnStub.flutterHelp(() => touchFile(versionJsonPath, JSON.stringify({ flutterVersion: "3.50.1" })));

				const wc = await privateApi.sdkUtils!.scanWorkspace();

				dartSpawn.assertCalls([
					{ cwd: undefined, bin: path.join(flutterSdk, flutterDartPath), args: ["--version"] },
				]);
				flutterSpawn.assertCalls([
					{ cwd: undefined, bin: path.join(flutterSdk, flutterPath), args: ["--suppress-analytics", "--help"] },
				]);
				assert.equal(wc.sdks.flutterVersion, "3.50.1");
				assert.equal(showErrorMessage.called, false);
				assert.equal(channelShowStub.called, false);
				assert.equal(loggerErrorSpy.called, false);
				assert.ok(loggerWarnSpy.getCalls().some((call) =>
					typeof call.args[0] === "string"
					&& call.args[0].includes(expectedWarningFragment)
					&& call.args[0].includes("falling back to 'flutter --help'"),
				));
			}

			it("falls back silently to flutter --help when bin/dart --version exits non-zero", async () => {
				await expectFallbackOnDartInitFailure(
					{ exitCode: 1, stderr: "init failed" },
					"Process exited with code 1.",
				);
			});

			it("falls back silently to flutter --help without hanging when bin/dart --version emits a spawn error", async () => {
				await expectFallbackOnDartInitFailure(
					{ error: new Error("spawn EACCES") },
					"Error: spawn EACCES.",
				);
			});

			it("falls back silently to flutter --help when bin/dart --version is terminated by a signal without cancellation", async () => {
				await expectFallbackOnDartInitFailure(
					{ signal: "SIGKILL" },
					"Process terminated by signal SIGKILL.",
				);
			});

			it("shows error and continues when both bin/dart --version and fallback flutter --help fail", async () => {
				const flutterSdk = await setupFlutterWorkspace({ versionFile: "json", version: "3.24.0" });
				const showErrorMessage = sb.stub(vs.window, "showErrorMessage").resolves(undefined);
				const channelShowStub = sb.stub(privateApi.getOutputChannel("flutter initialization"), "show");
				const dartSpawn = ChildProcessSpawnStub.flutterDartVersion({ exitCode: 1, stderr: "dart init failed" });
				const flutterSpawn = ChildProcessSpawnStub.flutterHelp({ exitCode: 2, stderr: "flutter init failed" });

				const wc = await privateApi.sdkUtils!.scanWorkspace();

				dartSpawn.assertCalls([
					{ cwd: undefined, bin: path.join(flutterSdk, flutterDartPath), args: ["--version"] },
				]);
				flutterSpawn.assertCalls([
					{ cwd: undefined, bin: path.join(flutterSdk, flutterPath), args: ["--suppress-analytics", "--help"] },
				]);
				assert.equal(wc.sdks.flutter, flutterSdk);
				assert.equal(channelShowStub.calledOnce, true);
				assert.ok(showErrorMessage.calledOnceWithExactly("Failed to initialize Flutter: Process exited with code 2.", showLogAction));
			});

			function setupCancellableProgress() {
				const clock = sb.useFakeTimers({ shouldClearNativeTimers: true, toFake: ["setTimeout", "clearTimeout"] });
				// Root afterEach runs deferred functions before sb.restore(), so restore fake timers before cleanup runs.
				defer("restore fake timers", () => clock.restore());
				const progressTokenSource = new vs.CancellationTokenSource();
				defer("dispose progress token source", () => progressTokenSource.dispose());
				sb.stub(vs.window, "withProgress").callsFake((_options, task) => task({ report: () => undefined }, progressTokenSource.token));
				return { clock, progressTokenSource };
			}

			it("does not run fallback when cancelled during bin/dart --version", async () => {
				const flutterSdk = await setupFlutterWorkspace({ versionFile: "json", version: "3.24.0" });
				const { clock, progressTokenSource } = setupCancellableProgress();
				const dartStarted = new PromiseCompleter<void>();
				const dartSpawn = ChildProcessSpawnStub.flutterDartVersion(() => {
					process.nextTick(() => dartStarted.resolve());
					return { manual: true };
				});
				const flutterSpawn = ChildProcessSpawnStub.flutterHelp();
				const showErrorMessage = sb.stub(vs.window, "showErrorMessage").resolves(undefined);
				const channelShowStub = sb.stub(privateApi.getOutputChannel("flutter initialization"), "show");

				const scanPromise = privateApi.sdkUtils!.scanWorkspace();
				await dartStarted.promise;
				await clock.tickAsync(fiveSecondsInMs);
				progressTokenSource.cancel();
				dartSpawn.processes[0].emit("exit", null, "SIGTERM");
				await scanPromise;

				dartSpawn.assertCalls([
					{ cwd: undefined, bin: path.join(flutterSdk, flutterDartPath), args: ["--version"] },
				]);
				flutterSpawn.assertCalls([]);
				assert.equal(channelShowStub.calledOnce, true);
				assert.ok(showErrorMessage.calledOnceWithExactly("Flutter initialization was cancelled.", showLogAction));
			});

			it("disposes the first command's cancellation listener before running fallback flutter --help", async () => {
				const flutterSdk = await setupFlutterWorkspace({ versionFile: "json", version: "3.24.0" });
				const versionJsonPath = path.join(flutterSdk, "bin", "cache", "flutter.version.json");
				const { clock, progressTokenSource } = setupCancellableProgress();
				const showErrorMessage = sb.stub(vs.window, "showErrorMessage").resolves(undefined);
				const loggerInfoSpy = sb.spy(privateApi.logger, "info");
				let dartKillSpy: sinon.SinonSpy | undefined;
				let flutterKillSpy: sinon.SinonSpy | undefined;

				const dartSpawn = ChildProcessSpawnStub.flutterDartVersion(() => fs.rmSync(versionJsonPath, { force: true }));
				const flutterSpawn = ChildProcessSpawnStub.flutterHelp(() => {
					dartKillSpy = sb.spy(dartSpawn.processes[0], "kill");
					process.nextTick(() => {
						flutterKillSpy = sb.spy(flutterSpawn.processes[0], "kill");
						clock.tick(fiveSecondsInMs);
						progressTokenSource.cancel();
					});
				});

				await privateApi.sdkUtils!.scanWorkspace();

				dartSpawn.assertCalls([
					{ cwd: undefined, bin: path.join(flutterSdk, flutterDartPath), args: ["--version"] },
				]);
				flutterSpawn.assertCalls([
					{ cwd: undefined, bin: path.join(flutterSdk, flutterPath), args: ["--suppress-analytics", "--help"] },
				]);
				assert.equal(dartKillSpy?.called, false);
				assert.equal(flutterKillSpy?.calledOnce, true);
				assert.equal(loggerInfoSpy.withArgs("User canceled!").callCount, 1);
				assert.ok(showErrorMessage.calledWithExactly("Flutter initialization was cancelled.", showLogAction));
			});

			it("does not spawn fallback flutter --help when cancelled right after bin/dart --version completes", async () => {
				const flutterSdk = await setupFlutterWorkspace({ versionFile: "json", version: "3.24.0" });
				const versionJsonPath = path.join(flutterSdk, "bin", "cache", "flutter.version.json");
				const { clock, progressTokenSource } = setupCancellableProgress();
				const loggerWarnSpy = sb.spy(privateApi.logger, "warn");

				const dartSpawn = ChildProcessSpawnStub.flutterDartVersion(() => {
					fs.rmSync(versionJsonPath, { force: true });
					process.nextTick(() => {
						dartSpawn.processes[0].on("exit", () => {
							clock.tick(fiveSecondsInMs);
							progressTokenSource.cancel();
						});
					});
				});
				const flutterSpawn = ChildProcessSpawnStub.flutterHelp();

				await privateApi.sdkUtils!.scanWorkspace();

				dartSpawn.assertCalls([
					{ cwd: undefined, bin: path.join(flutterSdk, flutterDartPath), args: ["--version"] },
				]);
				flutterSpawn.assertCalls([]);
				assert.ok(loggerWarnSpy.calledWith("Flutter initialization failed, proceeding without! Error: Flutter initialization was cancelled."));
			});
		});
	});
});

describe("ensureFlutterInitialized", () => {
	before("activate", () => activate());

	const fakeFlutterScript = fixPath(path.join("/fake/flutter-sdk", flutterPath));

	async function runEnsureFlutterInitialized(flutterScript: string): Promise<void> {
		assert.ok(privateApi.ensureFlutterInitialized);
		await privateApi.ensureFlutterInitialized({ initScript: flutterScript });
	}

	it("succeeds on exit code 0 without flushing buffered output or showing errors", async () => {
		const spawn = ChildProcessSpawnStub.flutterHelp({ exitCode: 0, stdout: "Flutter help output\n" });
		const infoSpy = sb.spy(privateApi.logger, "info");
		const warnSpy = sb.spy(privateApi.logger, "warn");
		const errorSpy = sb.spy(privateApi.logger, "error");
		const channelShowStub = sb.stub(privateApi.getOutputChannel("flutter initialization"), "show");
		const showErrorMessage = sb.stub(vs.window, "showErrorMessage").resolves(undefined);
		const withProgress = sb.stub(vs.window, "withProgress");

		await runEnsureFlutterInitialized(fakeFlutterScript);

		spawn.assertCalls([{ bin: fakeFlutterScript, args: ["--suppress-analytics", "--help"], cwd: undefined }]);
		assert.ok(infoSpy.calledWith("Flutter initialized!"));
		assert.equal(infoSpy.calledWith("Flushing log messages..."), false);
		assert.equal(channelShowStub.called, false);
		assert.equal(showErrorMessage.called, false);
		assert.equal(withProgress.called, false);
		assert.equal(warnSpy.called, false);
		assert.equal(errorSpy.called, false);
	});

	it("flushes buffered output, reveals output channel, shows error, and proceeds on non-zero exit code", async () => {
		ChildProcessSpawnStub.flutterHelp({ exitCode: 2, stderr: "flutter init failure detail\n" });
		const infoSpy = sb.spy(privateApi.logger, "info");
		const warnSpy = sb.spy(privateApi.logger, "warn");
		const errorSpy = sb.spy(privateApi.logger, "error");
		const channelShowStub = sb.stub(privateApi.getOutputChannel("flutter initialization"), "show");
		const showErrorMessage = sb.stub(vs.window, "showErrorMessage").resolves(undefined);
		const openTextDocument = sb.spy(vs.workspace, "openTextDocument");

		await runEnsureFlutterInitialized(fakeFlutterScript);
		// Let the fire-and-forget showErrorMessage().then(...) handler settle before asserting or restoring stubs.
		await Promise.resolve();

		const expectedMessage = "Failed to initialize Flutter: Process exited with code 2.";
		assert.equal(channelShowStub.calledOnce, true);
		assert.ok(infoSpy.calledWith("Flushing log messages..."));
		assert.ok(infoSpy.getCalls().some((c) => typeof c.args[0] === "string" && c.args[0].includes("flutter init failure detail")));
		assert.ok(errorSpy.calledWith(expectedMessage));
		assert.ok(warnSpy.calledWith(`Flutter initialization failed, proceeding without! Error: ${expectedMessage}`));
		assert.ok(showErrorMessage.calledOnceWithExactly(expectedMessage, showLogAction));
		assert.equal(openTextDocument.called, false);
	});

	it("opens the ring log when clicking Show Log after failure", async () => {
		ChildProcessSpawnStub.flutterHelp({ exitCode: 1, stderr: "init failure ring log marker\n" });
		sb.stub(privateApi.getOutputChannel("flutter initialization"), "show");
		sb.stub(vs.window, "showErrorMessage").resolves(showLogAction);
		const showTextDocument = sb.stub(vs.window, "showTextDocument").resolves(undefined);

		await runEnsureFlutterInitialized(fakeFlutterScript);
		await waitForResult(() => showTextDocument.calledOnce);
		const doc = showTextDocument.firstCall.args[0] as vs.TextDocument;
		defer("delete temp log file", () => tryDelete(fsPath(doc.uri)));
		const logText = doc.getText();

		assert.equal(showTextDocument.calledOnce, true);
		assert.ok(logText.includes(`Running '${fakeFlutterScript} --suppress-analytics --help' to ensure the Flutter SDK is initialized`));
		assert.ok(logText.includes("init failure ring log marker"));
	});

	it("shows cancellable progress for slow initialization and kills the process when cancelled", async () => {
		const clock = sb.useFakeTimers({ shouldClearNativeTimers: true, toFake: ["setTimeout", "clearTimeout"] });
		// Root afterEach runs deferred functions before sb.restore(), so restore fake timers before cleanup runs.
		defer("restore fake timers", () => clock.restore());
		const spawn = ChildProcessSpawnStub.flutterHelp({ manual: true });
		const progressCts = new vs.CancellationTokenSource();
		defer("dispose progress CTS", () => progressCts.dispose());

		let capturedProgressOptions: vs.ProgressOptions | undefined;
		const withProgress = sb.stub(vs.window, "withProgress").callsFake((options, task) => {
			capturedProgressOptions = options;
			return task({ report: () => undefined }, progressCts.token);
		});
		const infoSpy = sb.spy(privateApi.logger, "info");
		const warnSpy = sb.spy(privateApi.logger, "warn");
		const errorSpy = sb.spy(privateApi.logger, "error");
		const channelShowStub = sb.stub(privateApi.getOutputChannel("flutter initialization"), "show");
		const showErrorMessage = sb.stub(vs.window, "showErrorMessage").resolves(undefined);

		const initPromise = runEnsureFlutterInitialized(fakeFlutterScript);
		assert.equal(spawn.processes.length, 1);
		const proc = spawn.processes[0];
		const killStub = sb.stub(proc, "kill").returns(true);

		assert.equal(withProgress.called, false);
		await clock.tickAsync(fiveSecondsInMs - 1);
		assert.equal(withProgress.called, false);

		await clock.tickAsync(1);
		assert.equal(withProgress.calledOnce, true);
		assert.deepStrictEqual(capturedProgressOptions, {
			cancellable: true,
			location: vs.ProgressLocation.Notification,
			title: initializingFlutterMessage,
		});

		progressCts.cancel();
		assert.ok(infoSpy.calledWith("User canceled!"));
		assert.equal(killStub.calledOnce, true);

		proc.emit("exit", null, "SIGTERM");
		await initPromise;

		const expectedMessage = "Flutter initialization was cancelled.";
		assert.equal(channelShowStub.calledOnce, true);
		assert.ok(errorSpy.calledWith(expectedMessage));
		assert.ok(warnSpy.calledWith(`Flutter initialization failed, proceeding without! Error: ${expectedMessage}`));
		assert.ok(showErrorMessage.calledOnceWithExactly(expectedMessage, showLogAction));
	});
});
