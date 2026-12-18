import { strict as assert } from "assert";
import * as net from "net";
import * as vs from "vscode";
import * as ws from "ws";
import { ExtensionRestartReason } from "../../../shared/constants";
import * as f from "../../../shared/flutter/daemon_interfaces";
import { LogMessage } from "../../../shared/interfaces";
import { DtdErrorCode, EventKind, ServiceMethod, Stream } from "../../../shared/services/tooling_daemon_services";
import { PromiseCompleter } from "../../../shared/utils";
import { activateWithoutAnalysis, defer, delay, privateApi, sb, waitForResult } from "../../helpers";
import { ChildProcessSpawnStub } from "../../mocks/child_process_spawn_stub";
import { physicalAndroidMobile } from "../flutter_test_devices";

// Tests for the events that `EditorServices` sends to the Dart Tooling Daemon,
// including https://github.com/Dart-Code/Dart-Code/issues/6347.
describe("dart tooling daemon editor events", () => {
	beforeEach("activate", () => activateWithoutAnalysis());

	beforeEach("skip if not supported", function () {
		// This workspace is a Flutter project so deviceManager should always be
		// initialized on activation. If it isn't, these tests should fail rather
		// than silently skip.
		if (!privateApi.dartCapabilities.supportsToolingDaemon)
			this.skip();
	});

	it("sends device events to the daemon while connected", async () => {
		const daemon = privateApi.toolingDaemon!;
		const deviceManager = privateApi.deviceManager!;
		await daemon.connected;

		const sendEvent = sb.spy(daemon, "sendEvent");
		sb.stub(deviceManager, "getSupportedPlatformsForWorkspace").resolves(["android"]);

		const previousDeviceId = deviceManager.currentDevice?.id;
		defer("Restore selected device", async () => {
			await deviceManager.deviceRemoved(physicalAndroidMobile);
			await deviceManager.selectDeviceById(previousDeviceId);
		});

		void deviceManager.deviceAdded(physicalAndroidMobile);
		await waitForResult(
			() => sendEvent.getCalls().some((call) => {
				const event = call.args[1] as { kind?: EventKind } | undefined;
				return event?.kind === EventKind.deviceAdded;
			}),
			"deviceAdded event was not sent to the daemon",
		);

		const deviceAddedCall = sendEvent.getCalls().find((call) => {
			const event = call.args[1] as { kind?: EventKind } | undefined;
			return event?.kind === EventKind.deviceAdded;
		})!;
		const eventArgs = deviceAddedCall.args as [Stream, { device: { id: string } }];
		assert.equal(eventArgs[0], Stream.Editor);
		assert.equal(eventArgs[1].device.id, physicalAndroidMobile.id);
	});

	it("does not send in-flight or subsequent device events when the daemon is disposed", async () => {
		defer("Reload extension", () => vs.commands.executeCommand("_dart.reloadExtension", ExtensionRestartReason.Test));

		const daemon = privateApi.toolingDaemon!;
		const deviceManager = privateApi.deviceManager!;
		await daemon.connected;

		const onDeviceAdded = new vs.EventEmitter<f.Device>();
		const onDeviceChanged = new vs.EventEmitter<f.Device>();
		defer("Dispose emitters", () => {
			onDeviceAdded.dispose();
			onDeviceChanged.dispose();
		});
		sb.stub(deviceManager, "onDeviceAdded").value(onDeviceAdded.event);
		sb.stub(deviceManager, "onDeviceChanged").value(onDeviceChanged.event);
		sb.stub(daemon, "registerService").resolves();

		const editorServices = (daemon as unknown as { editorServices: { register(): Promise<void> } }).editorServices;
		await editorServices.register();

		const sendEvent = sb.spy(daemon, "sendEvent");
		const listenerGate = new PromiseCompleter<f.PlatformType[]>();
		const getSupportedPlatforms = sb.stub(deviceManager, "getSupportedPlatformsForWorkspace").returns(listenerGate.promise);

		// Fire both deviceAdded and deviceChanged while getSupportedPlatformsForWorkspace is pending.
		onDeviceAdded.fire(physicalAndroidMobile);
		onDeviceChanged.fire(physicalAndroidMobile);
		await waitForResult(() => getSupportedPlatforms.callCount >= 2, "device event listeners did not start");

		// Disposing the daemon must dispose its EditorServices, causing the in-flight
		// listeners to exit without calling sendEvent when they resume.
		daemon.dispose();
		listenerGate.resolve(["android"]);
		await delay(1);

		assert.equal(sendEvent.called, false);

		// Firing events after disposal should not invoke listeners on the disposed EditorServices.
		getSupportedPlatforms.resetHistory();
		onDeviceAdded.fire(physicalAndroidMobile);
		onDeviceChanged.fire(physicalAndroidMobile);
		await delay(1);

		assert.equal(getSupportedPlatforms.called, false);
		assert.equal(sendEvent.called, false);

		// Calling register() after EditorServices has been disposed should not register new listeners.
		await editorServices.register();
		onDeviceAdded.fire(physicalAndroidMobile);
		await delay(1);

		assert.equal(getSupportedPlatforms.called, false);
		assert.equal(sendEvent.called, false);
	});

	function stubDeviceEmitters(deviceManager: NonNullable<typeof privateApi.deviceManager>) {
		const onDeviceAdded = new vs.EventEmitter<f.Device>();
		const onDeviceRemoved = new vs.EventEmitter<string>();
		const onDeviceChanged = new vs.EventEmitter<f.Device>();
		const onCurrentDeviceChanged = new vs.EventEmitter<f.Device | undefined>();
		defer("Dispose device emitters", () => {
			onDeviceAdded.dispose();
			onDeviceRemoved.dispose();
			onDeviceChanged.dispose();
			onCurrentDeviceChanged.dispose();
		});
		sb.stub(deviceManager, "onDeviceAdded").value(onDeviceAdded.event);
		sb.stub(deviceManager, "onDeviceRemoved").value(onDeviceRemoved.event);
		sb.stub(deviceManager, "onDeviceChanged").value(onDeviceChanged.event);
		sb.stub(deviceManager, "onCurrentDeviceChanged").value(onCurrentDeviceChanged.event);

		return {
			fireAll: () => {
				onDeviceAdded.fire(physicalAndroidMobile);
				onDeviceRemoved.fire(physicalAndroidMobile.id);
				onDeviceChanged.fire(physicalAndroidMobile);
				onCurrentDeviceChanged.fire(physicalAndroidMobile);
			},
			onDeviceAdded,
			onDeviceChanged,
		};
	}

	async function startFakeDtdProcess(wsUri?: string) {
		assert.ok(privateApi.createToolingDaemonForTest);
		const spawn = ChildProcessSpawnStub.dartToolingDaemon({ manual: true });
		const testDaemon = privateApi.createToolingDaemonForTest({ withDeviceManager: true });
		defer("Dispose test daemon", () => testDaemon.dispose());

		await waitForResult(() => spawn.processes.length === 1, "DTD process did not spawn");
		if (wsUri)
			spawn.processes[0].stdout.emit("data", Buffer.from(`{"tooling_daemon_details":{"trusted_client_secret":"test-secret","uri":${JSON.stringify(wsUri)}}}\n`));
		return testDaemon;
	}

	function captureUnhandledRejections() {
		const unhandledRejections: unknown[] = [];
		const handler = (reason: unknown) => unhandledRejections.push(reason);
		process.on("unhandledRejection", handler);
		defer("Remove unhandledRejection listener", () => process.off("unhandledRejection", handler));
		return unhandledRejections;
	}

	it("skips registerServices and leaves no device listeners when WebSocket fails before opening", async () => {
		const deviceManager = privateApi.deviceManager;
		assert.ok(deviceManager);
		const emitters = stubDeviceEmitters(deviceManager);
		const getSupportedPlatforms = sb.stub(deviceManager, "getSupportedPlatformsForWorkspace").resolves(["android"]);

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

		const logMessages: string[] = [];
		const logListener = privateApi.logger.onLog((msg: LogMessage) => logMessages.push(msg.message));
		defer("Dispose log listener", () => logListener.dispose());
		const unhandledRejections = captureUnhandledRejections();

		const port = (server.address() as net.AddressInfo).port;
		const testDaemon = await startFakeDtdProcess(`ws://127.0.0.1:${port}/ws`);
		const registerServiceSpy = sb.spy(testDaemon.daemon, "registerService");
		const sendEventSpy = sb.spy(testDaemon.daemon, "sendEvent");

		assert.equal(await testDaemon.daemon.connected, undefined);
		await Promise.resolve();

		assert.equal(registerServiceSpy.called, false);
		assert.ok(!logMessages.some((m) => m.includes("Unable to call registerService")));

		emitters.fireAll();
		await delay(1);

		assert.equal(getSupportedPlatforms.called, false);
		assert.equal(sendEventSpy.called, false);
		assert.deepStrictEqual(unhandledRejections, []);
		assert.ok(!logMessages.some((m) => m.includes("Unable to send event")));
	});

	it("does not leak device listeners when EditorServices.register fails or WebSocket closes after opening", async () => {
		const deviceManager = privateApi.deviceManager;
		assert.ok(deviceManager);
		const emitters = stubDeviceEmitters(deviceManager);
		const unhandledRejections = captureUnhandledRejections();

		const server = new ws.WebSocketServer({ host: "127.0.0.1", port: 0 });
		await new Promise<void>((resolve) => server.once("listening", resolve));
		const activeSockets = new Set<ws.WebSocket>();
		server.on("connection", (socket) => {
			activeSockets.add(socket);
			socket.on("close", () => activeSockets.delete(socket));
			socket.on("message", (data) => {
				if (!Buffer.isBuffer(data))
					return;
				const msg = JSON.parse(data.toString("utf8")) as { id?: string };
				if (msg.id)
					socket.send(JSON.stringify({ id: msg.id, jsonrpc: "2.0", result: { type: "Success" } }));
			});
		});
		defer("Close WebSocket server", () => {
			for (const socket of activeSockets)
				socket.terminate();
			return new Promise<void>((resolve) => server.close(() => resolve()));
		});

		const logMessages: string[] = [];
		const logListener = privateApi.logger.onLog((msg: LogMessage) => logMessages.push(msg.message));
		defer("Dispose log listener", () => logListener.dispose());

		// Case 1: WebSocket opens and services register, then WebSocket closes while async device handlers are in flight.
		const port = (server.address() as net.AddressInfo).port;
		const connectedDaemon = await startFakeDtdProcess(`ws://127.0.0.1:${port}/ws`);
		const registerServiceSpy = sb.spy(connectedDaemon.daemon, "registerService");
		const connectedSendEventSpy = sb.spy(connectedDaemon.daemon, "sendEvent");

		assert.ok(await connectedDaemon.daemon.connected);
		await waitForResult(() => registerServiceSpy.callCount >= 9, "Editor services were not registered");
		await Promise.all(registerServiceSpy.returnValues);
		await Promise.resolve();

		const listenerGate = new PromiseCompleter<f.PlatformType[]>();
		const getSupportedPlatforms = sb.stub(deviceManager, "getSupportedPlatformsForWorkspace").returns(listenerGate.promise);
		emitters.onDeviceAdded.fire(physicalAndroidMobile);
		emitters.onDeviceChanged.fire(physicalAndroidMobile);
		await waitForResult(() => getSupportedPlatforms.callCount >= 2, "device event listeners did not start");

		for (const socket of activeSockets)
			socket.close();
		await waitForResult(() => logMessages.some((m) => m.includes("DTD WebSocket connection closed")), "WebSocket close was not handled");

		listenerGate.resolve(["android"]);
		await delay(1);
		assert.equal(connectedSendEventSpy.called, false);

		getSupportedPlatforms.resetHistory();
		emitters.fireAll();
		await delay(1);
		assert.equal(getSupportedPlatforms.called, false);
		assert.equal(connectedSendEventSpy.called, false);

		// Case 2: EditorServices.register() fails directly (registerService rejects while undisposed).
		const failingDaemon = await startFakeDtdProcess();
		sb.stub(failingDaemon.daemon, "registerService").rejects(new Error("Registration failed"));
		const failingSendEventSpy = sb.spy(failingDaemon.daemon, "sendEvent");

		await assert.rejects(failingDaemon.registerEditorServices(), /Registration failed/);
		emitters.fireAll();
		await delay(1);

		assert.equal(getSupportedPlatforms.called, false);
		assert.equal(failingSendEventSpy.called, false);
		assert.deepStrictEqual(unhandledRejections, []);
	});
});

describe("dart tooling daemon flutter editor services", () => {
	beforeEach("activate", () => activateWithoutAnalysis());

	beforeEach("skip if not supported", function () {
		if (!privateApi.dartCapabilities.supportsToolingDaemon)
			this.skip();
	});

	async function assertDtdInvalidParams(promise: Promise<unknown>, pattern = /Invalid/) {
		await assert.rejects(
			promise,
			(e: unknown) => {
				const error = e as { code?: number; message?: string } | undefined;
				return error?.code === DtdErrorCode.invalidParams && typeof error.message === "string" && pattern.test(error.message);
			},
		);
	}

	it("validates platformType in Editor.enablePlatformType", async () => {
		const daemon = privateApi.toolingDaemon;
		const deviceManager = privateApi.deviceManager;
		assert.ok(daemon);
		assert.ok(deviceManager);
		await daemon.connected;
		await waitForResult(
			() => daemon.registeredServiceMethods.has(ServiceMethod.editorEnablePlatformType),
			"Editor.enablePlatformType was not registered",
		);

		const enablePlatformStub = sb.stub(deviceManager, "enablePlatformType").resolves(true);
		const executeCommandStub = sb.stub(vs.commands, "executeCommand").callThrough();
		const flutterCreateStub = executeCommandStub.withArgs("_flutter.create").resolves();

		for (const validPlatformType of ["macos", "fuchsia", "custom-embedder_1"]) {
			assert.deepStrictEqual(
				await daemon.callMethod(ServiceMethod.editorEnablePlatformType, { platformType: validPlatformType }),
				{ type: "Success" },
			);
			assert.equal(enablePlatformStub.calledWithExactly(validPlatformType, undefined), true);
		}

		enablePlatformStub.resetHistory();
		flutterCreateStub.resetHistory();

		const invalidParamsList: unknown[] = [undefined, ["macos"], {}, { platformType: null }, { platformType: "" }, { platformType: "--enable-linux" }, { platformType: 123 }];

		for (const invalidParams of invalidParamsList)
			await assertDtdInvalidParams(daemon.callMethod(ServiceMethod.editorEnablePlatformType, invalidParams));

		assert.equal(enablePlatformStub.called, false);
		assert.equal(flutterCreateStub.called, false);
	});

	it("handles valid and invalid parameters in Editor.selectDevice", async () => {
		const daemon = privateApi.toolingDaemon;
		const deviceManager = privateApi.deviceManager;
		assert.ok(daemon);
		assert.ok(deviceManager);
		await daemon.connected;
		await waitForResult(
			() => daemon.registeredServiceMethods.has(ServiceMethod.editorSelectDevice),
			"Editor.selectDevice was not registered",
		);

		const selectDeviceStub = sb.stub(deviceManager, "selectDeviceById").resolves(true);

		assert.deepStrictEqual(await daemon.callMethod(ServiceMethod.editorSelectDevice, { deviceId: "chrome" }), { type: "Success" });
		assert.equal(selectDeviceStub.calledOnceWithExactly("chrome"), true);

		for (const emptyDeviceParams of [undefined, {}, { deviceId: undefined }, { deviceId: null }]) {
			selectDeviceStub.resetHistory();
			assert.deepStrictEqual(await daemon.callMethod(ServiceMethod.editorSelectDevice, emptyDeviceParams), { type: "Success" });
			assert.equal(selectDeviceStub.calledOnceWithExactly(undefined), true);
		}

		selectDeviceStub.resetHistory();
		for (const invalidParams of [["chrome"], { deviceId: 123 }, { deviceId: {} }])
			await assertDtdInvalidParams(daemon.callMethod(ServiceMethod.editorSelectDevice, invalidParams));

		assert.equal(selectDeviceStub.called, false);
	});
});
