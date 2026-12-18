import { DebugProtocol } from "@vscode/debugprotocol";
import * as vs from "vscode";
import { DartVsCodeLaunchArgs } from "../../../../../src/shared/debugging/interfaces";
import { isSuiteLoadTest } from "../../../../../src/shared/utils/test";
import { VsCodeTestController } from "../test/vs_test_controller";

const noMatchingTestsHint = "Hint: This can happen if a test or enclosing group has a dynamic or non-literal name (for example a bare variable like group(name, ...)). Try using string interpolation (e.g. group('case $name', ...)), setting \"dart.testInvocationMode\": \"line\", or running the whole file and re-running individual tests from the Test Explorer.";

const noMatchingTestsLineRegex = /No tests match regular expression [^\r\n]+\r?\n/;
const noMatchingTestsPartialRegex = /No tests match regular expression [^\r\n]+/;

/**
 * Watches test sessions launched with a Dart-Code-generated `--name` filter and appends an
 * actionable hint when `package:test` reports that no tests matched before any test started.
 *
 * See https://github.com/Dart-Code/Dart-Code/issues/6694.
 */
export class DartDebugTestNameFilterHintFactory implements vs.DebugAdapterTrackerFactory {
	constructor(private readonly testController: VsCodeTestController | undefined) { }

	/**
	 * Creates a tracker only for sessions that used a generated `--name` filter.
	 */
	public createDebugAdapterTracker(session: vs.DebugSession): vs.DebugAdapterTracker | undefined {
		const configuration = session.configuration as Partial<DartVsCodeLaunchArgs> & { dartCodeDebugSessionID?: unknown };
		if (!configuration.hasGeneratedTestNameFilter)
			return undefined;

		const dartCodeDebugSessionID = typeof configuration.dartCodeDebugSessionID === "string"
			? configuration.dartCodeDebugSessionID
			: undefined;
		return new DartDebugTestNameFilterHint(this.testController, dartCodeDebugSessionID);
	}
}

/**
 * Inspects DAP messages for a single test session to append {@link noMatchingTestsHint} once
 * if `package:test` fails to match any test against the generated `--name` filter.
 */
class DartDebugTestNameFilterHint implements vs.DebugAdapterTracker {
	private hasStartedNonLoadingTest = false;
	private hasAppendedHint = false;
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

	private handleOutputEvent(event: Partial<DebugProtocol.OutputEvent>): void {
		if (this.hasAppendedHint || this.hasStartedNonLoadingTest)
			return;

		const body = event.body;
		if (!body || typeof body.output !== "string")
			return;

		if (body.category === "stderr") {
			this.stderrBuffer += body.output;
			const match = noMatchingTestsLineRegex.exec(this.stderrBuffer);
			if (match) {
				const prefix = body.output.endsWith("\n") ? "" : "\n";
				body.output = `${body.output}${prefix}${noMatchingTestsHint}\n`;
				this.recordHintShown(match[0].trim());
			} else {
				// Keep only an incomplete trailing line so multi-chunk stderr lines still match.
				const lastNewline = this.stderrBuffer.lastIndexOf("\n");
				if (lastNewline !== -1)
					this.stderrBuffer = this.stderrBuffer.slice(lastNewline + 1);
			}
		} else if (body.category === "console" && this.stderrBuffer) {
			const match = noMatchingTestsPartialRegex.exec(this.stderrBuffer);
			if (match) {
				body.output = `${noMatchingTestsHint}\n${body.output}`;
				this.recordHintShown(match[0].trim());
			}
		}
	}

	private recordHintShown(matchedLine: string): void {
		this.hasAppendedHint = true;
		this.stderrBuffer = "";
		this.testController?.appendOutputForSession(this.dartCodeDebugSessionID, `${matchedLine}\n${noMatchingTestsHint}`);
	}
}
