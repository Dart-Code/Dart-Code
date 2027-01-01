import { strict as assert } from "assert";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as sinon from "sinon";
import * as vs from "vscode";
import { debugLaunchProgressId, debugTerminatingProgressId, doNotAskAgainAction, doNotShowAgainAction, moreInfoAction, widgetInspectorPage } from "../../../shared/constants";
import { IS_INSPECTING_WIDGET_CONTEXT } from "../../../shared/constants.contexts";
import { DebugOption, DebuggerType, debugOptionNames, LogCategory, LogSeverity, VmServiceExtension } from "../../../shared/enums";
import { DartToolingDaemon } from "../../../shared/services/tooling_daemon";
import { VmServiceInfo } from "../../../shared/services/tooling_daemon_services";
import { PromiseCompleter } from "../../../shared/utils";
import { fsPath, homeRelativePath, isWithinPathOrEqual } from "../../../shared/utils/fs";
import { ResolvedDartDebugConfig, resolveWithProvider, startFakeDebugSession } from "../../debug_helpers";
import { activate, currentDoc, defer, ensureArrayContainsArray, FakeQuickPick, getLaunchConfiguration, getRandomTempFolder, helloWorldExampleSubFolderMainFile, helloWorldFolder, helloWorldMainFile, helloWorldTestMainFile, myPackageThingFile, openFile, privateApi, sb, setConfigForTest, setTestContent, waitForResult } from "../../helpers";

describe("debug commands", () => {
	before("activate", () => activate());

	beforeEach("restore debug commands state", () => {
		const origDebugOption = privateApi.debugCommands.currentDebugOption;
		const origDebugOptionsText = privateApi.debugCommands.debugOptions.text;
		const origHasPromptedAboutDebugSettings = privateApi.debugCommands.hasPromptedAboutDebugSettings;
		const origSuppressFlutterWidgetErrors = privateApi.debugCommands.suppressFlutterWidgetErrors;
		defer("Restore debug commands state", () => {
			privateApi.debugCommands.currentDebugOption = origDebugOption;
			privateApi.debugCommands.debugOptions.text = origDebugOptionsText;
			privateApi.debugCommands.hasPromptedAboutDebugSettings = origHasPromptedAboutDebugSettings;
			privateApi.debugCommands.suppressFlutterWidgetErrors = origSuppressFlutterWidgetErrors;
		});
	});

	it("_dart.hotReload.withSave saves dirty files before reloading", async () => {
		const session = startFakeDebugSession({ debuggerType: DebuggerType.Dart, name: "Fake Debug Session (debug command tests)" });
		const saveAll = sb.stub(vs.workspace, "saveAll").resolves(true);

		await openFile(helloWorldMainFile);
		const doc = currentDoc();
		await setTestContent(doc.getText() + "\n// dirty");

		await vs.commands.executeCommand("_dart.hotReload.withSave");

		assert.ok(saveAll.calledOnce);
		assert.equal(session.hotReloadCount, 1);
	});

	it("dart.rerunLastDebugSession reruns the pre-setup snapshot of the most recently cached debug configuration without sharing mutable state", async () => {
		const firstDebugConfig = await getLaunchConfiguration(helloWorldMainFile);
		const lastDebugConfig = await getLaunchConfiguration(helloWorldTestMainFile, { toolArgs: ["--user-flag"] });
		const startDebugging = sb.stub(vs.debug, "startDebugging").resolves(true);

		assert.ok(firstDebugConfig);
		assert.ok(lastDebugConfig);

		await vs.commands.executeCommand("dart.rerunLastDebugSession");

		assert.ok(startDebugging.calledOnce);
		assert.deepEqual(startDebugging.firstCall.args[0], vs.workspace.workspaceFolders?.[0]);
		const passedConfig = startDebugging.firstCall.args[1] as ResolvedDartDebugConfig;
		assert.equal(passedConfig.program, fsPath(helloWorldTestMainFile));
		assert.equal(passedConfig.cwd, fsPath(helloWorldFolder));
		assert.deepStrictEqual(passedConfig.toolArgs, ["--user-flag"]);
		assert.equal(passedConfig.dartCodeDebugSessionID, undefined);
		assert.equal(passedConfig.dartSdkPath, undefined);
		assert.equal(passedConfig.debuggerType, undefined);

		// Mutating the passed config object must not leak into subsequent reruns.
		passedConfig.dartCodeDebugSessionID = "mutated-session";
		passedConfig.toolArgs?.push("--mutated");

		await vs.commands.executeCommand("dart.rerunLastDebugSession");
		assert.ok(startDebugging.calledTwice);
		const secondPassedConfig = startDebugging.secondCall.args[1] as ResolvedDartDebugConfig;
		assert.equal(secondPassedConfig.dartCodeDebugSessionID, undefined);
		assert.deepStrictEqual(secondPassedConfig.toolArgs, ["--user-flag"]);
	});

	it("dart.rerunLastTestDebugSession reruns the pre-setup snapshot of the last cached test configuration", async () => {
		const testDebugConfig = await getLaunchConfiguration(helloWorldTestMainFile, { toolArgs: ["--user-flag"] });
		const laterNonTestDebugConfig = await getLaunchConfiguration(helloWorldMainFile);
		const startDebugging = sb.stub(vs.debug, "startDebugging").resolves(true);

		assert.ok(testDebugConfig);
		assert.ok(laterNonTestDebugConfig);
		const initialTestConfig: ResolvedDartDebugConfig = testDebugConfig;
		const initialTestSessionId = initialTestConfig.dartCodeDebugSessionID;

		await vs.commands.executeCommand("dart.rerunLastTestDebugSession");

		assert.ok(startDebugging.calledOnce);
		const folder = startDebugging.firstCall.args[0];
		assert.deepEqual(folder, vs.workspace.workspaceFolders?.[0]);
		const passedConfig = startDebugging.firstCall.args[1] as ResolvedDartDebugConfig;
		assert.equal(passedConfig.program, fsPath(helloWorldTestMainFile));
		assert.equal(passedConfig.cwd, fsPath(helloWorldFolder));
		assert.deepStrictEqual(passedConfig.toolArgs, ["--user-flag"]);
		assert.equal(passedConfig.dartCodeDebugSessionID, undefined);
		assert.equal(passedConfig.dartSdkPath, undefined);

		const reResolved = await resolveWithProvider(folder, passedConfig);
		assert.ok(reResolved);
		assert.ok(reResolved.dartCodeDebugSessionID);
		assert.notEqual(reResolved.dartCodeDebugSessionID, initialTestSessionId);
		assert.ok(reResolved.toolArgs);
		ensureArrayContainsArray(reResolved.toolArgs, ["--user-flag"]);
		assert.equal(reResolved.toolArgs.filter((a) => a === "--user-flag").length, 1);
	});

	it("refreshes temporary coverage paths on rerun while preserving explicit coverageFilePath", async () => {
		const tempCoveragePath = path.join(os.tmpdir(), "coverage-initial.lcov");
		const initialResolved = await getLaunchConfiguration(helloWorldTestMainFile, {
			coverageFileIsTemporary: true,
			coverageFilePath: tempCoveragePath,
			toolArgs: ["--branch-coverage", "--coverage-path", tempCoveragePath],
		});
		assert.ok(initialResolved);
		assert.equal(initialResolved.coverageFilePath, tempCoveragePath);
		assert.equal("coverageFileIsTemporary" in initialResolved, false);

		const startDebugging = sb.stub(vs.debug, "startDebugging").resolves(true);
		await vs.commands.executeCommand("dart.rerunLastTestDebugSession");
		await vs.commands.executeCommand("dart.rerunLastDebugSession");

		assert.equal(startDebugging.callCount, 2);
		const firstRerun = startDebugging.firstCall.args[1] as ResolvedDartDebugConfig;
		const secondRerun = startDebugging.secondCall.args[1] as ResolvedDartDebugConfig;
		assert.ok(firstRerun.coverageFilePath);
		assert.ok(secondRerun.coverageFilePath);
		assert.notEqual(firstRerun.coverageFilePath, tempCoveragePath);
		assert.notEqual(secondRerun.coverageFilePath, tempCoveragePath);
		assert.notEqual(firstRerun.coverageFilePath, secondRerun.coverageFilePath);
		assert.equal(firstRerun.coverageFileIsTemporary, true);
		assert.equal(secondRerun.coverageFileIsTemporary, true);
		assert.deepStrictEqual(firstRerun.toolArgs, ["--branch-coverage", "--coverage-path", firstRerun.coverageFilePath]);
		assert.deepStrictEqual(secondRerun.toolArgs, ["--branch-coverage", "--coverage-path", secondRerun.coverageFilePath]);

		// Explicit user-supplied coverageFilePath (without coverageFileIsTemporary) must be left unchanged.
		const explicitCoveragePath = path.join(os.tmpdir(), "user-explicit.lcov");
		const explicitResolved = await getLaunchConfiguration(helloWorldTestMainFile, {
			coverageFilePath: explicitCoveragePath,
			toolArgs: ["--branch-coverage", "--coverage-path", explicitCoveragePath],
		});
		assert.ok(explicitResolved);
		startDebugging.resetHistory();
		await vs.commands.executeCommand("dart.rerunLastTestDebugSession");
		assert.ok(startDebugging.calledOnce);
		const explicitRerun = startDebugging.firstCall.args[1] as ResolvedDartDebugConfig;
		assert.equal(explicitRerun.coverageFilePath, explicitCoveragePath);
		assert.deepStrictEqual(explicitRerun.toolArgs, ["--branch-coverage", "--coverage-path", explicitCoveragePath]);
	});

	describe("dart.promptForVmService", () => {
		function ensureToolingDaemon(): Pick<DartToolingDaemon, "getVmServices"> {
			if (privateApi.toolingDaemon)
				return privateApi.toolingDaemon;

			const fakeDaemon: Pick<DartToolingDaemon, "getVmServices"> = {
				getVmServices: () => Promise.resolve(undefined),
			};
			sb.stub(privateApi.debugCommands, "toolingDaemon").value(fakeDaemon);
			return fakeDaemon;
		}

		it("falls back to showInputBox and normalizes ports when DTD cross-instance discovery is unsupported", async () => {
			sb.stub(privateApi.dartCapabilities, "supportsDtdIncludeOtherDtds").get(() => false);
			// eslint-disable-next-line @typescript-eslint/require-await -- Keep exceptions async.
			const showInputBox = sb.stub(vs.window, "showInputBox").callsFake(async (options) => {
				assert.equal(options?.ignoreFocusOut, true);
				assert.equal(options?.placeHolder, "Paste a VM Service URI or a port number");
				assert.equal(options?.prompt, "VM Service URI or port number");
				assert.equal(options?.value, "1234");
				assert.equal(options?.validateInput?.("8123"), undefined);
				assert.equal(options?.validateInput?.("ws://127.0.0.1:8123/ws"), undefined);
				assert.equal(options?.validateInput?.("HTTP://127.0.0.1:8123"), undefined);
				assert.equal(options?.validateInput?.("99999"), "Please enter a valid VM Service URI or a port number");
				assert.equal(options?.validateInput?.("ftp://127.0.0.1:8123"), "Please enter a valid VM Service URI or a port number");
				assert.equal(options?.validateInput?.("http://:"), "Please enter a valid VM Service URI or a port number");
				assert.equal(options?.validateInput?.("ws:///"), "Please enter a valid VM Service URI or a port number");
				assert.equal(options?.validateInput?.("http:///foo"), "Please enter a valid VM Service URI or a port number");
				assert.equal(options?.validateInput?.("http://127.0.0.1:99999"), "Please enter a valid VM Service URI or a port number");

				return "8123";
			});

			const result = await vs.commands.executeCommand<string | undefined>("dart.promptForVmService", "1234");

			assert.equal(result, "http://127.0.0.1:8123");
			assert.ok(showInputBox.calledOnceWithExactly(sinon.match.object));
		});

		it("falls back to showInputBox when toolingDaemon is unavailable", async () => {
			sb.stub(privateApi.dartCapabilities, "supportsDtdIncludeOtherDtds").get(() => true);
			sb.stub(privateApi.debugCommands, "toolingDaemon").value(undefined);
			const showInputBox = sb.stub(vs.window, "showInputBox").resolves("ws://127.0.0.1:8123/ws");

			const result = await vs.commands.executeCommand<string | undefined>("dart.promptForVmService");

			assert.equal(result, "ws://127.0.0.1:8123/ws");
			assert.ok(showInputBox.calledOnce);
		});

		it("groups discovered DTD VM services by workspace and attach state and returns the selected URI", async () => {
			const daemon = ensureToolingDaemon();

			sb.stub(privateApi.dartCapabilities, "supportsDtdIncludeOtherDtds").get(() => true);
			const attachedSession = startFakeDebugSession({ debuggerType: DebuggerType.Dart, id: "already-attached-session", name: "Existing App" });
			const attachedDartSession = privateApi.debugSessions.find((s) => s.session.id === attachedSession.id);
			assert.ok(attachedDartSession);
			attachedDartSession.vmServiceUri = "http://127.0.0.1:41000/abc=/";

			const externalDir = path.join(os.tmpdir(), "other_dart_app");
			const parentWorkspaceDir = path.dirname(fsPath(helloWorldFolder));
			const siblingAppDir = path.join(parentWorkspaceDir, "sibling_app");
			const subFolderDir = path.join(fsPath(helloWorldFolder), "example");
			const discoveredServices: VmServiceInfo[] = [
				{
					name: "bin/main.dart",
					uri: "ws://127.0.0.1:41001/def=/ws",
					workingDirectory: helloWorldFolder.toString(),
				},
				{
					uri: "ws://127.0.0.1:41002/ghi=/ws",
					workingDirectory: vs.Uri.file(subFolderDir).toString(),
				},
				// Matches Current Workspace via workspaceRoots when workingDirectory is outside.
				{
					name: "Root Matched App",
					uri: "ws://127.0.0.1:41005/pqr=/ws",
					workingDirectory: vs.Uri.file(externalDir).toString(),
					workspaceRoots: [helloWorldFolder.toString()],
				},
				{
					ideName: "Visual Studio Code",
					name: "Kind: Flutter - Device: Chrome - Package: other_app",
					uri: "ws://127.0.0.1:41003/jkl=/ws",
					workspaceRoots: [vs.Uri.file(externalDir).toString()],
				},
				// Sibling subproject opened under a shared parent root must stay in Other Workspaces.
				{
					ideName: "Visual Studio Code",
					name: "Sibling App",
					uri: "ws://127.0.0.1:41004/mno=/ws",
					workingDirectory: vs.Uri.file(siblingAppDir).toString(),
					workspaceRoots: [vs.Uri.file(parentWorkspaceDir).toString()],
				},
				// Non-file/relative workingDirectory is ignored so label falls back to info.uri.
				{
					uri: "ws://127.0.0.1:41006/stu=/ws",
					workingDirectory: "relative/not-a-uri",
				},
				{
					name: "Existing App",
					uri: "ws://127.0.0.1:41000/abc=/ws",
				},
				// Duplicate of the first session with http scheme should be deduplicated.
				{
					name: "Duplicate",
					uri: "http://127.0.0.1:41001/def=/",
				},
			];
			const getVmServices = sb.stub(daemon, "getVmServices").resolves(discoveredServices);
			const quickPick = new FakeQuickPick<vs.QuickPickItem & { vmServiceUri?: string }>();
			sb.stub(vs.window, "createQuickPick").returns(quickPick);

			const resultPromise = vs.commands.executeCommand<string | undefined>("dart.promptForVmService");
			await waitForResult(() => quickPick.shown && !quickPick.busy, "QuickPick did not finish loading");

			assert.ok(getVmServices.calledOnceWithExactly(true));
			assert.equal(quickPick.title, "Select VM Service");
			assert.equal(quickPick.ignoreFocusOut, true);
			assert.equal(quickPick.matchOnDescription, true);
			assert.equal(quickPick.matchOnDetail, true);

			assert.deepStrictEqual(
				quickPick.items.map((item) => ({
					description: item.description,
					detail: item.detail,
					kind: item.kind,
					label: item.label,
				})),
				[
					{ description: undefined, detail: undefined, kind: vs.QuickPickItemKind.Separator, label: "Current Workspace" },
					{ description: vs.workspace.workspaceFolders?.[0].name, detail: "ws://127.0.0.1:41001/def=/ws", kind: undefined, label: "bin/main.dart" },
					{ description: "example", detail: "ws://127.0.0.1:41002/ghi=/ws", kind: undefined, label: "example" },
					{ description: vs.workspace.workspaceFolders?.[0].name, detail: "ws://127.0.0.1:41005/pqr=/ws", kind: undefined, label: "Root Matched App" },
					{ description: undefined, detail: undefined, kind: vs.QuickPickItemKind.Separator, label: "Other Workspaces" },
					{ description: `${homeRelativePath(externalDir)} · Visual Studio Code`, detail: "ws://127.0.0.1:41003/jkl=/ws", kind: undefined, label: "Kind: Flutter - Device: Chrome - Package: other_app" },
					{ description: `${homeRelativePath(parentWorkspaceDir)} · Visual Studio Code`, detail: "ws://127.0.0.1:41004/mno=/ws", kind: undefined, label: "Sibling App" },
					{ description: undefined, detail: undefined, kind: undefined, label: "ws://127.0.0.1:41006/stu=/ws" },
					{ description: undefined, detail: undefined, kind: vs.QuickPickItemKind.Separator, label: "Already Attached" },
					{ description: "Already attached in this window", detail: "ws://127.0.0.1:41000/abc=/ws", kind: undefined, label: "$(check) Existing App" },
				],
			);

			const targetItem = quickPick.items[1];
			quickPick.selectedItems = [targetItem];
			quickPick.fireAccept();

			const result = await resultPromise;
			assert.equal(result, "ws://127.0.0.1:41001/def=/ws");
			assert.equal(quickPick.disposed, true);
		});

		it("prevents re-attaching already-attached items, warns on invalid input, and supports custom port/URI fallback", async () => {
			const daemon = ensureToolingDaemon();

			sb.stub(privateApi.dartCapabilities, "supportsDtdIncludeOtherDtds").get(() => true);
			const attachedSession = startFakeDebugSession({ debuggerType: DebuggerType.Dart, id: "already-attached-2", name: "Attached App" });
			const attachedDartSession = privateApi.debugSessions.find((s) => s.session.id === attachedSession.id);
			assert.ok(attachedDartSession);
			attachedDartSession.vmServiceUri = "ws://127.0.0.1:42000/ws";

			sb.stub(daemon, "getVmServices").resolves([
				{ name: "Local App", uri: "ws://127.0.0.1:42001/ws", workingDirectory: helloWorldFolder.toString() },
				{ name: "Attached App", uri: "ws://127.0.0.1:42000/ws" },
			]);
			const showInfo = sb.stub(vs.window, "showInformationMessage").resolves(undefined);
			const showWarning = sb.stub(vs.window, "showWarningMessage").resolves(undefined);
			const quickPick = new FakeQuickPick<vs.QuickPickItem & { vmServiceUri?: string }>();
			sb.stub(vs.window, "createQuickPick").returns(quickPick);

			const resultPromise = vs.commands.executeCommand<string | undefined>("dart.promptForVmService");
			await waitForResult(() => quickPick.shown && !quickPick.busy, "QuickPick did not finish loading");

			// Accepting an already-attached item notifies the user, clears selection, and leaves the picker open.
			const attachedItem = quickPick.items.find((i) => i.label === "$(check) Attached App");
			assert.ok(attachedItem);
			quickPick.selectedItems = [attachedItem];
			quickPick.fireAccept();
			assert.ok(showInfo.calledOnceWithExactly("Already attached to \"Attached App\"."));
			assert.equal(quickPick.selectedItems.length, 0);
			assert.equal(quickPick.disposed, false);

			// Filtering with non-URI text does not rebuild quickPick.items on each keystroke.
			const assignCountBeforeFilter = quickPick.itemsAssignCount;
			quickPick.setValue("Local");
			quickPick.setValue("Local App");
			assert.equal(quickPick.itemsAssignCount, assignCountBeforeFilter);

			// Invalid text does not produce a custom connect item, warns on Enter, and does not repeat already-attached.
			quickPick.activeItems = [];
			quickPick.setValue("ftp://127.0.0.1:8181");
			assert.equal(quickPick.items.some((i) => i.alwaysShow), false);
			quickPick.fireAccept();
			assert.ok(showWarning.calledOnceWithExactly("Please enter a valid VM Service URI or a port number"));
			assert.ok(showInfo.calledOnce);
			assert.equal(quickPick.disposed, false);

			// Entering a port appends an empty separator and Connect item after discovered items.
			quickPick.setValue("8181");
			const customSeparator = quickPick.items.at(-2);
			const customItem = quickPick.items.at(-1);
			assert.deepStrictEqual(customSeparator, { kind: vs.QuickPickItemKind.Separator, label: "" });
			assert.ok(customItem);
			assert.equal(customItem.alwaysShow, true);
			assert.equal(customItem.label, "$(plug) Connect to VM Service");
			assert.equal(customItem.detail, "http://127.0.0.1:8181");
			assert.equal(customItem.description, undefined);

			// Accepting with no selected/active item falls back to normalizing quickPick.value directly.
			quickPick.selectedItems = [];
			quickPick.activeItems = [];
			quickPick.fireAccept();

			assert.equal(await resultPromise, "http://127.0.0.1:8181");
		});

		it("supports refresh, ignores stale fetches, and handles cancel with an in-flight fetch", async () => {
			const daemon = ensureToolingDaemon();

			sb.stub(privateApi.dartCapabilities, "supportsDtdIncludeOtherDtds").get(() => true);
			const firstFetch = new PromiseCompleter<VmServiceInfo[] | undefined>();
			const secondFetch = new PromiseCompleter<VmServiceInfo[] | undefined>();
			const thirdFetch = new PromiseCompleter<VmServiceInfo[] | undefined>();
			const getVmServices = sb.stub(daemon, "getVmServices");
			getVmServices.onCall(0).returns(firstFetch.promise);
			getVmServices.onCall(1).returns(secondFetch.promise);
			getVmServices.onCall(2).returns(thirdFetch.promise);

			const quickPick = new FakeQuickPick<vs.QuickPickItem & { vmServiceUri?: string }>();
			sb.stub(vs.window, "createQuickPick").returns(quickPick);

			const firstPromptPromise = vs.commands.executeCommand<string | undefined>("dart.promptForVmService", "ws://127.0.0.1:9000/ws");
			await waitForResult(() => quickPick.shown, "QuickPick was not shown");
			assert.equal(quickPick.value, "ws://127.0.0.1:9000/ws");
			assert.equal(quickPick.items.some((i) => i.label === "$(plug) Connect to VM Service" && i.detail === "ws://127.0.0.1:9000/ws"), true);

			// Trigger refresh before firstFetch completes; firstFetch resolving later must be ignored.
			assert.equal(quickPick.buttons.length, 1);
			quickPick.fireTriggerButton(quickPick.buttons[0]);
			secondFetch.resolve([{ name: "Refreshed", uri: "ws://127.0.0.1:9100/ws" }]);
			await waitForResult(() => !quickPick.busy, "QuickPick did not clear busy after refresh");

			firstFetch.resolve([{ name: "Stale", uri: "ws://127.0.0.1:9200/ws" }]);
			await Promise.resolve();
			assert.equal(quickPick.items.some((i) => i.label === "Refreshed"), true);
			assert.equal(quickPick.items.some((i) => i.label === "Stale"), false);

			// Cancelling while a fetch is still in flight returns undefined and ignores late results.
			quickPick.fireTriggerButton(quickPick.buttons[0]);
			quickPick.hide();
			assert.equal(await firstPromptPromise, undefined);
			assert.equal(quickPick.disposed, true);
			thirdFetch.resolve([{ name: "Late", uri: "ws://127.0.0.1:9300/ws" }]);
			await Promise.resolve();
			assert.equal(quickPick.items.some((i) => i.label === "Late"), false);
		});

		it("keeps the picker usable for manual entry when getVmServices fails or returns undefined", async () => {
			const daemon = ensureToolingDaemon();

			sb.stub(privateApi.dartCapabilities, "supportsDtdIncludeOtherDtds").get(() => true);
			const getVmServices = sb.stub(daemon, "getVmServices");
			getVmServices.onCall(0).rejects(new Error("DTD error"));
			getVmServices.onCall(1).resolves(undefined);

			const quickPick = new FakeQuickPick<vs.QuickPickItem & { vmServiceUri?: string }>();
			sb.stub(vs.window, "createQuickPick").returns(quickPick);

			const resultPromise = vs.commands.executeCommand<string | undefined>("dart.promptForVmService");
			await waitForResult(() => quickPick.shown && !quickPick.busy, "QuickPick did not clear busy after getVmServices rejection");
			assert.equal(quickPick.items.length, 0);
			assert.equal(quickPick.disposed, false);

			quickPick.fireTriggerButton(quickPick.buttons[0]);
			await waitForResult(() => getVmServices.calledTwice && !quickPick.busy, "QuickPick did not clear busy after undefined result");
			assert.equal(quickPick.items.length, 0);

			quickPick.setValue("08123");
			assert.equal(quickPick.items.length, 1);
			assert.equal(quickPick.items[0].label, "$(plug) Connect to VM Service");
			assert.equal(quickPick.items[0].detail, "http://127.0.0.1:8123");
			quickPick.selectedItems = [quickPick.items[0]];
			quickPick.fireAccept();

			assert.equal(await resultPromise, "http://127.0.0.1:8123");
			assert.equal(quickPick.disposed, true);
		});

		it("keeps a matching discovered authenticated URI focused ahead of the manual fallback when typing a port in a real QuickPick", async () => {
			const daemon = ensureToolingDaemon();

			sb.stub(privateApi.dartCapabilities, "supportsDtdIncludeOtherDtds").get(() => true);
			sb.stub(daemon, "getVmServices").resolves([
				{
					name: "bin/other.dart",
					uri: "ws://127.0.0.1:41001/xyz=/ws",
					workingDirectory: helloWorldFolder.toString(),
				},
				{
					name: "bin/main.dart",
					uri: "ws://127.0.0.1:8181/abc=/ws",
					workingDirectory: helloWorldFolder.toString(),
				},
			]);

			type PickerItem = vs.QuickPickItem & { vmServiceUri?: string };
			const origCreateQuickPick = vs.window.createQuickPick.bind(vs.window);
			const capturedQuickPicks: Array<vs.QuickPick<PickerItem>> = [];
			sb.stub(vs.window, "createQuickPick").callsFake(() => {
				const qp = origCreateQuickPick<PickerItem>();
				capturedQuickPicks.push(qp);
				defer("hide quickPick", () => qp.hide());
				return qp;
			});

			async function runWithTypedValue(typedValue: string) {
				const pickIndex = capturedQuickPicks.length;
				const resultPromise = vs.commands.executeCommand<string | undefined>("dart.promptForVmService");
				await waitForResult(() => {
					const qp = capturedQuickPicks[pickIndex];
					return !!qp && !qp.busy && qp.activeItems[0]?.label === "bin/other.dart";
				}, "Real QuickPick did not load initial items");
				const qp = capturedQuickPicks[pickIndex];

				let activeEventsAfterCustom = 0;
				const activeSub = qp.onDidChangeActive(() => {
					if (qp.items.some((i) => i.alwaysShow))
						activeEventsAfterCustom++;
				});
				defer("dispose active listener", () => activeSub.dispose());

				qp.value = typedValue;
				await waitForResult(() => qp.items.some((i) => i.alwaysShow) && activeEventsAfterCustom > 0, `Real QuickPick did not update active item for "${typedValue}"`);
				const activeItem = qp.activeItems[0];

				await vs.commands.executeCommand("workbench.action.acceptSelectedQuickOpenItem");
				const result = await resultPromise;
				return { activeItem, result };
			}

			// Case 1: Typing a discovered port keeps the authenticated discovered session focused.
			const matched = await runWithTypedValue("8181");
			assert.equal(matched.activeItem?.label, "bin/main.dart");
			assert.equal(matched.activeItem?.detail, "ws://127.0.0.1:8181/abc=/ws");
			assert.equal(matched.result, "ws://127.0.0.1:8181/abc=/ws");

			// Case 2: Typing an unmatched port focuses the manual Connect to VM Service fallback.
			const unmatched = await runWithTypedValue("9999");
			assert.equal(unmatched.activeItem?.label, "$(plug) Connect to VM Service");
			assert.equal(unmatched.activeItem?.detail, "http://127.0.0.1:9999");
			assert.equal(unmatched.result, "http://127.0.0.1:9999");
		});

		it("prefixes relative paths in multi-root workspaces and applies fallback labels", async () => {
			const daemon = ensureToolingDaemon();

			sb.stub(privateApi.dartCapabilities, "supportsDtdIncludeOtherDtds").get(() => true);
			const secondFolderDir = path.join(os.tmpdir(), "app_two");
			const subFolderDir = path.join(fsPath(helloWorldFolder), "example");
			sb.stub(vs.workspace, "workspaceFolders").value([
				{ index: 0, name: "app_one", uri: helloWorldFolder },
				{ index: 1, name: "app_two", uri: vs.Uri.file(secondFolderDir) },
			]);

			const attachedNamedSession = startFakeDebugSession({ debuggerType: DebuggerType.Dart, id: "multi-root-attached-named", name: "Fallback Session" });
			const attachedNamedDartSession = privateApi.debugSessions.find((s) => s.session.id === attachedNamedSession.id);
			assert.ok(attachedNamedDartSession);
			attachedNamedDartSession.vmServiceUri = "ws://127.0.0.1:43004/ws";

			const attachedUnnamedSession = startFakeDebugSession({ debuggerType: DebuggerType.Dart, id: "multi-root-attached-unnamed", name: "   " });
			const attachedUnnamedDartSession = privateApi.debugSessions.find((s) => s.session.id === attachedUnnamedSession.id);
			assert.ok(attachedUnnamedDartSession);
			attachedUnnamedDartSession.vmServiceUri = "ws://127.0.0.1:43005/ws";

			sb.stub(daemon, "getVmServices").resolves([
				{
					name: "Subfolder App",
					uri: "ws://127.0.0.1:43001/ws",
					workingDirectory: vs.Uri.file(subFolderDir).toString(),
				},
				{
					name: "Root App",
					uri: "ws://127.0.0.1:43002/ws",
					workingDirectory: helloWorldFolder.toString(),
				},
				{
					uri: "ws://127.0.0.1:43003/ws",
					workspaceRoots: [vs.Uri.file(secondFolderDir).toString()],
				},
				{
					uri: "ws://127.0.0.1:43004/ws",
				},
				{
					uri: "ws://127.0.0.1:43005/ws",
				},
			]);

			const quickPick = new FakeQuickPick<vs.QuickPickItem & { vmServiceUri?: string }>();
			sb.stub(vs.window, "createQuickPick").returns(quickPick);

			const resultPromise = vs.commands.executeCommand<string | undefined>("dart.promptForVmService");
			await waitForResult(() => quickPick.shown && !quickPick.busy, "QuickPick did not finish loading");

			assert.deepStrictEqual(
				quickPick.items.map((item) => ({
					description: item.description,
					detail: item.detail,
					kind: item.kind,
					label: item.label,
				})),
				[
					{ description: undefined, detail: undefined, kind: vs.QuickPickItemKind.Separator, label: "Current Workspace" },
					{ description: path.join("app_one", "example"), detail: "ws://127.0.0.1:43001/ws", kind: undefined, label: "Subfolder App" },
					{ description: "app_one", detail: "ws://127.0.0.1:43002/ws", kind: undefined, label: "Root App" },
					{ description: "app_two", detail: "ws://127.0.0.1:43003/ws", kind: undefined, label: path.basename(secondFolderDir) },
					{ description: undefined, detail: undefined, kind: vs.QuickPickItemKind.Separator, label: "Already Attached" },
					{ description: "Already attached in this window", detail: "ws://127.0.0.1:43004/ws", kind: undefined, label: "$(check) Fallback Session" },
					{ description: "Already attached in this window", detail: undefined, kind: undefined, label: "$(check) ws://127.0.0.1:43005/ws" },
				],
			);

			quickPick.hide();
			assert.equal(await resultPromise, undefined);
			assert.equal(quickPick.disposed, true);
		});
	});

	it("dart.attach starts debugging with DebuggerType.Dart", async () => {
		const startDebugging = sb.stub(vs.debug, "startDebugging").resolves(true);

		await vs.commands.executeCommand("dart.attach");

		assert.ok(startDebugging.calledOnce);
		assert.equal(startDebugging.firstCall.args[0], undefined);
		assert.deepEqual(startDebugging.firstCall.args[1], {
			debuggerType: DebuggerType.Dart,
			name: "Dart: Attach to Process",
			request: "attach",
			type: "dart",
		});
	});

	it("createLaunchConfiguration adds a workspace-folder launch config for nested projects", async () => {
		const update = sb.stub().resolves();
		const inspect = sb.stub().returns({
			workspaceFolderValue: [{ name: "Existing", request: "launch", type: "dart" }],
			workspaceValue: undefined,
		});
		const openTextDocument = sb.stub(vs.workspace, "openTextDocument").resolves({});
		const showTextDocument = sb.stub(vs.window, "showTextDocument").resolves(undefined);
		sb.stub(vs.workspace, "getConfiguration").withArgs("launch", sinon.match.any).returns({
			inspect,
			update,
		} as unknown as vs.WorkspaceConfiguration);

		await vs.commands.executeCommand("dart.createLaunchConfiguration", helloWorldExampleSubFolderMainFile);

		assert.ok(update.calledOnce);
		assert.equal(update.firstCall.args[0], "configurations");
		assert.deepEqual(update.firstCall.args[1], [
			{ name: "Existing", request: "launch", type: "dart" },
			{
				cwd: "example",
				name: `Dart (${path.join("bin", "main.dart")})`,
				program: path.join("bin", "main.dart"),
				request: "launch",
				type: "dart",
			},
		]);
		assert.equal(update.firstCall.args[2], vs.ConfigurationTarget.WorkspaceFolder);
		assert.ok(openTextDocument.calledOnceWithExactly(path.join(fsPath(helloWorldFolder), ".vscode", "launch.json")));
		assert.ok(showTextDocument.calledOnce);
	});

	it("getDebugSession returns undefined when there are no active sessions", async () => {
		const showQuickPick = sb.stub(vs.window, "showQuickPick");

		const session = await privateApi.debugCommands.getDebugSession();

		assert.equal(session, undefined);
		assert.equal(showQuickPick.called, false);
	});

	it("getDebugSession returns the only active session without prompting", async () => {
		const fakeSession = startFakeDebugSession({ debuggerType: DebuggerType.Dart, id: "single-session", name: "Single Session" });
		const showQuickPick = sb.stub(vs.window, "showQuickPick");

		const session = await privateApi.debugCommands.getDebugSession();

		assert.equal(session?.session, fakeSession);
		assert.equal(showQuickPick.called, false);
	});

	it("getDebugSession prompts when multiple sessions are active", async () => {
		const firstSession = startFakeDebugSession({ debuggerType: DebuggerType.Dart, id: "session-1", name: "First Session" });
		const secondSession = startFakeDebugSession({ debuggerType: DebuggerType.Flutter, id: "session-2", name: "Second Session" });
		// eslint-disable-next-line @typescript-eslint/require-await -- Keep exceptions async.
		const showQuickPick = sb.stub(vs.window, "showQuickPick").callsFake(async (items, options?: vs.QuickPickOptions) => {
			const sessionItems = items as Array<{ session: unknown }> | undefined;
			assert.equal(options?.placeHolder, "Which debug session?");
			assert.equal(sessionItems?.length, 2);
			return sessionItems?.[1];
		});

		const session = await privateApi.debugCommands.getDebugSession();

		assert.equal(session?.session, secondSession);
		assert.ok(showQuickPick.calledOnce);
		assert.notEqual(firstSession.id, secondSession.id);
	});

	it("_dart.toggleDebugOptions rotates through the debug options", async () => {
		const applyNewDebugOption = sb.stub(privateApi.debugCommands, "applyNewDebugOption");

		privateApi.debugCommands.currentDebugOption = DebugOption.MyCode;

		await vs.commands.executeCommand("_dart.toggleDebugOptions");
		assert.equal(privateApi.debugCommands.currentDebugOption, DebugOption.MyCodePackages);

		await vs.commands.executeCommand("_dart.toggleDebugOptions");
		assert.equal(privateApi.debugCommands.currentDebugOption, DebugOption.MyCodePackagesSdk);

		await vs.commands.executeCommand("_dart.toggleDebugOptions");
		assert.equal(privateApi.debugCommands.currentDebugOption, DebugOption.MyCode);

		assert.equal(applyNewDebugOption.callCount, 3);
	});

	it("handleBreakpointChange offers to debug all code for external Dart breakpoints", async () => {
		privateApi.debugCommands.hasPromptedAboutDebugSettings = false;

		const applyNewDebugOption = sb.stub(privateApi.debugCommands, "applyNewDebugOption");
		const showWarningMessage = sb.stub(vs.window, "showWarningMessage").resolves("Debug all code");
		const breakpoint = new vs.SourceBreakpoint(new vs.Location(myPackageThingFile, new vs.Position(0, 0)), true);

		privateApi.debugCommands.currentDebugOption = DebugOption.MyCode;
		privateApi.debugCommands.handleBreakpointChange({
			added: [breakpoint],
			changed: [],
			removed: [],
		});

		await Promise.resolve();

		assert.ok(showWarningMessage.calledOnce);
		assert.equal(privateApi.debugCommands.currentDebugOption, DebugOption.MyCodePackagesSdk);
		assert.ok(applyNewDebugOption.calledOnce);
	});

	it("handleBreakpointChange does not prompt if already prompted", async () => {
		privateApi.debugCommands.hasPromptedAboutDebugSettings = true;

		const applyNewDebugOption = sb.stub(privateApi.debugCommands, "applyNewDebugOption");
		const showWarningMessage = sb.stub(vs.window, "showWarningMessage").resolves("Debug all code");
		const breakpoint = new vs.SourceBreakpoint(new vs.Location(myPackageThingFile, new vs.Position(0, 0)), true);

		privateApi.debugCommands.currentDebugOption = DebugOption.MyCode;
		privateApi.debugCommands.handleBreakpointChange({
			added: [breakpoint],
			changed: [],
			removed: [],
		});

		await Promise.resolve();

		assert.ok(showWarningMessage.notCalled);
		assert.equal(privateApi.debugCommands.currentDebugOption, DebugOption.MyCode);
		assert.ok(applyNewDebugOption.notCalled);
	});

	it("applyNewDebugOption updates status bar, config, and active debug sessions", async () => {
		const session = startFakeDebugSession({ debuggerType: DebuggerType.Dart, id: "opt-session", name: "Opt Session" });
		const customRequest = sb.spy(session, "customRequest");

		await setConfigForTest("dart", "debugExternalPackageLibraries", false);
		await setConfigForTest("dart", "debugSdkLibraries", false);

		privateApi.debugCommands.currentDebugOption = DebugOption.MyCodePackages;
		privateApi.debugCommands.applyNewDebugOption();
		assert.equal(privateApi.debugCommands.debugOptions.text, `Debug ${debugOptionNames[DebugOption.MyCodePackages]}`);
		assert.ok(customRequest.calledOnceWithExactly("updateDebugOptions", {
			debugExternalPackageLibraries: true,
			debugSdkLibraries: false,
		}));
		await waitForResult(() => vs.workspace.getConfiguration("dart").get("debugExternalPackageLibraries") === true && vs.workspace.getConfiguration("dart").get("debugSdkLibraries") === false);

		customRequest.resetHistory();
		privateApi.debugCommands.currentDebugOption = DebugOption.MyCodeSdk;
		privateApi.debugCommands.applyNewDebugOption();
		assert.equal(privateApi.debugCommands.debugOptions.text, `Debug ${debugOptionNames[DebugOption.MyCodeSdk]}`);
		assert.ok(customRequest.calledOnceWithExactly("updateDebugOptions", {
			debugExternalPackageLibraries: false,
			debugSdkLibraries: true,
		}));
		await waitForResult(() => vs.workspace.getConfiguration("dart").get("debugExternalPackageLibraries") === false && vs.workspace.getConfiguration("dart").get("debugSdkLibraries") === true);

		customRequest.resetHistory();
		privateApi.debugCommands.currentDebugOption = DebugOption.MyCodePackagesSdk;
		privateApi.debugCommands.applyNewDebugOption();
		assert.equal(privateApi.debugCommands.debugOptions.text, `Debug ${debugOptionNames[DebugOption.MyCodePackagesSdk]}`);
		assert.ok(customRequest.calledOnceWithExactly("updateDebugOptions", {
			debugExternalPackageLibraries: true,
			debugSdkLibraries: true,
		}));
		await waitForResult(() => vs.workspace.getConfiguration("dart").get("debugExternalPackageLibraries") === true && vs.workspace.getConfiguration("dart").get("debugSdkLibraries") === true);
	});

	it("setSendLogsToClient sends updateSendLogsToClient only to sessions without sendLogsToClient", async () => {
		const sessionWithoutLogs = startFakeDebugSession({ debuggerType: DebuggerType.Dart, id: "no-logs", name: "No Logs" });
		const sessionWithLogs = startFakeDebugSession({ debuggerType: DebuggerType.Dart, id: "with-logs", name: "With Logs" });
		sessionWithLogs.configuration.sendLogsToClient = true;

		const spyWithout = sb.stub(sessionWithoutLogs, "customRequest").resolves();
		const spyWith = sb.stub(sessionWithLogs, "customRequest").resolves();

		privateApi.debugCommands.setSendLogsToClient(true);
		await waitForResult(() => spyWithout.calledOnce);

		assert.ok(spyWithout.calledOnceWithExactly("updateSendLogsToClient", { enabled: true }));
		assert.ok(spyWith.notCalled);

		// Also verify it swallows errors when older SDKs reject.
		spyWithout.resetHistory();
		spyWithout.rejects(new Error("Unsupported"));
		privateApi.debugCommands.setSendLogsToClient(false);
		await waitForResult(() => spyWithout.calledOnce);
		assert.ok(spyWithout.calledOnceWithExactly("updateSendLogsToClient", { enabled: false }));
	});

	describe("handleCustomEvent", () => {
		it("dart.log preserves explicit category and falls back based on [VM] prefix", () => {
			const session = startFakeDebugSession({ debuggerType: DebuggerType.Dart, name: "Fake Session" });
			const logInfo = sb.spy(privateApi.logger, "info");
			const logWarn = sb.spy(privateApi.logger, "warn");
			const logError = sb.spy(privateApi.logger, "error");

			// Explicit categories (including 0 / General) should be preserved.
			privateApi.debugCommands.handleDebugSessionCustomEvent({
				body: { category: LogCategory.General, message: "general msg", severity: LogSeverity.Info },
				event: "dart.log",
				session,
			});
			assert.ok(logInfo.calledWithExactly("[Fake Session] general msg", LogCategory.General));

			privateApi.debugCommands.handleDebugSessionCustomEvent({
				body: { category: LogCategory.DAP, message: "warn msg", severity: LogSeverity.Warn },
				event: "dart.log",
				session,
			});
			assert.ok(logWarn.calledWithExactly("[Fake Session] warn msg", LogCategory.DAP));

			privateApi.debugCommands.handleDebugSessionCustomEvent({
				body: { category: LogCategory.WebDaemon, message: "error msg", severity: LogSeverity.Error },
				event: "dart.log",
				session,
			});
			assert.ok(logError.calledWithExactly("[Fake Session] error msg", LogCategory.WebDaemon));

			// Omitted category falls back to VmService for [VM] messages and DAP otherwise; omitted severity defaults to info.
			privateApi.debugCommands.handleDebugSessionCustomEvent({
				body: { message: "[VM] vm msg" },
				event: "dart.log",
				session,
			});
			assert.ok(logInfo.calledWithExactly("[Fake Session] [VM] vm msg", LogCategory.VmService));

			privateApi.debugCommands.handleDebugSessionCustomEvent({
				body: { message: "dap msg" },
				event: "dart.log",
				session,
			});
			assert.ok(logInfo.calledWithExactly("[Fake Session] dap msg", LogCategory.DAP));
		});
	});

	describe("handleCustomEventWithSession", () => {
		it("dart.webLaunchUrl opens URL in browser when not launched and not suppressed, and logs on error", async () => {
			const session = startFakeDebugSession({ debuggerType: DebuggerType.Web, id: "web-session" });
			const openInBrowser = sb.stub(privateApi.envUtils, "openInBrowser").resolves(true);
			const logError = sb.spy(privateApi.logger, "error");

			// Normal launch.
			privateApi.debugCommands.handleDebugSessionCustomEvent({
				body: { launched: false, url: "http://localhost:8080" },
				event: "dart.webLaunchUrl",
				session,
			});
			await waitForResult(() => openInBrowser.calledOnce);
			assert.ok(openInBrowser.calledOnceWithExactly("http://localhost:8080", sinon.match.any));

			// Already launched -> ignored.
			openInBrowser.resetHistory();
			privateApi.debugCommands.handleDebugSessionCustomEvent({
				body: { launched: true, url: "http://localhost:8080" },
				event: "dart.webLaunchUrl",
				session,
			});
			await Promise.resolve();
			assert.ok(openInBrowser.notCalled);

			// Suppressed -> ignored.
			session.configuration.suppressWebServerDeviceBrowserLaunch = true;
			privateApi.debugCommands.handleDebugSessionCustomEvent({
				body: { launched: false, url: "http://localhost:8080" },
				event: "dart.webLaunchUrl",
				session,
			});
			await Promise.resolve();
			assert.ok(openInBrowser.notCalled);
			session.configuration.suppressWebServerDeviceBrowserLaunch = false;

			// Rejects -> logs error.
			openInBrowser.rejects(new Error("Browser failed"));
			privateApi.debugCommands.handleDebugSessionCustomEvent({
				body: { launched: false, url: "http://localhost:8080/fail" },
				event: "dart.webLaunchUrl",
				session,
			});
			await waitForResult(() => logError.calledWith("Failed to launch URL from Flutter app.webLaunchUrl event: http://localhost:8080/fail"));
		});

		it("dart.exposeUrl exposes URL and sends exposeUrlResponse, falling back on error", async () => {
			const session = startFakeDebugSession({ debuggerType: DebuggerType.Dart, id: "expose-session" });
			const exposeUrl = sb.stub(privateApi.envUtils, "exposeUrl").resolves("https://exposed.example.com/");
			const customRequest = sb.spy(session, "customRequest");
			const logError = sb.spy(privateApi.logger, "error");

			privateApi.debugCommands.handleDebugSessionCustomEvent({
				body: { url: "http://localhost:8080/" },
				event: "dart.exposeUrl",
				session,
			});
			await waitForResult(() => customRequest.calledOnce);
			assert.ok(exposeUrl.calledOnceWithExactly("http://localhost:8080/", sinon.match.any));
			assert.ok(customRequest.calledOnceWithExactly("exposeUrlResponse", {
				exposedUrl: "https://exposed.example.com/",
				originalUrl: "http://localhost:8080/",
			}));

			// Fallback on error.
			exposeUrl.resetHistory();
			customRequest.resetHistory();
			exposeUrl.rejects(new Error("Expose error"));
			privateApi.debugCommands.handleDebugSessionCustomEvent({
				body: { url: "http://localhost:8081/" },
				event: "dart.exposeUrl",
				session,
			});
			await waitForResult(() => customRequest.calledOnce);
			assert.ok(logError.calledWithMatch("Failed to expose URL http://localhost:8081/: Error: Expose error"));
			assert.ok(customRequest.calledOnceWithExactly("exposeUrlResponse", {
				exposedUrl: "http://localhost:8081/",
				originalUrl: "http://localhost:8081/",
			}));
		});

		it("flutter.forwardedEvent (app.webLaunchUrl) opens URL when not launched and not suppressed", async () => {
			const session = startFakeDebugSession({ debuggerType: DebuggerType.Flutter, id: "flutter-web-session" });
			const openInBrowser = sb.stub(privateApi.envUtils, "openInBrowser").resolves(true);
			const logError = sb.spy(privateApi.logger, "error");

			privateApi.debugCommands.handleDebugSessionCustomEvent({
				body: {
					event: "app.webLaunchUrl",
					params: { launched: false, url: "http://localhost:9090" },
				},
				event: "flutter.forwardedEvent",
				session,
			});
			await waitForResult(() => openInBrowser.calledOnce);
			assert.ok(openInBrowser.calledOnceWithExactly("http://localhost:9090", sinon.match.any));

			// Rejects -> logs error.
			openInBrowser.rejects(new Error("Browser failed"));
			privateApi.debugCommands.handleDebugSessionCustomEvent({
				body: {
					event: "app.webLaunchUrl",
					params: { launched: false, url: "http://localhost:9090/fail" },
				},
				event: "flutter.forwardedEvent",
				session,
			});
			await waitForResult(() => logError.calledWith("Failed to launch URL from Flutter app.webLaunchUrl event: http://localhost:9090/fail"));
		});

		it("flutter.forwardedEvent (app.warning) handles missing fields, do-not-show, More Info, and Do Not Show Again", async () => {
			const session = startFakeDebugSession({ debuggerType: DebuggerType.Flutter, id: "flutter-warn-session" });
			const logWarn = sb.spy(privateApi.logger, "warn");
			const logError = sb.spy(privateApi.logger, "error");
			const showWarningMessage = sb.stub(vs.window, "showWarningMessage");
			const openInBrowser = sb.stub(privateApi.envUtils, "openInBrowser").resolves(true);
			const warningId = "test-warning-id";

			privateApi.context.globalState.setAppWarningDoNotShow(warningId, undefined);
			defer("Reset warning state", () => privateApi.context.globalState.setAppWarningDoNotShow(warningId, undefined));

			// Missing warningId or warning text.
			privateApi.debugCommands.handleDebugSessionCustomEvent({
				body: {
					event: "app.warning",
					params: { warningId: "" },
				},
				event: "flutter.forwardedEvent",
				session,
			});
			await waitForResult(() => logWarn.calledWithMatch("Received app.warning event with missing 'warningId' or 'warning' fields"));
			assert.ok(showWarningMessage.notCalled);

			// Prompt with URL and select "More Info".
			showWarningMessage.resolves(moreInfoAction);
			privateApi.debugCommands.handleDebugSessionCustomEvent({
				body: {
					event: "app.warning",
					params: { url: "https://flutter.dev/warn", warning: "Something is wrong", warningId },
				},
				event: "flutter.forwardedEvent",
				session,
			});
			await waitForResult(() => openInBrowser.calledOnce);
			assert.ok(showWarningMessage.calledOnceWithExactly("Something is wrong", moreInfoAction, doNotShowAgainAction));
			assert.ok(openInBrowser.calledOnceWithExactly("https://flutter.dev/warn", sinon.match.any));

			// "More Info" when openInBrowser rejects.
			showWarningMessage.resetHistory();
			openInBrowser.rejects(new Error("Browser failed"));
			privateApi.debugCommands.handleDebugSessionCustomEvent({
				body: {
					event: "app.warning",
					params: { url: "https://flutter.dev/warn", warning: "Something is wrong", warningId },
				},
				event: "flutter.forwardedEvent",
				session,
			});
			await waitForResult(() => logError.calledWithMatch("Failed to launch URL from Flutter app.warning event: https://flutter.dev/warn"));

			// Prompt without URL and select "Do Not Show Again".
			showWarningMessage.resetHistory();
			showWarningMessage.resolves(doNotShowAgainAction);
			privateApi.debugCommands.handleDebugSessionCustomEvent({
				body: {
					event: "app.warning",
					params: { warning: "No URL warning", warningId },
				},
				event: "flutter.forwardedEvent",
				session,
			});
			await waitForResult(() => privateApi.context.globalState.getAppWarningDoNotShow(warningId) === true);
			assert.ok(showWarningMessage.calledOnceWithExactly("No URL warning", doNotShowAgainAction));

			// Subsequent warning with same warningId is skipped.
			showWarningMessage.resetHistory();
			privateApi.debugCommands.handleDebugSessionCustomEvent({
				body: {
					event: "app.warning",
					params: { warning: "Should be skipped", warningId },
				},
				event: "flutter.forwardedEvent",
				session,
			});
			await Promise.resolve();
			assert.ok(showWarningMessage.notCalled);
		});

		it("flutter.forwardedRequest (app.exposeUrl) exposes URL and sends response", async () => {
			const session = startFakeDebugSession({ debuggerType: DebuggerType.Flutter, id: "flutter-expose-session" });
			const exposeUrl = sb.stub(privateApi.envUtils, "exposeUrl").resolves("https://exposed-flutter.example.com/");
			const customRequest = sb.spy(session, "customRequest");
			const logError = sb.spy(privateApi.logger, "error");

			privateApi.debugCommands.handleDebugSessionCustomEvent({
				body: {
					id: "req-1",
					method: "app.exposeUrl",
					params: { url: "http://localhost:8080/" },
				},
				event: "flutter.forwardedRequest",
				session,
			});
			await waitForResult(() => customRequest.calledOnce);
			assert.ok(exposeUrl.calledOnceWithExactly("http://localhost:8080/", sinon.match.any));
			assert.ok(customRequest.calledOnceWithExactly("flutter.sendForwardedRequestResponse", {
				error: undefined,
				id: "req-1",
				result: { url: "https://exposed-flutter.example.com/" },
			}));

			// Fallback to originalUrl on error.
			exposeUrl.resetHistory();
			customRequest.resetHistory();
			exposeUrl.rejects(new Error("Expose failed"));
			privateApi.debugCommands.handleDebugSessionCustomEvent({
				body: {
					id: "req-2",
					method: "app.exposeUrl",
					params: { url: "http://localhost:8082/" },
				},
				event: "flutter.forwardedRequest",
				session,
			});
			await waitForResult(() => customRequest.calledOnce);
			assert.ok(logError.calledWithMatch("Failed to expose URL http://localhost:8082/: Error: Expose failed"));
			assert.ok(customRequest.calledOnceWithExactly("flutter.sendForwardedRequestResponse", {
				error: undefined,
				id: "req-2",
				result: { url: "http://localhost:8082/" },
			}));
		});

		it("dart.progressStart, dart.progressUpdate, and dart.progressEnd manage progress and collapse overlapping reloads/restarts", async () => {
			const session = startFakeDebugSession({ debuggerType: DebuggerType.Flutter, id: "progress-session" });
			const dartSession = privateApi.debugSessions.find((s) => s.session.id === session.id)!;
			const withProgress = sb.spy(vs.window, "withProgress");

			// Start terminating progress, then launch progress (which should complete terminating progress).
			privateApi.debugCommands.handleDebugSessionCustomEvent({
				body: { message: "Terminating...", progressId: debugTerminatingProgressId, title: "Dart" },
				event: "dart.progressStart",
				session,
			});
			const terminatingProgress = dartSession.progress[debugTerminatingProgressId];
			assert.ok(terminatingProgress);
			assert.equal(terminatingProgress.isComplete, false);

			privateApi.debugCommands.handleDebugSessionCustomEvent({
				body: { message: "Launching...", progressId: debugLaunchProgressId, title: "Dart" },
				event: "dart.progressStart",
				session,
			});
			assert.equal(terminatingProgress.isComplete, true);
			assert.equal(dartSession.progress[debugTerminatingProgressId], undefined);
			assert.ok(dartSession.progress[debugLaunchProgressId]);

			// Update and end launch progress (without message for fast completion).
			privateApi.debugCommands.handleDebugSessionCustomEvent({
				body: { message: "Almost done...", progressId: debugLaunchProgressId },
				event: "dart.progressUpdate",
				session,
			});
			privateApi.debugCommands.handleDebugSessionCustomEvent({
				body: { progressId: debugLaunchProgressId },
				event: "dart.progressEnd",
				session,
			});
			assert.equal(dartSession.progress[debugLaunchProgressId], undefined);

			// Overlapping hot-reload progress notifications should collapse.
			withProgress.resetHistory();
			privateApi.debugCommands.handleDebugSessionCustomEvent({
				body: { message: "Reloading 1...", progressId: "hotReload_1", title: "Flutter" },
				event: "dart.progressStart",
				session,
			});
			assert.equal(withProgress.callCount, 1);
			const reloadProgress1 = dartSession.progress.hotReload_1;
			assert.ok(reloadProgress1);

			privateApi.debugCommands.handleDebugSessionCustomEvent({
				body: { message: "Reloading 2...", progressId: "hotReload_2", title: "Flutter" },
				event: "dart.progressStart",
				session,
			});
			// Should not call withProgress again, and should reassign progressId.
			assert.equal(withProgress.callCount, 1);
			assert.equal(dartSession.progress.hotReload_1, undefined);
			assert.equal(dartSession.progress.hotReload_2, reloadProgress1);

			// Starting a hot reload with the same progressId completes the previous one and starts a fresh notification.
			privateApi.debugCommands.handleDebugSessionCustomEvent({
				body: { message: "Reloading 2 again...", progressId: "hotReload_2", title: "Flutter" },
				event: "dart.progressStart",
				session,
			});
			assert.equal(reloadProgress1.isComplete, true);
			assert.equal(withProgress.callCount, 2);
			const reloadProgress2 = dartSession.progress.hotReload_2;
			assert.ok(reloadProgress2);
			assert.notStrictEqual(reloadProgress2, reloadProgress1);

			privateApi.debugCommands.handleDebugSessionCustomEvent({
				body: { progressId: "hotReload_2" },
				event: "dart.progressEnd",
				session,
			});
			assert.equal(reloadProgress2.isComplete, true);

			// Overlapping hot-restart progress notifications should collapse.
			withProgress.resetHistory();
			privateApi.debugCommands.handleDebugSessionCustomEvent({
				body: { message: "Restarting 1...", progressId: "hotRestart_1", title: "Flutter" },
				event: "dart.progressStart",
				session,
			});
			assert.equal(withProgress.callCount, 1);
			const restartProgress1 = dartSession.progress.hotRestart_1;
			assert.ok(restartProgress1);

			privateApi.debugCommands.handleDebugSessionCustomEvent({
				body: { message: "Restarting 2...", progressId: "hotRestart_2", title: "Flutter" },
				event: "dart.progressStart",
				session,
			});
			assert.equal(withProgress.callCount, 1);
			assert.equal(dartSession.progress.hotRestart_1, undefined);
			assert.equal(dartSession.progress.hotRestart_2, restartProgress1);

			// End with a final message.
			privateApi.debugCommands.handleDebugSessionCustomEvent({
				body: { message: "Restarted!", progressId: "hotRestart_2" },
				event: "dart.progressEnd",
				session,
			});
			await waitForResult(() => restartProgress1.isComplete);
		});

		it("dart.flutter.widgetErrorInspectData and dart.flutter.devToolsDeepLink handle suppression, Inspect Widget, and Do Not Ask Again", async () => {
			const session = startFakeDebugSession({ debuggerType: DebuggerType.Flutter, id: "widget-error-session" });
			const dartSession = Object.assign(privateApi.debugSessions.find((s) => s.session.id === session.id)!, {
				vmServiceUri: "ws://127.0.0.1:8123/ws",
			});

			const showWarningMessage = sb.stub(vs.window, "showWarningMessage");
			const spawnDevTools = sb.stub(privateApi.devTools, "spawn").resolves(undefined);
			const logError = sb.spy(privateApi.logger, "error");
			const devtoolsUrlSpy = sb.spy(() => Promise.resolve("http://127.0.0.1:9100"));
			sb.stub(privateApi.devTools, "devtoolsUrl").get(devtoolsUrlSpy);

			await setConfigForTest("dart", "showInspectorNotificationsForWidgetErrors", true);

			// Suppressed when suppressFlutterWidgetErrors is true.
			privateApi.debugCommands.suppressFlutterWidgetErrors = true;
			privateApi.debugCommands.handleDebugSessionCustomEvent({
				body: {
					devToolsUrl: "http://127.0.0.1:9100",
					errorDescription: "Legacy overflow error",
					inspectorReference: "legacy-ref-1",
				},
				event: "dart.flutter.widgetErrorInspectData",
				session,
			});
			privateApi.debugCommands.handleDebugSessionCustomEvent({
				body: {
					deepLinkUrl: "http://example.org/#/inspector?uri&inspectorRef=inspector-0",
					summary: "Overflow error",
				},
				event: "dart.flutter.devToolsDeepLink",
				session,
			});
			await Promise.resolve();
			assert.ok(showWarningMessage.notCalled);
			privateApi.debugCommands.suppressFlutterWidgetErrors = false;

			// Ignored when devToolsUrl does not match.
			privateApi.debugCommands.handleDebugSessionCustomEvent({
				body: {
					devToolsUrl: "http://127.0.0.1:9999",
					errorDescription: "Legacy overflow error",
					inspectorReference: "legacy-ref-1",
				},
				event: "dart.flutter.widgetErrorInspectData",
				session,
			});
			await Promise.resolve();
			assert.ok(showWarningMessage.notCalled);

			// Legacy dart.flutter.widgetErrorInspectData: Inspect Widget.
			showWarningMessage.resolves("Inspect Widget");
			privateApi.debugCommands.handleDebugSessionCustomEvent({
				body: {
					devToolsUrl: "http://127.0.0.1:9100",
					errorDescription: "Legacy overflow error",
					inspectorReference: "legacy-ref-1",
				},
				event: "dart.flutter.widgetErrorInspectData",
				session,
			});
			await waitForResult(() => spawnDevTools.calledOnce && !privateApi.debugCommands.suppressFlutterWidgetErrors);
			assert.ok(showWarningMessage.calledOnceWithExactly("Legacy overflow error", "Inspect Widget", doNotAskAgainAction));
			assert.ok(spawnDevTools.calledOnceWithExactly(
				dartSession,
				{ inspectorRef: "legacy-ref-1", pageId: widgetInspectorPage.id },
				true,
			));

			// Legacy dart.flutter.widgetErrorInspectData: Do Not Ask Again.
			showWarningMessage.resetHistory();
			showWarningMessage.resolves(doNotAskAgainAction);
			privateApi.debugCommands.handleDebugSessionCustomEvent({
				body: {
					devToolsUrl: "http://127.0.0.1:9100",
					errorDescription: "Legacy overflow error 2",
					inspectorReference: "legacy-ref-2",
				},
				event: "dart.flutter.widgetErrorInspectData",
				session,
			});
			await waitForResult(() => vs.workspace.getConfiguration("dart").get("showInspectorNotificationsForWidgetErrors") === false && !privateApi.debugCommands.suppressFlutterWidgetErrors);
			assert.ok(showWarningMessage.calledOnce);

			await setConfigForTest("dart", "showInspectorNotificationsForWidgetErrors", true);

			// New dart.flutter.devToolsDeepLink: Inspect Widget with valid deepLinkUrl.
			showWarningMessage.resetHistory();
			spawnDevTools.resetHistory();
			showWarningMessage.resolves("Inspect Widget");
			privateApi.debugCommands.handleDebugSessionCustomEvent({
				body: {
					deepLinkUrl: "http://example.org/#/inspector?uri&inspectorRef=inspector-0",
					summary: "A RenderFlex overflowed",
				},
				event: "dart.flutter.devToolsDeepLink",
				session,
			});
			await waitForResult(() => spawnDevTools.calledOnce && !privateApi.debugCommands.suppressFlutterWidgetErrors);
			assert.ok(showWarningMessage.calledOnceWithExactly("A RenderFlex overflowed", "Inspect Widget", doNotAskAgainAction));
			assert.ok(spawnDevTools.calledOnceWithExactly(
				dartSession,
				{ inspectorRef: "inspector-0", pageId: "inspector" },
				true,
			));

			// New dart.flutter.devToolsDeepLink: invalid URL logs error, URL without pageId does not spawn.
			showWarningMessage.resetHistory();
			spawnDevTools.resetHistory();
			privateApi.debugCommands.handleDebugSessionCustomEvent({
				body: {
					deepLinkUrl: "http://example.org/#/",
					summary: "Empty pageId link",
				},
				event: "dart.flutter.devToolsDeepLink",
				session,
			});
			await waitForResult(() => showWarningMessage.calledOnce && !privateApi.debugCommands.suppressFlutterWidgetErrors);
			assert.ok(spawnDevTools.notCalled);

			showWarningMessage.resetHistory();
			spawnDevTools.resetHistory();
			privateApi.debugCommands.handleDebugSessionCustomEvent({
				body: {
					deepLinkUrl: "://invalid-url",
					summary: "Invalid link",
				},
				event: "dart.flutter.devToolsDeepLink",
				session,
			});
			await waitForResult(() => logError.calledWith("Failed to parse DevTools deep link URL: ://invalid-url") && !privateApi.debugCommands.suppressFlutterWidgetErrors);
			assert.ok(spawnDevTools.notCalled);

			// New dart.flutter.devToolsDeepLink: Do Not Ask Again.
			showWarningMessage.resetHistory();
			showWarningMessage.resolves(doNotAskAgainAction);
			privateApi.debugCommands.handleDebugSessionCustomEvent({
				body: {
					deepLinkUrl: "http://example.org/#/inspector?uri&inspectorRef=inspector-0",
					summary: "Overflow again",
				},
				event: "dart.flutter.devToolsDeepLink",
				session,
			});
			await waitForResult(() => vs.workspace.getConfiguration("dart").get("showInspectorNotificationsForWidgetErrors") === false && !privateApi.debugCommands.suppressFlutterWidgetErrors);
			assert.ok(showWarningMessage.calledOnce);

			// When inspector notifications are disabled, neither event shows a warning and legacy events do not resolve devtoolsUrl.
			showWarningMessage.resetHistory();
			devtoolsUrlSpy.resetHistory();
			privateApi.debugCommands.handleDebugSessionCustomEvent({
				body: {
					devToolsUrl: "http://127.0.0.1:9100",
					errorDescription: "Disabled legacy error",
					inspectorReference: "legacy-ref-disabled",
				},
				event: "dart.flutter.widgetErrorInspectData",
				session,
			});
			privateApi.debugCommands.handleDebugSessionCustomEvent({
				body: {
					deepLinkUrl: "http://example.org/#/inspector?uri&inspectorRef=inspector-0",
					summary: "Disabled deep link error",
				},
				event: "dart.flutter.devToolsDeepLink",
				session,
			});
			await Promise.resolve();
			assert.ok(showWarningMessage.notCalled);
			assert.ok(devtoolsUrlSpy.notCalled);

			await setConfigForTest("dart", "showInspectorNotificationsForWidgetErrors", true);

			// If showWarningMessage rejects, log the error and still reset suppressFlutterWidgetErrors.
			showWarningMessage.resetHistory();
			showWarningMessage.rejects(new Error("Notification failed"));
			privateApi.debugCommands.handleDebugSessionCustomEvent({
				body: {
					deepLinkUrl: "http://example.org/#/inspector?uri&inspectorRef=inspector-0",
					summary: "Rejecting notification error",
				},
				event: "dart.flutter.devToolsDeepLink",
				session,
			});
			await waitForResult(() => logError.calledWithMatch("Failed to show widget error notification: Error: Notification failed") && !privateApi.debugCommands.suppressFlutterWidgetErrors);
		});
	});

	describe("dart.copyVmServiceUri", () => {
		it("shows info message when no sessions or no VM service URIs exist", async () => {
			const showInformationMessage = sb.stub(vs.window, "showInformationMessage").resolves(undefined);

			// No sessions at all.
			await vs.commands.executeCommand("dart.copyVmServiceUri");
			assert.ok(showInformationMessage.calledOnceWithExactly("No Dart/Flutter debug session available"));

			// Session exists, but no vmServiceUri.
			showInformationMessage.resetHistory();
			startFakeDebugSession({ debuggerType: DebuggerType.Dart, id: "no-vm-uri" });
			await vs.commands.executeCommand("dart.copyVmServiceUri");
			assert.ok(showInformationMessage.calledOnceWithExactly("No running Dart/Flutter debug sessions have VM Service connections available"));
		});

		it("copies directly to clipboard when 1 option exists, and prompts when multiple exist", async () => {
			const session = startFakeDebugSession({ debuggerType: DebuggerType.Dart, id: "copy-session-1", name: "Session 1" });
			const dartSession = privateApi.debugSessions.find((s) => s.session.id === session.id)!;
			dartSession.vmServiceUri = "ws://127.0.0.1:8123/ws";

			const exposeUrl = sb.stub(privateApi.envUtils, "exposeUrl").resolves("ws://127.0.0.1:8123/ws");
			const showQuickPick = sb.stub(vs.window, "showQuickPick");

			// Single option (exposed URI is identical to vmServiceUri).
			await vs.env.clipboard.writeText("");
			await vs.commands.executeCommand("dart.copyVmServiceUri");
			assert.ok(showQuickPick.notCalled);
			assert.equal(await vs.env.clipboard.readText(), "ws://127.0.0.1:8123/ws");

			// Multiple options (exposed URI differs from vmServiceUri).
			exposeUrl.resolves("wss://exposed.example.com/ws");
			// eslint-disable-next-line @typescript-eslint/require-await -- Keep exceptions async.
			showQuickPick.callsFake(async (items, options?: vs.QuickPickOptions) => {
				const uriItems = items as vs.QuickPickItem[] | undefined;
				assert.equal(options?.placeHolder, "Which debug session / VM Service URI?");
				assert.equal(uriItems?.length, 2);
				assert.equal(uriItems?.[0].detail, "ws://127.0.0.1:8123/ws (Local URI on the remote machine)");
				assert.equal(uriItems?.[1].detail, "wss://exposed.example.com/ws (The URI exposed to the client)");
				return uriItems?.[1];
			});

			await vs.commands.executeCommand("dart.copyVmServiceUri");
			assert.ok(showQuickPick.calledOnce);
			assert.equal(await vs.env.clipboard.readText(), "wss://exposed.example.com/ws");

			// User cancels quick pick.
			await vs.env.clipboard.writeText("unchanged");
			showQuickPick.resolves(undefined);
			await vs.commands.executeCommand("dart.copyVmServiceUri");
			assert.equal(await vs.env.clipboard.readText(), "unchanged");
		});
	});

	describe("dart.openDevTools", () => {
		it("shows informational messages when a session has no vmServiceUri, and handles _ext page fallback", async () => {
			const showInformationMessage = sb.stub(vs.window, "showInformationMessage").resolves(undefined);
			const spawnDevTools = sb.stub(privateApi.devTools, "spawn").resolves({ url: "http://127.0.0.1:9100", dispose: () => undefined });

			// _ext page with no debug session falls back to requiresDebugSession = false, prefersDebugSession = true.
			await vs.commands.executeCommand("dart.openDevTools", { pageId: "my_pkg_ext" });
			assert.ok(spawnDevTools.calledOnce);
			assert.equal(spawnDevTools.firstCall.args[0], undefined);

			// Specified debugSessionId that does not exist returns early.
			spawnDevTools.resetHistory();
			await vs.commands.executeCommand("dart.openDevTools", { debugSessionId: "non-existent", requiresDebugSession: true });
			assert.ok(spawnDevTools.notCalled);

			// Now start a session without vmServiceUri to test the informational messages.
			const session = startFakeDebugSession({ debuggerType: DebuggerType.Flutter, id: "devtools-msg-session" });
			const dartSession = privateApi.debugSessions.find((s) => s.session.id === session.id)!;

			// 1. noDebug = true.
			session.configuration.noDebug = true;
			await vs.commands.executeCommand("dart.openDevTools");
			assert.ok(showInformationMessage.calledOnceWithExactly("You must start your app with debugging in order to use DevTools."));
			session.configuration.noDebug = false;

			// 2. --wasm in args / toolArgs.
			showInformationMessage.resetHistory();
			session.configuration.toolArgs = ["--wasm"];
			await vs.commands.executeCommand("dart.openDevTools");
			assert.ok(showInformationMessage.calledOnceWithExactly("DevTools is not available for an app built with Wasm."));
			session.configuration.toolArgs = undefined;

			// 3. flutterMode + flutterDeviceId.
			showInformationMessage.resetHistory();
			dartSession.flutterMode = "release";
			dartSession.flutterDeviceId = "linux";
			await vs.commands.executeCommand("dart.openDevTools");
			assert.ok(showInformationMessage.calledOnceWithExactly("DevTools is not available for an app running in release mode on device 'linux'."));
			dartSession.flutterMode = undefined;
			dartSession.flutterDeviceId = undefined;

			// 4. hasStarted = true.
			showInformationMessage.resetHistory();
			dartSession.hasStarted = true;
			await vs.commands.executeCommand("dart.openDevTools");
			assert.ok(showInformationMessage.calledOnceWithExactly("DevTools is not available for an app running in this mode."));
			dartSession.hasStarted = false;

			// 5. Not ready yet.
			showInformationMessage.resetHistory();
			await vs.commands.executeCommand("dart.openDevTools");
			assert.ok(showInformationMessage.calledOnceWithExactly("This debug session is not ready yet."));
		});
	});

	describe("flutter.attach and flutter.attachProcess", () => {
		const attachCommands = [
			{
				command: "flutter.attach",
				expectedConfig: {
					debuggerType: DebuggerType.Flutter,
					name: "Flutter: Attach to Device",
					request: "attach",
					type: "dart",
				},
			},
			{
				command: "flutter.attachProcess",
				expectedConfig: {
					debuggerType: DebuggerType.Flutter,
					name: "Flutter: Attach to Process",
					request: "attach",
					type: "dart",
					vmServiceUri: "${command:dart.promptForVmService}",
				},
			},
		] as const;

		function createProject(root: string, relativePath: string, isFlutter: boolean): { projectFolder: string; mainFile: string } {
			const projectFolder = path.join(root, relativePath);
			const mainFile = path.join(projectFolder, "lib", "main.dart");
			fs.mkdirSync(path.dirname(mainFile), { recursive: true });
			fs.writeFileSync(
				path.join(projectFolder, "pubspec.yaml"),
				isFlutter
					? "name: flutter_app\ndependencies:\n  flutter:\n    sdk: flutter\n"
					: "name: dart_pkg\n",
			);
			fs.writeFileSync(mainFile, "void main() {}\n");
			return { projectFolder, mainFile };
		}

		function stubWorkspace(folders: string[], activeFile?: string): { workspaceFolders: vs.WorkspaceFolder[]; setActiveFile: (file?: string) => void } {
			const workspaceFolders = folders.map((p, index) => ({ index, name: path.basename(p), uri: vs.Uri.file(p) }));
			sb.stub(vs.workspace, "workspaceFolders").value(workspaceFolders);
			sb.stub(vs.workspace, "getWorkspaceFolder").callsFake((uri: vs.Uri) => {
				const targetPath = fsPath(uri);
				return workspaceFolders.find((wf) => isWithinPathOrEqual(targetPath, fsPath(wf.uri)));
			});
			let currentEditor = activeFile
				? ({ document: { uri: vs.Uri.file(activeFile) } } as unknown as vs.TextEditor)
				: undefined;
			sb.stub(vs.window, "activeTextEditor").get(() => currentEditor);
			sb.stub(vs.window, "visibleTextEditors").get(() => (currentEditor ? [currentEditor] : []));
			privateApi.clearCaches();
			return {
				setActiveFile: (file?: string) => {
					currentEditor = file
						? ({ document: { uri: vs.Uri.file(file) } } as unknown as vs.TextEditor)
						: undefined;
				},
				workspaceFolders,
			};
		}

		it("resolves single Flutter project in multi-root workspace when active editor is in a Dart package", async () => {
			const root = fsPath(vs.Uri.file(getRandomTempFolder()));
			const dartPkg = createProject(root, "dart_pkg", false);
			const flutterApp = createProject(root, "flutter_app", true);
			const { workspaceFolders } = stubWorkspace([dartPkg.projectFolder, flutterApp.projectFolder], dartPkg.mainFile);
			const showQuickPick = sb.stub(vs.window, "showQuickPick");
			const startDebugging = sb.stub(vs.debug, "startDebugging").resolves(true);

			for (const { command, expectedConfig } of attachCommands) {
				startDebugging.resetHistory();
				await vs.commands.executeCommand(command);

				assert.ok(showQuickPick.notCalled);
				assert.ok(startDebugging.calledOnceWithExactly(workspaceFolders[1], {
					...expectedConfig,
					cwd: flutterApp.projectFolder,
				}));
			}
		});

		it("prompts when multiple Flutter projects exist without an active Flutter editor and aborts if cancelled", async () => {
			const root = fsPath(vs.Uri.file(getRandomTempFolder()));
			const dartPkg = createProject(root, "dart_pkg", false);
			const flutterApp1 = createProject(root, "flutter_app_1", true);
			const flutterApp2 = createProject(root, "flutter_app_2", true);
			const { workspaceFolders } = stubWorkspace([dartPkg.projectFolder, flutterApp1.projectFolder, flutterApp2.projectFolder]);
			const showQuickPick = sb.stub(vs.window, "showQuickPick");
			const startDebugging = sb.stub(vs.debug, "startDebugging").resolves(true);

			for (const { command, expectedConfig } of attachCommands) {
				showQuickPick.resetHistory();
				startDebugging.resetHistory();
				showQuickPick.resolves({ path: flutterApp2.projectFolder });

				await vs.commands.executeCommand(command);

				assert.ok(showQuickPick.calledOnce);
				const items = showQuickPick.firstCall.args[0] as Array<vs.QuickPickItem & { path: string }>;
				const options = showQuickPick.firstCall.args[1] as vs.QuickPickOptions;
				assert.equal(options.placeHolder, "Select the Flutter project to attach to");
				assert.deepStrictEqual(items.map((item) => item.path), [flutterApp1.projectFolder, flutterApp2.projectFolder]);
				assert.ok(startDebugging.calledOnceWithExactly(workspaceFolders[2], {
					...expectedConfig,
					cwd: flutterApp2.projectFolder,
				}));

				// Cancelling the picker should abort without starting debugging.
				showQuickPick.resetHistory();
				startDebugging.resetHistory();
				showQuickPick.resolves(undefined);

				await vs.commands.executeCommand(command);

				assert.ok(showQuickPick.calledOnce);
				assert.ok(startDebugging.notCalled);
			}
		});

		it("resolves nested Flutter project in single-folder monorepo with or without an active editor", async () => {
			const root = fsPath(vs.Uri.file(getRandomTempFolder()));
			const monorepoRoot = path.join(root, "monorepo");
			fs.mkdirSync(monorepoRoot, { recursive: true });
			const nestedFlutterApp = createProject(monorepoRoot, path.join("apps", "my_flutter_app"), true);
			const showQuickPick = sb.stub(vs.window, "showQuickPick");
			const startDebugging = sb.stub(vs.debug, "startDebugging").resolves(true);
			const { workspaceFolders, setActiveFile } = stubWorkspace([monorepoRoot]);

			for (const activeFile of [nestedFlutterApp.mainFile, undefined]) {
				setActiveFile(activeFile);
				for (const { command, expectedConfig } of attachCommands) {
					startDebugging.resetHistory();
					await vs.commands.executeCommand(command);

					assert.ok(showQuickPick.notCalled);
					assert.ok(startDebugging.calledOnceWithExactly(workspaceFolders[0], {
						...expectedConfig,
						cwd: nestedFlutterApp.projectFolder,
					}));
				}
			}
		});

		it("skips pubspec lookup in forced-Flutter workspaces without pubspec.yaml", async () => {
			const root = fsPath(vs.Uri.file(getRandomTempFolder()));
			const bazelRoot = path.join(root, "bazel_workspace");
			fs.mkdirSync(bazelRoot, { recursive: true });
			stubWorkspace([bazelRoot]);
			sb.stub(privateApi.workspaceContext, "config").value({
				...privateApi.workspaceContext.config,
				forceFlutterWorkspace: true,
			});
			const showWarningMessage = sb.stub(vs.window, "showWarningMessage");
			const showQuickPick = sb.stub(vs.window, "showQuickPick");
			const startDebugging = sb.stub(vs.debug, "startDebugging").resolves(true);

			for (const { command, expectedConfig } of attachCommands) {
				startDebugging.resetHistory();
				await vs.commands.executeCommand(command);

				assert.ok(showWarningMessage.notCalled);
				assert.ok(showQuickPick.notCalled);
				assert.ok(startDebugging.calledOnce);
				assert.equal(startDebugging.firstCall.args[0], undefined);
				const passedConfig = startDebugging.firstCall.args[1];
				assert.deepStrictEqual(passedConfig, expectedConfig);
				assert.equal("cwd" in passedConfig, false);
			}
		});
	});

	describe("flutter.inspectWidget state lifecycle", () => {
		function emitExtensionAdded(session: vs.DebugSession, extensionRPC: VmServiceExtension, isolateId = "isolate-1") {
			privateApi.debugCommands.handleDebugSessionCustomEvent({
				body: { extensionRPC, isolateId },
				event: "dart.serviceExtensionAdded",
				session,
			});
		}

		function emitExtensionStateChanged(session: vs.DebugSession, extension: VmServiceExtension, value: unknown) {
			privateApi.debugCommands.handleDebugSessionCustomEvent({
				body: { extension, value },
				event: "flutter.serviceExtensionStateChanged",
				session,
			});
		}

		it("resets inspect widget state and override when the last debug session ends", async () => {
			const executeCommand = sb.stub(vs.commands, "executeCommand").callThrough();

			for (const command of ["flutter.inspectWidget", "flutter.inspectWidget.autoCancel"] as const) {
				const expectAutoCancel = command === "flutter.inspectWidget.autoCancel";
				const session1 = startFakeDebugSession({ debuggerType: DebuggerType.Flutter, id: `inspect-1-${command}` });
				emitExtensionAdded(session1, VmServiceExtension.InspectorSelectMode);

				executeCommand.resetHistory();
				await vs.commands.executeCommand(command);
				assert.equal(privateApi.debugCommands.autoCancelNextInspectWidgetMode, expectAutoCancel);

				emitExtensionStateChanged(session1, VmServiceExtension.InspectorSelectMode, true);
				assert.equal(privateApi.debugCommands.isInspectingWidget, true);
				assert.ok(executeCommand.calledWithExactly("setContext", IS_INSPECTING_WIDGET_CONTEXT, true));

				executeCommand.resetHistory();
				privateApi.debugCommands.handleDebugSessionEnd(session1);

				assert.equal(privateApi.debugCommands.isInspectingWidget, false);
				assert.equal(privateApi.debugCommands.autoCancelNextInspectWidgetMode, false);
				assert.ok(executeCommand.calledWithExactly("setContext", IS_INSPECTING_WIDGET_CONTEXT, false));

				// Starting a fresh session must not re-apply InspectorSelectMode from the ended session.
				const session2 = startFakeDebugSession({ debuggerType: DebuggerType.Flutter, id: `inspect-2-${command}` });
				const customRequest = sb.spy(session2, "customRequest");
				emitExtensionAdded(session2, VmServiceExtension.InspectorSelectMode);
				await Promise.resolve();

				assert.ok(customRequest.notCalled);
				assert.equal(privateApi.debugCommands.isInspectingWidget, false);
				assert.equal(privateApi.debugCommands.autoCancelNextInspectWidgetMode, false);

				privateApi.debugCommands.handleDebugSessionEnd(session2);
			}
		});

		it("keeps inspect widget state until the last active debug session ends", async () => {
			const executeCommand = sb.stub(vs.commands, "executeCommand").callThrough();
			const session1 = startFakeDebugSession({ debuggerType: DebuggerType.Flutter, id: "inspect-multi-1" });
			const session2 = startFakeDebugSession({ debuggerType: DebuggerType.Flutter, id: "inspect-multi-2" });

			await vs.commands.executeCommand("flutter.inspectWidget.autoCancel");
			emitExtensionStateChanged(session1, VmServiceExtension.InspectorSelectMode, true);
			assert.equal(privateApi.debugCommands.isInspectingWidget, true);
			assert.equal(privateApi.debugCommands.autoCancelNextInspectWidgetMode, true);

			// Ending the first session while another remains active must not reset inspect state.
			executeCommand.resetHistory();
			privateApi.debugCommands.handleDebugSessionEnd(session1);
			assert.equal(privateApi.debugCommands.isInspectingWidget, true);
			assert.equal(privateApi.debugCommands.autoCancelNextInspectWidgetMode, true);
			assert.equal(executeCommand.calledWithExactly("setContext", IS_INSPECTING_WIDGET_CONTEXT, false), false);

			// Ending the last session resets everything.
			executeCommand.resetHistory();
			privateApi.debugCommands.handleDebugSessionEnd(session2);
			assert.equal(privateApi.debugCommands.isInspectingWidget, false);
			assert.equal(privateApi.debugCommands.autoCancelNextInspectWidgetMode, false);
			assert.ok(executeCommand.calledWithExactly("setContext", IS_INSPECTING_WIDGET_CONTEXT, false));
		});

		it("cancels pending auto-cancel timer when the debug session ends before it fires", async () => {
			const clock = sb.useFakeTimers({ shouldClearNativeTimers: true, toFake: ["setTimeout", "clearTimeout"] });
			defer("Restore fake timers", () => clock.restore());

			const executeCommand = sb.stub(vs.commands, "executeCommand").callThrough();
			executeCommand.withArgs("_dart.jumpToLineColInUri", sinon.match.any).resolves();

			const session1 = startFakeDebugSession({ debuggerType: DebuggerType.Flutter, id: "inspect-timer-1" });
			await vs.commands.executeCommand("flutter.inspectWidget.autoCancel");
			emitExtensionStateChanged(session1, VmServiceExtension.InspectorSelectMode, true);

			// Trigger inspector navigation, scheduling the 1s auto-cancel timer, then end the session immediately.
			privateApi.debugCommands.handleDebugSessionCustomEvent({
				body: {
					data: {
						column: 1,
						line: 1,
						source: "flutter.inspector",
						uri: helloWorldMainFile.toString(),
					},
					kind: "navigate",
				},
				event: "dart.toolEvent",
				session: session1,
			});
			privateApi.debugCommands.handleDebugSessionEnd(session1);

			// Start a new session and enable non-auto-cancel inspection; the stale timer must not cancel it.
			const session2 = startFakeDebugSession({ debuggerType: DebuggerType.Flutter, id: "inspect-timer-2" });
			const customRequest = sb.spy(session2, "customRequest");
			await vs.commands.executeCommand("flutter.inspectWidget");
			emitExtensionStateChanged(session2, VmServiceExtension.InspectorSelectMode, true);

			executeCommand.resetHistory();
			customRequest.resetHistory();
			await clock.tickAsync(1500);

			assert.equal(executeCommand.calledWithExactly("flutter.cancelInspectWidget"), false);
			assert.equal(customRequest.calledWith("callService", sinon.match({ params: sinon.match({ enabled: false }) })), false);
			assert.equal(privateApi.debugCommands.isInspectingWidget, true);
			assert.equal(privateApi.debugCommands.autoCancelNextInspectWidgetMode, false);
		});

		it("handles string remote extension values, remote cancellation, and hot restart", async () => {
			const executeCommand = sb.stub(vs.commands, "executeCommand").callThrough();
			const session = startFakeDebugSession({ debuggerType: DebuggerType.Flutter, id: "inspect-remote" });
			const customRequest = sb.spy(session, "customRequest");

			// String "false" from remote update must evaluate as false rather than truthy.
			await vs.commands.executeCommand("flutter.inspectWidget.autoCancel");
			emitExtensionStateChanged(session, VmServiceExtension.InspectorSelectMode, "true");
			assert.equal(privateApi.debugCommands.isInspectingWidget, true);
			assert.equal(privateApi.debugCommands.autoCancelNextInspectWidgetMode, true);

			executeCommand.resetHistory();
			emitExtensionStateChanged(session, VmServiceExtension.InspectorSelectMode, "false");
			assert.equal(privateApi.debugCommands.isInspectingWidget, false);
			assert.equal(privateApi.debugCommands.autoCancelNextInspectWidgetMode, false);
			assert.ok(executeCommand.calledWithExactly("setContext", IS_INSPECTING_WIDGET_CONTEXT, false));

			// External activation (without Dart-Code override) should reset on hot restart.
			emitExtensionStateChanged(session, VmServiceExtension.InspectorSelectMode, true);
			assert.equal(privateApi.debugCommands.isInspectingWidget, true);

			executeCommand.resetHistory();
			privateApi.debugCommands.handleDebugSessionCustomEvent({
				body: {},
				event: "dart.hotRestartRequest",
				session,
			});
			assert.equal(privateApi.debugCommands.isInspectingWidget, false);
			assert.ok(executeCommand.calledWithExactly("setContext", IS_INSPECTING_WIDGET_CONTEXT, false));

			// Dart-Code-owned inspect mode persists across hot restart and re-sends on reload.
			await vs.commands.executeCommand("flutter.inspectWidget.autoCancel");
			emitExtensionStateChanged(session, VmServiceExtension.InspectorSelectMode, true);
			customRequest.resetHistory();

			privateApi.debugCommands.handleDebugSessionCustomEvent({
				body: {},
				event: "dart.hotRestartRequest",
				session,
			});
			assert.equal(privateApi.debugCommands.autoCancelNextInspectWidgetMode, true);

			emitExtensionAdded(session, VmServiceExtension.InspectorSelectMode, "isolate-2");
			await waitForResult(() => customRequest.calledOnce);
			assert.ok(customRequest.calledOnceWithExactly("callService", {
				method: VmServiceExtension.InspectorSelectMode,
				params: { enabled: true, isolateId: "isolate-2" },
			}));
		});

		it("defensively resets stale inspect widget state when starting the first debug session", () => {
			const executeCommand = sb.stub(vs.commands, "executeCommand").callThrough();
			assert.equal(privateApi.debugSessions.length, 0);

			privateApi.debugCommands.isInspectingWidget = true;
			privateApi.debugCommands.autoCancelNextInspectWidgetMode = true;

			startFakeDebugSession({ debuggerType: DebuggerType.Flutter, id: "inspect-defensive-reset" });

			assert.equal(privateApi.debugCommands.isInspectingWidget, false);
			assert.equal(privateApi.debugCommands.autoCancelNextInspectWidgetMode, false);
			assert.ok(executeCommand.calledWithExactly("setContext", IS_INSPECTING_WIDGET_CONTEXT, false));
		});
	});
});
