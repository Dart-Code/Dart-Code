import { DebugProtocol } from "@vscode/debugprotocol";
import * as vs from "vscode";
import { DartVsCodeLaunchArgs } from "../../../../../src/shared/debugging/interfaces";
import { isSuiteLoadTest } from "../../../../../src/shared/utils/test";
import { VsCodeTestController } from "../test/vs_test_controller";

const noMatchingTestsHint = "This can happen if a group or test uses only a bare variable for its name (for example group(name, ...)). Try using a string with interpolation (for example group('$name', ...)).";

const noMatchingTestsLineRegex = /No tests match regular expression [^\r\n]+\r?\n/;

/**
 * Watches test sessions launched with a Dart-Code-computed `--name` filter and appends a
 * helpful message when `package:test` reports that no tests matched before any test started.
 *
 * See https://github.com/Dart-Code/Dart-Code/issues/6694.
 */
export class DartDebugTestNameFilterHintFactory implements vs.DebugAdapterTrackerFactory {
	constructor(private readonly testController: VsCodeTestController | undefined) { }

	/**
	 * Creates a tracker only for sessions that used a computed `--name` filter.
	 */
	public createDebugAdapterTracker(session: vs.DebugSession): vs.DebugAdapterTracker | undefined {
		const configuration = session.configuration as Partial<DartVsCodeLaunchArgs> & { dartCodeDebugSessionID?: unknown };
		if (!configuration.hasComputedTestNameFilter)
			return undefined;

		const dartCodeDebugSessionID = typeof configuration.dartCodeDebugSessionID === "string"
			? configuration.dartCodeDebugSessionID
			: undefined;
		return new DartDebugTestNameFilterHint(this.testController, dartCodeDebugSessionID);
	}
}

/**
 * Inspects DAP messages for a single test session to append {@link noMatchingTestsHint} once
 * if `package:test` fails to match any test against the computed `--name` filter.
 */
class DartDebugTestNameFilterHint implements vs.DebugAdapterTracker {
	/**
	 * Tracks whether any real (non-loading) test has started in this session.
	 *
	 * `package:test` only emits `No tests match regular expression ...` when zero real tests ran,
	 * so once a real test starts, any subsequent matching text on `stderr` came from test output
	 * (for example a test invoking `dart test` as a subprocess) rather than the outer test runner,
	 * and we can also skip buffering/scanning further `stderr`.
	 */
	private hasStartedNonLoadingTest = false;
	private hasAppendedHint = false;
	/**
	 * Retains any trailing incomplete `stderr` line across DAP output events because
	 * `DartTestDebugAdapter` and `FlutterTestDebugAdapter` stream raw `process.stderr`
	 * chunks rather than complete lines.
	 */
	private stderrBuffer = "";

	constructor(
		private readonly testController: VsCodeTestController | undefined,
		private readonly dartCodeDebugSessionID: string | undefined,
	) { }

	public onDidSendMessage(message: unknown): void {
		if (!message || typeof message !== "object" || !("type" in message) || message.type !== "event" || !("event" in message))
			return;

		if (message.event === "dart.testNotification")
			this.handleTestNotification(message);
		else if (message.event === "output")
			this.handleOutputEvent(message as Partial<DebugProtocol.OutputEvent>);
	}

	/**
	 * Records when a non-loading test begins so stderr emitted by tests themselves cannot
	 * falsely trigger the no-matching-tests message.
	 */
	private handleTestNotification(message: object): void {
		if (!("body" in message) || !message.body || typeof message.body !== "object")
			return;

		const body = message.body;
		if (!("type" in body) || body.type !== "testStart" || !("test" in body) || !body.test || typeof body.test !== "object")
			return;

		const test = body.test;
		const name = "name" in test && typeof test.name === "string" ? test.name : undefined;
		const groupIDs = "groupIDs" in test && Array.isArray(test.groupIDs) ? test.groupIDs as unknown[] : undefined;
		if (!isSuiteLoadTest({ name, groupIDs })) {
			this.hasStartedNonLoadingTest = true;
			this.stderrBuffer = "";
		}
	}

	/**
	 * Scans pre-test `stderr` output (where `package:test` writes `NoTestsFoundException` via
	 * `stderr.writeln`) and appends {@link noMatchingTestsHint} once if no tests matched.
	 */
	private handleOutputEvent(event: Partial<DebugProtocol.OutputEvent>): void {
		if (this.hasAppendedHint || this.hasStartedNonLoadingTest)
			return;

		const body = event.body;
		if (body?.category !== "stderr" || typeof body.output !== "string")
			return;

		this.stderrBuffer += body.output;
		const match = noMatchingTestsLineRegex.exec(this.stderrBuffer);
		if (match) {
			this.hasAppendedHint = true;
			this.stderrBuffer = "";
			body.output = `${body.output}${noMatchingTestsHint}\n`;
			this.testController?.appendOutputForSession(this.dartCodeDebugSessionID, `${match[0].trim()}\n${noMatchingTestsHint}`);
		} else {
			// Keep only an incomplete trailing line so multi-chunk stderr lines still match.
			const lastNewline = this.stderrBuffer.lastIndexOf("\n");
			if (lastNewline !== -1)
				this.stderrBuffer = this.stderrBuffer.slice(lastNewline + 1);
		}
	}
}
