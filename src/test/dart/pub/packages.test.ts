import { strict as assert } from "assert";
import * as fs from "fs";
import * as path from "path";
import * as sinon from "sinon";
import * as url from "url";
import * as vs from "vscode";
import { DartCapabilities } from "../../../shared/capabilities/dart";
import { iUnderstandAction } from "../../../shared/constants";
import { MissingPackageMap, PackageMap, PackageMapLoader } from "../../../shared/pub/package_map";
import { fsPath, homeRelativePath, isWithinPathOrEqual } from "../../../shared/utils/fs";
import { getPubWorkspaceFolderOrPackageFolderPath, getPubWorkspaceOrPackageFolderInfo, getPubWorkspaceStatus, promptToRunPubGet, promptToRunPubUpgrade, PubPackageStatus } from "../../../shared/vscode/pub";
import { activate, activateWithoutAnalysis, closeAllOpenFiles, defer, fixPath, getRandomTempFolder, helloWorldExampleSubFolder, helloWorldFolder, helloWorldPubspec, privateApi, sb, setConfigForTest, tryDelete } from "../../helpers";
import { ChildProcessSpawnStub } from "../../mocks/child_process_spawn_stub";

describe("pub package status", () => {
	before("activate", () => activate());

	let workspace: WorkspaceInfo;

	it("no pubspec", () => {
		workspace = {
			openFolders: ["/projects/proj1"],
			files: {},
		};

		expectStatus(workspace, []); // No projects found.
	});

	it("pubspec without dependencies", () => {
		workspace = {
			openFolders: ["/projects/proj1"],
			files: {
				"/projects/proj1/.dart_tool/package_config.json": { mtime: 1, content: "{}" },
				"/projects/proj1/pubspec.yaml": { mtime: 100, content: "" },
			},
		};

		expectStatus(workspace, [
			{ folder: "/projects/proj1", pubRequired: false, reason: "Pubspec does not contain any dependencies" },
		]);
	});

	it("no package_config", () => {
		workspace = {
			openFolders: ["/projects/proj1"],
			files: {
				"/projects/proj1/pubspec.yaml": { mtime: 100, content: "dependencies:" },
			},
		};

		expectStatus(workspace, [
			{ folder: "/projects/proj1", pubRequired: "GET", reason: "The .dart_tool/package_config.json file is missing" },
		]);
	});

	it("package_config is stale compared to pubspec.yaml", () => {
		workspace = {
			openFolders: ["/projects/proj1"],
			files: {
				"/projects/proj1/.dart_tool/package_config.json": { mtime: 2, content: "{}" },
				"/projects/proj1/pubspec.yaml": { mtime: 100, content: "dependencies:" },
			},
		};

		expectStatus(workspace, [
			{ folder: "/projects/proj1", pubRequired: "GET", triggeredByFile: "pubspec.yaml", reason: "The proj1/pubspec.yaml file was modified more recently than the proj1/.dart_tool/package_config.json file" },
		]);
	});

	it("package_config is stale compared to pubspec.lock", () => {
		workspace = {
			openFolders: ["/projects/proj1"],
			files: {
				"/projects/proj1/.dart_tool/package_config.json": { mtime: 2, content: "{}" },
				"/projects/proj1/pubspec.yaml": { mtime: 1, content: "dependencies:" },
				"/projects/proj1/pubspec.lock": { mtime: 100, content: "" },
			},
		};

		expectStatus(workspace, [
			{ folder: "/projects/proj1", pubRequired: "GET", triggeredByFile: "pubspec.lock", reason: "The proj1/pubspec.lock file was modified more recently than the proj1/.dart_tool/package_config.json file" },
		]);
	});

	it("pubspec lock is stale compared to pubspec", () => {
		workspace = {
			openFolders: ["/projects/proj1"],
			files: {
				"/projects/proj1/.dart_tool/package_config.json": { mtime: 3, content: "{}" },
				"/projects/proj1/pubspec.yaml": { mtime: 2, content: "dependencies:" },
				"/projects/proj1/pubspec.lock": { mtime: 1, content: "" },
			},
		};

		expectStatus(workspace, [
			{ folder: "/projects/proj1", pubRequired: "GET", triggeredByFile: "pubspec.yaml", reason: "The proj1/pubspec.yaml file was modified more recently than the proj1/pubspec.lock file" },
		]);
	});

	it("everything up-to-date", () => {
		workspace = {
			openFolders: ["/projects/proj1"],
			files: {
				"/projects/proj1/.dart_tool/package_config.json": { mtime: 2, content: "{}" },
				"/projects/proj1/pubspec.yaml": { mtime: 1, content: "dependencies:" },
			},
		};

		expectStatus(workspace, [
			{ folder: "/projects/proj1", pubRequired: false, reason: "Up-to-date" },
		]);
	});

	it("last used SDK is old (MAJOR)", () => {
		workspace = {
			sdkVersion: "2.0.0",
			openFolders: ["/projects/proj1"],
			files: {
				"/projects/proj1/.dart_tool/package_config.json": { mtime: 2, content: `{ "generatorVersion": "1.2.3" }` },
				"/projects/proj1/pubspec.yaml": { mtime: 1, content: "dependencies:" },
			},
		};

		expectStatus(workspace, [
			{ folder: "/projects/proj1", pubRequired: "UPGRADE", reason: "The current SDK version (2.0.0) is newer than the one last used to run \"pub get\" (1.2.3)" },
		]);
	});

	it("last used SDK is old (MINOR)", () => {
		workspace = {
			sdkVersion: "1.3.3",
			openFolders: ["/projects/proj1"],
			files: {
				"/projects/proj1/.dart_tool/package_config.json": { mtime: 2, content: `{ "generatorVersion": "1.2.3" }` },
				"/projects/proj1/pubspec.yaml": { mtime: 1, content: "dependencies:" },
			},
		};

		expectStatus(workspace, [
			{ folder: "/projects/proj1", pubRequired: "UPGRADE", reason: "The current SDK version (1.3.3) is newer than the one last used to run \"pub get\" (1.2.3)" },
		]);
	});

	it("last used SDK is old (PATCH)", () => {
		workspace = {
			sdkVersion: "1.2.4",
			openFolders: ["/projects/proj1"],
			files: {
				"/projects/proj1/.dart_tool/package_config.json": { mtime: 2, content: `{ "generatorVersion": "1.2.3" }` },
				"/projects/proj1/pubspec.yaml": { mtime: 1, content: "dependencies:" },
			},
		};

		expectStatus(workspace, [
			{ folder: "/projects/proj1", pubRequired: false, reason: "Up-to-date" },
		]);
	});

	it("last used SDK is newer (MAJOR)", () => {
		workspace = {
			sdkVersion: "1.2.3",
			openFolders: ["/projects/proj1"],
			files: {
				"/projects/proj1/.dart_tool/package_config.json": { mtime: 2, content: `{ "generatorVersion": "2.0.0" }` },
				"/projects/proj1/pubspec.yaml": { mtime: 1, content: "dependencies:" },
			},
		};

		expectStatus(workspace, [
			{ folder: "/projects/proj1", pubRequired: "GET", reason: "The current SDK version (1.2.3) is older than the one last used to run \"pub get\" (2.0.0)" },
		]);
	});

	it("last used SDK is newer (MINOR)", () => {
		workspace = {
			sdkVersion: "1.2.3",
			openFolders: ["/projects/proj1"],
			files: {
				"/projects/proj1/.dart_tool/package_config.json": { mtime: 2, content: `{ "generatorVersion": "1.3.3" }` },
				"/projects/proj1/pubspec.yaml": { mtime: 1, content: "dependencies:" },
			},
		};

		expectStatus(workspace, [
			{ folder: "/projects/proj1", pubRequired: "GET", reason: "The current SDK version (1.2.3) is older than the one last used to run \"pub get\" (1.3.3)" },
		]);
	});

	it("last used SDK is newer (PATCH)", () => {
		workspace = {
			sdkVersion: "1.2.3",
			openFolders: ["/projects/proj1"],
			files: {
				"/projects/proj1/.dart_tool/package_config.json": { mtime: 2, content: `{ "generatorVersion": "1.2.4" }` },
				"/projects/proj1/pubspec.yaml": { mtime: 1, content: "dependencies:" },
			},
		};

		expectStatus(workspace, [
			{ folder: "/projects/proj1", pubRequired: false, reason: "Up-to-date" },
		]);
	});

	it("multi-project folder, no package configs", () => {
		workspace = {
			openFolders: ["/projects/root"],
			files: {
				"/projects/root/proj1/pubspec.yaml": { mtime: 1, content: "dependencies:" },
				"/projects/root/proj2/pubspec.yaml": { mtime: 1, content: "dependencies:" },
			},
		};

		expectStatus(workspace, [
			{ folder: "/projects/root/proj1", pubRequired: "GET", reason: "The .dart_tool/package_config.json file is missing" },
			{ folder: "/projects/root/proj2", pubRequired: "GET", reason: "The .dart_tool/package_config.json file is missing" },
		]);
	});

	it("multi-project folder, everything up-to-date", () => {
		workspace = {
			openFolders: ["/projects/root"],
			files: {
				"/projects/root/proj1/.dart_tool/package_config.json": { mtime: 2, content: "{}" },
				"/projects/root/proj1/pubspec.yaml": { mtime: 1, content: "dependencies:" },
				"/projects/root/proj2/.dart_tool/package_config.json": { mtime: 5, content: "{}" },
				"/projects/root/proj2/pubspec.yaml": { mtime: 4, content: "dependencies:" },
			},
		};

		expectStatus(workspace, [
			{ folder: "/projects/root/proj1", pubRequired: false, reason: "Up-to-date" },
			{ folder: "/projects/root/proj2", pubRequired: false, reason: "Up-to-date" },
		]);
	});

	it("multi-root workspace, no package configs", () => {
		workspace = {
			openFolders: ["/projects/proj1", "/projects/proj2"],
			files: {
				"/projects/proj1/pubspec.yaml": { mtime: 1, content: "dependencies:" },
				"/projects/proj2/pubspec.yaml": { mtime: 1, content: "dependencies:" },
			},
		};

		expectStatus(workspace, [
			{ folder: "/projects/proj1", pubRequired: "GET", reason: "The .dart_tool/package_config.json file is missing" },
			{ folder: "/projects/proj2", pubRequired: "GET", reason: "The .dart_tool/package_config.json file is missing" },
		]);
	});

	it("multi-root workspace, everything up-to-date", () => {
		workspace = {
			openFolders: ["/projects/proj1", "/projects/proj2"],
			files: {
				"/projects/proj1/.dart_tool/package_config.json": { mtime: 2, content: "{}" },
				"/projects/proj1/pubspec.yaml": { mtime: 1, content: "dependencies:" },
				"/projects/proj2/.dart_tool/package_config.json": { mtime: 5, content: "{}" },
				"/projects/proj2/pubspec.yaml": { mtime: 4, content: "dependencies:" },
			},
		};

		expectStatus(workspace, [
			{ folder: "/projects/proj1", pubRequired: false, reason: "Up-to-date" },
			{ folder: "/projects/proj2", pubRequired: false, reason: "Up-to-date" },
		]);
	});


	for (const openOnlyChildren of [false, true]) {
		const openFolders = openOnlyChildren
			? ["/projects/root/proj1", "/projects/root/proj2", "/projects/root/proj3"]
			: ["/projects/root"];
		const name = openOnlyChildren
			? "pub workspace (only children open)"
			: "pub workspace";

		it(`${name}, no package configs`, () => {
			workspace = {
				openFolders,
				files: {
					"/projects/root/pubspec.yaml": { mtime: 1, content: "workspace:\n- proj1\n- proj2" },
					"/projects/root/proj1/pubspec.yaml": { mtime: 1, content: "resolution: workspace\ndependencies:" },
					"/projects/root/proj2/pubspec.yaml": { mtime: 1, content: "resolution: workspace\ndependencies:" },
					// proj3 is not part of the workspace
					"/projects/root/proj3/pubspec.yaml": { mtime: 1, content: "dependencies:" },
				},
			};

			expectStatus(workspace, [
				{ folder: "/projects/root", pubRequired: "GET", reason: "The .dart_tool/package_config.json file is missing" },
				{ folder: "/projects/root/proj1", pubRequired: false, reason: "The project is part of a Pub workspace" },
				{ folder: "/projects/root/proj2", pubRequired: false, reason: "The project is part of a Pub workspace" },
				{ folder: "/projects/root/proj3", pubRequired: "GET", reason: "The .dart_tool/package_config.json file is missing" },
			]);
		});

		it(`${name}, root pubspec is new`, () => {
			workspace = {
				openFolders,
				files: {
					"/projects/root/.dart_tool/package_config.json": { mtime: 1, content: "{}" },
					"/projects/root/pubspec.yaml": { mtime: 10, content: "workspace:\n- proj1\n- proj2" },
					"/projects/root/proj1/pubspec.yaml": { mtime: 1, content: "resolution: workspace\ndependencies:" },
					"/projects/root/proj2/pubspec.yaml": { mtime: 1, content: "resolution: workspace\ndependencies:" },
					// proj3 is not part of the workspace
					"/projects/root/proj3/.dart_tool/package_config.json": { mtime: 2, content: "{}" },
					"/projects/root/proj3/pubspec.yaml": { mtime: 1, content: "dependencies:" },
				},
			};

			expectStatus(workspace, [
				{ folder: "/projects/root", pubRequired: "GET", triggeredByFile: "pubspec.yaml", reason: "The root/pubspec.yaml file was modified more recently than the root/.dart_tool/package_config.json file" },
				{ folder: "/projects/root/proj1", pubRequired: false, reason: "The project is part of a Pub workspace" },
				{ folder: "/projects/root/proj2", pubRequired: false, reason: "The project is part of a Pub workspace" },
				{ folder: "/projects/root/proj3", pubRequired: false, reason: "Up-to-date" },
			]);
		});

		it(`${name}, child project pubspec is new`, () => {
			workspace = {
				openFolders,
				files: {
					"/projects/root/.dart_tool/package_config.json": { mtime: 1, content: "{}" },
					"/projects/root/pubspec.yaml": { mtime: 1, content: "workspace:\n- proj1\n- proj2" },
					"/projects/root/proj1/pubspec.yaml": { mtime: 10, content: "resolution: workspace\ndependencies:" },
					"/projects/root/proj2/pubspec.yaml": { mtime: 1, content: "resolution: workspace\ndependencies:" },
					// proj3 is not part of the workspace
					"/projects/root/proj3/.dart_tool/package_config.json": { mtime: 2, content: "{}" },
					"/projects/root/proj3/pubspec.yaml": { mtime: 1, content: "dependencies:" },
				},
			};

			expectStatus(workspace, [
				{ folder: "/projects/root", pubRequired: "GET", triggeredByFile: "pubspec.yaml", reason: "The proj1/pubspec.yaml file was modified more recently than the root/.dart_tool/package_config.json file" },
				{ folder: "/projects/root/proj1", pubRequired: false, reason: "The project is part of a Pub workspace" },
				{ folder: "/projects/root/proj2", pubRequired: false, reason: "The project is part of a Pub workspace" },
				{ folder: "/projects/root/proj3", pubRequired: false, reason: "Up-to-date" },
			]);
		});

		it(`${name}, everything up-to-date`, () => {
			workspace = {
				openFolders,
				files: {
					"/projects/root/.dart_tool/package_config.json": { mtime: 10, content: "{}" },
					"/projects/root/pubspec.yaml": { mtime: 1, content: "workspace:\n- proj1\n- proj2" },
					"/projects/root/proj1/pubspec.yaml": { mtime: 1, content: "resolution: workspace\ndependencies:" },
					"/projects/root/proj2/pubspec.yaml": { mtime: 1, content: "resolution: workspace\ndependencies:" },
					// proj3 is not part of the workspace
					"/projects/root/proj3/.dart_tool/package_config.json": { mtime: 2, content: "{}" },
					"/projects/root/proj3/pubspec.yaml": { mtime: 1, content: "dependencies:" },
				},
			};

			expectStatus(workspace, [
				{ folder: "/projects/root", pubRequired: false, reason: "Up-to-date" },
				{ folder: "/projects/root/proj1", pubRequired: false, reason: "The project is part of a Pub workspace" },
				{ folder: "/projects/root/proj2", pubRequired: false, reason: "The project is part of a Pub workspace" },
				{ folder: "/projects/root/proj3", pubRequired: false, reason: "Up-to-date" },
			]);
		});
	}

	function runFlutterPubStatusTest(flutterSdk: string, flutterPkgRoot: string, flutterPkgUri: string) {
		const projectFolder = fixPath("/projects/flutter_proj");
		const packageConfigPath = path.join(projectFolder, ".dart_tool", "package_config.json");
		const files: FilesInfo = {
			[packageConfigPath]: {
				mtime: 2,
				content: JSON.stringify({
					configVersion: 2,
					generatorVersion: "1.2.3",
					packages: [
						{ name: "flutter", rootUri: url.pathToFileURL(flutterPkgRoot).toString(), packageUri: flutterPkgUri },
					],
				}),
			},
			[path.join(projectFolder, "pubspec.yaml")]: { mtime: 1, content: "dependencies:" },
		};
		let packageConfigReadCount = 0;

		const results = getPubWorkspaceStatus(
			{
				dartSdkIsFromFlutter: true,
				dartVersion: "1.2.3",
				flutter: flutterSdk,
				flutterVersion: "3.0.0",
				isPreReleaseSdk: false,
			},
			privateApi.logger,
			[vs.Uri.file(projectFolder)],
			false,
			(f) => !!files[f],
			(f) => {
				if (f === packageConfigPath)
					packageConfigReadCount++;
				if (files[f]?.content !== undefined)
					return files[f].content;
				throw new Error("No file/content");
			},
			(f) => {
				if (files[f] !== undefined)
					return new Date(files[f].mtime);
				throw new Error("No file");
			},
		);

		return { packageConfigReadCount, results };
	}

	it("reads package_config.json only once per Flutter project when up-to-date", () => {
		const flutterSdk = fixPath("/sdks/flutter");
		const { packageConfigReadCount, results } = runFlutterPubStatusTest(
			flutterSdk,
			path.join(flutterSdk, "packages", "flutter"),
			"lib/",
		);

		assert.equal(packageConfigReadCount, 1);
		assert.equal(results.length, 1);
		assert.equal(results[0].pubRequired, false);
		assert.equal(results[0].reason, "Up-to-date");
	});

	it("reads package_config.json only once per Flutter project when Flutter package path mismatches SDK", () => {
		const flutterSdk = fixPath("/sdks/flutter");
		const otherFlutterPkgRoot = path.join(fixPath("/sdks/other_flutter"), "packages", "flutter");
		const { packageConfigReadCount, results } = runFlutterPubStatusTest(
			flutterSdk,
			otherFlutterPkgRoot,
			"lib/",
		);

		assert.equal(packageConfigReadCount, 1);
		assert.equal(results.length, 1);
		assert.equal(results[0].pubRequired, "GET");
		assert.equal(
			results[0].reason,
			`The referenced Flutter package (${path.join(otherFlutterPkgRoot, "lib")}) does not match the current SDK in use (${flutterSdk})`,
		);
	});

	it("warns and keeps only the member status when no pub workspace root is found", () => {
		const warnSpy = sb.spy(privateApi.logger, "warn");
		workspace = {
			openFolders: ["/projects/orphan"],
			files: {
				"/projects/orphan/pubspec.yaml": { mtime: 1, content: "resolution: workspace\ndependencies:" },
			},
		};

		expectStatus(workspace, [
			{ folder: "/projects/orphan", pubRequired: false, reason: "The project is part of a Pub workspace" },
		]);

		assert.ok(
			warnSpy.calledWithMatch(
				`Failed to find a Pub workspace root for project at ${fixPath("/projects/orphan")}`,
			),
		);
	});

	it("resolves nested pub workspace members and avoids re-reading a known root pubspec", () => {
		const rootFolder = fixPath("/projects/root");
		const rootPubspec = path.join(rootFolder, "pubspec.yaml");
		const proj1Folder = fixPath("/projects/root/packages/proj1");
		const proj2Folder = fixPath("/projects/root/packages/proj2");
		const files: FilesInfo = {
			[rootPubspec]: { mtime: 1, content: "workspace:\n- packages/proj1\n- packages/proj2" },
			[path.join(rootFolder, ".dart_tool", "package_config.json")]: { mtime: 10, content: "{}" },
			[path.join(proj1Folder, "pubspec.yaml")]: { mtime: 1, content: "resolution: workspace\ndependencies:" },
			[path.join(proj2Folder, "pubspec.yaml")]: { mtime: 1, content: "resolution: workspace\ndependencies:" },
		};
		let rootPubspecReadCount = 0;

		const results = getPubWorkspaceStatus(
			{
				dartSdkIsFromFlutter: false,
				dartVersion: "1.2.3",
				isPreReleaseSdk: false,
			},
			privateApi.logger,
			[vs.Uri.file(proj1Folder), vs.Uri.file(proj2Folder)],
			false,
			(f) => !!files[f],
			(f) => {
				if (f === rootPubspec)
					rootPubspecReadCount++;
				if (files[f]?.content !== undefined)
					return files[f].content;
				throw new Error("No file/content");
			},
			(f) => {
				if (files[f] !== undefined)
					return new Date(files[f].mtime);
				throw new Error("No file");
			},
		);

		// Read once when discovering the root from proj1 and once when evaluating the root's status,
		// then short-circuit on knownRoots for proj2 without re-reading root/pubspec.yaml.
		assert.equal(rootPubspecReadCount, 2);
		assert.deepStrictEqual(
			results.map((r) => ({ folder: fsPath(r.folderUri), pubRequired: r.pubRequired, reason: r.reason })).sort((a, b) => a.folder.localeCompare(b.folder)),
			[
				{ folder: rootFolder, pubRequired: false, reason: "Up-to-date" },
				{ folder: proj1Folder, pubRequired: false, reason: "The project is part of a Pub workspace" },
				{ folder: proj2Folder, pubRequired: false, reason: "The project is part of a Pub workspace" },
			].sort((a, b) => a.folder.localeCompare(b.folder)),
		);
	});

	it("getPubWorkspaceFolderOrPackageFolderPath resolves nested members and falls back when no root exists", () => {
		const rootFolder = fixPath("/projects/root");
		const nestedMember = fixPath("/projects/root/packages/proj1");
		const nestedMemberPubspec = path.join(nestedMember, "pubspec.yaml");
		const orphanMember = fixPath("/projects/orphan");
		const orphanMemberPubspec = path.join(orphanMember, "pubspec.yaml");
		const files: Record<string, string> = {
			[path.join(rootFolder, "pubspec.yaml")]: "workspace:\n- packages/proj1",
			[nestedMemberPubspec]: "resolution: workspace\ndependencies:",
			[orphanMemberPubspec]: "resolution: workspace\ndependencies:",
		};
		const existsSync = (f: string) => f in files;
		const readFileSync = (f: string) => {
			if (f in files)
				return files[f];
			throw new Error("No file");
		};

		assert.equal(getPubWorkspaceFolderOrPackageFolderPath(nestedMember, existsSync, readFileSync), rootFolder);
		assert.equal(getPubWorkspaceFolderOrPackageFolderPath(nestedMemberPubspec, existsSync, readFileSync), rootFolder);
		assert.equal(getPubWorkspaceFolderOrPackageFolderPath(orphanMember, existsSync, readFileSync), orphanMember);
		assert.equal(getPubWorkspaceFolderOrPackageFolderPath(orphanMemberPubspec, existsSync, readFileSync), orphanMember);
	});

	function expectStatus(workspaceInfo: WorkspaceInfo, expectedStatuses: Array<{ folder: string, pubRequired: false | "GET" | "UPGRADE", triggeredByFile?: "pubspec.yaml" | "pubspec.lock", reason?: string }>) {
		workspaceInfo.openFolders = workspaceInfo.openFolders.map(fixPath);
		const fixedFiles: typeof workspaceInfo.files = {};
		for (const p of Object.keys(workspaceInfo.files))
			fixedFiles[fixPath(p)] = workspaceInfo.files[p];
		workspaceInfo.files = fixedFiles;
		expectedStatuses = expectedStatuses.map((s) => ({ ...s, folder: fixPath(s.folder) }));

		const files = workspaceInfo.files;
		const existsSync = (f: string) => !!files[f];
		const mtimeSync = (f: string) => { if (files[f] !== undefined) return new Date(files[f].mtime); else throw new Error("No file"); };
		const readFileSync = (f: string) => { if (files[f]?.content !== undefined) return files[f].content; else throw new Error("No file/content"); };

		// Project folders are anything from the openFolders and below that contain pubspecs
		// according to files.
		const foldersWithPubspecs = Object.keys(workspaceInfo.files).filter((p) => p.endsWith("pubspec.yaml")).map((p) => p.substring(0, p.length - 13));
		const projectFolders = foldersWithPubspecs.filter((p) => workspaceInfo.openFolders.find((wf) => isWithinPathOrEqual(p, wf)));

		const results = getPubWorkspaceStatus(
			{
				dartSdkIsFromFlutter: false,
				dartVersion: workspaceInfo.sdkVersion ?? "1.2.3",
				isPreReleaseSdk: false,
			},
			privateApi.logger,
			projectFolders.map((p) => vs.Uri.file(p)),
			false,
			existsSync,
			readFileSync,
			mtimeSync,
		).map((result) => {
			// Tests use folder paths instead of URIs
			const newResult = ({ ...result, folderUri: undefined, folder: fsPath(result.folderUri), workspace: undefined });
			delete newResult.folderUri;
			// And for convenience we don't check the root flag because the other data is based on it.
			delete newResult.workspace;
			return newResult;
		});

		results.sort((a, b) => a.folder.localeCompare(b.folder));
		expectedStatuses.sort((a, b) => a.folder.localeCompare(b.folder));
		assert.deepStrictEqual(results, expectedStatuses);
	}
});

describe("pub package commands", () => {
	before("activate", () => activate());

	const currentWorkspaceRoot = fsPath(vs.workspace.workspaceFolders![0].uri);
	let tempRoot: string;
	let workspaceRoot: string;
	let workspaceProject1: string;
	let workspaceProject2: string;
	let standalone1: string;
	let standalone2: string;

	beforeEach("Set up workspace project", () => {
		tempRoot = path.join(currentWorkspaceRoot, "temp", `pub_get_all_test_${Date.now()}`);
		defer("clean up temp test projects", () => tryDelete(tempRoot));

		workspaceRoot = path.join(tempRoot, "workspace_root");
		workspaceProject1 = path.join(workspaceRoot, "proj1");
		workspaceProject2 = path.join(workspaceRoot, "proj2");
		standalone1 = path.join(tempRoot, "standalone1");
		standalone2 = path.join(tempRoot, "standalone2");

		const write = (filePath: string, content: string) => {
			fs.mkdirSync(path.dirname(filePath), { recursive: true });
			fs.writeFileSync(filePath, content);
		};

		write(path.join(workspaceRoot, "pubspec.yaml"), "workspace:\n- proj1\n- proj2");
		write(path.join(workspaceProject1, "pubspec.yaml"), "resolution: workspace\ndependencies:");
		write(path.join(workspaceProject2, "pubspec.yaml"), "resolution: workspace\ndependencies:");
		write(path.join(standalone1, "pubspec.yaml"), "dependencies:");
		write(path.join(standalone2, "pubspec.yaml"), "dependencies:");

		// Clear caches in case another test recently cached the package results.
		privateApi.clearCaches();
	});

	const packageCommandTestConfigs = [
		{
			commandName: "dart.getPackages",
			methodName: "getPackagesForUri",
		},
		{
			commandName: "dart.upgradePackages",
			methodName: "upgradePackagesForUri",
		},
	] as const;

	for (const { commandName, methodName } of packageCommandTestConfigs) {
		/**
		 * Verifies that when executing the command `commandName` with `inputPaths`, that the packageCommands
		 * method `methodName` is executed exactly once for each of `expectedPaths`.
		 */
		async function verifyCommandInvocationPaths(
			inputPaths: string | vs.Uri | vs.Uri[],
			expectedPaths: string[],
			commandToExecute: string = commandName,
		) {
			const packageCommandForUri = sb.stub(privateApi.packageCommands, methodName).callThrough();
			const packageCommandForUriCall = packageCommandForUri.withArgs(sinon.match.any).resolves();

			await vs.commands.executeCommand(commandToExecute, inputPaths);

			assert.ok(packageCommandForUriCall.called);
			const actualPaths = packageCommandForUriCall.getCalls()
				.map((call) => fsPath(call.args[0]))
				// Filter out entries outside of our test project, because "Get for all" will also trigger the
				// main workspace.
				.filter((p) => p.startsWith(tempRoot));
			assert.deepStrictEqual(actualPaths.sort(), expectedPaths.sort());
		}

		describe(commandName, () => {
			it(`works with a single project folder path`, async () => {
				await verifyCommandInvocationPaths(
					standalone1,
					[standalone1],
				);
			});

			it(`works with a single project pubspec file path`, async () => {
				await verifyCommandInvocationPaths(
					path.join(standalone1, "pubspec.yaml"),
					[standalone1],
				);
			});

			it(`works with a single project folder uri`, async () => {
				await verifyCommandInvocationPaths(
					vs.Uri.file(standalone1),
					[standalone1],
				);
			});

			it(`works with a single project pubspec file uri`, async () => {
				await verifyCommandInvocationPaths(
					vs.Uri.file(path.join(standalone1, "pubspec.yaml")),
					[standalone1],
				);
			});

			it(`works with an array`, async () => {
				const uris = [
					vs.Uri.file(path.join(standalone1, "pubspec.yaml")),
					vs.Uri.file(path.join(standalone2)),
					vs.Uri.file(path.join(workspaceProject1)),
				];
				await verifyCommandInvocationPaths(
					uris,
					[standalone1, standalone2, workspaceRoot],
				);
			});

			if (commandName === "dart.getPackages") {
				it(`"...for All Projects" runs pub once per workspace root and once per standalone package`, async () => {
					await verifyCommandInvocationPaths(
						[],
						[standalone1, standalone2, workspaceRoot],
						"dart.getPackages.all"
					);
				});
			}
		});
	}

	describe("package picker", () => {
		beforeEach("activate without an open file", () => activateWithoutAnalysis(null));

		function createTempProject(root: string, relativePath: string, isFlutter: boolean): { projectFolder: string; mainFile: string } {
			const projectFolder = path.join(root, relativePath);
			const mainFile = path.join(projectFolder, "lib", "main.dart");
			fs.mkdirSync(path.dirname(mainFile), { recursive: true });
			fs.writeFileSync(
				path.join(projectFolder, "pubspec.yaml"),
				isFlutter
					? "name: flutter_pkg\ndependencies:\n  flutter:\n    sdk: flutter\n"
					: "name: dart_pkg\n",
			);
			fs.writeFileSync(mainFile, "void main() {}\n");
			return { projectFolder, mainFile };
		}

		function stubTempWorkspace(folders: string[], activeFile?: string): { getWorkspaceFolder: sinon.SinonStub; setActiveFile: (file?: string) => void } {
			const workspaceFolders = folders.map((p, index) => ({ index, name: path.basename(p), uri: vs.Uri.file(p) }));
			sb.stub(vs.workspace, "workspaceFolders").value(workspaceFolders);
			const getWorkspaceFolder = sb.stub(vs.workspace, "getWorkspaceFolder").callsFake((uri: vs.Uri) => {
				const targetPath = fsPath(uri);
				return workspaceFolders.find((wf) => isWithinPathOrEqual(targetPath, fsPath(wf.uri)));
			});
			let currentEditor = activeFile
				? ({ document: { uri: vs.Uri.file(activeFile) } } as unknown as vs.TextEditor)
				: undefined;
			sb.stub(vs.window, "activeTextEditor").get(() => currentEditor);
			sb.stub(vs.window, "visibleTextEditors").get(() => (currentEditor ? [currentEditor] : []));
			privateApi.clearCaches();
			defer("clear caches", () => privateApi.clearCaches());
			return {
				getWorkspaceFolder,
				setActiveFile: (file?: string) => {
					currentEditor = file
						? ({ document: { uri: vs.Uri.file(file) } } as unknown as vs.TextEditor)
						: undefined;
				},
			};
		}

		it("collapses pub workspace projects into a single picker entry with a package count", () => {
			const openFolders = ["/projects/root/proj1", "/projects/root/proj2", "/projects/standalone"].map(fixPath);
			const files: FilesInfo = {};

			files[fixPath("/projects/root/pubspec.yaml")] = { mtime: 1, content: "workspace:\n- proj1\n- proj2" };
			files[fixPath("/projects/root/proj1/pubspec.yaml")] = { mtime: 1, content: "resolution: workspace\ndependencies:" };
			files[fixPath("/projects/root/proj2/pubspec.yaml")] = { mtime: 1, content: "resolution: workspace\ndependencies:" };
			files[fixPath("/projects/standalone/pubspec.yaml")] = { mtime: 1, content: "dependencies:" };

			const results = getPubWorkspaceOrPackageFolderInfo(
				openFolders,
				(filePath) => !!files[filePath],
				(filePath) => {
					const file = files[filePath];
					if (!file)
						throw new Error("No file/content");
					return file.content;
				},
			);

			assert.deepStrictEqual(results, [
				{ path: fixPath("/projects/root"), workspacePackageCount: 2 },
				{ path: fixPath("/projects/standalone") },
			]);
		});

		it("shows each pub workspace only once with a package count suffix", async () => {
			sb.stub(vs.workspace, "workspaceFolders").value([workspaceProject1, workspaceProject2, standalone1].map((p, index) => ({ index, name: path.basename(p), uri: vs.Uri.file(p) })));
			const showQuickPick = sb.stub(vs.window, "showQuickPick").resolves({ path: workspaceRoot });

			const folder = await privateApi.getFolderToRunCommandIn(privateApi.logger, "Select which folder to get packages for", { onlyShowWorkspaceRoots: true });

			assert.ok(showQuickPick.calledOnce);
			const workspaceFolder = vs.workspace.getWorkspaceFolder(vs.Uri.file(workspaceRoot));
			assert.ok(workspaceFolder);
			const workspacePathParent = path.dirname(fsPath(workspaceFolder.uri));
			const items = showQuickPick.firstCall.args[0] as Array<vs.QuickPickItem & { path: string }>;
			assert.deepStrictEqual(items.map((item) => ({ label: item.label, detail: item.detail, path: item.path })), [
				{ label: path.relative(workspacePathParent, standalone1), detail: undefined, path: standalone1 },
				{ label: path.relative(workspacePathParent, workspaceRoot), detail: "Pub Workspace, 2 packages", path: workspaceRoot },
			]);
			assert.equal(folder, workspaceRoot);
		});

		it("includes a pub workspace root that is outside opened workspace folders", async () => {
			sb.stub(vs.workspace, "workspaceFolders").value([workspaceProject1, workspaceProject2, standalone1].map((p, index) => ({ index, name: path.basename(p), uri: vs.Uri.file(p) })));
			const getWorkspaceFolder = sb.stub(vs.workspace, "getWorkspaceFolder").callsFake((uri: vs.Uri) => {
				const folderPath = fsPath(uri);
				if (folderPath === workspaceRoot)
					return undefined;
				if (folderPath === standalone1)
					return { index: 0, name: path.basename(standalone1), uri: vs.Uri.file(standalone1) };
				return undefined;
			});
			const showQuickPick = sb.stub(vs.window, "showQuickPick").resolves({ path: workspaceRoot });

			const folder = await privateApi.getFolderToRunCommandIn(privateApi.logger, "Select which folder to get packages for", { onlyShowWorkspaceRoots: true });

			assert.ok(getWorkspaceFolder.called);
			assert.ok(showQuickPick.calledOnce);
			const items = showQuickPick.firstCall.args[0] as Array<vs.QuickPickItem & { path: string }>;
			assert.deepStrictEqual(items.map((item) => ({ label: item.label, detail: item.detail, path: item.path })), [
				{ label: path.basename(standalone1), detail: undefined, path: standalone1 },
				{ label: path.basename(workspaceRoot), detail: "Pub Workspace, 2 packages", path: workspaceRoot },
			]);
			assert.equal(folder, workspaceRoot);
		});

		it("does not prompt if all discovered projects collapse to a single pub workspace", async () => {
			sb.stub(vs.workspace, "workspaceFolders").value([workspaceProject1, workspaceProject2].map((p, index) => ({ index, name: path.basename(p), uri: vs.Uri.file(p) })));
			const showQuickPick = sb.stub(vs.window, "showQuickPick");

			const folder = await privateApi.getFolderToRunCommandIn(privateApi.logger, "Select which folder to get packages for", { onlyShowWorkspaceRoots: true });

			assert.equal(showQuickPick.called, false);
			assert.equal(folder, workspaceRoot);
		});

		it("shows singular package count detail for a single-package pub workspace", async () => {
			const root = fsPath(vs.Uri.file(getRandomTempFolder()));
			const wsRoot = path.join(root, "ws_root");
			const wsMember = path.join(wsRoot, "member");
			fs.mkdirSync(wsMember, { recursive: true });
			fs.writeFileSync(path.join(wsRoot, "pubspec.yaml"), "name: ws_root\nworkspace:\n- member\n");
			fs.writeFileSync(path.join(wsMember, "pubspec.yaml"), "name: member\nresolution: workspace\ndependencies:\n");
			const standalone = createTempProject(root, "standalone", false);
			stubTempWorkspace([wsMember, standalone.projectFolder]);
			const showQuickPick = sb.stub(vs.window, "showQuickPick").resolves({ path: wsRoot });

			const folder = await privateApi.getFolderToRunCommandIn(privateApi.logger, "Select which folder to get packages for", { onlyShowWorkspaceRoots: true });

			assert.ok(showQuickPick.calledOnce);
			const items = showQuickPick.firstCall.args[0] as Array<vs.QuickPickItem & { path: string }>;
			assert.deepStrictEqual(items.map((item) => ({ detail: item.detail, path: item.path })), [
				{ detail: undefined, path: standalone.projectFolder },
				{ detail: "Pub Workspace, 1 package", path: wsRoot },
			]);
			assert.equal(folder, wsRoot);
		});

		it("warns and returns undefined when no project roots are found", async () => {
			const emptyRoot = fsPath(vs.Uri.file(getRandomTempFolder()));
			stubTempWorkspace([emptyRoot]);
			const showWarningMessage = sb.stub(vs.window, "showWarningMessage").resolves(undefined);
			const showQuickPick = sb.stub(vs.window, "showQuickPick");

			const folder = await privateApi.getFolderToRunCommandIn(privateApi.logger, "Select project");

			assert.equal(folder, undefined);
			assert.equal(showQuickPick.called, false);
			assert.ok(showWarningMessage.calledOnceWithExactly("No Dart/Flutter project roots were found. Do you have a pubspec.yaml file?"));
		});

		it("returns undefined when the user cancels the picker", async () => {
			const root = fsPath(vs.Uri.file(getRandomTempFolder()));
			const proj1 = createTempProject(root, "proj1", false);
			const proj2 = createTempProject(root, "proj2", false);
			stubTempWorkspace([proj1.projectFolder, proj2.projectFolder]);
			const showQuickPick = sb.stub(vs.window, "showQuickPick").resolves(undefined);

			const folder = await privateApi.getFolderToRunCommandIn(privateApi.logger, "Select project");

			assert.ok(showQuickPick.calledOnce);
			assert.equal(folder, undefined);
		});

		describe("flutterOnly", () => {
			it("warns and returns undefined when only non-Flutter Dart projects exist", async () => {
				const root = fsPath(vs.Uri.file(getRandomTempFolder()));
				const dartPkg = createTempProject(root, "dart_pkg", false);
				stubTempWorkspace([dartPkg.projectFolder], dartPkg.mainFile);
				const showWarningMessage = sb.stub(vs.window, "showWarningMessage").resolves(undefined);
				const showQuickPick = sb.stub(vs.window, "showQuickPick");

				const folder = await privateApi.getFolderToRunCommandIn(privateApi.logger, "Select Flutter project", { flutterOnly: true });

				assert.equal(folder, undefined);
				assert.equal(showQuickPick.called, false);
				assert.ok(showWarningMessage.calledOnceWithExactly("No Flutter project roots were found. Do you have a pubspec.yaml file?"));
			});

			it("ignores active editor in a non-Flutter Dart package and auto-selects single Flutter project", async () => {
				const root = fsPath(vs.Uri.file(getRandomTempFolder()));
				const dartPkg = createTempProject(root, "dart_pkg", false);
				const flutterApp = createTempProject(root, "flutter_app", true);
				stubTempWorkspace([dartPkg.projectFolder, flutterApp.projectFolder], dartPkg.mainFile);
				const showQuickPick = sb.stub(vs.window, "showQuickPick");

				const folder = await privateApi.getFolderToRunCommandIn(privateApi.logger, "Select Flutter project", { flutterOnly: true });

				assert.equal(showQuickPick.called, false);
				assert.equal(folder, flutterApp.projectFolder);
			});

			it("ignores non-Flutter selection URI and falls back to single Flutter project", async () => {
				const root = fsPath(vs.Uri.file(getRandomTempFolder()));
				const dartPkg = createTempProject(root, "dart_pkg", false);
				const flutterApp = createTempProject(root, "flutter_app", true);
				stubTempWorkspace([dartPkg.projectFolder, flutterApp.projectFolder]);
				const showQuickPick = sb.stub(vs.window, "showQuickPick");

				const folder = await privateApi.getFolderToRunCommandIn(privateApi.logger, "Select Flutter project", {
					flutterOnly: true,
					selection: vs.Uri.file(dartPkg.mainFile),
				});

				assert.equal(showQuickPick.called, false);
				assert.equal(folder, flutterApp.projectFolder);
			});

			it("returns active editor's Flutter project directly when multiple Flutter projects exist", async () => {
				const root = fsPath(vs.Uri.file(getRandomTempFolder()));
				const flutterApp1 = createTempProject(root, "flutter_app_1", true);
				const flutterApp2 = createTempProject(root, "flutter_app_2", true);
				stubTempWorkspace([flutterApp1.projectFolder, flutterApp2.projectFolder], flutterApp2.mainFile);
				const showQuickPick = sb.stub(vs.window, "showQuickPick");

				const folder = await privateApi.getFolderToRunCommandIn(privateApi.logger, "Select Flutter project", { flutterOnly: true });

				assert.equal(showQuickPick.called, false);
				assert.equal(folder, flutterApp2.projectFolder);
			});

			it("prompts with only Flutter projects when multiple exist and active editor is in a Dart package or absent", async () => {
				const root = fsPath(vs.Uri.file(getRandomTempFolder()));
				const dartPkg = createTempProject(root, "dart_pkg", false);
				const flutterApp1 = createTempProject(root, "flutter_app_1", true);
				const flutterApp2 = createTempProject(root, "flutter_app_2", true);

				// Active editor in Dart package should still filter out the Dart package from picker items.
				const workspace = stubTempWorkspace([dartPkg.projectFolder, flutterApp1.projectFolder, flutterApp2.projectFolder], dartPkg.mainFile);
				const showQuickPick = sb.stub(vs.window, "showQuickPick").resolves({ path: flutterApp1.projectFolder });

				let folder = await privateApi.getFolderToRunCommandIn(privateApi.logger, "Select Flutter project", { flutterOnly: true });

				assert.ok(showQuickPick.calledOnce);
				let items = showQuickPick.firstCall.args[0] as Array<vs.QuickPickItem & { path: string }>;
				assert.deepStrictEqual(items.map((item) => item.path), [flutterApp1.projectFolder, flutterApp2.projectFolder]);
				assert.equal(folder, flutterApp1.projectFolder);

				// No active editor should also prompt with only the Flutter projects.
				showQuickPick.resetHistory();
				showQuickPick.resolves({ path: flutterApp2.projectFolder });
				workspace.setActiveFile(undefined);

				folder = await privateApi.getFolderToRunCommandIn(privateApi.logger, "Select Flutter project", { flutterOnly: true });

				assert.ok(showQuickPick.calledOnce);
				items = showQuickPick.firstCall.args[0] as Array<vs.QuickPickItem & { path: string }>;
				assert.deepStrictEqual(items.map((item) => item.path), [flutterApp1.projectFolder, flutterApp2.projectFolder]);
				assert.equal(folder, flutterApp2.projectFolder);
			});
		});

		describe("getProjectSelection", () => {
			it("warns and returns undefined when no project roots are found", async () => {
				const emptyRoot = fsPath(vs.Uri.file(getRandomTempFolder()));
				stubTempWorkspace([emptyRoot]);
				const showWarningMessage = sb.stub(vs.window, "showWarningMessage").resolves(undefined);
				const showQuickPick = sb.stub(vs.window, "showQuickPick");

				const folders = await privateApi.getProjectSelection(privateApi.logger, "Select projects");

				assert.equal(folders, undefined);
				assert.equal(showQuickPick.called, false);
				assert.ok(showWarningMessage.calledOnceWithExactly("No project roots were found. Does your project have a pubspec.yaml file?"));
			});

			it("returns the single project root without prompting", async () => {
				const root = fsPath(vs.Uri.file(getRandomTempFolder()));
				const proj = createTempProject(root, "proj", false);
				stubTempWorkspace([proj.projectFolder]);
				const showQuickPick = sb.stub(vs.window, "showQuickPick");

				const folders = await privateApi.getProjectSelection(privateApi.logger, "Select projects");

				assert.equal(showQuickPick.called, false);
				assert.deepStrictEqual(folders, [proj.projectFolder]);
			});

			it("prompts with canPickMany and pre-picks the active editor's project", async () => {
				const root = fsPath(vs.Uri.file(getRandomTempFolder()));
				const proj1 = createTempProject(root, "proj1", false);
				const proj2 = createTempProject(root, "proj2", false);
				stubTempWorkspace([proj1.projectFolder, proj2.projectFolder], proj2.mainFile);
				const showQuickPick = sb.stub(vs.window, "showQuickPick").resolves([
					{ path: proj1.projectFolder },
					{ path: proj2.projectFolder },
				]);

				const folders = await privateApi.getProjectSelection(privateApi.logger, "Select projects");

				assert.ok(showQuickPick.calledOnce);
				const items = showQuickPick.firstCall.args[0] as Array<vs.QuickPickItem & { path: string }>;
				const options = showQuickPick.firstCall.args[1] as vs.QuickPickOptions;
				assert.equal(options.canPickMany, true);
				assert.equal(options.placeHolder, "Select projects");
				assert.deepStrictEqual(items, [
					{
						description: homeRelativePath(root),
						label: "proj1",
						path: proj1.projectFolder,
						picked: false,
					},
					{
						description: homeRelativePath(root),
						label: "proj2",
						path: proj2.projectFolder,
						picked: true,
					},
				]);
				assert.deepStrictEqual(folders, [proj1.projectFolder, proj2.projectFolder]);
			});

			it("leaves items unpicked when there is no active editor and returns undefined when cancelled", async () => {
				const root = fsPath(vs.Uri.file(getRandomTempFolder()));
				const proj1 = createTempProject(root, "proj1", false);
				const proj2 = createTempProject(root, "proj2", false);
				stubTempWorkspace([proj1.projectFolder, proj2.projectFolder]);
				const showQuickPick = sb.stub(vs.window, "showQuickPick").resolves(undefined);

				const folders = await privateApi.getProjectSelection(privateApi.logger, "Select projects");

				assert.ok(showQuickPick.calledOnce);
				const items = showQuickPick.firstCall.args[0] as Array<vs.QuickPickItem & { path: string }>;
				assert.deepStrictEqual(items.map((item) => ({ path: item.path, picked: item.picked })), [
					{ path: proj1.projectFolder, picked: undefined },
					{ path: proj2.projectFolder, picked: undefined },
				]);
				assert.equal(folders, undefined);
			});

			it("skips discovered project folders without a workspace folder", async () => {
				const root = fsPath(vs.Uri.file(getRandomTempFolder()));
				const proj1 = createTempProject(root, "proj1", false);
				const proj2 = createTempProject(root, "proj2", false);
				const workspace = stubTempWorkspace([proj1.projectFolder, proj2.projectFolder]);
				workspace.getWorkspaceFolder.callsFake((uri: vs.Uri) => {
					const targetPath = fsPath(uri);
					if (isWithinPathOrEqual(targetPath, proj2.projectFolder))
						return undefined;
					return { index: 0, name: path.basename(proj1.projectFolder), uri: vs.Uri.file(proj1.projectFolder) };
				});
				const showQuickPick = sb.stub(vs.window, "showQuickPick").resolves([{ path: proj1.projectFolder }]);

				const folders = await privateApi.getProjectSelection(privateApi.logger, "Select projects");

				assert.ok(showQuickPick.calledOnce);
				const items = showQuickPick.firstCall.args[0] as Array<vs.QuickPickItem & { path: string }>;
				assert.deepStrictEqual(items.map((item) => item.path), [proj1.projectFolder]);
				assert.deepStrictEqual(folders, [proj1.projectFolder]);
			});
		});
	});

	describe("pub prompts", () => {
		let showInformationMessage: sinon.SinonStub;

		beforeEach("set up showInformationMessage stub", () => {
			showInformationMessage = sb.stub(vs.window, "showInformationMessage").resolves(undefined);
		});

		function makeStatus(folderUri: vs.Uri, pubRequired: "GET" | "UPGRADE", triggeredByFile?: "pubspec.yaml" | "pubspec.lock"): PubPackageStatus {
			return { folderUri, pubRequired, triggeredByFile, workspace: "NONE" };
		}

		it("shows general message for single project when reason is not a specific file modification", async () => {
			await promptToRunPubGet([makeStatus(helloWorldFolder, "GET")]);
			assert.equal(showInformationMessage.calledOnce, true);
			assert.equal(
				showInformationMessage.firstCall.args[0],
				"Some packages are missing or out of sync for package:hello_world, would you like to fetch them now?",
			);
		});

		it("shows general message for two projects", async () => {
			await promptToRunPubGet([
				makeStatus(helloWorldFolder, "GET"),
				makeStatus(helloWorldExampleSubFolder, "GET"),
			]);
			assert.equal(showInformationMessage.calledOnce, true);
			assert.equal(
				showInformationMessage.firstCall.args[0],
				"Some packages are missing or out of sync for package:hello_world (+ 1 other), would you like to fetch them now?",
			);
		});

		it("shows general message for three projects", async () => {
			await promptToRunPubGet([
				makeStatus(helloWorldFolder, "GET"),
				makeStatus(helloWorldExampleSubFolder, "GET"),
				makeStatus(vs.Uri.file(standalone1), "GET"),
			]);
			assert.equal(showInformationMessage.calledOnce, true);
			assert.equal(
				showInformationMessage.firstCall.args[0],
				"Some packages are missing or out of sync for package:hello_world (+ 2 others), would you like to fetch them now?",
			);
		});

		it("shows pubspec.yaml message when all projects were triggered by pubspec.yaml", async () => {
			await promptToRunPubGet([
				makeStatus(helloWorldFolder, "GET", "pubspec.yaml"),
				makeStatus(helloWorldExampleSubFolder, "GET", "pubspec.yaml"),
			]);
			assert.equal(showInformationMessage.calledOnce, true);
			assert.equal(
				showInformationMessage.firstCall.args[0],
				"pubspec.yaml was modified recently in package:hello_world (+ 1 other), would you like to fetch updated packages?",
			);
		});

		it("shows pubspec.lock message when all projects were triggered by pubspec.lock", async () => {
			await promptToRunPubGet([
				makeStatus(helloWorldFolder, "GET", "pubspec.lock"),
			]);
			assert.equal(showInformationMessage.calledOnce, true);
			assert.equal(
				showInformationMessage.firstCall.args[0],
				"pubspec.lock was modified recently in package:hello_world, would you like to fetch updated packages?",
			);
		});

		it("shows general message when projects have mixed triggers", async () => {
			await promptToRunPubGet([
				makeStatus(helloWorldFolder, "GET", "pubspec.yaml"),
				makeStatus(helloWorldExampleSubFolder, "GET", "pubspec.lock"),
			]);
			assert.equal(showInformationMessage.calledOnce, true);
			assert.equal(
				showInformationMessage.firstCall.args[0],
				"Some packages are missing or out of sync for package:hello_world (+ 1 other), would you like to fetch them now?",
			);
		});

		it("shows SDK upgrade message with project summary", async () => {
			await promptToRunPubUpgrade([
				makeStatus(helloWorldFolder, "UPGRADE"),
				makeStatus(helloWorldExampleSubFolder, "UPGRADE"),
				makeStatus(vs.Uri.file(standalone1), "UPGRADE"),
			]);
			assert.equal(showInformationMessage.calledOnce, true);
			assert.equal(
				showInformationMessage.firstCall.args[0],
				"Your SDK has been updated since you last fetched packages for package:hello_world (+ 2 others), would you like to fetch updated packages?",
			);
		});

		it("prioritizes an UPGRADE project in the SDK upgrade message when preceded by GET projects", async () => {
			await promptToRunPubUpgrade([
				makeStatus(helloWorldFolder, "GET"),
				makeStatus(helloWorldExampleSubFolder, "UPGRADE"),
				makeStatus(vs.Uri.file(standalone1), "GET"),
			]);
			assert.equal(showInformationMessage.calledOnce, true);
			assert.equal(
				showInformationMessage.firstCall.args[0],
				"Your SDK has been updated since you last fetched packages for package:hello_world_example (example) (+ 2 others), would you like to fetch updated packages?",
			);
		});
	});
});

describe("single-project pub commands", () => {
	before("activate", () => activate());

	for (const commandName of ["dart.getPackages", "dart.upgradePackages"] as const) {
		describe(commandName, () => {
			it("spawns the expected pub command for a Dart project", async () => {
				const spawn = ChildProcessSpawnStub.dartPub();
				await vs.commands.executeCommand(commandName, helloWorldPubspec);
				spawn.assertDartCalls([{ cwd: fsPath(helloWorldFolder), args: commandName === "dart.getPackages" ? ["pub", "get", "--no-example"] : ["pub", "upgrade"] }]);
			});

			if (commandName === "dart.getPackages") {
				it("passes --offline when dart.offline is enabled", async () => {
					await setConfigForTest("dart", "offline", true);
					const spawn = ChildProcessSpawnStub.dartPub();
					await vs.commands.executeCommand(commandName, helloWorldPubspec);
					spawn.assertDartCalls([{ cwd: fsPath(helloWorldFolder), args: ["pub", "get", "--offline", "--no-example"] }]);
				});
			}

			it("skips template folders containing __ or {", async () => {
				const tempRoot = getRandomTempFolder();
				const uris = ["__brick__", "{project}"].map((name) => {
					const dir = path.join(tempRoot, name);
					fs.mkdirSync(dir, { recursive: true });
					fs.writeFileSync(path.join(dir, "pubspec.yaml"), "name: template_pkg\ndependencies:\n");
					return vs.Uri.file(dir);
				});
				const dartSpawn = ChildProcessSpawnStub.dartPub();
				const flutterSpawn = ChildProcessSpawnStub.flutterPub();
				for (const uri of uris)
					await vs.commands.executeCommand(commandName, uri);
				dartSpawn.assertCalls([]);
				flutterSpawn.assertCalls([]);
			});

			it("runs for the folder selected from the picker when no URI is provided", async () => {
				await closeAllOpenFiles();
				const showQuickPick = sb.stub(vs.window, "showQuickPick").resolves({ path: fsPath(helloWorldFolder) });
				const spawn = ChildProcessSpawnStub.dartPub();
				await vs.commands.executeCommand(commandName);
				assert.ok(showQuickPick.calledOnce);
				spawn.assertDartCalls([{ cwd: fsPath(helloWorldFolder), args: commandName === "dart.getPackages" ? ["pub", "get", "--no-example"] : ["pub", "upgrade"] }]);
			});

			it("does nothing when pub is disabled", async () => {
				await setConfigForTest("dart", "enablePub", false);
				const dartSpawn = ChildProcessSpawnStub.dartPub();
				const flutterSpawn = ChildProcessSpawnStub.flutterPub();
				await vs.commands.executeCommand(commandName, helloWorldPubspec);
				dartSpawn.assertCalls([]);
				flutterSpawn.assertCalls([]);
			});

			it("does nothing when folder selection is cancelled", async () => {
				await closeAllOpenFiles();
				const showQuickPick = sb.stub(vs.window, "showQuickPick").resolves();
				const dartSpawn = ChildProcessSpawnStub.dartPub();
				const flutterSpawn = ChildProcessSpawnStub.flutterPub();
				await vs.commands.executeCommand(commandName);
				assert.ok(showQuickPick.calledOnce);
				dartSpawn.assertCalls([]);
				flutterSpawn.assertCalls([]);
			});
		});
	}

	describe("dart.getPackages.all", () => {
		it("does nothing when pub is disabled", async () => {
			await setConfigForTest("dart", "enablePub", false);
			const executeCommand = sb.spy(vs.commands, "executeCommand");
			const dartSpawn = ChildProcessSpawnStub.dartPub();
			const flutterSpawn = ChildProcessSpawnStub.flutterPub();
			await vs.commands.executeCommand("dart.getPackages.all");
			assert.ok(executeCommand.neverCalledWith("dart.getPackages"));
			dartSpawn.assertCalls([]);
			flutterSpawn.assertCalls([]);
		});
	});

	describe("dart.upgradePackages.majorVersions", () => {
		beforeEach("reset the warning state", () => {
			privateApi.context.globalState.hasWarnedAboutPubUpgradeMajorVersionsPubpecMutation = false;
			defer("Reset the warning state", () => privateApi.context.globalState.hasWarnedAboutPubUpgradeMajorVersionsPubpecMutation = false);
		});

		it("does nothing when pub is disabled", async () => {
			await setConfigForTest("dart", "enablePub", false);
			const dartSpawn = ChildProcessSpawnStub.dartPub();
			const flutterSpawn = ChildProcessSpawnStub.flutterPub();
			await vs.commands.executeCommand("dart.upgradePackages.majorVersions", helloWorldFolder);
			dartSpawn.assertCalls([]);
			flutterSpawn.assertCalls([]);
		});

		it("does nothing when the warning is dismissed", async () => {
			const warningStub = sb.stub(vs.window, "showWarningMessage").resolves();
			const dartSpawn = ChildProcessSpawnStub.dartPub();
			const flutterSpawn = ChildProcessSpawnStub.flutterPub();
			await vs.commands.executeCommand("dart.upgradePackages.majorVersions", helloWorldFolder);
			assert.ok(warningStub.calledOnce);
			assert.ok(!privateApi.context.globalState.hasWarnedAboutPubUpgradeMajorVersionsPubpecMutation);
			dartSpawn.assertCalls([]);
			flutterSpawn.assertCalls([]);
		});

		it("runs dart pub upgrade --major-versions for a Dart project", async () => {
			sb.stub(vs.window, "showWarningMessage").resolves(iUnderstandAction);
			const spawn = ChildProcessSpawnStub.dartPub();
			await vs.commands.executeCommand("dart.upgradePackages.majorVersions", helloWorldFolder);
			spawn.assertDartCalls([{ cwd: fsPath(helloWorldFolder), args: ["pub", "upgrade", "--major-versions"] }]);
		});

		it("does not warn again after the warning has been accepted", async () => {
			const warningStub = sb.stub(vs.window, "showWarningMessage").resolves(iUnderstandAction);
			const spawn = ChildProcessSpawnStub.dartPub();
			await vs.commands.executeCommand("dart.upgradePackages.majorVersions", helloWorldFolder);
			await vs.commands.executeCommand("dart.upgradePackages.majorVersions", helloWorldFolder);
			assert.equal(warningStub.callCount, 1);
			spawn.assertDartCalls([
				{ cwd: fsPath(helloWorldFolder), args: ["pub", "upgrade", "--major-versions"] },
				{ cwd: fsPath(helloWorldFolder), args: ["pub", "upgrade", "--major-versions"] },
			]);
		});

		it("does nothing when folder selection is cancelled", async () => {
			await closeAllOpenFiles();
			privateApi.context.globalState.hasWarnedAboutPubUpgradeMajorVersionsPubpecMutation = true;
			const showQuickPick = sb.stub(vs.window, "showQuickPick").resolves();
			const dartSpawn = ChildProcessSpawnStub.dartPub();
			const flutterSpawn = ChildProcessSpawnStub.flutterPub();
			await vs.commands.executeCommand("dart.upgradePackages.majorVersions");
			assert.ok(showQuickPick.calledOnce);
			dartSpawn.assertCalls([]);
			flutterSpawn.assertCalls([]);
		});

		it("runs for the folder selected from the picker when no URI is provided", async () => {
			await closeAllOpenFiles();
			privateApi.context.globalState.hasWarnedAboutPubUpgradeMajorVersionsPubpecMutation = true;
			const showQuickPick = sb.stub(vs.window, "showQuickPick").resolves({ path: fsPath(helloWorldFolder) });
			const spawn = ChildProcessSpawnStub.dartPub();
			await vs.commands.executeCommand("dart.upgradePackages.majorVersions");
			assert.ok(showQuickPick.calledOnce);
			spawn.assertDartCalls([{ cwd: fsPath(helloWorldFolder), args: ["pub", "upgrade", "--major-versions"] }]);
		});
	});
});

describe("requiresTouchAfterPubGet", () => {
	before("activate", () => activate());

	it("returns expected values across Dart SDK version bounds", () => {
		const cases: Array<[string, boolean]> = [
			["3.6.9", false],
			["3.7.0", true],
			["3.13.2", true],
			["3.14.0-96.0.dev", true],
			["3.14.0-97.0.dev", false],
			["3.14.0-97.1.beta", false],
			["3.14.0", false],
			["3.15.0-40.0.dev", false],
		];

		for (const [version, expected] of cases)
			assert.equal(new DartCapabilities(version).requiresTouchAfterPubGet, expected, `Expected ${expected} for Dart ${version}`);
	});

	async function runPubGetAndCheckTouch(options: { dartVersion: string, exitCode?: number, expectTouched: boolean }) {
		const tempFolder = getRandomTempFolder();

		const pubspecPath = path.join(tempFolder, "pubspec.yaml");
		const lockPath = path.join(tempFolder, "pubspec.lock");
		const packageConfigPath = path.join(tempFolder, ".dart_tool", "package_config.json");

		fs.mkdirSync(path.dirname(packageConfigPath), { recursive: true });
		fs.writeFileSync(pubspecPath, "name: test_pkg\ndependencies:\n");
		fs.writeFileSync(lockPath, "");
		fs.writeFileSync(packageConfigPath, "{}");

		const past = new Date(Date.now() - 60_000);
		fs.utimesSync(lockPath, past, past);
		fs.utimesSync(packageConfigPath, past, past);
		const initialLockMtime = fs.statSync(lockPath).mtimeMs;
		const initialPackageConfigMtime = fs.statSync(packageConfigPath).mtimeMs;

		sb.stub(privateApi.dartCapabilities, "version").value(options.dartVersion);
		const spawn = ChildProcessSpawnStub.dartPub({ exitCode: options.exitCode });

		const folderUri = vs.Uri.file(tempFolder);
		await vs.commands.executeCommand("dart.getPackages", folderUri);
		spawn.assertDartCalls([{ cwd: fsPath(folderUri), args: ["pub", "get", "--no-example"] }]);

		const lockMtime = fs.statSync(lockPath).mtimeMs;
		const packageConfigMtime = fs.statSync(packageConfigPath).mtimeMs;
		if (options.expectTouched) {
			assert.ok(lockMtime > initialLockMtime, "Expected pubspec.lock mtime to be updated");
			assert.ok(packageConfigMtime > initialPackageConfigMtime, "Expected package_config.json mtime to be updated");
		} else {
			assert.equal(lockMtime, initialLockMtime);
			assert.equal(packageConfigMtime, initialPackageConfigMtime);
		}
	}

	it("touches pubspec.lock and package_config.json on legacy Dart SDKs when pub get succeeds", async () => {
		await runPubGetAndCheckTouch({ dartVersion: "3.14.0-96.0.dev", expectTouched: true });
	});

	for (const dartVersion of ["3.14.0-97.0.dev", "3.14.0"]) {
		it(`does not touch pubspec.lock or package_config.json on Dart ${dartVersion}`, async () => {
			await runPubGetAndCheckTouch({ dartVersion, expectTouched: false });
		});
	}

	it("does not touch pubspec.lock or package_config.json when pub get fails", async () => {
		await runPubGetAndCheckTouch({ dartVersion: "3.14.0-96.0.dev", exitCode: 1, expectTouched: false });
	});
});

describe("package map", () => {
	before("activate", () => activate());

	let tempFolder: string;
	let packageConfigPath: string;

	beforeEach("create temp folder", () => {
		tempFolder = getRandomTempFolder();
		packageConfigPath = path.join(tempFolder, ".dart_tool", "package_config.json");
	});

	function writePackageConfig(content: string | object) {
		fs.mkdirSync(path.dirname(packageConfigPath), { recursive: true });
		fs.writeFileSync(
			packageConfigPath,
			typeof content === "string" ? content : JSON.stringify(content),
		);
	}

	describe("findPackagesFile", () => {
		it("returns undefined for empty or undefined entryPoint", () => {
			assert.equal(PackageMap.findPackagesFile(undefined), undefined);
			assert.equal(PackageMap.findPackagesFile(""), undefined);
		});

		it("returns undefined when no package_config.json exists in ancestors", () => {
			assert.equal(PackageMap.findPackagesFile(tempFolder), undefined);
		});

		it("finds package_config.json in project root or ancestor", () => {
			writePackageConfig({ configVersion: 2, packages: [] });
			const subFolder = path.join(tempFolder, "lib", "src");
			fs.mkdirSync(subFolder, { recursive: true });

			assert.equal(PackageMap.findPackagesFile(tempFolder), packageConfigPath);
			assert.equal(PackageMap.findPackagesFile(subFolder), packageConfigPath);
		});
	});

	describe("MissingPackageMap", () => {
		it("returns empty packages, undefined paths/URIs, and no-op reload", () => {
			const map = new MissingPackageMap();
			assert.deepStrictEqual(map.packages, {});
			assert.equal(map.getPackagePath("foo"), undefined);
			assert.equal(map.resolvePackageUri("package:foo/bar.dart"), undefined);
			assert.equal(map.flutterRootPath, undefined);
			assert.equal(map.generatorVersion, undefined);
			map.reload();
			assert.deepStrictEqual(map.packages, {});
		});

		it("is returned by load when file is undefined or cannot be read", () => {
			const undefinedMap = PackageMap.load(privateApi.logger, undefined);
			assert.deepStrictEqual(undefinedMap.packages, {});
			assert.equal(undefinedMap.getPackagePath("foo"), undefined);

			const errorSpy = sb.spy(privateApi.logger, "error");
			const missingFileMap = PackageMap.load(privateApi.logger, path.join(tempFolder, "non_existent.json"));
			assert.ok(errorSpy.calledOnce);
			assert.deepStrictEqual(missingFileMap.packages, {});
			assert.equal(missingFileMap.resolvePackageUri("package:foo/bar.dart"), undefined);
		});

		it("is returned by loadForProject when no package_config.json exists or when load throws", () => {
			const loader = new PackageMapLoader(privateApi.logger);
			const missingMap = loader.loadForProject(tempFolder);
			assert.deepStrictEqual(missingMap.packages, {});
			assert.equal(missingMap.getPackagePath("foo"), undefined);

			writePackageConfig({ configVersion: 2, packages: [] });
			const warnSpy = sb.spy(privateApi.logger, "warn");
			sb.stub(PackageMap, "load").throws(new Error("simulated load failure"));

			const errorMap = PackageMap.loadForProject(privateApi.logger, tempFolder);
			assert.ok(warnSpy.calledOnce);
			assert.ok(String(warnSpy.firstCall.args[0]).includes("Failed to load package map"));
			assert.deepStrictEqual(errorMap.packages, {});
		});
	});

	describe("resolvePackageUri and getPackagePath", () => {
		it("resolves package:foo/bar.dart and foo/bar.dart to the file path on disk", () => {
			const fooLibDir = path.join(tempFolder, "packages", "foo", "lib");
			writePackageConfig({
				configVersion: 2,
				packages: [
					{
						name: "foo",
						packageUri: "lib/",
						rootUri: url.pathToFileURL(path.join(tempFolder, "packages", "foo")).toString(),
					},
				],
			});

			const loader = new PackageMapLoader(privateApi.logger);
			const map = loader.loadForProject(tempFolder);

			assert.equal(map.getPackagePath("foo"), fooLibDir);
			assert.equal(map.getPackagePath("unknown"), undefined);
			assert.equal(map.resolvePackageUri("package:foo/bar.dart"), path.join(fooLibDir, "bar.dart"));
			assert.equal(map.resolvePackageUri("foo/bar.dart"), path.join(fooLibDir, "bar.dart"));
			assert.equal(map.resolvePackageUri("package:foo/src/nested/baz.dart"), path.join(fooLibDir, "src", "nested", "baz.dart"));
		});

		it("returns undefined for empty strings, URIs without slash, or unknown packages", () => {
			writePackageConfig({
				configVersion: 2,
				packages: [
					{
						name: "foo",
						packageUri: "lib/",
						rootUri: "../foo",
					},
				],
			});

			const map = PackageMap.load(privateApi.logger, packageConfigPath);

			assert.equal(map.resolvePackageUri(""), undefined);
			assert.equal(map.resolvePackageUri("package:foo"), undefined);
			assert.equal(map.resolvePackageUri("foo"), undefined);
			assert.equal(map.resolvePackageUri("package:unknown/bar.dart"), undefined);
			assert.equal(map.resolvePackageUri("unknown/bar.dart"), undefined);
		});
	});

	describe("PackageConfigJsonPackageMap edge cases", () => {
		it("logs a warning and initializes an empty map on malformed JSON without throwing", () => {
			writePackageConfig("{ malformed json");
			const warnSpy = sb.spy(privateApi.logger, "warn");

			const map = PackageMap.load(privateApi.logger, packageConfigPath);

			assert.ok(warnSpy.calledOnce);
			assert.ok(String(warnSpy.firstCall.args[0]).includes("Failed to load package map"));
			assert.deepStrictEqual(map.packages, {});
			assert.equal(map.getPackagePath("foo"), undefined);
			assert.equal(map.flutterRootPath, undefined);
		});

		it("clears packages and flutterRootPath when reload() encounters malformed JSON", () => {
			const fooDir = path.join(tempFolder, "foo");
			const flutterSdkDir = path.join(tempFolder, "flutter_sdk");
			writePackageConfig({
				configVersion: 2,
				flutterRoot: url.pathToFileURL(flutterSdkDir).toString(),
				packages: [
					{
						name: "foo",
						packageUri: "lib/",
						rootUri: url.pathToFileURL(fooDir).toString(),
					},
				],
			});

			const map = PackageMap.load(privateApi.logger, packageConfigPath);
			assert.deepStrictEqual(map.packages, { foo: path.join(fooDir, "lib") });
			assert.equal(map.flutterRootPath, `${flutterSdkDir}${path.sep}`);

			const warnSpy = sb.spy(privateApi.logger, "warn");
			writePackageConfig("{ malformed json");
			map.reload();

			assert.ok(warnSpy.calledOnce);
			assert.ok(String(warnSpy.firstCall.args[0]).includes("Failed to load package map"));
			assert.deepStrictEqual(map.packages, {});
			assert.equal(map.getPackagePath("foo"), undefined);
			assert.equal(map.flutterRootPath, undefined);
		});

		it("re-reads package_config.json on reload()", () => {
			const fooDir = path.join(tempFolder, "foo");
			const barDir = path.join(tempFolder, "bar");
			writePackageConfig({
				configVersion: 2,
				packages: [
					{
						name: "foo",
						packageUri: "lib/",
						rootUri: url.pathToFileURL(fooDir).toString(),
					},
				],
			});

			const map = PackageMap.load(privateApi.logger, packageConfigPath);
			assert.deepStrictEqual(map.packages, { foo: path.join(fooDir, "lib") });

			writePackageConfig({
				configVersion: 2,
				packages: [
					{
						name: "bar",
						packageUri: "lib/",
						rootUri: url.pathToFileURL(barDir).toString(),
					},
				],
			});
			map.reload();

			assert.deepStrictEqual(map.packages, { bar: path.join(barDir, "lib") });
			assert.equal(map.getPackagePath("foo"), undefined);
			assert.equal(map.getPackagePath("bar"), path.join(barDir, "lib"));
		});

		it("extracts and normalizes flutterRoot when present, or returns undefined when absent", () => {
			writePackageConfig({
				configVersion: 2,
				packages: [],
			});

			const map = PackageMap.load(privateApi.logger, packageConfigPath);
			assert.equal(map.flutterRootPath, undefined);

			const flutterSdkDir = path.join(tempFolder, "flutter_sdk");
			writePackageConfig({
				configVersion: 2,
				flutterRoot: url.pathToFileURL(flutterSdkDir).toString(),
				packages: [],
			});
			map.reload();

			assert.equal(map.flutterRootPath, `${flutterSdkDir}${path.sep}`);
		});

		it("extracts generatorVersion when it is a string, or returns undefined otherwise", () => {
			writePackageConfig({
				configVersion: 2,
				packages: [],
			});

			const map = PackageMap.load(privateApi.logger, packageConfigPath);
			assert.equal(map.generatorVersion, undefined);

			writePackageConfig({
				configVersion: 2,
				generatorVersion: "3.10.1",
				packages: [],
			});
			map.reload();
			assert.equal(map.generatorVersion, "3.10.1");

			writePackageConfig({
				configVersion: 2,
				generatorVersion: 123,
				packages: [],
			});
			map.reload();
			assert.equal(map.generatorVersion, undefined);
		});

		it("builds package path map lazily only when packages are accessed", () => {
			const errorSpy = sb.spy(privateApi.logger, "error");
			writePackageConfig({
				configVersion: 2,
				generatorVersion: "3.10.1",
				packages: [
					{
						name: "invalid_file_uri_pkg",
						packageUri: "lib/",
						rootUri: "file://:invalid",
					},
				],
			});

			const map = PackageMap.load(privateApi.logger, packageConfigPath);
			assert.equal(map.generatorVersion, "3.10.1");
			assert.equal(errorSpy.called, false);

			assert.equal(map.getPackagePath("invalid_file_uri_pkg"), undefined);
			assert.equal(errorSpy.calledOnce, true);

			assert.deepStrictEqual(map.packages, {});
			assert.equal(errorSpy.calledOnce, true);
		});

		it("handles malformed package entries such as null without throwing on first or subsequent lookups", () => {
			const warnSpy = sb.spy(privateApi.logger, "warn");
			const flutterSdkDir = path.join(tempFolder, "flutter_sdk");
			writePackageConfig(JSON.stringify({
				configVersion: 2,
				packages: [
					{
						name: "flutter",
						packageUri: "lib/",
						rootUri: url.pathToFileURL(flutterSdkDir).toString(),
					},
					null,
				],
			}));

			const map = PackageMap.load(privateApi.logger, packageConfigPath);
			assert.equal(warnSpy.called, false);

			assert.equal(map.getPackagePath("flutter"), undefined);
			assert.equal(warnSpy.calledOnce, true);

			assert.deepStrictEqual(map.packages, {});
			assert.equal(map.getPackagePath("flutter"), undefined);
			assert.equal(warnSpy.calledOnce, true);
		});

		it("handles non-object JSON in package_config.json without throwing", () => {
			const warnSpy = sb.spy(privateApi.logger, "warn");
			writePackageConfig("[]");

			const map = PackageMap.load(privateApi.logger, packageConfigPath);
			assert.equal(warnSpy.calledOnce, true);
			assert.equal(map.generatorVersion, undefined);
			assert.deepStrictEqual(map.packages, {});
		});

		it("handles file:// URIs, relative percent-encoded URIs, and invalid file:// URIs", () => {
			const filePkgDir = path.join(tempFolder, "file_pkg");
			const warnSpy = sb.spy(privateApi.logger, "warn");
			const errorSpy = sb.spy(privateApi.logger, "error");

			writePackageConfig({
				configVersion: 2,
				packages: [
					{
						name: "file_pkg",
						packageUri: "lib",
						rootUri: `${url.pathToFileURL(filePkgDir).toString()}/`,
					},
					{
						name: "relative_encoded_pkg",
						packageUri: "src%20dir/",
						rootUri: "../my%20pkg",
					},
					{
						name: "empty_pkg_uri",
						packageUri: "",
						rootUri: "../root_only",
					},
					{
						name: "invalid_file_uri_pkg",
						packageUri: "lib/",
						rootUri: "file://:invalid",
					},
				],
			});

			const map = PackageMap.load(privateApi.logger, packageConfigPath);

			assert.equal(map.getPackagePath("file_pkg"), path.join(filePkgDir, "lib"));
			assert.equal(map.getPackagePath("relative_encoded_pkg"), path.join(tempFolder, "my pkg", "src dir"));
			assert.equal(map.getPackagePath("empty_pkg_uri"), path.join(tempFolder, "root_only"));
			assert.equal(map.getPackagePath("invalid_file_uri_pkg"), undefined);

			assert.ok(warnSpy.calledOnce);
			assert.ok(String(warnSpy.firstCall.args[0]).includes("Failed to extract path from URI: file://:invalid"));
			assert.ok(errorSpy.calledOnce);
			assert.ok(String(errorSpy.firstCall.args[0]).includes("Failed to resolve path for package invalid_file_uri_pkg"));
		});
	});
});

interface WorkspaceInfo {
	openFolders: string[],
	sdkVersion?: string,
	files: FilesInfo,
}

type FilesInfo = Record<string, FileInfo>;

interface FileInfo {
	mtime: number,
	content: string,
}
