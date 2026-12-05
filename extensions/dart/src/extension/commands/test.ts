import * as fs from "fs";
import * as path from "path";
import * as vs from "vscode";
import { URI } from "vscode-uri";
import { DartTestCapabilities } from "../../../../../src/shared/capabilities/dart_test";
import { noAction } from "../../../../../src/shared/constants";
import { IAmDisposable, Logger } from "../../../../../src/shared/interfaces";
import { TestSessionCoordinator } from "../../../../../src/shared/test/coordinator";
import { RunnableTreeNode, SuiteData, SuiteNode, TestNode, TreeNode } from "../../../../../src/shared/test/test_model";
import { getPackageTestCapabilitiesForDartProject } from "../../../../../src/shared/test/version";
import { disposeAll, escapeDartString, generateTestNameFromFileName, uniq } from "../../../../../src/shared/utils";
import { sortBy } from "../../../../../src/shared/utils/array";
import { fsPath, getPackageName, isWithinPath, mkDirRecursive, uriComparisonString } from "../../../../../src/shared/utils/fs";
import { TestOutlineInfo } from "../../../../../src/shared/utils/outline";
import { TestSelection, createTestFileAction, defaultTestFileContents, getLaunchConfig, getTestSelectionForNodes, getTestSelectionForOutline } from "../../../../../src/shared/utils/test";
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

	constructor(protected readonly logger: Logger, protected readonly wsContext: WorkspaceContext, private readonly vsCodeTestController: VsCodeTestController | undefined, private readonly testCoordinator: TestSessionCoordinator | undefined) {
		this.disposables.push(
			vs.commands.registerCommand("_dart.startDebuggingTestFromOutline", (test: TestOutlineInfo, launchTemplate: Record<string, unknown> | undefined) => this.startTestFromOutline(false, test, launchTemplate)),
			vs.commands.registerCommand("_dart.startWithoutDebuggingTestFromOutline", (test: TestOutlineInfo, launchTemplate: Record<string, unknown> | undefined) => this.startTestFromOutline(true, test, launchTemplate)),
			vs.commands.registerCommand("_dart.startDebuggingTestsFromVsTestController", (suiteData: SuiteData, treeNodes: RunnableTreeNode[], suppressPrompts: boolean, includeCoverage: boolean, testRun: vs.TestRun | undefined, token?: vs.CancellationToken) => this.runTestsForNode(suiteData, treeNodes, true, suppressPrompts, treeNodes.length === 1 && treeNodes[0] instanceof TestNode, includeCoverage, token, testRun)),
			vs.commands.registerCommand("_dart.startWithoutDebuggingTestsFromVsTestController", (suiteData: SuiteData, treeNodes: RunnableTreeNode[], suppressPrompts: boolean, includeCoverage: boolean, testRun: vs.TestRun | undefined, token?: vs.CancellationToken) => this.runTestsForNode(suiteData, treeNodes, false, suppressPrompts, treeNodes.length === 1 && treeNodes[0] instanceof TestNode, includeCoverage, token, testRun)),
			vs.commands.registerCommand("_dart.runAllTestsWithoutDebugging", (suitesToRun: SuiteNode[] | undefined, nodesToExclude: TestNode[] | undefined, includeCoverage: boolean, testRun: vs.TestRun | undefined, isRunningAll: boolean, token?: vs.CancellationToken) => this.runAllTestsWithoutDebugging(suitesToRun, nodesToExclude, includeCoverage, testRun, isRunningAll, token)),
			vs.commands.registerCommand("dart.goToTests", (resource: vs.Uri | undefined) => this.goToTestOrImplementationFile(resource), this),
			vs.commands.registerCommand("dart.goToTestOrImplementationFile", () => this.goToTestOrImplementationFile(), this),
			vs.commands.registerCommand("dart.findTestOrImplementationFile", () => this.findTestOrImplementationFile(), this),
			vs.window.onDidChangeActiveTextEditor((e) => this.updateEditorContexts(e)),
		);

		// Run for current open editor.
		this.updateEditorContexts(vs.window.activeTextEditor);
	}

	private async runAllTestsWithoutDebugging(suites: SuiteNode[] | undefined, exclusions: TestNode[] | undefined, includeCoverage: boolean, testRun: vs.TestRun | undefined, isRunningAll: boolean, token?: vs.CancellationToken): Promise<void> {
		// To run multiple folders/suites, we can pass the first as `program` and the rest as `args` which
		// will be appended immediately after `program`. However, this only works for things in the same project
		// as the first one that runs will be used for resolving package: URIs etc. We also can't mix and match
		// integration tests with non-integration tests.
		// So, fetch all project folders, then if we have suites in them, group them by that folders (and whether
		// they're integration/non-integration), and otherwise use their 'test'/'integration_test' folders.

		const projectFolders = await getAllProjectFolders(this.logger, getExcludedFolders, { requirePubspec: true, searchDepth: config.projectSearchDepth });
		// Sort folders by length descending so that for any given suite, we know the first one that contains
		// it is the closest parent, so we can avoid running the same test multiple times if it's in a nested
		// project.
		sortBy(projectFolders, (f) => -1 * f.length);

		function closestProjectFolder(suitePath: string) {
			return projectFolders.find((f) => isWithinPath(suitePath, f));
		}

		const projectsWithTests: Array<{ projectFolder: string, name: string, integrationTests: boolean, relativeTestPaths: string[] }> = [];
		function addTestItemsForProject(projectFolder: string, integrationTests: boolean) {
			if (!suites)
				return;

			let testPaths = suites
				.map((suite) => suite.path)
				.filter((suitePath) => isWithinPath(suitePath, projectFolder))
				.filter((suitePath) => isInsideFolderNamed(suitePath, "integration_test") === integrationTests)
				.filter((suitePath) => closestProjectFolder(suitePath) === projectFolder);

			// If we might be running all, compute if there are any exclusions in this project. If not, we
			// can drop passing all the test names to "dart test" and just run the whole top level folder.
			const hasExclusions = isRunningAll && exclusions?.length && !!exclusions
				.map((node) => node.suiteData.path)
				.filter((suitePath) => isWithinPath(suitePath, projectFolder))
				.filter((suitePath) => isInsideFolderNamed(suitePath, "integration_test") === integrationTests)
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

				projectsWithTests.push({ projectFolder, name, integrationTests, relativeTestPaths: testPaths });
			}
		}

		for (const projectFolder of projectFolders) {
			addTestItemsForProject(projectFolder, false);
			addTestItemsForProject(projectFolder, true);
		}

		if (projectsWithTests.length === 0) {
			void vs.window.showErrorMessage("Unable to find any test folders");
			return;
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
				suppressPrompts: suites?.length !== 1,
				testRun,
				testSelection: undefined,
				token: sessionToken,
				useLaunchJsonTestTemplate: true,
			});
		};

		const totalItems = projectsWithTests.length;
		if (totalItems === 1) {
			await runProjectTests(projectsWithTests[0]);
			return;
		}

		const nonIntegrationTestProjects = projectsWithTests.filter((p) => !p.integrationTests);
		const integrationTestProjects = projectsWithTests.filter((p) => p.integrationTests);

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
				combinedTokenSource.dispose();
			}
		});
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
				suppressPrompts,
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

			// If the session ended without the test runner reporting anything, the test
			// process likely failed to launch (for example, "The command line is too long"
			// on Windows) rather than running tests that produced no results. Surface that
			// instead of silently skipping the suite, since the only other evidence is
			// text in the Debug Console.
			if (!token?.isCancellationRequested && this.testCoordinator && !this.testCoordinator.didSessionProduceTestResults(dartCodeDebugSessionID)) {
				void vs.window.showErrorMessage(`Tests for "${launchConfiguration.name}" did not run: the test process exited without reporting any results. Check the Debug Console for details.`);
				return false;
			}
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

	private async locateTestOrImplementationFile(resource?: vs.Uri, { showFindDialogIfNoMatches }: { showFindDialogIfNoMatches?: boolean } = {}): Promise<void> {
		const doc = resource
			? await vs.workspace.openTextDocument(resource)
			: getActiveRealFileEditor()?.document;
		if (!doc || !isDartDocument(doc))
			return;

		const filePath = fsPath(doc.uri);
		const isTest = isTestFile(filePath);
		const candidateFiles = isTest
			? this.getCandidateImplementationFiles(filePath)
			: this.getCandidateTestFiles(filePath);

		let otherExistingFile = candidateFiles.find(fs.existsSync);
		const otherFile = otherExistingFile ?? (candidateFiles.length ? candidateFiles[0] : undefined);

		// If no match and we want to search, search...
		if (!otherExistingFile && showFindDialogIfNoMatches)
			return this.showSearchResults(filePath, isTest);

		let selectionOffset: number | undefined;
		let selectionLength: number | undefined;

		// Offer to create files.
		if (!otherExistingFile && otherFile) {
			// But not if we're a test... we can create test files, but not implementations.
			if (isTest)
				return;

			const relativePath = vs.workspace.asRelativePath(otherFile, false);
			const yesAction = createTestFileAction(relativePath);
			const response = await vs.window.showInformationMessage(
				`Would you like to create a test file at ${relativePath}?`,
				yesAction,
				noAction,
			);

			if (response !== yesAction)
				return;

			otherExistingFile = otherFile;
			mkDirRecursive(path.dirname(otherExistingFile));
			const testFileInfo = defaultTestFileContents(this.wsContext.hasAnyFlutterProjects, escapeDartString(generateTestNameFromFileName(relativePath)));
			fs.writeFileSync(otherExistingFile, testFileInfo.contents);

			selectionOffset = testFileInfo.selectionOffset;
			selectionLength = testFileInfo.selectionLength;
		}

		const document = await vs.workspace.openTextDocument(otherExistingFile!);
		const editor = await vs.window.showTextDocument(document);

		if (selectionOffset && selectionLength)
			editor.selection = new vs.Selection(document.positionAt(selectionOffset), document.positionAt(selectionOffset + selectionLength));
	}

	private showSearchResults(filePath: string, isTest: boolean) {
		const sourceFileBaseName = path.parse(filePath).name;
		const targetFileBaseName = isTest
			? (sourceFileBaseName.endsWith("_test") ? sourceFileBaseName.substring(0, sourceFileBaseName.length - "_test".length) : sourceFileBaseName)
			: `${sourceFileBaseName}_test`;
		void vs.commands.executeCommand("workbench.action.quickOpen", `${targetFileBaseName}.dart`);
	}

	private updateEditorContexts(e: vs.TextEditor | undefined): void {
		isInTestFileThatHasImplementation = false;
		isInImplementationFileThatCanHaveTest = false;

		if (e?.document && isDartDocument(e.document)) {
			const filePath = fsPath(e.document.uri);
			if (isTestFile(filePath)) {
				// Implementation files must exist.
				const implementationFilePath = this.getCandidateImplementationFiles(filePath).find(fs.existsSync);
				isInTestFileThatHasImplementation = !!implementationFilePath && fs.existsSync(implementationFilePath);
			} else {
				isInImplementationFileThatCanHaveTest = this.getCandidateTestFiles(filePath).length > 0;
			}
		}

		void vs.commands.executeCommand("setContext", CAN_JUMP_BETWEEN_TEST_IMPLEMENTATION, isInTestFileThatHasImplementation || isInImplementationFileThatCanHaveTest);
	}

	private getCandidateImplementationFiles(filePath: string): string[] {
		const candidates: string[] = [];

		const pathSegments = filePath.split(path.sep);
		const testFolderIndex = pathSegments.lastIndexOf("test");

		// Remove _test from the filename.
		pathSegments[pathSegments.length - 1] = pathSegments[pathSegments.length - 1].replace(/_test\.dart/, ".dart");

		// Add a copy with test -> lib
		if (testFolderIndex !== -1) {
			const temp = [...pathSegments];
			temp[testFolderIndex] = "lib";
			candidates.push(temp.join(path.sep));

			// Also add a copy with test -> lib/src to match what we do the other way
			temp.splice(testFolderIndex + 1, 0, "src");
			candidates.push(temp.join(path.sep));
		}

		// Add the original path to support files alongside.
		candidates.push(pathSegments.join(path.sep));

		return candidates;
	}

	private getCandidateTestFiles(filePath: string): string[] {
		const candidates: string[] = [];

		const pathSegments = filePath.split(path.sep);
		const libFolderIndex = pathSegments.lastIndexOf("lib");

		// Add _test to the filename.
		pathSegments[pathSegments.length - 1] = pathSegments[pathSegments.length - 1].replace(/\.dart/, "_test.dart");

		// Add a copy with lib -> test
		if (libFolderIndex !== -1) {
			const temp = [...pathSegments];
			temp[libFolderIndex] = "test";
			candidates.push(temp.join(path.sep));

			// If we're in lib/src, also add a copy in the corresponding test folder without
			// the src/ since sometimes src/ is omitted in the test paths.
			if (temp[libFolderIndex + 1] === "src") {
				temp.splice(libFolderIndex + 1, 1);
				candidates.push(temp.join(path.sep));
			}
		}

		// Add the original path to support files alongside.
		candidates.push(pathSegments.join(path.sep));

		return candidates;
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
