import * as crypto from "crypto";
import * as os from "os";
import * as path from "path";
import { URI } from "vscode-uri";
import { DartTestCapabilities } from "../capabilities/dart_test";
import { BasicDebugConfiguration } from "../debugging/interfaces";
import { OpenedFileInformation, Position } from "../interfaces";
import { GroupNode, SuiteNode, TestNode, TreeNode } from "../test/test_model";
import { escapeRegExp } from "../utils";
import { fsPath } from "./fs";
import { TestOutlineInfo } from "./outline";

/** Generates a unique temporary LCOV output file path for a test coverage run. */
function createTempCoverageFilePath(): string {
	return path.join(os.tmpdir(), `coverage-${crypto.randomUUID()}.lcov`);
}

/**
 * Returns whether a CLI option forwards its following token as an arbitrary flag
 * to the app or browser (so argument scanners should skip that next token).
 */
export function isPassThroughToolArgFlag(arg: string): boolean {
	return arg === "--dart-entrypoint-args" || arg === "-a" || arg === "--web-browser-flag";
}

/**
 * Replaces an extension-generated temporary `coverageFilePath` (and matching `--coverage-path`
 * entry in `toolArgs`) with a fresh path so reruns never read stale coverage from an earlier run.
 */
export function refreshTempCoverageFilePath(config: { coverageFilePath?: string; coverageFileIsTemporary?: boolean; toolArgs?: string[] }): void {
	const oldPath = config.coverageFilePath;
	if (!config.coverageFileIsTemporary || !oldPath)
		return;

	const newPath = createTempCoverageFilePath();
	config.coverageFilePath = newPath;

	if (!config.toolArgs)
		return;

	for (let i = 0; i < config.toolArgs.length; i++) {
		const arg = config.toolArgs[i];
		if (arg === "--")
			break;
		if (isPassThroughToolArgFlag(arg)) {
			i++;
			continue;
		}
		if (arg === "--coverage-path" && config.toolArgs[i + 1] === oldPath) {
			config.toolArgs[i + 1] = newPath;
			i++;
		} else if (arg === `--coverage-path=${oldPath}`) {
			config.toolArgs[i] = `--coverage-path=${newPath}`;
		}
	}
}

export function getLaunchConfig(noDebug: boolean, includeCoverage: boolean, isFlutter: boolean, programPath: string, testSelection: TestSelection[] | undefined, shouldRunTestByLine: boolean, runSkippedTests: boolean | undefined, template: Record<string, unknown> | undefined, dartTestCapabilities: DartTestCapabilities | undefined, workspacePackageNames?: string[]): { program: string; toolArgs: string[] } & BasicDebugConfiguration & { coverageFilePath?: string; coverageFileIsTemporary?: boolean; hasComputedTestNameFilter?: boolean } {
	let programString = programPath;
	let toolArgs: string[] = [];
	let coverageFilePath: string | undefined;
	let coverageFileIsTemporary: boolean | undefined;
	let hasComputedTestNameFilter: boolean | undefined;
	if (template?.toolArgs)
		toolArgs = toolArgs.concat(template?.toolArgs as []);
	if (testSelection) {
		const execInfo = getTestExecutionInfo(programString, testSelection, shouldRunTestByLine);
		programString = getProgramString(execInfo.programUri);
		toolArgs.push(...execInfo.args);
		hasComputedTestNameFilter = execInfo.hasComputedTestNameFilter || undefined;
	}
	if (runSkippedTests)
		toolArgs.push("--run-skipped");
	if (includeCoverage) {
		coverageFilePath = createTempCoverageFilePath();
		coverageFileIsTemporary = true;

		toolArgs.push("--branch-coverage");
		toolArgs.push("--coverage-path");
		toolArgs.push(coverageFilePath);

		// Flutter requires this additional flag.
		if (isFlutter)
			toolArgs.push("--coverage");

		if (workspacePackageNames && (isFlutter || dartTestCapabilities?.supportsCoveragePackage)) {
			for (const packageName of workspacePackageNames) {
				toolArgs.push("--coverage-package", `^${escapeRegExp(packageName)}$`);
			}
		}
	}

	return Object.assign(
		{
			// Trailing space is a workaround for https://github.com/microsoft/vscode/issues/100115
			name: "Tests ",
			noDebug,
			request: "launch",
			type: "dart",
		},
		template,
		{
			args: template?.args,
			...(coverageFilePath ? { coverageFilePath, coverageFileIsTemporary } : undefined),
			expectSingleTest: testSelection?.length === 1 && !testSelection[0].name.includes("$") && !testSelection[0].isGroup,
			hasComputedTestNameFilter,
			program: programString,
			toolArgs,
		},
	);
}

export interface TestNameSegment {
	name: string;
	isDynamic: boolean;
}

export interface TestSelection {
	/// Whether this node is a test that wasn't discovered inside the top
	/// level `main()` function which means we need to skip adding `^` to
	/// the start of the regex.
	isOutlineNodeNotFromMainFunction?: boolean,
	isDynamic?: boolean,
	segments?: TestNameSegment[],
	name: string,
	isGroup: boolean,
	position: Position | undefined
}

// Match $identifier or ${...} non-greedily across lines. We intentionally avoid
// parsing Dart expressions here, so nested "}" characters inside "${...}" are
// not supported when matching test names by regex.
export const dartInterpolationPattern = /\$(?:[A-Za-z_]\w*|\{[\s\S]*?\})/;
const regexEscapedInterpolationExpressionPattern = /(?:\\\$(?:[A-Za-z_]\w*|\\\{[\s\S]*?\\\}))+/g;

function escapeTestNameSegment(segmentName: string, isDynamic: boolean): string {
	let escapedName = escapeRegExp(segmentName);

	// Replace any literal newlines with \n because literals can cause
	// issues in the shell.
	// https://github.com/Dart-Code/Dart-Code/issues/4007
	escapedName = escapedName
		.replace(/\n/g, "\\n")
		.replace(/\r/g, "\\r");

	// If a test name contains interpolated expressions, passing the exact
	// name won't match. So we just replace them out with wildcards. We'll need
	// to do this after escaping for regex, to ensure the original expression
	// is escaped but our wildcard is not.
	return isDynamic
		? escapedName.replace(regexEscapedInterpolationExpressionPattern, ".*")
		: escapedName;
}

export function makeRegexForTests(names: TestSelection[]) {
	const regexSegments: string[] = [];
	for (const name of names) {
		const prefix = name.isOutlineNodeNotFromMainFunction ? "" : "^";
		// We can't anchor to the end for groups, as we want them to run all children.
		const suffix = name.isGroup ? "" : "( \\(variant: .*\\))?$";
		const substitutedName = name.segments?.length
			? name.segments.map((segment) => escapeTestNameSegment(segment.name, segment.isDynamic)).join(" ")
			: escapeTestNameSegment(name.name, name.isDynamic !== false);
		regexSegments.push(`${prefix}${substitutedName}${suffix}`);
	}

	return regexSegments.join("|");
}

export function getTestExecutionInfo(programPath: string, tests: TestSelection[], shouldRunTestByLine: boolean): { programUri: URI, args: string[], hasComputedTestNameFilter: boolean } {
	if (shouldRunTestByLine && tests.length && tests.every((test) => test.position)) {
		return {
			// VS Code lines are 0-based, but Dart is 1-based.
			args: tests.slice(1).map(((test) => `${programPath}?line=${test.position!.line + 1}`)),
			hasComputedTestNameFilter: false,
			programUri: URI.file(programPath).with({ query: `?line=${tests[0].position!.line + 1}` }),
		};
	}
	return {
		args: ["--name", makeRegexForTests(tests)],
		hasComputedTestNameFilter: tests.length > 0,
		programUri: URI.file(programPath),
	};
}

export function getProgramString(programUri: URI) {
	return programUri.query ? `${fsPath(programUri)}${programUri.query}` : fsPath(programUri);
}

export function getProgramPath(program: string) {
	return program.split("?")[0];
}

export function getTestSelectionForNodes(nodes: TreeNode[]): TestSelection[] | undefined {
	if (nodes.find((node) => node instanceof SuiteNode))
		return undefined;

	return (nodes as Array<GroupNode | TestNode>).map((node) => getTestSelectionForNode(node));
}

function getTestSelectionForNode(treeNode: GroupNode | TestNode): TestSelection {
	return { isDynamic: treeNode.hasDynamicName, segments: treeNode.nameSegments, name: treeNode.name!, isGroup: treeNode instanceof GroupNode, position: treeNode.range?.start };
}

export function getTestSelectionForOutline(test: TestOutlineInfo): TestSelection {
	const position = test.range.start;
	return { isDynamic: test.isDynamic, segments: test.segments, isOutlineNodeNotFromMainFunction: test.isOutlineNodeNotFromMainFunction, name: test.fullName, isGroup: test.isGroup, position };
}

export const createTestFileAction = (file: string) => `Create ${path.basename(file)}`;
const defaultTestFileSelectionPlaceholder = "// TODO: Implement test";

export function defaultTestFileContents(isFlutterProject: boolean, dartEscapedTestName: string): OpenedFileInformation {
	const contents = (isFlutterProject ? `
import 'package:flutter_test/flutter_test.dart';

void main() {
  testWidgets('${dartEscapedTestName} ...', (tester) async {
    ${defaultTestFileSelectionPlaceholder}
  });
}
` : `
import 'package:test/test.dart';

void main() {
  test('${dartEscapedTestName} ...', () async {
    ${defaultTestFileSelectionPlaceholder}
  });
}
`).trim();
	return {
		contents,
		selectionLength: defaultTestFileSelectionPlaceholder.length,
		selectionOffset: contents.indexOf(defaultTestFileSelectionPlaceholder),
	};
}

const tripleQuoteDelimiters = ["'''", "\"\"\""] as const;
const singleQuoteDelimiters = ["'", "\""] as const;

/**
 * Strips matching Dart string delimiters (`'''...'''`, `"""..."""`, `'...'`, `"..."`)
 * from an Outline description.
 *
 * Outline descriptions are either the evaluated string value for constant strings
 * (which may itself contain literal quotes) or the raw `toSource()` text for
 * interpolated/non-constant expressions.
 */
function stripSourceQuotes(elementName: string): string {
	for (const quote of tripleQuoteDelimiters) {
		if (elementName.startsWith(quote) && elementName.endsWith(quote) && elementName.length >= quote.length * 2) {
			// Dart normalizes raw line breaks in multiline strings to \n and ignores a whitespace-only first line.
			return elementName.substring(quote.length, elementName.length - quote.length).replace(/\r\n|\r/g, "\n").replace(/^[ \t]*\n/, "");
		}
	}

	// Inputs can still reach here starting or ending with a triple quote if the loop above
	// did not match both delimiters with length >= 6:
	// - Short literal constant strings of 3-5 quotes (for example, `'''` or `'''''`).
	// - Asymmetric inputs such as a constant string `'''foo'` or adjacent interpolated
	//   literals like `'''a $x''' 'b'`.
	// Return unchanged so they do not fall through to the single-quote loop below, which
	// would strip one quote from each end (e.g., `'''` -> `'`, `'''a $x''' 'b'` -> `''a $x''' 'b`).
	if (tripleQuoteDelimiters.some((quote) => elementName.startsWith(quote) || elementName.endsWith(quote)))
		return elementName;

	for (const quote of singleQuoteDelimiters) {
		if (elementName.startsWith(quote) && elementName.endsWith(quote) && elementName.length >= quote.length * 2)
			return elementName.substring(quote.length, elementName.length - quote.length);
	}

	return elementName;
}

export function parseTestNameFromOutline(elementName: string): TestNameSegment | undefined {
	if (!elementName)
		return;
	// Strip off the function name/parent like test( or testWidget(.
	const openParen = elementName.indexOf("(");
	const closeParen = elementName.lastIndexOf(")");
	if (openParen === -1 || closeParen === -1 || openParen >= closeParen)
		return;

	elementName = elementName.substring(openParen + 2, closeParen - 1);

	// For tests with variables/interpolations, the analyzer cannot compute a
	// constant stringValue and falls back to toSource(), leaving Dart string
	// quotes wrapped around the description (unlike literal/escaped/raw strings
	// such as 'price \$5' or r'price $5', where stringValue is unquoted).
	// Note: a constant string whose value itself starts and ends with quotes and
	// contains "$foo" (such as r'"price $foo"') produces the exact same Outline
	// element name as an interpolated string ("price $foo"). Because Outline
	// does not distinguish constant values from toSource(), we intentionally
	// treat quote-wrapped names matching interpolation syntax as dynamic, since
	// interpolated test/group names are far more common.
	let unparenthesized = elementName;
	while (unparenthesized.startsWith("(") && unparenthesized.endsWith(")") && unparenthesized.length >= 2)
		unparenthesized = unparenthesized.substring(1, unparenthesized.length - 1).trim();

	const startsWithQuote = unparenthesized.startsWith("'") || unparenthesized.startsWith("\"") || unparenthesized.startsWith("r'") || unparenthesized.startsWith("r\"");
	const endsWithQuote = unparenthesized.endsWith("'") || unparenthesized.endsWith("\"");
	const minQuotedLength = unparenthesized.startsWith("r") ? 3 : 2;
	const hasSourceQuotes = startsWithQuote && endsWithQuote && unparenthesized.length >= minQuotedLength;

	elementName = stripSourceQuotes(elementName);

	return {
		isDynamic: hasSourceQuotes && dartInterpolationPattern.test(elementName),
		name: elementName,
	};
}

/**
 * Internal test name used in `TestModel` for `package:test`'s synthetic `loading <path>` suite load test.
 */
export const suiteLoadTestName = "(loading)";

/**
 * Returns whether a `package:test` `testStart` item is the synthetic `loading <path>` suite load test.
 */
export function isSuiteLoadTest(test: { name?: string; groupIDs?: readonly unknown[] }): boolean {
	return !!test.name?.startsWith("loading ") && !test.groupIDs?.length;
}

/**
 * Returns whether `testName` is an unprefixed synthetic `(setUp...)` or `(tearDown...)` test label emitted by `package:test`.
 */
export function isSetupOrTeardownTestName(testName: string | undefined): boolean {
	const trimmed = testName?.trim();
	return !!(trimmed && (trimmed.startsWith("(setUp") || trimmed.startsWith("(tearDown")) && trimmed.endsWith(")"));
}

const testFilterLongOptions = [
	"--name",
	"--plain-name",
	"--pname",
];
const testFilterShortOptions = ["-n", "-N"];

function matchesLongOption(arg: string, option: string): boolean {
	return arg === option || arg.startsWith(`${option}=`);
}

/**
 * Returns whether the given `dart test` / `flutter test` CLI arguments contain a test name filter,
 * stopping at `--`.
 */
export function hasTestFilter(args: string[]): boolean {
	for (const arg of args) {
		if (arg === "--")
			break;

		// In Dart's package:args, short value-taking options (-n, -N) accept both
		// space-separated (`-n foo`) and attached (`-nfoo` / `-n=foo`) values, and cannot appear
		// inside collapsed boolean flag clusters, so `startsWith(option)` matches all valid forms
		// without matching long `--...` flags.
		if (
			testFilterLongOptions.some((option) => matchesLongOption(arg, option))
			|| testFilterShortOptions.some((option) => arg.startsWith(option))
		)
			return true;
	}

	return false;
}
