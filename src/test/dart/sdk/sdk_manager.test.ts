import { strict as assert } from "assert";
import * as fs from "fs";
import * as path from "path";
import * as sinon from "sinon";
import * as vs from "vscode";
import { dartVMPath, flutterPath } from "../../../shared/constants";
import { Logger, Sdks } from "../../../shared/interfaces";
import { PromiseCompleter } from "../../../shared/utils";
import * as fsUtils from "../../../shared/utils/fs";
import { DartSdkManager, DartSdkManagerConfig, FlutterSdkManager, FlutterSdkManagerConfig } from "../../../shared/vscode/sdk_manager";
import { defer, getRandomTempFolder, sb, tryDelete } from "../../helpers";

describe("SdkManager", () => {
	let logger: Logger;
	let sdks: Sdks;
	let dartConfig: DartSdkManagerConfig;
	let flutterConfig: FlutterSdkManagerConfig;
	let getChildFoldersStub: sinon.SinonStub;
	let setSdkPath: sinon.SinonStub;
	let setFlutterSdkPath: sinon.SinonStub;

	beforeEach(() => {
		logger = {
			error: sb.stub(),
			info: sb.stub(),
			warn: sb.stub(),
		};
		sdks = {
			dart: "/sdks/current-dart",
			dartSdkIsFromFlutter: false,
			flutter: "/sdks/current-flutter",
			isPreReleaseSdk: false,
		};

		setSdkPath = sb.stub().resolves();
		setFlutterSdkPath = sb.stub().resolves();
		dartConfig = {
			sdkPath: undefined,
			sdkPaths: ["/sdks"],
			sdkSwitchingTarget: "workspace",
			setSdkPath,
			workspaceSdkPath: undefined,
		};
		flutterConfig = {
			flutterSdkPath: undefined,
			flutterSdkPaths: ["/sdks"],
			sdkSwitchingTarget: "workspace",
			setFlutterSdkPath,
			workspaceFlutterSdkPath: undefined,
		};
		getChildFoldersStub = sb.stub(fsUtils, "getChildFolders").resolves([]);
		sb.stub(fsUtils, "homeRelativePath").callsFake((value: string | undefined) => value);
		sb.stub(fsUtils, "safeRealpathSync").callsFake((value: string) => value);
	});

	function createSdkRoot(folderName: string) {
		const tempFolder = getRandomTempFolder();
		const sdkRoot = path.join(tempFolder, folderName);
		defer(`delete temp sdk root folder ${tempFolder}`, () => tryDelete(tempFolder));
		fs.mkdirSync(sdkRoot, { recursive: true });
		return sdkRoot;
	}

	function stubDartConfig({
		sdkPath,
		sdkPaths = ["/sdks"],
		sdkSwitchingTarget = "workspace",
		workspaceSdkPath,
	}: {
		sdkPath?: string,
		sdkPaths?: string[],
		sdkSwitchingTarget?: "workspace" | "global",
		workspaceSdkPath?: string,
	}) {
		dartConfig = {
			sdkPath,
			sdkPaths,
			sdkSwitchingTarget,
			setSdkPath,
			workspaceSdkPath,
		};
	}

	function stubFlutterConfig({
		flutterSdkPath,
		flutterSdkPaths = ["/sdks"],
		sdkSwitchingTarget = "workspace",
		workspaceFlutterSdkPath,
	}: {
		flutterSdkPath?: string,
		flutterSdkPaths?: string[],
		sdkSwitchingTarget?: "workspace" | "global",
		workspaceFlutterSdkPath?: string,
	}) {
		flutterConfig = {
			flutterSdkPath,
			flutterSdkPaths,
			sdkSwitchingTarget,
			setFlutterSdkPath,
			workspaceFlutterSdkPath,
		};
	}

	function setupCandidateSdk({
		isFlutter = false,
		sdkFolderName = isFlutter ? "flutter-3.10.0" : "dart-3.0.0",
		currentFolderName = isFlutter ? "flutter-current" : "dart-current",
		sdkVersion = isFlutter ? "3.10.0" : "3.0.0",
		currentVersion = isFlutter ? "3.13.0" : "3.1.0",
		selectedIndex,
	}: {
		isFlutter?: boolean,
		sdkFolderName?: string,
		currentFolderName?: string,
		sdkVersion?: string,
		currentVersion?: string,
		selectedIndex?: number,
	} = {}) {
		const sdkRoot = createSdkRoot("sdks");
		const candidateSdk = path.join(sdkRoot, sdkFolderName);
		const currentSdk = path.join(sdkRoot, currentFolderName);
		const binaryPath = isFlutter ? flutterPath : dartVMPath;
		sdks = {
			...sdks,
			...(isFlutter ? { flutter: currentSdk } : { dart: currentSdk }),
		};
		getChildFoldersStub.resolves([candidateSdk]);
		sb.stub(fsUtils, "existsAndIsFileSync").callsFake((filePath: string) => [
			path.join(candidateSdk, binaryPath),
			path.join(currentSdk, binaryPath),
		].includes(filePath));
		sb.stub(fsUtils, "getSdkVersion").callsFake((_logger, sdk) => sdk.sdkRoot === candidateSdk ? sdkVersion : currentVersion);
		const showQuickPick = sb.stub(vs.window, "showQuickPick").callsFake((items) => {
			const pickItems = items as Array<{ folder: string | undefined }>;
			if (selectedIndex !== undefined)
				return Promise.resolve(pickItems[selectedIndex]);
			return Promise.resolve(pickItems.find((item) => item.folder === candidateSdk));
		});
		return { candidateSdk, currentSdk, sdkRoot, showQuickPick };
	}

	async function flushMicrotasks(): Promise<void> {
		await new Promise<void>((resolve) => setImmediate(resolve));
	}

	it("promptForSdk does not prompt when no SDKs are found", async () => {
		const sdkRoot = createSdkRoot("sdks");
		stubDartConfig({ sdkPath: undefined });
		sb.stub(fsUtils, "existsAndIsFileSync").returns(false);
		sb.stub(fsUtils, "getSdkVersion").returns(undefined);
		const showQuickPick = sb.stub(vs.window, "showQuickPick");
		const manager = new DartSdkManager(logger, dartConfig, sdks);

		await manager.promptForSdk([sdkRoot]);

		assert.equal(showQuickPick.called, false);
	});

	it("promptForSdk prompts with auto-detect, current SDK and sorted versions", async () => {
		const sdkRoot = createSdkRoot("sdks");
		const dart300 = path.join(sdkRoot, "dart-3.0.0");
		const dart219 = path.join(sdkRoot, "dart-2.19.0");
		const currentDart = path.join(sdkRoot, "dart-current");
		sdks = {
			...sdks,
			dart: currentDart,
		};
		stubDartConfig({ sdkPath: "/configured/dart" });
		getChildFoldersStub.resolves([dart300, dart219]);
		sb.stub(fsUtils, "existsAndIsFileSync").callsFake((filePath: string) => [
			path.join(dart219, dartVMPath),
			path.join(dart300, dartVMPath),
			path.join(currentDart, dartVMPath),
		].includes(filePath));
		sb.stub(fsUtils, "getSdkVersion").callsFake((_logger, sdk) => {
			if (!sdk.sdkRoot)
				return undefined;
			switch (sdk.sdkRoot) {
				case currentDart: return "3.1.0";
				case dart300: return "3.0.0";
				case dart219: return "2.19.0";
				default: return undefined;
			}
		});
		const showQuickPick = sb.stub(vs.window, "showQuickPick").resolves(undefined);
		const manager = new DartSdkManager(logger, dartConfig, sdks);

		await manager.promptForSdk([sdkRoot]);

		assert.ok(showQuickPick.calledOnce);
		const items = showQuickPick.firstCall.args[0] as vs.QuickPickItem[];
		const options = showQuickPick.firstCall.args[1] as vs.QuickPickOptions | undefined;
		assert.equal(options?.placeHolder, "Select an SDK to use");
		assert.equal(items.length, 4);
		assert.deepStrictEqual(items.map((item) => item.label), [
			"Auto-detect SDK location",
			"Dart SDK 2.19.0",
			"Dart SDK 3.0.0",
			"Dart SDK 3.1.0",
		]);
		assert.equal(items[3].description, "Current setting");
		assert.equal(items[3].detail, currentDart);
	});

	it("promptForSdk marks auto-detect as current when no SDK is configured", async () => {
		const sdkRoot = createSdkRoot("sdks");
		const dart300 = path.join(sdkRoot, "dart-3.0.0");
		const currentDart = path.join(sdkRoot, "dart-current");
		sdks = {
			...sdks,
			dart: currentDart,
		};
		stubDartConfig({ sdkPath: undefined });
		getChildFoldersStub.resolves([dart300]);
		sb.stub(fsUtils, "existsAndIsFileSync").callsFake((filePath: string) => [
			path.join(dart300, dartVMPath),
			path.join(currentDart, dartVMPath),
		].includes(filePath));
		sb.stub(fsUtils, "getSdkVersion").callsFake((_logger, sdk) => sdk.sdkRoot === dart300 ? "3.0.0" : "3.1.0");
		const showQuickPick = sb.stub(vs.window, "showQuickPick").resolves(undefined);
		const manager = new DartSdkManager(logger, dartConfig, sdks);

		await manager.promptForSdk([sdkRoot]);

		const items = showQuickPick.firstCall.args[0] as vs.QuickPickItem[];
		assert.equal(items[0].label, "Auto-detect SDK location");
		assert.equal(items[0].description, "Current setting");
		assert.equal(items[0].detail, `Found at ${currentDart}`);
	});

	it("selecting a Dart SDK updates workspace config by default", async () => {
		const sdkRoot = createSdkRoot("sdks");
		const dart300 = path.join(sdkRoot, "dart-3.0.0");
		const currentDart = path.join(sdkRoot, "dart-current");
		sdks = {
			...sdks,
			dart: currentDart,
		};
		stubDartConfig({ sdkPath: "/configured/dart", sdkSwitchingTarget: "workspace" });
		getChildFoldersStub.resolves([dart300]);
		sb.stub(fsUtils, "existsAndIsFileSync").callsFake((filePath: string) => [
			path.join(dart300, dartVMPath),
			path.join(currentDart, dartVMPath),
		].includes(filePath));
		sb.stub(fsUtils, "getSdkVersion").callsFake((_logger, sdk) => sdk.sdkRoot === dart300 ? "3.0.0" : "3.1.0");
		const showQuickPick = sb.stub(vs.window, "showQuickPick").callsFake((items) => Promise.resolve((items as Array<{ folder: string }>).find((item) => item.folder === dart300)));
		const manager = new DartSdkManager(logger, dartConfig, sdks);

		await manager.promptForSdk([sdkRoot]);

		assert.ok(setSdkPath.calledOnce);
		assert.ok(showQuickPick.calledOnce);
		assert.deepStrictEqual(setSdkPath.firstCall.args, [dart300, vs.ConfigurationTarget.Workspace]);
	});

	it("selecting a Dart SDK with global switching clears workspace config first", async () => {
		const sdkRoot = createSdkRoot("sdks");
		const dart300 = path.join(sdkRoot, "dart-3.0.0");
		const currentDart = path.join(sdkRoot, "dart-current");
		sdks = {
			...sdks,
			dart: currentDart,
		};
		stubDartConfig({ sdkPath: "/configured/dart", sdkSwitchingTarget: "global", workspaceSdkPath: "/workspace/dart" });
		getChildFoldersStub.resolves([dart300]);
		sb.stub(fsUtils, "existsAndIsFileSync").callsFake((filePath: string) => [
			path.join(dart300, dartVMPath),
			path.join(currentDart, dartVMPath),
		].includes(filePath));
		sb.stub(fsUtils, "getSdkVersion").callsFake((_logger, sdk) => sdk.sdkRoot === dart300 ? "3.0.0" : "3.1.0");
		sb.stub(vs.window, "showQuickPick").callsFake((items) => Promise.resolve((items as Array<{ folder: string }>).find((item) => item.folder === dart300)));
		const manager = new DartSdkManager(logger, dartConfig, sdks);

		await manager.promptForSdk([sdkRoot]);

		assert.equal(setSdkPath.callCount, 2);
		assert.deepStrictEqual(setSdkPath.firstCall.args, [undefined, vs.ConfigurationTarget.Workspace]);
		assert.deepStrictEqual(setSdkPath.secondCall.args, [dart300, vs.ConfigurationTarget.Global]);
	});

	it("selecting auto-detect for Flutter with global switching clears workspace config and stores undefined globally", async () => {
		const sdkRoot = createSdkRoot("sdks");
		const flutter310 = path.join(sdkRoot, "flutter-3.10.0");
		const currentFlutter = path.join(sdkRoot, "flutter-current");
		sdks = {
			...sdks,
			flutter: currentFlutter,
		};
		stubFlutterConfig({ flutterSdkPath: "/configured/flutter", sdkSwitchingTarget: "global", workspaceFlutterSdkPath: "/workspace/flutter" });
		getChildFoldersStub.resolves([flutter310]);
		sb.stub(fsUtils, "existsAndIsFileSync").callsFake((filePath: string) => [
			path.join(flutter310, flutterPath),
			path.join(currentFlutter, flutterPath),
		].includes(filePath));
		sb.stub(fsUtils, "getSdkVersion").callsFake((_logger, sdk) => sdk.sdkRoot === flutter310 ? "3.10.0" : "3.13.0");
		sb.stub(vs.window, "showQuickPick").callsFake((items) => Promise.resolve((items as Array<{ folder: string | undefined }>)[0]));
		const manager = new FlutterSdkManager(logger, flutterConfig, sdks);

		await manager.promptForSdk([sdkRoot]);

		assert.equal(setFlutterSdkPath.callCount, 2);
		assert.deepStrictEqual(setFlutterSdkPath.firstCall.args, [undefined, vs.ConfigurationTarget.Workspace]);
		assert.deepStrictEqual(setFlutterSdkPath.secondCall.args, [undefined, vs.ConfigurationTarget.Global]);
	});

	it("promptForSdk awaits workspace settings update before resolving", async () => {
		const { candidateSdk, sdkRoot } = setupCandidateSdk();
		stubDartConfig({ sdkPath: "/configured/dart", sdkPaths: [sdkRoot], sdkSwitchingTarget: "workspace" });
		const updateStarted = new PromiseCompleter<void>();
		const updateCompleter = new PromiseCompleter<void>();
		setSdkPath.callsFake(() => {
			updateStarted.resolve();
			return updateCompleter.promise;
		});
		const manager = new DartSdkManager(logger, dartConfig, sdks);

		let resolved = false;
		const promptPromise = manager.promptForSdk([sdkRoot]).then(() => { resolved = true; });
		await updateStarted.promise;
		await flushMicrotasks();

		assert.equal(resolved, false);
		assert.ok(setSdkPath.calledOnceWithExactly(candidateSdk, vs.ConfigurationTarget.Workspace));

		updateCompleter.resolve();
		await promptPromise;
		assert.equal(resolved, true);
	});

	async function verifyGlobalSwitchingWaitsForWorkspaceClear({
		isFlutter,
		createManager,
		setPathStub,
	}: {
		isFlutter: boolean,
		createManager: () => DartSdkManager | FlutterSdkManager,
		setPathStub: sinon.SinonStub,
	}) {
		const { candidateSdk, sdkRoot } = setupCandidateSdk({ isFlutter });
		if (isFlutter)
			stubFlutterConfig({ flutterSdkPath: "/configured/flutter", flutterSdkPaths: [sdkRoot], sdkSwitchingTarget: "global", workspaceFlutterSdkPath: "/workspace/flutter" });
		else
			stubDartConfig({ sdkPath: "/configured/dart", sdkPaths: [sdkRoot], sdkSwitchingTarget: "global", workspaceSdkPath: "/workspace/dart" });

		const clearStarted = new PromiseCompleter<void>();
		const clearCompleter = new PromiseCompleter<void>();
		const globalStarted = new PromiseCompleter<void>();
		const globalCompleter = new PromiseCompleter<void>();
		setPathStub.onFirstCall().callsFake(() => {
			clearStarted.resolve();
			return clearCompleter.promise;
		});
		setPathStub.onSecondCall().callsFake(() => {
			globalStarted.resolve();
			return globalCompleter.promise;
		});
		const manager = createManager();

		let resolved = false;
		const promptPromise = manager.promptForSdk([sdkRoot]).then(() => { resolved = true; });
		await clearStarted.promise;
		await flushMicrotasks();

		assert.equal(setPathStub.callCount, 1);
		assert.equal(resolved, false);

		clearCompleter.resolve();
		await globalStarted.promise;
		await flushMicrotasks();

		assert.equal(setPathStub.callCount, 2);
		assert.equal(resolved, false);

		globalCompleter.resolve();
		await promptPromise;
		assert.equal(resolved, true);
		assert.deepStrictEqual(setPathStub.firstCall.args, [undefined, vs.ConfigurationTarget.Workspace]);
		assert.deepStrictEqual(setPathStub.secondCall.args, [candidateSdk, vs.ConfigurationTarget.Global]);
	}

	it("promptForSdk in global mode awaits clearing workspace Dart SDK before setting global SDK", async () => {
		await verifyGlobalSwitchingWaitsForWorkspaceClear({
			createManager: () => new DartSdkManager(logger, dartConfig, sdks),
			isFlutter: false,
			setPathStub: setSdkPath,
		});
	});

	it("promptForSdk in global mode awaits clearing workspace Flutter SDK before setting global SDK", async () => {
		await verifyGlobalSwitchingWaitsForWorkspaceClear({
			createManager: () => new FlutterSdkManager(logger, flutterConfig, sdks),
			isFlutter: true,
			setPathStub: setFlutterSdkPath,
		});
	});

	it("promptForSdk in global mode does not update global Dart SDK if clearing workspace setting fails", async () => {
		const { sdkRoot } = setupCandidateSdk();
		stubDartConfig({ sdkPath: "/configured/dart", sdkPaths: [sdkRoot], sdkSwitchingTarget: "global", workspaceSdkPath: "/workspace/dart" });
		setSdkPath.onFirstCall().rejects(new Error("workspace settings read-only"));
		const manager = new DartSdkManager(logger, dartConfig, sdks);

		await assert.rejects(manager.promptForSdk([sdkRoot]), /workspace settings read-only/);

		assert.ok(setSdkPath.calledOnce);
		assert.deepStrictEqual(setSdkPath.firstCall.args, [undefined, vs.ConfigurationTarget.Workspace]);
	});

	it("promptForSdk in global mode does not update global Flutter SDK if clearing workspace setting fails", async () => {
		const { sdkRoot } = setupCandidateSdk({ isFlutter: true });
		stubFlutterConfig({ flutterSdkPath: "/configured/flutter", flutterSdkPaths: [sdkRoot], sdkSwitchingTarget: "global", workspaceFlutterSdkPath: "/workspace/flutter" });
		setFlutterSdkPath.onFirstCall().rejects(new Error("workspace settings read-only"));
		const manager = new FlutterSdkManager(logger, flutterConfig, sdks);

		await assert.rejects(manager.promptForSdk([sdkRoot]), /workspace settings read-only/);

		assert.ok(setFlutterSdkPath.calledOnce);
		assert.deepStrictEqual(setFlutterSdkPath.firstCall.args, [undefined, vs.ConfigurationTarget.Workspace]);
	});

	it("changeSdk logs and shows an error message without rejecting when updating Dart SDK fails", async () => {
		const { sdkRoot } = setupCandidateSdk();
		stubDartConfig({ sdkPath: "/configured/dart", sdkPaths: [sdkRoot], sdkSwitchingTarget: "workspace" });
		const error = new Error("Unable to write into workspace settings.");
		setSdkPath.rejects(error);
		const showErrorMessage = sb.stub(vs.window, "showErrorMessage").resolves(undefined);
		const manager = new DartSdkManager(logger, dartConfig, sdks);

		await manager.changeSdk();

		assert.ok((logger.error as sinon.SinonStub).calledOnceWithExactly(error));
		assert.ok(showErrorMessage.calledOnceWithExactly("Failed to update SDK setting: Unable to write into workspace settings."));
	});

	it("changeSdk logs and shows an error message without rejecting when updating Flutter SDK fails", async () => {
		const { sdkRoot } = setupCandidateSdk({ isFlutter: true });
		stubFlutterConfig({ flutterSdkPath: "/configured/flutter", flutterSdkPaths: [sdkRoot], sdkSwitchingTarget: "global", workspaceFlutterSdkPath: "/workspace/flutter" });
		const error = new Error("Error while writing to Workspace Settings.");
		setFlutterSdkPath.onFirstCall().rejects(error);
		const showErrorMessage = sb.stub(vs.window, "showErrorMessage").resolves(undefined);
		const manager = new FlutterSdkManager(logger, flutterConfig, sdks);

		await manager.changeSdk();

		assert.ok(setFlutterSdkPath.calledOnce);
		assert.ok((logger.error as sinon.SinonStub).calledOnceWithExactly(error));
		assert.ok(showErrorMessage.calledOnceWithExactly("Failed to update SDK setting: Error while writing to Workspace Settings."));
	});

	it("changeSdk shows a warning when sdkPaths is empty", async () => {
		stubDartConfig({ sdkPaths: [] });
		const showWarningMessage = sb.stub(vs.window, "showWarningMessage").resolves(undefined);
		const manager = new DartSdkManager(logger, dartConfig, sdks);

		await manager.changeSdk();

		assert.ok(showWarningMessage.calledOnceWithExactly(`Set the "dart.sdkPaths" setting to enable fast SDK switching.`));
	});
});
