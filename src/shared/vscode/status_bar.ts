import * as vs from "vscode";
import { MAX_VERSION, MISSING_VERSION_FILE_VERSION } from "../constants";

const statusBars: Record<string, vs.LanguageStatusItem> = {};

export function getLanguageStatusItem(id: string, selector: vs.DocumentSelector): Omit<vs.LanguageStatusItem, "dispose"> {
	return statusBars[id] ?? (statusBars[id] = vs.languages.createLanguageStatusItem(id, selector));
}

/**
 * Formats an SDK version for a Language Status row using the combined
 * `"<kind>: <version>"` text format (with no `detail`), for example
 * `Dart: v3.15.0` or `Flutter: latest`.
 */
export function formatSdkVersionStatusText(kind: string, version: string | undefined, { isFromFlutter = false }: { isFromFlutter?: boolean } = {}): string | undefined {
	if (version === undefined)
		return undefined;

	let formattedVersion: string;
	if (version === MAX_VERSION)
		formattedVersion = "latest";
	else if (version === MISSING_VERSION_FILE_VERSION)
		formattedVersion = "unknown";
	else
		formattedVersion = `v${version}`;

	if (isFromFlutter)
		formattedVersion += " (Flutter)";

	return `${kind}: ${formattedVersion}`;
}
