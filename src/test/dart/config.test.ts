import { strict as assert } from "assert";
import * as path from "path";
import * as sinon from "sinon";
import * as vs from "vscode";
import { DebuggerType } from "../../shared/enums";
import { fsPath } from "../../shared/utils/fs";
import { activateWithoutAnalysis, defer, extApi, helloWorldExampleSubFolder, helloWorldFolder, privateApi, sb } from "../helpers";

type InspectResult = ReturnType<vs.WorkspaceConfiguration["inspect"]>;

function stubDartConfig(options: { inspectResult?: InspectResult; resourceUri?: vs.Uri; values?: Record<string, unknown> }) {
	const realConfig = vs.workspace.getConfiguration("dart", options.resourceUri);
	const inspectStub = "inspectResult" in options
		? sb.stub().returns(options.inspectResult)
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
