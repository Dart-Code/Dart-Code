import { strict as assert } from "assert";
import * as fs from "fs";
import * as path from "path";
import * as sinon from "sinon";
import * as vs from "vscode";
import { DART_DEP_DEPENDENCIES_NODE_CONTEXT, DART_DEP_DEPENDENCY_PACKAGE_NODE_CONTEXT, DART_DEP_DEV_DEPENDENCIES_NODE_CONTEXT, DART_DEP_DEV_DEPENDENCY_PACKAGE_NODE_CONTEXT, DART_DEP_FILE_NODE_CONTEXT, DART_DEP_FOLDER_NODE_CONTEXT, DART_DEP_PROJECT_NODE_CONTEXT, DART_DEP_TRANSITIVE_DEPENDENCIES_NODE_CONTEXT, DART_DEP_TRANSITIVE_DEPENDENCY_PACKAGE_NODE_CONTEXT } from "../../../shared/constants.contexts";
import { PubDeps, PubDepsJson } from "../../../shared/pub/deps";
import { MissingPackageMap, PackageMapLoader } from "../../../shared/pub/package_map";
import { fsPath } from "../../../shared/utils/fs";
import { ProjectFinder } from "../../../shared/vscode/utils";
import { activate, defer, ensurePackageTreeNode, fixPath, getRandomTempFolder, makeTextTreeUsingCustomTree, privateApi, sb, tryDelete } from "../../helpers";
import { fakePostWorkspacePubDepsJsonWorkspace, fakePreWorkspacePubDepsJsonBasic, fakePreWorkspacePubDepsJsonSinglePackage } from "./deps.test";

describe("packages tree data", () => {
	let deps: PubDeps;
	let packageMapLoader: PackageMapLoader;
	let projectFinder: ProjectFinder;
	const dummyPackageMap = new MissingPackageMap();

	before("activate", () => activate());

	beforeEach("setup deps + mocks", () => {
		deps = privateApi.packagesTreeProvider.deps!;
		packageMapLoader = privateApi.packagesTreeProvider.packageMapLoader!;
		projectFinder = privateApi.packagesTreeProvider.projectFinder!;
		sb.stub(dummyPackageMap, "getPackagePath").callsFake((name) => `/path/to/${name}`);
	});

	function stubSingleProject(projectFolder: string, pubDepsJson: PubDepsJson | undefined, packageMap: MissingPackageMap = dummyPackageMap): void {
		sb.stub(projectFinder, "findAllProjectFolders").resolves([projectFolder]);
		sb.stub(deps, "getJson").resolves(pubDepsJson);
		sb.stub(packageMapLoader, "loadForProject").returns(packageMap);
	}

	async function getGroupPackages(dependencyGroups: vs.TreeItem[] | null | undefined, groupContext: string, groupLabel: string): Promise<vs.TreeItem[]> {
		const groupNode = ensurePackageTreeNode(dependencyGroups, groupContext, groupLabel);
		return (await privateApi.packagesTreeProvider.getChildren(groupNode)) ?? [];
	}

	describe("pub deps (pre-workspace format)", () => {
		it("builds the correct tree", async () => {
			sb.stub(projectFinder, "findAllProjectFolders")
				.resolves(["/path/to/my_package_1", "/path/to/my_package_2"]);
			sb.stub(deps, "getJson")
				.callsFake((projectPath: string) => Promise.resolve(projectPath.endsWith("my_package_2") ? fakePreWorkspacePubDepsJsonSinglePackage : fakePreWorkspacePubDepsJsonBasic));
			sb.stub(packageMapLoader, "loadForProject").returns(dummyPackageMap);

			const textTree = (await makeTextTreeUsingCustomTree(undefined, privateApi.packagesTreeProvider)).join("\n");

			assert.equal(textTree.trim(), `
my_package_1
    direct dependencies
        direct1
    dev dependencies
        dev1
my_package_2
    direct dependencies
        direct1
        direct2
        direct3
    dev dependencies
        dev1
    transitive dependencies
        transitive1
        transitive2
        transitive3
`.trim());
		});
	});

	it("includes multiple projects from single workspace folder", async () => {
		const topLevel = await privateApi.packagesTreeProvider.getChildren(undefined);

		ensurePackageTreeNode(topLevel, DART_DEP_PROJECT_NODE_CONTEXT, "hello_world");
		ensurePackageTreeNode(topLevel, DART_DEP_PROJECT_NODE_CONTEXT, "example", "hello_world");
	});

	describe("pub deps (workspace)", () => {
		it("builds the correct tree", async () => {
			sb.stub(projectFinder, "findAllProjectFolders")
				.resolves(["/path/to/workspace", "/path/to/workspace/my_package_1", "/path/to/workspace/my_package_2"]);
			sb.stub(deps, "getJson")
				.resolves(fakePostWorkspacePubDepsJsonWorkspace);
			sb.stub(packageMapLoader, "loadForProject").returns(dummyPackageMap);

			const textTree = (await makeTextTreeUsingCustomTree(undefined, privateApi.packagesTreeProvider)).join("\n");

			assert.equal(textTree.trim(), `
workspace
    direct dependencies
        direct1
my_package_1
    direct dependencies
        direct1
        direct2
        direct3
    dev dependencies
        dev1
    transitive dependencies
        transitive1
        transitive2
        transitive3
my_package_2
    direct dependencies
        direct4
    transitive dependencies
        transitive4
`.trim());
		});
	});

	it("flattens single-project workspaces directly to dependency groups", async () => {
		stubSingleProject(fixPath("/path/to/my_package_1"), fakePreWorkspacePubDepsJsonBasic);

		const textTree = (await makeTextTreeUsingCustomTree(undefined, privateApi.packagesTreeProvider)).join("\n");

		assert.equal(textTree.trim(), `
direct dependencies
    direct1
dev dependencies
    dev1
`.trim());
	});

	it("does not duplicate direct, dev, or root packages under transitive dependencies", async () => {
		const pubDepsJson: PubDepsJson = {
			packages: [
				{ name: "my_package_1", version: "1.2.3", kind: "root", dependencies: ["direct1", "dev1"], directDependencies: ["direct1"], devDependencies: ["dev1"] },
				{ name: "direct1", version: "1.2.3", kind: "direct", dependencies: ["dev1", "my_package_1", "transitive1"], directDependencies: ["dev1", "my_package_1", "transitive1"] },
				{ name: "dev1", version: "1.2.3", kind: "dev", dependencies: ["direct1", "transitive2"], directDependencies: ["direct1", "transitive2"] },
				{ name: "transitive1", version: "1.2.3", kind: "transitive", dependencies: [], directDependencies: [] },
				{ name: "transitive2", version: "1.2.3", kind: "transitive", dependencies: [], directDependencies: [] },
			],
		};
		stubSingleProject(fixPath("/path/to/my_package_1"), pubDepsJson);

		const textTree = (await makeTextTreeUsingCustomTree(undefined, privateApi.packagesTreeProvider)).join("\n");

		assert.equal(textTree.trim(), `
direct dependencies
    direct1
dev dependencies
    dev1
transitive dependencies
    transitive1
    transitive2
`.trim());
	});

	it("returns an empty tree when pub deps returns no data", async () => {
		stubSingleProject(fixPath("/path/to/my_package_1"), undefined);

		const items = await privateApi.packagesTreeProvider.getChildren(undefined);

		assert.deepStrictEqual(items, []);
	});

	it("returns an empty tree when pub deps has no matching root package", async () => {
		stubSingleProject(fixPath("/path/to/my_package_1"), { packages: [] });

		const items = await privateApi.packagesTreeProvider.getChildren(undefined);

		assert.deepStrictEqual(items, []);
	});

	it("omits dependency groups whose packages cannot be resolved", async () => {
		const packageMap = new MissingPackageMap();
		sb.stub(packageMap, "getPackagePath").callsFake((name) => name === "dev1" ? fixPath(`/path/to/${name}`) : undefined);
		stubSingleProject(fixPath("/path/to/my_package_1"), fakePreWorkspacePubDepsJsonBasic, packageMap);

		const dependencyGroups = await privateApi.packagesTreeProvider.getChildren(undefined);

		assert.equal(dependencyGroups?.length, 1);
		ensurePackageTreeNode(dependencyGroups, DART_DEP_DEV_DEPENDENCIES_NODE_CONTEXT, "dev dependencies");
		const devPackages = await getGroupPackages(dependencyGroups, DART_DEP_DEV_DEPENDENCIES_NODE_CONTEXT, "dev dependencies");
		ensurePackageTreeNode(devPackages, DART_DEP_DEV_DEPENDENCY_PACKAGE_NODE_CONTEXT, "dev1");
	});

	it("filters missing or self-lib dependency paths, strips trailing lib, and sets transitive tooltips", async () => {
		const projectFolder = fsPath(vs.Uri.file(fixPath("/path/to/my_package_2")));
		const direct3Folder = fsPath(vs.Uri.file(fixPath("/path/to/direct3")));
		const packageMap = new MissingPackageMap();
		sb.stub(packageMap, "getPackagePath").callsFake((name) => {
			if (name === "direct1")
				return undefined;
			if (name === "direct2")
				return path.join(projectFolder, "lib");
			if (name === "direct3")
				return path.join(direct3Folder, "lib");
			return fixPath(`/path/to/${name}`);
		});
		stubSingleProject(projectFolder, fakePreWorkspacePubDepsJsonSinglePackage, packageMap);

		const dependencyGroups = await privateApi.packagesTreeProvider.getChildren(undefined);
		const directPackages = await getGroupPackages(dependencyGroups, DART_DEP_DEPENDENCIES_NODE_CONTEXT, "direct dependencies");
		assert.equal(directPackages.length, 1);
		const direct3Node = ensurePackageTreeNode(directPackages, DART_DEP_DEPENDENCY_PACKAGE_NODE_CONTEXT, "direct3");
		assert.ok(direct3Node.resourceUri);
		assert.equal(fsPath(direct3Node.resourceUri), direct3Folder);

		const transitivePackages = await getGroupPackages(dependencyGroups, DART_DEP_TRANSITIVE_DEPENDENCIES_NODE_CONTEXT, "transitive dependencies");
		const transitive1Node = ensurePackageTreeNode(transitivePackages, DART_DEP_TRANSITIVE_DEPENDENCY_PACKAGE_NODE_CONTEXT, "transitive1");
		assert.equal(transitive1Node.tooltip, "direct2 → transitive1");
	});

	it("handles leaf files, folders, unreadable package folders, and unknown tree items", async () => {
		const tempDir = getRandomTempFolder();
		defer("remove temp folder", () => tryDelete(tempDir));
		fs.mkdirSync(path.join(tempDir, "sub"));
		fs.writeFileSync(path.join(tempDir, "example.dart"), "");

		const packageMap = new MissingPackageMap();
		sb.stub(packageMap, "getPackagePath").callsFake((name) =>
			name === "direct1" ? tempDir : path.join(tempDir, "does_not_exist"),
		);
		stubSingleProject(fixPath("/path/to/my_package_1"), fakePreWorkspacePubDepsJsonBasic, packageMap);

		const dependencyGroups = await privateApi.packagesTreeProvider.getChildren(undefined);
		const directPackages = await getGroupPackages(dependencyGroups, DART_DEP_DEPENDENCIES_NODE_CONTEXT, "direct dependencies");
		const devPackages = await getGroupPackages(dependencyGroups, DART_DEP_DEV_DEPENDENCIES_NODE_CONTEXT, "dev dependencies");
		const direct1Node = ensurePackageTreeNode(directPackages, DART_DEP_DEPENDENCY_PACKAGE_NODE_CONTEXT, "direct1");
		const dev1Node = ensurePackageTreeNode(devPackages, DART_DEP_DEV_DEPENDENCY_PACKAGE_NODE_CONTEXT, "dev1");

		const direct1Children = await privateApi.packagesTreeProvider.getChildren(direct1Node);
		const subFolder = ensurePackageTreeNode(direct1Children, DART_DEP_FOLDER_NODE_CONTEXT, "sub");
		const fileNode = ensurePackageTreeNode(direct1Children, DART_DEP_FILE_NODE_CONTEXT, "example.dart");

		assert.deepStrictEqual(await privateApi.packagesTreeProvider.getChildren(subFolder), []);
		assert.deepStrictEqual(await privateApi.packagesTreeProvider.getChildren(fileNode), []);
		assert.deepStrictEqual(await privateApi.packagesTreeProvider.getChildren(dev1Node), []);

		const warnSpy = sb.spy(privateApi.logger, "warn");
		const uriItem = new vs.TreeItem(vs.Uri.file(fixPath("/path/to/unhandled")));
		assert.deepStrictEqual(await privateApi.packagesTreeProvider.getChildren(new vs.TreeItem("unknown_node")), []);
		assert.deepStrictEqual(await privateApi.packagesTreeProvider.getChildren(new vs.TreeItem({ label: "object_label" })), []);
		assert.deepStrictEqual(await privateApi.packagesTreeProvider.getChildren(uriItem), []);

		assert.equal(warnSpy.callCount, 3);
		assert.equal(warnSpy.getCall(0).args[0], "Don't know how to show children of unknown_node/undefined");
		assert.equal(warnSpy.getCall(1).args[0], "Don't know how to show children of object_label/undefined");
		assert.equal(warnSpy.getCall(2).args[0], `Don't know how to show children of <unknown>/${uriItem.resourceUri?.toString()}`);
	});

	it("invokes _dart.removeDependency from _dart.removeDependencyFromTreeNode only for package nodes", async () => {
		const projectFolder = fsPath(vs.Uri.file(fixPath("/path/to/my_package_1")));
		stubSingleProject(projectFolder, fakePreWorkspacePubDepsJsonBasic);

		const dependencyGroups = await privateApi.packagesTreeProvider.getChildren(undefined);
		const directPackages = await getGroupPackages(dependencyGroups, DART_DEP_DEPENDENCIES_NODE_CONTEXT, "direct dependencies");
		const direct1Node = ensurePackageTreeNode(directPackages, DART_DEP_DEPENDENCY_PACKAGE_NODE_CONTEXT, "direct1");

		const executeCommand = sb.stub(vs.commands, "executeCommand").callThrough();
		const removeDependencyCommand = executeCommand.withArgs("_dart.removeDependency", sinon.match.any, sinon.match.any).resolves();

		await vs.commands.executeCommand("_dart.removeDependencyFromTreeNode", direct1Node);
		assert.ok(removeDependencyCommand.calledOnceWithExactly("_dart.removeDependency", projectFolder, "direct1"));

		await vs.commands.executeCommand("_dart.removeDependencyFromTreeNode", undefined);
		await vs.commands.executeCommand("_dart.removeDependencyFromTreeNode", new vs.TreeItem("other"));
		assert.equal(removeDependencyCommand.callCount, 1);
	});

	it("opens package page on pub.dev or PUB_HOSTED_URL from _dart.openDependencyPageFromTreeNode", async () => {
		stubSingleProject(fsPath(vs.Uri.file(fixPath("/path/to/my_package_1"))), fakePreWorkspacePubDepsJsonBasic);

		const dependencyGroups = await privateApi.packagesTreeProvider.getChildren(undefined);
		const directPackages = await getGroupPackages(dependencyGroups, DART_DEP_DEPENDENCIES_NODE_CONTEXT, "direct dependencies");
		const direct1Node = ensurePackageTreeNode(directPackages, DART_DEP_DEPENDENCY_PACKAGE_NODE_CONTEXT, "direct1");

		const originalPubHostedUrl = process.env.PUB_HOSTED_URL;
		defer("restore PUB_HOSTED_URL", () => {
			if (originalPubHostedUrl === undefined)
				delete process.env.PUB_HOSTED_URL;
			else
				process.env.PUB_HOSTED_URL = originalPubHostedUrl;
		});
		const openInBrowser = sb.stub(privateApi.envUtils, "openInBrowser").resolves(true);

		delete process.env.PUB_HOSTED_URL;
		await vs.commands.executeCommand("_dart.openDependencyPageFromTreeNode", direct1Node);
		assert.ok(openInBrowser.calledOnceWithExactly("https://pub.dev/packages/direct1"));

		process.env.PUB_HOSTED_URL = "https://custom.pub.example/";
		await vs.commands.executeCommand("_dart.openDependencyPageFromTreeNode", direct1Node);
		assert.ok(openInBrowser.calledTwice);
		assert.ok(openInBrowser.secondCall.calledWithExactly("https://custom.pub.example/packages/direct1"));

		await vs.commands.executeCommand("_dart.openDependencyPageFromTreeNode", undefined);
		assert.equal(openInBrowser.callCount, 2);
	});
});
