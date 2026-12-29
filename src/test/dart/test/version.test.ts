import { strict as assert } from "assert";
import * as path from "path";
import * as sinon from "sinon";
import { packageTestCapabilitiesCacheTimeInMs } from "../../../shared/constants";
import { Logger, WorkspaceConfig } from "../../../shared/interfaces";
import { PackageMap } from "../../../shared/pub/package_map";
import { cachedTestCapabilities, getPackageTestCapabilitiesForDartProject } from "../../../shared/test/version";
import { WorkspaceContext } from "../../../shared/workspace";
import { defer, getRandomTempFolder, sb, tryDelete } from "../../helpers";

// Use CommonJS require so Sinon can spy on fs.readFileSync directly.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const fs = require("fs") as typeof import("fs");

describe("getPackageTestCapabilitiesForDartProject", () => {
	let logger: Logger & { error: sinon.SinonStub; info: sinon.SinonStub; warn: sinon.SinonStub };

	beforeEach(() => {
		cachedTestCapabilities.clear();
		defer("clear cachedTestCapabilities", () => cachedTestCapabilities.clear());
		logger = {
			error: sb.stub(),
			info: sb.stub(),
			warn: sb.stub(),
		};
	});

	function createWorkspaceContext(config: WorkspaceConfig = {}): WorkspaceContext {
		return new WorkspaceContext(
			{ dartSdkIsFromFlutter: false, isPreReleaseSdk: false },
			config,
			false,
			false,
			true,
			false,
			undefined,
			undefined,
		);
	}

	function createTempProject({
		packageConfig = true,
		packageGraphContent,
	}: {
		packageConfig?: boolean;
		packageGraphContent?: string;
	} = {}): string {
		const folder = getRandomTempFolder();
		defer("delete temp folder", () => tryDelete(folder));

		if (packageConfig || packageGraphContent !== undefined) {
			const dartToolDir = path.join(folder, ".dart_tool");
			fs.mkdirSync(dartToolDir, { recursive: true });
			if (packageConfig)
				fs.writeFileSync(path.join(dartToolDir, "package_config.json"), "{}");
			if (packageGraphContent !== undefined)
				fs.writeFileSync(path.join(dartToolDir, "package_graph.json"), packageGraphContent);
		}

		return folder;
	}

	it("reads valid package:test versions from package_graph.json and reflects capability thresholds", () => {
		const cases = [
			{
				supportsCoveragePackage: false,
				supportsIgnoreTimeouts: false,
				supportsLcovCoverage: false,
				supportsRunTestsByLine: false,
				version: "1.20.0",
			},
			{
				supportsCoveragePackage: false,
				supportsIgnoreTimeouts: true,
				supportsLcovCoverage: false,
				supportsRunTestsByLine: false,
				version: "1.20.1",
			},
			{
				supportsCoveragePackage: false,
				supportsIgnoreTimeouts: true,
				supportsLcovCoverage: false,
				supportsRunTestsByLine: true,
				version: "1.23.1",
			},
			{
				supportsCoveragePackage: false,
				supportsIgnoreTimeouts: true,
				supportsLcovCoverage: true,
				supportsRunTestsByLine: true,
				version: "1.27.0",
			},
			{
				supportsCoveragePackage: true,
				supportsIgnoreTimeouts: true,
				supportsLcovCoverage: true,
				supportsRunTestsByLine: true,
				version: "1.29.0",
			},
		];

		for (const expected of cases) {
			const folder = createTempProject({
				packageGraphContent: JSON.stringify({
					packages: [
						{ name: "path", version: "1.9.0" },
						{ name: "test", version: expected.version },
					],
				}),
			});

			const capabilities = getPackageTestCapabilitiesForDartProject(logger, createWorkspaceContext(), folder);

			assert.equal(capabilities.version, expected.version);
			assert.equal(capabilities.supportsIgnoreTimeouts, expected.supportsIgnoreTimeouts);
			assert.equal(capabilities.supportsRunTestsByLine, expected.supportsRunTestsByLine);
			assert.equal(capabilities.supportsLcovCoverage, expected.supportsLcovCoverage);
			assert.equal(capabilities.supportsCoveragePackage, expected.supportsCoveragePackage);
		}

		assert.equal(logger.warn.callCount, 0);
		assert.equal(logger.error.callCount, 0);
	});

	it("returns empty capabilities without reading disk or caching when supportsDartRunTest is false", () => {
		const folder = createTempProject({
			packageGraphContent: JSON.stringify({
				packages: [{ name: "test", version: "1.29.0" }],
			}),
		});
		const readFileSyncSpy = sb.spy(fs, "readFileSync");

		const disabledCapabilities = getPackageTestCapabilitiesForDartProject(
			logger,
			createWorkspaceContext({ supportsDartRunTest: false }),
			folder,
		);
		assert.equal(disabledCapabilities.version, "0.0.0");
		assert.equal(readFileSyncSpy.callCount, 0);

		const enabledCapabilities = getPackageTestCapabilitiesForDartProject(logger, createWorkspaceContext(), folder);
		assert.equal(enabledCapabilities.version, "1.29.0");
		assert.equal(readFileSyncSpy.callCount, 1);
	});

	it("returns empty capabilities without warning when no package_config.json exists", () => {
		const folder = createTempProject({ packageConfig: false });

		const capabilities = getPackageTestCapabilitiesForDartProject(logger, createWorkspaceContext(), folder);

		assert.equal(capabilities.version, "0.0.0");
		assert.equal(logger.warn.callCount, 0);
		assert.equal(logger.error.callCount, 0);
	});

	it("returns empty capabilities without warning when package_graph.json is missing", () => {
		const folder = createTempProject({ packageConfig: true });

		const capabilities = getPackageTestCapabilitiesForDartProject(logger, createWorkspaceContext(), folder);

		assert.equal(capabilities.version, "0.0.0");
		assert.equal(logger.warn.callCount, 0);
		assert.equal(logger.error.callCount, 0);
	});

	it("returns empty capabilities without warning when package_graph.json has no test version", () => {
		const graphs = [
			JSON.stringify({ packages: [{ name: "path", version: "1.9.0" }] }),
			JSON.stringify({ packages: [{ name: "test" }] }),
			JSON.stringify({}),
		];

		for (const packageGraphContent of graphs) {
			const folder = createTempProject({ packageGraphContent });

			const capabilities = getPackageTestCapabilitiesForDartProject(logger, createWorkspaceContext(), folder);

			assert.equal(capabilities.version, "0.0.0");
		}

		assert.equal(logger.warn.callCount, 0);
		assert.equal(logger.error.callCount, 0);
	});

	it("logs a warning and returns empty capabilities when package:test version is invalid semver", () => {
		const folder = createTempProject({
			packageGraphContent: JSON.stringify({
				packages: [{ name: "test", version: "not-a-semver" }],
			}),
		});

		const capabilities = getPackageTestCapabilitiesForDartProject(logger, createWorkspaceContext(), folder);

		assert.equal(capabilities.version, "0.0.0");
		assert.equal(logger.warn.callCount, 1);
		const warning = String(logger.warn.firstCall.args[0]);
		assert.ok(warning.includes("Failed to parse pkg:test version number"), warning);
		assert.ok(warning.includes("not-a-semver"), warning);
		assert.equal(logger.error.callCount, 0);
	});

	it("logs a warning and returns empty capabilities when package_graph.json cannot be parsed", () => {
		const folder = createTempProject({ packageGraphContent: "{ invalid json" });

		const capabilities = getPackageTestCapabilitiesForDartProject(logger, createWorkspaceContext(), folder);

		assert.equal(capabilities.version, "0.0.0");
		assert.equal(logger.warn.callCount, 1);
		const warning = String(logger.warn.firstCall.args[0]);
		assert.ok(warning.includes("Failed to read pkg:test version number"), warning);
		assert.equal(logger.error.callCount, 0);
	});

	it("caches by folder and shared package_config.json, expires after TTL, and clears on clear()", () => {
		const clock = sb.useFakeTimers({ shouldClearNativeTimers: true });
		defer("Restore fake timers", () => clock.restore());
		const workspaceRoot = createTempProject({
			packageGraphContent: JSON.stringify({
				packages: [{ name: "test", version: "1.28.0" }],
			}),
		});
		const pkgA = path.join(workspaceRoot, "pkg_a");
		const pkgB = path.join(workspaceRoot, "pkg_b");
		fs.mkdirSync(pkgA);
		fs.mkdirSync(pkgB);
		const packageGraphFile = path.join(workspaceRoot, ".dart_tool", "package_graph.json");
		const context = createWorkspaceContext();

		assert.equal(getPackageTestCapabilitiesForDartProject(logger, context, pkgA).version, "1.28.0");

		fs.writeFileSync(packageGraphFile, JSON.stringify({ packages: [{ name: "test", version: "1.29.0" }] }));
		const readFileSyncSpy = sb.spy(fs, "readFileSync");
		const findPackagesFileSpy = sb.spy(PackageMap, "findPackagesFile");

		// Folder cache hit avoids both package config lookup and reading package_graph.json.
		assert.equal(getPackageTestCapabilitiesForDartProject(logger, context, pkgA).version, "1.28.0");
		assert.equal(findPackagesFileSpy.callCount, 0);
		assert.equal(readFileSyncSpy.callCount, 0);

		// Sibling workspace member looks up the shared package_config.json and hits the package file cache.
		assert.equal(getPackageTestCapabilitiesForDartProject(logger, context, pkgB).version, "1.28.0");
		assert.equal(findPackagesFileSpy.callCount, 1);
		assert.equal(readFileSyncSpy.callCount, 0);

		// SimpleTimeBasedCache expires strictly after expiryTime.
		clock.tick(packageTestCapabilitiesCacheTimeInMs + 1);
		assert.equal(getPackageTestCapabilitiesForDartProject(logger, context, pkgA).version, "1.29.0");
		assert.equal(readFileSyncSpy.callCount, 1);

		fs.writeFileSync(packageGraphFile, JSON.stringify({ packages: [{ name: "test", version: "1.30.0" }] }));
		cachedTestCapabilities.clear();
		assert.equal(getPackageTestCapabilitiesForDartProject(logger, context, pkgA).version, "1.30.0");
		assert.equal(readFileSyncSpy.callCount, 2);
	});
});
