import { strict as assert } from "assert";
import * as path from "path";
import { SinonStub } from "sinon";
import * as vs from "vscode";
import { DebuggerType } from "../../shared/enums";
import { getPackageTestCapabilitiesForDartProject } from "../../shared/test/version";
import { SuiteNotification } from "../../shared/test_protocol";
import { fsPath } from "../../shared/utils/fs";
import { TestOutlineInfo, TestOutlineVisitor } from "../../shared/utils/outline";
import { waitFor } from "../../shared/utils/promises";
import * as testUtils from "../../shared/utils/test";
import { DartFileCoverage } from "../../shared/vscode/coverage";
import { DartDebugClient } from "../dart_debug_client";
import { captureStartDebuggingConfigs, captureTestDebugConfiguration, captureTestDebugConfigurationForItems, captureTestDebugConfigurations, createDebugClient, startDebugger, waitAllThrowIfTerminates } from "../debug_helpers";
import { activateWithoutAnalysis, captureDebugSessionCustomEvents, checkTreeNodeResults, clearTestTree, currentEditor, customScriptExt, defer, deferRestoreFile, delay, ensureHasRunWithArgsStarting, fakeCancellationToken, findProjectNode, findSuiteNode, getCodeLens, getExpectedOutline, getExpectedResults, getPackages, getResolvedDebugConfiguration, helloWorldExampleSubFolder, helloWorldExampleSubFolderPrinterFile, helloWorldExampleSubFolderProjectTestFile, helloWorldFolder, helloWorldMainLibFile, helloWorldPrinterFile, helloWorldProjectTestFile, helloWorldTestBrokenFile, helloWorldTestDupeNameFile, helloWorldTestDiscoveryFile, helloWorldTestDynamicFile, helloWorldTestEmptyFile, helloWorldTestEnvironmentFile, helloWorldTestMainFile, helloWorldTestSelective1File, helloWorldTestSelective2File, helloWorldTestShortFile, helloWorldTestTreeFile, isTestDoneSuccessNotification, logger, makeTestTextTree, openFile as openFileBasic, positionOf, prepareHasRunFile, privateApi, sb, setConfigForTest, setTestContent, waitForResult } from "../helpers";

describe("dart test debugger", () => {
	// We have tests that require external packages.
	before("get packages", () => getPackages());
	beforeEach("activate", () => activateWithoutAnalysis(null));

	let dc: DartDebugClient;
	beforeEach("create debug client", () => {
		dc = createDebugClient(DebuggerType.DartTest);
	});

	beforeEach("clear test tree", () => clearTestTree());

	/// Wrap openFile to force test discovery to re-run since we clear the test
	/// tree state between tests, but some tests rely on the Outline-populated test
	/// nodes to verify trees.
	async function openFile(file: vs.Uri): Promise<vs.TextEditor> {
		const editor = await openFileBasic(file);
		if (editor.document.getText().length > 0)
			await getExpectedOutline(editor.document);
		privateApi.testDiscoverer?.forceUpdate(file);
		return editor;
	}

	it("runs a Dart test script to completion and receives expected events", async () => {
		await openFile(helloWorldTestMainFile);
		const config = await startDebugger(dc, helloWorldTestMainFile);
		await waitAllThrowIfTerminates(dc,
			dc.configurationSequence(),
			dc.assertOutputContains("console", `String .split() splits the string on the delimiter`),
			dc.assertPassingTest("String .split() splits the string on the delimiter"),
			dc.waitForEvent("terminated"),
			dc.launch(config),
		);
	});

	it("can run using a custom tool", async () => {
		const root = fsPath(helloWorldFolder);
		const hasRunFile = prepareHasRunFile(root, "dart_test");

		const config = await startDebugger(dc, helloWorldTestMainFile, {
			customTool: path.join(root, `scripts/custom_test.${customScriptExt}`),
			// Replace "run --no-spawn-devtools test:test"
			customToolReplacesArgs: 3,
			enableAsserts: false,
			noDebug: true,
		});
		await waitAllThrowIfTerminates(dc,
			dc.configurationSequence(),
			dc.waitForEvent("terminated"),
			dc.launch(config),
		);

		ensureHasRunWithArgsStarting(root, hasRunFile, `-r json`);
	});

	it("can replace all args using custom tool", async () => {
		const root = fsPath(helloWorldFolder);
		const hasRunFile = prepareHasRunFile(root, "dart_test");

		const config = await startDebugger(dc, helloWorldTestMainFile, {
			customTool: path.join(root, `scripts/custom_test.${customScriptExt}`),
			customToolReplacesArgs: 999999,
			enableAsserts: false,
			noDebug: true,
			// These differ to the usual ones so we can detect they replaced them.
			toolArgs: ["-j2", "-r", "json"],
		});
		await waitAllThrowIfTerminates(dc,
			dc.configurationSequence(),
			dc.waitForEvent("terminated"),
			dc.launch(config),
		);

		ensureHasRunWithArgsStarting(root, hasRunFile, `-j2 -r json`);
	});

	it("stops at a breakpoint", async () => {
		await openFile(helloWorldTestMainFile);
		const config = await startDebugger(dc, helloWorldTestMainFile);
		await dc.hitBreakpoint(config, {
			line: positionOf("^// BREAKPOINT1").line + 1, // positionOf is 0-based, but seems to want 1-based
			path: fsPath(helloWorldTestMainFile),
		});
	});

	it("stops on exception and provides exception details", async () => {
		await openFile(helloWorldTestBrokenFile);
		const config = await startDebugger(dc, helloWorldTestBrokenFile);
		await waitAllThrowIfTerminates(dc,
			dc.configurationSequence(),
			dc.assertStoppedLocation("exception", {}),
			dc.launch(config),
		);

		const variables = await dc.getTopFrameVariables("Exceptions");
		assert.ok(variables);
		const messageVariable = variables.find((v) => v.name === "message");
		assert.ok(messageVariable);
		assert.equal(messageVariable.evaluateName, "$_threadException.message");
		const expectedStart = `"Expected: <2>\n  Actual: <1>`;
		assert.ok(
			messageVariable.value.startsWith(expectedStart),
			`Exception didn't have expected prefix\n` +
			`+ expected - actual\n` +
			`+ ${JSON.stringify(expectedStart)}\n` +
			`- ${JSON.stringify(messageVariable.value)}\n`,
		);
	});

	it.skip("stops at the correct location on exception", async () => {
		// TODO: Check the expected location is in the call stack, and that the frames above it are all marked
		// as deemphasized.
		await openFile(helloWorldTestBrokenFile);
		const config = await startDebugger(dc, helloWorldTestBrokenFile);
		await waitAllThrowIfTerminates(dc,
			dc.configurationSequence(),
			dc.assertStoppedLocation("exception", {
				line: positionOf("^expect(1, equals(2))").line + 1, // positionOf is 0-based, but seems to want 1-based
				path: fsPath(helloWorldTestBrokenFile),
			}),
			dc.launch(config),
		);
	});

	it("sends failure results for failing tests", async () => {
		await openFile(helloWorldTestBrokenFile);
		const config = await startDebugger(dc, helloWorldTestBrokenFile);
		config.noDebug = true;
		await waitAllThrowIfTerminates(dc,
			dc.configurationSequence(),
			dc.assertFailingTest("might fail today"),
			dc.assertOutput("stderr", `Expected: <2>\n  Actual: <1>`),
			dc.launch(config),
		);
	});

	it("builds the expected tree from a test run", async () => {
		await openFile(helloWorldTestTreeFile);
		const config = await startDebugger(dc, helloWorldTestTreeFile);
		config.noDebug = true;
		await waitAllThrowIfTerminates(dc,
			dc.configurationSequence(),
			dc.waitForEvent("terminated"),
			dc.launch(config),
		);

		const expectedResults = getExpectedResults();
		const actualResults = makeTestTextTree({ uriFilter: helloWorldTestTreeFile }).join("\n");

		assert.ok(expectedResults);
		assert.ok(actualResults);
		checkTreeNodeResults(actualResults, expectedResults);
	});

	it("builds the expected tree if tests are run in multiple overlapping sessions", async () => {
		// https://github.com/Dart-Code/Dart-Code/issues/2934
		await openFile(helloWorldTestShortFile);
		const runTests = async () => {
			// Create separate debug clients for each run, else we'll send multiple
			// launchRequests to the same one.
			const testDc = createDebugClient(DebuggerType.DartTest);
			const config = await startDebugger(testDc, helloWorldTestShortFile);
			config.noDebug = true;
			await waitAllThrowIfTerminates(testDc,
				testDc.configurationSequence(),
				testDc.waitForEvent("terminated"),
				testDc.launch(config),
			);
		};
		await Promise.all([
			runTests(),
			runTests(),
		]);

		const expectedResults = getExpectedResults();
		const actualResults = makeTestTextTree({ uriFilter: helloWorldTestShortFile }).join("\n");

		assert.ok(expectedResults);
		assert.ok(actualResults);
		checkTreeNodeResults(actualResults, expectedResults);
	});

	it("runs all tests if given a folder", async () => {
		const config = await startDebugger(dc, "./test/");
		config.noDebug = true;

		const events: vs.DebugSessionCustomEvent[] = [];
		const eventHandler = (e: vs.DebugSessionCustomEvent) => events.push(e);
		dc.on("dart.testNotification", eventHandler);
		await waitAllThrowIfTerminates(dc,
			dc.configurationSequence(),
			dc.waitForEvent("terminated"),
			dc.launch(config),
		);
		dc.removeListener("dart.testNotification", eventHandler);

		const testEvents = events.filter((e) => e.event === "dart.testNotification");
		const suiteEvents = testEvents.filter((e) => {
			const body = e.body as { type?: string };
			return body.type === "suite";
		});
		const suiteNames = suiteEvents.map((e) => path.basename((e.body as SuiteNotification).suite.path));
		suiteNames.sort();

		assert.deepStrictEqual(
			suiteNames,
			[
				"basic_test.dart",
				"broken_test.dart",
				"discovery_large_test.dart",
				"discovery_test.dart",
				"dupe_name_test.dart",
				"dynamic_test.dart",
				"empty_test.dart",
				"environment_test.dart",
				// These excluded tests show up because we for testing they're
				// directly inside the run folder. For the cases we care about (excluding
				// nexted projects, etc.) this wouldn't happen.
				"excluded_test.dart",
				"excluded_test.dart",
				"folder_test.dart",
				"project_test.dart",
				"rename_test.dart",
				"selective1_test.dart",
				"selective2_test.dart",
				"short_test.dart",
				"skip_test.dart",
				"tree_test.dart",
			],
		);
	});

	it("can run nested projects through Test: Run All Tests", async () => {
		let startedSessions = 0;
		let runningSessions = 0;

		const startSub = vs.debug.onDidStartDebugSession((_s) => {
			startedSessions++;
			runningSessions++;
		});
		const endSub = vs.debug.onDidTerminateDebugSession((_s) => {
			runningSessions--;
		});

		try {
			await captureDebugSessionCustomEvents(async () => vs.commands.executeCommand("testing.runAll"));
			// Wait for both project sessions (hello_world and hello_world/example) to have started and terminated.
			await waitFor(
				() => startedSessions === 2 && runningSessions === 0,
				300, // check every 300ms
				60000, // wait up to 60 seconds
			);
		} finally {
			startSub.dispose();
			endSub.dispose();
		}
		const testFiles = [
			helloWorldProjectTestFile,
			helloWorldExampleSubFolderProjectTestFile,
		];

		for (const file of testFiles) {
			await openFile(file);
			const expectedResults = getExpectedResults();
			const actualResults = makeTestTextTree({ uriFilter: file }).join("\n");

			assert.ok(expectedResults);
			assert.ok(actualResults);
			checkTreeNodeResults(actualResults, expectedResults);
		}
	});

	it("can run tests through test controller using default launch template", async () => {
		const config = await captureTestDebugConfigurationForItems(helloWorldTestEnvironmentFile, (suiteNode: vs.TestItem) => [suiteNode]);

		assert.equal(config.env?.LAUNCH_ENV_VAR, "default");
	});

	it("can run tests through test controller using a project node", async () => {
		await privateApi.testDiscoverer?.ensureSuitesDiscovered();

		const projectNode = findProjectNode(fsPath(helloWorldExampleSubFolder));
		const configs = await captureTestDebugConfigurations(() => new vs.TestRunRequest([projectNode]));

		// Only the test from the example sub-project should have been selected.
		assert.deepStrictEqual(
			configs.map((config) => path.basename(config.program!)),
			["project_test.dart"],
		);
	});

	it("allows more-specific default launch template using noDebug flag", async () => {
		const config = await captureTestDebugConfigurationForItems(helloWorldTestEnvironmentFile, (suiteNode: vs.TestItem) => [suiteNode], true);

		assert.equal(config.env?.LAUNCH_ENV_VAR, "noDebugExplicitlyFalse");
	});

	it("resolves relative suite paths when running multiple suites even if custom events arrive before onDidStartDebugSession", async () => {
		// https://github.com/Dart-Code/Dart-Code/issues/6702
		await openFile(helloWorldTestShortFile);
		const expectedResults = getExpectedResults();
		assert.ok(expectedResults);
		await privateApi.testDiscoverer?.ensureSuitesDiscovered();

		const basicSuite = findSuiteNode(fsPath(helloWorldTestMainFile));
		const shortSuite = findSuiteNode(fsPath(helloWorldTestShortFile));
		const initialSuiteCount = privateApi.testModel.suites.size;

		// Simulate VS Code delivering dart.testNotification before onDidStartDebugSession fires.
		sb.stub(privateApi.testCoordinator, "handleDebugSessionStart");

		// Capture custom events directly rather than via captureDebugSessionCustomEvents, which drops
		// events that arrive before onDidStartDebugSession.
		const customEvents: vs.DebugSessionCustomEvent[] = [];
		const eventSub = vs.debug.onDidReceiveDebugSessionCustomEvent((e) => customEvents.push(e));
		defer("Dispose custom event listener", () => eventSub.dispose());

		await privateApi.testController!.runTests(false, false, new vs.TestRunRequest([basicSuite, shortSuite]), fakeCancellationToken);
		const suiteNotifications = customEvents
			.filter((e) => e.event === "dart.testNotification")
			.map((e) => e.body as { type?: string; suite?: { path?: string } })
			.filter((b) => b.type === "suite");
		assert.ok(
			suiteNotifications.some((n) => n.suite?.path === "test/short_test.dart" || n.suite?.path === "test\\short_test.dart"),
			`Expected a relative suite path in ${JSON.stringify(suiteNotifications)}`,
		);

		assert.equal(privateApi.testModel.suites.size, initialSuiteCount);
		const actualResults = makeTestTextTree({ uriFilter: helloWorldTestShortFile }).join("\n");
		checkTreeNodeResults(actualResults, expectedResults);
	});

	it("does not overwrite unrelated test nodes due to overlapping IDs", async () => {
		// When we run an individual test, it will always have an ID of 1. Since the test we ran might
		// not have been ID=1 in the previous run, we need to be sure we update the correct node in the tree.
		// To test it, we'll run the whole suite, ensure the results are as expected, and then re-check it
		// after running a representative subset of tests individually.

		function checkResults(description: string): void {
			logger.info(description);
			const expectedResults = getExpectedResults();
			const actualResults = makeTestTextTree({ uriFilter: helloWorldTestTreeFile }).join("\n");

			assert.ok(expectedResults);
			assert.ok(actualResults);
			checkTreeNodeResults(actualResults, expectedResults, description);
		}

		await runWithoutDebugging(helloWorldTestTreeFile);
		let numRuns = 1;
		checkResults(`After initial run`);
		const visitor = new TestOutlineVisitor(logger, fsPath(helloWorldTestTreeFile));
		const outline = await getExpectedOutline();
		visitor.visit(outline);
		// Run a representative subset of tests individually (covering ID collisions,
		// a dynamic `$` name, a nested group, and a skipped test).
		const allTests = visitor.tests.filter((t) => !t.isGroup);
		const testNamesToRun = [
			"failing group 1 failing test 1 $foo",
			"skipped group 2 skipped group 2.1 passing test 1",
			"passing group 3 passing test 1",
		];
		const testSubset = testNamesToRun.map((fullName) => {
			const test = allTests.find((t) => t.fullName === fullName);
			assert.ok(test, `Expected to find test "${fullName}" in outline`);
			return test;
		});
		for (const test of testSubset) {
			// Run the test.
			const execInfo = testUtils.getTestExecutionInfo(fsPath(helloWorldTestTreeFile), [testUtils.getTestSelectionForOutline(test)], false);
			await runWithoutDebugging(
				execInfo.programUri,
				execInfo.args,
				// Ensure the output contained the test name as a sanity check
				// that it ran. Because some tests have variables added to the
				// end, just stop at the $ to avoid failing on them.
				dc.assertOutputContains("console", test.fullName.split("$")[0]),
			);
			checkResults(`After running ${numRuns++} tests (most recently ${test.fullName})`);
		}
	});

	it("merges same name items together", async () => {
		function checkResults(description: string): void {
			logger.info(description);
			const expectedResults = getExpectedResults();
			const actualResults = makeTestTextTree({ uriFilter: helloWorldTestDupeNameFile, sortByLabel: true }).join("\n");

			assert.ok(expectedResults);
			assert.ok(actualResults);
			checkTreeNodeResults(actualResults, expectedResults);
		}

		await runWithoutDebugging(helloWorldTestDupeNameFile);
		checkResults(`After initial run`);

		const doc = await vs.workspace.openTextDocument(helloWorldTestDupeNameFile);
		const editor = await vs.window.showTextDocument(doc);
		await deferRestoreFile(helloWorldTestDupeNameFile);

		// Insert new lines and save to shift the line numbers on disk and in the outline.
		await editor.edit((e) => e.insert(doc.positionAt(0), "// These\n// are\n// inserted\n// lines.\n\n"));
		await doc.save();

		const visitor = new TestOutlineVisitor(logger, fsPath(helloWorldTestDupeNameFile));
		const outline = await getExpectedOutline(doc);
		visitor.visit(outline);

		// Re-run each group by line, emitting events for all descendant same-name tests.
		const groups = visitor.tests.filter((t) => t.isGroup);
		assert.equal(groups.length, 2);
		for (const [index, group] of groups.entries()) {
			const execInfo = testUtils.getTestExecutionInfo(fsPath(helloWorldTestDupeNameFile), [testUtils.getTestSelectionForOutline(group)], true);
			const expectedTestName = index === 0 ? "group test" : "group test 1";
			await runWithoutDebugging(execInfo.programUri, execInfo.args, dc.assertPassingTest(expectedTestName));
		}
		checkResults(`After running groups`);
	});

	it("can hide skipped tests and groups from tree", async () => {
		await openFile(helloWorldTestTreeFile);
		const config = await startDebugger(dc, helloWorldTestTreeFile);
		config.noDebug = true;
		await waitAllThrowIfTerminates(dc,
			dc.configurationSequence(),
			dc.waitForEvent("terminated"),
			dc.launch(config),
		);

		// First ensure the full results appear.
		let expectedResults = getExpectedResults();
		let actualResults = makeTestTextTree({ uriFilter: helloWorldTestTreeFile }).join("\n");
		assert.ok(actualResults);
		checkTreeNodeResults(actualResults, expectedResults);

		// Check toggling the setting results in the skipped nodes being removed.
		await setConfigForTest("dart", "showSkippedTests", false);
		await delay(300); // Allow time for tree to rebuild.
		// Expected results differ from what's in the file not only because skipped tests are hidden, but because
		// the counts on the containing nodes will also be reduced.
		expectedResults = `
hello_world
    test/tree_test.dart [4/6 passed] Failed
        (setUpAll) Passed (utils.dart)
        (tearDownAll) Passed (utils.dart)
        failing group 1 [2/3 passed] Failed
            passing test 1 \${1 + 1} [1/1 passed] Passed
                passing test 1 2 Passed
            failing test 1 $foo [0/1 passed] Failed
                failing test 1 some string Failed
            group 1.1 [1/1 passed] Passed
                passing test 1 with ' some " quotes and newlines in name Passed
        skipped group 2 [1/2 passed] Failed
            passing test 1 Passed
            failing test 1 Failed
        passing group 3 [1/1 passed] Passed
            passing test 1 Passed
		`.trim();
		actualResults = makeTestTextTree({ uriFilter: helloWorldTestTreeFile }).join("\n");
		assert.ok(actualResults);
		checkTreeNodeResults(actualResults, expectedResults);
	});

	it("restores a hidden skipped group when an un-skipped test inside it runs end-to-end", async () => {
		// https://github.com/Dart-Code/Dart-Code/issues/6698
		await setConfigForTest("dart", "showSkippedTests", false);
		const errorSpy = sb.spy(privateApi.logger, "error");
		const emptyTestPath = fsPath(helloWorldTestEmptyFile);
		const skippedContent = `
import 'package:test/test.dart';

void main() {
  group('skipped group', () {
    test('my test', () {}, skip: true);
  });
  test('visible test', () {});
}
		`.trim();
		const editor = await setSavedEmptyTestContent(skippedContent);
		await getExpectedOutline(editor.document);
		privateApi.testDiscoverer?.forceUpdate(helloWorldTestEmptyFile);

		const controller = privateApi.testController!;
		const createTestRunOriginal = controller.controller.createTestRun.bind(controller.controller);
		const capturedRuns: Array<{
			started: Array<{ item: vs.TestItem; parent: vs.TestItem | undefined; groupInSuite: vs.TestItem | undefined }>;
			passed: vs.TestItem[];
			skipped: vs.TestItem[];
		}> = [];
		const suiteItem = findSuiteNode(emptyTestPath);
		sb.stub(controller.controller, "createTestRun").callsFake((...args: Parameters<typeof controller.controller.createTestRun>) => {
			const run = createTestRunOriginal(...args);
			const record = {
				passed: [] as vs.TestItem[],
				skipped: [] as vs.TestItem[],
				started: [] as Array<{ item: vs.TestItem; parent: vs.TestItem | undefined; groupInSuite: vs.TestItem | undefined }>,
			};
			capturedRuns.push(record);
			const origStarted = run.started.bind(run);
			const origPassed = run.passed.bind(run);
			const origSkipped = run.skipped.bind(run);
			sb.stub(run, "started").callsFake((item: vs.TestItem) => {
				record.started.push({
					groupInSuite: suiteItem.children.get(`GROUP:${emptyTestPath}:skipped group`),
					item,
					parent: item.parent,
				});
				origStarted(item);
			});
			sb.stub(run, "passed").callsFake((item: vs.TestItem, duration?: number) => {
				record.passed.push(item);
				origPassed(item, duration);
			});
			sb.stub(run, "skipped").callsFake((item: vs.TestItem) => {
				record.skipped.push(item);
				origSkipped(item);
			});
			return run;
		});

		// Run 1: my test is skipped so both my test and skipped group hide.
		await controller.runTests(false, false, new vs.TestRunRequest([suiteItem]), fakeCancellationToken);
		assert.equal(suiteItem.children.get(`GROUP:${emptyTestPath}:skipped group`), undefined);
		const run1MyTestStart = capturedRuns[0].started.find((s) => s.item.label === "my test");
		assert.ok(run1MyTestStart);
		assert.deepStrictEqual(capturedRuns[0].skipped, [run1MyTestStart.item]);

		// Edit to un-skip my test, save, and re-run the suite.
		await setTestContent(skippedContent.replace(", skip: true", ""));
		await editor.document.save();
		await getExpectedOutline(editor.document);
		privateApi.testDiscoverer?.forceUpdate(helloWorldTestEmptyFile);

		await controller.runTests(false, false, new vs.TestRunRequest([suiteItem]), fakeCancellationToken);
		const run2MyTestStart = capturedRuns[1].started.find((s) => s.item.label === "my test");
		assert.ok(run2MyTestStart);
		assert.ok(run2MyTestStart.groupInSuite, "Expected skipped group to be attached to suite when my test starts");
		assert.equal(run2MyTestStart.parent, run2MyTestStart.groupInSuite);
		assert.equal(capturedRuns[1].passed.includes(run2MyTestStart.item), true, "Expected run.passed on the same TestItem passed to run.started");
		assert.equal(errorSpy.callCount, 0);
		checkTreeNodeResults(makeTestTextTree({ uriFilter: helloWorldTestEmptyFile }).join("\n"), `
hello_world
    test/empty_test.dart [2/2 passed] Passed
        skipped group [1/1 passed] Passed
            my test Passed
        visible test Passed
		`);
	});

	it.skip("removes stale results when running a full suite", () => {
		// Need to rename a test or something to ensure we get a stale result
		// after a full suite run?
	});

	for (const runByLine of [false, true]) {
		describe(`when running tests by ${runByLine ? "line" : "name"}`, () => {
			beforeEach("set config.testInvocationMode", async () => {
				await setConfigForTest("dart", "testInvocationMode", runByLine ? "line" : "name");
			});

			// Only tests that pass a test selection are affected by the invocation
			// mode, so only those run in both modes here.

			it("can run tests from codelens", async function () {
				const search = `test^(".split() splits`;
				const testName = "String .split() splits the string on the delimiter";

				await checkRunSingleTestFromCodeLens(this, helloWorldTestMainFile, search, testName);
			});

			it("can run tests from codelens with greater than", async function () {
				const search = `test^("without quotes List<String>`;
				const testName = "greater than without quotes List<String>";

				await checkRunSingleTestFromCodeLens(this, helloWorldTestMainFile, search, testName, { captureConfigOnly: runByLine });
			});

			it("can run tests from codelens with greater than after quote", async function () {
				const search = `test^('with quotes ">= foo`;
				const testName = `greater than with quotes ">= foo"`;

				await checkRunSingleTestFromCodeLens(this, helloWorldTestMainFile, search, testName, { captureConfigOnly: runByLine });
			});

			it("can run tests from codelens with backticks", async function () {
				const search = `test^('\`with backticks`;
				const testName = "`with backticks`";

				await checkRunSingleTestFromCodeLens(this, helloWorldTestMainFile, search, testName, { captureConfigOnly: runByLine });
			});

			it("warns if multiple tests run when one was expected", async function () {
				// SDK DAP doesn't warn on this, but will be handled by package:test in future
				// https://github.com/dart-lang/test/issues/1571
				this.skip();

				await openFile(helloWorldTestDupeNameFile);
				const config = await getResolvedDebugConfiguration(
					testUtils.getLaunchConfig(
						true,
						false,
						false,
						fsPath(helloWorldTestDupeNameFile),
						[{ name: "group test", isGroup: false, position: undefined }],
						runByLine,
						false,
						undefined,
						undefined,
					),
				);
				await dc.start();
				await waitAllThrowIfTerminates(dc,
					dc.configurationSequence(),
					dc.assertOutputContains("console", "You may have multiple tests with the same name"),
					dc.waitForEvent("terminated"),
					dc.launch(config),
				);
			});

			it("can run a selection of tests across multiple files", async () => {
				// Discover tests in these files.
				await openFile(helloWorldTestSelective1File);
				await openFile(helloWorldTestSelective2File);

				const testItems: vs.TestItem[] = [];

				// Pick multiple tests from multiple files to run.
				const suite1Node = findSuiteNode(fsPath(helloWorldTestSelective1File));
				testItems.push(suite1Node.children.get(`TEST:${fsPath(helloWorldTestSelective1File)}:pass one`)!);
				testItems.push(suite1Node.children.get(`TEST:${fsPath(helloWorldTestSelective1File)}:pass two`)!);
				const suite2Node = findSuiteNode(fsPath(helloWorldTestSelective2File));
				testItems.push(suite2Node.children.get(`TEST:${fsPath(helloWorldTestSelective2File)}:fail one`)!);
				testItems.push(suite2Node.children.get(`TEST:${fsPath(helloWorldTestSelective2File)}:fail two`)!);

				const configs = await captureTestDebugConfigurations(() => new vs.TestRunRequest(testItems));
				const launchText = configs.map((config) => [config.program, ...(config.args ?? []), ...(config.toolArgs ?? [])].join(" ")).join("\n");

				// One launch per file, and each requested test is identified either by name or line.
				assert.equal(configs.length, 2);
				for (const item of testItems) {
					assert.ok(launchText.includes(path.basename(fsPath(item.uri!))), launchText);
					const selector = runByLine ? `?line=${item.range!.start.line + 1}` : item.label;
					assert.ok(launchText.includes(selector), `Missing ${selector} in ${launchText}`);
				}
			});

			if (runByLine) {
				describe("dynamic tests", () => {
					const issues = [4021, 4150, 4168, 4099, 4250];
					for (const issueNumber of issues) {
						it(`DartCode issue ${issueNumber}`, async function () {
							const issueText = `^https://github.com/Dart-Code/Dart-Code/issues/${issueNumber}`;
							await checkRunSingleTestFromCodeLens(this, helloWorldTestDynamicFile, issueText, undefined, { lineDelta: 1 }); // delta +1 because comment is on line before the test
						});
					}
				});
			}
		});
	}

	describe("auto test invocation mode", () => {
		beforeEach("set config.testInvocationMode", () => setConfigForTest("dart", "testInvocationMode", "auto"));

		it("uses line numbers for a saved file when the test name contains $", async () => {
			const config = await captureTestDebugConfiguration(helloWorldTestTreeFile, (test: TestOutlineInfo) => test.fullName.includes("$"));

			assert.ok(config.program!.includes("?line="), `Expected to run by line, got program ${config.program}`);
			assert.ok(!config.toolArgs?.includes("--name"), `Expected no --name arg, got ${JSON.stringify(config.toolArgs)}`);
		});

		it("uses the test name for a saved file when the test name does not contain $", async () => {
			const config = await captureTestDebugConfiguration(helloWorldTestMainFile, (test: TestOutlineInfo) => !test.fullName.includes("$") && !test.isGroup);

			assert.ok(!config.program!.includes("?line="), `Expected to run by name, got program ${config.program}`);
			assert.ok(config.toolArgs?.includes("--name"), `Expected a --name arg, got ${JSON.stringify(config.toolArgs)}`);
		});

		it("uses the test name when the file is unsaved even if the test name contains $", async () => {
			// Unsaved files may format-on-save and shift lines, so we don't use line numbers.
			const editor = await openFile(helloWorldTestTreeFile);
			await editor.edit((eb) => eb.insert(new vs.Position(0, 0), "// unsaved\n"));
			const config = await captureTestDebugConfiguration(helloWorldTestTreeFile, (test: TestOutlineInfo) => test.fullName.includes("$"));

			assert.ok(!config.program!.includes("?line="), `Expected to run by name, got program ${config.program}`);
			assert.ok(config.toolArgs?.includes("--name"), `Expected a --name arg, got ${JSON.stringify(config.toolArgs)}`);
		});

		it("uses line numbers for a saved file when the test is outside top-level main()", async () => {
			// "nested helper test" is declared inside a local helper function in
			// discovery_test.dart, so its static name may not match the runtime
			// name and it must run by line even though it contains no "$".
			const config = await captureTestDebugConfiguration(helloWorldTestDiscoveryFile, (test: TestOutlineInfo) => test.fullName === "nested helper test");

			assert.ok(config.program!.includes("?line="), `Expected to run by line, got program ${config.program}`);
			assert.ok(!config.toolArgs?.includes("--name"), `Expected no --name arg, got ${JSON.stringify(config.toolArgs)}`);
		});

		it("uses the test name when a helper-defined test is in an unsaved file", async () => {
			// Unsaved files may format-on-save and shift lines, so even tests
			// outside top-level main() fall back to name-based execution.
			const editor = await openFile(helloWorldTestDiscoveryFile);
			await editor.edit((eb) => eb.insert(new vs.Position(0, 0), "// unsaved\n"));
			const config = await captureTestDebugConfiguration(helloWorldTestDiscoveryFile, (test: TestOutlineInfo) => test.fullName === "nested helper test");

			assert.ok(!config.program!.includes("?line="), `Expected to run by name, got program ${config.program}`);
			assert.ok(config.toolArgs?.includes("--name"), `Expected a --name arg, got ${JSON.stringify(config.toolArgs)}`);
		});
	});

	it("can run tests outside of main()", async function () {
		await setSavedEmptyTestContent(`
import 'package:test/test.dart';

void main() {
  group('group1', () {
    t();
  });
}

void t() {
  group('group2', () {
    test('test1', () {
      expect(1, 1);
    });
  });
}
		`.trim());

		await checkRunSingleTestFromCodeLens(this, helloWorldTestEmptyFile, "tes^t1", "group2 test1"); // We won't build the full name because we can't see it.
	});

	it("shows a hint when a computed --name filter matches no tests", async () => {
		// https://github.com/Dart-Code/Dart-Code/issues/6694
		await setConfigForTest("dart", "testInvocationMode", "name");
		await setSavedEmptyTestContent(`
import 'package:test/test.dart';

void main() {
  final names = ['first', 'second'];

  group('suite', () {
    for (final name in names) {
      group(name, () {
        test('works', () {
          expect(1 + 1, 2);
        });
      });
    }
  });
}
		`.trim());

		const rawConfig = await captureTestDebugConfiguration(
			helloWorldTestEmptyFile,
			(test) => !test.isGroup && test.fullName === "suite name works",
		);
		assert.equal(rawConfig.hasComputedTestNameFilter, true);

		const config = await getResolvedDebugConfiguration(rawConfig);
		await dc.start();
		await waitAllThrowIfTerminates(dc,
			dc.configurationSequence(),
			dc.assertOutputContains("stderr", "No tests match regular expression"),
			dc.assertOutputContains("stderr", "group('$name', ...)"),
			dc.waitForEvent("terminated"),
			dc.launch(config),
		);
	});

	it("keeps test model updated as documents change", async () => {
		await setSavedEmptyTestContent(`
import 'package:test/test.dart';
import 'package:test_reflective_loader/test_reflective_loader.dart';

void main() {
  defineReflectiveSuite(() {
    defineReflectiveTests(MyTest);
  });

  group('group1', () {
    test('test1', () {
      expect(1, 1);
    });
  });
}

@reflectiveTest
class MyTest {
  void test_reflected() {
    expect(1, 1);
  }
}
		`.trim());
		await getExpectedOutline();


		// Initial locations.
		await runWithoutDebugging(helloWorldTestEmptyFile);
		await waitForResult(() => getTestRanges(helloWorldTestEmptyFile).includes("MyTest | test_reflected"));
		assert.equal(
			getTestRanges(helloWorldTestEmptyFile),
			`
test/empty_test.dart
	group1: 8:2-12:4
		test1: 9:4-11:6
	MyTest | test_reflected: 17:2-18:2
			`.trim(),
			"",
		);


		// Insert a line at the start of the doc and ensure everything updates.
		await currentEditor().edit((eb) => eb.insert(new vs.Position(0, 0), "// new first line\n"));
		await getExpectedOutline();
		privateApi.testDiscoverer?.forceUpdate(helloWorldTestEmptyFile);
		assert.equal(
			getTestRanges(helloWorldTestEmptyFile),
			`
test/empty_test.dart
	group1: 9:2-13:4
		test1: 10:4-12:6
	MyTest | test_reflected: 18:2-19:2
			`.trim(),
		);
	});

	it("discovers, runs by name, and matches triple-quoted interpolated test and group names end-to-end", async function () {
		// https://github.com/Dart-Code/Dart-Code/issues/6709
		await setSavedEmptyTestContent(`
import 'package:test/test.dart';

void main() {
  const x = 1;

  test('''hello $x''', () {
    expect(1, 1);
  });

  group("""grp $x""", () {
    test('inner', () {
      expect(1, 1);
    });
  });

  test('''
  multiline $x
''', () {
    expect(1, 1);
  });
}
		`.trim());
		await getExpectedOutline();
		privateApi.testDiscoverer?.forceUpdate(helloWorldTestEmptyFile);

		checkTreeNodeResults(makeTestTextTree({ uriFilter: helloWorldTestEmptyFile }).join("\n"), `
hello_world
    test/empty_test.dart [0/2 passed] Unknown
        hello $x Unknown
        grp $x
        multiline $x Unknown
		`);

		// Whole-suite run matches and re-parents runtime results under the outline nodes without duplicates.
		const controller = privateApi.testController!;
		const suiteItem = findSuiteNode(fsPath(helloWorldTestEmptyFile));
		await controller.runTests(false, false, new vs.TestRunRequest([suiteItem]), fakeCancellationToken);

		checkTreeNodeResults(makeTestTextTree({ uriFilter: helloWorldTestEmptyFile }).join("\n"), `
hello_world
    test/empty_test.dart [3/3 passed] Passed
        hello $x [1/1 passed] Passed
            hello 1 Passed
        grp $x [1/1 passed] Passed
            grp 1 [1/1 passed] Passed
                inner Passed
        multiline $x [1/1 passed] Passed
            multiline 1 Passed
		`);

		// Running individual triple-quoted interpolated tests and groups by name must match and pass.
		await setConfigForTest("dart", "testInvocationMode", "name");
		await checkRunSingleTestFromCodeLens(this, helloWorldTestEmptyFile, `test^('''hello $x'''`, "hello $x");
		await checkRunSingleTestFromCodeLens(this, helloWorldTestEmptyFile, `test^('''\n  multiline`, "  multiline $x\n");

		const grpOutlineItem = suiteItem.children.get(`GROUP:${fsPath(helloWorldTestEmptyFile)}:grp $x`);
		assert.ok(grpOutlineItem, "Expected triple-quoted dynamic group item in test tree");
		const groupEvents = await captureDebugSessionCustomEvents(() =>
			controller.runTests(false, false, new vs.TestRunRequest([grpOutlineItem]), fakeCancellationToken),
		);
		assert.equal(groupEvents.filter(isTestDoneSuccessNotification).length, 1);
	});

	it("populates runtime groups and tests under dynamic groups without phantom duplicates", async () => {
		// https://github.com/Dart-Code/Dart-Code/issues/3910
		await setSavedEmptyTestContent(`
import 'package:test/test.dart';

void main() {
  for (var testType in ['a', 'b']) {
    group('group $testType', () {
      test('does X', () {
        expect(1, 1);
      });

      test('does Y', () {
        expect(1, 1);
      });
    });

    group('multiline \${\n      testType\n    } end \${testType}', () {
      test('works', () {
        expect(1, 1);
      });
    });
  }

  group('multiline unrelated', () {
    test('stays separate', () {
      expect(1, 1);
    });
  });

  group('price \\$5', () {
    test('calculates tax', () {
      expect(1, 1);
    });
  });

  group(r'raw price $foo', () {
    test('calculates total', () {
      expect(1, 1);
    });
  });
}
		`.trim());
		await getExpectedOutline();
		privateApi.testDiscoverer?.forceUpdate(helloWorldTestEmptyFile);

		const beforeRunTree = `
hello_world
    test/empty_test.dart [0/3 passed] Unknown
        group $testType
        multiline \${testType} end \${testType}
        multiline unrelated [0/1 passed] Unknown
            stays separate Unknown
        price $5 [0/1 passed] Unknown
            calculates tax Unknown
        raw price $foo [0/1 passed] Unknown
            calculates total Unknown
		`;
		checkTreeNodeResults(makeTestTextTree({ uriFilter: helloWorldTestEmptyFile }).join("\n"), beforeRunTree);

		await runWithoutDebugging(helloWorldTestEmptyFile);

		const afterRunTree = `
hello_world
    test/empty_test.dart [9/9 passed] Passed
        group $testType [4/4 passed] Passed
            group a [2/2 passed] Passed
                does X Passed
                does Y Passed
            group b [2/2 passed] Passed
                does X Passed
                does Y Passed
        multiline \${testType} end \${testType} [2/2 passed] Passed
            multiline a end a [1/1 passed] Passed
                works Passed
            multiline b end b [1/1 passed] Passed
                works Passed
        multiline unrelated [1/1 passed] Passed
            stays separate Passed
        price $5 [1/1 passed] Passed
            calculates tax Passed
        raw price $foo [1/1 passed] Passed
            calculates total Passed
		`;
		checkTreeNodeResults(makeTestTextTree({ uriFilter: helloWorldTestEmptyFile }).join("\n"), afterRunTree);

		// Subsequent Outline updates must preserve the runtime children without re-introducing phantom nodes.
		privateApi.testDiscoverer?.forceUpdate(helloWorldTestEmptyFile);
		checkTreeNodeResults(makeTestTextTree({ uriFilter: helloWorldTestEmptyFile }).join("\n"), afterRunTree);

		// Full multi-line ranges from TestOutlineVisitor must still be resolved for tests inside dynamic and literal-dollar groups.
		const ranges = getTestRanges(helloWorldTestEmptyFile);
		assert.ok(ranges.includes("does X: 5:6-7:8"), `Expected full range for does X in:\n${ranges}`);
		assert.ok(ranges.includes("does Y: 9:6-11:8"), `Expected full range for does Y in:\n${ranges}`);
		assert.ok(ranges.includes("works: 17:6-19:8"), `Expected full range for works in:\n${ranges}`);
		assert.ok(ranges.includes("stays separate: 24:4-26:6"), `Expected full range for stays separate in:\n${ranges}`);
		assert.ok(ranges.includes("calculates tax: 30:4-32:6"), `Expected full range for calculates tax in:\n${ranges}`);
		assert.ok(ranges.includes("calculates total: 36:4-38:6"), `Expected full range for calculates total in:\n${ranges}`);
	});

	it("discovers, runs, and filters tests and subgroups inside unnamed group('') end-to-end", async function () {
		// https://github.com/Dart-Code/Dart-Code/issues/6671
		await setSavedEmptyTestContent(`
import 'package:test/test.dart';

void main() {
  test('top level test', () {});
  group('', () {
    test('failing test in unnamed group', () {
      expect(1, equals(2));
    });
    group('', () {
      test('nested unnamed test', () {});
    });
    group('nested group', () {
      test('nested test', () {});
    });
  });
  group('named outer', () {
    group('', () {
      test('inner test', () {});
    });
  });
  group('dynamic outer', () {
    for (final suffix in ['', 'alternate']) {
      group('$suffix', () {
        test('works', () {
          expect(suffix, equals('alternate'));
        });
      });
    }
  });
}
		`.trim());
		await getExpectedOutline();
		privateApi.testDiscoverer?.forceUpdate(helloWorldTestEmptyFile);

		checkTreeNodeResults(makeTestTextTree({ uriFilter: helloWorldTestEmptyFile }).join("\n"), `
hello_world
    test/empty_test.dart [0/5 passed] Unknown
        top level test Unknown
        failing test in unnamed group Unknown
        nested unnamed test Unknown
        nested group [0/1 passed] Unknown
            nested test Unknown
        named outer [0/1 passed] Unknown
            inner test Unknown
        dynamic outer Unknown
            $suffix
		`);

		const controller = privateApi.testController!;
		const suiteItem = findSuiteNode(fsPath(helloWorldTestEmptyFile));
		await controller.runTests(false, false, new vs.TestRunRequest([suiteItem]), fakeCancellationToken);

		checkTreeNodeResults(makeTestTextTree({ uriFilter: helloWorldTestEmptyFile }).join("\n"), `
hello_world
    test/empty_test.dart [5/7 passed] Failed
        top level test Passed
        failing test in unnamed group Failed
        nested unnamed test Passed
        nested group [1/1 passed] Passed
            nested test Passed
        named outer [1/1 passed] Passed
            inner test Passed
        dynamic outer [1/2 passed] Failed
            $suffix [1/2 passed] Failed
                alternate [1/1 passed] Passed
                    works Passed
                works Failed
		`);

		const ranges = getTestRanges(helloWorldTestEmptyFile);
		assert.ok(ranges.includes("failing test in unnamed group: 5:4-7:6"), `Expected full range for failing test in:\n${ranges}`);
		assert.ok(ranges.includes("nested group: 11:4-13:6"), `Expected full range for nested group in:\n${ranges}`);
		assert.ok(ranges.includes("nested test: 12:6-12:32"), `Expected full range for nested test in:\n${ranges}`);
		assert.ok(ranges.includes("named outer: 15:2-19:4"), `Expected full range for named outer in:\n${ranges}`);
		assert.ok(ranges.includes("inner test: 17:6-17:31"), `Expected full range for inner test in:\n${ranges}`);

		// Running an individual test inside group('') by name must match and pass.
		await setConfigForTest("dart", "testInvocationMode", "name");
		await checkRunSingleTestFromCodeLens(this, helloWorldTestEmptyFile, `test^('inner test'`, "named outer  inner test");
	});

	it("reports errors thrown in main() before setUp() in TestController and clears them when fixed", async () => {
		// https://github.com/Dart-Code/Dart-Code/issues/6437
		const emptyTestPath = fsPath(helloWorldTestEmptyFile);
		const editor = await setSavedEmptyTestContent(`
import "package:test/test.dart";

void main() {
  print("before throw");
  final Foo f = Foo();

  test("calculate", () {
    expect(f.value, 42);
  });
}

class Foo {
  final int value = 42;
  Foo() {
    throw Exception("Foo constructor error");
  }
}
		`.trim());
		await getExpectedOutline(editor.document);
		privateApi.testDiscoverer?.forceUpdate(helloWorldTestEmptyFile);

		const controller = privateApi.testController!;
		const seenLoadLabels: string[] = [];
		const treeChangeSub = privateApi.testModel.onDidChangeTreeData((e) => {
			if (e?.node.path === emptyTestPath && "name" in e.node && e.node.name === testUtils.suiteLoadTestName && e.node.label)
				seenLoadLabels.push(e.node.label);
		});
		defer("Dispose tree change listener", () => treeChangeSub.dispose());
		const createTestRunOriginal = controller.controller.createTestRun.bind(controller.controller);
		const capturedRuns: Array<{
			enqueued: ReturnType<typeof sb.spy>;
			started: ReturnType<typeof sb.spy>;
			appendOutput: ReturnType<typeof sb.spy>;
			errored: ReturnType<typeof sb.spy>;
			passed: ReturnType<typeof sb.spy>;
		}> = [];
		sb.stub(controller.controller, "createTestRun").callsFake((...args: Parameters<typeof controller.controller.createTestRun>) => {
			const run = createTestRunOriginal(...args);
			capturedRuns.push({
				appendOutput: sb.spy(run, "appendOutput"),
				enqueued: sb.spy(run, "enqueued"),
				errored: sb.spy(run, "errored"),
				passed: sb.spy(run, "passed"),
				started: sb.spy(run, "started"),
			});
			return run;
		});

		const run1SuiteItem = findSuiteNode(emptyTestPath);
		const calculateItem = run1SuiteItem.children.get(`TEST:${emptyTestPath}:calculate`)!;
		await controller.runTests(false, false, new vs.TestRunRequest([calculateItem]), fakeCancellationToken);

		const loadingItem = run1SuiteItem.children.get(`TEST:${emptyTestPath}:${testUtils.suiteLoadTestName}`);
		assert.ok(loadingItem, "Expected (loading) item under suite");
		assert.equal(seenLoadLabels.includes("Loading..."), true, `Expected "Loading..." in ${seenLoadLabels.join(", ")}`);
		assert.equal(seenLoadLabels.includes("Failed to load"), true, `Expected "Failed to load" in ${seenLoadLabels.join(", ")}`);
		assert.equal(loadingItem.label, "Failed to load");
		assert.equal(loadingItem.tags.some((tag) => tag.id === "DartRunnableTest"), false);

		const run1Output = capturedRuns[0].appendOutput.getCalls().map((c) => String(c.args[0])).join("");
		assert.equal(run1Output.split("before throw").length - 1, 1, run1Output);
		assert.ok(run1Output.includes("Foo constructor error"), run1Output);
		assert.equal(capturedRuns[0].errored.callCount, 1);
		assert.equal(capturedRuns[0].errored.firstCall.args[0], loadingItem);
		const run1Message = capturedRuns[0].errored.firstCall.args[1] as vs.TestMessage;
		const run1MessageText = typeof run1Message.message === "string" ? run1Message.message : run1Message.message.value;
		assert.ok(run1MessageText.includes("before throw"), run1MessageText);
		assert.ok(run1MessageText.includes("Foo constructor error"), run1MessageText);
		checkTreeNodeResults(makeTestTextTree({ uriFilter: helloWorldTestEmptyFile }).join("\n"), `
hello_world
    test/empty_test.dart [0/1 passed] Failed
        calculate Unknown
        Failed to load Failed
		`);

		await controller.runTests(false, false, new vs.TestRunRequest([run1SuiteItem]), fakeCancellationToken);
		assert.equal(capturedRuns[1].enqueued.calledWith(calculateItem), true);
		assert.equal(capturedRuns[1].enqueued.calledWith(loadingItem), false);
		assert.equal(capturedRuns[1].errored.callCount, 1);
		assert.equal(capturedRuns[1].errored.firstCall.args[0], run1SuiteItem.children.get(`TEST:${emptyTestPath}:${testUtils.suiteLoadTestName}`));

		await setTestContent(`
import "package:test/test.dart";

void main() {
  print("in main");
  final Foo f = Foo();

  test("calculate", () {
    expect(f.value, 42);
  });
}

class Foo {
  final int value = 42;
}
		`.trim());
		await editor.document.save();
		await getExpectedOutline(editor.document);
		privateApi.testDiscoverer?.forceUpdate(helloWorldTestEmptyFile);

		const updatedCalculateItem = findSuiteNode(emptyTestPath).children.get(`TEST:${emptyTestPath}:calculate`)!;
		await controller.runTests(false, false, new vs.TestRunRequest([updatedCalculateItem]), fakeCancellationToken);

		assert.equal(capturedRuns[2].started.callCount, 1);
		assert.equal(capturedRuns[2].started.firstCall.args[0], updatedCalculateItem);
		assert.equal(capturedRuns[2].appendOutput.getCalls().some((c) => (c.args[2] as vs.TestItem | undefined)?.id.endsWith(`:${testUtils.suiteLoadTestName}`)), false);
		const run3Output = capturedRuns[2].appendOutput.getCalls().map((c) => String(c.args[0])).join("");
		assert.ok(run3Output.includes("in main"), run3Output);
		assert.equal(capturedRuns[2].passed.callCount, 1);
		assert.equal(capturedRuns[2].passed.firstCall.args[0], updatedCalculateItem);
		assert.equal(findSuiteNode(emptyTestPath).children.get(`TEST:${emptyTestPath}:${testUtils.suiteLoadTestName}`), undefined);
		checkTreeNodeResults(makeTestTextTree({ uriFilter: helloWorldTestEmptyFile }).join("\n"), `
hello_world
    test/empty_test.dart [1/1 passed] Passed
        calculate Passed
		`);
	});

	it("keeps (setUpAll) and (tearDownAll) nodes in the tree while excluding them from test counts", async () => {
		// https://github.com/Dart-Code/Dart-Code/issues/6443
		const emptyTestPath = fsPath(helloWorldTestEmptyFile);
		const utilsPath = path.join(path.dirname(emptyTestPath), "utils.dart");
		const editor = await setSavedEmptyTestContent(`
import "package:test/test.dart";

import "utils.dart";

void main() {
  group("group A", () {
    setUpAll(() {
      print("in A setUpAll");
      throw Exception("A setUpAll error");
    });

    test("test A", () {
      expect(1, 1);
    });
  });

  group("group B", () {
    setupTests();

    test("test B", () {
      expect(1, 1);
    });
  });
}
		`.trim());
		await getExpectedOutline(editor.document);
		privateApi.testDiscoverer?.forceUpdate(helloWorldTestEmptyFile);

		const controller = privateApi.testController!;
		const createTestRunOriginal = controller.controller.createTestRun.bind(controller.controller);
		const capturedRuns: Array<{
			errored: ReturnType<typeof sb.spy>;
			passed: ReturnType<typeof sb.spy>;
		}> = [];
		sb.stub(controller.controller, "createTestRun").callsFake((...args: Parameters<typeof controller.controller.createTestRun>) => {
			const run = createTestRunOriginal(...args);
			capturedRuns.push({
				errored: sb.spy(run, "errored"),
				passed: sb.spy(run, "passed"),
			});
			return run;
		});

		const run1SuiteItem = findSuiteNode(emptyTestPath);
		await controller.runTests(false, false, new vs.TestRunRequest([run1SuiteItem]), fakeCancellationToken);

		const groupAItem = run1SuiteItem.children.get(`GROUP:${emptyTestPath}:group A`)!;
		const groupBItem = run1SuiteItem.children.get(`GROUP:${emptyTestPath}:group B`)!;
		const groupASetUpAllItem = groupAItem.children.get(`TEST:${emptyTestPath}:group A (setUpAll)`);
		const groupBSetUpAllItem = groupBItem.children.get(`TEST:${emptyTestPath}:group B (setUpAll)`);
		const groupBTearDownAllItem = groupBItem.children.get(`TEST:${emptyTestPath}:group B (tearDownAll)`);
		assert.ok(groupASetUpAllItem, "Expected group A (setUpAll) item under group A");
		assert.equal(groupASetUpAllItem.label, "(setUpAll)");
		assert.equal(groupASetUpAllItem.tags.some((tag) => tag.id === "DartRunnableTest"), false);
		assert.equal(fsPath(groupASetUpAllItem.uri!), emptyTestPath);
		assert.equal(groupASetUpAllItem.range?.start.line, positionOf("^setUpAll(() {", editor.document).line);

		assert.ok(groupBSetUpAllItem, "Expected group B (setUpAll) item under group B");
		assert.equal(groupBSetUpAllItem.tags.some((tag) => tag.id === "DartRunnableTest"), false);
		assert.equal(fsPath(groupBSetUpAllItem.uri!), utilsPath);
		assert.ok(groupBTearDownAllItem, "Expected group B (tearDownAll) item under group B");
		assert.equal(groupBTearDownAllItem.tags.some((tag) => tag.id === "DartRunnableTest"), false);
		assert.equal(fsPath(groupBTearDownAllItem.uri!), utilsPath);

		assert.equal(capturedRuns[0].errored.callCount, 1);
		assert.equal(capturedRuns[0].passed.callCount, 4);
		assert.equal(capturedRuns[0].errored.firstCall.args[0], groupASetUpAllItem);
		const run1Message = capturedRuns[0].errored.firstCall.args[1] as vs.TestMessage;
		const run1MessageText = typeof run1Message.message === "string" ? run1Message.message : run1Message.message.value;
		assert.ok(run1MessageText.includes("in A setUpAll"), run1MessageText);
		assert.ok(run1MessageText.includes("A setUpAll error"), run1MessageText);
		checkTreeNodeResults(makeTestTextTree({ uriFilter: helloWorldTestEmptyFile }).join("\n"), `
hello_world
    test/empty_test.dart [1/2 passed] Failed
        group A [0/1 passed] Failed
            (setUpAll) Failed
            test A Unknown
            (tearDownAll) Passed
        group B [1/1 passed] Passed
            (setUpAll) Passed (utils.dart)
            (tearDownAll) Passed (utils.dart)
            test B Passed
		`);

		await setTestContent(`
import "package:test/test.dart";

import "utils.dart";

void main() {
  group("group A", () {
    setUpAll(() {
      print("A fixed");
    });

    test("test A", () {
      expect(1, 1);
    });
  });

  group("group B", () {
    setupTests();

    test("test B", () {
      expect(1, 1);
    });
  });
}
		`.trim());
		await editor.document.save();
		await getExpectedOutline(editor.document);
		privateApi.testDiscoverer?.forceUpdate(helloWorldTestEmptyFile);

		const run2SuiteItem = findSuiteNode(emptyTestPath);
		await controller.runTests(false, false, new vs.TestRunRequest([run2SuiteItem]), fakeCancellationToken);

		assert.equal(capturedRuns[1].errored.callCount, 0);
		assert.equal(capturedRuns[1].passed.callCount, 6);
		checkTreeNodeResults(makeTestTextTree({ uriFilter: helloWorldTestEmptyFile }).join("\n"), `
hello_world
    test/empty_test.dart [2/2 passed] Passed
        group A [1/1 passed] Passed
            (setUpAll) Passed
            test A Passed
            (tearDownAll) Passed
        group B [1/1 passed] Passed
            (setUpAll) Passed (utils.dart)
            (tearDownAll) Passed (utils.dart)
            test B Passed
		`);
	});

	describe("collects coverage", () => {
		let addCoverageStub: SinonStub | undefined;

		beforeEach(() => {
			const controller = privateApi.testController!;
			const createTestRunOriginal = controller.controller.createTestRun.bind(controller.controller);
			const createTestRunStub = sb.stub(controller.controller, "createTestRun");
			createTestRunStub.callsFake((request: vs.TestRunRequest) => {
				const originalResult = createTestRunOriginal(request);
				addCoverageStub = sb.stub(originalResult, "addCoverage");
				return originalResult;
			});
		});

		it("for a basic test", async () => {
			// Discover tests.
			await openFile(helloWorldTestMainFile);
			const controller = privateApi.testController!;

			const suiteNode = findSuiteNode(fsPath(helloWorldTestMainFile));
			const testRequest = new vs.TestRunRequest([suiteNode]);

			await controller.runTests(false, true, testRequest, fakeCancellationToken);

			assert(addCoverageStub?.calledOnce);
			const coverage = addCoverageStub.firstCall.args[0] as DartFileCoverage;
			assert.equal(fsPath(coverage.uri), fsPath(helloWorldMainLibFile)); // App file, not test file.
			assert.ok(coverage.statementCoverage.covered > 0);
			assert.ok(coverage.statementCoverage.total > 0);
		});

		it("and includes dependencies and excludes configured paths", async function () {
			const testCapabilities = getPackageTestCapabilitiesForDartProject(privateApi.logger, privateApi.workspaceContext, fsPath(helloWorldExampleSubFolder));
			if (!testCapabilities.supportsCoveragePackage)
				this.skip();

			let terminatedSession: vs.DebugSession | undefined;
			const endSub = vs.debug.onDidTerminateDebugSession((s) => terminatedSession = s);
			try {
				// Discover tests.
				await openFile(helloWorldExampleSubFolderProjectTestFile);

				const controller = privateApi.testController!;
				const suiteNode = findSuiteNode(fsPath(helloWorldExampleSubFolderProjectTestFile));
				const testRequest = new vs.TestRunRequest([suiteNode]);

				await controller.runTests(false, true, testRequest, fakeCancellationToken);

				assert(addCoverageStub?.called);
				const coverageFiles = addCoverageStub.getCalls().map((call) => fsPath((call.args[0] as DartFileCoverage).uri));
				assert.deepStrictEqual(coverageFiles, [fsPath(helloWorldExampleSubFolderPrinterFile), fsPath(helloWorldPrinterFile)]);

				// Re-parse the generated coverage with an exclude pattern without re-running `dart test`.
				assert.ok(terminatedSession);
				addCoverageStub.resetHistory();
				await setConfigForTest("dart", "coverageExcludePatterns", ["**/example/**"]);
				const run = controller.controller.createTestRun(testRequest);
				try {
					controller.registerTestRun(terminatedSession.configuration.dartCodeDebugSessionID as string, run, { wasStartedByTestRunner: true });
					controller.handleDebugSessionEnd(terminatedSession);
				} finally {
					run.end();
				}

				assert(addCoverageStub?.called);
				const filteredCoverageFiles = addCoverageStub.getCalls().map((call) => fsPath((call.args[0] as DartFileCoverage).uri));
				assert.deepStrictEqual(filteredCoverageFiles, [fsPath(helloWorldPrinterFile)]);
			} finally {
				endSub.dispose();
			}
		});

		it("uses correct regex for --coverage-package", function () {
			const testCapabilities = getPackageTestCapabilitiesForDartProject(privateApi.logger, privateApi.workspaceContext, fsPath(helloWorldExampleSubFolder));
			if (!testCapabilities.supportsCoveragePackage)
				this.skip();

			const config = testUtils.getLaunchConfig(
				false, // noDebug
				true, // includeCoverage
				false, // isFlutter
				fsPath(helloWorldExampleSubFolderProjectTestFile),
				undefined, // testSelection
				false, // shouldRunTestByLine
				undefined, // runSkipped
				undefined, // template
				testCapabilities,
				["hello_world", "hello_world_example"], // workspacePackageNames
			);

			const toolArgs = (config as { toolArgs?: string[] }).toolArgs ?? [];
			const coveragePackages: string[] = [];
			for (let i = 0; i < toolArgs.length - 1; i++) {
				if (toolArgs[i] === "--coverage-package")
					coveragePackages.push(toolArgs[i + 1]);
			}

			assert.deepStrictEqual(
				coveragePackages,
				[`^hello_world$`, `^hello_world_example$`],
			);
		});
	});

	it("does not execute excluded tests when running a suite from TestController", async () => {
		await openFile(helloWorldTestBrokenFile);
		await getExpectedOutline(currentEditor().document);
		privateApi.testDiscoverer?.forceUpdate(helloWorldTestBrokenFile);

		const brokenPath = fsPath(helloWorldTestBrokenFile);
		const suiteItem = findSuiteNode(brokenPath);
		const groupItem = suiteItem.children.get(`GROUP:${brokenPath}:might fail`)!;
		const todayItem = groupItem.children.get(`TEST:${brokenPath}:might fail today`)!;
		const notTodayItem = groupItem.children.get(`TEST:${brokenPath}:might fail not today`)!;

		const controller = privateApi.testController!;
		const createTestRunOriginal = controller.controller.createTestRun.bind(controller.controller);
		const enqueued: vs.TestItem[] = [];
		const started: vs.TestItem[] = [];
		const passed: vs.TestItem[] = [];
		const failed: vs.TestItem[] = [];
		sb.stub(controller.controller, "createTestRun").callsFake((...args: Parameters<typeof controller.controller.createTestRun>) => {
			const run = createTestRunOriginal(...args);
			const enqueuedOriginal = run.enqueued.bind(run);
			const startedOriginal = run.started.bind(run);
			const passedOriginal = run.passed.bind(run);
			const failedOriginal = run.failed.bind(run);
			sb.stub(run, "enqueued").callsFake((item: vs.TestItem) => { enqueued.push(item); enqueuedOriginal(item); });
			sb.stub(run, "started").callsFake((item: vs.TestItem) => { started.push(item); startedOriginal(item); });
			sb.stub(run, "passed").callsFake((item: vs.TestItem, duration?: number) => { passed.push(item); passedOriginal(item, duration); });
			sb.stub(run, "failed").callsFake((item: vs.TestItem, message: vs.TestMessage | readonly vs.TestMessage[], duration?: number) => { failed.push(item); failedOriginal(item, message, duration); });
			return run;
		});

		await controller.runTests(false, false, new vs.TestRunRequest([suiteItem], [todayItem]), fakeCancellationToken);

		assert.deepStrictEqual(enqueued, [notTodayItem]);
		assert.deepStrictEqual(started, [notTodayItem]);
		assert.deepStrictEqual(passed, [notTodayItem]);
		assert.deepStrictEqual(failed, []);
		checkTreeNodeResults(makeTestTextTree({ uriFilter: helloWorldTestBrokenFile }).join("\n"), `
hello_world
    test/broken_test.dart [1/2 passed] Unknown
        might fail [1/2 passed] Unknown
            today Unknown
            not today Passed
		`);
	});

	function getTestRanges(testSuiteUri: vs.Uri) {
		const lines: string[] = [];
		function appendNode(item: vs.TestItem, indent = 0) {
			// Always use forward slashes in the suite paths so the tests work on all platforms.
			const label = item.uri ? item.label.replaceAll("\\", "/") : item.label;
			const rangeInfo = item.range ? `: ${item.range?.start.line}:${item.range?.start.character}-${item.range?.end.line}:${item.range?.end.character}` : "";
			lines.push(`${"\t".repeat(indent)}${label}${rangeInfo}`);
			item.children.forEach((child) => {
				appendNode(child, indent + 1);
			});
		}

		const suite = findSuiteNode(fsPath(testSuiteUri));
		appendNode(suite);
		return lines.join("\n").trim();
	}

	async function checkRunSingleTestFromCodeLens(test: Mocha.Context, fileUri: vs.Uri, search: string, testName: string | undefined, { lineDelta = 0, captureConfigOnly = false }: { lineDelta?: number; captureConfigOnly?: boolean } = {}) {
		const editor = await openFile(fileUri);

		const fileCodeLens = await getCodeLens(editor.document);
		const testPos = positionOf(search);

		const codeLensForTest = fileCodeLens.filter((cl) => cl.range.start.line === testPos.line + lineDelta);
		assert.equal(codeLensForTest.length, 2);

		if (!codeLensForTest[0].command) {
			// If there's no command, skip the test. This happens very infrequently and appears to be a VS Code
			// race condition. Rather than failing our test runs, skip.
			// TODO: Remove this if https://github.com/microsoft/vscode/issues/79805 gets a reliable fix.
			test.skip();
		}

		const runAction = codeLensForTest.find((cl) => cl.command!.title === "Run")!;
		assert.equal(runAction.command!.command, "_dart.startWithoutDebuggingTestFromOutline");
		if (testName) {
			const testNode = runAction.command!.arguments![0] as { fullName: string; isGroup: boolean };
			assert.equal(testNode.fullName, testName);
			assert.equal(testNode.isGroup, false);
		}

		if (captureConfigOnly) {
			const configs = await captureStartDebuggingConfigs(() => vs.commands.executeCommand(runAction.command!.command, ...(runAction.command!.arguments ?? []))); // eslint-disable-line @typescript-eslint/no-unsafe-argument
			assert.equal(configs.length, 1);
			assert.ok(configs[0].program!.endsWith(`?line=${testPos.line + lineDelta + 1}`), configs[0].program);
			return;
		}

		const customEvents = await captureDebugSessionCustomEvents(async () => {
			const didStart = await vs.commands.executeCommand(runAction.command!.command, ...(runAction.command!.arguments ?? [])); // eslint-disable-line @typescript-eslint/no-unsafe-argument
			assert.ok(didStart);
		});

		// Ensure we got at least a "testDone" notification so we know the test run started correctly.
		const testDoneNotifications = customEvents.filter(isTestDoneSuccessNotification);
		assert.equal(testDoneNotifications.length, 1);
		const testDoneNotification = testDoneNotifications[0];
		assert.ok(testDoneNotification, JSON.stringify(customEvents.map((e) => e.body as unknown), undefined, 4));
	}

	/**
	 * Opens empty_test.dart, replaces and saves its content, and restores it to empty
	 * via VS Code edit+save after the test.
	 */
	async function setSavedEmptyTestContent(content: string): Promise<vs.TextEditor> {
		const editor = await openFile(helloWorldTestEmptyFile);
		// empty_test.dart is a committed empty fixture; pass "" so a stale buffer
		// from an earlier failure is never saved back as the baseline.
		await deferRestoreFile(helloWorldTestEmptyFile, "");
		await setTestContent(content);
		await editor.document.save();
		return editor;
	}

	async function runWithoutDebugging(file: vs.Uri, args?: string[], ...otherEvents: Array<Promise<unknown>>): Promise<void> {
		const fileUriWithoutQuery = file.with({ query: "" });
		await openFile(fileUriWithoutQuery);
		const config = await startDebugger(dc, file, { args, noDebug: true });
		await waitAllThrowIfTerminates(dc,
			dc.configurationSequence(),
			dc.waitForEvent("terminated"),
			...otherEvents,
			dc.launch(config),
		);
	}
});

