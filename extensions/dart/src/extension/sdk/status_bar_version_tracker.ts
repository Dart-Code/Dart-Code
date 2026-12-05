import { MAX_VERSION, MISSING_VERSION_FILE_VERSION } from "../../../../../src/shared/constants";
import { IAmDisposable } from "../../../../../src/shared/interfaces";
import { disposeAll } from "../../../../../src/shared/utils";
import { ANALYSIS_FILTERS } from "../../../../../src/shared/vscode/constants";
import { getLanguageStatusItem } from "../../../../../src/shared/vscode/status_bar";
import { WorkspaceContext } from "../../../../../src/shared/workspace";
import { config } from "../config";

export class StatusBarVersionTracker implements IAmDisposable {
	private disposables: IAmDisposable[] = [];

	constructor(workspaceContext: WorkspaceContext) {
		const isFlutter = workspaceContext.hasAnyFlutterProjects;
		const dartIsFromFlutter = workspaceContext.sdks.dartSdkIsFromFlutter;

		const canChangeFlutterSdk = config.flutterSdkPaths && config.flutterSdkPaths.length > 0;
		const canChangeDartSdk = !isFlutter && config.sdkPaths && config.sdkPaths.length > 0;

		const flutterVersion = this.versionOrLatest(workspaceContext.sdks.flutterVersion);
		let dartVersion = this.versionOrLatest(workspaceContext.sdks.dartVersion);

		if (dartIsFromFlutter)
			dartVersion = `${dartVersion} (Flutter)`;

		if (dartVersion) {
			this.addStatusBarItem(
				"dart.sdkVersion",
				"Dart",
				dartVersion,
				canChangeDartSdk ? "dart.changeSdk" : undefined,
			);
		}
		if (isFlutter && flutterVersion) {
			this.addStatusBarItem(
				"dart.flutterSdkVersion",
				"Flutter",
				flutterVersion,
				canChangeFlutterSdk ? "dart.changeFlutterSdk" : undefined,
			);
		}
	}

	private versionOrLatest(version: string | undefined): string | undefined {
		return version === MAX_VERSION
			? "latest"
			: version === MISSING_VERSION_FILE_VERSION
				? "unknown"
				: version;
	}

	private addStatusBarItem(id: string, kind: string, versionNumber: string, command: string | undefined) {
		const statusBarItem = getLanguageStatusItem(id, ANALYSIS_FILTERS);
		// Use the same "<Kind>: v<version>" combined-text format as the Pub
		// Status row. Omit the "v" prefix for the latest/unknown sentinels.
		const versionPrefix = versionNumber === "latest" || versionNumber === "unknown" ? "" : "v";
		statusBarItem.text = `${kind}: ${versionPrefix}${versionNumber}`;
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
