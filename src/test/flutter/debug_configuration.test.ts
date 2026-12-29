import { strict as assert } from "assert";
import * as fs from "fs";
import * as path from "path";
import * as sinon from "sinon";
import * as vs from "vscode";
import { DebuggerType, VmServiceExtension } from "../../shared/enums";
import { VmServiceInfo } from "../../shared/services/tooling_daemon_services";
import { TestSource } from "../../shared/test/test_model";
import { fsPath, isWithinPathOrEqual } from "../../shared/utils/fs";
import { flutterTestDeviceId, ResolvedDartDebugConfig, resolveWithProvider, startFakeDebugSession, stubStartDebuggingWithResolution, waitForFlutterTestDevice } from "../debug_helpers";
import { activate, clearTestTree, createTempTestFile, defer, ensureArrayContainsArray, FakeQuickPick, flutterHelloWorldFolder, flutterHelloWorldMainFile, flutterIntegrationTestFile, flutterTestDriverTestFile, flutterTestMainFile, flutterTestSelective1File, flutterTestSelective2File, getAttachConfiguration, getRandomTempFolder, getResolvedDebugConfiguration, helloWorldFolder, openFile, privateApi, sb, setConfigForTest, tryDelete, waitForResult } from "../helpers";
import { androidEmulator, emulatedAndroidMobile, emulatediOSMobile } from "./flutter_test_devices";

describe(`flutter run debugger`, () => {
	before("activate", () => activate(null));
	beforeEach("wait for devices to be available", () => Promise.all([waitForFlutterTestDevice(), waitForFlutterTestDevice("web-server")]));

	describe("resolves the correct debug config", () => {
		it("for a simple script", async () => {
			const resolvedConfig = await getResolvedDebugConfiguration({
				args: ["--foo"],
				deviceId: flutterTestDeviceId,
				program: fsPath(flutterHelloWorldMainFile),
			});

			assert.ok(resolvedConfig);
			assert.equal(resolvedConfig.program, fsPath(flutterHelloWorldMainFile));
			assert.equal(resolvedConfig.cwd, fsPath(flutterHelloWorldFolder));
			ensureArrayContainsArray(resolvedConfig.toolArgs!, ["-d", flutterTestDeviceId]);
			assert.equal(resolvedConfig.toolArgs!.includes("--web-server-debug-protocol"), false);
			assert.deepStrictEqual(resolvedConfig.args, ["--foo"]);
		});

		it("when using the web-server service", async () => {
			const resolvedConfig = await getResolvedDebugConfiguration({
				deviceId: "web-server",
				program: fsPath(flutterHelloWorldMainFile),
			});

			ensureArrayContainsArray(resolvedConfig.toolArgs!, ["--web-server-debug-protocol", "ws"]);
			ensureArrayContainsArray(resolvedConfig.toolArgs!, ["--web-server-debug-injected-client-protocol", "ws"]);
		});

		it('when web renderer is set to "flutter-default"', async () => {
			await setConfigForTest("dart", "flutterWebRenderer", "flutter-default");
			const resolvedConfig = await getResolvedDebugConfiguration({
				deviceId: "web-server",
				program: fsPath(flutterHelloWorldMainFile),
			});

			assert.ok(
				!resolvedConfig.toolArgs!.includes("--web-renderer"),
				"By default, the `--web-renderer` argument should not be set",
			);
		});

		it("when web renderer is set", async () => {
			await setConfigForTest("dart", "flutterWebRenderer", "html");
			const resolvedConfig = await getResolvedDebugConfiguration({
				deviceId: "web-server",
				program: fsPath(flutterHelloWorldMainFile),
			});

			ensureArrayContainsArray(resolvedConfig.toolArgs!, ["--web-renderer", "html"]);
		});

		it("when flutterMode is set", async () => {
			const resolvedConfig = await getResolvedDebugConfiguration({
				deviceId: flutterTestDeviceId,
				flutterMode: "release",
				program: fsPath(flutterHelloWorldMainFile),
			});

			ensureArrayContainsArray(resolvedConfig.toolArgs!, ["--release"]);
		});

		it("when flutterPlatform is set", async () => {
			const resolvedConfig = await getResolvedDebugConfiguration({
				deviceId: flutterTestDeviceId,
				flutterPlatform: "android-arm",
				program: fsPath(flutterHelloWorldMainFile),
			});

			ensureArrayContainsArray(resolvedConfig.toolArgs!, ["--target-platform", "android-arm"]);
		});

		it("when flutterRunAdditionalArgs is set", async () => {
			await setConfigForTest("dart", "flutterRunAdditionalArgs", ["--no-sound-null-safety"]);
			const resolvedConfig = await getResolvedDebugConfiguration({
				deviceId: flutterTestDeviceId,
				program: fsPath(flutterHelloWorldMainFile),
			});

			ensureArrayContainsArray(resolvedConfig.toolArgs!, ["--no-sound-null-safety"]);
		});

		it("when vmServicePort is set", async () => {
			const resolvedConfig = await getResolvedDebugConfiguration({
				deviceId: flutterTestDeviceId,
				program: fsPath(flutterHelloWorldMainFile),
				vmServicePort: 12345,
			});

			ensureArrayContainsArray(resolvedConfig.toolArgs!, ["--host-vmservice-port", "12345"]);
		});

		it("does not duplicate or override -d from toolArgs", async () => {
			for (const toolArgs of [["-d", "web-server"], ["-dweb-server"], ["--device-id", "web-server"], ["--device-id=web-server"]]) {
				const resolvedConfig = await getResolvedDebugConfiguration({
					deviceId: flutterTestDeviceId,
					program: fsPath(flutterHelloWorldMainFile),
					toolArgs,
				});

				assert.deepStrictEqual(resolvedConfig.toolArgs!.slice(0, toolArgs.length), toolArgs);
				assert.equal(resolvedConfig.toolArgs!.includes(flutterTestDeviceId), false, `Did not expect ${flutterTestDeviceId} in ${JSON.stringify(resolvedConfig.toolArgs)}`);
				if (!toolArgs.includes("-d"))
					assert.equal(resolvedConfig.toolArgs!.includes("-d"), false, `Did not expect -d in ${JSON.stringify(resolvedConfig.toolArgs)}`);
			}
		});

		it("does not duplicate or override Flutter run options from toolArgs", async () => {
			for (const toolArgs of [["--target-platform", "android-x64"], ["--target-platform=android-x64"]]) {
				const resolvedConfig = await getResolvedDebugConfiguration({
					deviceId: flutterTestDeviceId,
					flutterPlatform: "android-arm",
					program: fsPath(flutterHelloWorldMainFile),
					toolArgs,
				});

				assert.deepStrictEqual(resolvedConfig.toolArgs!.slice(0, toolArgs.length), toolArgs);
				assert.equal(resolvedConfig.toolArgs!.includes("android-arm"), false);
				assert.equal(resolvedConfig.toolArgs!.filter((a) => a === "--target-platform").length, toolArgs.includes("--target-platform") ? 1 : 0);
			}

			for (const toolArgs of [
				["--host-vmservice-port", "54321"],
				["--host-vmservice-port=54321"],
				["--vm-service-port", "54321"],
				["--vm-service-port=54321"],
			]) {
				const resolvedConfig = await getResolvedDebugConfiguration({
					deviceId: flutterTestDeviceId,
					program: fsPath(flutterHelloWorldMainFile),
					toolArgs,
					vmServicePort: 12345,
				});

				assert.deepStrictEqual(resolvedConfig.toolArgs!.slice(0, toolArgs.length), toolArgs);
				assert.equal(resolvedConfig.toolArgs!.includes("12345"), false);
				assert.equal(resolvedConfig.toolArgs!.filter((a) => a === "--host-vmservice-port").length, toolArgs.includes("--host-vmservice-port") ? 1 : 0);
			}

			for (const toolArgs of [["--release"], ["--debug"], ["--profile"], ["--jit-release"]]) {
				const modeConfig = await getResolvedDebugConfiguration({
					deviceId: flutterTestDeviceId,
					flutterMode: "release",
					program: fsPath(flutterHelloWorldMainFile),
					toolArgs,
				});
				assert.deepStrictEqual(modeConfig.toolArgs!.slice(0, toolArgs.length), toolArgs);
				assert.equal(modeConfig.toolArgs!.filter((a) => a === "--release").length, toolArgs.includes("--release") ? 1 : 0);
			}

			const debugModeOverrideConfig = await getResolvedDebugConfiguration({
				deviceId: flutterTestDeviceId,
				flutterMode: "release",
				program: fsPath(flutterHelloWorldMainFile),
				toolArgs: ["--debug"],
				vmServicePort: 12345,
			});
			assert.equal(debugModeOverrideConfig.toolArgs!.includes("--release"), false);
			ensureArrayContainsArray(debugModeOverrideConfig.toolArgs!, ["--host-vmservice-port", "12345"]);

			const releaseModeOverrideConfig = await getResolvedDebugConfiguration({
				deviceId: flutterTestDeviceId,
				program: fsPath(flutterHelloWorldMainFile),
				toolArgs: ["--release"],
				vmServicePort: 12345,
			});
			assert.equal(releaseModeOverrideConfig.toolArgs!.includes("--host-vmservice-port"), false);
			assert.equal(releaseModeOverrideConfig.toolArgs!.includes("12345"), false);

			const profileToolArgsConfig = await getResolvedDebugConfiguration({
				deviceId: flutterTestDeviceId,
				program: fsPath(flutterHelloWorldMainFile),
				toolArgs: ["--profile"],
				vmServicePort: 12345,
			});
			ensureArrayContainsArray(profileToolArgsConfig.toolArgs!, ["--host-vmservice-port", "12345"]);

			const profileModeConfig = await getResolvedDebugConfiguration({
				deviceId: flutterTestDeviceId,
				flutterMode: "profile",
				program: fsPath(flutterHelloWorldMainFile),
				vmServicePort: 12345,
			});
			assert.ok(profileModeConfig.toolArgs!.includes("--profile"));
			ensureArrayContainsArray(profileModeConfig.toolArgs!, ["--host-vmservice-port", "12345"]);

			const releaseModeConfig = await getResolvedDebugConfiguration({
				deviceId: flutterTestDeviceId,
				flutterMode: "release",
				program: fsPath(flutterHelloWorldMainFile),
				vmServicePort: 12345,
			});
			assert.ok(releaseModeConfig.toolArgs!.includes("--release"));
			assert.equal(releaseModeConfig.toolArgs!.includes("--host-vmservice-port"), false);
			assert.equal(releaseModeConfig.toolArgs!.includes("12345"), false);

			const jitReleaseModeConfig = await getResolvedDebugConfiguration({
				deviceId: flutterTestDeviceId,
				program: fsPath(flutterHelloWorldMainFile),
				toolArgs: ["--jit-release"],
				vmServicePort: 12345,
			});
			assert.equal(jitReleaseModeConfig.toolArgs!.includes("--host-vmservice-port"), false);
			assert.equal(jitReleaseModeConfig.toolArgs!.includes("12345"), false);

			const profileStartupConfig = await getResolvedDebugConfiguration({
				deviceId: flutterTestDeviceId,
				flutterMode: "release",
				program: fsPath(flutterHelloWorldMainFile),
				toolArgs: ["--profile-startup"],
			});
			assert.ok(profileStartupConfig.toolArgs!.includes("--release"));

			await setConfigForTest("dart", "debugExtensionBackendProtocol", "ws");
			const webProtocolArgs = [
				"--web-server-debug-protocol=sse",
				"--web-server-debug-backend-protocol=sse",
				"--web-server-debug-injected-client-protocol",
				"sse",
			];
			const webProtocolConfig = await getResolvedDebugConfiguration({
				deviceId: "web-server",
				program: fsPath(flutterHelloWorldMainFile),
				toolArgs: webProtocolArgs,
			});
			assert.deepStrictEqual(webProtocolConfig.toolArgs!.slice(0, webProtocolArgs.length), webProtocolArgs);
			assert.equal(webProtocolConfig.toolArgs!.includes("--web-server-debug-protocol"), false);
			assert.equal(webProtocolConfig.toolArgs!.includes("--web-server-debug-backend-protocol"), false);
			assert.equal(webProtocolConfig.toolArgs!.filter((a) => a === "--web-server-debug-injected-client-protocol").length, 1);
			assert.equal(webProtocolConfig.toolArgs!.includes("ws"), false);

			await setConfigForTest("dart", "flutterWebRenderer", "html");
			for (const toolArgs of [["--web-renderer", "canvaskit"], ["--web-renderer=canvaskit"]]) {
				const rendererConfig = await getResolvedDebugConfiguration({
					deviceId: "web-server",
					program: fsPath(flutterHelloWorldMainFile),
					toolArgs,
				});

				assert.deepStrictEqual(rendererConfig.toolArgs!.slice(0, toolArgs.length), toolArgs);
				assert.equal(rendererConfig.toolArgs!.includes("html"), false);
				assert.equal(rendererConfig.toolArgs!.filter((a) => a === "--web-renderer").length, toolArgs.includes("--web-renderer") ? 1 : 0);
			}

			const analyticsConfig = await getResolvedDebugConfiguration({
				deviceId: flutterTestDeviceId,
				program: fsPath(flutterHelloWorldMainFile),
				toolArgs: ["--suppress-analytics"],
			});
			assert.equal(analyticsConfig.toolArgs!.filter((a) => a === "--suppress-analytics").length, 1);
		});

		it("does not append --devtools-server-address when --devtools-server-address or --no-devtools is in toolArgs", async () => {
			const originalDevToolsUrl = privateApi.devTools.devtoolsUrl;
			defer("Restore devtoolsUrl", () => { privateApi.devTools.devtoolsUrl = originalDevToolsUrl; });
			privateApi.devTools.devtoolsUrl = Promise.resolve("http://127.0.0.1:9100/");

			const defaultConfig = await getResolvedDebugConfiguration({
				deviceId: flutterTestDeviceId,
				program: fsPath(flutterHelloWorldMainFile),
			});
			ensureArrayContainsArray(defaultConfig.toolArgs!, ["--devtools-server-address", "http://127.0.0.1:9100/"]);

			for (const toolArgs of [
				["--devtools-server-address", "http://127.0.0.1:9999/"],
				["--devtools-server-address=http://127.0.0.1:9999/"],
				["--no-devtools"],
			]) {
				const resolvedConfig = await getResolvedDebugConfiguration({
					deviceId: flutterTestDeviceId,
					program: fsPath(flutterHelloWorldMainFile),
					toolArgs,
				});

				assert.deepStrictEqual(resolvedConfig.toolArgs!.slice(0, toolArgs.length), toolArgs);
				assert.equal(resolvedConfig.toolArgs!.includes("http://127.0.0.1:9100/"), false);
				assert.equal(
					resolvedConfig.toolArgs!.filter((a) => a === "--devtools-server-address").length,
					toolArgs.includes("--devtools-server-address") ? 1 : 0,
				);
			}
		});

		it("does not append -v when verbose flags are in toolArgs, without matching --verbose-system-logs", async () => {
			for (const toolArgs of [["-v"], ["-vv"], ["--verbose"]]) {
				const resolvedConfig = await getResolvedDebugConfiguration({
					deviceId: flutterTestDeviceId,
					program: fsPath(flutterHelloWorldMainFile),
					toolArgs,
				});

				assert.deepStrictEqual(resolvedConfig.toolArgs!.slice(0, toolArgs.length), toolArgs);
				assert.equal(resolvedConfig.toolArgs!.filter((a) => a === "-v").length, toolArgs.includes("-v") ? 1 : 0);
			}

			const systemLogsConfig = await getResolvedDebugConfiguration({
				deviceId: flutterTestDeviceId,
				program: fsPath(flutterHelloWorldMainFile),
				toolArgs: ["--verbose-system-logs"],
			});
			assert.ok(systemLogsConfig.toolArgs!.includes("-v"));
		});

		it("does not treat pass-through option values as Dart/Flutter CLI flags", async () => {
			for (const toolArgs of [["--dart-entrypoint-args", "-debug"], ["-a", "-debug"]]) {
				const resolvedConfig = await getResolvedDebugConfiguration({
					deviceId: flutterTestDeviceId,
					program: fsPath(flutterHelloWorldMainFile),
					toolArgs,
				});

				ensureArrayContainsArray(resolvedConfig.toolArgs!, toolArgs);
				ensureArrayContainsArray(resolvedConfig.toolArgs!, ["-d", flutterTestDeviceId]);
			}

			const browserFlagConfig = await getResolvedDebugConfiguration({
				deviceId: "web-server",
				program: fsPath(flutterHelloWorldMainFile),
				toolArgs: ["--web-browser-flag", "--verbose"],
			});
			ensureArrayContainsArray(browserFlagConfig.toolArgs!, ["--web-browser-flag", "--verbose"]);
			ensureArrayContainsArray(browserFlagConfig.toolArgs!, ["-d", "web-server"]);
			assert.ok(browserFlagConfig.toolArgs!.includes("-v"));
		});

		it("preserves all flutterRunAdditionalArgs when toolArgs shares its first flag", async () => {
			await setConfigForTest("dart", "flutterRunAdditionalArgs", ["--dart-define", "B=2", "--flavor", "dev"]);
			const resolvedConfig = await getResolvedDebugConfiguration({
				deviceId: flutterTestDeviceId,
				program: fsPath(flutterHelloWorldMainFile),
				toolArgs: ["--dart-define", "A=1"],
			});

			ensureArrayContainsArray(resolvedConfig.toolArgs!, ["--dart-define", "A=1", "--dart-define", "B=2", "--flavor", "dev"]);
		});

		it("preserves all flutterRunAdditionalArgs when flutterAdditionalArgs shares its first flag", async () => {
			await setConfigForTest("dart", "flutterAdditionalArgs", ["--no-version-check"]);
			await setConfigForTest("dart", "flutterRunAdditionalArgs", ["--no-version-check", "--dart-define=MY_FLAG=hello"]);
			const resolvedConfig = await getResolvedDebugConfiguration({
				deviceId: flutterTestDeviceId,
				program: fsPath(flutterHelloWorldMainFile),
			});

			ensureArrayContainsArray(resolvedConfig.toolArgs!, ["--no-version-check", "--no-version-check", "--dart-define=MY_FLAG=hello"]);
		});

		it("preserves all flutterAdditionalArgs when toolArgs shares its first flag", async () => {
			await setConfigForTest("dart", "flutterAdditionalArgs", ["--dart-define", "B=2", "--no-version-check"]);
			const resolvedConfig = await getResolvedDebugConfiguration({
				deviceId: flutterTestDeviceId,
				program: fsPath(flutterHelloWorldMainFile),
				toolArgs: ["--dart-define", "A=1"],
			});

			ensureArrayContainsArray(resolvedConfig.toolArgs!, ["--dart-define", "A=1", "--dart-define", "B=2", "--no-version-check"]);
		});

		it("when attaching with flutterAttachAdditionalArgs", async () => {
			await setConfigForTest("dart", "flutterAttachAdditionalArgs", ["--fake-attach-arg"]);
			const resolvedConfig = await getAttachConfiguration({
				deviceId: flutterTestDeviceId,
				program: fsPath(flutterHelloWorldMainFile),
			});

			assert.ok(resolvedConfig);
			ensureArrayContainsArray(resolvedConfig.toolArgs!, ["--fake-attach-arg"]);
		});

		it("preserves all flutterAttachAdditionalArgs when toolArgs or flutterAdditionalArgs shares its first flag", async () => {
			await setConfigForTest("dart", "flutterAttachAdditionalArgs", ["--dart-define", "B=2", "--fake-attach-arg"]);
			const withToolArgsConfig = await getAttachConfiguration({
				deviceId: flutterTestDeviceId,
				program: fsPath(flutterHelloWorldMainFile),
				toolArgs: ["--dart-define", "A=1"],
			});

			assert.ok(withToolArgsConfig);
			ensureArrayContainsArray(withToolArgsConfig.toolArgs!, ["--dart-define", "A=1", "--dart-define", "B=2", "--fake-attach-arg"]);

			await setConfigForTest("dart", "flutterAdditionalArgs", ["--no-version-check"]);
			await setConfigForTest("dart", "flutterAttachAdditionalArgs", ["--no-version-check", "--dart-define=MY_FLAG=hello"]);
			const withFlutterArgsConfig = await getAttachConfiguration({
				deviceId: flutterTestDeviceId,
				program: fsPath(flutterHelloWorldMainFile),
			});

			assert.ok(withFlutterArgsConfig);
			ensureArrayContainsArray(withFlutterArgsConfig.toolArgs!, ["--no-version-check", "--no-version-check", "--dart-define=MY_FLAG=hello"]);
		});

		it("when attaching uses currentDevice if available without requiring a device", async () => {
			const dm = privateApi.deviceManager;
			assert.ok(dm);
			const originalDevice = dm.currentDevice;
			defer("Restore currentDevice", () => { dm.currentDevice = originalDevice; });

			// Suppress background status bar / deviceAdded updates during spy assertions.
			sb.stub(dm, "updateStatusBar").resolves();
			sb.stub(dm, "getSupportedPlatformsForWorkspace").resolves(["android"]);
			const tryGetSupportedPlatformTypes = sb.stub(dm, "tryGetSupportedPlatformTypes").resolves(["android"]);
			const showDevicePicker = sb.stub(dm, "showDevicePicker").resolves(undefined);
			const showInformationMessage = sb.stub(vs.window, "showInformationMessage").resolves(undefined);

			// With a current device, attach passes its deviceId and appends its label without validating/prompting.
			dm.currentDevice = emulatedAndroidMobile;
			const withDeviceConfig = await getAttachConfiguration({
				name: "Flutter Attach",
				program: fsPath(flutterHelloWorldMainFile),
			});
			assert.ok(withDeviceConfig);
			assert.equal(withDeviceConfig.debuggerType, DebuggerType.Flutter);
			assert.equal(withDeviceConfig.name, `Flutter Attach (${emulatedAndroidMobile.name})`);
			assert.equal(withDeviceConfig.deviceId, emulatedAndroidMobile.id);
			assert.ok(withDeviceConfig.toolArgs);
			ensureArrayContainsArray(withDeviceConfig.toolArgs, ["-d", emulatedAndroidMobile.id]);

			// Without a current device, attach still resolves cleanly without prompting or failing.
			dm.currentDevice = undefined;
			const withoutDeviceConfig = await getAttachConfiguration({
				name: "Flutter Attach",
				program: fsPath(flutterHelloWorldMainFile),
			});
			assert.ok(withoutDeviceConfig);
			assert.equal(withoutDeviceConfig.debuggerType, DebuggerType.Flutter);
			assert.equal(withoutDeviceConfig.name, "Flutter Attach");
			assert.equal(withoutDeviceConfig.deviceId, undefined);
			assert.ok(withoutDeviceConfig.toolArgs);
			assert.equal(withoutDeviceConfig.toolArgs.includes("-d"), false);

			assert.ok(tryGetSupportedPlatformTypes.notCalled);
			assert.ok(showDevicePicker.notCalled);
			assert.ok(showInformationMessage.notCalled);
		});

		it("when attaching with explicit debuggerType in a Flutter workspace", async () => {
			const dartAttachConfig = await getAttachConfiguration({
				debuggerType: "dart",
				vmServiceUri: "http://127.0.0.1:8181",
			});
			assert.ok(dartAttachConfig);
			assert.equal(dartAttachConfig.debuggerType, DebuggerType.Dart);
			assert.equal(dartAttachConfig.vmServiceUri, "http://127.0.0.1:8181");
			assert.equal(dartAttachConfig.flutterSdkPath, undefined);

			const flutterAttachConfig = await getAttachConfiguration({
				debuggerType: "flutter",
				program: fsPath(flutterTestMainFile),
			});
			assert.ok(flutterAttachConfig);
			assert.equal(flutterAttachConfig.debuggerType, DebuggerType.Flutter);
			assert.ok(flutterAttachConfig.flutterSdkPath);
		});

		it("when running dart.attach in a Flutter workspace uses Dart debugger and prompts for VM service URI", async () => {
			const dm = privateApi.deviceManager;
			assert.ok(dm);
			const originalDevice = dm.currentDevice;
			defer("Restore currentDevice", () => { dm.currentDevice = originalDevice; });
			dm.currentDevice = emulatedAndroidMobile;

			const startDebugging = sb.stub(vs.debug, "startDebugging").resolves(true);
			const executeCommand = sb.stub(vs.commands, "executeCommand").callThrough();
			const promptForVmService = executeCommand.withArgs("dart.promptForVmService").resolves("8181");

			await vs.commands.executeCommand("dart.attach");

			assert.ok(startDebugging.calledOnce);
			const [folder, rawDebugConfig] = startDebugging.firstCall.args;
			assert.equal(folder, undefined);
			assert.ok(rawDebugConfig && typeof rawDebugConfig !== "string");

			const resolvedConfig = await privateApi.debugProvider.resolveDebugConfigurationWithSubstitutedVariables?.(
				folder,
				Object.assign({}, rawDebugConfig),
			);

			assert.ok(resolvedConfig);
			assert.ok(promptForVmService.calledOnce);
			assert.equal(resolvedConfig.debuggerType, DebuggerType.Dart);
			assert.equal(resolvedConfig.vmServiceUri, "http://127.0.0.1:8181");
			assert.equal(resolvedConfig.name, "Dart: Attach to Process");
			assert.equal(resolvedConfig.deviceId, undefined);
			assert.ok(Array.isArray(resolvedConfig.toolArgs));
			assert.equal(resolvedConfig.toolArgs.includes("-d"), false);
		});

		it("resolves flutter.attach and flutter.attachProcess to Flutter debugger and Flutter project cwd when active editor is in a Dart package", async () => {
			const root = fsPath(vs.Uri.file(getRandomTempFolder()));

			const dartPackage = path.join(root, "dart_pkg");
			const dartMainFile = path.join(dartPackage, "lib", "main.dart");
			fs.mkdirSync(path.dirname(dartMainFile), { recursive: true });
			fs.writeFileSync(path.join(dartPackage, "pubspec.yaml"), "name: dart_pkg\n");
			fs.writeFileSync(dartMainFile, "void main() {}\n");

			const flutterProject = path.join(root, "flutter_app");
			const flutterMainFile = path.join(flutterProject, "lib", "main.dart");
			fs.mkdirSync(path.dirname(flutterMainFile), { recursive: true });
			fs.writeFileSync(path.join(flutterProject, "pubspec.yaml"), "name: flutter_app\ndependencies:\n  flutter:\n    sdk: flutter\n");
			fs.writeFileSync(flutterMainFile, "void main() {}\n");

			const workspaceFolders = [dartPackage, flutterProject].map((p, index) => ({ index, name: path.basename(p), uri: vs.Uri.file(p) }));
			sb.stub(vs.workspace, "workspaceFolders").value(workspaceFolders);
			sb.stub(vs.workspace, "getWorkspaceFolder").callsFake((uri: vs.Uri) => {
				const targetPath = fsPath(uri);
				return workspaceFolders.find((wf) => isWithinPathOrEqual(targetPath, fsPath(wf.uri)));
			});
			const activeEditor = { document: { uri: vs.Uri.file(dartMainFile) } } as unknown as vs.TextEditor;
			sb.stub(vs.window, "activeTextEditor").value(activeEditor);
			sb.stub(vs.window, "visibleTextEditors").value([activeEditor]);
			privateApi.clearCaches();

			const executeCommand = sb.stub(vs.commands, "executeCommand").callThrough();
			const promptForVmService = executeCommand.withArgs("dart.promptForVmService").resolves("http://127.0.0.1:8123");

			const resolvedConfigs: Array<vs.DebugConfiguration & { debuggerType?: DebuggerType; flutterSdkPath?: string; vmServiceUri?: string }> = [];
			const startDebugging = sb.stub(vs.debug, "startDebugging").callsFake(async (folder, nameOrConfig) => {
				if (typeof nameOrConfig === "string")
					return false;
				const preResolved = await privateApi.debugProvider.resolveDebugConfiguration!(folder, { ...nameOrConfig });
				if (!preResolved)
					return false;
				if (preResolved.vmServiceUri === "${command:dart.promptForVmService}")
					preResolved.vmServiceUri = await vs.commands.executeCommand<string>("dart.promptForVmService");
				const resolved = await privateApi.debugProvider.resolveDebugConfigurationWithSubstitutedVariables!(folder, preResolved);
				if (resolved)
					resolvedConfigs.push(resolved);
				return !!resolved;
			});

			// flutter.attach should resolve to Flutter debugger + Flutter cwd without calling dart.promptForVmService.
			await vs.commands.executeCommand("flutter.attach");
			assert.ok(startDebugging.calledOnce);
			assert.ok(promptForVmService.notCalled);
			assert.equal(resolvedConfigs.length, 1);
			assert.equal(resolvedConfigs[0].debuggerType, DebuggerType.Flutter);
			assert.equal(resolvedConfigs[0].cwd, flutterProject);
			assert.ok(resolvedConfigs[0].flutterSdkPath);

			// flutter.attachProcess should substitute the VM service URI and resolve to Flutter debugger + Flutter cwd.
			startDebugging.resetHistory();
			promptForVmService.resetHistory();
			resolvedConfigs.length = 0;

			await vs.commands.executeCommand("flutter.attachProcess");
			assert.ok(startDebugging.calledOnce);
			assert.ok(promptForVmService.calledOnce);
			assert.equal(resolvedConfigs.length, 1);
			assert.equal(resolvedConfigs[0].debuggerType, DebuggerType.Flutter);
			assert.equal(resolvedConfigs[0].cwd, flutterProject);
			assert.equal(resolvedConfigs[0].vmServiceUri, "http://127.0.0.1:8123");
			assert.ok(resolvedConfigs[0].flutterSdkPath);
		});

		it("converts a discovered WebSocket VM Service URI to HTTP base form for flutter.attachProcess", async () => {
			await openFile(flutterHelloWorldMainFile);

			sb.stub(privateApi.dartCapabilities, "supportsDtdIncludeOtherDtds").get(() => true);
			sb.stub(privateApi.debugCommands, "toolingDaemon").value({
				getVmServices: sb.stub().resolves([
					{
						name: "Flutter Desktop App",
						uri: "ws://127.0.0.1:41001/def=/ws",
						workingDirectory: flutterHelloWorldFolder.toString(),
					},
				] as VmServiceInfo[]),
			});

			const quickPick = new FakeQuickPick<vs.QuickPickItem & { vmServiceUri?: string }>();
			sb.stub(vs.window, "createQuickPick").returns(quickPick);

			const resolvedConfigs: Array<vs.DebugConfiguration & { debuggerType?: DebuggerType; vmServiceUri?: string }> = [];
			sb.stub(vs.debug, "startDebugging").callsFake(async (folder, nameOrConfig) => {
				if (typeof nameOrConfig === "string")
					return false;
				const preResolved = await privateApi.debugProvider.resolveDebugConfiguration?.(folder, { ...nameOrConfig });
				if (!preResolved)
					return false;
				if (preResolved.vmServiceUri === "${command:dart.promptForVmService}")
					preResolved.vmServiceUri = await vs.commands.executeCommand<string>("dart.promptForVmService");
				const resolved = await privateApi.debugProvider.resolveDebugConfigurationWithSubstitutedVariables?.(folder, preResolved);
				if (resolved)
					resolvedConfigs.push(resolved);
				return !!resolved;
			});

			const attachPromise = vs.commands.executeCommand("flutter.attachProcess");
			await waitForResult(() => quickPick.shown && !quickPick.busy, "QuickPick did not finish loading");

			const targetItem = quickPick.items.find((item) => item.label === "Flutter Desktop App");
			assert.ok(targetItem);
			quickPick.selectedItems = [targetItem];
			quickPick.fireAccept();

			await attachPromise;

			assert.equal(resolvedConfigs.length, 1);
			assert.equal(resolvedConfigs[0].debuggerType, DebuggerType.Flutter);
			assert.equal(resolvedConfigs[0].cwd, fsPath(flutterHelloWorldFolder));
			assert.equal(resolvedConfigs[0].vmServiceUri, "http://127.0.0.1:41001/def=/");

			// Also verify trailing slashes, root /ws, wss://, auth codes containing /ws, and http:// URIs.
			for (const [input, expected] of [
				["ws://127.0.0.1:41001/def=/ws/", "http://127.0.0.1:41001/def=/"],
				["ws://127.0.0.1:41001/ws", "http://127.0.0.1:41001/"],
				["wss://127.0.0.1:41001/ws/def=/ws", "https://127.0.0.1:41001/ws/def=/"],
				["http://127.0.0.1:41001/def=/", "http://127.0.0.1:41001/def=/"],
			]) {
				const config = await getAttachConfiguration({ debuggerType: "flutter", vmServiceUri: input });
				assert.ok(config);
				assert.equal(config.vmServiceUri, expected);
			}
		});

		it("when emulatorId matches an already-running emulator device", async () => {
			const dm = privateApi.deviceManager!;
			sb.stub(dm, "findBestEmulatorDevice").withArgs(androidEmulator.id).returns(emulatedAndroidMobile);
			const findBestEmulator = sb.stub(dm, "findBestEmulator");
			sb.stub(dm, "tryGetSupportedPlatformTypes").resolves(["android"]);
			sb.stub(dm, "isSupported").returns(true);

			const resolvedConfig = await getResolvedDebugConfiguration({
				emulatorId: androidEmulator.id,
				program: fsPath(flutterHelloWorldMainFile),
			});

			assert.ok(resolvedConfig);
			assert.equal(resolvedConfig.deviceId, emulatedAndroidMobile.id);
			assert.ok(findBestEmulator.notCalled);
		});

		it("when emulatorId launches an emulator and resolves its device", async () => {
			const dm = privateApi.deviceManager!;
			sb.stub(dm, "findBestEmulatorDevice").withArgs(androidEmulator.id).returns(undefined);
			sb.stub(dm, "findBestEmulator").withArgs(androidEmulator.id).resolves(androidEmulator);
			const launchEmulator = sb.stub(dm, "launchEmulator").resolves(true);
			sb.stub(dm, "getDeviceByEmulatorId").withArgs(androidEmulator.id).returns(emulatedAndroidMobile);
			sb.stub(dm, "tryGetSupportedPlatformTypes").resolves(["android"]);
			sb.stub(dm, "isSupported").returns(true);

			const resolvedConfig = await getResolvedDebugConfiguration({
				emulatorId: androidEmulator.id,
				program: fsPath(flutterHelloWorldMainFile),
			});

			assert.ok(resolvedConfig);
			assert.ok(launchEmulator.calledOnceWithExactly(androidEmulator, false));
			assert.equal(resolvedConfig.deviceId, emulatedAndroidMobile.id);
		});

		it("when emulatorId is not found", async () => {
			const dm = privateApi.deviceManager!;
			sb.stub(dm, "findBestEmulatorDevice").withArgs("missing_emu").returns(undefined);
			sb.stub(dm, "findBestEmulator").withArgs("missing_emu").resolves(undefined);
			const showInformationMessage = sb.stub(vs.window, "showInformationMessage").resolves(undefined);

			const resolvedConfig = await getResolvedDebugConfiguration({
				emulatorId: "missing_emu",
				program: fsPath(flutterHelloWorldMainFile),
			});

			assert.equal(resolvedConfig, undefined);
			assert.ok(showInformationMessage.calledOnceWithExactly(`Emulator "missing_emu" was not found`));
		});

		it("when deviceId is not found", async () => {
			const dm = privateApi.deviceManager!;
			sb.stub(dm, "waitForBestDevice").withArgs("missing_device", sinon.match.any).resolves(undefined);
			const showInformationMessage = sb.stub(vs.window, "showInformationMessage").resolves(undefined);

			const resolvedConfig = await getResolvedDebugConfiguration({
				deviceId: "missing_device",
				program: fsPath(flutterHelloWorldMainFile),
			});

			assert.equal(resolvedConfig, undefined);
			assert.ok(showInformationMessage.calledOnceWithExactly(`Device "missing_device" was not found`));
		});

		it("ignores deviceId and emulatorId for non-Flutter launches in a Flutter workspace", async () => {
			const dm = privateApi.deviceManager!;
			const waitForBestDevice = sb.stub(dm, "waitForBestDevice");
			const findBestEmulatorDevice = sb.stub(dm, "findBestEmulatorDevice");
			const findBestEmulator = sb.stub(dm, "findBestEmulator");
			const launchEmulator = sb.stub(dm, "launchEmulator");
			const showInformationMessage = sb.stub(vs.window, "showInformationMessage").resolves(undefined);

			const binFolder = path.join(fsPath(flutterHelloWorldFolder), "bin");
			if (!fs.existsSync(binFolder))
				defer("delete temp bin folder", () => tryDelete(binFolder));
			const tempToolFile = path.join(binFolder, "temp_tool.dart");
			createTempTestFile(tempToolFile, "void main() {}\n");

			const deviceConfig = await getResolvedDebugConfiguration({
				deviceId: "missing_device",
				program: tempToolFile,
			});
			assert.ok(deviceConfig);
			assert.equal(deviceConfig.debuggerType, DebuggerType.Dart);

			const emulatorConfig = await getResolvedDebugConfiguration({
				emulatorId: "missing_emu",
				program: tempToolFile,
			});
			assert.ok(emulatorConfig);
			assert.equal(emulatorConfig.debuggerType, DebuggerType.Dart);

			assert.ok(waitForBestDevice.notCalled);
			assert.ok(findBestEmulatorDevice.notCalled);
			assert.ok(findBestEmulator.notCalled);
			assert.ok(launchEmulator.notCalled);
			assert.ok(showInformationMessage.notCalled);
		});

		it("when device is unsupported for project and device picker returns an unsupported device or undefined", async () => {
			const dm = privateApi.deviceManager!;
			sb.stub(dm, "waitForBestDevice").resolves(emulatediOSMobile);
			sb.stub(dm, "tryGetSupportedPlatformTypes").resolves(["android"]);
			sb.stub(dm, "isSupported").returns(false);
			const showDevicePicker = sb.stub(dm, "showDevicePicker");
			const showInformationMessage = sb.stub(vs.window, "showInformationMessage").resolves(undefined);

			// User selects a device from the picker that is still unsupported.
			showDevicePicker.resolves(emulatediOSMobile);
			const invalidDeviceConfig = await getResolvedDebugConfiguration({
				deviceId: emulatediOSMobile.id,
				program: fsPath(flutterHelloWorldMainFile),
			});
			assert.equal(invalidDeviceConfig, undefined);
			assert.ok(showDevicePicker.calledOnce);
			assert.ok(showInformationMessage.calledOnceWithExactly("Cannot launch without a valid device for this project"));

			// User cancels the device picker (no active device).
			showDevicePicker.resetHistory();
			showInformationMessage.resetHistory();
			showDevicePicker.resolves(undefined);
			const noActiveDeviceConfig = await getResolvedDebugConfiguration({
				deviceId: emulatediOSMobile.id,
				program: fsPath(flutterHelloWorldMainFile),
			});
			assert.equal(noActiveDeviceConfig, undefined);
			assert.ok(showDevicePicker.calledOnce);
			assert.ok(showInformationMessage.calledOnceWithExactly("Cannot launch without an active device"));
		});

		it("queries supported platforms and passes projectRoot using resolved project root when cwd is non-Flutter", async () => {
			const dm = privateApi.deviceManager!;
			const originalDevice = dm.currentDevice;
			defer("Restore currentDevice", () => { dm.currentDevice = originalDevice; });
			sb.stub(dm, "updateStatusBar").resolves();
			sb.stub(privateApi.flutterDaemon!.capabilities, "providesPlatformTypes").get(() => true);

			// 1. Monorepo root cwd (no pubspec.yaml) with relative nested Flutter program.
			const monorepoRoot = fsPath(vs.Uri.file(getRandomTempFolder()));
			const nestedAppRoot = path.join(monorepoRoot, "app");
			const nestedMainFile = path.join(nestedAppRoot, "lib", "main.dart");
			fs.mkdirSync(path.dirname(nestedMainFile), { recursive: true });
			fs.writeFileSync(path.join(nestedAppRoot, "pubspec.yaml"), "name: nested_app\ndependencies:\n  flutter:\n    sdk: flutter\n");
			fs.writeFileSync(nestedMainFile, "void main() {}\n");

			const tryGetSupportedPlatformTypes = sb.stub(dm, "tryGetSupportedPlatformTypes");
			tryGetSupportedPlatformTypes.withArgs(nestedAppRoot).resolves(["android"]);
			tryGetSupportedPlatformTypes.withArgs(monorepoRoot).resolves([]);
			const showDevicePicker = sb.stub(dm, "showDevicePicker").resolves(undefined);
			const showInformationMessage = sb.stub(vs.window, "showInformationMessage").resolves(undefined);

			dm.currentDevice = emulatedAndroidMobile;
			const monorepoConfig = await getResolvedDebugConfiguration({
				cwd: monorepoRoot,
				program: path.join("app", "lib", "main.dart"),
			});
			assert.ok(monorepoConfig);
			assert.equal(monorepoConfig.debuggerType, DebuggerType.Flutter);
			assert.equal(monorepoConfig.cwd, monorepoRoot);
			assert.equal(monorepoConfig.projectRootPath, nestedAppRoot);
			assert.equal(monorepoConfig.deviceId, emulatedAndroidMobile.id);
			assert.equal(tryGetSupportedPlatformTypes.withArgs(nestedAppRoot).callCount, 2);
			assert.equal(tryGetSupportedPlatformTypes.withArgs(monorepoRoot).callCount, 0);
			assert.ok(showDevicePicker.notCalled);
			assert.ok(showInformationMessage.notCalled);

			// 2. Non-Flutter Dart cwd with external Flutter program passes projectRoot to showDevicePicker and refreshes against projectRoot.
			const flutterRoot = fsPath(flutterHelloWorldFolder);
			const dartCwd = fsPath(helloWorldFolder);
			tryGetSupportedPlatformTypes.resetHistory();
			tryGetSupportedPlatformTypes.withArgs(dartCwd).resolves([]);
			tryGetSupportedPlatformTypes.withArgs(flutterRoot)
				.onFirstCall().resolves(["android"])
				.onSecondCall().resolves(["android", "ios"]);
			showDevicePicker.resetHistory();
			showDevicePicker.resolves(emulatediOSMobile);
			showInformationMessage.resetHistory();

			dm.currentDevice = emulatediOSMobile;
			const externalConfig = await getResolvedDebugConfiguration({
				cwd: dartCwd,
				program: fsPath(flutterHelloWorldMainFile),
			});
			assert.ok(externalConfig);
			assert.equal(externalConfig.debuggerType, DebuggerType.Flutter);
			assert.equal(externalConfig.cwd, dartCwd);
			assert.equal(externalConfig.projectRootPath, flutterRoot);
			assert.equal(externalConfig.deviceId, emulatediOSMobile.id);
			assert.equal(tryGetSupportedPlatformTypes.withArgs(flutterRoot).callCount, 2);
			assert.equal(tryGetSupportedPlatformTypes.withArgs(dartCwd).callCount, 0);
			assert.ok(showDevicePicker.calledOnceWithExactly(["android"], flutterRoot));
			assert.ok(showInformationMessage.notCalled);

			// 3. Explicit debuggerType preserves resolved projectRoot for platform queries and showDevicePicker.
			tryGetSupportedPlatformTypes.reset();
			tryGetSupportedPlatformTypes.withArgs(flutterRoot).resolves(["android"]);
			tryGetSupportedPlatformTypes.withArgs(dartCwd).resolves([]);
			showDevicePicker.resetHistory();
			showDevicePicker.resolves(emulatedAndroidMobile);
			showInformationMessage.resetHistory();

			dm.currentDevice = emulatediOSMobile;
			const explicitTypeConfig = await getResolvedDebugConfiguration({
				cwd: dartCwd,
				debuggerType: "flutter",
				program: fsPath(flutterHelloWorldMainFile),
			});
			assert.ok(explicitTypeConfig);
			assert.equal(explicitTypeConfig.debuggerType, DebuggerType.Flutter);
			assert.equal(explicitTypeConfig.cwd, dartCwd);
			assert.equal(explicitTypeConfig.projectRootPath, flutterRoot);
			assert.equal(explicitTypeConfig.deviceId, emulatedAndroidMobile.id);
			assert.equal(tryGetSupportedPlatformTypes.withArgs(flutterRoot).callCount, 2);
			assert.equal(tryGetSupportedPlatformTypes.withArgs(dartCwd).callCount, 0);
			assert.ok(showDevicePicker.calledOnceWithExactly(["android"], flutterRoot));
			assert.ok(showInformationMessage.notCalled);
		});

		it("warns when console is set to terminal in a Flutter project", async () => {
			const showWarningMessage = sb.stub(vs.window, "showWarningMessage").resolves(undefined);

			const resolvedConfig = await getResolvedDebugConfiguration({
				console: "terminal",
				deviceId: flutterTestDeviceId,
				program: fsPath(flutterHelloWorldMainFile),
			});

			assert.ok(resolvedConfig);
			assert.ok(showWarningMessage.calledOnceWithExactly(`Flutter projects do not support "terminal" or "externalTerminal" for the "console" setting of a launch configuration. This setting will be ignored.`));
		});

		it("reruns following active status bar device without duplicating name suffix, toolArgs, or session IDs", async () => {
			const dm = privateApi.deviceManager!;
			const originalDevice = dm.currentDevice;
			defer("Restore currentDevice", () => { dm.currentDevice = originalDevice; });

			sb.stub(dm, "updateStatusBar").resolves();
			sb.stub(privateApi.flutterDaemon!.capabilities, "providesPlatformTypes").get(() => true);
			sb.stub(dm, "tryGetSupportedPlatformTypes").resolves(["android", "ios", "web"]);

			const workspaceFolder = vs.workspace.workspaceFolders?.[0];
			assert.ok(workspaceFolder);
			dm.currentDevice = emulatedAndroidMobile;

			const initialResolved = await resolveWithProvider(workspaceFolder, {
				name: "Flutter",
				program: fsPath(flutterHelloWorldMainFile),
				request: "launch",
				toolArgs: ["--user-flag"],
				type: "dart",
			});
			assert.ok(initialResolved);
			assert.equal(initialResolved.name, `Flutter (${emulatedAndroidMobile.name})`);
			assert.equal(initialResolved.deviceId, emulatedAndroidMobile.id);

			dm.currentDevice = emulatediOSMobile;
			const rerunConfigs: ResolvedDartDebugConfig[] = [];
			stubStartDebuggingWithResolution(rerunConfigs);
			await vs.commands.executeCommand("dart.rerunLastDebugSession");
			await vs.commands.executeCommand("dart.rerunLastDebugSession");

			assert.equal(rerunConfigs.length, 2);
			const sessionIds = new Set([
				initialResolved.dartCodeDebugSessionID,
				rerunConfigs[0].dartCodeDebugSessionID,
				rerunConfigs[1].dartCodeDebugSessionID,
			]);
			assert.equal(sessionIds.size, 3);
			for (const rerunConfig of rerunConfigs) {
				assert.equal(rerunConfig.name, `Flutter (${emulatediOSMobile.name})`);
				assert.equal(rerunConfig.deviceId, emulatediOSMobile.id);
				assert.equal(rerunConfig.toolArgs?.filter((a) => a === "--user-flag").length, 1);
				assert.equal(rerunConfig.toolArgs?.filter((a) => a === "-d").length, 1);
				assert.equal(rerunConfig.toolArgs?.filter((a) => a === emulatediOSMobile.id).length, 1);
				assert.equal(rerunConfig.toolArgs?.includes(emulatedAndroidMobile.id), false);
				assert.ok((rerunConfig.toolArgs?.filter((a) => a === "--suppress-analytics").length ?? 0) <= 1);
				assert.ok((rerunConfig.toolArgs?.filter((a) => a === "-v").length ?? 0) <= 1);
				assert.ok((rerunConfig.toolArgs?.filter((a) => a === "--devtools-server-address").length ?? 0) <= 1);
			}
		});

		it("reruns with explicit deviceId preserved and without duplicating name suffix, toolArgs, or session IDs", async () => {
			const dm = privateApi.deviceManager!;
			const originalDevice = dm.currentDevice;
			defer("Restore currentDevice", () => { dm.currentDevice = originalDevice; });

			sb.stub(dm, "updateStatusBar").resolves();
			sb.stub(privateApi.flutterDaemon!.capabilities, "providesPlatformTypes").get(() => true);
			sb.stub(dm, "tryGetSupportedPlatformTypes").resolves(["android", "ios", "web"]);

			const workspaceFolder = vs.workspace.workspaceFolders?.[0];
			assert.ok(workspaceFolder);
			dm.currentDevice = emulatedAndroidMobile;

			const initialResolved = await resolveWithProvider(workspaceFolder, {
				deviceId: "web-server",
				name: "Web App",
				program: fsPath(flutterHelloWorldMainFile),
				request: "launch",
				type: "dart",
			});
			assert.ok(initialResolved);
			assert.equal(initialResolved.deviceId, "web-server");
			assert.equal(initialResolved.name, "Web App (Web Server)");

			dm.currentDevice = emulatediOSMobile;
			const rerunConfigs: ResolvedDartDebugConfig[] = [];
			stubStartDebuggingWithResolution(rerunConfigs);
			await vs.commands.executeCommand("dart.rerunLastDebugSession");
			await vs.commands.executeCommand("dart.rerunLastDebugSession");

			assert.equal(rerunConfigs.length, 2);
			const sessionIds = new Set([
				initialResolved.dartCodeDebugSessionID,
				rerunConfigs[0].dartCodeDebugSessionID,
				rerunConfigs[1].dartCodeDebugSessionID,
			]);
			assert.equal(sessionIds.size, 3);
			for (const rerunConfig of rerunConfigs) {
				assert.equal(rerunConfig.deviceId, "web-server");
				assert.equal(rerunConfig.name, "Web App (Web Server)");
				assert.equal(rerunConfig.toolArgs?.filter((a) => a === "-d").length, 1);
				assert.equal(rerunConfig.toolArgs?.filter((a) => a === "web-server").length, 1);
				assert.equal(rerunConfig.toolArgs?.filter((a) => a === "--web-server-debug-protocol").length, 1);
			}
		});
	});
});

describe("flutter test debugger", () => {
	before("activate", () => activate(null));

	describe("resolves the correct debug config", () => {
		it("for a simple script", async () => {
			const resolvedConfig = await getResolvedDebugConfiguration({
				args: ["--foo"],
				program: fsPath(flutterTestMainFile),
			});

			assert.ok(resolvedConfig);
			assert.equal(resolvedConfig.program, fsPath(flutterTestMainFile));
			assert.equal(resolvedConfig.cwd, fsPath(flutterHelloWorldFolder));
			assert.deepStrictEqual(resolvedConfig.args, ["--foo"]);
		});

		it("when flutterTestAdditionalArgs is set", async () => {
			await setConfigForTest("dart", "flutterTestAdditionalArgs", ["--no-sound-null-safety"]);
			const resolvedConfig = await getResolvedDebugConfiguration({
				program: fsPath(flutterTestMainFile),
			});

			ensureArrayContainsArray(resolvedConfig.toolArgs!, ["--no-sound-null-safety"]);
		});

		it("preserves all flutterTestAdditionalArgs when toolArgs or flutterAdditionalArgs shares its first flag", async () => {
			await setConfigForTest("dart", "flutterTestAdditionalArgs", ["--dart-define", "B=2", "--no-sound-null-safety"]);
			const withToolArgsConfig = await getResolvedDebugConfiguration({
				program: fsPath(flutterTestMainFile),
				toolArgs: ["--dart-define", "A=1"],
			});

			ensureArrayContainsArray(withToolArgsConfig.toolArgs!, ["--dart-define", "A=1", "--dart-define", "B=2", "--no-sound-null-safety"]);

			await setConfigForTest("dart", "flutterAdditionalArgs", ["--no-version-check"]);
			await setConfigForTest("dart", "flutterTestAdditionalArgs", ["--no-version-check", "--dart-define=MY_FLAG=hello"]);
			const withFlutterArgsConfig = await getResolvedDebugConfiguration({
				program: fsPath(flutterTestMainFile),
			});

			ensureArrayContainsArray(withFlutterArgsConfig.toolArgs!, ["--no-version-check", "--no-version-check", "--dart-define=MY_FLAG=hello"]);
		});

		it("preserves all flutterAdditionalArgs when toolArgs shares its first flag", async () => {
			await setConfigForTest("dart", "flutterAdditionalArgs", ["--dart-define", "B=2", "--no-version-check"]);
			const resolvedConfig = await getResolvedDebugConfiguration({
				program: fsPath(flutterTestMainFile),
				toolArgs: ["--dart-define", "A=1"],
			});

			ensureArrayContainsArray(resolvedConfig.toolArgs!, ["--dart-define", "A=1", "--dart-define", "B=2", "--no-version-check"]);
		});

		it("when suppressTestTimeouts is set", async () => {
			await setConfigForTest("dart", "suppressTestTimeouts", "always");
			const resolvedConfig = await getResolvedDebugConfiguration({
				program: fsPath(flutterTestMainFile),
			});

			ensureArrayContainsArray(resolvedConfig.toolArgs!, ["--timeout"]);
		});

		it("does not append --timeout when suppressTestTimeouts is active and toolArgs specifies a timeout", async () => {
			await setConfigForTest("dart", "suppressTestTimeouts", "always");

			for (const toolArgs of [["--timeout", "100ms"], ["--timeout=100ms"], ["--ignore-timeouts"]]) {
				const resolvedConfig = await getResolvedDebugConfiguration({
					program: fsPath(flutterTestMainFile),
					toolArgs,
				});

				assert.deepStrictEqual(resolvedConfig.toolArgs!.slice(0, toolArgs.length), toolArgs);
				assert.equal(resolvedConfig.toolArgs!.includes("1d"), false);
				assert.equal(resolvedConfig.toolArgs!.filter((a) => a === "--timeout").length, toolArgs.includes("--timeout") ? 1 : 0);
			}
		});

		it("does not duplicate or override -d from toolArgs", async () => {
			for (const toolArgs of [["-d", "custom-device"], ["-dcustom-device"], ["--device-id", "custom-device"], ["--device-id=custom-device"]]) {
				const resolvedConfig = await getResolvedDebugConfiguration({
					deviceId: flutterTestDeviceId,
					program: fsPath(flutterTestMainFile),
					toolArgs,
				});

				assert.deepStrictEqual(resolvedConfig.toolArgs!.slice(0, toolArgs.length), toolArgs);
				assert.equal(resolvedConfig.toolArgs!.includes(flutterTestDeviceId), false);
				if (!toolArgs.includes("-d"))
					assert.equal(resolvedConfig.toolArgs!.includes("-d"), false);
			}
		});

		it("when running a test folder", async () => {
			// Running an entire Flutter test folder forces noDebug=true because multiple VM service sessions are not supported.
			const resolvedConfig = await getResolvedDebugConfiguration({
				program: path.join(fsPath(flutterHelloWorldFolder), "test"),
			});

			assert.ok(resolvedConfig);
			assert.equal(resolvedConfig.noDebug, true);
			assert.equal(resolvedConfig.debuggerType, DebuggerType.FlutterTest);
		});

		it("when runTestsOnDevice is set with and without a test filter", async () => {
			await waitForFlutterTestDevice();
			const showWarningMessage = sb.stub(vs.window, "showWarningMessage").resolves(undefined);

			// Non-integration test with a filter falls back to FlutterTest with a warning and preserves the query string.
			const filteredConfig = await getResolvedDebugConfiguration({
				deviceId: flutterTestDeviceId,
				program: `${fsPath(flutterTestMainFile)}?name=some`,
				runTestsOnDevice: true,
			});
			assert.ok(filteredConfig);
			assert.equal(filteredConfig.debuggerType, DebuggerType.FlutterTest);
			assert.equal(filteredConfig.program, `${fsPath(flutterTestMainFile)}?name=some`);
			assert.ok(showWarningMessage.calledOnceWithExactly("Running with 'flutter test' as 'runTestsOnDevice' is not supported for individual tests."));

			// Non-integration test without a filter uses Flutter debugger to run on device.
			showWarningMessage.resetHistory();
			const unfilteredConfig = await getResolvedDebugConfiguration({
				deviceId: flutterTestDeviceId,
				program: fsPath(flutterTestMainFile),
				runTestsOnDevice: true,
			});
			assert.ok(unfilteredConfig);
			assert.equal(unfilteredConfig.debuggerType, DebuggerType.Flutter);
			assert.ok(showWarningMessage.notCalled);

			// Integration tests always use FlutterTest debugger even when runTestsOnDevice is set,
			// and require selecting a valid device when none is active.
			const dm = privateApi.deviceManager!;
			const originalDevice = dm.currentDevice;
			defer("Restore currentDevice", () => { dm.currentDevice = originalDevice; });
			dm.currentDevice = undefined;
			sb.stub(dm, "tryGetSupportedPlatformTypes").resolves(["android"]);
			const showDevicePicker = sb.stub(dm, "showDevicePicker").resolves(emulatedAndroidMobile);

			const integrationConfig = await getResolvedDebugConfiguration({
				program: fsPath(flutterIntegrationTestFile),
				runTestsOnDevice: true,
			});
			assert.ok(integrationConfig);
			assert.equal(integrationConfig.debuggerType, DebuggerType.FlutterTest);
			assert.ok(showDevicePicker.calledOnce);
			assert.equal(integrationConfig.deviceId, emulatedAndroidMobile.id);
			ensureArrayContainsArray(integrationConfig.toolArgs!, ["-d", emulatedAndroidMobile.id]);
		});

		it("when runTestsOnDevice is set with CLI test filter flags", async () => {
			await waitForFlutterTestDevice();
			const showWarningMessage = sb.stub(vs.window, "showWarningMessage").resolves(undefined);

			for (const toolArgs of [["--name=some"], ["--plain-name=some"]]) {
				showWarningMessage.resetHistory();
				const filteredConfig = await getResolvedDebugConfiguration({
					deviceId: flutterTestDeviceId,
					program: fsPath(flutterTestMainFile),
					runTestsOnDevice: true,
					toolArgs,
				});
				assert.ok(filteredConfig);
				assert.equal(filteredConfig.debuggerType, DebuggerType.FlutterTest);
				assert.ok(showWarningMessage.calledOnceWithExactly("Running with 'flutter test' as 'runTestsOnDevice' is not supported for individual tests."));
			}

			const passthroughCases: Array<[string, { args?: string[]; toolArgs?: string[] }]> = [
				["-- passthrough", { args: ["--", "--name", "some"] }],
				["flutter run -t target shorthand", { toolArgs: ["-t", "test/widget_test.dart"] }],
			];
			for (const [label, extraConfig] of passthroughCases) {
				showWarningMessage.resetHistory();
				const passthroughConfig = await getResolvedDebugConfiguration({
					...extraConfig,
					deviceId: flutterTestDeviceId,
					program: fsPath(flutterTestMainFile),
					runTestsOnDevice: true,
				});
				assert.ok(passthroughConfig, label);
				assert.equal(passthroughConfig.debuggerType, DebuggerType.Flutter, label);
				assert.ok(showWarningMessage.notCalled, label);
			}
		});

		it("for test_driver tests with 0, >1, uninitialised, and valid instrumented apps", async () => {
			const showErrorMessage = sb.stub(vs.window, "showErrorMessage").resolves(undefined);

			// 0 running instrumented apps.
			const noAppConfig = await getResolvedDebugConfiguration({
				program: fsPath(flutterTestDriverTestFile),
			});
			assert.equal(noAppConfig, undefined);
			assert.ok(showErrorMessage.calledOnceWithExactly("Could not find a running Flutter app that was instrumented with enableFlutterDriverExtension. Run your instrumented app before running driver tests."));

			// 1 running instrumented app, but no vmServiceUri yet.
			showErrorMessage.resetHistory();
			const session1 = startFakeDebugSession({ id: "driver-1" });
			const dartSession1 = privateApi.debugSessions.find((s) => s.session === session1)!;
			dartSession1.loadedServiceExtensions.push(VmServiceExtension.Driver);

			const uninitialisedAppConfig = await getResolvedDebugConfiguration({
				program: fsPath(flutterTestDriverTestFile),
			});
			assert.equal(uninitialisedAppConfig, undefined);
			assert.ok(showErrorMessage.calledOnceWithExactly("The Flutter app instrumented with enableFlutterDriverExtension is not fully initialised yet."));

			// >1 running instrumented apps.
			showErrorMessage.resetHistory();
			const session2 = startFakeDebugSession({ id: "driver-2" });
			const dartSession2 = privateApi.debugSessions.find((s) => s.session === session2)!;
			dartSession2.loadedServiceExtensions.push(VmServiceExtension.Driver);

			const multipleAppsConfig = await getResolvedDebugConfiguration({
				program: fsPath(flutterTestDriverTestFile),
			});
			assert.equal(multipleAppsConfig, undefined);
			assert.ok(showErrorMessage.calledOnceWithExactly("More than one Flutter app instrumented with enableFlutterDriverExtension is running. Please run only one app before running driver tests."));

			// Remove second session and set vmServiceUri on the first session.
			privateApi.debugCommands.handleDebugSessionEnd(session2);
			dartSession1.vmServiceUri = "ws://127.0.0.1:8181/ws";
			const customRequest = sb.spy(session1, "customRequest");

			const validAppConfig = await getResolvedDebugConfiguration({
				program: fsPath(flutterTestDriverTestFile),
			});
			assert.ok(validAppConfig);
			assert.ok(customRequest.calledOnceWithExactly("hotRestart"));
			assert.equal(validAppConfig.env?.VM_SERVICE_URL, "ws://127.0.0.1:8181/ws");
		});

		it("does not require a Flutter device for non-Flutter integration_test runs or attach requests", async () => {
			const dm = privateApi.deviceManager!;
			const originalDevice = dm.currentDevice;
			defer("Restore currentDevice", () => { dm.currentDevice = originalDevice; });
			dm.currentDevice = undefined;
			const tryGetSupportedPlatformTypes = sb.stub(dm, "tryGetSupportedPlatformTypes").resolves([]);
			const showDevicePicker = sb.stub(dm, "showDevicePicker").resolves(undefined);
			const showInformationMessage = sb.stub(vs.window, "showInformationMessage").resolves(undefined);

			// Create the temp package inside flutterHelloWorldFolder rather than os.tmpdir() because
			// isInsideFolderNamed requires paths inside a workspace folder.
			const dartPackageFolder = path.join(fsPath(flutterHelloWorldFolder), "temp_dart_pkg");
			defer("delete temp package", () => tryDelete(dartPackageFolder));
			const dartIntegrationFolder = path.join(dartPackageFolder, "integration_test");
			fs.mkdirSync(dartIntegrationFolder, { recursive: true });
			fs.writeFileSync(path.join(dartPackageFolder, "pubspec.yaml"), "name: dart_pkg\n");
			const dartIntegrationTestFile = path.join(dartIntegrationFolder, "app_test.dart");
			const dartIntegrationHelperFile = path.join(dartIntegrationFolder, "helper.dart");
			fs.writeFileSync(dartIntegrationTestFile, "void main() {}\n");
			fs.writeFileSync(dartIntegrationHelperFile, "void main() {}\n");

			// Pure Dart test in integration_test/.
			const dartTestConfig = await getResolvedDebugConfiguration({
				cwd: dartPackageFolder,
				program: dartIntegrationTestFile,
			});
			assert.ok(dartTestConfig);
			assert.equal(dartTestConfig.debuggerType, DebuggerType.DartTest);
			assert.equal(dartTestConfig.deviceId, undefined);
			assert.ok(tryGetSupportedPlatformTypes.notCalled);
			assert.ok(showDevicePicker.notCalled);
			assert.ok(showInformationMessage.notCalled);

			// Pure Dart script (non-_test.dart) in integration_test/.
			const dartScriptConfig = await getResolvedDebugConfiguration({
				cwd: dartPackageFolder,
				program: dartIntegrationHelperFile,
			});
			assert.ok(dartScriptConfig);
			assert.equal(dartScriptConfig.debuggerType, DebuggerType.Dart);
			assert.equal(dartScriptConfig.deviceId, undefined);
			assert.ok(tryGetSupportedPlatformTypes.notCalled);
			assert.ok(showDevicePicker.notCalled);
			assert.ok(showInformationMessage.notCalled);

			// Flutter attach request with an integration_test program.
			const attachConfig = await getAttachConfiguration({
				program: fsPath(flutterIntegrationTestFile),
			});
			assert.ok(attachConfig);
			assert.equal(attachConfig.debuggerType, DebuggerType.FlutterTest);
			assert.ok(tryGetSupportedPlatformTypes.notCalled);
			assert.ok(showDevicePicker.notCalled);
			assert.ok(showInformationMessage.notCalled);
		});

		it("ignores deviceManager and deviceId/emulatorId for non-integration Flutter tests while still preparing devices for integration_test", async () => {
			const dm = privateApi.deviceManager;
			assert.ok(dm);
			const originalDevice = dm.currentDevice;
			defer("Restore currentDevice", () => { dm.currentDevice = originalDevice; });
			dm.currentDevice = emulatedAndroidMobile;

			// Suppress background status bar / deviceAdded updates during spy assertions.
			sb.stub(dm, "updateStatusBar").resolves();
			sb.stub(dm, "getSupportedPlatformsForWorkspace").resolves(["android"]);
			const waitForBestDevice = sb.stub(dm, "waitForBestDevice");
			const findBestEmulatorDevice = sb.stub(dm, "findBestEmulatorDevice");
			const findBestEmulator = sb.stub(dm, "findBestEmulator");
			const launchEmulator = sb.stub(dm, "launchEmulator");
			const tryGetSupportedPlatformTypes = sb.stub(dm, "tryGetSupportedPlatformTypes").resolves(["android"]);
			sb.stub(privateApi.flutterDaemon!.capabilities, "providesPlatformTypes").get(() => true);
			const isSupported = sb.spy(dm, "isSupported");
			const showDevicePicker = sb.stub(dm, "showDevicePicker").resolves(undefined);
			const showInformationMessage = sb.stub(vs.window, "showInformationMessage").resolves(undefined);

			// Non-integration test without deviceId should not use currentDevice or append device label.
			const defaultConfig = await getResolvedDebugConfiguration({
				name: "Tests",
				program: fsPath(flutterTestMainFile),
			});
			assert.ok(defaultConfig);
			assert.equal(defaultConfig.debuggerType, DebuggerType.FlutterTest);
			assert.equal(defaultConfig.name, "Tests");
			assert.equal(defaultConfig.deviceId, undefined);
			assert.equal(defaultConfig.deviceName, undefined);
			assert.ok(defaultConfig.toolArgs);
			assert.equal(defaultConfig.toolArgs.includes("-d"), false);

			// Non-integration test with deviceId or emulatorId should not resolve/launch via deviceManager.
			const withDeviceIdConfig = await getResolvedDebugConfiguration({
				deviceId: "missing_device",
				name: "Tests",
				program: fsPath(flutterTestMainFile),
			});
			assert.ok(withDeviceIdConfig);
			assert.equal(withDeviceIdConfig.debuggerType, DebuggerType.FlutterTest);
			assert.equal(withDeviceIdConfig.name, "Tests");
			assert.equal(withDeviceIdConfig.deviceId, "missing_device");
			assert.equal(withDeviceIdConfig.deviceName, undefined);
			assert.ok(withDeviceIdConfig.toolArgs);
			ensureArrayContainsArray(withDeviceIdConfig.toolArgs, ["-d", "missing_device"]);

			const withEmulatorIdConfig = await getResolvedDebugConfiguration({
				emulatorId: "missing_emu",
				name: "Tests",
				program: fsPath(flutterTestMainFile),
			});
			assert.ok(withEmulatorIdConfig);
			assert.equal(withEmulatorIdConfig.debuggerType, DebuggerType.FlutterTest);
			assert.equal(withEmulatorIdConfig.name, "Tests");
			assert.equal(withEmulatorIdConfig.deviceId, undefined);
			assert.equal(withEmulatorIdConfig.deviceName, undefined);
			assert.ok(withEmulatorIdConfig.toolArgs);
			assert.equal(withEmulatorIdConfig.toolArgs.includes("-d"), false);

			assert.ok(waitForBestDevice.notCalled);
			assert.ok(findBestEmulatorDevice.notCalled);
			assert.ok(findBestEmulator.notCalled);
			assert.ok(launchEmulator.notCalled);
			assert.ok(tryGetSupportedPlatformTypes.notCalled);
			assert.ok(showDevicePicker.notCalled);
			assert.ok(showInformationMessage.notCalled);

			// Integration test launch should still resolve currentDevice, validate platform support, and pass -d.
			const integrationConfig = await getResolvedDebugConfiguration({
				name: "Integration Tests",
				program: fsPath(flutterIntegrationTestFile),
			});
			assert.ok(integrationConfig);
			assert.equal(integrationConfig.debuggerType, DebuggerType.FlutterTest);
			assert.equal(integrationConfig.name, `Integration Tests (${emulatedAndroidMobile.name})`);
			assert.equal(integrationConfig.deviceId, emulatedAndroidMobile.id);
			assert.ok(integrationConfig.toolArgs);
			ensureArrayContainsArray(integrationConfig.toolArgs, ["-d", emulatedAndroidMobile.id]);
			assert.equal(tryGetSupportedPlatformTypes.withArgs(fsPath(flutterHelloWorldFolder)).callCount, 2);
			assert.equal(isSupported.withArgs(["android"], emulatedAndroidMobile).callCount, 2);
		});

		it("queries supported platforms using resolved project root when integration_test has a non-Flutter cwd", async () => {
			const dm = privateApi.deviceManager!;
			const originalDevice = dm.currentDevice;
			defer("Restore currentDevice", () => { dm.currentDevice = originalDevice; });
			dm.currentDevice = emulatedAndroidMobile;

			sb.stub(dm, "updateStatusBar").resolves();
			sb.stub(privateApi.flutterDaemon!.capabilities, "providesPlatformTypes").get(() => true);

			const flutterRoot = fsPath(flutterHelloWorldFolder);
			const dartCwd = fsPath(helloWorldFolder);
			const tryGetSupportedPlatformTypes = sb.stub(dm, "tryGetSupportedPlatformTypes");
			tryGetSupportedPlatformTypes.withArgs(flutterRoot).resolves(["android"]);
			tryGetSupportedPlatformTypes.withArgs(dartCwd).resolves([]);
			const showDevicePicker = sb.stub(dm, "showDevicePicker").resolves(undefined);
			const showInformationMessage = sb.stub(vs.window, "showInformationMessage").resolves(undefined);

			const integrationConfig = await getResolvedDebugConfiguration({
				cwd: dartCwd,
				name: "Integration Tests",
				program: fsPath(flutterIntegrationTestFile),
			});
			assert.ok(integrationConfig);
			assert.equal(integrationConfig.debuggerType, DebuggerType.FlutterTest);
			assert.equal(integrationConfig.cwd, dartCwd);
			assert.equal(integrationConfig.projectRootPath, flutterRoot);
			assert.equal(integrationConfig.deviceId, emulatedAndroidMobile.id);
			assert.equal(tryGetSupportedPlatformTypes.withArgs(flutterRoot).callCount, 2);
			assert.equal(tryGetSupportedPlatformTypes.withArgs(dartCwd).callCount, 0);
			assert.ok(showDevicePicker.notCalled);
			assert.ok(showInformationMessage.notCalled);
		});

		it("reruns test_driver and integration_test sessions cleanly without duplicating env, deviceId, name suffix, or toolArgs", async () => {
			const workspaceFolder = vs.workspace.workspaceFolders?.[0];
			assert.ok(workspaceFolder);

			// 1. test_driver rerun re-queries live VM_SERVICE_URL and hot-restarts without leaking prior env.
			const driverAppSession = startFakeDebugSession({ id: "driver-rerun-1" });
			const driverDartSession = privateApi.debugSessions.find((s) => s.session === driverAppSession);
			assert.ok(driverDartSession);
			driverDartSession.loadedServiceExtensions.push(VmServiceExtension.Driver);
			driverDartSession.vmServiceUri = "ws://127.0.0.1:11111/ws";
			const customRequest = sb.spy(driverAppSession, "customRequest");

			const initialDriver = await resolveWithProvider(workspaceFolder, {
				env: { CUSTOM: "1" },
				name: "Driver Tests",
				program: fsPath(flutterTestDriverTestFile),
				request: "launch",
				type: "dart",
			});
			assert.ok(initialDriver);
			assert.ok(customRequest.calledOnceWithExactly("hotRestart"));
			assert.deepStrictEqual(initialDriver.env, { CUSTOM: "1", VM_SERVICE_URL: "ws://127.0.0.1:11111/ws" });

			driverDartSession.vmServiceUri = "ws://127.0.0.1:22222/ws";
			const rerunConfigs: ResolvedDartDebugConfig[] = [];
			const startDebugging = stubStartDebuggingWithResolution(rerunConfigs);
			await vs.commands.executeCommand("dart.rerunLastTestDebugSession");

			assert.equal(rerunConfigs.length, 1);
			const rerunDriver = rerunConfigs[0];
			assert.equal(customRequest.callCount, 2);
			assert.deepStrictEqual(rerunDriver.env, { CUSTOM: "1", VM_SERVICE_URL: "ws://127.0.0.1:22222/ws" });
			assert.notEqual(rerunDriver.dartCodeDebugSessionID, initialDriver.dartCodeDebugSessionID);
			assert.ok((rerunDriver.toolArgs?.filter((a) => a === "--timeout").length ?? 0) <= 1);
			privateApi.debugCommands.handleDebugSessionEnd(driverAppSession);

			// 2. integration_test rerun follows switched status bar device without duplicating name or toolArgs.
			const dm = privateApi.deviceManager!;
			const originalDevice = dm.currentDevice;
			defer("Restore currentDevice", () => { dm.currentDevice = originalDevice; });
			sb.stub(dm, "updateStatusBar").resolves();
			sb.stub(privateApi.flutterDaemon!.capabilities, "providesPlatformTypes").get(() => true);
			sb.stub(dm, "tryGetSupportedPlatformTypes").resolves(["android", "ios", "web"]);

			dm.currentDevice = emulatedAndroidMobile;
			const initialIntegration = await resolveWithProvider(workspaceFolder, {
				name: "Integration Tests",
				program: fsPath(flutterIntegrationTestFile),
				request: "launch",
				type: "dart",
			});
			assert.ok(initialIntegration);
			assert.equal(initialIntegration.deviceId, emulatedAndroidMobile.id);
			assert.equal(initialIntegration.name, `Integration Tests (${emulatedAndroidMobile.name})`);

			dm.currentDevice = emulatediOSMobile;
			startDebugging.resetHistory();
			await vs.commands.executeCommand("dart.rerunLastTestDebugSession");

			assert.equal(rerunConfigs.length, 2);
			const rerunIntegration = rerunConfigs[1];
			assert.equal(rerunIntegration.deviceId, emulatediOSMobile.id);
			assert.equal(rerunIntegration.name, `Integration Tests (${emulatediOSMobile.name})`);
			assert.notEqual(rerunIntegration.dartCodeDebugSessionID, initialIntegration.dartCodeDebugSessionID);
			assert.equal(rerunIntegration.toolArgs?.filter((a) => a === "-d").length, 1);
			assert.equal(rerunIntegration.toolArgs?.filter((a) => a === emulatediOSMobile.id).length, 1);
			assert.equal(rerunIntegration.toolArgs?.includes(emulatedAndroidMobile.id), false);
			assert.ok((rerunIntegration.toolArgs?.filter((a) => a === "--timeout").length ?? 0) <= 1);
		});

		it("prompts on rerun after batch-suppressed integration tests when switching to an unsupported device, while preserving explicit suppressPrompts", async () => {
			const workspaceFolder = vs.workspace.workspaceFolders?.[0];
			assert.ok(workspaceFolder);

			const dm = privateApi.deviceManager!;
			const originalDevice = dm.currentDevice;
			defer("Restore currentDevice", () => { dm.currentDevice = originalDevice; });
			sb.stub(dm, "updateStatusBar").resolves();
			sb.stub(privateApi.flutterDaemon!.capabilities, "providesPlatformTypes").get(() => true);
			sb.stub(dm, "tryGetSupportedPlatformTypes").resolves(["android"]);
			const showDevicePicker = sb.stub(dm, "showDevicePicker");
			const showInformationMessage = sb.stub(vs.window, "showInformationMessage").resolves(undefined);

			// 1. Batch-suppressed launch strips suppressPromptsForBatch so manual reruns prompt normally.
			dm.currentDevice = emulatedAndroidMobile;
			const initialBatch = await resolveWithProvider(workspaceFolder, {
				name: "Integration Tests",
				program: fsPath(flutterIntegrationTestFile),
				request: "launch",
				suppressPromptsForBatch: true,
				type: "dart",
			});
			assert.ok(initialBatch);
			assert.equal(initialBatch.deviceId, emulatedAndroidMobile.id);
			assert.equal("suppressPromptsForBatch" in initialBatch, false);

			// Switch to a device unsupported by this project; rerun should prompt and surface errors if still invalid.
			dm.currentDevice = emulatediOSMobile;
			const rerunConfigs: ResolvedDartDebugConfig[] = [];
			stubStartDebuggingWithResolution(rerunConfigs);
			showDevicePicker.resolves(emulatediOSMobile);
			await vs.commands.executeCommand("dart.rerunLastTestDebugSession");
			assert.equal(rerunConfigs.length, 0);
			assert.ok(showDevicePicker.calledOnce);
			assert.ok(showInformationMessage.calledOnceWithExactly("Cannot launch without a valid device for this project"));

			// Selecting a supported device in the picker lets the rerun succeed.
			showDevicePicker.resetHistory();
			showInformationMessage.resetHistory();
			showDevicePicker.resolves(emulatedAndroidMobile);
			await vs.commands.executeCommand("dart.rerunLastTestDebugSession");
			assert.equal(rerunConfigs.length, 1);
			assert.ok(showDevicePicker.calledOnce);
			assert.ok(showInformationMessage.notCalled);
			assert.equal(rerunConfigs[0].deviceId, emulatedAndroidMobile.id);
			assert.equal(rerunConfigs[0].name, `Integration Tests (${emulatedAndroidMobile.name})`);
			assert.equal("suppressPromptsForBatch" in rerunConfigs[0], false);

			// 2. Explicit suppressPrompts: true in config is preserved across reruns.
			showDevicePicker.resetHistory();
			showInformationMessage.resetHistory();
			dm.currentDevice = emulatedAndroidMobile;
			const initialExplicitTrue = await resolveWithProvider(workspaceFolder, {
				name: "Integration Tests",
				program: fsPath(flutterIntegrationTestFile),
				request: "launch",
				suppressPrompts: true,
				type: "dart",
			});
			assert.ok(initialExplicitTrue);

			dm.currentDevice = emulatediOSMobile;
			await vs.commands.executeCommand("dart.rerunLastTestDebugSession");
			assert.equal(rerunConfigs.length, 1);
			assert.ok(showDevicePicker.notCalled);
			assert.ok(showInformationMessage.notCalled);

			// 3. Explicit suppressPrompts: false takes precedence over suppressPromptsForBatch: true.
			showDevicePicker.resetHistory();
			showDevicePicker.resolves(emulatedAndroidMobile);
			const explicitFalseWithBatch = await resolveWithProvider(workspaceFolder, {
				name: "Integration Tests",
				program: fsPath(flutterIntegrationTestFile),
				request: "launch",
				suppressPrompts: false,
				suppressPromptsForBatch: true,
				type: "dart",
			});
			assert.ok(explicitFalseWithBatch);
			assert.ok(showDevicePicker.calledOnce);
			assert.equal(explicitFalseWithBatch.deviceId, emulatedAndroidMobile.id);
			assert.equal("suppressPromptsForBatch" in explicitFalseWithBatch, false);
		});
	});

	describe("flags test suite starts", () => {
		beforeEach("clear test tree", async () => {
			await clearTestTree();
			defer("clear test tree", () => clearTestTree());
		});

		function registerSuiteWithTests(suitePath: string) {
			const model = privateApi.testModel;
			const suite = model.suiteDiscovered(undefined, suitePath);
			const outlineTest = model.testDiscovered("init-outline", suitePath, TestSource.Outline, 1, "outline test", undefined, suitePath, undefined, undefined);
			const resultTest = model.testDiscovered("init-result", suitePath, TestSource.Result, 2, "result test", undefined, suitePath, undefined, undefined, true);
			model.testDone("init-result", suitePath, 2, "success", undefined);
			return { suite, outlineTest, resultTest };
		}

		it("respects test filters from dart.flutterTestAdditionalArgs when flagging suites", async () => {
			for (const [index, filterArgs] of [["--name=smoke"], ["--plain-name=smoke"]].entries()) {
				if (index > 0)
					await clearTestTree();
				await setConfigForTest("dart", "flutterTestAdditionalArgs", filterArgs);
				const selective1 = registerSuiteWithTests(fsPath(flutterTestSelective1File));
				const selective2 = registerSuiteWithTests(fsPath(flutterTestSelective2File));

				await getResolvedDebugConfiguration({
					additionalTestPaths: [fsPath(flutterTestSelective2File)],
					args: ["test/selective2_test.dart"],
					cwd: fsPath(flutterHelloWorldFolder),
					program: fsPath(flutterTestSelective1File),
				});

				for (const entry of [selective1, selective2]) {
					assert.equal(entry.suite.isRunningWholeSuite, false);
					assert.equal(entry.resultTest.isStale, true);
					assert.equal(entry.resultTest.isPotentiallyDeleted, false);
				}

				privateApi.testModel.suiteDone("session-2", fsPath(flutterTestSelective2File));
				assert.equal(selective2.suite.node.children.includes(selective2.resultTest), true);
			}
		});
	});
});

describe("InitialLaunchJsonDebugConfigProvider (Flutter)", () => {
	before("activate", () => activate(null));

	it("returns regular, profile, and release launch configs for Flutter projects", async () => {
		const configs = await privateApi.initialDebugProvider.provideDebugConfigurations!(vs.workspace.workspaceFolders![0]);

		assert.deepStrictEqual(configs, [
			{
				cwd: undefined,
				name: "flutter_hello_world",
				request: "launch",
				type: "dart",
			},
			{
				cwd: undefined,
				flutterMode: "profile",
				name: "flutter_hello_world (profile mode)",
				request: "launch",
				type: "dart",
			},
			{
				cwd: undefined,
				flutterMode: "release",
				name: "flutter_hello_world (release mode)",
				request: "launch",
				type: "dart",
			},
			{
				cwd: "example",
				name: "example",
				request: "launch",
				type: "dart",
			},
			{
				cwd: "example",
				flutterMode: "profile",
				name: "example (profile mode)",
				request: "launch",
				type: "dart",
			},
			{
				cwd: "example",
				flutterMode: "release",
				name: "example (release mode)",
				request: "launch",
				type: "dart",
			},
		]);
	});

	it("falls back to default Dart & Flutter config when folder is undefined or has no projects", async () => {
		const expectedDefaultConfigs = [
			{
				name: "Dart & Flutter",
				request: "launch",
				type: "dart",
			},
		];
		const undefinedFolderConfigs = await privateApi.initialDebugProvider.provideDebugConfigurations!(undefined);
		assert.deepStrictEqual(undefinedFolderConfigs, expectedDefaultConfigs);

		const emptyFolder = getRandomTempFolder();
		const emptyFolderConfigs = await privateApi.initialDebugProvider.provideDebugConfigurations!({
			index: 0,
			name: path.basename(emptyFolder),
			uri: vs.Uri.file(emptyFolder),
		});
		assert.deepStrictEqual(emptyFolderConfigs, expectedDefaultConfigs);
	});
});

describe("DynamicDebugConfigProvider (Flutter)", () => {
	before("activate", () => activate(null));

	it("returns dynamic launch configs for Flutter project with devices, modes, test, and integration_test", async () => {
		const dm = privateApi.deviceManager!;
		sb.stub(dm, "getValidDevicesForProject").resolves([emulatedAndroidMobile]);

		const configs = await privateApi.dynamicDebugProvider.provideDebugConfigurations!(vs.workspace.workspaceFolders![0]);

		assert.deepStrictEqual(configs, [
			{
				cwd: undefined,
				name: "flutter_hello_world (Flutter)",
				program: "lib/main.dart",
				request: "launch",
				type: "dart",
			},
			{
				cwd: undefined,
				deviceId: emulatedAndroidMobile.id,
				name: "flutter_hello_world (Flutter Pixel 7)",
				program: "lib/main.dart",
				request: "launch",
				type: "dart",
			},
			{
				cwd: undefined,
				flutterMode: "profile",
				name: "flutter_hello_world (Flutter profile mode)",
				program: "lib/main.dart",
				request: "launch",
				type: "dart",
			},
			{
				cwd: undefined,
				flutterMode: "release",
				name: "flutter_hello_world (Flutter release mode)",
				program: "lib/main.dart",
				request: "launch",
				type: "dart",
			},
			{
				cwd: undefined,
				name: "flutter_hello_world (Flutter Tests)",
				program: "test",
				request: "launch",
				type: "dart",
			},
			{
				cwd: undefined,
				name: "flutter_hello_world (Flutter Integration Tests)",
				program: "integration_test",
				request: "launch",
				type: "dart",
			},
			{
				cwd: "example",
				name: "example (Flutter Tests)",
				program: "test",
				request: "launch",
				type: "dart",
			},
		]);
	});
});
