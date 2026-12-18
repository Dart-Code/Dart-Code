import * as vs from "vscode";
import { FLUTTER_WIDGET_PREVIEW_SUPPORTED_CONTEXT } from "../../../../../../src/shared/constants.contexts";
import { IAmDisposable, Logger } from "../../../../../../src/shared/interfaces";
import { disposeAll, PromiseCompleter } from "../../../../../../src/shared/utils";
import { FlutterWidgetPreviewServer } from "../../flutter/widget_preview_server";
import { exposeWebViewUrls, WebViewUrls } from "../../views/shared";
import { WidgetPreviewEmbeddedView, WidgetPreviewSidebarView, WidgetPreviewView } from "./webviews";

/**
 * Manages Flutter Widget Preview functionality.
 */
export class FlutterWidgetPreviewManager implements IAmDisposable {
	private readonly disposables: IAmDisposable[] = [];
	private server: FlutterWidgetPreviewServer | undefined;
	private serverCompleter = new PromiseCompleter<FlutterWidgetPreviewServer>();
	private view?: WidgetPreviewView;
	private setUpPreviewPromise: Promise<void> | undefined;
	private hasShownProgress = false;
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

		// If using the sidebar, set up the view immediately so it can be visible before running any
		// command.
		if (this.location === "sidebar")
			void this.setUpPreview();

		if (this.behavior === "startEagerly")
			this.startServer();
	}

	private startServer() {
		if (this.isDisposed || this.server)
			return;

		// Start the preview server.
		this.server = new FlutterWidgetPreviewServer(
			this.logger,
			this.flutterSdkPath,
			this.dtdUri,
			this.devtoolsServerUri,
			this.tempWorkingDirectory,
		);
		// Attach a no-op rejection handler so eager startup failures don't trigger unhandled
		// rejections before setUpPreviewImpl() awaits server.previewUrl directly.
		void this.server.previewUrl.catch(() => undefined);
		this.disposables.push(this.server);
		this.serverCompleter.resolve(this.server);
	}

	private async setUpPreview(): Promise<void> {
		this.setUpPreviewPromise ??= this.setUpPreviewImpl();

		return this.setUpPreviewPromise;
	}

	private async setUpPreviewImpl(): Promise<void> {
		let view: WidgetPreviewView | undefined;
		try {
			const completer = new PromiseCompleter<WebViewUrls>();
			const pageTitle = "Flutter Widget Preview";

			view = this.view = this.location === "sidebar"
				? new WidgetPreviewSidebarView(() => this.showProgressIfRequired(), completer.promise)
				: new WidgetPreviewEmbeddedView(this.logger, completer.promise, pageTitle);
			view.onDispose(() => {
				if (this.view === view) {
					this.view = undefined;
					// Clear the cached setup promise so reopening a closed embedded panel
					// creates a new view instead of awaiting the previous setup.
					this.setUpPreviewPromise = undefined;
				}
			});

			if (view instanceof WidgetPreviewSidebarView) {
				view.onDidResolve(() => this.startServer());
			}

			const server = await this.serverCompleter.promise;
			if (this.isDisposed || this.view !== view)
				return;

			const dtdUri = await this.dtdUri;
			if (this.isDisposed || this.view !== view)
				return;

			const previewUrl = await server.previewUrl;
			if (!previewUrl || this.isDisposed || this.view !== view)
				return;

			const previewUrls: WebViewUrls = {
				viewUrl: previewUrl,
				authUrls: dtdUri ? [dtdUri] : undefined,
			};

			const exposedUrls = await exposeWebViewUrls(previewUrls, this.logger);
			if (this.isDisposed || this.view !== view)
				return;

			completer.resolve(exposedUrls);
		} catch (e) {
			if (this.isDisposed || (view && this.view !== view))
				return;

			if (!this.view)
				this.setUpPreviewPromise = undefined;

			const message = `Flutter Widget Preview: ${String(e)}`;
			this.logger.error(message);
			vs.window.showWarningMessage(message);
		}
	}

	public showProgressIfRequired() {
		const server = this.server;
		if (this.isDisposed || this.hasShownProgress || !server)
			return;

		this.hasShownProgress = true;
		void vs.window.withProgress(
			{
				title: "Initializing Flutter Widget Preview…",
				location: vs.ProgressLocation.Notification,
				cancellable: false,
			},
			() => server.previewUrl.catch(() => undefined),
		);
	}

	public async showPreview(): Promise<void> {
		if (this.isDisposed)
			return;

		this.startServer();
		this.showProgressIfRequired();
		await this.setUpPreview();
		if (this.isDisposed)
			return;

		this.view?.show();
	}

	public dispose(): void {
		this.isDisposed = true;
		this.view?.dispose();
		this.view = undefined;
		disposeAll(this.disposables);
	}
}
