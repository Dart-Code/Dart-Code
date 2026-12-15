import * as vs from "vscode";
import { DartCapabilities } from "../../../../../../src/shared/capabilities/dart";
import { IAmDisposable, Logger } from "../../../../../../src/shared/interfaces";
import { disposeAll } from "../../../../../../src/shared/utils";
import { envUtils } from "../../../../../../src/shared/vscode/utils";
import { perSessionWebviewStateKey } from "../../extension";
import { DevToolsManager } from "../../sdk/dev_tools/manager";
import { exposeWebViewUrls, generateWebviewNonce, generateWebviewToken, getValidFrameOriginFunction, handleUrlAuthFunction, WebViewUrls } from "../shared";

export abstract class MyBaseWebViewProvider implements vs.WebviewViewProvider {
	protected readonly disposables: IAmDisposable[] = [];
	public webviewView: vs.WebviewView | undefined;
	private hostToken = generateWebviewToken();

	constructor(
		protected readonly devTools: DevToolsManager,
		protected readonly dartCapabilities: DartCapabilities,
		protected readonly logger: Logger,
	) { }

	abstract get pageName(): string;
	abstract get pageUrls(): Promise<WebViewUrls | null | undefined>; // undefined = no DevTools, null = just no page to display yet (still set up iframe).

	public async resolveWebviewView(webviewView: vs.WebviewView, _context: vs.WebviewViewResolveContext<unknown>, _token: vs.CancellationToken): Promise<void> {
		if (this.webviewView !== webviewView) {
			this.webviewView = webviewView;
			this.disposables.push(this.webviewView.webview.onDidReceiveMessage(
				async (message: unknown) => {
					if (message && typeof message === "object" && "command" in message && message.command === "launchUrl" && "data" in message && message.data && typeof message.data === "object" && "url" in message.data) {
						const url = message.data.url;
						if (typeof url === "string")
							await envUtils.openInBrowser(url);
					}
				},
			));
		}

		await this.devTools.start();
		const pageUrls = await this.pageUrls;
		if (pageUrls === undefined) { // undefined = no Devtools, null = just no page to display yet (still set up iframe).
			webviewView.webview.html = `
			<html>
			<body><h1>${this.pageName} Unavailable</h1><p>The ${this.pageName} requires DevTools but DevTools failed to start.</p></body>
			</html>
			`;
			return;
		}

		this.hostToken = generateWebviewToken();
		const scriptNonce = generateWebviewNonce();
		const cssNonce = generateWebviewNonce();
		const pageScript = this.getScript(this.hostToken);

		webviewView.webview.options = {
			enableScripts: true,
			localResourceRoots: [],
		};

		webviewView.webview.html = `
			<html>
			<head>
			<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${scriptNonce}'; style-src 'nonce-${cssNonce}'; frame-src http: https:;">
			<script nonce="${scriptNonce}">${pageScript}</script>
			<style nonce="${cssNonce}">
				#devToolsFrame { position: absolute; top: 0; left: 0; width: 100%; height: 100%; }
				.hidden, #devToolsFrame.hidden { display: none; }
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
			</style>
			</head>
			<body><iframe id="devToolsFrame" src="about:blank" frameborder="0" allow="clipboard-read; clipboard-write; cross-origin-isolated"></iframe><div id="messageContainer" class="hidden"><h1 id="messageTitle"></h1><p id="messageBody"></p></div></body>
			</html>
			`;

		await this.setUrls(pageUrls);
	}

	public async setUrls(urls: WebViewUrls | null) {
		if (!urls)
			return;

		urls = await exposeWebViewUrls(urls, this.logger);
		void this.webviewView?.webview.postMessage({ command: "_dart-code.setUrls", dartCodeHostToken: this.hostToken, urls });
	}

	/**
	 * Clears the embedded iframe and displays a plain-text status message in its place.
	 */
	public showMessage(title: string, message: string) {
		void this.webviewView?.webview.postMessage({ command: "_dart-code.showMessage", dartCodeHostToken: this.hostToken, message, title });
	}

	public reload() {
		void this.webviewView?.webview.postMessage({ command: "refresh", dartCodeHostToken: this.hostToken });
	}

	protected getScript(hostToken: string) {
		const embedFlags = this.dartCapabilities.requiresDevToolsEmbedFlag ? "embed=true&embedMode=one" : "embedMode=one";

		// TODO(dantup): Consolidate this script with the two others into a local
		//  .js file that can be referenced, so we don't have to embed inside a string.
		return `
	const hostToken = ${JSON.stringify(hostToken)};
	let expectedFrameOrigin;
	let frameRequestId = 0;

	const vscode = acquireVsCodeApi();
	const originalState = vscode.getState()?.${perSessionWebviewStateKey};
	const originalFrameUrl = originalState?.frameUrl;

	${getValidFrameOriginFunction}

	window.addEventListener('load', (event) => {
		// Restore previous frame if we had one.
		const devToolsFrame = document.getElementById('devToolsFrame');
		const messageContainer = document.getElementById('messageContainer');
		const restoredOrigin = getValidFrameOrigin(originalFrameUrl);
		if (restoredOrigin && frameRequestId === 0 && (devToolsFrame.src === "about:blank" || devToolsFrame.src === "")) {
			console.log(\`Restoring DevTools frame \${originalFrameUrl}\`);
			expectedFrameOrigin = restoredOrigin;
			messageContainer?.classList.add('hidden');
			devToolsFrame.classList.remove('hidden');
			devToolsFrame.src = originalFrameUrl;
		}
	});

	// Track the background color as an indicator of whether the theme changed.
	let currentBackgroundColor;

	function getTheme() {
		const isDarkMode = !document.body.classList.contains('vscode-light');
		const backgroundColor = currentBackgroundColor = getComputedStyle(document.documentElement).getPropertyValue('--vscode-sideBar-background');
		const foregroundColor = getComputedStyle(document.documentElement).getPropertyValue('--vscode-sideBar-foreground');

		return {
			isDarkMode: isDarkMode,
			backgroundColor: backgroundColor,
			foregroundColor: foregroundColor,
		};
	}

	${handleUrlAuthFunction}

	window.addEventListener('message', async (event) => {
		const devToolsFrame = document.getElementById('devToolsFrame');
		const messageContainer = document.getElementById('messageContainer');
		const messageTitle = document.getElementById('messageTitle');
		const messageBody = document.getElementById('messageBody');
		const message = event.data;
		if (!message || typeof message !== 'object')
			return;

		const isHostMessage = message.dartCodeHostToken === hostToken;

		if (isHostMessage) {
			switch (message.command) {
				case "_dart-code.setUrls": {
					const frameOrigin = getValidFrameOrigin(message.urls?.viewUrl);
					if (!frameOrigin)
						return;
					const theme = document.body.classList.contains('vscode-light') ? 'light': 'dark';
					const background = currentBackgroundColor = getComputedStyle(document.documentElement).getPropertyValue('--vscode-sideBar-background');
					const foreground = getComputedStyle(document.documentElement).getPropertyValue('--vscode-sideBarTitle-foreground');
					const qsSep = message.urls.viewUrl.includes("?") ? "&" : "?";
					// Don't include # in colors
					// https://github.com/flutter/flutter/issues/155992
					const url = \`\${message.urls.viewUrl}\${qsSep}${embedFlags}&theme=\${theme}&backgroundColor=\${encodeURIComponent(background?.replace('#', ''))}&foregroundColor=\${encodeURIComponent(foreground?.replace('#', ''))}\`;
					const requestId = ++frameRequestId;
					if (devToolsFrame.src !== url || !messageContainer?.classList.contains('hidden')) {
						await handleUrlAuth(message.urls.authUrls);
						if (requestId !== frameRequestId)
							return;
						expectedFrameOrigin = frameOrigin;
						messageContainer?.classList.add('hidden');
						devToolsFrame.classList.remove('hidden');
						devToolsFrame.src = url;
						vscode.setState({ ${perSessionWebviewStateKey}: { frameUrl: url } });
					}
					return;
				}
				case "_dart-code.showMessage":
					frameRequestId++;
					expectedFrameOrigin = undefined;
					devToolsFrame.src = "about:blank";
					devToolsFrame.classList.add('hidden');
					if (messageTitle)
						messageTitle.textContent = typeof message.title === 'string' ? message.title : '';
					if (messageBody)
						messageBody.textContent = typeof message.message === 'string' ? message.message : '';
					messageContainer?.classList.remove('hidden');
					vscode.setState({ ${perSessionWebviewStateKey}: { frameUrl: undefined } });
					return;
				case "refresh":
					if (expectedFrameOrigin && devToolsFrame.src && devToolsFrame.src !== "about:blank")
						devToolsFrame.src += '';
					return;
			}
			return;
		}

		if (devToolsFrame?.contentWindow && event.source === devToolsFrame.contentWindow && expectedFrameOrigin && event.origin === expectedFrameOrigin) {
			if (message.command === "launchUrl")
				vscode.postMessage({ command: 'launchUrl', data: message.data });
		}
	});

	function sendTheme() {
		const devToolsFrame = document.getElementById('devToolsFrame');
		const theme = getTheme();
		if (!expectedFrameOrigin || !devToolsFrame?.contentWindow)
			return;
		devToolsFrame.contentWindow.postMessage({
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
					let newBackgroundColor = getComputedStyle(document.documentElement).getPropertyValue('--vscode-sideBar-background');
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

	public dispose(): void {
		disposeAll(this.disposables);
	}
}

export abstract class MySimpleBaseWebViewProvider extends MyBaseWebViewProvider {
	abstract get pageRoute(): string;

	get pageUrls(): Promise<WebViewUrls | undefined> {
		return this.getPageUrls();
	}

	private async getPageUrls(): Promise<WebViewUrls | undefined> {
		const url = await this.devTools.urlFor(this.pageRoute);
		if (!url)
			return undefined;

		const dtdUri = await this.devTools.dtdUri;
		return {
			viewUrl: url,
			authUrls: dtdUri ? [dtdUri] : undefined,
		};
	}
}
