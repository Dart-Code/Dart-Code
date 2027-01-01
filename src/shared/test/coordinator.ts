import * as path from "path";
import { URI } from "vscode-uri";
import { Outline } from "../analysis/lsp/custom_protocol";
import { isWin } from "../constants";
import { TestStatus } from "../enums";
import { IAmDisposable, Logger, Range } from "../interfaces";
import { ErrorNotification, GroupNotification, Notification, PrintNotification, SuiteNotification, TestDoneNotification, TestItem, TestStartNotification } from "../test_protocol";
import { disposeAll } from "../utils";
import { DocumentCache } from "../utils/document_cache";
import { forceWindowsDriveLetterToUppercase, forceWindowsDriveLetterToUppercaseInUriString, fsPath, normalizeSlashes, uriComparisonString } from "../utils/fs";
import { TestOutlineVisitor } from "../utils/outline";
import { isSetupOrTeardownTestName, isSuiteLoadTest, suiteLoadTestName } from "../utils/test";
import { SuiteData, TestModel, TestNode, TestSource } from "./test_model";

/** Handles results from a test debug session and provides them to the test model. */
export class TestSessionCoordinator implements IAmDisposable {
	private disposables: IAmDisposable[] = [];

	/**
	 * A link between a suite path and the debug session ID that owns it, so we can ensure
	 * it is correctly ended when the debug session ends, even if we don't get the correct
	 * end events.
	 */
	private readonly owningDebugSessions = new DocumentCache<{ debugSessionID: string, suitePath: string }>();

	/** For a given debug session, lookups by IDs to get back to the suite. */
	private debugSessionLookups: Record<string, {
		cwd: string | undefined,
		suiteForID: Record<string, SuiteData | undefined>,
		suiteForTestID: Record<string, SuiteData | undefined>,
	} | undefined> = {};

	/**
	 * A link between a suite path and a visitor for visiting its latest outline data.
	 * This data is refreshed when a test suite starts running.
	 */
	private readonly suiteOutlineVisitors = new DocumentCache<TestOutlineVisitor>();

	/**
	 * For each debug session ID, stores raw `package:test` names for non-root groups so nested unnamed
	 * groups (whose prefixed name equals `${parentRawName} `) can be recognized as phantom groups.
	 */
	private groupRawNames: Record<string, Map<number, string> | undefined> = {};

	/**
	 * For each debug session ID, stores a mapping of phantom (empty) groups and their parent IDs so we can
	 * jump over them.
	 */
	private phantomGroupParents: Record<string, Map<number, number | null> | undefined> = {};

	constructor(private readonly logger: Logger, private readonly data: TestModel, private readonly fileTracker: { getOutlineFor(uri: URI): Outline | undefined }) { }

	/**
	 * Returns the lookup state for `dartCodeDebugSessionID`, creating it if absent and recording
	 * a normalized `cwd` when supplied.
	 */
	private getOrCreateSessionLookup(dartCodeDebugSessionID: string, cwd?: string) {
		const normalizedCwd = cwd ? this.normalizePath(cwd) : undefined;
		const lookup = this.debugSessionLookups[dartCodeDebugSessionID] ??= {
			cwd: normalizedCwd,
			suiteForID: {},
			suiteForTestID: {},
		};
		if (normalizedCwd)
			lookup.cwd = normalizedCwd;
		return lookup;
	}

	public handleDebugSessionStart(debugSessionID: string, dartCodeDebugSessionID: string | undefined, cwd: string | undefined) {
		dartCodeDebugSessionID ??= `untagged-session-${debugSessionID}`;
		this.getOrCreateSessionLookup(dartCodeDebugSessionID, cwd);
	}

	public handleDebugSessionCustomEvent(debugSessionID: string, dartCodeDebugSessionID: string | undefined, event: string, body?: unknown, cwd?: string) {
		dartCodeDebugSessionID ??= `untagged-session-${debugSessionID}`;
		if (event === "dart.testNotification") {
			// Record cwd from the custom event session before normalizing because VS Code can deliver
			// custom events before onDidStartDebugSession (https://github.com/microsoft/vscode/issues/71651).
			this.getOrCreateSessionLookup(dartCodeDebugSessionID, cwd);
			try {
				this.handleNotification(debugSessionID, dartCodeDebugSessionID, body as Notification);
			} catch (e) {
				this.logger.error(e);
			}
		}
	}

	public handleDebugSessionEnd(debugSessionID: string, dartCodeDebugSessionID: string | undefined) {
		dartCodeDebugSessionID ??= `untagged-session-${debugSessionID}`;

		// Get the suite paths that have us as the owning debug session.
		const suitePaths = [...this.owningDebugSessions.values()]
			.filter((entry) => entry.debugSessionID === debugSessionID)
			.map((entry) => entry.suitePath);

		// End them all and remove from the lookups.
		for (const suitePath of suitePaths) {
			this.owningDebugSessions.deleteForPath(suitePath);
			this.suiteOutlineVisitors.deleteForPath(suitePath);
			this.handleSuiteEnd(dartCodeDebugSessionID, suitePath);
		}

		delete this.debugSessionLookups[dartCodeDebugSessionID];
		delete this.groupRawNames[dartCodeDebugSessionID];
		delete this.phantomGroupParents[dartCodeDebugSessionID];
	}

	public handleNotification(debugSessionID: string, dartCodeDebugSessionID: string, evt: Notification): void {
		evt = this.normalizeNotification(dartCodeDebugSessionID, evt);
		switch (evt.type) {
			// We won't get notifications that aren't directly tied to Suites because
			// of how the DA works.
			// case "start":
			// 	this.handleStartNotification(evt as StartNotification);
			// 	break;
			// We won't get notifications that aren't directly tied to Suites because
			// of how the DA works.
			// case "allSuites":
			// 	this.handleAllSuitesNotification(evt as AllSuitesNotification);
			// 	break;
			case "suite":
				this.handleSuiteNotification(debugSessionID, dartCodeDebugSessionID, evt as SuiteNotification);
				break;
			case "testStart":
				this.handleTestStartNotification(dartCodeDebugSessionID, evt as TestStartNotification);
				break;
			case "testDone":
				this.handleTestDoneNotification(dartCodeDebugSessionID, evt as TestDoneNotification);
				break;
			case "group":
				this.handleGroupNotification(dartCodeDebugSessionID, evt as GroupNotification);
				break;
			// We won't get notifications that aren't directly tied to Suites because
			// of how the DA works.
			// case "done":
			// 	this.handleDoneNotification(suite, evt as DoneNotification);
			// 	break;
			case "print":
				this.handlePrintNotification(dartCodeDebugSessionID, evt as PrintNotification);
				break;
			case "error":
				this.handleErrorNotification(dartCodeDebugSessionID, evt as ErrorNotification);
				break;
		}
	}

	private normalizePath(p: string): string {
		return forceWindowsDriveLetterToUppercase(isWin ? normalizeSlashes(p) : p);
	}

	public normalizeNotification(dartCodeDebugSessionID: string, evt: Notification) {
		switch (evt.type) {
			case "suite": {
				const event = evt as SuiteNotification;
				// pkg:test's suite paths can be either relative or absolute, but we expect them to always be absolute
				// so fix them up before we do anything else.
				const cwd = this.debugSessionLookups[dartCodeDebugSessionID]?.cwd;
				const pathModule = isWin ? path.win32 : path;
				const absolutePath = !pathModule.isAbsolute(event.suite.path) && cwd ? pathModule.join(cwd, event.suite.path) : event.suite.path;
				// HACK: Handle paths with wrong slashes and lowercase drive letters.
				// https://github.com/Dart-Code/Dart-Code/issues/4441
				const suitePath = this.normalizePath(absolutePath);
				return suitePath === event.suite.path ? event : { ...event, suite: { ...event.suite, path: suitePath } };
			}
			case "testStart": {
				const event = evt as TestStartNotification;
				const test = this.normalizeTestItem(event.test);
				return test === event.test ? event : { ...event, test };
			}
			case "group": {
				const event = evt as GroupNotification;
				const group = this.normalizeTestItem(event.group);
				return group === event.group ? event : { ...event, group };
			}
			default:
				return evt;
		}
	}

	private normalizeTestItem<T extends TestItem>(item: T): T {
		const url = item.url ? forceWindowsDriveLetterToUppercaseInUriString(item.url) : item.url;
		const rootUrl = item.root_url ? forceWindowsDriveLetterToUppercaseInUriString(item.root_url) : item.root_url;
		return url === item.url && rootUrl === item.root_url ? item : { ...item, root_url: rootUrl, url }; // eslint-disable-line camelcase
	}

	private handleSuiteNotification(debugSessionID: string, dartCodeDebugSessionID: string, evt: SuiteNotification) {
		const lookup = this.getOrCreateSessionLookup(dartCodeDebugSessionID);

		const suiteData = this.data.suiteDiscovered(dartCodeDebugSessionID, evt.suite.path);
		this.owningDebugSessions.setForPath(suiteData.path, { debugSessionID, suitePath: suiteData.path });

		// As well as forcing discovery, we know this suite is running.
		this.data.suiteStarted(dartCodeDebugSessionID, suiteData.path);

		lookup.suiteForID[evt.suite.id] = suiteData;

		// Also capture the test nodes from the outline so that we can look up the full range for a test (instead of online its line/col)
		// to provide to VS Code to better support "run test at cursor".
		this.captureTestOutlne(suiteData.path);
	}

	private captureTestOutlne(suitePath: string) {
		const visitor = new TestOutlineVisitor(this.logger, suitePath);
		this.suiteOutlineVisitors.setForPath(suitePath, visitor);
		const outline = this.fileTracker.getOutlineFor(URI.file(suitePath));
		if (outline)
			visitor.visit(outline);
	}

	private handleTestStartNotification(dartCodeDebugSessionID: string, evt: TestStartNotification) {
		const suite = this.debugSessionLookups[dartCodeDebugSessionID]!.suiteForID[evt.test.suiteID];
		if (!suite) {
			this.logger.warn(`Could not find suite ${evt.test.suiteID} for session ${dartCodeDebugSessionID}`);
			return;
		}
		this.debugSessionLookups[dartCodeDebugSessionID]!.suiteForTestID[evt.test.id] = suite;

		// Rename suite load tests from "loading /path/to/test.dart" to "(loading)".
		const testName = isSuiteLoadTest(evt.test)
			? suiteLoadTestName
			: evt.test.name;

		const rawGroupID = evt.test.groupIDs?.length ? evt.test.groupIDs[evt.test.groupIDs.length - 1] : undefined;
		const groupID = this.getRealGroupId(dartCodeDebugSessionID, rawGroupID);
		// Prefer the raw runtime group name so tests inside a dynamic group bound by location
		// (where the model node name still contains `$...`) still strip the real runtime prefix.
		// Check `!== undefined` because a top-level dynamic group evaluating to `""` is falsy.
		const rawGroupName = rawGroupID !== undefined ? this.groupRawNames[dartCodeDebugSessionID]?.get(rawGroupID) : undefined;
		const groupName = rawGroupName ?? (groupID !== undefined ? suite.getMyGroup(dartCodeDebugSessionID, groupID)?.name : undefined);
		const localTestName = groupName !== undefined && testName?.startsWith(`${groupName} `)
			? testName.slice(groupName.length + 1)
			: testName;

		const { path: testPath, line, character } = this.getLocation(evt.test, isSetupOrTeardownTestName(localTestName));

		const range = this.getRangeForNode(suite, testPath, line, character);

		this.data.testDiscovered(dartCodeDebugSessionID, suite.path, TestSource.Result, evt.test.id, testName, groupID, testPath, range, evt.time, true);
	}

	/**
	 * We prefer the root location (the location inside the executed test suite) for normal tests, but for
	 * setup/tearDown we want to consider them in their actual locations so that failures will be attributed
	 * to them correctly.
	 * https://github.com/Dart-Code/Dart-Code/issues/4681#issuecomment-1671191742
	 */
	private getLocation(item: TestItem, isSetupOrTeardown = false): { path?: string, line?: number, character?: number } {
		const { url, line, character } = !isSetupOrTeardown && item.root_url && item.root_line && item.root_column
			? { url: item.root_url, line: item.root_line, character: item.root_column }
			: { url: item.url, line: item.line, character: item.column };

		// If we don't have a file URI and line/column, don't use any.
		if (!url?.startsWith("file:") || !line || !character)
			return {};

		const filePath = fsPath(URI.parse(url));
		if (!filePath)
			return {};

		return { path: filePath, line, character };
	}

	/** Looks up the suite and current test node for `testID` in `dartCodeDebugSessionID`, logging a warning if either is missing. */
	private getSuiteAndTest(dartCodeDebugSessionID: string, testID: number): { suite: SuiteData, test: TestNode } | undefined {
		const suite = this.debugSessionLookups[dartCodeDebugSessionID]?.suiteForTestID[testID];
		if (!suite) {
			this.logger.warn(`Could not find suite for test ${testID} for session ${dartCodeDebugSessionID}`);
			return;
		}

		const test = suite.getCurrentTest(dartCodeDebugSessionID, testID);
		if (!test) {
			this.logger.warn(`Could not find test ${testID} for session ${dartCodeDebugSessionID}`);
			return;
		}

		return { suite, test };
	}

	private handleTestDoneNotification(dartCodeDebugSessionID: string, evt: TestDoneNotification) {
		const suiteAndTest = this.getSuiteAndTest(dartCodeDebugSessionID, evt.testID);
		if (!suiteAndTest)
			return;
		const { suite, test } = suiteAndTest;

		const result = evt.skipped ? "skipped" : evt.result;
		// Only hide synthetic "(loading)" tests when evt.hidden is true; passing (setUpAll) and
		// (tearDownAll) nodes remain in the tree (and vs.TestRun) for navigation and gutter/status icons,
		// while TestModel excludes them from suite/group [X/Y passed] counts.
		const hide = evt.hidden && test.isSyntheticLoadingTest;
		this.data.testDone(dartCodeDebugSessionID, suite.path, evt.testID, result, evt.time, hide);
	}

	private handleGroupNotification(dartCodeDebugSessionID: string, evt: GroupNotification) {
		const groupID = evt.group.id;
		const groupName = evt.group.name;
		const parentID = evt.group.parentID ?? undefined;
		const groupRawNames = dartCodeDebugSessionID
			? (this.groupRawNames[dartCodeDebugSessionID] ??= new Map<number, string>())
			: undefined;
		const parentRawName = parentID !== undefined ? groupRawNames?.get(parentID) : undefined;
		// `package:test` prefixes child names with `${parentName} ` for non-root groups, so a nested
		// `group('', ...)` arrives as `" "` or `"<parentName> "` rather than `""`.
		const isPhantomGroup = !groupName || (parentRawName !== undefined && groupName === `${parentRawName} `);

		// Skip recording a prefix for the implicit root group (`parentID == null` with empty name), because
		// `package:test` does not prefix top-level child names with a leading space.
		if (groupRawNames && groupName !== undefined && (parentID !== undefined || groupName))
			groupRawNames.set(groupID, groupName);

		// Skip phantom groups.
		if (isPhantomGroup) {
			// If a non-root dynamic group (for example `group('$suffix', ...)`) evaluates to `""` at
			// runtime, bind its ID directly to the matching dynamic Outline group by declaration location
			// instead of eliding it so descendants still roll up under that group without a blank row.
			if (dartCodeDebugSessionID && parentID !== undefined && groupName !== undefined) {
				const suite = this.debugSessionLookups[dartCodeDebugSessionID]?.suiteForID[evt.group.suiteID];
				if (suite) {
					const { path: groupPath, line, character } = this.getLocation(evt.group);
					if (groupPath && line && character && this.data.bindDynamicOutlineGroupByLocation(
						dartCodeDebugSessionID,
						suite.path,
						groupID,
						groupName,
						this.getRealGroupId(dartCodeDebugSessionID, parentID),
						groupPath,
						{ line: line - 1, character: character - 1 },
					))
						return;
				}
			}

			if (dartCodeDebugSessionID) {
				const mapping = this.phantomGroupParents[dartCodeDebugSessionID] ??= new Map<number, number | null>();
				mapping.set(groupID, evt.group.parentID ?? null); // Null signifies top-level.
			}
			return;
		}

		const suite = this.debugSessionLookups[dartCodeDebugSessionID]?.suiteForID[evt.group.suiteID];
		if (!suite) {
			this.logger.warn(`Could not find suite ${evt.group.suiteID} for session ${dartCodeDebugSessionID}`);
			return;
		}

		const { path: groupPath, line, character } = this.getLocation(evt.group);

		const range = this.getRangeForNode(suite, groupPath, line, character);
		this.data.groupDiscovered(dartCodeDebugSessionID, suite.path, TestSource.Result, groupID, evt.group.name, this.getRealGroupId(dartCodeDebugSessionID, parentID), groupPath, range, true);
	}

	/** Walks `phantomGroupParents` to resolve `groupID` to the nearest non-phantom ancestor ID (or `undefined` for suite root). */
	private getRealGroupId(dartCodeDebugSessionID: string, groupID: number | undefined): number | undefined {
		if (groupID === undefined)
			return undefined;
		const mapping = dartCodeDebugSessionID ? this.phantomGroupParents[dartCodeDebugSessionID] : undefined;
		if (!mapping)
			return groupID;

		const visited = new Set<number>();
		let currentID: number | null | undefined = groupID;
		while (currentID !== undefined && currentID !== null && mapping.has(currentID)) {
			if (visited.has(currentID)) {
				this.logger.warn(`Detected cyclic phantom group parent mapping for group ${currentID} in session ${dartCodeDebugSessionID}`);
				return undefined;
			}
			visited.add(currentID);
			currentID = mapping.get(currentID);
		}

		// Null is a special value that means top-level (undefined).
		return currentID ?? undefined;
	}

	private handleSuiteEnd(dartCodeDebugSessionID: string | undefined, suitePath: string) {
		this.data.suiteDone(dartCodeDebugSessionID, suitePath);
	}

	private handlePrintNotification(dartCodeDebugSessionID: string, evt: PrintNotification) {
		// Drop print events that are just solo-skip messages, because they can be very noisy.
		// https://github.com/Dart-Code/Dart-Code/issues/5938
		if (evt.messageType === "skip" && evt.message === 'Skip: does not have "solo"')
			return;

		const suiteAndTest = this.getSuiteAndTest(dartCodeDebugSessionID, evt.testID);
		if (!suiteAndTest)
			return;
		const { suite, test } = suiteAndTest;

		test.outputEvents.push(evt);
		this.data.testOutput(dartCodeDebugSessionID, suite.path, evt.testID, evt.message);
	}

	private handleErrorNotification(dartCodeDebugSessionID: string, evt: ErrorNotification) {
		const suiteAndTest = this.getSuiteAndTest(dartCodeDebugSessionID, evt.testID);
		if (!suiteAndTest)
			return;
		const { suite, test } = suiteAndTest;

		// Flutter emits an error when tests fail which when reported to the VS Code API will result in not-so-useful text
		// in the Test Error Peek window, so we suppress messages that match this pattern.
		const pattern = new RegExp(`
Test failed. See exception logs above.
The test description was: .*
`.trim());
		if (pattern.test(evt.error.trim()))
			return;

		test.outputEvents.push(evt);
		this.data.testErrorOutput(dartCodeDebugSessionID, suite.path, evt.testID, evt.isFailure, evt.error, evt.stackTrace);
		// If a synthetic test ((loading), (setUpAll), or (tearDownAll)) emits an out-of-band error
		// after its initial passing testDone completed (for example an unawaited Future), package:test
		// does not emit a second testDone, so synthesize testDone now to report the failure.
		if (test.isSynthetic && test.status === TestStatus.Passed)
			this.data.testDone(dartCodeDebugSessionID, suite.path, evt.testID, evt.isFailure ? "failure" : "error", evt.time, false);
	}

	private getRangeForNode(suite: SuiteData, nodePath: string | undefined, line: number | undefined, character: number | undefined): Range | undefined {
		if (!line || !character)
			return;

		// VS Code is zero-based, but package:test is 1-based.
		const zeroBasedLine = line - 1;
		const zeroBasedCharacter = character - 1;

		// In test notifications, we only get the start line/column but we need to give VS Code the full range for "Run Test at Cursor" to work.
		// The outline data was captured when the suite started, so we can assume it's reasonable accurate, so try to look up the node
		// there and use its range. Otherwise, just make a range that goes from the start position to the next line (assuming the rest
		// of the line is the test name, and we can at least support running it there).
		const testsOnLine = (!nodePath || uriComparisonString(URI.file(nodePath)) === uriComparisonString(URI.file(suite.path)))
			? this.suiteOutlineVisitors.getForPath(suite.path)?.testsByLine[zeroBasedLine]
			: undefined;
		const test = testsOnLine ? testsOnLine.find((t) => t.range.start.character === zeroBasedCharacter) : undefined;

		return test?.range ?? {
			end: { line: zeroBasedLine + 1, character: zeroBasedCharacter },
			start: { line: zeroBasedLine, character: zeroBasedCharacter },
		};
	}

	public dispose(): void {
		disposeAll(this.disposables);
	}
}
