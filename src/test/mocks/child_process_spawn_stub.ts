import { strict as assert } from "assert";
import { ChildProcess, SpawnOptions } from "child_process";
import { EventEmitter } from "events";
import * as path from "path";
import { PassThrough } from "stream";
import { androidStudioPaths, dartVMPath, executableNames, flutterPath } from "../../shared/constants";
import { prepareSpawnCommand } from "../../shared/processes";
import { privateApi, sb } from "../helpers";

// Use require() so we get a mutable object that sinon can stub.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const childProcess = require("child_process") as typeof import("child_process");

export interface SpawnedProcessCall {
	cwd: string | undefined;
	bin: string;
	args?: string[];
}

export interface FakeSpawnResult {
	exitCode?: number;
	signal?: NodeJS.Signals;
	stdout?: string;
	stderr?: string;
	error?: Error;
	syncError?: Error;
	manual?: boolean;
}

export interface FakeProcess extends EventEmitter {
	exitCode: number | null;
	signalCode: NodeJS.Signals | null;
	kill: () => boolean;
	pid: number | undefined;
	stdin: PassThrough;
	stderr: PassThrough;
	stdout: PassThrough;
}

interface ActiveStubHandler {
	match: (cleanBin: string, cleanArgs: string[], cwd: string | undefined) => FakeSpawnResult | undefined;
	record: (call: SpawnedProcessCall, proc: FakeProcess) => void;
}

/**
 * A stub for `child_process.spawn` so tests can verify the processes
 * the extension tries to spawn without having to actually execute them
 * which can be slow.
 *
 * We stub `child_process.spawn` instead of `safeSpawn` / `safeToolSpawn`
 * wrappers because the extension packed (`out/dist`) so it has its own copy
 * of those functions.
 *
 * Only invocations matching `shouldFake` are faked so other processes (like
 * the analysis server) are still spawned normally.
 *
 * Multiple `ChildProcessSpawnStub` instances can be active in the same test;
 * each records only its own matched calls. Later-registered stubs are checked
 * first so per-test stubs can override `beforeEach` defaults, and `sb.restore()`
 * resets active handlers automatically when restoring `child_process.spawn`.
 *
 *   const spawn = ChildProcessSpawnStub.dartPub();
 *   await vs.commands.executeCommand(...);
 *   spawn.assertCalls([{ cwd: folder, bin: executable, args: ["pub", "add", "x"] }]);
 */
export class ChildProcessSpawnStub {
	private static readonly activeHandlers = new WeakMap<object, ActiveStubHandler[]>();
	private readonly fakedCalls: SpawnedProcessCall[] = [];
	private readonly fakedProcesses: FakeProcess[] = [];

	private constructor(
		shouldFake: (bin: string, args: string[], cwd: string | undefined) => boolean | FakeSpawnResult | undefined,
		defaultResult: FakeSpawnResult = {},
	) {
		const handler: ActiveStubHandler = {
			match: (cleanBin, cleanArgs, cwd) => {
				const fakeResult = shouldFake(cleanBin, cleanArgs, cwd);
				if (!fakeResult)
					return undefined;
				return typeof fakeResult === "boolean" ? defaultResult : fakeResult;
			},
			record: (call, proc) => {
				this.fakedCalls.push(call);
				this.fakedProcesses.push(proc);
			},
		};

		const existingHandlers = ChildProcessSpawnStub.activeHandlers.get(childProcess.spawn);
		if (existingHandlers) {
			existingHandlers.push(handler);
			return;
		}

		const handlers: ActiveStubHandler[] = [handler];
		const realSpawn = childProcess.spawn as (command: string, args?: readonly string[], options?: SpawnOptions) => ChildProcess;

		sb.stub(childProcess, "spawn").callsFake((bin: string, args?: string[], opts?: SpawnOptions): unknown => {
			// On Windows, safeSpawn wraps .bat/.cmd binary paths and arguments in double quotes.
			const cleanBin = ChildProcessSpawnStub.unquote(bin);
			const cleanArgs = (args ?? []).map((a) => ChildProcessSpawnStub.unquote(a));
			const cwd = opts?.cwd?.toString();

			for (let i = handlers.length - 1; i >= 0; i--) {
				const res = handlers[i].match(cleanBin, cleanArgs, cwd);
				if (!res)
					continue;
				if (res.syncError)
					throw res.syncError;
				const proc = ChildProcessSpawnStub.createFakeProcess(res);
				handlers[i].record({ cwd, bin, args }, proc);
				return proc;
			}

			return realSpawn(bin, args, opts);
		});
		ChildProcessSpawnStub.activeHandlers.set(childProcess.spawn, handlers);
	}

	/** Creates a fake `ChildProcess` emitter that completes asynchronously with `res`. */
	private static createFakeProcess(res: FakeSpawnResult): FakeProcess {
		const proc = new EventEmitter() as FakeProcess;
		proc.pid = res.error ? undefined : 12345;
		proc.exitCode = null;
		proc.signalCode = null;
		proc.stdin = new PassThrough();
		proc.stdout = new PassThrough();
		proc.stderr = new PassThrough();
		let isKilled = false;
		proc.kill = () => {
			isKilled = true;
			return true;
		};

		if (res.manual)
			return proc;

		// Simulate the process completing right away.
		setImmediate(() => {
			if (res.error) {
				const exitCode = res.exitCode ?? -2;
				proc.exitCode = exitCode;
				proc.emit("error", res.error);
				proc.emit("close", exitCode, null);
				return;
			}
			if (isKilled) {
				proc.exitCode = 1;
				proc.emit("exit", null, "SIGTERM");
				proc.emit("close", null, "SIGTERM");
				return;
			}
			if (res.stdout)
				proc.stdout.emit("data", Buffer.from(res.stdout));
			if (res.stderr)
				proc.stderr.emit("data", Buffer.from(res.stderr));
			if (res.signal) {
				proc.signalCode = res.signal;
				proc.emit("exit", null, res.signal);
				proc.emit("close", null, res.signal);
				return;
			}
			const exitCode = res.exitCode ?? 0;
			proc.exitCode = exitCode;
			proc.emit("exit", exitCode, null);
			proc.emit("close", exitCode, null);
		});

		return proc;
	}

	/** Checks whether `binPath` refers to the Git executable (`git` or `git.exe`). */
	private static isGitExecutable(binPath: string): boolean {
		const fileName = path.basename(binPath).toLowerCase();
		return fileName === "git" || fileName === "git.exe";
	}

	static unquote(value: string): string {
		return value.replace(/^"(.*)"$/, "$1");
	}

	static includesArg(args: string[] | undefined, expectedArg: string): boolean {
		return !!args && (args.includes(expectedArg) || args.includes(`"${expectedArg}"`));
	}

	static isExecutable(binPath: string, expectedBinPath: string): boolean {
		return binPath.endsWith(expectedBinPath) || binPath.endsWith(`${expectedBinPath}"`);
	}

	static dartCreate(options?: { stdout?: string, exitCode?: number }) {
		return new ChildProcessSpawnStub(
			(bin, args) => ChildProcessSpawnStub.isExecutable(bin, executableNames.dart) && ChildProcessSpawnStub.includesArg(args, "create"),
			options,
		);
	}

	static dartDoc() {
		return new ChildProcessSpawnStub((bin, args) => ChildProcessSpawnStub.isExecutable(bin, executableNames.dart) && ChildProcessSpawnStub.includesArg(args, "doc"));
	}

	/** Fakes `dart info` invocations. */
	static dartInfo(options?: FakeSpawnResult | (() => FakeSpawnResult)) {
		return new ChildProcessSpawnStub((bin, args) => {
			if (!ChildProcessSpawnStub.isExecutable(bin, executableNames.dart) || !ChildProcessSpawnStub.includesArg(args, "info"))
				return undefined;
			if (typeof options === "function")
				return options();
			return options ?? {};
		});
	}

	static dartLanguageServer() {
		return new ChildProcessSpawnStub((bin, args) => ChildProcessSpawnStub.isExecutable(bin, executableNames.dart) && ChildProcessSpawnStub.includesArg(args, "language-server"));
	}

	/** Fakes `dart tooling-daemon` invocations. */
	static dartToolingDaemon(options?: FakeSpawnResult) {
		return new ChildProcessSpawnStub(
			(bin, args) => ChildProcessSpawnStub.isExecutable(bin, executableNames.dart) && ChildProcessSpawnStub.includesArg(args, "tooling-daemon"),
			options,
		);
	}

	/** Fakes `dart pub` invocations. */
	static dartPub(options?: FakeSpawnResult | ((args: string[], cwd: string | undefined) => FakeSpawnResult | undefined)) {
		return new ChildProcessSpawnStub((bin, args, cwd) => {
			if (!ChildProcessSpawnStub.isExecutable(bin, executableNames.dart) || !ChildProcessSpawnStub.includesArg(args, "pub"))
				return undefined;
			if (typeof options === "function")
				return options(args, cwd);
			return options ?? {};
		});
	}

	static flutterDaemon(options?: FakeSpawnResult) {
		return new ChildProcessSpawnStub(
			(bin, args) => ChildProcessSpawnStub.isExecutable(bin, executableNames.flutter) && ChildProcessSpawnStub.includesArg(args, "daemon"),
			options,
		);
	}

	/** Fakes `nc` invocations (used for connecting to forwarded remote Flutter daemons). */
	static nc(options?: FakeSpawnResult) {
		return new ChildProcessSpawnStub((bin) => bin === "nc", options);
	}

	static flutterConfig(options?: FakeSpawnResult) {
		return new ChildProcessSpawnStub(
			(bin, args) => ChildProcessSpawnStub.isExecutable(bin, executableNames.flutter) && ChildProcessSpawnStub.includesArg(args, "config"),
			options,
		);
	}

	static flutterWidgetPreview(options?: FakeSpawnResult) {
		return new ChildProcessSpawnStub(
			(bin, args) => ChildProcessSpawnStub.isExecutable(bin, executableNames.flutter) && ChildProcessSpawnStub.includesArg(args, "widget-preview"),
			options,
		);
	}

	static flutterClean() {
		return new ChildProcessSpawnStub((bin, args) => ChildProcessSpawnStub.isExecutable(bin, executableNames.flutter) && ChildProcessSpawnStub.includesArg(args, "clean"));
	}

	/** Fakes `flutter create --list-samples <outputPath>` invocations. */
	static flutterCreateListSamples(options?: FakeSpawnResult | ((outputPath: string | undefined) => FakeSpawnResult | void)) {
		return new ChildProcessSpawnStub((bin, args) => {
			const flagIndex = args.indexOf("--list-samples");
			if (!ChildProcessSpawnStub.isExecutable(bin, executableNames.flutter) || !ChildProcessSpawnStub.includesArg(args, "create") || flagIndex === -1)
				return undefined;
			const outputPath = args[flagIndex + 1];
			if (typeof options === "function")
				return options(outputPath) ?? {};
			return options ?? {};
		});
	}

	static flutterDoctor(options?: FakeSpawnResult | (() => FakeSpawnResult)) {
		return new ChildProcessSpawnStub((bin, args) => {
			if (!ChildProcessSpawnStub.isExecutable(bin, executableNames.flutter) || !ChildProcessSpawnStub.includesArg(args, "doctor"))
				return undefined;
			if (typeof options === "function")
				return options();
			return options ?? {};
		});
	}

	/** Fakes Flutter's `bin/dart --version` wrapper invocations. */
	static flutterDartVersion(options?: FakeSpawnResult | (() => FakeSpawnResult | void)) {
		return new ChildProcessSpawnStub((bin, args) => {
			if (!ChildProcessSpawnStub.isExecutable(bin, path.join("bin", executableNames.flutterDart)) || !ChildProcessSpawnStub.includesArg(args, "--version"))
				return undefined;
			if (typeof options === "function")
				return options() ?? {};
			return options ?? {};
		});
	}

	/** Fakes `flutter --help` invocations used to initialize the Flutter SDK. */
	static flutterHelp(options?: FakeSpawnResult | (() => FakeSpawnResult | void)) {
		return new ChildProcessSpawnStub((bin, args) => {
			if (!ChildProcessSpawnStub.isExecutable(bin, executableNames.flutter) || !ChildProcessSpawnStub.includesArg(args, "--help"))
				return undefined;
			if (typeof options === "function")
				return options() ?? {};
			return options ?? {};
		});
	}

	static flutterPub(options?: { stdout?: string, exitCode?: number }) {
		return new ChildProcessSpawnStub((bin, args) => ChildProcessSpawnStub.isExecutable(bin, executableNames.flutter) && ChildProcessSpawnStub.includesArg(args, "pub"), options);
	}

	/** Fakes invocations of the Android Studio launcher executable (`studio`, `studio.sh`, `studio64.exe`). */
	static androidStudio(options?: FakeSpawnResult) {
		return new ChildProcessSpawnStub((bin) => {
			const fileName = path.basename(bin);
			return androidStudioPaths.some((p) => path.basename(p) === fileName);
		}, options);
	}

	/** Fakes invocations of the macOS `open` command (used for Xcode and macOS Android Studio `.app` bundles). */
	static open(options?: FakeSpawnResult) {
		return new ChildProcessSpawnStub((bin) => path.basename(bin) === "open", options);
	}

	/** Fakes `git --version` invocations, returning a valid Git version by default. */
	static gitVersion(result?: FakeSpawnResult | (() => FakeSpawnResult)) {
		return new ChildProcessSpawnStub((bin, args) => {
			if (!ChildProcessSpawnStub.isGitExecutable(bin) || !ChildProcessSpawnStub.includesArg(args, "--version"))
				return undefined;
			if (typeof result === "function")
				return result();
			return result ?? { exitCode: 0, stdout: "git version 2.40.0" };
		});
	}

	/** Fakes `git clone` invocations. */
	static gitClone(result?: FakeSpawnResult | (() => FakeSpawnResult)) {
		return new ChildProcessSpawnStub((bin, args) => {
			if (!ChildProcessSpawnStub.isGitExecutable(bin) || !ChildProcessSpawnStub.includesArg(args, "clone"))
				return undefined;
			if (typeof result === "function")
				return result();
			return result ?? { exitCode: 0 };
		});
	}

	/**
	 * Fakes the PowerShell invocation used by `AddSdkToPath.addToPathWindows`.
	 *
	 * Fails closed for any other PowerShell or `.ps1` invocation so a changed
	 * command invocation cannot accidentally run the real script.
	 */
	static powershellAddToPath(options?: FakeSpawnResult) {
		return new ChildProcessSpawnStub((bin, args) => {
			const exe = path.win32.basename(bin).toLowerCase();
			const isPowerShell = exe === "powershell" || exe === "powershell.exe" || exe === "pwsh" || exe === "pwsh.exe";
			const isAddToPathScript = args.some((arg) => arg.replace(/\\/g, "/").toLowerCase().endsWith("/add_to_path.ps1"));
			const isPs1Script = args.some((arg) => arg.toLowerCase().endsWith(".ps1"));
			if ((exe === "powershell" || exe === "powershell.exe") && isAddToPathScript)
				return true;
			if (isPowerShell || isPs1Script)
				throw new Error(`Unexpected PowerShell spawn while powershellAddToPath stub is active: ${bin} ${JSON.stringify(args)}`);
			return undefined;
		}, options);
	}

	public get calls(): SpawnedProcessCall[] {
		return this.fakedCalls.slice();
	}

	public get processes(): FakeProcess[] {
		return this.fakedProcesses.slice();
	}

	public assertCalls(expected: SpawnedProcessCall[]): void {
		expected = expected.map((e) => {
			const prepared = prepareSpawnCommand(e.bin, e.args ?? []);
			return {
				args: e.args ? prepared.args : undefined,
				bin: prepared.binPath,
				cwd: e.cwd,
			};
		});
		assert.deepStrictEqual(this.calls, expected);
	}

	public assertDartCalls(expected: Array<{ cwd?: string; args: string[] }>): void {
		const dartExecutablePath = path.join(privateApi.workspaceContext.sdks.dart, dartVMPath);
		this.assertCalls(expected.map(({ cwd, args }) => ({ cwd, bin: dartExecutablePath, args })));
	}

	public assertFlutterCalls(expected: Array<{ cwd: string; args: string[] }>): void {
		const flutterExecutablePath = path.join(privateApi.workspaceContext.sdks.flutter!, flutterPath);
		this.assertCalls(expected.map(({ cwd, args }) => ({ cwd, bin: flutterExecutablePath, args: ["--suppress-analytics", ...args] })));
	}
}
