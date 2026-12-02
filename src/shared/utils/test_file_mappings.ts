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

interface PatternCaptures {
	dir: string;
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

function matchPattern(relativePath: string, pattern: string): PatternCaptures | undefined {
	const normalized = normalizePattern(pattern);
	if (!normalized)
		return undefined;

	let regexSource = "^";
	let lastIndex = 0;
	let groupCount = 0;
	const dirGroupIndices: number[] = [];
	let nameGroupIndex: number | undefined;

	for (const match of normalized.matchAll(placeholderPattern)) {
		const matchIndex = match.index;
		if (matchIndex > lastIndex)
			regexSource += escapeRegExp(normalized.slice(lastIndex, matchIndex));

		const token = match[0];
		if (token === "${dir}/") {
			groupCount++;
			dirGroupIndices.push(groupCount);
			regexSource += "(?:(.+)/)?";
		} else if (token === "${dir}") {
			groupCount++;
			dirGroupIndices.push(groupCount);
			regexSource += "(.*)";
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

	if (lastIndex < normalized.length)
		regexSource += escapeRegExp(normalized.slice(lastIndex));

	regexSource += "$";

	const execResult = new RegExp(regexSource).exec(relativePath);
	if (!execResult)
		return undefined;

	const dirValues = dirGroupIndices.map((idx) => execResult[idx] ?? "");
	if (dirValues.length > 1 && dirValues.some((value) => value !== dirValues[0]))
		return undefined;

	return {
		dir: dirValues[0] ?? "",
		name: nameGroupIndex !== undefined ? execResult[nameGroupIndex] : undefined,
	};
}

function applyPattern(pattern: string, captures: PatternCaptures): string | undefined {
	const normalized = normalizePattern(pattern);
	if (!normalized)
		return undefined;
	if (normalized.includes("${name}") && captures.name === undefined)
		return undefined;

	const applied = normalized.replace(placeholderPattern, (token) => {
		if (token === "${dir}/")
			return captures.dir ? `${captures.dir}/` : "";
		if (token === "${dir}")
			return captures.dir;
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
