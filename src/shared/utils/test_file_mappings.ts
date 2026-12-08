import * as path from "path";
import { isWin } from "../constants";
import { escapeRegExp, uniq } from "../utils";

export type TestFileMappings = Record<string, string | string[]>;

export interface TestOrImplementationResolution {
	/** Candidate target file paths (test files if `isTest` is false, implementation files if `isTest` is true). */
	candidateFiles: string[];
	/** Whether `filePath` was classified as a test file (so candidates are implementation files). */
	isTest: boolean;
	/** Suggested filename for Quick Open search when no full candidate path can be constructed (for example, lossy mappings). */
	searchFileName?: string;
}

interface ParsedPattern {
	/** Whether the normalized pattern started with a leading globstar (`**` followed by `/`), matching zero or more parent directory segments. */
	hasLeadingGlobstar: boolean;
	/** Pattern body after stripping any leading `./`, `/`, and leading globstar. */
	body: string;
}

interface PatternCaptures {
	/** Directory prefix matched by a leading globstar (`""` when empty, `undefined` if pattern had no leading globstar). */
	prefix?: string;
	/** Relative directory captured by `${dir}` (`""` when empty, `undefined` if pattern had no `${dir}`). */
	dir?: string;
	/** Base filename captured by `${name}` (`undefined` if pattern had no `${name}`). */
	name?: string;
}

type PrefixMode = "none" | "empty" | "nonEmpty";
type DirMode = "empty" | "nonEmpty";

function normalizePattern(pattern: string): string {
	return pattern
		.replace(/\\/g, "/")
		.replace(/\/{2,}/g, "/")
		.replace(/^(?:\.\/|\/)+/, "");
}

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

function normalizeTargetPatterns(value: string | string[]): ParsedPattern[] {
	const rawPatterns = Array.isArray(value) ? value : [value];
	return rawPatterns
		.filter((pattern) => pattern.trim().length > 0)
		.map(parsePattern)
		.filter((pattern) => pattern.body.length > 0);
}

function getRelativePosixPath(filePath: string, projectRoot: string, pathModule: path.PlatformPath): string | undefined {
	const relativePath = pathModule.relative(projectRoot, filePath);
	if (!relativePath || relativePath === ".." || relativePath.startsWith(`..${pathModule.sep}`) || pathModule.isAbsolute(relativePath))
		return undefined;
	return relativePath.split(pathModule.sep).join("/");
}

function isCaseInsensitivePath(pathModule: path.PlatformPath): boolean {
	// Windows paths match case-insensitively while preserving captured filename/directory casing.
	return pathModule === path.win32 || (pathModule === path && isWin);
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

function compilePatternRegex(pattern: ParsedPattern, prefixMode: PrefixMode, dirMode: DirMode, caseInsensitive: boolean): RegExp {
	let seenDir = false;
	let seenName = false;
	// Lazy `.+?` matches outer directory segments first when combined with `prefixMode` ordering.
	const prefixRegex = prefixMode === "nonEmpty" ? "(?<prefix>.+?)/" : "";

	const bodyRegex = transformPatternBody(
		pattern.body,
		escapeRegExp,
		(token) => {
			if (token === "${dir}") {
				if (dirMode === "empty")
					return undefined;
				if (!seenDir) {
					seenDir = true;
					return "(?<dir>.+?)";
				}
				// Wrap named backreference in a non-capturing group to keep repeated placeholders cleanly separated from adjacent literals.
				return "(?:\\k<dir>)";
			}

			if (!seenName) {
				seenName = true;
				return "(?<name>[^/]+)";
			}
			return "(?:\\k<name>)";
		},
	);

	return new RegExp(`^${prefixRegex}${bodyRegex}$`, caseInsensitive ? "i" : undefined);
}

function matchPattern(relativePosixPath: string, pattern: ParsedPattern, caseInsensitive: boolean): PatternCaptures | undefined {
	if (!pattern.body)
		return undefined;

	// Check empty prefix before non-empty prefix so root-level folders (e.g. `lib/lib/foo.dart`) match before nested segments.
	const prefixModes: PrefixMode[] = pattern.hasLeadingGlobstar ? ["empty", "nonEmpty"] : ["none"];
	const hasDir = pattern.body.includes("${dir}");
	const dirModes: DirMode[] = hasDir ? ["empty", "nonEmpty"] : ["empty"];

	for (const prefixMode of prefixModes) {
		for (const dirMode of dirModes) {
			const regex = compilePatternRegex(pattern, prefixMode, dirMode, caseInsensitive);
			const match = regex.exec(relativePosixPath);
			if (match) {
				const groups = match.groups ?? {};
				return {
					dir: hasDir ? (groups.dir ?? "") : undefined,
					name: pattern.body.includes("${name}") ? groups.name : undefined,
					prefix: pattern.hasLeadingGlobstar ? (groups.prefix ?? "") : undefined,
				};
			}
		}
	}

	return undefined;
}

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
 * Resolves candidate test or implementation files for `filePath` under `projectRoot` using `mappings`,
 * and determines whether `filePath` should be classified as a test file (`isTest`).
 */
export function resolveTestOrImplementationFiles(
	filePath: string,
	projectRoot: string,
	mappings: TestFileMappings,
	isFileRecognizedAsTest: boolean,
	pathModule: path.PlatformPath = path,
): TestOrImplementationResolution {
	const relativePosixPath = getRelativePosixPath(filePath, projectRoot, pathModule);
	if (!relativePosixPath) {
		return {
			candidateFiles: [],
			isTest: isFileRecognizedAsTest,
		};
	}

	const caseInsensitive = isCaseInsensitivePath(pathModule);
	const testCandidates: string[] = [];
	const implementationCandidates: string[] = [];
	let forwardSearchFileName: string | undefined;
	let reverseSearchFileName: string | undefined;
	let firstImplRuleIndex: number | undefined;
	let firstTestRuleIndex: number | undefined;

	const toAbsolutePath = (targetRelativePosixPath: string) =>
		pathModule.join(projectRoot, ...targetRelativePosixPath.split("/"));

	const entries = Object.entries(mappings);
	for (let ruleIndex = 0; ruleIndex < entries.length; ruleIndex++) {
		const [rawImplPattern, rawTestPatterns] = entries[ruleIndex];
		const implPattern = parsePattern(rawImplPattern);
		const testPatterns = normalizeTargetPatterns(rawTestPatterns);
		if (!implPattern.body || testPatterns.length === 0)
			continue;

		// Forward match: `filePath` matches this rule's implementation pattern -> collect candidate test files.
		const implCaptures = matchPattern(relativePosixPath, implPattern, caseInsensitive);
		if (implCaptures) {
			firstImplRuleIndex ??= ruleIndex;
			for (const testPattern of testPatterns) {
				const targetRelative = substitutePattern(testPattern, implCaptures);
				if (targetRelative)
					testCandidates.push(toAbsolutePath(targetRelative));
				else
					forwardSearchFileName ??= resolveSearchFileName(testPattern, implCaptures);
			}
		}

		// Reverse match: `filePath` matches any of this rule's test patterns -> collect candidate implementation files.
		for (const testPattern of testPatterns) {
			const testCaptures = matchPattern(relativePosixPath, testPattern, caseInsensitive);
			if (!testCaptures)
				continue;

			firstTestRuleIndex ??= ruleIndex;
			const targetRelative = substitutePattern(implPattern, testCaptures);
			if (targetRelative)
				implementationCandidates.push(toAbsolutePath(targetRelative));
			else
				reverseSearchFileName ??= resolveSearchFileName(implPattern, testCaptures);
		}
	}

	// Determine navigation direction:
	// - Matched only a test pattern -> test file.
	// - Matched only an implementation pattern -> implementation file (explicit config wins over `_test.dart` heuristic).
	// - Matched neither -> fall back to `isFileRecognizedAsTest`.
	// - Matched both -> honor `isFileRecognizedAsTest` (e.g. `dart.allowTestsOutsideTestFolder`), or let an earlier/equal
	//   test rule beat an overlapping catch-all implementation rule (while letting default `lib/` rules beat `${dir}/${name}_test.dart`).
	let isTest: boolean;
	if (firstTestRuleIndex !== undefined && firstImplRuleIndex === undefined)
		isTest = true;
	else if (firstImplRuleIndex !== undefined && firstTestRuleIndex === undefined)
		isTest = false;
	else if (firstTestRuleIndex === undefined && firstImplRuleIndex === undefined)
		isTest = isFileRecognizedAsTest;
	else
		isTest = isFileRecognizedAsTest || firstTestRuleIndex! <= firstImplRuleIndex!;

	// Exclude `filePath` itself in case an overlapping pattern maps back onto the source file.
	const selfNormalized = caseInsensitive ? filePath.toLowerCase() : filePath;
	const rawCandidates = isTest ? implementationCandidates : testCandidates;
	const candidateFiles = uniq(rawCandidates).filter((candidate) =>
		(caseInsensitive ? candidate.toLowerCase() : candidate) !== selfNormalized);

	return {
		candidateFiles,
		isTest,
		searchFileName: candidateFiles.length === 0
			? (isTest ? reverseSearchFileName : forwardSearchFileName)
			: undefined,
	};
}
