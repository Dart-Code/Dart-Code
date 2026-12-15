import * as vs from "vscode";
import { DartCapabilities } from "../../../../../../../src/shared/capabilities/dart";
import { CommandSource } from "../../../../../../../src/shared/constants";
import { IAmDisposable, Logger } from "../../../../../../../src/shared/interfaces";
import { disposeAll } from "../../../../../../../src/shared/utils";
import { FlutterDeviceManager } from "../../../../../../../src/shared/vscode/device_manager";
import { envUtils } from "../../../../../../../src/shared/vscode/utils";
import { DevToolsManager } from "../../../sdk/dev_tools/manager";
import { generateWebviewNonce, generateWebviewToken, getValidFrameOriginFunction } from "../../shared";
import { DartApi } from "./dart_tooling_api";

export class FlutterPostMessageSidebar implements IAmDisposable {
	protected readonly disposables: IAmDisposable[] = [];

	constructor(
		devTools: DevToolsManager,
		deviceManager: FlutterDeviceManager | undefined,
		dartCapabilities: DartCapabilities,
		logger: Logger,
	) {
		const webViewProvider = new MyWebViewProvider(devTools, deviceManager, dartCapabilities, logger);
		this.disposables.push(webViewProvider);
		this.disposables.push(vs.window.registerWebviewViewProvider("dartFlutterSidebar", webViewProvider, { webviewOptions: { retainContextWhenHidden: true } }));
	}

	public dispose(): void {
		disposeAll(this.disposables);
	}
}

class MyWebViewProvider implements vs.WebviewViewProvider, IAmDisposable {
	protected readonly disposables: IAmDisposable[] = [];

	public webviewView: vs.WebviewView | undefined;
	private api: DartApi | undefined;
	constructor(
		private readonly devTools: DevToolsManager,
		private readonly deviceManager: FlutterDeviceManager | undefined,
		private readonly dartCapabilities: DartCapabilities,
		private readonly logger: Logger,
	) { }

	public dispose(): void {
		this.api?.dispose();
		disposeAll(this.disposables);
	}

	public async resolveWebviewView(webviewView: vs.WebviewView, _context: vs.WebviewViewResolveContext<unknown>, _token: vs.CancellationToken): Promise<void> {
		this.webviewView = webviewView;
		this.api?.dispose();

		await this.devTools.start();
		let sidebarUrl = await this.devTools.urlFor("vsCodeFlutterPanel");
		if (!sidebarUrl) {
			webviewView.webview.html = `
			<html>
			<body><h1>Sidebar Unavailable</h1><p>The Flutter sidebar requires DevTools but DevTools failed to start.</p></body>
			</html>
			`;
			return;
		}

		sidebarUrl = await envUtils.exposeUrl(sidebarUrl, this.logger);
		const hostToken = generateWebviewToken();
		const scriptNonce = generateWebviewNonce();
		const cssNonce = generateWebviewNonce();
		const embedFlags = this.dartCapabilities.requiresDevToolsEmbedFlag ? "embed=true&embedMode=one" : "embedMode=one";

		// TODO(dantup): Consolidate this script with the two others into a local
		//  .js file that can be referenced, so we don't have to embed inside a string.
		const pageScript = `
		const hostToken = ${JSON.stringify(hostToken)};
		let expectedFrameOrigin;
		let currentBackgroundColor;
		let currentBaseUrl;

		${getValidFrameOriginFunction}

		function setIframeSrc() {
			const devToolsFrame = document.getElementById('devToolsFrame');
			if (!currentBaseUrl || !expectedFrameOrigin)
				return;
			const theme = document.body.classList.contains('vscode-light') ? 'light': 'dark';
			const background = currentBackgroundColor = getComputedStyle(document.documentElement).getPropertyValue('--vscode-sideBar-background');
			const foreground = getComputedStyle(document.documentElement).getPropertyValue('--vscode-sideBarTitle-foreground');
			const qsSep = currentBaseUrl.includes("?") ? "&" : "?";
			// Don't include # in colors
			// https://github.com/flutter/flutter/issues/155992
			let url = \`\${currentBaseUrl}\${qsSep}${embedFlags}&theme=\${theme}&backgroundColor=\${encodeURIComponent(background?.replace('#', ''))}&foregroundColor=\${encodeURIComponent(foreground?.replace('#', ''))}\`;
			if (devToolsFrame.src !== url)
				devToolsFrame.src = url;
		}

		const vscode = acquireVsCodeApi();
		window.addEventListener('message', (event) => {
			const devToolsFrame = document.getElementById('devToolsFrame');
			const message = event.data;
			if (!message || typeof message !== 'object')
				return;

			const isHostMessage = message.dartCodeHostToken === hostToken;

			if (isHostMessage) {
				if (message.command === "_dart-code.setUrl") {
					const frameOrigin = getValidFrameOrigin(message.url);
					if (!frameOrigin)
						return;
					expectedFrameOrigin = frameOrigin;
					currentBaseUrl = message.url;
					setIframeSrc();
					return;
				}
				if (expectedFrameOrigin && devToolsFrame?.contentWindow) {
					const forwardMessage = Object.assign({}, message);
					delete forwardMessage.dartCodeHostToken;
					devToolsFrame.contentWindow.postMessage(forwardMessage, expectedFrameOrigin);
				}
				return;
			}

			if (devToolsFrame?.contentWindow && event.source === devToolsFrame.contentWindow && expectedFrameOrigin && event.origin === expectedFrameOrigin) {
				// Messages from the frame go up to VS Code.
				// console.log(\`FRAME: Code <-- DevTools: \${JSON.stringify(message)}\`);
				vscode.postMessage(message);
			}
		});

		document.addEventListener('DOMContentLoaded', function () {
			new MutationObserver((mutationList) => {
				for (const mutation of mutationList) {
					if (mutation.type === "attributes" && mutation.attributeName === "class") {
						let newBackgroundColor = getComputedStyle(document.documentElement).getPropertyValue('--vscode-sideBar-background');
						if (newBackgroundColor !== currentBackgroundColor) {
							setIframeSrc();
						}
					}
				}
			}).observe(document.body, { attributeFilter : ['class'], attributeOldValue: true });
		});
		`;

		webviewView.webview.options = {
			enableScripts: true,
			localResourceRoots: [],
		};

		webviewView.webview.html = `
			<html>
			<head>
			<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${scriptNonce}'; style-src 'nonce-${cssNonce}'; frame-src http: https:;">
			<script nonce="${scriptNonce}">${pageScript}</script>
			<style nonce="${cssNonce}">#devToolsFrame { position: absolute; top: 0; left: 0; width: 100%; height: 100%; }</style>
			</head>
			<body><iframe id="devToolsFrame" src="about:blank" frameborder="0" allow="clipboard-read; clipboard-write; cross-origin-isolated"></iframe></body>
			</html>
			`;

		this.api = new DartApi(
			CommandSource.sidebarContent,
			webviewView.webview.onDidReceiveMessage,
			(message) => {
				if (message && typeof message === "object")
					void webviewView.webview.postMessage({ ...message, dartCodeHostToken: hostToken });
			},
			this.deviceManager,
		);

		void webviewView.webview.postMessage({ command: "_dart-code.setUrl", dartCodeHostToken: hostToken, url: sidebarUrl });
	}

}

