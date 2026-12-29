import { strict as assert } from "assert";
import * as http from "http";
import { AddressInfo } from "net";
import * as ws from "ws";
import { withTimeout } from "../../../shared/utils";
import { attachPing } from "../../../shared/utils/ws";
import { defer, sb } from "../../helpers";

describe("attachPing", () => {
	let server: http.Server;
	let wss: ws.Server;

	beforeEach(() => {
		server = http.createServer();
		wss = new ws.Server({ server });
		server.listen();
	});

	afterEach(() => {
		wss.close();
		server.close();
	});

	function createSocketAndPingPromise(): [ws.WebSocket, Promise<boolean>] {
		const pingPromise = new Promise<boolean>((resolve) => wss.once("connection", (c) => c.once("ping", () => resolve(true))));
		const socket = new ws.WebSocket(`ws://localhost:${(server.address() as AddressInfo).port}`);
		defer("Close WebSocket", () => {
			if (socket.readyState !== ws.WebSocket.CLOSED)
				socket.terminate();
		});
		return [socket, pingPromise];
	}

	it("sends pings", async () => {
		const [socket, serverReceivedPingPromise] = createSocketAndPingPromise();
		attachPing(socket, 10); // 10ms interval to avoid test taking long.
		assert.equal(await withTimeout(serverReceivedPingPromise, "WebSocket ping was not received", 2), true);
	});

	it("sends pings on an already-open socket and cleans up on close", async () => {
		const [socket, serverReceivedPingPromise] = createSocketAndPingPromise();
		await withTimeout(new Promise<void>((resolve) => socket.once("open", () => resolve())), "WebSocket did not open", 2);
		assert.equal(socket.readyState, ws.WebSocket.OPEN);
		const closeListenersBefore = socket.listenerCount("close");
		const errorListenersBefore = socket.listenerCount("error");
		const setIntervalSpy = sb.spy(global, "setInterval");
		const clearIntervalSpy = sb.spy(global, "clearInterval");
		attachPing(socket, 10); // 10ms interval to avoid test taking long.
		assert.equal(setIntervalSpy.callCount, 1);
		const timer = setIntervalSpy.firstCall.returnValue as NodeJS.Timeout;
		assert.equal(socket.listenerCount("close"), closeListenersBefore + 1);
		assert.equal(socket.listenerCount("error"), errorListenersBefore + 1);
		assert.equal(await withTimeout(serverReceivedPingPromise, "WebSocket ping was not received", 2), true);
		const closedPromise = withTimeout(new Promise<void>((resolve) => socket.once("close", () => resolve())), "WebSocket did not close", 2);
		socket.close();
		await closedPromise;
		assert.equal(clearIntervalSpy.calledWithExactly(timer), true);
		assert.equal(socket.listenerCount("close"), closeListenersBefore);
		assert.equal(socket.listenerCount("error"), errorListenersBefore);
	});
});
