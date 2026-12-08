import * as path from "path";
import { isWin } from "../constants";
import { escapeRegExp, uniq } from "../utils";

/**
 * Maps implementation path patterns to one or more test path patterns relative to a project root.
 *
 * Supported placeholders are `${dir}` (relative directory path, collapsing any trailing `/` when empty)
 * and `${name}` (base filename without `.dart`).
 */
export type TestFileMappings = Readonly<Record<string, string | readonly string[]>>;

/**
 * Result of resolving candidate implementation files for a potential test file using explicit mappings.
 */
export interface ImplementationCandidateResult {
	/** Candidate implementation file paths derived from matching test patterns, in configured order. */
	candidates: string[];
	/** Whether the file matched at least one configured test pattern (including lossy patterns). */
	isConfiguredTestFile: boolean;
	/**
	 * Resolvable implementation basename (for example `ui_button_widget.dart`) for Quick Open fallback
	 * when a matching rule omitted `${dir}` so a full path could not be reconstructed.
	 */
	searchFileName?: string;
}

/** Values captured from `${dir}` and `${name}` placeholders when matching a file path against a pattern. */
interface PatternCaptures {
	/** Captured relative directory path (`""` for empty matched `${dir}`, or `undefined` if pattern had no `${dir}`). */
	dir: string | undefined;
	/** Captured filename stem without `.dart`, or `undefined` if pattern had no `${name}`. */
	name: string | undefined;
}

/** Matches placeholder tokens (consuming trailing `/` after `${dir}` when present) for substitution. */
const placeholderPattern = /\$\{dir\}\/|\$\{dir\}|\$\{name\}/g;

/** Matches placeholder tokens or literal segments when compiling a pattern into a regex. */
const patternCompilerTokenPattern = /\$\{dir\}\/|\$\{dir\}|\$\{name\}|[^$]+|\$/g;

/**
 * Normalizes a mapping pattern to POSIX forward slashes without leading `./` or `/` prefixes.
 */
function normalizePattern(pattern: string): string {
	return pattern.replace(/\\/g, "/").replace(/^(?:\.\/|\/)+/, "");
}

/**
 * Normalizes a mapping target value (`string | string[]`) into a list of non-empty pattern strings,
 * ignoring malformed entries from user JSON settings.
 */
function normalizeTargetPatterns(value: string | readonly string[] | undefined): string[] {
	if (typeof value === "string")
		return value ? [value] : [];
	if (Array.isArray(value))
		return value.filter((item): item is string => typeof item === "string" && item.length > 0);
	return [];
}

/**
 * Returns `filePath` as a POSIX-separated path relative to `projectRoot`, or `undefined` if `filePath`
 * equals `projectRoot` or lies outside it.
 */
function getRelativePosixPath(filePath: string, projectRoot: string, pathModule: path.PlatformPath): string | undefined {
	const relativePath = pathModule.relative(projectRoot, filePath).split(pathModule.sep).join("/");
	if (!relativePath || relativePath === "." || relativePath === ".." || relativePath.startsWith("../") || pathModule.isAbsolute(relativePath))
		return undefined;
	return relativePath;
}

/**
 * Compiles `normalizedPattern` into an anchored regex and executes it against `relativePath`.
 *
 * When `collapseDir` is `true`, `${dir}` (and any immediately following `/`) expands to empty so files
 * directly inside a parent directory (e.g. `lib/foo.dart`) match `lib/${dir}/${name}.dart`. When `false`,
 * the first `${dir}` captures one or more characters and repeats use named backreference `\k<dir>` so
 * repeated directories enforce equality with backtracking and remain unambiguous before literal digits.
 */
function matchCompiledPattern(
	relativePath: string,
	normalizedPattern: string,
	collapseDir: boolean,
): PatternCaptures | undefined {
	let seenDir = false;
	let seenName = false;

	const regexSource = normalizedPattern.replace(patternCompilerTokenPattern, (token) => {
		if (token === "${dir}/" || token === "${dir}") {
			if (collapseDir)
				return "";

			const trailingSlash = token === "${dir}/" ? "/" : "";
			if (!seenDir) {
				seenDir = true;
				return `(?<dir>.+)${trailingSlash}`;
			}
			// Named backreference avoids `\12` ambiguity when a literal digit follows (e.g. `${dir}2`).
			return `\\k<dir>${trailingSlash}`;
		}

		if (token === "${name}") {
			if (!seenName) {
				seenName = true;
				return "(?<name>[^/]+)";
			}
			// Named backreference avoids `\12` ambiguity when a literal digit follows (e.g. `${name}2`).
			return "\\k<name>";
		}

		return escapeRegExp(token);
	});

	const match = new RegExp(`^${regexSource}$`).exec(relativePath);
	if (!match)
		return undefined;

	return {
		dir: !seenDir && !collapseDir ? undefined : (match.groups?.dir ?? ""),
		name: seenName ? match.groups?.name : undefined,
	};
}

/**
 * Matches a relative POSIX path against `pattern` and returns captured `${dir}` / `${name}` values.
 */
function matchPattern(relativePath: string, pattern: string): PatternCaptures | undefined {
	const normalized = normalizePattern(pattern);
	if (!normalized)
		return undefined;

	if (!normalized.includes("${dir}"))
		return matchCompiledPattern(relativePath, normalized, false);

	// Try empty (collapsed) `${dir}` first, then non-empty `${dir}`.
	return matchCompiledPattern(relativePath, normalized, true)
		?? matchCompiledPattern(relativePath, normalized, false);
}

/**
 * Substitutes `captures` into `pattern`, returning `undefined` if `pattern` references a placeholder
 * that was not captured or produces an empty/directory-only path.
 */
function applyPattern(pattern: string, captures: PatternCaptures): string | undefined {
	const normalized = normalizePattern(pattern);
	if (!normalized)
		return undefined;
	// Do not synthesize a path if the target requires a placeholder that the source omitted (lossy mapping).
	if (normalized.includes("${dir}") && captures.dir === undefined)
		return undefined;
	if (normalized.includes("${name}") && captures.name === undefined)
		return undefined;

	// Use a replacer function so `$` characters in captured filenames are never interpreted as replacement tokens.
	const applied = normalized.replace(placeholderPattern, (token) => {
		if (token === "${dir}/")
			return captures.dir ? `${captures.dir}/` : "";
		if (token === "${dir}")
			return captures.dir!;
		return captures.name!;
	});

	if (!applied || applied.endsWith("/"))
		return undefined;

	return applied;
}

/**
 * Normalizes a file path for self-match comparison, folding case on Windows.
 */
function normalizeForComparison(filePath: string, pathModule: path.PlatformPath): string {
	const normalized = pathModule.normalize(filePath);
	const shouldLowercase = pathModule === path.win32 || (pathModule === path && isWin);
	return shouldLowercase ? normalized.toLowerCase() : normalized;
}

/**
 * Computes candidate paths for the built-in default `lib`/`test` segment-swapping rules.
 *
 * When `projectRoot` is known and contains `filePath`, only segments inside `projectRoot` are inspected
 * so ancestor directories outside the package (such as `/var/lib/...`) are never rewritten.
 */
function getDefaultCandidates(
	filePath: string,
	projectRoot: string | undefined,
	fromFolder: "lib" | "test",
	toFolder: "lib" | "test",
	pathModule: path.PlatformPath,
): string[] {
	const relativePath = projectRoot ? getRelativePosixPath(filePath, projectRoot, pathModule) : undefined;
	const segments = relativePath ? relativePath.split("/") : filePath.split(pathModule.sep);
	if (!segments.length)
		return [];

	// Search only directory segments (excluding the basename) so a file named `lib.dart` or `test.dart` is not treated as a folder.
	const folderIndex = segments.length > 1 ? segments.lastIndexOf(fromFolder, segments.length - 2) : -1;
	const fileName = segments[segments.length - 1];
	segments[segments.length - 1] = fromFolder === "lib"
		? fileName.replace(/\.dart$/i, "_test.dart")
		: fileName.replace(/_test\.dart$/i, ".dart");

	const buildCandidate = (candidateSegments: string[]) => relativePath
		? pathModule.join(projectRoot!, ...candidateSegments)
		: candidateSegments.join(pathModule.sep);

	const sourceNormalized = normalizeForComparison(filePath, pathModule);
	const candidates: string[] = [];
	const addCandidate = (candidateSegments: string[]) => {
		const candidatePath = buildCandidate(candidateSegments);
		if (normalizeForComparison(candidatePath, pathModule) !== sourceNormalized)
			candidates.push(candidatePath);
	};

	if (folderIndex !== -1) {
		const mapped = [...segments];
		mapped[folderIndex] = toFolder;
		addCandidate(mapped);

		// Mirror the convention where `lib/src/...` tests omit the `src/` folder under `test/`.
		if (fromFolder === "test") {
			mapped.splice(folderIndex + 1, 0, "src");
			addCandidate(mapped);
		} else if (mapped[folderIndex + 1] === "src") {
			mapped.splice(folderIndex + 1, 1);
			addCandidate(mapped);
		}
	}

	// Also support tests placed directly alongside their implementation file.
	addCandidate(segments);

	return uniq(candidates);
}

/**
 * Returns candidate test file paths for an implementation file according to `mappings`,
 * matching and resolving patterns relative to `projectRoot`.
 *
 * `pathModule` defaults to the host `path` implementation and may be overridden (for example with `path.win32`) in tests.
 */
export function getCandidateTestFiles(filePath: string, projectRoot: string, mappings: TestFileMappings, pathModule: path.PlatformPath = path): string[] {
	if (!mappings || typeof mappings !== "object" || Array.isArray(mappings))
		return [];

	const relativePath = getRelativePosixPath(filePath, projectRoot, pathModule);
	if (!relativePath)
		return [];

	const sourceNormalized = normalizeForComparison(filePath, pathModule);
	const candidates: string[] = [];

	for (const [implPattern, testPatternsValue] of Object.entries(mappings)) {
		const captures = matchPattern(relativePath, implPattern);
		if (!captures)
			continue;

		for (const testPattern of normalizeTargetPatterns(testPatternsValue)) {
			const candidateRelativePath = applyPattern(testPattern, captures);
			if (!candidateRelativePath)
				continue;

			const candidatePath = pathModule.join(projectRoot, ...candidateRelativePath.split("/"));
			if (normalizeForComparison(candidatePath, pathModule) !== sourceNormalized)
				candidates.push(candidatePath);
		}
	}

	return uniq(candidates);
}

/**
 * Resolves candidate implementation file paths for a test file according to `mappings` relative to `projectRoot`,
 * reporting whether `filePath` matched any configured test pattern and a fallback basename for lossy rules.
 *
 * `pathModule` defaults to the host `path` implementation and may be overridden (for example with `path.win32`) in tests.
 */
export function resolveCandidateImplementationFiles(
	filePath: string,
	projectRoot: string,
	mappings: TestFileMappings,
	pathModule: path.PlatformPath = path,
): ImplementationCandidateResult {
	if (!mappings || typeof mappings !== "object" || Array.isArray(mappings))
		return { candidates: [], isConfiguredTestFile: false, searchFileName: undefined };

	const relativePath = getRelativePosixPath(filePath, projectRoot, pathModule);
	if (!relativePath)
		return { candidates: [], isConfiguredTestFile: false, searchFileName: undefined };

	const sourceNormalized = normalizeForComparison(filePath, pathModule);
	const candidates: string[] = [];
	let isConfiguredTestFile = false;
	let searchFileName: string | undefined;

	for (const [implPattern, testPatternsValue] of Object.entries(mappings)) {
		const normalizedImplPattern = normalizePattern(implPattern);

		for (const testPattern of normalizeTargetPatterns(testPatternsValue)) {
			const captures = matchPattern(relativePath, testPattern);
			if (!captures)
				continue;

			isConfiguredTestFile = true;

			const candidateRelativePath = applyPattern(normalizedImplPattern, captures);
			if (candidateRelativePath) {
				const candidatePath = pathModule.join(projectRoot, ...candidateRelativePath.split("/"));
				if (normalizeForComparison(candidatePath, pathModule) !== sourceNormalized)
					candidates.push(candidatePath);
				continue;
			}

			// When a full implementation path cannot be rebuilt (e.g. a flattened mapping omitted `${dir}`),
			// try resolving just the implementation basename for Quick Open so prefixes/suffixes like `ui_${name}_widget.dart` are kept.
			if (!searchFileName && normalizedImplPattern && !normalizedImplPattern.endsWith("/")) {
				const implBaseNamePattern = path.posix.basename(normalizedImplPattern);
				searchFileName = applyPattern(implBaseNamePattern, captures);
			}
		}
	}

	return {
		candidates: uniq(candidates),
		isConfiguredTestFile,
		searchFileName,
	};
}

/**
 * Returns candidate test file paths using the built-in `lib`/`test` segment-swapping behavior,
 * scoped to `projectRoot` when available.
 *
 * `pathModule` defaults to the host `path` implementation and may be overridden (for example with `path.win32`) in tests.
 */
export function getDefaultCandidateTestFiles(filePath: string, projectRoot?: string, pathModule: path.PlatformPath = path): string[] {
	return getDefaultCandidates(filePath, projectRoot, "lib", "test", pathModule);
}

/**
 * Returns candidate implementation file paths using the built-in `test`/`lib` segment-swapping behavior,
 * scoped to `projectRoot` when available.
 *
 * `pathModule` defaults to the host `path` implementation and may be overridden (for example with `path.win32`) in tests.
 */
export function getDefaultCandidateImplementationFiles(filePath: string, projectRoot?: string, pathModule: path.PlatformPath = path): string[] {
	return getDefaultCandidates(filePath, projectRoot, "test", "lib", pathModule);
}
