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
	private readonly sidebarView?: WidgetPreviewSidebarView;
	private embeddedView?: WidgetPreviewEmbeddedView;
	private server: FlutterWidgetPreviewServer | undefined;
	private previewUrlsPromise: Promise<WebViewUrls | undefined> | undefined;
	private hasShownProgress = false;
	private hasFailedStartup = false;
	private isDisposed = false;

	constructor(
		private readonly logger: Logger,
		readonly flutterSdkPath: string,
		private readonly dtdUri: Promise<string | undefined> | undefined,
		private readonly devtoolsServerUri: Promise<string | undefined> | undefined,
		readonly tempWorkingDirectory: string,
		private readonly location: "sidebar" | "beside",
		private readonly behavior: "startEagerly" | "startLazily",
	) {
		// Register a command to show the preview.
		this.disposables.push(vs.commands.registerCommand("flutter.showWidgetPreview", () => this.showPreview()));

		// Set a context to indicate that this feature is available (used in package.json to control
		// the visibility of commands).
		void vs.commands.executeCommand("setContext", FLUTTER_WIDGET_PREVIEW_SUPPORTED_CONTEXT, true);

		// If using the sidebar, register the view immediately so it can be visible before running any
		// command.
		if (this.location === "sidebar") {
			const sidebarView = this.sidebarView = new WidgetPreviewSidebarView(() => this.handleSidebarResolve());
			this.disposables.push(sidebarView);
			this.disposables.push(sidebarView.onDidRetry(() => this.showPreview()));
		}

		if (this.behavior === "startEagerly")
			void this.startStartup();
	}

	private handleSidebarResolve(): void {
		if (this.isDisposed)
			return;

		// If eager startup already failed, show the error view and wait for an explicit retry
		// rather than re-running a failing startup automatically when opening the sidebar.
		if (!this.previewUrlsPromise && !this.hasFailedStartup)
			void this.startStartup();

		this.showProgressIfRequired();
	}

	private startStartup(): Promise<WebViewUrls | undefined> {
		if (this.isDisposed)
			return Promise.resolve(undefined);

		if (this.previewUrlsPromise)
			return this.previewUrlsPromise;

		this.hasFailedStartup = false;
		this.hasShownProgress = false;

		if (this.server) {
			void this.server.dispose();
			this.server = undefined;
		}

		const server = this.server = new FlutterWidgetPreviewServer(
			this.logger,
			this.flutterSdkPath,
			this.dtdUri,
			this.devtoolsServerUri,
			this.tempWorkingDirectory,
		);
		// Attach a no-op rejection handler so eager or background startup failures do not trigger
		// unhandled rejections before resolvePreviewUrls() awaits server.previewUrl.
		void server.previewUrl.catch(() => undefined);

		this.sidebarView?.showMessage(
			"Starting Flutter Widget Preview…",
			"Initializing the Flutter Widget Preview server…",
			false,
		);

		const previewUrlsPromise = this.previewUrlsPromise = this.resolvePreviewUrls(server);
		this.sidebarView?.setPendingUrls(previewUrlsPromise);
		return previewUrlsPromise;
	}

	private async resolvePreviewUrls(server: FlutterWidgetPreviewServer): Promise<WebViewUrls | undefined> {
		try {
			const dtdUri = await this.dtdUri;
			if (this.isDisposed || this.server !== server)
				return undefined;

			const previewUrl = await server.previewUrl;
			if (!previewUrl || this.isDisposed || this.server !== server) {
				if (!previewUrl && this.server === server) {
					this.server = undefined;
					this.previewUrlsPromise = undefined;
				}
				return undefined;
			}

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

			this.sidebarView?.showMessage(
				"Flutter Widget Preview Unavailable",
				`Failed to start the Flutter Widget Preview server: ${errorMessage(e)}. Fix any project issues and click Retry or run "Flutter: Show Widget Preview".`,
				true,
			);
			return undefined;
		}
	}

	public showProgressIfRequired() {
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

		const previewUrlsPromise = this.startStartup();
		this.showProgressIfRequired();
		const previewUrls = await previewUrlsPromise;
		if (this.isDisposed)
			return;

		if (this.location === "sidebar") {
			this.sidebarView?.show();
			return;
		}

		if (!previewUrls)
			return;

		if (!this.embeddedView) {
			const view = this.embeddedView = new WidgetPreviewEmbeddedView(this.logger, Promise.resolve(previewUrls), "Flutter Widget Preview");
			view.onDispose(() => {
				if (this.embeddedView === view)
					this.embeddedView = undefined;
			});
		}

		this.embeddedView.show();
	}

	public dispose(): void {
		this.isDisposed = true;
		void this.server?.dispose();
		this.server = undefined;
		this.previewUrlsPromise = undefined;
		this.embeddedView?.dispose();
		this.embeddedView = undefined;
		disposeAll(this.disposables);
	}
}
