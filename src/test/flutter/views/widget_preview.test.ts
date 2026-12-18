import { strict as assert } from "assert";
import * as vs from "vscode";
import { PromiseCompleter } from "../../../shared/utils";
import { activate, defer, fakeCancellationToken, privateApi, sb, waitForResult } from "../../helpers";
import { ChildProcessSpawnStub, FakeProcess } from "../../mocks/child_process_spawn_stub";

describe("Flutter Widget Preview manager", () => {
	beforeEach("activate", () => activate());

	/**
	 * Stubs command registration and creates a `FlutterWidgetPreviewManager` for testing.
	 */
	function createManager(options: {
		location: "sidebar" | "beside";
		behavior?: "startEagerly" | "startLazily";
		dtdUri?: Promise<string | undefined>;
		devtoolsServerUri?: Promise<string | undefined>;
	}) {
		const createWidgetPreviewManagerForTest = privateApi.createWidgetPreviewManagerForTest;
		assert.ok(createWidgetPreviewManagerForTest, "Expected createWidgetPreviewManagerForTest to be defined");

		let showPreviewCommand: (() => Promise<void>) | undefined;
		sb.stub(vs.commands, "registerCommand").callsFake((command: string, callback: () => Promise<void>) => {
			if (command === "flutter.showWidgetPreview")
				showPreviewCommand = callback;
			return { dispose: () => undefined };
		});

		const manager = createWidgetPreviewManagerForTest({
			behavior: options.behavior ?? "startLazily",
			devtoolsServerUri: options.devtoolsServerUri ?? Promise.resolve(undefined),
			dtdUri: options.dtdUri ?? Promise.resolve(undefined),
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
	 * Stubs `registerWebviewViewProvider` for `"sidebarWidgetPreview"` and records posted messages.
	 */
	function stubSidebarProvider() {
		let sidebarProvider: vs.WebviewViewProvider | undefined;
		const registerProvider = sb.stub(vs.window, "registerWebviewViewProvider").callsFake((id: string, provider: vs.WebviewViewProvider) => {
			if (id === "sidebarWidgetPreview")
				sidebarProvider = provider;
			return { dispose: () => undefined };
		});

		const postedMessages: unknown[] = [];
		const receiveListeners: Array<(m: unknown) => unknown> = [];
		let html = "";
		let options: vs.WebviewOptions = {};
		const onDidDisposeEmitter = new vs.EventEmitter<void>();
		const webview: vs.Webview = {
			asWebviewUri: (uri: vs.Uri) => uri,
			cspSource: "vscode-webview://test",
			get html() { return html; },
			set html(v: string) { html = v; },
			onDidReceiveMessage: (fn: (e: unknown) => unknown) => {
				receiveListeners.push(fn);
				return { dispose: () => undefined };
			},
			get options() { return options; },
			set options(v: vs.WebviewOptions) { options = v; },
			postMessage: (m: unknown) => {
				postedMessages.push(m);
				return Promise.resolve(true);
			},
		};
		const view: vs.WebviewView = {
			badge: undefined,
			description: undefined,
			onDidChangeVisibility: new vs.EventEmitter<void>().event,
			onDidDispose: onDidDisposeEmitter.event,
			show: () => undefined,
			title: undefined,
			viewType: "sidebarWidgetPreview",
			visible: true,
			webview,
		};

		return {
			fireReceiveMessage: async (m: unknown) => {
				for (const listener of [...receiveListeners])
					await listener(m);
			},
			get html() { return html; },
			get provider() {
				assert.ok(sidebarProvider, "Expected sidebarWidgetPreview provider to be registered");
				return sidebarProvider;
			},
			postedMessages,
			registerProvider,
			view,
		};
	}

	/** Emits a `widget_preview.started` notification on `proc.stdout`. */
	function emitWidgetPreviewStarted(proc: FakeProcess, url = "http://127.0.0.1:9123/"): void {
		proc.stdout.emit("data", Buffer.from(`${JSON.stringify([{ event: "widget_preview.started", params: { url } }])}\n`));
	}

	/** Emits process exit failure on `proc.exit`/`close`. */
	function emitWidgetPreviewFailure(proc: FakeProcess, exitCode = 65): void {
		proc.exitCode = exitCode;
		proc.emit("exit", exitCode, null);
		proc.emit("close", exitCode, null);
	}

	function findWidgetPreviewTabs(): vs.Tab[] {
		return vs.window.tabGroups.all
			.flatMap((group) => group.tabs)
			.filter((tab) => tab.label === "Flutter Widget Preview");
	}

	/** Collects any unhandled rejections emitted during a test. */
	function trackUnhandledRejections(): unknown[] {
		const rejections: unknown[] = [];
		const handler = (reason: unknown) => rejections.push(reason);
		process.on("unhandledRejection", handler);
		defer("Remove unhandledRejection listener", () => process.off("unhandledRejection", handler));
		return rejections;
	}

	it("handles beside-mode startup failure without unhandled withProgress rejection or blank tab, and allows retrying", async () => {
		const rejections = trackUnhandledRejections();
		const spawn = ChildProcessSpawnStub.flutterWidgetPreview({ manual: true });
		const createWebviewPanel = sb.spy(vs.window, "createWebviewPanel");
		const showWarning = sb.stub(vs.window, "showWarningMessage").resolves(undefined);
		const withProgress = sb.spy(vs.window, "withProgress");
		const { triggerShowPreview } = createManager({ location: "beside" });

		// First attempt fails during startup.
		const firstShow = triggerShowPreview();
		await waitForResult(() => spawn.processes.length === 1, "Expected first Widget Preview server to spawn");
		assert.equal(withProgress.callCount, 1);

		emitWidgetPreviewFailure(spawn.processes[0]);
		await firstShow;
		await withProgress.firstCall.returnValue;

		assert.equal(createWebviewPanel.called, false);
		assert.equal(findWidgetPreviewTabs().length, 0);
		assert.equal(showWarning.calledOnce, true);
		assert.ok((showWarning.firstCall.args[0] as string).includes("Widget Preview server process terminated"));
		assert.deepStrictEqual(rejections, []);

		// Retrying after fixing the issue spawns a new server, shows progress again, and opens the panel on success.
		const secondShow = triggerShowPreview();
		await waitForResult(() => spawn.processes.length === 2, "Expected retry to spawn a second Widget Preview server");
		assert.equal(withProgress.callCount, 2);
		assert.equal(createWebviewPanel.called, false);

		emitWidgetPreviewStarted(spawn.processes[1]);
		await secondShow;
		await withProgress.secondCall.returnValue;

		assert.equal(createWebviewPanel.callCount, 1);
		await waitForResult(() => findWidgetPreviewTabs().length === 1, "Expected Widget Preview tab to open");
		const panel = createWebviewPanel.getCall(0).returnValue;
		await waitForResult(() => panel.webview.html.includes("http://127.0.0.1:9123/"), "Expected panel HTML to load preview URL");
		assert.deepStrictEqual(rejections, []);
	});

	it("reopens a closed beside-mode tab without restarting the server and coalesces concurrent calls", async () => {
		const spawn = ChildProcessSpawnStub.flutterWidgetPreview({ manual: true });
		const createWebviewPanel = sb.spy(vs.window, "createWebviewPanel");
		sb.stub(vs.window, "withProgress").callsFake((_, task) => task({ report: () => undefined }, fakeCancellationToken));
		const { triggerShowPreview } = createManager({ location: "beside" });

		const firstShow = triggerShowPreview();
		const concurrentShow = triggerShowPreview();
		await waitForResult(() => spawn.processes.length === 1, "Expected Widget Preview server to spawn");
		emitWidgetPreviewStarted(spawn.processes[0]);
		await Promise.all([firstShow, concurrentShow]);

		assert.equal(createWebviewPanel.callCount, 1);
		await waitForResult(() => findWidgetPreviewTabs().length === 1, "Expected Widget Preview tab to open");
		const firstTabs = findWidgetPreviewTabs();
		assert.equal(firstTabs.length, 1);

		const panel = createWebviewPanel.getCall(0).returnValue;
		const revealSpy = sb.spy(panel, "reveal");
		await triggerShowPreview();
		assert.equal(createWebviewPanel.callCount, 1);
		assert.equal(revealSpy.calledOnce, true);

		await vs.window.tabGroups.close(firstTabs[0]);
		await waitForResult(() => findWidgetPreviewTabs().length === 0, "Expected Widget Preview tab to close");

		await triggerShowPreview();
		assert.equal(createWebviewPanel.callCount, 2);
		await waitForResult(() => findWidgetPreviewTabs().length === 1, "Expected reopened Widget Preview tab to open");
		assert.equal(spawn.calls.length, 1);
	});

	it("finishes resolving sidebar view with unavailable message on startup failure and supports retrying via Retry button and command", async () => {
		const rejections = trackUnhandledRejections();
		const spawn = ChildProcessSpawnStub.flutterWidgetPreview({ manual: true });
		const showWarning = sb.stub(vs.window, "showWarningMessage").resolves(undefined);
		const withProgress = sb.spy(vs.window, "withProgress");
		const sidebar = stubSidebarProvider();
		sb.stub(vs.commands, "executeCommand").resolves();
		const { triggerShowPreview } = createManager({ location: "sidebar" });

		// Opening the sidebar triggers lazy startup and awaits resolution.
		const resolvePromise = sidebar.provider.resolveWebviewView(sidebar.view, { state: undefined }, fakeCancellationToken);
		await waitForResult(() => spawn.processes.length === 1, "Expected Widget Preview server to spawn on sidebar resolve");
		assert.equal(withProgress.callCount, 1);

		emitWidgetPreviewFailure(spawn.processes[0]);
		await resolvePromise;
		await withProgress.firstCall.returnValue;

		assert.equal(showWarning.calledOnce, true);
		assert.ok(sidebar.html.includes("Flutter Widget Preview Unavailable"));
		assert.ok(sidebar.html.includes("Widget Preview server process terminated"));
		assert.ok(sidebar.html.includes('id="retryButton"'));
		assert.deepStrictEqual(rejections, []);

		// Click the Retry button inside the sidebar, fail once more, then retry via flutter.showWidgetPreview and succeed.
		const retryClick = sidebar.fireReceiveMessage({ command: "retry" });
		await waitForResult(() => spawn.processes.length === 2, "Expected Retry button to spawn a new server");
		assert.equal(withProgress.callCount, 2);
		assert.ok(sidebar.postedMessages.some((m) => (m as { command?: string; message?: { title?: string } }).command === "showMessage" && (m as { message?: { title?: string } }).message?.title === "Starting Flutter Widget Preview…"));

		emitWidgetPreviewFailure(spawn.processes[1]);
		await retryClick;
		await withProgress.secondCall.returnValue;
		const lastFailMessage = sidebar.postedMessages.at(-1) as { command?: string; message?: { title?: string; showRetry?: boolean } };
		assert.equal(lastFailMessage.command, "showMessage");
		assert.equal(lastFailMessage.message?.title, "Flutter Widget Preview Unavailable");
		assert.equal(lastFailMessage.message?.showRetry, true);

		const commandRetry = triggerShowPreview();
		await waitForResult(() => spawn.processes.length === 3, "Expected command retry to spawn a third server");
		assert.equal(withProgress.callCount, 3);
		emitWidgetPreviewStarted(spawn.processes[2], "http://127.0.0.1:9456/");
		await commandRetry;
		await withProgress.thirdCall.returnValue;

		const lastMessage = sidebar.postedMessages.at(-1) as { command?: string; urls?: { viewUrl?: string } };
		assert.equal(lastMessage.command, "setUrls");
		assert.equal(lastMessage.urls?.viewUrl, "http://127.0.0.1:9456/");
		assert.deepStrictEqual(rejections, []);
	});

	it("shows unavailable state without auto-retrying when opening sidebar after an eager startup failure", async () => {
		const rejections = trackUnhandledRejections();
		const spawn = ChildProcessSpawnStub.flutterWidgetPreview({ manual: true });
		const showWarning = sb.stub(vs.window, "showWarningMessage").resolves(undefined);
		const withProgress = sb.spy(vs.window, "withProgress");
		const sidebar = stubSidebarProvider();
		sb.stub(vs.commands, "executeCommand").resolves();
		const { triggerShowPreview } = createManager({ behavior: "startEagerly", location: "sidebar" });

		await waitForResult(() => spawn.processes.length === 1, "Expected eager startup to spawn server");
		emitWidgetPreviewFailure(spawn.processes[0]);
		await waitForResult(() => showWarning.calledOnce, "Expected warning notification on eager startup failure");

		// Passive sidebar open after eager failure shows unavailable state without starting another server.
		await sidebar.provider.resolveWebviewView(sidebar.view, { state: undefined }, fakeCancellationToken);
		assert.equal(spawn.calls.length, 1);
		assert.equal(withProgress.called, false);
		assert.ok(sidebar.html.includes("Flutter Widget Preview Unavailable"));
		assert.deepStrictEqual(rejections, []);

		// Explicit retry via command starts a new server and loads the sidebar.
		const retryPromise = triggerShowPreview();
		await waitForResult(() => spawn.processes.length === 2, "Expected explicit retry to spawn server");
		assert.equal(withProgress.callCount, 1);
		emitWidgetPreviewStarted(spawn.processes[1]);
		await retryPromise;
		await withProgress.firstCall.returnValue;

		const lastMessage = sidebar.postedMessages.at(-1) as { command?: string; urls?: { viewUrl?: string } };
		assert.equal(lastMessage.command, "setUrls");
		assert.equal(lastMessage.urls?.viewUrl, "http://127.0.0.1:9123/");
	});

	it("unblocks pending sidebar resolution cleanly when disposed before startup completes", async () => {
		const dtdCompleter = new PromiseCompleter<string | undefined>();
		const showWarning = sb.stub(vs.window, "showWarningMessage").resolves(undefined);
		const errorSpy = sb.spy(privateApi.logger, "error");
		const sidebar = stubSidebarProvider();
		sb.stub(vs.commands, "executeCommand").resolves();
		sb.stub(vs.window, "withProgress").resolves(undefined);

		const sidebarMgr = createManager({ dtdUri: dtdCompleter.promise, location: "sidebar" });
		const resolvePromise = sidebar.provider.resolveWebviewView(sidebar.view, { state: undefined }, fakeCancellationToken);
		sidebarMgr.manager.dispose();
		await resolvePromise;
		assert.equal(sidebar.html, "");
		assert.equal(showWarning.called, false);
		assert.equal(errorSpy.called, false);
	});

	it("aborts pending beside showPreview cleanly when disposed before startup completes", async () => {
		const dtdCompleter = new PromiseCompleter<string | undefined>();
		const showWarning = sb.stub(vs.window, "showWarningMessage").resolves(undefined);
		const errorSpy = sb.spy(privateApi.logger, "error");
		const createWebviewPanel = sb.spy(vs.window, "createWebviewPanel");
		sb.stub(vs.window, "withProgress").resolves(undefined);

		const besideMgr = createManager({ dtdUri: dtdCompleter.promise, location: "beside" });
		const showPromise = besideMgr.triggerShowPreview();
		besideMgr.manager.dispose();
		dtdCompleter.resolve(undefined);
		await showPromise;

		assert.equal(createWebviewPanel.called, false);
		assert.equal(showWarning.called, false);
		assert.equal(errorSpy.called, false);
	});

	it("settles cleanly on async spawn error without exit and when widget_preview.started omits url", async () => {
		const rejections = trackUnhandledRejections();
		const showWarning = sb.stub(vs.window, "showWarningMessage").resolves(undefined);
		const withProgress = sb.spy(vs.window, "withProgress");
		const sidebar = stubSidebarProvider();
		sb.stub(vs.commands, "executeCommand").resolves();

		let attempt = 0;
		const spawn = ChildProcessSpawnStub.flutterWidgetPreview(() => {
			attempt++;
			return attempt === 1
				? { error: Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" }) }
				: { manual: true };
		});

		const { triggerShowPreview } = createManager({ location: "sidebar" });

		// Attempt 1: async spawn error (error + close without exit) settles sidebar and withProgress cleanly.
		await sidebar.provider.resolveWebviewView(sidebar.view, { state: undefined }, fakeCancellationToken);
		await withProgress.firstCall.returnValue;
		assert.equal(showWarning.calledOnce, true);
		assert.ok((showWarning.firstCall.args[0] as string).includes("ENOENT"));
		assert.ok(sidebar.html.includes("Flutter Widget Preview Unavailable"));
		assert.deepStrictEqual(rejections, []);

		// Attempt 2: widget_preview.started with missing URL transitions sidebar from Starting... back to Unavailable + Retry.
		const retryPromise = triggerShowPreview();
		await waitForResult(() => spawn.processes.length === 2, "Expected retry to spawn second server");
		spawn.processes[1].stdout.emit("data", Buffer.from(`${JSON.stringify([{ event: "widget_preview.started", params: {} }])}\n`));
		await retryPromise;
		await withProgress.secondCall.returnValue;

		assert.equal(showWarning.callCount, 2);
		const lastMessage = sidebar.postedMessages.at(-1) as { command?: string; message?: { title?: string; showRetry?: boolean } };
		assert.equal(lastMessage.command, "showMessage");
		assert.equal(lastMessage.message?.title, "Flutter Widget Preview Unavailable");
		assert.equal(lastMessage.message?.showRetry, true);
		assert.deepStrictEqual(rejections, []);
	});
});
