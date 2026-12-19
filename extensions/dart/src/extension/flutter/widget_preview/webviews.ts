import * as vs from "vscode";
import { SIDEBAR_AVAILABLE_PREFIX } from "../../../../../../src/shared/constants.contexts";
import { Event, EventEmitter } from "../../../../../../src/shared/events";
import { IAmDisposable, Logger } from "../../../../../../src/shared/interfaces";
import { disposeAll, errorMessage, PromiseCompleter } from "../../../../../../src/shared/utils";
import { firstNonEditorColumn } from "../../../../../../src/shared/vscode/utils";
import { perSessionWebviewStateKey } from "../../extension";
import { generateWebviewNonce, generateWebviewToken, getValidFrameOriginFunction, handleUrlAuthFunction, WebViewUrls } from "../../views/shared";

// TODO(dantup): Consider if we need to handle keydown/launchUrl/clipboard-write as in DevTools?
//  They would first need implementing in the widget preview to pass up via postMessage.

type WebViewLocation = "editor" | "sideBar";

export interface WebViewMessage {
	title: string;
	body: string;
	showRetry?: boolean;
}

type WidgetPreviewInitialState =
	| { urls: WebViewUrls; message?: undefined }
	| { urls?: undefined; message: WebViewMessage };

function getPageScript({ hostToken, location, suppressRestore }: { hostToken: string; location: WebViewLocation; suppressRestore: boolean }) {
	const backgroundPropertyName = `--vscode-${location}-background`;
	const foregroundPropertyName = `--vscode-${location}-foreground`;
	const backgroundColorExpression = `getComputedStyle(document.documentElement).getPropertyValue('${backgroundPropertyName}')`;
	const foregroundColorExpression = `getComputedStyle(document.documentElement).getPropertyValue('${foregroundPropertyName}')`;
	return `
const hostToken = ${JSON.stringify(hostToken)};
const suppressRestore = ${JSON.stringify(suppressRestore)};
let expectedFrameOrigin;
let frameRequestId = 0;

const vscode = acquireVsCodeApi();
const originalState = vscode.getState()?.${perSessionWebviewStateKey};
const originalFrameUrl = originalState?.frameUrl;

// Track the background color as an indicator of whether the theme changed.
let currentBackgroundColor;

function getTheme() {
	const isDarkMode = !document.body.classList.contains('vscode-light');
	const backgroundColor = currentBackgroundColor = ${backgroundColorExpression};
	const foregroundColor = ${foregroundColorExpression};

	return {
		isDarkMode: isDarkMode,
		backgroundColor: backgroundColor,
		foregroundColor: foregroundColor,
	};
}

${getValidFrameOriginFunction}
${handleUrlAuthFunction}

window.addEventListener('load', (event) => {
	// Restore previous frame if we had one.
	const widgetPreviewFrame = document.getElementById('widgetPreviewFrame');
	const messageContainer = document.getElementById('messageContainer');
	const restoredOrigin = getValidFrameOrigin(originalFrameUrl);
	if (!suppressRestore && restoredOrigin && frameRequestId === 0 && (widgetPreviewFrame.src === "about:blank" || widgetPreviewFrame.src === "")) {
		console.log(\`Restoring Widget Preview frame \${originalFrameUrl}\`);
		expectedFrameOrigin = restoredOrigin;
		messageContainer?.classList.add('hidden');
		widgetPreviewFrame.classList.remove('hidden');
		widgetPreviewFrame.src = originalFrameUrl;
	}
});

window.addEventListener('message', async (event) => {
	const message = event.data;
	if (!message || typeof message !== 'object' || message.dartCodeHostToken !== hostToken)
		return;
	switch (message.command) {
		case "setUrls":
			await setUrls(message.urls);
			break;
		case "showMessage":
			showMessage(message.message);
			break;
	}
});

function showMessage(message) {
	if (!message || typeof message !== 'object')
		return;
	const widgetPreviewFrame = document.getElementById('widgetPreviewFrame');
	const messageContainer = document.getElementById('messageContainer');
	const messageTitle = document.getElementById('messageTitle');
	const messageBody = document.getElementById('messageBody');
	const retryButton = document.getElementById('retryButton');
	frameRequestId++;
	expectedFrameOrigin = undefined;
	if (widgetPreviewFrame) {
		widgetPreviewFrame.src = "about:blank";
		widgetPreviewFrame.classList.add('hidden');
	}
	if (messageTitle)
		messageTitle.textContent = typeof message.title === 'string' ? message.title : '';
	if (messageBody)
		messageBody.textContent = typeof message.body === 'string' ? message.body : '';
	retryButton?.classList.toggle('hidden', !message.showRetry);
	messageContainer?.classList.remove('hidden');
	vscode.setState({ ${perSessionWebviewStateKey}: { frameUrl: undefined } });
}

async function setUrls(urls) {
	const frameOrigin = getValidFrameOrigin(urls?.viewUrl);
	if (!frameOrigin)
		return;
	const theme = getTheme();
	const themeKind = theme.isDarkMode ? 'dark' : 'light';
	// Don't include # in colors
	// https://github.com/flutter/flutter/issues/155992
	const separator = urls.viewUrl.includes('?') ? '&' : '?';
	let url = \`\${urls.viewUrl}\${separator}theme=\${themeKind}&backgroundColor=\${encodeURIComponent(theme.backgroundColor?.replace('#', ''))}&foregroundColor=\${encodeURIComponent(theme.foregroundColor?.replace('#', ''))}\`;
	const widgetPreviewFrame = document.getElementById('widgetPreviewFrame');
	const messageContainer = document.getElementById('messageContainer');
	const retryButton = document.getElementById('retryButton');
	const requestId = ++frameRequestId;
	if (widgetPreviewFrame.src !== url || (messageContainer && !messageContainer.classList.contains('hidden'))) {
		await handleUrlAuth(urls.authUrls);
		if (requestId !== frameRequestId)
			return;
		expectedFrameOrigin = frameOrigin;
		messageContainer?.classList.add('hidden');
		retryButton?.classList.add('hidden');
		widgetPreviewFrame.classList.remove('hidden');
		widgetPreviewFrame.src = url;
		vscode.setState({ ${perSessionWebviewStateKey}: { frameUrl: url } });
	}
}

function sendTheme() {
	const widgetPreviewFrame = document.getElementById('widgetPreviewFrame');
	const theme = getTheme();
	if (!expectedFrameOrigin || !widgetPreviewFrame?.contentWindow)
		return;
	widgetPreviewFrame.contentWindow.postMessage({
		method: 'editor.themeChanged',
		params: {
			kind: 'themeChanged',
			theme: theme,
		}
	}, expectedFrameOrigin);
}

document.addEventListener('DOMContentLoaded', function () {
	const retryButton = document.getElementById('retryButton');
	retryButton?.addEventListener('click', () => {
		vscode.postMessage({ command: 'retry' });
	});
	new MutationObserver((mutationList) => {
		for (const mutation of mutationList) {
			if (mutation.type === "attributes" && mutation.attributeName === "class") {
				let newBackgroundColor = ${backgroundColorExpression};
				if (newBackgroundColor !== currentBackgroundColor) {
					sendTheme();
					break;
				}
			}
		}
	}).observe(document.body, { attributeFilter : ['class'], attributeOldValue: true });
});
`;
}

const frameCss = "position: absolute; top: 0; left: 0; width: 100%; height: 100%";
const sidebarMessageCss = `
	#widgetPreviewFrame.hidden { display: none; }
	#messageContainer {
		position: absolute; top: 0; left: 0; width: 100%; height: 100%;
		box-sizing: border-box; padding: 0 20px;
		background-color: var(--vscode-sideBar-background);
		color: var(--vscode-sideBarTitle-foreground);
		font-family: var(--vscode-font-family);
		font-size: var(--vscode-font-size);
		text-align: center;
	}
	#messageContainer h1 { margin-top: 50px; font-size: 1.2em; }
	#retryButton {
		margin-top: 12px;
		padding: 6px 14px;
		border: none;
		border-radius: 2px;
		cursor: pointer;
		font-family: var(--vscode-font-family);
		font-size: var(--vscode-font-size);
		background-color: var(--vscode-button-background);
		color: var(--vscode-button-foreground);
	}
	#retryButton:hover {
		background-color: var(--vscode-button-hoverBackground);
	}
`;

function getPageHtmlSource(initialState: WidgetPreviewInitialState, { hostToken = generateWebviewToken(), location }: { hostToken?: string; location: WebViewLocation }): string {
	const scriptNonce = generateWebviewNonce();
	const cssNonce = generateWebviewNonce();
	const hasMessage = !!initialState.message;
	const initialLoadCall = initialState.urls
		? `setUrls(${JSON.stringify(initialState.urls).replace(/</g, "\\u003c")})`
		: `showMessage(${JSON.stringify(initialState.message).replace(/</g, "\\u003c")})`;
	const fullPageScript = `
	${getPageScript({ hostToken, location, suppressRestore: hasMessage })}
	window.addEventListener('load', (event) => { if (frameRequestId === 0) ${initialLoadCall}; });
	`;
	const frameClassAttr = hasMessage ? ` class="hidden"` : "";
	const messageHtml = location === "sideBar"
		? `<div id="messageContainer"${hasMessage ? "" : ` class="hidden"`}><h1 id="messageTitle"></h1><p id="messageBody"></p><button id="retryButton" type="button" class="hidden">Retry</button></div>`
		: "";
	const extraCss = location === "sideBar" ? sidebarMessageCss : "";
	return `
		<html>
		<head>
		<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${scriptNonce}'; style-src 'nonce-${cssNonce}'; frame-src http: https:;">
		<script nonce="${scriptNonce}">${fullPageScript}</script>
		<style nonce="${cssNonce}">#widgetPreviewFrame { ${frameCss} } .hidden { display: none; }${extraCss}</style>
		</head>
		<body><iframe id="widgetPreviewFrame"${frameClassAttr} src="about:blank" frameborder="0" allow="clipboard-read; clipboard-write; cross-origin-isolated"></iframe>${messageHtml}</body>
		</html>
	`;
}

export abstract class WidgetPreviewView implements IAmDisposable {
	private onDisposeEmitter: EventEmitter<void> = new EventEmitter<void>();
	public readonly onDispose: Event<void> = this.onDisposeEmitter.event;

	abstract show(): void;

	public dispose(): void {
		this.onDisposeEmitter.fire();
		this.onDisposeEmitter.dispose();
	}
}

export class WidgetPreviewEmbeddedView extends WidgetPreviewView {
	private readonly panel: vs.WebviewPanel;
	private readonly onDidDisposeDisposable: IAmDisposable;
	private isDisposed = false;

	constructor(private readonly logger: Logger, readonly previewUrls: Promise<WebViewUrls | undefined>, readonly pageTitle: string) {
		super();

		const column = firstNonEditorColumn() ?? vs.ViewColumn.Beside;
		this.panel = vs.window.createWebviewPanel("dartWidgetPreview", pageTitle, column, {
			enableScripts: true,
			localResourceRoots: [],
			retainContextWhenHidden: true,
		});
		this.onDidDisposeDisposable = this.panel.onDidDispose(() => this.dispose(true));

		this.previewUrls
			.then((resolvedPreviewUrls) => {
				if (!this.isDisposed && resolvedPreviewUrls)
					this.panel.webview.html = getPageHtmlSource({ urls: resolvedPreviewUrls }, { location: "editor" });
			})
			.catch((e) => this.logger.error(e));
	}

	public show(): void {
		if (!this.isDisposed)
			this.panel.reveal();
	}

	public dispose(panelDisposed = false): void {
		if (this.isDisposed)
			return;
		this.isDisposed = true;
		this.onDidDisposeDisposable.dispose();
		if (!panelDisposed)
			this.panel.dispose();
		super.dispose();
	}
}

export class WidgetPreviewSidebarView extends WidgetPreviewView {
	protected readonly disposables: IAmDisposable[] = [];
	protected readonly webViewProvider: WidgetPreviewSidebarViewProvider;

	constructor(
		private readonly showProgressIfRequired: () => void,
		previewUrls?: Promise<WebViewUrls | undefined>,
	) {
		super();

		void vs.commands.executeCommand("setContext", `${SIDEBAR_AVAILABLE_PREFIX}widgetPreview`, true);
		this.webViewProvider = new WidgetPreviewSidebarViewProvider(this.showProgressIfRequired, previewUrls);
		this.disposables.push(this.webViewProvider);
		this.disposables.push(vs.window.registerWebviewViewProvider(`sidebarWidgetPreview`, this.webViewProvider, { webviewOptions: { retainContextWhenHidden: true } }));
	}

	public show(): void {
		void vs.commands.executeCommand(`sidebarWidgetPreview.focus`);
		this.webViewProvider.webviewView?.show(true);
	}

	public get onDidResolve(): vs.Event<void> { return this.webViewProvider.onDidResolve; }
	public get onDidRetry(): vs.Event<void> { return this.webViewProvider.onDidRetry; }

	/** Sets the pending preview URLs promise awaited while resolving the sidebar view. */
	public setPendingUrls(previewUrls: Promise<WebViewUrls | undefined>): void {
		this.webViewProvider.setPendingUrls(previewUrls);
	}

	/** Loads resolved Widget Preview URLs into the sidebar webview. */
	public setUrls(urls: WebViewUrls): void {
		this.webViewProvider.setUrls(urls);
	}

	/** Replaces the preview iframe with a plain-text status or error message. */
	public showMessage(title: string, body: string, showRetry = false): void {
		this.webViewProvider.showMessage({ title, body, showRetry });
	}

	public dispose(): void {
		disposeAll(this.disposables);
		super.dispose();
	}
}

class WidgetPreviewSidebarViewProvider implements vs.WebviewViewProvider {
	protected readonly disposables: IAmDisposable[] = [];
	private readonly webviewViewDisposables: IAmDisposable[] = [];
	public webviewView: vs.WebviewView | undefined;
	private hostToken = generateWebviewToken();
	private isDisposed = false;
	private isHtmlRendered = false;
	private readonly disposeCompleter = new PromiseCompleter<undefined>();
	private pendingChangedCompleter = new PromiseCompleter<undefined>();
	private pendingUrls: Promise<WebViewUrls | undefined> | undefined;
	private currentUrls: WebViewUrls | undefined;
	private currentMessage: WebViewMessage | undefined;

	private onDidResolveEmitter = new vs.EventEmitter<void>();
	public readonly onDidResolve = this.onDidResolveEmitter.event;
	private onDidRetryEmitter = new vs.EventEmitter<void>();
	public readonly onDidRetry = this.onDidRetryEmitter.event;

	constructor(
		private readonly showProgressIfRequired: () => void,
		previewUrls?: Promise<WebViewUrls | undefined>,
	) {
		this.disposables.push(this.onDidResolveEmitter);
		this.disposables.push(this.onDidRetryEmitter);
		if (previewUrls)
			this.setPendingUrls(previewUrls);
	}

	private notifyPendingChanged(): void {
		const completer = this.pendingChangedCompleter;
		this.pendingChangedCompleter = new PromiseCompleter<undefined>();
		if (!completer.isComplete)
			completer.resolve(undefined);
	}

	public setPendingUrls(previewUrls: Promise<WebViewUrls | undefined>): void {
		// Prevent unhandled rejections if the passed promise rejects before resolveWebviewView awaits it.
		void previewUrls.catch(() => undefined);
		this.pendingUrls = previewUrls;
		this.notifyPendingChanged();
	}

	public setUrls(urls: WebViewUrls): void {
		this.pendingUrls = undefined;
		this.currentUrls = urls;
		this.currentMessage = undefined;
		this.notifyPendingChanged();
		if (!this.isDisposed && this.webviewView && this.isHtmlRendered)
			void this.webviewView.webview.postMessage({ command: "setUrls", dartCodeHostToken: this.hostToken, urls });
	}

	public showMessage(message: WebViewMessage): void {
		this.pendingUrls = undefined;
		this.currentUrls = undefined;
		this.currentMessage = message;
		this.notifyPendingChanged();
		if (!this.isDisposed && this.webviewView && this.isHtmlRendered)
			void this.webviewView.webview.postMessage({ command: "showMessage", dartCodeHostToken: this.hostToken, message });
	}

	private isResolveActive(webviewView: vs.WebviewView, token: vs.CancellationToken): boolean {
		return !this.isDisposed && this.webviewView === webviewView && !token.isCancellationRequested;
	}

	private unavailableMessage(body: string): WebViewMessage {
		return {
			title: "Flutter Widget Preview Unavailable",
			body,
			showRetry: true,
		};
	}

	/**
	 * Attaches message and dispose listeners to a new `WebviewView`, replacing any previously bound view.
	 */
	private attachWebviewView(webviewView: vs.WebviewView): void {
		if (this.webviewView === webviewView)
			return;

		disposeAll(this.webviewViewDisposables);
		if (this.webviewView)
			this.notifyPendingChanged();
		this.webviewView = webviewView;
		this.webviewViewDisposables.push(webviewView.webview.onDidReceiveMessage((message: unknown) => {
			if (!this.isDisposed && this.webviewView === webviewView && message && typeof message === "object" && "command" in message && message.command === "retry")
				this.onDidRetryEmitter.fire();
		}));
		this.webviewViewDisposables.push(webviewView.onDidDispose(() => {
			if (this.webviewView === webviewView) {
				this.webviewView = undefined;
				this.isHtmlRendered = false;
				disposeAll(this.webviewViewDisposables);
			}
		}));
	}

	/**
	 * Waits for any in-flight `pendingUrls` promise(s) to settle while `webviewView` and `token` remain active.
	 */
	private async waitForPendingUrls(webviewView: vs.WebviewView, token: vs.CancellationToken): Promise<void> {
		if (!this.pendingUrls)
			return;

		const abortedCompleter = new PromiseCompleter<undefined>();
		const cancelSubscription = token.onCancellationRequested(() => abortedCompleter.resolve(undefined));
		const viewDisposeSubscription = webviewView.onDidDispose(() => abortedCompleter.resolve(undefined));
		try {
			while (this.pendingUrls && this.isResolveActive(webviewView, token)) {
				const pending: Promise<WebViewUrls | undefined> = this.pendingUrls;
				const pendingChangedCompleter = this.pendingChangedCompleter;
				let result: { urls: WebViewUrls | undefined } | { error: unknown };
				try {
					result = { urls: await Promise.race([pending, pendingChangedCompleter.promise, this.disposeCompleter.promise, abortedCompleter.promise]) };
				} catch (error) {
					result = { error };
				}
				if (!this.isResolveActive(webviewView, token))
					return;
				if (("urls" in result && this.pendingChangedCompleter !== pendingChangedCompleter) || this.pendingUrls !== pending)
					continue;

				this.pendingUrls = undefined;
				if ("urls" in result && result.urls) {
					this.currentUrls = result.urls;
					this.currentMessage = undefined;
				} else {
					this.currentUrls = undefined;
					const body = "error" in result
						? `Failed to start Flutter Widget Preview: ${errorMessage(result.error)}`
						: "The Flutter Widget Preview server failed to start.";
					this.currentMessage = this.unavailableMessage(body);
				}
			}
		} finally {
			cancelSubscription.dispose();
			viewDisposeSubscription.dispose();
		}
	}

	public async resolveWebviewView(webviewView: vs.WebviewView, _context: vs.WebviewViewResolveContext<unknown>, token: vs.CancellationToken): Promise<void> {
		if (this.isDisposed || token.isCancellationRequested)
			return;

		this.isHtmlRendered = false;
		this.attachWebviewView(webviewView);
		this.onDidResolveEmitter.fire();
		this.showProgressIfRequired();

		webviewView.webview.options = {
			enableScripts: true,
			localResourceRoots: [],
		};

		await this.waitForPendingUrls(webviewView, token);
		if (!this.isResolveActive(webviewView, token))
			return;

		const initialState: WidgetPreviewInitialState = this.currentUrls
			? { urls: this.currentUrls }
			: {
				message: this.currentMessage ?? this.unavailableMessage("The Flutter Widget Preview server is not available."),
			};

		this.hostToken = generateWebviewToken();
		webviewView.webview.html = getPageHtmlSource(initialState, { hostToken: this.hostToken, location: "sideBar" });
		this.isHtmlRendered = true;
	}

	public dispose(): void {
		this.isDisposed = true;
		if (!this.disposeCompleter.isComplete)
			this.disposeCompleter.resolve(undefined);
		disposeAll(this.webviewViewDisposables);
		disposeAll(this.disposables);
	}
}
