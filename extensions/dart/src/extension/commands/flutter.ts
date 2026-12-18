import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vs from "vscode";
import { DartCapabilities } from "../../../../../src/shared/capabilities/dart";
import { FlutterCapabilities } from "../../../../../src/shared/capabilities/flutter";
import { vsCodeVersion } from "../../../../../src/shared/capabilities/vscode";
import { CommandSource, defaultLaunchJson, ExtensionRestartReason, flutterCreateAvailablePlatforms, flutterCreateTemplatesSupportingPlatforms } from "../../../../../src/shared/constants";
import { DartWorkspaceContext, FlutterCreateCommandArgs, FlutterCreateSettingsDraft, FlutterCreateTriggerData, FlutterProjectNamePromptResult, FlutterProjectTemplate, Logger } from "../../../../../src/shared/interfaces";
import { RunProcessResult } from "../../../../../src/shared/processes";
import { sortBy } from "../../../../../src/shared/utils/array";
import { stripMarkdown } from "../../../../../src/shared/utils/dartdocs";
import { fsPath, isFlutterProjectFolder, mkDirRecursive, nextAvailableFilename } from "../../../../../src/shared/utils/fs";
import { writeFlutterSdkSettingIntoProject, writeFlutterTriggerFile } from "../../../../../src/shared/utils/projects";
import { FlutterDeviceManager } from "../../../../../src/shared/vscode/device_manager";
import { getPackageOrFolderDisplayName } from "../../../../../src/shared/vscode/display_names";
import { createFlutterSampleInTempFolder } from "../../../../../src/shared/vscode/flutter_samples";
import { SettingsEditorItem } from "../../../../../src/shared/vscode/input";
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

type FlutterCreateSettingsValues = Pick<FlutterCreateSettingsDraft, "organization" | "androidLanguage" | "iosLanguage" | "offline" | "platforms">;

interface InitializedFlutterCreateSettingsDraft extends FlutterCreateSettingsDraft {
	readonly initialValues: FlutterCreateSettingsValues;
	persistPlatformPromptChoice?: boolean;
}

export class FlutterCommands extends BaseSdkCommands {
	public flutterScreenshotPath?: string;
	private isUpgradingFlutter = false;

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
		const debugSession = vs.debug.activeDebugSession;
		if (!debugSession) {
			void vs.window.showErrorMessage("You must have an active Flutter debug session to take screenshots");
			return;
		}
		if (debugSession.type !== "dart") {
			void vs.window.showErrorMessage("The active debug session is not a Flutter app");
			return;
		}

		let screenshotPath = this.flutterScreenshotPath;
		let shouldNotify = false;

		// If there is no path for this session, or it differs from config, use the one from config.
		const configuredPath = config.flutterScreenshotPath;
		if (!screenshotPath ||
			(configuredPath && screenshotPath !== configuredPath)) {
			screenshotPath = configuredPath;
			shouldNotify = true;
		}

		// If path is still empty, bring up the folder selector.
		if (!screenshotPath) {
			const selectedFolder =
				await vs.window.showOpenDialog({ canSelectFolders: true, openLabel: "Set screenshots folder" });
			if (selectedFolder?.length) {
				screenshotPath = fsPath(selectedFolder[0]);
				shouldNotify = true;
			} else {
				// Do nothing if the user cancelled the folder selection.
				return;
			}
		}

		// Ensure folder exists before caching the path for the session.
		mkDirRecursive(screenshotPath);
		// Cache the selected path for this session so we only prompt the user once.
		this.flutterScreenshotPath = screenshotPath;

		const projectFolder = debugSession.configuration.cwd as string;
		const deviceId = (debugSession.configuration.deviceId ?? this.deviceManager?.currentDevice?.id) as string | undefined;
		const outputFilename = nextAvailableFilename(screenshotPath, "flutter_", ".png");
		const args = ["screenshot"];
		if (deviceId) {
			args.push("-d");
			args.push(deviceId);
		}
		args.push("-o");
		args.push(path.join(screenshotPath, outputFilename));
		await this.runFlutterInFolder(projectFolder, args, "screenshot");

		if (shouldNotify) {
			const res = await vs.window.showInformationMessage(`Screenshots will be saved to ${screenshotPath}`, "Show Folder");
			if (res)
				await vs.commands.executeCommand("revealFileInOS", vs.Uri.file(screenshotPath));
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
		if (this.isUpgradingFlutter)
			return;

		const tempDir = path.join(os.tmpdir(), "dart-code-cmd-run");
		if (!fs.existsSync(tempDir))
			fs.mkdirSync(tempDir);

		this.isUpgradingFlutter = true;
		// Don't prompt to reload when the version changes, as we automatically reload here.
		const previousPromptToReloadOnVersionChanges = commandState.promptToReloadOnVersionChanges;
		commandState.promptToReloadOnVersionChanges = false;
		let shouldReload = false;
		try {
			const result = await this.runFlutterInFolder(tempDir, ["upgrade"], "flutter", true);
			shouldReload = !!result && !result.cancelled;
		} finally {
			this.isUpgradingFlutter = false;
			if (!shouldReload)
				commandState.promptToReloadOnVersionChanges = previousPromptToReloadOnVersionChanges;
		}

		if (shouldReload)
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
		// Per-project values carried via the trigger file take precedence over the
		// stored defaults for every `flutter create` setting. The `platform`
		// argument (enabling a platform in an existing project) takes precedence
		// over `platforms` from either source.
		const offline = triggerData?.offline ?? (config.flutterCreateOffline || config.offline);
		const platforms = triggerData?.platforms ?? config.flutterCreatePlatforms;
		const organization = triggerData?.organization ?? config.flutterCreateOrganization;
		const iosLanguage = triggerData?.iosLanguage ?? config.flutterCreateIOSLanguage;
		const androidLanguage = triggerData?.androidLanguage ?? config.flutterCreateAndroidLanguage;
		// Use "--empty" if either the user selected the empty option, or are we enabling a platform.
		const useEmpty = !!(template && triggerData?.empty) || !!(templateAllowsPlatform && platform);

		const args = ["create"];
		if (offline) {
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
		if (organization) {
			args.push("--org");
			args.push(organization);
		}
		if (iosLanguage && iosLanguage !== "swift" && this.flutterCapabilities.supportsIOSLanguage) {
			args.push("--ios-language");
			args.push(iosLanguage);
		}
		if (androidLanguage && androidLanguage !== "kotlin") {
			args.push("--android-language");
			args.push(androidLanguage);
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

		// Keep an in-memory copy of the create settings for this project, seeded
		// from the stored defaults. Edits via the settings cog (or the inline
		// platform prompt) update the draft; it is written to the trigger file
		// for this project and only persisted back to the stored defaults if the
		// user opts in (https://github.com/Dart-Code/Dart-Code/issues/4285).
		const draft = this.createFlutterCreateSettingsDraft();
		const nameResult = await this.promptForNameWithSettings(defaultName, folderPath, draft);
		if (!nameResult.name)
			return;
		const name = nameResult.name;

		// If enabled, show the inline platform selector — but skip it when the
		// user already opened the settings cog while naming the project, since
		// the cog covers the same settings. The selection applies only to this
		// project (it is passed through the trigger file); the stored defaults
		// are unchanged unless "Don't ask next time" is checked.
		const templateAllowsPlatform = flutterCreateTemplatesSupportingPlatforms.includes(template.id);
		if (!nameResult.openedSettingsEditor && config.flutterCreatePromptForPlatforms && templateAllowsPlatform) {
			const accepted = await editSetting(this.getFlutterCreatePlatformPromptSetting(draft), true);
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

		// Persist preferences only after the project folder was successfully created.
		if (draft.saveChangesAsDefaults)
			await this.persistFlutterCreateSettingsDraft(draft);
		if (draft.persistPlatformPromptChoice) {
			await config.setFlutterCreatePromptForPlatforms(false);
			await config.setFlutterCreatePlatforms(this.flutterCreatePlatformsConfigValue(draft.platforms));
		}

		const triggerData: FlutterCreateTriggerData = {
			template: template.id,
			empty: template.empty,
			...(draft.organization !== undefined ? { organization: draft.organization } : {}),
			androidLanguage: draft.androidLanguage,
			iosLanguage: draft.iosLanguage,
			offline: draft.offline,
			...(templateAllowsPlatform && draft.platforms !== undefined ? { platforms: draft.platforms } : {}),
		};
		writeFlutterTriggerFile(projectFolderPath, triggerData);

		// If we're using a custom SDK, we need to apply it to the new project too.
		if (config.workspaceFlutterSdkPath)
			writeFlutterSdkSettingIntoProject(config.workspaceFlutterSdkPath, projectFolderPath);

		void vs.commands.executeCommand("vscode.openFolder", projectFolderUri);

		return projectFolderUri;
	}

	public async promptForNameWithSettings(defaultName: string, folderPath: string, draft: FlutterCreateSettingsDraft): Promise<FlutterProjectNamePromptResult> {
		let openedSettingsEditor = false;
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
				openedSettingsEditor = true;
				await showSimpleSettingsEditor(
					"Settings for new Flutter projects",
					"Select a setting to change (or 'Escape' to cancel)",
					() => this.getFlutterCreateSettingsEditMetadata(draft),
				);
				continue;
			} else if (response) {
				return { name: response.value, openedSettingsEditor };
			} else {
				return { name: undefined, openedSettingsEditor };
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

	/** Creates an isolated settings draft with the original persisted defaults. */
	private createFlutterCreateSettingsDraft(): InitializedFlutterCreateSettingsDraft {
		const values = {
			androidLanguage: config.flutterCreateAndroidLanguage,
			iosLanguage: config.flutterCreateIOSLanguage,
			offline: config.flutterCreateOffline || config.offline,
			organization: config.flutterCreateOrganization ?? undefined,
			platforms: config.flutterCreatePlatforms,
		};
		return {
			...values,
			initialValues: { ...values, platforms: values.platforms?.slice() },
			saveChangesAsDefaults: false,
		};
	}

	/** Persists only settings that changed from the beginning of the flow. */
	private async persistFlutterCreateSettingsDraft(draft: InitializedFlutterCreateSettingsDraft): Promise<void> {
		const initial = draft.initialValues;
		if (draft.organization !== initial.organization)
			await config.setFlutterCreateOrganization(draft.organization === "" ? undefined : draft.organization);
		if (draft.androidLanguage !== initial.androidLanguage)
			await config.setFlutterCreateAndroidLanguage(draft.androidLanguage);
		if (draft.iosLanguage !== initial.iosLanguage)
			await config.setFlutterCreateIOSLanguage(draft.iosLanguage);
		if (draft.offline !== initial.offline)
			await config.setOffline(draft.offline);
		const chosenPlatforms = this.flutterCreatePlatformsConfigValue(draft.platforms);
		const initialPlatforms = this.flutterCreatePlatformsConfigValue(initial.platforms);
		if (JSON.stringify(chosenPlatforms) !== JSON.stringify(initialPlatforms))
			await config.setFlutterCreatePlatforms(chosenPlatforms);
	}

	/**
	 * Normalizes an all-platform selection to the configured default value.
	 * Storing all platforms as `undefined` follows the settings convention.
	 */
	private flutterCreatePlatformsConfigValue(platforms: string[] | undefined): string[] | undefined {
		return platforms?.length === flutterCreateAvailablePlatforms.length ? undefined : platforms;
	}

	/** Returns platform selection metadata for the Flutter create settings editor or inline prompt. */
	private getFlutterCreatePlatformSetting(
		draft: FlutterCreateSettingsDraft,
		detail: string,
		doNotAskNextTimeOption?: Extract<SettingsEditorItem, { settingKind: "MULTI_ENUM" }>["doNotAskNextTimeOption"],
	): Extract<SettingsEditorItem, { settingKind: "MULTI_ENUM" }> {
		return {
			currentValue: draft.platforms ?? flutterCreateAvailablePlatforms,
			...(doNotAskNextTimeOption ? { doNotAskNextTimeOption } : {}),
			description: draft.platforms ? draft.platforms.join(", ") : "all",
			detail,
			enumValues: flutterCreateAvailablePlatforms,
			label: "Platforms",
			requireSelection: true,
			setValue: (newValues: string[]) => {
				draft.platforms = [...newValues];
			},
			settingKind: "MULTI_ENUM",
		};
	}

	/**
	 * Inline platform selector used when the settings cog was not opened.
	 * Defers the "Don't ask next time" preference until project creation commits.
	 */
	private getFlutterCreatePlatformPromptSetting(draft: InitializedFlutterCreateSettingsDraft): Extract<SettingsEditorItem, { settingKind: "MULTI_ENUM" }> {
		return this.getFlutterCreatePlatformSetting(
			draft,
			"The platforms that should be enabled for this project. Check 'Don't ask next time' to also save the selection as the default for future projects.",
			{
				currentValue: config.flutterCreatePromptForPlatforms,
				inverted: true,
				setValue: (newValue: boolean | undefined) => {
					if (newValue === false)
						draft.persistPlatformPromptChoice = true;
				},
			},
		);
	}

	/**
	 * Returns in-memory settings for the Flutter project creation editor.
	 * Changes are only persisted when the user chooses future-project defaults.
	 */
	public getFlutterCreateSettingsEditMetadata(draft: FlutterCreateSettingsDraft): SettingsEditorItem[] {
		return [
			{
				// Use || so an empty string in settings still falls back to "com.example".
				currentValue: draft.organization || "com.example", // eslint-disable-line @typescript-eslint/prefer-nullish-coalescing
				description: draft.organization || "com.example", // eslint-disable-line @typescript-eslint/prefer-nullish-coalescing
				detail: "The organization responsible for your new Flutter project, in reverse domain name notation. This string is used in Java package names and as prefix in the iOS bundle identifier.",
				label: "Organization",
				setValue: (newValue: string | undefined) => {
					draft.organization = newValue;
				},
				settingKind: "STRING",
			},
			{
				currentValue: draft.androidLanguage,
				description: draft.androidLanguage,
				detail: "The language to use for Android-specific code, either Java (legacy) or Kotlin (recommended).",
				enumValues: ["kotlin", "java"],
				label: "Android Language",
				setValue: (newValue: string | undefined) => {
					if (newValue === "kotlin" || newValue === "java")
						draft.androidLanguage = newValue;
				},
				settingKind: "ENUM",
			},
			{
				currentValue: draft.iosLanguage,
				description: draft.iosLanguage,
				detail: "The language to use for iOS-specific code (Flutter <= 3.22 only), either ObjectiveC (legacy) or Swift (recommended).",
				enumValues: ["swift", "objc"],
				label: "iOS Language",
				setValue: (newValue: string | undefined) => {
					if (newValue === "swift" || newValue === "objc")
						draft.iosLanguage = newValue;
				},
				settingKind: "ENUM",
			},
			{
				currentValue: draft.offline ? "enabled" : "not enabled",
				description: draft.offline ? "enabled" : "not enabled",
				detail: "When commands like \"flutter pub get\" or \"flutter create\" are run, this indicates whether to run in offline mode or not. In offline mode, it will need to have all dependencies already available in the pub cache to succeed.",
				label: "Offline Mode",
				setValue: (newValue: boolean | undefined) => {
					draft.offline = newValue === true;
				},
				settingKind: "BOOL",
			},
			this.getFlutterCreatePlatformSetting(draft, "The platforms that should be enabled for this project."),
			{ kind: vs.QuickPickItemKind.Separator, label: "" },
			{
				currentValue: draft.saveChangesAsDefaults ? "all future projects" : "this project only",
				description: draft.saveChangesAsDefaults ? "all future projects" : "this project only",
				detail: "Click to toggle between this project only and saving changes as defaults for all future projects.",
				label: "Apply changes to",
				setValue: () => {
					draft.saveChangesAsDefaults = !draft.saveChangesAsDefaults;
				},
				settingKind: "TOGGLE",
			},
		];
	}
}
