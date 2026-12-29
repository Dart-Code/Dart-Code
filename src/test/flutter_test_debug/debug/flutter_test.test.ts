import { strict as assert } from "assert";
import * as path from "path";
import { SinonStub } from "sinon";
import * as vs from "vscode";
import { DebuggerType, VmServiceExtension } from "../../../shared/enums";
import { TestDoneNotification } from "../../../shared/test_protocol";
import { fsPath } from "../../../shared/utils/fs";
import { waitFor } from "../../../shared/utils/promises";
import { getLaunchConfig } from "../../../shared/utils/test";
import { DartFileCoverage } from "../../../shared/vscode/coverage";
import { DartDebugClient } from "../../dart_debug_client";
import { captureStartDebuggingConfigs, captureTestDebugConfigurations, createDebugClient, flutterTestDeviceId, killFlutterTester, startDebugger, waitAllThrowIfTerminates, waitForFlutterTestDevice } from "../../debug_helpers";
import { activateWithoutAnalysis, captureDebugSessionCustomEvents, checkTreeNodeResults, clearTestTree, customScriptExt, defer, deferUntilLast, delay, fakeCancellationToken, findSuiteNode, flutterHelloWorldCounterAppFile, flutterHelloWorldExamplePrinterFile, flutterHelloWorldExampleTestFile, flutterHelloWorldFolder, flutterHelloWorldMainFile, flutterHelloWorldPrinterFile, flutterIntegrationTestFile, flutterTestAnotherFile, flutterTestBrokenFile, flutterTestDriverAppFile, flutterTestDriverTestFile, flutterTestMainFile, flutterTestOtherFile, flutterTestSelective1File, flutterTestSelective2File, getCodeLens, getExpectedOutline, getExpectedResults, getLaunchConfiguration, getResolvedDebugConfiguration, makeTestTextTree, openFile, positionOf, privateApi, sb, setConfigForTest, waitForResult, watchPromise } from "../../helpers";

/**
 * Returns whether `e` is a visible, non-skipped, passing `testDone` notification.
 */
function isPassingTestDoneNotification(e: vs.DebugSessionCustomEvent): boolean {
	if (e.event !== "dart.testNotification")
		return false;
	const n = e.body as TestDoneNotification;
	return n.type === "testDone" && n.result === "success" && !n.skipped && !n.hidden;
}

describe("flutter test debugger", () => {
	beforeEach("activate flutterTestMainFile", () => activateWithoutAnalysis(flutterTestMainFile));

	beforeEach(() => {
		deferUntilLast("Kill flutter_tester", () => watchPromise("Killing flutter_tester processes", killFlutterTester()));
	});

	let dc: DartDebugClient;
	beforeEach("create debug client", () => {
		dc = createDebugClient(DebuggerType.FlutterTest);
	});

	it("runs a Flutter test script to completion, including via a relative path", async () => {
		const config = await startDebugger(dc, flutterTestMainFile);
		config.program = path.relative(fsPath(flutterHelloWorldFolder), fsPath(flutterTestMainFile));
		await waitAllThrowIfTerminates(dc,
			dc.configurationSequence(),
			dc.assertOutputContains("console", `Hello world test`),
			dc.assertPassingTest(`Hello world test`),
			dc.waitForEvent("terminated"),
			dc.launch(config),
		);
	});

	it("runs the provided script regardless of what's open", async () => {
		await openFile(flutterTestMainFile);
		const config = await getLaunchConfiguration(flutterTestOtherFile);
		assert.equal(config!.program, fsPath(flutterTestOtherFile));
	});

	it("runs the open script if no file is provided", async () => {
		// Only verify the resolved launch config; test execution is covered by other tests.
		await openFile(flutterTestOtherFile);
		const config = await getLaunchConfiguration(undefined);
		assert.equal(config!.program, fsPath(flutterTestOtherFile));
	});

	it("runs all tests if given a folder", async () => {
		const config = await startDebugger(dc, "./test/");
		config.noDebug = true;
		await waitAllThrowIfTerminates(dc,
			dc.configurationSequence(),
			dc.waitForEvent("terminated"),
			dc.launch(config),
		);

		const testFiles = [
			flutterTestMainFile,
			flutterTestOtherFile,
			flutterTestAnotherFile,
			flutterTestBrokenFile,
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

	it("runs all tests through Test: Run All Tests", async () => {
		// Clear results from earlier tests so assertions require this run to populate the tree.
		await clearTestTree();
		// `testing.runAll` includes `integration_test`, which requires a connected device.
		await waitForFlutterTestDevice();
		const dm = privateApi.deviceManager!;
		// `deviceAdded` records the device before awaiting supported platforms to auto-select it,
		// so wait for `currentDevice` (and ensure it targets the test device for `integration_test`).
		await waitForResult(() => !!dm.currentDevice, "No current Flutter device became selected", 10000);
		if (dm.currentDevice?.id !== flutterTestDeviceId) {
			const originalDevice = dm.currentDevice;
			defer("Restore currentDevice", () => { dm.currentDevice = originalDevice; });
			dm.currentDevice = dm.getDevice(flutterTestDeviceId);
		}

		let startedSessions = 0;
		let runningSessions = 0;

		const startSub = vs.debug.onDidStartDebugSession((_s) => {
			startedSessions++;
			runningSessions++;
		});
		defer("Dispose onDidStartDebugSession subscription", () => startSub.dispose());
		const endSub = vs.debug.onDidTerminateDebugSession((_s) => {
			runningSessions--;
		});
		defer("Dispose onDidTerminateDebugSession subscription", () => endSub.dispose());

		await captureDebugSessionCustomEvents(async () => vs.commands.executeCommand("testing.runAll"));
		// Wait for all 3 sessions (example/test, test, and integration_test, which runs sequentially
		// after the unit test sessions complete) to have started and terminated.
		await waitForResult(
			() => startedSessions === 3 && runningSessions === 0,
			"All 3 test debug sessions did not start and terminate",
			60000, // wait up to 60 seconds
		);

		// Allow some time for all events to be processed to try and reduce flakes?
		await delay(50);

		const testFiles = [
			flutterTestMainFile,
			flutterTestOtherFile,
			flutterTestAnotherFile,
			flutterTestBrokenFile,
			flutterIntegrationTestFile,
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

	it("passes custom tool through to the launch config", async () => {
		// Only verify the launch config; invoking the custom tool is tested in the debug adapter.
		const root = fsPath(flutterHelloWorldFolder);
		const customTool = path.join(root, `scripts/custom_flutter_test.${customScriptExt}`);
		const config = await getLaunchConfiguration(flutterTestMainFile, {
			customTool,
			customToolReplacesArgs: 0,
			deviceId: flutterTestDeviceId,
		});
		assert.equal(config!.customTool, customTool);
		assert.equal(config!.customToolReplacesArgs, 0);
		// The device should still be passed through so the custom tool runs for the right device.
		assert.ok(config!.toolArgs!.includes("-d"));
		assert.ok(config!.toolArgs!.includes(flutterTestDeviceId));
	});

	it("passes custom tool args through to the launch config", async () => {
		// Only verify the launch config; replacing tool args is tested in the debug adapter.
		const root = fsPath(flutterHelloWorldFolder);
		const customTool = path.join(root, `scripts/custom_flutter_test.${customScriptExt}`);
		// These differ to the usual ones so we can detect they replaced them.
		const toolArgs = ["test", "--total-shards", "1", "--shard-index", "0", "--start-paused", "--machine", "-d", "my-flutter-tester"];
		const config = await getLaunchConfiguration(flutterTestMainFile, {
			customTool,
			customToolReplacesArgs: 999999,
			deviceId: flutterTestDeviceId,
			toolArgs,
		});
		assert.equal(config!.customTool, customTool);
		assert.equal(config!.customToolReplacesArgs, 999999);
		assert.deepStrictEqual(config!.toolArgs!.slice(0, toolArgs.length), toolArgs);
	});

	it("stops at a breakpoint", async () => {
		await openFile(flutterTestMainFile);
		const config = await startDebugger(dc, flutterTestMainFile);
		await dc.hitBreakpoint(config, {
			line: positionOf("^// BREAKPOINT1").line + 1, // positionOf is 0-based, but seems to want 1-based
			path: fsPath(flutterTestMainFile),
		});
	});

	it("stops on exception and provides exception details", async () => {
		await openFile(flutterTestBrokenFile);
		const config = await startDebugger(dc, flutterTestBrokenFile);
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
		assert.ok(messageVariable.value.startsWith(`"Expected: exactly one matching`));
	});

	it.skip("stops at the correct location on exception", async () => {
		// TODO: Check the expected location is in the call stack, and that the frames above it are all marked
		// as deemphasized.
		await openFile(flutterTestBrokenFile);
		const config = await startDebugger(dc, flutterTestBrokenFile);
		await waitAllThrowIfTerminates(dc,
			dc.configurationSequence(),
			dc.assertStoppedLocation("exception", {
				line: positionOf("^won't find this").line + 1, // positionOf is 0-based, but seems to want 1-based
				path: fsPath(flutterTestBrokenFile),
			}),
			dc.launch(config),
		);
	});

	it("send failure results for failing tests", async () => {
		await openFile(flutterTestBrokenFile);
		const config = await startDebugger(dc, flutterTestBrokenFile);
		config.noDebug = true;
		await waitAllThrowIfTerminates(dc,
			dc.configurationSequence(),
			dc.assertErroringTest(`Hello world test`),
			dc.assertOutput("stderr", "Test failed. See exception logs above.\n"),
			dc.assertOutputContains("stdout", "EXCEPTION CAUGHT BY FLUTTER TEST FRAMEWORK"),
			dc.launch(config),
		);
	});

	it("shows a hint when a computed --name filter matches no tests", async () => {
		// https://github.com/Dart-Code/Dart-Code/issues/6694
		const rawConfig = getLaunchConfig(
			true, // noDebug
			false, // includeCoverage
			true, // isFlutter
			fsPath(flutterTestMainFile),
			[{ isGroup: false, name: "nonexistent test", position: undefined }],
			false, // shouldRunTestByLine
			false, // runSkippedTests
			undefined, // template
			undefined, // dartTestCapabilities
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

	it("can run test_driver tests", async () => {
		await waitForFlutterTestDevice();

		// Start the instrumented app.
		const appDc = createDebugClient(DebuggerType.Flutter);
		const appConfig = await startDebugger(appDc, flutterTestDriverAppFile);
		await waitAllThrowIfTerminates(appDc,
			appDc.configurationSequence(),
			appDc.launch(appConfig),
		);

		// Allow some time for the debug service to register its Driver extension so we can find it when
		// looking for the app debug session later.
		await waitFor(
			() => privateApi.debugSessions.find((s) => s.loadedServiceExtensions.includes(VmServiceExtension.Driver)),
			100, // checkEveryMilliseconds
			30000, // tryForMilliseconds
		);

		// Run the integration tests
		const config = await startDebugger(dc, flutterTestDriverTestFile);
		config.noDebug = true;
		await waitAllThrowIfTerminates(dc,
			dc.configurationSequence(),
			dc.assertPassingTest(`Counter App increments the counter`),
			dc.launch(config),
		);
	});

	it("can run integration_test tests and stop at breakpoints in test and app code", async () => {
		await waitForFlutterTestDevice();

		await openFile(flutterIntegrationTestFile);
		const testBreakpoint = {
			line: positionOf("^// BREAKPOINT1").line + 1, // positionOf is 0-based, but DAP expects 1-based.
			path: fsPath(flutterIntegrationTestFile),
		};

		await openFile(flutterHelloWorldCounterAppFile);
		const appBreakpoint = {
			line: positionOf("^// BREAKPOINT1").line + 2, // positionOf is 0-based, DAP expects 1-based, and the comment is on the line above return Scaffold.
			path: fsPath(flutterHelloWorldCounterAppFile),
		};

		const config = await startDebugger(dc, flutterIntegrationTestFile);
		await waitAllThrowIfTerminates(dc,
			dc.hitBreakpoint(config, testBreakpoint),
		);

		await dc.setBreakpointsRequest({
			breakpoints: [appBreakpoint],
			source: { path: appBreakpoint.path },
		});
		await waitAllThrowIfTerminates(dc,
			dc.assertStoppedLocation("breakpoint", appBreakpoint),
			dc.resume(),
		);

		await dc.setBreakpointsRequest({
			breakpoints: [],
			source: { path: appBreakpoint.path },
		});
		await waitAllThrowIfTerminates(dc,
			dc.assertPassingTest(`Counter App increments the counter`),
			dc.resume(),
		);
	});

	for (const runByLine of [false, true]) {
		describe(`when running tests by ${runByLine ? "line" : "name"}`, () => {
			beforeEach("set config.testInvocationMode", async () => {
				await setConfigForTest("dart", "testInvocationMode", runByLine ? "line" : "name");
			});

			// Only tests that pass a test selection are affected by the invocation
			// mode, so only those run in both modes here.

			it("can run tests from codelens", async function () {
				const editor = await openFile(flutterTestMainFile);
				await getExpectedOutline();

				const fileCodeLens = await getCodeLens(editor.document);
				const testPos = positionOf(`test^Widgets('Hello world test`);

				const codeLensForTest = fileCodeLens.filter((cl) => cl.range.start.line === testPos.line);
				assert.equal(codeLensForTest.length, 2);

				// If there's no command, skip the test. This happens very infrequently and appears to be a VS Code
				// race condition. Rather than failing our test runs, skip.
				// TODO: Remove this if https://github.com/microsoft/vscode/issues/79805 gets a reliable fix.
				if (!codeLensForTest[0].command)
					this.skip();

				const runAction = codeLensForTest.find((cl) => cl.command!.title === "Run")!;
				assert.equal(runAction.command!.command, "_dart.startWithoutDebuggingTestFromOutline");
				const testNode = runAction.command!.arguments![0] as { fullName: string; isGroup: boolean };
				assert.equal(testNode.fullName, "Hello world test");
				assert.equal(testNode.isGroup, false);

				// To avoid spawning `flutter test` for every combination, we run this test end-to-end
				// when running by name (`!runByLine`) and only verify the launch configuration when
				// running by line (`runByLine`), whereas "can run skipped tests from codelens" below
				// does the reverse.
				if (runByLine) {
					const configs = await captureStartDebuggingConfigs(() => vs.commands.executeCommand(runAction.command!.command, ...(runAction.command!.arguments ?? []))); // eslint-disable-line @typescript-eslint/no-unsafe-argument
					assert.equal(configs.length, 1);
					assert.ok(configs[0].program!.endsWith(`?line=${testPos.line + 1}`), configs[0].program);
				} else {
					const customEvents = await captureDebugSessionCustomEvents(async () => {
						const didStart = await vs.commands.executeCommand(runAction.command!.command, ...(runAction.command!.arguments ?? [])); // eslint-disable-line @typescript-eslint/no-unsafe-argument
						assert.ok(didStart);
					});

					// Ensure we got exactly one passing, non-skipped "testDone" notification.
					const testDoneNotifications = customEvents.filter(isPassingTestDoneNotification);
					assert.equal(testDoneNotifications.length, 1, JSON.stringify(customEvents.map((e) => e.body as unknown), undefined, 4));
				}
			});

			it("can run test with multiline name from codelens", async function () {
				const editor = await openFile(flutterTestMainFile);
				await getExpectedOutline();

				const fileCodeLens = await getCodeLens(editor.document);
				const testPos = positionOf(`test^Widgets('''multi`);

				const codeLensForTest = fileCodeLens.filter((cl) => cl.range.start.line === testPos.line);
				assert.equal(codeLensForTest.length, 2);

				// If there's no command, skip the test. This happens very infrequently and appears to be a VS Code
				// race condition. Rather than failing our test runs, skip.
				// TODO: Remove this if https://github.com/microsoft/vscode/issues/79805 gets a reliable fix.
				if (!codeLensForTest[0].command)
					this.skip();

				const runAction = codeLensForTest.find((cl) => cl.command!.title === "Run")!;
				assert.equal(runAction.command!.command, "_dart.startWithoutDebuggingTestFromOutline");
				const testNode = runAction.command!.arguments![0] as { fullName: string; isGroup: boolean };
				assert.equal(testNode.fullName, "multi\nline\ntest");
				assert.equal(testNode.isGroup, false);

				// Verify the generated launch config rather than spawning another `flutter test` process
				// (end-to-end execution from CodeLens is already covered by the other tests in this loop).
				const configs = await captureStartDebuggingConfigs(() => vs.commands.executeCommand(runAction.command!.command, ...(runAction.command!.arguments ?? []))); // eslint-disable-line @typescript-eslint/no-unsafe-argument
				assert.equal(configs.length, 1);
				if (runByLine) {
					assert.ok(configs[0].program!.endsWith(`?line=${testPos.line + 1}`), configs[0].program);
				} else {
					assert.ok(configs[0].toolArgs?.includes("^multi\\nline\\ntest( \\(variant: .*\\))?$"), JSON.stringify(configs[0].toolArgs));
				}
			});

			it("can run skipped tests from codelens", async function () {
				const editor = await openFile(flutterTestMainFile);
				await getExpectedOutline();

				const fileCodeLens = await getCodeLens(editor.document);
				const testPos = positionOf(`test^Widgets('Skipped test`);

				const codeLensForTest = fileCodeLens.filter((cl) => cl.range.start.line === testPos.line);
				assert.equal(codeLensForTest.length, 2);

				// If there's no command, skip the test. This happens very infrequently and appears to be a VS Code
				// race condition. Rather than failing our test runs, skip.
				// TODO: Remove this if https://github.com/microsoft/vscode/issues/79805 gets a reliable fix.
				if (!codeLensForTest[0].command)
					this.skip();

				const runAction = codeLensForTest.find((cl) => cl.command!.title === "Run")!;
				assert.equal(runAction.command!.command, "_dart.startWithoutDebuggingTestFromOutline");
				const testNode = runAction.command!.arguments![0] as { fullName: string; isGroup: boolean };
				assert.equal(testNode.fullName, "Skipped test");
				assert.equal(testNode.isGroup, false);

				// To avoid spawning `flutter test` for every combination, we only verify the launch
				// configuration here when running by name (`!runByLine`, since "can run tests from codelens"
				// above already ran end-to-end by name), and run end-to-end here when running by line (`runByLine`).
				if (!runByLine) {
					const configs = await captureStartDebuggingConfigs(() => vs.commands.executeCommand(runAction.command!.command, ...(runAction.command!.arguments ?? []))); // eslint-disable-line @typescript-eslint/no-unsafe-argument
					assert.equal(configs.length, 1);
					assert.ok(configs[0].toolArgs?.includes("--run-skipped"), JSON.stringify(configs[0].toolArgs));
				} else {
					const customEvents = await captureDebugSessionCustomEvents(async () => {
						const didStart = await vs.commands.executeCommand(runAction.command!.command, ...(runAction.command!.arguments ?? [])); // eslint-disable-line @typescript-eslint/no-unsafe-argument
						assert.ok(didStart);
					});

					// Ensure we got exactly one passing, non-skipped "testDone" notification.
					const testDoneNotifications = customEvents.filter(isPassingTestDoneNotification);
					assert.equal(testDoneNotifications.length, 1, JSON.stringify(customEvents.map((e) => e.body as unknown), undefined, 4));
				}
			});

			it("can run a selection of tests across multiple files", async () => {
				// Discover tests in these files.
				const editor1 = await openFile(flutterTestSelective1File);
				const editor2 = await openFile(flutterTestSelective2File);
				await getExpectedOutline(editor1.document);
				await getExpectedOutline(editor2.document);

				const testItems: vs.TestItem[] = [];

				// Pick multiple tests from multiple files to run.
				const suite1Node = findSuiteNode(fsPath(flutterTestSelective1File));
				testItems.push(suite1Node.children.get(`TEST:${fsPath(flutterTestSelective1File)}:pass one`)!);
				testItems.push(suite1Node.children.get(`TEST:${fsPath(flutterTestSelective1File)}:pass two`)!);
				const suite2Node = findSuiteNode(fsPath(flutterTestSelective2File));
				testItems.push(suite2Node.children.get(`TEST:${fsPath(flutterTestSelective2File)}:fail one`)!);
				testItems.push(suite2Node.children.get(`TEST:${fsPath(flutterTestSelective2File)}:fail two`)!);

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

		});
	}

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
			await openFile(flutterTestMainFile);
			await getExpectedOutline();
			const controller = privateApi.testController!;

			const suiteNode = findSuiteNode(fsPath(flutterTestMainFile));
			const testRequest = new vs.TestRunRequest([suiteNode]);

			await controller.runTests(false, true, testRequest, fakeCancellationToken);

			assert(addCoverageStub?.calledOnce);
			const coverage = addCoverageStub.firstCall.args[0] as DartFileCoverage;
			assert.equal(fsPath(coverage.uri), fsPath(flutterHelloWorldMainFile)); // App file, not test file.
			assert.ok(coverage.statementCoverage.covered > 0);
			assert.ok(coverage.statementCoverage.total > 0);
		});

		it("and includes dependencies and excludes configured paths", async () => {
			let terminatedSession: vs.DebugSession | undefined;
			const endSub = vs.debug.onDidTerminateDebugSession((s) => terminatedSession = s);
			defer("Dispose onDidTerminateDebugSession subscription", () => endSub.dispose());

			// Discover tests.
			await openFile(flutterHelloWorldExampleTestFile);
			await getExpectedOutline();

			const controller = privateApi.testController!;
			const suiteNode = findSuiteNode(fsPath(flutterHelloWorldExampleTestFile));
			const testRequest = new vs.TestRunRequest([suiteNode]);

			await controller.runTests(false, true, testRequest, fakeCancellationToken);

			assert(addCoverageStub?.called);
			const coverageFiles = addCoverageStub.getCalls().map((call) => fsPath((call.args[0] as DartFileCoverage).uri));
			assert.deepStrictEqual(coverageFiles, [fsPath(flutterHelloWorldExamplePrinterFile), fsPath(flutterHelloWorldPrinterFile)]);

			// Re-parse the generated coverage with an exclude pattern without re-running `flutter test`.
			assert.ok(terminatedSession);
			addCoverageStub.resetHistory();
			await setConfigForTest("dart", "coverageExcludePatterns", ["**/example/**"]);
			const run = controller.controller.createTestRun(testRequest);
			defer("End test run", () => run.end());
			controller.registerTestRun(terminatedSession.configuration.dartCodeDebugSessionID as string, run, { wasStartedByTestRunner: true });
			controller.handleDebugSessionEnd(terminatedSession);

			assert(addCoverageStub?.called);
			const filteredCoverageFiles = addCoverageStub.getCalls().map((call) => fsPath((call.args[0] as DartFileCoverage).uri));
			assert.deepStrictEqual(filteredCoverageFiles, [fsPath(flutterHelloWorldPrinterFile)]);
		});

		it("uses correct regex for --coverage-package", () => {
			const config = getLaunchConfig(
				false, // noDebug
				true, // includeCoverage
				true, // isFlutter
				fsPath(flutterHelloWorldExampleTestFile),
				undefined, // testSelection
				false, // shouldRunTestByLine
				undefined, // runSkipped
				undefined, // template
				undefined, // dartTestCapabilities, not used for Flutter
				["flutter_hello_world", "flutter_hello_world_example"], // workspacePackageNames
			);

			const toolArgs = (config as { toolArgs?: string[] }).toolArgs ?? [];
			const coveragePackages: string[] = [];
			for (let i = 0; i < toolArgs.length - 1; i++) {
				if (toolArgs[i] === "--coverage-package")
					coveragePackages.push(toolArgs[i + 1]);
			}

			assert.deepStrictEqual(
				coveragePackages,
				[`^flutter_hello_world$`, `^flutter_hello_world_example$`],
			);
		});
	});
});

