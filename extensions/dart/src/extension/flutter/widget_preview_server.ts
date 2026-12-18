import * as path from "path";
import { flutterPath } from "../../../../../src/shared/constants";
import { LogCategory } from "../../../../../src/shared/enums";
import { Logger } from "../../../../../src/shared/interfaces";
import { CategoryLogger } from "../../../../../src/shared/logging";
import { UnknownNotification } from "../../../../../src/shared/services/interfaces";
import { StdIOService } from "../../../../../src/shared/services/stdio_service";
import { PromiseCompleter } from "../../../../../src/shared/utils";
import { config } from "../config";
import { getGlobalFlutterArgs, getToolEnv } from "../utils/processes";

export class FlutterWidgetPreviewServer extends StdIOService<UnknownNotification> {
	private readonly previewUrlCompleter = new PromiseCompleter<string | undefined>();
	public readonly previewUrl = this.previewUrlCompleter.promise;
	public get hasPreviewUrlCompleted(): boolean { return this.previewUrlCompleter.isComplete; }

	constructor(
		logger: Logger,
		readonly flutterSdkPath: string,
		readonly dtdUri: Promise<string | undefined> | undefined,
		readonly devToolsServerUri: Promise<string | undefined> | undefined,
		readonly tempWorkingDirectory: string,
	) {
		super(new CategoryLogger(logger, LogCategory.FlutterWidgetPreview), config.maxLogLineLength, true, true);

		void Promise.allSettled([
			dtdUri,
			devToolsServerUri,
		]).then(([dtdResult, devToolsResult]) => {
			if (this.isDisposed)
				return;

			this.start(
				this.unwrapUriResult(dtdResult, "DTD URI"),
				this.unwrapUriResult(devToolsResult, "DevTools server address"),
			);
		});
	}

	/**
	 * Extracts the resolved URI from a settled optional startup promise, logging and returning
	 * `undefined` on rejection so Widget Preview can still start without that flag.
	 */
	private unwrapUriResult(result: PromiseSettledResult<string | undefined>, name: string): string | undefined {
		if (result.status === "fulfilled")
			return result.value;
		this.logger.error(`Failed to get ${name}: ${String(result.reason)}`);
		return undefined;
	}

	private start(dtdUri: string | undefined, devToolsServerUri: string | undefined): void {
		if (this.isDisposed)
			return;

		try {
			const flutterExecutable = path.join(this.flutterSdkPath, flutterPath);
			const args = getGlobalFlutterArgs();
			// If we add new flags here, we must use capabilities to ensure we only pass them
			// to SDKs that support them, since users may have the preview enabled on earlier
			// versions now.
			args.push("widget-preview", "start", "--machine", "--web-server");

			if (dtdUri)
				args.push("--dtd-url", dtdUri);
			if (devToolsServerUri)
				args.push("--devtools-server-address", devToolsServerUri);
			this.createProcess(this.tempWorkingDirectory, flutterExecutable, args, { toolEnv: getToolEnv() });
		} catch (e) {
			this.logger.error(`Failed to start Widget Preview server: ${String(e)}`);
			this.rejectOrResolvePreviewUrl(e);
		}
	}

	private rejectOrResolvePreviewUrl(error: unknown): void {
		if (this.previewUrlCompleter.isComplete)
			return;
		if (this.isDisposed || this.isShuttingDown)
			this.previewUrlCompleter.resolve(undefined);
		else
			this.previewUrlCompleter.reject(error instanceof Error ? error : new Error(String(error)));
	}

	override async dispose(): Promise<void> {
		await super.dispose();
		if (!this.previewUrlCompleter.isComplete)
			this.previewUrlCompleter.resolve(undefined);
	}

	protected shouldHandleMessage(message: string): boolean {
		return message.startsWith("[{") && message.endsWith("}]");
	}

	protected handleNotification(evt: UnknownNotification): void {
		const params = evt.params as Record<string, unknown>;
		switch (evt.event) {
			case "widget_preview.started":
				this.previewUrlCompleter.resolve(params.url as string);
				break;
			case "widget_preview.initializing": {
				const pid = params.pid as number | undefined;
				if (pid)
					this.additionalPidsToTerminate.push(pid);
				break;
			}
		}
	}

	protected override handleError(error: unknown) {
		super.handleError(error);
		this.rejectOrResolvePreviewUrl(error);
	}

	protected handleExit(code: number | null, signal: NodeJS.Signals | null) {
		super.handleExit(code, signal);
		// If it never started up, we'll need to signal it's broken to anyone
		// waiting on this url.
		this.rejectOrResolvePreviewUrl(new Error(`Widget Preview server process terminated`));
	}

	protected override handleClose(code: number | null, signal: NodeJS.Signals | null) {
		super.handleClose(code, signal);
		// Defense-in-depth in case a close path ever runs after processExited without settling previewUrl.
		this.rejectOrResolvePreviewUrl(new Error(`Widget Preview server process closed unexpectedly (${code}, ${signal})`));
	}
}
