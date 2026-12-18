import { strict as assert } from "assert";
import * as fs from "fs";
import * as path from "path";
import * as vs from "vscode";
import { CoverageParser } from "../../../shared/test/coverage";
import { fsPath } from "../../../shared/utils/fs";
import { getLaunchConfig, refreshTempCoverageFilePath } from "../../../shared/utils/test";
import { DartFileCoverage } from "../../../shared/vscode/coverage";
import { activate, clearTestTree, defer, fakeCancellationToken, getRandomTempFolder, helloWorldFolder, helloWorldMainLibFile, helloWorldTestMainFile, privateApi, sb, tryDelete } from "../../helpers";

describe("coverage", () => {
	beforeEach("activate", () => activate());

	it("parses line and branch data correctly", () => {
		const content = `
SF:lib\\main.dart
DA:1,1
# include a dupe with a zero to ensure that doesn't trip is up
DA:1,0
DA:2,2
DA:3,3
DA:4,0
DA:5,0
# Fake numbers because we can't use these for Dart because they exclude "branch lines"
LF:100
LH:1000
BRDA:1,0,0,0
BRDA:2,0,0,0
BRDA:4,0,0,0
BRDA:5,0,0,1
BRDA:6,0,0,0
BRDA:7,0,0,1
BRDA:8,0,0,2
end_of_record
SF:lib\\main2.dart
DA:4,0
end_of_record
		`.trim();

		const parser = new CoverageParser(privateApi.logger);
		const results = parser.parseLcovContent(content);

		assert.equal(results.length, 2);
		const result1 = results[0];
		const result2 = results[1];

		assert.equal(result1.sourceFilePath, "lib\\main.dart");
		assert.deepStrictEqual(result1.coverableLines, new Set<number>([1, 2, 3, 4, 5, 6, 7, 8]));
		assert.deepStrictEqual(result1.coveredLines, new Set<number>([1, 2, 3, 5, 7, 8]));

		assert.equal(result2.sourceFilePath, "lib\\main2.dart");
		assert.deepStrictEqual(result2.coverableLines, new Set<number>([4]));
		assert.deepStrictEqual(result2.coveredLines, new Set<number>([]));
	});

	it("handles absolute Windows file paths with colons after drive letters", () => {
		const content = `
SF:C:\\lib\\main.dart
DA:1,1
end_of_record
		`.trim();

		const parser = new CoverageParser(privateApi.logger);
		const results = parser.parseLcovContent(content);

		assert.equal(results.length, 1);
		const result1 = results[0];

		assert.equal(result1.sourceFilePath, "C:\\lib\\main.dart");
	});

	it("reads and parses an LCOV file from disk", () => {
		const tempFolder = getRandomTempFolder();
		defer("delete temp folder", () => tryDelete(tempFolder));
		const lcovPath = path.join(tempFolder, "lcov.info");
		fs.writeFileSync(lcovPath, "SF:lib/main.dart\nDA:1,1\nend_of_record\n");

		const loggerError = sb.spy(privateApi.logger, "error");
		const parser = new CoverageParser(privateApi.logger);
		const results = parser.parseLcovFile(lcovPath);

		assert.equal(loggerError.notCalled, true);
		assert.equal(results.length, 1);
		assert.equal(results[0].sourceFilePath, "lib/main.dart");
		assert.deepStrictEqual(results[0].coverableLines, new Set<number>([1]));
		assert.deepStrictEqual(results[0].coveredLines, new Set<number>([1]));
	});

	it("logs an error and returns empty results when reading a missing LCOV file", () => {
		const tempFolder = getRandomTempFolder();
		defer("delete temp folder", () => tryDelete(tempFolder));
		const missingPath = path.join(tempFolder, "missing.info");

		const loggerError = sb.spy(privateApi.logger, "error");
		const parser = new CoverageParser(privateApi.logger);
		const results = parser.parseLcovFile(missingPath);

		assert.deepStrictEqual(results, []);
		assert.equal(loggerError.calledOnce, true);
		const message = String(loggerError.firstCall.args[0]);
		assert.ok(message.startsWith(`Failed to read expected coverage file "${missingPath}": `), message);
	});

	it("ignores TN test name lines, unknown fields, and CRLF line endings", () => {
		const content = [
			"TN:my_test",
			"SF:lib/main.dart",
			"FNF:1",
			"DA:1,1,checksum",
			"BRDA:2,0,0,-",
			"BRDA:3,0,0,1",
			"end_of_record",
			"SF:lib/other.dart",
			"DA:4,0",
			"end_of_record",
			"",
		].join("\r\n");

		const loggerError = sb.spy(privateApi.logger, "error");
		const parser = new CoverageParser(privateApi.logger);
		const results = parser.parseLcovContent(content);

		assert.equal(loggerError.notCalled, true);
		assert.equal(results.length, 2);
		assert.equal(results[0].sourceFilePath, "lib/main.dart");
		assert.deepStrictEqual(results[0].coverableLines, new Set<number>([1, 2, 3]));
		assert.deepStrictEqual(results[0].coveredLines, new Set<number>([1, 3]));
		assert.equal(results[1].sourceFilePath, "lib/other.dart");
		assert.deepStrictEqual(results[1].coverableLines, new Set<number>([4]));
		assert.deepStrictEqual(results[1].coveredLines, new Set<number>([]));
	});

	it("logs an error and skips malformed lines without a colon", () => {
		const content = [
			"SF:lib/main.dart",
			"not_a_valid_lcov_line",
			"DA:1,1",
			"end_of_record",
		].join("\n");

		const loggerError = sb.spy(privateApi.logger, "error");
		const parser = new CoverageParser(privateApi.logger);
		const results = parser.parseLcovContent(content);

		assert.equal(results.length, 1);
		assert.equal(results[0].sourceFilePath, "lib/main.dart");
		assert.deepStrictEqual(results[0].coverableLines, new Set<number>([1]));
		assert.deepStrictEqual(results[0].coveredLines, new Set<number>([1]));
		assert.equal(loggerError.calledOnceWithExactly("Skipping invalid lcov record line: \"not_a_valid_lcov_line\""), true);
	});

	it("logs an error and skips records missing a source file path", () => {
		const content = [
			"TN:missing_sf",
			"DA:1,1",
			"end_of_record",
			"SF:lib/valid.dart",
			"DA:2,1",
			"end_of_record",
		].join("\n");

		const loggerError = sb.spy(privateApi.logger, "error");
		const parser = new CoverageParser(privateApi.logger);
		const results = parser.parseLcovContent(content);

		assert.equal(results.length, 1);
		assert.equal(results[0].sourceFilePath, "lib/valid.dart");
		assert.deepStrictEqual(results[0].coverableLines, new Set<number>([2]));
		assert.deepStrictEqual(results[0].coveredLines, new Set<number>([2]));
		assert.equal(loggerError.calledOnceWithExactly("Skipping coverage record due to missing source file path"), true);
	});

	describe("temp coverage file path refresh", () => {
		it("marks extension-generated coverage paths as temporary without mutating template", () => {
			const template: Record<string, unknown> = { toolArgs: ["--user-flag"] };
			const launchConfig = getLaunchConfig(
				false,
				true,
				false,
				fsPath(helloWorldTestMainFile),
				undefined,
				false,
				undefined,
				template,
				undefined,
			);

			assert.ok(launchConfig.coverageFilePath);
			assert.equal(launchConfig.coverageFileIsTemporary, true);
			assert.equal(template.coverageFilePath, undefined);
			assert.equal(template.coverageFileIsTemporary, undefined);
			assert.ok(launchConfig.toolArgs.includes("--coverage-path"));
			assert.ok(launchConfig.toolArgs.includes(launchConfig.coverageFilePath));
		});

		it("replaces temporary coverageFilePath and matching --coverage-path entries while ignoring pass-through flags", () => {
			const oldPath = "/tmp/coverage-old.lcov";
			const config = {
				coverageFileIsTemporary: true,
				coverageFilePath: oldPath,
				toolArgs: [
					"--dart-entrypoint-args",
					"--coverage-path",
					"-a",
					`--coverage-path=${oldPath}`,
					"--web-browser-flag",
					"--coverage-path",
					"--coverage-path",
					"/tmp/other.lcov",
					"--coverage-path",
					oldPath,
					`--coverage-path=${oldPath}`,
					"--",
					"--coverage-path",
					oldPath,
				],
			};

			refreshTempCoverageFilePath(config);

			const newPath = config.coverageFilePath;
			assert.ok(newPath);
			assert.notEqual(newPath, oldPath);
			assert.deepStrictEqual(config.toolArgs, [
				"--dart-entrypoint-args",
				"--coverage-path",
				"-a",
				`--coverage-path=${oldPath}`,
				"--web-browser-flag",
				"--coverage-path",
				"--coverage-path",
				"/tmp/other.lcov",
				"--coverage-path",
				newPath,
				`--coverage-path=${newPath}`,
				"--",
				"--coverage-path",
				oldPath,
			]);
		});

		it("leaves non-temporary coverageFilePath configs unchanged", () => {
			const explicitPath = "/tmp/user-coverage.lcov";
			const config = {
				coverageFilePath: explicitPath,
				toolArgs: ["--coverage-path", explicitPath],
			};

			refreshTempCoverageFilePath(config);

			assert.equal(config.coverageFilePath, explicitPath);
			assert.deepStrictEqual(config.toolArgs, ["--coverage-path", explicitPath]);
		});
	});

	describe("external test sessions", () => {
		beforeEach("clear test tree", () => clearTestTree());

		function createFakeDebugSession(sessionID: string, debugSessionID: string, coverageFilePath?: string): vs.DebugSession {
			return {
				configuration: {
					coverageFilePath,
					cwd: fsPath(helloWorldFolder),
					dartCodeDebugSessionID: debugSessionID,
					name: "External Test Session",
					request: "launch",
					type: "dart",
				},
				customRequest: () => Promise.resolve(undefined),
				getDebugProtocolBreakpoint: () => Promise.resolve(undefined),
				id: sessionID,
				name: "External Test Session",
				type: "dart",
				workspaceFolder: undefined,
			};
		}

		it("attaches coverage before ending lazily created TestRun and uses coverageProfile", async () => {
			const controller = privateApi.testController;
			assert.ok(controller);

			const tempDir = getRandomTempFolder();
			fs.mkdirSync(tempDir, { recursive: true });
			defer("Delete temp coverage dir", () => tryDelete(tempDir));
			const lcovPath = path.join(tempDir, "coverage.lcov");
			fs.writeFileSync(lcovPath, `SF:${fsPath(helloWorldMainLibFile)}\nDA:1,1\nDA:4,0\nend_of_record\n`);

			const events: string[] = [];
			let capturedRequest: vs.TestRunRequest | undefined;
			let capturedCoverage: DartFileCoverage | undefined;
			let capturedRun: vs.TestRun | undefined;
			const createTestRunOriginal = controller.controller.createTestRun.bind(controller.controller);
			sb.stub(controller.controller, "createTestRun").callsFake((request: vs.TestRunRequest, name?: string, persist?: boolean) => {
				capturedRequest = request;
				const run = createTestRunOriginal(request, name, persist);
				capturedRun = run;
				const addCoverageOriginal = run.addCoverage.bind(run);
				const endOriginal = run.end.bind(run);
				sb.stub(run, "addCoverage").callsFake((fileCoverage: vs.FileCoverage) => {
					events.push("addCoverage");
					capturedCoverage = fileCoverage as DartFileCoverage;
					addCoverageOriginal(fileCoverage);
				});
				sb.stub(run, "end").callsFake(() => {
					events.push("end");
					endOriginal();
				});
				return run;
			});

			const debugSessionID = "dbg-external-coverage";
			const dartCodeDebugSessionID = "session-external-coverage";
			const session = createFakeDebugSession(debugSessionID, dartCodeDebugSessionID, lcovPath);
			defer("Cleanup test coordinator and controller", () => {
				privateApi.testCoordinator.handleDebugSessionEnd(debugSessionID, dartCodeDebugSessionID);
				controller.handleDebugSessionEnd(session);
			});

			// Record coverage ahead of custom events (even without onDidStartDebugSession firing first).
			controller.handleDebugSessionStart(session);
			privateApi.testCoordinator.handleDebugSessionCustomEvent(debugSessionID, dartCodeDebugSessionID, "dart.testNotification", {
				suite: { id: 0, path: fsPath(helloWorldTestMainFile), platform: "vm" },
				time: 0,
				type: "suite",
			});

			privateApi.testCoordinator.handleDebugSessionEnd(debugSessionID, dartCodeDebugSessionID);
			controller.handleDebugSessionEnd(session);

			assert.equal(capturedRequest?.profile, controller.coverageProfile);
			assert.deepStrictEqual(events, ["addCoverage", "end"]);
			assert.ok(capturedCoverage);
			assert.equal(fsPath(capturedCoverage.uri), fsPath(helloWorldMainLibFile));
			assert.equal(capturedCoverage.statementCoverage.covered, 1);
			assert.equal(capturedCoverage.statementCoverage.total, 2);

			assert.ok(capturedRun && controller.coverageProfile.loadDetailedCoverage);
			const details = await controller.coverageProfile.loadDetailedCoverage(capturedRun, capturedCoverage, fakeCancellationToken);
			assert.equal(details.length, 2);
		});

		it("does not use coverageProfile for external sessions without coverageFilePath and cleans up tracked IDs", () => {
			const controller = privateApi.testController;
			assert.ok(controller);

			const capturedRequests: vs.TestRunRequest[] = [];
			const createTestRunOriginal = controller.controller.createTestRun.bind(controller.controller);
			sb.stub(controller.controller, "createTestRun").callsFake((request: vs.TestRunRequest, name?: string, persist?: boolean) => {
				capturedRequests.push(request);
				return createTestRunOriginal(request, name, persist);
			});

			const sharedSessionID = "session-reused-id";
			// First session registers coverageFilePath but ends before emitting any test event (no TestRun created).
			const coverageSession = createFakeDebugSession("dbg-cov-early-exit", sharedSessionID, "/tmp/nonexistent-coverage.lcov");
			controller.handleDebugSessionStart(coverageSession);
			controller.handleDebugSessionEnd(coverageSession);

			// Subsequent non-coverage session with the same session ID must not inherit coverageProfile.
			const nonCoverageSession = createFakeDebugSession("dbg-no-cov", sharedSessionID);
			defer("Cleanup non-coverage session", () => {
				privateApi.testCoordinator.handleDebugSessionEnd("dbg-no-cov", sharedSessionID);
				controller.handleDebugSessionEnd(nonCoverageSession);
			});
			controller.handleDebugSessionStart(nonCoverageSession);
			privateApi.testCoordinator.handleDebugSessionStart("dbg-no-cov", sharedSessionID, fsPath(helloWorldFolder));
			privateApi.testCoordinator.handleDebugSessionCustomEvent("dbg-no-cov", sharedSessionID, "dart.testNotification", {
				suite: { id: 0, path: fsPath(helloWorldTestMainFile), platform: "vm" },
				time: 0,
				type: "suite",
			});

			privateApi.testCoordinator.handleDebugSessionEnd("dbg-no-cov", sharedSessionID);
			controller.handleDebugSessionEnd(nonCoverageSession);

			assert.equal(capturedRequests.length, 1);
			assert.equal(capturedRequests[0].profile, undefined);
		});

		it("ends lazily created TestRun cleanly without adding coverage when coverageFilePath is missing", () => {
			const controller = privateApi.testController;
			assert.ok(controller);

			const tempDir = getRandomTempFolder();
			defer("Delete temp coverage dir", () => tryDelete(tempDir));
			const missingLcovPath = path.join(tempDir, "missing.lcov");

			const events: string[] = [];
			const createTestRunOriginal = controller.controller.createTestRun.bind(controller.controller);
			sb.stub(controller.controller, "createTestRun").callsFake((request: vs.TestRunRequest, name?: string, persist?: boolean) => {
				const run = createTestRunOriginal(request, name, persist);
				sb.stub(run, "addCoverage").callsFake(() => events.push("addCoverage"));
				const endOriginal = run.end.bind(run);
				sb.stub(run, "end").callsFake(() => {
					events.push("end");
					endOriginal();
				});
				return run;
			});

			const debugSessionID = "dbg-missing-cov";
			const dartCodeDebugSessionID = "session-missing-cov";
			const session = createFakeDebugSession(debugSessionID, dartCodeDebugSessionID, missingLcovPath);
			defer("Cleanup missing coverage session", () => {
				privateApi.testCoordinator.handleDebugSessionEnd(debugSessionID, dartCodeDebugSessionID);
				controller.handleDebugSessionEnd(session);
			});

			controller.handleDebugSessionStart(session);
			privateApi.testCoordinator.handleDebugSessionStart(debugSessionID, dartCodeDebugSessionID, fsPath(helloWorldFolder));
			privateApi.testCoordinator.handleDebugSessionCustomEvent(debugSessionID, dartCodeDebugSessionID, "dart.testNotification", {
				suite: { id: 0, path: fsPath(helloWorldTestMainFile), platform: "vm" },
				time: 0,
				type: "suite",
			});

			privateApi.testCoordinator.handleDebugSessionEnd(debugSessionID, dartCodeDebugSessionID);
			controller.handleDebugSessionEnd(session);

			assert.deepStrictEqual(events, ["end"]);
		});
	});
});
