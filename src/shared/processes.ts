import * as child_process from "child_process";
import * as path from "path";
import { dartVMPath, isWin } from "./constants";
import { LogCategory } from "./enums";
import { CancellationToken, Logger, SpawnedProcess } from "./interfaces";
import { logProcess } from "./logging";
import { nullToUndefined } from "./utils";

export const simpleCommandRegex = new RegExp("^[\\w\\-.]+$");
const windowsBatExtensionRegex = /\.bat$/i;
// CR, LF, and NUL terminate or truncate cmd.exe command lines even inside double quotes.
const unsupportedWinBatControlCharsRegex = /[\r\n\0]/;
// Executable paths wrapped in double quotes cannot contain `"` or cmd.exe control characters.
const unsupportedWinBatBinPathCharsRegex = /[\r\n\0"]/;
// Matches any `%...%` sequence that cmd.exe could treat as an environment variable reference.
const pairedPercentRegex = /%[^%]+%/;

export interface PreparedSpawnCommand {
	binPath: string;
	args: string[];
	shell: boolean;
}

/**
 * Spawns a child process, using `cmd.exe` (`shell: true`) only for `.bat` files on Windows.
 */
export function safeSpawn(workingDirectory: string | undefined, binPath: string, args: string[], env: Record<string, string | undefined> | undefined): SpawnedProcess {
	const customEnv = Object.assign({}, process.env, env);
	const command = prepareSpawnCommand(binPath, args);
	const options = command.shell
		? { cwd: workingDirectory, env: customEnv, shell: true }
		: { cwd: workingDirectory, env: customEnv };
	return child_process.spawn(command.binPath, command.args, options) satisfies SpawnedProcess;
}

/**
 * Resolves the executable path, arguments, and shell mode for spawning a child process.
 *
 * On Windows, `.bat` files must be executed via `cmd.exe` (`shell: true`), with validated
 * paths and `cmd.exe`-safe argument quoting. All other binaries and non-Windows platforms
 * spawn directly without a shell.
 */
export function prepareSpawnCommand(binPath: string, args: string[], options?: { isWin?: boolean }): PreparedSpawnCommand {
	const platformIsWin = options?.isWin ?? isWin;
	// On Windows we need to use shell-execute for running `.bat` files.
	// Try to limit when we use this, because terminating a shell might not terminate
	// the spawned process, so not using shell-execute may improve reliability of
	// terminating processes.
	if (platformIsWin && windowsBatExtensionRegex.test(binPath)) {
		return {
			args: args.map(quoteWindowsBatArg),
			binPath: quoteWindowsBatBinPath(binPath),
			shell: true,
		};
	}

	return {
		args,
		binPath,
		shell: false,
	};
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

/**
 * Quotes and escapes a process argument for the current host platform (`isWin`), delegating
 * to {@link quoteWindowsBatArg} on Windows and preserving legacy POSIX-style shell quoting
 * elsewhere.
 *
 * Keeps a single-parameter signature so callers (such as `ChildProcessSpawnStub.assertCalls`)
 * can pass it directly to `Array.prototype.map` without a map index being passed as an option.
 */
export function quoteAndEscapeArg(arg: string): string {
	// Spawning processes on Windows with funny symbols in the path requires quoting. However if you quote an
	// executable with a space in its path and an argument also has a space, you have to then quote _all_ of the
	// arguments!
	// https://github.com/nodejs/node/issues/7367
	if (isWin)
		return quoteWindowsBatArg(arg);

	const escaped = arg.replace(/"/g, `\\"`).replace(/`/g, "\\`");
	return `"${escaped}"`;
}

/**
 * Validates and quotes a `.bat` executable path for Windows `cmd.exe` execution.
 */
function quoteWindowsBatBinPath(binPath: string): string {
	if (unsupportedWinBatBinPathCharsRegex.test(binPath))
		throw new Error("Executable path contains unsupported characters (quotes, CR, LF, or NUL) for Windows batch execution.");

	// Putting quotes around something like "git" will cause it to fail, so don't do it if binPath is just a single identifier.
	if (simpleCommandRegex.test(binPath))
		return binPath;

	return quoteForWindowsBatCmd(binPath, (segment) => `"${segment}"`);
}

/**
 * Unconditionally validates and quotes a single argument for spawning a `.bat` file via
 * `cmd.exe` on Windows, regardless of the current host platform.
 *
 * Used directly by {@link prepareSpawnCommand} (including cross-platform tests passing
 * `{ isWin: true }`) and by {@link quoteAndEscapeArg} when running on Windows.
 */
export function quoteWindowsBatArg(arg: string): string {
	if (unsupportedWinBatControlCharsRegex.test(arg))
		throw new Error("Process argument contains unsupported control characters (CR, LF, or NUL) for Windows batch execution.");

	return quoteForWindowsBatCmd(arg, quoteWindowsBatSegment);
}

/**
 * Wraps `value` in double quotes for `cmd.exe`, escaping `%` outside quotes with `^%` when
 * paired `%...%` sequences appear so environment variables are not expanded inside quotes.
 */
function quoteForWindowsBatCmd(value: string, quoteSegment: (segment: string) => string): string {
	if (!value.length)
		return `""`;

	if (!pairedPercentRegex.test(value))
		return quoteSegment(value);

	return value
		.split("%")
		.map((part) => (part.length ? quoteSegment(part) : ""))
		.join("^%");
}

/**
 * Quotes a `%`-free argument segment for `cmd.exe` and downstream Windows CRT / `CommandLineToArgvW` parsers.
 */
function quoteWindowsBatSegment(segment: string): string {
	// In cmd.exe, backslashes do not escape `"` (they close quotes), while downstream Windows CRT
	// parses `""` inside quotes as a literal `"` and treats `\` before `"` as an escape. Doubling
	// backslashes preceding `"` or the end of the segment and doubling `"` keeps every character
	// quoted in cmd.exe while preserving backslashes and quotes in downstream executables.
	const escaped = segment
		.replace(/(\\+)(?="|$)/g, "$1$1")
		.replace(/"/g, `""`);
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
