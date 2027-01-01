import * as path from "path";
import { URI } from "vscode-uri";
import { TestStatus } from "../enums";
import { Event, EventEmitter } from "../events";
import { IAmDisposable, Logger, Position, Range } from "../interfaces";
import { ErrorNotification, PrintNotification } from "../test_protocol";
import { uniq } from "../utils";
import { DocumentCache } from "../utils/document_cache";
import { isFlutterProjectFolder, isWithinPath, uriComparisonString } from "../utils/fs";
import { rangesEqual } from "../utils/positions";
import { dartInterpolationPattern, isSetupOrTeardownTestName, makeRegexForTests, suiteLoadTestName, TestNameSegment } from "../utils/test";
import { locateBestProjectRoot } from "../vscode/project";
import { DocumentRangeTracker } from "../vscode/trackers";
import { WorkspaceContext } from "../workspace";
import { getPackageTestCapabilitiesForDartProject } from "./version";

export abstract class TreeNode {
	public abstract parent: TreeNode | undefined;
	public abstract readonly path: string;

	public _isStale = false;
	public testSource = TestSource.Outline;
	public hasDynamicName = false;
	public nameSegments: TestNameSegment[] | undefined;
	public isPotentiallyDeleted = false;
	/**
	 * Whether this node is hidden from the test tree and excluded from suite test counts/statuses.
	 *
	 * Used for synthetic suite load nodes (`(loading)`), which are shown as `"Loading..."` while
	 * running and hidden if suite loading succeeds or is cancelled before completing.
	 */
	public hidden = false;
	public duration: number | undefined;

	public testCount = 0;
	public testCountPass = 0;
	public testCountSkip = 0;

	public description: string | undefined;
	public rangeTracker: IAmDisposable | undefined;

	public readonly children: TreeNode[] = [];

	getHighestChildStatus(includeSkipped: boolean): TestStatus {
		const statuses = new Set<TestStatus>();
		const addStatus = (node: TreeNode) => {
			if (node !== this && node instanceof TestNode && !node.hidden)
				statuses.add(node.status);
			for (const child of node.children)
				addStatus(child);
		};
		addStatus(this);

		// Always include Skipped status for Suite nodes that have only that status, else they'll
		// show as unknown.
		if (!includeSkipped && this instanceof SuiteNode && statuses.size === 1 && statuses.has(TestStatus.Skipped))
			includeSkipped = true;
		const validStatues = [...statuses].filter((s) => includeSkipped || s !== TestStatus.Skipped);
		return validStatues.length
			? Math.max(...validStatues)
			: TestStatus.Unknown;
	}

	get label(): string | undefined {
		const name = this instanceof GroupNode
			? this.name
			: this instanceof TestNode
				? this.name
				: undefined;

		let parent = this.parent;
		while (name && parent) {
			const parentName = parent instanceof GroupNode
				? parent.name
				: parent instanceof TestNode
					? parent.name
					: undefined;
			if (parentName && name.startsWith(`${parentName} `))
				return name.substr(parentName.length + 1).trimStart(); // +1 for the separator space, trimming any extra space left by skipped unnamed groups.

			// Otherwise try next parent up.
			parent = parent?.parent;
		}

		return name !== undefined ? name.trimStart() : "<unnamed>";
	}

	get isStale(): boolean {
		return this._isStale;
	}

	set isStale(value: boolean) {
		this._isStale = value;
	}

	public dispose(): void {
		this.rangeTracker?.dispose();
		this.rangeTracker = undefined;
	}
}

export class WorkspaceFolderNode extends TreeNode {
	declare parent: undefined;
	declare children: Array<ProjectNode | SuiteNode>;
	public readonly path: string;

	constructor(public readonly name: string, folderPath: string) {
		super();
		this.path = folderPath;
	}

	override get label(): string { return this.name; }
}

export class ProjectNode extends TreeNode {
	declare children: SuiteNode[];
	public readonly path: string;

	constructor(
		public readonly parent: WorkspaceFolderNode | undefined,
		public readonly name: string,
		projectPath: string,
		public readonly supportsCoverage: boolean) {
		super();
		this.path = projectPath;
	}

	override get label(): string { return this.name; }
}

export abstract class RunnableTreeNode extends TreeNode {
	declare children: Array<GroupNode | TestNode>;

	constructor(public readonly suiteData: SuiteData) {
		super();
	}
}

export class SuiteNode extends RunnableTreeNode {
	constructor(suiteData: SuiteData, public parent: ProjectNode | WorkspaceFolderNode | undefined) {
		super(suiteData);
	}

	get path(): string {
		return this.suiteData.path;
	}
}

export class GroupNode extends RunnableTreeNode {
	public path: string;

	constructor(suiteData: SuiteData, public parent: SuiteNode | GroupNode | undefined, public name: string | undefined, groupPath: string, public range: Range | undefined) {
		super(suiteData);
		this.path = groupPath;
	}

	get isSkipped(): boolean {
		return this.children.length > 0 && this.children.every((c) => {
			if (c instanceof GroupNode || c instanceof TestNode)
				return c.isSkipped;
			else
				return false;
		});
	}
}

export class TestNode extends RunnableTreeNode {
	private _status = TestStatus.Unknown;

	public readonly outputEvents: Array<PrintNotification | ErrorNotification> = [];
	public testStartTime: number | undefined;
	public path: string;

	// TODO: Flatten test into this class so we're not tied to the test protocol.
	constructor(suiteData: SuiteData, public parent: TreeNode | undefined, public name: string | undefined, testPath: string, public range: Range | undefined) {
		super(suiteData);
		this.path = testPath;
	}

	get status(): TestStatus {
		if (this.children.length)
			return super.getHighestChildStatus(true);
		return this._status;
	}

	set status(value: TestStatus) {
		this._status = value;

		if (this._status === TestStatus.Failed
			|| this._status === TestStatus.Passed
			|| this._status === TestStatus.Skipped) {
			this.isStale = false;
			this.isPotentiallyDeleted = false;
		}
	}

	get isSkipped(): boolean {
		if (this.children.length === 0)
			return this.status === TestStatus.Skipped;
		else
			return this.children.every((c) => (c as TestNode).isSkipped);
	}

	override get isStale(): boolean {
		if (this.children.length)
			return !!this.children.find((c) => c.isStale);
		return super.isStale;
	}

	override set isStale(value: boolean) {
		super.isStale = value;
	}

	override get label(): string | undefined {
		if (this.isSyntheticLoadingTest)
			return this.status === TestStatus.Failed ? "Failed to load" : "Loading...";
		return super.label;
	}

	get isSyntheticLoadingTest(): boolean {
		return this.name === suiteLoadTestName;
	}

	get isSynthetic(): boolean {
		return this.isSyntheticLoadingTest || isSetupOrTeardownTestName(super.label);
	}
}

export interface NodeDidChangeEvent {
	node: TreeNode;
	nodeWasRemoved?: boolean;
	previousParent?: TreeNode;
}

export class TestModel {
	private readonly onDidChangeDataEmitter: EventEmitter<NodeDidChangeEvent | undefined> = new EventEmitter<NodeDidChangeEvent | undefined>();
	public readonly onDidChangeTreeData: Event<NodeDidChangeEvent | undefined> = this.onDidChangeDataEmitter.event;

	private readonly testEventListeners: TestEventListener[] = [];
	private readonly rangeTracker = new DocumentRangeTracker();

	private readonly workspaceFolderNodes = new Map<string, WorkspaceFolderNode>();
	private readonly projectNodes = new Map<string, ProjectNode>();
	// TODO(dantup): Make private?
	public readonly suites = new DocumentCache<SuiteData>();

	public constructor(
		private readonly logger: Logger,
		public readonly workspaceContext: WorkspaceContext,
		private readonly config: { dynamicTestTracking: boolean; showSkippedTests: boolean },
		private readonly getWorkspaceFolders: () => Array<{ name: string, path: string, uri: URI }>,
		private readonly getWorkspaceFolder: (projectPath: string) => { name: string, path: string, uri: URI } | undefined,
	) { }

	public addTestEventListener(listener: TestEventListener) {
		this.testEventListeners.push(listener);
	}

	public flagSuiteStart(suite: SuiteData, isRunningWholeSuite: boolean): void {
		// Used for enqueue().
		suite.isRunningWholeSuite = isRunningWholeSuite;

		// Mark all test for this suite as "stale" which will make them faded, so that results from
		// the "new" run are more obvious in the tree.
		suite.getAllGroups().forEach((g) => g.isStale = true);
		suite.getAllTests().forEach((t) => t.isStale = true);

		if (isRunningWholeSuite && suite) {
			this.markAllAsPotentiallyDeleted(suite, TestSource.Result);
		}
	}

	// When running the whole suite (or updating from Outline), we flag all tests as being
	// potentially deleted and then any tests that aren't run are removed from the tree. This
	// is to ensure if a test is renamed, we don't keep the old version of it in the test tree
	// forever since we don't have the necessary information to know the test was renamed.
	//
	// When updating from the outline, we'll skip children of dynamic nodes as we don't
	// know if they've been deleted or not, and don't want to cause their results to
	// immediately disappear.
	public markAllAsPotentiallyDeleted(suite: SuiteData, source: TestSource) {
		function doNode(node: TreeNode) {
			if (node.testSource === source)
				node.isPotentiallyDeleted = true;
			node.children.forEach(doNode);
		}
		doNode(suite.node);
	}

	// Marks a node and all of its parents as not-deleted so they will not be cleaned up.
	private markAsNotDeleted(node: TreeNode | undefined) {
		while (node) {
			node.isPotentiallyDeleted = false;
			node = node.parent;
		}
	}

	public removeAllPotentiallyDeletedNodes(suite: SuiteData, source: TestSource) {
		// Delete nodes that were marked as potentially deleted and then never updated.
		// This means they weren't run in the last run, so probably were deleted (or
		// renamed and got new nodes, which still means the old ones should be removed).
		const toDelete = [
			...suite.getAllGroups(),
			...suite.getAllTests(),
		].filter((t) => t.testSource === source && t.isPotentiallyDeleted);
		toDelete.forEach((node) => this.removeNode(node));
	}

	public getRoots(): Array<WorkspaceFolderNode | ProjectNode> {
		return [
			// WF or Projects can be roots (projects are roots if zero or one WF).
			...this.workspaceFolderNodes.values(),
			...this.projectNodes.values(),
		]
			.filter((n) => !n.parent);
	}

	public clearAll(): void {
		for (const suite of this.suites.values())
			this.disposeSubtree(suite.node);
		this.suites.clear();
		this.projectNodes.clear();
		this.workspaceFolderNodes.clear();
		this.updateNode();
	}

	public getOrCreateSuite(suitePath: string): [SuiteData, boolean] {
		const existingSuite = this.suites.getForPath(suitePath);
		if (existingSuite)
			return [existingSuite, false];

		const projectPath = locateBestProjectRoot(suitePath);
		const parent = projectPath ? this.getOrCreateProjectNode(projectPath) : undefined;
		const suite = new SuiteData(suitePath, parent);

		if (parent) {
			parent.children.push(suite.node);
			this.updateNode({ node: parent });
		}
		this.suites.setForPath(suitePath, suite);
		return [suite, true];
	}

	private getOrCreateProjectNode(projectPath: string): ProjectNode {
		const existingProject = this.projectNodes.get(projectPath);
		if (existingProject)
			return existingProject;

		// If we have multiple workspace folders (and we're inside one), we may need a parent workspace
		// folder node.
		let workspaceFolder = this.getWorkspaceFolders().length > 1
			? this.getWorkspaceFolder(projectPath)
			: undefined;

		// If the workspace folder and project are the same, we don't need the workspace folder node.
		if (workspaceFolder && path.resolve(workspaceFolder.path) === path.resolve(projectPath))
			workspaceFolder = undefined;

		const parent = workspaceFolder ? this.getOrCreateWorkspaceFolderNode(workspaceFolder) : undefined;
		const name = workspaceFolder
			? path.relative(workspaceFolder.path, projectPath)
			: path.basename(projectPath);

		const supportsCoverage = isFlutterProjectFolder(projectPath) || getPackageTestCapabilitiesForDartProject(this.logger, this.workspaceContext, projectPath).supportsLcovCoverage;

		const node = new ProjectNode(parent, name, projectPath, supportsCoverage);
		this.projectNodes.set(projectPath, node);

		if (parent) {
			parent.children.push(node);
			this.updateNode({ node: parent });
		}

		return node;
	}

	private getOrCreateWorkspaceFolderNode(wf: { name: string, path: string, uri: URI }): WorkspaceFolderNode {
		let node = this.workspaceFolderNodes.get(wf.path);

		if (!node) {
			node = new WorkspaceFolderNode(wf.name, wf.path);
			this.workspaceFolderNodes.set(wf.path, node);
			this.updateNode({ node });
		}

		return node;
	}

	public clearSuiteOrDirectory(suiteOrDirectoryPath: string): void {
		// We can't tell if it's a file or directory because it's already been deleted, so just
		// try both.
		const nodesToRemove = new Set<TreeNode>();
		const exactSuite = this.suites.getForPath(suiteOrDirectoryPath);
		if (exactSuite) {
			nodesToRemove.add(exactSuite.node);
			this.suites.deleteForPath(suiteOrDirectoryPath);
		} else {
			for (const candidateSuite of this.suites.values()) {
				if (isWithinPath(candidateSuite.path, suiteOrDirectoryPath)) {
					nodesToRemove.add(candidateSuite.node);
					this.suites.deleteForPath(candidateSuite.path);
				}
			}
		}

		if (nodesToRemove.size) {
			for (const node of nodesToRemove) {
				this.removeNode(node);
			}
		}
	}

	public handleSkippedTestsConfigChange(): void {
		// Skipped tests affect the total count labels.
		for (const suite of this.suites.values()) {
			this.updateSuiteTestCountLabels(suite, true);
		}
	}

	public updateNode(event?: NodeDidChangeEvent) {
		if (event?.nodeWasRemoved)
			this.disposeSubtree(event.node);

		this.onDidChangeDataEmitter.fire(event);
	}

	private disposeSubtree(node: TreeNode): void {
		node.dispose();
		for (const child of node.children)
			this.disposeSubtree(child);
	}

	public updateSuiteTestCountLabels(suite: SuiteData, forceUpdate: boolean) {
		this.updateTestCountLabels(suite.node, forceUpdate, "DOWN");
	}

	/** Recomputes the test counts and labels for a node and its parent/children (based on `direction`). */
	private updateTestCountLabels(node: RunnableTreeNode, forceUpdate: boolean, direction: "UP" | "DOWN"): void {
		if (direction === "DOWN") {
			for (const child of node.children) {
				this.updateTestCountLabels(child, forceUpdate, direction);
			}
		}

		// Update the cached counts on this node.
		if (node instanceof TestNode && !node.children.length) {
			const isCountedTest = !node.hidden && !node.isSynthetic;
			node.testCount = isCountedTest ? 1 : 0;
			node.testCountPass = isCountedTest && node.status === TestStatus.Passed ? 1 : 0;
			node.testCountSkip = isCountedTest && node.status === TestStatus.Skipped ? 1 : 0;
		} else {
			node.testCount = node.children.map((c) => c.testCount).reduce((total, value) => total + value, 0);
			node.testCountPass = node.children.map((c) => c.testCountPass).reduce((total, value) => total + value, 0);
			node.testCountSkip = node.children.map((c) => c.testCountSkip).reduce((total, value) => total + value, 0);
		}
		const totalTests = this.config.showSkippedTests ? node.testCount : node.testCount - node.testCountSkip;

		// Update the label.
		const previousDescription = node.description;
		node.description = node.children.length && totalTests !== 0 ? `${node.testCountPass}/${totalTests} passed` : "";
		const isHiddenSkippedNode = !this.config.showSkippedTests && (node instanceof GroupNode || node instanceof TestNode) && node.isSkipped;
		if (forceUpdate || node.description !== previousDescription || isHiddenSkippedNode)
			this.updateNode({ node });

		if (direction === "UP") {
			const parent = node.parent;
			if (parent instanceof RunnableTreeNode)
				this.updateTestCountLabels(parent, false, direction);
		}
	}

	public suiteDiscoveredConditional(dartCodeDebugSessionID: string | undefined, suitePath: string): SuiteData {
		return this.suites.getForPath(suitePath) ?? this.suiteDiscovered(dartCodeDebugSessionID, suitePath);
	}

	public suiteDiscovered(dartCodeDebugSessionID: string | undefined, suitePath: string): SuiteData {
		const [suite] = this.getOrCreateSuite(suitePath);
		this.updateNode({ node: suite.node });

		this.testEventListeners.forEach((l) => l.suiteDiscovered(dartCodeDebugSessionID, suite.node));

		return suite;
	}

	/**
	 * Handles when a suite is discovered during a test run.
	 *
	 * This is similar to suiteDiscovered, however that method fires also when a suite is discovered
	 * statically, whereas this is specifically when it's discovered as part of a test run (eg. from
	 * a pkg:test JSON notification).
	 */
	public suiteStarted(dartCodeDebugSessionID: string, suitePath: string): SuiteData {
		const [suite] = this.getOrCreateSuite(suitePath);
		this.updateNode({ node: suite.node });

		this.testEventListeners.forEach((l) => l.suiteStarted(dartCodeDebugSessionID, suite.node));

		return suite;
	}

	public groupDiscovered(dartCodeDebugSessionID: string, suitePath: string, source: TestSource, groupID: number, groupName: string | undefined, parentID: number | undefined, groupPath: string | undefined, range: Range | undefined, _hasStarted = false, nameSegments?: TestNameSegment[]): GroupNode {
		groupPath ??= suitePath;
		const suite = this.suites.getForPath(suitePath)!;
		const existingGroup = suite.reuseMatchingGroup(groupName);
		const oldParent = existingGroup?.parent;
		let parent: SuiteNode | GroupNode = this.getParentNode(suite, dartCodeDebugSessionID, parentID);

		// If we're a dynamic test/group, we should be re-parented under the dynamic node that came from
		// the analyzer.
		if (groupName && source === TestSource.Result)
			parent = this.findMatchingDynamicNode(parent, groupName, true) ?? parent;

		const groupNode = existingGroup ?? new GroupNode(suite, parent, groupName, groupPath, range);

		suite.storeGroup(dartCodeDebugSessionID, groupID, groupNode);

		if (existingGroup) {
			groupNode.parent = parent;
			groupNode.name = groupName;
			groupNode.path = groupPath;
			if (range)
				groupNode.range = range;
			// Promote reused runtime nodes to Outline ownership so subsequent Outline edits can update/prune them.
			if (source === TestSource.Outline)
				groupNode.testSource = TestSource.Outline;
		} else {
			groupNode.testSource = source;
		}
		if (source === TestSource.Outline)
			this.setOutlineDynamicName(groupNode, groupName, nameSegments);

		this.markAsNotDeleted(groupNode);

		this.updateParentChildren(groupNode, parent, oldParent);
		this.setupRangeTracking(groupNode, source, range, groupPath);

		this.testEventListeners.forEach((l) => l.groupDiscovered(dartCodeDebugSessionID, groupNode));

		return groupNode;
	}

	public testDiscovered(dartCodeDebugSessionID: string, suitePath: string, source: TestSource, testID: number, testName: string | undefined, groupID: number | undefined, testPath: string | undefined, range: Range | undefined, startTime: number | undefined, hasStarted = false, nameSegments?: TestNameSegment[]): TestNode {
		testPath ??= suitePath;
		const suite = this.suites.getForPath(suitePath)!;
		const existingTest = suite.reuseMatchingTest(testName);
		const oldParent = existingTest?.parent;
		const baseParent: TreeNode = this.getParentNode(suite, dartCodeDebugSessionID, groupID);
		const testNode = existingTest ?? new TestNode(suite, baseParent, testName, testPath, range);
		// Assign baseParent and name before checking isSynthetic, since super.label strips the parent prefix.
		testNode.parent = baseParent;
		testNode.name = testName;

		// If we're a dynamic test/group, we should be re-parented under the dynamic node that came from
		// the analyzer. Exclude synthetic tests such as (loading), (setUpAll), and (tearDownAll).
		const parent = testName && source === TestSource.Result && !testNode.isSynthetic
			? this.findMatchingDynamicNode(baseParent, testName, false) ?? baseParent
			: baseParent;
		testNode.parent = parent;

		suite.storeTest(dartCodeDebugSessionID, testID, testNode);

		if (existingTest) {
			testNode.path = testPath;
			// Promote reused runtime nodes to Outline ownership before updating ranges so
			// range propagation and subsequent Outline pruning apply to them.
			if (source === TestSource.Outline)
				testNode.testSource = TestSource.Outline;
			this.updateTestNodeRange(testNode, range);
		} else {
			testNode.testSource = source;
		}
		if (source === TestSource.Outline)
			this.setOutlineDynamicName(testNode, testName, nameSegments);

		this.markAsNotDeleted(testNode);
		testNode.testStartTime = startTime;

		if (hasStarted) {
			// Clear any test output from previous runs.
			testNode.outputEvents.length = 0;
			testNode.status = TestStatus.Running;
			testNode.hidden = false;
		}

		this.updateParentChildren(testNode, parent, oldParent);
		this.setupRangeTracking(testNode, source, range, testPath);

		if (hasStarted && dartCodeDebugSessionID)
			this.testEventListeners.forEach((l) => l.testStarted(dartCodeDebugSessionID, testNode));

		return testNode;
	}

	/** Resolves a group/test parent node by protocol ID, falling back to the suite node. */
	private getParentNode(suite: SuiteData, sessionID: string, parentID: number | undefined): SuiteNode | GroupNode {
		return (parentID !== undefined ? suite.getMyGroup(sessionID, parentID) : undefined) ?? suite.node;
	}

	/**
	 * Updates parent-child arrays when `node` is attached to `parent`, removing it from `oldParent`
	 * if its parent changed, and notifies listeners in the required order.
	 */
	private updateParentChildren(node: GroupNode | TestNode, parent: TreeNode, oldParent: TreeNode | undefined): void {
		// Remove from old parent if required.
		const previousParent = oldParent && oldParent !== parent ? oldParent : undefined;
		if (previousParent) {
			const index = previousParent.children.indexOf(node);
			if (index !== -1)
				previousParent.children.splice(index, 1);
		}

		// Push to new parent if required.
		if (!parent.children.includes(node))
			parent.children.push(node);

		// Emit with previousParent before refreshing previousParent so listeners remove the moved item first.
		this.updateNode({ node, previousParent });
		if (previousParent)
			this.updateNode({ node: previousParent });
	}

	/**
	 * Updates `testNode`'s range and, when live range tracking is disabled on an Outline node,
	 * updates matching Result children so they do not drift away from the Outline location.
	 */
	private updateTestNodeRange(testNode: TestNode, range: Range | undefined): void {
		if (!range)
			return;

		const originalRange = testNode.range;
		testNode.range = range;

		// If we're an Outline node being updated without live range tracking, and we have Result
		// children that had the same range as us, they should be updated too, so Result nodes do not
		// drift away from the location over time.
		if (this.config.dynamicTestTracking || testNode.testSource !== TestSource.Outline)
			return;

		for (const child of testNode.children) {
			if (child.testSource === TestSource.Result && (!child.range || (originalRange && rangesEqual(child.range, originalRange))))
				child.range = range;
		}
	}

	private setOutlineDynamicName(node: TreeNode, name: string | undefined, nameSegments: TestNameSegment[] | undefined): void {
		node.nameSegments = nameSegments;
		node.hasDynamicName = nameSegments
			? nameSegments.some((segment) => segment.isDynamic)
			: Boolean(name && dartInterpolationPattern.test(name));
	}

	/**
	 * If a runtime group whose local name evaluated to `""` (for example `group('$suffix', ...)`
	 * when `suffix` is empty) matches a dynamically-named Outline `GroupNode` under `parentID`
	 * at the same file and start position, binds `groupID` to that Outline node without adding a
	 * blank runtime child group so descendants attach directly under the dynamic group.
	 */
	public bindDynamicOutlineGroupByLocation(
		dartCodeDebugSessionID: string,
		suitePath: string,
		groupID: number,
		groupName: string,
		parentID: number | undefined,
		groupPath: string,
		start: Position,
	): GroupNode | undefined {
		const suite = this.suites.getForPath(suitePath);
		if (!suite)
			return undefined;

		const parent = this.getParentNode(suite, dartCodeDebugSessionID, parentID);
		const targetUri = uriComparisonString(URI.file(groupPath));
		const matchedGroup = parent.children.find((child): child is GroupNode =>
			child instanceof GroupNode
			&& child.range?.start.line === start.line
			&& child.range.start.character === start.character
			&& uriComparisonString(URI.file(child.path)) === targetUri
			&& this.matchesDynamicOutlineNode(child, groupName),
		);
		if (!matchedGroup)
			return undefined;

		suite.storeGroup(dartCodeDebugSessionID, groupID, matchedGroup);
		this.markAsNotDeleted(matchedGroup);
		return matchedGroup;
	}

	/** Returns whether `node` is a dynamically-named Outline node whose pattern matches `name`. */
	private matchesDynamicOutlineNode(node: GroupNode | TestNode, name: string): boolean {
		if (node.testSource !== TestSource.Outline || !node.hasDynamicName || !node.name)
			return false;
		const regex = new RegExp(makeRegexForTests([{ isDynamic: node.hasDynamicName, segments: node.nameSegments, name: node.name, isGroup: false, position: undefined }]));
		return regex.test(name);
	}

	/**
	 * Find a matching node in 'parent' that might be a node for a dynamic test/group that name is
	 * an instance of.
	 */
	private findMatchingDynamicNode(parent: TreeNode, name: string, isGroup: true): GroupNode | undefined;
	private findMatchingDynamicNode(parent: TreeNode, name: string, isGroup: false): TestNode | undefined;
	private findMatchingDynamicNode(parent: TreeNode, name: string, isGroup: boolean): GroupNode | TestNode | undefined {
		const nodeClass = isGroup ? GroupNode : TestNode;
		const children = parent.children;
		// An exact match of the *same kind* takes precedence over dynamic nodes.
		if (children.some((child) => child instanceof nodeClass && child.name === name))
			return;

		for (const child of children) {
			if (child instanceof nodeClass && this.matchesDynamicOutlineNode(child, name))
				return child;
		}
	}

	/**
	 * If this node is from a result, track its location so we can keep it up-to-date as the user edits the file.
	 */
	private setupRangeTracking(node: GroupNode | TestNode, source: TestSource, range: Range | undefined, nodePath: string | undefined): void {
		// Dispose any previous tracker, because we may create a new one below if this new
		// location needs tracking.
		node.dispose();

		if (!range || !nodePath || !this.config.dynamicTestTracking)
			return;

		if (source !== TestSource.Result || node.testSource !== TestSource.Result)
			return;

		let isDisposed = false;
		let resolvedTracker: IAmDisposable | undefined;
		node.rangeTracker = {
			dispose: () => {
				isDisposed = true;
				resolvedTracker?.dispose();
			},
		};

		void this.rangeTracker.trackRangeForUri(
			URI.file(nodePath),
			range,
			(newRange) => {
				if (isDisposed)
					return;
				if (newRange) {
					node.range = newRange;
					this.updateNode({ node });
				} else {
					const parent = node.parent;
					this.removeNode(node);
					if (parent instanceof RunnableTreeNode)
						this.updateTestCountLabels(parent, false, "UP");
				}
			},
		).then(
			(tracker) => {
				if (isDisposed)
					tracker.dispose();
				else
					resolvedTracker = tracker;
			},
			(e) => this.logger.error(e),
		);
	}

	public testDone(dartCodeDebugSessionID: string, suitePath: string, testID: number, result: "skipped" | "success" | "failure" | "error" | undefined, endTime: number | undefined, hidden = false): void {
		const suite = this.suites.getForPath(suitePath);
		const testNode = suite?.getCurrentTest(dartCodeDebugSessionID, testID);
		if (!testNode)
			return;

		testNode.hidden = hidden;

		if (result === "skipped") {
			testNode.status = TestStatus.Skipped;
		} else if (result === "success") {
			testNode.status = TestStatus.Passed;
		} else if (result === "failure") {
			testNode.status = TestStatus.Failed;
		} else if (result === "error")
			testNode.status = TestStatus.Failed;
		else {
			testNode.status = TestStatus.Unknown;
		}
		if (endTime && testNode.testStartTime) {
			testNode.duration = endTime - testNode.testStartTime;
			testNode.description = ``;
			// Don't clear this, as concurrent runs will overwrite each
			// other and then we'll get no time at the end.
			// testNode.testStartTime = undefined;
		}

		this.updateTestCountLabels(testNode, true, "UP");

		if (dartCodeDebugSessionID)
			this.testEventListeners.forEach((l) => l.testDone(dartCodeDebugSessionID, testNode, result));
	}

	public suiteDone(dartCodeDebugSessionID: string | undefined, suitePath: string): void {
		const suite = this.suites.getForPath(suitePath);
		if (!suite)
			return;

		// TODO: Some notification that things are complete?
		// TODO: Maybe a progress bar during the run?

		this.removeAllPotentiallyDeletedNodes(suite, TestSource.Result);

		// Anything marked as running should be set back to Unknown
		suite.getAllTests().filter((t) => t.status === TestStatus.Running).forEach((t) => {
			t.status = TestStatus.Unknown;
			if (t.isSyntheticLoadingTest)
				t.hidden = true;
			this.updateNode({ node: t });
		});

		this.updateSuiteTestCountLabels(suite, false);

		if (dartCodeDebugSessionID)
			this.testEventListeners.forEach((l) => l.suiteDone(dartCodeDebugSessionID, suite.node));
	}

	public testOutput(dartCodeDebugSessionID: string, suitePath: string, testID: number, message: string) {
		const test = this.suites.getForPath(suitePath)?.getCurrentTest(dartCodeDebugSessionID, testID);

		if (test)
			this.testEventListeners.forEach((l) => l.testOutput(dartCodeDebugSessionID, test, message));
	}

	public testErrorOutput(dartCodeDebugSessionID: string, suitePath: string, testID: number, isFailure: boolean, message: string, stack: string) {
		const test = this.suites.getForPath(suitePath)?.getCurrentTest(dartCodeDebugSessionID, testID);

		if (test)
			this.testEventListeners.forEach((l) => l.testErrorOutput(dartCodeDebugSessionID, test, message, isFailure, stack));
	}

	private removeNode(node: TreeNode) {
		// Skip already-detached group/test nodes (for example, descendants already removed with an ancestor).
		if ((node instanceof GroupNode || node instanceof TestNode) && !node.parent)
			return;

		const parent = node.parent;
		if (parent) {
			const index = parent.children.indexOf(node);
			if (index > -1)
				parent.children.splice(index, 1);
		}
		// Emit removal before detaching so disposeSubtree and listeners (such as VsCodeTestController)
		// can still inspect node.parent and node.children.
		this.updateNode({ node, nodeWasRemoved: true });
		this.detachSubtree(node);
	}

	/** Detaches `node` and all of its descendants from the tree and removes them from `SuiteData` indexes. */
	private detachSubtree(node: TreeNode): void {
		for (const child of node.children)
			this.detachSubtree(child);
		node.children.length = 0;

		if (node instanceof GroupNode || node instanceof TestNode)
			node.suiteData.dropNode(node);

		if (node instanceof RunnableTreeNode)
			node.parent = undefined;
	}
}

export class SuiteData {
	public readonly node: SuiteNode;
	private readonly groupsById = new Map<string, GroupNode>();
	private readonly groupsByName = new Map<string, GroupNode>();
	private readonly testsById = new Map<string, TestNode>();
	private readonly testsByName = new Map<string, TestNode>();
	private readonly idsByNode = new WeakMap<GroupNode | TestNode, Set<string>>();

	/**
	 * A flag set when a suite starts running that indicates whether the entire suite was being run or not.
	 *
	 * Only in the case that we know the entire suite is being run should we enqueue the entire suite
	 * if we were not run from the VS Code test explorer.
	 *
	 * Eg., when a user hits F5 to run a whole file, we want to show all tests as queued. But if they are
	 * only running a subset, without knowing which subset, we cannot.
	 * https://github.com/Dart-Code/Dart-Code/issues/6091
	 * https://github.com/Dart-Code/Dart-Code/issues/5928
	 */
	public isRunningWholeSuite = false;
	public readonly path: string;

	constructor(suitePath: string, parent: ProjectNode | WorkspaceFolderNode | undefined) {
		this.path = suitePath;
		this.node = new SuiteNode(this, parent);
	}

	private static unnamedItemMarker = "<!!!###unnamed-test-item###!!!>";

	public getAllGroups(): GroupNode[] {
		// We need to uniq() these because we store values in the map from
		// other runs so that concurrent runs can look up parent nodes from
		// their own IDs.
		return uniq([...this.groupsById.values()]);
	}
	public getAllTests(): TestNode[] {
		// We need to uniq() these because we store values in the map from
		// other runs so that concurrent runs can look up parent nodes from
		// their own IDs.
		return uniq([...this.testsById.values()]);
	}
	public getCurrentTest(sessionID: string, id: number) {
		return this.testsById.get(`${sessionID}_${id}`);
	}
	public getMyGroup(sessionID: string, id: number): GroupNode | undefined {
		return this.groupsById.get(`${sessionID}_${id}`);
	}
	public storeGroup(sessionID: string, groupID: number, node: GroupNode) {
		return this.storeNode(this.groupsById, this.groupsByName, sessionID, groupID, node);
	}
	public storeTest(sessionID: string, testID: number, node: TestNode) {
		return this.storeNode(this.testsById, this.testsByName, sessionID, testID, node);
	}
	/** Removes `node` from the suite's ID and name lookup indexes. */
	public dropNode(node: GroupNode | TestNode): void {
		if (node instanceof GroupNode)
			this.dropNodeFromMaps(this.groupsById, this.groupsByName, node);
		else
			this.dropNodeFromMaps(this.testsById, this.testsByName, node);
	}
	private storeNode<T extends GroupNode | TestNode>(
		byId: Map<string, T>,
		byName: Map<string, T>,
		sessionID: string,
		id: number,
		node: T,
	) {
		const idKey = `${sessionID}_${id}`;
		const previous = byId.get(idKey);
		if (previous && previous !== node)
			this.idsByNode.get(previous)?.delete(idKey);

		let ids = this.idsByNode.get(node);
		if (!ids) {
			ids = new Set<string>();
			this.idsByNode.set(node, ids);
		}
		ids.add(idKey);

		byName.set(node.name ?? SuiteData.unnamedItemMarker, node);
		return byId.set(idKey, node);
	}
	private dropNodeFromMaps<T extends GroupNode | TestNode>(
		byId: Map<string, T>,
		byName: Map<string, T>,
		node: T,
	): void {
		const nameKey = node.name ?? SuiteData.unnamedItemMarker;
		if (byName.get(nameKey) === node)
			byName.delete(nameKey);

		const ids = this.idsByNode.get(node);
		if (ids) {
			for (const id of ids) {
				if (byId.get(id) === node)
					byId.delete(id);
			}
			this.idsByNode.delete(node);
		}
	}
	public reuseMatchingGroup(groupName: string | undefined): GroupNode | undefined {
		return this.groupsByName.get(groupName ?? SuiteData.unnamedItemMarker);
	}
	public reuseMatchingTest(testName: string | undefined): TestNode | undefined {
		return this.testsByName.get(testName ?? SuiteData.unnamedItemMarker);
	}
}

export interface TestEventListener {
	suiteStarted(sessionID: string, node: SuiteNode): void;
	suiteDiscovered(sessionID: string | undefined, node: SuiteNode): void;
	groupDiscovered(sessionID: string | undefined, node: GroupNode): void;
	testDiscovered(sessionID: string | undefined, node: TestNode): void;
	testStarted(sessionID: string, node: TestNode): void;
	testOutput(sessionID: string, node: TestNode, message: string): void;
	testErrorOutput(sessionID: string, node: TestNode, message: string, isFailure: boolean, stack: string): void;
	testDone(sessionID: string, node: TestNode, result: "skipped" | "success" | "failure" | "error" | undefined): void;
	suiteDone(sessionID: string, node: SuiteNode): void;
}

export enum TestSource {
	Outline,
	Result,
}
