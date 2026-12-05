import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vs from "vscode";
import { DartCapabilities } from "../../../../../src/shared/capabilities/dart";
import { FlutterCapabilities } from "../../../../../src/shared/capabilities/flutter";
import { vsCodeVersion } from "../../../../../src/shared/capabilities/vscode";
import { CommandSource, defaultLaunchJson, ExtensionRestartReason, flutterCreateAvailablePlatforms, flutterCreateTemplatesSupportingPlatforms } from "../../../../../src/shared/constants";
import { DartWorkspaceContext, FlutterCreateCommandArgs, FlutterCreateTriggerData, FlutterProjectTemplate, Logger } from "../../../../../src/shared/interfaces";
import { RunProcessResult } from "../../../../../src/shared/processes";
import { sortBy } from "../../../../../src/shared/utils/array";
import { stripMarkdown } from "../../../../../src/shared/utils/dartdocs";
import { fsPath, isFlutterProjectFolder, mkDirRecursive, nextAvailableFilename } from "../../../../../src/shared/utils/fs";
import { writeFlutterSdkSettingIntoProject, writeFlutterTriggerFile } from "../../../../../src/shared/utils/projects";
import { FlutterDeviceManager } from "../../../../../src/shared/vscode/device_manager";
import { getPackageOrFolderDisplayName } from "../../../../../src/shared/vscode/display_names";
import { createFlutterSampleInTempFolder } from "../../../../../src/shared/vscode/flutter_samples";
import { PickableSetting } from "../../../../../src/shared/vscode/input";
import { FlutterSampleSnippet, OperationProgress } from "../../../../../src/shared/vscode/interfaces";
import { getAllProjectFolders } from "../../../../../src/shared/vscode/utils";
import { Context } from "../../../../../src/shared/vscode/workspace";
import { Analytics } from "../analytics";
import { config } from "../config";
import { getFlutterSnippets } from "../sdk/flutter_docs_snippets";
import { SdkUtils } from "../sdk/utils";
import * as util from "../utils";
import { editSetting, showInputBoxWithSettings, showSimpleSettingsEditor } from "../utils/vscode/input";
import { getFolderToRunCommandIn } from "../utils/vscode/projects";
import { runBatchFolderOperation } from "./batch_progress";
import { BaseSdkCommands, commandState } from "./sdk";

export class FlutterCommands extends BaseSdkCommands {
	private flutterScreenshotPath?: string;

	constructor(logger: Logger, context: Context, workspace: DartWorkspaceContext, private readonly sdkUtils: SdkUtils, dartCapabilities: DartCapabilities, private readonly flutterCapabilities: FlutterCapabilities, private readonly deviceManager: FlutterDeviceManager | undefined, private readonly analytics: Analytics) {
		super(logger, context, workspace, dartCapabilities);

		this.disposables.push(vs.commands.registerCommand("flutter.clean", this.flutterClean.bind(this)));
		this.disposables.push(vs.commands.registerCommand("flutter.clean.all", this.flutterCleanAllProjects.bind(this)));
		this.disposables.push(vs.commands.registerCommand("_flutter.screenshot.touchBar", (args: unknown) => vs.commands.executeCommand("flutter.screenshot", args)));
		this.disposables.push(vs.commands.registerCommand("flutter.screenshot", this.flutterScreenshot.bind(this)));
		this.disposables.push(vs.commands.registerCommand("flutter.doctor", this.flutterDoctor.bind(this)));
		this.disposables.push(vs.commands.registerCommand("flutter.doctor.sidebar", () => this.flutterDoctor({ commandSource: CommandSource.sidebarTitle })));
		this.disposables.push(vs.commands.registerCommand("flutter.upgrade", this.flutterUpgrade.bind(this)));
		this.disposables.push(vs.commands.registerCommand("flutter.createProject", this.createFlutterProject.bind(this)));
		this.disposables.push(vs.commands.registerCommand("flutter.createProject.sidebar", () => this.createFlutterProject({ commandSource: CommandSource.sidebarTitle })));
		this.disposables.push(vs.commands.registerCommand("_dart.flutter.createSampleProject", this.createFlutterSampleProject.bind(this)));
		this.disposables.push(vs.commands.registerCommand("_flutter.create", this.flutterCreate.bind(this)));
		this.disposables.push(vs.commands.registerCommand("_flutter.clean", this.flutterClean.bind(this)));
	}

	private async flutterClean(
		uri: vs.Uri | vs.Uri[] | undefined,
		operationProgress?: OperationProgress,
	): Promise<RunProcessResult | undefined> {
		// If we don't have a parent progress, add one.
		if (!operationProgress) {
			return vs.window.withProgress({
				cancellable: true,
				location: vs.ProgressLocation.Notification,
				title: "flutter clean",
			}, (progress, token) => this.flutterClean(uri, { progressReporter: progress, cancellationToken: token }));
		}

		// If we are a batch, run for each item.
		if (Array.isArray(uri)) {
			await runBatchFolderOperation(uri, operationProgress, this.flutterCleanForUri.bind(this));
			return;
		}

		if (!uri) {
			const selectedFolder = await getFolderToRunCommandIn(this.logger, `Select the folder to run "flutter clean" in`, { selection: uri, flutterOnly: true });
			if (!selectedFolder)
				return;
			uri = vs.Uri.file(selectedFolder);
		}

		return this.flutterCleanForUri(uri, operationProgress);
	}

	private async flutterCleanForUri(uri: vs.Uri, operationProgress?: OperationProgress): Promise<RunProcessResult | undefined> {
		return this.runFlutter(["clean"], uri, false, operationProgress);
	}

	private async flutterCleanAllProjects(): Promise<void> {
		const allFolders = await getAllProjectFolders(this.logger, util.getExcludedFolders, { requirePubspec: true, sort: true, searchDepth: config.projectSearchDepth });
		const flutterFolders = allFolders.filter(isFlutterProjectFolder);
		const folderUris = flutterFolders.map((f) => vs.Uri.file(f));
		await vs.commands.executeCommand("flutter.clean", folderUris);
	}

	private async flutterScreenshot() {
		let shouldNotify = false;

		// If there is no path for this session, or it differs from config, use the one from config.
		if (!this.flutterScreenshotPath ||
			(config.flutterScreenshotPath && this.flutterScreenshotPath !== config.flutterScreenshotPath)) {
			this.flutterScreenshotPath = config.flutterScreenshotPath;
			shouldNotify = true;
		}

		// If path is still empty, bring up the folder selector.
		if (!this.flutterScreenshotPath) {
			const selectedFolder =
				await vs.window.showOpenDialog({ canSelectFolders: true, openLabel: "Set screenshots folder" });
			if (selectedFolder && selectedFolder.length > 0) {
				// Set variable to selected path. This allows prompting the user only once.
				this.flutterScreenshotPath = selectedFolder[0].path;
				shouldNotify = true;
			} else {
				// Do nothing if the user cancelled the folder selection.
				return;
			}
		}

		// Ensure folder exists.
		mkDirRecursive(this.flutterScreenshotPath);

		const debugSession = vs.debug.activeDebugSession;
		if (!debugSession) {
			void vs.window.showErrorMessage("You must have an active Flutter debug session to take screenshots");
			return;
		}
		if (debugSession.type !== "dart") {
			void vs.window.showErrorMessage("The active debug session is not a Flutter app");
			return;
		}

		const projectFolder = debugSession.configuration.cwd as string;
		const deviceId = (debugSession.configuration.deviceId ?? this.deviceManager?.currentDevice?.id) as string | undefined;
		const outputFilename = nextAvailableFilename(this.flutterScreenshotPath, "flutter_", ".png");
		const args = ["screenshot"];
		if (deviceId) {
			args.push("-d");
			args.push(deviceId);
		}
		args.push("-o");
		args.push(path.join(this.flutterScreenshotPath, outputFilename));
		await this.runFlutterInFolder(projectFolder, args, "screenshot");

		if (shouldNotify) {
			const res = await vs.window.showInformationMessage(`Screenshots will be saved to ${this.flutterScreenshotPath}`, "Show Folder");
			if (res)
				await vs.commands.executeCommand("revealFileInOS", vs.Uri.file(this.flutterScreenshotPath));
		}
	}

	public flutterDoctor(options?: { commandSource?: string }) {
		if (!this.workspace.sdks.flutter) {
			this.sdkUtils.showFlutterActivationFailure("flutter.doctor");
			return;
		}

		this.analytics.logFlutterDoctor(options?.commandSource);

		const tempDir = path.join(os.tmpdir(), "dart-code-cmd-run");
		if (!fs.existsSync(tempDir))
			fs.mkdirSync(tempDir);
		return this.runFlutterInFolder(tempDir, ["doctor", "-v"], "flutter", true, undefined, this.workspace.config?.flutterDoctorScript);
	}

	private async flutterUpgrade() {
		if (!this.workspace.sdks.flutter) {
			this.sdkUtils.showFlutterActivationFailure("flutter.upgrade");
			return;
		}
		const tempDir = path.join(os.tmpdir(), "dart-code-cmd-run");
		if (!fs.existsSync(tempDir))
			fs.mkdirSync(tempDir);
		// Don't prompt to reload when the version changes, as we automatically reload here.
		commandState.promptToReloadOnVersionChanges = false;
		await this.runFlutterInFolder(tempDir, ["upgrade"], "flutter", true);
		await util.promptToReloadExtension(this.logger, { restartReason: ExtensionRestartReason.AfterFlutterUpgrade });
	}

	private async flutterCreate({ packageName, packagePath, triggerData, platform }: FlutterCreateCommandArgs) {
		if (!packagePath) {
			packagePath = await getFolderToRunCommandIn(this.logger, `Select the folder to run "flutter create" in`, { flutterOnly: true });
			if (!packagePath)
				return;
		}

		const template = triggerData?.template;
		const templateAllowsPlatform = template === undefined || flutterCreateTemplatesSupportingPlatforms.includes(template);
		// Platforms chosen for this project (via the trigger file) take precedence
		// over the stored defaults; the `platform` argument (enabling a platform in
		// an existing project) takes precedence over both.
		const platforms = triggerData?.platforms ?? config.flutterCreatePlatforms;
		// Use "--empty" if either the user selected the empty option, or are we enabling a platform.
		const useEmpty = !!(template && triggerData?.empty) || !!(templateAllowsPlatform && platform);

		const args = ["create"];
		if (config.flutterCreateOffline || config.offline) {
			args.push("--offline");
		}
		if (templateAllowsPlatform) {
			if (platform) {
				args.push("--platforms");
				args.push(platform);
			} else if (platforms) {
				for (const projectPlatform of platforms) {
					args.push("--platforms");
					args.push(projectPlatform);
				}
			}
		}
		if (packageName) {
			args.push("--project-name");
			args.push(packageName);
		}
		if (config.flutterCreateOrganization) {
			args.push("--org");
			args.push(config.flutterCreateOrganization);
		}
		if (config.flutterCreateIOSLanguage && config.flutterCreateIOSLanguage !== "swift" && this.flutterCapabilities.supportsIOSLanguage) {
			args.push("--ios-language");
			args.push(config.flutterCreateIOSLanguage);
		}
		if (config.flutterCreateAndroidLanguage && config.flutterCreateAndroidLanguage !== "kotlin") {
			args.push("--android-language");
			args.push(config.flutterCreateAndroidLanguage);
		}
		if (triggerData?.sample) {
			args.push("--sample");
			args.push(triggerData.sample);
			args.push("--overwrite");
		}
		if (template) {
			args.push("--template");
			args.push(template);
			args.push("--overwrite");
		}
		if (useEmpty)
			args.push("--empty");
		args.push(".");

		const packageOrFolderDisplayName = getPackageOrFolderDisplayName(packagePath, { packageName });
		const exitCode = await this.runFlutterInFolder(packagePath, args, packageOrFolderDisplayName);

		if (!vsCodeVersion.supportsDebugWithoutLaunchJson) {
			this.writeDefaultLaunchJson(packagePath);
		}

		return exitCode;
	}

	public writeDefaultLaunchJson(projectPath: string) {
		const launchJsonFolder = path.join(projectPath, vsCodeVersion.editorConfigFolder);
		const launchJsonFile = path.join(launchJsonFolder, "launch.json");
		if (!fs.existsSync(launchJsonFile)) {
			mkDirRecursive(launchJsonFolder);
			fs.writeFileSync(launchJsonFile, defaultLaunchJson);
		}
	}

	public getFlutterTemplates(): Array<vs.QuickPickItem & { template?: FlutterProjectTemplate }> {
		const templates: Array<vs.QuickPickItem & { template?: FlutterProjectTemplate }> = [
			{
				kind: vs.QuickPickItemKind.Separator,
				label: "Applications",
			},
			{
				detail: "A Flutter application with descriptive comments and tests.",
				label: "Application",
				template: { id: "app" },
			},
			{
				detail: "A Flutter application without descriptive comments or tests.",
				label: "Empty Application",
				template: { id: "app", empty: true },
			},
		];

		if (this.flutterCapabilities.supportsSkeleton) {
			templates.push({
				detail: "A List View / Detail View Flutter application that follows community best practices.",
				label: "Skeleton Application",
				template: { id: "skeleton" },
			});
		}

		templates.push(
			{
				kind: vs.QuickPickItemKind.Separator,
				label: "Other Project Types",
			},
			{
				detail: "A project to add a Flutter module to an existing Android or iOS application.",
				label: "Module",
				template: { id: "module" },
			},
			{
				detail: "A shareable Flutter project containing modular Dart code.",
				label: "Package",
				template: { id: "package" },
			},
			{
				detail: "A shareable Flutter project containing an API in Dart code with a platform-specific implementation for Android, for iOS code, or for both.",
				label: "Plugin",
				template: { id: "plugin" },
			},
		);

		return templates;
	}

	private async createFlutterProject(options?: { commandSource?: string }): Promise<vs.Uri | undefined> {
		if (!this.sdks?.flutter) {
			this.sdkUtils.showFlutterActivationFailure("flutter.createProject");
			return;
		}

		this.analytics.logFlutterNewProject(options?.commandSource);

		const pickItems = this.getFlutterTemplates();

		const selectedTemplate = await vs.window.showQuickPick(
			pickItems,
			{
				ignoreFocusOut: true,
				matchOnDescription: true,
				placeHolder: "Which Flutter template?",
			},
		);

		if (!selectedTemplate?.template)
			return;

		return this.createFlutterProjectForTemplate(selectedTemplate.template);
	}

	private async createFlutterProjectForTemplate(template: FlutterProjectTemplate): Promise<vs.Uri | undefined> {
		if (!this.sdks?.flutter) {
			this.sdkUtils.showFlutterActivationFailure("flutter.createProject");
			return;
		}

		const folderPath = await this.pickNewProjectParentFolder();
		if (!folderPath)
			return;

		const projectKind = this.getProjectKind(template.id);
		const defaultName = nextAvailableFilename(folderPath, `flutter_${projectKind}_`);
		const name = await this.promptForNameWithSettings(defaultName, folderPath);
		if (!name)
			return;

		// If enabled, show the platform selector. The selection applies only to this
		// project (it is passed through the trigger file); the stored defaults are
		// unchanged and can still be edited from the settings button when naming the
		// project (https://github.com/Dart-Code/Dart-Code/issues/4285).
		const templateAllowsPlatform = flutterCreateTemplatesSupportingPlatforms.includes(template.id);
		let selectedPlatforms: string[] | undefined;
		if (config.flutterCreatePromptForPlatforms && templateAllowsPlatform) {
			const platformSetting = this.getCurrentFlutterPlatformSettingEditMetadata();
			const accepted = await editSetting({
				...platformSetting,
				setValue: (newValues: string[]) => {
					selectedPlatforms = newValues.length > 0 ? newValues : undefined;
					return Promise.resolve();
				},
			}, true);
			if (!accepted) {
				return;
			}
		}

		const projectFolderUri = vs.Uri.file(path.join(folderPath, name));
		const projectFolderPath = fsPath(projectFolderUri);

		if (fs.existsSync(projectFolderPath)) {
			void vs.window.showErrorMessage(`A folder named ${name} already exists in ${folderPath}`);
			return;
		}

		// Create the empty folder so we can open it.
		fs.mkdirSync(projectFolderPath);

		const triggerData: FlutterCreateTriggerData | undefined = template
			? { template: template.id, empty: template.empty, ...(selectedPlatforms ? { platforms: selectedPlatforms } : {}) }
			: undefined;
		writeFlutterTriggerFile(projectFolderPath, triggerData);

		// If we're using a custom SDK, we need to apply it to the new project too.
		if (config.workspaceFlutterSdkPath)
			writeFlutterSdkSettingIntoProject(config.workspaceFlutterSdkPath, projectFolderPath);

		void vs.commands.executeCommand("vscode.openFolder", projectFolderUri);

		return projectFolderUri;
	}

	public async promptForNameWithSettings(defaultName: string, folderPath: string): Promise<string | undefined> {
		while (true) {
			const response = await showInputBoxWithSettings(
				this.context,
				{
					ignoreFocusOut: true,
					placeholder: defaultName,
					prompt: "Enter a name for your new project",
					title: "Project Name",
					validation: (s) => this.validateFlutterProjectName(s, folderPath),
					value: defaultName,
				},
			);

			if (response === "SETTINGS") {
				await showSimpleSettingsEditor(
					"Settings for new Flutter projects",
					"Select a setting to change (or 'Escape' to cancel)",
					() => this.getCurrentFlutterCreateSettingsEditMetadata(),
				);
				continue;
			} else if (response) {
				return response.value;
			} else {
				return undefined;
			}
		}
	}

	private async createFlutterSampleProject(): Promise<vs.Uri | undefined> {
		if (!this.sdks?.flutter) {
			this.sdkUtils.showFlutterActivationFailure("_dart.flutter.createSampleProject");
			return;
		}

		// Fetch the JSON for the available samples.
		let snippets: FlutterSampleSnippet[];
		try {
			snippets = await getFlutterSnippets(this.logger, this.sdks);
		} catch {
			void vs.window.showErrorMessage("Unable to retrieve Flutter documentation snippets");
			return;
		}

		const sortedSnippets = sortBy(snippets, (s) => s.element);

		const selectedSnippet = await vs.window.showQuickPick(
			sortedSnippets.map((s) => ({
				description: `${s.package}/${s.library}`,
				detail: stripMarkdown(s.description),
				label: s.element,
				snippet: s,
			})),
			{
				ignoreFocusOut: true,
				matchOnDescription: true,
				placeHolder: "Which Flutter sample?",
			},
		);
		if (!selectedSnippet)
			return;

		return createFlutterSampleInTempFolder(this.flutterCapabilities, selectedSnippet.snippet.id, config.workspaceFlutterSdkPath);
	}

	private validateFlutterProjectName(input: string, folderDir: string) {
		return this.validateProjectName(input, folderDir, "Flutter", ["flutter", "flutter_test", "test", "integration_test", "this"]);
	}

	private getProjectKind(templateName: string) {
		if (templateName.includes("module"))
			return "module";
		if (templateName.includes("package"))
			return "package";
		if (templateName.includes("plugin"))
			return "plugin";

		return "application";
	}

	private getCurrentFlutterPlatformSettingEditMetadata(): Extract<PickableSetting, { settingKind: "MULTI_ENUM" }> {
		return {
			currentValue: config.flutterCreatePlatforms ?? flutterCreateAvailablePlatforms,
			doNotAskNextTimeOption: {
				currentValue: config.flutterCreatePromptForPlatforms,
				inverted: true,
				setValue: (newValue: boolean | undefined) => config.setFlutterCreatePromptForPlatforms(newValue ? undefined : false),
			},
			description: config.flutterCreatePlatforms ? config.flutterCreatePlatforms.join(", ") : "all",
			detail: "The platforms that should be enabled for new Flutter applications.",
			enumValues: flutterCreateAvailablePlatforms,
			label: "Platforms",
			setValue: async (newValues: string[]) => {
				const valueToSave = newValues.length === flutterCreateAvailablePlatforms.length
					? undefined // all
					: newValues;
				await config.setFlutterCreatePlatforms(valueToSave);
			},
			settingKind: "MULTI_ENUM",
		};
	}

	public getCurrentFlutterCreateSettingsEditMetadata(): PickableSetting[] {
		return [
			{
				// Use || so an empty string in settings still falls back to "com.example".
				currentValue: config.flutterCreateOrganization || "com.example", // eslint-disable-line @typescript-eslint/prefer-nullish-coalescing
				description: config.flutterCreateOrganization || "com.example", // eslint-disable-line @typescript-eslint/prefer-nullish-coalescing
				detail: "The organization responsible for your new Flutter project, in reverse domain name notation. This string is used in Java package names and as prefix in the iOS bundle identifier.",
				label: "Organization",
				setValue: (newValue: string | undefined) => config.setFlutterCreateOrganization(newValue),
				settingKind: "STRING",
			},
			{
				currentValue: config.flutterCreateAndroidLanguage || "kotlin",
				description: config.flutterCreateAndroidLanguage || "kotlin",
				detail: "The language to use for Android-specific code, either Java (legacy) or Kotlin (recommended).",
				enumValues: ["kotlin", "java"],
				label: "Android Language",
				setValue: (newValue: "kotlin" | "java" | undefined) => config.setFlutterCreateAndroidLanguage(newValue),
				settingKind: "ENUM",
			},
			{
				currentValue: config.flutterCreateIOSLanguage || "swift",
				description: config.flutterCreateIOSLanguage || "swift",
				detail: "The language to use for iOS-specific code (Flutter <= 3.22 only), either ObjectiveC (legacy) or Swift (recommended).",
				enumValues: ["swift", "objc"],
				label: "iOS Language",
				setValue: (newValue: "swift" | "objc" | undefined) => config.setFlutterCreateIOSLanguage(newValue),
				settingKind: "ENUM",
			},
			{
				currentValue: config.offline ? "enabled" : "not enabled",
				description: config.offline ? "enabled" : "not enabled",
				detail: "When commands like \"flutter pub get\" or \"flutter create\" are run, this indicates whether to run in offline mode or not. In offline mode, it will need to have all dependencies already available in the pub cache to succeed.",
				label: "Offline Mode",
				setValue: (newValue: boolean | undefined) => config.setOffline(newValue),
				settingKind: "BOOL",
			},
			this.getCurrentFlutterPlatformSettingEditMetadata(),
		];
	}
}
