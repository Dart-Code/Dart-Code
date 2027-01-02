import { strict as assert } from "assert";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as sinon from "sinon";
import * as vs from "vscode";
import { URI } from "vscode-uri";
import { FlutterOutline, Outline } from "../shared/analysis/lsp/custom_protocol";
import { dartCodeExtensionIdentifier, isDartCodeTestRun, isWin } from "../shared/constants";
import { BasicDebugConfiguration, DartLaunchArgs } from "../shared/debugging/interfaces";
import { DebuggerType, LogCategory, TestStatus } from "../shared/enums";
import { IAmDisposable, Logger, LogMessage } from "../shared/interfaces";
import { captureLogs } from "../shared/logging";
import { internalApiSymbol } from "../shared/symbols";
import { TestDoneNotification } from "../shared/test_protocol";
import { BufferedLogger, filenameSafe, flatMap, PromiseOr, withTimeout } from "../shared/utils";
import { arrayContainsArray, sortBy } from "../shared/utils/array";
import { createFolderForFile, fsPath, getRandomInt } from "../shared/utils/fs";
import { resolvedPromise, waitFor } from "../shared/utils/promises";
import { getProgramString } from "../shared/utils/test";
import { InternalExtensionApi } from "../shared/vscode/interfaces";
import { SourceSortMembersCodeActionKind, treeLabel } from "../shared/vscode/utils";
import { Context } from "../shared/vscode/workspace";
import { PublicDartExtensionApi } from "../shared/vscode/extension_api";
import { extensionVersion } from "../shared/vscode/extension_utils";
import { locateBestProjectRoot } from "../shared/vscode/project";

export const ext = vs.extensions.getExtension<PublicDartExtensionApi & { [internalApiSymbol]: InternalExtensionApi }>(dartCodeExtensionIdentifier)!;
export let privateApi: InternalExtensionApi;
export let extApi: PublicDartExtensionApi;
export let logger: Logger = new BufferedLogger();
export const fakeCancellationToken: vs.CancellationToken = {
	isCancellationRequested: false,
	onCancellationRequested: () => ({ dispose: () => undefined }),
};
export const customScriptExt = isWin ? "bat" : "sh";

if (!ext) {
	logger.error("Quitting with error because extension failed to load.");
	process.exit(1);
}

export const repoRoot = path.resolve(ext.extensionPath, "../..");
const testFolder = path.join(repoRoot, "src/test");
export const testProjectsFolder = path.join(testFolder, "test_projects");

// Dart
export const helloWorldFolder = vs.Uri.file(path.join(testProjectsFolder, "hello_world"));
export const helloWorldMainFile = vs.Uri.file(path.join(fsPath(helloWorldFolder), "bin/main.dart"));
export const helloWorldDotDartCodeFolder = vs.Uri.file(path.join(fsPath(helloWorldFolder), ".dart_code"));
export const helloWorldAutoLaunchFile = vs.Uri.file(path.join(fsPath(helloWorldDotDartCodeFolder), "autolaunch.json"));
export const helloWorldInspectionFile = vs.Uri.file(path.join(fsPath(helloWorldFolder), "bin/inspect.dart"));
export const helloWorldLongRunningFile = vs.Uri.file(path.join(fsPath(helloWorldFolder), "bin/long_running.dart"));
export const helloWorldMainLibFile = vs.Uri.file(path.join(fsPath(helloWorldFolder), "lib/basic.dart"));
export const helloWorldDeferredEntryFile = vs.Uri.file(path.join(fsPath(helloWorldFolder), "bin/deferred_entry.dart"));
export const helloWorldPartEntryFile = vs.Uri.file(path.join(fsPath(helloWorldFolder), "bin/part.dart"));
export const helloWorldPubspec = vs.Uri.file(path.join(fsPath(helloWorldFolder), "pubspec.yaml"));
export const helloWorldStack60File = vs.Uri.file(path.join(fsPath(helloWorldFolder), "bin/stack60.dart"));
export const helloWorldGettersFile = vs.Uri.file(path.join(fsPath(helloWorldFolder), "bin/getters.dart"));
export const helloWorldBrokenFile = vs.Uri.file(path.join(fsPath(helloWorldFolder), "bin/broken.dart"));
export const helloWorldAssertFile = vs.Uri.file(path.join(fsPath(helloWorldFolder), "bin/assert.dart"));
export const helloWorldThrowInSdkFile = vs.Uri.file(path.join(fsPath(helloWorldFolder), "bin/throw_in_sdk_code.dart"));
export const helloWorldThrowInExternalPackageFile = vs.Uri.file(path.join(fsPath(helloWorldFolder), "bin/throw_in_external_package.dart"));
export const helloWorldThrowInLocalPackageFile = vs.Uri.file(path.join(fsPath(helloWorldFolder), "bin/throw_in_local_package.dart"));
export const helloWorldGoodbyeFile = vs.Uri.file(path.join(fsPath(helloWorldFolder), "bin/goodbye.dart"));
export const helloWorldHttpFile = vs.Uri.file(path.join(fsPath(helloWorldFolder), "bin/http.dart"));
export const helloWorldLocalPackageFile = vs.Uri.file(path.join(fsPath(helloWorldFolder), "bin/local_package.dart"));
export const helloWorldCreateMethodClassAFile = vs.Uri.file(path.join(fsPath(helloWorldFolder), "lib/create_method/class_a.dart"));
export const helloWorldCreateMethodClassBFile = vs.Uri.file(path.join(fsPath(helloWorldFolder), "lib/create_method/class_b.dart"));
export const emptyFile = vs.Uri.file(path.join(fsPath(helloWorldFolder), "lib/empty.dart"));
export const missingFile = vs.Uri.file(path.join(fsPath(helloWorldFolder), "lib/missing.dart"));
export const emptyFileInExcludedBySettingFolder = vs.Uri.file(path.join(fsPath(helloWorldFolder), "lib/excluded_by_setting/empty.dart"));
export const helloWorldDeferredScriptFile = vs.Uri.file(path.join(fsPath(helloWorldFolder), "lib/deferred_script.dart"));
export const helloWorldPartWrapperFile = vs.Uri.file(path.join(fsPath(helloWorldFolder), "lib/part_wrapper.dart"));
export const helloWorldPartFile = vs.Uri.file(path.join(fsPath(helloWorldFolder), "lib/part.dart"));
export const helloWorldPrinterFile = vs.Uri.file(path.join(fsPath(helloWorldFolder), "lib/printer.dart"));
export const everythingFile = vs.Uri.file(path.join(fsPath(helloWorldFolder), "lib/everything.dart"));
export const helloWorldExampleSubFolder = vs.Uri.file(path.join(fsPath(helloWorldFolder), "example"));
export const helloWorldExampleSubFolderMainFile = vs.Uri.file(path.join(fsPath(helloWorldExampleSubFolder), "bin/main.dart"));
export const helloWorldExampleSubFolderPrinterFile = vs.Uri.file(path.join(fsPath(helloWorldExampleSubFolder), "lib/printer.dart"));
// Package
export const myPackageFolder = vs.Uri.file(path.join(testProjectsFolder, "my_package"));
export const myPackageThingFile = vs.Uri.file(path.join(fsPath(myPackageFolder), "lib/my_thing.dart"));
// Dart tests
export const helloWorldTestFolder = vs.Uri.file(path.join(fsPath(helloWorldFolder), "test"));
export const helloWorldTestMainFile = vs.Uri.file(path.join(fsPath(helloWorldTestFolder), "basic_test.dart"));
export const helloWorldTestEmptyFile = vs.Uri.file(path.join(fsPath(helloWorldTestFolder), "empty_test.dart"));
export const helloWorldRenameTestFile = vs.Uri.file(path.join(fsPath(helloWorldTestFolder), "rename_test.dart"));
export const helloWorldTestTreeFile = vs.Uri.file(path.join(fsPath(helloWorldTestFolder), "tree_test.dart"));
export const helloWorldTestEnvironmentFile = vs.Uri.file(path.join(fsPath(helloWorldTestFolder), "environment_test.dart"));
export const helloWorldTestShortFile = vs.Uri.file(path.join(fsPath(helloWorldTestFolder), "short_test.dart"));
export const helloWorldTestSelective1File = vs.Uri.file(path.join(fsPath(helloWorldTestFolder), "selective1_test.dart"));
export const helloWorldTestSelective2File = vs.Uri.file(path.join(fsPath(helloWorldTestFolder), "selective2_test.dart"));
export const helloWorldTestDiscoveryFile = vs.Uri.file(path.join(fsPath(helloWorldTestFolder), "discovery_test.dart"));
export const helloWorldTestDiscoveryLargeFile = vs.Uri.file(path.join(fsPath(helloWorldTestFolder), "discovery_large_test.dart"));
export const helloWorldTestDupeNameFile = vs.Uri.file(path.join(fsPath(helloWorldTestFolder), "dupe_name_test.dart"));
export const helloWorldTestBrokenFile = vs.Uri.file(path.join(fsPath(helloWorldTestFolder), "broken_test.dart"));
export const helloWorldTestDynamicFile = vs.Uri.file(path.join(fsPath(helloWorldTestFolder), "dynamic_test.dart"));
export const helloWorldProjectTestFile = vs.Uri.file(path.join(fsPath(helloWorldTestFolder), "project_test.dart"));
export const helloWorldExampleSubFolderProjectTestFile = vs.Uri.file(path.join(fsPath(helloWorldExampleSubFolder), "test", "project_test.dart"));
// Go To Tests
export const helloWorldGoToLibFile = vs.Uri.file(path.join(fsPath(helloWorldFolder), "lib/goto/foo.dart"));
export const helloWorldGoToLibSrcFile = vs.Uri.file(path.join(fsPath(helloWorldFolder), "lib/src/goto/foo.dart"));
export const helloWorldGoToTestFile = vs.Uri.file(path.join(fsPath(helloWorldFolder), "test/goto/foo_test.dart"));
export const helloWorldGoToTestSrcFile = vs.Uri.file(path.join(fsPath(helloWorldFolder), "test/src/goto/foo_test.dart"));
// Nested
export const dartNestedFolder = vs.Uri.file(path.join(testProjectsFolder, "dart_nested"));
export const dartNested1Folder = vs.Uri.file(path.join(fsPath(dartNestedFolder), "nested1"));
export const dartNested1PubspecFile = vs.Uri.file(path.join(fsPath(dartNested1Folder), "pubspec.yaml"));
export const dartNested2Folder = vs.Uri.file(path.join(fsPath(dartNested1Folder), "nested2"));
// Flutter
export const flutterHelloWorldFolder = vs.Uri.file(path.join(testProjectsFolder, "flutter_hello_world"));
export const flutterEmptyFile = vs.Uri.file(path.join(fsPath(flutterHelloWorldFolder), "lib/empty.dart"));
export const flutterHelloWorldMainFile = vs.Uri.file(path.join(fsPath(flutterHelloWorldFolder), "lib/main.dart"));
export const flutterHelloWorldReadmeFile = vs.Uri.file(path.join(fsPath(flutterHelloWorldFolder), "README.md"));
export const flutterHelloWorldNavigateFromFile = vs.Uri.file(path.join(fsPath(flutterHelloWorldFolder), "lib/navigate_from.dart"));
export const flutterHelloWorldNavigateToFile = vs.Uri.file(path.join(fsPath(flutterHelloWorldFolder), "lib/navigate_to.dart"));
export const flutterHelloWorldCounterAppFile = vs.Uri.file(path.join(fsPath(flutterHelloWorldFolder), "lib/counter.dart"));
export const flutterHelloWorldBrokenFile = vs.Uri.file(path.join(fsPath(flutterHelloWorldFolder), "lib/broken.dart"));
export const flutterHelloWorldOverflowFile = vs.Uri.file(path.join(fsPath(flutterHelloWorldFolder), "lib/overflow.dart"));
export const flutterHelloWorldGettersFile = vs.Uri.file(path.join(fsPath(flutterHelloWorldFolder), "lib/getters.dart"));
export const flutterHelloWorldThrowInSdkFile = vs.Uri.file(path.join(fsPath(flutterHelloWorldFolder), "lib/throw_in_sdk_code.dart"));
export const flutterHelloWorldThrowInExternalPackageFile = vs.Uri.file(path.join(fsPath(flutterHelloWorldFolder), "lib/throw_in_external_package.dart"));
export const flutterHelloWorldThrowInLocalPackageFile = vs.Uri.file(path.join(fsPath(flutterHelloWorldFolder), "lib/throw_in_local_package.dart"));
export const flutterHelloWorldStack60File = vs.Uri.file(path.join(fsPath(flutterHelloWorldFolder), "lib/stack60.dart"));
export const flutterHelloWorldPrinterFile = vs.Uri.file(path.join(fsPath(flutterHelloWorldFolder), "lib/printer.dart"));
// Flutter example
export const flutterHelloWorldExampleFolder = vs.Uri.file(path.join(fsPath(flutterHelloWorldFolder), "example"));
export const flutterHelloWorldExamplePrinterFile = vs.Uri.file(path.join(fsPath(flutterHelloWorldExampleFolder), "lib/printer.dart"));
export const flutterHelloWorldExampleTestFile = vs.Uri.file(path.join(fsPath(flutterHelloWorldExampleFolder), "test/printer_test.dart"));
// Flutter Bazel
export const flutterBazelRoot = vs.Uri.file(path.join(testProjectsFolder, "bazel_workspace"));
export const flutterBazelHelloWorldFolder = vs.Uri.file(path.join(fsPath(flutterBazelRoot), "flutter_hello_world_bazel"));
export const flutterBazelHelloWorldMainFile = vs.Uri.file(path.join(fsPath(flutterBazelHelloWorldFolder), "lib/main.dart"));
export const flutterBazelTestMainFile = vs.Uri.file(path.join(fsPath(flutterBazelHelloWorldFolder), "test/widget_test.dart"));
// Flutter tests
export const flutterTestMainFile = vs.Uri.file(path.join(fsPath(flutterHelloWorldFolder), "test/widget_test.dart"));
export const flutterTestSelective1File = vs.Uri.file(path.join(fsPath(flutterHelloWorldFolder), "test/selective1_test.dart"));
export const flutterTestSelective2File = vs.Uri.file(path.join(fsPath(flutterHelloWorldFolder), "test/selective2_test.dart"));
export const flutterTestOtherFile = vs.Uri.file(path.join(fsPath(flutterHelloWorldFolder), "test/other_test.dart"));
export const flutterTestAnotherFile = vs.Uri.file(path.join(fsPath(flutterHelloWorldFolder), "test/another_test.dart"));
export const flutterTestBrokenFile = vs.Uri.file(path.join(fsPath(flutterHelloWorldFolder), "test/broken_test.dart"));
export const flutterTestDriverAppFile = vs.Uri.file(path.join(fsPath(flutterHelloWorldFolder), "test_driver/app.dart"));
export const flutterTestDriverTestFile = vs.Uri.file(path.join(fsPath(flutterHelloWorldFolder), "test_driver/app_test.dart"));
export const flutterIntegrationTestFile = vs.Uri.file(path.join(fsPath(flutterHelloWorldFolder), "integration_test/app_test.dart"));
// Web
export const webProjectContainerFolder = vs.Uri.file(path.join(testProjectsFolder, "web"));
export const webHelloWorldFolder = vs.Uri.file(path.join(fsPath(webProjectContainerFolder), "hello_world"));
export const webHelloWorldMainFile = vs.Uri.file(path.join(fsPath(webHelloWorldFolder), "web/main.dart"));
export const webHelloWorldIndexFile = vs.Uri.file(path.join(fsPath(webHelloWorldFolder), "web/index.html"));
export const webHelloWorldExampleSubFolder = vs.Uri.file(path.join(fsPath(webHelloWorldFolder), "example"));
export const webHelloWorldExampleSubFolderIndexFile = vs.Uri.file(path.join(fsPath(webHelloWorldExampleSubFolder), "web/index.html"));
const webBrokenFolder = vs.Uri.file(path.join(fsPath(webProjectContainerFolder), "broken"));
export const webBrokenIndexFile = vs.Uri.file(path.join(fsPath(webBrokenFolder), "web/index.html"));
export const webBrokenMainFile = vs.Uri.file(path.join(fsPath(webBrokenFolder), "web/main.dart"));

export const flutterTestSurveyID = "flutterVsCodeTestSurvey";

const startOfDocument = new vs.Range(new vs.Position(0, 0), new vs.Position(0, 0));

export function currentEditor(): vs.TextEditor {
	let editor = vs.window.activeTextEditor;
	if (editor?.document.uri.scheme !== "file") {
		const firstEditor = vs.window.visibleTextEditors.find((e) => e.document.uri.scheme === "file");
		if (firstEditor)
			logger.info(`Current active editor is not a file (${editor ? editor.document.uri.toString() : "none"}) so using first visible editor (${firstEditor.document.uri.toString()})`);
		editor = firstEditor;
	}

	if (!editor)
		throw new Error("There is no active or visible editor");

	return editor;
}
export function currentDoc(): vs.TextDocument {
	return currentEditor().document;
}

export let documentEol: string;

function getDefaultFile(): vs.Uri {
	// TODO: Web?
	if (privateApi.workspaceContext.hasAnyFlutterProjects)
		return flutterEmptyFile;
	else
		return emptyFile;
}

export async function activateWithoutAnalysis(file?: vs.Uri | null): Promise<boolean> {
	if (!ext.isActive)
		await ext.activate();
	if (ext.exports) {
		privateApi = ext.exports[internalApiSymbol];
		extApi = ext.exports;
		setupTestLogging();
	} else {
		console.warn("Extension has no exports, it probably has not activated correctly! Check the extension startup logs.");
	}

	if (file === undefined) // undefined means use default, but explicit null will result in no file open.
		file = getDefaultFile();

	let editorChanged = false;
	const hasOtherOpenFiles = !!vs.window.visibleTextEditors
		// Only care about files, because other kinds of open files are not going to cause us any issues
		// (and it might include things like output windows we really don't care about).
		.filter((editor) => editor.document.uri.scheme === "file")
		.filter((editor) => !file || fsPath(editor.document.uri) !== fsPath(file))
		.length;
	if (hasOtherOpenFiles) {
		await closeAllOpenFiles();
		editorChanged = true;
	}
	if (file) {
		const previousEditor = vs.window.activeTextEditor;
		const editor = await openFile(file);
		if (editor !== previousEditor)
			editorChanged = true;
		// If closeAllOpenFiles was skipped because this file was already the only open file,
		// ensure any unsaved changes from a previous test are still reverted.
		if (editor.document.isDirty) {
			logger.info(`Reverting current editor...`);
			await vs.commands.executeCommand("workbench.action.files.revert");
			editorChanged = true;
		}
	} else {
		logger.info(`Not opening any file`);
	}

	return editorChanged;
}

let attachLoggingTimer: NodeJS.Timeout | undefined;

function clearAttachLoggingTimer(): void {
	if (attachLoggingTimer) {
		clearTimeout(attachLoggingTimer);
		attachLoggingTimer = undefined;
	}
}

export function attachLoggingWhenExtensionAvailable(attempt = 1) {
	clearAttachLoggingTimer();

	if (logger && !(logger instanceof BufferedLogger)) {
		console.warn("Logging was already set up!");
		return;
	}

	if (setupTestLogging()) {
		// console.log("Logging was configured!");
		return;
	}

	if (attempt < 50) {
		attachLoggingTimer = setTimeout(() => {
			attachLoggingTimer = undefined;
			attachLoggingWhenExtensionAvailable(attempt + 1);
		}, 100);
	} else {
		console.warn(`Failed to set up logging after ${attempt} attempts`);
	}
}

function setupTestLogging(): boolean {
	if (!ext.isActive || !ext.exports)
		return false;

	privateApi = ext.exports[internalApiSymbol];
	extApi = ext.exports;
	const emittingLogger = privateApi.logger;

	if (fileSafeCurrentTestName) {
		// Use || so an empty DC_TEST_LOGS environment variable still falls back to the default path.
		const logFolder = process.env.DC_TEST_LOGS || path.join(repoRoot, ".dart_code_test_logs"); // eslint-disable-line @typescript-eslint/prefer-nullish-coalescing
		if (!fs.existsSync(logFolder))
			fs.mkdirSync(logFolder);
		const logFile = fileSafeCurrentTestName + ".txt";
		const logPath = path.join(logFolder, logFile);

		// For debugger tests, the analyzer log is just noise, so we filter it out.
		const excludeLogCategories = process.env.BOT?.includes("debug")
			? [LogCategory.Analyzer]
			: [];
		const testLogger = captureLogs(emittingLogger, logPath, privateApi.getLogHeader(), 20000, excludeLogCategories, true);

		deferUntilLast("Remove log file if test passed", async (testResult?: "passed" | "failed" | "pending") => {
			// Put a new buffered logger back to capture any logging output happening
			// after we closed our log file to be included in the next.
			logger = new BufferedLogger();

			const deleteLog = shouldDeleteTestLog(!!process.env.CI, testResult);
			// Wait a little before closing when keeping the log, to ensure we capture anything in-progress.
			if (!deleteLog)
				await delay(100);
			await testLogger.dispose();
			// On CI, we delete logs for passing/skipped tests to save space.
			if (deleteLog) {
				try {
					fs.unlinkSync(logPath);
				} catch { }
			}
		});
	}

	if (logger && logger instanceof BufferedLogger)
		logger.flushTo(emittingLogger);
	logger = emittingLogger;

	return true;
}

export async function activate(file?: vs.Uri | null): Promise<void> {
	const editorChanged = await activateWithoutAnalysis(file);

	logger.info(`Waiting for initial analysis`);
	await withTimeout(privateApi.initialAnalysis, "Initial analysis did not complete", 120);
	// Opening a file above may start analysis after a short period so give it time to start
	// before we continue.
	if (editorChanged)
		await delay(50);
	logger.info(`Waiting for in-progress analysis`);
	await privateApi.currentAnalysis();

	logger.info(`Ready to start test`);
	const cpuLoad = os.loadavg();
	const totalMem = os.totalmem();
	const freeMem = os.freemem();
	logger.info(`  cpuLoad: ${cpuLoad.join(", ")}`);
	logger.info(`  totalMem: ${totalMem}`);
	logger.info(`  freeMem: ${freeMem}`);
	logger.info(`  ${Math.round((freeMem / totalMem) * 100)}% memory is available`);
}

const fetchedPackagePaths = new Set<string>();

export async function getPackages(uri?: vs.Uri) {
	await activateWithoutAnalysis(null);
	const targetUri = uri ?? vs.workspace.workspaceFolders?.[0]?.uri;
	if (!targetUri) {
		logger.error("Cannot getPackages because there is no workspace folder and no URI was supplied");
		return;
	}
	const targetPath = fsPath(targetUri);
	if (fetchedPackagePaths.has(targetPath))
		return;
	// It's not guaranteed that this will trigger new analysis, because we might already have all packages
	// up-to-date, so just wait a bit.
	await vs.commands.executeCommand("dart.getPackages", targetUri);
	await delay(100);
	fetchedPackagePaths.add(targetPath);
}

function logOpenEditors() {
	logger.info(`Current open editors are:`);
	if (vs.window.visibleTextEditors?.length) {
		for (const editor of vs.window.visibleTextEditors) {
			logger.info(`  - ${editor.document.uri.toString()}`);
		}
	} else {
		logger.info(`  - (no open editors)`);
	}
}

export function captureOutput(name: string) {
	// Create a channel that buffers its output.
	const buffer: string[] = [];
	const channel = privateApi.getOutputChannel(name);

	sb.stub(channel, "append").callsFake((s: string) => buffer.push(s));
	sb.stub(channel, "appendLine").callsFake((s: string) => buffer.push(`${s}\n`));

	return buffer;
}

/**
 * Stubs `vscode.openFolder` to resolve without opening a new VS Code window,
 * letting all other commands execute normally.
 */
export function stubOpenFolder() {
	const executeCommand = sb.stub(vs.commands, "executeCommand").callThrough();
	return executeCommand.withArgs("vscode.openFolder", sinon.match.any).resolves();
}

/**
 * Scripted actions for the project-name input box shown by promptForNameWithSettings().
 */
export type InputBoxAction =
	// Simulate clicking the settings button.
	| { kind: "settings" }
	// Simulate entering a project name and clicking accept.
	| { kind: "accept"; value: string }
	// Simulate dismissing the input box without a value.
	| { kind: "cancel" };

/**
 * Replaces createInputBox() with a deterministic scripted input box.
 *
 * This lets each test navigate through the real prompt/settings loop without needing
 * UI interaction (but still exercising the event handlers).
 */
export function stubCreateInputBoxActions(actions: InputBoxAction[]): void {
	defer("verify all input box actions were consumed", (result) => {
		if (result === "passed")
			assert.equal(actions.length, 0, `${actions.length} unused input box action(s) remaining: ${JSON.stringify(actions)}`);
	});
	const createInputBox = sb.stub(vs.window, "createInputBox");
	createInputBox.callsFake(() => {
		let acceptHandler: () => void;
		let changeHandler: (value: string) => void;
		let hideHandler: () => void;
		let triggerHandler: () => void;
		const input = {
			buttons: [] as vs.QuickInputButton[],
			dispose: sb.stub(),
			hide: () => hideHandler?.(),
			ignoreFocusOut: false,
			onDidAccept: (handler: () => void) => {
				acceptHandler = handler;
				return { dispose: () => undefined };
			},
			onDidChangeValue: (handler: (value: string) => void) => {
				changeHandler = handler;
				return { dispose: () => undefined };
			},
			onDidHide: (handler: () => void) => {
				hideHandler = handler;
				return { dispose: () => undefined };
			},
			onDidTriggerButton: (handler: () => void) => {
				triggerHandler = handler;
				return { dispose: () => undefined };
			},
			placeholder: undefined as string | undefined,
			prompt: undefined as string | undefined,
			show: () => {
				const action = actions.shift();
				if (!action)
					throw new Error("No more input box actions were available");

				// Defer callbacks until after the implementation code has finished wiring up
				// all event handlers.
				setImmediate(() => {
					if (action.kind === "settings") {
						triggerHandler?.();
					} else if (action.kind === "cancel") {
						hideHandler?.();
					} else {
						input.value = action.value;
						changeHandler?.(action.value);
						acceptHandler?.();
					}
				});
			},
			title: undefined as string | undefined,
			validationMessage: undefined as string | undefined,
			value: "",
		};

		return input as unknown as vs.InputBox;
	});
}

export function stubCreateInputBox(valueToReturn: string) {
	const result = {
		promptedValue: undefined as string | undefined,
	};
	const createInputBox = sb.stub(vs.window, "createInputBox");
	createInputBox.callsFake(function (this: unknown, ...args) {
		// Call the underlying VS Code method to create the input box.
		const input = createInputBox.wrappedMethod.apply(this, args);

		// Capture the onDidAccept method to capture the callback.
		let acceptCallback: () => void;
		sb.stub(input, "onDidAccept").callsFake((func: () => void) => {
			acceptCallback = func;
			return { dispose: () => undefined };
		});

		// Capture the show method to then call that callback with our fake answer.
		// Also stash the original value so we can check it was pre-populated correctly.
		sb.stub(input, "show").callsFake(() => {
			result.promptedValue = input.value;
			input.value = valueToReturn;
			setImmediate(() => acceptCallback());
		});
		return input;
	});
	return result;
}

/**
 * Scripted actions for the quick picks shown by the Flutter settings "dialog".
 */
type QuickPickAction =
	| { kind: "cancel" }
	// Select a top-level setting.
	| { kind: "top-level-setting"; label: string }
	// Select a single value.
	| { kind: "enum"; label: string }
	// Selecting multiple values.
	| { kind: "multi"; labels: string[] }
	// Accept the selection with whatever was already selected.
	| { kind: "accept-selected" };

/**
 * Replaces createQuickPick() with a scripted quick pick sequence.
 *
 * The next action will be chosen for each call to createQuickPick().
 */
export function stubCreateQuickPickActions(actions: QuickPickAction[]): void {
	defer("verify all quick pick actions were consumed", (result) => {
		if (result === "passed")
			assert.equal(actions.length, 0, `${actions.length} unused quick pick action(s) remaining: ${JSON.stringify(actions)}`);
	});
	const createQuickPick = sb.stub(vs.window, "createQuickPick");
	createQuickPick.callsFake(() => {
		let acceptHandler: () => void;
		let hideHandler: () => void;
		const quickPick = {
			activeItems: [] as vs.QuickPickItem[],
			canSelectMany: false,
			dispose: sb.stub(),
			items: [] as vs.QuickPickItem[],
			onDidAccept: (handler: () => void) => {
				acceptHandler = handler;
				return { dispose: () => undefined };
			},
			onDidHide: (handler: () => void) => {
				hideHandler = handler;
				return { dispose: () => undefined };
			},
			placeholder: undefined as string | undefined,
			selectedItems: [] as vs.QuickPickItem[],
			show: () => {
				const action = actions.shift();
				if (!action)
					throw new Error("No more quick pick actions were available");

				// Validate labels synchronously so unmatched labels reject the command promise
				// instead of escaping setImmediate as an uncaughtException.
				let selectedItems: vs.QuickPickItem[] | undefined;
				let activeItems: vs.QuickPickItem[] | undefined;
				switch (action.kind) {
					case "top-level-setting":
						selectedItems = quickPick.items.filter((item) => item.label === action.label);
						assert.ok(selectedItems.length > 0, `No quick pick item matched label "${action.label}"`);
						break;
					case "enum":
						activeItems = quickPick.items.filter((item) => item.label === action.label);
						assert.ok(activeItems.length > 0, `No quick pick item matched label "${action.label}"`);
						break;
					case "multi": {
						const missingLabels = action.labels.filter((label) => !quickPick.items.some((item) => item.label === label));
						assert.equal(missingLabels.length, 0, `No quick pick item matched label(s): ${missingLabels.join(", ")}`);
						selectedItems = quickPick.items.filter((item) => action.labels.includes(item.label));
						break;
					}
					case "accept-selected":
					case "cancel":
						break;
				}

				// Defer callbacks until after the implementation code has finished wiring up
				// all event handlers.
				setImmediate(() => {
					if (action.kind === "cancel") {
						hideHandler?.();
					} else {
						if (selectedItems)
							quickPick.selectedItems = selectedItems;
						if (activeItems)
							quickPick.activeItems = activeItems;
						acceptHandler?.();
					}
				});
			},
			title: undefined as string | undefined,
		};

		return quickPick as unknown as vs.QuickPick<vs.QuickPickItem>;
	});
}

export async function closeAllOpenFiles(): Promise<void> {
	if (!vs.window.visibleTextEditors?.filter((editor) => editor.document.uri.scheme === "file").length) {
		logger.info(`No open files to close`);
		return;
	}

	logger.info(`Reverting current editor...`);
	await vs.commands.executeCommand("workbench.action.files.revert");
	logger.info(`Closing all open editors...`);
	logOpenEditors();
	try {
		await withTimeout(
			vs.commands.executeCommand("workbench.action.closeAllEditors"),
			"closeAllEditors all editors did not complete",
			10,
		);
	} catch (e) {
		logger.warn(e);
	}
	await delay(50);
	logger.info(`Done closing editors!`);
	logOpenEditors();
}

export async function clearTestTree(): Promise<void> {
	logger.info(`Clearing test tree...`);
	privateApi.testModel.clearAll();
	await delay(50); // Allow tree to be updated.
	if (privateApi.testDiscoverer)
		privateApi.testDiscoverer.testDiscoveryPerformed = undefined;
	logger.info(`Done clearing test tree!`);
}

/**
 * Closes all editor tabs with the provided URIs.
 */
async function closeTabs(uris: vs.Uri[]): Promise<void> {
	const uriSet = new Set<string>();
	uris.forEach((uri) => uriSet.add(uri.toString()));

	const closePromises: Array<Thenable<boolean>> = [];
	const allTextTabs = vs.window.tabGroups.all.flatMap((tg) => tg.tabs);
	for (const tab of allTextTabs) {
		const tabInput = tab.input as { uri?: vs.Uri } | undefined;
		const tabUriString = tabInput?.uri?.toString();
		if (tabUriString && uriSet.has(tabUriString))
			closePromises.push(vs.window.tabGroups.close(tab));
	}
	await Promise.all(closePromises);
}

export async function forceDocumentCloseEvents(fileUri?: vs.Uri) {
	// To ensure that onDidCloseTextDocument fires for it, we need to fill
	// VS Code's text model buffer with dummy files. This is a horrible hack, but
	// otherwise, we'd have to wait 3 mins for the event to fire (which isn't practical)
	// or have tests behave differently (for example even if we mock the close/open,
	// we'd still see onDidChangeTextDocument events that might interfere with things
	// like the position trackers).
	const openedDummyUris: vs.Uri[] = [];
	const MAX_DUMMY_FILES = 65; // In testing, it seems to require around 58 files to trigger the cleanup. Round up a little to give some margin.
	for (let i = 0; i < MAX_DUMMY_FILES; i++) {
		// If we had a file uri, we only care about that one and can stop creating dummies when we see it's gone.
		if (fileUri && !vs.workspace.textDocuments.find((d) => d.uri.toString() === fileUri.toString())) {
			// File is already gone so we don't need to open any more dummies.
			break;
		}

		// Otherwise, open a dummy.
		// Unfortunately we have to also open the editor here, because otherwise
		// tabgroups will not contain it (at least not immediately), despite the editor
		// becoming visible. However this shouldn't interfere with anything because it's
		// a non-Dart file that we don't do anything with.
		const dummyUri = vs.Uri.parse(`untitled:dummy-${i}`);
		await vs.window.showTextDocument(dummyUri);
		openedDummyUris.push(dummyUri);
	}

	await closeTabs(openedDummyUris);
}

/**
 * Closes a file, and ensures VS Code's onDidCloseTextDocument event fires.
 */
export async function closeFile(fileUri: vs.Uri): Promise<void> {
	await closeTabs([fileUri]);
	await forceDocumentCloseEvents(fileUri);
}

export async function openFile(file: vs.Uri, column?: vs.ViewColumn): Promise<vs.TextEditor> {
	const activeEditor = vs.window.activeTextEditor;
	if (
		activeEditor
		&& !activeEditor.document.isClosed
		&& file.scheme === "file"
		&& activeEditor.document.uri.scheme === "file"
		&& fsPath(activeEditor.document.uri) === fsPath(file)
		&& (!column || activeEditor.viewColumn === column)
	) {
		documentEol = activeEditor.document.eol === vs.EndOfLine.CRLF ? "\r\n" : "\n";
		return activeEditor;
	}
	logger.info(`Opening ${fsPath(file)}`);
	const doc = await vs.workspace.openTextDocument(file);
	documentEol = doc.eol === vs.EndOfLine.CRLF ? "\r\n" : "\n";
	logger.info(`Showing ${fsPath(file)}`);
	try {
		return await vs.window.showTextDocument(doc, { viewColumn: column, preview: false });
	} catch (e) {
		logger.warn(`Failed to show ${fsPath(file)} on first attempt, trying again...`, LogCategory.CI);
		logger.warn(e, LogCategory.CI);
		return await vs.window.showTextDocument(doc, { viewColumn: column, preview: false });
	} finally {
		await delay(50);
	}
}

export function tryDelete(item: string | URI) {
	if (typeof item !== "string") {
		if (item.scheme !== "file")
			return;
		else
			item = fsPath(item);
	}
	try {
		fs.rmSync(item,
			{
				force: true,
				recursive: true,
				// Sometimes Windows can take a while to let us delete.
				maxRetries: 10,
				retryDelay: 500
			});
	} catch (e) {
		console.warn(`Failed to clean up folder ${item}: ${String(e)}`);
	}
}

export function getFileSafeTestName(testName: string, retry = 0): string {
	let safeName = filenameSafe(testName);
	if (safeName.length >= 100)
		safeName = safeName.substring(0, 100) + getRandomInt(1000, 10000);
	if (retry > 0)
		safeName = `${safeName}_retry${retry}`;
	return safeName;
}

export let currentTestName = "unknown";
export let fileSafeCurrentTestName = "unknown";
beforeEach("stash current test name", function () {
	currentTestName = this.currentTest ? this.currentTest.fullTitle() : "unknown";
	// Mocha types currentRetry() as protected on Runnable, though it is callable at runtime.
	const retry = (this.currentTest as (Mocha.Test & { currentRetry?: () => number }) | undefined)?.currentRetry?.() ?? 0;
	fileSafeCurrentTestName = getFileSafeTestName(currentTestName, retry);

	deferUntilLast("Reset current test name", () => fileSafeCurrentTestName = "unknown");
});

// SinonStubbedFunction<T> uses `infer` on a single call signature, which for overloaded
// functions (such as vs.window.showInformationMessage) only infers from the last overload
// and rejects valid arguments/return types from earlier overloads. Fall back to untyped
// SinonStub/SinonSpy for multi-overload functions while keeping strict types for single-signature methods.
type IsOverloaded<T> = T extends { (...args: infer A1): infer R1; (...args: infer A2): infer R2 }
	? [A1, R1] extends [A2, R2] ? ([A2, R2] extends [A1, R1] ? false : true) : true
	: false;

declare module "sinon" {
	interface SinonStubStatic {
		// eslint-disable-next-line @typescript-eslint/prefer-function-type
		<T, K extends keyof T>(obj: T, method: K): IsOverloaded<T[K]> extends true ? SinonStub : SinonStubbedFunction<T[K]>;
	}
	interface SinonSpyStatic {
		// eslint-disable-next-line @typescript-eslint/prefer-function-type
		<T, K extends keyof T>(obj: T, method: K): IsOverloaded<T[K]> extends true ? SinonSpy : T[K] extends (...args: infer TArgs) => infer R ? SinonSpy<TArgs, R> : SinonSpy;
	}
}

type FakeTimersConfig = Extract<Parameters<sinon.SinonSandbox["useFakeTimers"]>[0], { toFake?: unknown }>;
type SafeFakeMethod = Exclude<NonNullable<FakeTimersConfig["toFake"]>[number], "nextTick" | "setImmediate" | "clearImmediate" | "queueMicrotask">;
type TestSandbox = Omit<sinon.SinonSandbox, "useFakeTimers"> & {
	/**
	 * Installs fake timers with an explicit `toFake` list.
	 * Faking `nextTick`, `setImmediate`, `clearImmediate`, or `queueMicrotask` breaks async Node streams such as `captureLogs()`.
	 */
	useFakeTimers(config: Omit<FakeTimersConfig, "toFake"> & { toFake: [SafeFakeMethod, ...SafeFakeMethod[]] }): sinon.SinonFakeTimers;
};

export let sb: TestSandbox;
beforeEach("create sinon sandbox", () => {
	if (logger)
		logger.info(`Creating sinon sandbox`);
	sb = sinon.createSandbox();
});

before("throw if isDartCodeTestRun is false", () => {
	if (!isDartCodeTestRun)
		throw new Error("DART_CODE_IS_TEST_RUN env var should be set for test runs.");
});

before("configure default test settings", async () => {
	// Some IDEs (such as Antigravity) enable formatOnSave by default, whereas
	// tests expect VS Code's defaults unless explicitly configured via setConfigForTest.
	await setConfigForTestRun("editor", "formatOnPaste", false);
	await setConfigForTestRun("editor", "formatOnSave", false);
	await setConfigForTestRun("editor", "formatOnType", false);
});

afterEach("restore fake timers", () => sb.clock?.restore());

afterEach("wait for any debug sessions to end", async () => {
	// Wait up to 2s for any active debug sessions to end, as some tests may end earlier and
	// there may still be ingoing events firing.
	await waitFor(() => vs.debug.activeDebugSession === undefined, 100, 2000);
});

export function shouldDeleteTestLog(isCIEnv: boolean, testResult?: "passed" | "failed" | "pending"): boolean {
	// On CI, we delete logs for passing/skipped tests to save space.
	// Note: On failed retry attempts (before the final retry), Mocha leaves
	// testResult as undefined, so only delete when explicitly passed/pending.
	return isCIEnv && (testResult === "passed" || testResult === "pending");
}

export interface DeferredFunction {
	callback: (result?: "failed" | "passed" | "pending") => PromiseOr<unknown>;
	description: string;
}

const deferredItems: DeferredFunction[] = [];
const deferredToLastItems: DeferredFunction[] = [];
const deferredToTestRunEndItems: DeferredFunction[] = [];
const deferredRestoreFiles = new Set<string>();
export async function runDeferredFunctions(hookName: string, items: DeferredFunction[], state?: "failed" | "passed" | "pending"): Promise<void> {
	logger.info(`Running deferred functions!`);
	let firstError: Error | undefined;
	for (const deferredFunction of items) {
		const description = deferredFunction.description;
		const callback = deferredFunction.callback;
		logger.info(`Running deferred function ${description}`);
		try {
			// If an earlier deferred cleanup threw, pass "failed" to subsequent
			// callbacks so log cleanup preserves the per-test log file.
			await watchPromise(`${hookName}->deferred->${description}`, callback(firstError ? "failed" : state));
		} catch (e) {
			logger.error(`Error running deferred function ${description}: ${String(e)}`);
			firstError ??= e instanceof Error ? e : new Error(String(e));
		}
		logger.info(`    done!`);
	}
	// We delay throwing until the end so that other cleanup can run.
	if (firstError)
		throw firstError;
	logger.info(`Done running deferred functions!`);
}
afterEach("clear attach logging timer", clearAttachLoggingTimer);

afterEach("run deferred functions", async function () {
	const items = [...deferredItems.reverse(), ...deferredToLastItems.reverse()];
	deferredItems.length = 0;
	deferredToLastItems.length = 0;
	deferredRestoreFiles.clear();
	await runDeferredFunctions("afterEach", items, this.currentTest ? this.currentTest.state : undefined);
});
after("run test-run deferred functions", async () => {
	const items = [...deferredToTestRunEndItems.reverse()];
	deferredToTestRunEndItems.length = 0;
	await runDeferredFunctions("after", items);
});
export function defer(description: string, callback: (result?: "failed" | "passed" | "pending") => PromiseOr<unknown>): void {
	deferredItems.push({ description: `${description} (${currentTestName})`, callback });
}
export function deferUntilLast(description: string, callback: (result?: "failed" | "passed" | "pending") => PromiseOr<unknown>): void {
	deferredToLastItems.push({ description: `${description} (${currentTestName})`, callback });
}
function deferForTestRun(description: string, callback: () => PromiseOr<unknown>): void {
	deferredToTestRunEndItems.push({ description, callback });
}

afterEach("destroy sinon sandbox", () => {
	if (logger)
		logger.info(`Restoring sinon sandbox`);
	sb.restore();
});

export async function setTestContent(content: string): Promise<void> {
	const editor = currentEditor();
	const doc = editor.document;
	if (!doc.isDirty) {
		// Revert any unsaved changes at the end of the test so dirty buffers do not leak
		// into subsequent tests (without rewriting saved files on disk, which can conflict
		// with VS Code's file stat tracking or trigger file-save watchers after the test ends).
		defer("Revert modified file", async () => {
			if (doc.isDirty) {
				if (vs.window.activeTextEditor?.document !== doc)
					await openFile(doc.uri);
				logger.info(`Reverting current editor...`);
				await vs.commands.executeCommand("workbench.action.files.revert");
			}
		});
	}
	const all = new vs.Range(
		doc.positionAt(0),
		doc.positionAt(doc.getText().length),
	);
	logger.info(`Replacing content for file ${doc.uri.toString()} with ${content.length} characters`);
	// TODO: May be able to replace this with
	// return editor.edit((eb) => eb.replace(all, content));
	// once the fix for https://github.com/dart-lang/sdk/issues/32914
	// has made it all the way through.
	await editor.edit((eb) => eb.replace(all, content));

	// HACK: Add a small delay to try and reduce the chance of a "Requested result
	// might be inconsistent with previously returned results" error.
	await delay(50);
	await privateApi.currentAnalysis();
}

export function enableLint(project: string, lintName: string): void {
	const analysisOptions = path.join(project, "analysis_options.yaml");
	let contents = "";
	if (fs.existsSync(analysisOptions)) {
		contents = fs.readFileSync(analysisOptions).toString().replace(/\r\n/g, "\n");
		// Restore after test.
		defer("Restore original analysis_options", () => fs.writeFileSync(analysisOptions, contents));
	} else {
		// Delete after test.
		defer("Remove created analysis_options", () => tryDelete(analysisOptions));
	}
	if (!contents.includes("linter:\n  rules:\n"))
		contents += "\nlinter:\n  rules:\n";
	if (!contents.includes(`\n    - ${lintName}\n`))
		contents = contents.replace("linter:\n  rules:\n", `linter:\n  rules:\n    - ${lintName}\n`);
	fs.writeFileSync(analysisOptions, contents);
}

export async function uncommentTestFile(): Promise<void> {
	await setTestContent(currentDoc().getText().replace(/\n\/\/ /mg, "\n"));
}

export function getExpectedResults(doc = currentDoc()) {
	const start = positionOf("// == EXPECTED RESULTS ==^", doc);
	const end = positionOf("^// == /EXPECTED RESULTS ==", doc);
	const results = doc.getText(new vs.Range(start, end));
	return results.split("\n")
		.map((l) => l.trim())
		.filter((l) => l.startsWith("// ") && !l.startsWith("// #")) // Allow "comment" lines within the comment
		.map((l) => l.substr(3))
		.join("\n");
}

/**
 * Waits for an Outline for `doc` (defaulting to `currentDoc()`) whose end position matches
 * the current document text, asserts that one was received, and returns it.
 */
export async function getExpectedOutline(doc = currentDoc()): Promise<Outline> {
	const outline = await privateApi.fileTracker.waitForOutlineWithLength(doc);
	assert.ok(outline, `Did not get outline for ${doc.uri.toString()}`);
	return outline;
}

/**
 * Waits for a FlutterOutline for `doc` (defaulting to `currentDoc()`) whose end position matches
 * the current document text, asserts that one was received, and returns it.
 */
export async function getExpectedFlutterOutline(doc = currentDoc()): Promise<FlutterOutline> {
	const outline = await privateApi.fileTracker.waitForFlutterOutlineWithLength!(doc);
	assert.ok(outline, `Did not get Flutter outline for ${doc.uri.toString()}`);
	return outline;
}

export function select(...ranges: vs.Range[]) {
	currentEditor().selections = ranges.map((range) => new vs.Selection(range.start, range.end));
}

export async function executeOrganizeImportsCodeAction() {
	return executeCodeAction({ kind: vs.CodeActionKind.SourceOrganizeImports }, startOfDocument);
}

export async function executeSortMembersCodeAction() {
	return executeCodeAction({ kind: SourceSortMembersCodeActionKind }, startOfDocument);
}

export async function getCodeActions({ kind, title, requireExactlyOne = false, waitForMatch = true }: { kind?: vs.CodeActionKind, title?: string, requireExactlyOne?: boolean, waitForMatch?: boolean }, range: vs.Range) {
	let codeActions: vs.CodeAction[] = [];
	let matchingActions = await waitFor(async () => {
		codeActions = await vs.commands.executeCommand<vs.CodeAction[]>("vscode.executeCodeActionProvider", currentDoc().uri, range);
		const filteredActions = codeActions.filter((ca) => (!kind || kind.contains(ca.kind!)) && (!title || ca.title === title));
		return (!waitForMatch || filteredActions.length) ? filteredActions : undefined;
	});

	matchingActions ??= [];

	if (requireExactlyOne && matchingActions.length !== 1)
		throw new Error(`Expected to find "${kind?.value}/${title}", but found ${codeActions.map((ca) => `"${ca.kind?.value}/${ca.title}"`).join(", ")}`);

	return matchingActions;
}

export async function executeCodeAction({ kind, title }: { kind?: vs.CodeActionKind, title?: string }, range: vs.Range, { expectEditorChange = true }: { expectEditorChange?: boolean } = {}) {
	const matchingActions = await getCodeActions({ kind, title, requireExactlyOne: true }, range);
	assert.equal(matchingActions.length, 1);
	const runCommand = () => vs.commands.executeCommand<void>(matchingActions[0].command!.command, ...matchingActions[0].command!.arguments!); // eslint-disable-line @typescript-eslint/no-unsafe-argument
	if (expectEditorChange)
		await waitForEditorChange(runCommand);
	else
		await runCommand();
}

export function positionOf(searchText: string, doc?: vs.TextDocument): vs.Position {
	// Normalise search text to match the document, since our literal template
	// strings in tests end up compiled as only \n on Windows even thouh the
	// source file is \r\n!
	searchText = searchText.replace(/\r/g, "").replace(/\n/g, documentEol);
	doc ??= currentDoc();
	logger.info(`Searching for "${searchText}" in ${doc.uri.toString()}`);
	const caretOffset = searchText.indexOf("^");
	assert.notEqual(caretOffset, -1, `Couldn't find a ^ in search text (${searchText})`);
	const docText = doc.getText();
	const matchedTextIndex = docText.indexOf(searchText.replace("^", ""));
	assert.notEqual(matchedTextIndex, -1, `Couldn't find string ${searchText.replace("^", "")} in the document to get position of. Document contained:\n${docText}`);

	return doc.positionAt(matchedTextIndex + caretOffset);
}

export function rangeOf(searchText: string, doc?: vs.TextDocument, inside?: vs.Range): vs.Range {
	searchText = searchText.replace(/\r/g, "").replace(/\n/g, documentEol);
	doc ??= currentDoc();
	const startOffset = searchText.indexOf("|");
	assert.notEqual(startOffset, -1, `Couldn't find a | in search text (${searchText})`);
	const endOffset = searchText.lastIndexOf("|");
	// A single | causes lastIndexOf to return startOffset, passing end before start
	// (which vs.Range swaps to the character before |, or collapses at offset 0).
	assert.notEqual(endOffset, startOffset, `Couldn't find a second | in search text (${searchText})`);

	const startSearchAt = inside ? doc.offsetAt(inside.start) : 0;
	const endSearchAt = inside ? doc.offsetAt(inside.end) : -1;
	const docText = doc.getText();
	let matchedTextIndex = docText.indexOf(searchText.replace(/\|/g, ""), startSearchAt);
	if (endSearchAt > -1 && matchedTextIndex > endSearchAt)
		matchedTextIndex = -1;
	assert.notEqual(matchedTextIndex, -1, `Couldn't find string ${searchText.replace(/\|/g, "")} in the document to get range of. Document contained:\n${docText}`);

	return new vs.Range(
		doc.positionAt(matchedTextIndex + startOffset),
		doc.positionAt(matchedTextIndex + endOffset - 1),
	);
}


export async function getDocumentSymbols(): Promise<Array<vs.DocumentSymbol & { parent: vs.DocumentSymbol | undefined }> | undefined> {
	const documentSymbolResult = await vs.commands.executeCommand<vs.DocumentSymbol[]>("vscode.executeDocumentSymbolProvider", currentDoc().uri);
	if (!documentSymbolResult?.length)
		return undefined;

	// Return a flattened list with references to parent for simplified testing.
	const resultWithEmptyParents = documentSymbolResult.map((c) => Object.assign(c, { parent: undefined as vs.DocumentSymbol | undefined }));
	return resultWithEmptyParents.concat(flatMap(
		documentSymbolResult,
		(s) => s.children ? s.children.map((c) => Object.assign(c, { parent: s })) : [],
	));
}

async function getDefinitions(position: vs.Position): Promise<Array<vs.Location | vs.DefinitionLink>> {
	const definitionResult = await vs.commands.executeCommand<Array<vs.Location | vs.DefinitionLink>>("vscode.executeDefinitionProvider", currentDoc().uri, position);
	return definitionResult || [];
}

export async function getCodeLens(document: vs.TextDocument): Promise<vs.CodeLens[]> {
	const fileCodeLens = await vs.commands.executeCommand<vs.CodeLens[]>("vscode.executeCodeLensProvider", document.uri, 500);
	return fileCodeLens || [];
}

export async function getDefinition(position: vs.Position): Promise<vs.Location | vs.DefinitionLink> {
	const defs = await getDefinitions(position);
	assert.ok(defs?.length);
	return defs[0];
}

export function uriFor(def: vs.Location | vs.DefinitionLink) {
	return "uri" in def ? def.uri : def.targetUri;
}

export function rangeFor(def: vs.Location | vs.DefinitionLink) {
	return "range" in def ? def.range : def.targetRange;
}

export async function getWorkspaceSymbols(query: string): Promise<vs.SymbolInformation[]> {
	const workspaceSymbolResult = await vs.commands.executeCommand<vs.SymbolInformation[]>("vscode.executeWorkspaceSymbolProvider", query);
	return workspaceSymbolResult || [];
}

export async function waitForDiagnosticChange(resource?: vs.Uri): Promise<void> {
	let disposable: vs.Disposable | undefined;
	try {
		await withTimeout(
			new Promise<void>((resolve) => {
				disposable = vs.languages.onDidChangeDiagnostics((e) => {
					if (!resource || e.uris.find((r) => fsPath(r) === fsPath(resource)))
						resolve();
				});
			}),
			"Diagnostics did not change",
			60,
		);
	} finally {
		disposable?.dispose();
	}
}

export async function acceptFirstSuggestion(): Promise<void> {
	// Ensure we are getting some results. This fixes a race where the server might've been
	// starting up as the test got here.
	const editor = currentEditor();
	const doc = editor.document;
	const pos = editor.selection.end;
	let results: vs.CompletionList | undefined;
	let remainingTries = 10;
	while (!results || results.isIncomplete || results.items.length === 0) {
		await delay(50);
		results = await vs.commands.executeCommand<vs.CompletionList>("vscode.executeCompletionItemProvider", doc.uri, pos, undefined, 1 /* resolveCount, forces resolve for the item */);
		if (--remainingTries <= 0)
			break;
	}

	// TODO: Can we make this better (we're essentially waiting to ensure resolve completed
	// before we accept, so that we don't insert the standard label without the extra
	// edits which are added in in resolve).
	await vs.commands.executeCommand("editor.action.triggerSuggest");
	await delay(100);
	await waitForEditorChange(() => vs.commands.executeCommand("acceptSelectedSuggestion"));
	await delay(100);
}

export function ensureInsertReplaceRanges(range: undefined | vs.Range | { inserting: vs.Range, replacing: vs.Range }, insertRangeMatch: string, replaceRangeMatch: string) {
	if (range && "inserting" in range && "replacing" in range) {
		assert.equal(range.inserting.isEqual(rangeOf(insertRangeMatch)), true);
		assert.equal(range.replacing.isEqual(rangeOf(replaceRangeMatch)), true);
	} else {
		assert.equal(range!.isEqual(rangeOf(replaceRangeMatch)), true);
	}
}

export function ensureError(errors: vs.Diagnostic[], text: string) {
	const error = errors.find((e) => e.message.includes(text));
	assert.ok(
		error,
		`Couldn't find error for ${text} in\n`
		+ errors.map((e) => `        ${e.message}`).join("\n"),
	);
}

export function ensureArrayContainsArray<T>(haystack: T[], needle: T[]) {
	assert.ok(
		arrayContainsArray(haystack, needle),
		`Did not find ${JSON.stringify(needle)} in ${JSON.stringify(haystack)}`,
	);
}

export function ensureWorkspaceSymbol(symbols: vs.SymbolInformation[], name: string, kind: vs.SymbolKind, containerName: string | undefined, uri: vs.Uri): void {
	const symbol = symbols.find((f) =>
		f.name === name
		&& f.kind === kind
		&& (f.containerName ?? "") === (containerName ?? ""),
	);
	assert.ok(
		symbol,
		`Couldn't find symbol for ${name}/${vs.SymbolKind[kind]}/${containerName} in\n`
		+ symbols.map((s) => `        ${s.name}/${vs.SymbolKind[s.kind]}/${s.containerName}`).join("\n"),
	);
	assert.equal(
		fsPath(symbol.location.uri),
		fsPath(uri),
		`${fsPath(symbol.location.uri)} should equal ${fsPath(uri)}`
	);
	assert.ok(symbol.location);
	assert.ok(symbol.location.range);
}

export function ensureDocumentSymbol(symbols: Array<vs.DocumentSymbol & { parent: vs.DocumentSymbol | undefined }>, name: string, kind: vs.SymbolKind, parentName?: string): void {
	const symbol = symbols.find((f) =>
		f.name === name
		&& f.kind === kind
		&& (f.parent ? f.parent.name : "") === (parentName ?? ""),
	);
	assert.ok(
		symbol,
		`Couldn't find symbol for ${name}/${vs.SymbolKind[kind]}/${parentName} in\n`
		+ symbols.map((s) => `        ${s.name}/${vs.SymbolKind[s.kind]}/${s.parent ? s.parent.name : ""}`).join("\n"),
	);
	const range = symbol.range;
	assert.ok(range);
	assert.ok(range.start);
	assert.ok(range.start.line >= 0);
	assert.ok(range.end);
	assert.ok(range.end.line >= 0);
}

function rangeString(range: vs.Range) {
	return `${range.start.line}:${range.start.character}-${range.end.line}:${range.end.character}`;
}

export function ensureLocation(locations: vs.Location[] | undefined, uri: vs.Uri, range: vs.Range): void {
	if (!locations)
		throw new Error("Locations to search was undefined");
	const location = locations.find((l) =>
		l.uri.toString() === uri.toString()
		&& l.range.isEqual(range),
	);
	assert.ok(
		location,
		`Couldn't find location for ${uri.toString()}/${rangeString(range)} in\n`
		+ locations.map((l) => `        ${l.uri.toString()}/${rangeString(l.range)}`).join("\n"),
	);
}

export function checkCurrentEditorSelectionIsPosition(expectedUri: vs.Uri, expectedPosition: vs.Position): boolean {
	const editor = currentEditor();
	return fsPath(editor.document.uri) === fsPath(expectedUri)
		&& editor.selection.start.line === expectedPosition.line
		&& editor.selection.start.character === expectedPosition.character
		&& editor.selection.end.line === expectedPosition.line
		&& editor.selection.end.character === expectedPosition.character;
}

export async function getCompletionsAt(
	searchText: string,
	{ triggerCharacter, resolveCount = 1 }: { triggerCharacter?: string, resolveCount?: number } = {},
): Promise<vs.CompletionItem[]> {
	const position = positionOf(searchText);
	let results: vs.CompletionList | undefined;
	// Retry a few times if the provider returns nothing while the analysis
	// server is still starting up.
	for (let remainingTries = 10; !results && remainingTries > 0; remainingTries--) {
		results = await vs.commands.executeCommand<vs.CompletionList>("vscode.executeCompletionItemProvider", currentDoc().uri, position, triggerCharacter, resolveCount);
	}
	assert.ok(results, `Did not get completions at "${searchText}"`);
	return results.items;
}

export async function getSnippetCompletionsAt(
	searchText: string,
	{ triggerCharacter, resolveCount = 1 }: { triggerCharacter?: string, resolveCount?: number } = {},
): Promise<vs.CompletionItem[]> {
	const completions = await getCompletionsAt(searchText, { triggerCharacter, resolveCount });
	return completions.filter((c) => c.kind === vs.CompletionItemKind.Snippet);
}

export function ensureCompletion(items: vs.CompletionItem[], kind: vs.CompletionItemKind, expectedLabel: string, expectedFilterText?: string, documentation?: string): vs.CompletionItem {
	// Sometimes our mismatch is just the details afterwards, so we'll try to match on labels with/without and then verify
	// afterwards so we can get better errors ("expected `exit(...)` but got `exit`" instead of "can't find `exit(...)` in [big list]").
	const expectedShortLabel = expectedLabel.split("(")[0].trim();
	const completionCandidates = items.filter((item) => {
		const actualLabel = completionLabel(item);
		const actualShortLabel = actualLabel.split("(")[0].trim();
		return expectedShortLabel === actualShortLabel && item.kind === kind;
	});
	if (completionCandidates.length === 0) {
		assert.fail(
			`Couldn't find completion for ${expectedLabel} in\n`
			+ items.map((item) => `        ${item.kind !== undefined ? vs.CompletionItemKind[item.kind] : undefined}/${completionLabel(item)}`).join("\n"),
		);
	}
	if (completionCandidates.length > 1) {
		assert.fail(
			`Found multiple completions for ${expectedLabel} in\n`
			+ completionCandidates.map((item) => `        ${item.kind !== undefined ? vs.CompletionItemKind[item.kind] : undefined}/${completionLabel(item)}`).join("\n"),
		);
	}
	const completion = completionCandidates[0];
	const actualLabel = completionLabel(completion);
	const actualLabelLong = completionLabelWithDetails(completion);

	// Either we should have a single string label that matches expectedLabel, or we should be a non-string label
	// where actualLabelLong starts with label.
	if (typeof completion.label === "string")
		assert.equal(actualLabel.trim(), expectedLabel.trim()); // For labels, trailing whitespace is not important.
	else
		// We use startsWith because the new long labels may have return values that
		// the tests do not (`exit(…) → Never`).
		// TODO(dantup): Once stable is using label details, change these tests to verify the whole new object.
		assert.ok(actualLabelLong.startsWith(expectedLabel), `Expected label to start with "${expectedLabel}" but was "${actualLabelLong}"`);

	const expectedResolvedFilterText = expectedFilterText ?? expectedLabel;
	const actualResolvedFilterText = completion.filterText ?? actualLabel;
	assert.equal(actualResolvedFilterText.trim(), expectedResolvedFilterText.trim());

	if (documentation !== undefined)
		assert.equal((completion.documentation as vs.MarkdownString).value.trim(), documentation);
	return completion;
}

function completionLabel(completion: vs.CompletionItem): string {
	const label = completion.label;
	return typeof label === "string"
		? label
		: label.label;
}

function completionLabelWithDetails(completion: vs.CompletionItem): string {
	const label = completion.label;
	return typeof label === "string"
		? label
		: label.label + (label.detail ?? "");
}

export function ensureSnippet(items: vs.CompletionItem[], label: string, filterText: string, documentation?: string): void {
	ensureCompletion(items, vs.CompletionItemKind.Snippet, label, filterText, documentation);
}

function ensureNoCompletion(items: vs.CompletionItem[], kind: vs.CompletionItemKind | vs.CompletionItemKind[], label: string): void {
	const kinds = Array.isArray(kind) ? kind : [kind];
	const completion = items.find((item) =>
		(completionLabel(item) === label || item.filterText === label)
		&& kinds.includes(item.kind!),
	);
	assert.ok(
		!completion,
		`Found unexpected completion for ${label}`,
	);
}

export function ensureNoSnippet(items: vs.CompletionItem[], label: string): void {
	ensureNoCompletion(items, vs.CompletionItemKind.Snippet, label);
}

export async function ensureTestContent(expected: string, allowNewMismatches = false): Promise<void> {
	return ensureFileContent(currentDoc().uri, expected, allowNewMismatches);
}

export async function ensureFileContent(uri: vs.Uri, expected: string, allowNewMismatches = false): Promise<void> {
	const doc = await vs.workspace.openTextDocument(uri);
	function normalise(text: string) {
		text = text.replace(/\r/g, "").trim();
		if (allowNewMismatches)
			text = text.replace(/ new /g, " ");
		return text;
	}
	// Wait for a short period before checking to reduce changes of flaky tests.
	await waitForResult(
		() => normalise(doc.getText()) === normalise(expected),
		undefined,
		100,
		false,
	);
	assert.equal(normalise(doc.getText()), normalise(expected));
}

function ensureTestSelection(expected: vs.Range): void {
	const editor = currentEditor();
	assert.equal(editor.selection.isEqual(expected), true, `actual: ${rangeString(editor.selection)} (${editor.document.getText(editor.selection)}) vs expected: ${rangeString(expected)} (${editor.document.getText(expected)})`);
}


export async function ensureTestContentWithSelection(expected: string): Promise<void> {
	await ensureTestContent(expected.replace(/\|/g, ""));
	ensureTestSelection(rangeOf(expected));
}

export function checkTreeNodeResults(actual: string, expected: string, description?: string) {
	// To simplify tests, `expected` always has forward slashes, but in reality should
	// match the platform, so in `expected`, replace any forward slashes with path.sep but only
	// if they come before `.dart` (since we don't want to mess with `0/1 Passed`).
	const segments = expected.split(".dart");
	segments[0] = segments[0].replace(/\//g, path.sep);
	expected = segments.join(".dart");
	assert.equal(actual.trim(), expected.trim(), description);
}

export function delay(milliseconds: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

/**
 * Creates a unique temporary folder under `os.tmpdir()/dart-code-tests`.
 *
 * Deletion is deferred automatically by default (for the current test via
 * `defer()`, or until the end of the test run via `deferForTestRun()` when
 * called outside a test such as at module scope or in `before()`). Pass
 * `{ deferDelete: false }` when the caller manages cleanup itself.
 */
export function getRandomTempFolder(options?: { deferDelete?: boolean }): string {
	const base = path.join(os.tmpdir(), "dart-code-tests");
	fs.mkdirSync(base, { recursive: true });
	const tmpPath = fs.mkdtempSync(path.join(base, "temp-"));
	if (options?.deferDelete ?? true) {
		const deferFn = fileSafeCurrentTestName === "unknown" ? deferForTestRun : defer;
		deferFn(`Delete temp folder ${tmpPath}`, () => tryDelete(tmpPath));
	}
	return tmpPath;
}

export function createTempPubPackage(packageName: string, folderName = "temp_package"): string {
	const tempFolder = getRandomTempFolder();
	const packageFolder = path.join(tempFolder, folderName);

	fs.mkdirSync(packageFolder, { recursive: true });
	fs.writeFileSync(path.join(packageFolder, "pubspec.yaml"), `name: ${packageName}\n`);

	return packageFolder;
}

export async function waitForResult(action: () => boolean | Promise<boolean>, message?: string, milliseconds = 6000, throwOnFailure = true): Promise<void> {
	const res = await waitFor(action, undefined, milliseconds);
	if (throwOnFailure && !res)
		throw new Error(`Action didn't return true within ${milliseconds}ms (${message})`);
}


export async function waitForEditorChange(action: () => Thenable<void>): Promise<void> {
	const doc = currentDoc();
	const oldVersion = doc.version;
	await action();
	await waitForResult(() => doc.version !== oldVersion, "Document did not change", 2000);
	await delay(1);
}

export async function waitForNextAnalysis(action: () => void | Thenable<void>): Promise<void> {
	logger.info("Waiting for any in-progress analysis to complete");
	await privateApi.currentAnalysis();
	// Get a new completer for the next analysis.
	const nextAnalysis = privateApi.nextAnalysis();
	logger.info("Running requested action");
	await action();
	logger.info(`Waiting for analysis to complete`);
	await nextAnalysis;
}

export async function getResolvedDebugConfiguration(extraConfiguration?: { program?: string, [key: string]: unknown } | BasicDebugConfiguration): Promise<(vs.DebugConfiguration & DartLaunchArgs & { debuggerType: DebuggerType })> {
	const debugConfig: vs.DebugConfiguration = Object.assign({}, {
		name: `Dart & Flutter (${currentTestName})`,
		request: "launch",
		type: "dart",
	}, extraConfiguration);
	return await privateApi.debugProvider.resolveDebugConfigurationWithSubstitutedVariables!(vs.workspace.workspaceFolders![0], debugConfig) as vs.DebugConfiguration & DartLaunchArgs & { debuggerType: DebuggerType };
}

export async function getLaunchConfiguration(script?: URI | string, extraConfiguration?: Record<string, unknown>): Promise<vs.DebugConfiguration & DartLaunchArgs | undefined | null> {
	if (script && typeof script !== "string")
		script = getProgramString(script);
	const launchConfig = Object.assign({}, {
		program: script,
	}, extraConfiguration);
	return await getResolvedDebugConfiguration(launchConfig);
}

export async function getAttachConfiguration(extraConfiguration?: Record<string, unknown>): Promise<vs.DebugConfiguration & DartLaunchArgs | undefined | null> {
	const attachConfig = Object.assign({}, {
		program: undefined,
		request: "attach",
	}, extraConfiguration);
	return await getResolvedDebugConfiguration(attachConfig);
}

export async function writeBrokenDartCodeIntoFileForTest(file: vs.Uri): Promise<void> {
	const nextAnalysis = privateApi.nextAnalysis();
	fs.writeFileSync(fsPath(file), "this is broken dart code");
	defer("Remove broken Dart file", () => tryDelete(file));
	await nextAnalysis;
	// HACK: Sometimes we see analysis the analysis flag toggle quickly and we get an empty error list
	// so we need to add a small delay here and then wait for any in progress analysis.
	await delay(50);
	await privateApi.currentAnalysis();
}

function deleteFileIfExists(filePath: string) {
	if (fs.existsSync(filePath)) {
		fs.unlinkSync(filePath);
	}
}

export async function captureDebugSessionCustomEvents(startDebug: () => PromiseOr<unknown>, expectMultipleSessions = false): Promise<vs.DebugSessionCustomEvent[]> {
	let totalSessionsStarted = 0;
	const sessions = new Set<vs.DebugSession>();
	let startSub: IAmDisposable | undefined;
	let endSub: IAmDisposable | undefined;
	const events: vs.DebugSessionCustomEvent[] = [];

	const startPromise = new Promise<void>((resolve) => {
		startSub = vs.debug.onDidStartDebugSession((s) => {
			sessions.add(s);
			totalSessionsStarted++;
			resolve();
		});
	});
	const eventSub = vs.debug.onDidReceiveDebugSessionCustomEvent((e) => {
		if (sessions.has(e.session))
			events.push(e);
	});
	const endPromise = new Promise<void>((resolve) => {
		endSub = vs.debug.onDidTerminateDebugSession(async (s) => {
			sessions.delete(s);
			// Allow some time for another session to start in case of multi-session test runs.
			if (expectMultipleSessions)
				await waitFor(() => totalSessionsStarted > 1);
			if (sessions.size === 0)
				resolve();
		});
	});

	try {
		// Propagate synchronous throws and async rejections from startDebug immediately instead of waiting for timeout.
		const startResult = Promise.resolve(startDebug());
		await withTimeout(
			Promise.all([startPromise, endPromise, startResult]),
			"Debug session did not start and terminate",
			120,
		);
	} finally {
		startSub?.dispose();
		endSub?.dispose();
		eventSub.dispose();
	}

	return events;
}

export function prepareHasRunFile(root: string, name: string) {
	const hasRunFile = path.join(root, `scripts/has_run/${name}`);
	deleteFileIfExists(hasRunFile);
	return hasRunFile;
}

export function ensureHasRunRecently(root: string, name: string, allowedModificationSeconds = 60) {
	const hasRunFile = path.isAbsolute(name)
		? name
		: path.join(root, `scripts/has_run/${name}`);
	assert.ok(fs.existsSync(hasRunFile));
	const lastModified = fs.statSync(hasRunFile).mtime;
	const modifiedSecondsAgo = (Date.now() - lastModified.getTime()) / 1000;
	assert.ok(modifiedSecondsAgo < allowedModificationSeconds, `File hasn't been modified for ${modifiedSecondsAgo} seconds`);
}

export function ensureHasRunWithArgsStarting(root: string, name: string, expectedArgs: string) {
	ensureHasRunRecently(root, name);
	const hasRunFile = path.isAbsolute(name)
		? name
		: path.join(root, `scripts/has_run/${name}`);
	assert.ok(fs.existsSync(hasRunFile));
	const contents = fs.readFileSync(hasRunFile).toString()
		// On Windows we get all the quotes from the args, but they're not
		// important for the test so strip them so we can use the same
		// expectation across platforms.
		.replace(/"/g, "").trim();
	if (!contents.startsWith(expectedArgs.trim()))
		throw new Error(`Contents:\n${contents}\nExpected start:\n${expectedArgs}`);
}

/**
 * Restores `uri` to `content` via the VS Code editor and saves if modified, or
 * directly on disk if the buffer is already clean and differs from disk (for
 * example, after an out-of-band write not yet reloaded by VS Code).
 * Uses editor edit+save rather than out-of-band `fs.writeFileSync` + revert,
 * which can cause VS Code save hangs.
 */
export async function restoreFileContent(uri: vs.Uri, content: string): Promise<void> {
	const filePath = fsPath(uri);
	if (!fs.existsSync(filePath))
		return;
	const editor = await openFile(uri);
	const doc = editor.document;
	if (doc.getText() !== content) {
		const all = new vs.Range(doc.positionAt(0), doc.positionAt(doc.getText().length));
		await editor.edit((eb) => eb.replace(all, content));
	}
	if (doc.isDirty)
		await doc.save();
	// Buffer is already clean and matches content; restore out-of-band disk writes directly so both stay in sync.
	else if (await fs.promises.readFile(filePath, "utf8") !== content)
		await fs.promises.writeFile(filePath, content);
}

/**
 * Captures the current content of `uri` (or uses `originalContent` if provided)
 * and restores it via the editor in `deferUntilLast` so saved test edits do not
 * dirty tracked fixtures. No-ops if `uri` is already registered for this test.
 */
export async function deferRestoreFile(uri: vs.Uri, originalContent?: string): Promise<void> {
	const filePath = fsPath(uri);
	if (deferredRestoreFiles.has(filePath))
		return;
	deferredRestoreFiles.add(filePath);
	const content = originalContent ?? (await vs.workspace.openTextDocument(uri)).getText();
	// Use deferUntilLast so config resets and debug session cleanup run before restoring.
	deferUntilLast(`Restore ${path.basename(filePath)}`, () => restoreFileContent(uri, content));
}

export async function saveTrivialChangeToFile(uri: vs.Uri) {
	await deferRestoreFile(uri);
	const editor = await openFile(uri);
	const doc = editor.document;
	await setTestContent(doc.getText() + " // test");
	await doc.save();
}

export async function makeTrivialChangeToFileDirectly(uri: vs.Uri): Promise<void> {
	const filePath = fsPath(uri);
	const originalContents = fs.readFileSync(filePath, "utf8");
	await deferRestoreFile(uri, originalContents);
	await fs.promises.writeFile(filePath, originalContents + " // test");
}

// Watches a promise and reports every 10s while it's unresolved. This is to aid tracking
// down hangs in test runs where multiple promises can be spawned together and generate
// lots of log output, making it hard to keep track of which did not complete.
export function watchPromise<T>(name: string, maybePromise: Promise<T> | T): Promise<T> {
	// For convenience, this method might get wrapped around things that are not
	// promises.
	const promise: Promise<T> = Promise.resolve(maybePromise);
	const activeTestName = currentTestName;
	let didComplete = false;
	// We'll log completion of the promise only if we'd logged that it was still in
	// progress at some point.
	let logCompletion = false;
	void promise.then(() => {
		didComplete = true;
		if (logCompletion)
			logger.info(`Promise ${name} resolved!`, LogCategory.CI);
	});
	promise.catch(() => {
		didComplete = true;
		if (logCompletion)
			logger.warn(`[${activeTestName}] Promise ${name} rejected!`, LogCategory.CI);
	});

	const initialCheck = 3000;
	const subsequentCheck = 10000;
	const maxTime = 60000;
	const checkResult = (timeMS: number) => {
		if (didComplete)
			return;
		logCompletion = true;
		logger.info(`Promise ${name} is still unresolved!`, LogCategory.CI);
		if (timeMS > maxTime) {
			logger.error(`[${activeTestName}] Promise ${name} not resolved after ${maxTime}ms so no longer watching!`, LogCategory.CI);
			return;
		}
		setTimeout(() => checkResult(timeMS + subsequentCheck), subsequentCheck).unref();
	};
	setTimeout(() => checkResult(initialCheck), initialCheck).unref(); // First log is after 3s, rest are 10s.

	return promise;
}

async function setGlobalConfig(section: string, key: string, value: unknown, deferFn: (description: string, callback: () => PromiseOr<unknown>) => void): Promise<void> {
	const conf = vs.workspace.getConfiguration(section);
	const values = conf.inspect(key);
	const oldValue = values?.globalValue;
	await conf.update(key, value, vs.ConfigurationTarget.Global);
	deferFn("Restore test config", () => conf.update(key, oldValue, vs.ConfigurationTarget.Global));
}

export async function setConfigForTest(section: string, key: string, value: unknown): Promise<void> {
	await setGlobalConfig(section, key, value, defer);
}

async function setConfigForTestRun(section: string, key: string, value: unknown): Promise<void> {
	await setGlobalConfig(section, key, value, deferForTestRun);
}

export async function addLaunchConfigsForTest(workspaceUri: vs.Uri, configs: unknown[]) {
	const launchConfig = vs.workspace.getConfiguration("launch", workspaceUri);
	const originalConfigs = launchConfig.get<unknown[]>("configurations") ?? [];
	logger.info(`Adding ${configs?.length} launch configs to the ${originalConfigs?.length} that already existed!`);
	const newConfigs = originalConfigs.slice().concat(configs);
	await launchConfig.update("configurations", newConfigs);
	defer("Restore launch configs", async () => {
		logger.info(`Resetting back to ${originalConfigs?.length} original launch configs`);
		await launchConfig.update("configurations", originalConfigs.length ? originalConfigs : undefined);
		logger.info(`Done resetting back to ${originalConfigs?.length} original launch configs!`);
		await resolvedPromise;
	});
}

export async function clearAllContext(context: Context): Promise<void> {
	await context.clear();
}

export function ensurePackageTreeNode(items: vs.TreeItem[] | undefined | null, nodeContext: string, label: string, description?: string): vs.TreeItem {
	if (!items)
		throw new Error("No tree nodes found to check");

	const foundItem = items.find((item) =>
		item.contextValue?.includes(nodeContext)
		&& renderedItemLabel(item) === label,
	);
	if (!foundItem)
		throw new Error(`Did not find item matching ${label} in:\n${items.map((item) => `    ${renderedItemLabel(item)} (${typeof item.label === "string" ? item.label : item.label?.label ?? "<unnamed>"}, ${item.contextValue})`).join("\n")}`);

	if (description !== undefined)
		assert.equal(foundItem.description, description);

	return foundItem;
}

export function renderedItemLabel(item: vs.TreeItem): string {
	return treeLabel(item) ?? path.basename(fsPath(item.resourceUri!));
}

/// Gets the source line for a TestItem.
///
/// If the item has no source, will return the line of its earliest child (recursively).
function getSourceLine(item: vs.TestItem): number {
	// If we have our own line, always use that.
	const line = item.range?.start.line;
	if (line !== undefined)
		return line;

	// Otherwise, collect all child lines.
	const lines: number[] = [];
	item.children.forEach((child) => lines.push(getSourceLine(child)));

	// Return the lowest child line, or something really high to put us at the end (this
	// shouldn't really happen, but the API allows for it).
	return Math.min(99999999, ...lines);
}

export function isTestDoneSuccessNotification(e: vs.DebugSessionCustomEvent) {
	if (e.event !== "dart.testNotification")
		return false;
	const notification = e.body as TestDoneNotification;
	return notification.type === "testDone" && notification.result === "success" && !notification.skipped && !notification.hidden;
}

export function findSuiteNode(suitePath: string): vs.TestItem {
	const suiteID = `SUITE:${suitePath}`;
	const projectPath = locateBestProjectRoot(suitePath);
	const projectID = projectPath ? `PROJECT:${projectPath}` : undefined;
	const workspaceFolder = projectPath ? vs.workspace.getWorkspaceFolder(vs.Uri.file(projectPath)) : undefined;
	const workspaceFolderPath = workspaceFolder ? fsPath(workspaceFolder.uri) : undefined;
	const workspaceFolderID = workspaceFolderPath ? `WF:${workspaceFolderPath}` : undefined;

	const controller = privateApi.testController!;
	const node = controller.controller.items.get(suiteID)
		?? (projectID ? controller.controller.items.get(projectID)?.children.get(suiteID) : undefined)
		?? (workspaceFolderID && projectID ? controller.controller.items.get(workspaceFolderID)?.children.get(projectID)?.children.get(suiteID) : undefined);

	if (!node)
		throw new Error(`Could not find suite node for ${suitePath}:\n  ${workspaceFolderID}\n    ${projectID}\n      ${suiteID}`);

	return node;
}

export function findProjectNode(projectPath: string): vs.TestItem {
	const projectID = `PROJECT:${projectPath}`;
	const workspaceFolder = vs.workspace.getWorkspaceFolder(vs.Uri.file(projectPath));
	const workspaceFolderPath = workspaceFolder ? fsPath(workspaceFolder.uri) : undefined;
	const workspaceFolderID = workspaceFolderPath ? `WF:${workspaceFolderPath}` : undefined;

	const controller = privateApi.testController!;
	const node = controller.controller.items.get(projectID)
		?? (workspaceFolderID ? controller.controller.items.get(workspaceFolderID)?.children.get(projectID) : undefined);

	if (!node)
		throw new Error(`Could not find project node for ${projectPath}:\n  ${workspaceFolderID}\n    ${projectID}`);

	return node;
}

export function makeTestTextTree({ items, uriFilter, buffer = [], indent = 0, onlyFailures, onlyActive, sortByLabel }: { items?: vs.TestItemCollection, uriFilter?: vs.Uri, buffer?: string[]; indent?: number, onlyFailures?: boolean, onlyActive?: boolean, sortByLabel?: boolean } = {}): string[] {
	const controller = privateApi.testController!;
	const collection = items ?? controller.controller.items;

	const testItems: vs.TestItem[] = [];
	collection.forEach((item) => testItems.push(item));

	// Sort the items by their locations by default so we get stable results. Otherwise the order that items
	// are created would be used, which is usually source-order, but could be different if the user
	// selectively runs tests starting at the end of the file.
	// Allow overriding to sort by name for tests that are modifying files and running subsets of tests
	// and don't care about source order.
	sortBy(testItems, sortByLabel ? (item) => item.label : getSourceLine);

	for (const item of testItems) {
		const lastResult = controller.getLatestData(item);

		// Only include statuses on WF/Project nodes if we aren't filtering, otherwise
		// the status may look wrong (because it might be skewed by filtered out nodes).
		const isWorkspaceFolderOrProject = item.id.startsWith("WF:") || item.id.startsWith("PROJECT:");
		const includeStatus = !isWorkspaceFolderOrProject || !uriFilter;

		let nodeString = item.label;
		if (item.description)
			nodeString += ` [${item.description}]`;

		let includeNode = true;
		if (lastResult) {
			const status = "status" in lastResult ? lastResult?.status as TestStatus : undefined;
			if (includeStatus) {
				if (status)
					nodeString += ` ${TestStatus[status]}`;
				else if (lastResult.children.some((c) => !c.hidden))
					nodeString += ` ${TestStatus[lastResult.getHighestChildStatus(true)]}`;
			}

			// If this node has a different file to the parent, include that in the output.
			// Don't include it if it's already in the label though.
			if (lastResult.path && lastResult.parent?.path && lastResult.path !== lastResult.parent?.path && !item.label.endsWith(path.basename(lastResult.path)))
				nodeString += ` (${path.basename(lastResult.path)})`;

			const isStale = lastResult.isStale;
			const isFailure = status === TestStatus.Failed;
			if ((isStale && onlyActive) || (!isFailure && onlyFailures))
				includeNode = false;
		} else if (!isWorkspaceFolderOrProject) {
			nodeString += " (not found in model)";
		}

		// Stop filtering children at the point that we match the filter (eg. we match the suite, include all children).
		const nodeMatches = uriFilter && item.uri?.toString() === uriFilter.toString();
		const filterChildren = !nodeMatches;

		const childBuffer: string[] = [];
		makeTestTextTree({ items: item.children, uriFilter: filterChildren ? uriFilter : undefined, buffer: childBuffer, indent: indent + 1, onlyFailures, onlyActive, sortByLabel });

		// Only include this node if:
		// - there are children
		// - it matches our URI filter
		if (includeNode && (childBuffer.length || !uriFilter || nodeMatches)) {
			buffer.push(`${" ".repeat(indent * 4)}${nodeString}`);
			buffer.push(...childBuffer);
		}
	}

	return buffer;
}

export async function makeTextTreeUsingCustomTree(parent: vs.TreeItem | vs.Uri | undefined, provider: vs.TreeDataProvider<vs.TreeItem>, { buffer = [], indent = 0 }: { buffer?: string[]; indent?: number } = {}): Promise<string[]> {
	const parentNode = parent instanceof vs.Uri ? undefined : parent;
	const parentResourceUri = parent instanceof vs.Uri ? parent : undefined;

	const items = await provider.getChildren(parentNode) ?? [];

	for (const item of items) {
		const treeItem = await provider.getTreeItem(item);
		// Filter to only the suite we were given (though includes all children).
		if (parentResourceUri && fsPath(treeItem.resourceUri!) !== fsPath(parentResourceUri))
			continue;

		const label = treeItem.label;
		const labelString = typeof label === "string" ? label : label?.label ?? "<unnamed>";
		const description = treeItem.description ? ` [${treeItem.description}]` : "";
		const iconUri = treeItem.iconPath ? treeItem.iconPath instanceof vs.Uri
			? treeItem.iconPath
			: typeof treeItem.iconPath === "object" && "dark" in treeItem.iconPath
				? treeItem.iconPath.dark
				: undefined
			: undefined;
		const iconFile = iconUri instanceof vs.Uri ? path.basename(fsPath(iconUri)).replace("-dark", "") : undefined;
		const iconSuffix = iconFile ? ` (${iconFile})` : "";
		buffer.push(`${" ".repeat(indent * 4)}${labelString}${description}${iconSuffix}`);
		await makeTextTreeUsingCustomTree(item, provider, { buffer, indent: indent + 1 });
	}
	return buffer;
}

export function createTempTestFile(absolutePath: string, content?: string) {
	createFolderForFile(absolutePath);
	fs.writeFileSync(absolutePath, content ?? "");
	defer("delete temp file", () => tryDelete(absolutePath));
}

export function validateExpectedEnv(e: Record<string, string | number | null>) {
	assert.equal(e.DASH__IDE_NAME, vs.env.appName);
	assert.equal(e.DASH__IDE_VERSION, vs.version);
	assert.equal(e.DASH__PLUGIN_NAME, "Dart-Code");
	assert.equal(e.DASH__PLUGIN_VERSION, extensionVersion);
	assert.equal(e.DASH__IDE_ENVIRONMENT, "desktop");
	assert.equal(e.DASH__TOOL, "vscode-plugins");
	assert.equal(e.DASH__SUPPRESS_ANALYTICS, "true"); // This is always set in test runs.

	// Sanity check some values that are variable.
	assert.match(String(e.DASH__IDE_NAME), /Visual Studio Code|Antigravity/);
	// Don't anchor to the end, allow suffixes for pre-releases.
	assert.match(String(e.DASH__IDE_VERSION), /^\d+\.\d+\.\d/);
	assert.match(String(e.DASH__PLUGIN_VERSION), /^3\.\d+\.\d/);
}

/**
 * Rewrite paths for Windows because we convert to/from URIs and VS Code's URI class always assumes the current platform.
 */
export function fixPath(p: string) {
	return isWin ? `Z:${p.replaceAll("/", "\\")}` : p;
}

/**
 * Captures messages logged through `privateApi.logger` for the duration of the current test
 * and automatically disposes the listener during test teardown.
 */
export function captureLogMessages(): string[] {
	const logMessages: string[] = [];
	const logListener = privateApi.logger.onLog((msg: LogMessage) => logMessages.push(msg.message));
	defer("Dispose log listener", () => logListener.dispose());
	return logMessages;
}

/**
 * Captures `unhandledRejection` reasons for the duration of the current test
 * and automatically removes the listener during test teardown.
 */
export function captureUnhandledRejections(): unknown[] {
	const unhandledRejections: unknown[] = [];
	const handler = (reason: unknown) => unhandledRejections.push(reason);
	process.on("unhandledRejection", handler);
	defer("Remove unhandledRejection listener", () => process.off("unhandledRejection", handler));
	return unhandledRejections;
}

/**
 * Minimal in-memory `vscode.QuickPick` implementation for unit tests that drive
 * value changes, button triggers, and accept/hide events deterministically.
 */
export class FakeQuickPick<T extends vs.QuickPickItem> implements vs.QuickPick<T> {
	public title: string | undefined;
	public step: number | undefined;
	public totalSteps: number | undefined;
	public enabled = true;
	public busy = false;
	public ignoreFocusOut = false;
	public value = "";
	public placeholder: string | undefined;
	public buttons: readonly vs.QuickInputButton[] = [];
	private _items: readonly T[] = [];
	public itemsAssignCount = 0;

	public get items(): readonly T[] {
		return this._items;
	}

	public set items(value: readonly T[]) {
		this._items = value;
		this.itemsAssignCount++;
	}

	public canSelectMany = false;
	public matchOnDescription = false;
	public matchOnDetail = false;
	public keepScrollPosition?: boolean;
	public activeItems: readonly T[] = [];
	public selectedItems: readonly T[] = [];

	public shown = false;
	public disposed = false;

	private readonly onDidChangeValueEmitter = new vs.EventEmitter<string>();
	private readonly onDidAcceptEmitter = new vs.EventEmitter<void>();
	private readonly onDidTriggerButtonEmitter = new vs.EventEmitter<vs.QuickInputButton>();
	private readonly onDidTriggerItemButtonEmitter = new vs.EventEmitter<vs.QuickPickItemButtonEvent<T>>();
	private readonly onDidChangeActiveEmitter = new vs.EventEmitter<readonly T[]>();
	private readonly onDidChangeSelectionEmitter = new vs.EventEmitter<readonly T[]>();
	private readonly onDidHideEmitter = new vs.EventEmitter<void>();

	public readonly onDidChangeValue = this.onDidChangeValueEmitter.event;
	public readonly onDidAccept = this.onDidAcceptEmitter.event;
	public readonly onDidTriggerButton = this.onDidTriggerButtonEmitter.event;
	public readonly onDidTriggerItemButton = this.onDidTriggerItemButtonEmitter.event;
	public readonly onDidChangeActive = this.onDidChangeActiveEmitter.event;
	public readonly onDidChangeSelection = this.onDidChangeSelectionEmitter.event;
	public readonly onDidHide = this.onDidHideEmitter.event;

	public show(): void {
		this.shown = true;
	}

	public hide(): void {
		this.shown = false;
		if (!this.disposed)
			this.onDidHideEmitter.fire();
	}

	public dispose(): void {
		this.disposed = true;
		this.onDidChangeValueEmitter.dispose();
		this.onDidAcceptEmitter.dispose();
		this.onDidTriggerButtonEmitter.dispose();
		this.onDidTriggerItemButtonEmitter.dispose();
		this.onDidChangeActiveEmitter.dispose();
		this.onDidChangeSelectionEmitter.dispose();
		this.onDidHideEmitter.dispose();
	}

	public setValue(value: string): void {
		this.value = value;
		this.onDidChangeValueEmitter.fire(value);
	}

	public fireAccept(): void {
		this.onDidAcceptEmitter.fire();
	}

	public fireTriggerButton(button: vs.QuickInputButton): void {
		this.onDidTriggerButtonEmitter.fire(button);
	}
}
