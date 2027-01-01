import { strict as assert } from "assert";
import * as net from "net";
import * as ws from "ws";
import { DartToolingDaemon } from "../shared/services/tooling_daemon";
import { EventKind, Stream } from "../shared/services/tooling_daemon_services";
import { defer, privateApi, waitForResult } from "./helpers";
import { ChildProcessSpawnStub } from "./mocks/child_process_spawn_stub";

export interface MockDtdRequest {
	id?: string;
	method?: string;
	params?: Record<string, unknown>;
}

/**
 * Sends a JSON-RPC `Success` response for the given DTD request ID.
 */
export function sendDtdSuccess(socket: ws.WebSocket, id: string | undefined): void {
	if (id)
		socket.send(JSON.stringify({ id, jsonrpc: "2.0", result: { type: "Success" } }));
}

/**
 * Subscribes to the DTD `Editor` stream and returns a collector that records
 * notifications for each requested event kind, automatically disposing all
 * listeners and cancelling the stream on teardown.
 */
export async function listenToEditorStream(daemon: DartToolingDaemon) {
	await daemon.streamListen(Stream.Editor);
	defer("Cancel Editor stream", () => daemon.streamCancel(Stream.Editor));
	return {
		collect<T>(kind: EventKind): T[] {
			const events: T[] = [];
			const listener = daemon.onNotification<T>(Stream.Editor, EventKind[kind], (event) => events.push(event));
			defer(`Dispose ${EventKind[kind]} listener`, () => listener.dispose());
			return events;
		},
	};
}

/**
 * Returns the `EventKind` values recorded by a `sendEvent` spy, excluding
 * `activeLocationChanged` events from the daemon constructor's debounce timer.
 */
export function getNonLocationEventKinds(sendEventSpy: { getCalls(): ReadonlyArray<{ args: readonly unknown[] }> }): EventKind[] {
	return sendEventSpy.getCalls()
		.map((call) => (call.args[1] as { kind?: EventKind } | undefined)?.kind)
		.filter((kind): kind is EventKind => kind !== undefined && kind !== EventKind.activeLocationChanged);
}

/**
 * Starts an isolated `VsCodeDartToolingDaemon` backed by a manual fake DTD process
 * that emits `tooling_daemon_details` pointing at `wsUri`, disposing it on teardown.
 */
export async function startFakeDtdProcess(wsUri: string, options?: { withDeviceManager?: boolean }) {
	assert.ok(privateApi.createToolingDaemonForTest);
	const spawn = ChildProcessSpawnStub.dartToolingDaemon({ manual: true });
	const testDaemon = privateApi.createToolingDaemonForTest(options);
	defer("Dispose test daemon", () => testDaemon.dispose());

	await waitForResult(() => spawn.processes.length === 1, "DTD process did not spawn");
	spawn.processes[0].stdout.emit("data", Buffer.from(`{"tooling_daemon_details":{"trusted_client_secret":"test-secret","uri":${JSON.stringify(wsUri)}}}\n`));
	return testDaemon;
}

function getServerPort(server: { address(): string | net.AddressInfo | null }): number {
	const address = server.address();
	assert.ok(address && typeof address === "object", "Expected server to be bound to a TCP port");
	return address.port;
}

/**
 * Starts a local TCP server that immediately destroys incoming connections so a
 * WebSocket handshake fails before opening while the fake DTD process stays alive.
 */
export async function startClosingTcpServer(): Promise<{ port: number; wsUri: string }> {
	const serverConnections = new Set<net.Socket>();
	const server = net.createServer((conn) => {
		serverConnections.add(conn);
		conn.on("close", () => serverConnections.delete(conn));
		conn.destroy();
	}).listen(0, "127.0.0.1");
	await new Promise<void>((resolve) => server.once("listening", resolve));
	defer("Close TCP server", () => {
		for (const conn of serverConnections)
			conn.destroy();
		return new Promise<void>((resolve) => server.close(() => resolve()));
	});

	const port = getServerPort(server);
	return { port, wsUri: `ws://127.0.0.1:${port}/ws` };
}

/**
 * Starts a mock DTD WebSocket server on loopback, replying with `{ type: "Success" }`
 * unless a custom `onMessage` handler is provided.
 */
export async function startMockDtdWebSocketServer(
	onMessage?: (socket: ws.WebSocket, msg: MockDtdRequest) => void,
): Promise<{ activeSockets: Set<ws.WebSocket>; closeAllSockets: () => void; port: number; wsUri: string }> {
	const server = new ws.WebSocketServer({ host: "127.0.0.1", port: 0 });
	await new Promise<void>((resolve) => server.once("listening", resolve));
	const activeSockets = new Set<ws.WebSocket>();
	server.on("connection", (socket) => {
		activeSockets.add(socket);
		socket.on("close", () => activeSockets.delete(socket));
		socket.on("message", (data) => {
			if (!Buffer.isBuffer(data))
				return;
			const msg = JSON.parse(data.toString("utf8")) as MockDtdRequest;
			if (onMessage)
				onMessage(socket, msg);
			else
				sendDtdSuccess(socket, msg.id);
		});
	});
	defer("Close WebSocket server", () => {
		for (const socket of activeSockets)
			socket.terminate();
		return new Promise<void>((resolve) => server.close(() => resolve()));
	});

	const port = getServerPort(server);
	return {
		activeSockets,
		closeAllSockets: () => {
			for (const socket of activeSockets)
				socket.close();
		},
		port,
		wsUri: `ws://127.0.0.1:${port}/ws`,
	};
}
