import { strict as assert } from "assert";
import * as path from "path";
import { Uri } from "vscode";
import { isWin } from "../../shared/constants";
import { DebuggerType } from "../../shared/enums";
import { fsPath } from "../../shared/utils/fs";
import { flutterTestDeviceId } from "../debug_helpers";
import { createTempTestFile, getResolvedDebugConfiguration, setConfigForTest } from "../helpers";

export function runDebuggerTypeTests(tests: Array<{ program: string; cwd?: string; debuggerType?: DebuggerType | string; expectedDebuggerType: DebuggerType; }>, defaultFolder: Uri): void {
	for (const test of tests) {
		let program = test.program;
		const { cwd, debuggerType, expectedDebuggerType } = test;

		describe(program, () => {
			const isSpecialTestOutsideTest = program.endsWith("*");
			program = program.endsWith("*") ? program.substring(0, program.length - 1) : program;

			const absoluteCwd = cwd && !path.isAbsolute(cwd)
				? path.normalize(path.join(fsPath(defaultFolder), cwd))
				: cwd;
			const absolutePath = path.normalize(path.join(absoluteCwd ?? fsPath(defaultFolder), program));

			beforeEach(async () => {
				createTempTestFile(absolutePath);
				if (isSpecialTestOutsideTest) {
					await setConfigForTest("dart", "allowTestsOutsideTestFolder", true);
				}
			});

			it(`absolute: ${absolutePath} (cwd: ${absoluteCwd})`, async () => {
				const resolvedConfig = await getResolvedDebugConfiguration({
					cwd: absoluteCwd,
					debuggerType,
					program: absolutePath,
					suppressPrompts: true,
					deviceId: flutterTestDeviceId,
				});
				assert.equal(DebuggerType[resolvedConfig.debuggerType], DebuggerType[expectedDebuggerType]);
			});
			if (!absoluteCwd) {
				const defaultAbsoluteCwd = fsPath(defaultFolder);
				it(`absolute: ${absolutePath} (cwd: ${defaultAbsoluteCwd})`, async () => {
					const resolvedConfig = await getResolvedDebugConfiguration({
						cwd: defaultAbsoluteCwd,
						debuggerType,
						program: absolutePath,
						suppressPrompts: true,
						deviceId: flutterTestDeviceId,
					});
					assert.equal(DebuggerType[resolvedConfig.debuggerType], DebuggerType[expectedDebuggerType]);
				});
			}
			it(`POSIX relative: ${program} (cwd: ${cwd})`, async () => {
				const resolvedConfig = await getResolvedDebugConfiguration({
					cwd,
					debuggerType,
					program,
					suppressPrompts: true,
					deviceId: flutterTestDeviceId,
				});
				assert.equal(DebuggerType[resolvedConfig.debuggerType], DebuggerType[expectedDebuggerType]);
			});
			if (isWin) {
				const windowsProgram = program.replace(/\//g, "\\");
				const windowsCwd = cwd?.replace(/\//g, "\\");
				it(`Windows relative: ${windowsProgram} (cwd: ${windowsCwd})`, async () => {
					const resolvedConfig = await getResolvedDebugConfiguration({
						cwd: windowsCwd,
						debuggerType,
						program: windowsProgram,
						suppressPrompts: true,
						deviceId: flutterTestDeviceId,
					});
					assert.equal(DebuggerType[resolvedConfig.debuggerType], DebuggerType[expectedDebuggerType]);
				});
			}
		});
	}
}

