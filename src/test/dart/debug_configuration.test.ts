import { strict as assert } from "assert";
import * as fs from "fs";
import * as path from "path";
import * as vs from "vscode";
import { runAnywayAction, showErrorsAction } from "../../shared/constants";
import { DartVsCodeLaunchArgs } from "../../shared/debugging/interfaces";
import { DebuggerType } from "../../shared/enums";
import { TestSource } from "../../shared/test/test_model";
import { getPackageTestCapabilitiesForDartProject } from "../../shared/test/version";
import { fsPath } from "../../shared/utils/fs";
import { ResolvedDartDebugConfig, resolveWithProvider, stubStartDebuggingWithResolution } from "../debug_helpers";
import { activate, clearTestTree, closeAllOpenFiles, createTempPubPackage, createTempTestFile, defer, ensureArrayContainsArray, flutterHelloWorldMainFile, getAttachConfiguration, getRandomTempFolder, getResolvedDebugConfiguration, helloWorldFolder, helloWorldMainFile, helloWorldTestMainFile, helloWorldTestSelective1File, helloWorldTestSelective2File, helloWorldTestShortFile, openFile, privateApi, sb, setConfigForTest, tryDelete, webHelloWorldFolder } from "../helpers";

describe("dart cli debugger", () => {
	before("activate", () => activate(null));

	describe("resolves the correct debug config", () => {
		it("sets default type, request, and unique ID in resolveDebugConfiguration", async () => {
			const resolvedConfig1 = await privateApi.debugProvider.resolveDebugConfiguration!(vs.workspace.workspaceFolders![0], {} as vs.DebugConfiguration);
			const resolvedConfig2 = await privateApi.debugProvider.resolveDebugConfiguration!(vs.workspace.workspaceFolders![0], {} as vs.DebugConfiguration);

			assert.ok(resolvedConfig1);
			assert.equal(resolvedConfig1.type, "dart");
			assert.equal(resolvedConfig1.request, "launch");
			assert.ok(resolvedConfig1.dartCodeDebugSessionID);

			assert.ok(resolvedConfig2);
			assert.ok(resolvedConfig2.dartCodeDebugSessionID);
			assert.notEqual(resolvedConfig1.dartCodeDebugSessionID, resolvedConfig2.dartCodeDebugSessionID);
		});

		it("using users explicit cwd with an explicit program", async () => {
			const resolvedConfig = await getResolvedDebugConfiguration({
				cwd: "/foo",
				name: undefined,
				program: fsPath(helloWorldMainFile),
			});

			assert.ok(resolvedConfig);
			assert.equal(resolvedConfig.name, "Dart");
			assert.equal(resolvedConfig.cwd, "/foo");
			assert.equal(resolvedConfig.program, fsPath(helloWorldMainFile));
		});

		it("resolves relative cwd and program and locates nested project root", async () => {
			// Relative cwd and program should be resolved against the workspace folder.
			const relativeConfig = await getResolvedDebugConfiguration({
				cwd: "example",
				program: "bin/main.dart",
			});

			assert.ok(relativeConfig);
			assert.equal(relativeConfig.cwd, path.join(fsPath(helloWorldFolder), "example"));
			assert.equal(relativeConfig.program, path.join(fsPath(helloWorldFolder), "example", "bin", "main.dart"));

			// When cwd is omitted and program is inside a nested project (example), cwd should be set to the nested project root.
			const nestedConfig = await getResolvedDebugConfiguration({
				program: path.join(fsPath(helloWorldFolder), "example", "bin", "main.dart"),
			});

			assert.ok(nestedConfig);
			assert.equal(nestedConfig.cwd, path.join(fsPath(helloWorldFolder), "example"));
		});

		it("using open file", async () => {
			defer("close open files", () => closeAllOpenFiles());
			await openFile(helloWorldMainFile);
			const resolvedConfig = await getResolvedDebugConfiguration({ program: undefined });

			assert.ok(resolvedConfig);
			assert.equal(resolvedConfig.cwd, fsPath(helloWorldFolder));
			assert.equal(resolvedConfig.program, fsPath(helloWorldMainFile));
		});

		it("passing launch.json's toolArgs to the VM", async () => {
			const resolvedConfig = await getResolvedDebugConfiguration({
				program: fsPath(helloWorldMainFile),
				toolArgs: ["--fake-flag"],
			});

			assert.ok(resolvedConfig);
			assert.equal(resolvedConfig.program, fsPath(helloWorldMainFile));
			assert.equal(resolvedConfig.cwd, fsPath(helloWorldFolder));
			ensureArrayContainsArray(resolvedConfig.toolArgs!, ["--fake-flag"]);
		});

		it("when cliAdditionalArgs is set", async () => {
			await setConfigForTest("dart", "cliAdditionalArgs", ["--my-vm-flag"]);
			const resolvedConfig = await getResolvedDebugConfiguration({
				program: fsPath(helloWorldMainFile),
			});

			ensureArrayContainsArray(resolvedConfig.toolArgs!, ["--my-vm-flag"]);
		});

		it("does not duplicate or override --enable-asserts from toolArgs", async () => {
			for (const toolArgs of [["--enable-asserts"], ["--enable-asserts=false"], ["--no-enable-asserts"]]) {
				const resolvedConfig = await getResolvedDebugConfiguration({
					program: fsPath(helloWorldMainFile),
					toolArgs,
				});

				assert.deepStrictEqual(resolvedConfig.toolArgs, toolArgs);
			}
		});

		it("preserves all cliAdditionalArgs when toolArgs shares its first flag", async () => {
			await setConfigForTest("dart", "cliAdditionalArgs", ["--define", "B=2", "--my-vm-flag"]);
			const resolvedConfig = await getResolvedDebugConfiguration({
				program: fsPath(helloWorldMainFile),
				toolArgs: ["--define", "A=1"],
			});

			ensureArrayContainsArray(resolvedConfig.toolArgs!, ["--define", "A=1", "--define", "B=2", "--my-vm-flag"]);
		});

		it("warns and returns null when program or cwd has unresolved variables", async () => {
			const showErrorMessage = sb.stub(vs.window, "showErrorMessage").resolves(undefined);

			// Returning null tells VS Code to open launch.json.
			const resolvedProgram = await getResolvedDebugConfiguration({
				program: "${workspaceFolder}/bin/main.dart",
			});
			assert.equal(resolvedProgram, null);
			assert.ok(showErrorMessage.calledWith("Launch config property 'program' has unresolvable variable ${workspaceFolder}"));

			showErrorMessage.resetHistory();
			const resolvedCwd = await getResolvedDebugConfiguration({
				cwd: "${workspaceFolder}",
				program: fsPath(helloWorldMainFile),
			});
			assert.equal(resolvedCwd, null);
			assert.ok(showErrorMessage.calledWith("Launch config property 'cwd' has unresolvable variable ${workspaceFolder}"));
		});

		it("shows information message and returns null when no program can be determined", async () => {
			const emptyFolder = getRandomTempFolder();
			const showInformationMessage = sb.stub(vs.window, "showInformationMessage").resolves(undefined);

			const resolvedConfig = await getResolvedDebugConfiguration({
				cwd: emptyFolder,
				program: undefined,
			});

			assert.equal(resolvedConfig, null);
			assert.ok(showInformationMessage.calledOnceWithExactly("Set the 'program' value in your launch config (eg 'bin/main.dart') then launch again"));
		});

		it("falls back to example folder in guessBestEntryPoint when package has no bin, lib/main.dart, or web", async () => {
			const pkgFolder = createTempPubPackage("my_pkg");
			const exampleMain = path.join(pkgFolder, "example", "bin", "main.dart");
			createTempTestFile(exampleMain, "void main() {}\n");

			const resolvedConfig = await getResolvedDebugConfiguration({
				cwd: pkgFolder,
				program: undefined,
			});

			assert.ok(resolvedConfig);
			assert.equal(resolvedConfig.program, exampleMain);
		});

		it("warns when program references a non-existent file", async () => {
			const showWarningMessage = sb.stub(vs.window, "showWarningMessage").resolves(undefined);
			const missingProgram = path.join(fsPath(helloWorldFolder), "bin", "does_not_exist.dart");

			const resolvedConfig = await getResolvedDebugConfiguration({
				program: missingProgram,
			});

			assert.ok(resolvedConfig);
			assert.ok(showWarningMessage.calledOnceWithExactly(`Your launch config references a program that does not exist. If you have problems launching, check the "program" field in your ".vscode/launch.json" file.`));
		});

		it("shows error and aborts when launching a Flutter project in a Dart-only workspace", async () => {
			const showErrorMessage = sb.stub(vs.window, "showErrorMessage").resolves(undefined);

			const resolvedConfig = await getResolvedDebugConfiguration({
				program: fsPath(flutterHelloWorldMainFile),
			});

			assert.equal(resolvedConfig, undefined);
			assert.ok(showErrorMessage.calledOnceWithExactly(`Unable to launch Flutter project in a Dart-only workspace. Please open a folder closer to your Flutter project root or increase the value of the "dart.projectSearchDepth" setting.`));
		});

		it("shows error and aborts when launching tests in a web project", async () => {
			const showErrorMessage = sb.stub(vs.window, "showErrorMessage").resolves(undefined);
			const webFolder = path.join(fsPath(helloWorldFolder), "web");
			const webTestFile = path.join(webFolder, "test", "web_test.dart");
			defer("delete temp web folder", () => tryDelete(webFolder));
			createTempTestFile(webTestFile, "void main() {}\n");

			const resolvedConfig = await getResolvedDebugConfiguration({
				program: webTestFile,
			});

			assert.equal(resolvedConfig, undefined);
			assert.ok(showErrorMessage.calledOnceWithExactly("Tests in web projects are not currently supported"));
		});

		it("installs webdev dependencies for web launches and aborts if installation fails", async () => {
			const webFolder = path.join(fsPath(helloWorldFolder), "web");
			const webMainFile = path.join(webFolder, "main.dart");
			defer("delete temp web folder", () => tryDelete(webFolder));
			createTempTestFile(webMainFile, "void main() {}\n");
			const installIfRequired = sb.stub(privateApi.pubGlobal, "installIfRequired");

			// Aborts when webdev installation returns undefined.
			installIfRequired.resolves(undefined);
			const abortedConfig = await getResolvedDebugConfiguration({
				program: webMainFile,
			});
			assert.equal(abortedConfig, undefined);

			// Proceeds with Web debugger when webdev is installed.
			installIfRequired.resolves("2.0.0");
			const resolvedConfig = await getResolvedDebugConfiguration({
				program: webMainFile,
			});
			assert.ok(resolvedConfig);
			assert.equal(resolvedConfig.debuggerType, DebuggerType.Web);
		});

		it("prompts for VM service URI when attaching without one and aborts if cancelled", async () => {
			const executeCommand = sb.stub(vs.commands, "executeCommand").callThrough();
			const promptForVmService = executeCommand.withArgs("dart.promptForVmService").resolves(undefined);
			const showInformationMessage = sb.stub(vs.window, "showInformationMessage").resolves(undefined);

			// Aborts when user cancels the VM service URI prompt.
			const cancelledConfig = await getAttachConfiguration();
			assert.equal(cancelledConfig, undefined);
			assert.ok(promptForVmService.calledOnce);
			assert.ok(showInformationMessage.calledOnceWithExactly("You must provide a VM service URI/port to attach a debugger"));

			// Converts a bare port number into a localhost HTTP URI.
			promptForVmService.resolves("8181");
			const resolvedConfig = await getAttachConfiguration();
			assert.ok(resolvedConfig);
			assert.equal(resolvedConfig.vmServiceUri, "http://127.0.0.1:8181");
		});

		it("respects explicitly set debuggerType", async () => {
			// helloWorldTestMainFile auto-detects as DartTest, so overriding to "dart" verifies the explicit value takes effect.
			const resolvedConfig = await getResolvedDebugConfiguration({
				debuggerType: "dart",
				program: fsPath(helloWorldTestMainFile),
			});

			assert.ok(resolvedConfig);
			assert.equal(resolvedConfig.debuggerType, DebuggerType.Dart);
		});

		it("prompts when project has Dart errors and respects user choice", async () => {
			const diagnostic = new vs.Diagnostic(new vs.Range(0, 0, 0, 5), "Some Dart error", vs.DiagnosticSeverity.Error);
			diagnostic.source = "dart";
			sb.stub(vs.languages, "getDiagnostics").returns([[helloWorldMainFile, [diagnostic]]]);
			const executeCommand = sb.stub(vs.commands, "executeCommand").callThrough();
			const showErrorsCmd = executeCommand.withArgs("workbench.action.showErrorsWarnings").resolves(undefined);
			const showErrorMessage = sb.stub(vs.window, "showErrorMessage");

			// Selecting "Show Errors" opens the problems view and aborts the launch.
			showErrorMessage.resolves(showErrorsAction);
			const abortedConfig = await getResolvedDebugConfiguration({
				program: fsPath(helloWorldMainFile),
			});
			assert.equal(abortedConfig, undefined);
			assert.ok(showErrorsCmd.calledOnce);

			// Selecting "Debug Anyway" continues with the launch.
			showErrorMessage.resolves(runAnywayAction);
			const continuedConfig = await getResolvedDebugConfiguration({
				program: fsPath(helloWorldMainFile),
			});
			assert.ok(continuedConfig);
		});

		it("reruns CLI session with fresh IDs, preserved program/cwd, and non-duplicated toolArgs", async () => {
			defer("close open files", () => closeAllOpenFiles());
			await openFile(helloWorldMainFile);

			const workspaceFolder = vs.workspace.workspaceFolders?.[0];
			assert.ok(workspaceFolder);
			const initialConfig: vs.DebugConfiguration = Object.assign(
				{ name: "", request: "launch", type: "dart" },
				{ name: undefined, program: undefined, toolArgs: ["--user-flag"] },
			);
			const initialResolved = await resolveWithProvider(workspaceFolder, initialConfig);
			assert.ok(initialResolved);
			assert.equal(initialResolved.name, "Dart");
			assert.equal(initialResolved.program, fsPath(helloWorldMainFile));
			assert.equal(initialResolved.cwd, fsPath(helloWorldFolder));
			assert.deepStrictEqual(initialResolved.toolArgs, ["--user-flag", "--enable-asserts"]);

			await closeAllOpenFiles();
			await setConfigForTest("dart", "cliAdditionalArgs", ["--extra-cli"]);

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
				assert.equal(rerunConfig.name, "Dart");
				assert.equal(rerunConfig.program, fsPath(helloWorldMainFile));
				assert.equal(rerunConfig.cwd, fsPath(helloWorldFolder));
				assert.deepStrictEqual(rerunConfig.toolArgs, ["--user-flag", "--extra-cli", "--enable-asserts"]);
			}
		});

		it("reruns attach sessions with preserved debuggerType and re-prompts unless vmServiceUri was explicit", async () => {
			const executeCommand = sb.stub(vs.commands, "executeCommand").callThrough();
			const promptForVmService = executeCommand.withArgs("dart.promptForVmService");
			promptForVmService.onFirstCall().resolves("8181");
			promptForVmService.onSecondCall().resolves("8282");

			const initialPrompted = await resolveWithProvider(undefined, {
				debuggerType: DebuggerType.Dart,
				name: "Dart: Attach to Process",
				request: "attach",
				type: "dart",
			});
			assert.ok(initialPrompted);
			assert.equal(initialPrompted.vmServiceUri, "http://127.0.0.1:8181");

			const rerunConfigs: ResolvedDartDebugConfig[] = [];
			stubStartDebuggingWithResolution(rerunConfigs);
			await vs.commands.executeCommand("dart.rerunLastDebugSession");

			assert.equal(rerunConfigs.length, 1);
			assert.equal(rerunConfigs[0].debuggerType, DebuggerType.Dart);
			assert.equal(rerunConfigs[0].vmServiceUri, "http://127.0.0.1:8282");
			assert.notEqual(rerunConfigs[0].dartCodeDebugSessionID, initialPrompted.dartCodeDebugSessionID);
			assert.equal(promptForVmService.callCount, 2);

			// Explicit vmServiceUri should be preserved across reruns without re-prompting.
			const explicitAttach = await resolveWithProvider(undefined, {
				debuggerType: DebuggerType.Dart,
				name: "Dart: Attach to URI",
				request: "attach",
				type: "dart",
				vmServiceUri: "http://127.0.0.1:8383",
			});
			assert.ok(explicitAttach);
			await vs.commands.executeCommand("dart.rerunLastDebugSession");

			assert.equal(rerunConfigs.length, 2);
			assert.equal(rerunConfigs[1].vmServiceUri, "http://127.0.0.1:8383");
			assert.notEqual(rerunConfigs[1].dartCodeDebugSessionID, explicitAttach.dartCodeDebugSessionID);
			assert.equal(promptForVmService.callCount, 2);
		});

		it("does not overwrite LastDebugSession when a subsequent launch aborts", async () => {
			const workspaceFolder = vs.workspace.workspaceFolders?.[0];
			assert.ok(workspaceFolder);
			const validResolved = await resolveWithProvider(workspaceFolder, {
				name: "Valid CLI",
				program: fsPath(helloWorldMainFile),
				request: "launch",
				type: "dart",
			});
			assert.ok(validResolved);

			sb.stub(vs.window, "showErrorMessage").resolves(undefined);
			const aborted = await resolveWithProvider(workspaceFolder, {
				name: "Broken CLI",
				program: "${workspaceFolder}/bin/main.dart",
				request: "launch",
				type: "dart",
			});
			assert.equal(aborted, null);

			const rerunConfigs: ResolvedDartDebugConfig[] = [];
			stubStartDebuggingWithResolution(rerunConfigs);
			await vs.commands.executeCommand("dart.rerunLastDebugSession");

			assert.equal(rerunConfigs.length, 1);
			assert.equal(rerunConfigs[0].name, "Valid CLI");
			assert.equal(rerunConfigs[0].program, fsPath(helloWorldMainFile));
		});
	});
});

describe("dart test debugger", () => {
	before("activate", () => activate(null));

	describe("resolves the correct debug config", () => {
		it("passing launch.json's toolArgs to the VM", async () => {
			const resolvedConfig = await getResolvedDebugConfiguration({
				program: fsPath(helloWorldTestMainFile),
				toolArgs: ["--fake-flag"],
			});

			assert.ok(resolvedConfig);
			assert.equal(resolvedConfig.program, fsPath(helloWorldTestMainFile));
			assert.equal(resolvedConfig.cwd, fsPath(helloWorldFolder));
			ensureArrayContainsArray(resolvedConfig.toolArgs!, ["--fake-flag"]);
		});

		it("when testAdditionalArgs is set", async () => {
			await setConfigForTest("dart", "testAdditionalArgs", ["--my-test-flag"]);
			const resolvedConfig = await getResolvedDebugConfiguration({
				program: fsPath(helloWorldTestMainFile),
			});

			ensureArrayContainsArray(resolvedConfig.toolArgs!, ["--my-test-flag"]);
		});

		it("when suppressTestTimeouts is set", async () => {
			// Test "always" with noDebug: true so it differs from the default "debug" behavior.
			await setConfigForTest("dart", "suppressTestTimeouts", "always");
			const alwaysConfig = await getResolvedDebugConfiguration({
				noDebug: true,
				program: fsPath(helloWorldTestMainFile),
			});

			assert.ok(alwaysConfig.cwd);
			assert.ok(alwaysConfig.toolArgs);
			const testCapabilities = getPackageTestCapabilitiesForDartProject(privateApi.logger, privateApi.workspaceContext, alwaysConfig.cwd);
			if (testCapabilities.supportsIgnoreTimeouts)
				ensureArrayContainsArray(alwaysConfig.toolArgs, ["--ignore-timeouts"]);
			else
				ensureArrayContainsArray(alwaysConfig.toolArgs, ["--timeout", "1d"]);

			// Test "never" with debugging enabled so it differs from the default "debug" behavior.
			await setConfigForTest("dart", "suppressTestTimeouts", "never");
			const neverConfig = await getResolvedDebugConfiguration({
				program: fsPath(helloWorldTestMainFile),
			});

			assert.ok(neverConfig.toolArgs);
			assert.equal(neverConfig.toolArgs.includes("--ignore-timeouts"), false);
			assert.equal(neverConfig.toolArgs.includes("--timeout"), false);
		});

		it("does not append timeout flags when suppressTestTimeouts is active and toolArgs or testAdditionalArgs specifies a timeout", async () => {
			await setConfigForTest("dart", "suppressTestTimeouts", "always");

			for (const toolArgs of [["--timeout", "100ms"], ["--timeout=100ms"], ["--ignore-timeouts"]]) {
				const resolvedConfig = await getResolvedDebugConfiguration({
					program: fsPath(helloWorldTestMainFile),
					toolArgs,
				});

				assert.deepStrictEqual(resolvedConfig.toolArgs, toolArgs);
			}

			await setConfigForTest("dart", "testAdditionalArgs", ["--timeout=30s"]);
			const additionalArgsConfig = await getResolvedDebugConfiguration({
				program: fsPath(helloWorldTestMainFile),
			});

			assert.deepStrictEqual(additionalArgsConfig.toolArgs, ["--timeout=30s"]);
		});

		it("preserves all testAdditionalArgs when toolArgs shares its first flag", async () => {
			await setConfigForTest("dart", "testAdditionalArgs", ["--tags", "fast", "--my-test-flag"]);
			const resolvedConfig = await getResolvedDebugConfiguration({
				program: fsPath(helloWorldTestMainFile),
				toolArgs: ["--tags", "unit"],
			});

			ensureArrayContainsArray(resolvedConfig.toolArgs!, ["--tags", "unit", "--tags", "fast", "--my-test-flag"]);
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

		// Create temporary packages inside helloWorldFolder rather than os.tmpdir() via createTempPubPackage
		// because isInsideFolderNamed requires paths inside a workspace folder for DebugConfigProvider to
		// resolve them as DebuggerType.DartTest.
		function setupTempSuites(packageName: string, relativeFilePaths: string[]) {
			const pkgFolder = path.join(fsPath(helloWorldFolder), `temp_${packageName}`);
			defer(`delete temp package ${packageName}`, () => tryDelete(pkgFolder));
			fs.mkdirSync(pkgFolder, { recursive: true });
			fs.writeFileSync(path.join(pkgFolder, "pubspec.yaml"), `name: ${packageName}\n`);

			const suites = relativeFilePaths.map((relPath) => {
				const fullPath = path.join(pkgFolder, relPath);
				createTempTestFile(fullPath, "void main() {}\n");
				return registerSuiteWithTests(fullPath);
			});
			return { pkgFolder, suites };
		}

		it("flags suites from program and additionalTestPaths, deduplicates, preserves reruns, and prunes deleted nodes on suiteDone", async () => {
			const selective1 = registerSuiteWithTests(fsPath(helloWorldTestSelective1File));
			const selective2 = registerSuiteWithTests(fsPath(helloWorldTestSelective2File));
			const unselected = registerSuiteWithTests(fsPath(helloWorldTestShortFile));

			const flagSuiteStartSpy = sb.spy(privateApi.testModel, "flagSuiteStart");
			const valuesSpy = sb.spy(privateApi.testModel.suites, "values");

			const resolvedConfig = await getResolvedDebugConfiguration({
				additionalTestPaths: [fsPath(helloWorldTestSelective2File), fsPath(helloWorldTestSelective2File)],
				args: ["test/selective2_test.dart"],
				cwd: fsPath(helloWorldFolder),
				program: fsPath(helloWorldTestSelective1File),
			});

			assert.equal("additionalTestPaths" in resolvedConfig, false);
			assert.ok(valuesSpy.notCalled);
			assert.equal(flagSuiteStartSpy.callCount, 2);
			for (const entry of [selective1, selective2]) {
				assert.equal(entry.suite.isRunningWholeSuite, true);
				assert.equal(entry.outlineTest.isStale, true);
				assert.equal(entry.outlineTest.isPotentiallyDeleted, false);
				assert.equal(entry.resultTest.isStale, true);
				assert.equal(entry.resultTest.isPotentiallyDeleted, true);
			}

			assert.equal(unselected.suite.isRunningWholeSuite, false);
			assert.equal(unselected.outlineTest.isStale, false);
			assert.equal(unselected.outlineTest.isPotentiallyDeleted, false);
			assert.equal(unselected.resultTest.isStale, false);
			assert.equal(unselected.resultTest.isPotentiallyDeleted, false);

			privateApi.testModel.suiteDone("session-2", fsPath(helloWorldTestSelective2File));
			const remainingTests = selective2.suite.node.children;
			assert.ok(remainingTests.includes(selective2.outlineTest));
			assert.equal(remainingTests.includes(selective2.resultTest), false);

			const startDebugging = sb.stub(vs.debug, "startDebugging").resolves(true);
			await vs.commands.executeCommand("dart.rerunLastTestDebugSession");
			assert.ok(startDebugging.calledOnce);
			const rerunConfig = startDebugging.firstCall.args[1] as DartVsCodeLaunchArgs;
			assert.deepStrictEqual(rerunConfig.additionalTestPaths, [fsPath(helloWorldTestSelective2File), fsPath(helloWorldTestSelective2File)]);
		});

		it("matches directory targets in program and additionalTestPaths without matching sibling prefix directories", async () => {
			const { pkgFolder, suites: [suiteA, suiteB, siblingSuite, libSuite] } = setupTempSuites("multi_dir_tests", [
				"test/a_test.dart",
				"test/sub/b_test.dart",
				"test_extra/sibling_test.dart",
				"lib/lib_test.dart",
			]);

			const resolvedConfig = await getResolvedDebugConfiguration({
				additionalTestPaths: [path.join(pkgFolder, "lib")],
				args: ["lib"],
				cwd: pkgFolder,
				program: path.join(pkgFolder, "test"),
			});

			assert.equal("additionalTestPaths" in resolvedConfig, false);
			for (const entry of [suiteA, suiteB, libSuite]) {
				assert.equal(entry.suite.isRunningWholeSuite, true);
				assert.equal(entry.resultTest.isStale, true);
				assert.equal(entry.resultTest.isPotentiallyDeleted, true);
			}

			assert.equal(siblingSuite.suite.isRunningWholeSuite, false);
			assert.equal(siblingSuite.resultTest.isStale, false);
			assert.equal(siblingSuite.resultTest.isPotentiallyDeleted, false);
		});

		it("flags overlapping folder and file targets only once", async () => {
			const { pkgFolder, suites: [suiteA, suiteB] } = setupTempSuites("overlapping_targets_tests", [
				"test/a_test.dart",
				"test/sub/b_test.dart",
			]);
			const flagSuiteStartSpy = sb.spy(privateApi.testModel, "flagSuiteStart");

			await getResolvedDebugConfiguration({
				additionalTestPaths: [suiteA.suite.path],
				cwd: pkgFolder,
				program: path.join(pkgFolder, "test"),
			});

			assert.equal(flagSuiteStartSpy.callCount, 2);
			for (const entry of [suiteA, suiteB]) {
				assert.equal(entry.suite.isRunningWholeSuite, true);
				assert.equal(entry.resultTest.isStale, true);
				assert.equal(entry.resultTest.isPotentiallyDeleted, true);
			}
		});

		it("normalizes unnormalized absolute program paths before suite lookup", async () => {
			const selective1 = registerSuiteWithTests(fsPath(helloWorldTestSelective1File));
			const selective2 = registerSuiteWithTests(fsPath(helloWorldTestSelective2File));
			const valuesSpy = sb.spy(privateApi.testModel.suites, "values");

			await getResolvedDebugConfiguration({
				cwd: fsPath(helloWorldFolder),
				program: `${fsPath(helloWorldFolder)}${path.sep}.${path.sep}test${path.sep}selective1_test.dart`,
			});

			assert.ok(valuesSpy.notCalled);
			assert.equal(selective1.suite.isRunningWholeSuite, true);
			assert.equal(selective1.resultTest.isStale, true);
			assert.equal(selective1.resultTest.isPotentiallyDeleted, true);

			assert.equal(selective2.suite.isRunningWholeSuite, false);
			assert.equal(selective2.resultTest.isStale, false);
			assert.equal(selective2.resultTest.isPotentiallyDeleted, false);
		});

		it("flags all suites launched via _dart.runAllTestsWithoutDebugging", async () => {
			const selective1 = registerSuiteWithTests(fsPath(helloWorldTestSelective1File));
			const selective2 = registerSuiteWithTests(fsPath(helloWorldTestSelective2File));
			const unselected = registerSuiteWithTests(fsPath(helloWorldTestShortFile));

			const startDebugging = sb.stub(vs.debug, "startDebugging").resolves(false);
			await vs.commands.executeCommand("_dart.runAllTestsWithoutDebugging", [selective1.suite.node, selective2.suite.node], undefined, false, undefined, false);

			assert.ok(startDebugging.calledOnce);
			const capturedFolder = startDebugging.firstCall.args[0];
			const capturedConfig = startDebugging.firstCall.args[1] as vs.DebugConfiguration & DartVsCodeLaunchArgs;
			assert.equal(capturedConfig.program, fsPath(helloWorldTestSelective1File));
			assert.deepStrictEqual(capturedConfig.args, [path.join("test", "selective2_test.dart")]);
			assert.deepStrictEqual(capturedConfig.additionalTestPaths, [fsPath(helloWorldTestSelective2File)]);
			assert.equal(capturedConfig.suppressPromptsForBatch, true);
			assert.equal(capturedConfig.suppressPrompts, undefined);

			const resolvedConfig = await privateApi.debugProvider.resolveDebugConfigurationWithSubstitutedVariables!(capturedFolder, capturedConfig);
			assert.ok(resolvedConfig);
			assert.equal("additionalTestPaths" in resolvedConfig, false);
			assert.equal("suppressPromptsForBatch" in resolvedConfig, false);
			for (const entry of [selective1, selective2]) {
				assert.equal(entry.suite.isRunningWholeSuite, true);
				assert.equal(entry.resultTest.isStale, true);
				assert.equal(entry.resultTest.isPotentiallyDeleted, true);
			}

			assert.equal(unselected.suite.isRunningWholeSuite, false);
			assert.equal(unselected.resultTest.isStale, false);
			assert.equal(unselected.resultTest.isPotentiallyDeleted, false);
		});

		it("filters excluded suites when _dart.runAllTestsWithoutDebugging is called directly", async () => {
			const selective1 = registerSuiteWithTests(fsPath(helloWorldTestSelective1File));
			const selective2 = registerSuiteWithTests(fsPath(helloWorldTestSelective2File));

			const startDebugging = sb.stub(vs.debug, "startDebugging").resolves(false);
			const showErrorMessage = sb.stub(vs.window, "showErrorMessage").resolves(undefined);
			const wasCancelled = await vs.commands.executeCommand<boolean>("_dart.runAllTestsWithoutDebugging", [selective1.suite.node, selective2.suite.node], [selective2.suite.node], false, undefined, true);
			assert.equal(wasCancelled, false);

			assert.ok(showErrorMessage.notCalled);
			assert.ok(startDebugging.calledOnce);
			const capturedConfig = startDebugging.firstCall.args[1] as vs.DebugConfiguration & DartVsCodeLaunchArgs;
			assert.equal(capturedConfig.program, fsPath(helloWorldTestSelective1File));
			assert.deepStrictEqual(capturedConfig.args, []);
			assert.equal(capturedConfig.additionalTestPaths, undefined);
			assert.equal(capturedConfig.suppressPromptsForBatch, undefined);

			// If all supplied suites are excluded, do not launch or show an error.
			startDebugging.resetHistory();
			const excludedWasCancelled = await vs.commands.executeCommand<boolean>("_dart.runAllTestsWithoutDebugging", [selective1.suite.node], [selective1.suite.node], false, undefined, true);
			assert.equal(excludedWasCancelled, false);
			assert.ok(startDebugging.notCalled);
			assert.ok(showErrorMessage.notCalled);

			// If non-excluded suites exist that match no project folder alongside an unrelated exclusion, still show the error.
			const tempFolder = getRandomTempFolder();
			const orphanSuite = registerSuiteWithTests(path.join(tempFolder, "test", "orphan_test.dart"));
			showErrorMessage.resetHistory();
			const orphanWasCancelled = await vs.commands.executeCommand<boolean>("_dart.runAllTestsWithoutDebugging", [orphanSuite.suite.node], [selective2.suite.node], false, undefined, true);
			assert.equal(orphanWasCancelled, false);
			assert.ok(startDebugging.notCalled);
			assert.ok(showErrorMessage.calledOnceWithExactly("Unable to find any test folders"));
		});

		it("respects test filters and intentionally does not parse arbitrary args for suite paths", async () => {
			const selective1 = registerSuiteWithTests(fsPath(helloWorldTestSelective1File));
			const selective2 = registerSuiteWithTests(fsPath(helloWorldTestSelective2File));

			await getResolvedDebugConfiguration({
				args: ["test/selective2_test.dart", "--name", "foo"],
				cwd: fsPath(helloWorldFolder),
				program: fsPath(helloWorldTestSelective1File),
			});

			assert.equal(selective1.suite.isRunningWholeSuite, false);
			assert.equal(selective1.resultTest.isStale, true);
			assert.equal(selective1.resultTest.isPotentiallyDeleted, false);

			assert.equal(selective2.suite.isRunningWholeSuite, false);
			assert.equal(selective2.resultTest.isStale, false);
			assert.equal(selective2.resultTest.isPotentiallyDeleted, false);
		});

		it("respects test filters from dart.testAdditionalArgs when flagging suites", async () => {
			await setConfigForTest("dart", "testAdditionalArgs", ["--name", "foo"]);
			const selective1 = registerSuiteWithTests(fsPath(helloWorldTestSelective1File));
			const selective2 = registerSuiteWithTests(fsPath(helloWorldTestSelective2File));

			await getResolvedDebugConfiguration({
				additionalTestPaths: [fsPath(helloWorldTestSelective2File)],
				args: ["test/selective2_test.dart"],
				cwd: fsPath(helloWorldFolder),
				program: fsPath(helloWorldTestSelective1File),
			});

			for (const entry of [selective1, selective2]) {
				assert.equal(entry.suite.isRunningWholeSuite, false);
				assert.equal(entry.resultTest.isStale, true);
				assert.equal(entry.resultTest.isPotentiallyDeleted, false);
			}

			privateApi.testModel.suiteDone("session-2", fsPath(helloWorldTestSelective2File));
			assert.equal(selective2.suite.node.children.includes(selective2.resultTest), true);
		});

		it("respects alternate name filters from toolArgs, args, and dart.testAdditionalArgs", async () => {
			const filterCases: Array<[string, { args?: string[]; toolArgs?: string[]; testAdditionalArgs?: string[] }]> = [
				["toolArgs -n", { toolArgs: ["-n", "smoke"] }],
				["args --plain-name=", { args: ["test/selective2_test.dart", "--plain-name=smoke"] }],
				["testAdditionalArgs -N", { testAdditionalArgs: ["-N", "smoke"] }],
			];
			for (const [index, [label, options]] of filterCases.entries()) {
				if (index > 0)
					await clearTestTree();
				await setConfigForTest("dart", "testAdditionalArgs", options.testAdditionalArgs);

				const selective1 = registerSuiteWithTests(fsPath(helloWorldTestSelective1File));
				const selective2 = registerSuiteWithTests(fsPath(helloWorldTestSelective2File));

				await getResolvedDebugConfiguration({
					additionalTestPaths: [fsPath(helloWorldTestSelective2File)],
					args: options.args ?? ["test/selective2_test.dart"],
					cwd: fsPath(helloWorldFolder),
					program: fsPath(helloWorldTestSelective1File),
					toolArgs: options.toolArgs,
				});

				for (const entry of [selective1, selective2]) {
					assert.equal(entry.suite.isRunningWholeSuite, false, label);
					assert.equal(entry.resultTest.isStale, true, label);
					assert.equal(entry.resultTest.isPotentiallyDeleted, false, label);
				}

				privateApi.testModel.suiteDone("session-2", fsPath(helloWorldTestSelective2File));
				assert.equal(selective2.suite.node.children.includes(selective2.resultTest), true, label);
			}
		});

		it("ignores filter-like tokens after -- when flagging suites", async () => {
			const selective1 = registerSuiteWithTests(fsPath(helloWorldTestSelective1File));
			await getResolvedDebugConfiguration({
				args: ["--", "--name", "smoke"],
				cwd: fsPath(helloWorldFolder),
				program: fsPath(helloWorldTestSelective1File),
			});

			assert.equal(selective1.suite.isRunningWholeSuite, true);
			assert.equal(selective1.resultTest.isPotentiallyDeleted, true);
			privateApi.testModel.suiteDone("session-1", fsPath(helloWorldTestSelective1File));
			assert.equal(selective1.suite.node.children.includes(selective1.resultTest), false);
		});

		it("reruns filtered test session preserving ?line= query, fresh IDs, non-whole-suite flagging, and non-duplicated toolArgs", async () => {
			const workspaceFolder = vs.workspace.workspaceFolders?.[0];
			assert.ok(workspaceFolder);
			const testEntry = registerSuiteWithTests(fsPath(helloWorldTestMainFile));
			const expectedProgram = `${fsPath(helloWorldTestMainFile)}?line=5`;
			const testCapabilities = getPackageTestCapabilitiesForDartProject(privateApi.logger, privateApi.workspaceContext, fsPath(helloWorldFolder));
			const expectedTimeoutArgs = testCapabilities.supportsIgnoreTimeouts ? ["--ignore-timeouts"] : ["--timeout", "1d"];

			const initialResolved = await resolveWithProvider(workspaceFolder, {
				cwd: fsPath(helloWorldFolder),
				name: "Filtered Test",
				program: expectedProgram,
				request: "launch",
				toolArgs: ["--user-flag"],
				type: "dart",
			});
			assert.ok(initialResolved);
			assert.equal(initialResolved.program, expectedProgram);
			assert.equal(testEntry.suite.isRunningWholeSuite, false);
			// flagSuiteStart marks tests stale even on filtered runs, confirming suite flagging ran.
			assert.equal(testEntry.outlineTest.isStale, true);
			assert.equal(testEntry.resultTest.isStale, true);
			assert.deepStrictEqual(initialResolved.toolArgs, ["--user-flag", ...expectedTimeoutArgs]);

			const rerunConfigs: ResolvedDartDebugConfig[] = [];
			stubStartDebuggingWithResolution(rerunConfigs);
			await vs.commands.executeCommand("dart.rerunLastTestDebugSession");
			await vs.commands.executeCommand("dart.rerunLastTestDebugSession");

			assert.equal(rerunConfigs.length, 2);
			const sessionIds = new Set([
				initialResolved.dartCodeDebugSessionID,
				rerunConfigs[0].dartCodeDebugSessionID,
				rerunConfigs[1].dartCodeDebugSessionID,
			]);
			assert.equal(sessionIds.size, 3);
			for (const rerunConfig of rerunConfigs) {
				assert.equal(rerunConfig.program, expectedProgram);
				assert.equal(testEntry.suite.isRunningWholeSuite, false);
				assert.deepStrictEqual(rerunConfig.toolArgs, ["--user-flag", ...expectedTimeoutArgs]);
			}
		});
	});
});

describe("InitialLaunchJsonDebugConfigProvider (Dart)", () => {
	before("activate", () => activate(null));

	it("returns launch configs for Dart projects including nested projects", async () => {
		const configs = await privateApi.initialDebugProvider.provideDebugConfigurations!(vs.workspace.workspaceFolders![0]);

		assert.deepStrictEqual(configs, [
			{
				cwd: undefined,
				name: "hello_world",
				request: "launch",
				type: "dart",
			},
			{
				cwd: "example",
				name: "example",
				request: "launch",
				type: "dart",
			},
		]);
	});

	it("falls back to default Dart config when folder is undefined or has no projects", async () => {
		const undefinedFolderConfigs = await privateApi.initialDebugProvider.provideDebugConfigurations!(undefined);
		assert.deepStrictEqual(undefinedFolderConfigs, [
			{
				name: "Dart",
				request: "launch",
				type: "dart",
			},
		]);

		const emptyFolder = getRandomTempFolder();
		const emptyFolderConfigs = await privateApi.initialDebugProvider.provideDebugConfigurations!({
			index: 0,
			name: "empty",
			uri: vs.Uri.file(emptyFolder),
		});
		assert.deepStrictEqual(emptyFolderConfigs, [
			{
				name: "Dart",
				request: "launch",
				type: "dart",
			},
		]);
	});
});

describe("DynamicDebugConfigProvider (Dart)", () => {
	before("activate", () => activate(null));

	it("returns dynamic launch configs for Dart CLI, test, and web projects", async () => {
		// Standard Dart CLI project with nested example project and tests.
		const cliConfigs = await privateApi.dynamicDebugProvider.provideDebugConfigurations!(vs.workspace.workspaceFolders![0]);
		assert.deepStrictEqual(cliConfigs, [
			{
				cwd: undefined,
				name: "hello_world (Dart)",
				program: "bin/main.dart",
				request: "launch",
				type: "dart",
			},
			{
				cwd: undefined,
				name: "hello_world (Dart Tests)",
				program: "test",
				request: "launch",
				type: "dart",
			},
			{
				cwd: "example",
				name: "example (Dart)",
				program: "bin/main.dart",
				request: "launch",
				type: "dart",
			},
			{
				cwd: "example",
				name: "example (Dart Tests)",
				program: "test",
				request: "launch",
				type: "dart",
			},
		]);

		// Dart web project with a web/ folder.
		const webConfigs = await privateApi.dynamicDebugProvider.provideDebugConfigurations!({
			index: 0,
			name: "hello_world",
			uri: webHelloWorldFolder,
		});
		assert.deepStrictEqual(webConfigs, [
			{
				cwd: undefined,
				name: "hello_world (Dart Web)",
				program: "web",
				request: "launch",
				type: "dart",
			},
		]);

		// Undefined workspace folder returns no dynamic configurations.
		const emptyConfigs = await privateApi.dynamicDebugProvider.provideDebugConfigurations!(undefined);
		assert.deepStrictEqual(emptyConfigs, []);
	});
});
