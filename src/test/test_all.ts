import * as vstest from "@vscode/test-electron";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as readline from "readline";
import { PassThrough, Writable } from "stream";
import { flutterExtensionIdentifier } from "../shared/constants";
import { getTestSuites } from "./test_runner";
import { VsCodeTestCache } from "./vscode_test_cache";

let exitCode = 0;
let ranAnyTests = false;
const cwd = process.cwd();
const testEnv = Object.create(process.env) as NodeJS.Dict<string>;
const ideOverrideEnv = process.env.BOT?.includes("-") ? process.env.BOT?.split("-").pop() : undefined;
const vsCodeTestCache = new VsCodeTestCache();

// Read command line arguments for test filtering
const testFilterArgs = process.argv.slice(2);
if (testFilterArgs.length > 0) {
	testEnv.DART_CODE_TEST_FILTER = JSON.stringify(testFilterArgs);
	console.log(`Running tests with filter(s): ${testFilterArgs.join(", ")}`);
}

async function runTests(testFolderName: string, workspaceFolder: string, { includeFlutterExtension, logSuffix, env }: { includeFlutterExtension: boolean, logSuffix?: string, env?: NodeJS.Dict<string> }): Promise<void> {
	const dartExtDir = path.join(cwd, "extensions", "dart");
	const flutterExtDir = path.join(cwd, "extensions", "flutter");
	const testFolder = path.join(dartExtDir, "out", "src", "test", testFolderName);
	const files = await getTestSuites(testFolder, testFilterArgs);
	if (!files.length) {
		if (!testFilterArgs.length)
			console.warn(`No tests found in "${testFolderName}", skipping!`);
		return;
	}
	ranAnyTests = true;

	console.log("\n\n");
	console.log(`Starting "${testFolderName}" tests folder in workspace "${workspaceFolder}"...`);

	const logsName = process.env.LOGS_NAME;
	const testRunName = `${testFolderName.replace(/\//g, "_")}${logSuffix ? `_${logSuffix}` : ""}_${logsName}`;
	const logPath = path.join(cwd, ".dart_code_test_logs", `${testRunName}`);

	testEnv.TEST_RUN_NAME = testRunName;
	testEnv.DC_TEST_LOGS = logPath;
	testEnv.COVERAGE_OUTPUT = path.join(cwd, ".nyc_output", `${testRunName}.json`);
	testEnv.TEST_XML_OUTPUT = path.join(path.join(cwd, ".test_results"), `${testRunName}.xml`);

	if (!fs.existsSync(logPath))
		fs.mkdirSync(logPath);

	const codeVersion = (!process.env.BUILD_VERSION || process.env.BUILD_VERSION === "stable") ? "stable" : "insiders";

	const reporter = {
		report: () => { },
		error: console.error
	};

	let ideOverride = ideOverrideEnv;
	if (!ideOverride) {
		// The VS Code download is often flaky on GH Actions, so we want to retry
		// if required - however we don't want to re-run tests if they fail, so do
		// the download step separately.
		let currentAttempt = 1;
		const maxAttempts = 5;
		while (currentAttempt <= maxAttempts) {
			try {
				// console.log(`Attempting to download VS Code attempt #${currentAttempt}`);
				ideOverride = await vsCodeTestCache.downloadAndUnzipVSCode({ version: codeVersion, reporter });
				break;
			} catch (e) {
				if (currentAttempt >= maxAttempts)
					throw e;

				console.warn(`Failed to download VS Code, will retry: ${String(e)}`);
				currentAttempt++;
			}
		}
	} else {
		const envVarName = `${ideOverride.toUpperCase()}_EXE`;
		ideOverride = process.env[envVarName];
		if (!ideOverride || !path.isAbsolute(ideOverride))
			throw new Error(`IDE override executable (${envVarName}) must be a full absolute path (got: ${ideOverride})`);

		console.log(`Running tests with ideOverride: ${ideOverride}`);
	}

	const stdout = process.env.DART_CODE_NO_FILTER_TEST_OUTPUT ? undefined : filterOutputStreamLines(process.stdout);
	const stderr = process.env.DART_CODE_NO_FILTER_TEST_OUTPUT ? undefined : filterOutputStreamLines(process.stderr);
	// On Linux and macOS, VS Code creates its IPC socket inside user-data-dir
	// (defaulting to "<cwd>/.vscode-test/user-data/<version>-main.sock"), which
	// fails with EINVAL when the path exceeds the Unix domain socket limit
	// (103-107 chars). Use a short temp directory when cwd is long.
	const tempDir = os.tmpdir();
	const tempUserDataDir = process.platform !== "win32" && cwd.length > 50 && tempDir.length < cwd.length
		? fs.mkdtempSync(path.join(tempDir, "dcud-"))
		: undefined;
	try {
		const res = await vstest.runTests({
			vscodeExecutablePath: ideOverride,
			extensionDevelopmentPath: includeFlutterExtension ? [dartExtDir, flutterExtDir] : dartExtDir,
			extensionTestsEnv: { ...testEnv, ...env },
			extensionTestsPath: testFolder,
			launchArgs: [
				path.isAbsolute(workspaceFolder)
					? workspaceFolder
					: path.join(cwd, "src", "test", "test_projects", workspaceFolder),
				...(tempUserDataDir ? ["--user-data-dir", tempUserDataDir] : []),
				"--profile-temp",
				"--crash-reporter-directory",
				path.join(cwd, ".crash_dumps", testFolderName),
				// Disable the Git extensions as these may be causing test failures on GitHub Actions
				"--disable-extension",
				"vscode.git",
				"--disable-extension",
				"vscode.git-ui",
				"--disable-extension",
				"vscode.git-base",
				"--disable-extension",
				"vscode.github",
				"--disable-extension",
				"vscode.github-authentication",
				...(includeFlutterExtension ? [] : ["--disable-extension", flutterExtensionIdentifier]),
				"--disable-workspace-trust",
				"--log",
				"info",
				"--sync",
				"off",
			],
			version: codeVersion,
			reporter,
			stdout: stdout?.stream,
			stderr: stderr?.stream,
		});
		exitCode = exitCode || res;
	} catch (e) {
		console.error(e);
		exitCode = exitCode || 999;
	} finally {
		await stdout?.endAndWait();
		await stderr?.endAndWait();
		if (tempUserDataDir) {
			try {
				fs.rmSync(
					tempUserDataDir,
					{
						force: true,
						recursive: true,
						maxRetries: 10,
						retryDelay: 500,
					},
				);
			} catch (e) {
				console.warn(`Failed to clean up folder ${tempUserDataDir}: ${String(e)}`);
			}
		}
	}
}

async function runAllTests(): Promise<void> {
	console.log("\n\n");
	console.log("#############################");
	console.log("## Dart-Code Tests         ##");
	console.log("#############################");

	testEnv.DART_CODE_IS_TEST_RUN = "true";
	testEnv.MOCHA_FORBID_ONLY = "true";

	// Ensure any necessary folders exist.
	if (!fs.existsSync(".nyc_output"))
		fs.mkdirSync(".nyc_output");
	if (!fs.existsSync(".dart_code_test_logs"))
		fs.mkdirSync(".dart_code_test_logs");

	function shouldRunBot(name: string, { onlyIfExplicit } = { onlyIfExplicit: false }) {
		// If there's no BOT defined and onlyIfExplicit=false, run this bot.
		if (!onlyIfExplicit && !process.env.BOT)
			return true;

		// Otherwise, run it if it's explicitly named.
		return process.env.BOT === name
			|| process.env.BOT?.startsWith(`${name}-`);
	}

	try {
		if (shouldRunBot("dart")) {
			await runTests("dart", "hello_world", { includeFlutterExtension: false });
		}
		if (shouldRunBot("flutter")) {
			await runTests("flutter", "flutter_hello_world", { includeFlutterExtension: true });
		}
		if (shouldRunBot("flutter_snap", { onlyIfExplicit: true })) {
			await runTests("flutter_snap", "empty", { includeFlutterExtension: true });
		}
		if (shouldRunBot("dart_debug")) {
			await runTests("dart_debug", "hello_world", { includeFlutterExtension: false });
		}
		if (shouldRunBot("dart_web_debug", { onlyIfExplicit: true })) {
			await runTests("web_debug", "web", { includeFlutterExtension: false });
		}
		if (shouldRunBot("flutter_debug")) {
			await runTests("flutter_debug", "flutter_hello_world", { includeFlutterExtension: true });
		}
		if (shouldRunBot("flutter_debug_chrome", { onlyIfExplicit: true })) {
			await runTests("flutter_debug", "flutter_hello_world", { includeFlutterExtension: true, logSuffix: "chrome", env: { FLUTTER_TEST_DEVICE_ID: "chrome" } });
		}
		if (shouldRunBot("flutter_test_debug")) {
			await runTests("flutter_test_debug", "flutter_hello_world", { includeFlutterExtension: true });
			if (shouldRunBot("flutter_test_debug", { onlyIfExplicit: true })) {
				await runTests("flutter_bazel", "bazel.code-workspace", { includeFlutterExtension: true });
			}
		}
		if (shouldRunBot("misc")) {
			await runTests("dart_create_tests", "dart_create_tests.code-workspace", { includeFlutterExtension: false });
			await runTests("not_activated/dart_create", "empty", { includeFlutterExtension: false });
			await runTests("multi_root", "projects.code-workspace", { includeFlutterExtension: true });
			await runTests("multi_project_folder", "", { includeFlutterExtension: true });
			await runTests("not_activated/flutter_create", "empty", { includeFlutterExtension: true });
			await runTests("flutter_create_tests", "flutter_create_tests.code-workspace", { includeFlutterExtension: true });
			await runTests("dart_nested", "dart_nested", { includeFlutterExtension: false });
			await runTests("dart_nested_flutter", "dart_nested_flutter", { includeFlutterExtension: true });
			await runTests("dart_nested_flutter2", "dart_nested_flutter2", { includeFlutterExtension: true });
		}
		if (shouldRunBot("flutter_repo", { onlyIfExplicit: true })) {
			if (process.env.FLUTTER_REPO_PATH) {
				await runTests("flutter_repository", process.env.FLUTTER_REPO_PATH, { includeFlutterExtension: true });
			} else {
				console.error("process.env.FLUTTER_REPO_PATH not set, skipping flutter_repo tests");
				exitCode = 1;
			}
		}
		if (!ranAnyTests && testFilterArgs.length > 0)
			console.warn(`No tests matched filter(s): ${testFilterArgs.join(", ")}`);
	} catch (e) {
		exitCode = 1;
		console.error(e);
	}
}

/**
 * Create a wrapper over `targetStream` that filters out noise.
 */
function filterOutputStreamLines(targetStream: Writable): { stream: Writable, endAndWait: () => Promise<void> } {
	const inputStream = new PassThrough();

	const rl = readline.createInterface({
		input: inputStream,
		crlfDelay: Infinity
	});

	let activeMultilineRule: { continuation?: RegExp, end?: RegExp } | undefined;
	rl.on("line", (line) => {
		if (activeMultilineRule) {
			if (activeMultilineRule.end?.test(line)) {
				activeMultilineRule = undefined;
				return;
			}
			if ((activeMultilineRule.continuation ?? multilineContinuationPattern).test(line))
				return;
			activeMultilineRule = undefined;
		}
		const matchingRule = suppressMultilineOutputPatterns.find((rule) =>
			rule instanceof RegExp ? rule.test(line) : rule.start.test(line),
		);
		if (matchingRule) {
			activeMultilineRule = matchingRule instanceof RegExp ? {} : matchingRule;
			return;
		}
		if (shouldIncludeOutputLine(line))
			targetStream.write(`${line}\n`);
	});

	const done = new Promise<void>((resolve) => rl.once("close", resolve));
	return {
		stream: inputStream,
		endAndWait(): Promise<void> {
			inputStream.end();
			return done;
		}
	};
}

const multilineContinuationPattern = /^(\s+(at |\w+:)|\s*\},?$)/;

const suppressMultilineOutputPatterns: Array<RegExp | { start: RegExp, continuation?: RegExp, end?: RegExp }> = [
	{
		// VS Code dumps every proposed API name when a bundled extension (e.g. github.copilot-chat)
		// declares different proposals in package.json vs product.json.
		start: /Extension '.*' appears in product\.json but enables (LESS|MORE) API proposals than the extension wants\./i,
		continuation: /^(package\.json \((LOSES|WINS)\):|product\.json \((LOSES|WINS)\):|DELTA:|[a-zA-Z][a-zA-Z0-9_@-]*$)/,
		end: /Proceeding with EXTRA proposals/i,
	},
	/\[LS Main\] Heartbeat error:/i,
	/\[AGY Extension\] Inline completion error:/i,
	/\[Jetski\] PostMessageTransport error:/i,
	/\[Jetski\] Failed to list and register commands/i,
	/\[RemoteAgentHostProtocol\]/i,
];

const suppressOutputPatterns = [
	/Found --crash-reporter-directory argument/i,
	/ERROR:dbus/i,
	/Exiting GPU process/i,
	/update#setState disabled/i,
	/update#ctor - updates are disabled/i,
	/initializing default profile extensions in extensions installation folder/i,
	/\[perf\] profiling (STARTED|DONE)/i,
	/Started local extension host with pid/i,
	/MCP Registry configured/i,
	/is not in the list of known options/i,
	/creating (application )?shared storage/i,
	/\[shared storage\]/i,
	/\[AccountPolicyGate\]/i,
	/mutex already exists/i,
	/Loading development extension/i,
	/Authentication provider is not/i,
	/Settings Sync:/i,
	/This is a flutter daemon ERROR event/i,
	/fallback to software WebGL has been deprecated/i,
	/GPU stall due to/i,
	/Closing VS Code gracefully/i,
	/FATAL:electron/i,
	/ERROR:(ui|gpu|third_party|net[\\/]|base[\\/])/i,
	/Failed to check for extension recommendations/i,
	/Extension host with pid \d+ exited with code: 0/i,
	/\[DEP0040\] DeprecationWarning:/i,
	/Failed to autolaunch/i,
	/Failed to register VM Service ws:\/\/fake-host:123\/ws/i,
	/Performing extension reload/i,
	/Exit code:\s+0/i,
	/filterEnabledExtensions/i,
	/ExtensionHostDataProvider\.scannedExtensions:/i,
	/ProcessExtensionHostDataProvider\.localExtensions:/i,
	/Asking native host service to exit with code 0/i,
	/product\.json#extensionEnabledApiProposals/i,
	/AbstractExtensionService\./i,
	/IExtensionHostStarter\./i,
	/NativeExtensionHostFactory\./i,
	/MODULE_TYPELESS_PACKAGE_JSON/i,
	/Reparsing as ES module because module syntax was detected/i,
	/To eliminate this warning, add "type": "module"/i,
	/depends on UNKNOWN service agentSessions/i,
	/command 'antigravity\.isFileGitIgnored' not found/i,
	/An unknown error occurred. Please consult the log for more details./i,
	/DeprecationWarning:/i,
	/--trace-deprecation/i,
	/workbench#open\(\)/i,
	/\[chat-stt\]/i,
	/\[node-compile-cache\]/i,
	/\[File Watcher \(node\.js\)\] Watcher shutdown because watched path got deleted/i,
	// DialogService refusales appear twice, once with and once without the prefix, so remove the dupe
	/Error: DialogService/i,
	// Verbose stack traces from VS Code / IDE errors.
	/resources[\\/]app[\\/]out/i,
	/resources[\\/]app[\\/]extensions[\\/]agy/i,
	/extensions[\\/]github\.copilot-chat/i,
	// New AgentHost spam
	/AgentHostProcessManager/i,
	/AgentHostStarter:/i,
	/No token resolved for resource/i,
	/Unknown channel: agentHost/i,
	/AgentHost:renderer/i,
	/\[AgentHost\]/i,
	/\[AgentHostCustomizationMarketplace\]/i,
	/\[AgentPluginRepositoryService\]/i,
	/ChatSessionStore: Migrating/i,
	/\[RemoteAgentHost\]/i,
	/\[ChatModelSelection\]/i,
	// Antigravity spam.
	/\[BrowserOnboardingClient(MainService|Server)\]/i,
	/\[(OAuthToken|OverrideStore|SidebarWorkspaces|ArtifactReview|BrowserPreferences)Lifecycle\]/i,
	/\[google\.google-antigravity\]:/i,
	/Unable to create workbench contribution 'antigravity\./i,
	/CodeWindow: failed to load/i,
	/\[LAUNCH\] Spawning .*agy/i,
	/\[LAUNCH POLL \d+\] Error connecting to http:\/\/127\.0\.0\.1:/i,
	/\[LAUNCH\] Server at http:\/\/127\.0\.0\.1:.* is READY/i,
	/Antigravity AGY Extension:/i,
	/\[HUB STDOUT\]/i,
	/\[Jetski\]/i,
	// Multiline claude spam.
	/\[RemoteAgentHostProtocol\]/i,
	/code: -32603,/i,
	/message: 'ProviderCatalogUnavailableError: Provider/i,
	/^}$/i,
	// Extension host responsiveness and profiler warnings.
	/Extension host \(LocalProcess pid: \d+\) is (un)?responsive\./i,
	/UNRESPONSIVE extension host:/i,
	// Slow workbench contribution creation logs.
	/Creation of workbench contribution '.*' took \d+ms\./i,
	// VS Code Local History copy errors when test files are deleted.
	/ENOENT: no such file or directory, copyfile .*[\\/]User[\\/]History[\\/]/i,
];
const shouldIncludeOutputLine = (line: string) => !suppressOutputPatterns.some((pattern) => pattern.test(line));

void runAllTests().then(() => process.exit(exitCode));
