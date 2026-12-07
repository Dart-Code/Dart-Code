import * as path from "path";
import { isWin } from "../constants";
import { escapeRegExp, uniq } from "../utils";

export type TestFileMappings = Readonly<Record<string, string | readonly string[]>>;

export const defaultTestFileMappings: Readonly<Record<string, readonly string[]>> = Object.freeze({
	"lib/${dir}/${name}.dart": Object.freeze(["test/${dir}/${name}_test.dart"]),
	"lib/src/${dir}/${name}.dart": Object.freeze(["test/${dir}/${name}_test.dart"]),
	"${dir}/${name}.dart": Object.freeze(["${dir}/${name}_test.dart"]),
});

type PathModule = Pick<typeof path, "isAbsolute" | "join" | "normalize" | "relative" | "sep">;

export interface PatternCaptures {
	dir: string | undefined;
	name: string | undefined;
}

const placeholderPattern = /\$\{dir\}\/|\$\{dir\}|\$\{name\}/g;

function normalizePattern(pattern: string): string {
	return pattern.replace(/\\/g, "/").replace(/^(?:\.\/|\/)+/, "");
}

function normalizeTargetPatterns(value: string | readonly string[] | undefined): string[] {
	if (typeof value === "string")
		return value ? [value] : [];
	if (Array.isArray(value))
		return value.filter((item): item is string => typeof item === "string" && item.length > 0);
	return [];
}

function getRelativePosixPath(filePath: string, projectRoot: string, pathModule: PathModule): string | undefined {
	const relativePath = pathModule.relative(projectRoot, filePath).split(pathModule.sep).join("/");
	if (!relativePath || relativePath === "." || relativePath === ".." || relativePath.startsWith("../") || pathModule.isAbsolute(relativePath))
		return undefined;
	return relativePath;
}

function matchCompiledPattern(
	relativePath: string,
	normalizedPattern: string,
	dirMode: "none" | "empty" | "nonEmpty",
): PatternCaptures | undefined {
	let regexSource = "^";
	let lastIndex = 0;
	let groupCount = 0;
	let dirGroupIndex: number | undefined;
	let nameGroupIndex: number | undefined;

	for (const match of normalizedPattern.matchAll(placeholderPattern)) {
		const matchIndex = match.index;
		if (matchIndex > lastIndex)
			regexSource += escapeRegExp(normalizedPattern.slice(lastIndex, matchIndex));

		const token = match[0];
		if (token === "${dir}/" || token === "${dir}") {
			if (dirMode === "nonEmpty") {
				const trailingSlash = token === "${dir}/" ? "/" : "";
				if (dirGroupIndex === undefined) {
					groupCount++;
					dirGroupIndex = groupCount;
					regexSource += `(.+)${trailingSlash}`;
				} else {
					regexSource += `\\${dirGroupIndex}${trailingSlash}`;
				}
			}
			// In "empty" mode, both "${dir}/" and "${dir}" collapse to "".
		} else if (token === "${name}") {
			if (nameGroupIndex === undefined) {
				groupCount++;
				nameGroupIndex = groupCount;
				regexSource += "([^/]+)";
			} else {
				regexSource += `\\${nameGroupIndex}`;
			}
		}

		lastIndex = matchIndex + token.length;
	}

	if (lastIndex < normalizedPattern.length)
		regexSource += escapeRegExp(normalizedPattern.slice(lastIndex));

	regexSource += "$";

	const execResult = new RegExp(regexSource).exec(relativePath);
	if (!execResult)
		return undefined;

	return {
		dir: dirMode === "none" ? undefined : dirMode === "empty" ? "" : execResult[dirGroupIndex!],
		name: nameGroupIndex !== undefined ? execResult[nameGroupIndex] : undefined,
	};
}

function matchPattern(relativePath: string, pattern: string): PatternCaptures | undefined {
	const normalized = normalizePattern(pattern);
	if (!normalized)
		return undefined;

	if (!normalized.includes("${dir}"))
		return matchCompiledPattern(relativePath, normalized, "none");

	return matchCompiledPattern(relativePath, normalized, "empty")
		?? matchCompiledPattern(relativePath, normalized, "nonEmpty");
}

function applyPattern(pattern: string, captures: PatternCaptures): string | undefined {
	const normalized = normalizePattern(pattern);
	if (!normalized)
		return undefined;
	if (normalized.includes("${dir}") && captures.dir === undefined)
		return undefined;
	if (normalized.includes("${name}") && captures.name === undefined)
		return undefined;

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

function normalizeForComparison(filePath: string, pathModule: PathModule): string {
	const normalized = pathModule.normalize(filePath);
	const shouldLowercase = pathModule === path.win32 || (pathModule === path && isWin);
	return shouldLowercase ? normalized.toLowerCase() : normalized;
}

function getMappedCandidates(
	filePath: string,
	projectRoot: string,
	mappings: TestFileMappings,
	reverse: boolean,
	pathModule: PathModule,
): string[] {
	if (!mappings || typeof mappings !== "object" || Array.isArray(mappings))
		return [];

	const relativePath = getRelativePosixPath(filePath, projectRoot, pathModule);
	if (!relativePath)
		return [];

	const sourceNormalized = normalizeForComparison(filePath, pathModule);
	const candidates: string[] = [];

	for (const [implPattern, testPatternsValue] of Object.entries(mappings)) {
		const testPatterns = normalizeTargetPatterns(testPatternsValue);
		const sourcePatterns = reverse ? testPatterns : [implPattern];
		const targetPatterns = reverse ? [implPattern] : testPatterns;

		for (const sourcePattern of sourcePatterns) {
			const captures = matchPattern(relativePath, sourcePattern);
			if (!captures)
				continue;

			for (const targetPattern of targetPatterns) {
				const candidateRelativePath = applyPattern(targetPattern, captures);
				if (!candidateRelativePath)
					continue;

				const candidatePath = pathModule.join(projectRoot, ...candidateRelativePath.split("/"));
				if (normalizeForComparison(candidatePath, pathModule) !== sourceNormalized)
					candidates.push(candidatePath);
			}
		}
	}

	return uniq(candidates);
}

function getDefaultCandidates(
	filePath: string,
	projectRoot: string | undefined,
	fromFolder: "lib" | "test",
	toFolder: "lib" | "test",
	pathModule: PathModule,
): string[] {
	const relativePath = projectRoot ? getRelativePosixPath(filePath, projectRoot, pathModule) : undefined;
	const segments = relativePath ? relativePath.split("/") : filePath.split(pathModule.sep);
	if (!segments.length)
		return [];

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

		if (fromFolder === "test") {
			mapped.splice(folderIndex + 1, 0, "src");
			addCandidate(mapped);
		} else if (mapped[folderIndex + 1] === "src") {
			mapped.splice(folderIndex + 1, 1);
			addCandidate(mapped);
		}
	}

	addCandidate(segments);

	return uniq(candidates);
}

/**
 * Returns candidate test file paths for an implementation file according to `mappings`,
 * matching and resolving patterns relative to `projectRoot`.
 */
export function getCandidateTestFiles(filePath: string, projectRoot: string, mappings: TestFileMappings, pathModule: PathModule = path): string[] {
	return getMappedCandidates(filePath, projectRoot, mappings, false, pathModule);
}

/**
 * Returns candidate implementation file paths for a test file according to `mappings`,
 * matching and resolving patterns relative to `projectRoot`.
 */
export function getCandidateImplementationFiles(filePath: string, projectRoot: string, mappings: TestFileMappings, pathModule: PathModule = path): string[] {
	return getMappedCandidates(filePath, projectRoot, mappings, true, pathModule);
}

/**
 * Returns the first placeholder captures matched by any configured test pattern for `filePath`
 * relative to `projectRoot`, or `undefined` if `filePath` does not match any test pattern.
 */
export function matchConfiguredTestFile(filePath: string, projectRoot: string, mappings: TestFileMappings, pathModule: PathModule = path): PatternCaptures | undefined {
	if (!mappings || typeof mappings !== "object" || Array.isArray(mappings))
		return undefined;

	const relativePath = getRelativePosixPath(filePath, projectRoot, pathModule);
	if (!relativePath)
		return undefined;

	for (const testPatternsValue of Object.values(mappings)) {
		for (const testPattern of normalizeTargetPatterns(testPatternsValue)) {
			const captures = matchPattern(relativePath, testPattern);
			if (captures)
				return captures;
		}
	}

	return undefined;
}

/**
 * Returns candidate test file paths using the built-in `lib`/`test` segment-swapping behavior,
 * scoped to `projectRoot` when available.
 */
export function getDefaultCandidateTestFiles(filePath: string, projectRoot?: string, pathModule: PathModule = path): string[] {
	return getDefaultCandidates(filePath, projectRoot, "lib", "test", pathModule);
}

/**
 * Returns candidate implementation file paths using the built-in `test`/`lib` segment-swapping behavior,
 * scoped to `projectRoot` when available.
 */
export function getDefaultCandidateImplementationFiles(filePath: string, projectRoot?: string, pathModule: PathModule = path): string[] {
	return getDefaultCandidates(filePath, projectRoot, "test", "lib", pathModule);
}
