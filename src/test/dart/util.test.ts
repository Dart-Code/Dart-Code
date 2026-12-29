import { strict as assert } from "assert";
import * as os from "os";
import * as path from "path";
import * as vs from "vscode";
import { applyColor, faint } from "../../../extensions/dart/src/debug/colors";
import * as constants from "../../shared/constants";
import { escapeDartString, generateTestNameFromFileName, isDartSdkFromFlutter, isValidAlphanumericIdentifier, pubVersionIsAtLeast, uriToFilePath, versionIsAtLeast } from "../../shared/utils";
import { arrayContainsArray } from "../../shared/utils/array";
import { fsPath, homeRelativePath, isWithinPath, isWithinPathOrEqual } from "../../shared/utils/fs";
import { hasTestFilter } from "../../shared/utils/test";
import { getWorkspaceBaseDirectory, resolvePaths } from "../../shared/vscode/utils";
import { defer, emptyFile, everythingFile, flutterEmptyFile, flutterHelloWorldFolder, flutterHelloWorldMainFile, getRandomTempFolder, helloWorldFolder, helloWorldMainFile, repoRoot, sb, tryDelete } from "../helpers";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const fs = require("fs") as typeof import("fs");

describe("versionIsAtLeast", () => {
	it("should not consider build numbers when comparing versions", () => {
		assert.equal(versionIsAtLeast("1.2.3", "1.2.3"), true);
		assert.equal(versionIsAtLeast("1.2.3+012345", "1.2.3"), true);
	});
	it("should consider pre-release versions older than release versions", () => {
		assert.equal(versionIsAtLeast("1.2.3-alpha", "1.2.3"), false);
		assert.equal(versionIsAtLeast("1.2.3-alpha+012345", "1.2.3"), false);
	});
	it("should compare segments as individual numbers, not decimals", () => {
		assert.equal(versionIsAtLeast("1.9.0", "1.10.0"), false);
	});
	it("should return the correct result for some real world tests", () => {
		assert.equal(versionIsAtLeast("1.2.0", "1.18.1"), false);
		assert.equal(versionIsAtLeast("1.18.0", "1.18.1"), false);
		assert.equal(versionIsAtLeast("1.18.1", "1.18.1"), true);
		assert.equal(versionIsAtLeast("1.19.0", "1.18.1"), true);
		assert.equal(versionIsAtLeast("1.19.0-dev.0.0", "1.18.1"), true);
		assert.equal(versionIsAtLeast("1.19.0-dev.5.0", "1.18.1"), true);
		assert.equal(versionIsAtLeast("1.19.0-dev.7.0", "1.18.1"), true);
		assert.equal(versionIsAtLeast("1.19.1-dev.0.0", "1.19.0"), true);
		assert.equal(versionIsAtLeast("0.10.2-pre.119", "0.10.2"), false);
		assert.equal(versionIsAtLeast("0.10.1", "0.10.2-a"), false);
		assert.equal(versionIsAtLeast("0.10.1-pre.119", "0.10.2-a"), false);
		assert.equal(versionIsAtLeast("0.10.2-pre.119", "0.10.2-a"), true);
		assert.equal(versionIsAtLeast("0.10.3-pre.119", "0.10.2-a"), true);
		assert.equal(versionIsAtLeast("0.10.2-alpha.1", "0.10.2-a"), true);
		assert.equal(versionIsAtLeast("0.10.2-beta.1", "0.10.2-a"), true);
		assert.equal(versionIsAtLeast("2.2.0", "2.2.1-edge"), false);
		assert.equal(versionIsAtLeast("2.2.1-dev", "2.2.1-edge"), false);
		assert.equal(versionIsAtLeast("2.2.1-dev.1", "2.2.1-edge"), false);
		assert.equal(versionIsAtLeast("2.2.1-edge", "2.2.1-edge"), true);
		assert.equal(versionIsAtLeast("2.2.1-edge.foo", "2.2.1-edge"), true);
	});
});

describe("pubVersionIsAtLeast", () => {
	it("should consider build metadata newer than without", () => {
		assert.equal(pubVersionIsAtLeast("1.2.3+012345", "1.2.3"), true);
		assert.equal(pubVersionIsAtLeast("1.2.3", "1.2.3+012345"), false);
	});
	it("should sort build metadata the same way as pre-release", () => {
		assert.equal(pubVersionIsAtLeast("1.2.3+123", "1.2.3+122"), true);
		assert.equal(pubVersionIsAtLeast("1.2.3+122", "1.2.3+123"), false);
	});
	it("should sort pre-release before build metadata", () => {
		assert.equal(pubVersionIsAtLeast("1.2.3-123", "1.2.3+122"), false);
		assert.equal(pubVersionIsAtLeast("1.2.3+122", "1.2.3-123"), true);
		assert.equal(pubVersionIsAtLeast("1.2.3-123+122", "1.2.3-122+123"), true);
		assert.equal(pubVersionIsAtLeast("1.2.3-122+123", "1.2.3-123+122"), false);
	});
	it("should sort by build metadata if pre-release is equal", () => {
		assert.equal(pubVersionIsAtLeast("1.2.3-123+123", "1.2.3-123+122"), true);
		assert.equal(pubVersionIsAtLeast("1.2.3-123+122", "1.2.3-123+123"), false);
	});
});

describe("util.isDartSdkFromFlutter", () => {
	it("should consider Dart SDK to not be from Flutter", () => {
		const tempFolder = getRandomTempFolder();
		defer("Delete temp folder", () => tryDelete(tempFolder));
		// Keep the three-level ancestor check inside tempFolder without a Flutter binary in bin/.
		const dartSdkPath = path.join(tempFolder, "bin", "cache", "dart-sdk");
		fs.mkdirSync(dartSdkPath, { recursive: true });

		assert.equal(isDartSdkFromFlutter(dartSdkPath), false);
	});
	it("should consider Flutter's Dart SDK to be from Flutter", () => {
		const tempFolder = getRandomTempFolder();
		defer("Delete temp folder", () => tryDelete(tempFolder));
		const flutterBinPath = path.join(tempFolder, "bin");
		const dartSdkPath = path.join(flutterBinPath, "cache", "dart-sdk");
		fs.mkdirSync(dartSdkPath, { recursive: true });
		fs.writeFileSync(path.join(flutterBinPath, constants.executableNames.flutter), "");

		assert.equal(isDartSdkFromFlutter(dartSdkPath), true);
	});
});

describe("applyColor", () => {
	const faintPrefix = "\u001b[2m";
	const reset = "\u001b[0m";
	it("should work with strings with no whitespace", () => {
		assert.equal(applyColor("This is a test", faint), `${faintPrefix}This is a test${reset}`);
	});
	it("should work with leading whitespace", () => {
		assert.equal(applyColor("\n\n  This is a test", faint), `\n\n  ${faintPrefix}This is a test${reset}`);
	});
	it("should work with trailing whitespace", () => {
		assert.equal(applyColor("This is a test  \n\n", faint), `${faintPrefix}This is a test${reset}  \n\n`);
	});
	it("should work with leading and trailing whitespace", () => {
		assert.equal(applyColor("\n \n This is a test \n \n", faint), `\n \n ${faintPrefix}This is a test${reset} \n \n`);
	});
});

describe("generateTestNameFromFileName", () => {
	it("generates expected names", () => {
		assert.equal(generateTestNameFromFileName(path.join("test", "screens", "blank_test.dart")), "blank");
		assert.equal(generateTestNameFromFileName(path.join("tests", "screens", "blank_spec.dart")), "blank spec");
	});
});

describe("escapeDartString", () => {
	it("escapes expected characters", () => {
		assert.equal(escapeDartString(`test's some quote"s and \\slashs`), `test\\'s some quote\\"s and \\\\slashs`);
	});
});

describe("isWithinPath", () => {
	it("should return true for children", () => {
		assert.equal(isWithinPath(fsPath(helloWorldFolder), repoRoot), true);
		assert.equal(isWithinPath(fsPath(emptyFile), repoRoot), true);
		assert.equal(isWithinPath(fsPath(everythingFile), repoRoot), true);
		assert.equal(isWithinPath(fsPath(emptyFile), fsPath(helloWorldFolder)), true);
		assert.equal(isWithinPath(fsPath(everythingFile), fsPath(helloWorldFolder)), true);

		assert.equal(isWithinPath(fsPath(flutterHelloWorldFolder), repoRoot), true);
		assert.equal(isWithinPath(fsPath(flutterEmptyFile), repoRoot), true);
		assert.equal(isWithinPath(fsPath(flutterHelloWorldMainFile), repoRoot), true);
		assert.equal(isWithinPath(fsPath(flutterEmptyFile), fsPath(flutterHelloWorldFolder)), true);
		assert.equal(isWithinPath(fsPath(flutterHelloWorldMainFile), fsPath(flutterHelloWorldFolder)), true);
	});

	it("should return false for parents", () => {
		assert.equal(isWithinPath(repoRoot, fsPath(helloWorldFolder)), false);
		assert.equal(isWithinPath(repoRoot, fsPath(emptyFile)), false);
		assert.equal(isWithinPath(repoRoot, fsPath(everythingFile)), false);
		assert.equal(isWithinPath(fsPath(helloWorldFolder), fsPath(emptyFile)), false);
		assert.equal(isWithinPath(fsPath(helloWorldFolder), fsPath(everythingFile)), false);

		assert.equal(isWithinPath(repoRoot, fsPath(flutterHelloWorldFolder)), false);
		assert.equal(isWithinPath(repoRoot, fsPath(flutterEmptyFile)), false);
		assert.equal(isWithinPath(repoRoot, fsPath(flutterHelloWorldMainFile)), false);
		assert.equal(isWithinPath(fsPath(flutterHelloWorldFolder), fsPath(flutterEmptyFile)), false);
		assert.equal(isWithinPath(fsPath(flutterHelloWorldFolder), fsPath(flutterHelloWorldMainFile)), false);
	});

	it("should return false for same input", () => {
		assert.equal(isWithinPath(repoRoot, repoRoot), false);
		assert.equal(isWithinPath(fsPath(helloWorldFolder), fsPath(helloWorldFolder)), false);
		assert.equal(isWithinPath(fsPath(emptyFile), fsPath(emptyFile)), false);
		assert.equal(isWithinPath(fsPath(everythingFile), fsPath(everythingFile)), false);
		assert.equal(isWithinPath(fsPath(flutterHelloWorldFolder), fsPath(flutterHelloWorldFolder)), false);
		assert.equal(isWithinPath(fsPath(flutterEmptyFile), fsPath(flutterEmptyFile)), false);
		assert.equal(isWithinPath(fsPath(flutterHelloWorldMainFile), fsPath(flutterHelloWorldMainFile)), false);
	});
});

describe("isWithinPathOrEqual", () => {
	it("should return true for children", () => {
		assert.equal(isWithinPathOrEqual(fsPath(helloWorldFolder), repoRoot), true);
		assert.equal(isWithinPathOrEqual(fsPath(emptyFile), repoRoot), true);
		assert.equal(isWithinPathOrEqual(fsPath(everythingFile), repoRoot), true);
		assert.equal(isWithinPathOrEqual(fsPath(emptyFile), fsPath(helloWorldFolder)), true);
		assert.equal(isWithinPathOrEqual(fsPath(everythingFile), fsPath(helloWorldFolder)), true);

		assert.equal(isWithinPathOrEqual(fsPath(flutterHelloWorldFolder), repoRoot), true);
		assert.equal(isWithinPathOrEqual(fsPath(flutterEmptyFile), repoRoot), true);
		assert.equal(isWithinPathOrEqual(fsPath(flutterHelloWorldMainFile), repoRoot), true);
		assert.equal(isWithinPathOrEqual(fsPath(flutterEmptyFile), fsPath(flutterHelloWorldFolder)), true);
		assert.equal(isWithinPathOrEqual(fsPath(flutterHelloWorldMainFile), fsPath(flutterHelloWorldFolder)), true);
	});

	it("should return false for parents", () => {
		assert.equal(isWithinPathOrEqual(repoRoot, fsPath(helloWorldFolder)), false);
		assert.equal(isWithinPathOrEqual(repoRoot, fsPath(emptyFile)), false);
		assert.equal(isWithinPathOrEqual(repoRoot, fsPath(everythingFile)), false);
		assert.equal(isWithinPathOrEqual(fsPath(helloWorldFolder), fsPath(emptyFile)), false);
		assert.equal(isWithinPathOrEqual(fsPath(helloWorldFolder), fsPath(everythingFile)), false);

		assert.equal(isWithinPathOrEqual(repoRoot, fsPath(flutterHelloWorldFolder)), false);
		assert.equal(isWithinPathOrEqual(repoRoot, fsPath(flutterEmptyFile)), false);
		assert.equal(isWithinPathOrEqual(repoRoot, fsPath(flutterHelloWorldMainFile)), false);
		assert.equal(isWithinPathOrEqual(fsPath(flutterHelloWorldFolder), fsPath(flutterEmptyFile)), false);
		assert.equal(isWithinPathOrEqual(fsPath(flutterHelloWorldFolder), fsPath(flutterHelloWorldMainFile)), false);
	});

	it("should return true for same input", () => {
		assert.equal(isWithinPathOrEqual(repoRoot, repoRoot), true);
		assert.equal(isWithinPathOrEqual(fsPath(helloWorldFolder), fsPath(helloWorldFolder)), true);
		assert.equal(isWithinPathOrEqual(fsPath(emptyFile), fsPath(emptyFile)), true);
		assert.equal(isWithinPathOrEqual(fsPath(everythingFile), fsPath(everythingFile)), true);
		assert.equal(isWithinPathOrEqual(fsPath(flutterHelloWorldFolder), fsPath(flutterHelloWorldFolder)), true);
		assert.equal(isWithinPathOrEqual(fsPath(flutterEmptyFile), fsPath(flutterEmptyFile)), true);
		assert.equal(isWithinPathOrEqual(fsPath(flutterHelloWorldMainFile), fsPath(flutterHelloWorldMainFile)), true);
	});

	it("should ignore trailing separators and differing casing", () => {
		assert.equal(isWithinPathOrEqual("/proj/test/ignored", "/proj/test/ignored/", path.posix), true);
		assert.equal(isWithinPathOrEqual("/proj/test/ignored", "/proj/test/ignored///", path.posix), true);
		assert.equal(isWithinPathOrEqual("/proj/test/ignored/my_test.dart", "/proj/test/ignored/", path.posix), true);
		assert.equal(isWithinPathOrEqual("/proj/test/ignored", "/proj/test/IGNORED/", path.posix), true);
		assert.equal(isWithinPathOrEqual("/proj/test/ignored2", "/proj/test/ignored/", path.posix), false);
		assert.equal(isWithinPathOrEqual("/proj/test/a", "/", path.posix), true);
	});

	it("should handle Windows separators and drive letter casing", () => {
		assert.equal(isWithinPathOrEqual("C:\\proj\\test\\ignored", "C:/proj/test/ignored", path.win32), true);
		assert.equal(isWithinPathOrEqual("C:\\proj\\test\\ignored", "c:\\proj\\test\\ignored", path.win32), true);
		assert.equal(isWithinPathOrEqual("C:\\proj\\test\\ignored", "C:\\proj\\test\\ignored\\", path.win32), true);
		assert.equal(isWithinPathOrEqual("C:\\proj\\test\\ignored", "C:\\PROJ\\Test\\Ignored", path.win32), true);
		assert.equal(isWithinPathOrEqual("C:\\proj\\test\\ignored\\my_test.dart", "c:/proj/test/ignored/", path.win32), true);
		assert.equal(isWithinPathOrEqual("C:\\proj\\test\\ignored2", "C:\\proj\\test\\ignored\\", path.win32), false);
		assert.equal(isWithinPathOrEqual("C:\\proj\\test\\a", "C:\\", path.win32), true);
		assert.equal(isWithinPathOrEqual("D:\\proj\\test\\ignored", "C:\\proj\\test\\ignored", path.win32), false);
	});
});

describe("arrayContainsArray", () => {
	it("handles haystacks that equal needle", () => {
		assert.equal(arrayContainsArray([1], [1]), true);
		assert.equal(arrayContainsArray([1, 2], [1, 2]), true);
	});
	it("handles haystacks that start with needle", () => {
		assert.equal(arrayContainsArray([1, 2], [1]), true);
		assert.equal(arrayContainsArray([1, 2, 3], [1, 2]), true);
	});
	it("handles haystacks that contain needle", () => {
		assert.equal(arrayContainsArray([0, 1, 2], [1]), true);
		assert.equal(arrayContainsArray([0, 1, 2, 3], [1, 2]), true);
	});
	it("handles haystacks that end with needle", () => {
		assert.equal(arrayContainsArray([0, 1], [1]), true);
		assert.equal(arrayContainsArray([0, 1, 2], [1, 2]), true);
	});
	it("handles haystacks that do not contain needle", () => {
		assert.equal(arrayContainsArray([], [1]), false);
		assert.equal(arrayContainsArray([1], [1, 1]), false);
		assert.equal(arrayContainsArray([0, 2, 3], [3, 2, 0]), false);
	});
});

describe("homeRelativePath", () => {
	it("handle non-home dir", () => {
		if (constants.isWin) {
			assert.equal(homeRelativePath("C:\\foo\\bar"), "C:\\foo\\bar");
		} else {
			assert.equal(homeRelativePath("/foo/bar"), "/foo/bar");
		}
	});
	it("handles home dir", () => {
		// We always use forward slashes for home-dir-relative paths, even on Windows.
		assert.equal(homeRelativePath(path.join(os.homedir(), "foo", "bar")), "~/foo/bar");
	});
});

describe("resolvePaths", () => {
	it("does not map absolute paths", () => {
		const fullPath = fsPath(helloWorldMainFile);
		assert.equal(resolvePaths(fullPath), fullPath);
	});

	const sampleWorkspaceFilePath = path.join(fsPath(flutterHelloWorldFolder), "foo.code-workspace");
	const sampleWorkspaceFileUri = vs.Uri.file(sampleWorkspaceFilePath);
	const sampleWorkspaceFolderPath = path.dirname(sampleWorkspaceFilePath);

	it("maps relative path with file:/// workspace file", () => {
		sb.stub(vs.workspace, "workspaceFile").get(() => sampleWorkspaceFileUri);
		assert.equal(resolvePaths("./foo"), path.join(sampleWorkspaceFolderPath, "foo"));
	});

	it("maps relative path with open folder for non-file:/// workspace file", () => {
		sb.stub(vs.workspace, "workspaceFile").get(() => sampleWorkspaceFileUri.with({ scheme: "untitled" }));
		// The workspace file is not file:/// so we ignore it (opening multiple folders are once creates an untitled-scheme workspace file).
		assert.equal(resolvePaths("./foo"), path.join(fsPath(helloWorldFolder), "foo"));
	});

	it("maps relative path with open folder for non-workspace", () => {
		assert.equal(resolvePaths("./foo"), path.join(fsPath(helloWorldFolder), "foo"));
	});

	it("returns undefined for undefined and empty string with open folder", () => {
		assert.equal(resolvePaths(undefined), undefined);
		assert.equal(resolvePaths(""), undefined);
	});

	it("returns undefined for empty string with file:/// workspace file", () => {
		sb.stub(vs.workspace, "workspaceFile").get(() => sampleWorkspaceFileUri);
		assert.equal(resolvePaths(""), undefined);
	});

	it("returns undefined for empty string and leaves relative paths unchanged when no workspace is open", () => {
		sb.stub(vs.workspace, "workspaceFile").get(() => undefined);
		sb.stub(vs.workspace, "workspaceFolders").get(() => undefined);
		assert.equal(resolvePaths(""), undefined);
		assert.equal(resolvePaths("./foo"), "./foo");
	});

	it("expands ~/ to home directory", () => {
		assert.equal(resolvePaths("~/foo"), path.join(os.homedir(), "foo"));
	});

	it("maps \".\" to the workspace folder", () => {
		assert.equal(resolvePaths("."), fsPath(helloWorldFolder));
	});
});

describe("getWorkspaceBaseDirectory", () => {
	const sampleWorkspaceFilePath = path.join(fsPath(flutterHelloWorldFolder), "foo.code-workspace");
	const sampleWorkspaceFileUri = vs.Uri.file(sampleWorkspaceFilePath);
	const sampleWorkspaceFolderPath = path.dirname(sampleWorkspaceFilePath);

	it("returns saved workspaceFile directory when scheme is file", () => {
		sb.stub(vs.workspace, "workspaceFile").get(() => sampleWorkspaceFileUri);
		assert.equal(getWorkspaceBaseDirectory(), sampleWorkspaceFolderPath);
	});

	it("ignores untitled workspaceFile and falls back to first local workspace folder", () => {
		sb.stub(vs.workspace, "workspaceFile").get(() => vs.Uri.parse("untitled:1797610395938"));
		sb.stub(vs.workspace, "workspaceFolders").get(() => [
			{ index: 0, name: "virtual", uri: vs.Uri.parse("vscode-vfs://github/owner/repo") },
			{ index: 1, name: "hello_world", uri: helloWorldFolder },
		]);
		assert.equal(getWorkspaceBaseDirectory(), fsPath(helloWorldFolder));
	});

	it("returns undefined when no local workspace is open", () => {
		sb.stub(vs.workspace, "workspaceFile").get(() => vs.Uri.parse("untitled:1797610395938"));
		sb.stub(vs.workspace, "workspaceFolders").get(() => [
			{ index: 0, name: "virtual", uri: vs.Uri.parse("vscode-vfs://github/owner/repo") },
		]);
		assert.equal(getWorkspaceBaseDirectory(), undefined);
	});
});

describe("isWSL", () => {
	it("lazily evaluates and caches the result without re-reading /proc", () => {
		// Load a fresh module instance so isWslCache always starts cold even on retry or after prior tests.
		const constantsPath = require.resolve("../../shared/constants");
		const cachedConstants = require.cache[constantsPath];
		delete require.cache[constantsPath];
		defer("Restore constants module cache", () => {
			if (cachedConstants)
				require.cache[constantsPath] = cachedConstants;
			else
				delete require.cache[constantsPath];
		});
		// eslint-disable-next-line @typescript-eslint/no-require-imports
		const freshConstants = require("../../shared/constants") as typeof constants;

		const readFileSyncSpy = sb.spy(fs, "readFileSync");
		const first = freshConstants.isWSL();
		assert.equal(typeof first, "boolean");
		if (freshConstants.isLinux) {
			assert.ok(readFileSyncSpy.callCount > 0, "Expected first isWSL() call on Linux to read /proc");
		} else {
			assert.equal(first, false);
			assert.equal(readFileSyncSpy.callCount, 0);
		}

		readFileSyncSpy.resetHistory();
		const second = freshConstants.isWSL();
		assert.equal(second, first);
		assert.equal(readFileSyncSpy.callCount, 0);
	});
});

describe("hasTestFilter", () => {
	it("returns false for empty args and non-filter flags", () => {
		for (const args of [
			[],
			["--reporter", "expanded", "-r", "json", "-j", "4", "-p", "vm", "-c", "kernel", "-P", "ci", "--timeout", "1d", "--no-pub", "--no-retry", "--no-test-assets", "--track-widget-creation", "--test-randomize-ordering-seed", "random"],
			["--dart-define", "FOO=--name"],
			["--names", "foo", "--plain-names", "foo", "-t", "test/widget_test.dart", "--tags", "smoke", "--exclude-tags", "slow", "test/foo_test.dart"],
		])
			assert.equal(hasTestFilter(args), false, `Expected false for ${JSON.stringify(args)}`);
	});

	it("returns true for name filter flags", () => {
		for (const args of [
			["--name", "foo"],
			["--name=foo"],
			["--name="],
			["--pname", "foo"],
			["--pname=foo"],
			["--plain-name", "foo"],
			["--plain-name=foo"],
			["-n", "foo"],
			["-nfoo"],
			["-n=foo"],
			["-N", "foo"],
			["-Nfoo"],
			["-N=foo"],
		])
			assert.equal(hasTestFilter(args), true, `Expected true for ${JSON.stringify(args)}`);
	});

	it("stops parsing flags at --", () => {
		for (const args of [
			["--", "--name", "foo"],
			["--", "--plain-name=foo"],
			["--", "-n", "foo"],
			["--", "-N", "foo"],
		])
			assert.equal(hasTestFilter(args), false, `Expected false for ${JSON.stringify(args)}`);

		for (const args of [
			["--name", "--"],
			["-n", "--"],
		])
			assert.equal(hasTestFilter(args), true, `Expected true for ${JSON.stringify(args)}`);
	});
});

describe("isValidAlphanumericIdentifier", () => {
	it("accepts valid identifiers", () => {
		for (const valid of ["android", "macos", "fuchsia", "custom-embedder_1", "inspector", "cpu-profiler", "deep-links", "provider_ext", "home2", "MyPage_1-beta"])
			assert.equal(isValidAlphanumericIdentifier(valid), true, `Expected true for ${JSON.stringify(valid)}`);
	});

	it("rejects invalid values", () => {
		for (const invalid of ["", "-h", "--version", "_internal", "a b", "a\tb", "a\n", "a\r\n", "a;id", "a&echo", "a|cat", "a\"b", "a'b", "../a", "a/b", "a\\b", "a.b", "a?x=1", "a#frag", undefined, null, 123, true, {}, []])
			assert.equal(isValidAlphanumericIdentifier(invalid), false, `Expected false for ${JSON.stringify(invalid)}`);
	});
});

describe("uriToFilePath", () => {
	it("decodes reserved URI characters, UTF-8, and literal percent signs on POSIX", () => {
		assert.equal(uriToFilePath("file:///home/user/my%23project/sample_test.dart", false), "/home/user/my#project/sample_test.dart");
		assert.equal(uriToFilePath("file:///home/user/a%3Fb%26c%2Bd%40e%3Af/sample_test.dart", false), "/home/user/a?b&c+d@e:f/sample_test.dart");
		assert.equal(uriToFilePath("file:///home/user/my%20dir/%E4%B8%AD%E6%96%87/test.dart", false), "/home/user/my dir/中文/test.dart");
		assert.equal(uriToFilePath("file:///home/user/100%2523done/test.dart", false), "/home/user/100%23done/test.dart");
		assert.equal(uriToFilePath("file:///home/user/bad%ZZ/test.dart", false), "/home/user/bad%ZZ/test.dart");
		assert.equal(uriToFilePath("FILE:///home/user/my%23project/test.dart", false), "/home/user/my#project/test.dart");
		assert.equal(uriToFilePath("file:/home/user/my%23project/test.dart", false), "/home/user/my#project/test.dart");
	});

	it("handles Windows drive letters, encoded colons, and reserved characters", () => {
		assert.equal(uriToFilePath("file:///c:/folder/file.dart", true), "C:\\folder\\file.dart");
		assert.equal(uriToFilePath("file:///C:/folder/file.dart", true), "C:\\folder\\file.dart");
		assert.equal(uriToFilePath("file:///c%3A/my%23project/test/sample_test.dart", true), "C:\\my#project\\test\\sample_test.dart");
		assert.equal(uriToFilePath("file:///c%3a/a%3Fb%26c%2Bd%40e/test.dart", true), "C:\\a?b&c+d@e\\test.dart");
		assert.equal(uriToFilePath("file://c:/folder/file.dart", true), "C:\\folder\\file.dart");
		assert.equal(uriToFilePath("file://c:/", true), "C:\\");
		assert.equal(uriToFilePath("file://c:", true), "C:\\");
		assert.equal(uriToFilePath("file:///c:/", true), "C:\\");
		assert.equal(uriToFilePath("file:/c:/folder/file.dart", true), "C:\\folder\\file.dart");
		assert.equal(uriToFilePath("/c:/folder/file.dart", true), "C:\\folder\\file.dart");
		assert.equal(uriToFilePath("c:/folder/file.dart", true), "C:\\folder\\file.dart");
	});

	it("preserves UNC authority prefixes for WSL and network shares on Windows and POSIX", () => {
		assert.equal(uriToFilePath("file://wsl.localhost/Ubuntu/home/user/proj/test/sample_test.dart", true), "\\\\wsl.localhost\\Ubuntu\\home\\user\\proj\\test\\sample_test.dart");
		assert.equal(uriToFilePath("file://wsl.localhost/Ubuntu/home/user/proj/test/sample_test.dart", false), "//wsl.localhost/Ubuntu/home/user/proj/test/sample_test.dart");
		assert.equal(uriToFilePath("file://wsl%24/Ubuntu/home/user/my%23project/sample_test.dart", true), "\\\\wsl$\\Ubuntu\\home\\user\\my#project\\sample_test.dart");
		assert.equal(uriToFilePath("file://wsl%24/Ubuntu/home/user/my%23project/sample_test.dart", false), "//wsl$/Ubuntu/home/user/my#project/sample_test.dart");
		assert.equal(uriToFilePath("file://server/share/my%23project/sample_test.dart", true), "\\\\server\\share\\my#project\\sample_test.dart");
		assert.equal(uriToFilePath("file://server/share/my%23project/sample_test.dart", false), "//server/share/my#project/sample_test.dart");
	});

	it("defaults returnWindowsPath from constants.isWin", () => {
		sb.stub(constants, "isWin").value(true);
		assert.equal(uriToFilePath("file://wsl.localhost/Ubuntu/home/user/my%23project/sample_test.dart"), "\\\\wsl.localhost\\Ubuntu\\home\\user\\my#project\\sample_test.dart");

		sb.stub(constants, "isWin").value(false);
		assert.equal(uriToFilePath("file:///home/user/my%23project/sample_test.dart"), "/home/user/my#project/sample_test.dart");
	});
});
