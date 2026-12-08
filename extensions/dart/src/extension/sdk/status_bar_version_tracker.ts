import { IAmDisposable } from "../../../../../src/shared/interfaces";
import { disposeAll } from "../../../../../src/shared/utils";
import { ANALYSIS_FILTERS } from "../../../../../src/shared/vscode/constants";
import { formatSdkVersionStatusText, getLanguageStatusItem } from "../../../../../src/shared/vscode/status_bar";
import { WorkspaceContext } from "../../../../../src/shared/workspace";
import { config } from "../config";

export class StatusBarVersionTracker implements IAmDisposable {
	private disposables: IAmDisposable[] = [];

	constructor(workspaceContext: WorkspaceContext) {
		const isFlutter = workspaceContext.hasAnyFlutterProjects;
		const dartIsFromFlutter = workspaceContext.sdks.dartSdkIsFromFlutter;

		const canChangeFlutterSdk = config.flutterSdkPaths && config.flutterSdkPaths.length > 0;
		const canChangeDartSdk = !isFlutter && config.sdkPaths && config.sdkPaths.length > 0;

		const dartText = formatSdkVersionStatusText("Dart", workspaceContext.sdks.dartVersion, { isFromFlutter: dartIsFromFlutter });
		const flutterText = isFlutter ? formatSdkVersionStatusText("Flutter", workspaceContext.sdks.flutterVersion) : undefined;

		if (dartText) {
			this.addStatusBarItem(
				"dart.sdkVersion",
				"Dart",
				dartText,
				canChangeDartSdk ? "dart.changeSdk" : undefined,
			);
		}
		if (flutterText) {
			this.addStatusBarItem(
				"dart.flutterSdkVersion",
				"Flutter",
				flutterText,
				canChangeFlutterSdk ? "dart.changeFlutterSdk" : undefined,
			);
		}
	}

	private addStatusBarItem(id: string, kind: string, text: string, command: string | undefined) {
		const statusBarItem = getLanguageStatusItem(id, ANALYSIS_FILTERS);
		statusBarItem.text = text;
		// Clear any detail cached from a previous version of the extension.
		statusBarItem.detail = undefined;
		statusBarItem.name = `${kind} SDK`;
		if (command) {
			statusBarItem.command = {
				command,
				title: "change",
			};
		}
	}

	public dispose() {
		disposeAll(this.disposables);
	}
}
