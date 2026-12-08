import * as child_process from "child_process";
import * as path from "path";
import { dartVMPath, isWin } from "./constants";
import { LogCategory } from "./enums";
import { CancellationToken, Logger, SpawnedProcess } from "./interfaces";
import { logProcess } from "./logging";
import { nullToUndefined } from "./utils";

export const simpleCommandRegex = new RegExp("^[\\w\\-.]+$");

export function safeSpawn(workingDirectory: string | undefined, binPath: string, args: string[], env: Record<string, string | undefined> | undefined): SpawnedProcess {
	const customEnv = Object.assign({}, process.env, env);

	// On Windows we need to use shell-execute for running `.bat` files.
	// Try to limit when we use this, because terminating a shell might not terminate
	// the spawned process, so not using shell-execute may improve reliability of
	// terminating processes.
	if (isWin && binPath.endsWith(".bat")) {
		const quotedArgs = args.map(quoteAndEscapeArg);
		// Putting quotes around something like "git" will cause it to fail, so don't do it if binPath is just a single identifier.
		binPath = simpleCommandRegex.test(binPath) ? binPath : `"${binPath}"`;
		return child_process.spawn(binPath, quotedArgs, { cwd: workingDirectory, env: customEnv, shell: true }) satisfies SpawnedProcess;
	}

	return child_process.spawn(binPath, args, { cwd: workingDirectory, env: customEnv }) satisfies SpawnedProcess;
}

/**
 * Safely sends a signal to a spawned child process, skipping the call if the
 * process never started (has no valid PID).
 *
 * In Node.js v22.x (bundled in Antigravity 1.23.2 / VS Code 1.107.0 / Electron
 * 39.2.3, which uses Node.js v22.21.1), calling `ChildProcess.kill()` after a
 * synchronous spawn failure such as `ENOENT` (before the async `error` event
 * closes the handle) passes an uninitialized `pid` to `uv_process_kill()` /
 * `kill(2)`. When that uninitialized memory happens to be `0` (or `-1`), POSIX
 * `kill()` signals the caller's entire process group (or all user processes),
 * terminating the extension host and test runner.
 *
 * `proc.pid` is synchronously assigned a positive integer when `uv_spawn()`
 * succeeds and left `undefined` on synchronous spawn failure.
 *
 * See https://github.com/nodejs/node/issues/65052 and
 * https://github.com/nodejs/node/issues/67465 (fixed in Node.js v24.x via
 * https://github.com/nodejs/node/pull/65054, not backported to v22.x).
 */
export function safeKill(proc: Pick<child_process.ChildProcess, "pid" | "kill"> | undefined, signal?: NodeJS.Signals | number): boolean {
	if (!proc?.pid || proc.pid <= 0)
		return false;

	return signal === undefined ? proc.kill() : proc.kill(signal);
}

export function quoteAndEscapeArg(arg: string) {
	// Spawning processes on Windows with funny symbols in the path requires quoting. However if you quote an
	// executable with a space in its path and an argument also has a space, you have to then quote _all_ of the
	// arguments!
	// https://github.com/nodejs/node/issues/7367
	let escaped = arg.replace(/"/g, `\\"`).replace(/`/g, "\\`");
	// Additionally, on Windows escape redirection symbols with ^ if they come
	// directly after quotes (?).
	// https://ss64.com/nt/syntax-esc.html
	if (isWin)
		escaped = escaped.replace(/"([<>])/g, "\"^$1");
	return `"${escaped}"`;
}

export class RunProcessResult {
	constructor(public readonly exitCode: number, public readonly stdout: string, public readonly stderr: string) { }
}

export function runProcess(logger: Logger, binPath: string, args: string[], workingDirectory: string | undefined, env: Record<string, string | undefined> | undefined, spawn: SpawnFunction, cancellationToken?: CancellationToken): Promise<RunProcessResult> {
	let exitTimer: NodeJS.Timeout | undefined;
	return new Promise<RunProcessResult>((resolve, reject) => {
		logger.info(`Spawning ${binPath} with args ${JSON.stringify(args)} in ${workingDirectory} with env ${JSON.stringify(env)}`);
		const proc = spawn(workingDirectory, binPath, args, env);
		cancellationToken?.onCancellationRequested(() => safeKill(proc));
		logProcess(logger, LogCategory.CommandProcesses, proc);

		const out: string[] = [];
		const err: string[] = [];
		const handleExit = (code: number | null) => {
			resolve(new RunProcessResult(
				nullToUndefined(code) ?? 1, // null means terminated by signal.
				out.join(""),
				err.join(""),
			));
		};
		proc.stdout.on("data", (data: Buffer) => out.push(data.toString()));
		proc.stderr.on("data", (data: Buffer) => err.push(data.toString()));
		proc.on("close", handleExit);
		// Also fall back to "exit" after a short delay in case a spawned background child
		// inherits stdio and keeps the streams open indefinitely.
		proc.on("exit", (code) => { exitTimer = setTimeout(() => handleExit(code), 250); });
		// Handle things like ENOENT which are async and come via error, but mean close will never fire.
		proc.on("error", (e) => reject(e));
	}).finally(() => clearTimeout(exitTimer));
}

type SpawnFunction = (workingDirectory: string | undefined, binPath: string, args: string[], env: Record<string, string | undefined> | undefined) => SpawnedProcess;

export function getPubExecutionInfo(dartSdkPath: string, args: string[]): ExecutionInfo {
	// TODO(dantup): Inline this now there's no condition?
	return {
		args: ["pub", ...args],
		executable: path.join(dartSdkPath, dartVMPath),
	};
}

export interface ExecutionInfo {
	executable: string;
	args: string[];
	cwd?: string;
	env?: Record<string, string>;
}

export interface ProcessExitCodes {
	code: number | null,
	signal: NodeJS.Signals | null
};
