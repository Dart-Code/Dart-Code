import { strict as assert } from "assert";
import * as path from "path";
import * as vs from "vscode";
import * as constants from "../../../shared/constants";
import { TestStatus } from "../../../shared/enums";
import { Logger } from "../../../shared/interfaces";
import { nullLogger } from "../../../shared/logging";
import { TestSessionCoordinator } from "../../../shared/test/coordinator";
import { TestModel, TestSource } from "../../../shared/test/test_model";
import { GroupNotification, SuiteNotification, TestStartNotification } from "../../../shared/test_protocol";
import { DocumentCache } from "../../../shared/utils/document_cache";
import { fsPath } from "../../../shared/utils/fs";
import { activate, checkTreeNodeResults, clearTestTree, closeAllOpenFiles, defer, delay, findSuiteNode, getExpectedOutline, getPackages, helloWorldFolder, helloWorldRenameTestFile, helloWorldTestFolder, makeTestTextTree, openFile, positionOf, privateApi, sb, setTestContent } from "../../helpers";

describe("test coordinator", () => {
	before("get packages", () => getPackages());
	beforeEach("activate", () => activate());
	beforeEach("clear test tree", () => clearTestTree());

	const getMaps = (coordinator: TestSessionCoordinator) => coordinator as unknown as {
		owningDebugSessions: DocumentCache<{ debugSessionID: string, suitePath: string }>;
		debugSessionLookups: Record<string, unknown>;
		suiteOutlineVisitors: DocumentCache<unknown>;
		groupRawNames: Record<string, unknown>;
		phantomGroupParents: Record<string, unknown>;
	};

	/** Builds a `testStart` notification with `suiteUri` as `root_url` and defaults `url`/root position to the test location. */
	function makeTestStart(suiteUri: string, id: number, name: string, groupIDs: number[], line: number, column: number, url = suiteUri, rootLine = line, rootColumn = column) {
		return {
			test: {
				column,
				groupIDs,
				id,
				line,
				name,
				root_column: rootColumn, // eslint-disable-line camelcase
				root_line: rootLine, // eslint-disable-line camelcase
				root_url: suiteUri, // eslint-disable-line camelcase
				suiteID: 0,
				url,
			},
			time: id,
			type: "testStart",
		};
	}

	it("hides an in-progress suite load node if the session ends before testDone", async () => {
		await openFile(helloWorldRenameTestFile);
		await setTestContent(`
import "package:test/test.dart";

void main() => test("test 1", () {});
		`);

		await getExpectedOutline();
		privateApi.testDiscoverer.forceUpdate(helloWorldRenameTestFile);

		const suitePath = fsPath(helloWorldRenameTestFile);
		const coordinator = privateApi.testCoordinator;
		const sessionID = "session-interrupted-load";
		const debugSessionID = "dbg-interrupted-load";
		defer("End test coordinator session", () => {
			coordinator.handleDebugSessionEnd(debugSessionID, sessionID);
			privateApi.testController?.handleDebugSessionEnd({ configuration: { dartCodeDebugSessionID: sessionID } } as unknown as vs.DebugSession);
		});

		coordinator.handleDebugSessionStart(debugSessionID, sessionID, fsPath(helloWorldFolder));
		coordinator.handleDebugSessionCustomEvent(debugSessionID, sessionID, "dart.testNotification", {
			suite: { id: 0, path: suitePath, platform: "vm" },
			time: 0,
			type: "suite",
		});
		coordinator.handleDebugSessionCustomEvent(debugSessionID, sessionID, "dart.testNotification", {
			test: { groupIDs: [], id: 1, name: `loading ${suitePath}`, suiteID: 0 },
			time: 1,
			type: "testStart",
		});
		assert.ok(makeTestTextTree({ uriFilter: helloWorldRenameTestFile }).join("\n").includes("Loading..."));

		coordinator.handleDebugSessionEnd(debugSessionID, sessionID);
		privateApi.testController?.handleDebugSessionEnd({ configuration: { dartCodeDebugSessionID: sessionID } } as unknown as vs.DebugSession);
		checkTreeNodeResults(makeTestTextTree({ uriFilter: helloWorldRenameTestFile }).join("\n"), `
hello_world
    test/rename_test.dart [0/1 passed] Unknown
        test 1 Unknown
		`);
	});

	it("cleans up remaining suites and session maps without throwing when a suite is deleted mid-run", () => {
		const model = new TestModel(nullLogger, privateApi.workspaceContext, { dynamicTestTracking: false, showSkippedTests: true }, () => [], () => undefined);
		const coordinator = new TestSessionCoordinator(nullLogger, model, { getOutlineFor: () => undefined });
		defer("Dispose test coordinator", () => coordinator.dispose());
		const maps = getMaps(coordinator);

		const cwd = fsPath(helloWorldFolder);
		const deletedSuitePath = path.join(fsPath(helloWorldTestFolder), "deleted_test.dart");
		const deletedDir = path.join(fsPath(helloWorldTestFolder), "deleted_dir");
		const dirDeletedSuitePath = path.join(deletedDir, "nested_test.dart");
		const remainingSuitePath = path.join(fsPath(helloWorldTestFolder), "remaining_test.dart");

		// Pre-populate a dynamic Result test on the remaining suite so suiteDone must prune it.
		const remainingSuite = model.suiteDiscovered("prior-session", remainingSuitePath);
		model.testDiscovered("prior-session", remainingSuitePath, TestSource.Result, 1, "stale dynamic", undefined, remainingSuitePath, undefined, undefined, false);
		model.flagSuiteStart(remainingSuite, true);

		const sessionID = "session-deleted-suite";
		const debugSessionID = "dbg-deleted-suite";
		coordinator.handleDebugSessionStart(debugSessionID, sessionID, cwd);
		for (const evt of [
			{ suite: { id: 0, path: deletedSuitePath, platform: "vm" }, time: 0, type: "suite" },
			{ suite: { id: 1, path: dirDeletedSuitePath, platform: "vm" }, time: 1, type: "suite" },
			{ suite: { id: 2, path: remainingSuitePath, platform: "vm" }, time: 2, type: "suite" },
			{ group: { id: 10, name: "", parentID: undefined, suiteID: 2, testCount: 1 }, time: 3, type: "group" },
			{ test: { groupIDs: [], id: 11, name: `loading ${remainingSuitePath}`, suiteID: 2 }, time: 4, type: "testStart" },
			{ test: { groupIDs: [10], id: 12, name: "still running", suiteID: 2 }, time: 5, type: "testStart" },
		])
			coordinator.handleDebugSessionCustomEvent(debugSessionID, sessionID, "dart.testNotification", evt);

		assert.ok(sessionID in maps.debugSessionLookups);
		assert.ok(sessionID in maps.groupRawNames);
		assert.ok(sessionID in maps.phantomGroupParents);
		assert.ok(maps.suiteOutlineVisitors.hasForPath(deletedSuitePath));
		assert.ok(maps.suiteOutlineVisitors.hasForPath(dirDeletedSuitePath));
		assert.ok(maps.suiteOutlineVisitors.hasForPath(remainingSuitePath));

		// Delete both an individual suite file and a parent directory mid-run.
		model.clearSuiteOrDirectory(deletedSuitePath);
		model.clearSuiteOrDirectory(deletedDir);

		assert.doesNotThrow(() => coordinator.handleDebugSessionEnd(debugSessionID, sessionID));

		// Remaining suite still went through suiteDone cleanup.
		const remainingTests = remainingSuite.getAllTests();
		const staleTest = remainingTests.find((t) => t.name === "stale dynamic");
		const runningTest = remainingTests.find((t) => t.name === "still running");
		const loadingTest = remainingTests.find((t) => t.isSyntheticLoadingTest);
		assert.equal(staleTest, undefined);
		assert.equal(runningTest?.status, TestStatus.Unknown);
		assert.equal(loadingTest?.hidden, true);

		assert.equal(maps.owningDebugSessions.size, 0);
		assert.equal(maps.suiteOutlineVisitors.size, 0);
		assert.deepStrictEqual(Object.keys(maps.debugSessionLookups), []);
		assert.deepStrictEqual(Object.keys(maps.groupRawNames), []);
		assert.deepStrictEqual(Object.keys(maps.phantomGroupParents), []);

		// Ended session's cwd must no longer be used for normalization.
		const relSuiteEvt: SuiteNotification = {
			suite: { id: 9, path: "test/rel_test.dart", platform: "vm" },
			time: 9,
			type: "suite",
		};
		const normalized = coordinator.normalizeNotification(sessionID, relSuiteEvt) as SuiteNotification;
		assert.equal(normalized.suite.path, "test/rel_test.dart");

		// Ended session's phantom group ID (10) must not remap a later group in a reused session ID.
		coordinator.handleDebugSessionStart("dbg-reused", sessionID, cwd);
		for (const evt of [
			{ suite: { id: 0, path: remainingSuitePath, platform: "vm" }, time: 10, type: "suite" },
			{ group: { id: 10, name: "real group", parentID: undefined, suiteID: 0, testCount: 1 }, time: 11, type: "group" },
			{ test: { groupIDs: [10], id: 13, name: "real group child", suiteID: 0 }, time: 12, type: "testStart" },
		])
			coordinator.handleDebugSessionCustomEvent("dbg-reused", sessionID, "dart.testNotification", evt);
		const reusedChild = remainingSuite.getCurrentTest(sessionID, 13);
		assert.equal(reusedChild?.parent?.label, "real group");

		coordinator.handleDebugSessionEnd("dbg-reused", sessionID);
		assert.equal(maps.owningDebugSessions.size, 0);
		assert.equal(maps.suiteOutlineVisitors.size, 0);
		assert.deepStrictEqual(Object.keys(maps.debugSessionLookups), []);
		assert.deepStrictEqual(Object.keys(maps.groupRawNames), []);
		assert.deepStrictEqual(Object.keys(maps.phantomGroupParents), []);
	});

	it("cleans up untagged and non-test sessions and preserves suites owned by another session", () => {
		const model = new TestModel(nullLogger, privateApi.workspaceContext, { dynamicTestTracking: false, showSkippedTests: true }, () => [], () => undefined);
		const coordinator = new TestSessionCoordinator(nullLogger, model, { getOutlineFor: () => undefined });
		defer("Dispose test coordinator", () => coordinator.dispose());
		const maps = getMaps(coordinator);

		const cwd = fsPath(helloWorldFolder);
		const untaggedSuitePath = path.join(fsPath(helloWorldTestFolder), "untagged_test.dart");
		const sharedSuitePath = path.join(fsPath(helloWorldTestFolder), "shared_test.dart");

		// Untagged session (undefined dartCodeDebugSessionID) normalizes its key on end too.
		const untaggedKey = "untagged-session-dbg-untagged";
		coordinator.handleDebugSessionStart("dbg-untagged", undefined, cwd);
		coordinator.handleDebugSessionCustomEvent("dbg-untagged", undefined, "dart.testNotification", {
			suite: { id: 0, path: untaggedSuitePath, platform: "vm" },
			time: 0,
			type: "suite",
		});
		coordinator.handleDebugSessionCustomEvent("dbg-untagged", undefined, "dart.testNotification", {
			group: { id: 5, name: "", parentID: undefined, suiteID: 0, testCount: 1 },
			time: 1,
			type: "group",
		});
		assert.ok(untaggedKey in maps.debugSessionLookups);
		assert.ok(untaggedKey in maps.groupRawNames);
		assert.ok(untaggedKey in maps.phantomGroupParents);
		coordinator.handleDebugSessionEnd("dbg-untagged", undefined);
		assert.equal(untaggedKey in maps.debugSessionLookups, false);
		assert.equal(untaggedKey in maps.groupRawNames, false);
		assert.equal(untaggedKey in maps.phantomGroupParents, false);
		assert.equal(maps.owningDebugSessions.hasForPath(untaggedSuitePath), false);
		assert.equal(maps.suiteOutlineVisitors.hasForPath(untaggedSuitePath), false);

		// Non-test session lookup is also removed on end.
		coordinator.handleDebugSessionStart("dbg-non-test", "session-non-test", cwd);
		assert.ok("session-non-test" in maps.debugSessionLookups);
		coordinator.handleDebugSessionEnd("dbg-non-test", "session-non-test");
		assert.equal("session-non-test" in maps.debugSessionLookups, false);

		// Concurrent ownership: ending session A must not remove suiteOutlineVisitors owned by session B.
		coordinator.handleDebugSessionStart("dbg-a", "session-a", cwd);
		coordinator.handleDebugSessionCustomEvent("dbg-a", "session-a", "dart.testNotification", {
			suite: { id: 0, path: sharedSuitePath, platform: "vm" },
			time: 0,
			type: "suite",
		});
		coordinator.handleDebugSessionStart("dbg-b", "session-b", cwd);
		coordinator.handleDebugSessionCustomEvent("dbg-b", "session-b", "dart.testNotification", {
			suite: { id: 0, path: sharedSuitePath, platform: "vm" },
			time: 1,
			type: "suite",
		});

		coordinator.handleDebugSessionEnd("dbg-a", "session-a");
		assert.equal("session-a" in maps.debugSessionLookups, false);
		assert.equal(maps.owningDebugSessions.getForPath(sharedSuitePath)?.debugSessionID, "dbg-b");
		assert.ok(maps.suiteOutlineVisitors.hasForPath(sharedSuitePath));

		coordinator.handleDebugSessionEnd("dbg-b", "session-b");
		assert.equal(maps.owningDebugSessions.size, 0);
		assert.equal(maps.suiteOutlineVisitors.size, 0);
		assert.deepStrictEqual(Object.keys(maps.debugSessionLookups), []);
		assert.deepStrictEqual(Object.keys(maps.groupRawNames), []);
		assert.deepStrictEqual(Object.keys(maps.phantomGroupParents), []);
	});

	it("keys owningDebugSessions by canonical suiteData.path when Windows directory casing differs", () => {
		sb.stub(constants, "isWin").value(true);
		const model = new TestModel(nullLogger, privateApi.workspaceContext, { dynamicTestTracking: false, showSkippedTests: true }, () => [], () => undefined);
		const suiteDoneSpy = sb.spy(model, "suiteDone");
		const suiteStartedSpy = sb.spy(model, "suiteStarted");
		const coordinator = new TestSessionCoordinator(nullLogger, model, { getOutlineFor: () => undefined });
		defer("Dispose test coordinator", () => coordinator.dispose());
		const maps = getMaps(coordinator);

		const canonicalSuitePath = "C:\\Work\\test\\foo_test.dart";
		const upperSuitePath = "C:\\WORK\\test\\foo_test.dart";
		model.suiteDiscovered("prior-session", canonicalSuitePath);

		coordinator.handleDebugSessionStart("dbg-casing-1", "session-casing-1", "c:/work");
		coordinator.handleDebugSessionCustomEvent("dbg-casing-1", "session-casing-1", "dart.testNotification", {
			suite: { id: 0, path: "test/foo_test.dart", platform: "vm" },
			time: 0,
			type: "suite",
		});

		assert.equal(maps.owningDebugSessions.size, 1);
		assert.equal(maps.owningDebugSessions.getForPath(canonicalSuitePath)?.debugSessionID, "dbg-casing-1");
		assert.equal(maps.owningDebugSessions.getForPath(canonicalSuitePath)?.suitePath, canonicalSuitePath);
		assert.equal(maps.suiteOutlineVisitors.size, 1);
		assert.ok(maps.suiteOutlineVisitors.hasForPath(canonicalSuitePath));
		const session1Visitor = maps.suiteOutlineVisitors.getForPath(canonicalSuitePath);

		// A second session with different directory casing must overwrite the canonical entry rather than accumulating duplicates.
		coordinator.handleDebugSessionStart("dbg-casing-2", "session-casing-2", undefined);
		coordinator.handleDebugSessionCustomEvent("dbg-casing-2", "session-casing-2", "dart.testNotification", {
			suite: { id: 0, path: upperSuitePath, platform: "vm" },
			time: 1,
			type: "suite",
		});

		assert.deepStrictEqual(suiteStartedSpy.args, [["session-casing-1", canonicalSuitePath], ["session-casing-2", canonicalSuitePath]]);
		const session2Visitor = maps.suiteOutlineVisitors.getForPath(canonicalSuitePath);
		assert.ok(session1Visitor);
		assert.ok(session2Visitor);
		assert.notEqual(session2Visitor, session1Visitor);
		assert.equal(maps.owningDebugSessions.size, 1);
		assert.equal(maps.owningDebugSessions.getForPath(canonicalSuitePath)?.debugSessionID, "dbg-casing-2");
		assert.equal(maps.owningDebugSessions.getForPath(upperSuitePath)?.debugSessionID, "dbg-casing-2");
		assert.equal(maps.suiteOutlineVisitors.size, 1);
		assert.ok(maps.suiteOutlineVisitors.hasForPath(upperSuitePath));

		// Ending the superseded session must leave the canonical suite owned by session 2 untouched.
		coordinator.handleDebugSessionEnd("dbg-casing-1", "session-casing-1");
		assert.equal(suiteDoneSpy.callCount, 0);
		assert.equal(maps.owningDebugSessions.size, 1);
		assert.equal(maps.owningDebugSessions.getForPath(canonicalSuitePath)?.debugSessionID, "dbg-casing-2");
		assert.equal(maps.suiteOutlineVisitors.getForPath(canonicalSuitePath), session2Visitor);
		assert.equal(maps.suiteOutlineVisitors.size, 1);
		assert.ok(maps.suiteOutlineVisitors.hasForPath(canonicalSuitePath));

		// Ending the owning session must clear both maps and call suiteDone with the canonical path.
		coordinator.handleDebugSessionEnd("dbg-casing-2", "session-casing-2");
		assert.equal(suiteDoneSpy.callCount, 1);
		assert.deepStrictEqual(suiteDoneSpy.firstCall.args, ["session-casing-2", canonicalSuitePath]);
		assert.equal(maps.owningDebugSessions.size, 0);
		assert.equal(maps.suiteOutlineVisitors.size, 0);
		assert.deepStrictEqual(Object.keys(maps.debugSessionLookups), []);
	});

	it("cleans up mid-run suite deletion with mismatched Windows casing (single session)", () => {
		sb.stub(constants, "isWin").value(true);
		const model = new TestModel(nullLogger, privateApi.workspaceContext, { dynamicTestTracking: false, showSkippedTests: true }, () => [], () => undefined);
		const coordinator = new TestSessionCoordinator(nullLogger, model, { getOutlineFor: () => undefined });
		defer("Dispose test coordinator", () => coordinator.dispose());
		const maps = getMaps(coordinator);

		const canonicalSuitePath = "C:\\Work\\test\\foo_test.dart";
		const lowerSuitePath = "C:\\work\\test\\foo_test.dart";
		model.suiteDiscovered("prior-session", canonicalSuitePath);

		coordinator.handleDebugSessionStart("dbg-1", "session-1", "C:\\Work");
		coordinator.handleDebugSessionCustomEvent("dbg-1", "session-1", "dart.testNotification", {
			suite: { id: 0, path: lowerSuitePath, platform: "vm" },
			time: 0,
			type: "suite",
		});

		model.clearSuiteOrDirectory(canonicalSuitePath);

		assert.doesNotThrow(() => coordinator.handleDebugSessionEnd("dbg-1", "session-1"));
		assert.equal(maps.owningDebugSessions.size, 0);
		assert.equal(maps.suiteOutlineVisitors.size, 0);
	});

	it("does not end a concurrent session's suite when a deleted suite's prior session ends with different Windows casing", () => {
		sb.stub(constants, "isWin").value(true);
		const model = new TestModel(nullLogger, privateApi.workspaceContext, { dynamicTestTracking: false, showSkippedTests: true }, () => [], () => undefined);
		const suiteDoneSpy = sb.spy(model, "suiteDone");
		const coordinator = new TestSessionCoordinator(nullLogger, model, { getOutlineFor: () => undefined });
		defer("Dispose test coordinator", () => coordinator.dispose());
		const maps = getMaps(coordinator);

		const canonicalSuitePath = "C:\\Work\\test\\foo_test.dart";
		const lowerSuitePath = "C:\\work\\test\\foo_test.dart";
		model.suiteDiscovered("prior-session", canonicalSuitePath);

		coordinator.handleDebugSessionStart("dbg-1", "session-1", "C:\\Work");
		coordinator.handleDebugSessionCustomEvent("dbg-1", "session-1", "dart.testNotification", {
			suite: { id: 0, path: canonicalSuitePath, platform: "vm" },
			time: 0,
			type: "suite",
		});

		model.clearSuiteOrDirectory(canonicalSuitePath);

		coordinator.handleDebugSessionStart("dbg-2", "session-2", "C:\\work");
		coordinator.handleDebugSessionCustomEvent("dbg-2", "session-2", "dart.testNotification", {
			suite: { id: 0, path: lowerSuitePath, platform: "vm" },
			time: 1,
			type: "suite",
		});
		coordinator.handleDebugSessionCustomEvent("dbg-2", "session-2", "dart.testNotification", {
			test: { groupIDs: [], id: 1, name: "still running", suiteID: 0 },
			time: 2,
			type: "testStart",
		});

		coordinator.handleDebugSessionEnd("dbg-1", "session-1");
		assert.equal(suiteDoneSpy.callCount, 0);
		const runningTest = model.suites.getForPath(lowerSuitePath)?.getCurrentTest("session-2", 1);
		assert.equal(runningTest?.status, TestStatus.Running);
		assert.equal(maps.owningDebugSessions.size, 1);
		assert.equal(maps.suiteOutlineVisitors.size, 1);

		coordinator.handleDebugSessionEnd("dbg-2", "session-2");
		assert.equal(suiteDoneSpy.callCount, 1);
		assert.deepStrictEqual(suiteDoneSpy.firstCall.args, ["session-2", lowerSuitePath]);
		assert.equal(model.suites.getForPath(lowerSuitePath)?.getCurrentTest("session-2", 1)?.status, TestStatus.Unknown);
		assert.equal(maps.owningDebugSessions.size, 0);
		assert.equal(maps.suiteOutlineVisitors.size, 0);
	});

	it("handles non-Windows case-sensitive suite paths separately", () => {
		sb.stub(constants, "isWin").value(false);
		const model = new TestModel(nullLogger, privateApi.workspaceContext, { dynamicTestTracking: false, showSkippedTests: true }, () => [], () => undefined);
		const suiteDoneSpy = sb.spy(model, "suiteDone");
		const coordinator = new TestSessionCoordinator(nullLogger, model, { getOutlineFor: () => undefined });
		defer("Dispose test coordinator", () => coordinator.dispose());
		const maps = getMaps(coordinator);

		const upperSuitePath = "/Work/test/foo_test.dart";
		const lowerSuitePath = "/work/test/foo_test.dart";

		coordinator.handleDebugSessionStart("dbg-1", "session-1", "/Work");
		coordinator.handleDebugSessionCustomEvent("dbg-1", "session-1", "dart.testNotification", {
			suite: { id: 0, path: upperSuitePath, platform: "vm" },
			time: 0,
			type: "suite",
		});

		coordinator.handleDebugSessionStart("dbg-2", "session-2", "/work");
		coordinator.handleDebugSessionCustomEvent("dbg-2", "session-2", "dart.testNotification", {
			suite: { id: 0, path: lowerSuitePath, platform: "vm" },
			time: 1,
			type: "suite",
		});

		assert.equal(maps.owningDebugSessions.size, 2);
		assert.equal(maps.suiteOutlineVisitors.size, 2);

		coordinator.handleDebugSessionEnd("dbg-1", "session-1");
		assert.equal(suiteDoneSpy.callCount, 1);
		assert.deepStrictEqual(suiteDoneSpy.firstCall.args, ["session-1", upperSuitePath]);
		assert.equal(maps.owningDebugSessions.hasForPath(upperSuitePath), false);
		assert.equal(maps.owningDebugSessions.hasForPath(lowerSuitePath), true);
		assert.equal(maps.suiteOutlineVisitors.hasForPath(upperSuitePath), false);
		assert.equal(maps.suiteOutlineVisitors.hasForPath(lowerSuitePath), true);
		assert.equal(maps.owningDebugSessions.size, 1);
		assert.equal(maps.suiteOutlineVisitors.size, 1);

		coordinator.handleDebugSessionEnd("dbg-2", "session-2");
		assert.equal(suiteDoneSpy.callCount, 2);
		assert.deepStrictEqual(suiteDoneSpy.secondCall.args, ["session-2", lowerSuitePath]);
		assert.equal(maps.owningDebugSessions.size, 0);
		assert.equal(maps.suiteOutlineVisitors.size, 0);
	});

	it("surfaces out-of-band suite load errors emitted after initial hidden testDone", async () => {
		await openFile(helloWorldRenameTestFile);
		await setTestContent(`
import "package:test/test.dart";

void main() => test("test 1", () {});
		`);

		await getExpectedOutline();
		privateApi.testDiscoverer.forceUpdate(helloWorldRenameTestFile);

		const suitePath = fsPath(helloWorldRenameTestFile);
		const coordinator = privateApi.testCoordinator;
		const controller = privateApi.testController!;
		const createTestRunOriginal = controller.controller.createTestRun.bind(controller.controller);
		let erroredSpy: ReturnType<typeof sb.spy> | undefined;
		let appendOutputSpy: ReturnType<typeof sb.spy> | undefined;
		sb.stub(controller.controller, "createTestRun").callsFake((...args: Parameters<typeof controller.controller.createTestRun>) => {
			const run = createTestRunOriginal(...args);
			erroredSpy = sb.spy(run, "errored");
			appendOutputSpy = sb.spy(run, "appendOutput");
			return run;
		});

		const sessionID = "session-oob";
		const debugSessionID = "dbg-1";
		defer("End test coordinator session", () => {
			coordinator.handleDebugSessionEnd(debugSessionID, sessionID);
			privateApi.testController?.handleDebugSessionEnd({ configuration: { dartCodeDebugSessionID: sessionID } } as unknown as vs.DebugSession);
		});

		coordinator.handleDebugSessionStart(debugSessionID, sessionID, fsPath(helloWorldFolder));
		coordinator.handleDebugSessionCustomEvent(debugSessionID, sessionID, "dart.testNotification", {
			suite: { id: 0, path: suitePath, platform: "vm" },
			time: 0,
			type: "suite",
		});
		const rawStartName = `loading ${suitePath}`;
		const startEvt = {
			test: { groupIDs: [], id: 1, name: rawStartName, suiteID: 0 },
			time: 1,
			type: "testStart",
		};
		coordinator.handleDebugSessionCustomEvent(debugSessionID, sessionID, "dart.testNotification", startEvt);
		assert.equal(startEvt.test.name, rawStartName, "shared notification payload should not be mutated");

		coordinator.handleDebugSessionCustomEvent(debugSessionID, sessionID, "dart.testNotification", {
			hidden: true,
			result: "success",
			skipped: false,
			testID: 1,
			time: 2,
			type: "testDone",
		});
		// Output emitted for a loading test goes to TestRun without a TestItem so the hidden node is not added to Test Results.
		coordinator.handleDebugSessionCustomEvent(debugSessionID, sessionID, "dart.testNotification", {
			message: "late print message",
			messageType: "print",
			testID: 1,
			time: 3,
			type: "print",
		});
		assert.equal(appendOutputSpy?.callCount, 1);
		assert.equal(appendOutputSpy?.firstCall.args[2], undefined);

		coordinator.handleDebugSessionCustomEvent(debugSessionID, sessionID, "dart.testNotification", {
			error: "Exception: async main error",
			isFailure: false,
			stackTrace: "stack",
			testID: 1,
			time: 4,
			type: "error",
		});
		// Follow-up errors after the node is already unhidden should also stream to TestRun.
		coordinator.handleDebugSessionCustomEvent(debugSessionID, sessionID, "dart.testNotification", {
			error: "Exception: second async error",
			isFailure: false,
			stackTrace: "stack2",
			testID: 1,
			time: 5,
			type: "error",
		});
		coordinator.handleDebugSessionEnd(debugSessionID, sessionID);
		privateApi.testController?.handleDebugSessionEnd({ configuration: { dartCodeDebugSessionID: sessionID } } as unknown as vs.DebugSession);

		assert.equal(erroredSpy?.callCount, 1);
		assert.equal((erroredSpy?.firstCall.args[0] as vs.TestItem).label, "Failed to load");
		const message = erroredSpy?.firstCall.args[1] as vs.TestMessage;
		const messageText = typeof message.message === "string" ? message.message : message.message.value;
		assert.ok(messageText.includes("late print message"));
		assert.ok(messageText.includes("async main error"));
		assert.equal(appendOutputSpy?.getCalls().every((c) => c.args[2] === undefined), true);
		const runOutput = appendOutputSpy?.getCalls().map((c) => String(c.args[0])).join("") ?? "";
		assert.equal(runOutput.split("late print message").length - 1, 1, runOutput);
		assert.ok(runOutput.includes("async main error"), runOutput);
		assert.ok(runOutput.includes("second async error"), runOutput);
		checkTreeNodeResults(makeTestTextTree({ uriFilter: helloWorldRenameTestFile }).join("\n"), `
hello_world
    test/rename_test.dart [0/1 passed] Failed
        test 1 Unknown
        Failed to load Failed
		`);
	});

	it("surfaces out-of-band (setUpAll) errors emitted after initial passing testDone", async () => {
		await openFile(helloWorldRenameTestFile);
		await setTestContent(`
import "package:test/test.dart";

void main() => test("test 1", () {});
		`.trim());

		await getExpectedOutline();
		privateApi.testDiscoverer.forceUpdate(helloWorldRenameTestFile);

		const suitePath = fsPath(helloWorldRenameTestFile);
		const utilsPath = path.join(fsPath(helloWorldTestFolder), "utils.dart");
		const suiteUri = vs.Uri.file(suitePath).toString();
		const utilsUri = vs.Uri.file(utilsPath).toString();
		const coordinator = privateApi.testCoordinator;
		const controller = privateApi.testController!;
		const createTestRunOriginal = controller.controller.createTestRun.bind(controller.controller);
		let erroredSpy: ReturnType<typeof sb.spy> | undefined;
		let failedSpy: ReturnType<typeof sb.spy> | undefined;
		let appendOutputSpy: ReturnType<typeof sb.spy> | undefined;
		sb.stub(controller.controller, "createTestRun").callsFake((...args: Parameters<typeof controller.controller.createTestRun>) => {
			const run = createTestRunOriginal(...args);
			erroredSpy = sb.spy(run, "errored");
			failedSpy = sb.spy(run, "failed");
			appendOutputSpy = sb.spy(run, "appendOutput");
			return run;
		});

		const sessionID = "session-oob-setupall";
		const debugSessionID = "dbg-oob-setupall";
		defer("End test coordinator session", () => {
			coordinator.handleDebugSessionEnd(debugSessionID, sessionID);
			privateApi.testController?.handleDebugSessionEnd({ configuration: { dartCodeDebugSessionID: sessionID } } as unknown as vs.DebugSession);
		});

		coordinator.handleDebugSessionStart(debugSessionID, sessionID, fsPath(helloWorldFolder));
		coordinator.handleDebugSessionCustomEvent(debugSessionID, sessionID, "dart.testNotification", {
			suite: { id: 0, path: suitePath, platform: "vm" },
			time: 0,
			type: "suite",
		});
		coordinator.handleDebugSessionCustomEvent(debugSessionID, sessionID, "dart.testNotification", {
			test: {
				column: 3,
				groupIDs: [],
				id: 1,
				line: 4,
				name: "(setUpAll)",
				root_column: 3, // eslint-disable-line camelcase
				root_line: 3, // eslint-disable-line camelcase
				root_url: suiteUri, // eslint-disable-line camelcase
				suiteID: 0,
				url: utilsUri,
			},
			time: 1,
			type: "testStart",
		});

		coordinator.handleDebugSessionCustomEvent(debugSessionID, sessionID, "dart.testNotification", {
			hidden: true,
			result: "success",
			skipped: false,
			testID: 1,
			time: 2,
			type: "testDone",
		});
		checkTreeNodeResults(makeTestTextTree({ uriFilter: helloWorldRenameTestFile }).join("\n"), `
hello_world
    test/rename_test.dart [0/1 passed] Unknown
        test 1 Unknown
        (setUpAll) Passed (utils.dart)
		`);

		coordinator.handleDebugSessionCustomEvent(debugSessionID, sessionID, "dart.testNotification", {
			message: "late setUpAll print",
			messageType: "print",
			testID: 1,
			time: 3,
			type: "print",
		});
		assert.equal(appendOutputSpy?.callCount, 1);

		coordinator.handleDebugSessionCustomEvent(debugSessionID, sessionID, "dart.testNotification", {
			error: "Exception: async setUpAll error",
			isFailure: true,
			stackTrace: "stack",
			testID: 1,
			time: 4,
			type: "error",
		});
		coordinator.handleDebugSessionCustomEvent(debugSessionID, sessionID, "dart.testNotification", {
			error: "Exception: second setUpAll error",
			isFailure: false,
			stackTrace: "stack2",
			testID: 1,
			time: 5,
			type: "error",
		});
		coordinator.handleDebugSessionEnd(debugSessionID, sessionID);
		privateApi.testController?.handleDebugSessionEnd({ configuration: { dartCodeDebugSessionID: sessionID } } as unknown as vs.DebugSession);

		assert.equal(erroredSpy?.callCount, 0);
		assert.equal(failedSpy?.callCount, 1);
		assert.equal((failedSpy?.firstCall.args[0] as vs.TestItem).label, "(setUpAll)");
		const message = failedSpy?.firstCall.args[1] as vs.TestMessage;
		const messageText = typeof message.message === "string" ? message.message : message.message.value;
		assert.ok(messageText.includes("late setUpAll print"));
		assert.ok(messageText.includes("async setUpAll error"));
		const runOutput = appendOutputSpy?.getCalls().map((c) => String(c.args[0])).join("") ?? "";
		assert.equal(runOutput.split("late setUpAll print").length - 1, 1, runOutput);
		assert.ok(runOutput.includes("async setUpAll error"), runOutput);
		assert.ok(runOutput.includes("second setUpAll error"), runOutput);
		checkTreeNodeResults(makeTestTextTree({ uriFilter: helloWorldRenameTestFile }).join("\n"), `
hello_world
    test/rename_test.dart [0/1 passed] Failed
        test 1 Unknown
        (setUpAll) Failed (utils.dart)
		`);
	});

	it("resolves group-scoped (setUpAll) to its declaration file while keeping user tests at root_url", async () => {
		await openFile(helloWorldRenameTestFile);
		await setTestContent(`
import "package:test/test.dart";

void main() {
  group("my group", () {
    test("calls (setUpAll)", () {});
  });
}
		`.trim());

		await getExpectedOutline();
		privateApi.testDiscoverer.forceUpdate(helloWorldRenameTestFile);

		const suitePath = fsPath(helloWorldRenameTestFile);
		const utilsPath = path.join(fsPath(helloWorldTestFolder), "utils.dart");
		const suiteUri = vs.Uri.file(suitePath).toString();
		const utilsUri = vs.Uri.file(utilsPath).toString();
		const coordinator = privateApi.testCoordinator;
		const sessionID = "session-group-setupall-location";
		const debugSessionID = "dbg-group-setupall-location";
		defer("End test coordinator session", () => {
			coordinator.handleDebugSessionEnd(debugSessionID, sessionID);
			privateApi.testController?.handleDebugSessionEnd({ configuration: { dartCodeDebugSessionID: sessionID } } as unknown as vs.DebugSession);
		});

		coordinator.handleDebugSessionStart(debugSessionID, sessionID, fsPath(helloWorldFolder));
		coordinator.handleDebugSessionCustomEvent(debugSessionID, sessionID, "dart.testNotification", {
			suite: { id: 0, path: path.relative(fsPath(helloWorldFolder), suitePath), platform: "vm" },
			time: 0,
			type: "suite",
		});
		coordinator.handleDebugSessionCustomEvent(debugSessionID, sessionID, "dart.testNotification", {
			group: { id: 2, name: "", parentID: undefined, suiteID: 0, testCount: 2 },
			time: 1,
			type: "group",
		});
		coordinator.handleDebugSessionCustomEvent(debugSessionID, sessionID, "dart.testNotification", {
			group: { column: 3, id: 4, line: 4, name: "my group", parentID: 2, suiteID: 0, testCount: 2, url: suiteUri },
			time: 2,
			type: "group",
		});
		coordinator.handleDebugSessionCustomEvent(debugSessionID, sessionID, "dart.testNotification", {
			test: {
				column: 3,
				groupIDs: [2, 4],
				id: 5,
				line: 4,
				name: "my group (setUpAll)",
				root_column: 3, // eslint-disable-line camelcase
				root_line: 4, // eslint-disable-line camelcase
				root_url: suiteUri, // eslint-disable-line camelcase
				suiteID: 0,
				url: utilsUri,
			},
			time: 3,
			type: "testStart",
		});
		coordinator.handleDebugSessionCustomEvent(debugSessionID, sessionID, "dart.testNotification", {
			error: "Exception: group setUpAll error",
			isFailure: false,
			stackTrace: "stack",
			testID: 5,
			time: 4,
			type: "error",
		});
		coordinator.handleDebugSessionCustomEvent(debugSessionID, sessionID, "dart.testNotification", {
			hidden: false,
			result: "error",
			skipped: false,
			testID: 5,
			time: 5,
			type: "testDone",
		});
		coordinator.handleDebugSessionCustomEvent(debugSessionID, sessionID, "dart.testNotification", {
			test: {
				column: 3,
				groupIDs: [2, 4],
				id: 6,
				line: 10,
				name: "my group calls (setUpAll)",
				root_column: 5, // eslint-disable-line camelcase
				root_line: 5, // eslint-disable-line camelcase
				root_url: suiteUri, // eslint-disable-line camelcase
				suiteID: 0,
				url: utilsUri,
			},
			time: 6,
			type: "testStart",
		});
		coordinator.handleDebugSessionCustomEvent(debugSessionID, sessionID, "dart.testNotification", {
			hidden: false,
			result: "success",
			skipped: false,
			testID: 6,
			time: 7,
			type: "testDone",
		});
		coordinator.handleDebugSessionEnd(debugSessionID, sessionID);
		privateApi.testController?.handleDebugSessionEnd({ configuration: { dartCodeDebugSessionID: sessionID } } as unknown as vs.DebugSession);

		const suiteItem = findSuiteNode(suitePath);
		const groupItem = suiteItem.children.get(`GROUP:${suitePath}:my group`)!;
		const setUpAllItem = groupItem.children.get(`TEST:${suitePath}:my group (setUpAll)`)!;
		const userTestItem = groupItem.children.get(`TEST:${suitePath}:my group calls (setUpAll)`)!;

		assert.ok(setUpAllItem, "Expected failed group (setUpAll) item under group");
		assert.equal(setUpAllItem.label, "(setUpAll)");
		assert.equal(fsPath(setUpAllItem.uri!), utilsPath);
		assert.equal(setUpAllItem.range?.start.line, 3);
		assert.equal(setUpAllItem.range?.start.character, 2);
		assert.equal(setUpAllItem.tags.some((tag) => tag.id === "DartRunnableTest"), false);

		assert.ok(userTestItem, "Expected user test item under group");
		assert.equal(userTestItem.label, "calls (setUpAll)");
		assert.equal(fsPath(userTestItem.uri!), suitePath);
		assert.equal(userTestItem.range?.start.line, 4);
		assert.equal(userTestItem.tags.some((tag) => tag.id === "DartRunnableTest"), true);

		checkTreeNodeResults(makeTestTextTree({ uriFilter: helloWorldRenameTestFile }).join("\n"), `
hello_world
    test/rename_test.dart [1/1 passed] Failed
        my group [1/1 passed] Failed
            (setUpAll) Failed (utils.dart)
            calls (setUpAll) Passed
		`);
	});

	it("disposes in-flight helper file range trackers if superseded or removed before openTextDocument resolves", async () => {
		await closeAllOpenFiles();

		const suitePath = fsPath(helloWorldRenameTestFile);
		const utilsPath = path.join(fsPath(helloWorldTestFolder), "utils.dart");
		const utilsUri = vs.Uri.file(utilsPath);
		const model = privateApi.testModel;
		model.suiteDiscovered("s1", suitePath);

		const initialRange = { end: { character: 2, line: 4 }, start: { character: 2, line: 3 } };
		model.testDiscovered("s1", suitePath, TestSource.Result, 1, "(setUpAll)", undefined, utilsPath, initialRange, undefined, false);
		const node = model.testDiscovered("s1", suitePath, TestSource.Result, 1, "(setUpAll)", undefined, utilsPath, initialRange, undefined, false);
		model.clearSuiteOrDirectory(suitePath);

		const utilsEditor = await openFile(utilsUri);
		defer("Revert utils.dart", async () => {
			await vs.window.showTextDocument(utilsEditor.document);
			await vs.commands.executeCommand("workbench.action.files.revert");
		});
		await utilsEditor.edit((e) => e.insert(new vs.Position(0, 0), "// line\n"));
		await delay(50);

		assert.equal(node.range?.start.line, 3);
	});

	it("normalizes Windows drive letters, slashes, and file URIs across notifications regardless of input casing", () => {
		sb.stub(constants, "isWin").value(true);
		const model = new TestModel(nullLogger, privateApi.workspaceContext, { dynamicTestTracking: false, showSkippedTests: true }, () => [], () => undefined);
		const winCoordinator = new TestSessionCoordinator(nullLogger, model, { getOutlineFor: () => undefined });

		winCoordinator.handleDebugSessionStart("d1", "s1", "d:/workspace/proj");
		const lowerCwdEvt: SuiteNotification = {
			suite: { id: 0, path: "test/my_test.dart", platform: "vm" },
			time: 0,
			type: "suite",
		};
		const fromLowerCwd = winCoordinator.normalizeNotification("s1", lowerCwdEvt) as SuiteNotification;
		assert.equal(fromLowerCwd.suite.path, "D:\\workspace\\proj\\test\\my_test.dart");

		winCoordinator.handleDebugSessionStart("d2", "s2", "D:\\workspace\\proj");
		for (const rawSuitePath of [
			"test\\my_test.dart",
			"d:/workspace/proj/test/my_test.dart",
			"D:\\workspace\\proj\\test\\my_test.dart",
		]) {
			const suiteEvt: SuiteNotification = {
				suite: { id: 0, path: rawSuitePath, platform: "vm" },
				time: 0,
				type: "suite",
			};
			const normalized = winCoordinator.normalizeNotification("s2", suiteEvt) as SuiteNotification;
			assert.equal(normalized.suite.path, "D:\\workspace\\proj\\test\\my_test.dart");
		}

		for (const [rawUtilsUri, expectedUtilsUri, rawRootUri, expectedRootUri] of [
			[
				"file:///d:/workspace/proj/test/utils.dart",
				"file:///D:/workspace/proj/test/utils.dart",
				"file:///d%3A/workspace/proj/test/my_test.dart",
				"file:///D%3A/workspace/proj/test/my_test.dart",
			],
			[
				"file:///D:/workspace/proj/test/utils.dart",
				"file:///D:/workspace/proj/test/utils.dart",
				"file:///D%3A/workspace/proj/test/my_test.dart",
				"file:///D%3A/workspace/proj/test/my_test.dart",
			],
		]) {
			const groupEvt = winCoordinator.normalizeNotification("s1", {
				group: {
					column: 3,
					id: 1,
					line: 4,
					name: "my group",
					root_column: undefined, // eslint-disable-line camelcase
					root_line: undefined, // eslint-disable-line camelcase
					root_url: rawRootUri, // eslint-disable-line camelcase
					suiteID: 0,
					testCount: 1,
					url: rawUtilsUri,
				},
				time: 1,
				type: "group",
			} as GroupNotification) as GroupNotification;
			assert.equal(groupEvt.group.url, expectedUtilsUri);
			assert.equal(groupEvt.group.root_url, expectedRootUri);

			const testEvt = winCoordinator.normalizeNotification("s1", {
				test: {
					column: 3,
					groupIDs: [1],
					id: 2,
					line: 5,
					name: "my group (setUpAll)",
					root_column: 5, // eslint-disable-line camelcase
					root_line: 6, // eslint-disable-line camelcase
					root_url: rawRootUri, // eslint-disable-line camelcase
					suiteID: 0,
					url: rawUtilsUri,
				},
				time: 2,
				type: "testStart",
			} as TestStartNotification) as TestStartNotification;
			assert.equal(testEvt.test.url, expectedUtilsUri);
			assert.equal(testEvt.test.root_url, expectedRootUri);
		}
	});

	it("resolves relative suite.path against cwd when custom events arrive before handleDebugSessionStart", async () => {
		await openFile(helloWorldRenameTestFile);
		await setTestContent(`
import "package:test/test.dart";

void main() {
  group("my group", () {
    test("my test", () {});
  });
}
		`.trim());

		await getExpectedOutline();
		privateApi.testDiscoverer.forceUpdate(helloWorldRenameTestFile);

		const cwd = fsPath(helloWorldFolder);
		const suitePath = fsPath(helloWorldRenameTestFile);
		const suiteUri = vs.Uri.file(suitePath).toString();
		const initialSuiteCount = privateApi.testModel.suites.size;
		const coordinator = privateApi.testCoordinator;
		const sessionID = "session-early-relative-suite";
		const debugSessionID = "dbg-early-relative-suite";
		defer("End test coordinator session", () => {
			coordinator.handleDebugSessionEnd(debugSessionID, sessionID);
			privateApi.testController?.handleDebugSessionEnd({ configuration: { dartCodeDebugSessionID: sessionID } } as unknown as vs.DebugSession);
		});

		// Deliver suite, group, and test notifications before handleDebugSessionStart fires.
		coordinator.handleDebugSessionCustomEvent(debugSessionID, sessionID, "dart.testNotification", {
			suite: { id: 0, path: path.relative(cwd, suitePath), platform: "vm" },
			time: 0,
			type: "suite",
		}, cwd);
		coordinator.handleDebugSessionCustomEvent(debugSessionID, sessionID, "dart.testNotification", {
			group: { id: 2, name: "", parentID: undefined, suiteID: 0, testCount: 1 },
			time: 1,
			type: "group",
		}, cwd);
		coordinator.handleDebugSessionCustomEvent(debugSessionID, sessionID, "dart.testNotification", {
			group: { column: 3, id: 4, line: 4, name: "my group", parentID: 2, suiteID: 0, testCount: 1, url: suiteUri },
			time: 2,
			type: "group",
		}, cwd);
		coordinator.handleDebugSessionCustomEvent(debugSessionID, sessionID, "dart.testNotification", {
			test: {
				column: 5,
				groupIDs: [2, 4],
				id: 5,
				line: 5,
				name: "my group my test",
				root_column: 5, // eslint-disable-line camelcase
				root_line: 5, // eslint-disable-line camelcase
				root_url: suiteUri, // eslint-disable-line camelcase
				suiteID: 0,
				url: suiteUri,
			},
			time: 3,
			type: "testStart",
		}, cwd);

		// Late handleDebugSessionStart must preserve suite/test lookups and already-resolved session state.
		coordinator.handleDebugSessionStart(debugSessionID, sessionID, cwd);

		coordinator.handleDebugSessionCustomEvent(debugSessionID, sessionID, "dart.testNotification", {
			hidden: false,
			result: "success",
			skipped: false,
			testID: 5,
			time: 4,
			type: "testDone",
		}, cwd);
		coordinator.handleDebugSessionEnd(debugSessionID, sessionID);
		privateApi.testController?.handleDebugSessionEnd({ configuration: { dartCodeDebugSessionID: sessionID } } as unknown as vs.DebugSession);

		assert.equal(privateApi.testModel.suites.size, initialSuiteCount);
		const suiteItem = findSuiteNode(suitePath);
		const groupItem = suiteItem.children.get(`GROUP:${suitePath}:my group`)!;
		const testItem = groupItem.children.get(`TEST:${suitePath}:my group my test`)!;
		assert.ok(testItem);
		assert.equal(testItem.range?.start.line, 4);
		checkTreeNodeResults(makeTestTextTree({ uriFilter: helloWorldRenameTestFile }).join("\n"), `
hello_world
    test/rename_test.dart [1/1 passed] Passed
        my group [1/1 passed] Passed
            my test Passed
		`);
	});

	it("normalizes Windows cwd from early custom events and preserves existing cwd across partial updates", () => {
		sb.stub(constants, "isWin").value(true);
		const model = new TestModel(nullLogger, privateApi.workspaceContext, { dynamicTestTracking: false, showSkippedTests: true }, () => [], () => undefined);
		const winCoordinator = new TestSessionCoordinator(nullLogger, model, { getOutlineFor: () => undefined });
		defer("Dispose test coordinator", () => winCoordinator.dispose());

		// Non-test custom events arriving before start should not populate session lookups.
		winCoordinator.handleDebugSessionCustomEvent("d1", "s1", "dart.log", { message: "early log" }, "d:/workspace/proj");
		const beforeTestEventSuite: SuiteNotification = {
			suite: { id: 0, path: "test/my_test.dart", platform: "vm" },
			time: 0,
			type: "suite",
		};
		const afterNonTestEvent = winCoordinator.normalizeNotification("s1", beforeTestEventSuite) as SuiteNotification;
		assert.equal(afterNonTestEvent.suite.path, "test\\my_test.dart");

		winCoordinator.handleDebugSessionCustomEvent("d1", "s1", "dart.testNotification", beforeTestEventSuite, "d:/workspace/proj");
		assert.ok(model.suites.getForPath("D:\\workspace\\proj\\test\\my_test.dart"));
		assert.equal(model.suites.size, 1);

		// A late session start with undefined cwd must not clear the cwd recorded from the custom event.
		winCoordinator.handleDebugSessionStart("d1", "s1", undefined);
		const lateSuiteEvt: SuiteNotification = {
			suite: { id: 1, path: "test\\other_test.dart", platform: "vm" },
			time: 1,
			type: "suite",
		};
		const lateNormalized = winCoordinator.normalizeNotification("s1", lateSuiteEvt) as SuiteNotification;
		assert.equal(lateNormalized.suite.path, "D:\\workspace\\proj\\test\\other_test.dart");

		// A custom event without cwd must also preserve the cwd recorded at session start.
		winCoordinator.handleDebugSessionStart("d2", "s2", "e:/workspace/proj2");
		winCoordinator.handleDebugSessionCustomEvent("d2", "s2", "dart.testNotification", {
			suite: { id: 0, path: "test/a_test.dart", platform: "vm" },
			time: 0,
			type: "suite",
		});
		assert.ok(model.suites.getForPath("E:\\workspace\\proj2\\test\\a_test.dart"));
		assert.equal(model.suites.size, 2);
	});

	it("resolves mixed uppercase and lowercase Windows drive letters end-to-end", async function () {
		if (!constants.isWin)
			this.skip();

		await openFile(helloWorldRenameTestFile);
		await setTestContent(`
import "package:test/test.dart";

void main() {
  group("my group", () {
    test("my test", () {
      expect(1, 1);
    });
  });
}
		`.trim());

		await getExpectedOutline();
		privateApi.testDiscoverer.forceUpdate(helloWorldRenameTestFile);

		const cwd = fsPath(helloWorldFolder);
		const suitePath = fsPath(helloWorldRenameTestFile);
		const utilsPath = path.join(fsPath(helloWorldTestFolder), "utils.dart");
		const initialSuiteCount = privateApi.testModel.suites.size;

		const withLowerDrive = (p: string) => `${p.charAt(0).toLowerCase()}${p.slice(1)}`;
		const withUpperDrive = (p: string) => `${p.charAt(0).toUpperCase()}${p.slice(1)}`;
		const toUnencodedFileUri = (p: string, upperDrive: boolean) => {
			const raw = vs.Uri.file(p).toString(true);
			return raw.replace(/^file:\/\/\/([a-zA-Z]):\//, (_, d: string) => `file:///${upperDrive ? d.toUpperCase() : d.toLowerCase()}:/`);
		};
		const toEncodedFileUri = (p: string, upperDrive: boolean) => {
			const raw = vs.Uri.file(p).toString();
			return raw.replace(/^file:\/\/\/([a-zA-Z])%3A\//, (_, d: string) => `file:///${upperDrive ? d.toUpperCase() : d.toLowerCase()}%3A/`);
		};

		const coordinator = privateApi.testCoordinator;

		const runMixedCasingSession = (
			sessionSuffix: string,
			sessionCwd: string,
			sessionSuitePath: string,
			groupUrl: string,
			setUpAllUrl: string,
			setUpAllRootUrl: string,
			userTestUrl: string,
			userTestRootUrl: string,
		) => {
			const sessionID = `session-win-casing-${sessionSuffix}`;
			const debugSessionID = `dbg-win-casing-${sessionSuffix}`;
			defer(`End ${sessionID}`, () => {
				coordinator.handleDebugSessionEnd(debugSessionID, sessionID);
				privateApi.testController?.handleDebugSessionEnd({ configuration: { dartCodeDebugSessionID: sessionID } } as unknown as vs.DebugSession);
			});

			coordinator.handleDebugSessionStart(debugSessionID, sessionID, sessionCwd);
			coordinator.handleDebugSessionCustomEvent(debugSessionID, sessionID, "dart.testNotification", {
				suite: { id: 0, path: sessionSuitePath, platform: "vm" },
				time: 0,
				type: "suite",
			});
			coordinator.handleDebugSessionCustomEvent(debugSessionID, sessionID, "dart.testNotification", {
				group: { id: 2, name: "", parentID: undefined, suiteID: 0, testCount: 2 },
				time: 1,
				type: "group",
			});
			coordinator.handleDebugSessionCustomEvent(debugSessionID, sessionID, "dart.testNotification", {
				group: { column: 3, id: 4, line: 4, name: "my group", parentID: 2, suiteID: 0, testCount: 2, url: groupUrl },
				time: 2,
				type: "group",
			});
			coordinator.handleDebugSessionCustomEvent(debugSessionID, sessionID, "dart.testNotification", {
				test: {
					column: 3,
					groupIDs: [2, 4],
					id: 5,
					line: 4,
					name: "my group (setUpAll)",
					root_column: 3, // eslint-disable-line camelcase
					root_line: 4, // eslint-disable-line camelcase
					root_url: setUpAllRootUrl, // eslint-disable-line camelcase
					suiteID: 0,
					url: setUpAllUrl,
				},
				time: 3,
				type: "testStart",
			});
			coordinator.handleDebugSessionCustomEvent(debugSessionID, sessionID, "dart.testNotification", {
				hidden: true,
				result: "success",
				skipped: false,
				testID: 5,
				time: 4,
				type: "testDone",
			});
			coordinator.handleDebugSessionCustomEvent(debugSessionID, sessionID, "dart.testNotification", {
				test: {
					column: 3,
					groupIDs: [2, 4],
					id: 6,
					line: 10,
					name: "my group my test",
					root_column: 5, // eslint-disable-line camelcase
					root_line: 5, // eslint-disable-line camelcase
					root_url: userTestRootUrl, // eslint-disable-line camelcase
					suiteID: 0,
					url: userTestUrl,
				},
				time: 5,
				type: "testStart",
			});
			coordinator.handleDebugSessionCustomEvent(debugSessionID, sessionID, "dart.testNotification", {
				hidden: false,
				result: "success",
				skipped: false,
				testID: 6,
				time: 6,
				type: "testDone",
			});
			coordinator.handleDebugSessionEnd(debugSessionID, sessionID);
			privateApi.testController?.handleDebugSessionEnd({ configuration: { dartCodeDebugSessionID: sessionID } } as unknown as vs.DebugSession);

			assert.equal(privateApi.testModel.suites.size, initialSuiteCount);

			const suiteItem = findSuiteNode(suitePath);
			const groupItem = suiteItem.children.get(`GROUP:${suitePath}:my group`)!;
			const setUpAllItem = groupItem.children.get(`TEST:${suitePath}:my group (setUpAll)`)!;
			const userTestItem = groupItem.children.get(`TEST:${suitePath}:my group my test`)!;

			assert.equal(fsPath(setUpAllItem.uri!), utilsPath);
			assert.equal(fsPath(userTestItem.uri!), suitePath);
			assert.ok(userTestItem.range && userTestItem.range.end.line > userTestItem.range.start.line + 1, "Expected user test to match multi-line Outline range");

			checkTreeNodeResults(makeTestTextTree({ uriFilter: helloWorldRenameTestFile }).join("\n"), `
hello_world
    test/rename_test.dart [1/1 passed] Passed
        my group [1/1 passed] Passed
            (setUpAll) Passed (utils.dart)
            my test Passed
			`);
		};

		// Session 1: lowercase forward-slash cwd + relative suite.path + lowercase/uppercase encoded & unencoded URIs.
		runMixedCasingSession(
			"1",
			withLowerDrive(cwd).replace(/\\/g, "/"),
			"test/rename_test.dart",
			toUnencodedFileUri(suitePath, true),
			toUnencodedFileUri(utilsPath, false),
			toUnencodedFileUri(suitePath, true),
			toEncodedFileUri(utilsPath, false),
			toEncodedFileUri(suitePath, false),
		);

		// Session 2: uppercase cwd + absolute lowercase forward-slash suite.path + opposite URI casing.
		runMixedCasingSession(
			"2",
			withUpperDrive(cwd),
			withLowerDrive(suitePath).replace(/\\/g, "/"),
			toEncodedFileUri(suitePath, false),
			toEncodedFileUri(utilsPath, true),
			toEncodedFileUri(suitePath, false),
			toUnencodedFileUri(utilsPath, true),
			toUnencodedFileUri(suitePath, true),
		);
	});

	it("logs warnings when testDone, print, or error notifications reference a missing suite or test", () => {
		const warnings: unknown[] = [];
		const warnLogger: Logger = {
			error: (e: unknown) => assert.fail(`Unexpected error logged: ${String(e)}`),
			info: () => { },
			warn: (message: unknown) => { warnings.push(message); },
		};
		const model = new TestModel(warnLogger, privateApi.workspaceContext, { dynamicTestTracking: false, showSkippedTests: true }, () => [], () => undefined);
		const coordinator = new TestSessionCoordinator(warnLogger, model, { getOutlineFor: () => undefined });
		defer("Dispose test coordinator", () => coordinator.dispose());

		const sessionID = "session-missing";
		const debugSessionID = "dbg-missing";
		const suitePath = path.join(fsPath(helloWorldTestFolder), "missing_test.dart");
		coordinator.handleDebugSessionStart(debugSessionID, sessionID, fsPath(helloWorldFolder));

		const notifications = [
			{ hidden: false, result: "success", skipped: false, testID: 1, time: 1, type: "testDone" },
			{ message: "hello", messageType: "print", testID: 1, time: 2, type: "print" },
			{ error: "boom", isFailure: false, stackTrace: "stack", testID: 1, time: 3, type: "error" },
		];

		for (const evt of notifications)
			coordinator.handleDebugSessionCustomEvent(debugSessionID, sessionID, "dart.testNotification", evt);

		assert.deepStrictEqual(warnings, [
			`Could not find suite for test 1 for session ${sessionID}`,
			`Could not find suite for test 1 for session ${sessionID}`,
			`Could not find suite for test 1 for session ${sessionID}`,
		]);

		warnings.length = 0;
		coordinator.handleDebugSessionCustomEvent(debugSessionID, sessionID, "dart.testNotification", {
			suite: { id: 0, path: suitePath, platform: "vm" },
			time: 0,
			type: "suite",
		});
		coordinator.handleDebugSessionCustomEvent(debugSessionID, sessionID, "dart.testNotification", {
			test: { groupIDs: [], id: 1, name: "test 1", suiteID: 0 },
			time: 1,
			type: "testStart",
		});

		const suiteData = model.suites.getForPath(suitePath)!;
		sb.stub(suiteData, "getCurrentTest").returns(undefined);

		for (const evt of notifications)
			coordinator.handleDebugSessionCustomEvent(debugSessionID, sessionID, "dart.testNotification", evt);

		assert.deepStrictEqual(warnings, [
			`Could not find test 1 for session ${sessionID}`,
			`Could not find test 1 for session ${sessionID}`,
			`Could not find test 1 for session ${sessionID}`,
		]);
	});

	it("resolves test and group locations from root_url, url, or discards invalid locations", () => {
		const model = new TestModel(nullLogger, privateApi.workspaceContext, { dynamicTestTracking: false, showSkippedTests: true }, () => [], () => undefined);
		const coordinator = new TestSessionCoordinator(nullLogger, model, { getOutlineFor: () => undefined });
		defer("Dispose test coordinator", () => coordinator.dispose());

		const sessionID = "session-locations";
		const debugSessionID = "dbg-locations";
		const suitePath = path.join(fsPath(helloWorldTestFolder), "locations_test.dart");
		const helperPath = path.join(fsPath(helloWorldTestFolder), "helper.dart");
		const suiteUri = vs.Uri.file(suitePath).toString();
		const helperUri = vs.Uri.file(helperPath).toString();

		coordinator.handleDebugSessionStart(debugSessionID, sessionID, fsPath(helloWorldFolder));
		coordinator.handleDebugSessionCustomEvent(debugSessionID, sessionID, "dart.testNotification", {
			suite: { id: 0, path: suitePath, platform: "vm" },
			time: 0,
			type: "suite",
		});

		const notifications: Array<GroupNotification | TestStartNotification> = [
			{
				test: {
					column: 3,
					groupIDs: [],
					id: 1,
					line: 2,
					name: "normal prefers root",
					root_column: 5, // eslint-disable-line camelcase
					root_line: 10, // eslint-disable-line camelcase
					root_url: suiteUri, // eslint-disable-line camelcase
					suiteID: 0,
					url: helperUri,
				},
				time: 1,
				type: "testStart",
			},
			{
				test: {
					column: 3,
					groupIDs: [],
					id: 2,
					line: 2,
					name: "(setUpAll)",
					root_column: 5, // eslint-disable-line camelcase
					root_line: 10, // eslint-disable-line camelcase
					root_url: suiteUri, // eslint-disable-line camelcase
					suiteID: 0,
					url: helperUri,
				},
				time: 2,
				type: "testStart",
			},
			{
				test: {
					column: 6,
					groupIDs: [],
					id: 3,
					line: 4,
					name: "incomplete root falls back to url",
					root_column: undefined, // eslint-disable-line camelcase
					root_line: 10, // eslint-disable-line camelcase
					root_url: suiteUri, // eslint-disable-line camelcase
					suiteID: 0,
					url: helperUri,
				},
				time: 3,
				type: "testStart",
			},
			{
				test: {
					column: undefined,
					groupIDs: [],
					id: 4,
					line: 7,
					name: "incomplete url discarded",
					root_column: undefined, // eslint-disable-line camelcase
					root_line: undefined, // eslint-disable-line camelcase
					root_url: undefined, // eslint-disable-line camelcase
					suiteID: 0,
					url: helperUri,
				},
				time: 4,
				type: "testStart",
			},
			{
				test: {
					column: 2,
					groupIDs: [],
					id: 5,
					line: 8,
					name: "non-file root discarded",
					root_column: 5, // eslint-disable-line camelcase
					root_line: 10, // eslint-disable-line camelcase
					root_url: "package:foo/bar.dart", // eslint-disable-line camelcase
					suiteID: 0,
					url: helperUri,
				},
				time: 5,
				type: "testStart",
			},
			{
				test: {
					column: 2,
					groupIDs: [],
					id: 6,
					line: 8,
					name: "non-file url discarded",
					root_column: undefined, // eslint-disable-line camelcase
					root_line: undefined, // eslint-disable-line camelcase
					root_url: undefined, // eslint-disable-line camelcase
					suiteID: 0,
					url: "package:foo/bar.dart",
				},
				time: 6,
				type: "testStart",
			},
			{
				group: {
					column: 2,
					id: 10,
					line: 1,
					name: "group prefers root",
					root_column: 3, // eslint-disable-line camelcase
					root_line: 12, // eslint-disable-line camelcase
					root_url: suiteUri, // eslint-disable-line camelcase
					suiteID: 0,
					testCount: 0,
					url: helperUri,
				},
				time: 7,
				type: "group",
			},
		];

		for (const evt of notifications)
			coordinator.handleDebugSessionCustomEvent(debugSessionID, sessionID, "dart.testNotification", evt);

		const suiteData = model.suites.getForPath(suitePath)!;

		const normalTest = suiteData.getCurrentTest(sessionID, 1)!;
		assert.equal(normalTest.path, suitePath);
		assert.deepStrictEqual(normalTest.range?.start, { line: 9, character: 4 });

		const setUpAllTest = suiteData.getCurrentTest(sessionID, 2)!;
		assert.equal(setUpAllTest.path, helperPath);
		assert.deepStrictEqual(setUpAllTest.range?.start, { line: 1, character: 2 });

		const fallbackTest = suiteData.getCurrentTest(sessionID, 3)!;
		assert.equal(fallbackTest.path, helperPath);
		assert.deepStrictEqual(fallbackTest.range?.start, { line: 3, character: 5 });

		const incompleteUrlTest = suiteData.getCurrentTest(sessionID, 4)!;
		assert.equal(incompleteUrlTest.path, suitePath);
		assert.equal(incompleteUrlTest.range, undefined);

		const nonFileRootTest = suiteData.getCurrentTest(sessionID, 5)!;
		assert.equal(nonFileRootTest.path, suitePath);
		assert.equal(nonFileRootTest.range, undefined);

		const nonFileUrlTest = suiteData.getCurrentTest(sessionID, 6)!;
		assert.equal(nonFileUrlTest.path, suitePath);
		assert.equal(nonFileUrlTest.range, undefined);

		const groupNode = suiteData.getMyGroup(sessionID, 10)!;
		assert.equal(groupNode.path, suitePath);
		assert.deepStrictEqual(groupNode.range?.start, { line: 11, character: 2 });
	});

	it("skips top-level and nested unnamed phantom groups via multi-hop resolution while keeping (setUpAll) file attribution", async () => {
		await openFile(helloWorldRenameTestFile);
		await setTestContent(`
import "package:test/test.dart";

void main() {
  group("", () {
    group("", () {
      test("top unnamed test", () {});
    });
  });
  group("named outer", () {
    group("", () {
      group("", () {
        test("inner test", () {});
      });
    });
  });
}
		`.trim());

		await getExpectedOutline();
		privateApi.testDiscoverer.forceUpdate(helloWorldRenameTestFile);

		const suitePath = fsPath(helloWorldRenameTestFile);
		const utilsPath = path.join(fsPath(helloWorldTestFolder), "utils.dart");
		const suiteUri = vs.Uri.file(suitePath).toString();
		const utilsUri = vs.Uri.file(utilsPath).toString();
		const coordinator = privateApi.testCoordinator;
		const sessionID = "session-nested-phantom";
		const debugSessionID = "dbg-nested-phantom";
		defer("End test coordinator session", () => {
			coordinator.handleDebugSessionEnd(debugSessionID, sessionID);
			privateApi.testController?.handleDebugSessionEnd({ configuration: { dartCodeDebugSessionID: sessionID } } as unknown as vs.DebugSession);
		});

		coordinator.handleDebugSessionStart(debugSessionID, sessionID, fsPath(helloWorldFolder));
		for (const evt of [
			{ suite: { id: 0, path: suitePath, platform: "vm" }, time: 0, type: "suite" },
			// Implicit root group.
			{ group: { id: 2, name: "", parentID: undefined, suiteID: 0, testCount: 2 }, time: 1, type: "group" },
			// Top-level group("", ...).
			{ group: { column: 3, id: 4, line: 4, name: "", parentID: 2, suiteID: 0, testCount: 1, url: suiteUri }, time: 2, type: "group" },
			// Nested group("", ...) inside top-level group("", ...) arrives as " ".
			{ group: { column: 5, id: 5, line: 5, name: " ", parentID: 4, suiteID: 0, testCount: 1, url: suiteUri }, time: 3, type: "group" },
			makeTestStart(suiteUri, 6, "  top unnamed test", [2, 4, 5], 6, 7),
			{ hidden: false, result: "success", skipped: false, testID: 6, time: 5, type: "testDone" },
			// Named group containing two nested unnamed groups.
			{ group: { column: 3, id: 7, line: 9, name: "named outer", parentID: 2, suiteID: 0, testCount: 1, url: suiteUri }, time: 6, type: "group" },
			{ group: { column: 5, id: 8, line: 10, name: "named outer ", parentID: 7, suiteID: 0, testCount: 1, url: suiteUri }, time: 7, type: "group" },
			{ group: { column: 7, id: 9, line: 11, name: "named outer  ", parentID: 8, suiteID: 0, testCount: 1, url: suiteUri }, time: 8, type: "group" },
			makeTestStart(suiteUri, 10, "named outer   (setUpAll)", [2, 7, 8, 9], 4, 3, utilsUri, 10, 5),
			{ hidden: true, result: "success", skipped: false, testID: 10, time: 10, type: "testDone" },
			makeTestStart(suiteUri, 11, "named outer   inner test", [2, 7, 8, 9], 10, 3, utilsUri, 12, 9),
			{ hidden: false, result: "success", skipped: false, testID: 11, time: 12, type: "testDone" },
		])
			coordinator.handleDebugSessionCustomEvent(debugSessionID, sessionID, "dart.testNotification", evt);

		coordinator.handleDebugSessionEnd(debugSessionID, sessionID);
		privateApi.testController?.handleDebugSessionEnd({ configuration: { dartCodeDebugSessionID: sessionID } } as unknown as vs.DebugSession);

		const suiteItem = findSuiteNode(suitePath);
		const outerItem = suiteItem.children.get(`GROUP:${suitePath}:named outer`)!;
		const setUpAllItem = outerItem.children.get(`TEST:${suitePath}:named outer   (setUpAll)`)!;
		const innerItem = outerItem.children.get(`TEST:${suitePath}:named outer   inner test`)!;

		assert.ok(setUpAllItem, "Expected (setUpAll) under named outer");
		assert.equal(setUpAllItem.label, "(setUpAll)");
		assert.equal(fsPath(setUpAllItem.uri!), utilsPath);
		assert.equal(setUpAllItem.tags.some((tag) => tag.id === "DartRunnableTest"), false);

		assert.ok(innerItem, "Expected inner test under named outer");
		assert.equal(innerItem.label, "inner test");
		assert.equal(fsPath(innerItem.uri!), suitePath);
		assert.equal(innerItem.tags.some((tag) => tag.id === "DartRunnableTest"), true);

		checkTreeNodeResults(makeTestTextTree({ uriFilter: helloWorldRenameTestFile }).join("\n"), `
hello_world
    test/rename_test.dart [2/2 passed] Passed
        top unnamed test Passed
        named outer [1/1 passed] Passed
            (setUpAll) Passed (utils.dart)
            inner test Passed
		`);
	});

	it("resolves real and phantom group IDs when group ID is 0 and guards against phantom parent cycles", () => {
		const warnings: unknown[] = [];
		const warnLogger: Logger = {
			error: (e: unknown) => assert.fail(`Unexpected error logged: ${String(e)}`),
			info: () => { },
			warn: (message: unknown) => { warnings.push(message); },
		};
		const model = new TestModel(warnLogger, privateApi.workspaceContext, { dynamicTestTracking: false, showSkippedTests: true }, () => [], () => undefined);
		const coordinator = new TestSessionCoordinator(warnLogger, model, { getOutlineFor: () => undefined });
		defer("Dispose test coordinator", () => coordinator.dispose());

		const sessionID = "session-zero-ids";
		const debugSessionID = "dbg-zero-ids";
		const suitePath = path.join(fsPath(helloWorldTestFolder), "zero_group_id_test.dart");
		const utilsPath = path.join(fsPath(helloWorldTestFolder), "utils.dart");
		const suiteUri = vs.Uri.file(suitePath).toString();
		const utilsUri = vs.Uri.file(utilsPath).toString();
		coordinator.handleDebugSessionStart(debugSessionID, sessionID, fsPath(helloWorldFolder));

		for (const evt of [
			{ suite: { id: 0, path: suitePath, platform: "vm" }, time: 0, type: "suite" },
			// Real group with ID 0.
			{ group: { column: 3, id: 0, line: 4, name: "zero group", parentID: undefined, suiteID: 0, testCount: 1, url: suiteUri }, time: 1, type: "group" },
			makeTestStart(suiteUri, 1, "zero group (setUpAll)", [0], 4, 3, utilsUri),
			{ hidden: true, result: "success", skipped: false, testID: 1, time: 3, type: "testDone" },
			makeTestStart(suiteUri, 2, "zero group test 1", [0], 5, 5),
			{ hidden: false, result: "success", skipped: false, testID: 2, time: 5, type: "testDone" },
			// Named group with a phantom child whose ID is 0.
			{ group: { column: 3, id: 10, line: 8, name: "outer", parentID: undefined, suiteID: 0, testCount: 1, url: suiteUri }, time: 6, type: "group" },
			{ group: { column: 5, id: 0, line: 9, name: "", parentID: 10, suiteID: 0, testCount: 1, url: suiteUri }, time: 7, type: "group" },
			makeTestStart(suiteUri, 3, "outer child under zero phantom", [10, 0], 10, 7),
			{ hidden: false, result: "success", skipped: false, testID: 3, time: 9, type: "testDone" },
			// Cyclic phantom group falls back to suite root with a warning instead of looping.
			{ group: { column: 3, id: 99, line: 12, name: "", parentID: 99, suiteID: 0, testCount: 1, url: suiteUri }, time: 10, type: "group" },
			makeTestStart(suiteUri, 4, "cyclic fallback", [99], 13, 5),
			{ hidden: false, result: "success", skipped: false, testID: 4, time: 12, type: "testDone" },
		])
			coordinator.handleDebugSessionCustomEvent(debugSessionID, sessionID, "dart.testNotification", evt);

		coordinator.handleDebugSessionEnd(debugSessionID, sessionID);

		const suite = model.suites.getForPath(suitePath)!;
		const zeroGroup = suite.node.children.find((c) => c.name === "zero group")!;
		assert.ok(zeroGroup);
		const zeroSetUpAll = zeroGroup.children.find((c) => c.name === "zero group (setUpAll)")!;
		assert.ok(zeroSetUpAll);
		assert.equal(zeroSetUpAll.path, utilsPath);
		assert.ok(zeroGroup.children.some((c) => c.name === "zero group test 1"));

		const outerGroup = suite.node.children.find((c) => c.name === "outer")!;
		assert.ok(outerGroup);
		assert.ok(outerGroup.children.some((c) => c.name === "outer child under zero phantom"));

		assert.ok(suite.node.children.some((c) => c.name === "cyclic fallback"));
		assert.deepStrictEqual(warnings, [
			`Detected cyclic phantom group parent mapping for group 99 in session ${sessionID}`,
		]);
	});

	it("binds empty-evaluating dynamic groups to matching dynamic Outline groups by declaration location", async () => {
		await openFile(helloWorldRenameTestFile);
		await setTestContent(`
import "package:test/test.dart";

void main() {
  group("outer", () {
    for (final suffix in ["", "alternate"]) {
      group("$suffix", () {
        test("works", () {});
      });
    }
    group("", () {
      test("literal unnamed", () {});
    });
  });
  for (final suffix in ["", "alternate"]) {
    group("$suffix", () {
      test("top works", () {});
    });
  }
  for (final a in [""]) {
    group("$a", () {
      test("from a", () {});
    });
  }
  for (final b in [""]) {
    group("$b", () {
      test("from b", () {});
    });
  }
}
		`.trim());

		await getExpectedOutline();
		privateApi.testDiscoverer.forceUpdate(helloWorldRenameTestFile);

		const suitePath = fsPath(helloWorldRenameTestFile);
		const utilsPath = path.join(fsPath(helloWorldTestFolder), "utils.dart");
		const suiteUri = vs.Uri.file(suitePath).toString();
		const utilsUri = vs.Uri.file(utilsPath).toString();
		const coordinator = privateApi.testCoordinator;
		const sessionID = "session-empty-dynamic-group";
		const debugSessionID = "dbg-empty-dynamic-group";
		defer("End test coordinator session", () => {
			coordinator.handleDebugSessionEnd(debugSessionID, sessionID);
			privateApi.testController?.handleDebugSessionEnd({ configuration: { dartCodeDebugSessionID: sessionID } } as unknown as vs.DebugSession);
		});

		const nestedDynPos = positionOf(`^group("$suffix", () {\n        test("works"`);
		const literalUnnamedPos = positionOf(`^group("", () {\n      test("literal unnamed"`);
		const topDynPos = positionOf(`^group("$suffix", () {\n      test("top works"`);
		const aDynPos = positionOf(`^group("$a"`);
		const bDynPos = positionOf(`^group("$b"`);

		coordinator.handleDebugSessionStart(debugSessionID, sessionID, fsPath(helloWorldFolder));
		for (const evt of [
			{ suite: { id: 0, path: suitePath, platform: "vm" }, time: 0, type: "suite" },
			// Implicit root group.
			{ group: { id: 2, name: "", parentID: undefined, suiteID: 0, testCount: 8 }, time: 1, type: "group" },
			// Named outer group.
			{ group: { column: 3, id: 3, line: 4, name: "outer", parentID: 2, suiteID: 0, testCount: 4, url: suiteUri }, time: 2, type: "group" },
			// Nested dynamic group evaluating to "" (arrives as "outer ").
			{ group: { column: nestedDynPos.character + 1, id: 4, line: nestedDynPos.line + 1, name: "outer ", parentID: 3, suiteID: 0, testCount: 1, url: suiteUri }, time: 3, type: "group" },
			makeTestStart(suiteUri, 5, "outer  (setUpAll)", [2, 3, 4], 4, 3, utilsUri, nestedDynPos.line + 1, nestedDynPos.character + 1),
			{ hidden: true, result: "success", skipped: false, testID: 5, time: 4, type: "testDone" },
			makeTestStart(suiteUri, 6, "outer  works", [2, 3, 4], nestedDynPos.line + 2, 9),
			{ hidden: false, result: "failure", skipped: false, testID: 6, time: 5, type: "testDone" },
			// Nested dynamic group evaluating to "alternate".
			{ group: { column: nestedDynPos.character + 1, id: 7, line: nestedDynPos.line + 1, name: "outer alternate", parentID: 3, suiteID: 0, testCount: 1, url: suiteUri }, time: 6, type: "group" },
			makeTestStart(suiteUri, 8, "outer alternate works", [2, 3, 7], nestedDynPos.line + 2, 9),
			{ hidden: false, result: "success", skipped: false, testID: 8, time: 7, type: "testDone" },
			// Sibling literal group("", ...) on a different line must still be elided under "outer".
			{ group: { column: literalUnnamedPos.character + 1, id: 9, line: literalUnnamedPos.line + 1, name: "outer ", parentID: 3, suiteID: 0, testCount: 1, url: suiteUri }, time: 8, type: "group" },
			makeTestStart(suiteUri, 10, "outer  literal unnamed", [2, 3, 9], literalUnnamedPos.line + 2, 7),
			{ hidden: false, result: "success", skipped: false, testID: 10, time: 9, type: "testDone" },
			// Top-level dynamic group evaluating to "" (falsy rawGroupName) and "alternate".
			{ group: { column: topDynPos.character + 1, id: 11, line: topDynPos.line + 1, name: "", parentID: 2, suiteID: 0, testCount: 1, url: suiteUri }, time: 10, type: "group" },
			makeTestStart(suiteUri, 12, " (setUpAll)", [2, 11], 4, 3, utilsUri, topDynPos.line + 1, topDynPos.character + 1),
			{ hidden: true, result: "success", skipped: false, testID: 12, time: 11, type: "testDone" },
			makeTestStart(suiteUri, 13, " top works", [2, 11], topDynPos.line + 2, 7),
			{ hidden: false, result: "success", skipped: false, testID: 13, time: 12, type: "testDone" },
			{ group: { column: topDynPos.character + 1, id: 14, line: topDynPos.line + 1, name: "alternate", parentID: 2, suiteID: 0, testCount: 1, url: suiteUri }, time: 13, type: "group" },
			makeTestStart(suiteUri, 15, "alternate top works", [2, 14], topDynPos.line + 2, 7),
			{ hidden: false, result: "success", skipped: false, testID: 15, time: 14, type: "testDone" },
			// Two sibling top-level dynamic groups both evaluating to "" are disambiguated by location.
			{ group: { column: aDynPos.character + 1, id: 16, line: aDynPos.line + 1, name: "", parentID: 2, suiteID: 0, testCount: 1, url: suiteUri }, time: 15, type: "group" },
			makeTestStart(suiteUri, 17, " from a", [2, 16], aDynPos.line + 2, 7),
			{ hidden: false, result: "success", skipped: false, testID: 17, time: 16, type: "testDone" },
			{ group: { column: bDynPos.character + 1, id: 18, line: bDynPos.line + 1, name: "", parentID: 2, suiteID: 0, testCount: 1, url: suiteUri }, time: 17, type: "group" },
			makeTestStart(suiteUri, 19, " from b", [2, 18], bDynPos.line + 2, 7),
			{ hidden: false, result: "success", skipped: false, testID: 19, time: 18, type: "testDone" },
			// Missing location falls back to elision under "outer".
			{ group: { id: 20, name: "outer ", parentID: 3, suiteID: 0, testCount: 1 }, time: 19, type: "group" },
			makeTestStart(suiteUri, 21, "outer  no location", [2, 3, 20], 4, 3),
			{ hidden: false, result: "success", skipped: false, testID: 21, time: 20, type: "testDone" },
		])
			coordinator.handleDebugSessionCustomEvent(debugSessionID, sessionID, "dart.testNotification", evt);

		coordinator.handleDebugSessionEnd(debugSessionID, sessionID);
		privateApi.testController?.handleDebugSessionEnd({ configuration: { dartCodeDebugSessionID: sessionID } } as unknown as vs.DebugSession);

		const suiteItem = findSuiteNode(suitePath);
		const outerItem = suiteItem.children.get(`GROUP:${suitePath}:outer`)!;
		const nestedDynItem = outerItem.children.get(`GROUP:${suitePath}:outer $suffix`)!;
		const nestedSetUpAll = nestedDynItem.children.get(`TEST:${suitePath}:outer  (setUpAll)`)!;
		assert.ok(nestedSetUpAll, "Expected (setUpAll) under outer $suffix");
		assert.equal(nestedSetUpAll.label, "(setUpAll)");
		assert.equal(fsPath(nestedSetUpAll.uri!), utilsPath);
		assert.equal(nestedSetUpAll.tags.some((tag) => tag.id === "DartRunnableTest"), false);

		const topDynItem = suiteItem.children.get(`GROUP:${suitePath}:$suffix`)!;
		const topSetUpAll = topDynItem.children.get(`TEST:${suitePath}: (setUpAll)`)!;
		assert.ok(topSetUpAll, "Expected (setUpAll) under top-level $suffix");
		assert.equal(topSetUpAll.label, "(setUpAll)");
		assert.equal(fsPath(topSetUpAll.uri!), utilsPath);
		assert.equal(topSetUpAll.tags.some((tag) => tag.id === "DartRunnableTest"), false);

		checkTreeNodeResults(makeTestTextTree({ uriFilter: helloWorldRenameTestFile }).join("\n"), `
hello_world
    test/rename_test.dart [7/8 passed] Failed
        outer [3/4 passed] Failed
            no location Passed
            $suffix [1/2 passed] Failed
                (setUpAll) Passed (utils.dart)
                alternate [1/1 passed] Passed
                    works Passed
                works Failed
            literal unnamed Passed
        $suffix [2/2 passed] Passed
            (setUpAll) Passed (utils.dart)
            alternate [1/1 passed] Passed
                top works Passed
            top works Passed
        $a [1/1 passed] Passed
            from a Passed
        $b [1/1 passed] Passed
            from b Passed
		`);
	});
});
