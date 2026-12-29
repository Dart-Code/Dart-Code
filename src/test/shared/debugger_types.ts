import { strict as assert } from "assert";
import * as path from "path";
import { Uri } from "vscode";
import { isWin } from "../../shared/constants";
import { DebuggerType } from "../../shared/enums";
import { fsPath } from "../../shared/utils/fs";
import { flutterTestDeviceId } from "../debug_helpers";
import { createTempTestFile, getResolvedDebugConfiguration, setConfigForTest } from "../helpers";

/**
 * Runs debugger type resolution tests for each target.
 * Set `options.resolveProgramPaths` to `false` for non-filesystem targets such as Bazel `//` labels.
 */
export function runDebuggerTypeTests(
	tests: Array<{ program: string; cwd?: string; debuggerType?: DebuggerType | string; expectedDebuggerType: DebuggerType; }>,
	defaultFolder: Uri,
	options?: { resolveProgramPaths?: boolean },
): void {
	const resolveProgramPaths = options?.resolveProgramPaths ?? true;
	for (const test of tests) {
		let program = test.program;
		const { cwd, debuggerType, expectedDebuggerType } = test;

		describe(program, () => {
			const isSpecialTestOutsideTest = resolveProgramPaths && program.endsWith("*");
			if (isSpecialTestOutsideTest)
				program = program.substring(0, program.length - 1);

			const absoluteCwd = cwd && !path.isAbsolute(cwd)
				? path.normalize(path.join(fsPath(defaultFolder), cwd))
				: cwd;
			const resolvedProgram = resolveProgramPaths
				? path.normalize(path.join(absoluteCwd ?? fsPath(defaultFolder), program))
				: program;
			const labelPrefix = resolveProgramPaths ? "absolute: " : "";

			if (resolveProgramPaths) {
				beforeEach(async () => {
					createTempTestFile(resolvedProgram);
					if (isSpecialTestOutsideTest) {
						await setConfigForTest("dart", "allowTestsOutsideTestFolder", true);
					}
				});
			}

			it(`${labelPrefix}${resolvedProgram} (cwd: ${absoluteCwd})`, async () => {
				const resolvedConfig = await getResolvedDebugConfiguration({
					cwd: absoluteCwd,
					debuggerType,
					program: resolvedProgram,
					suppressPrompts: true,
					deviceId: flutterTestDeviceId,
				});
				assert.equal(DebuggerType[resolvedConfig.debuggerType], DebuggerType[expectedDebuggerType]);
			});
			if (!absoluteCwd) {
				const defaultAbsoluteCwd = fsPath(defaultFolder);
				it(`${labelPrefix}${resolvedProgram} (cwd: ${defaultAbsoluteCwd})`, async () => {
					const resolvedConfig = await getResolvedDebugConfiguration({
						cwd: defaultAbsoluteCwd,
						debuggerType,
						program: resolvedProgram,
						suppressPrompts: true,
						deviceId: flutterTestDeviceId,
					});
					assert.equal(DebuggerType[resolvedConfig.debuggerType], DebuggerType[expectedDebuggerType]);
				});
			}
			if (!resolveProgramPaths)
				return;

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

