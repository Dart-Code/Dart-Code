import * as path from "path";
import * as vs from "vscode";
import { iUnderstandAction } from "../../../../../src/shared/constants";
import { DartCapabilities } from "../../../../../src/shared/capabilities/dart";
import { DartWorkspaceContext, Logger } from "../../../../../src/shared/interfaces";
import { RunProcessResult } from "../../../../../src/shared/processes";
import { fsPath, touchFile } from "../../../../../src/shared/utils/fs";
import { OperationProgress } from "../../../../../src/shared/vscode/interfaces";
import { getPubWorkspaceFolderOrPackageFolderPath, getPubWorkspaceFolderOrPackageFolderUri, getPubWorkspaceOrPackageFolderUris, isValidPubGetTarget } from "../../../../../src/shared/vscode/pub";
import { getAllProjectFolders } from "../../../../../src/shared/vscode/utils";
import { Context } from "../../../../../src/shared/vscode/workspace";
import { config } from "../config";
import * as util from "../utils";
import { getExcludedFolders } from "../utils";
import { getFolderToRunCommandIn } from "../utils/vscode/projects";
import { runBatchFolderOperation } from "./batch_progress";
import { BaseSdkCommands } from "./sdk";

export class PackageCommands extends BaseSdkCommands {
	constructor(logger: Logger, context: Context, workspace: DartWorkspaceContext, dartCapabilities: DartCapabilities) {
		super(logger, context, workspace, dartCapabilities);
		this.disposables.push(vs.commands.registerCommand("dart.getPackages", this.getPackages.bind(this)));
		this.disposables.push(vs.commands.registerCommand("dart.getPackages.all", this.getPackagesForAllProjects.bind(this)));
		this.disposables.push(vs.commands.registerCommand("dart.listOutdatedPackages", this.listOutdatedPackages.bind(this)));
		this.disposables.push(vs.commands.registerCommand("dart.upgradePackages", this.upgradePackages.bind(this)));
		this.disposables.push(vs.commands.registerCommand("dart.upgradePackages.majorVersions", this.upgradePackagesMajorVersions.bind(this)));

		// Pub commands.
		this.disposables.push(vs.commands.registerCommand("pub.get", (selection) => vs.commands.executeCommand("dart.getPackages", selection)));
		this.disposables.push(vs.commands.registerCommand("pub.get.all", (selection) => vs.commands.executeCommand("dart.getPackages.all", selection)));
		this.disposables.push(vs.commands.registerCommand("pub.upgrade", (selection) => vs.commands.executeCommand("dart.upgradePackages", selection)));
		this.disposables.push(vs.commands.registerCommand("pub.upgrade.majorVersions", (selection) => vs.commands.executeCommand("dart.upgradePackages.majorVersions", selection)));
		this.disposables.push(vs.commands.registerCommand("pub.outdated", (selection) => vs.commands.executeCommand("dart.listOutdatedPackages", selection)));

		// Flutter commands.
		this.disposables.push(vs.commands.registerCommand("flutter.packages.get", (selection) => vs.commands.executeCommand("dart.getPackages", selection)));
		this.disposables.push(vs.commands.registerCommand("flutter.packages.get.all", (selection) => vs.commands.executeCommand("dart.getPackages.all", selection)));
		this.disposables.push(vs.commands.registerCommand("flutter.packages.upgrade", (selection) => vs.commands.executeCommand("dart.upgradePackages", selection)));
		this.disposables.push(vs.commands.registerCommand("flutter.packages.upgrade.majorVersions", (selection) => vs.commands.executeCommand("dart.upgradePackages.majorVersions", selection)));
		this.disposables.push(vs.commands.registerCommand("flutter.packages.outdated", (selection) => vs.commands.executeCommand("dart.listOutdatedPackages", selection)));
	}

	/// Touches pubspec.lock and .dart_tool/package_config.json to update their modification times.
	/// This is a workaround for https://github.com/Dart-Code/Dart-Code/issues/5549.
	private touchPubFiles(pubRootUri: vs.Uri): void {
		const folder = fsPath(pubRootUri);
		touchFile(path.join(folder, "pubspec.lock"));
		touchFile(path.join(folder, ".dart_tool", "package_config.json"));
	}

	private async getPackages(
		// URI could be a file path or a URI.
		// It could be a pubspec.yaml directly, or a project folder.
		uri: string | vs.Uri | vs.Uri[] | undefined,
		operationProgress?: OperationProgress,
	): Promise<RunProcessResult | undefined> {
		return this.runPackageCommand(uri, operationProgress, {
			placeHolder: "Select which folder to get packages for",
			progressTitle: "pub get",
			runForUri: this.getPackagesForUri.bind(this),
		}, { onlyShowWorkspaceRoots: true });
	}

	public async getPackagesForUri(uri: vs.Uri, operationProgress?: OperationProgress): Promise<RunProcessResult | undefined> {
		const additionalArgs: string[] = [];
		if (config.offline)
			additionalArgs.push("--offline");
		additionalArgs.push("--no-example");

		const result = await this.runPackageCommandForUri(uri, ["get", ...additionalArgs], operationProgress);

		// Touch the files to update their modification times.
		// This is a workaround for https://github.com/Dart-Code/Dart-Code/issues/5549.
		if (result?.exitCode === 0 && this.dartCapabilities.requiresTouchAfterPubGet)
			this.touchPubFiles(uri);

		return result;
	}

	private async getPackagesForAllProjects() {
		if (!config.enablePub)
			return;

		const allFolders = await getAllProjectFolders(this.logger, getExcludedFolders, { requirePubspec: true, sort: true, searchDepth: config.projectSearchDepth });
		const uriFolders = allFolders.map((f) => vs.Uri.file(f));
		await vs.commands.executeCommand("dart.getPackages", uriFolders);
	}

	private async listOutdatedPackages(uri: string | vs.Uri | undefined) {
		if (!config.enablePub)
			return;

		if (!uri || !(uri instanceof vs.Uri)) {
			uri = await getFolderToRunCommandIn(this.logger, "Select which folder to check for outdated packages", { onlyShowWorkspaceRoots: true });
			// If the user cancelled, bail out (otherwise we'll prompt them again below).
			if (!uri)
				return;
		}
		if (typeof uri === "string")
			uri = vs.Uri.file(uri);

		if (util.isInsideFlutterProject(uri))
			return this.runFlutter(["pub", "outdated"], uri, true);
		else
			return this.runPub(["outdated"], uri, true);
	}

	private async upgradePackages(
		uri: string | vs.Uri | vs.Uri[] | undefined,
		operationProgress?: OperationProgress
	): Promise<RunProcessResult | undefined> {
		return this.runPackageCommand(uri, operationProgress, {
			placeHolder: "Select which folder to upgrade packages in",
			progressTitle: "pub upgrade",
			runForUri: this.upgradePackagesForUri.bind(this),
		}, { onlyShowWorkspaceRoots: true });
	}

	public async upgradePackagesForUri(uri: vs.Uri, operationProgress?: OperationProgress): Promise<RunProcessResult | undefined> {
		return this.runPackageCommandForUri(uri, ["upgrade"], operationProgress);
	}

	private async runPackageCommand(
		uri: string | vs.Uri | vs.Uri[] | undefined,
		operationProgress: OperationProgress | undefined,
		options: {
			placeHolder: string,
			progressTitle: string,
			runForUri: (uri: vs.Uri, operationProgress?: OperationProgress) => Promise<RunProcessResult | undefined>,
		},
		{ onlyShowWorkspaceRoots = false }: { onlyShowWorkspaceRoots?: boolean; } = {}
	): Promise<RunProcessResult | undefined> {
		if (!config.enablePub)
			return;

		if (!operationProgress) {
			return vs.window.withProgress({
				cancellable: true,
				location: vs.ProgressLocation.Notification,
				title: options.progressTitle,
			}, (progress, token) => this.runPackageCommand(uri, { progressReporter: progress, cancellationToken: token }, options, { onlyShowWorkspaceRoots }));
		}

		if (Array.isArray(uri)) {
			uri = getPubWorkspaceOrPackageFolderUris(uri);
			if (uri.length === 1)
				uri = uri[0];
		} else if (typeof uri === "string") {
			uri = getPubWorkspaceFolderOrPackageFolderPath(uri);
		} else if (uri) {
			uri = getPubWorkspaceFolderOrPackageFolderUri(uri);
		}

		if (Array.isArray(uri)) {
			const uris = uri.map((item) => typeof item === "string" ? vs.Uri.file(item) : item);
			await runBatchFolderOperation(uris, operationProgress, options.runForUri);
			return;
		}

		const resolvedUri = await this.resolvePackageTargetUri(uri, options.placeHolder, { onlyShowWorkspaceRoots });
		if (!resolvedUri)
			return;

		return options.runForUri(resolvedUri, operationProgress);
	}

	private async runPackageCommandForUri(uri: vs.Uri, args: string[], operationProgress?: OperationProgress): Promise<RunProcessResult | undefined> {
		// Exclude folders we should never run pub commands for.
		if (!isValidPubGetTarget(uri).valid)
			return;

		if (util.isInsideFlutterProject(uri))
			return this.runFlutter(["pub", ...args], uri, false, operationProgress);
		else
			return this.runPub(args, uri, false, operationProgress);
	}

	private async resolvePackageTargetUri(uri: string | vs.Uri | undefined, placeHolder: string, { onlyShowWorkspaceRoots = false }: { onlyShowWorkspaceRoots?: boolean; } = {}): Promise<vs.Uri | undefined> {
		if (uri)
			return typeof uri === "string"
				? vs.Uri.file(uri)
				: uri;

		const folder = await getFolderToRunCommandIn(this.logger, placeHolder, { onlyShowWorkspaceRoots });
		return folder ? vs.Uri.file(folder) : undefined;

	}

	private async upgradePackagesMajorVersions(uri: string | vs.Uri | undefined) {
		if (!config.enablePub)
			return;

		if (!this.context.globalState.hasWarnedAboutPubUpgradeMajorVersionsPubpecMutation) {
			const resp = await vs.window.showWarningMessage("Running 'pub get --major-versions' will update your pubspec.yaml to match the 'resolvable' column reported in 'pub outdated'", iUnderstandAction);
			if (resp !== iUnderstandAction) {
				return;
			}
			this.context.globalState.hasWarnedAboutPubUpgradeMajorVersionsPubpecMutation = true;
		}

		if (!uri || !(uri instanceof vs.Uri)) {
			uri = await getFolderToRunCommandIn(this.logger, "Select which folder to upgrade packages --major-versions in", { onlyShowWorkspaceRoots: true });
			// If the user cancelled, bail out (otherwise we'll prompt them again below).
			if (!uri)
				return;
		}
		if (typeof uri === "string")
			uri = vs.Uri.file(uri);
		if (util.isInsideFlutterProject(uri))
			return this.runFlutter(["pub", "upgrade", "--major-versions"], uri, undefined, undefined, { onlyShowWorkspaceRoots: true });
		else
			return this.runPub(["upgrade", "--major-versions"], uri, undefined, undefined, { onlyShowWorkspaceRoots: true });
	}
}
