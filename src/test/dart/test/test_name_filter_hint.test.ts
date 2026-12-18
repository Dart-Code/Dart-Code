import { DebugProtocol } from "@vscode/debugprotocol";
import { strict as assert } from "assert";
import * as vs from "vscode";
import { DartTestCapabilities } from "../../../shared/capabilities/dart_test";
import { fsPath } from "../../../shared/utils/fs";
import { getLaunchConfig, getTestExecutionInfo } from "../../../shared/utils/test";
import { activate, defer, helloWorldTestMainFile, privateApi, sb } from "../../helpers";

describe("test name filter hint", () => {
	beforeEach("activate", () => activate());

	async function createTracker(configuration: Record<string, unknown>): Promise<vs.DebugAdapterTracker | undefined> {
		const factory = privateApi.testNameFilterHintTrackerFactory;
		const session = {
			configuration,
			customRequest: () => Promise.resolve(undefined),
			getDebugProtocolBreakpoint: () => Promise.resolve(undefined),
			id: "test-session",
			name: "Tests",
			type: "dart",
			workspaceFolder: undefined,
		} as unknown as vs.DebugSession;
		return (await factory.createDebugAdapterTracker(session)) ?? undefined;
	}

	function createOutputEvent(category: string | undefined, output: string): DebugProtocol.OutputEvent {
		return {
			body: { category, output },
			event: "output",
			seq: 1,
			type: "event",
		};
	}

	function createTestStartEvent(name: string, groupIDs: number[] = []): DebugProtocol.Event {
		return {
			body: {
				test: { groupIDs, id: 1, name, suiteID: 0 },
				time: 0,
				type: "testStart",
			},
			event: "dart.testNotification",
			seq: 1,
			type: "event",
		};
	}

	describe("getLaunchConfig / getTestExecutionInfo", () => {
		const programPath = fsPath(helloWorldTestMainFile);
		const testCapabilities = new DartTestCapabilities("1.25.0");
		const selectionWithPos = [{ isGroup: false, name: "suite name works", position: { character: 6, line: 8 } }];
		const selectionWithoutPos = [{ isGroup: false, name: "suite name works", position: undefined }];

		it("sets hasComputedTestNameFilter when generating --name", () => {
			const execInfo = getTestExecutionInfo(programPath, selectionWithPos, false);
			assert.equal(execInfo.hasComputedTestNameFilter, true);

			const launchConfig = getLaunchConfig(true, false, false, programPath, selectionWithPos, false, true, undefined, testCapabilities);
			assert.equal(launchConfig.hasComputedTestNameFilter, true);
		});

		it("sets hasComputedTestNameFilter when line mode falls back to --name due to missing position", () => {
			const execInfo = getTestExecutionInfo(programPath, selectionWithoutPos, true);
			assert.equal(execInfo.hasComputedTestNameFilter, true);

			const launchConfig = getLaunchConfig(true, false, false, programPath, selectionWithoutPos, true, true, undefined, testCapabilities);
			assert.equal(launchConfig.hasComputedTestNameFilter, true);
		});

		it("leaves hasComputedTestNameFilter undefined when running by line", () => {
			const execInfo = getTestExecutionInfo(programPath, selectionWithPos, true);
			assert.equal(execInfo.hasComputedTestNameFilter, false);

			const launchConfig = getLaunchConfig(true, false, false, programPath, selectionWithPos, true, true, { hasComputedTestNameFilter: true }, testCapabilities);
			assert.equal(launchConfig.hasComputedTestNameFilter, undefined);
		});

		it("leaves hasComputedTestNameFilter undefined for whole-suite runs and empty selections", () => {
			const emptyExecInfo = getTestExecutionInfo(programPath, [], false);
			assert.equal(emptyExecInfo.hasComputedTestNameFilter, false);

			const wholeSuiteConfig = getLaunchConfig(true, false, false, programPath, undefined, false, false, { hasComputedTestNameFilter: true }, testCapabilities);
			assert.equal(wholeSuiteConfig.hasComputedTestNameFilter, undefined);
		});
	});

	describe("tracker", () => {
		it("returns undefined when hasComputedTestNameFilter is absent or false", async () => {
			assert.equal(await createTracker({}), undefined);
			assert.equal(await createTracker({ hasComputedTestNameFilter: false }), undefined);
		});

		it("appends hint to stderr and forwards to active TestRun", async () => {
			const controller = privateApi.testController!;
			const sessionID = "hint-session-test-run";
			const run = controller.controller.createTestRun(new vs.TestRunRequest());
			const appendOutputSpy = sb.spy(run, "appendOutput");
			controller.registerTestRun(sessionID, run, { wasStartedByTestRunner: true });
			defer("End test run and session", () => {
				controller.handleDebugSessionEnd({ configuration: { dartCodeDebugSessionID: sessionID } } as unknown as vs.DebugSession);
				run.end();
			});

			const tracker = await createTracker({ dartCodeDebugSessionID: sessionID, hasComputedTestNameFilter: true });
			assert.ok(tracker);

			const event = createOutputEvent("stderr", 'No tests match regular expression "^suite name works( \\(variant: .*\\))?$".\n');
			tracker.onDidSendMessage?.(event);

			assert.ok(event.body.output.includes('No tests match regular expression "^suite name works( \\(variant: .*\\))?$".\n'));
			assert.ok(event.body.output.includes("bare variable"));
			assert.ok(event.body.output.includes("group('$name', ...)"));

			assert.equal(appendOutputSpy.callCount, 1);
			const forwardedOutput = String(appendOutputSpy.firstCall.args[0]);
			assert.ok(forwardedOutput.includes('No tests match regular expression "^suite name works( \\(variant: .*\\))?$".'));
			assert.ok(forwardedOutput.includes("group('$name', ...)"));
			assert.equal(appendOutputSpy.firstCall.args[2], undefined);
		});

		it("still appends hint after synthetic loading testStart", async () => {
			const tracker = await createTracker({ hasComputedTestNameFilter: true });
			assert.ok(tracker);

			tracker.onDidSendMessage?.(createTestStartEvent("loading test/foo_test.dart", []));
			const event = createOutputEvent("stderr", 'No tests match regular expression "^foo$".\n');
			tracker.onDidSendMessage?.(event);

			assert.ok(event.body.output.includes("group('$name', ...)"));
		});

		it("suppresses hint after a non-loading testStart notification", async () => {
			const tracker = await createTracker({ hasComputedTestNameFilter: true });
			assert.ok(tracker);

			tracker.onDidSendMessage?.(createTestStartEvent("real test", [2]));
			const original = 'No tests match regular expression "^foo$".\n';
			const event = createOutputEvent("stderr", original);
			tracker.onDidSendMessage?.(event);

			assert.equal(event.body.output, original);
		});

		it("handles error split across multiple stderr chunks", async () => {
			const tracker = await createTracker({ hasComputedTestNameFilter: true });
			assert.ok(tracker);

			const chunk1 = createOutputEvent("stderr", "Warning before\nNo tests match ");
			const chunk2 = createOutputEvent("stderr", 'regular expression "^suite ');
			const chunk3 = createOutputEvent("stderr", 'name works$".\n');

			tracker.onDidSendMessage?.(chunk1);
			tracker.onDidSendMessage?.(chunk2);
			tracker.onDidSendMessage?.(chunk3);

			assert.equal(chunk1.body.output, "Warning before\nNo tests match ");
			assert.equal(chunk2.body.output, 'regular expression "^suite ');
			assert.ok(chunk3.body.output.startsWith('name works$".\nThis can happen'));
			assert.ok(chunk3.body.output.endsWith("\n"));
		});

		it("ignores non-event messages, non-testStart notifications, and non-stderr output", async () => {
			const tracker = await createTracker({ hasComputedTestNameFilter: true });
			assert.ok(tracker);

			tracker.onDidSendMessage?.({ command: "launch", request_seq: 1, seq: 1, success: true, type: "response" }); // eslint-disable-line camelcase
			tracker.onDidSendMessage?.({ body: { suite: { id: 0, path: "test/a_test.dart" }, time: 0, type: "suite" }, event: "dart.testNotification", seq: 2, type: "event" });

			const stdoutEvent = createOutputEvent("stdout", 'No tests match regular expression "^foo$".\n');
			const consoleEvent = createOutputEvent(undefined, "Exited (79).\n");
			tracker.onDidSendMessage?.(stdoutEvent);
			tracker.onDidSendMessage?.(consoleEvent);

			assert.equal(stdoutEvent.body.output, 'No tests match regular expression "^foo$".\n');
			assert.equal(consoleEvent.body.output, "Exited (79).\n");
		});

		it("appends hint at most once and ignores unrelated stderr", async () => {
			const tracker = await createTracker({ hasComputedTestNameFilter: true });
			assert.ok(tracker);

			const unrelated = createOutputEvent("stderr", "Some unrelated warning\n");
			tracker.onDidSendMessage?.(unrelated);
			assert.equal(unrelated.body.output, "Some unrelated warning\n");

			const firstMatch = createOutputEvent("stderr", 'No tests match regular expression "^foo$".\n');
			const secondMatch = createOutputEvent("stderr", 'No tests match regular expression "^bar$".\n');
			tracker.onDidSendMessage?.(firstMatch);
			tracker.onDidSendMessage?.(secondMatch);

			assert.ok(firstMatch.body.output.includes("group('$name', ...)"));
			assert.equal(secondMatch.body.output, 'No tests match regular expression "^bar$".\n');
		});
	});
});
