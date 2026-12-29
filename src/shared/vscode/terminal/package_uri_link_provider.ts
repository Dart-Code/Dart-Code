import * as path from "path";
import * as vs from "vscode";
import { Logger } from "../../interfaces";
import { PackageMap } from "../../pub/package_map";
import { notUndefined } from "../../utils";
import { fsPath, uriComparisonString } from "../../utils/fs";
import { WorkspaceContext } from "../../workspace";
import { isDartDocument } from "../editors";
import { DartPackageUriLink, findPackageUriLinks, formatLineColFragment } from "../terminal_link_provider_utils";
import { getAllProjectFolders } from "../utils";


export class DartPackageUriLinkProvider implements vs.TerminalLinkProvider<DartPackageUriLink>, vs.DocumentLinkProvider<vs.DocumentLink> {
	packageMaps: Record<string, PackageMap> | undefined;
	packageMapDiscovery: Promise<void> | undefined;
	private packageMapGeneration = 0;

	constructor(
		private readonly logger: Logger,
		readonly context: WorkspaceContext,
		private readonly locateBestProjectRoot: (folder: string) => string | undefined,
		private readonly getExcludedFolders: (f: vs.WorkspaceFolder | undefined) => string[],
		private readonly projectSearchDepth: number,
	) {
		context.events.onPackageMapChange.listen(() => {
			this.packageMapGeneration++;
			this.packageMaps = undefined;
			this.packageMapDiscovery = undefined;
		});
	}

	private async discoverPackageMaps(): Promise<void> {
		this.packageMapDiscovery ??= this.discoverPackageMapsUncached();
		return this.packageMapDiscovery;
	}

	private async discoverPackageMapsUncached(): Promise<void> {
		const generation = this.packageMapGeneration;
		const projectFolders = await getAllProjectFolders(this.logger, this.getExcludedFolders, { requirePubspec: true, searchDepth: this.projectSearchDepth });
		const packageMaps: Record<string, PackageMap> = {};
		for (const projectFolder of projectFolders)
			packageMaps[projectFolder] = PackageMap.loadForProject(this.logger, projectFolder);

		// Ignore stale results if package maps were invalidated while discovery was running.
		if (this.packageMapGeneration === generation)
			this.packageMaps = packageMaps;
	}

	private isKnownPackage(packageName: string): boolean {
		return !!(this.packageMaps && Object.values(this.packageMaps).find((m) => m.packages[packageName]));
	}

	private resolveFirstPackageUri(uri: string): string | undefined {
		if (!this.packageMaps)
			return undefined;
		for (const packageMap of Object.values(this.packageMaps)) {
			const filePath = packageMap.resolvePackageUri(uri);
			if (filePath)
				return filePath;
		}
		return undefined;
	}

	/**
	 * Resolves `uri` across all discovered workspace package maps, returning deduplicated
	 * file paths in discovery order.
	 */
	private resolvePackageUris(uri: string): string[] {
		if (!this.packageMaps)
			return [];

		const seenPaths = new Set<string>();
		const filePaths: string[] = [];
		for (const map of Object.values(this.packageMaps)) {
			const filePath = map.resolvePackageUri(uri);
			if (!filePath)
				continue;

			// Normalize and compare using VS Code's URI comparison semantics (case-insensitive
			// on Windows) so Pub Workspace members and projects sharing a dependency collapse
			// to a single entry.
			const normalizedPath = path.normalize(filePath);
			const key = uriComparisonString(vs.Uri.file(normalizedPath));
			if (seenPaths.has(key))
				continue;

			seenPaths.add(key);
			filePaths.push(normalizedPath);
		}
		return filePaths;
	}

	public async provideTerminalLinks(context: vs.TerminalLinkContext, _token: vs.CancellationToken): Promise<DartPackageUriLink[]> {
		return this.getLinks(context.line);
	}

	private async getLinks(content: string) {
		if (!this.packageMaps)
			await this.discoverPackageMaps();

		return findPackageUriLinks(content, (name) => this.isKnownPackage(name));
	}

	public handleTerminalLink(link: DartPackageUriLink): vs.ProviderResult<void> {
		const filePaths = this.resolvePackageUris(link.uri);

		if (!filePaths.length) {
			// No locations.
			void vs.window.showErrorMessage(`Unable to find root for package ${link.packageName}`);
			return;
		} else if (filePaths.length === 1) {
			// Single location, go straight there.
			void vs.commands.executeCommand("_dart.jumpToLineColInUri", vs.Uri.file(filePaths[0]), link.line, link.col);
		} else {
			// Multiple locations - go to the first one but show a Peek window.
			// Link line/col numbers are 1-based, whereas vs.Position is 0-based.
			const position = new vs.Position(
				Math.max(0, (link.line ?? 1) - 1),
				Math.max(0, (link.col ?? 1) - 1),
			);
			const locations: vs.Location[] = filePaths.map((filePath) => new vs.Location(vs.Uri.file(filePath), position));
			const first = locations[0];
			void vs.commands.executeCommand("editor.action.goToLocations", first.uri, first.range.start, locations, "gotoAndPeek", "No locations found");
		}
	}

	public async provideDocumentLinks(document: vs.TextDocument, _token: vs.CancellationToken): Promise<vs.DocumentLink[]> {
		if (!isDartDocument(document))
			return [];

		const projectFolder = this.locateBestProjectRoot(fsPath(document.uri));
		if (!projectFolder)
			return [];

		if (!this.packageMaps)
			await this.discoverPackageMaps();

		// Prefer using the package map for the current project to look this up, since the workspace might have multiple.
		const packageMap = this.packageMaps ? this.packageMaps[projectFolder] : undefined;
		if (!packageMap)
			return [];

		const links = await this.getLinks(document.getText());
		return links.map((link) => {
			const range = new vs.Range(document.positionAt(link.startIndex), document.positionAt(link.startIndex + link.length));
			// First try the current package URI, but call back to any match.
			const filePath = packageMap.resolvePackageUri(link.uri) ?? this.resolveFirstPackageUri(link.uri);
			if (!filePath)
				return undefined;
			return new vs.DocumentLink(range, vs.Uri.file(filePath).with({ fragment: formatLineColFragment(link) }));
		}).filter(notUndefined);
	}

}
