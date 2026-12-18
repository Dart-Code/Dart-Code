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

	function createOutputEvent(category: string, output: string): DebugProtocol.OutputEvent {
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

		it("sets hasGeneratedTestNameFilter when generating --name", () => {
			const execInfo = getTestExecutionInfo(programPath, selectionWithPos, false);
			assert.equal(execInfo.usesGeneratedTestNameFilter, true);

			const launchConfig = getLaunchConfig(true, false, false, programPath, selectionWithPos, false, true, undefined, testCapabilities);
			assert.equal(launchConfig.hasGeneratedTestNameFilter, true);
		});

		it("sets hasGeneratedTestNameFilter when line mode falls back to --name due to missing position", () => {
			const execInfo = getTestExecutionInfo(programPath, selectionWithoutPos, true);
			assert.equal(execInfo.usesGeneratedTestNameFilter, true);

			const launchConfig = getLaunchConfig(true, false, false, programPath, selectionWithoutPos, true, true, undefined, testCapabilities);
			assert.equal(launchConfig.hasGeneratedTestNameFilter, true);
		});

		it("leaves hasGeneratedTestNameFilter undefined when running by line", () => {
			const execInfo = getTestExecutionInfo(programPath, selectionWithPos, true);
			assert.equal(execInfo.usesGeneratedTestNameFilter, false);

			const launchConfig = getLaunchConfig(true, false, false, programPath, selectionWithPos, true, true, { hasGeneratedTestNameFilter: true }, testCapabilities);
			assert.equal(launchConfig.hasGeneratedTestNameFilter, undefined);
		});

		it("leaves hasGeneratedTestNameFilter undefined for whole-suite runs and empty selections", () => {
			const emptyExecInfo = getTestExecutionInfo(programPath, [], false);
			assert.equal(emptyExecInfo.usesGeneratedTestNameFilter, false);

			const wholeSuiteConfig = getLaunchConfig(true, false, false, programPath, undefined, false, false, { hasGeneratedTestNameFilter: true }, testCapabilities);
			assert.equal(wholeSuiteConfig.hasGeneratedTestNameFilter, undefined);
		});
	});

	describe("tracker", () => {
		it("returns undefined when hasGeneratedTestNameFilter is absent or false", async () => {
			assert.equal(await createTracker({}), undefined);
			assert.equal(await createTracker({ hasGeneratedTestNameFilter: false }), undefined);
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

			const tracker = await createTracker({ dartCodeDebugSessionID: sessionID, hasGeneratedTestNameFilter: true });
			assert.ok(tracker);

			const event = createOutputEvent("stderr", 'No tests match regular expression "^suite name works( \\(variant: .*\\))?$".\n');
			tracker.onDidSendMessage?.(event);

			assert.ok(event.body.output.includes('No tests match regular expression "^suite name works( \\(variant: .*\\))?$".\nHint: '));
			assert.ok(event.body.output.includes('"dart.testInvocationMode": "line"'));

			assert.equal(appendOutputSpy.callCount, 1);
			const forwardedOutput = String(appendOutputSpy.firstCall.args[0]);
			assert.ok(forwardedOutput.includes('No tests match regular expression "^suite name works( \\(variant: .*\\))?$".'));
			assert.ok(forwardedOutput.includes("Hint: "));
			assert.equal(appendOutputSpy.firstCall.args[2], undefined);
		});

		it("still appends hint after synthetic loading testStart", async () => {
			const tracker = await createTracker({ hasGeneratedTestNameFilter: true });
			assert.ok(tracker);

			tracker.onDidSendMessage?.(createTestStartEvent("loading test/foo_test.dart", []));
			const event = createOutputEvent("stderr", 'No tests match regular expression "^foo$".\n');
			tracker.onDidSendMessage?.(event);

			assert.ok(event.body.output.includes("Hint: "));
		});

		it("suppresses hint after a non-loading testStart notification", async () => {
			const tracker = await createTracker({ hasGeneratedTestNameFilter: true });
			assert.ok(tracker);

			tracker.onDidSendMessage?.(createTestStartEvent("real test", [2]));
			const original = 'No tests match regular expression "^foo$".\n';
			const event = createOutputEvent("stderr", original);
			tracker.onDidSendMessage?.(event);

			assert.equal(event.body.output, original);
		});

		it("handles error split across multiple stderr chunks", async () => {
			const tracker = await createTracker({ hasGeneratedTestNameFilter: true });
			assert.ok(tracker);

			const chunk1 = createOutputEvent("stderr", "Warning before\nNo tests match ");
			const chunk2 = createOutputEvent("stderr", 'regular expression "^suite ');
			const chunk3 = createOutputEvent("stderr", 'name works$".\n');

			tracker.onDidSendMessage?.(chunk1);
			tracker.onDidSendMessage?.(chunk2);
			tracker.onDidSendMessage?.(chunk3);

			assert.equal(chunk1.body.output, "Warning before\nNo tests match ");
			assert.equal(chunk2.body.output, 'regular expression "^suite ');
			assert.ok(chunk3.body.output.startsWith('name works$".\nHint: '));
			assert.ok(chunk3.body.output.endsWith("\n"));
		});

		it("handles stderr without trailing newline before console exit output", async () => {
			const tracker = await createTracker({ hasGeneratedTestNameFilter: true });
			assert.ok(tracker);

			const stderrEvent = createOutputEvent("stderr", 'No tests match regular expression "^suite name works$".');
			const consoleEvent = createOutputEvent("console", "Exited (79).\n");

			tracker.onDidSendMessage?.(stderrEvent);
			tracker.onDidSendMessage?.(consoleEvent);

			assert.equal(stderrEvent.body.output, 'No tests match regular expression "^suite name works$".');
			assert.ok(consoleEvent.body.output.startsWith("Hint: "));
			assert.ok(consoleEvent.body.output.endsWith("\nExited (79).\n"));
		});

		it("appends hint at most once and ignores unrelated stderr", async () => {
			const tracker = await createTracker({ hasGeneratedTestNameFilter: true });
			assert.ok(tracker);

			const unrelated = createOutputEvent("stderr", "Some unrelated warning\n");
			tracker.onDidSendMessage?.(unrelated);
			assert.equal(unrelated.body.output, "Some unrelated warning\n");

			const firstMatch = createOutputEvent("stderr", 'No tests match regular expression "^foo$".\n');
			const secondMatch = createOutputEvent("stderr", 'No tests match regular expression "^bar$".\n');
			tracker.onDidSendMessage?.(firstMatch);
			tracker.onDidSendMessage?.(secondMatch);

			assert.ok(firstMatch.body.output.includes("Hint: "));
			assert.equal(secondMatch.body.output, 'No tests match regular expression "^bar$".\n');
		});
	});
});
