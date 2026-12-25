import * as path from "path";
import * as vs from "vscode";
import { DartCapabilities } from "../../../../../src/shared/capabilities/dart";
import { DartToolingDaemon } from "../../../../../src/shared/services/tooling_daemon";
import { VmServiceInfo } from "../../../../../src/shared/services/tooling_daemon_services";
import { notUndefined } from "../../../../../src/shared/utils";
import { fsPath, homeRelativePath, isWithinPathOrEqual } from "../../../../../src/shared/utils/fs";
import { DartDebugSessionInformation } from "../../../../../src/shared/vscode/interfaces";
import { getDartWorkspaceFolders } from "../../../../../src/shared/vscode/utils";

export interface VmServiceQuickPickItem extends vs.QuickPickItem {
	alreadyAttached?: boolean;
	sessionName?: string;
	vmServiceUri?: string;
}

export interface PromptForVmServiceOptions {
	activeSessions: readonly DartDebugSessionInformation[];
	dartCapabilities: DartCapabilities;
	defaultValue?: string;
	toolingDaemon: Pick<DartToolingDaemon, "getVmServices"> | undefined;
}

/**
 * Prompts the user to select a running VM Service discovered via DTD or enter
 * a VM Service URI / port number manually.
 *
 * Falls back to a plain input box when DTD cross-instance discovery is not
 * available.
 */
export async function promptForVmService(options: PromptForVmServiceOptions): Promise<string | undefined> {
	const { activeSessions, dartCapabilities, defaultValue, toolingDaemon } = options;
	if (!toolingDaemon || !dartCapabilities.supportsDtdIncludeOtherDtds)
		return showVmServiceInputBox(defaultValue);

	return showVmServiceQuickPick(toolingDaemon, activeSessions, defaultValue);
}

/**
 * Validates and normalizes a user-supplied VM Service URI or bare port number.
 *
 * Returns `undefined` when the input is empty or not a valid port or HTTP/WS URI.
 */
function normalizeVmServiceUriOrPort(rawInput: string | undefined): string | undefined {
	const input = rawInput?.trim();
	if (!input)
		return undefined;

	if (/^[0-9]+$/.test(input)) {
		const port = Number(input);
		if (port >= 1 && port <= 65535)
			return `http://127.0.0.1:${port}`;
		return undefined;
	}

	if (/^(https?|wss?):\/\/[^/\s]\S*$/i.test(input)) {
		try {
			const parsed = new URL(input);
			if (parsed.hostname)
				return input;
		} catch {
			return undefined;
		}
	}

	return undefined;
}

/**
 * Converts a WebSocket VM Service URI (`ws://` / `wss://`) to its HTTP base
 * form (`http://` / `https://`) with any terminal `/ws` segment stripped while
 * preserving any auth-code path segment.
 *
 * Non-WebSocket or unparseable URIs are returned unchanged (trimmed).
 */
export function convertVmServiceWsUriToHttp(uri: string): string {
	const trimmed = uri.trim();
	try {
		const parsed = new URL(trimmed);
		if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:")
			return trimmed;
		parsed.protocol = parsed.protocol === "wss:" ? "https:" : "http:";
		if (parsed.pathname.endsWith("/ws/"))
			parsed.pathname = parsed.pathname.slice(0, -3);
		else if (parsed.pathname.endsWith("/ws"))
			parsed.pathname = `${parsed.pathname.slice(0, -3)}/`;
		return parsed.toString();
	} catch {
		return trimmed;
	}
}

/**
 * Normalizes a VM Service URI for equality comparisons across `http`/`ws` schemes
 * and trailing `/ws` or `/` segments.
 */
function normalizeVmServiceUriForComparison(uri: string): string {
	return convertVmServiceWsUriToHttp(uri).replace(/\/+$/, "");
}

function nonEmpty(value: string | undefined): string | undefined {
	const trimmed = value?.trim();
	if (trimmed)
		return trimmed;
	return undefined;
}

function stripTrailingSep(dirPath: string): string {
	const { root } = path.parse(dirPath);
	let result = dirPath;
	while (result.length > root.length && result.endsWith(path.sep))
		result = result.slice(0, -1);
	return result;
}

/**
 * Parses a `file://` URI string into a normalized local filesystem path with any
 * non-root trailing separator removed.
 */
function fileUriStringToPath(uriString: string | undefined): string | undefined {
	const trimmed = nonEmpty(uriString);
	if (!trimmed)
		return undefined;
	try {
		const uri = vs.Uri.parse(trimmed, true);
		if (uri.scheme !== "file")
			return undefined;
		return stripTrailingSep(path.normalize(fsPath(uri)));
	} catch {
		return undefined;
	}
}

/**
 * Prompts for a VM Service URI or port number using VS Code's standard input box.
 */
async function showVmServiceInputBox(defaultValue: string | undefined): Promise<string | undefined> {
	const vmServiceUriOrPort = await vs.window.showInputBox({
		ignoreFocusOut: true, // Don't close the window if the user tabs away to get the URI.
		placeHolder: "Paste a VM Service URI or a port number",
		prompt: "VM Service URI or port number",
		validateInput: (input) => {
			if (!input)
				return;

			if (normalizeVmServiceUriOrPort(input))
				return;

			return "Please enter a valid VM Service URI or a port number";
		},
		value: defaultValue,
	});

	return normalizeVmServiceUriOrPort(vmServiceUriOrPort);
}

interface WorkspaceFolderInfo {
	folder: vs.WorkspaceFolder;
	path: string;
}

/**
 * Matches a VM Service against the current workspace folders, preferring
 * `workingDirectory` over `workspaceRoots`.
 *
 * Uses strict path containment so parent workspaces, sibling subprojects, or
 * `$HOME` do not false-match.
 */
function matchWorkspaceFolder(
	folderInfos: readonly WorkspaceFolderInfo[],
	workingDirPath: string | undefined,
	workspaceRootPaths: readonly string[],
): (WorkspaceFolderInfo & { targetPath: string }) | undefined {
	if (workingDirPath) {
		const workingDirMatch = folderInfos.find((wf) => isWithinPathOrEqual(workingDirPath, wf.path));
		if (workingDirMatch)
			return { ...workingDirMatch, targetPath: workingDirPath };
	}

	for (const wf of folderInfos) {
		const matchingRoot = workspaceRootPaths.find((rootPath) => isWithinPathOrEqual(rootPath, wf.path));
		if (matchingRoot)
			return { ...wf, targetPath: matchingRoot };
	}

	return undefined;
}

/**
 * Builds a QuickPick item for a non-attached DTD `VmServiceInfo` entry and
 * indicates whether it belongs to the current workspace.
 */
function createDiscoveredVmServiceItem(
	info: VmServiceInfo,
	folderInfos: readonly WorkspaceFolderInfo[],
): { inCurrentWorkspace: boolean; item: VmServiceQuickPickItem } {
	const workingDirPath = fileUriStringToPath(info.workingDirectory);
	const workspaceRootPaths = (info.workspaceRoots ?? [])
		.map(fileUriStringToPath)
		.filter(notUndefined);

	const matched = matchWorkspaceFolder(folderInfos, workingDirPath, workspaceRootPaths);
	let locationLabel: string | undefined;
	if (matched) {
		const rel = path.relative(matched.path, matched.targetPath);
		if (!rel)
			locationLabel = matched.folder.name;
		else
			locationLabel = folderInfos.length > 1 ? path.join(matched.folder.name, rel) : rel;
	} else {
		locationLabel = homeRelativePath(workspaceRootPaths[0] ?? workingDirPath);
	}

	const description = [nonEmpty(locationLabel), nonEmpty(info.ideName)].filter(notUndefined).join(" · ") || undefined;
	const fallbackNamePath = workingDirPath ?? workspaceRootPaths[0];
	const fallbackName = fallbackNamePath ? nonEmpty(path.basename(fallbackNamePath)) : undefined;
	const label = nonEmpty(info.name) ?? fallbackName ?? info.uri;

	return {
		inCurrentWorkspace: !!matched,
		item: {
			description,
			detail: label === info.uri ? undefined : info.uri,
			label,
			vmServiceUri: info.uri,
		},
	};
}

/**
 * Converts DTD `VmServiceInfo` entries into grouped QuickPick items for the
 * current workspace, other workspaces, and already-attached sessions.
 */
function buildDiscoveredVmServiceItems(
	vmServices: readonly VmServiceInfo[],
	activeSessions: readonly DartDebugSessionInformation[],
): VmServiceQuickPickItem[] {
	const attachedByUri = new Map<string, DartDebugSessionInformation>();
	for (const session of activeSessions) {
		if (session.vmServiceUri)
			attachedByUri.set(normalizeVmServiceUriForComparison(session.vmServiceUri), session);
	}

	const folderInfos: WorkspaceFolderInfo[] = getDartWorkspaceFolders().map((folder) => ({
		folder,
		path: stripTrailingSep(path.normalize(fsPath(folder.uri))),
	}));

	const currentWorkspaceItems: VmServiceQuickPickItem[] = [];
	const otherWorkspaceItems: VmServiceQuickPickItem[] = [];
	const alreadyAttachedItems: VmServiceQuickPickItem[] = [];
	const seenUris = new Set<string>();

	for (const info of vmServices) {
		const normalizedUri = normalizeVmServiceUriForComparison(info.uri);
		if (seenUris.has(normalizedUri))
			continue;
		seenUris.add(normalizedUri);

		const attachedSession = attachedByUri.get(normalizedUri);
		if (attachedSession) {
			const sessionName = nonEmpty(info.name) ?? nonEmpty(attachedSession.session.name) ?? info.uri;
			alreadyAttachedItems.push({
				alreadyAttached: true,
				description: "Already attached in this window",
				detail: sessionName === info.uri ? undefined : info.uri,
				label: `$(check) ${sessionName}`,
				sessionName,
				vmServiceUri: info.uri,
			});
			continue;
		}

		const { inCurrentWorkspace, item } = createDiscoveredVmServiceItem(info, folderInfos);
		(inCurrentWorkspace ? currentWorkspaceItems : otherWorkspaceItems).push(item);
	}

	const sections: Array<[string, VmServiceQuickPickItem[]]> = [
		["Current Workspace", currentWorkspaceItems],
		["Other Workspaces", otherWorkspaceItems],
		["Already Attached", alreadyAttachedItems],
	];
	return sections.flatMap(([label, sectionItems]) =>
		sectionItems.length ? [{ kind: vs.QuickPickItemKind.Separator, label }, ...sectionItems] : [],
	);
}

/**
 * Displays a hybrid QuickPick that discovers running VM Services across DTD
 * instances while still letting the user type/paste a custom URI or port.
 */
async function showVmServiceQuickPick(
	toolingDaemon: Pick<DartToolingDaemon, "getVmServices">,
	activeSessions: readonly DartDebugSessionInformation[],
	defaultValue: string | undefined,
): Promise<string | undefined> {
	const quickPick = vs.window.createQuickPick<VmServiceQuickPickItem>();
	const refreshButton: vs.QuickInputButton = {
		iconPath: new vs.ThemeIcon("refresh"),
		tooltip: "Refresh running processes",
	};

	quickPick.title = "Select VM Service";
	quickPick.placeholder = "Select a running process, or paste a VM Service URI or port number";
	quickPick.ignoreFocusOut = true;
	quickPick.matchOnDescription = true;
	quickPick.matchOnDetail = true;
	quickPick.buttons = [refreshButton];
	if (defaultValue)
		quickPick.value = defaultValue;

	let discoveredItems: VmServiceQuickPickItem[] = [];
	let fetchGeneration = 0;
	let isDisposed = false;
	let lastCustomUri: string | undefined;
	let hasInitializedItems = false;

	const updateItems = (force = false) => {
		if (isDisposed)
			return;
		const normalized = normalizeVmServiceUriOrPort(quickPick.value);
		// Skip reassigning items during normal text filtering so VS Code avoids
		// unnecessary IPC list rebuilds when the custom item state is unchanged.
		if (!force && hasInitializedItems && normalized === lastCustomUri)
			return;
		hasInitializedItems = true;
		lastCustomUri = normalized;

		if (normalized) {
			const customItem: VmServiceQuickPickItem = {
				alwaysShow: true,
				detail: normalized,
				label: "$(plug) Connect to VM Service",
				vmServiceUri: normalized,
			};
			// Keep the URI in `detail` with a fixed label (containing no digits,
			// colons, or slashes) so VS Code's QuickPick comparator never ranks this
			// fallback above discovered items whose URIs also match in `detail`.
			// Append after an empty separator so the fallback does not inherit the
			// previous section header.
			quickPick.items = discoveredItems.length
				? [...discoveredItems, { kind: vs.QuickPickItemKind.Separator, label: "" }, customItem]
				: [customItem];
		} else {
			quickPick.items = discoveredItems;
		}
	};

	const loadVmServices = async () => {
		const generation = ++fetchGeneration;
		quickPick.busy = true;
		try {
			const vmServices = await toolingDaemon.getVmServices(true);
			if (isDisposed || generation !== fetchGeneration)
				return;

			discoveredItems = buildDiscoveredVmServiceItems(vmServices ?? [], activeSessions);
			updateItems(true);
		} catch {
			// `getVmServices` already logs errors; keep the picker usable for manual input.
		} finally {
			if (!isDisposed && generation === fetchGeneration)
				quickPick.busy = false;
		}
	};

	let isSettled = false;
	const disposables: vs.Disposable[] = [];

	try {
		return await new Promise<string | undefined>((resolve) => {
			const settle = (result: string | undefined) => {
				if (isSettled)
					return;
				isSettled = true;
				resolve(result);
			};

			disposables.push(
				quickPick.onDidChangeValue(() => updateItems()),
				quickPick.onDidTriggerButton((button) => {
					if (button === refreshButton)
						void loadVmServices();
				}),
				quickPick.onDidAccept(() => {
					const selected = quickPick.selectedItems[0] ?? quickPick.activeItems[0];
					if (selected?.alreadyAttached) {
						// Clear selection so subsequent Enter on non-matching text
						// falls through to manual input instead of repeating this notice.
						quickPick.selectedItems = [];
						void vs.window.showInformationMessage(`Already attached to "${selected.sessionName ?? selected.label}".`);
						return;
					}
					if (selected?.vmServiceUri) {
						settle(selected.vmServiceUri);
						quickPick.hide();
						return;
					}
					const normalized = normalizeVmServiceUriOrPort(quickPick.value);
					if (normalized) {
						settle(normalized);
						quickPick.hide();
						return;
					}
					if (quickPick.value.trim())
						void vs.window.showWarningMessage("Please enter a valid VM Service URI or a port number");
				}),
				quickPick.onDidHide(() => settle(undefined)),
			);

			updateItems();
			void loadVmServices();
			quickPick.show();
		});
	} finally {
		isDisposed = true;
		for (const d of disposables)
			d.dispose();
		quickPick.dispose();
	}
}
