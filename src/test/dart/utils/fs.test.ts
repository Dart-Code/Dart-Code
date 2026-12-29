import { strict as assert } from "assert";
import * as fs from "fs";
import * as path from "path";
import { Uri, workspace } from "vscode";
import * as constants from "../../../shared/constants";
import { LogCategory } from "../../../shared/enums";
import { captureLogs, EmittingLogger, nullLogger } from "../../../shared/logging";
import { sortBy } from "../../../shared/utils/array";
import { createFolderForFile, existsAndIsDirectorySync, existsAndIsFileAsync, existsAndIsFileSync, extractFlutterSdkPathFromPackagesFile, findCommonAncestorFolder, findProjectFolders, forceWindowsDriveLetterToUppercase, forceWindowsDriveLetterToUppercaseInUriString, fsPath, getDartToolDir, getPackageName, getSdkVersion, hasPackageMapFile, hasPubspec, isFlutterRepo, mkDirRecursive, normalizeSlashes, prepareLogFilePath, projectReferencesFlutter, referencesBuildRunner, tryGetPackageName, tryReadPubspecContent, uriComparisonString } from "../../../shared/utils/fs";
import { clearCaches, getAllProjectFolders, getAllProjectFoldersAndExclusions } from "../../../shared/vscode/utils";
import { activateWithoutAnalysis, createTempPubPackage, defer, fakeCancellationToken, fixPath, flutterHelloWorldFolder, getRandomTempFolder, helloWorldExampleSubFolder, helloWorldFolder, helloWorldMainFile, helloWorldTestFolder, logger, privateApi, sb, testProjectsFolder, tryDelete, waitForResult } from "../../helpers";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const yaml = require("yaml") as typeof import("yaml");

describe("findCommonAncestorFolder", () => {
	it("handles empty array", () => {
		assert.equal(findCommonAncestorFolder([]), undefined);
	});

	it("handles single item array", () => {
		assert.equal(
			findCommonAncestorFolder([
				fsPath(helloWorldFolder),
			]),
			fsPath(helloWorldFolder),
		);
	});

	it("handles multiple folders with shared ancestor", () => {
		assert.equal(
			findCommonAncestorFolder([
				fsPath(helloWorldFolder),
				fsPath(helloWorldTestFolder),
				fsPath(flutterHelloWorldFolder),
			]),
			fsPath(Uri.file(testProjectsFolder)),
		);
	});

	it("returns undefined for paths without a shared ancestor", () => {
		assert.equal(
			findCommonAncestorFolder([
				fsPath(helloWorldFolder),
				fsPath(helloWorldTestFolder),
				fsPath(flutterHelloWorldFolder),
				fixPath("/foo/bar"),
			]),
			undefined,
		);
	});
});

describe("uriComparisonString", () => {
	it("handles differences in drive letter casing for file scheme", function () {
		if (!constants.isWin)
			this.skip();

		// Upper
		assert.equal(
			uriComparisonString(Uri.file("C:\\test\\test")),
			"file:c:\\test\\test",
		);
		// Lower
		assert.equal(
			uriComparisonString(Uri.file("c:\\test\\test")),
			"file:c:\\test\\test",
		);
	});

	it("handles URIs", function () {
		if (!constants.isWin)
			this.skip();

		assert.equal(
			uriComparisonString(Uri.parse("http://foo/bar")),
			"http://foo/bar",
		);
	});
});

describe("getPackageName", () => {
	it("uses the package name from pubspec.yaml when available", () => {
		const projectFolder = createTempPubPackage("my_custom_package", "workspace_project");
		assert.equal(getPackageName(projectFolder), "my_custom_package");
	});

	it("falls back to the folder name when pubspec.yaml is missing", () => {
		const tempFolder = getRandomTempFolder();
		const projectFolder = path.join(tempFolder, "workspace_project");
		defer("Delete temp folder", () => tryDelete(tempFolder));

		fs.mkdirSync(projectFolder, { recursive: true });
		assert.equal(getPackageName(projectFolder), "workspace_project");
	});
});

describe("extractFlutterSdkPathFromPackagesFile", () => {
	let tempFolder: string;
	let fakeFlutterRoot: string;

	beforeEach(() => {
		tempFolder = getRandomTempFolder();
		fakeFlutterRoot = path.join(tempFolder, "flutter_fake");
		mkDirRecursive(path.join(fakeFlutterRoot, "bin"));
		defer("delete temp folder", () => tryDelete(tempFolder));
	});

	function createPackageConfig({
		flutterRootUri,
		flutterPackageRootUri,
	}: {
		flutterRootUri?: Uri,
		flutterPackageRootUri?: Uri,
	}) {
		const dartToolDir = path.join(tempFolder, ".dart_tool");
		fs.mkdirSync(dartToolDir, { recursive: true });

		const packages = [];
		if (flutterPackageRootUri) {
			packages.push({
				languageVersion: "2.12",
				name: "flutter",
				packageUri: "lib/",
				rootUri: flutterPackageRootUri?.toString(),
			});
		}

		const config = {
			configVersion: 2,
			flutterRoot: flutterRootUri?.toString(),
			packages,
		};

		fs.writeFileSync(path.join(dartToolDir, "package_config.json"), JSON.stringify(config));
	}

	it("returns SDK path from package path", () => {
		const flutterPackageRootUri = Uri.file(path.join(fakeFlutterRoot, "packages", "flutter"));

		createPackageConfig({ flutterPackageRootUri });

		const sdkPath = extractFlutterSdkPathFromPackagesFile(tempFolder);
		const expectedSdkPath = path.join(fakeFlutterRoot, "bin") + path.sep;
		assert.equal(sdkPath?.toLowerCase(), expectedSdkPath.toLowerCase());
	});

	it("returns SDK path from flutterRoot, prioritizing it over package path", () => {
		const fakeFlutterRootUri = Uri.file(fakeFlutterRoot);
		const fakeFlutterPackageRootUri = Uri.file(path.join(fakeFlutterRoot, "packages", "flutter"));

		createPackageConfig({
			flutterPackageRootUri: fakeFlutterPackageRootUri,
			flutterRootUri: fakeFlutterRootUri,
		});

		const sdkPath = extractFlutterSdkPathFromPackagesFile(tempFolder);
		const expectedSdkPath = path.join(fakeFlutterRoot, "bin") + path.sep;
		assert.equal(sdkPath?.toLowerCase(), expectedSdkPath.toLowerCase());
	});

	it("handles missing URIs", function () {
		if (!constants.isWin)
			this.skip();

		createPackageConfig({});

		const sdkPath = extractFlutterSdkPathFromPackagesFile(tempFolder);
		assert.equal(sdkPath, undefined);
	});

	it("handles non-Windows file URI in package path on Windows", function () {
		if (!constants.isWin)
			this.skip();

		createPackageConfig({
			flutterPackageRootUri: Uri.parse("file:///home/test/flutter/packages/flutter"),
		});

		const sdkPath = extractFlutterSdkPathFromPackagesFile(tempFolder);
		assert.equal(sdkPath, undefined);
	});

	it("handles Windows file URI in package path on non-Windows", function () {
		if (constants.isWin)
			this.skip();

		createPackageConfig({
			flutterPackageRootUri: Uri.parse("file:///C:/src/flutter/packages/flutter"),
		});

		const sdkPath = extractFlutterSdkPathFromPackagesFile(tempFolder);
		assert.equal(sdkPath, undefined);
	});

	it("handles non-Windows file URI in flutterRoot on Windows", function () {
		if (!constants.isWin)
			this.skip();

		createPackageConfig({
			flutterRootUri: Uri.parse("file:///home/test/flutter"),
		});

		const sdkPath = extractFlutterSdkPathFromPackagesFile(tempFolder);
		assert.equal(sdkPath, undefined);
	});

	it("handles Windows file URI in flutterRoot on non-Windows", function () {
		if (constants.isWin)
			this.skip();

		createPackageConfig({
			flutterRootUri: Uri.parse("file:///C:/src/flutter"),
		});

		const sdkPath = extractFlutterSdkPathFromPackagesFile(tempFolder);
		assert.equal(sdkPath, undefined);
	});
});

describe("existsAndIsFileSync", () => {
	it("should return true for an existing file", () => {
		assert.equal(existsAndIsFileSync(fsPath(helloWorldMainFile)), true);
	});

	it("should return false for a non-existent path", () => {
		const missingFile = path.join(fsPath(helloWorldFolder), "does_not_exist.dart");
		assert.equal(existsAndIsFileSync(missingFile), false);
	});

	it("should return false for a folder", () => {
		assert.equal(existsAndIsFileSync(fsPath(helloWorldFolder)), false);
	});

	it("should return false for a path that is a subpath of a file", () => {
		const fileInsideFile = path.join(fsPath(helloWorldMainFile), "pubspec.yaml");
		assert.equal(existsAndIsFileSync(fileInsideFile), false);
	});
});

describe("existsAndIsDirectorySync", () => {
	it("should return true for an existing folder", () => {
		assert.equal(existsAndIsDirectorySync(fsPath(helloWorldFolder)), true);
	});

	it("should return false for a non-existent path", () => {
		const missingFile = path.join(fsPath(helloWorldFolder), "does_not_exist");
		assert.equal(existsAndIsDirectorySync(missingFile), false);
	});

	it("should return false for a file", () => {
		assert.equal(existsAndIsDirectorySync(fsPath(helloWorldMainFile)), false);
	});

	it("should return false for a path that is a subpath of a file", () => {
		const fileInsideFile = path.join(fsPath(helloWorldMainFile), "pubspec.yaml");
		assert.equal(existsAndIsDirectorySync(fileInsideFile), false);
	});
});

describe("existsAndIsFileAsync", () => {
	it("should return true for an existing file", async () => {
		assert.equal(await existsAndIsFileAsync(fsPath(helloWorldMainFile)), true);
	});

	it("should return false for a non-existent path", async () => {
		const missingFile = path.join(fsPath(helloWorldFolder), "does_not_exist.dart");
		assert.equal(await existsAndIsFileAsync(missingFile), false);
	});

	it("should return false for a folder", async () => {
		assert.equal(await existsAndIsFileAsync(fsPath(helloWorldFolder)), false);
	});

	it("should return false for a path that is a subpath of a file", async () => {
		const fileInsideFile = path.join(fsPath(helloWorldMainFile), "pubspec.yaml");
		assert.equal(await existsAndIsFileAsync(fileInsideFile), false);
	});
});

describe("hasPubspec", () => {
	it("should return false for a path that is a subpath of a file", () => {
		const fileInsideFile = path.join(fsPath(helloWorldMainFile), "pubspec.yaml");
		assert.equal(hasPubspec(fileInsideFile), false);
	});
});

describe("hasPackageMapFile", () => {
	it("should return false for a path that is a subpath of a file", () => {
		const fileInsideFile = path.join(fsPath(helloWorldMainFile), "pubspec.yaml");
		assert.equal(hasPackageMapFile(fileInsideFile), false);
	});
});

describe("findProjectFolders", () => {
	let tempFolder: string;

	beforeEach(() => {
		tempFolder = getRandomTempFolder();
		defer("delete temp folder", () => tryDelete(tempFolder));
	});

	function createPubspec(relativeFolder: string) {
		const folder = path.join(tempFolder, relativeFolder);
		fs.mkdirSync(folder, { recursive: true });
		fs.writeFileSync(path.join(folder, "pubspec.yaml"), "name: test\n");
		return folder;
	}

	it("excludes .dart_tool and .widget_preview folders and their children", async () => {
		const mainProject = createPubspec("my_project");
		const subProject = createPubspec(path.join("my_project", "sub_project"));
		const excludedProject = createPubspec(path.join("my_project", "excluded_project"));
		createPubspec(path.join("my_project", ".dart_tool"));
		createPubspec(path.join("my_project", ".dart_tool", "nested_project"));
		createPubspec(path.join("my_project", ".widget_preview"));
		createPubspec(path.join("my_project", ".widget_preview", "nested_project"));

		const projects = await findProjectFolders(
			nullLogger,
			[tempFolder],
			[excludedProject],
			{ requirePubspec: true, sort: true, searchDepth: 5 },
			{ isCancellationRequested: false },
		);

		assert.deepStrictEqual(projects, [mainProject, subProject]);
	});

	it("does not return duplicate project folders when roots are nested", async () => {
		// https://github.com/Dart-Code/Dart-Code/issues/6215
		const roots = [
			fsPath(helloWorldFolder),
			fsPath(helloWorldExampleSubFolder),
		];
		const projects = await findProjectFolders(logger, roots, [], { requirePubspec: true, searchDepth: 5 }, fakeCancellationToken);
		assert.deepStrictEqual(projects, [
			fsPath(helloWorldFolder),
			fsPath(helloWorldExampleSubFolder),
			path.join(fsPath(helloWorldFolder), "nested_flutter_example"),
		]);
	});

	it("searches full searchDepth from nested roots without re-scanning nested roots", async () => {
		const level1 = path.join(tempFolder, "level1");
		const level2 = path.join(level1, "level2");
		const level3 = path.join(level2, "level3");
		const level4 = path.join(level3, "level4");
		const level5 = path.join(level4, "level5");
		const level6 = path.join(level5, "level6");
		const level7 = path.join(level6, "level7");
		mkDirRecursive(level7);
		fs.writeFileSync(path.join(level5, "pubspec.yaml"), "name: level5\n");
		fs.writeFileSync(path.join(level7, "pubspec.yaml"), "name: level7\n");

		// With searchDepth = 5:
		// - level1 searches down to level5 (5 levels deep), skipping level3 because it is already in the roots.
		// - level3 searches 5 levels deep from itself (level3 -> level4 -> level5 -> level6 -> level7), finding both level5 and level7.
		const projects = await findProjectFolders(logger, [level1, level3], [], { requirePubspec: true, searchDepth: 5 }, fakeCancellationToken);
		assert.deepStrictEqual(projects, [level5, level7]);
	});

	it("prunes skipped and excluded folders during traversal while preserving build packages, nested roots, and skipped ancestor names", async () => {
		const validProject = createPubspec("my_project");
		const nestedProject = createPubspec(path.join("my_project", "sub_project"));
		const excludedProject = createPubspec(path.join("my_project", "excluded_project"));
		createPubspec(path.join("my_project", "excluded_project", "nested"));

		// Hidden folders (e.g. .dart_tool, .widget_preview, .git) and generated folders (node_modules) should not be traversed.
		const skippedFolderNames = [".dart_tool", ".widget_preview", ".git", "node_modules"];
		const skippedFolders: string[] = [];
		for (const skippedName of skippedFolderNames) {
			skippedFolders.push(path.join(tempFolder, skippedName));
			createPubspec(skippedName);
			createPubspec(path.join(skippedName, "nested_project"));
		}

		// A generated `build/` directory without `pubspec.yaml` should be pruned without traversing into it.
		const generatedBuildFolder = path.join(tempFolder, "build");
		createPubspec(path.join("build", "nested_generated"));
		skippedFolders.push(generatedBuildFolder);

		// A real source package named `build` (with `build/pubspec.yaml`, e.g. dart-lang/build) should still be discovered and traversed.
		const buildPackage = createPubspec(path.join("pkgs", "build"));
		const buildPackageExample = createPubspec(path.join("pkgs", "build", "example"));

		// Explicitly opened workspace root inside a skipped folder name must still be found.
		const nestedRootUnderSkippedName = createPubspec(path.join("node_modules", "workspace_root"));

		const readdirSpy = sb.spy(fs.promises, "readdir");
		const projects = await findProjectFolders(
			nullLogger,
			[tempFolder, nestedRootUnderSkippedName],
			[excludedProject],
			{ requirePubspec: true, sort: true, searchDepth: 5 },
			fakeCancellationToken,
		);

		assert.deepStrictEqual(projects, sortBy([buildPackage, buildPackageExample, nestedRootUnderSkippedName, validProject, nestedProject], (p) => p.toLowerCase()));

		const visitedDirs = new Set(readdirSpy.getCalls().map((call) => String(call.args[0])));
		assert.equal(visitedDirs.has(excludedProject), false);
		for (const skippedFolder of skippedFolders)
			assert.equal(visitedDirs.has(skippedFolder), false, `Expected ${skippedFolder} not to be traversed`);

		// A workspace root whose ancestor directory name is in the skip list (e.g. .../node_modules/workspace_root)
		// must still be discovered and traversed normally.
		const subProjectUnderSkippedAncestor = createPubspec(path.join("node_modules", "workspace_root", "child_pkg"));
		const ancestorProjects = await findProjectFolders(
			nullLogger,
			[nestedRootUnderSkippedName],
			[],
			{ requirePubspec: true, sort: true, searchDepth: 5 },
			fakeCancellationToken,
		);
		assert.deepStrictEqual(ancestorProjects, [nestedRootUnderSkippedName, subProjectUnderSkippedAncestor]);
	});

	it("handles symlinked and directory-named pubspec.yaml entries", async () => {
		const realProject = createPubspec("real_project");
		const targetPubspec = path.join(realProject, "pubspec.yaml");

		const dirPubspecFolder = path.join(tempFolder, "dir_pubspec");
		fs.mkdirSync(path.join(dirPubspecFolder, "pubspec.yaml"), { recursive: true });

		const symlinkProject = path.join(tempFolder, "symlink_project");
		fs.mkdirSync(symlinkProject, { recursive: true });
		let symlinkCreated = false;
		try {
			fs.symlinkSync(targetPubspec, path.join(symlinkProject, "pubspec.yaml"));
			symlinkCreated = true;
		} catch {
			// Ignore if symlinks are unsupported in this environment.
		}

		const projects = await findProjectFolders(
			nullLogger,
			[tempFolder],
			[],
			{ requirePubspec: true, sort: true, searchDepth: 5 },
			fakeCancellationToken,
		);

		const expected = sortBy(symlinkCreated ? [realProject, symlinkProject] : [realProject], (p) => p.toLowerCase());
		assert.deepStrictEqual(projects, expected);
	});

	it("detects Flutter repo roots when requirePubspec is false and excludes them when requirePubspec is true", async () => {
		const flutterRepo = path.join(tempFolder, "flutter_repo");
		fs.mkdirSync(path.join(flutterRepo, "bin", "cache", "dart-sdk"), { recursive: true });
		fs.writeFileSync(path.join(flutterRepo, "bin", "flutter"), "");
		const triggerProj = path.join(tempFolder, "trigger_proj");
		fs.mkdirSync(triggerProj, { recursive: true });
		fs.writeFileSync(path.join(triggerProj, constants.FLUTTER_CREATE_PROJECT_TRIGGER_FILE), "");

		// Search at depth 5 (Dirent[] populated on flutterRepo and triggerProj) and depth 2 (leaf fallback with entries === undefined).
		for (const searchDepth of [5, 2]) {
			const withoutRequirePubspec = await findProjectFolders(
				nullLogger,
				[tempFolder],
				[],
				{ requirePubspec: false, sort: true, searchDepth },
				fakeCancellationToken,
			);
			assert.deepStrictEqual(withoutRequirePubspec, sortBy([flutterRepo, triggerProj], (p) => p.toLowerCase()));

			const withRequirePubspec = await findProjectFolders(
				nullLogger,
				[tempFolder],
				[],
				{ requirePubspec: true, searchDepth },
				fakeCancellationToken,
			);
			assert.deepStrictEqual(withRequirePubspec, []);
		}

		// When cancelled before checking candidates, returns empty results without checking leaf folders.
		const cancelledProjects = await findProjectFolders(
			nullLogger,
			[tempFolder],
			[],
			{ requirePubspec: false, searchDepth: 2 },
			{ isCancellationRequested: true },
		);
		assert.deepStrictEqual(cancelledProjects, []);
	});
	it("handles case-insensitive pubspec.yaml entries when resolved by the filesystem", async () => {
		const mixedCaseProj = path.join(tempFolder, "mixed_case");
		fs.mkdirSync(mixedCaseProj, { recursive: true });
		const upperPubspec = path.join(mixedCaseProj, "Pubspec.yaml");
		const lowerPubspec = path.join(mixedCaseProj, "pubspec.yaml");
		fs.writeFileSync(upperPubspec, "name: mixed_case\n");

		const osIsCaseInsensitive = fs.existsSync(lowerPubspec);
		const nativeProjects = await findProjectFolders(
			nullLogger,
			[tempFolder],
			[],
			{ requirePubspec: true, searchDepth: 5 },
			fakeCancellationToken,
		);
		assert.deepStrictEqual(nativeProjects, osIsCaseInsensitive ? [mixedCaseProj] : []);

		// Simulate a case-insensitive filesystem resolving lowercase `pubspec.yaml` to `Pubspec.yaml`.
		const realStat = fs.promises.stat.bind(fs.promises);
		sb.stub(fs.promises, "stat").callsFake((targetPath: fs.PathLike) => {
			const resolved = String(targetPath) === lowerPubspec ? upperPubspec : targetPath;
			return realStat(resolved);
		});
		const projects = await findProjectFolders(
			nullLogger,
			[tempFolder],
			[],
			{ requirePubspec: true, searchDepth: 5 },
			fakeCancellationToken,
		);
		assert.deepStrictEqual(projects, [mixedCaseProj]);
	});

	it("preserves already-enumerated projects on mid-traversal cancellation", async () => {
		const rootProj = createPubspec("root_proj");
		const subProj = createPubspec(path.join("root_proj", "sub"));
		const token = { isCancellationRequested: false };

		const realReaddir = fs.promises.readdir.bind(fs.promises);
		sb.stub(fs.promises, "readdir").callsFake(async (dirPath: fs.PathLike, options?: unknown) => {
			const res = await realReaddir(dirPath, options as fs.ObjectEncodingOptions & { withFileTypes: true });
			if (String(dirPath) === rootProj)
				token.isCancellationRequested = true;
			return res;
		});

		const projects = await findProjectFolders(
			nullLogger,
			[rootProj],
			[],
			{ requirePubspec: true, searchDepth: 3 },
			token,
		);

		// `rootProj` was already enumerated before cancellation, whereas `subProj` was not enumerated and should be skipped.
		assert.deepStrictEqual(projects, [rootProj]);
		assert.equal(projects.includes(subProj), false);
	});
});

describe("isFlutterRepo", () => {
	let tempFolder: string;

	beforeEach(() => {
		tempFolder = getRandomTempFolder();
		defer("delete temp folder", () => tryDelete(tempFolder));
	});

	it("returns true for valid Flutter repo layout and false for inverted or incomplete layouts", () => {
		const validRepo = path.join(tempFolder, "valid_flutter");
		fs.mkdirSync(path.join(validRepo, "bin", "cache", "dart-sdk"), { recursive: true });
		fs.writeFileSync(path.join(validRepo, "bin", "flutter"), "");
		assert.equal(isFlutterRepo(validRepo), true);

		// Verify an inverted layout (bin/flutter dir + bin/cache/dart-sdk file) returns false.
		const invertedRepo = path.join(tempFolder, "inverted_flutter");
		fs.mkdirSync(path.join(invertedRepo, "bin", "flutter"), { recursive: true });
		fs.mkdirSync(path.join(invertedRepo, "bin", "cache"), { recursive: true });
		fs.writeFileSync(path.join(invertedRepo, "bin", "cache", "dart-sdk"), "");
		assert.equal(isFlutterRepo(invertedRepo), false);

		const missingSdkRepo = path.join(tempFolder, "missing_sdk");
		fs.mkdirSync(path.join(missingSdkRepo, "bin"), { recursive: true });
		fs.writeFileSync(path.join(missingSdkRepo, "bin", "flutter"), "");
		assert.equal(isFlutterRepo(missingSdkRepo), false);
	});

	it("accepts bin/flutter.bat on Windows", () => {
		const winRepo = path.join(tempFolder, "win_flutter");
		fs.mkdirSync(path.join(winRepo, "bin", "cache", "dart-sdk"), { recursive: true });
		fs.writeFileSync(path.join(winRepo, "bin", "flutter.bat"), "");

		sb.stub(constants, "isWin").value(true);
		assert.equal(isFlutterRepo(winRepo), true);
	});
});

describe("tryReadPubspecContent / projectReferencesFlutter / tryGetPackageName / referencesBuildRunner", () => {
	let tempFolder: string;

	beforeEach(() => {
		tempFolder = getRandomTempFolder();
		defer("delete temp folder", () => tryDelete(tempFolder));
	});

	it("handles valid, missing, and directory-named pubspec.yaml", () => {
		const dartProj = path.join(tempFolder, "dart_proj");
		fs.mkdirSync(dartProj, { recursive: true });
		fs.writeFileSync(path.join(dartProj, "pubspec.yaml"), "name: dart_proj\ndev_dependencies:\n  build_runner: ^2.0.0\n");
		assert.equal(tryReadPubspecContent(dartProj), "name: dart_proj\ndev_dependencies:\n  build_runner: ^2.0.0\n");
		assert.equal(projectReferencesFlutter(dartProj), false);
		assert.equal(tryGetPackageName(dartProj), "dart_proj");
		assert.equal(referencesBuildRunner(dartProj), true);

		const flutterProj = path.join(tempFolder, "flutter_proj");
		fs.mkdirSync(flutterProj, { recursive: true });
		fs.writeFileSync(path.join(flutterProj, "pubspec.yaml"), "name: flutter_proj\ndependencies:\n  flutter:\n    sdk: flutter\n");
		assert.equal(projectReferencesFlutter(flutterProj), true);
		assert.equal(referencesBuildRunner(flutterProj), false);

		const missingProj = path.join(tempFolder, "missing_proj");
		fs.mkdirSync(missingProj, { recursive: true });
		assert.equal(tryReadPubspecContent(missingProj), undefined);
		assert.equal(projectReferencesFlutter(missingProj), false);
		assert.equal(tryGetPackageName(missingProj), undefined);
		assert.equal(referencesBuildRunner(missingProj), false);

		const dirPubspecProj = path.join(tempFolder, "dir_pubspec_proj");
		fs.mkdirSync(path.join(dirPubspecProj, "pubspec.yaml"), { recursive: true });
		assert.equal(tryReadPubspecContent(dirPubspecProj), undefined);
		assert.equal(projectReferencesFlutter(dirPubspecProj), false);
		assert.equal(tryGetPackageName(dirPubspecProj), undefined);
		assert.equal(referencesBuildRunner(dirPubspecProj), false);
	});
});

describe("getAllProjectFolders cache and analysis_options exclusions", () => {
	let tempFolder: string;

	beforeEach(() => {
		tempFolder = fsPath(Uri.file(getRandomTempFolder()));
		defer("delete temp folder", () => tryDelete(tempFolder));
		clearCaches();
		defer("clear caches", () => clearCaches());
		sb.stub(workspace, "workspaceFolders").get(() => [
			{ index: 0, name: path.basename(tempFolder), uri: Uri.file(tempFolder) },
		]);
	});

	it("reuses cached requirePubspec: false scan for sort: true and requirePubspec: true without re-scanning or mutating cached order", async () => {
		// z_pkg is depth 2 and a_group/pkg is depth 3 from tempFolder so BFS order always places z_pkg first,
		// whereas sorted order places a_group/pkg first.
		const zPkg = path.join(tempFolder, "z_pkg");
		const nestedAPkg = path.join(tempFolder, "a_group", "pkg");
		const triggerProj = path.join(tempFolder, "m_trigger");
		for (const dir of [zPkg, nestedAPkg, triggerProj])
			fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(path.join(zPkg, "pubspec.yaml"), "name: z_pkg\n");
		fs.writeFileSync(path.join(nestedAPkg, "pubspec.yaml"), "name: a_pkg\n");
		fs.writeFileSync(path.join(triggerProj, constants.FLUTTER_CREATE_PROJECT_TRIGGER_FILE), "");

		const readdirSpy = sb.spy(fs.promises, "readdir");

		const initial = await getAllProjectFolders(nullLogger, undefined, { searchDepth: 5 });
		const firstCallReaddirCount = readdirSpy.callCount;
		assert.ok(firstCallReaddirCount > 0);
		assert.equal(initial.includes(triggerProj), true);
		assert.ok(initial.indexOf(zPkg) < initial.indexOf(nestedAPkg));

		// Calling with requirePubspec: true and sort: true must hit the cache (no additional readdirs).
		const sortedPubspecOnly = await getAllProjectFolders(nullLogger, undefined, { requirePubspec: true, sort: true, searchDepth: 5 });
		assert.equal(readdirSpy.callCount, firstCallReaddirCount);
		assert.deepStrictEqual(sortedPubspecOnly, [nestedAPkg, zPkg]);

		// Calling with sort: false again must still return the cached unsorted order including triggerProj.
		const unsortedAgain = await getAllProjectFolders(nullLogger, undefined, { searchDepth: 5 });
		assert.equal(readdirSpy.callCount, firstCallReaddirCount);
		assert.equal(unsortedAgain.includes(triggerProj), true);
		assert.ok(unsortedAgain.indexOf(zPkg) < unsortedAgain.indexOf(nestedAPkg));
	});

	it("does not reuse a requirePubspec: true cache entry for a requirePubspec: false call or mismatched searchDepth", async () => {
		const nestedPkg = path.join(tempFolder, "a_group", "pkg");
		const triggerProj = path.join(tempFolder, "m_trigger");
		fs.mkdirSync(nestedPkg, { recursive: true });
		fs.mkdirSync(triggerProj, { recursive: true });
		fs.writeFileSync(path.join(nestedPkg, "pubspec.yaml"), "name: a_pkg\n");
		fs.writeFileSync(path.join(triggerProj, constants.FLUTTER_CREATE_PROJECT_TRIGGER_FILE), "");

		const readdirSpy = sb.spy(fs.promises, "readdir");

		// Cache a requirePubspec: true scan first (at searchDepth: 2, so a_group/pkg at depth 3 is not reached).
		const shallowPubspecOnly = await getAllProjectFolders(nullLogger, undefined, { requirePubspec: true, searchDepth: 2 });
		assert.deepStrictEqual(shallowPubspecOnly, []);
		const countAfterFirst = readdirSpy.callCount;

		// A deeper searchDepth must miss the cache and find a_group/pkg.
		const deepPubspecOnly = await getAllProjectFolders(nullLogger, undefined, { requirePubspec: true, searchDepth: 3 });
		assert.ok(readdirSpy.callCount > countAfterFirst);
		assert.deepStrictEqual(deepPubspecOnly, [nestedPkg]);
		const countAfterSecond = readdirSpy.callCount;

		// requirePubspec: false at searchDepth: 3 must not reuse the requirePubspec: true cache entry.
		const deepAllProjects = await getAllProjectFolders(nullLogger, undefined, { requirePubspec: false, searchDepth: 3 });
		assert.ok(readdirSpy.callCount > countAfterSecond);
		assert.deepStrictEqual(deepAllProjects.sort(), [nestedPkg, triggerProj].sort());
	});

	it("skips YAML.parse when analysis_options.yaml does not contain exclude and still applies exclusions when present", async () => {
		const rootProj = path.join(tempFolder, "root_proj");
		const keptSub = path.join(rootProj, "kept");
		const excludedSub = path.join(rootProj, "excluded");
		for (const dir of [rootProj, keptSub, excludedSub]) {
			fs.mkdirSync(dir, { recursive: true });
			fs.writeFileSync(path.join(dir, "pubspec.yaml"), "name: test\n");
		}
		fs.writeFileSync(path.join(rootProj, "analysis_options.yaml"), "linter:\n  rules:\n    - avoid_print\n");

		const yamlParseSpy = sb.spy(yaml, "parse");
		const withoutExclude = await getAllProjectFoldersAndExclusions(nullLogger, undefined, { requirePubspec: true, sort: true, searchDepth: 5 });
		assert.equal(yamlParseSpy.callCount, 0);
		assert.deepStrictEqual(withoutExclude.projectFolders, [rootProj, excludedSub, keptSub]);

		// Now add an analyzer.exclude rule and clear cache to confirm exclusions are parsed and applied.
		clearCaches();
		fs.writeFileSync(path.join(rootProj, "analysis_options.yaml"), "analyzer:\n  exclude:\n    - excluded/**\n");
		const withExclude = await getAllProjectFoldersAndExclusions(nullLogger, undefined, { requirePubspec: true, sort: true, searchDepth: 5 });
		assert.equal(yamlParseSpy.callCount, 1);
		assert.deepStrictEqual(withExclude.projectFolders, [rootProj, keptSub]);
		assert.equal(withExclude.excludedFolders.has(excludedSub), true);
	});

	it("keeps non-pubspec analysis_options exclusions isolated from pubspec-only cache hits", async () => {
		const flutterRepo = path.join(tempFolder, "flutter_repo");
		const scratchDemo = path.join(flutterRepo, "scratch", "demo");
		fs.mkdirSync(path.join(flutterRepo, "bin", "cache", "dart-sdk"), { recursive: true });
		fs.writeFileSync(path.join(flutterRepo, "bin", "flutter"), "");
		fs.writeFileSync(path.join(flutterRepo, "analysis_options.yaml"), "analyzer:\n  exclude:\n    - scratch/**\n");
		fs.mkdirSync(scratchDemo, { recursive: true });
		fs.writeFileSync(path.join(scratchDemo, "pubspec.yaml"), "name: demo\n");

		const readdirSpy = sb.spy(fs.promises, "readdir");

		// Broad scan (requirePubspec: false) treats flutterRepo as a project and applies its analysis_options exclusion.
		const broad = await getAllProjectFoldersAndExclusions(nullLogger, undefined, { requirePubspec: false, searchDepth: 5 });
		assert.deepStrictEqual(broad.projectFolders, [flutterRepo]);
		assert.equal(broad.excludedFolders.has(path.join(flutterRepo, "scratch")), true);
		const callsAfterBroad = readdirSpy.callCount;

		// Warm pubspec-only scan must hit the cache (no extra readdirs) and ignore flutterRepo's exclusions.
		const warmPubspec = await getAllProjectFoldersAndExclusions(nullLogger, undefined, { requirePubspec: true, sort: true, searchDepth: 5 });
		assert.equal(readdirSpy.callCount, callsAfterBroad);
		assert.deepStrictEqual(warmPubspec.projectFolders, [scratchDemo]);
		assert.equal(warmPubspec.excludedFolders.has(path.join(flutterRepo, "scratch")), false);

		// Cold pubspec-only scan must match the warm result identically.
		clearCaches();
		const coldPubspec = await getAllProjectFoldersAndExclusions(nullLogger, undefined, { requirePubspec: true, sort: true, searchDepth: 5 });
		assert.deepStrictEqual(warmPubspec.projectFolders, coldPubspec.projectFolders);
		assert.deepStrictEqual([...warmPubspec.excludedFolders], [...coldPubspec.excludedFolders]);
	});

	it("does not thrash cache when alternating requirePubspec with onlyWorkspaceRoots", async () => {
		fs.writeFileSync(path.join(tempFolder, "pubspec.yaml"), "name: root\n");

		const testLogger = new EmittingLogger();
		const infoSpy = sb.spy(testLogger, "info");

		const allRoots = await getAllProjectFolders(testLogger, undefined, { onlyWorkspaceRoots: true, requirePubspec: false, searchDepth: 5 });
		const pubspecRoots = await getAllProjectFolders(testLogger, undefined, { onlyWorkspaceRoots: true, requirePubspec: true, searchDepth: 5 });
		assert.deepStrictEqual(allRoots, [tempFolder]);
		assert.deepStrictEqual(pubspecRoots, [tempFolder]);

		// Both subsequent calls must hit their respective cached entries rather than overwriting each other.
		await getAllProjectFolders(testLogger, undefined, { onlyWorkspaceRoots: true, requirePubspec: false, searchDepth: 5 });
		await getAllProjectFolders(testLogger, undefined, { onlyWorkspaceRoots: true, requirePubspec: true, searchDepth: 5 });

		assert.equal(infoSpy.withArgs("Returning cached results for project search").callCount, 2);
	});
});

describe("getDartToolDir", () => {
	it("computes the correct .dart-tool storage path", () => {
		const winPath = getDartToolDir(
			{ APPDATA: "C:\\Users\\Test\\AppData\\Roaming", HOME: "C:\\Users\\Test" },
			true,
		);
		assert.equal(winPath, path.join("C:\\Users\\Test\\AppData\\Roaming", ".dart-tool"));

		const unixPath = getDartToolDir(
			{ APPDATA: "/should/not/be/used", HOME: "/home/testuser" },
			false,
		);
		assert.equal(unixPath, path.join("/home/testuser", ".dart-tool"));

		assert.equal(getDartToolDir({}, true), undefined);
		assert.equal(getDartToolDir({}, false), undefined);
	});
});

describe("prepareLogFilePath and createFolderForFile", () => {
	let tempFolder: string;

	beforeEach(() => {
		tempFolder = getRandomTempFolder();
		defer("delete temp folder", () => tryDelete(tempFolder));
	});

	it("rejects empty, relative, or incomplete paths without creating folders", () => {
		assert.equal(prepareLogFilePath(undefined), undefined);
		assert.equal(prepareLogFilePath(""), undefined);
		assert.equal(prepareLogFilePath("relative/log.txt"), undefined);

		const parentFolder = path.join(tempFolder, "should_not_be_created");
		assert.equal(prepareLogFilePath(`${parentFolder}${path.sep}`), undefined);
		assert.equal(prepareLogFilePath(path.join(parentFolder, "log")), undefined);
		assert.equal(prepareLogFilePath(path.join(parentFolder, "log.")), undefined);
		assert.equal(prepareLogFilePath(path.join(parentFolder, "log.t")), undefined);
		assert.equal(prepareLogFilePath(path.join(parentFolder, "log.tx")), undefined);
		assert.equal(prepareLogFilePath(path.join(parentFolder, "log.longext")), undefined);
		assert.equal(prepareLogFilePath(path.join(parentFolder, ".txt")), undefined);
		assert.equal(prepareLogFilePath(path.join(parentFolder, "log..txt")), undefined);
		assert.equal(fs.existsSync(parentFolder), false);
	});

	it("rejects paths that already exist on disk as a directory", () => {
		const existingDir = path.join(tempFolder, "existing.log");
		mkDirRecursive(existingDir);
		assert.equal(prepareLogFilePath(existingDir), undefined);
	});

	it("rejects paths whose parent exists on disk as a file", () => {
		mkDirRecursive(tempFolder);
		const existingFile = path.join(tempFolder, "existing_file");
		fs.writeFileSync(existingFile, "");

		const invalidChild = path.join(existingFile, "log.txt");
		assert.equal(createFolderForFile(invalidChild), undefined);
		assert.equal(prepareLogFilePath(invalidChild), undefined);
	});

	it("accepts valid 3 or 4 character extensions and creates parent folders", () => {
		const txtFile = path.join(tempFolder, "nested", "sub", "analyzer.txt");
		assert.equal(prepareLogFilePath(txtFile), txtFile);
		assert.equal(existsAndIsDirectorySync(path.dirname(txtFile)), true);

		const jsonFile = path.join(tempFolder, "nested2", "dap.json");
		assert.equal(prepareLogFilePath(jsonFile), jsonFile);
		assert.equal(existsAndIsDirectorySync(path.dirname(jsonFile)), true);

		const varFile = path.join(tempFolder, "not_created_yet", "${name}.log");
		assert.equal(prepareLogFilePath(varFile), varFile);
		assert.equal(fs.existsSync(path.dirname(varFile)), false);
	});

	it("validates *LogFile settings via config getters", async () => {
		await activateWithoutAnalysis();

		let analyzerLogFileValue: string | undefined;
		const realConfig = workspace.getConfiguration("dart");
		function get<T>(section: string): T | undefined;
		function get<T>(section: string, defaultValue: T): T;
		function get<T>(section: string, defaultValue?: T): T | undefined {
			if (section === "analyzerLogFile")
				return (analyzerLogFileValue ?? defaultValue) as T;
			return defaultValue !== undefined ? realConfig.get(section, defaultValue) : realConfig.get<T>(section);
		}
		// Stub workspace.getConfiguration instead of updating settings to avoid scheduling the extension's debounced config-reload timer.
		const getConfiguration = sb.stub(workspace, "getConfiguration").callThrough();
		getConfiguration.withArgs("dart").returns({
			get,
			has: (section) => realConfig.has(section),
			inspect: (section) => realConfig.inspect(section),
			update: realConfig.update.bind(realConfig),
		});
		// Restore before privateApi.config.reload() because defer() runs before sb.restore().
		defer("Restore config", () => {
			getConfiguration.restore();
			privateApi.config.reload();
		});
		privateApi.config.reload();

		const configWithLog = privateApi.config as { analyzerLogFile?: string };
		const partialDir = path.join(tempFolder, "partial_dir");
		analyzerLogFileValue = `${partialDir}${path.sep}`;
		assert.equal(configWithLog.analyzerLogFile, undefined);
		assert.equal(fs.existsSync(partialDir), false);

		analyzerLogFileValue = path.join(partialDir, "analyzer.lo");
		assert.equal(configWithLog.analyzerLogFile, undefined);
		assert.equal(fs.existsSync(partialDir), false);

		const validLogFile = path.join(partialDir, "analyzer.log");
		analyzerLogFileValue = validLogFile;
		assert.equal(configWithLog.analyzerLogFile, validLogFile);
		assert.equal(existsAndIsDirectorySync(partialDir), true);
	});

	it("captureLogs handles stream errors and disposes without hanging when path is a directory", async () => {
		mkDirRecursive(tempFolder);
		const emittingLogger = new EmittingLogger();
		const warnings: string[] = [];
		const sub = emittingLogger.onLog((m) => {
			if (m.message.includes("Failed to write to log file"))
				warnings.push(m.message);
		});
		defer("dispose log listener", () => sub.dispose());

		const fileLogger = captureLogs(emittingLogger, tempFolder, "Header\n", 2000, [LogCategory.Analyzer]);
		defer("dispose file logger", () => fileLogger.dispose());
		await waitForResult(() => warnings.length > 0);
		assert.equal(warnings.length, 1);
		assert.ok(warnings[0].includes(`Failed to write to log file ${tempFolder}`));

		emittingLogger.info("Test message after stream error", LogCategory.Analyzer);
		await fileLogger.dispose();
		assert.equal(warnings.length, 1);
	});

	it("captureLogs writes header, matching messages, and footer to the log file", async () => {
		const logFile = path.join(tempFolder, "nested", "capture.log");
		const emittingLogger = new EmittingLogger();
		const fileLogger = captureLogs(emittingLogger, logFile, "Header\n", 2000, [LogCategory.Analyzer]);
		defer("dispose file logger", () => fileLogger.dispose());

		emittingLogger.info("Included analyzer message", LogCategory.Analyzer);
		emittingLogger.info("Excluded general message", LogCategory.General);
		emittingLogger.warn("Always included warning", LogCategory.General);
		await fileLogger.dispose();

		const content = fs.readFileSync(logFile, "utf8");
		assert.ok(content.startsWith("Header\n"));
		assert.ok(content.includes("Log file started"));
		assert.ok(content.includes("Included analyzer message"));
		assert.equal(content.includes("Excluded general message"), false);
		assert.ok(content.includes("Always included warning"));
		assert.ok(content.includes("Log file ended"));
	});
});

describe("Windows path and URI normalization", () => {
	it("uppercases Windows drive letters across separator styles and preserves relative paths", () => {
		sb.stub(constants, "isWin").value(true);
		assert.equal(forceWindowsDriveLetterToUppercase("c:\\foo\\bar.dart"), "C:\\foo\\bar.dart");
		assert.equal(forceWindowsDriveLetterToUppercase("C:\\foo\\bar.dart"), "C:\\foo\\bar.dart");
		assert.equal(forceWindowsDriveLetterToUppercase("c:/foo/bar.dart"), "C:/foo/bar.dart");
		assert.equal(forceWindowsDriveLetterToUppercase("relative/bar.dart"), "relative/bar.dart");
		assert.equal(normalizeSlashes("c:/foo\\bar/baz.dart"), "c:\\foo\\bar\\baz.dart");
	});

	it("uppercases Windows drive letters in encoded and unencoded file URI strings", () => {
		assert.equal(forceWindowsDriveLetterToUppercaseInUriString("file:///c:/foo/bar.dart"), "file:///C:/foo/bar.dart");
		assert.equal(forceWindowsDriveLetterToUppercaseInUriString("file:///C:/foo/bar.dart"), "file:///C:/foo/bar.dart");
		assert.equal(forceWindowsDriveLetterToUppercaseInUriString("file:///c%3A/foo/bar.dart"), "file:///C%3A/foo/bar.dart");
		assert.equal(forceWindowsDriveLetterToUppercaseInUriString("file:///C%3A/foo/bar.dart"), "file:///C%3A/foo/bar.dart");
		assert.equal(forceWindowsDriveLetterToUppercaseInUriString("package:foo/bar.dart"), "package:foo/bar.dart");
	});
});

describe("getSdkVersion", () => {
	function createTempSdk(files: { flutterVersionJson?: string; versionFile?: string }): string {
		const sdkRoot = getRandomTempFolder();
		defer("Delete temp SDK folder", () => tryDelete(sdkRoot));
		mkDirRecursive(sdkRoot);
		if (files.flutterVersionJson !== undefined) {
			const cacheDir = path.join(sdkRoot, "bin", "cache");
			mkDirRecursive(cacheDir);
			fs.writeFileSync(path.join(cacheDir, "flutter.version.json"), files.flutterVersionJson);
		}
		if (files.versionFile !== undefined)
			fs.writeFileSync(path.join(sdkRoot, "version"), files.versionFile);
		return sdkRoot;
	}

	it("returns undefined when sdkRoot is undefined", () => {
		assert.equal(getSdkVersion(nullLogger, { sdkRoot: undefined }), undefined);
	});

	it("skips flutter.version.json when isFlutter is false", () => {
		const sdkRoot = createTempSdk({
			flutterVersionJson: JSON.stringify({ flutterVersion: "3.24.0" }),
			versionFile: "3.5.0\n",
		});
		assert.equal(getSdkVersion(nullLogger, { sdkRoot, isFlutter: false }), "3.5.0");

		const jsonOnlySdkRoot = createTempSdk({
			flutterVersionJson: JSON.stringify({ flutterVersion: "3.24.0" }),
		});
		assert.equal(getSdkVersion(nullLogger, { sdkRoot: jsonOnlySdkRoot, isFlutter: false }), undefined);
	});

	it("reads flutter.version.json when isFlutter is true", () => {
		const sdkRoot = createTempSdk({
			flutterVersionJson: JSON.stringify({ flutterVersion: "3.24.0" }),
			versionFile: "3.5.0\n",
		});
		assert.equal(getSdkVersion(nullLogger, { sdkRoot, isFlutter: true }), "3.24.0");
	});

	it("falls back to version file when isFlutter is true and flutter.version.json is missing", () => {
		const sdkRoot = createTempSdk({
			versionFile: "3.19.0\n",
		});
		assert.equal(getSdkVersion(nullLogger, { sdkRoot, isFlutter: true }), "3.19.0");
	});

	it("falls back silently when flutter.version.json is empty or null", () => {
		const testLogger = new EmittingLogger();
		const errorSpy = sb.spy(testLogger, "error");

		const emptyJsonSdk = createTempSdk({
			flutterVersionJson: "   \n",
			versionFile: "3.19.0\n",
		});
		assert.equal(getSdkVersion(testLogger, { sdkRoot: emptyJsonSdk, isFlutter: true }), "3.19.0");

		const nullJsonSdk = createTempSdk({
			flutterVersionJson: "null",
			versionFile: "3.20.0\n",
		});
		assert.equal(getSdkVersion(testLogger, { sdkRoot: nullJsonSdk, isFlutter: true }), "3.20.0");

		assert.equal(errorSpy.callCount, 0);
	});

	it("logs an error and falls back to version file when flutter.version.json is malformed", () => {
		const testLogger = new EmittingLogger();
		const errorSpy = sb.spy(testLogger, "error");

		const invalidJsonSdk = createTempSdk({
			flutterVersionJson: "{not json",
			versionFile: "3.19.0\n",
		});
		assert.equal(getSdkVersion(testLogger, { sdkRoot: invalidJsonSdk, isFlutter: true }), "3.19.0");
		assert.ok(String(errorSpy.lastCall.args[0]).includes("could not be parsed as JSON"));

		const missingFieldSdk = createTempSdk({
			flutterVersionJson: JSON.stringify({ flutterVersion: 123 }),
			versionFile: "3.20.0\n",
		});
		assert.equal(getSdkVersion(testLogger, { sdkRoot: missingFieldSdk, isFlutter: true }), "3.20.0");
		assert.ok(String(errorSpy.lastCall.args[0]).includes(`did not contain a "flutterVersion"`));

		const invalidSemverSdk = createTempSdk({
			flutterVersionJson: JSON.stringify({ flutterVersion: "not-a-version" }),
			versionFile: "3.21.0\n",
		});
		assert.equal(getSdkVersion(testLogger, { sdkRoot: invalidSemverSdk, isFlutter: true }), "3.21.0");
		assert.ok(String(errorSpy.lastCall.args[0]).includes(`did not contain a valid "flutterVersion"`));

		assert.equal(errorSpy.callCount, 3);
	});

	it("ignores comments and blank lines in the legacy version file", () => {
		const sdkRoot = createTempSdk({
			versionFile: "# comment\n\n  # indented comment\n3.19.0\n",
		});
		assert.equal(getSdkVersion(nullLogger, { sdkRoot, isFlutter: false }), "3.19.0");
	});

	it("returns undefined for invalid semver in the legacy version file", () => {
		const sdkRoot = createTempSdk({
			versionFile: "not-a-version\n",
		});
		assert.equal(getSdkVersion(nullLogger, { sdkRoot, isFlutter: false }), undefined);
	});

	it("logs an error and returns undefined when the legacy version file cannot be read", () => {
		const testLogger = new EmittingLogger();
		const errorSpy = sb.spy(testLogger, "error");
		const sdkRoot = createTempSdk({});
		mkDirRecursive(path.join(sdkRoot, "version"));

		assert.equal(getSdkVersion(testLogger, { sdkRoot, isFlutter: false }), undefined);
		assert.equal(errorSpy.callCount, 1);
	});
});
