import { isWin } from "../../shared/constants";
import { DebuggerType } from "../../shared/enums";
import { waitForFlutterTestDevice } from "../debug_helpers";
import { activate, flutterHelloWorldFolder } from "../helpers";
import { runDebuggerTypeTests } from "../shared/debugger_types";

describe(`flutter debugger type`, () => {
	beforeEach(function () {
		if (isWin)
			this.skip();
	});

	beforeEach("activate", () => activate(null));

	beforeEach("wait for device to be available", () => waitForFlutterTestDevice());

	const tests: Array<{ program: string, cwd?: string, expectedDebuggerType: DebuggerType }> = [
		// forceFlutter means we should always use Flutter even for unknown // targets.
		{
			expectedDebuggerType: DebuggerType.Flutter,
			program: "//foo/bar/baz.dart",
		},
		{
			cwd: "../hello_world",
			expectedDebuggerType: DebuggerType.Flutter,
			program: "//foo/bar/baz.dart",
		},
	];

	runDebuggerTypeTests(tests, flutterHelloWorldFolder, { resolveProgramPaths: false });
});
