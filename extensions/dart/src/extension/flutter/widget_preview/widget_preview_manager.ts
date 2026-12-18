import * as vs from "vscode";
import { FLUTTER_WIDGET_PREVIEW_SUPPORTED_CONTEXT } from "../../../../../../src/shared/constants.contexts";
import { IAmDisposable, Logger } from "../../../../../../src/shared/interfaces";
import { disposeAll, errorMessage } from "../../../../../../src/shared/utils";
import { FlutterWidgetPreviewServer } from "../../flutter/widget_preview_server";
import { exposeWebViewUrls, WebViewUrls } from "../../views/shared";
import { WidgetPreviewEmbeddedView, WidgetPreviewSidebarView } from "./webviews";

/**
 * Manages Flutter Widget Preview functionality.
 */
export class FlutterWidgetPreviewManager implements IAmDisposable {
	private readonly disposables: IAmDisposable[] = [];
	private server: FlutterWidgetPreviewServer | undefined;
	private previewUrlsPromise: Promise<WebViewUrls | undefined> | undefined;
	private sidebarView: WidgetPreviewSidebarView | undefined;
	private embeddedView: WidgetPreviewEmbeddedView | undefined;
	private hasShownProgress = false;
	private hasFailedStartup = false;
	private isDisposed = false;

	constructor(
		private readonly logger: Logger,
		readonly flutterSdkPath: string,
		private readonly dtdUri: Promise<string | undefined> | undefined,
		private readonly getDevToolsServerUri: () => Promise<string | undefined> | undefined,
		readonly tempWorkingDirectory: string,
		private readonly location: "sidebar" | "beside",
		private readonly behavior: "startEagerly" | "startLazily",
	) {
		// Register a command to show the preview.
		this.disposables.push(vs.commands.registerCommand("flutter.showWidgetPreview", () => this.showPreview()));

		// Set a context to indicate that this feature is available (used in package.json to control
		// the visibility of commands).
		void vs.commands.executeCommand("setContext", FLUTTER_WIDGET_PREVIEW_SUPPORTED_CONTEXT, true);

		// If using the sidebar, pre-register the view immediately so it can be visible before
		// running any command and can surface startup failures with a Retry action.
		if (this.location === "sidebar") {
			const sidebarView = new WidgetPreviewSidebarView(() => this.showProgressIfRequired());
			this.sidebarView = sidebarView;
			this.disposables.push(sidebarView);
			this.disposables.push(sidebarView.onDidResolve(() => {
				// Avoid auto-retrying an eager startup failure when the user first reveals the
				// sidebar; wait for an explicit Retry click or flutter.showWidgetPreview instead.
				if (!this.hasFailedStartup)
					this.startServer();
			}));
			this.disposables.push(sidebarView.onDidRetry(() => {
				void this.retryStartup();
			}));
		}

		if (this.behavior === "startEagerly")
			this.startServer();
	}

	private startServer(): void {
		if (this.isDisposed || this.server)
			return;

		// Start the preview server. Read the current DevTools URL promise on each start so retries
		// don't reuse a stale rejected promise from activation.
		const server = new FlutterWidgetPreviewServer(
			this.logger,
			this.flutterSdkPath,
			this.dtdUri,
			this.getDevToolsServerUri(),
			this.tempWorkingDirectory,
		);
		// Attach a no-op rejection handler so failures don't trigger unhandled rejections before
		// resolvePreviewUrls() awaits server.previewUrl (for example while awaiting dtdUri).
		void server.previewUrl.catch(() => undefined);
		this.server = server;
		this.hasFailedStartup = false;
		const previewUrlsPromise = this.resolvePreviewUrls(server);
		this.previewUrlsPromise = previewUrlsPromise;
		this.sidebarView?.showMessage("Starting Flutter Widget Preview…", "Initializing the Flutter Widget Preview server…", false);
		this.sidebarView?.setPendingUrls(previewUrlsPromise);
	}

	private async retryStartup(): Promise<void> {
		if (this.isDisposed)
			return;

		this.startServer();
		this.showProgressIfRequired();
		await this.previewUrlsPromise;
	}

	/**
	 * Resolves and exposes preview URLs for `server`, updating the sidebar and cleaning up state on failure.
	 */
	private async resolvePreviewUrls(server: FlutterWidgetPreviewServer): Promise<WebViewUrls | undefined> {
		try {
			// Swallow rejections here because FlutterWidgetPreviewServer already logs DTD failures
			// and starts without --dtd-url.
			const dtdUri = await server.dtdUri?.catch(() => undefined);
			if (this.isDisposed || this.server !== server)
				return undefined;

			const previewUrl = await server.previewUrl;
			if (this.isDisposed || this.server !== server)
				return undefined;
			if (!previewUrl)
				throw new Error("Widget Preview server stopped before providing a URL.");

			const previewUrls: WebViewUrls = {
				viewUrl: previewUrl,
				authUrls: dtdUri ? [dtdUri] : undefined,
			};

			const exposedUrls = await exposeWebViewUrls(previewUrls, this.logger);
			if (this.isDisposed || this.server !== server)
				return undefined;

			this.sidebarView?.setUrls(exposedUrls);
			return exposedUrls;
		} catch (e) {
			if (this.isDisposed || this.server !== server)
				return undefined;

			this.hasFailedStartup = true;
			this.hasShownProgress = false;
			this.server = undefined;
			this.previewUrlsPromise = undefined;
			void server.dispose();

			const message = `Flutter Widget Preview: ${String(e)}`;
			this.logger.error(message);
			void vs.window.showWarningMessage(message);
			this.sidebarView?.showMessage("Flutter Widget Preview Unavailable", `Failed to start Flutter Widget Preview: ${errorMessage(e)}`, true);
			return undefined;
		}
	}

	public showProgressIfRequired(): void {
		const server = this.server;
		if (this.isDisposed || this.hasShownProgress || !server || server.hasPreviewUrlCompleted)
			return;

		this.hasShownProgress = true;
		void vs.window.withProgress(
			{
				title: "Initializing Flutter Widget Preview…",
				location: vs.ProgressLocation.Notification,
				cancellable: false,
			},
			() => server.previewUrl.catch(() => undefined),
		).then(undefined, () => undefined);
	}

	public async showPreview(): Promise<void> {
		if (this.isDisposed)
			return;

		this.startServer();
		this.showProgressIfRequired();

		if (this.location === "sidebar") {
			this.sidebarView?.show();
			await this.previewUrlsPromise;
			return;
		}

		const previewUrlsPromise = this.previewUrlsPromise;
		if (!previewUrlsPromise)
			return;

		const exposedUrls = await previewUrlsPromise;
		if (this.isDisposed || !exposedUrls)
			return;

		// Defer creating the embedded tab until startup succeeds (matching DevTools) so failures
		// never leave a blank panel open.
		if (!this.embeddedView) {
			const view = new WidgetPreviewEmbeddedView(this.logger, Promise.resolve(exposedUrls), "Flutter Widget Preview");
			this.embeddedView = view;
			view.onDispose(() => {
				if (this.embeddedView === view)
					this.embeddedView = undefined;
			});
		}

		this.embeddedView.show();
	}

	public dispose(): void {
		this.isDisposed = true;
		const server = this.server;
		this.server = undefined;
		this.previewUrlsPromise = undefined;
		const embeddedView = this.embeddedView;
		this.embeddedView = undefined;
		this.sidebarView = undefined;
		void server?.dispose();
		embeddedView?.dispose();
		disposeAll(this.disposables);
	}
}
