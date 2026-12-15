import * as vs from "vscode";
import { SIDEBAR_AVAILABLE_PREFIX } from "../../../../../../src/shared/constants.contexts";
import { Event, EventEmitter } from "../../../../../../src/shared/events";
import { IAmDisposable, Logger } from "../../../../../../src/shared/interfaces";
import { disposeAll } from "../../../../../../src/shared/utils";
import { firstNonEditorColumn } from "../../../../../../src/shared/vscode/utils";
import { perSessionWebviewStateKey } from "../../extension";
import { generateWebviewNonce, generateWebviewToken, getValidFrameOriginFunction, handleUrlAuthFunction, WebViewUrls } from "../../views/shared";

// TODO(dantup): Consider if we need to handle keydown/launchUrl/clipboard-write as in DevTools?
//  They would first need implementing in the widget preview to pass up via postMessage.

type WebViewLocation = "editor" | "sideBar";

function getPageScript({ hostToken, location }: { hostToken: string; location: WebViewLocation }) {
	const backgroundPropertyName = `--vscode-${location}-background`;
	const foregroundPropertyName = `--vscode-${location}-foreground`;
	const backgroundColorExpression = `getComputedStyle(document.documentElement).getPropertyValue('${backgroundPropertyName}')`;
	const foregroundColorExpression = `getComputedStyle(document.documentElement).getPropertyValue('${foregroundPropertyName}')`;
	return `
const hostToken = ${JSON.stringify(hostToken)};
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
	const restoredOrigin = getValidFrameOrigin(originalFrameUrl);
	if (restoredOrigin && frameRequestId === 0 && (widgetPreviewFrame.src === "about:blank" || widgetPreviewFrame.src === "")) {
		console.log(\`Restoring Widget Preview frame \${originalFrameUrl}\`);
		expectedFrameOrigin = restoredOrigin;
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
	}
});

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
	if (widgetPreviewFrame.src !== url) {
		const requestId = ++frameRequestId;
		await handleUrlAuth(urls.authUrls);
		if (requestId !== frameRequestId)
			return;
		expectedFrameOrigin = frameOrigin;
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

function getPageHtmlSource(widgetPreviewUris: WebViewUrls, { location }: { location: WebViewLocation }): string {
	const hostToken = generateWebviewToken();
	const scriptNonce = generateWebviewNonce();
	const cssNonce = generateWebviewNonce();
	const fullPageScript = `
	${getPageScript({ hostToken, location })}
	window.addEventListener('load', (event) => setUrls(${JSON.stringify(widgetPreviewUris).replace(/</g, "\\u003c")}));
	`;
	return `
		<html>
		<head>
		<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${scriptNonce}'; style-src 'nonce-${cssNonce}'; frame-src http: https:;">
		<script nonce="${scriptNonce}">${fullPageScript}</script>
		<style nonce="${cssNonce}">#widgetPreviewFrame { ${frameCss} } .hidden { display: none; }</style>
		</head>
		<body><iframe id="widgetPreviewFrame" src="about:blank" frameborder="0" allow="clipboard-read; clipboard-write; cross-origin-isolated"></iframe></body>
		</html>
	`;
}

export abstract class WidgetPreviewView implements IAmDisposable {
	private onDisposeEmitter: EventEmitter<void> = new EventEmitter<void>();
	public readonly onDispose: Event<void> = this.onDisposeEmitter.event;

	abstract show(): void;

	public dispose(): void {
		this.onDisposeEmitter.fire();
	}
}

export class WidgetPreviewEmbeddedView extends WidgetPreviewView {
	private readonly panel: vs.WebviewPanel;

	constructor(private readonly logger: Logger, readonly previewUrls: Promise<WebViewUrls>, readonly pageTitle: string) {
		super();

		const column = firstNonEditorColumn() ?? vs.ViewColumn.Beside;
		this.panel = vs.window.createWebviewPanel("dartWidgetPreview", pageTitle, column, {
			enableScripts: true,
			localResourceRoots: [],
			retainContextWhenHidden: true,
		});
		this.panel.onDidDispose(() => this.dispose(true));

		this.previewUrls
			.then((resolvedPreviewUrls) => this.panel.webview.html = getPageHtmlSource(resolvedPreviewUrls, { location: "editor" }))
			.catch((e) => this.logger.error(e));
	}

	public show(): void {
		this.panel.reveal();
	}

	public dispose(panelDisposed = false): void {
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
		private readonly previewUrls: Promise<WebViewUrls>,
	) {
		super();

		void vs.commands.executeCommand("setContext", `${SIDEBAR_AVAILABLE_PREFIX}widgetPreview`, true);
		this.webViewProvider = new WidgetPreviewSidebarViewProvider(this.showProgressIfRequired, this.previewUrls);
		this.disposables.push(this.webViewProvider);
		this.disposables.push(vs.window.registerWebviewViewProvider(`sidebarWidgetPreview`, this.webViewProvider, { webviewOptions: { retainContextWhenHidden: true } }));
	}

	public show(): void {
		void vs.commands.executeCommand(`sidebarWidgetPreview.focus`);
		this.webViewProvider.webviewView?.show(true);
	}

	public get onDidResolve(): vs.Event<void> { return this.webViewProvider.onDidResolve; }

	public dispose(): void {
		disposeAll(this.disposables);
	}
}

class WidgetPreviewSidebarViewProvider implements vs.WebviewViewProvider {
	protected readonly disposables: IAmDisposable[] = [];
	public webviewView: vs.WebviewView | undefined;
	private onDidResolveEmitter = new vs.EventEmitter<void>();
	public readonly onDidResolve = this.onDidResolveEmitter.event;

	constructor(
		private readonly showProgressIfRequired: () => void,
		private readonly previewUrls: Promise<WebViewUrls>
	) {
		this.disposables.push(this.onDidResolveEmitter);
	}

	public async resolveWebviewView(webviewView: vs.WebviewView, _context: vs.WebviewViewResolveContext<unknown>, _token: vs.CancellationToken): Promise<void> {
		this.onDidResolveEmitter.fire();

		if (this.webviewView !== webviewView) {
			this.webviewView = webviewView;
		}

		this.showProgressIfRequired();

		webviewView.webview.options = {
			enableScripts: true,
			localResourceRoots: [],
		};

		const previewUrls = await this.previewUrls;
		webviewView.webview.html = getPageHtmlSource(previewUrls, { location: "sideBar" });
	}

	public dispose(): void {
		disposeAll(this.disposables);
	}
}
