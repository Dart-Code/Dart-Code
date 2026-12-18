import { strict as assert } from "assert";
import * as vs from "vscode";
import { PromiseCompleter } from "../../../shared/utils";
import { fsPath } from "../../../shared/utils/fs";
import { activate, defer, fakeCancellationToken, flutterHelloWorldFolder, privateApi, sb, waitForResult } from "../../helpers";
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
		getDevToolsServerUri?: () => Promise<string | undefined> | undefined;
	}) {
		const createWidgetPreviewManagerForTest = privateApi.createWidgetPreviewManagerForTest;
		assert.ok(createWidgetPreviewManagerForTest, "Expected createWidgetPreviewManagerForTest to be defined");

		let showPreviewCommand: (() => Promise<void>) | undefined;
		sb.stub(vs.commands, "registerCommand").callsFake((command: string, callback: () => Promise<void>) => {
			if (command === "flutter.showWidgetPreview")
				showPreviewCommand = callback;
			return { dispose: () => undefined };
		});
		const withProgress = sb.stub(vs.window, "withProgress").resolves(undefined);

		const manager = createWidgetPreviewManagerForTest({
			behavior: options.behavior ?? "startLazily",
			devtoolsServerUri: options.getDevToolsServerUri ? undefined : (options.devtoolsServerUri ?? Promise.resolve(undefined)),
			dtdUri: options.dtdUri ?? Promise.resolve(undefined),
			getDevToolsServerUri: options.getDevToolsServerUri,
			location: options.location,
		});
		defer("Dispose Widget Preview manager", () => manager.dispose());

		const command = showPreviewCommand;
		assert.ok(command, "Expected flutter.showWidgetPreview command to be registered");
		return {
			manager,
			triggerShowPreview: () => command(),
			withProgress,
		};
	}

	/**
	 * Creates a minimal fake `WebviewView` that records rendered HTML and posted messages
	 * and can emit messages back to the extension host.
	 */
	function createFakeSidebarView() {
		const messageListeners: Array<(message: unknown) => unknown> = [];
		const postedMessages: unknown[] = [];
		let html = "";
		let options: vs.WebviewOptions = {};
		const webview: vs.Webview = {
			asWebviewUri: (uri: vs.Uri) => uri,
			cspSource: "vscode-webview://test",
			get html() { return html; },
			set html(v: string) { html = v; },
			onDidReceiveMessage: (listener: (message: unknown) => unknown) => {
				messageListeners.push(listener);
				return {
					dispose: () => {
						const index = messageListeners.indexOf(listener);
						if (index >= 0)
							messageListeners.splice(index, 1);
					},
				};
			},
			get options() { return options; },
			set options(v: vs.WebviewOptions) { options = v; },
			postMessage: (message: unknown) => {
				postedMessages.push(message);
				return Promise.resolve(true);
			},
		};
		const onDidChangeVisibility = new vs.EventEmitter<void>();
		const onDidDispose = new vs.EventEmitter<void>();
		defer("Dispose fake sidebar view emitters", () => {
			onDidChangeVisibility.dispose();
			onDidDispose.dispose();
		});
		const view: vs.WebviewView = {
			badge: undefined,
			description: undefined,
			onDidChangeVisibility: onDidChangeVisibility.event,
			onDidDispose: onDidDispose.event,
			show: () => undefined,
			title: undefined,
			viewType: "sidebarWidgetPreview",
			visible: true,
			webview,
		};
		return {
			fireReceiveMessage: async (message: unknown) => {
				for (const listener of [...messageListeners])
					await listener(message);
			},
			get html() { return html; },
			postedMessages,
			view,
		};
	}

	/**
	 * Stubs `vs.window.registerWebviewViewProvider` and captures the `sidebarWidgetPreview` provider.
	 */
	function captureSidebarProvider() {
		let sidebarProvider: vs.WebviewViewProvider | undefined;
		const registerProvider = sb.stub(vs.window, "registerWebviewViewProvider").callsFake((id: string, provider: vs.WebviewViewProvider) => {
			if (id === "sidebarWidgetPreview")
				sidebarProvider = provider;
			return { dispose: () => undefined };
		});
		return {
			get provider() { return sidebarProvider; },
			registerProvider,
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
		await waitForResult(() => findWidgetPreviewTabs().length === 1, "Expected Widget Preview tab to open");
		const firstTabs = findWidgetPreviewTabs();
		const firstPanel = createWebviewPanel.getCall(0).returnValue;
		await waitForResult(() => firstPanel.webview.html.includes("http://127.0.0.1:9123/"), "Expected first panel HTML to be populated");

		await vs.window.tabGroups.close(firstTabs[0]);
		await waitForResult(() => findWidgetPreviewTabs().length === 0, "Expected Widget Preview tab to close");

		await triggerShowPreview();

		assert.equal(createWebviewPanel.callCount, 2);
		await waitForResult(() => findWidgetPreviewTabs().length === 1, "Expected reopened Widget Preview tab to open");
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
		await waitForResult(() => findWidgetPreviewTabs().length === 1, "Expected Widget Preview tab to remain open");
		assert.equal(revealSpy.calledOnce, true);
	});

	it("does not create an embedded Flutter Widget Preview tab until startup succeeds", async () => {
		const spawn = ChildProcessSpawnStub.flutterWidgetPreview({ manual: true });
		const createWebviewPanel = sb.spy(vs.window, "createWebviewPanel");
		const errorSpy = sb.spy(privateApi.logger, "error");
		const { triggerShowPreview } = createManager({ location: "beside" });

		const firstShow = triggerShowPreview();
		await waitForResult(() => spawn.processes.length === 1, "Expected Widget Preview server to spawn");
		assert.equal(createWebviewPanel.called, false);
		assert.equal(findWidgetPreviewTabs().length, 0);

		emitWidgetPreviewStarted(spawn.processes[0]);
		await firstShow;

		assert.equal(createWebviewPanel.callCount, 1);
		await waitForResult(() => findWidgetPreviewTabs().length === 1, "Expected Widget Preview tab to open");
		const panel = createWebviewPanel.getCall(0).returnValue;
		await waitForResult(() => panel.webview.html.includes("http://127.0.0.1:9123/"), "Expected panel HTML to be populated");
		assert.equal(errorSpy.called, false);
	});

	it("does not open a blank embedded tab on startup failure, swallows withProgress rejections, and retries cleanly", async () => {
		const spawn = ChildProcessSpawnStub.flutterWidgetPreview({ manual: true });
		const createWebviewPanel = sb.spy(vs.window, "createWebviewPanel");
		const showWarningMessage = sb.stub(vs.window, "showWarningMessage").resolves(undefined);
		const { triggerShowPreview, withProgress } = createManager({ location: "beside" });

		let taskResultPromise: Promise<unknown> | undefined;
		withProgress.callsFake((_options, task) => {
			taskResultPromise = Promise.resolve(task({ report: () => undefined }, fakeCancellationToken));
			return Promise.reject(new Error("withProgress rejected"));
		});

		const firstShow = triggerShowPreview();
		await waitForResult(() => spawn.processes.length === 1, "Expected Widget Preview server to spawn");
		assert.equal(createWebviewPanel.called, false);

		spawn.processes[0].emit("exit", 65, null);
		spawn.processes[0].emit("close", 65, null);
		await firstShow;

		assert.ok(taskResultPromise);
		assert.equal(await taskResultPromise, undefined);
		assert.equal(createWebviewPanel.called, false);
		assert.equal(findWidgetPreviewTabs().length, 0);
		assert.equal(showWarningMessage.calledOnce, true);
		assert.ok(String(showWarningMessage.firstCall.args[0]).includes("Widget Preview server process terminated"));

		const secondShow = triggerShowPreview();
		await waitForResult(() => spawn.processes.length === 2, "Expected Widget Preview server to respawn on retry");
		assert.equal(createWebviewPanel.called, false);
		emitWidgetPreviewStarted(spawn.processes[1]);
		await secondShow;

		assert.equal(createWebviewPanel.callCount, 1);
		await waitForResult(() => findWidgetPreviewTabs().length === 1, "Expected Widget Preview tab to open");
		const panel = createWebviewPanel.getCall(0).returnValue;
		await waitForResult(() => panel.webview.html.includes("http://127.0.0.1:9123/"), "Expected retried panel HTML to be populated");
	});

	it("settles previewUrl cleanly when the server errors, closes without exit, or is disposed", async () => {
		const spawn = ChildProcessSpawnStub.flutterWidgetPreview({ manual: true });
		const createWebviewPanel = sb.spy(vs.window, "createWebviewPanel");
		const showWarningMessage = sb.stub(vs.window, "showWarningMessage").resolves(undefined);
		const errorSpy = sb.spy(privateApi.logger, "error");
		const { manager, triggerShowPreview } = createManager({ location: "beside" });

		// Async spawn error (without an exit event) rejects with the spawn error.
		const errorShow = triggerShowPreview();
		await waitForResult(() => spawn.processes.length === 1, "Expected first Widget Preview server to spawn");
		spawn.processes[0].emit("error", new Error("spawn ENOENT"));
		spawn.processes[0].emit("close", -2, null);
		await errorShow;
		assert.equal(createWebviewPanel.called, false);
		assert.equal(showWarningMessage.callCount, 1);
		assert.ok(String(showWarningMessage.firstCall.args[0]).includes("spawn ENOENT"));

		// Close event without a prior exit event settles previewUrl as a startup failure.
		const closeShow = triggerShowPreview();
		await waitForResult(() => spawn.processes.length === 2, "Expected second Widget Preview server to spawn");
		spawn.processes[1].emit("close", 1, null);
		await closeShow;
		assert.equal(createWebviewPanel.called, false);
		assert.equal(showWarningMessage.callCount, 2);
		assert.ok(String(showWarningMessage.secondCall.args[0]).includes("Widget Preview server process terminated"));

		// Dispose while starting resolves previewUrl cleanly without manager warning or error.
		// StdIOService still logs the emitted process error/exit events themselves.
		const disposeShow = triggerShowPreview();
		await waitForResult(() => spawn.processes.length === 3, "Expected third Widget Preview server to spawn");
		showWarningMessage.resetHistory();
		errorSpy.resetHistory();
		manager.dispose();
		spawn.processes[2].emit("error", new Error("post-dispose error"));
		spawn.processes[2].emit("exit", 1, null);
		await disposeShow;
		assert.equal(createWebviewPanel.called, false);
		assert.equal(showWarningMessage.called, false);
		assert.equal(
			errorSpy.getCalls().some((call) => String(call.args[0]).startsWith("Flutter Widget Preview:")),
			false,
		);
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
		await waitForResult(() => findWidgetPreviewTabs().length === 1, "Expected single Widget Preview tab to open");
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
		const captured = captureSidebarProvider();
		const executeCommand = sb.stub(vs.commands, "executeCommand").resolves();
		const { triggerShowPreview } = createManager({ location: "sidebar" });

		assert.equal(captured.registerProvider.calledOnce, true);
		assert.ok(captured.provider);
		assert.equal(createWebviewPanel.called, false);

		const firstShow = triggerShowPreview();
		await waitForResult(() => spawn.processes.length === 1, "Expected Widget Preview server to spawn");
		emitWidgetPreviewStarted(spawn.processes[0]);
		await firstShow;

		await triggerShowPreview();

		assert.equal(captured.registerProvider.calledOnce, true);
		assert.equal(createWebviewPanel.called, false);
		assert.equal(spawn.calls.length, 1);
		assert.equal(executeCommand.calledWithExactly("sidebarWidgetPreview.focus"), true);
	});

	it("resolves sidebar view with unavailable/Retry UI on startup failure and recovers on Retry click", async () => {
		const spawn = ChildProcessSpawnStub.flutterWidgetPreview({ manual: true });
		const showWarningMessage = sb.stub(vs.window, "showWarningMessage").resolves(undefined);
		const captured = captureSidebarProvider();
		sb.stub(vs.commands, "executeCommand").resolves();
		createManager({ location: "sidebar" });

		const provider = captured.provider;
		assert.ok(provider);
		const sidebar = createFakeSidebarView();
		const resolvePromise = provider.resolveWebviewView(sidebar.view, { state: undefined }, fakeCancellationToken);

		await waitForResult(() => spawn.processes.length === 1, "Expected Widget Preview server to spawn");
		spawn.processes[0].emit("exit", 65, null);
		spawn.processes[0].emit("close", 65, null);
		await resolvePromise;

		assert.equal(showWarningMessage.calledOnce, true);
		assert.ok(sidebar.html.includes("Flutter Widget Preview Unavailable"));
		assert.ok(sidebar.html.includes("Widget Preview server process terminated"));
		assert.ok(sidebar.html.includes('"showRetry":true'));

		await sidebar.fireReceiveMessage({ command: "retry" });
		await waitForResult(() => spawn.processes.length === 2, "Expected Retry click to spawn a new server");
		const startingMessage = sidebar.postedMessages.find((m) =>
			!!m && typeof m === "object" && "command" in m && m.command === "showMessage",
		) as { message?: { title?: string; showRetry?: boolean } } | undefined;
		assert.equal(startingMessage?.message?.title, "Starting Flutter Widget Preview…");
		assert.equal(startingMessage?.message?.showRetry, false);

		emitWidgetPreviewStarted(spawn.processes[1]);
		await waitForResult(
			() => sidebar.postedMessages.some((m) =>
				!!m && typeof m === "object" && "command" in m && m.command === "setUrls"
				&& "urls" in m && !!m.urls && typeof m.urls === "object" && "viewUrl" in m.urls
				&& m.urls.viewUrl === "http://127.0.0.1:9123/",
			),
			"Expected sidebar to receive live setUrls update after Retry",
		);
	});

	it("shows unavailable/Retry UI without auto-retrying when eager sidebar startup fails before reveal", async () => {
		const spawn = ChildProcessSpawnStub.flutterWidgetPreview({ manual: true });
		const showWarningMessage = sb.stub(vs.window, "showWarningMessage").resolves(undefined);
		const captured = captureSidebarProvider();
		sb.stub(vs.commands, "executeCommand").resolves();
		const { triggerShowPreview, withProgress } = createManager({ behavior: "startEagerly", location: "sidebar" });

		await waitForResult(() => spawn.processes.length === 1, "Expected eager Widget Preview server to spawn");
		spawn.processes[0].emit("exit", 65, null);
		spawn.processes[0].emit("close", 65, null);
		await waitForResult(() => showWarningMessage.calledOnce, "Expected startup failure warning");

		const provider = captured.provider;
		assert.ok(provider);
		const sidebar = createFakeSidebarView();
		await provider.resolveWebviewView(sidebar.view, { state: undefined }, fakeCancellationToken);

		assert.equal(spawn.calls.length, 1);
		assert.equal(withProgress.called, false);
		assert.ok(sidebar.html.includes("Flutter Widget Preview Unavailable"));
		assert.ok(sidebar.html.includes('"showRetry":true'));

		const retryShow = triggerShowPreview();
		await waitForResult(() => spawn.processes.length === 2, "Expected showWidgetPreview to retry failed eager startup");
		emitWidgetPreviewStarted(spawn.processes[1]);
		await retryShow;

		await waitForResult(
			() => sidebar.postedMessages.some((m) =>
				!!m && typeof m === "object" && "command" in m && m.command === "setUrls",
			),
			"Expected sidebar to receive live setUrls update after showWidgetPreview retry",
		);
	});

	it("skips showing progress when revealing sidebar after eager startup has already succeeded", async () => {
		const spawn = ChildProcessSpawnStub.flutterWidgetPreview({ manual: true });
		const captured = captureSidebarProvider();
		sb.stub(vs.commands, "executeCommand").resolves();
		const { withProgress } = createManager({ behavior: "startEagerly", location: "sidebar" });

		await waitForResult(() => spawn.processes.length === 1, "Expected eager Widget Preview server to spawn");
		emitWidgetPreviewStarted(spawn.processes[0]);

		const provider = captured.provider;
		assert.ok(provider);
		const sidebar = createFakeSidebarView();
		await provider.resolveWebviewView(sidebar.view, { state: undefined }, fakeCancellationToken);

		assert.equal(withProgress.called, false);
		assert.ok(sidebar.html.includes("http://127.0.0.1:9123/"));
	});

	it("passes --dtd-url and --devtools-server-address flags and ignores non-JSON stdout", async () => {
		const spawn = ChildProcessSpawnStub.flutterWidgetPreview({ manual: true });
		const errorSpy = sb.spy(privateApi.logger, "error");
		const { triggerShowPreview } = createManager({
			devtoolsServerUri: Promise.resolve("http://127.0.0.1:9100/"),
			dtdUri: Promise.resolve("ws://127.0.0.1:8123/dtd"),
			location: "beside",
		});

		const showPromise = triggerShowPreview();
		await waitForResult(() => spawn.processes.length === 1, "Expected Widget Preview server to spawn");

		spawn.assertFlutterCalls([{
			args: [
				"widget-preview",
				"start",
				"--machine",
				"--web-server",
				"--dtd-url",
				"ws://127.0.0.1:8123/dtd",
				"--devtools-server-address",
				"http://127.0.0.1:9100/",
			],
			cwd: fsPath(flutterHelloWorldFolder),
		}]);

		spawn.processes[0].stdout.emit("data", Buffer.from("Launching Flutter Widget Preview...\n"));
		emitWidgetPreviewStarted(spawn.processes[0]);
		await showPromise;

		await waitForResult(() => findWidgetPreviewTabs().length === 1, "Expected Widget Preview tab to open");
		assert.equal(errorSpy.called, false);
	});

	it("tracks and terminates the child PID reported by widget_preview.initializing on dispose", async () => {
		const spawn = ChildProcessSpawnStub.flutterWidgetPreview({ manual: true });
		const fakeChildPid = 999999;
		const killStub = sb.stub(process, "kill").callThrough();
		const fakePidKill = killStub.withArgs(fakeChildPid).returns(true);
		const { manager, triggerShowPreview } = createManager({ location: "beside" });

		const showPromise = triggerShowPreview();
		await waitForResult(() => spawn.processes.length === 1, "Expected Widget Preview server to spawn");

		spawn.processes[0].stdout.emit("data", Buffer.from(`${JSON.stringify([{ event: "widget_preview.initializing", params: {} }])}\n`));
		spawn.processes[0].stdout.emit("data", Buffer.from(`${JSON.stringify([{ event: "widget_preview.initializing", params: { pid: fakeChildPid } }])}\n`));
		emitWidgetPreviewStarted(spawn.processes[0]);
		await showPromise;

		manager.dispose();

		assert.equal(fakePidKill.calledOnceWithExactly(fakeChildPid), true);
	});

	it("does not spawn the server if disposed before DTD and DevTools URIs resolve", async () => {
		const spawn = ChildProcessSpawnStub.flutterWidgetPreview({ manual: true });
		const createWebviewPanel = sb.spy(vs.window, "createWebviewPanel");
		const showWarningMessage = sb.stub(vs.window, "showWarningMessage").resolves(undefined);
		const errorSpy = sb.spy(privateApi.logger, "error");
		const dtdUriCompleter = new PromiseCompleter<string | undefined>();
		const devToolsUriCompleter = new PromiseCompleter<string | undefined>();
		const { manager, triggerShowPreview } = createManager({
			devtoolsServerUri: devToolsUriCompleter.promise,
			dtdUri: dtdUriCompleter.promise,
			location: "beside",
		});

		const showPromise = triggerShowPreview();
		assert.equal(spawn.calls.length, 0);

		manager.dispose();
		dtdUriCompleter.resolve("ws://127.0.0.1:8123/dtd");
		devToolsUriCompleter.resolve("http://127.0.0.1:9100/");
		await showPromise;
		// Flush the constructor's Promise.allSettled().then(...) callback before checking spawn calls.
		await Promise.allSettled([dtdUriCompleter.promise, devToolsUriCompleter.promise]);
		await Promise.resolve();
		await Promise.resolve();

		assert.equal(spawn.calls.length, 0);
		assert.equal(createWebviewPanel.called, false);
		assert.equal(showWarningMessage.called, false);
		assert.equal(
			errorSpy.getCalls().some((call) => String(call.args[0]).startsWith("Flutter Widget Preview:")),
			false,
		);
	});

	it("handles synchronous spawn errors without opening a blank tab and allows retrying", async () => {
		ChildProcessSpawnStub.flutterWidgetPreview({ syncError: new Error("sync spawn failed") });
		const createWebviewPanel = sb.spy(vs.window, "createWebviewPanel");
		const showWarningMessage = sb.stub(vs.window, "showWarningMessage").resolves(undefined);
		const errorSpy = sb.spy(privateApi.logger, "error");
		const { triggerShowPreview } = createManager({ location: "beside" });

		await triggerShowPreview();

		assert.equal(createWebviewPanel.called, false);
		assert.equal(findWidgetPreviewTabs().length, 0);
		assert.equal(showWarningMessage.calledOnce, true);
		assert.ok(String(showWarningMessage.firstCall.args[0]).includes("sync spawn failed"));
		assert.equal(
			errorSpy.getCalls().some((call) => String(call.args[0]).includes("Failed to spawn process!")),
			true,
		);

		const retrySpawn = ChildProcessSpawnStub.flutterWidgetPreview({ manual: true });
		const retryShow = triggerShowPreview();
		await waitForResult(() => retrySpawn.processes.length === 1, "Expected Widget Preview server to respawn on retry");
		emitWidgetPreviewStarted(retrySpawn.processes[0]);
		await retryShow;

		assert.equal(createWebviewPanel.callCount, 1);
		await waitForResult(() => findWidgetPreviewTabs().length === 1, "Expected retried Widget Preview tab to open");
	});

	/** Collects any unhandled promise rejections emitted during a test. */
	function trackUnhandledRejections(): unknown[] {
		const rejections: unknown[] = [];
		const handler = (reason: unknown) => rejections.push(reason);
		process.on("unhandledRejection", handler);
		defer("Remove unhandledRejection listener", () => process.off("unhandledRejection", handler));
		return rejections;
	}

	it("starts without --devtools-server-address when devToolsServerUri rejects and avoids unhandled rejections", async () => {
		const rejections = trackUnhandledRejections();
		const spawn = ChildProcessSpawnStub.flutterWidgetPreview({ manual: true });
		const createWebviewPanel = sb.spy(vs.window, "createWebviewPanel");
		const showWarningMessage = sb.stub(vs.window, "showWarningMessage").resolves(undefined);
		const errorSpy = sb.spy(privateApi.logger, "error");
		const devtoolsCompleter = new PromiseCompleter<string | undefined>();

		const { triggerShowPreview } = createManager({
			devtoolsServerUri: devtoolsCompleter.promise,
			dtdUri: Promise.resolve("ws://127.0.0.1:8123/"),
			location: "beside",
		});

		const showPromise = triggerShowPreview();
		devtoolsCompleter.reject(new Error("Dart DevTools exited with code 1."));
		await waitForResult(() => spawn.processes.length === 1, "Expected Widget Preview server to spawn after DevTools failure");

		const args = spawn.calls[0].args ?? [];
		assert.ok(args.includes("--dtd-url"));
		assert.ok(args.includes("ws://127.0.0.1:8123/"));
		assert.equal(args.includes("--devtools-server-address"), false);
		assert.equal(
			errorSpy.getCalls().some((call) => String(call.args[0]).includes("Failed to get DevTools server address") && String(call.args[0]).includes("Dart DevTools exited with code 1.")),
			true,
		);

		emitWidgetPreviewStarted(spawn.processes[0]);
		await showPromise;

		assert.equal(createWebviewPanel.callCount, 1);
		await waitForResult(() => findWidgetPreviewTabs().length === 1, "Expected Widget Preview tab to open");
		assert.equal(showWarningMessage.called, false);
		assert.deepStrictEqual(rejections, []);
	});

	it("starts without --dtd-url when dtdUri rejects and still passes DevTools address", async () => {
		const rejections = trackUnhandledRejections();
		const spawn = ChildProcessSpawnStub.flutterWidgetPreview({ manual: true });
		const createWebviewPanel = sb.spy(vs.window, "createWebviewPanel");
		const showWarningMessage = sb.stub(vs.window, "showWarningMessage").resolves(undefined);
		const errorSpy = sb.spy(privateApi.logger, "error");
		const dtdCompleter = new PromiseCompleter<string | undefined>();

		const { triggerShowPreview } = createManager({
			devtoolsServerUri: Promise.resolve("http://127.0.0.1:9100/"),
			dtdUri: dtdCompleter.promise,
			location: "beside",
		});

		const showPromise = triggerShowPreview();
		dtdCompleter.reject(new Error("DTD failed to start"));
		await waitForResult(() => spawn.processes.length === 1, "Expected Widget Preview server to spawn after DTD failure");

		const args = spawn.calls[0].args ?? [];
		assert.equal(args.includes("--dtd-url"), false);
		assert.ok(args.includes("--devtools-server-address"));
		assert.ok(args.includes("http://127.0.0.1:9100/"));
		assert.equal(
			errorSpy.getCalls().some((call) => String(call.args[0]).includes("Failed to get DTD URI") && String(call.args[0]).includes("DTD failed to start")),
			true,
		);

		emitWidgetPreviewStarted(spawn.processes[0]);
		await showPromise;

		assert.equal(createWebviewPanel.callCount, 1);
		await waitForResult(() => findWidgetPreviewTabs().length === 1, "Expected Widget Preview tab to open");
		assert.equal(showWarningMessage.called, false);
		assert.deepStrictEqual(rejections, []);
	});

	it("does not emit unhandled rejections or spawn when disposed before devToolsServerUri rejects", async () => {
		const rejections = trackUnhandledRejections();
		const spawn = ChildProcessSpawnStub.flutterWidgetPreview({ manual: true });
		const errorSpy = sb.spy(privateApi.logger, "error");
		const devtoolsCompleter = new PromiseCompleter<string | undefined>();

		const { manager, triggerShowPreview } = createManager({
			devtoolsServerUri: devtoolsCompleter.promise,
			location: "beside",
		});

		const showPromise = triggerShowPreview();
		manager.dispose();
		devtoolsCompleter.reject(new Error("Late DevTools failure"));
		await showPromise;
		await new Promise((resolve) => setImmediate(resolve));

		assert.equal(spawn.calls.length, 0);
		assert.equal(
			errorSpy.getCalls().some((call) => String(call.args[0]).includes("Failed to get DevTools server address")),
			false,
		);
		assert.deepStrictEqual(rejections, []);
	});

	it("reads a fresh DevTools server URI promise when retrying startup", async () => {
		const rejections = trackUnhandledRejections();
		const spawn = ChildProcessSpawnStub.flutterWidgetPreview({ manual: true });
		sb.stub(vs.window, "showWarningMessage").resolves(undefined);
		let currentDevToolsUrl: Promise<string | undefined> | undefined = Promise.reject(new Error("Initial DevTools failure"));

		const { triggerShowPreview } = createManager({
			getDevToolsServerUri: () => currentDevToolsUrl,
			location: "beside",
		});

		// First attempt fails after spawning without --devtools-server-address.
		const firstShow = triggerShowPreview();
		await waitForResult(() => spawn.processes.length === 1, "Expected first Widget Preview server to spawn");
		assert.equal((spawn.calls[0].args ?? []).includes("--devtools-server-address"), false);
		spawn.processes[0].emit("exit", 65, null);
		spawn.processes[0].emit("close", 65, null);
		await firstShow;

		// Retry picks up the newly started DevTools server address.
		currentDevToolsUrl = Promise.resolve("http://127.0.0.1:9200/");
		const secondShow = triggerShowPreview();
		await waitForResult(() => spawn.processes.length === 2, "Expected retry to spawn second Widget Preview server");
		const retryArgs = spawn.calls[1].args ?? [];
		assert.ok(retryArgs.includes("--devtools-server-address"));
		assert.ok(retryArgs.includes("http://127.0.0.1:9200/"));

		emitWidgetPreviewStarted(spawn.processes[1]);
		await secondShow;
		assert.deepStrictEqual(rejections, []);
	});
});
