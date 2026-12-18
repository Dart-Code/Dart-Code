import { strict as assert } from "assert";
import * as vs from "vscode";
import { PromiseCompleter } from "../../../shared/utils";
import { activate, defer, privateApi, sb, waitForResult } from "../../helpers";
import { ChildProcessSpawnStub, FakeProcess } from "../../mocks/child_process_spawn_stub";

describe("Flutter Widget Preview manager", () => {
	beforeEach("activate", () => activate());

	/**
	 * Stubs command registration and creates a `FlutterWidgetPreviewManager` for testing.
	 */
	function createManager(options: { location: "sidebar" | "beside"; behavior?: "startEagerly" | "startLazily" }) {
		const createWidgetPreviewManagerForTest = privateApi.createWidgetPreviewManagerForTest;
		assert.ok(createWidgetPreviewManagerForTest, "Expected createWidgetPreviewManagerForTest to be defined");

		let showPreviewCommand: (() => Promise<void>) | undefined;
		sb.stub(vs.commands, "registerCommand").callsFake((command: string, callback: () => Promise<void>) => {
			if (command === "flutter.showWidgetPreview")
				showPreviewCommand = callback;
			return { dispose: () => undefined };
		});
		sb.stub(vs.window, "withProgress").resolves(undefined);

		const manager = createWidgetPreviewManagerForTest({
			behavior: options.behavior ?? "startLazily",
			devtoolsServerUri: Promise.resolve(undefined),
			dtdUri: Promise.resolve(undefined),
			location: options.location,
		});
		defer("Dispose Widget Preview manager", () => manager.dispose());

		const command = showPreviewCommand;
		assert.ok(command, "Expected flutter.showWidgetPreview command to be registered");
		return {
			manager,
			triggerShowPreview: () => command(),
		};
	}

	/**
	 * Emits a `widget_preview.started` machine notification on `proc.stdout`.
	 */
	function emitWidgetPreviewStarted(proc: FakeProcess, url = "http://127.0.0.1:9123/"): void {
		proc.stdout.emit("data", Buffer.from(`${JSON.stringify([{ event: "widget_preview.started", params: { url } }])}\n`));
	}

	function findWidgetPreviewTabs(): vs.Tab[] {
		return vs.window.tabGroups.all
			.flatMap((group) => group.tabs)
			.filter((tab) => tab.label === "Flutter Widget Preview");
	}

	it("reopens the embedded Flutter Widget Preview tab after it is closed without restarting the server", async () => {
		const spawn = ChildProcessSpawnStub.flutterWidgetPreview({ manual: true });
		const createWebviewPanel = sb.spy(vs.window, "createWebviewPanel");
		const { triggerShowPreview } = createManager({ location: "beside" });

		const firstShow = triggerShowPreview();
		await waitForResult(() => spawn.processes.length === 1, "Expected Widget Preview server to spawn");
		emitWidgetPreviewStarted(spawn.processes[0]);
		await firstShow;

		assert.equal(createWebviewPanel.callCount, 1);
		const firstTabs = findWidgetPreviewTabs();
		assert.equal(firstTabs.length, 1);
		const firstPanel = createWebviewPanel.getCall(0).returnValue;
		await waitForResult(() => firstPanel.webview.html.includes("http://127.0.0.1:9123/"), "Expected first panel HTML to be populated");

		await vs.window.tabGroups.close(firstTabs[0]);
		await waitForResult(() => findWidgetPreviewTabs().length === 0, "Expected Widget Preview tab to close");

		await triggerShowPreview();

		assert.equal(createWebviewPanel.callCount, 2);
		assert.equal(findWidgetPreviewTabs().length, 1);
		assert.equal(spawn.calls.length, 1);
		const secondPanel = createWebviewPanel.getCall(1).returnValue;
		await waitForResult(() => secondPanel.webview.html.includes("http://127.0.0.1:9123/"), "Expected reopened panel HTML to be populated");
	});

	it("reveals the existing embedded Flutter Widget Preview tab without creating a duplicate when already open", async () => {
		const spawn = ChildProcessSpawnStub.flutterWidgetPreview({ manual: true });
		const createWebviewPanel = sb.spy(vs.window, "createWebviewPanel");
		const { triggerShowPreview } = createManager({ location: "beside" });

		const firstShow = triggerShowPreview();
		await waitForResult(() => spawn.processes.length === 1, "Expected Widget Preview server to spawn");
		emitWidgetPreviewStarted(spawn.processes[0]);
		await firstShow;

		const panel = createWebviewPanel.getCall(0).returnValue;
		const revealSpy = sb.spy(panel, "reveal");

		await triggerShowPreview();

		assert.equal(createWebviewPanel.callCount, 1);
		assert.equal(findWidgetPreviewTabs().length, 1);
		assert.equal(revealSpy.calledOnce, true);
	});

	it("reopens cleanly when the embedded tab is closed while the server is still starting", async () => {
		const spawn = ChildProcessSpawnStub.flutterWidgetPreview({ manual: true });
		const createWebviewPanel = sb.spy(vs.window, "createWebviewPanel");
		const errorSpy = sb.spy(privateApi.logger, "error");
		const { triggerShowPreview } = createManager({ location: "beside" });

		const firstShow = triggerShowPreview();
		await waitForResult(() => spawn.processes.length === 1, "Expected Widget Preview server to spawn");
		assert.equal(createWebviewPanel.callCount, 1);

		await waitForResult(() => findWidgetPreviewTabs().length === 1, "Expected first Widget Preview tab to open");
		const firstTabs = findWidgetPreviewTabs();
		await vs.window.tabGroups.close(firstTabs[0]);
		await waitForResult(() => findWidgetPreviewTabs().length === 0, "Expected first Widget Preview tab to close");

		const secondShow = triggerShowPreview();
		assert.equal(createWebviewPanel.callCount, 2);
		await waitForResult(() => findWidgetPreviewTabs().length === 1, "Expected reopened Widget Preview tab to open");

		emitWidgetPreviewStarted(spawn.processes[0]);
		await Promise.all([firstShow, secondShow]);

		const secondPanel = createWebviewPanel.getCall(1).returnValue;
		await waitForResult(() => secondPanel.webview.html.includes("http://127.0.0.1:9123/"), "Expected reopened panel HTML to be populated");
		assert.equal(spawn.calls.length, 1);
		assert.equal(errorSpy.called, false);
	});

	it("handles closing an embedded tab before startup finishes and reopening afterwards", async () => {
		const spawn = ChildProcessSpawnStub.flutterWidgetPreview({ manual: true });
		const createWebviewPanel = sb.spy(vs.window, "createWebviewPanel");
		const errorSpy = sb.spy(privateApi.logger, "error");
		const { triggerShowPreview } = createManager({ location: "beside" });

		const firstShow = triggerShowPreview();
		await waitForResult(() => spawn.processes.length === 1, "Expected Widget Preview server to spawn");
		await waitForResult(() => findWidgetPreviewTabs().length === 1, "Expected first Widget Preview tab to open");
		const firstTabs = findWidgetPreviewTabs();

		await vs.window.tabGroups.close(firstTabs[0]);
		await waitForResult(() => findWidgetPreviewTabs().length === 0, "Expected Widget Preview tab to close");

		emitWidgetPreviewStarted(spawn.processes[0]);
		await firstShow;
		assert.equal(findWidgetPreviewTabs().length, 0);
		assert.equal(errorSpy.called, false);

		await triggerShowPreview();
		assert.equal(createWebviewPanel.callCount, 2);
		assert.equal(findWidgetPreviewTabs().length, 1);
		const secondPanel = createWebviewPanel.getCall(1).returnValue;
		await waitForResult(() => secondPanel.webview.html.includes("http://127.0.0.1:9123/"), "Expected reopened panel HTML to be populated");
	});

	it("coalesces concurrent showPreview calls during startup into a single embedded tab", async () => {
		const spawn = ChildProcessSpawnStub.flutterWidgetPreview({ manual: true });
		const createWebviewPanel = sb.spy(vs.window, "createWebviewPanel");
		const { triggerShowPreview } = createManager({ location: "beside" });

		const firstShow = triggerShowPreview();
		const secondShow = triggerShowPreview();
		await waitForResult(() => spawn.processes.length === 1, "Expected Widget Preview server to spawn");

		emitWidgetPreviewStarted(spawn.processes[0]);
		await Promise.all([firstShow, secondShow]);

		assert.equal(createWebviewPanel.callCount, 1);
		assert.equal(findWidgetPreviewTabs().length, 1);
	});

	it("ignores resolved preview URLs if WidgetPreviewEmbeddedView is disposed before they resolve", async () => {
		assert.ok(privateApi.webViewsForTest);
		const errorSpy = sb.spy(privateApi.logger, "error");
		const completer = new PromiseCompleter<{ viewUrl: string; authUrls: string[] | undefined }>();
		const view = privateApi.webViewsForTest.createWidgetPreviewEmbeddedView(completer.promise, "Flutter Widget Preview");

		view.dispose();
		completer.resolve({ authUrls: undefined, viewUrl: "http://127.0.0.1:9123/" });
		await Promise.resolve();
		await Promise.resolve();

		assert.equal(errorSpy.called, false);
	});

	it("registers sidebar view once and focuses it on showPreview when location is sidebar", async () => {
		const spawn = ChildProcessSpawnStub.flutterWidgetPreview({ manual: true });
		const createWebviewPanel = sb.spy(vs.window, "createWebviewPanel");
		let sidebarProvider: vs.WebviewViewProvider | undefined;
		const registerProvider = sb.stub(vs.window, "registerWebviewViewProvider").callsFake((id: string, provider: vs.WebviewViewProvider) => {
			if (id === "sidebarWidgetPreview")
				sidebarProvider = provider;
			return { dispose: () => undefined };
		});
		const executeCommand = sb.stub(vs.commands, "executeCommand").resolves();
		const { triggerShowPreview } = createManager({ location: "sidebar" });

		assert.equal(registerProvider.calledOnce, true);
		assert.ok(sidebarProvider);
		assert.equal(createWebviewPanel.called, false);

		const firstShow = triggerShowPreview();
		await waitForResult(() => spawn.processes.length === 1, "Expected Widget Preview server to spawn");
		emitWidgetPreviewStarted(spawn.processes[0]);
		await firstShow;

		await triggerShowPreview();

		assert.equal(registerProvider.calledOnce, true);
		assert.equal(createWebviewPanel.called, false);
		assert.equal(spawn.calls.length, 1);
		assert.equal(executeCommand.calledWithExactly("sidebarWidgetPreview.focus"), true);
	});
});
