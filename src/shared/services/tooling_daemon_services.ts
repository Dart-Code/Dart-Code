/** JSON-RPC and DTD error codes returned by editor services. */
export enum DtdErrorCode {
	invalidParams = -32602,
	unsupportedUriScheme = 144,
}

export interface DtdResult { type: string }
export class DtdError extends Error {
	constructor(
		public readonly code: number,
		message: string,
		public readonly data?: unknown,
	) {
		super(message);
	}
}
interface DtdErrorData {
	code: number,
	message: string,
	data?: unknown,
}
type DtdSuccess = DtdResult & { type: "Success" };
export interface DtdMessage { jsonrpc: "2.0", id?: string, method?: string, result?: DtdResult, error?: DtdErrorData, params?: unknown }
export type DtdResponse = Omit<DtdMessage, "result" | "error"> & ({ result: DtdResult } | { error: DtdErrorData });

export interface DtdRequest {
	jsonrpc: "2.0",
	id: string;
	method: string;
	params?: object;
}

export interface DtdNotification {
	jsonrpc: "2.0",
	id: string;
	method: "streamNotify";
	params: {
		streamId: string,
		eventKind: string,
		eventData: ServiceRegisteredEventData | ServiceUnregisteredEventData | Record<string, unknown>,
	};
}

export interface ServiceRegisteredEventData {
	service: string | undefined,
	method: string,
	capabilities?: unknown,
}

export interface ServiceUnregisteredEventData {
	service: string,
	method: string,
}

export enum Service {
	Editor = "Editor",
}

export enum Stream {
	Editor = "Editor",
}

export enum ServiceMethod {
	registerService = "registerService",
	registerVmService = "ConnectedApp.registerVmService",
	unregisterVmService = "ConnectedApp.unregisterVmService",
	getVmServices = "ConnectedApp.getVmServices",
	setIDEWorkspaceRoots = "FileSystem.setIDEWorkspaceRoots",
	getIDEWorkspaceRoots = "FileSystem.getIDEWorkspaceRoots",
	readFileAsString = "FileSystem.readFileAsString",
	streamListen = "streamListen",
	streamCancel = "streamCancel",
	editorGetDevices = `${Service.Editor}.getDevices`,
	editorGetActiveLocation = `${Service.Editor}.getActiveLocation`,
	editorNavigateToCode = `${Service.Editor}.navigateToCode`,
	editorGetDebugSessions = `${Service.Editor}.getDebugSessions`,
	editorSelectDevice = `${Service.Editor}.selectDevice`,
	editorEnablePlatformType = `${Service.Editor}.enablePlatformType`,
	editorHotReload = `${Service.Editor}.hotReload`,
	editorHotRestart = `${Service.Editor}.hotRestart`,
	editorOpenDevToolsPage = `${Service.Editor}.openDevToolsPage`,
}

export interface RegisterServiceParams {
	service: string;
	method: string;
	capabilities?: object;
}
export type RegisterServiceResult = DtdSuccess;

export interface SetIDEWorkspaceRootsParams {
	secret: string;
	roots: string[];
}
export type SetIDEWorkspaceRootsResult = DtdSuccess;

export type GetIDEWorkspaceRootsParams = void;
export interface GetIDEWorkspaceRootsResult {
	type: "IDEWorkspaceRoots",
	ideWorkspaceRoots: string[];
}

export interface ReadFileAsStringParams {
	uri: string;
}
export interface ReadFileAsStringResult {
	type: "FileContent",
	content: string;
}


export interface GetDevicesResult {
	type: "GetDevicesResult";
	devices: EditorDevice[];
	selectedDeviceId?: string;
}

export interface GetDebugSessionsResult {
	type: "GetDebugSessionsResult";
	debugSessions: EditorDebugSession[];
}

export interface SelectDeviceParams {
	deviceId?: string;
}

export interface EnablePlatformTypeParams {
	platformType: string;
}

export interface HotReloadParams {
	debugSessionId: string;
}

export interface HotRestartParams {
	debugSessionId: string;
}

export interface NavigateToCodeParams {
	uri: string;
	line?: number; // 1-based.
	column?: number; // 1-based.
}

export interface OpenDevToolsPageParams {
	debugSessionId?: string;
	page?: string;
	forceExternal?: boolean;
	requiresDebugSession?: boolean;
	prefersDebugSession?: boolean;
}

export interface SuccessResult {
	type: "Success";
}

export interface EditorDevice {
	id: string;
	name: string;
	category?: string;
	emulator: boolean;
	emulatorId?: string;
	ephemeral: boolean;
	platform: string;
	platformType?: string;
	supported: boolean;
	rawDeviceName?: string;
}

export interface EditorDebugSession {
	id: string;
	name: string;
	vmServiceUri?: string;
	flutterMode?: string;
	flutterDeviceId?: string;
	debuggerType?: string;
	projectRootPath?: string;
}

export enum EventKind {
	activeLocationChanged,
	deviceAdded,
	deviceRemoved,
	deviceChanged,
	deviceSelected,
	debugSessionStarted,
	debugSessionChanged,
	debugSessionStopped,
}

export interface Event {
	kind: EventKind;
	[key: string]: unknown;
}

export interface DeviceAddedEvent extends Event {
	kind: EventKind.deviceAdded;
	device: EditorDevice;
}

export interface DeviceChangedEvent extends Event {
	kind: EventKind.deviceChanged;
	device: EditorDevice;
}

export interface DeviceRemovedEvent extends Event {
	kind: EventKind.deviceRemoved;
	deviceId: string;
}

export interface DeviceSelectedEvent extends Event {
	kind: EventKind.deviceSelected;
	deviceId?: string;
}

export interface DebugSessionStartedEvent extends Event {
	kind: EventKind.debugSessionStarted;
	debugSession: EditorDebugSession;
}

export interface DebugSessionChangedEvent extends Event {
	kind: EventKind.debugSessionChanged;
	debugSession: EditorDebugSession;
}

export interface DebugSessionStoppedEvent extends Event {
	kind: EventKind.debugSessionStopped;
	debugSessionId: string;
}

export interface ActiveLocation {
	textDocument: VersionedTextDocumentIdentifier | undefined;
	selections: EditorSelection[];
}

export interface ActiveLocationChangedEvent extends Event, ActiveLocation {
	kind: EventKind.activeLocationChanged;
}

interface VersionedTextDocumentIdentifier {
	uri: string;
	version: number;
}

interface EditorSelection {
	anchor: EditorPosition;
	active: EditorPosition;
}

interface EditorPosition {
	/// The zero-based line number of this position.
	line: number;

	/// The zero-based character number of this position.
	character: number;
}

export interface RegisterVmServiceParams {
	secret: string;
	uri: string;
	exposedUri: string | undefined;
	name: string | undefined;
}
export type RegisterVmServiceResult = DtdSuccess;

export interface UnregisterVmServiceParams {
	secret: string;
	uri: string;
}
export type UnregisterVmServiceResult = DtdSuccess;

export interface GetVmServicesParams {
	includeOtherDtds?: boolean;
	secret?: string;
}

export interface VmServiceInfo {
	uri: string;
	exposedUri?: string;
	name?: string;
	workingDirectory?: string;
	workspaceRoots?: string[];
	ideName?: string;
}

export type GetVmServicesResult = DtdResult & { vmServices: VmServiceInfo[]; };
