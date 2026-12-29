import { strict as assert } from "assert";
import * as path from "path";
import { Uri } from "vscode";
import { isWin } from "../../shared/constants";
import { DebuggerType } from "../../shared/enums";
import { fsPath } from "../../shared/utils/fs";
import { flutterTestDeviceId, waitForFlutterTestDevice } from "../debug_helpers";
import { activate, flutterHelloWorldFolder, getResolvedDebugConfiguration } from "../helpers";

describe(`flutter debugger type`, () => {
	beforeEach(function () {
		if (isWin)
			this.skip();
	});

	beforeEach("activate", () => activate(null));

	beforeEach("wait for device to be available", () => waitForFlutterTestDevice());

	const tests: Array<{ program: string, cwd?: string, debugger: DebuggerType }> = [
		// forceFlutter means we should always use Flutter even for unknown // targets.
		{
			debugger: DebuggerType.Flutter,
			program: "//foo/bar/baz.dart",
		},
		{
			cwd: "../hello_world",
			debugger: DebuggerType.Flutter,
			program: "//foo/bar/baz.dart",
		},
	];

	runDebuggerTypeTests(tests, flutterHelloWorldFolder);
});


function runDebuggerTypeTests(tests: Array<{ program: string; cwd?: string | undefined; debugger: DebuggerType; }>, defaultFolder: Uri): void {
	for (const test of tests) {
		const program = test.program;
		const { cwd, debugger: expectedDebuggerType } = test;

		describe(program, () => {
			const absoluteCwd = cwd && !path.isAbsolute(cwd)
				? path.normalize(path.join(fsPath(defaultFolder), cwd))
				: cwd;

			it(`${program} (cwd: ${absoluteCwd})`, async () => {
				const resolvedConfig = await getResolvedDebugConfiguration({
					cwd: absoluteCwd,
					deviceId: flutterTestDeviceId,
					program,
					suppressPrompts: true,
				});
				assert.equal(DebuggerType[resolvedConfig.debuggerType], DebuggerType[expectedDebuggerType]);
			});
			if (!absoluteCwd) {
				const defaultAbsoluteCwd = fsPath(defaultFolder);
				it(`${program} (cwd: ${defaultAbsoluteCwd})`, async () => {
					const resolvedConfig = await getResolvedDebugConfiguration({
						cwd: defaultAbsoluteCwd,
						deviceId: flutterTestDeviceId,
						program,
						suppressPrompts: true,
					});
					assert.equal(DebuggerType[resolvedConfig.debuggerType], DebuggerType[expectedDebuggerType]);
				});
			}
		});
	}
}
