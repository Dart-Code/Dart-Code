import { minimatch } from "minimatch";
import * as path from "path";
import * as vs from "vscode";
import { URI } from "vscode-uri";
import { IAmDisposable, Logger } from "../../../../../src/shared/interfaces";
import { CoverageParser } from "../../../../../src/shared/test/coverage";
import { GroupNode, NodeDidChangeEvent, ProjectNode, RunnableTreeNode, SuiteData, SuiteNode, TestEventListener, TestModel, TestNode, TestSource, TreeNode, WorkspaceFolderNode } from "../../../../../src/shared/test/test_model";
import { ErrorNotification, PrintNotification } from "../../../../../src/shared/test_protocol";
import { disposeAll, notUndefined } from "../../../../../src/shared/utils";
import { DartFileCoverage } from "../../../../../src/shared/vscode/coverage";
import { createCombinedCancellationTokenSource, isInsideFolderNamed } from "../../../../../src/shared/vscode/utils";
import { config } from "../config";
import { TestDiscoverer } from "../lsp/test_discoverer";
import { formatForTerminal } from "../utils/vscode/terminals";

const runnableTestTag = new vs.TestTag("DartRunnableTest");
const runnableWithCoverageTestTag = new vs.TestTag("DartRunnableWithCoverageTest");

export class VsCodeTestController implements TestEventListener, IAmDisposable {
	private disposables: IAmDisposable[] = [];
	public readonly controller: vs.TestController;
	public readonly coverageParser: CoverageParser;
	public readonly coverageProfile: vs.TestRunProfile;
	private itemForNode = new WeakMap<TreeNode, vs.TestItem>();
	private nodeForItem = new WeakMap<vs.TestItem, TreeNode>();
	private testRuns: Record<string, { run: vs.TestRun, wasStartedByTestRunner: boolean, startedItems: Map<TreeNode, vs.TestItem> } | undefined> = {};
	private readonly coverageSessionIDs = new Set<string>();

	constructor(private readonly logger: Logger, private readonly model: TestModel, public readonly discoverer: TestDiscoverer | undefined) {
		const controllerLabel = model.workspaceContext.hasAnyFlutterProjects ? "Dart & Flutter" : "Dart";
		const controller = this.controller = vs.tests.createTestController("dart", controllerLabel);
		this.coverageParser = new CoverageParser(logger);
		this.disposables.push(controller);
		this.disposables.push(model.onDidChangeTreeData((node) => this.onDidChangeTreeData(node)));
		model.addTestEventListener(this);

		if (discoverer)
			controller.resolveHandler = (item: vs.TestItem | undefined) => this.resolveTestItem(item);

		controller.createRunProfile("Run", vs.TestRunProfileKind.Run, (request, token) =>
			this.runTests(false, false, request, token), false, runnableTestTag);

		controller.createRunProfile("Debug", vs.TestRunProfileKind.Debug, (request, token) =>
			this.runTests(true, false, request, token), true, runnableTestTag);

		const coverageProfile = this.coverageProfile = controller.createRunProfile("Run with Coverage", vs.TestRunProfileKind.Coverage, (request, token) =>
			this.runTests(false, true, request, token), true, runnableWithCoverageTestTag);

		coverageProfile.loadDetailedCoverage = (testRun: vs.TestRun, fileCoverage: vs.FileCoverage, _token: vs.CancellationToken) => new Promise((resolve) => {
			const dartFileCoverage = fileCoverage as DartFileCoverage;
			const lineCoverage: vs.StatementCoverage[] = [];

			dartFileCoverage.detail.coverableLines.forEach((lineNumber) => {
				// LCOV files are one-based, but VS Code is zero-based.
				const location = new vs.Position(lineNumber - 1, 0);
				lineCoverage.push(new vs.StatementCoverage(dartFileCoverage.detail.coveredLines.has(lineNumber), location));
			});

			resolve(lineCoverage);
		});
	}

	private async resolveTestItem(item: vs.TestItem | undefined): Promise<void> {
		if (!this.discoverer)
			return;

		if (!item) {
			await this.discoverer.ensureSuitesDiscovered();
			return;
		}

		const node = this.nodeForItem.get(item);
		if (node instanceof SuiteNode)
			await this.discoverer.discoverTestsForSuite(node);
	}

	public registerTestRun(dartCodeDebugSessionID: string, run: vs.TestRun, { wasStartedByTestRunner }: { wasStartedByTestRunner: boolean }): void {
		this.testRuns[dartCodeDebugSessionID] = { run, startedItems: new Map(), wasStartedByTestRunner };
	}

	/**
	 * Appends run-level output to an active `vs.TestRun` for `dartCodeDebugSessionID`, if one exists.
	 */
	public appendOutputForSession(dartCodeDebugSessionID: string | undefined, message: string): void {
		const run = dartCodeDebugSessionID ? this.testRuns[dartCodeDebugSessionID]?.run : undefined;
		if (run)
			this.appendTestOutputLines(run, undefined, message);
	}

	/**
	 * Records whether a debug session is configured to collect coverage so a lazily created
	 * `vs.TestRun` can be associated with `coverageProfile` (required for `loadDetailedCoverage`).
	 */
	public handleDebugSessionStart(e: vs.DebugSession): void {
		const debugSessionID = e.configuration.dartCodeDebugSessionID as string | undefined;
		if (debugSessionID && e.configuration.coverageFilePath)
			this.coverageSessionIDs.add(debugSessionID);
	}

	public handleDebugSessionEnd(e: vs.DebugSession): void {
		const debugSessionID = e.configuration.dartCodeDebugSessionID as string | undefined;
		if (debugSessionID)
			this.coverageSessionIDs.delete(debugSessionID);
		const run = debugSessionID ? this.testRuns[debugSessionID] : undefined;
		if (debugSessionID)
			this.testRuns[debugSessionID] = undefined;

		// Parse coverage before ending non-runner runs because VS Code ignores addCoverage() after end().
		if (e.configuration.coverageFilePath && run)
			this.parseCoverage(run.run, e.configuration.cwd as string | undefined, e.configuration.coverageFilePath as string);

		if (run && !run.wasStartedByTestRunner)
			run.run.end();
	}

	private parseCoverage(run: vs.TestRun, cwd: string | undefined, coverageFilePath: string) {
		if (!cwd) {
			this.logger.error(`Unable to parse coverage file "${coverageFilePath}" because there is no cwd for the debug session`);
			return;
		}

		try {
			const coverageExcludePatterns = config.coverageExcludePatterns;
			const coverage = this.coverageParser.parseLcovFile(coverageFilePath);
			for (const fileCoverage of coverage) {
				const absolutePath = path.isAbsolute(fileCoverage.sourceFilePath)
					? fileCoverage.sourceFilePath
					: path.join(cwd, fileCoverage.sourceFilePath);
				if (coverageExcludePatterns.some((p: string) => minimatch(absolutePath, p, { dot: true })))
					continue;
				const uri = vs.Uri.file(absolutePath);
				const dartFileCoverage = new DartFileCoverage(uri, fileCoverage);
				run.addCoverage(dartFileCoverage);
			}
		} catch (e) {
			this.logger.error(`Failed to read expected coverage file "${coverageFilePath}": ${String(e)}`);
		}
	}

	public getLatestData(test: vs.TestItem): TreeNode | undefined {
		return this.nodeForItem.get(test);
	}

	/**
	 * Extracts the runnable nodes (suites, groups, tests) from a set of test items that might
	 * include workspace folder or project nodes.
	 */
	private extractRunnableNodes(items: Set<vs.TestItem>): RunnableTreeNode[] {
		const nodes: RunnableTreeNode[] = [];
		const add = (item: vs.TestItem) => {
			const node = this.nodeForItem.get(item);
			if (node instanceof RunnableTreeNode) {
				// If this node is runnable, add it.
				nodes.push(node);
			} else {
				// Otherwise, try adding children (this may be a workspace folder, project, etc.).
				item.children.forEach(add);
			}
		};
		items.forEach(add);
		return nodes;
	}

	public async runTests(debug: boolean, includeCoverage: boolean, request: vs.TestRunRequest, token: vs.CancellationToken): Promise<void> {
		const isRunningAll = !request.include;

		// If running all tests, ensure we have discovered them all first.
		if (isRunningAll)
			await this.discoverer?.ensureSuitesDiscovered();

		const testsToExclude = new Set<vs.TestItem>();
		request.exclude?.forEach((item) => testsToExclude.add(item));
		// Remove any excluded items already covered by an excluded ancestor so fast-path
		// checks and expansion only see the highest excluded items.
		this.removeRedundantChildNodes(testsToExclude);

		const testsToRun = new Set<vs.TestItem>();
		(request.include ?? this.controller.items).forEach((item) => {
			if (!this.isItemExcluded(item, testsToExclude))
				testsToRun.add(item);
		});
		// For each item in the set, remove any of its descendants because they will be run by the parent.
		this.removeRedundantChildNodes(testsToRun);

		const { itemsToRun, nodesExpandedFromContainer } = this.resolveIncludedItems(testsToRun, testsToExclude);

		const run = this.controller.createTestRun(request);

		// Mark each node we will run as enqueued.
		this.markEnqueued(run, itemsToRun);

		try {
			const nodesToRun = this.extractRunnableNodes(itemsToRun);
			const nodesToExclude = this.extractRunnableNodes(testsToExclude);
			if (!nodesToRun.length && (testsToExclude.size > 0 || !isRunningAll))
				return;

			// Exclude `test_driver/` suites from bulk fast-path runs unless the caller explicitly
			// targeted only `test_driver/` suites, so exclusions removing or splitting other suites
			// never promote a `test_driver/` suite into its own runnable batch.
			const explicitlyTargetedTestDriver = !isRunningAll
				&& !!request.include?.length
				&& request.include.every((item) => {
					const node = this.nodeForItem.get(item);
					return node instanceof SuiteNode && isInsideFolderNamed(node.path, "test_driver");
				});
			const wholeSuitesToRun = !debug
				? nodesToRun.filter((node): node is SuiteNode =>
					node instanceof SuiteNode
					&& (explicitlyTargetedTestDriver || !isInsideFolderNamed(node.path, "test_driver")))
				: [];
			const perSuiteNodesToRun = !debug
				? nodesToRun.filter((node) => !(node instanceof SuiteNode))
				: nodesToRun;

			// As an optimisation, if we're no-debug, run all complete suites via the fast path
			// in a single `dart test` invocation per project/type, leaving only suites with
			// partial exclusions on the per-suite path.
			if (!debug && (wholeSuitesToRun.length || (isRunningAll && !testsToExclude.size && !nodesToRun.length))) {
				const suppressPrompts = perSuiteNodesToRun.length > 0 ? true : undefined;
				const wasCancelled = await vs.commands.executeCommand<boolean>("_dart.runAllTestsWithoutDebugging", wholeSuitesToRun, nodesToExclude, includeCoverage, run, isRunningAll, token, suppressPrompts);
				if (wasCancelled || token.isCancellationRequested)
					return;
			}

			// Group remaining nodes into suites since we need to run each separately (although we
			// can run multiple tests within one suite together).
			const testsBySuite = new Map<SuiteData, RunnableTreeNode[]>();

			perSuiteNodesToRun.forEach((node) => {
				const testNodes = testsBySuite.get(node.suiteData) ?? [];
				testsBySuite.set(node.suiteData, testNodes);
				testNodes.push(node);
			});

			const command = debug
				? "_dart.startDebuggingTestsFromVsTestController"
				: "_dart.startWithoutDebuggingTestsFromVsTestController";
			const totalItems = testsBySuite.size;

			if (totalItems === 0)
				return;
			else if (totalItems === 1) {
				const [[suite, nodes]] = testsBySuite.entries();
				const suppressPrompts = wholeSuitesToRun.length > 0;
				const runSkippedTests = this.shouldRunSkippedTests(nodes, nodesExpandedFromContainer);
				await vs.commands.executeCommand(command, suite, nodes, suppressPrompts, includeCoverage, run, token, runSkippedTests);
			} else {
				const title = debug ? "Debugging" : "Running";
				await vs.window.withProgress({
					cancellable: true,
					location: vs.ProgressLocation.Notification,
					title,
				}, async (progress, progressToken) => {
					const combinedTokenSource = createCombinedCancellationTokenSource(token, progressToken);

					try {
						const combinedToken = combinedTokenSource.token;
						let currentItem = 0;

						for (const [suite, nodes] of testsBySuite.entries()) {
							if (combinedToken.isCancellationRequested || !nodes?.length)
								continue;

							currentItem++;
							const suiteName = path.basename(suite.path);
							const message = `${suiteName}... (${currentItem}/${totalItems})`;
							progress.report({ message });

							const suppressPrompts = true;
							const runSkippedTests = this.shouldRunSkippedTests(nodes, nodesExpandedFromContainer);
							await vs.commands.executeCommand(command, suite, nodes, suppressPrompts, includeCoverage, run, combinedToken, runSkippedTests);
							progress.report({ increment: 100 / totalItems, message });
						}
					} finally {
						combinedTokenSource.dispose();
					}
				});
			}
		} finally {
			run.end();
		}
	}

	/**
	 * Returns whether `item` or any of its ancestors is in `testsToExclude`.
	 */
	private isItemExcluded(item: vs.TestItem, testsToExclude: Set<vs.TestItem>): boolean {
		let current: vs.TestItem | undefined = item;
		while (current) {
			if (testsToExclude.has(current))
				return true;
			current = current.parent;
		}
		return false;
	}

	/**
	 * Expands any item in `testsToRun` that contains excluded descendants into its non-excluded
	 * children so container nodes never run or enqueue excluded descendants.
	 */
	private resolveIncludedItems(testsToRun: Set<vs.TestItem>, testsToExclude: Set<vs.TestItem>): { itemsToRun: Set<vs.TestItem>, nodesExpandedFromContainer: Set<RunnableTreeNode> } {
		const excludedAncestors = new Set<vs.TestItem>();
		for (const item of testsToExclude) {
			let parent = item.parent;
			while (parent) {
				excludedAncestors.add(parent);
				parent = parent.parent;
			}
		}

		const itemsToRun = new Set<vs.TestItem>();
		const nodesExpandedFromContainer = new Set<RunnableTreeNode>();

		const addExpanded = (item: vs.TestItem, expandedFromContainer: boolean) => {
			if (testsToExclude.has(item))
				return;

			const node = this.nodeForItem.get(item);
			// Synthetic nodes such as `(loading)` and `(setUpAll)` cannot be targeted directly as test filters.
			if (expandedFromContainer && node instanceof TestNode && node.isSynthetic)
				return;

			if (!excludedAncestors.has(item)) {
				itemsToRun.add(item);
				if (expandedFromContainer && node instanceof RunnableTreeNode)
					nodesExpandedFromContainer.add(node);
				return;
			}

			item.children.forEach((child) => addExpanded(child, true));
		};

		testsToRun.forEach((item) => addExpanded(item, false));
		return { itemsToRun, nodesExpandedFromContainer };
	}

	/**
	 * Returns whether `--run-skipped` should be enabled for `nodes`, only when a single test was
	 * targeted directly rather than left as the sole survivor after expanding a container around exclusions.
	 */
	private shouldRunSkippedTests(nodes: RunnableTreeNode[], nodesExpandedFromContainer: Set<RunnableTreeNode>): boolean {
		return nodes.length === 1 && nodes[0] instanceof TestNode && !nodesExpandedFromContainer.has(nodes[0]);
	}

	private markEnqueued(run: vs.TestRun, testsToRun: Set<vs.TestItem>) {
		const markTestEnqueued = (item: vs.TestItem) => {
			if (item.children.size === 0) {
				// Enqueue only test items (VS Code will handle showing the status for containers).
				const node = this.nodeForItem.get(item);
				const isTest = node instanceof TestNode;
				// Don't add (loading) to the TestRun up-front because TestRun items cannot be removed if loading succeeds.
				if (isTest && !node.isSyntheticLoadingTest)
					run.enqueued(item);
			} else {
				// Otherwise recurse.
				item.children.forEach(markTestEnqueued);
			}
		};

		testsToRun.forEach(markTestEnqueued);
	}

	/// Removes any items from a set that are children of other items in the set.
	private removeRedundantChildNodes(set: Set<vs.TestItem>): void {
		// For each item in the set, remove any of its descendants because they will be run by the parent.
		function removeWithDescendants(item: vs.TestItem) {
			set.delete(item);
			item.children.forEach((child) => removeWithDescendants(child));
		}
		const all = [...set];
		all.forEach((item) => item.children.forEach((child) => removeWithDescendants(child)));
	}

	/// Replace the whole tree.
	private replaceAll() {
		const roots = this.model.getRoots()
			.map((node) => this.createOrUpdateNode(node, true))
			.filter(notUndefined);
		this.controller.items.replace(roots);
	}

	private onDidChangeTreeData(event: NodeDidChangeEvent | undefined): void {
		if (event === undefined) {
			this.replaceAll();
			return;
		}

		if (event.nodeWasRemoved) {
			this.removeNode(event.node);
			return;
		}

		// When a node changes parents, remove its old TestItem before recreating/updating under the new parent.
		if (event.previousParent)
			this.removeNode(event.node, event.previousParent, false);

		this.createOrUpdateNode(event.node, false);
	}

	/**
	 * Gets the parent collection that a node belongs to.
	 *
	 * If this is a top-level node, returns the root items collection.
	 */
	private getParentCollection(node: TreeNode): vs.TestItemCollection | undefined {
		return this.getCollectionForParent(node.parent);
	}

	private getCollectionForParent(parent: TreeNode | undefined): vs.TestItemCollection | undefined {
		if (!parent)
			return this.controller.items;

		return this.itemForNode.get(parent)?.children;
	}

	/**
	 * Creates a test item for `node` (adding it to its parent collection) or updates the existing item
	 * if one already exists, and returns it so callers rebuilding a whole level can also pass the results
	 * to `.replace()`.
	 *
	 * Recursively creates/updates children if the item was newly created or `updateChildren` is `true`.
	 *
	 * If `shouldShowNode(node)` is `false` (for example, a hidden `(loading)` node or a skipped test when
	 * `dart.showSkippedTests` is `false`), any existing item and its item-node mappings are removed and
	 * `undefined` is returned. If a visible node's parent collection is missing because an ancestor was
	 * previously hidden, missing visible ancestors are restored first. Also returns `undefined` if the
	 * parent collection still cannot be found or if `node` is a `WorkspaceFolderNode` in a single-root workspace.
	 */
	private createOrUpdateNode(node: TreeNode, updateChildren: boolean): vs.TestItem | undefined {
		// If we're not showing workspace folder nodes and this is a workspace folder, skip over it to
		// its children.
		const shouldShowWorkspaceFolders = (vs.workspace.workspaceFolders?.length ?? 0) > 1;
		if (node instanceof WorkspaceFolderNode && !shouldShowWorkspaceFolders) {
			if (updateChildren) {
				node.children.forEach((c) => this.createOrUpdateNode(c, updateChildren));
			}
			return undefined;
		}

		if (!this.shouldShowNode(node)) {
			this.removeNode(node);
			return;
		}

		let collection = this.getParentCollection(node);
		// If a hidden ancestor (such as an all-skipped group or dynamic parent test) now has a visible
		// descendant, restore the missing visible ancestor chain before attaching this node.
		if (!collection && node.parent) {
			this.createOrUpdateNode(node.parent, false);
			collection = this.getParentCollection(node);
		}

		if (!collection) {
			this.logger.error(`Failed to find parent (${node.parent?.label}) of node (${node.label})`);
			return;
		}
		const nodeId = this.idForNode(node);
		let existingItem = collection.get(nodeId);
		const didCreate = !existingItem;

		// Create new item if required.
		if (!existingItem) {
			const newItem = this.createTestItem(node);
			collection.add(newItem);
			existingItem = newItem;
		} else {
			// Otherwise, update this item to match the latest state.
			this.updateFields(existingItem, node);
		}

		// For new suites without children, set canResolveChildren because we can
		// open the file and discover tests from the Outline if the user expands them.
		if (node instanceof SuiteNode && !node.children.some((c) => !c.hidden))
			existingItem.canResolveChildren = true;

		if (didCreate || updateChildren) {
			existingItem.children.replace(
				node.children.map((c) => this.createOrUpdateNode(c, updateChildren)).filter(notUndefined),
			);
		}

		return existingItem;
	}

	/** Removes a node's `TestItem` from `parent` and cleans up item-node mappings. */
	private removeNode(node: TreeNode, parent: TreeNode | undefined = node.parent, isPermanentRemoval = true): void {
		const collection = this.getCollectionForParent(parent);
		const existingItem = collection?.get(this.idForNode(node));
		if (collection && existingItem) {
			collection.delete(existingItem.id);
			this.deleteItemMappings(existingItem);
		}
		if (isPermanentRemoval) {
			const mappedItem = this.itemForNode.get(node);
			if (mappedItem)
				this.deleteItemMappings(mappedItem);
		}
	}

	private deleteItemMappings(item: vs.TestItem): void {
		const node = this.nodeForItem.get(item);
		if (node && this.itemForNode.get(node) === item)
			this.itemForNode.delete(node);
		this.nodeForItem.delete(item);
		item.children.forEach((child) => this.deleteItemMappings(child));
	}

	private shouldShowNode(node: TreeNode): boolean {
		if (node.hidden)
			return false;

		if (config.showSkippedTests)
			return true;

		if (node instanceof TestNode || node instanceof GroupNode) {
			return !node.isSkipped;
		} else {
			// Otherwise show eg. suites are always shown.
			return true;
		}
	}

	private idForNode(node: TreeNode) {
		if (node instanceof WorkspaceFolderNode)
			return `WF:${node.path}`;
		if (node instanceof ProjectNode)
			return `PROJECT:${node.path}`;
		if (node instanceof SuiteNode)
			return `SUITE:${node.path}`;

		// IMPORTANT:
		// We use suiteData.path here because we want to treat (tearDownAll) from a shared
		// file as a child of the suite node for the instances where it ran in that suite.
		if (node instanceof GroupNode)
			return `GROUP:${node.suiteData.path}:${node.name}`;
		if (node instanceof TestNode)
			return `TEST:${node.suiteData.path}:${node.name}`;
		throw new Error(`Tried to create ID for unknown node type! ${node.label}`);
	}

	private cleanLabel(label: string) {
		return label.trim().split("\n").map((l) => l.trim()).join(" ");
	}

	private labelForSuite(node: SuiteNode): string {
		const parent = node.parent;
		if (parent instanceof ProjectNode || parent instanceof WorkspaceFolderNode)
			return path.relative(parent.path, node.path);
		return path.basename(node.path);
	}

	private labelForNode(node: TreeNode): string {
		return node instanceof SuiteNode
			? this.labelForSuite(node)
			: this.cleanLabel(node.label ?? "<unnamed>");
	}

	private createTestItem(node: TreeNode): vs.TestItem {
		const id = this.idForNode(node);
		const label = this.labelForNode(node);
		// We use path here (and not suiteData.path) because we want to
		// navigate to the source for setup/teardown which may be in a
		// different file to the test.
		const uri = vs.Uri.file(node.path);

		const item = this.controller.createTestItem(id, label, uri);
		this.updateFields(item, node);
		this.nodeForItem.set(item, node);
		this.itemForNode.set(node, item);

		if (this.isRunnableNode(node)) {
			let project: TreeNode | undefined = node;
			while (project && !(project instanceof ProjectNode))
				project = project.parent;

			item.tags = project?.supportsCoverage
				? [runnableTestTag, runnableWithCoverageTestTag]
				: [runnableTestTag];
		}

		item.children.replace(
			node.children.filter((c) => this.shouldShowNode(c)).map((c) => this.createTestItem(c)),
		);

		return item;
	}

	private updateFields(item: vs.TestItem, node: TreeNode) {
		item.label = this.labelForNode(node);
		item.description = node.description;
		if ((node instanceof GroupNode || node instanceof TestNode) && node.range) {
			// Only update locations of tests that already have locations if they are from the Outline, because
			// if they were from results then re-applying the original location might now be inaccurate due to
			// changes to the file.
			if (config.dynamicTestTracking || !item.range || node.testSource === TestSource.Outline) {
				item.range = new vs.Range(
					new vs.Position(node.range.start.line, node.range.start.character),
					new vs.Position(node.range.end.line, node.range.end.character),
				);
			}
		}
	}

	private isRunnableNode(node: TreeNode): boolean {
		if (node instanceof ProjectNode)
			return true;

		if (!(node instanceof RunnableTreeNode))
			return false;

		const label = node.label;
		if (!label)
			return false;
		if (node instanceof TestNode && node.isSynthetic)
			return false;
		if (this.discoverer?.fileTracker.supportsPackageTest(URI.file(node.suiteData.path)) === false)
			return false;
		return true;
	}

	private getOrCreateTestRun(sessionID: string) {
		let run = this.testRuns[sessionID]?.run;
		if (!run) {
			// Associate coverage sessions with coverageProfile so VS Code calls loadDetailedCoverage().
			// Note: with include left undefined, clicking Rerun inside Test Results on this entry
			// targets all tests with the coverage profile rather than just the original session's tests.
			const profile = this.coverageSessionIDs.has(sessionID) ? this.coverageProfile : undefined;
			const request = new vs.TestRunRequest(undefined, undefined, profile, undefined, false);
			run = this.controller.createTestRun(request, undefined, true);
			this.registerTestRun(sessionID, run, { wasStartedByTestRunner: false });
		}
		return run;
	}

	public suiteStarted(sessionID: string, node: SuiteNode): void {
		this.getOrCreateTestRun(sessionID);
		const run = this.testRuns[sessionID]!;

		// If the tests were not started by the test runner, they won't have been marked
		// as queued. If we know the entire suite is being run, enqueue them.
		if (!run.wasStartedByTestRunner && node.suiteData.isRunningWholeSuite) {
			const item = this.itemForNode.get(node);
			if (item)
				this.markEnqueued(run.run, new Set([item]));
		}
	}

	public suiteDiscovered(_sessionID: string | undefined, _node: SuiteNode): void {
		// const run = this.getOrCreateTestRun(sessionID);
		// const item = this.itemForNode.get(node);
	}

	public groupDiscovered(_sessionID: string | undefined, _node: GroupNode): void {
		// const run = this.getOrCreateTestRun(sessionID);
		// const item = this.itemForNode.get(node);
	}

	public testDiscovered(_sessionID: string | undefined, _node: TestNode): void {
		// const run = this.getOrCreateTestRun(sessionID);
		// const item = this.itemForNode.get(node);
	}

	public testStarted(sessionID: string, node: TestNode): void {
		this.testDiscovered(sessionID, node);
		const run = this.getOrCreateTestRun(sessionID);
		// Defer reporting (loading) to TestRun until testDone fails so passing loads do not add a TestItem to Test Results.
		if (node.isSyntheticLoadingTest)
			return;

		const item = this.itemForNode.get(node);
		if (run && item) {
			this.testRuns[sessionID]?.startedItems.set(node, item);
			run.started(item);
		}
	}

	public testOutput(sessionID: string, node: TestNode, message: string): void {
		const run = this.getOrCreateTestRun(sessionID);
		// Write suite load output at the run level (without a TestItem) because passing any
		// TestItem to run.appendOutput permanently adds it to Test Results even if loading succeeds.
		const item = node.isSyntheticLoadingTest ? undefined : this.itemForNode.get(node);
		if (run && (item || node.isSyntheticLoadingTest))
			this.appendTestOutputLines(run, item, message);
	}

	public testErrorOutput(sessionID: string, node: TestNode, message: string, isFailure: boolean, stack: string): void {
		const run = this.getOrCreateTestRun(sessionID);
		// Write suite load errors at the run level (without a TestItem); if loading fails,
		// testDone also attaches the full node.outputEvents as a TestMessage on "Failed to load".
		const item = node.isSyntheticLoadingTest ? undefined : this.itemForNode.get(node);
		if (run && (item || node.isSyntheticLoadingTest)) {
			// TODO(dantup): If the change described here:
			//  https://github.com/microsoft/vscode/issues/185778#issuecomment-1603742803
			//  goes ahead, then if isFailure=true, capture the output of this as the
			//  "lastFailureEvent" and then use that to pass to .failed() in testDone
			//  instead of making a new TestMessage.
			this.appendTestOutputLines(run, item, `${message}\r\n${stack}`.trimEnd());
		}
	}

	public appendTestOutputLines(run: vs.TestRun, item: vs.TestItem | undefined, message: string) {
		if (message.trim() === "")
			return;
		run.appendOutput(`${formatForTerminal(message)}\r\n`, undefined, item);
	}

	public testDone(sessionID: string, node: TestNode, result: "skipped" | "success" | "failure" | "error" | undefined): void {
		const run = this.getOrCreateTestRun(sessionID);
		const testRun = this.testRuns[sessionID];
		const startedItem = testRun?.startedItems.get(node);
		testRun?.startedItems.delete(node);
		if (node.hidden)
			return;

		const item = startedItem ?? this.itemForNode.get(node);
		if (run && item) {
			switch (result) {
				case "skipped":
					run.skipped(item);
					break;
				case "success":
					run.passed(item, node.duration);
					break;
				case "failure":
				case "error":
				case undefined: {
					const outputEvents = node.outputEvents;
					const output = outputEvents.map((outputEvent) => this.formatNotification(outputEvent)).join("\n");
					const outputMessage = formatForTerminal(output);
					const testMessage = new vs.TestMessage(outputMessage);

					// Attempt to extract Expected/Actual values if they are simple and on one line.
					const valueMatch = /^Expected: (.*)\n\s*Actual: (.*)\n\n/.exec(outputMessage.replaceAll("\r\n", "\n").replaceAll("\r", "\n"));
					if (valueMatch) {
						const expected = valueMatch[1];
						const actual = valueMatch[2];
						testMessage.expectedOutput = typeof expected === "string" ? expected : undefined;
						testMessage.actualOutput = typeof actual === "string" ? actual : undefined;
					}

					if (node.isSyntheticLoadingTest)
						run.started(item);

					if (result === "failure")
						run.failed(item, testMessage, node.duration);
					else
						run.errored(item, testMessage, node.duration);
					break;
				}
			}
		}
	}

	public suiteDone(_sessionID: string, _node: SuiteNode): void { }

	private formatNotification(error: ErrorNotification | PrintNotification) {
		if (!("error" in error))
			return error.message;

		return [
			error.error ?? "",
			error.stackTrace ?? "",
		].join("\n").trim();
	}

	public dispose(): void {
		disposeAll(this.disposables);
	}
}
