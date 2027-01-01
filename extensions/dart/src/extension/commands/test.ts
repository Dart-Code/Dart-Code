import * as fs from "fs";
import * as path from "path";
import * as vs from "vscode";
import { URI } from "vscode-uri";
import { DartTestCapabilities } from "../../../../../src/shared/capabilities/dart_test";
import { noAction } from "../../../../../src/shared/constants";
import { IAmDisposable, Logger } from "../../../../../src/shared/interfaces";
import { RunnableTreeNode, SuiteData, SuiteNode, TestNode, TreeNode } from "../../../../../src/shared/test/test_model";
import { getPackageTestCapabilitiesForDartProject } from "../../../../../src/shared/test/version";
import { disposeAll, escapeDartString, generateTestNameFromFileName, uniq } from "../../../../../src/shared/utils";
import { sortBy } from "../../../../../src/shared/utils/array";
import { fsPath, getPackageName, isWithinPath, mkDirRecursive, uriComparisonString } from "../../../../../src/shared/utils/fs";
import { TestOutlineInfo } from "../../../../../src/shared/utils/outline";
import { TestSelection, createTestFileAction, defaultTestFileContents, getLaunchConfig, getTestSelectionForNodes, getTestSelectionForOutline } from "../../../../../src/shared/utils/test";
import { resolveTestOrImplementationFiles } from "../../../../../src/shared/utils/test_file_mappings";
import { getLaunchConfigDefaultTemplate } from "../../../../../src/shared/vscode/debugger";
import { getActiveRealFileEditor, isDartDocument } from "../../../../../src/shared/vscode/editors";
import { locateBestProjectRoot } from "../../../../../src/shared/vscode/project";
import { createCombinedCancellationTokenSource, getAllProjectFolders, isInsideFolderNamed } from "../../../../../src/shared/vscode/utils";
import { WorkspaceContext } from "../../../../../src/shared/workspace";
import { config } from "../config";
import { VsCodeTestController } from "../test/vs_test_controller";
import { ensureDebugLaunchUniqueId, getExcludedFolders, isInsideFlutterProject, isPathInsideFlutterProject, isTestFile } from "../utils";

const CAN_JUMP_BETWEEN_TEST_IMPLEMENTATION = "dart-code:canGoToTestOrImplementationFile";
// HACK: Used for testing since we can't read contexts?
export let isInTestFileThatHasImplementation = false;
export let isInImplementationFileThatCanHaveTest = false;


export class TestCommands implements IAmDisposable {
	private disposables: IAmDisposable[] = [];

	constructor(protected readonly logger: Logger, protected readonly wsContext: WorkspaceContext, private readonly vsCodeTestController: VsCodeTestController | undefined) {
		this.disposables.push(
			vs.commands.registerCommand("_dart.startDebuggingTestFromOutline", (test: TestOutlineInfo, launchTemplate: Record<string, unknown> | undefined) => this.startTestFromOutline(false, test, launchTemplate)),
			vs.commands.registerCommand("_dart.startWithoutDebuggingTestFromOutline", (test: TestOutlineInfo, launchTemplate: Record<string, unknown> | undefined) => this.startTestFromOutline(true, test, launchTemplate)),
			vs.commands.registerCommand("_dart.startDebuggingTestsFromVsTestController", (suiteData: SuiteData, treeNodes: RunnableTreeNode[], suppressPrompts: boolean, includeCoverage: boolean, testRun: vs.TestRun | undefined, token?: vs.CancellationToken, runSkippedTests?: boolean) => this.runTestsForNode(suiteData, treeNodes, true, suppressPrompts, runSkippedTests ?? (treeNodes.length === 1 && treeNodes[0] instanceof TestNode), includeCoverage, token, testRun)),
			vs.commands.registerCommand("_dart.startWithoutDebuggingTestsFromVsTestController", (suiteData: SuiteData, treeNodes: RunnableTreeNode[], suppressPrompts: boolean, includeCoverage: boolean, testRun: vs.TestRun | undefined, token?: vs.CancellationToken, runSkippedTests?: boolean) => this.runTestsForNode(suiteData, treeNodes, false, suppressPrompts, runSkippedTests ?? (treeNodes.length === 1 && treeNodes[0] instanceof TestNode), includeCoverage, token, testRun)),
			vs.commands.registerCommand("_dart.runAllTestsWithoutDebugging", (suitesToRun: SuiteNode[] | undefined, nodesToExclude: RunnableTreeNode[] | undefined, includeCoverage: boolean, testRun: vs.TestRun | undefined, isRunningAll: boolean, token?: vs.CancellationToken, suppressPrompts?: boolean) => this.runAllTestsWithoutDebugging(suitesToRun, nodesToExclude, includeCoverage, testRun, isRunningAll, token, suppressPrompts)),
			vs.commands.registerCommand("dart.goToTests", (resource: vs.Uri | undefined) => this.goToTestOrImplementationFile(resource), this),
			vs.commands.registerCommand("dart.goToTestOrImplementationFile", () => this.goToTestOrImplementationFile(), this),
			vs.commands.registerCommand("dart.findTestOrImplementationFile", () => this.findTestOrImplementationFile(), this),
			vs.window.onDidChangeActiveTextEditor((e) => this.updateEditorContexts(e)),
			// Refresh navigation context keys immediately when test file mapping settings are edited.
			vs.workspace.onDidChangeConfiguration((e) => {
				if (e.affectsConfiguration("dart.testFileMappings"))
					this.updateEditorContexts(vs.window.activeTextEditor);
			}),
		);

		// Run for current open editor.
		this.updateEditorContexts(vs.window.activeTextEditor);
	}

	/**
	 * Runs whole suites in batches grouped by project and test type (integration vs. non-integration).
	 *
	 * Returns `true` if the run was cancelled (via either `token` or the batch progress notification),
	 * and `false` otherwise.
	 */
	private async runAllTestsWithoutDebugging(suites: SuiteNode[] | undefined, exclusions: RunnableTreeNode[] | undefined, includeCoverage: boolean, testRun: vs.TestRun | undefined, isRunningAll: boolean, token?: vs.CancellationToken, suppressPrompts?: boolean): Promise<boolean> {
		if (token?.isCancellationRequested)
			return true;

		// To run multiple folders/suites, we can pass the first as `program` and the rest as `args` which
		// will be appended immediately after `program`. However, this only works for things in the same project
		// as the first one that runs will be used for resolving package: URIs etc. We also can't mix and match
		// integration tests with non-integration tests.
		// So, fetch all project folders, then if we have suites in them, group them by that folders (and whether
		// they're integration/non-integration), and otherwise use their 'test'/'integration_test' folders.

		const excludedSuitePaths = new Set(
			exclusions
				?.filter((node): node is SuiteNode => node instanceof SuiteNode)
				.map((node) => node.path),
		);
		const includedSuites = suites?.filter((suite) => !excludedSuitePaths.has(suite.path));

		const projectFolders = await getAllProjectFolders(this.logger, getExcludedFolders, { requirePubspec: true, searchDepth: config.projectSearchDepth });
		// Sort folders by length descending so that for any given suite, we know the first one that contains
		// it is the closest parent, so we can avoid running the same test multiple times if it's in a nested
		// project.
		sortBy(projectFolders, (f) => -1 * f.length);

		function closestProjectFolder(suitePath: string) {
			return projectFolders.find((f) => isWithinPath(suitePath, f));
		}

		// `test_driver/` suites require a separately running instrumented app and cannot be
		// batched with unit tests (and `isTestFolder` does not treat `test_driver` as a test
		// folder). Exclude them from bulk runs unless the caller explicitly targeted only
		// `test_driver/` suites.
		const includeTestDriver = !isRunningAll
			&& !!suites?.length
			&& suites.every((suite) => isInsideFolderNamed(suite.path, "test_driver"));

		const projectsWithTests: Array<{ projectFolder: string, name: string, integrationTests: boolean, relativeTestPaths: string[] }> = [];
		function addTestItemsForProject(projectFolder: string, integrationTests: boolean) {
			if (!includedSuites)
				return;

			let testPaths = includedSuites
				.map((suite) => suite.path)
				.filter((suitePath) => isWithinPath(suitePath, projectFolder))
				.filter((suitePath) => isInsideFolderNamed(suitePath, "integration_test") === integrationTests)
				.filter((suitePath) => includeTestDriver || !isInsideFolderNamed(suitePath, "test_driver"))
				.filter((suitePath) => closestProjectFolder(suitePath) === projectFolder);

			// If we might be running all, compute if there are any exclusions in this project. If not, we
			// can drop passing all the test names to "dart test" and just run the whole top level folder.
			const hasExclusions = isRunningAll && exclusions?.length && !!exclusions
				.map((node) => node.suiteData.path)
				.filter((suitePath) => isWithinPath(suitePath, projectFolder))
				.filter((suitePath) => isInsideFolderNamed(suitePath, "integration_test") === integrationTests)
				.filter((suitePath) => includeTestDriver || !isInsideFolderNamed(suitePath, "test_driver"))
				.find((suitePath) => closestProjectFolder(suitePath) === projectFolder);

			if (testPaths.length) {
				const projectName = path.basename(projectFolder);
				const testType = integrationTests ? "Integration Tests" : "Tests";
				const name = `${projectName} ${testType}`;

				// Use relative paths.
				testPaths = testPaths.map((suitePath) => path.relative(projectFolder, suitePath));

				// To avoid making a huge list of suite names that may trigger
				// "The command line is too long" on Windows, if we know we're running them
				// _all_ we can simplify the list of test names to just the top-level folders
				// that contain each.
				if (isRunningAll && !hasExclusions)
					testPaths = uniq(testPaths.map((suitePath) => suitePath.split(path.sep)[0]));

				testPaths.sort();
				projectsWithTests.push({ projectFolder, name, integrationTests, relativeTestPaths: testPaths });
			}
		}

		for (const projectFolder of projectFolders) {
			addTestItemsForProject(projectFolder, false);
			addTestItemsForProject(projectFolder, true);
		}

		if (projectsWithTests.length === 0) {
			if (!suites?.length || includedSuites?.length)
				void vs.window.showErrorMessage("Unable to find any test folders");
			return !!token?.isCancellationRequested;
		}

		const runProjectTests = (projectWithTests: { projectFolder: string, name: string, relativeTestPaths: string[] }, sessionToken: vs.CancellationToken | undefined = token) => {
			const extraRelativeTestPaths = projectWithTests.relativeTestPaths.slice(1);
			return this.runTests({
				debug: false,
				includeCoverage,
				isFlutter: undefined, // unknown, runTests will compute
				launchTemplate: {
					// Pass extra test paths via an internal-only property alongside `args` so
					// DebugConfigProvider can flag their suite starts without parsing CLI flags
					// out of `args`.
					additionalTestPaths: extraRelativeTestPaths.length
						? extraRelativeTestPaths.map((relativePath) => path.join(projectWithTests.projectFolder, relativePath))
						: undefined,
					args: extraRelativeTestPaths,
					cwd: projectWithTests.projectFolder,
					name: projectWithTests.name,
				},
				programPath: path.join(projectWithTests.projectFolder, projectWithTests.relativeTestPaths[0]),
				shouldRunSkippedTests: false,
				suppressPrompts: suppressPrompts ?? (includedSuites?.length !== 1),
				testRun,
				testSelection: undefined,
				token: sessionToken,
				useLaunchJsonTestTemplate: true,
			});
		};

		const totalItems = projectsWithTests.length;
		if (totalItems === 1) {
			await runProjectTests(projectsWithTests[0]);
			return !!token?.isCancellationRequested;
		}

		const nonIntegrationTestProjects = projectsWithTests.filter((p) => !p.integrationTests);
		const integrationTestProjects = projectsWithTests.filter((p) => p.integrationTests);
		let wasCancelled = false;

		await vs.window.withProgress({
			cancellable: true,
			location: vs.ProgressLocation.Notification,
			title: "Running",
		}, async (progress, progressToken) => {
			const combinedTokenSource = createCombinedCancellationTokenSource(token, progressToken);

			try {
				const combinedToken = combinedTokenSource.token;
				const activeProjects = new Set<{ projectFolder: string, name: string, relativeTestPaths: string[] }>();
				let completedItems = 0;

				const updateProgress = (increment?: boolean, fallbackName?: string) => {
					const activeNames = [...activeProjects].map((p) => p.name);
					const firstActive = activeNames[0] ?? fallbackName;
					if (!firstActive)
						return;

					const otherActiveCount = Math.max(0, activeNames.length - 1);
					const statusText = otherActiveCount > 0
						? `${firstActive} (+ ${otherActiveCount} others)`
						: firstActive;
					const currentItem = activeNames.length > 0 ? completedItems + 1 : completedItems;
					progress.report({
						increment: increment ? 100 / totalItems : undefined,
						message: `${statusText}... (${currentItem}/${totalItems})`,
					});
				};

				const runWithProgress = async (projectWithTests: { projectFolder: string, name: string, relativeTestPaths: string[] }) => {
					if (combinedToken.isCancellationRequested)
						return;

					activeProjects.add(projectWithTests);
					updateProgress();
					await runProjectTests(projectWithTests, combinedToken);
					activeProjects.delete(projectWithTests);
					completedItems++;
					updateProgress(true, projectWithTests.name);
				};

				// Non-integration tests can run concurrently across projects, but integration tests must
				// be serialized so they don't fight over the same target device.
				await Promise.all(nonIntegrationTestProjects.map((projectWithTests) => runWithProgress(projectWithTests)));
				for (const projectWithTests of integrationTestProjects)
					await runWithProgress(projectWithTests);
			} finally {
				wasCancelled = combinedTokenSource.token.isCancellationRequested;
				combinedTokenSource.dispose();
			}
		});

		return wasCancelled;
	}

	private async runTestsForNode(suiteData: SuiteData, nodes: TreeNode[], debug: boolean, suppressPrompts: boolean, runSkippedTests: boolean, includeCoverage: boolean, token?: vs.CancellationToken, testRun?: vs.TestRun) {
		const testSelection = getTestSelectionForNodes(nodes);
		const programPath = fsPath(URI.file(suiteData.path));
		const isFlutter = isInsideFlutterProject(vs.Uri.file(suiteData.path));

		return this.runTests({
			debug,
			includeCoverage,
			isFlutter,
			launchTemplate: undefined,
			programPath,
			shouldRunSkippedTests: runSkippedTests,
			suppressPrompts,
			testRun,
			testSelection,
			token,
			useLaunchJsonTestTemplate: true,
		});
	}

	private async runTests({ includeCoverage, programPath, debug, testSelection, shouldRunSkippedTests, suppressPrompts, launchTemplate, testRun, token, useLaunchJsonTestTemplate, isFlutter }: TestLaunchInfo): Promise<boolean> {
		if (token?.isCancellationRequested)
			return false;
		const programUri = vs.Uri.file(programPath);
		const programUriComparisonString = uriComparisonString(programUri);
		const programDoc = vs.workspace.textDocuments.find((doc) => uriComparisonString(doc.uri) === programUriComparisonString);
		const docIsDirty = programDoc?.isDirty ?? false;

		if (useLaunchJsonTestTemplate) {
			// Get the default Run/Debug template for running/debugging tests and use that as a base.
			const template = getLaunchConfigDefaultTemplate(programUri, debug);
			if (template)
				launchTemplate = Object.assign({}, template, launchTemplate);
		}

		isFlutter = isFlutter ?? isPathInsideFlutterProject(programPath);

		// Get all workspace packages for coverage
		let workspacePackageNames: string[] | undefined;
		if (includeCoverage) {
			const workspacePackagePaths = await getAllProjectFolders(this.logger, getExcludedFolders, { requirePubspec: true, searchDepth: config.projectSearchDepth });
			workspacePackageNames = workspacePackagePaths.map((packagePath) => getPackageName(packagePath));
		}

		// Compute package:test capabilities for Dart (non-Flutter) projects. Flutter test
		// capabilities are pinned by the SDK.
		let dartTestCapabilities: DartTestCapabilities | undefined;
		if (!isFlutter) {
			const projectFolderPath = locateBestProjectRoot(programPath);
			if (projectFolderPath)
				dartTestCapabilities = getPackageTestCapabilitiesForDartProject(this.logger, this.wsContext, projectFolderPath);
		}

		let preferredTestMode = config.testInvocationMode;
		if (preferredTestMode === "auto") {
			// Default to line if the test is complex, but only if the file is not dirty, because
			// if we try to save, we might trigger the formatter which will then change the line
			// number where the test is. Tests outside top-level main() also need line mode
			// because their statically discovered names may not match the runtime names.
			if (!docIsDirty && testSelection?.length && testSelection.find((ts) => ts.name.includes("$") || ts.isOutlineNodeNotFromMainFunction))
				preferredTestMode = "line";
			else
				preferredTestMode = "name";
		}

		let doRunTestsByLine = false;
		// Determine whether we can and should run tests by line number.
		if (testSelection?.length && preferredTestMode === "line") {
			if (isFlutter) {
				doRunTestsByLine = true;
			} else if (dartTestCapabilities?.supportsRunTestsByLine) {
				doRunTestsByLine = true;
			}
		}

		if (token?.isCancellationRequested)
			return false;

		const subs: IAmDisposable[] = [];
		try {
			const launchConfiguration = {
				...getLaunchConfig(
					!debug,
					!!includeCoverage,
					!!isFlutter,
					programPath,
					testSelection,
					doRunTestsByLine,
					shouldRunSkippedTests,
					launchTemplate,
					dartTestCapabilities,
					workspacePackageNames,
				),
				...(suppressPrompts ? { suppressPromptsForBatch: true } : undefined),
				name: (launchTemplate?.name as string | undefined) ?? `${path.basename(programPath)} tests`,
			};

			// Ensure we have a unique ID for this session so we can track when it completes.
			const dartCodeDebugSessionID = ensureDebugLaunchUniqueId(launchConfiguration);

			// If we were given a test to use by VS Code, use it. Otherwise we'll lazily create one at the
			// other end.
			if (testRun)
				this.vsCodeTestController?.registerTestRun(dartCodeDebugSessionID, testRun, { wasStartedByTestRunner: true });

			if (token) {
				subs.push(vs.debug.onDidStartDebugSession((e) => {
					if (e.configuration.dartCodeDebugSessionID === dartCodeDebugSessionID) {
						if (token.isCancellationRequested)
							void e.customRequest("disconnect");
						else
							subs.push(token.onCancellationRequested(() => e.customRequest("disconnect")));
					}
				}));
			}
			const terminatedPromise = new Promise<void>((resolve) => {
				subs.push(vs.debug.onDidTerminateDebugSession((e) => {
					if (e.configuration.dartCodeDebugSessionID === dartCodeDebugSessionID)
						resolve();
				}));
			});
			const didStart = await vs.debug.startDebugging(
				vs.workspace.getWorkspaceFolder(programUri),
				launchConfiguration
			);
			if (!didStart) {
				// Failures to start will trigger their own messages (from debug_config_provider) so we
				// should not reject() here, as VS Code will show an additional (less helpful) error
				// message.
				return false;
			}
			await terminatedPromise;
			return true;
		} finally {
			disposeAll(subs);
		}
	}

	private startTestFromOutline(noDebug: boolean, test: TestOutlineInfo, launchTemplate: Record<string, unknown> | undefined) {
		const isFlutter = isInsideFlutterProject(vs.Uri.file(test.file));

		return this.runTests({
			debug: !noDebug,
			includeCoverage: false,
			isFlutter,
			launchTemplate,
			programPath: test.file,
			shouldRunSkippedTests: true,
			suppressPrompts: false,
			testRun: undefined,
			testSelection: [getTestSelectionForOutline(test)],
			token: undefined,
		});
	}

	private async goToTestOrImplementationFile(resource?: vs.Uri): Promise<void> {
		return this.locateTestOrImplementationFile(resource);
	}

	private async findTestOrImplementationFile(): Promise<void> {
		return this.locateTestOrImplementationFile(undefined, { showFindDialogIfNoMatches: true });
	}

	/**
	 * Navigates between a Dart implementation file and its corresponding test file, prompting to create
	 * a test file or opening Quick Open search when no existing match is found.
	 */
	private async locateTestOrImplementationFile(resource?: vs.Uri, { showFindDialogIfNoMatches }: { showFindDialogIfNoMatches?: boolean } = {}): Promise<void> {
		const doc = resource
			? await vs.workspace.openTextDocument(resource)
			: getActiveRealFileEditor()?.document;
		if (!doc || !isDartDocument(doc))
			return;

		const filePath = fsPath(doc.uri);
		const { isTest, candidateFiles, searchFileName } = this.resolveTestOrImplementationCandidates(doc.uri, filePath);

		const existingFile = candidateFiles.find(fs.existsSync);
		if (existingFile) {
			const document = await vs.workspace.openTextDocument(existingFile);
			await vs.window.showTextDocument(document);
			return;
		}

		const targetFile = candidateFiles[0];
		if (showFindDialogIfNoMatches)
			return this.showSearchResults(filePath, isTest, targetFile ? path.basename(targetFile) : searchFileName);

		// We can offer to create missing test files, but not implementation files.
		if (!targetFile || isTest)
			return;

		const relativePath = vs.workspace.asRelativePath(targetFile, false);
		const yesAction = createTestFileAction(relativePath);
		const response = await vs.window.showInformationMessage(
			`Would you like to create a test file at ${relativePath}?`,
			yesAction,
			noAction,
		);
		if (response !== yesAction)
			return;

		mkDirRecursive(path.dirname(targetFile));
		const testFileInfo = defaultTestFileContents(this.wsContext.hasAnyFlutterProjects, escapeDartString(generateTestNameFromFileName(relativePath)));
		fs.writeFileSync(targetFile, testFileInfo.contents);

		const document = await vs.workspace.openTextDocument(targetFile);
		const editor = await vs.window.showTextDocument(document);
		if (testFileInfo.selectionOffset && testFileInfo.selectionLength)
			editor.selection = new vs.Selection(document.positionAt(testFileInfo.selectionOffset), document.positionAt(testFileInfo.selectionOffset + testFileInfo.selectionLength));
	}

	/**
	 * Opens Quick Open seeded with `targetFileName` when available, or falls back to adding/stripping `_test.dart`.
	 */
	private showSearchResults(filePath: string, isTest: boolean, targetFileName?: string) {
		if (!targetFileName) {
			// Fall back to the standard Dart `_test.dart` suffix convention when no configured rule supplied a filename.
			const sourceFileBaseName = path.parse(filePath).name;
			const targetFileBaseName = isTest
				? (sourceFileBaseName.endsWith("_test") ? sourceFileBaseName.substring(0, sourceFileBaseName.length - "_test".length) : sourceFileBaseName)
				: `${sourceFileBaseName}_test`;
			targetFileName = `${targetFileBaseName}.dart`;
		}
		void vs.commands.executeCommand("workbench.action.quickOpen", targetFileName);
	}

	/**
	 * Updates context keys controlling whether Test/Implementation navigation commands are enabled for `e`.
	 */
	private updateEditorContexts(e: vs.TextEditor | undefined): void {
		isInTestFileThatHasImplementation = false;
		isInImplementationFileThatCanHaveTest = false;

		if (e?.document && isDartDocument(e.document)) {
			const filePath = fsPath(e.document.uri);
			const { isTest, candidateFiles } = this.resolveTestOrImplementationCandidates(e.document.uri, filePath);
			if (isTest) {
				// Implementation files must exist.
				isInTestFileThatHasImplementation = !!candidateFiles.find(fs.existsSync);
			} else {
				isInImplementationFileThatCanHaveTest = candidateFiles.length > 0;
			}
		}

		void vs.commands.executeCommand("setContext", CAN_JUMP_BETWEEN_TEST_IMPLEMENTATION, isInTestFileThatHasImplementation || isInImplementationFileThatCanHaveTest);
	}

	/**
	 * Resolves candidate test or implementation files for `filePath` and determines which direction to navigate.
	 */
	private resolveTestOrImplementationCandidates(uri: vs.Uri, filePath: string): { isTest: boolean; candidateFiles: string[]; searchFileName?: string } {
		// Pass allowOutsideWorkspace = true so files opened from path dependencies or external folders still map against their own pub root,
		// falling back to the enclosing VS Code workspace folder (e.g. Bazel).
		const workspaceFolder = vs.workspace.getWorkspaceFolder(uri);
		const projectRoot = locateBestProjectRoot(filePath, true)
			?? (workspaceFolder ? fsPath(workspaceFolder.uri) : undefined);

		// For loose files outside any project or workspace, evaluate both the file's containing directory (so
		// filename-only rules like `${name}.dart` match) and the filesystem root (so leading-globstar sibling
		// rules like `**/lib/...` still match) per rule in configured mapping order.
		const candidateRoots = projectRoot ?? [path.dirname(filePath), path.parse(filePath).root];

		// `isTestFile` reflects Dart-Code's built-in `_test.dart` / `dart.allowTestsOutsideTestFolder` heuristic,
		// which `resolveTestOrImplementationFiles` uses as a fallback when no mapping matches or when ambiguous rules tie.
		return resolveTestOrImplementationFiles(
			filePath,
			candidateRoots,
			config.for(uri).testFileMappings,
			isTestFile(filePath),
		);
	}

	public dispose(): void {
		disposeAll(this.disposables);
	}
}

interface TestLaunchInfo {
	includeCoverage: boolean | undefined;
	programPath: string;
	isFlutter: boolean | undefined;
	debug: boolean;
	testSelection: TestSelection[] | undefined;
	shouldRunSkippedTests: boolean;
	suppressPrompts: boolean;
	launchTemplate: Record<string, unknown> | undefined;
	useLaunchJsonTestTemplate?: boolean;
	testRun: vs.TestRun | undefined;
	token: vs.CancellationToken | undefined;
}
