import { strict as assert } from "assert";
import * as fs from "fs";
import * as path from "path";
import { flutterPath } from "../../../shared/constants";
import { PubDeps, PubDepsJson, PubDepsTree, PubDepsTreePackageDependency, PubDepsTreePackageTransitiveDependency } from "../../../shared/pub/deps";
import { activate, createTempPubPackage, fixPath, privateApi, sb } from "../../helpers";
import { ChildProcessSpawnStub } from "../../mocks/child_process_spawn_stub";

export const fakePreWorkspacePubDepsJsonBasic: PubDepsJson = {
	packages: [
		{ name: "my_package_1", version: "1.2.3", kind: "root", dependencies: ["direct1", "dev1"] },
		{ name: "direct1", version: "1.2.3", kind: "direct", dependencies: [] },
		{ name: "dev1", version: "1.2.3", kind: "dev", dependencies: [] },
	],
};

export const fakePreWorkspacePubDepsJsonSinglePackage: PubDepsJson = {
	packages: [
		// Out of order to verify sorting.
		{ name: "my_package_2", version: "1.2.3", kind: "root", dependencies: ["direct2", "direct1", "direct3", "dev1"] },
		{ name: "direct2", version: "1.2.3", kind: "direct", dependencies: ["transitive1"] },
		{ name: "direct1", version: "1.2.3", kind: "direct", dependencies: [] },
		{ name: "direct3", version: "1.2.3", kind: "direct", dependencies: ["transitive2"] },
		{ name: "dev1", version: "1.2.3", kind: "dev", dependencies: [] },
		{ name: "transitive1", version: "1.2.3", kind: "transitive", dependencies: ["transitive2"] },
		{ name: "transitive2", version: "1.2.3", kind: "transitive", dependencies: ["transitive3"] },
		// Circular dependency here to ensure we don't get stuck.
		{ name: "transitive3", version: "1.2.3", kind: "transitive", dependencies: ["transitive1"] },
	],
};

export const fakePostWorkspacePubDepsJsonSinglePackage: PubDepsJson = {
	packages: [
		// Out of order to verify sorting.
		{ name: "my_package_1", version: "1.2.3", kind: "root", dependencies: ["direct2", "direct1", "direct3", "dev1"], directDependencies: ["direct2", "direct1", "direct3"], devDependencies: ["dev1"] },
		{ name: "direct2", version: "1.2.3", kind: "direct", dependencies: ["transitive1"], directDependencies: ["transitive1"] },
		{ name: "direct1", version: "1.2.3", kind: "direct", dependencies: [], directDependencies: [] },
		{ name: "direct3", version: "1.2.3", kind: "direct", dependencies: ["transitive2"], directDependencies: ["transitive2"] },
		{ name: "dev1", version: "1.2.3", kind: "dev", dependencies: [], directDependencies: [] },
		{ name: "transitive1", version: "1.2.3", kind: "transitive", dependencies: ["transitive2"], directDependencies: ["transitive2"] },
		{ name: "transitive2", version: "1.2.3", kind: "transitive", dependencies: ["transitive3"], directDependencies: ["transitive3"] },
		// Circular dependency here to ensure we don't get stuck.
		{ name: "transitive3", version: "1.2.3", kind: "transitive", dependencies: ["transitive1"], directDependencies: ["transitive1"] },
	],
};

export const fakePostWorkspacePubDepsJsonWorkspace: PubDepsJson = {
	packages: [
		{ name: "workspace", version: "1.2.3", kind: "root", dependencies: ["direct1"], directDependencies: ["direct1"], devDependencies: [] },
		{ name: "my_package_2", version: "2.2.3", kind: "root", dependencies: ["direct4"], directDependencies: ["direct4"], devDependencies: [] },
		{ name: "direct4", version: "1.2.3", kind: "direct", dependencies: ["transitive4"], directDependencies: ["transitive4"] },
		{ name: "transitive4", version: "1.2.3", kind: "transitive", dependencies: [], directDependencies: [] },
		...fakePostWorkspacePubDepsJsonSinglePackage.packages,
	],
};

describe("pub deps", () => {
	beforeEach("activate", () => activate(null));

	describe("pub deps (pre-workspace format)", () => {
		it("builds the correct tree", () => {
			const deps = new PubDeps(privateApi.logger, privateApi.workspaceContext);
			const dependenciesTree = deps.buildTree(fakePreWorkspacePubDepsJsonSinglePackage, "my_package_2");
			const textTree = makeTextTree(dependenciesTree);
			assert.equal(textTree, `
my_package_2 (1.2.3)
	direct dependencies:
		direct1 (1.2.3)
		direct2 (1.2.3)
		direct3 (1.2.3)
	dev dependencies:
		dev1 (1.2.3)
	transitive dependencies:
		transitive1 (1.2.3) (direct2 -> transitive1)
		transitive2 (1.2.3) (direct3 -> transitive2)
		transitive3 (1.2.3) (direct3 -> transitive2 -> transitive3)
			`.trim());
		});

		it("does not include direct, dev, or root packages in transitive dependencies", () => {
			const deps = new PubDeps(privateApi.logger, privateApi.workspaceContext);
			const json: PubDepsJson = {
				packages: [
					{ name: "my_package", version: "1.2.3", kind: "root", dependencies: ["direct1", "direct2", "dev1", "dev2"] },
					{ name: "direct1", version: "1.2.3", kind: "direct", dependencies: ["direct2", "dev1", "my_package", "transitive1"] },
					{ name: "direct2", version: "1.2.3", kind: "direct", dependencies: ["transitive2"] },
					{ name: "dev1", version: "1.2.3", kind: "dev", dependencies: ["direct1", "dev2", "transitive3"] },
					{ name: "dev2", version: "1.2.3", kind: "dev", dependencies: [] },
					{ name: "transitive1", version: "1.2.3", kind: "transitive", dependencies: ["direct1", "dev1", "my_package"] },
					{ name: "transitive2", version: "1.2.3", kind: "transitive", dependencies: [] },
					{ name: "transitive3", version: "1.2.3", kind: "transitive", dependencies: [] },
				],
			};
			const dependenciesTree = deps.buildTree(json, "my_package");
			assert.equal(makeTextTree(dependenciesTree), `
my_package (1.2.3)
	direct dependencies:
		direct1 (1.2.3)
		direct2 (1.2.3)
	dev dependencies:
		dev1 (1.2.3)
		dev2 (1.2.3)
	transitive dependencies:
		transitive1 (1.2.3) (direct1 -> transitive1)
		transitive2 (1.2.3) (direct2 -> transitive2)
		transitive3 (1.2.3) (dev1 -> transitive3)
			`.trim());
		});
	});

	describe("pub deps (post-workspace format)", () => {
		it("builds the correct tree for a single (non-workspace) package", () => {
			const deps = new PubDeps(privateApi.logger, privateApi.workspaceContext);
			const dependenciesTree = deps.buildTree(fakePostWorkspacePubDepsJsonSinglePackage, "my_package_1");
			const textTree = makeTextTree(dependenciesTree);
			assert.equal(textTree, `
my_package_1 (1.2.3)
	direct dependencies:
		direct1 (1.2.3)
		direct2 (1.2.3)
		direct3 (1.2.3)
	dev dependencies:
		dev1 (1.2.3)
	transitive dependencies:
		transitive1 (1.2.3) (direct2 -> transitive1)
		transitive2 (1.2.3) (direct3 -> transitive2)
		transitive3 (1.2.3) (direct3 -> transitive2 -> transitive3)
			`.trim());
		});

		it("does not include direct, dev, or root packages in transitive dependencies", () => {
			const deps = new PubDeps(privateApi.logger, privateApi.workspaceContext);
			const json: PubDepsJson = {
				packages: [
					{
						name: "my_package",
						version: "1.2.3",
						kind: "root",
						dependencies: ["direct1", "direct2", "dev1", "dev2", "override_dep"],
						directDependencies: ["direct1", "direct2"],
						devDependencies: ["dev1", "dev2"],
					},
					{ name: "direct1", version: "1.2.3", kind: "direct", dependencies: ["direct2", "dev1", "my_package", "override_dep", "transitive1"], directDependencies: ["direct2", "dev1", "my_package", "override_dep", "transitive1"] },
					{ name: "direct2", version: "1.2.3", kind: "direct", dependencies: ["shared_transitive", "transitive2"], directDependencies: ["shared_transitive", "transitive2"] },
					{ name: "dev1", version: "1.2.3", kind: "dev", dependencies: ["direct1", "dev2", "shared_transitive", "transitive3"], directDependencies: ["direct1", "dev2", "shared_transitive", "transitive3"] },
					{ name: "dev2", version: "1.2.3", kind: "dev", dependencies: [], directDependencies: [] },
					{ name: "override_dep", version: "1.2.3", kind: "transitive", dependencies: [], directDependencies: [] },
					{ name: "shared_transitive", version: "1.2.3", kind: "transitive", dependencies: [], directDependencies: [] },
					{ name: "transitive1", version: "1.2.3", kind: "transitive", dependencies: ["direct1", "dev1", "my_package"], directDependencies: ["direct1", "dev1", "my_package"] },
					{ name: "transitive2", version: "1.2.3", kind: "transitive", dependencies: [], directDependencies: [] },
					{ name: "transitive3", version: "1.2.3", kind: "transitive", dependencies: [], directDependencies: [] },
				],
			};
			const dependenciesTree = deps.buildTree(json, "my_package");
			assert.equal(makeTextTree(dependenciesTree), `
my_package (1.2.3)
	direct dependencies:
		direct1 (1.2.3)
		direct2 (1.2.3)
	dev dependencies:
		dev1 (1.2.3)
		dev2 (1.2.3)
	transitive dependencies:
		override_dep (1.2.3) (direct1 -> override_dep)
		shared_transitive (1.2.3) (direct2 -> shared_transitive)
		transitive1 (1.2.3) (direct1 -> transitive1)
		transitive2 (1.2.3) (direct2 -> transitive2)
		transitive3 (1.2.3) (dev1 -> transitive3)
			`.trim());
		});

		it("does not include sibling workspace dev dependencies or root cycles in transitive dependencies", () => {
			const deps = new PubDeps(privateApi.logger, privateApi.workspaceContext);
			const json: PubDepsJson = {
				packages: [
					{ name: "pkg_a", version: "1.0.0", kind: "root", dependencies: ["pkg_b"], directDependencies: ["pkg_b"], devDependencies: [] },
					{ name: "pkg_b", version: "1.0.0", kind: "root", dependencies: ["pkg_a", "pkg_b_direct", "pkg_b_dev"], directDependencies: ["pkg_b_direct"], devDependencies: ["pkg_a", "pkg_b_dev"] },
					{ name: "pkg_b_direct", version: "1.0.0", kind: "transitive", dependencies: ["pkg_a"], directDependencies: ["pkg_a"] },
					{ name: "pkg_b_dev", version: "1.0.0", kind: "transitive", dependencies: [], directDependencies: [] },
				],
			};
			const dependenciesTree = deps.buildTree(json, "pkg_a");
			assert.equal(makeTextTree(dependenciesTree), `
pkg_a (1.0.0)
	direct dependencies:
		pkg_b (1.0.0)
	dev dependencies:
	transitive dependencies:
		pkg_b_direct (1.0.0) (pkg_b -> pkg_b_direct)
			`.trim());
		});

		it("builds the correct tree for a workspace", () => {
			const deps = new PubDeps(privateApi.logger, privateApi.workspaceContext);
			let dependenciesTree = deps.buildTree(fakePostWorkspacePubDepsJsonWorkspace, "my_package_1");
			assert.equal(makeTextTree(dependenciesTree), `
my_package_1 (1.2.3)
	direct dependencies:
		direct1 (1.2.3)
		direct2 (1.2.3)
		direct3 (1.2.3)
	dev dependencies:
		dev1 (1.2.3)
	transitive dependencies:
		transitive1 (1.2.3) (direct2 -> transitive1)
		transitive2 (1.2.3) (direct3 -> transitive2)
		transitive3 (1.2.3) (direct3 -> transitive2 -> transitive3)
			`.trim());
			dependenciesTree = deps.buildTree(fakePostWorkspacePubDepsJsonWorkspace, "my_package_2");
			assert.equal(makeTextTree(dependenciesTree), `
my_package_2 (2.2.3)
	direct dependencies:
		direct4 (1.2.3)
	dev dependencies:
	transitive dependencies:
		transitive4 (1.2.3) (direct4 -> transitive4)
			`.trim());
		});

		it("deduplicates transitive traversal for packages appearing in both direct and dev dependencies", () => {
			const deps = new PubDeps(privateApi.logger, privateApi.workspaceContext);
			const json: PubDepsJson = {
				packages: [
					{
						name: "my_package",
						version: "1.2.3",
						kind: "root",
						dependencies: ["shared_dep"],
						directDependencies: ["shared_dep"],
						devDependencies: ["shared_dep"],
					},
					{ name: "shared_dep", version: "1.2.3", kind: "direct", dependencies: ["transitive1"], directDependencies: ["transitive1"] },
					{ name: "transitive1", version: "1.2.3", kind: "transitive", dependencies: [], directDependencies: [] },
				],
			};
			const dependenciesTree = deps.buildTree(json, "my_package");
			assert.equal(makeTextTree(dependenciesTree), `
my_package (1.2.3)
	direct dependencies:
		shared_dep (1.2.3)
	dev dependencies:
		shared_dep (1.2.3)
	transitive dependencies:
		transitive1 (1.2.3) (shared_dep -> transitive1)
			`.trim());
		});
	});

	describe("getJson and getTree", () => {
		const fakeFlutterSdk = fixPath("/fake/flutter-sdk");

		function createTempFlutterPubPackage(packageName: string): string {
			const packageFolder = createTempPubPackage(packageName);
			fs.writeFileSync(
				path.join(packageFolder, "pubspec.yaml"),
				`name: ${packageName}\ndependencies:\n  flutter:\n    sdk: flutter\n`,
			);
			return packageFolder;
		}

		it("getJson returns undefined without spawning when disableAutomaticPub is true", async () => {
			const projectDir = createTempPubPackage("my_package");
			sb.stub(privateApi.workspaceContext, "config").value({ ...privateApi.workspaceContext.config, disableAutomaticPub: true });
			const dartSpawn = ChildProcessSpawnStub.dartPub();
			const flutterSpawn = ChildProcessSpawnStub.flutterPub();

			const deps = new PubDeps(privateApi.logger, privateApi.workspaceContext);
			const result = await deps.getJson(projectDir);

			assert.equal(result, undefined);
			dartSpawn.assertCalls([]);
			flutterSpawn.assertCalls([]);
		});

		it("getJson runs dart pub deps --json for a Dart project", async () => {
			const projectDir = createTempPubPackage("my_package");
			const spawn = ChildProcessSpawnStub.dartPub({ stdout: JSON.stringify(fakePreWorkspacePubDepsJsonBasic) });

			const deps = new PubDeps(privateApi.logger, privateApi.workspaceContext);
			const result = await deps.getJson(projectDir);

			assert.deepEqual(result, fakePreWorkspacePubDepsJsonBasic);
			spawn.assertDartCalls([{ cwd: projectDir, args: ["pub", "deps", "--json"] }]);
		});

		it("getJson runs flutter pub deps --json for a Flutter project when a Flutter SDK is configured", async () => {
			const projectDir = createTempFlutterPubPackage("my_flutter_package");
			sb.stub(privateApi.workspaceContext, "sdks").value({ ...privateApi.workspaceContext.sdks, flutter: fakeFlutterSdk });
			const spawn = ChildProcessSpawnStub.flutterPub({ stdout: JSON.stringify(fakePreWorkspacePubDepsJsonBasic) });

			const deps = new PubDeps(privateApi.logger, privateApi.workspaceContext);
			const result = await deps.getJson(projectDir);

			assert.deepEqual(result, fakePreWorkspacePubDepsJsonBasic);
			spawn.assertCalls([{ cwd: projectDir, bin: path.join(fakeFlutterSdk, flutterPath), args: ["pub", "deps", "--json"] }]);
		});

		it("getJson falls back to dart pub deps --json for a Flutter project when no Flutter SDK is configured", async () => {
			const projectDir = createTempFlutterPubPackage("my_flutter_package");
			sb.stub(privateApi.workspaceContext, "sdks").value({ ...privateApi.workspaceContext.sdks, flutter: undefined });
			const spawn = ChildProcessSpawnStub.dartPub({ stdout: JSON.stringify(fakePreWorkspacePubDepsJsonBasic) });

			const deps = new PubDeps(privateApi.logger, privateApi.workspaceContext);
			const result = await deps.getJson(projectDir);

			assert.deepEqual(result, fakePreWorkspacePubDepsJsonBasic);
			spawn.assertDartCalls([{ cwd: projectDir, args: ["pub", "deps", "--json"] }]);
		});

		it("getJson trims leading banner output before the JSON payload", async () => {
			const projectDir = createTempPubPackage("my_package");
			const spawn = ChildProcessSpawnStub.dartPub({ stdout: `Welcome to Flutter!\n\n${JSON.stringify(fakePreWorkspacePubDepsJsonBasic)}` });

			const deps = new PubDeps(privateApi.logger, privateApi.workspaceContext);
			const result = await deps.getJson(projectDir);

			assert.deepEqual(result, fakePreWorkspacePubDepsJsonBasic);
			spawn.assertDartCalls([{ cwd: projectDir, args: ["pub", "deps", "--json"] }]);
		});

		it("getJson logs an error and returns undefined on non-zero exit code", async () => {
			const projectDir = createTempPubPackage("my_package");
			const loggerError = sb.spy(privateApi.logger, "error");
			const spawn = ChildProcessSpawnStub.dartPub({ exitCode: 1, stdout: "some stdout", stderr: "pub failed" });

			const deps = new PubDeps(privateApi.logger, privateApi.workspaceContext);
			const result = await deps.getJson(projectDir);

			assert.equal(result, undefined);
			spawn.assertDartCalls([{ cwd: projectDir, args: ["pub", "deps", "--json"] }]);
			assert.ok(loggerError.getCalls().some((call) => {
				const message = String(call.args[0]);
				return message.includes("returned exit code 1") && message.includes("pub failed");
			}));
		});

		it("getJson logs an error and returns undefined on invalid JSON output", async () => {
			const projectDir = createTempPubPackage("my_package");
			const loggerError = sb.spy(privateApi.logger, "error");
			const spawn = ChildProcessSpawnStub.dartPub({ stdout: "not valid json" });

			const deps = new PubDeps(privateApi.logger, privateApi.workspaceContext);
			const result = await deps.getJson(projectDir);

			assert.equal(result, undefined);
			spawn.assertDartCalls([{ cwd: projectDir, args: ["pub", "deps", "--json"] }]);
			assert.ok(loggerError.getCalls().some((call) => String(call.args[0]).includes("returned invalid JSON")));
		});

		it("getTree builds a tree for the package named in pubspec.yaml", async () => {
			const projectDir = createTempPubPackage("my_package_1");
			const spawn = ChildProcessSpawnStub.dartPub({ stdout: JSON.stringify(fakePostWorkspacePubDepsJsonSinglePackage) });

			const deps = new PubDeps(privateApi.logger, privateApi.workspaceContext);
			const tree = await deps.getTree(projectDir);

			assert.ok(tree);
			spawn.assertDartCalls([{ cwd: projectDir, args: ["pub", "deps", "--json"] }]);
			assert.equal(makeTextTree(tree), `
my_package_1 (1.2.3)
	direct dependencies:
		direct1 (1.2.3)
		direct2 (1.2.3)
		direct3 (1.2.3)
	dev dependencies:
		dev1 (1.2.3)
	transitive dependencies:
		transitive1 (1.2.3) (direct2 -> transitive1)
		transitive2 (1.2.3) (direct3 -> transitive2)
		transitive3 (1.2.3) (direct3 -> transitive2 -> transitive3)
			`.trim());
		});

		it("getTree returns undefined when getJson returns undefined", async () => {
			const projectDir = createTempPubPackage("my_package_1");
			sb.stub(privateApi.workspaceContext, "config").value({ ...privateApi.workspaceContext.config, disableAutomaticPub: true });
			const dartSpawn = ChildProcessSpawnStub.dartPub();

			const deps = new PubDeps(privateApi.logger, privateApi.workspaceContext);
			const tree = await deps.getTree(projectDir);

			assert.equal(tree, undefined);
			dartSpawn.assertCalls([]);
		});
	});
});

function makeTextTree(tree: PubDepsTree) {
	const lines: string[] = [];

	function addDeps(name: string, deps?: Array<PubDepsTreePackageDependency | PubDepsTreePackageTransitiveDependency>) {
		lines.push(`	${name}:`);
		for (const dep of deps ?? []) {
			const shortestPathSuffix = ("shortestPath" in dep) ? ` (${dep.shortestPath?.join(" -> ")})` : "";
			lines.push(`		${dep.name} (${dep.version})${shortestPathSuffix}`);
		}
	}

	for (const root of tree.roots) {
		lines.push(`${root.name} (${root.version})`);
		addDeps("direct dependencies", root.dependencies);
		addDeps("dev dependencies", root.devDependencies);
		addDeps("transitive dependencies", root.transitiveDependencies);
	}

	return lines.join("\n");
}
