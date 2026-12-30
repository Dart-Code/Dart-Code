import { strict as assert } from "assert";
import * as path from "path";
import * as sinon from "sinon";
import * as vs from "vscode";
import { DebuggerType } from "../../shared/enums";
import { fsPath } from "../../shared/utils/fs";
import { activateWithoutAnalysis, defer, extApi, helloWorldExampleSubFolder, helloWorldFolder, privateApi, sb } from "../helpers";

type InspectResult = ReturnType<vs.WorkspaceConfiguration["inspect"]>;

function stubDartConfig(options: { inspectResult?: InspectResult; inspectResults?: Record<string, InspectResult>; resourceUri?: vs.Uri; values?: Record<string, unknown> }) {
	const realConfig = vs.workspace.getConfiguration("dart", options.resourceUri);
	const inspectResults = options.inspectResults;
	const inspectStub = "inspectResult" in options
		? sb.stub().returns(options.inspectResult)
		: inspectResults
			? sb.stub().callsFake((section: string) =>
				Object.prototype.hasOwnProperty.call(inspectResults, section)
					? inspectResults[section]
					: realConfig.inspect(section))
			: sb.stub().callsFake((section: string) => realConfig.inspect(section));

	function get<T>(section: string): T | undefined;
	function get<T>(section: string, defaultValue: T): T;
	function get<T>(section: string, defaultValue?: T): T | undefined {
		if (options.values && Object.prototype.hasOwnProperty.call(options.values, section))
			return options.values[section] as T;
		return arguments.length > 1 ? realConfig.get(section, defaultValue) : realConfig.get<T>(section);
	}

	const fakeConfig: vs.WorkspaceConfiguration = {
		get,
		has: (section: string) => realConfig.has(section),
		inspect: inspectStub,
		update: (section: string, value: unknown, configurationTarget?: vs.ConfigurationTarget | boolean | null, overrideInLanguage?: boolean) =>
			realConfig.update(section, value, configurationTarget, overrideInLanguage),
	};

	const getConfiguration = sb.stub(vs.workspace, "getConfiguration").callThrough();
	getConfiguration.withArgs("dart").returns(fakeConfig);
	getConfiguration.withArgs("dart", sinon.match.any).returns(fakeConfig);
	// Restore before privateApi.config.reload() because defer() runs before sb.restore().
	defer("Restore config", () => {
		getConfiguration.restore();
		privateApi.config.reload();
	});
	privateApi.config.reload();
	return inspectStub;
}

describe("Config.hasExplicitShowTodosSetting", () => {
	beforeEach("activate", () => activateWithoutAnalysis());

	it("returns false when inspect returns undefined", () => {
		const inspectStub = stubDartConfig({ inspectResult: undefined });

		assert.equal(privateApi.config.hasExplicitShowTodosSetting, false);
		assert.ok(inspectStub.calledOnceWithExactly("showTodos"));
	});

	it("returns false when only defaultValue is set", () => {
		stubDartConfig({ inspectResult: { defaultValue: true, key: "dart.showTodos" } });

		assert.equal(privateApi.config.hasExplicitShowTodosSetting, false);
	});

	it("returns true when globalValue is set (including false)", () => {
		stubDartConfig({ inspectResult: { defaultValue: true, globalValue: false, key: "dart.showTodos" } });

		assert.equal(privateApi.config.hasExplicitShowTodosSetting, true);
	});

	it("returns true when workspaceValue is set (including false)", () => {
		stubDartConfig({ inspectResult: { defaultValue: true, key: "dart.showTodos", workspaceValue: false } });

		assert.equal(privateApi.config.hasExplicitShowTodosSetting, true);
	});

	it("returns true when workspaceFolderValue is set (including false)", () => {
		stubDartConfig({ inspectResult: { defaultValue: true, key: "dart.showTodos", workspaceFolderValue: false } });

		assert.equal(privateApi.config.hasExplicitShowTodosSetting, true);
	});
});

describe("Config path settings", () => {
	beforeEach("activate", () => activateWithoutAnalysis());

	it("treats empty string path settings as undefined", () => {
		stubDartConfig({
			values: {
				analyzerPath: "",
				customDartDapPath: "",
				customFlutterDapPath: "",
				flutterScreenshotPath: "",
				flutterSdkPath: "",
				sdkPath: "",
			},
		});

		assert.equal(privateApi.config.analyzerPath, undefined);
		assert.equal(privateApi.config.customDartDapPath, undefined);
		assert.equal(privateApi.config.customFlutterDapPath, undefined);
		assert.equal(privateApi.config.flutterScreenshotPath, undefined);
		assert.equal(privateApi.config.flutterSdkPath, undefined);
		assert.equal(privateApi.config.sdkPath, undefined);

		const analyzerArgs = privateApi.analyzer.getAnalyzerArgs(privateApi.logger, privateApi.dartCapabilities);
		assert.ok(analyzerArgs.includes("language-server"));
		assert.ok(analyzerArgs.includes("--protocol=lsp"));
		assert.equal(analyzerArgs.includes(fsPath(helloWorldFolder)), false);

		const descriptor = privateApi.debugAdapterDescriptorFactory.descriptorForType(DebuggerType.Dart);
		assert.ok(descriptor instanceof vs.DebugAdapterExecutable);
		assert.deepStrictEqual(descriptor.args, ["debug_adapter"]);
	});

	it("filters empty string entries out of sdkPaths and flutterSdkPaths", () => {
		stubDartConfig({
			values: {
				flutterSdkPaths: ["", "./relative-sdk", ""],
				sdkPaths: [""],
			},
		});

		assert.deepStrictEqual(privateApi.config.sdkPaths, []);
		assert.deepStrictEqual(privateApi.config.flutterSdkPaths, [path.join(fsPath(helloWorldFolder), "relative-sdk")]);
	});

	it("filters empty, whitespace-only, and non-string entries out of analysisExcludedFolders while preserving valid entries", () => {
		const values: Record<string, unknown> = {
			analysisExcludedFolders: ["lib/excluded", "", "   ", "\t", ".", "./", "/abs/path", null, 123, undefined, {}],
		};
		stubDartConfig({ values });

		assert.deepStrictEqual(
			privateApi.config.for(helloWorldFolder).analysisExcludedFolders,
			["lib/excluded", ".", "./", "/abs/path"],
		);

		values.analysisExcludedFolders = ["", "   "];
		assert.deepStrictEqual(privateApi.config.for(helloWorldFolder).analysisExcludedFolders, []);

		values.analysisExcludedFolders = "lib/excluded";
		assert.deepStrictEqual(privateApi.config.for(helloWorldFolder).analysisExcludedFolders, []);

		values.analysisExcludedFolders = null;
		assert.deepStrictEqual(privateApi.config.for(helloWorldFolder).analysisExcludedFolders, []);
	});

	it("ignores empty, whitespace-only, and non-string entries in analysisExcludedFolders during project discovery", async () => {
		const values: Record<string, unknown> = {
			analysisExcludedFolders: ["nested_flutter_example", "", "   ", "\t", null, 42],
		};
		stubDartConfig({ values });
		privateApi.clearCaches();
		defer("clear caches", () => privateApi.clearCaches());

		// Blank entries must not exclude the workspace root, while valid entries still exclude nested_flutter_example.
		assert.deepStrictEqual(
			await extApi.workspace.findProjectFolders(),
			[fsPath(helloWorldFolder), fsPath(helloWorldExampleSubFolder)],
		);

		values.analysisExcludedFolders = ["nested_flutter_example", "example", "", "   "];
		privateApi.clearCaches();
		assert.deepStrictEqual(
			await extApi.workspace.findProjectFolders(),
			[fsPath(helloWorldFolder)],
		);

		// Explicit "." and "./" entries must continue to exclude the workspace root.
		values.analysisExcludedFolders = ["."];
		privateApi.clearCaches();
		assert.deepStrictEqual(await extApi.workspace.findProjectFolders(), []);

		values.analysisExcludedFolders = ["./"];
		privateApi.clearCaches();
		assert.deepStrictEqual(await extApi.workspace.findProjectFolders(), []);
	});

	it("treats null sdkPaths and flutterSdkPaths as empty arrays", () => {
		stubDartConfig({
			values: {
				flutterSdkPaths: null,
				sdkPaths: null,
			},
		});

		assert.deepStrictEqual(privateApi.config.sdkPaths, []);
		assert.deepStrictEqual(privateApi.config.flutterSdkPaths, []);
	});

	it("filters null entries and falls back on non-array sdkPaths and flutterSdkPaths", () => {
		stubDartConfig({
			values: {
				flutterSdkPaths: [null, "./relative-sdk", ""],
				sdkPaths: "./not-an-array",
			},
		});

		assert.deepStrictEqual(privateApi.config.sdkPaths, []);
		assert.deepStrictEqual(privateApi.config.flutterSdkPaths, [path.join(fsPath(helloWorldFolder), "relative-sdk")]);
	});

	it("falls back to defaults for null settings while normalizing null defaults to undefined", () => {
		stubDartConfig({
			resourceUri: helloWorldFolder,
			values: {
				allowAnalytics: null,
				analysisExcludedFolders: null,
				analyzerAdditionalArgs: null,
				env: null,
				flutterCreatePlatforms: null,
				hotReloadPatterns: null,
				sdkPath: null,
			},
		});

		assert.equal(privateApi.config.allowAnalytics, true);
		assert.deepStrictEqual(privateApi.config.analyzerAdditionalArgs, []);
		assert.deepStrictEqual(privateApi.config.env, {});
		assert.equal(privateApi.config.flutterCreatePlatforms, undefined);
		assert.equal(privateApi.config.sdkPath, undefined);

		const resourceConfig = privateApi.config.for(helloWorldFolder);
		assert.deepStrictEqual(resourceConfig.analysisExcludedFolders, []);
		assert.deepStrictEqual(resourceConfig.hotReloadPatterns, []);
	});
});

describe("Config normalization", () => {
	beforeEach("activate", () => activateWithoutAnalysis());

	it("normalizes devToolsLocation for null, empty string, legacy strings, and partial objects", () => {
		const values: Record<string, unknown> = { devToolsLocation: null };
		stubDartConfig({ values });

		assert.deepStrictEqual(privateApi.config.devToolsLocation, { default: "beside" });

		values.devToolsLocation = "";
		assert.deepStrictEqual(privateApi.config.devToolsLocation, { default: "beside" });

		values.devToolsLocation = "external";
		assert.deepStrictEqual(privateApi.config.devToolsLocation, { default: "external" });

		values.devToolsLocation = "sidebar";
		assert.deepStrictEqual(privateApi.config.devToolsLocation, { default: "sidebar" });

		values.devToolsLocation = { inspector: "sidebar" };
		assert.deepStrictEqual(privateApi.config.devToolsLocation, { default: "beside", inspector: "sidebar" });

		values.devToolsLocation = { default: "active", inspector: "sidebar" };
		assert.deepStrictEqual(privateApi.config.devToolsLocation, { default: "active", inspector: "sidebar" });
	});

	it("normalizes legacy flutterHotReloadOnSave values", () => {
		const values: Record<string, unknown> = { flutterHotReloadOnSave: true };
		stubDartConfig({ values });

		assert.equal(privateApi.config.flutterHotReloadOnSave, "manual");

		values.flutterHotReloadOnSave = false;
		assert.equal(privateApi.config.flutterHotReloadOnSave, "never");

		values.flutterHotReloadOnSave = "always";
		assert.equal(privateApi.config.flutterHotReloadOnSave, "all");

		values.flutterHotReloadOnSave = "allIfDirty";
		assert.equal(privateApi.config.flutterHotReloadOnSave, "allIfDirty");

		values.flutterHotReloadOnSave = "manualIfDirty";
		assert.equal(privateApi.config.flutterHotReloadOnSave, "manualIfDirty");

		values.flutterHotReloadOnSave = null;
		assert.equal(privateApi.config.flutterHotReloadOnSave, "manual");
	});

	it("normalizes legacy hotReloadOnSave values", () => {
		const values: Record<string, unknown> = { hotReloadOnSave: "always" };
		stubDartConfig({ values });

		assert.equal(privateApi.config.hotReloadOnSave, "all");

		values.hotReloadOnSave = "manual";
		assert.equal(privateApi.config.hotReloadOnSave, "manual");

		values.hotReloadOnSave = "allIfDirty";
		assert.equal(privateApi.config.hotReloadOnSave, "allIfDirty");

		values.hotReloadOnSave = null;
		assert.equal(privateApi.config.hotReloadOnSave, "never");
	});

	it("normalizes legacy boolean runPubGetOnPubspecChanges values", () => {
		const values: Record<string, unknown> = { runPubGetOnPubspecChanges: true };
		stubDartConfig({ resourceUri: helloWorldFolder, values });

		const resourceConfig = privateApi.config.for(helloWorldFolder);
		assert.equal(resourceConfig.runPubGetOnPubspecChanges, "always");

		values.runPubGetOnPubspecChanges = false;
		assert.equal(resourceConfig.runPubGetOnPubspecChanges, "never");

		values.runPubGetOnPubspecChanges = "prompt";
		assert.equal(resourceConfig.runPubGetOnPubspecChanges, "prompt");

		values.runPubGetOnPubspecChanges = null;
		assert.equal(resourceConfig.runPubGetOnPubspecChanges, "always");
	});
});

describe("Config workspace and unmerged scope precedence", () => {
	beforeEach("activate", () => activateWithoutAnalysis());

	it("reads workspace-only SDK settings with workspaceValue taking precedence over workspaceFolderValue", () => {
		const dartCommand = { args: ["--version"], executable: "/workspace/get-dart" };
		const dartFolderCommand = { args: ["--folder"], executable: "/folder/get-dart" };
		const flutterCommand = { args: ["--version"], executable: "/workspace/get-flutter" };
		const flutterFolderCommand = { args: ["--folder"], executable: "/folder/get-flutter" };

		const inspectResults: Record<string, InspectResult> = {
			flutterSdkPath: undefined,
			getDartSdkCommand: { defaultValue: undefined, globalValue: { executable: "/global/get-dart" }, key: "dart.getDartSdkCommand" },
			getFlutterSdkCommand: { defaultValue: undefined, globalValue: { executable: "/global/get-flutter" }, key: "dart.getFlutterSdkCommand" },
			sdkPath: { defaultValue: null, globalValue: "/global/dart-sdk", key: "dart.sdkPath" },
		};
		stubDartConfig({ inspectResults });

		assert.equal(privateApi.config.workspaceSdkPath, undefined);
		assert.equal(privateApi.config.workspaceFlutterSdkPath, undefined);
		assert.equal(privateApi.config.workspaceGetDartSdkCommand, undefined);
		assert.equal(privateApi.config.workspaceGetFlutterSdkCommand, undefined);

		// Prefer workspaceValue over workspaceFolderValue.
		inspectResults.sdkPath = {
			globalValue: "/global/dart-sdk",
			key: "dart.sdkPath",
			workspaceFolderValue: "./folder-dart-sdk",
			workspaceValue: "./workspace-dart-sdk",
		};
		inspectResults.flutterSdkPath = {
			globalValue: "/global/flutter-sdk",
			key: "dart.flutterSdkPath",
			workspaceFolderValue: "./folder-flutter-sdk",
			workspaceValue: "./workspace-flutter-sdk",
		};
		inspectResults.getDartSdkCommand = {
			globalValue: { executable: "/global/get-dart" },
			key: "dart.getDartSdkCommand",
			workspaceFolderValue: dartFolderCommand,
			workspaceValue: dartCommand,
		};
		inspectResults.getFlutterSdkCommand = {
			globalValue: { executable: "/global/get-flutter" },
			key: "dart.getFlutterSdkCommand",
			workspaceFolderValue: flutterFolderCommand,
			workspaceValue: flutterCommand,
		};

		assert.equal(privateApi.config.workspaceSdkPath, path.join(fsPath(helloWorldFolder), "workspace-dart-sdk"));
		assert.equal(privateApi.config.workspaceFlutterSdkPath, path.join(fsPath(helloWorldFolder), "workspace-flutter-sdk"));
		assert.deepStrictEqual(privateApi.config.workspaceGetDartSdkCommand, dartCommand);
		assert.deepStrictEqual(privateApi.config.workspaceGetFlutterSdkCommand, flutterCommand);

		// Fall back to workspaceFolderValue when workspaceValue is unset.
		inspectResults.sdkPath = {
			globalValue: "/global/dart-sdk",
			key: "dart.sdkPath",
			workspaceFolderValue: "./folder-dart-sdk",
		};
		inspectResults.flutterSdkPath = {
			globalValue: "/global/flutter-sdk",
			key: "dart.flutterSdkPath",
			workspaceFolderValue: "./folder-flutter-sdk",
		};
		inspectResults.getDartSdkCommand = {
			globalValue: { executable: "/global/get-dart" },
			key: "dart.getDartSdkCommand",
			workspaceFolderValue: dartFolderCommand,
		};
		inspectResults.getFlutterSdkCommand = {
			globalValue: { executable: "/global/get-flutter" },
			key: "dart.getFlutterSdkCommand",
			workspaceFolderValue: flutterFolderCommand,
		};

		assert.equal(privateApi.config.workspaceSdkPath, path.join(fsPath(helloWorldFolder), "folder-dart-sdk"));
		assert.equal(privateApi.config.workspaceFlutterSdkPath, path.join(fsPath(helloWorldFolder), "folder-flutter-sdk"));
		assert.deepStrictEqual(privateApi.config.workspaceGetDartSdkCommand, dartFolderCommand);
		assert.deepStrictEqual(privateApi.config.workspaceGetFlutterSdkCommand, flutterFolderCommand);
	});

	it("selects the most specific valid scope for testFileMappings without merging lower scopes", () => {
		const defaultMappings = { "lib/${dir}/${name}.dart": "test/${dir}/${name}_test.dart" };
		const globalMappings = { "src/${name}.dart": "tests/${name}_test.dart" };
		const workspaceMappings = { "pkg/${name}.dart": "pkg_test/${name}_test.dart" };
		const folderMappings = { "app/${name}.dart": "app_test/${name}_test.dart" };

		const inspectResults: Record<string, InspectResult> = {
			testFileMappings: {
				defaultValue: defaultMappings,
				globalValue: globalMappings,
				key: "dart.testFileMappings",
				workspaceFolderValue: folderMappings,
				workspaceValue: workspaceMappings,
			},
		};
		stubDartConfig({ inspectResults, resourceUri: helloWorldFolder });
		const resourceConfig = privateApi.config.for(helloWorldFolder);

		assert.deepStrictEqual(resourceConfig.testFileMappings, folderMappings);

		// An explicit empty object clears lower-scope mappings instead of inheriting them.
		inspectResults.testFileMappings = {
			defaultValue: defaultMappings,
			globalValue: globalMappings,
			key: "dart.testFileMappings",
			workspaceFolderValue: {},
			workspaceValue: workspaceMappings,
		};
		assert.deepStrictEqual(resourceConfig.testFileMappings, {});

		// Malformed non-object values fall back to the next valid plain object scope.
		inspectResults.testFileMappings = {
			defaultValue: defaultMappings,
			globalValue: globalMappings,
			key: "dart.testFileMappings",
			workspaceFolderValue: ["invalid"],
			workspaceValue: null,
		};
		assert.deepStrictEqual(resourceConfig.testFileMappings, globalMappings);

		inspectResults.testFileMappings = {
			defaultValue: defaultMappings,
			globalValue: "invalid",
			key: "dart.testFileMappings",
			workspaceValue: workspaceMappings,
		};
		assert.deepStrictEqual(resourceConfig.testFileMappings, workspaceMappings);

		inspectResults.testFileMappings = {
			defaultValue: defaultMappings,
			globalValue: "invalid",
			key: "dart.testFileMappings",
			workspaceFolderValue: null,
			workspaceValue: ["invalid"],
		};
		assert.deepStrictEqual(resourceConfig.testFileMappings, defaultMappings);

		// Returns an empty object when inspect is undefined or all scopes are malformed.
		inspectResults.testFileMappings = undefined;
		assert.deepStrictEqual(resourceConfig.testFileMappings, {});

		inspectResults.testFileMappings = {
			defaultValue: "invalid",
			globalValue: ["invalid"],
			key: "dart.testFileMappings",
			workspaceFolderValue: null,
			workspaceValue: 42,
		};
		assert.deepStrictEqual(resourceConfig.testFileMappings, {});
	});
});
