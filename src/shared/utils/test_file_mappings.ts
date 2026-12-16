import * as path from "path";
import { isWin } from "../constants";
import { escapeRegExp, uniq } from "../utils";

/**
 * Maps implementation path patterns to one or more test path patterns relative to a project root.
 */
export type TestFileMappings = Record<string, string | string[]>;

/**
 * Result of resolving candidate test or implementation files for a source file.
 */
export interface TestOrImplementationResolution {
	/** Candidate target file paths (test files if `isTest` is false, implementation files if `isTest` is true). */
	candidateFiles: string[];
	/** Whether `filePath` was classified as a test file (so candidates are implementation files). */
	isTest: boolean;
	/** Suggested filename for Quick Open search when no full candidate path can be constructed (for example, lossy mappings). */
	searchFileName?: string;
}

/**
 * Normalized pattern split into its optional leading globstar flag and relative body.
 */
interface ParsedPattern {
	/** Whether the normalized pattern started with a leading globstar (`**` followed by `/`), matching zero or more parent directory segments. */
	hasLeadingGlobstar: boolean;
	/** Pattern body after stripping any leading `./`, `/`, and leading globstar. */
	body: string;
}

/**
 * Values captured from placeholders when matching a relative file path against a pattern.
 */
interface PatternCaptures {
	/** Directory prefix matched by a leading globstar (`""` when empty, `undefined` if pattern had no leading globstar). */
	prefix?: string;
	/** Relative directory captured by `${dir}` (`""` when empty, `undefined` if pattern had no `${dir}`). */
	dir?: string;
	/** Base filename captured by `${name}` (`undefined` if pattern had no `${name}`). */
	name?: string;
}

/**
 * Controls how `${dir}` is compiled into a regular expression when matching paths.
 */
type DirMode = "empty" | "nonEmpty";

/**
 * Represents a split of a relative POSIX path into an optional leading globstar prefix and pattern remainder.
 */
interface PathSplit {
	/** Captured parent directory prefix (`""` when empty, or `undefined` when no leading globstar is present). */
	prefix?: string;
	/** Remaining relative path matched against `ParsedPattern.body`. */
	remainder: string;
}

/**
 * Specificity tuple `[isExact, fixedDirSegments, fixedFilenameChars, noGlobstar]` used to compare
 * pattern specificity when a file matches in both implementation and test directions.
 *
 * Compared lexicographically from index 0 to 3:
 * - `isExact`: `1` when the pattern has no leading globstar and no placeholders; `0` otherwise.
 * - `fixedDirSegments`: count of directory segments containing literal text without placeholders.
 * - `fixedFilenameChars`: count of literal characters in the basename segment outside placeholders.
 * - `noGlobstar`: `1` when the pattern does not start with a leading globstar; `0` otherwise.
 */
type PatternSpecificity = readonly [isExact: number, fixedDirSegments: number, fixedFilenameChars: number, noGlobstar: number];

/**
 * Tracks the highest-specificity rule matched in a given direction and its first rule index.
 */
interface RuleMatch {
	/** Earliest rule index at which a pattern with this specificity matched. */
	ruleIndex: number;
	/** Specificity tuple of the best matching pattern in this direction. */
	specificity: PatternSpecificity;
}

/**
 * Accumulated match state for a single mapping direction (forward or reverse).
 */
interface DirectionMatchState {
	/** Best (highest-specificity) rule matched in this direction. */
	bestMatch?: RuleMatch;
	/** Candidate absolute target file paths collected in rule and root priority order. */
	candidates: string[];
	/** First Quick Open fallback filename derived from a lossy target pattern. */
	searchFileName?: string;
}

/**
 * Normalizes a raw mapping pattern to POSIX forward slashes without redundant separators or leading `./` or `/` prefixes.
 */
function normalizePattern(pattern: string): string {
	return pattern
		// Accept Windows backslashes in user JSON configs alongside POSIX slashes.
		.replace(/\\/g, "/")
		// Collapse accidental double slashes (for example `**//lib`) so globstar detection is reliable.
		.replace(/\/{2,}/g, "/")
		// Patterns are always relative to a root directory, so strip leading `./` and `/` anchors.
		.replace(/^(?:\.\/|\/)+/, "");
}

/**
 * Parses a raw pattern string into a leading-globstar flag and normalized body.
 */
function parsePattern(pattern: string): ParsedPattern {
	const normalized = normalizePattern(pattern);
	if (normalized.startsWith("**/")) {
		return {
			body: normalized.slice(3),
			hasLeadingGlobstar: true,
		};
	}
	return {
		body: normalized,
		hasLeadingGlobstar: false,
	};
}

/**
 * Normalizes a mapping target value (`string` or `string[]`) into valid non-empty `ParsedPattern` objects,
 * ignoring malformed non-string entries from user JSON settings.
 */
function normalizeTargetPatterns(value: string | string[] | undefined): ParsedPattern[] {
	const rawPatterns: unknown[] = Array.isArray(value) ? value : [value];
	return rawPatterns
		// Guard against `null` or non-string entries in settings JSON so malformed configs never throw during activation.
		.filter((pattern): pattern is string => typeof pattern === "string" && pattern.trim().length > 0)
		.map(parsePattern)
		.filter((pattern) => pattern.body.length > 0);
}

/**
 * Computes `filePath` as a POSIX-separated path relative to `projectRoot`, or returns `undefined`
 * if `filePath` equals `projectRoot` or lies outside it.
 */
function getRelativePosixPath(filePath: string, projectRoot: string, pathModule: path.PlatformPath): string | undefined {
	const relativePath = pathModule.relative(projectRoot, filePath);
	// Reject empty (equal to root), escaping (`..`), or cross-drive Windows paths (which `path.win32.relative` returns verbatim).
	if (!relativePath || relativePath === ".." || relativePath.startsWith(`..${pathModule.sep}`) || pathModule.isAbsolute(relativePath))
		return undefined;
	return relativePath.split(pathModule.sep).join("/");
}

/**
 * Returns whether paths under `pathModule` should be matched case-insensitively (Windows).
 */
function isCaseInsensitivePath(pathModule: path.PlatformPath): boolean {
	// Match case-insensitively on Windows while still preserving original captured casing in output paths.
	return pathModule === path.win32 || (pathModule === path && isWin);
}

/**
 * Produces all candidate splits of `relativePosixPath` for a pattern with a leading globstar,
 * ordered from the empty root prefix (`""`) down to deeper parent directory prefixes.
 */
function getLeadingGlobstarSplits(relativePosixPath: string): PathSplit[] {
	// Always try the empty prefix first so root-level packages (e.g. `lib/lib/foo.dart`) match before nested folders.
	const splits: PathSplit[] = [{ prefix: "", remainder: relativePosixPath }];
	let searchFrom = 0;

	// Split at every `/` boundary so nested sibling `lib`/`test` folders (e.g. `test/fixtures/lib/...`) are also tried.
	while (true) {
		const slashIndex = relativePosixPath.indexOf("/", searchFrom);
		if (slashIndex === -1)
			break;

		splits.push({
			prefix: relativePosixPath.slice(0, slashIndex),
			remainder: relativePosixPath.slice(slashIndex + 1),
		});
		searchFrom = slashIndex + 1;
	}

	return splits;
}

/**
 * Transforms literal segments and `${dir}` / `${name}` placeholders in `body` in a single left-to-right
 * pass without rescanning already-substituted text.
 *
 * When `${dir}` resolves to `undefined` (empty directory), any segment-separating trailing `/` is collapsed.
 */
function transformPatternBody(
	body: string,
	transformLiteral: (text: string) => string,
	transformPlaceholder: (token: "${dir}" | "${name}") => string | undefined,
): string {
	const placeholderRegex = /\$\{dir\}|\$\{name\}/g;
	let result = "";
	let cursor = 0;

	// Use `matchAll` in a single pass so literal placeholders like `${name}` inside captured values are never re-expanded.
	for (const match of body.matchAll(placeholderRegex)) {
		const matchStart = match.index;
		const token = match[0] as "${dir}" | "${name}";
		result += transformLiteral(body.slice(cursor, matchStart));
		cursor = matchStart + token.length;

		const replacement = transformPlaceholder(token);
		if (replacement === undefined) {
			// Collapse a segment-separating trailing `/` when `${dir}` is empty (for example `lib/${dir}/${name}.dart` -> `lib/${name}.dart`)
			// while keeping delimiters intact when `${dir}` appears inside a segment name.
			const atSegmentStart = matchStart === 0 || body[matchStart - 1] === "/";
			if (atSegmentStart && body[cursor] === "/")
				cursor++;
		} else {
			result += replacement;
		}
	}

	return result + transformLiteral(body.slice(cursor));
}

/**
 * Compiles a pattern body into an anchored regular expression using named capture groups
 * and named backreferences for repeated `${dir}` or `${name}` placeholders.
 */
function compilePatternRegex(body: string, dirMode: DirMode, caseInsensitive: boolean): RegExp {
	let seenDir = false;
	let seenName = false;

	const bodyRegex = transformPatternBody(
		body,
		escapeRegExp,
		(token) => {
			if (token === "${dir}") {
				if (dirMode === "empty")
					return undefined;
				if (!seenDir) {
					seenDir = true;
					// Non-greedy `.+?` prefers the outermost matching separator when combined with repeated `${dir}` backreferences.
					return "(?<dir>.+?)";
				}
				// Wrap named backreference in a non-capturing group to keep repeated placeholders cleanly separated from adjacent literals.
				return "(?:\\k<dir>)";
			}

			if (!seenName) {
				seenName = true;
				// `${name}` represents a single filename segment and must not span `/`.
				return "(?<name>[^/]+)";
			}
			return "(?:\\k<name>)";
		},
	);

	return new RegExp(`^${bodyRegex}$`, caseInsensitive ? "i" : undefined);
}

/**
 * Matches `relativePosixPath` against `pattern`, returning all captured interpretations ordered from
 * empty/outermost leading-globstar prefixes to deeper nested prefixes.
 */
function matchPattern(relativePosixPath: string, pattern: ParsedPattern, caseInsensitive: boolean): PatternCaptures[] {
	if (!pattern.body)
		return [];

	const hasDir = pattern.body.includes("${dir}");
	const hasName = pattern.body.includes("${name}");
	// Compile body regexes once per pattern, trying empty `${dir}` before non-empty `${dir}` for each split.
	const dirModes: DirMode[] = hasDir ? ["empty", "nonEmpty"] : ["empty"];
	const compiledVariants = dirModes.map((dirMode) => compilePatternRegex(pattern.body, dirMode, caseInsensitive));

	const splits: PathSplit[] = pattern.hasLeadingGlobstar
		? getLeadingGlobstarSplits(relativePosixPath)
		: [{ remainder: relativePosixPath }];

	const results: PatternCaptures[] = [];
	for (const split of splits) {
		for (const regex of compiledVariants) {
			const match = regex.exec(split.remainder);
			if (match) {
				const groups = match.groups ?? {};
				results.push({
					dir: hasDir ? (groups.dir ?? "") : undefined,
					name: hasName ? groups.name : undefined,
					prefix: split.prefix,
				});
				// Stop at the first matching `dirMode` for this split so an empty `${dir}` isn't duplicated.
				break;
			}
		}
	}

	return results;
}

/**
 * Computes a specificity tuple for `pattern` so more concrete patterns (exact static paths, more fixed
 * directory segments, longer fixed filename stems, or non-globstar rules) win when both directions match.
 */
function getPatternSpecificity(pattern: ParsedPattern): PatternSpecificity {
	const hasDir = pattern.body.includes("${dir}");
	const hasName = pattern.body.includes("${name}");
	const isExact = !pattern.hasLeadingGlobstar && !hasDir && !hasName ? 1 : 0;

	const segments = pattern.body.split("/");
	const dirSegments = segments.slice(0, -1);
	const filenameSegment = segments[segments.length - 1] ?? "";

	// Count literal directory segments (for example `lib` and `src` in `lib/src/${dir}/${name}.dart`)
	// separately from literal filename affixes (for example `_spec.dart` vs `.dart`).
	const fixedDirSegments = dirSegments.filter((segment) => !segment.includes("${dir}") && !segment.includes("${name}")).length;
	const fixedFilenameChars = filenameSegment.replace(/\$\{dir\}|\$\{name\}/g, "").length;
	const noGlobstar = pattern.hasLeadingGlobstar ? 0 : 1;

	return [isExact, fixedDirSegments, fixedFilenameChars, noGlobstar];
}

/**
 * Compares two `PatternSpecificity` tuples lexicographically, returning positive if `a` is more specific
 * than `b`, negative if less specific, or `0` if tied.
 */
function compareSpecificity(a: PatternSpecificity, b: PatternSpecificity): number {
	for (let i = 0; i < a.length; i++) {
		if (a[i] !== b[i])
			return a[i] - b[i];
	}
	return 0;
}

/**
 * Updates `current` with a new match if none exists yet or the new pattern is strictly more specific.
 */
function pickMoreSpecificMatch(current: RuleMatch | undefined, ruleIndex: number, specificity: PatternSpecificity): RuleMatch {
	if (!current || compareSpecificity(specificity, current.specificity) > 0)
		return { ruleIndex, specificity };
	return current;
}

/**
 * Substitutes captured `${dir}` and `${name}` values into `body` in a single pass.
 */
function substituteBody(body: string, captures: PatternCaptures): string {
	return transformPatternBody(
		body,
		(text) => text,
		(token) => {
			if (token === "${dir}")
				return captures.dir !== undefined && captures.dir !== "" ? captures.dir : undefined;
			return captures.name ?? "";
		},
	);
}

/**
 * Substitutes `captures` into `targetPattern` to build a relative POSIX target path, or returns
 * `undefined` when `targetPattern` requires a placeholder (`**` prefix, `${dir}`, or `${name}`) that
 * the source match did not capture.
 */
function substitutePattern(targetPattern: ParsedPattern, captures: PatternCaptures): string | undefined {
	if (targetPattern.hasLeadingGlobstar && captures.prefix === undefined)
		return undefined;
	if (targetPattern.body.includes("${dir}") && captures.dir === undefined)
		return undefined;
	if (targetPattern.body.includes("${name}") && captures.name === undefined)
		return undefined;

	// Prepend captured prefix after body substitution so literal placeholders inside parent folders are never substituted twice.
	const body = substituteBody(targetPattern.body, captures);
	return targetPattern.hasLeadingGlobstar && captures.prefix
		? `${captures.prefix}/${body}`
		: body;
}

/**
 * Derives a Quick Open search filename from the basename of `targetPattern` when all placeholders
 * within the basename itself are resolvable, even if its parent directory cannot be reconstructed.
 */
function resolveSearchFileName(targetPattern: ParsedPattern, captures: PatternCaptures): string | undefined {
	const lastSlashIndex = targetPattern.body.lastIndexOf("/");
	const basenameTemplate = lastSlashIndex === -1 ? targetPattern.body : targetPattern.body.slice(lastSlashIndex + 1);
	if (!basenameTemplate)
		return undefined;
	if (basenameTemplate.includes("${dir}") && captures.dir === undefined)
		return undefined;
	if (basenameTemplate.includes("${name}") && captures.name === undefined)
		return undefined;

	const fileName = substituteBody(basenameTemplate, captures);
	return fileName ? fileName : undefined;
}

/**
 * Determines whether the source file should be navigated as a test file (`isTest = true`) or an
 * implementation file (`isTest = false`) based on matched rule specificity and `isFileRecognizedAsTest`.
 */
function resolveDirection(
	bestImplMatch: RuleMatch | undefined,
	bestTestMatch: RuleMatch | undefined,
	isFileRecognizedAsTest: boolean,
): boolean {
	if (bestTestMatch && !bestImplMatch)
		return true;
	if (bestImplMatch && !bestTestMatch)
		// An explicit implementation pattern with no test match overrides `_test.dart` heuristics such as `dart.allowTestsOutsideTestFolder`.
		return false;
	if (!bestTestMatch || !bestImplMatch)
		return isFileRecognizedAsTest;

	const specificityDiff = compareSpecificity(bestTestMatch.specificity, bestImplMatch.specificity);
	if (specificityDiff > 0)
		// A more specific test pattern (such as `lib/widgets/button_spec.dart` or `lib/${dir}/${name}_spec.dart`)
		// overrides an earlier broad implementation rule (such as `lib/${dir}/${name}.dart`).
		return true;
	if (specificityDiff < 0) {
		// Exact static implementation rules always win; otherwise fall back to `isFileRecognizedAsTest` so `_test.dart`
		// implementations inside `lib/` remain implementations when `dart.allowTestsOutsideTestFolder` is disabled.
		return bestImplMatch.specificity[0] === 1 ? false : isFileRecognizedAsTest;
	}

	return isFileRecognizedAsTest || bestTestMatch.ruleIndex <= bestImplMatch.ruleIndex;
}

/**
 * Resolves candidate test or implementation files for `filePath` using `mappings` evaluated relative to
 * `projectRoot` (or an ordered list of candidate roots, evaluated per rule for loose files outside a project),
 * and determines whether `filePath` should be classified as a test file (`isTest`).
 *
 * `isFileRecognizedAsTest` (supplied by `isTestFile` in the extension) acts as the fallback when no rule
 * matches and breaks ties when built-in default `lib/` rules overlap `${dir}/${name}_test.dart`, while
 * explicit or more specific configured rules take precedence.
 */
export function resolveTestOrImplementationFiles(
	filePath: string,
	projectRoot: string | readonly string[],
	mappings: TestFileMappings,
	isFileRecognizedAsTest: boolean,
	pathModule: path.PlatformPath = path,
): TestOrImplementationResolution {
	// Copy `projectRoot` when passed a readonly array because `uniq` requires a mutable array.
	const candidateRoots = typeof projectRoot === "string" ? [projectRoot] : uniq([...projectRoot]);
	const rootEntries = candidateRoots
		.map((root) => {
			const relativePosixPath = getRelativePosixPath(filePath, root, pathModule);
			return relativePosixPath ? { relativePosixPath, root } : undefined;
		})
		.filter((entry): entry is { relativePosixPath: string; root: string } => entry !== undefined);
	if (rootEntries.length === 0) {
		return {
			candidateFiles: [],
			isTest: isFileRecognizedAsTest,
		};
	}

	const caseInsensitive = isCaseInsensitivePath(pathModule);
	const forwardState: DirectionMatchState = { candidates: [] };
	const reverseState: DirectionMatchState = { candidates: [] };

	const toAbsolutePath = (root: string, targetRelativePosixPath: string) =>
		pathModule.join(root, ...targetRelativePosixPath.split("/"));

	/**
	 * Matches `sourcePattern` against each candidate root in order and appends resolved targets
	 * (or a fallback Quick Open filename) for `targetPatterns` into `state`.
	 */
	const collectMatches = (
		sourcePattern: ParsedPattern,
		targetPatterns: readonly ParsedPattern[],
		ruleIndex: number,
		state: DirectionMatchState,
	): void => {
		for (const { root, relativePosixPath } of rootEntries) {
			const matches = matchPattern(relativePosixPath, sourcePattern, caseInsensitive);
			if (matches.length === 0)
				continue;

			state.bestMatch = pickMoreSpecificMatch(state.bestMatch, ruleIndex, getPatternSpecificity(sourcePattern));
			for (const captures of matches) {
				for (const targetPattern of targetPatterns) {
					const targetRelative = substitutePattern(targetPattern, captures);
					if (targetRelative)
						state.candidates.push(toAbsolutePath(root, targetRelative));
					else
						state.searchFileName ??= resolveSearchFileName(targetPattern, captures);
				}
			}
		}
	};

	const entries = Object.entries(mappings);
	for (let ruleIndex = 0; ruleIndex < entries.length; ruleIndex++) {
		const [rawImplPattern, rawTestPatterns] = entries[ruleIndex];
		const implPattern = parsePattern(rawImplPattern);
		const testPatterns = normalizeTargetPatterns(rawTestPatterns);
		if (!implPattern.body || testPatterns.length === 0)
			continue;

		// Forward match: evaluate each candidate root against this rule's implementation pattern in order.
		collectMatches(implPattern, testPatterns, ruleIndex, forwardState);

		// Reverse match: evaluate each candidate root against each of this rule's test patterns in order.
		const implTargets = [implPattern];
		for (const testPattern of testPatterns)
			collectMatches(testPattern, implTargets, ruleIndex, reverseState);
	}

	const isTest = resolveDirection(forwardState.bestMatch, reverseState.bestMatch, isFileRecognizedAsTest);

	// Exclude `filePath` itself in case an overlapping pattern maps back onto the source file.
	const selfNormalized = caseInsensitive ? filePath.toLowerCase() : filePath;
	const chosenState = isTest ? reverseState : forwardState;
	const candidateFiles = uniq(chosenState.candidates).filter((candidate) =>
		(caseInsensitive ? candidate.toLowerCase() : candidate) !== selfNormalized);

	return {
		candidateFiles,
		isTest,
		searchFileName: candidateFiles.length === 0 ? chosenState.searchFileName : undefined,
	};
}
