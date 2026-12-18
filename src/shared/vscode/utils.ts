import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { URL } from "url";
import * as vs from "vscode";
import { CodeActionKind, ExtensionKind, Position, Range, Selection, TextEditor, TextEditorRevealType, Uri, WorkspaceFolder, extensions, env as vsEnv, workspace } from "vscode";
import * as lsp from "vscode-languageclient";
import * as YAML from "yaml";
import { dartCodeExtensionIdentifier, projectSearchCacheTimeInMs, projectSearchProgressNotificationDelayInMs, projectSearchProgressText } from "../constants";
import { EventEmitter } from "../events";
import { IAmDisposable, Logger } from "../interfaces";
import { nullLogger } from "../logging";
import { cachedTestCapabilities } from "../test/version";
import { PromiseCompleter, disposeAll, flatMap, notUndefined } from "../utils";
import { sortBy } from "../utils/array";
import { SimpleTimeBasedCache } from "../utils/cache";
import { findProjectFoldersWithDetails, forceWindowsDriveLetterToUppercase, fsPath, isWithinPathOrEqual, projectSearchConcurrency, safeRealpathSync } from "../utils/fs";
import { mapWithConcurrency } from "../utils/promises";
import { withProgressIfSlow } from "./progress";
import { isKnownCloudIde } from "./utils_cloud";

export const SourceSortMembersCodeActionKind = CodeActionKind.Source.append("sortMembers");

const dartExtension = extensions.getExtension(dartCodeExtensionIdentifier);
export const hostKind = getHostKind();

interface ProjectFolderSearchResults { projectFolders: string[], excludedFolders: Set<string> };

interface CachedProjectFolderSearchResults {
	/** Cached results for `requirePubspec: false` (all projects in unsorted BFS order). */
	allProjects?: ProjectFolderSearchResults;
	/** Cached results for `requirePubspec: true` (pubspec-only projects in unsorted BFS order). */
	pubspecProjects?: ProjectFolderSearchResults;
}

const projectFolderCache = new SimpleTimeBasedCache<CachedProjectFolderSearchResults>();
let inProgressProjectFolderSearch: Promise<void> | undefined;

export function clearCaches(): void {
	// TODO(dantup): shared is not supposed to have state. A recent test issue was because
	//  this function was called in the test version and not the extension.
	//  Perhaps it's time to just drop the shared folder now the legacy DAPs are (mostly) gone.
	inProgressProjectFolderSearch = undefined;
	projectFolderCache.clear();
	cachedTestCapabilities.clear();
}

// The extension kind is declared as Workspace, but VS Code will return UI in the
// case that there is no remote extension host.
export const isRunningLocally =
	// Some cloud IDEs mis-report the extension kind, so if we _know_ something is a cloud IDE,
	// override that.
	!isKnownCloudIde(vs.env.appName)
	&& (!dartExtension || dartExtension.extensionKind === ExtensionKind.UI);

/**
 * Returns the base directory for resolving workspace-relative paths: the directory of the
 * saved workspace file (`file:` scheme) if open, otherwise the first local (`file:` scheme)
 * workspace folder, or `undefined` if no local workspace is open.
 */
export function getWorkspaceBaseDirectory(): string | undefined {
	if (workspace.workspaceFile?.scheme === "file")
		return path.dirname(fsPath(workspace.workspaceFile));

	const folder = workspace.workspaceFolders?.find((wf) => wf.uri.scheme === "file");
	return folder ? fsPath(folder.uri) : undefined;
}

/**
 * Resolves a configured path by expanding a leading `~/` to the home directory and resolving
 * relative paths against the workspace file directory or first workspace folder.
 *
 * Returns `undefined` for `undefined`, non-string, or empty string inputs so blank settings
 * behave as unset instead of resolving to the workspace root directory.
 */
export function resolvePaths(p: string | undefined): string | undefined {
	if (typeof p !== "string" || !p)
		return undefined;

	if (p.startsWith("~/"))
		return path.join(os.homedir(), p.substr(2));
	if (!path.isAbsolute(p)) {
		const relativePathBase = getWorkspaceBaseDirectory();
		if (relativePathBase)
			return path.join(relativePathBase, p);
	}
	return p;
}

export function getDartWorkspaceFolders(): WorkspaceFolder[] {
	if (!workspace.workspaceFolders)
		return [];
	return workspace.workspaceFolders.filter(isDartWorkspaceFolder);
}

async function getAnalysisOptionsExcludedFolders(
	logger: Logger,
	projectFolders: string[],
): Promise<Map<string, string[]>> {
	const entries = await mapWithConcurrency(projectFolders, projectSearchConcurrency, async (projectFolder): Promise<[string, string[]]> => {
		const results: string[] = [];
		const analysisOptionsPath = path.join(projectFolder, "analysis_options.yaml");
		try {
			const analysisOptionsContent = await fs.promises.readFile(analysisOptionsPath, "utf8");
			// Do a fast string check first (like `pubspecContentReferencesFlutter`), because YAML parse can be slow in comparison.
			if (!analysisOptionsContent.includes("exclude"))
				return [projectFolder, results];

			const yaml = YAML.parse(analysisOptionsContent) as { analyzer?: { exclude?: unknown } } | undefined;
			const excluded = yaml?.analyzer?.exclude;
			if (excluded && Array.isArray(excluded)) {
				for (const rawExclude of excluded as unknown[]) {
					if (typeof rawExclude !== "string")
						continue;
					let exclude = rawExclude;

					// Only exclude an entire folder if the /** is at the end. If it's
					// something like foo/**/*.generated.* then it does not exclude
					// everything in foo.
					if (exclude.endsWith("/**"))
						exclude = exclude.substring(0, exclude.length - 3);

					// Handle relative paths.
					if (!exclude.startsWith("/"))
						exclude = path.join(projectFolder, exclude);

					// Now, if no wildcards remain in the path, we can use it as an exclusion.
					if (!exclude.includes("*"))
						results.push(exclude);
				}
			}
		} catch (e: unknown) {
			const err = e as { code?: unknown } | undefined;
			if (err?.code !== "ENOENT") // Don't warn for missing files.
				logger.error(`Failed to read ${analysisOptionsPath}: ${String(e)}`);
		}
		return [projectFolder, results];
	});

	return new Map(entries);
}

function getCachedProjectFolderResults(
	cached: CachedProjectFolderSearchResults | undefined,
	options: { sort?: boolean; requirePubspec?: boolean },
): ProjectFolderSearchResults | undefined {
	const entry = options.requirePubspec ? cached?.pubspecProjects : cached?.allProjects;
	if (!entry)
		return undefined;

	return {
		excludedFolders: new Set(entry.excludedFolders),
		projectFolders: options.sort
			? sortBy([...entry.projectFolders], (p) => p.toLowerCase())
			: [...entry.projectFolders],
	};
}

export class ProjectFinder {
	constructor(
		private readonly logger: Logger,
		private readonly getExcludedFolders: ((f: WorkspaceFolder | undefined) => string[]) | undefined,
	) { }

	public async findAllProjectFolders(
		options: { sort?: boolean; requirePubspec?: boolean, searchDepth: number, workspaceFolders?: WorkspaceFolder[], onlyWorkspaceRoots?: boolean },
	) {
		return getAllProjectFolders(this.logger, this.getExcludedFolders, options);
	}
}

export async function getAllProjectFolders(
	logger: Logger,
	getExcludedFolders: ((f: WorkspaceFolder | undefined) => string[]) | undefined,
	options: { sort?: boolean; requirePubspec?: boolean, searchDepth: number, workspaceFolders?: WorkspaceFolder[], onlyWorkspaceRoots?: boolean },
) {
	// TODO(dantup): The term "Project" is a bit ambiguous, and some places that call here really want "pub roots" (eg. the package, or if it's
	//  part of a Pub Workspace, the pub workspace root), and some want the packages (eg. the things that have a pubspec.yaml and a name).
	//  Perhaps consider a GLOSSARY.md and define terms to use consistently (and match don't use "Project" at all?).
	const results = await getAllProjectFoldersAndExclusions(logger, getExcludedFolders, options);
	return results.projectFolders;
}

export async function getAllProjectFoldersAndExclusions(
	logger: Logger,
	getExcludedFolders: ((f: WorkspaceFolder | undefined) => string[]) | undefined,
	options: { sort?: boolean; requirePubspec?: boolean, searchDepth: number, workspaceFolders?: WorkspaceFolder[], onlyWorkspaceRoots?: boolean },
): Promise<ProjectFolderSearchResults> {
	const workspaceFolders = options.workspaceFolders ?? getDartWorkspaceFolders();

	// If an existing search is in progress, wait because it might populate the cache with the results
	// we want.
	while (inProgressProjectFolderSearch)
		await inProgressProjectFolderSearch;

	const effectiveSearchDepth = options.onlyWorkspaceRoots ? 1 : options.searchDepth;
	const initialExcludedFolders = getExcludedFolders ? flatMap(workspaceFolders, getExcludedFolders) : [];
	const cacheKey = JSON.stringify({
		excludedFolders: initialExcludedFolders,
		onlyWorkspaceRoots: !!options.onlyWorkspaceRoots,
		searchDepth: effectiveSearchDepth,
		workspaceFolders: workspaceFolders.map((f) => f.uri.toString()),
	});
	const cachedFolders = getCachedProjectFolderResults(projectFolderCache.get(cacheKey), options);
	if (cachedFolders) {
		logger.info(`Returning cached results for project search`);
		return cachedFolders;
	}

	// Track this search so other searches can wait on it.
	const completer = new PromiseCompleter<void>();
	inProgressProjectFolderSearch = completer.promise;
	const tokenSource = new vs.CancellationTokenSource();
	try {
		let startTimeMs = new Date().getTime();

		const topLevelFolders = workspaceFolders.map((w) => fsPath(w.uri));
		const resultsPromise = findProjectFoldersWithDetails(logger, topLevelFolders, initialExcludedFolders, { ...options, sort: false }, tokenSource.token);

		tokenSource.token.onCancellationRequested((_) => {
			logger.info(`Project search was cancelled after ${new Date().getTime() - startTimeMs}ms (was searching ${options.searchDepth} levels)`);
		});
		await withProgressIfSlow(
			resultsPromise,
			tokenSource,
			projectSearchProgressText,
			{ showAfterMs: projectSearchProgressNotificationDelayInMs },
		);
		const wasCancelled = tokenSource.token.isCancellationRequested;
		tokenSource.dispose();

		const foundProjects = await resultsPromise;
		logger.info(`Took ${new Date().getTime() - startTimeMs}ms to search for ${foundProjects.length} projects (${options.searchDepth} levels)`);
		logger.info(`    Found projects:`);
		for (const project of foundProjects)
			logger.info(`        ${project.folder}`);
		startTimeMs = new Date().getTime();

		// Filter out any folders excluded by analysis_options.
		let exclusionsByFolder = new Map<string, string[]>();
		if (!wasCancelled) {
			try {
				exclusionsByFolder = await getAnalysisOptionsExcludedFolders(logger, foundProjects.map((p) => p.folder));
			} catch (e) {
				logger.error(`Failed to filter out analysis_options exclusions: ${String(e)}`);
			}
		}

		const collectExclusions = (projects: typeof foundProjects): string[] => {
			const exclusions: string[] = [];
			for (const p of projects) {
				const folderExclusions = exclusionsByFolder.get(p.folder);
				if (folderExclusions?.length)
					exclusions.push(...folderExclusions);
			}
			return exclusions;
		};
		const applyExclusions = (projects: typeof foundProjects, analysisExclusions: string[]): ProjectFolderSearchResults => {
			const filteredFolders = analysisExclusions.length
				? projects.filter((p) => !analysisExclusions.some((ex) => isWithinPathOrEqual(p.folder, ex))).map((p) => p.folder)
				: projects.map((p) => p.folder);
			return {
				excludedFolders: new Set([...initialExcludedFolders, ...analysisExclusions]),
				projectFolders: filteredFolders,
			};
		};

		const allAnalysisExclusions = collectExclusions(foundProjects);
		const allProjectsResult = applyExclusions(foundProjects, allAnalysisExclusions);

		if (!wasCancelled)
			logger.info(`Took ${new Date().getTime() - startTimeMs}ms to filter out excluded projects (${allAnalysisExclusions.length} exclusion rules). ${allProjectsResult.projectFolders.length} projects remain.`);

		let pubspecProjectsResult: ProjectFolderSearchResults | undefined;
		if (options.requirePubspec || !options.onlyWorkspaceRoots) {
			const pubspecCandidates = foundProjects.filter((p) => p.hasPubspec);
			if (pubspecCandidates.length === foundProjects.length) {
				pubspecProjectsResult = allProjectsResult;
			} else {
				const pubspecAnalysisExclusions = collectExclusions(pubspecCandidates);
				pubspecProjectsResult = applyExclusions(pubspecCandidates, pubspecAnalysisExclusions);
			}
		}

		// Cache the results only if we're still the active run and weren't cancelled.
		if (inProgressProjectFolderSearch === completer.promise && !wasCancelled) {
			const existingCached = projectFolderCache.get(cacheKey);
			const cacheEntry: CachedProjectFolderSearchResults = {
				allProjects: !options.requirePubspec ? allProjectsResult : existingCached?.allProjects,
				pubspecProjects: pubspecProjectsResult ?? existingCached?.pubspecProjects,
			};
			projectFolderCache.add(cacheKey, cacheEntry, projectSearchCacheTimeInMs);
		}

		const activeResult = options.requirePubspec ? (pubspecProjectsResult ?? allProjectsResult) : allProjectsResult;
		return {
			excludedFolders: new Set(activeResult.excludedFolders),
			projectFolders: options.sort
				? sortBy([...activeResult.projectFolders], (p) => p.toLowerCase())
				: [...activeResult.projectFolders],
		};
	} finally {
		// Clear the promise if it's still ours.
		completer.resolve();
		if (inProgressProjectFolderSearch === completer.promise)
			inProgressProjectFolderSearch = undefined;
		tokenSource.dispose();
	}
}

export function isDartWorkspaceFolder(folder?: WorkspaceFolder): boolean {
	if (folder?.uri.scheme !== "file")
		return false;

	// Currently we don't have good logic to know what's a Dart folder.
	// We could require a pubspec, but it's valid to just write scripts without them.
	// For now, nothing calls this that will do bad things if the folder isn't a Dart
	// project so we can review amend this in future if required.
	return true;
}

export function isInsideFolderNamed(fileOrUri: Uri | string | undefined, folderName: string): boolean {
	if (!fileOrUri)
		return false;

	const uri = typeof fileOrUri === "string" ? Uri.file(fileOrUri) : fileOrUri;
	const filePath = typeof fileOrUri === "string" ? fileOrUri : fsPath(fileOrUri);
	const ws = workspace.getWorkspaceFolder(uri);
	if (!ws)
		return false;

	const relPath = path.relative(fsPath(ws.uri).toLowerCase(), filePath.toLowerCase());
	const segments = relPath.split(path.sep);

	return segments.includes(folderName.toLowerCase());
}

/// Returns whether [fileOrUri] is inside a hidden folder (a folder whose name
/// starts with `.`), relative to its containing workspace folder.
export function isInHiddenFolder(fileOrUri: Uri | string | undefined): boolean {
	if (!fileOrUri)
		return false;

	const uri = typeof fileOrUri === "string" ? Uri.file(fileOrUri) : fileOrUri;
	const filePath = typeof fileOrUri === "string" ? fileOrUri : fsPath(fileOrUri);
	const ws = workspace.getWorkspaceFolder(uri);

	// If no workspace folder was found, just check the filename itself.
	const relPath = ws
		? path.relative(fsPath(ws.uri).toLowerCase(), filePath.toLowerCase())
		: path.basename(filePath);
	const segments = relPath.split(path.sep);

	// `..` segments (eg. for files outside the workspace folder) are not
	// hidden folders.
	return segments.some((segment) => segment !== ".." && segment.startsWith("."));
}

export function lspToRange(range: lsp.Range): Range {
	return new Range(lspToPosition(range.start), lspToPosition(range.end));
}


export function lspToPosition(position: lsp.Position): Position {
	return new Position(position.line, position.character);
}

// Translates an offset/length to a Range.
// NOTE: Does not wrap lines because it does not have access to a TextDocument to know
// where the line ends.

export function showCode(editor: TextEditor, displayRange: Range, highlightRange: Range, selectionRange?: Range): void {
	if (selectionRange)
		editor.selection = new Selection(selectionRange.start, selectionRange.end);

	// Ensure the code is visible on screen.
	editor.revealRange(displayRange, TextEditorRevealType.InCenterIfOutsideViewport);

	// TODO: Implement highlighting
	// See https://github.com/Microsoft/vscode/issues/45059
}

function trimTrailingSlashes(s: string) {
	return s.replace(/[/\\]+$/, "");
}

export function warnIfPathCaseMismatch(logger: Logger, p: string, pathDescription: string, helpText: string) {
	const userPath = trimTrailingSlashes(forceWindowsDriveLetterToUppercase(p));
	const realPath = fs.existsSync(userPath) && trimTrailingSlashes(forceWindowsDriveLetterToUppercase(safeRealpathSync(userPath, { useNative: true })));
	// Since realpathSync.native will resolve symlinks, we'll only show these warnings
	// when there was no symlink (eg. the lowercase version of both paths match).
	if (userPath && realPath && userPath.toLowerCase() === realPath.toLowerCase() && userPath !== realPath) {
		const message = `The casing of ${pathDescription} does not match the casing on disk; please ${helpText}. `
			+ `Expected ${realPath} but got ${userPath}`;
		logger.warn(message);
		void vs.window.showWarningMessage(message);
		return true;
	}
	return false;
}

const allowedBrowserSchemes = new Set(["http", "https"]);

/**
 * Parses and validates that `url` is a well-formed `http:` or `https:` URL.
 *
 * Validates syntax with both `Uri.parse(..., true)` and `URL`, returning the `Uri` for `openExternal`
 * so characters such as `$`, `[`, and encoded query parameters retain their VS Code URI form.
 */
function parseAllowedBrowserUri(url: unknown, logger: Logger): Uri | undefined {
	if (typeof url !== "string" || !url) {
		logger.warn(`Unable to open invalid external URL: ${String(url)}`);
		return undefined;
	}

	let uri: Uri;
	try {
		// Parse in strict mode so empty or schemeless inputs fail instead of defaulting to `file:`.
		uri = Uri.parse(url, true);
	} catch {
		logger.warn(`Unable to open malformed external URL: ${url}`);
		return undefined;
	}

	const scheme = uri.scheme.toLowerCase();
	if (!allowedBrowserSchemes.has(scheme)) {
		logger.warn(`Unable to open external URL with unsupported scheme "${uri.scheme}": ${url}`);
		return undefined;
	}

	// Require a non-empty authority (rejecting inputs like `http://`, `http:foo`, or `http:///foo`)
	// and verify host/port syntax via `URL`.
	if (!uri.authority) {
		logger.warn(`Unable to open invalid external URL: ${url}`);
		return undefined;
	}

	try {
		new URL(url);
	} catch {
		logger.warn(`Unable to open malformed external URL: ${url}`);
		return undefined;
	}

	return uri.scheme === scheme ? uri : uri.with({ scheme });
}

class EnvUtils {
	/**
	 * Opens an HTTP or HTTPS URL in the external browser.
	 *
	 * Returns `false` without calling `openExternal` if the URL is invalid or uses another scheme.
	 */
	public async openInBrowser(url: string, logger: Logger = nullLogger): Promise<boolean> {
		const uri = parseAllowedBrowserUri(url, logger);
		if (!uri)
			return false;

		logger.info(`Opening external URL: ${url}`);
		return vsEnv.openExternal(uri);
	}

	public async exposeUrl(urlString: string, logger: Logger): Promise<string> {
		const uri = vs.Uri.parse(urlString, true);
		logger.info(`Exposing URL: ${uri.toString()}`);
		const isWebSocket = uri.scheme === "ws" || uri.scheme === "wss";
		const isSecure = uri.scheme === "wss" || uri.scheme === "https";

		// TODO: Remove this scheme mapping when https://github.com/microsoft/vscode/issues/84819
		// is resolved.
		let fakeScheme = uri.scheme;
		if (isWebSocket)
			fakeScheme = isSecure ? "https" : "http";

		const url = new URL(urlString);

		// Ensure the URL always has a port, as some cloud providers fail to expose URLs correctly
		// that don't have explicit port numbers.
		//
		// Additionally, on some cloud providers we get an IPv6 loopback which fails to connect
		// correctly. Assume that if we get this, it's safe to use the "localhost" hostname.
		const fakeHostname = url.hostname === "[::]" ? "localhost" : url.hostname;
		const fakePort = url.port || (isSecure ? "443" : "80"); // Don't change to ??, port can be empty string!
		const fakeAuthority = `${fakeHostname}:${fakePort}`;

		const uriToMap = uri.with({ scheme: fakeScheme, authority: fakeAuthority });
		logger.info(`Mapping URI: ${uriToMap.toString()}`);

		const mappedUri = await vsEnv.asExternalUri(uriToMap);
		logger.info(`Mapped URI: ${mappedUri.toString()}`);

		// Now we need to map the scheme back to WS if that's what was originally asked for, however
		// we need to take into account whether asExternalUri pushed is up to secure, so use
		// the http/https to decide which to go back to.
		let newScheme = mappedUri.scheme;
		if (isWebSocket)
			// Note: We use mappedUri.scheme here and not isSecure because we
			// care if the *exposed* URI is secure.
			newScheme = mappedUri.scheme === "https" ? "wss" : "ws";

		const mappedUrl = new URL(uriToString(mappedUri));
		logger.info(`Mapped URL: ${mappedUrl.toString()}`);

		// Copy the important (mapped) parts back onto the original URL, preserving
		// the path/querystring that was not messed with by VS Code's Uri class.
		url.protocol = newScheme;
		url.host = mappedUrl.host;
		url.port = mappedUrl.port;
		logger.info(`Final URL: ${url.toString()}`);

		return url.toString();
	}
}

function uriToString(uri: vs.Uri) {
	return uri.toString()
		.replace(/%24/g, "$")
		.replace(/%5B/g, "[");
}

export function treeLabel(item: vs.TreeItem): string | undefined {
	if (!item.label || typeof item.label === "string")
		return item.label;
	return item.label.label;
}

export const envUtils = new EnvUtils();

function usedEditorColumns(): Set<number> {
	return new Set(vs.window.visibleTextEditors.map((e) => e.viewColumn).filter(notUndefined));
}

export function firstNonEditorColumn(): vs.ViewColumn | undefined {
	const usedColumns = usedEditorColumns();
	for (let i = 1; i <= 9; i++) {
		if (!usedColumns.has(i))
			return i;
	}
}

export function firstEditorColumn(): vs.ViewColumn | undefined {
	const usedColumns = usedEditorColumns();
	for (let i = 1; i <= 9; i++) {
		if (usedColumns.has(i))
			return i;
	}
}

export function createWatcher(pattern: string, emitter: EventEmitter<vs.Uri | void>) {
	const watcher = vs.workspace.createFileSystemWatcher(pattern);
	watcher.onDidChange((uri) => emitter.fire(uri));
	watcher.onDidCreate((uri) => emitter.fire(uri));
	watcher.onDidDelete((uri) => emitter.fire(uri));
	return watcher;
}

function getHostKind(): string | undefined {
	return buildHostKind(vs.env);
}


/// Builds a string for analytics/logging purposes that describes the environment that the extension is running in.
///
/// appName is passed only to detect cloud IDEs and is not part of the string, since that is reported separately.
///
/// The returned string is essentially `$appHost-$remoteName` but with some cleanup to avoid redundant or duplicated values, and to
/// shorten domains to top-levels.
export function buildHostKind({ appName, appHost, remoteName }: { appName?: string, appHost?: string, remoteName?: string }): string | undefined {
	const topLevelDomainRegex = new RegExp(".*\\.(.*\\..*)$");
	const withoutNumbersRegex = new RegExp("(.*?)[\\d.\\-:]*$");
	const regexes = [topLevelDomainRegex, withoutNumbersRegex];

	// Fix any known cloud IDEs incorrectly using the default "desktop" value.
	if (isKnownCloudIde(appName) && appHost === "desktop")
		appHost = "web";

	/// Clean up domains to only top level domains without ports and no
	/// local domains.
	function cleanString(input: string | undefined): string | undefined {
		if (!input)
			return input;

		for (const regex of regexes) {
			const match = regex.exec(input);
			if (match)
				input = match[1];
		}

		if (input.endsWith(".local") || input.endsWith("localhost")) {
			input = undefined;
		}

		// Assume desktop by default.
		if (input === "desktop")
			input = undefined;

		return input;
	}

	remoteName = cleanString(remoteName);
	appHost = cleanString(appHost);

	// Handle some white-listed strings as suffixes or prefixes so known cloud IDEs like
	// Firebase Studio show up better.
	const hostAllowlist = [
		"cloudworkstations.dev", // Firebase Studio / IDX
		"cloudshell.dev",
		"coder.app",
		"coding.net",
		"server-distro", // Always after other values
	];

	for (const allowedHost of hostAllowlist) {
		if (appHost === allowedHost || appHost?.endsWith(`.${allowedHost}`) || remoteName === allowedHost || remoteName?.endsWith(`.${allowedHost}`))
			return allowedHost;
	}

	// There are a lot of uses of "server-distro" that have domains suffixed.
	// We don't care too much about the specific domains for these, we should
	// just group them all as "server-distro".
	if (appHost?.startsWith("server-distro") || remoteName?.startsWith("server-distro"))
		return "server-distro";

	if (appHost && remoteName && appHost !== remoteName)
		return `${appHost}-${remoteName}`;
	else if (appHost)
		return appHost;
	else if (remoteName)
		return remoteName;
	else
		return undefined;
}

/**
 * Creates a `CancellationTokenSource` that is cancelled as soon as any of the supplied tokens are cancelled.
 */
export function createCombinedCancellationTokenSource(...tokens: Array<vs.CancellationToken | undefined>): { token: vs.CancellationToken } & IAmDisposable {
	const tokenSource = new vs.CancellationTokenSource();
	const disposables: IAmDisposable[] = [tokenSource];
	for (const token of tokens) {
		if (!token)
			continue;
		if (token.isCancellationRequested)
			tokenSource.cancel();
		else
			disposables.push(token.onCancellationRequested(() => tokenSource.cancel()));
	}
	return {
		dispose: () => disposeAll(disposables),
		token: tokenSource.token,
	};
}
