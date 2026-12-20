import * as fs from "fs";
import * as path from "path";
import { TextDecoder, TextEncoder } from "util";
import * as vs from "vscode";
import { DartCapabilities } from "../../../../../src/shared/capabilities/dart";
import { DartWorkspaceContext, Logger } from "../../../../../src/shared/interfaces";
import { PackageNameCompletionData, PubApi } from "../../../../../src/shared/pub/api";
import { GitPubPackage, PackageCacheData, PackageInfo, PathPubPackage, PickablePackage } from "../../../../../src/shared/pub/pub_add";
import { fsPath } from "../../../../../src/shared/utils/fs";
import { Context } from "../../../../../src/shared/vscode/workspace";
import { Analytics, AnalyticsEvent } from "../analytics";
import * as util from "../utils";
import { getProjectSelection } from "../utils/vscode/projects";
import { BaseSdkCommands } from "./sdk";

const cacheFilename = "package_cache.json";
const knownFlutterSdkPackages = [
	"flutter",
	"flutter_test",
	"flutter_driver",
	"flutter_localizations",
	"integration_test",
];
const devPrefix = "dev:";

export class AddDependencyCommand extends BaseSdkCommands {
	private readonly extensionStorageUri: vs.Uri;
	public cache: PackageCacheData | undefined;
	private nextPackageNameFetchTimeout: NodeJS.Timeout | undefined;
	private _isDisposed = false;
	public readonly initialLoadPromise: Promise<void>;
	public currentFetchPromise: Promise<void> | undefined;

	constructor(
		logger: Logger,
		context: Context,
		workspace: DartWorkspaceContext,
		dartCapabilities: DartCapabilities,
		private readonly pubApi: PubApi,
		private readonly analytics: Analytics,
		extensionStorageUri?: vs.Uri,
	) {
		super(logger, context, workspace, dartCapabilities);

		this.disposables.push(vs.commands.registerCommand("dart.addDependency", (uri: string | vs.Uri | undefined) => this.promptAndAddDependency(uri, false)));
		this.disposables.push(vs.commands.registerCommand("dart.addDevDependency", (uri: string | vs.Uri | undefined) => this.promptAndAddDependency(uri, true)));
		this.disposables.push(vs.commands.registerCommand("_dart.addDependency", this.addDependency.bind(this)));
		this.disposables.push(vs.commands.registerCommand("_dart.removeDependency", this.removeDependency.bind(this)));

		this.extensionStorageUri = extensionStorageUri ?? context.extensionStorageUri;
		// Kick off async work to fetch then queue a new check.
		this.initialLoadPromise = this.loadAndFetch().catch((e) => {
			if (!this._isDisposed)
				this.logger.error(e);
		});
	}

	public get isDisposed(): boolean {
		return this._isDisposed;
	}

	public get hasPendingPackageNameFetchTimeout(): boolean {
		return this.nextPackageNameFetchTimeout !== undefined;
	}

	private async loadAndFetch() {
		try {
			await this.loadPackageCache();
		} finally {
			if (!this._isDisposed)
				this.queueNextPackageNameFetch(this.cache?.cacheTimeRemainingMs ?? 0);
		}
	}

	private async loadPackageCache(): Promise<void> {
		try {
			const bytes = await vs.workspace.fs.readFile(this.packageNameCacheUri);
			if (this._isDisposed)
				return;
			const contents = new TextDecoder().decode(bytes);
			this.cache = PackageCacheData.fromJson(contents.toString());
			this.logger.info(`Loaded ${this.cache?.packageNames.length} package names from ${this.packageNameCacheUri.toString()}`);
		} catch (e) {
			if (!this._isDisposed)
				this.logger.info(`Failed to read package cache file: ${String(e)}`);
		}
	}

	private get packageNameCacheUri(): vs.Uri {
		return vs.Uri.joinPath(this.extensionStorageUri, cacheFilename);
	}

	private async savePackageCache(): Promise<void> {
		try {
			const json = this.cache?.toJson();
			if (json && !this._isDisposed) {
				const bytes = new TextEncoder().encode(json);
				await vs.workspace.fs.writeFile(this.packageNameCacheUri, bytes);
				if (!this._isDisposed)
					this.logger.info(`Saved ${this.cache?.packageNames.length} in ${this.packageNameCacheUri.toString()}`);
			}
		} catch (e) {
			if (!this._isDisposed)
				this.logger.error(`Failed to save package cache file: ${String(e)}`);
		}
	}

	private clearNextPackageNameFetchTimeout(): void {
		if (this.nextPackageNameFetchTimeout) {
			clearTimeout(this.nextPackageNameFetchTimeout);
			this.nextPackageNameFetchTimeout = undefined;
		}
	}

	private queueNextPackageNameFetch(ms: number) {
		this.clearNextPackageNameFetchTimeout();
		if (this._isDisposed)
			return;
		this.nextPackageNameFetchTimeout = setTimeout(() => {
			this.nextPackageNameFetchTimeout = undefined;
			const fetchPromise = this.fetchPackageNames()
				.catch((e) => {
					if (!this._isDisposed)
						this.logger.error(e);
				})
				.finally(() => {
					if (this.currentFetchPromise === fetchPromise)
						this.currentFetchPromise = undefined;
				});
			this.currentFetchPromise = fetchPromise;
		}, ms).unref();
	}

	private async fetchPackageNames(): Promise<void> {
		if (this._isDisposed)
			return;

		this.logger.info(`Caching Pub package names from ${this.pubApi.pubUrlBase}...`);
		let results: PackageNameCompletionData | undefined;
		try {
			results = await this.pubApi.getPackageNames();
		} catch (e) {
			if (!this._isDisposed)
				this.logger.error(`Failed to fetch Pub package names: ${String(e)}`);
		}
		if (this._isDisposed)
			return;

		if (results?.packages) {
			try {
				this.cache = PackageCacheData.fromPackageNames(results.packages);
				await this.savePackageCache();
			} catch (e) {
				if (!this._isDisposed)
					this.logger.error(`Failed to cache Pub package names: ${String(e)}`);
			}
		} else {
			this.logger.error(`Pub package name results were invalid`);
		}
		if (!this._isDisposed)
			this.queueNextPackageNameFetch(PackageCacheData.maxCacheAgeMs);
	}

	/**
	 * Cancels pending package-name cache refreshes, clears cached package names, and disposes registered commands.
	 */
	public override dispose(): void {
		this._isDisposed = true;
		this.clearNextPackageNameFetchTimeout();
		this.cache = undefined;
		super.dispose();
	}

	private async promptAndAddDependency(uri: string | vs.Uri | undefined, isDevDependency: boolean) {
		this.analytics.log(AnalyticsEvent.Command_AddDependency);

		let selectedOption = await this.promptForPackageInfo();
		if (!selectedOption)
			return;

		let packageInfo: PackageInfo | undefined;
		if (typeof selectedOption === "string") {
			selectedOption = selectedOption.trim();
			// For convenience, we handle string URLs/paths too.
			if (selectedOption.startsWith("http://") || selectedOption.startsWith("https://"))
				packageInfo = await this.promptForGitPackageInfo(selectedOption);
			else if (selectedOption.includes("/") || selectedOption.includes("\\"))
				packageInfo = await this.promptForPathPackageInfo(selectedOption);
			else
				packageInfo = { packageNames: selectedOption, marker: undefined };
		} else {
			switch (selectedOption.marker) {
				case "PATH":
					packageInfo = await this.promptForPathPackageInfo();
					break;
				case "GIT":
					packageInfo = await this.promptForGitPackageInfo();
					break;
				case undefined:
					packageInfo = selectedOption;
					break;
			}
		}

		if (!packageInfo)
			return;

		let uris: vs.Uri[];
		if (!uri || !(uri instanceof vs.Uri)) {
			const projectFolders = await getProjectSelection(this.logger, "Select which project(s) to add the dependency to");
			// If the user cancelled, bail out (otherwise we'll prompt them again below).
			if (!projectFolders)
				return;
			uris = projectFolders.map((folder) => vs.Uri.file(folder));
		} else {
			uris = [uri];
		}

		return this.addDependency(uris, packageInfo, isDevDependency);
	}

	/// Note: This is called by quick-fix as well as directly from the command palette.
	private async addDependency(urisOrPaths: Array<string | vs.Uri>, selectedPackage: PackageInfo, isDevDependency: boolean) {
		const uris = urisOrPaths.map((uriOrPath) => typeof uriOrPath === "string" ? vs.Uri.file(uriOrPath) : uriOrPath);

		const commandsArgs: string[][] = [];
		let forceFlutter = false;
		if (selectedPackage.marker === "GIT") {
			const args = ["add", selectedPackage.packageName, `--git-url=${selectedPackage.url}`];
			if (selectedPackage.ref) {
				args.push(`--git-ref=${selectedPackage.ref}`);
			}
			if (selectedPackage.path) {
				args.push(`--git-path=${selectedPackage.path}`);
			}
			commandsArgs.push(args);
		} else if (selectedPackage.marker === "PATH") {
			commandsArgs.push(["add", selectedPackage.packageName, `--path=${selectedPackage.path}`]);
		} else {
			const packageNames = selectedPackage.packageNames.split(/[\s,]+/).map((p) => p.trim()).filter((p) => p);
			const flutterSdkPackages = packageNames.filter((packageName) => this.isFlutterSdkPackage(packageName));
			const nonFlutterSdkPackages = packageNames.filter((packageName) => !this.isFlutterSdkPackage(packageName));

			if (nonFlutterSdkPackages.length) {
				commandsArgs.push(["add", ...nonFlutterSdkPackages]);
			}

			if (flutterSdkPackages.length) {
				forceFlutter = true;
				// We can't do multiple SDK packages in one command:
				// `--sdk cannot be used with multiple packages`
				for (const flutterSdkPackage of flutterSdkPackages)
					commandsArgs.push(["add", flutterSdkPackage, "--sdk", "flutter"]);
			}
		}

		if (isDevDependency) {
			for (const commandArgs of commandsArgs)
				commandArgs.push("--dev");
		}

		for (const uri of uris) {
			const useFlutter = this.sdks.flutter && (forceFlutter || util.isInsideFlutterProject(uri));
			for (const commandArgs of commandsArgs) {
				if (useFlutter) {
					await this.runFlutter(["pub", ...commandArgs], uri);
				} else {
					await this.runPub(commandArgs, uri);
				}
			}
		}
	}

	private isFlutterSdkPackage(packageName: string): boolean {
		const normalizedPackageName = packageName.startsWith(devPrefix)
			? packageName.substring(devPrefix.length)
			: packageName;
		return knownFlutterSdkPackages.includes(normalizedPackageName);
	}

	private async removeDependency(uri: string | vs.Uri, packageName: string) {
		if (typeof uri === "string")
			uri = vs.Uri.file(uri);

		const args = ["remove", packageName];

		if (this.sdks.flutter && util.isInsideFlutterProject(uri)) {
			return this.runFlutter(["pub", ...args], uri);
		} else {
			return this.runPub(args, uri);
		}
	}

	/// Prompts the user to select a package name, or the option to select a path or Git package (in
	/// which case they must also provide package name etc).
	public async promptForPackageInfo(): Promise<string | PickablePackage | undefined> {
		const quickPick = vs.window.createQuickPick<PickablePackage>();
		quickPick.placeholder = "package name(s), URL or path (use commas or spaces to separate multiple package names)";
		quickPick.title = "Enter package name(s), URL or local path";
		quickPick.items = this.getPackageEntries();
		quickPick.onDidChangeValue((userInput) => {
			quickPick.items = this.getPackageEntries(userInput);
		});

		const selectedOption = await new Promise<string | PickablePackage | undefined>((resolve) => {
			quickPick.onDidAccept(() => resolve(quickPick.selectedItems?.[0] ? quickPick.selectedItems[0] : quickPick.value));
			quickPick.onDidHide(() => resolve(undefined));
			quickPick.show();
		});

		quickPick.dispose();

		return selectedOption;
	}

	public async promptForPathPackageInfo(packagePath?: string): Promise<PathPubPackage | undefined> {
		if (!packagePath) {
			const packagePaths = await vs.window.showOpenDialog({
				canSelectFiles: false,
				canSelectFolders: true,
				canSelectMany: false,
				openLabel: "Select package folder",
			});

			if (packagePaths?.length !== 1)
				return;

			packagePath = fsPath(packagePaths[0]);
		}
		if (!packagePath)
			return;

		try {
			const pubspecPackageNameRegex = /^name: (\w+)$/gm;
			const pubspecContent = fs.readFileSync(path.join(packagePath, "pubspec.yaml"), "utf8");
			const packageNameResult = pubspecPackageNameRegex.exec(pubspecContent);
			if (packageNameResult)
				return { path: packagePath, packageName: packageNameResult[1], marker: "PATH" };
		} catch (e) {
			this.logger.error(e);
			void vs.window.showErrorMessage("The selected folder does not appear to be a valid Pub package");
			return;
		}
	}

	private async promptForGitPackageInfo(repoUrl?: string): Promise<GitPubPackage | undefined> {
		repoUrl ??= await this.promptForGitUrl();
		if (!repoUrl)
			return;

		const urlSegments = repoUrl.split("/");
		const packageName = await this.promptForPackageName(urlSegments[urlSegments.length - 1]);
		if (!packageName)
			return;

		const repoRef = await this.promptForGitRef();
		const repoPath = await this.promptForGitPath();

		return {
			marker: "GIT",
			packageName,
			path: repoPath,
			ref: repoRef,
			url: repoUrl,
		};
	}

	public promptForGitUrl(): PromiseLike<string | undefined> {
		return vs.window.showInputBox({
			ignoreFocusOut: true,
			placeHolder: "git repo url",
			title: "Enter a Git repository url",
		});
	}

	public promptForGitPath(): PromiseLike<string | undefined> {
		return vs.window.showInputBox({
			ignoreFocusOut: true,
			placeHolder: "path to package",
			title: "Enter the path to the package in the repository (press <enter> for default)",
		});
	}

	public async promptForGitRef() {
		return vs.window.showInputBox({
			ignoreFocusOut: true,
			placeHolder: "commit/branch",
			title: "Enter the commit/branch to use (press <enter> for default)",
		});
	}

	public async promptForPackageName(name: string) {
		return await vs.window.showInputBox({
			ignoreFocusOut: true,
			placeHolder: "package name",
			title: "Enter the packages name",
			value: name,
		});
	}

	public getPackageEntries(userInput?: string): PickablePackage[] {
		let currentSearchString = userInput;
		let completionItemPrefixes = "";
		if (userInput) {
			// If we support multiple, we need to split "foo, bar, ba" into "foo, bar, " and "ba". One is the search
			// and the other is a prefix that needs adding to all package names in the completion list.
			const startOfCurrentPackageName = Math.max(userInput.lastIndexOf(" "), userInput.lastIndexOf(","));
			currentSearchString = userInput.substring(startOfCurrentPackageName + 1);
			completionItemPrefixes = userInput.substring(0, startOfCurrentPackageName + 1);
			if (currentSearchString === "" && completionItemPrefixes.endsWith(","))
				completionItemPrefixes = `${completionItemPrefixes} `;

			// If the current search term starts with "dev:", move it from the search to the prefix.
			if (currentSearchString.startsWith(devPrefix)) {
				currentSearchString = currentSearchString.substring(devPrefix.length);
				completionItemPrefixes = `${completionItemPrefixes}${devPrefix}`;
			}
		}

		const max = 50;
		const packageNames = this.cache?.packageNames ?? [];
		let matches = new Set<string>();
		// This list can be quite large, so avoid using .filter() if we can bail out early.
		if (currentSearchString) {
			// There is a search term, filter the packages.
			currentSearchString = currentSearchString.trim();
			for (let i = 0; i < packageNames.length && matches.size < max; i++) {
				const packageName = packageNames[i];
				if (packageName.startsWith(currentSearchString))
					matches.add(packageName);
			}
			// Also add on any Flutter-SDK packages that match.
			for (const packageName of knownFlutterSdkPackages) {
				if (packageName.startsWith(currentSearchString))
					matches.add(packageName);
			}
		} else if (userInput && (userInput.endsWith(" ") || userInput.endsWith(","))) {
			// The user is after a separator and we don't want to show the full list until they type a character.
			// https://github.com/Dart-Code/Dart-Code/issues/5952
			// Add a blank entry that will be prefixed with the current user input prefix below.
			matches.add("");
		} else {
			// The current search may be empty or just a prefix like "dev:", so show
			// the full list.
			matches = new Set(packageNames.slice(0, Math.min(max, packageNames.length)));
		}

		const pickablePackageNames = Array.from(matches).map((packageName) => {
			const fullString = `${completionItemPrefixes}${packageName}`;
			return {
				label: fullString,
				marker: undefined,
				packageNames: fullString,
			} satisfies PickablePackage;
		});

		if (userInput) {
			return pickablePackageNames;
		} else {
			return [
				{
					description: "add a package from a local path",
					label: "Local Path Package",
					marker: "PATH",

				},
				{
					description: "add a package from a Git repository",
					label: "Git Repository URL",
					marker: "GIT",
				},
				...pickablePackageNames,
			];
		}

	}
}

