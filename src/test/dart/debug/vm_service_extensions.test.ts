import { strict as assert } from "assert";
import * as sinon from "sinon";
import * as vs from "vscode";
import { isWin } from "../../../shared/constants";
import { SERVICE_CONTEXT_PREFIX, SERVICE_EXTENSION_CONTEXT_PREFIX } from "../../../shared/constants.contexts";
import { DebuggerType, VmService, VmServiceExtension } from "../../../shared/enums";
import { fsPath } from "../../../shared/utils/fs";
import { startFakeDebugSession } from "../../debug_helpers";
import { activateWithoutAnalysis, privateApi, sb, waitForResult } from "../../helpers";

const isInspectingWidgetContext = "dart-code:flutter.isInspectingWidget";

describe("VmServiceExtensions", () => {
	before("activate", () => activateWithoutAnalysis(null));

	function fireCustomEvent(session: vs.DebugSession, event: string, body: Record<string, unknown>): void {
		privateApi.debugCommands.handleDebugSessionCustomEvent({ body, event, session });
	}

	function stubExecuteCommand(): sinon.SinonStub {
		return sb.stub(vs.commands, "executeCommand").callThrough();
	}

	function stubWorkspaceFolders(folders: Array<{ name: string; uri: vs.Uri }>): void {
		sb.stub(vs.workspace, "workspaceFolders").value(
			folders.map((folder, index) => ({ index, name: folder.name, uri: folder.uri })),
		);
	}

	function startFlutterSession(id = "vm-service-ext-session"): vs.DebugSession {
		return startFakeDebugSession({
			debuggerType: DebuggerType.Flutter,
			hasStarted: true,
			id,
			name: `Fake Flutter Session (${id})`,
		});
	}

	it("tracks registered services and clears them when the last session ends", () => {
		const executeCommand = stubExecuteCommand();
		const session1 = startFlutterSession("service-reg-1");
		const session2 = startFlutterSession("service-reg-2");

		assert.equal(privateApi.debugCommands.vmServices.serviceIsRegistered(VmService.HotReload), false);

		fireCustomEvent(session1, "dart.serviceRegistered", {
			method: "s1.reloadSources",
			service: VmService.HotReload,
		});

		assert.equal(privateApi.debugCommands.vmServices.serviceIsRegistered(VmService.HotReload), true);
		assert.ok(executeCommand.calledWithExactly("setContext", `${SERVICE_CONTEXT_PREFIX}${VmService.HotReload}`, true));

		// Ending one session keeps registered services active until the last session exits.
		privateApi.debugCommands.handleDebugSessionEnd(session1);
		assert.equal(privateApi.debugCommands.vmServices.serviceIsRegistered(VmService.HotReload), true);

		privateApi.debugCommands.handleDebugSessionEnd(session2);
		assert.equal(privateApi.debugCommands.vmServices.serviceIsRegistered(VmService.HotReload), false);
		assert.ok(executeCommand.calledWithExactly("setContext", `${SERVICE_CONTEXT_PREFIX}${VmService.HotReload}`, undefined));
	});

	it("registers pub root directories with addPubRootDirectories when supported", async () => {
		const executeCommand = stubExecuteCommand();
		sb.stub(privateApi.flutterCapabilities, "supportsAddPubRootDirectories").get(() => true);
		const fileFolder1 = vs.Uri.file(isWin ? "C:\\work\\app_one" : "/work/app_one");
		const fileFolder2 = vs.Uri.file(isWin ? "C:\\work\\app_two" : "/work/app_two");
		const virtualFolder = vs.Uri.parse("vscode-vfs://github/owner/repo");
		stubWorkspaceFolders([
			{ name: "app_one", uri: fileFolder1 },
			{ name: "virtual", uri: virtualFolder },
			{ name: "app_two", uri: fileFolder2 },
		]);

		const session = startFlutterSession();
		const customRequest = sb.stub(session, "customRequest").resolves({});

		fireCustomEvent(session, "dart.serviceExtensionAdded", {
			extensionRPC: VmServiceExtension.InspectorAddPubRootDirectories,
			isolateId: "isolate-1",
		});

		await waitForResult(() => customRequest.calledOnce, "callService for addPubRootDirectories");

		assert.equal(privateApi.debugCommands.vmServices.serviceExtensionIsLoaded(VmServiceExtension.InspectorAddPubRootDirectories), true);
		assert.ok(executeCommand.calledWithExactly("setContext", `${SERVICE_EXTENSION_CONTEXT_PREFIX}${VmServiceExtension.InspectorAddPubRootDirectories}`, true));

		const expectedArg0 = isWin
			? `file:///${fsPath(fileFolder1).replace(/\\/g, "/")}`
			: fsPath(fileFolder1);
		const expectedArg1 = isWin
			? `file:///${fsPath(fileFolder2).replace(/\\/g, "/")}`
			: fsPath(fileFolder2);
		assert.deepStrictEqual(customRequest.firstCall.args, [
			"callService",
			{
				method: VmServiceExtension.InspectorAddPubRootDirectories,
				params: {
					arg0: expectedArg0,
					arg1: expectedArg1,
					isolateId: "isolate-1",
				},
			},
		]);
	});

	it("uses setPubRootDirectories and ignores addPubRootDirectories on older Flutter SDKs", async () => {
		sb.stub(privateApi.flutterCapabilities, "supportsAddPubRootDirectories").get(() => false);
		const fileFolder = vs.Uri.file(isWin ? "C:\\work\\legacy_app" : "/work/legacy_app");
		stubWorkspaceFolders([{ name: "legacy_app", uri: fileFolder }]);

		const session = startFlutterSession();
		const customRequest = sb.stub(session, "customRequest").resolves({});

		fireCustomEvent(session, "dart.serviceExtensionAdded", {
			extensionRPC: VmServiceExtension.InspectorAddPubRootDirectories,
			isolateId: "isolate-legacy",
		});
		fireCustomEvent(session, "dart.serviceExtensionAdded", {
			extensionRPC: VmServiceExtension.InspectorSetPubRootDirectories,
			isolateId: "isolate-legacy",
		});

		await waitForResult(() => customRequest.calledOnce, "callService for setPubRootDirectories");

		const expectedArg0 = isWin
			? `file:///${fsPath(fileFolder).replace(/\\/g, "/")}`
			: fsPath(fileFolder);
		assert.deepStrictEqual(customRequest.firstCall.args, [
			"callService",
			{
				method: VmServiceExtension.InspectorSetPubRootDirectories,
				params: {
					arg0: expectedArg0,
					isolateId: "isolate-legacy",
				},
			},
		]);
	});

	it("formats google3 pub root directories when forceFlutterWorkspace is enabled", async function () {
		// Skip on Windows because formatPathForPubRootDirectories returns file:/// URLs before checking google3 paths.
		if (isWin)
			this.skip();

		sb.stub(privateApi.flutterCapabilities, "supportsAddPubRootDirectories").get(() => true);
		sb.stub(privateApi.workspaceContext, "config").value({ ...privateApi.workspaceContext.config, forceFlutterWorkspace: true });
		const g3Folder = vs.Uri.file("/google/src/cloud/user/citc/google3/my_app");
		stubWorkspaceFolders([{ name: "my_app", uri: g3Folder }]);

		const session = startFlutterSession();
		const customRequest = sb.stub(session, "customRequest").resolves({});

		fireCustomEvent(session, "dart.serviceExtensionAdded", {
			extensionRPC: VmServiceExtension.InspectorAddPubRootDirectories,
			isolateId: "isolate-g3",
		});

		await waitForResult(() => customRequest.calledOnce, "callService for google3 pub root");

		assert.deepStrictEqual(customRequest.firstCall.args, [
			"callService",
			{
				method: VmServiceExtension.InspectorAddPubRootDirectories,
				params: {
					arg0: "google3:///my_app",
					isolateId: "isolate-g3",
				},
			},
		]);
	});

	it("silences disposed-connection errors and logs other errors when registering pub root directories", async () => {
		sb.stub(privateApi.flutterCapabilities, "supportsAddPubRootDirectories").get(() => true);
		stubWorkspaceFolders([{ name: "app", uri: vs.Uri.file(isWin ? "C:\\work\\app" : "/work/app") }]);
		const errorSpy = sb.spy(privateApi.logger, "error");

		const session = startFlutterSession();
		const customRequest = sb.stub(session, "customRequest");
		customRequest.onFirstCall().rejects(new Error("Service connection disposed"));
		customRequest.onSecondCall().rejects(new Error("Unexpected RPC failure"));

		fireCustomEvent(session, "dart.serviceExtensionAdded", {
			extensionRPC: VmServiceExtension.InspectorAddPubRootDirectories,
			isolateId: "isolate-err",
		});
		await waitForResult(() => customRequest.callCount === 1, "first pub root RPC attempt");

		fireCustomEvent(session, "dart.serviceExtensionAdded", {
			extensionRPC: VmServiceExtension.InspectorAddPubRootDirectories,
			isolateId: "isolate-err",
		});
		await waitForResult(() => errorSpy.callCount === 1, "second pub root RPC error logged");

		assert.ok(errorSpy.firstCall.args[0] instanceof Error);
		assert.equal(errorSpy.firstCall.args[0].message, "Unexpected RPC failure");
	});

	it("handles flutter.overridePlatform cancellation and selection", async () => {
		const session = startFlutterSession();
		const customRequest = sb.stub(session, "customRequest").resolves({});
		fireCustomEvent(session, "dart.serviceExtensionAdded", {
			extensionRPC: VmServiceExtension.PlatformOverride,
			isolateId: "isolate-platform",
		});

		const showQuickPick = sb.stub(vs.window, "showQuickPick");
		showQuickPick.onFirstCall().resolves(undefined);
		await vs.commands.executeCommand("flutter.overridePlatform");
		assert.equal(customRequest.callCount, 0);

		showQuickPick.onSecondCall().callsFake(async (items: readonly vs.QuickPickItem[] | Thenable<readonly vs.QuickPickItem[]>) => {
			const resolvedItems = await items;
			const labels = resolvedItems.map((item) => item.label);
			assert.deepStrictEqual(labels, ["Android", "iOS", "macOS", "Windows", "Linux"]);
			return resolvedItems[1];
		});

		await vs.commands.executeCommand("flutter.overridePlatform");

		assert.ok(customRequest.calledOnceWithExactly("callService", {
			method: VmServiceExtension.PlatformOverride,
			params: {
				isolateId: "isolate-platform",
				value: "iOS",
			},
		}));
	});

	it("toggles boolean, string, and numeric service extensions via commands", async () => {
		const session = startFlutterSession();
		const customRequest = sb.stub(session, "customRequest");
		for (const ext of [
			VmServiceExtension.DebugPaint,
			VmServiceExtension.BrightnessOverride,
			VmServiceExtension.SlowAnimations,
		]) {
			fireCustomEvent(session, "dart.serviceExtensionAdded", {
				extensionRPC: ext,
				isolateId: "isolate-toggle",
			});
		}

		// Boolean extension: JSON string "false" -> true, then "true" -> false.
		customRequest.onCall(0).resolves({ enabled: "false" });
		customRequest.onCall(1).resolves({});
		await vs.commands.executeCommand("flutter.toggleDebugPainting");
		assert.deepStrictEqual(customRequest.getCall(1).args, [
			"callService",
			{ method: VmServiceExtension.DebugPaint, params: { enabled: true, isolateId: "isolate-toggle" } },
		]);

		customRequest.onCall(2).resolves({ enabled: "true" });
		customRequest.onCall(3).resolves({});
		await vs.commands.executeCommand("flutter.toggleDebugPainting");
		assert.deepStrictEqual(customRequest.getCall(3).args, [
			"callService",
			{ method: VmServiceExtension.DebugPaint, params: { enabled: false, isolateId: "isolate-toggle" } },
		]);

		// Non-JSON string extension: "Brightness.dark" -> "Brightness.light" -> "Brightness.dark".
		customRequest.onCall(4).resolves({ value: "Brightness.dark" });
		customRequest.onCall(5).resolves({});
		await vs.commands.executeCommand("flutter.toggleBrightness");
		assert.deepStrictEqual(customRequest.getCall(5).args, [
			"callService",
			{ method: VmServiceExtension.BrightnessOverride, params: { isolateId: "isolate-toggle", value: "Brightness.light" } },
		]);

		customRequest.onCall(6).resolves({ value: "Brightness.light" });
		customRequest.onCall(7).resolves({});
		await vs.commands.executeCommand("flutter.toggleBrightness");
		assert.deepStrictEqual(customRequest.getCall(7).args, [
			"callService",
			{ method: VmServiceExtension.BrightnessOverride, params: { isolateId: "isolate-toggle", value: "Brightness.dark" } },
		]);

		// Numeric extension: "1.0" -> 5.0, then "5.0" -> 1.0.
		customRequest.onCall(8).resolves({ timeDilation: "1.0" });
		customRequest.onCall(9).resolves({});
		await vs.commands.executeCommand("flutter.toggleSlowAnimations");
		assert.deepStrictEqual(customRequest.getCall(9).args, [
			"callService",
			{ method: VmServiceExtension.SlowAnimations, params: { isolateId: "isolate-toggle", timeDilation: 5.0 } },
		]);

		customRequest.onCall(10).resolves({ timeDilation: "5.0" });
		customRequest.onCall(11).resolves({});
		await vs.commands.executeCommand("flutter.toggleSlowAnimations");
		assert.deepStrictEqual(customRequest.getCall(11).args, [
			"callService",
			{ method: VmServiceExtension.SlowAnimations, params: { isolateId: "isolate-toggle", timeDilation: 1.0 } },
		]);
	});

	it("sets InspectorSelectMode directly for inspect and cancel commands", async () => {
		const session = startFlutterSession();
		const customRequest = sb.stub(session, "customRequest").resolves({});
		fireCustomEvent(session, "dart.serviceExtensionAdded", {
			extensionRPC: VmServiceExtension.InspectorSelectMode,
			isolateId: "isolate-inspect",
		});

		await vs.commands.executeCommand("flutter.inspectWidget");
		await waitForResult(() => customRequest.callCount === 1, "inspectWidget callService");
		assert.deepStrictEqual(customRequest.firstCall.args, [
			"callService",
			{ method: VmServiceExtension.InspectorSelectMode, params: { enabled: true, isolateId: "isolate-inspect" } },
		]);

		await vs.commands.executeCommand("flutter.cancelInspectWidget");
		await waitForResult(() => customRequest.callCount === 2, "cancelInspectWidget callService");
		assert.deepStrictEqual(customRequest.secondCall.args, [
			"callService",
			{ method: VmServiceExtension.InspectorSelectMode, params: { enabled: false, isolateId: "isolate-inspect" } },
		]);
	});

	it("continues toggling other sessions when one session fails", async () => {
		const session1 = startFlutterSession("multi-session-1");
		const session2 = startFlutterSession("multi-session-2");
		const request1 = sb.stub(session1, "customRequest").rejects(new Error("Session 1 failed"));
		const request2 = sb.stub(session2, "customRequest");
		request2.onFirstCall().resolves({ enabled: "false" });
		request2.onSecondCall().resolves({});
		const errorSpy = sb.spy(privateApi.logger, "error");

		fireCustomEvent(session1, "dart.serviceExtensionAdded", {
			extensionRPC: VmServiceExtension.DebugPaint,
			isolateId: "isolate-multi",
		});

		await vs.commands.executeCommand("flutter.toggleDebugPainting");

		assert.equal(request1.callCount, 1);
		assert.equal(request2.callCount, 2);
		assert.deepStrictEqual(request2.secondCall.args, [
			"callService",
			{ method: VmServiceExtension.DebugPaint, params: { enabled: true, isolateId: "isolate-multi" } },
		]);
		assert.equal(errorSpy.callCount, 1);
		assert.ok(errorSpy.firstCall.args[0] instanceof Error);
		assert.equal(errorSpy.firstCall.args[0].message, "Session 1 failed");
	});

	it("syncs inspecting-widget context and retains or clears overrides on remote updates", async () => {
		const executeCommand = stubExecuteCommand();
		const session = startFlutterSession();
		const customRequest = sb.stub(session, "customRequest");

		fireCustomEvent(session, "dart.serviceExtensionAdded", {
			extensionRPC: VmServiceExtension.InspectorSelectMode,
			isolateId: "isolate-remote",
		});
		fireCustomEvent(session, "dart.serviceExtensionAdded", {
			extensionRPC: VmServiceExtension.DebugPaint,
			isolateId: "isolate-remote",
		});
		fireCustomEvent(session, "dart.serviceExtensionAdded", {
			extensionRPC: VmServiceExtension.BrightnessOverride,
			isolateId: "isolate-remote",
		});

		// Remote updates for InspectorSelectMode sync context state even without a local override.
		fireCustomEvent(session, "flutter.serviceExtensionStateChanged", {
			extension: VmServiceExtension.InspectorSelectMode,
			value: true,
		});
		assert.ok(executeCommand.calledWithExactly("setContext", isInspectingWidgetContext, true));

		fireCustomEvent(session, "flutter.serviceExtensionStateChanged", {
			extension: VmServiceExtension.InspectorSelectMode,
			value: false,
		});
		assert.ok(executeCommand.calledWithExactly("setContext", isInspectingWidgetContext, false));

		// Remote updates for extensions with no local override do not create one or trigger re-sends.
		fireCustomEvent(session, "flutter.serviceExtensionStateChanged", {
			extension: VmServiceExtension.DebugPaint,
			value: "true",
		});
		fireCustomEvent(session, "dart.serviceExtensionAdded", {
			extensionRPC: VmServiceExtension.DebugPaint,
			isolateId: "isolate-remote",
		});
		assert.equal(customRequest.callCount, 0);

		// Establish local overrides: DebugPaint=true and BrightnessOverride="Brightness.light".
		customRequest.onCall(0).resolves({ enabled: "false" });
		customRequest.onCall(1).resolves({});
		await vs.commands.executeCommand("flutter.toggleDebugPainting");
		customRequest.onCall(2).resolves({ value: "Brightness.dark" });
		customRequest.onCall(3).resolves({});
		await vs.commands.executeCommand("flutter.toggleBrightness");
		customRequest.reset();
		customRequest.resolves({});

		// Matching remote update keeps the override; differing remote update clears it.
		fireCustomEvent(session, "flutter.serviceExtensionStateChanged", {
			extension: VmServiceExtension.DebugPaint,
			value: "true",
		});
		fireCustomEvent(session, "flutter.serviceExtensionStateChanged", {
			extension: VmServiceExtension.BrightnessOverride,
			value: "Brightness.dark",
		});

		fireCustomEvent(session, "dart.serviceExtensionAdded", {
			extensionRPC: VmServiceExtension.DebugPaint,
			isolateId: "isolate-remote-2",
		});
		fireCustomEvent(session, "dart.serviceExtensionAdded", {
			extensionRPC: VmServiceExtension.BrightnessOverride,
			isolateId: "isolate-remote-2",
		});

		await waitForResult(() => customRequest.calledOnce, "retained DebugPaint override re-sent");
		assert.deepStrictEqual(customRequest.firstCall.args, [
			"callService",
			{ method: VmServiceExtension.DebugPaint, params: { enabled: true, isolateId: "isolate-remote-2" } },
		]);
		// BrightnessOverride was cleared by the differing remote value so it must not be re-sent.
		assert.equal(customRequest.callCount, 1);
	});

	it("preserves overrides across hot restart, handles re-apply errors, and resets on new session", async () => {
		const executeCommand = stubExecuteCommand();
		const errorSpy = sb.spy(privateApi.logger, "error");
		const session = startFlutterSession("restart-session-1");
		const customRequest = sb.stub(session, "customRequest");

		fireCustomEvent(session, "dart.serviceExtensionAdded", {
			extensionRPC: VmServiceExtension.DebugPaint,
			isolateId: "isolate-before-restart",
		});

		customRequest.onCall(0).resolves({ enabled: "false" });
		customRequest.onCall(1).resolves({});
		await vs.commands.executeCommand("flutter.toggleDebugPainting");
		customRequest.reset();

		// Hot restart unloads extensions and clears context keys without discarding overrides.
		fireCustomEvent(session, "dart.hotRestartRequest", {});
		assert.equal(privateApi.debugCommands.vmServices.serviceExtensionIsLoaded(VmServiceExtension.DebugPaint), false);
		assert.ok(executeCommand.calledWithExactly("setContext", `${SERVICE_EXTENSION_CONTEXT_PREFIX}${VmServiceExtension.DebugPaint}`, undefined));

		// Re-applying after reload uses the new isolateId, silences disposed errors, and logs other errors.
		customRequest.onCall(0).rejects(new Error("Service connection disposed"));
		customRequest.onCall(1).rejects(new Error("Re-apply failed"));
		fireCustomEvent(session, "dart.serviceExtensionAdded", {
			extensionRPC: VmServiceExtension.DebugPaint,
			isolateId: "isolate-after-restart-1",
		});
		await waitForResult(() => customRequest.callCount === 1, "first re-apply attempt");
		assert.deepStrictEqual(customRequest.firstCall.args, [
			"callService",
			{ method: VmServiceExtension.DebugPaint, params: { enabled: true, isolateId: "isolate-after-restart-1" } },
		]);

		fireCustomEvent(session, "dart.serviceExtensionAdded", {
			extensionRPC: VmServiceExtension.DebugPaint,
			isolateId: "isolate-after-restart-2",
		});
		await waitForResult(() => errorSpy.callCount === 1, "re-apply error logged");
		assert.ok(errorSpy.firstCall.args[0] instanceof Error);
		assert.equal(errorSpy.firstCall.args[0].message, "Re-apply failed");

		// Ending the last session and starting a new session resets overrides so they are not re-sent.
		privateApi.debugCommands.handleDebugSessionEnd(session);
		const newSession = startFlutterSession("restart-session-2");
		const newRequest = sb.stub(newSession, "customRequest").resolves({});
		fireCustomEvent(newSession, "dart.serviceExtensionAdded", {
			extensionRPC: VmServiceExtension.DebugPaint,
			isolateId: "isolate-new-session",
		});
		assert.equal(newRequest.callCount, 0);
	});
});
