import { strict as assert } from "assert";
import * as sinon from "sinon";
import * as vm from "vm";
import * as vs from "vscode";
import { CommandSource, cpuProfilerPage, devToolsPages, firebaseStudioEnvironmentVariableName, widgetInspectorPage } from "../../../shared/constants";
import { SIDEBAR_DEVTOOLS_AVAILABLE_PREFIX } from "../../../shared/constants.contexts";
import { DevToolsPage } from "../../../shared/interfaces";
import { PromiseCompleter } from "../../../shared/utils";
import { startFakeDebugSession } from "../../debug_helpers";
import { activate, defer, fakeCancellationToken, privateApi, sb, waitForResult } from "../../helpers";

interface MockFrameElement {
	id: string;
	src: string;
	classList: MockClassList;
	contentWindow: { focus: sinon.SinonSpy<[], void>; postMessage: sinon.SinonSpy<[unknown, string], void> } | null;
	onload: (() => void) | null;
	onerror: (() => void) | null;
	remove: sinon.SinonSpy<[], void>;
}

class MockClassList {
	private readonly classes: Set<string>;
	constructor(initial: string[] = []) { this.classes = new Set(initial); }
	public add(...tokens: string[]) { for (const t of tokens) this.classes.add(t); }
	public remove(...tokens: string[]) { for (const t of tokens) this.classes.delete(t); }
	public contains(token: string) { return this.classes.has(token); }
	public toggle(token: string, force?: boolean) {
		const next = force ?? !this.classes.has(token);
		if (next) this.classes.add(token);
		else this.classes.delete(token);
		return next;
	}
}

/** Creates an `EventEmitter` automatically disposed at the end of the current test. */
function deferredEmitter<T>(): vs.EventEmitter<T> {
	const emitter = new vs.EventEmitter<T>();
	defer("Dispose test EventEmitter", () => emitter.dispose());
	return emitter;
}

/**
 * Creates a fake VS Code `Webview` recorder capturing rendered HTML, options, and posted messages.
 */
function createRecorder() {
	const listeners: Array<(m: unknown) => unknown> = [];
	const postedMessages: unknown[] = [];
	let html = "";
	let options: vs.WebviewOptions = {};
	const webview: vs.Webview = {
		asWebviewUri: (uri: vs.Uri) => uri,
		cspSource: "vscode-webview://test",
		get html() { return html; },
		set html(v: string) { html = v; },
		onDidReceiveMessage: (fn: (e: unknown) => unknown) => {
			listeners.push(fn);
			return { dispose: () => { const i = listeners.indexOf(fn); if (i !== -1) listeners.splice(i, 1); } };
		},
		get options() { return options; },
		set options(v: vs.WebviewOptions) { options = v; },
		postMessage: (m: unknown) => { postedMessages.push(m); return Promise.resolve(true); },
	};
	return {
		fireReceiveMessage: async (m: unknown) => { for (const l of [...listeners]) await l(m); },
		get latestHtml() { return html; },
		postedMessages,
		webview,
	};
}

/**
 * Stubs `vscode.window` webview panel and sidebar view provider APIs for unit tests.
 */
function stubWebviewApis() {
	const panels: Array<ReturnType<typeof createRecorder>> = [];
	const providers = new Map<string, vs.WebviewViewProvider>();
	sb.stub(vs.window, "createWebviewPanel").callsFake(() => {
		const rec = createRecorder();
		panels.push(rec);
		const onDispose = deferredEmitter<void>();
		const onDidChangeViewState = deferredEmitter<vs.WebviewPanelOnDidChangeViewStateEvent>();
		const panel: vs.WebviewPanel = {
			active: true, dispose: () => { onDispose.fire(); onDispose.dispose(); onDidChangeViewState.dispose(); },
			onDidChangeViewState: onDidChangeViewState.event,
			onDidDispose: onDispose.event, options: {}, reveal: () => undefined,
			title: "", viewColumn: vs.ViewColumn.Beside, viewType: "test", visible: true, webview: rec.webview,
		};
		return panel;
	});
	const registerWebviewViewProvider = sb.stub(vs.window, "registerWebviewViewProvider").callsFake((id: string, provider: vs.WebviewViewProvider) => {
		providers.set(id, provider);
		return { dispose: () => providers.delete(id) };
	});
	return { panels, providers, registerWebviewViewProvider };
}

function fakeView(rec: ReturnType<typeof createRecorder>, onDidDispose?: vs.Event<void>): vs.WebviewView {
	return {
		badge: undefined, description: undefined,
		onDidChangeVisibility: deferredEmitter<void>().event,
		onDidDispose: onDidDispose ?? deferredEmitter<void>().event,
		show: () => undefined, title: undefined, viewType: "testView", visible: true, webview: rec.webview,
	};
}

/**
 * Parses rendered webview HTML and asserts strict nonce-based CSP and inline style constraints.
 */
function parseAndAssertStrictHtml(html: string) {
	const csp = /<meta\s+http-equiv="Content-Security-Policy"\s+content="([^"]*)">/i.exec(html);
	const scripts = [...html.matchAll(/<script\s+nonce="([^"]*)">([\s\S]*?)<\/script>/gi)];
	const styles = [...html.matchAll(/<style\s+nonce="([^"]*)">([\s\S]*?)<\/style>/gi)];
	const body = /<body>([\s\S]*?)<\/body>/i.exec(html);
	assert.ok(csp && scripts.length === 1 && styles.length === 1 && body);
	assert.ok(html.indexOf(csp[0]) < html.indexOf(scripts[0][0]) && html.indexOf(csp[0]) < html.indexOf(styles[0][0]));
	assert.equal(html.includes("'unsafe-inline'") || html.includes("'unsafe-eval'") || html.includes("srcdoc"), false);
	assert.equal(/\sstyle\s*=/i.test(body[1]), false);

	const scriptNonce = scripts[0][1];
	const cssNonce = styles[0][1];
	assert.notEqual(scriptNonce, cssNonce);
	assert.ok(Buffer.from(scriptNonce, "base64").length >= 16 && Buffer.from(cssNonce, "base64").length >= 16);

	const directives = new Map(csp[1].split(";").map((d) => d.trim()).filter(Boolean).map((d) => {
		const [k, ...v] = d.split(/\s+/);
		return [k, v];
	}));
	assert.deepStrictEqual(directives.get("default-src"), ["'none'"]);
	assert.deepStrictEqual(directives.get("script-src"), [`'nonce-${scriptNonce}'`]);
	assert.deepStrictEqual(directives.get("style-src"), [`'nonce-${cssNonce}'`]);
	assert.deepStrictEqual(directives.get("frame-src"), ["http:", "https:"]);
	return { bodyContent: body[1], cssNonce, scriptContent: scripts[0][2], scriptNonce };
}

/** Extracts initial `class` tokens and `src` attribute from the HTML start tag with `id`. */
function parseElement(html: string, id: string): { classes: string[]; src: string } | undefined {
	// Whitespace-delimited attributes avoid matching data-id/data-class/data-src.
	const tag = new RegExp(`<[^<>]*\\sid="${id}"[^<>]*>`, "i").exec(html)?.[0];
	if (!tag) return undefined;
	return {
		classes: (/\sclass="([^"]*)"/i.exec(tag)?.[1] ?? "").split(/\s+/).filter(Boolean),
		src: /\ssrc="([^"]*)"/i.exec(tag)?.[1] ?? "",
	};
}

/**
 * Executes the webview script in an isolated VM context backed by mock DOM, storage, and theme APIs.
 */
function createHarness(html: string, frameId: "devToolsFrame" | "widgetPreviewFrame", options?: { initialState?: unknown; autoCompleteAuth?: boolean; onPost?: (m: unknown) => unknown }) {
	const { bodyContent, scriptContent } = parseAndAssertStrictHtml(html);
	let background = "#1e1e1e";
	const bodyClassList = new MockClassList(["vscode-dark"]);
	const frameAttr = parseElement(bodyContent, frameId);
	assert.ok(frameAttr, `Expected element #${frameId} in webview body`);
	const msgAttr = parseElement(bodyContent, "messageContainer");
	const retryAttr = parseElement(bodyContent, "retryButton");
	const frame: MockFrameElement = {
		classList: new MockClassList(frameAttr.classes),
		contentWindow: { focus: sb.spy(() => undefined), postMessage: sb.spy((_m: unknown, _o: string) => undefined) },
		id: frameId, onerror: null, onload: null, remove: sb.spy(() => undefined), src: frameAttr.src,
	};
	const messageContainer = { classList: new MockClassList(msgAttr?.classes) };
	const messageTitle = { textContent: "" };
	const messageBody = { textContent: "" };
	const retryListeners: Array<() => unknown> = [];
	const retryButton = {
		addEventListener: (ev: string, fn: () => unknown) => { if (ev === "click") retryListeners.push(fn); },
		classList: new MockClassList(retryAttr?.classes),
	};
	const authFrames: MockFrameElement[] = [];
	const sentToExtension: unknown[] = [];
	const pendingPosts: Array<Promise<unknown>> = [];
	const savedStates: unknown[] = [];
	async function flushPendingPosts(): Promise<void> {
		while (pendingPosts.length) {
			const batch = pendingPosts.splice(0);
			await Promise.all(batch);
		}
	}
	const clipboardWrites: string[] = [];
	const keyboardEvents: unknown[] = [];
	const winListeners = new Map<string, Array<(e: unknown) => unknown>>();
	const docListeners = new Map<string, Array<(e: unknown) => unknown>>();
	const observers: Array<(m: Array<{ type: string; attributeName: string }>) => void> = [];
	const docBody = {
		appendChild: (el: MockFrameElement) => {
			authFrames.push(el);
			if (options?.autoCompleteAuth ?? true) queueMicrotask(() => el.onload?.());
		},
		classList: bodyClassList,
	};
	const docObj = {
		activeElement: null as unknown,
		addEventListener: (ev: string, fn: (e: unknown) => unknown) => docListeners.set(ev, [...(docListeners.get(ev) ?? []), fn]),
		body: docBody,
		createElement: (): MockFrameElement => ({ classList: new MockClassList(), contentWindow: null, id: "", onerror: null, onload: null, remove: sb.spy(() => undefined), src: "" }),
		documentElement: {},
		getElementById: (id: string) => {
			if (id === frameId) return frame;
			if (msgAttr && id === "messageContainer") return messageContainer;
			if (id === "messageTitle" && parseElement(bodyContent, id)) return messageTitle;
			if (id === "messageBody" && parseElement(bodyContent, id)) return messageBody;
			if (retryAttr && id === "retryButton") return retryButton;
			return null;
		},
	};
	const winObj: Record<string, unknown> = {
		addEventListener: (ev: string, fn: (e: unknown) => unknown) => winListeners.set(ev, [...(winListeners.get(ev) ?? []), fn]),
		dispatchEvent: (e: unknown) => { keyboardEvents.push(e); return true; },
	};
	winObj.window = winObj;

	const ctx = vm.createContext({
		KeyboardEvent: class { constructor(public readonly type: string, public readonly init: unknown) { } },
		MutationObserver: class {
			constructor(private readonly cb: (m: Array<{ type: string; attributeName: string }>) => void) { }
			public observe(target: unknown, opts?: { attributes?: boolean; attributeFilter?: string[]; attributeOldValue?: boolean }) {
				// Record only observers watching class attribute mutations on document.body.
				const watchesAttrs = opts?.attributes === true || (opts?.attributes !== false && (!!opts?.attributeFilter || !!opts?.attributeOldValue));
				const matchesClass = !opts?.attributeFilter || opts.attributeFilter.includes("class");
				if (target === docBody && watchesAttrs && matchesClass && !observers.includes(this.cb))
					observers.push(this.cb);
			}
		},
		URL,
		acquireVsCodeApi: () => ({
			getState: () => options?.initialState,
			postMessage: (m: unknown) => {
				sentToExtension.push(m);
				const result = options?.onPost?.(m);
				if (result !== undefined)
					pendingPosts.push(Promise.resolve(result));
			},
			setState: (s: unknown) => { savedStates.push(s); },
		}),
		clearTimeout,
		console: { log: () => undefined, warn: () => undefined },
		document: docObj,
		encodeURIComponent,
		getComputedStyle: (el: unknown) => ({
			getPropertyValue: (p: string) => {
				if (el !== docObj.documentElement) return "";
				if (p === "--vscode-editor-background" || p === "--vscode-sideBar-background") return background;
				return (p === "--vscode-editor-foreground" || p === "--vscode-sideBar-foreground" || p === "--vscode-sideBarTitle-foreground") ? "#cccccc" : "";
			},
		}),
		navigator: { clipboard: { writeText: (t: string) => { clipboardWrites.push(t); return Promise.resolve(); } } },
		setTimeout,
		window: winObj,
	});
	vm.runInContext(scriptContent, ctx);
	for (const fn of docListeners.get("DOMContentLoaded") ?? []) fn({});
	assert.ok(observers.length > 0, "Expected MutationObserver.observe(document.body, ...) to be called");

	return {
		authFrames, clipboardWrites, flushPendingPosts, frame, keyboardEvents, messageBody, messageContainer, messageTitle, retryButton, savedStates, sentToExtension,
		clickRetry: async () => { for (const fn of retryListeners) await fn(); await flushPendingPosts(); },
		dispatchMessage: async (event: { data: unknown; origin: string; source: unknown }) => { for (const fn of winListeners.get("message") ?? []) await fn(event); await flushPendingPosts(); },
		dispatchWindowKeydown: () => { docObj.activeElement = docBody; for (const fn of winListeners.get("keydown") ?? []) fn({}); },
		simulateThemeChange: (isLight: boolean, bg: string) => {
			background = bg;
			bodyClassList.toggle("vscode-light", isLight);
			bodyClassList.toggle("vscode-dark", !isLight);
			for (const cb of observers) cb([{ attributeName: "class", type: "attributes" }]);
		},
		triggerLoad: async () => { for (const fn of winListeners.get("load") ?? []) await fn({}); await flushPendingPosts(); },
	};
}

function getStateKey(html: string): string {
	const { scriptContent } = parseAndAssertStrictHtml(html);
	const m = /vscode\.getState\(\)\?\.([^;\s]+);/.exec(scriptContent);
	assert.ok(m);
	return m[1];
}

function getHostToken(message: unknown): string {
	assert.ok(message && typeof message === "object" && "dartCodeHostToken" in message);
	const token = message.dartCodeHostToken;
	if (typeof token !== "string") assert.fail("Expected string dartCodeHostToken");
	return token;
}

function assertSetUrlsMessage(message: unknown, expectedViewUrl: string): void {
	assert.ok(message && typeof message === "object" && "command" in message && "urls" in message);
	assert.equal(message.command, "_dart-code.setUrls");
	assert.ok(message.urls && typeof message.urls === "object" && "viewUrl" in message.urls);
	assert.equal(message.urls.viewUrl, expectedViewUrl);
}

function setFirebaseEnv(enabled: boolean): void {
	const prev = process.env[firebaseStudioEnvironmentVariableName];
	defer("Restore Firebase env", () => {
		if (prev === undefined) delete process.env[firebaseStudioEnvironmentVariableName];
		else process.env[firebaseStudioEnvironmentVariableName] = prev;
	});
	if (enabled) process.env[firebaseStudioEnvironmentVariableName] = "1";
	else delete process.env[firebaseStudioEnvironmentVariableName];
}

/**
 * Creates a `SidebarDevTools` instance disposed at test end and resets its availability
 * context key unless the page is already backed by a sidebar view from activation.
 */
function createSidebarDevToolsForTest(page: DevToolsPage) {
	assert.ok(privateApi.webViewsForTest);
	const sidebar = privateApi.webViewsForTest.createSidebarDevTools(page);
	defer(`Dispose SidebarDevTools (${page.id})`, () => sidebar.dispose());
	if (privateApi.devTools.getDevToolsLocation(page.id) !== "sidebar") {
		defer(`Reset ${SIDEBAR_DEVTOOLS_AVAILABLE_PREFIX}${page.id} context`, () =>
			vs.commands.executeCommand("setContext", `${SIDEBAR_DEVTOOLS_AVAILABLE_PREFIX}${page.id}`, undefined));
	}
	return sidebar;
}

describe("DevTools and Widget Preview webviews", () => {
	beforeEach("activate", () => activate());
	beforeEach("stub DevTools URL", () => {
		const orig = privateApi.devTools.devtoolsUrl;
		defer("Restore devtoolsUrl", () => privateApi.devTools.devtoolsUrl = orig);
		privateApi.devTools.devtoolsUrl = Promise.resolve("http://127.0.0.1:9100/");
	});

	it("renders fresh random CSP nonces across all webviews and escapes inline Widget Preview payloads", async () => {
		const { panels, providers } = stubWebviewApis();
		assert.ok(privateApi.webViewsForTest);

		createSidebarDevToolsForTest(widgetInspectorPage);
		const sProvider = providers.get("sidebarDevToolsInspector");
		assert.ok(sProvider);
		const sRec1 = createRecorder();
		const sRec2 = createRecorder();
		await sProvider.resolveWebviewView(fakeView(sRec1), { state: undefined }, fakeCancellationToken);
		await sProvider.resolveWebviewView(fakeView(sRec2), { state: undefined }, fakeCancellationToken);
		const sParsed1 = parseAndAssertStrictHtml(sRec1.latestHtml);
		const sParsed2 = parseAndAssertStrictHtml(sRec2.latestHtml);
		assert.notEqual(sParsed1.scriptNonce, sParsed2.scriptNonce);
		assert.notEqual(sParsed1.cssNonce, sParsed2.cssNonce);

		await privateApi.devTools.spawn(undefined, { location: "beside", pageId: "logging" }, false);
		await privateApi.devTools.spawn(undefined, { location: "beside", pageId: "memory" }, false);
		defer("Dispose DevTools panels", () => {
			for (const id of ["logging", "memory"]) for (const p of [...(privateApi.devTools.devToolsEmbeddedViews[id] ?? [])]) p.dispose();
		});
		const eParsed1 = parseAndAssertStrictHtml(panels[0].latestHtml);
		const eParsed2 = parseAndAssertStrictHtml(panels[1].latestHtml);
		assert.notEqual(eParsed1.scriptNonce, eParsed2.scriptNonce);
		assert.notEqual(eParsed1.cssNonce, eParsed2.cssNonce);

		const legacy = privateApi.webViewsForTest.createLegacyPostMessageSidebar();
		defer("Dispose legacy sidebar", () => legacy.dispose());
		const lProvider = providers.get("dartFlutterSidebar");
		assert.ok(lProvider);
		const lRec = createRecorder();
		await lProvider.resolveWebviewView(fakeView(lRec), { state: undefined }, fakeCancellationToken);
		parseAndAssertStrictHtml(lRec.latestHtml);

		const wpUrls = Promise.resolve({ authUrls: undefined, viewUrl: "http://127.0.0.1:9200/?x=</script><script>alert(1)</script>" });
		const wpEmb = privateApi.webViewsForTest.createWidgetPreviewEmbeddedView(wpUrls, "WP");
		const wpSide = privateApi.webViewsForTest.createWidgetPreviewSidebarView(wpUrls);
		defer("Dispose Widget Preview", () => { wpEmb.dispose(); wpSide.dispose(); });
		await wpUrls;
		const wpProvider = providers.get("sidebarWidgetPreview");
		assert.ok(wpProvider);
		const wpSideRec = createRecorder();
		await wpProvider.resolveWebviewView(fakeView(wpSideRec), { state: undefined }, fakeCancellationToken);

		const wpEmbParsed = parseAndAssertStrictHtml(panels[2].latestHtml);
		const wpSideParsed = parseAndAssertStrictHtml(wpSideRec.latestHtml);
		assert.equal(wpEmbParsed.scriptContent.includes("</script>"), false);
		assert.notEqual(wpEmbParsed.scriptNonce, wpSideParsed.scriptNonce);
	});

	it("handles SidebarDevTools placeholder, host tokens, frame source/origin checks, remote/cloud URLs, races, and restore", async () => {
		const { providers } = stubWebviewApis();
		assert.ok(privateApi.webViewsForTest);
		const sidebar = createSidebarDevToolsForTest(widgetInspectorPage);
		const provider = providers.get("sidebarDevToolsInspector");
		assert.ok(provider);
		const rec = createRecorder();
		await provider.resolveWebviewView(fakeView(rec), { state: undefined }, fakeCancellationToken);
		await Promise.resolve();

		const openInBrowser = sb.stub(privateApi.envUtils, "openInBrowser").resolves(true);
		const harness = createHarness(rec.latestHtml, "devToolsFrame", { onPost: (m) => rec.fireReceiveMessage(m) });
		const hostToken = getHostToken(rec.postedMessages[0]);

		// Initial unload renders plain-text placeholder without srcdoc and skips sendTheme.
		await harness.dispatchMessage({ data: rec.postedMessages[0], origin: "vscode-webview://host", source: null });
		assert.equal(harness.frame.src, "about:blank");
		assert.equal(harness.frame.classList.contains("hidden"), true);
		assert.equal(harness.messageContainer.classList.contains("hidden"), false);
		assert.equal(harness.messageTitle.textContent, "Not Connected");
		assert.equal(harness.messageBody.textContent, "Run a new debug session to connect");
		harness.simulateThemeChange(true, "#ffffff");
		assert.equal(harness.frame.contentWindow?.postMessage.called, false);

		// Rejects unauthenticated, non-object, and non-http(s) host commands.
		for (const bad of [null, "str", { command: "_dart-code.setUrls", urls: { viewUrl: "https://evil.example/" } }, { command: "_dart-code.setUrls", dartCodeHostToken: "bad", urls: { viewUrl: "https://evil.example/" } }, { command: "_dart-code.setUrls", dartCodeHostToken: hostToken, urls: { viewUrl: "javascript:alert(1)" } }])
			await harness.dispatchMessage({ data: bad, origin: "https://evil.example", source: null });
		assert.equal(harness.frame.src, "about:blank");

		// Literal textContent on custom message.
		await harness.dispatchMessage({ data: { command: "_dart-code.showMessage", dartCodeHostToken: hostToken, message: "<b>msg</b>", title: "<img src=x>" }, origin: "vscode-webview://host", source: null });
		assert.equal(harness.messageTitle.textContent, "<img src=x>");
		assert.equal(harness.messageBody.textContent, "<b>msg</b>");

		// Local load + unload + reconnect on identical URL.
		const localUrl = "http://127.0.0.1:9100/inspector?cacheBust=1";
		await sidebar.setUrls({ authUrls: undefined, viewUrl: localUrl }, false);
		await harness.dispatchMessage({ data: rec.postedMessages.at(-1), origin: "vscode-webview://host", source: null });
		const loadedSrc = harness.frame.src;
		assert.ok(loadedSrc.startsWith(localUrl));
		assert.equal(harness.frame.classList.contains("hidden"), false);
		assert.equal(harness.messageContainer.classList.contains("hidden"), true);

		// Frame source/origin checks and non-string launchUrl payload guard.
		await harness.dispatchMessage({ data: { command: "launchUrl", data: { url: "https://flutter.dev" } }, origin: "http://127.0.0.1:9100", source: { postMessage: sb.spy(() => undefined) } });
		await harness.dispatchMessage({ data: { command: "launchUrl", data: { url: "http://evil.example" } }, origin: "http://evil.example", source: harness.frame.contentWindow });
		await harness.dispatchMessage({ data: { command: "launchUrl", data: { url: "https://flutter.dev" } }, origin: "null", source: harness.frame.contentWindow });
		await harness.dispatchMessage({ data: { command: "launchUrl", data: { url: 123 } }, origin: "http://127.0.0.1:9100", source: harness.frame.contentWindow });
		assert.equal(openInBrowser.called, false);

		await harness.dispatchMessage({ data: { command: "launchUrl", data: { url: "https://flutter.dev/docs" } }, origin: "http://127.0.0.1:9100", source: harness.frame.contentWindow });
		assert.equal(openInBrowser.calledOnceWithExactly("https://flutter.dev/docs"), true);

		// Theme sync targets expectedFrameOrigin (never "*").
		harness.simulateThemeChange(false, "#222222");
		assert.equal(harness.frame.contentWindow?.postMessage.calledOnce, true);
		assert.equal(harness.frame.contentWindow?.postMessage.firstCall.args[1], "http://127.0.0.1:9100");

		// Unload clears frameUrl state, resets to about:blank, and reconnects on identical URL.
		sidebar.unload();
		await harness.dispatchMessage({ data: rec.postedMessages.at(-1), origin: "vscode-webview://host", source: null });
		assert.equal(harness.frame.src, "about:blank");
		const lastState = harness.savedStates.at(-1) as Record<string, { frameUrl?: unknown }>;
		assert.equal(lastState[getStateKey(rec.latestHtml)].frameUrl, undefined);

		await sidebar.setUrls({ authUrls: undefined, viewUrl: localUrl }, false);
		await harness.dispatchMessage({ data: rec.postedMessages.at(-1), origin: "vscode-webview://host", source: null });
		assert.equal(harness.frame.src, loadedSrc.replace("theme=light&backgroundColor=ffffff", "theme=dark&backgroundColor=222222"));
		assert.equal(harness.frame.classList.contains("hidden"), false);
		assert.equal(harness.messageContainer.classList.contains("hidden"), true);

		// Refresh reloads active frame and is a no-op when unloaded.
		let reloads = 0;
		let currentSrc = harness.frame.src;
		Object.defineProperty(harness.frame, "src", { get: () => currentSrc, set: (v: string) => { reloads++; currentSrc = v; } });
		sidebar.reload();
		await harness.dispatchMessage({ data: rec.postedMessages.at(-1), origin: "vscode-webview://host", source: null });
		assert.equal(reloads, 1);
		sidebar.unload();
		await harness.dispatchMessage({ data: rec.postedMessages.at(-1), origin: "vscode-webview://host", source: null });
		reloads = 0;
		sidebar.reload();
		await harness.dispatchMessage({ data: rec.postedMessages.at(-1), origin: "vscode-webview://host", source: null });
		assert.equal(reloads, 0);

		// IPv6 and non-Firebase WSL/SSH forwarding (authUrls dropped when MONOSPACE_ENV unset).
		setFirebaseEnv(false);
		const asExternalUri = sb.stub(vs.env, "asExternalUri");
		asExternalUri.callsFake((uri: vs.Uri) => Promise.resolve(uri));
		await sidebar.setUrls({ authUrls: undefined, viewUrl: "http://[::1]:9100/inspector?c=1" }, false);
		await harness.dispatchMessage({ data: rec.postedMessages.at(-1), origin: "vscode-webview://host", source: null });
		assert.ok(harness.frame.src.startsWith("http://[::1]:9100/inspector"));
		asExternalUri.callsFake((uri: vs.Uri) => Promise.resolve(vs.Uri.parse(`http://localhost:19100${uri.path}?${uri.query}`)));
		await sidebar.setUrls({ authUrls: ["ws://127.0.0.1:54321/ws"], viewUrl: "http://127.0.0.1:9100/inspector?c=wsl" }, false);
		await harness.dispatchMessage({ data: rec.postedMessages.at(-1), origin: "vscode-webview://host", source: null });
		assert.equal(harness.authFrames.length, 0);
		assert.ok(harness.frame.src.startsWith("http://localhost:19100/inspector"));

		// Firebase Studio HTTPS mapping + CSS-hidden auth iframe + async unload race.
		setFirebaseEnv(true);
		asExternalUri.callsFake((uri: vs.Uri) => {
			const port = uri.authority.split(":").pop() ?? "80";
			return Promise.resolve(vs.Uri.parse(`https://${port}-firebase.cluster.cloudworkstations.dev${uri.path}?${uri.query}`));
		});
		const raceHarness = createHarness(rec.latestHtml, "devToolsFrame", { autoCompleteAuth: false, onPost: (m) => rec.fireReceiveMessage(m) });
		await sidebar.setUrls({ authUrls: ["wss://127.0.0.1:54321/ws"], viewUrl: "http://127.0.0.1:9100/inspector?c=fb" }, false);
		const pendingLoad = raceHarness.dispatchMessage({ data: rec.postedMessages.at(-1), origin: "vscode-webview://host", source: null });
		assert.equal(raceHarness.authFrames.length, 1);
		assert.equal(raceHarness.authFrames[0].src, "https://54321-firebase.cluster.cloudworkstations.dev/");
		assert.equal(raceHarness.authFrames[0].classList.contains("hidden"), true);
		sidebar.unload();
		await raceHarness.dispatchMessage({ data: rec.postedMessages.at(-1), origin: "vscode-webview://host", source: null });
		raceHarness.authFrames[0].onload?.();
		await pendingLoad;
		assert.equal(raceHarness.frame.src, "about:blank");
		assert.equal(raceHarness.messageContainer.classList.contains("hidden"), false);

		// handleUrlAuth skips non-http(s) authUrls without creating an iframe.
		await raceHarness.dispatchMessage({ data: { command: "_dart-code.setUrls", dartCodeHostToken: hostToken, urls: { authUrls: ["javascript:alert(1)"], viewUrl: "https://9100-firebase.cluster.cloudworkstations.dev/inspector?c=fb2" } }, origin: "vscode-webview://host", source: null });
		assert.equal(raceHarness.authFrames.length, 1);
		assert.ok(raceHarness.frame.src.startsWith("https://9100-firebase.cluster.cloudworkstations.dev/inspector?c=fb2"));

		// Reverting to the currently loaded URL cancels any stale in-flight auth request.
		const pendingSwitch = raceHarness.dispatchMessage({ data: { command: "_dart-code.setUrls", dartCodeHostToken: hostToken, urls: { authUrls: ["https://54321-firebase.cluster.cloudworkstations.dev/"], viewUrl: "https://9100-firebase.cluster.cloudworkstations.dev/inspector?c=fb3" } }, origin: "vscode-webview://host", source: null });
		assert.equal(raceHarness.authFrames.length, 2);
		await raceHarness.dispatchMessage({ data: { command: "_dart-code.setUrls", dartCodeHostToken: hostToken, urls: { authUrls: undefined, viewUrl: "https://9100-firebase.cluster.cloudworkstations.dev/inspector?c=fb2" } }, origin: "vscode-webview://host", source: null });
		raceHarness.authFrames[1].onload?.();
		await pendingSwitch;
		assert.ok(raceHarness.frame.src.startsWith("https://9100-firebase.cluster.cloudworkstations.dev/inspector?c=fb2"));

		// State restore on load validates http(s) origin.
		const stateKey = getStateKey(rec.latestHtml);
		const restored = createHarness(rec.latestHtml, "devToolsFrame", { initialState: { [stateKey]: { frameUrl: "https://restored.example:8443/inspector" } }, onPost: (m) => rec.fireReceiveMessage(m) });
		await restored.triggerLoad();
		assert.equal(restored.frame.src, "https://restored.example:8443/inspector");
		openInBrowser.resetHistory();
		await restored.dispatchMessage({ data: { command: "launchUrl", data: { url: "https://dart.dev" } }, origin: "https://restored.example:8443", source: restored.frame.contentWindow });
		assert.equal(openInBrowser.calledOnceWithExactly("https://dart.dev"), true);

		const badRestored = createHarness(rec.latestHtml, "devToolsFrame", { initialState: { [stateKey]: { frameUrl: "javascript:alert(1)" } } });
		await badRestored.triggerLoad();
		assert.equal(badRestored.frame.src, "about:blank");
	});

	it("buffers SidebarDevTools URLs until revealed and focuses the view when forceShow is true", async () => {
		const { providers } = stubWebviewApis();
		assert.ok(privateApi.webViewsForTest);
		const exposeUrlSpy = sb.spy(privateApi.envUtils, "exposeUrl");
		const executeCommand = sb.stub(vs.commands, "executeCommand").callThrough();
		const setContextCommand = executeCommand.withArgs("setContext", `${SIDEBAR_DEVTOOLS_AVAILABLE_PREFIX}${widgetInspectorPage.id}`, true).resolves();
		executeCommand.withArgs("setContext", `${SIDEBAR_DEVTOOLS_AVAILABLE_PREFIX}${cpuProfilerPage.id}`, true).resolves();
		const inspectorFocus = executeCommand.withArgs("sidebarDevToolsInspector.focus").resolves();
		const cpuFocus = executeCommand.withArgs("sidebarDevToolsCpuProfiler.focus").resolves();

		const sidebar = createSidebarDevToolsForTest(widgetInspectorPage);
		assert.equal(setContextCommand.calledOnce, true);

		const provider = providers.get("sidebarDevToolsInspector");
		assert.ok(provider);

		// Buffer a URL while hidden; it must not expose the URL or focus the view yet.
		await sidebar.setUrls({ authUrls: undefined, viewUrl: "http://127.0.0.1:9100/inspector?buffered=1" }, false);
		assert.equal(exposeUrlSpy.notCalled, true);
		assert.equal(inspectorFocus.notCalled, true);

		const rec = createRecorder();
		const view = fakeView(rec);
		const showSpy = sb.spy(view, "show");
		await provider.resolveWebviewView(view, { state: undefined }, fakeCancellationToken);
		// resolveWebviewView calls onShown() without awaiting it, which awaits exposeWebViewUrls before posting.
		await waitForResult(() => rec.postedMessages.length === 1);
		assert.equal(exposeUrlSpy.callCount, 1);
		assertSetUrlsMessage(rec.postedMessages[0], "http://127.0.0.1:9100/inspector?buffered=1");
		assert.equal(inspectorFocus.notCalled, true);
		assert.equal(showSpy.notCalled, true);

		// Re-resolving an already-loaded view returns early from onShown() without calling exposeUrl() again.
		await provider.resolveWebviewView(view, { state: undefined }, fakeCancellationToken);
		assert.equal(exposeUrlSpy.callCount, 1);
		assert.equal(rec.postedMessages.length, 1);

		await sidebar.setUrls({ authUrls: undefined, viewUrl: "http://127.0.0.1:9100/inspector?forced=1" }, true);
		assert.equal(exposeUrlSpy.callCount, 2);
		assert.equal(rec.postedMessages.length, 2);
		assertSetUrlsMessage(rec.postedMessages[1], "http://127.0.0.1:9100/inspector?forced=1");
		assert.equal(inspectorFocus.calledOnceWithExactly("sidebarDevToolsInspector.focus"), true);
		assert.equal(showSpy.calledOnceWithExactly(true), true);

		// Calling forceShow before the view has been resolved focuses it without requiring webviewView.
		const cpuSidebar = createSidebarDevToolsForTest(cpuProfilerPage);
		await cpuSidebar.setUrls({ authUrls: undefined, viewUrl: "http://127.0.0.1:9100/cpu-profiler?forced=1" }, true);
		assert.equal(cpuFocus.calledOnceWithExactly("sidebarDevToolsCpuProfiler.focus"), true);
	});

	it("spawns static SidebarDevTools tools once on first reveal and keeps them loaded on unload", async () => {
		const { providers } = stubWebviewApis();
		assert.ok(privateApi.webViewsForTest);
		const deepLinksPage = devToolsPages.find((p) => p.id === "deep-links");
		assert.ok(deepLinksPage);

		const spawnStub = sb.stub(privateApi.devTools, "spawn").resolves(undefined);
		const executeCommand = sb.stub(vs.commands, "executeCommand").callThrough();
		const setContextCommand = executeCommand.withArgs("setContext", `${SIDEBAR_DEVTOOLS_AVAILABLE_PREFIX}${deepLinksPage.id}`, true).resolves();

		const sidebar = createSidebarDevToolsForTest(deepLinksPage);
		assert.equal(setContextCommand.calledOnce, true);

		const provider = providers.get(`sidebarDevTools${deepLinksPage.commandSuffix}`);
		assert.ok(provider);

		const rec = createRecorder();
		const view = fakeView(rec);
		await provider.resolveWebviewView(view, { state: undefined }, fakeCancellationToken);
		assert.equal(spawnStub.calledOnceWithExactly(undefined, {
			commandSource: CommandSource.onSidebarShown,
			location: "sidebar",
			pageId: deepLinksPage.id,
		}, false), true);
		assert.equal(rec.postedMessages.length, 0);

		// Subsequent reveals do not re-spawn the static tool.
		await provider.resolveWebviewView(view, { state: undefined }, fakeCancellationToken);
		assert.equal(spawnStub.callCount, 1);

		await sidebar.setUrls({ authUrls: undefined, viewUrl: "http://127.0.0.1:9100/deep-links?c=1" }, false);
		assert.equal(rec.postedMessages.length, 1);
		assertSetUrlsMessage(rec.postedMessages[0], "http://127.0.0.1:9100/deep-links?c=1");

		// Static tools stay loaded and ignore unload().
		sidebar.unload();
		assert.equal(rec.postedMessages.length, 1);
	});

	it("validates DevToolsEmbeddedView host tokens, frame source/origin for keydown/launchUrl/clipboard, focus, and theme", async () => {
		const { panels } = stubWebviewApis();
		const openInBrowser = sb.stub(privateApi.envUtils, "openInBrowser").resolves(true);
		const session = startFakeDebugSession({ id: "embedded-test" });
		privateApi.debugCommands.handleDebugSessionCustomEvent({ body: { vmServiceUri: "ws://127.0.0.1:222/ws" }, event: "dart.debuggerUris", session });
		const dartSession = privateApi.debugSessions.find((s) => s.session.id === session.id);
		assert.ok(dartSession?.vmServiceUri);

		await privateApi.devTools.spawn(dartSession as typeof dartSession & { vmServiceUri: string }, { location: "beside", pageId: "logging" }, false);
		defer("Dispose logging view", () => { for (const p of [...(privateApi.devTools.devToolsEmbeddedViews.logging ?? [])]) p.dispose(); });

		const rec = panels[0];
		const harness = createHarness(rec.latestHtml, "devToolsFrame", { onPost: (m) => rec.fireReceiveMessage(m) });

		// Rejects unauthenticated host command and frame messages before setUrls.
		await harness.dispatchMessage({ data: { command: "setUrls", urls: { viewUrl: "https://evil.example/" } }, origin: "https://evil.example", source: null });
		await harness.dispatchMessage({ data: { command: "clipboard-write", data: "x" }, origin: "http://127.0.0.1:9100", source: harness.frame.contentWindow });
		assert.equal(harness.frame.src, "about:blank");
		assert.equal(harness.clipboardWrites.length, 0);

		await harness.dispatchMessage({ data: rec.postedMessages[0], origin: "vscode-webview://host", source: null });
		assert.ok(harness.frame.src.startsWith("http://127.0.0.1:9100/logging?"));

		// Rejects wrong source, wrong origin, and "null" origin; accepts valid frame events.
		await harness.dispatchMessage({ data: { command: "clipboard-write", data: "bad" }, origin: "http://127.0.0.1:9100", source: { postMessage: sb.spy(() => undefined) } });
		await harness.dispatchMessage({ data: { command: "keydown", data: { code: "KeyP", ctrlKey: true } }, origin: "http://127.0.0.1:9999", source: harness.frame.contentWindow });
		await harness.dispatchMessage({ data: { command: "keydown", data: { code: "KeyA", ctrlKey: true } }, origin: "http://127.0.0.1:9100", source: harness.frame.contentWindow });
		assert.equal(harness.clipboardWrites.length, 0);
		assert.equal(harness.keyboardEvents.length, 0);

		await harness.dispatchMessage({ data: { command: "keydown", data: { code: "KeyP", ctrlKey: true } }, origin: "http://127.0.0.1:9100", source: harness.frame.contentWindow });
		await harness.dispatchMessage({ data: { command: "clipboard-write", data: "ok" }, origin: "http://127.0.0.1:9100", source: harness.frame.contentWindow });
		await harness.dispatchMessage({ data: { command: "launchUrl", data: { url: "https://dart.dev/tools" } }, origin: "http://127.0.0.1:9100", source: harness.frame.contentWindow });
		assert.equal(harness.keyboardEvents.length, 1);
		assert.deepStrictEqual(harness.clipboardWrites, ["ok"]);
		assert.equal(openInBrowser.calledOnceWithExactly("https://dart.dev/tools"), true);

		harness.dispatchWindowKeydown();
		assert.equal(harness.frame.contentWindow?.focus.calledOnce, true);
		harness.simulateThemeChange(true, "#ffffff");
		assert.equal(harness.frame.contentWindow?.postMessage.firstCall.args[1], "http://127.0.0.1:9100");
	});

	it("authenticates FlutterPostMessageSidebar commands, strips host token for iframe, and gates DartApi", async () => {
		const { providers } = stubWebviewApis();
		assert.ok(privateApi.webViewsForTest);
		const sidebar = privateApi.webViewsForTest.createLegacyPostMessageSidebar();
		defer("Dispose legacy sidebar", () => sidebar.dispose());
		const provider = providers.get("dartFlutterSidebar");
		assert.ok(provider);

		const rec = createRecorder();
		await provider.resolveWebviewView(fakeView(rec), { state: undefined }, fakeCancellationToken);
		const harness = createHarness(rec.latestHtml, "devToolsFrame", { onPost: (m) => rec.fireReceiveMessage(m) });

		await harness.dispatchMessage({ data: { command: "_dart-code.setUrl", url: "https://evil.example/" }, origin: "https://evil.example", source: null });
		assert.equal(harness.frame.src, "about:blank");

		await harness.dispatchMessage({ data: rec.postedMessages[0], origin: "vscode-webview://host", source: null });
		assert.ok(harness.frame.src.startsWith("http://127.0.0.1:9100/vsCodeFlutterPanel?"));

		await harness.dispatchMessage({ data: { id: 1, jsonrpc: "2.0", method: "vsCode.getCapabilities" }, origin: "http://127.0.0.1:9100", source: { postMessage: sb.spy(() => undefined) } });
		await harness.dispatchMessage({ data: { id: 2, jsonrpc: "2.0", method: "vsCode.getCapabilities" }, origin: "null", source: harness.frame.contentWindow });
		assert.equal(harness.sentToExtension.length, 0);

		await harness.dispatchMessage({ data: { id: 3, jsonrpc: "2.0", method: "vsCode.getCapabilities" }, origin: "http://127.0.0.1:9100", source: harness.frame.contentWindow });
		assert.equal(rec.postedMessages.length, 2);
		await harness.dispatchMessage({ data: rec.postedMessages[1], origin: "vscode-webview://host", source: null });
		assert.ok(harness.frame.contentWindow);
		assert.equal(harness.frame.contentWindow.postMessage.calledOnce, true);
		const [forwarded, targetOrigin] = harness.frame.contentWindow.postMessage.firstCall.args;
		assert.equal(targetOrigin, "http://127.0.0.1:9100");
		assert.ok(forwarded && typeof forwarded === "object" && !("dartCodeHostToken" in forwarded));
	});

	it("authenticates WidgetPreview setUrls, scopes sendTheme, and validates state restore", async () => {
		const { panels, providers } = stubWebviewApis();
		assert.ok(privateApi.webViewsForTest);
		const wpUrls = Promise.resolve({ authUrls: undefined, viewUrl: "https://9200-firebase.cluster.cloudworkstations.dev/" });
		const wpEmb = privateApi.webViewsForTest.createWidgetPreviewEmbeddedView(wpUrls, "WP");
		const wpSide = privateApi.webViewsForTest.createWidgetPreviewSidebarView(Promise.resolve({ authUrls: undefined, viewUrl: "http://127.0.0.1:9200/" }));
		defer("Dispose Widget Preview", () => { wpEmb.dispose(); wpSide.dispose(); });
		await wpUrls;

		const embHarness = createHarness(panels[0].latestHtml, "widgetPreviewFrame");
		await embHarness.triggerLoad();
		assert.ok(embHarness.frame.src.startsWith("https://9200-firebase.cluster.cloudworkstations.dev/?theme="));

		await embHarness.dispatchMessage({ data: { command: "setUrls", urls: { viewUrl: "https://evil.example/" } }, origin: "https://evil.example", source: null });
		assert.ok(embHarness.frame.src.startsWith("https://9200-firebase.cluster.cloudworkstations.dev/"));

		embHarness.simulateThemeChange(true, "#ffffff");
		assert.equal(embHarness.frame.contentWindow?.postMessage.firstCall.args[1], "https://9200-firebase.cluster.cloudworkstations.dev");

		const stateKey = getStateKey(panels[0].latestHtml);
		const restored = createHarness(panels[0].latestHtml, "widgetPreviewFrame", { initialState: { [stateKey]: { frameUrl: "https://9200-firebase.cluster.cloudworkstations.dev/?theme=dark" } } });
		await restored.triggerLoad();
		assert.ok(restored.frame.src.startsWith("https://9200-firebase.cluster.cloudworkstations.dev/?theme=dark"));

		// Editor mode has no #messageContainer, so matching restored URL must skip re-running handleUrlAuth/src assignment.
		const wpAuthUrls = Promise.resolve({ authUrls: ["https://9200-firebase.cluster.cloudworkstations.dev/auth"], viewUrl: "https://9200-firebase.cluster.cloudworkstations.dev/" });
		const wpEmbAuth = privateApi.webViewsForTest.createWidgetPreviewEmbeddedView(wpAuthUrls, "WP Auth");
		defer("Dispose Widget Preview auth", () => wpEmbAuth.dispose());
		await wpAuthUrls;
		const matchingUrl = "https://9200-firebase.cluster.cloudworkstations.dev/?theme=dark&backgroundColor=1e1e1e&foregroundColor=cccccc";
		const restoredMatching = createHarness(panels[1].latestHtml, "widgetPreviewFrame", { initialState: { [stateKey]: { frameUrl: matchingUrl } } });
		let srcWrites = 0;
		let currentSrc = restoredMatching.frame.src;
		Object.defineProperty(restoredMatching.frame, "src", { get: () => currentSrc, set: (v: string) => { srcWrites++; currentSrc = v; } });
		await restoredMatching.triggerLoad();
		assert.equal(srcWrites, 1);
		assert.equal(restoredMatching.authFrames.length, 0);

		const wpProvider = providers.get("sidebarWidgetPreview");
		assert.ok(wpProvider);
		const sideRec = createRecorder();
		await wpProvider.resolveWebviewView(fakeView(sideRec), { state: undefined }, fakeCancellationToken);
		const sideHarness = createHarness(sideRec.latestHtml, "widgetPreviewFrame");
		await sideHarness.triggerLoad();
		assert.ok(sideHarness.frame.src.startsWith("http://127.0.0.1:9200/?theme="));
		await sideHarness.dispatchMessage({ data: { command: "setUrls", urls: { viewUrl: "https://evil.example/" } }, origin: "https://evil.example", source: null });
		assert.ok(sideHarness.frame.src.startsWith("http://127.0.0.1:9200/?theme="));
	});

	it("renders WidgetPreviewSidebarView error state on failed/empty URLs, supports retry and live recovery, and unblocks on dispose", async () => {
		const { providers } = stubWebviewApis();
		assert.ok(privateApi.webViewsForTest);

		// Rejected previewUrls resolves cleanly to an error view without throwing and escapes </script>.
		const failingSide = privateApi.webViewsForTest.createWidgetPreviewSidebarView(Promise.reject(new Error("boom </script><script>alert(1)</script>")));
		defer("Dispose failing sidebar", () => failingSide.dispose());
		let retryCount = 0;
		const retrySub = failingSide.onDidRetry(() => retryCount++);
		defer("Dispose retry sub", () => retrySub.dispose());

		const provider = providers.get("sidebarWidgetPreview");
		assert.ok(provider);
		const rec = createRecorder();
		await provider.resolveWebviewView(fakeView(rec), { state: undefined }, fakeCancellationToken);

		const parsed = parseAndAssertStrictHtml(rec.latestHtml);
		assert.equal(parsed.scriptContent.includes("</script>"), false);

		const stateKey = getStateKey(rec.latestHtml);
		const harness = createHarness(rec.latestHtml, "widgetPreviewFrame", {
			initialState: { [stateKey]: { frameUrl: "https://stale.example/" } },
			onPost: (m) => rec.fireReceiveMessage(m),
		});
		await harness.triggerLoad();
		assert.equal(harness.frame.src, "about:blank");
		assert.equal(harness.frame.classList.contains("hidden"), true);
		assert.equal(harness.messageContainer.classList.contains("hidden"), false);
		assert.equal(harness.messageTitle.textContent, "Flutter Widget Preview Unavailable");
		assert.ok(harness.messageBody.textContent.includes("boom </script><script>alert(1)</script>"));
		assert.equal(harness.retryButton.classList.contains("hidden"), false);

		// Clicking Retry posts retry command back to the extension host.
		await harness.clickRetry();
		assert.equal(retryCount, 1);

		// Live transitions via showMessage and setUrls require valid hostToken.
		await harness.dispatchMessage({ data: { command: "showMessage", message: { body: "bad", showRetry: false, title: "Bad" } }, origin: "https://evil.example", source: null });
		assert.equal(harness.messageTitle.textContent, "Flutter Widget Preview Unavailable");

		failingSide.showMessage("Starting Flutter Widget Preview…", "Initializing…", false);
		await harness.dispatchMessage({ data: rec.postedMessages.at(-1), origin: "vscode-webview://host", source: null });
		assert.equal(harness.messageTitle.textContent, "Starting Flutter Widget Preview…");
		assert.equal(harness.retryButton.classList.contains("hidden"), true);

		failingSide.setUrls({ authUrls: undefined, viewUrl: "http://127.0.0.1:9201/" });
		await harness.dispatchMessage({ data: rec.postedMessages.at(-1), origin: "vscode-webview://host", source: null });
		assert.ok(harness.frame.src.startsWith("http://127.0.0.1:9201/?theme="));
		assert.equal(harness.frame.classList.contains("hidden"), false);
		assert.equal(harness.messageContainer.classList.contains("hidden"), true);

		failingSide.showMessage("Flutter Widget Preview Unavailable", "Failed again", true);
		await harness.dispatchMessage({ data: rec.postedMessages.at(-1), origin: "vscode-webview://host", source: null });
		assert.equal(harness.frame.src, "about:blank");
		assert.equal(harness.frame.classList.contains("hidden"), true);
		assert.equal(harness.messageContainer.classList.contains("hidden"), false);
		assert.equal(harness.retryButton.classList.contains("hidden"), false);
		const lastState = harness.savedStates.at(-1) as Record<string, { frameUrl?: unknown }>;
		assert.equal(lastState[stateKey].frameUrl, undefined);

		// Empty (undefined) previewUrls resolves cleanly to the default unavailable message.
		const emptySide = privateApi.webViewsForTest.createWidgetPreviewSidebarView(Promise.resolve(undefined));
		defer("Dispose empty sidebar", () => emptySide.dispose());
		const emptyProvider = providers.get("sidebarWidgetPreview");
		assert.ok(emptyProvider);
		const emptyRec = createRecorder();
		await emptyProvider.resolveWebviewView(fakeView(emptyRec), { state: undefined }, fakeCancellationToken);
		const emptyHarness = createHarness(emptyRec.latestHtml, "widgetPreviewFrame");
		await emptyHarness.triggerLoad();
		assert.equal(emptyHarness.messageTitle.textContent, "Flutter Widget Preview Unavailable");
		assert.equal(emptyHarness.messageBody.textContent, "The Flutter Widget Preview server failed to start.");
		assert.equal(emptyHarness.retryButton.classList.contains("hidden"), false);

		// A live showMessage received before load must not be clobbered when load fires.
		const earlyMessageHarness = createHarness(emptyRec.latestHtml, "widgetPreviewFrame");
		const hostToken = getHostToken({ dartCodeHostToken: /const hostToken = "([^"]+)";/.exec(emptyRec.latestHtml)?.[1] });
		await earlyMessageHarness.dispatchMessage({
			data: { command: "showMessage", dartCodeHostToken: hostToken, message: { body: "Live update", showRetry: false, title: "Starting…" } },
			origin: "vscode-webview://host",
			source: null,
		});
		await earlyMessageHarness.triggerLoad();
		assert.equal(earlyMessageHarness.messageTitle.textContent, "Starting…");
		assert.equal(earlyMessageHarness.messageBody.textContent, "Live update");
		assert.equal(earlyMessageHarness.retryButton.classList.contains("hidden"), true);

		// Calling showMessage while resolveWebviewView awaits a never-settling pendingUrls unblocks immediately.
		const blockedUrls = new Promise<{ authUrls: undefined; viewUrl: string } | undefined>(() => undefined);
		const unblockedSide = privateApi.webViewsForTest.createWidgetPreviewSidebarView(blockedUrls);
		defer("Dispose unblocked sidebar", () => unblockedSide.dispose());
		const unblockedProvider = providers.get("sidebarWidgetPreview");
		assert.ok(unblockedProvider);
		const unblockedRec = createRecorder();
		const unblockedPromise = unblockedProvider.resolveWebviewView(fakeView(unblockedRec), { state: undefined }, fakeCancellationToken);
		unblockedSide.showMessage("Superseded", "Stopped waiting", true);
		await unblockedPromise;
		const unblockedHarness = createHarness(unblockedRec.latestHtml, "widgetPreviewFrame");
		await unblockedHarness.triggerLoad();
		assert.equal(unblockedHarness.messageTitle.textContent, "Superseded");
		assert.equal(unblockedHarness.messageBody.textContent, "Stopped waiting");

		// Disposing while resolveWebviewView awaits pending URLs unblocks immediately without setting HTML.
		const neverResolves = new Promise<{ authUrls: undefined; viewUrl: string } | undefined>(() => undefined);
		const pendingSide = privateApi.webViewsForTest.createWidgetPreviewSidebarView(neverResolves);
		defer("Dispose pending sidebar", () => pendingSide.dispose());
		const pendingProvider = providers.get("sidebarWidgetPreview");
		assert.ok(pendingProvider);
		const pendingRec = createRecorder();
		const resolvePromise = pendingProvider.resolveWebviewView(fakeView(pendingRec), { state: undefined }, fakeCancellationToken);
		pendingSide.dispose();
		await resolvePromise;
		assert.equal(pendingRec.latestHtml, "");
	});

	it("ignores stale or cancelled WidgetPreviewSidebarView resolutions when view is replaced or cancelled", async () => {
		const { providers } = stubWebviewApis();
		assert.ok(privateApi.webViewsForTest);

		const urlsCompleter = new PromiseCompleter<{ authUrls: undefined; viewUrl: string } | undefined>();
		const side = privateApi.webViewsForTest.createWidgetPreviewSidebarView(urlsCompleter.promise);
		defer("Dispose sidebar", () => side.dispose());
		let retryCount = 0;
		const retrySub = side.onDidRetry(() => retryCount++);
		defer("Dispose retry sub", () => retrySub.dispose());
		const provider = providers.get("sidebarWidgetPreview");
		assert.ok(provider);

		// Start resolving a first view, then cancel its token and replace with a second view.
		const cts1 = new vs.CancellationTokenSource();
		defer("Dispose cts1", () => cts1.dispose());
		const rec1 = createRecorder();
		const rec2 = createRecorder();
		const resolve1 = provider.resolveWebviewView(fakeView(rec1), { state: undefined }, cts1.token);
		const resolve2 = provider.resolveWebviewView(fakeView(rec2), { state: undefined }, fakeCancellationToken);

		cts1.cancel();
		urlsCompleter.resolve({ authUrls: undefined, viewUrl: "http://127.0.0.1:9300/" });
		await Promise.all([resolve1, resolve2]);

		assert.equal(rec1.latestHtml, "");
		assert.notEqual(rec2.latestHtml, "");

		// Replaced undisposed view's retry listener must be disposed and must not emit onDidRetry.
		await rec1.fireReceiveMessage({ command: "retry" });
		assert.equal(retryCount, 0);
		await rec2.fireReceiveMessage({ command: "retry" });
		assert.equal(retryCount, 1);

		// Verify hostToken on the active second view is intact for subsequent updates.
		const harness2 = createHarness(rec2.latestHtml, "widgetPreviewFrame", { onPost: (m) => rec2.fireReceiveMessage(m) });
		await harness2.triggerLoad();
		assert.ok(harness2.frame.src.startsWith("http://127.0.0.1:9300/?theme="));

		side.showMessage("Flutter Widget Preview Unavailable", "Stopped", true);
		await harness2.dispatchMessage({ data: rec2.postedMessages.at(-1), origin: "vscode-webview://host", source: null });
		assert.equal(harness2.messageTitle.textContent, "Flutter Widget Preview Unavailable");
	});

	it("ignores superseded pendingUrls and aborts resolution when WebviewView is disposed", async () => {
		const { providers } = stubWebviewApis();
		assert.ok(privateApi.webViewsForTest);

		const firstCompleter = new PromiseCompleter<{ authUrls: undefined; viewUrl: string } | undefined>();
		const secondCompleter = new PromiseCompleter<{ authUrls: undefined; viewUrl: string } | undefined>();
		const side = privateApi.webViewsForTest.createWidgetPreviewSidebarView(firstCompleter.promise);
		defer("Dispose sidebar", () => side.dispose());
		const provider = providers.get("sidebarWidgetPreview");
		assert.ok(provider);

		const rec = createRecorder();
		const resolvePromise = provider.resolveWebviewView(fakeView(rec), { state: undefined }, fakeCancellationToken);

		// Reject before replacing pendingUrls so the stale rejection wins Promise.race first.
		firstCompleter.reject(new Error("stale failure"));
		side.setPendingUrls(secondCompleter.promise);
		secondCompleter.resolve({ authUrls: undefined, viewUrl: "http://127.0.0.1:9301/" });
		await resolvePromise;

		const harness = createHarness(rec.latestHtml, "widgetPreviewFrame");
		await harness.triggerLoad();
		assert.ok(harness.frame.src.startsWith("http://127.0.0.1:9301/?theme="));

		// Disposing the WebviewView while awaiting pending URLs unblocks immediately without rendering HTML.
		const neverResolves = new Promise<{ authUrls: undefined; viewUrl: string } | undefined>(() => undefined);
		const disposeSide = privateApi.webViewsForTest.createWidgetPreviewSidebarView(neverResolves);
		defer("Dispose second sidebar", () => disposeSide.dispose());
		const disposeProvider = providers.get("sidebarWidgetPreview");
		assert.ok(disposeProvider);

		const disposeEmitter = new vs.EventEmitter<void>();
		defer("Dispose view emitter", () => disposeEmitter.dispose());
		const disposedRec = createRecorder();
		const disposedResolvePromise = disposeProvider.resolveWebviewView(fakeView(disposedRec, disposeEmitter.event), { state: undefined }, fakeCancellationToken);
		disposeEmitter.fire();
		await disposedResolvePromise;
		assert.equal(disposedRec.latestHtml, "");
	});

	it("resolves FlutterDtdSidebar and PropertyEditor webviews with DevTools URLs, DTD auth URLs, and embed flags", async () => {
		const { providers, registerWebviewViewProvider } = stubWebviewApis();
		assert.ok(privateApi.webViewsForTest);
		setFirebaseEnv(true);

		const getPostedUrls = (message: unknown): { viewUrl: string; authUrls: string[] | undefined } => {
			assert.ok(message && typeof message === "object" && "command" in message && "urls" in message);
			assert.equal(message.command, "_dart-code.setUrls");
			assert.ok(message.urls && typeof message.urls === "object" && "viewUrl" in message.urls && typeof message.urls.viewUrl === "string");
			const authUrls = "authUrls" in message.urls ? message.urls.authUrls : undefined;
			assert.ok(authUrls === undefined || (Array.isArray(authUrls) && authUrls.every((u): u is string => typeof u === "string")));
			return { authUrls, viewUrl: message.urls.viewUrl };
		};

		// FlutterDtdSidebar with DTD URI and legacy embed=true flag.
		const sidebar = privateApi.webViewsForTest.createFlutterDtdSidebar();
		defer("Dispose FlutterDtdSidebar", () => sidebar.dispose());
		const sidebarProvider = providers.get("dartFlutterSidebar");
		assert.ok(sidebarProvider);
		assert.ok(registerWebviewViewProvider.calledWithExactly(
			"dartFlutterSidebar",
			sidebarProvider,
			{ webviewOptions: { retainContextWhenHidden: true } },
		));

		const dtdUriStub = sb.stub(privateApi.devTools, "dtdUri").get(() => Promise.resolve("ws://127.0.0.1:54321/ws"));
		const embedFlagStub = sb.stub(privateApi.dartCapabilities, "requiresDevToolsEmbedFlag").get(() => true);

		const sidebarRec = createRecorder();
		await sidebarProvider.resolveWebviewView(fakeView(sidebarRec), { state: undefined }, fakeCancellationToken);
		assert.deepStrictEqual(sidebarRec.webview.options, { enableScripts: true, localResourceRoots: [] });
		parseAndAssertStrictHtml(sidebarRec.latestHtml);
		assert.equal(sidebarRec.postedMessages.length, 1);
		const sidebarUrls = getPostedUrls(sidebarRec.postedMessages[0]);
		assert.ok(sidebarUrls.viewUrl.startsWith("http://127.0.0.1:9100/editorSidebar?"));
		assert.deepStrictEqual(sidebarUrls.authUrls, ["http://127.0.0.1:54321/"]);

		const sidebarHarness = createHarness(sidebarRec.latestHtml, "devToolsFrame", { onPost: (m) => sidebarRec.fireReceiveMessage(m) });
		await sidebarHarness.dispatchMessage({ data: sidebarRec.postedMessages[0], origin: "vscode-webview://host", source: null });
		assert.ok(sidebarHarness.frame.src.startsWith(sidebarUrls.viewUrl));
		assert.ok(sidebarHarness.frame.src.includes("&embed=true&embedMode=one&"));
		assert.deepStrictEqual(sidebarHarness.authFrames.map((f) => f.src), ["http://127.0.0.1:54321/"]);

		// Without a DTD URI, authUrls is omitted.
		dtdUriStub.restore();
		sb.stub(privateApi.devTools, "dtdUri").get(() => undefined);
		const sidebarNoDtdRec = createRecorder();
		await sidebarProvider.resolveWebviewView(fakeView(sidebarNoDtdRec), { state: undefined }, fakeCancellationToken);
		assert.equal(sidebarNoDtdRec.postedMessages.length, 1);
		const sidebarNoDtdUrls = getPostedUrls(sidebarNoDtdRec.postedMessages[0]);
		assert.ok(sidebarNoDtdUrls.viewUrl.startsWith("http://127.0.0.1:9100/editorSidebar?"));
		assert.equal(sidebarNoDtdUrls.authUrls, undefined);

		sidebar.dispose();
		assert.equal(providers.has("dartFlutterSidebar"), false);

		// PropertyEditor without legacy embed=true flag.
		embedFlagStub.restore();
		sb.stub(privateApi.dartCapabilities, "requiresDevToolsEmbedFlag").get(() => false);
		const propertyEditor = privateApi.webViewsForTest.createPropertyEditor();
		defer("Dispose PropertyEditor", () => propertyEditor.dispose());
		const propProvider = providers.get("flutterPropertyEditor");
		assert.ok(propProvider);
		assert.ok(registerWebviewViewProvider.calledWithExactly(
			"flutterPropertyEditor",
			propProvider,
			{ webviewOptions: { retainContextWhenHidden: true } },
		));

		const propRec = createRecorder();
		await propProvider.resolveWebviewView(fakeView(propRec), { state: undefined }, fakeCancellationToken);
		parseAndAssertStrictHtml(propRec.latestHtml);
		assert.equal(propRec.postedMessages.length, 1);
		const propUrls = getPostedUrls(propRec.postedMessages[0]);
		assert.ok(propUrls.viewUrl.startsWith("http://127.0.0.1:9100/propertyEditor?"));

		const propHarness = createHarness(propRec.latestHtml, "devToolsFrame");
		await propHarness.dispatchMessage({ data: propRec.postedMessages[0], origin: "vscode-webview://host", source: null });
		assert.ok(propHarness.frame.src.includes("&embedMode=one&"));
		assert.equal(propHarness.frame.src.includes("embed=true"), false);

		propertyEditor.dispose();
		assert.equal(providers.has("flutterPropertyEditor"), false);
	});

	it("shows an unavailable fallback when DevTools fails to start for FlutterDtdSidebar and PropertyEditor", async () => {
		const { providers } = stubWebviewApis();
		const webViewsForTest = privateApi.webViewsForTest;
		assert.ok(webViewsForTest);
		sb.stub(privateApi.devTools, "start").resolves(undefined);
		const urlForStub = sb.stub(privateApi.devTools, "urlFor").resolves(undefined);

		const cases = [
			{
				create: () => webViewsForTest.createFlutterDtdSidebar(),
				pageName: "Flutter Sidebar",
				route: "editorSidebar",
				viewId: "dartFlutterSidebar",
			},
			{
				create: () => webViewsForTest.createPropertyEditor(),
				pageName: "Flutter Property Editor",
				route: "propertyEditor",
				viewId: "flutterPropertyEditor",
			},
		];

		for (const { create, pageName, route, viewId } of cases) {
			const view = create();
			defer(`Dispose ${pageName}`, () => view.dispose());
			const provider = providers.get(viewId);
			assert.ok(provider);
			const rec = createRecorder();
			await provider.resolveWebviewView(fakeView(rec), { state: undefined }, fakeCancellationToken);

			assert.ok(urlForStub.calledWithExactly(route));
			assert.ok(rec.latestHtml.includes(`<h1>${pageName} Unavailable</h1>`));
			assert.ok(rec.latestHtml.includes(`The ${pageName} requires DevTools but DevTools failed to start.`));
			assert.equal(rec.postedMessages.length, 0);
			assert.equal(rec.webview.options.enableScripts, undefined);

			view.dispose();
			assert.equal(providers.has(viewId), false);
		}
	});
});
