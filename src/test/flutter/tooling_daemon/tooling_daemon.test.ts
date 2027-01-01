import { strict as assert } from "assert";
import * as sinon from "sinon";
import * as vs from "vscode";
import { ExtensionRestartReason } from "../../../shared/constants";
import * as f from "../../../shared/flutter/daemon_interfaces";
import { DeviceChangedEvent, DeviceRemovedEvent, DeviceSelectedEvent, DtdErrorCode, EventKind, GetDevicesResult, ServiceMethod, Stream } from "../../../shared/services/tooling_daemon_services";
import { PromiseCompleter } from "../../../shared/utils";
import { activateWithoutAnalysis, captureLogMessages, captureUnhandledRejections, defer, delay, privateApi, sb, waitForResult } from "../../helpers";
import { getNonLocationEventKinds, listenToEditorStream, sendDtdSuccess, startClosingTcpServer, startFakeDtdProcess, startMockDtdWebSocketServer } from "../../tooling_daemon_helpers";
import { emulatediOSMobile, physicalAndroidMobile } from "../flutter_test_devices";

async function addTestDevices(
	deviceManager: NonNullable<typeof privateApi.deviceManager>,
	devices: f.Device[],
	supportedPlatforms: f.PlatformType[],
) {
	const getSupportedPlatforms = sb.stub(deviceManager, "getSupportedPlatformsForWorkspace").resolves(supportedPlatforms);
	const previousDeviceId = deviceManager.currentDevice?.id;
	const originalLastFlutterDeviceId = privateApi.context.workspaceState.lastFlutterDeviceId;
	defer("Restore devices and selection", async () => {
		for (const device of devices) {
			if (deviceManager.getDevice(device.id))
				await deviceManager.deviceRemoved(device);
		}
		await deviceManager.selectDeviceById(previousDeviceId);
		privateApi.context.workspaceState.lastFlutterDeviceId = originalLastFlutterDeviceId;
	});

	for (const device of devices)
		await deviceManager.deviceAdded(device);

	return getSupportedPlatforms;
}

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

	async function stubDeviceEmitters(deviceManager: NonNullable<typeof privateApi.deviceManager>) {
		// Wait for the live extension daemon to finish attaching its listeners before
		// stubbing deviceManager emitters so only the test daemon subscribes to them.
		await privateApi.toolingDaemon?.connected;
		await Promise.resolve();

		let activeListeners = 0;
		let listenerInvocations = 0;
		const trackEvent = <T>(emitter: vs.EventEmitter<T>): vs.Event<T> => (listener, thisArgs, disposables) => {
			activeListeners++;
			const sub = emitter.event((e: T) => {
				listenerInvocations++;
				listener.call(thisArgs, e);
			}, undefined, disposables);
			let disposed = false;
			return {
				dispose: () => {
					if (disposed)
						return;
					disposed = true;
					activeListeners--;
					sub.dispose();
				},
			};
		};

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
		sb.stub(deviceManager, "onDeviceAdded").value(trackEvent(onDeviceAdded));
		sb.stub(deviceManager, "onDeviceRemoved").value(trackEvent(onDeviceRemoved));
		sb.stub(deviceManager, "onDeviceChanged").value(trackEvent(onDeviceChanged));
		sb.stub(deviceManager, "onCurrentDeviceChanged").value(trackEvent(onCurrentDeviceChanged));

		return {
			get activeListeners() { return activeListeners; },
			get listenerInvocations() { return listenerInvocations; },
			resetInvocations: () => { listenerInvocations = 0; },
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

	it("skips registerServices and leaves no device listeners when WebSocket fails before opening", async () => {
		const deviceManager = privateApi.deviceManager;
		assert.ok(deviceManager);
		const emitters = await stubDeviceEmitters(deviceManager);
		sb.stub(deviceManager, "getSupportedPlatformsForWorkspace").resolves(["android"]);

		const { wsUri } = await startClosingTcpServer();
		const logMessages = captureLogMessages();
		const unhandledRejections = captureUnhandledRejections();

		const testDaemon = await startFakeDtdProcess(wsUri, { withDeviceManager: true });
		const registerServiceSpy = sb.spy(testDaemon.daemon, "registerService");
		const sendEventSpy = sb.spy(testDaemon.daemon, "sendEvent");

		assert.equal(await testDaemon.daemon.connected, undefined);
		await Promise.resolve();

		assert.equal(registerServiceSpy.called, false);
		assert.ok(!logMessages.some((m) => m.includes("Unable to call registerService")));

		assert.equal(emitters.activeListeners, 0);
		emitters.fireAll();
		await delay(1);

		assert.equal(emitters.listenerInvocations, 0);
		assert.equal(sendEventSpy.called, false);
		assert.deepStrictEqual(unhandledRejections, []);
		assert.ok(!logMessages.some((m) => m.includes("Unable to send event")));
	});

	it("disposes device listeners and cancels in-flight handlers when WebSocket closes after opening", async () => {
		const deviceManager = privateApi.deviceManager;
		assert.ok(deviceManager);
		const emitters = await stubDeviceEmitters(deviceManager);
		const { closeAllSockets, wsUri } = await startMockDtdWebSocketServer();
		const logMessages = captureLogMessages();
		const unhandledRejections = captureUnhandledRejections();

		const testDaemon = await startFakeDtdProcess(wsUri, { withDeviceManager: true });
		const registerServiceSpy = sb.spy(testDaemon.daemon, "registerService");
		const sendEventSpy = sb.spy(testDaemon.daemon, "sendEvent");

		assert.ok(await testDaemon.daemon.connected);
		await waitForResult(() => registerServiceSpy.callCount >= 9, "Editor services were not registered");
		await Promise.all(registerServiceSpy.returnValues);
		assert.equal(emitters.activeListeners, 4);

		const listenerGate = new PromiseCompleter<f.PlatformType[]>();
		sb.stub(deviceManager, "getSupportedPlatformsForWorkspace").returns(listenerGate.promise);
		emitters.onDeviceAdded.fire(physicalAndroidMobile);
		emitters.onDeviceChanged.fire(physicalAndroidMobile);
		await waitForResult(() => emitters.listenerInvocations >= 2, "device event listeners did not start");

		closeAllSockets();
		await waitForResult(() => logMessages.some((m) => m.includes("DTD WebSocket connection closed")), "WebSocket close was not handled");
		assert.equal(emitters.activeListeners, 0);

		listenerGate.resolve(["android"]);
		await delay(1);
		assert.deepStrictEqual(getNonLocationEventKinds(sendEventSpy), []);

		emitters.resetInvocations();
		emitters.fireAll();
		await delay(1);
		assert.equal(emitters.listenerInvocations, 0);
		assert.deepStrictEqual(getNonLocationEventKinds(sendEventSpy), []);
		assert.deepStrictEqual(unhandledRejections, []);
	});

	it("does not leak device listeners when EditorServices.register fails", async () => {
		const deviceManager = privateApi.deviceManager;
		assert.ok(deviceManager);
		const emitters = await stubDeviceEmitters(deviceManager);
		sb.stub(deviceManager, "getSupportedPlatformsForWorkspace").resolves(["android"]);
		const { wsUri } = await startMockDtdWebSocketServer((socket, msg) => {
			if (msg.method === ServiceMethod.registerService && msg.params?.method === "enablePlatformType")
				socket.send(JSON.stringify({ id: msg.id, jsonrpc: "2.0", error: { code: -32000, message: "Registration failed" } }));
			else
				sendDtdSuccess(socket, msg.id);
		});
		const logMessages = captureLogMessages();
		const unhandledRejections = captureUnhandledRejections();

		const testDaemon = await startFakeDtdProcess(wsUri, { withDeviceManager: true });
		const registerServiceSpy = sb.spy(testDaemon.daemon, "registerService");
		const sendEventSpy = sb.spy(testDaemon.daemon, "sendEvent");

		assert.ok(await testDaemon.daemon.connected);
		await waitForResult(() => registerServiceSpy.callCount >= 9, "registerService calls were not started");
		const results = await Promise.allSettled(registerServiceSpy.returnValues);
		assert.ok(results.some((r) => r.status === "rejected"), "Expected registerService call to reject");
		await waitForResult(() => logMessages.some((m) => m.includes("Registration failed")), "Registration failure was not logged");

		assert.equal(emitters.activeListeners, 0);
		emitters.fireAll();
		await delay(1);

		assert.equal(emitters.listenerInvocations, 0);
		assert.deepStrictEqual(getNonLocationEventKinds(sendEventSpy), []);
		assert.deepStrictEqual(unhandledRejections, []);
	});

	it("sends deviceSelected, deviceChanged, and deviceRemoved events to the daemon", async () => {
		const daemon = privateApi.toolingDaemon;
		const deviceManager = privateApi.deviceManager;
		const flutterDaemon = privateApi.flutterDaemon;
		assert.ok(daemon);
		assert.ok(deviceManager);
		assert.ok(flutterDaemon);
		await daemon.connected;
		await waitForResult(
			() => daemon.registeredServiceMethods.has(ServiceMethod.editorGetDevices),
			"Editor.getDevices was not registered",
		);

		const editorStream = await listenToEditorStream(daemon);
		const selectedEvents = editorStream.collect<DeviceSelectedEvent>(EventKind.deviceSelected);
		const changedEvents = editorStream.collect<DeviceChangedEvent>(EventKind.deviceChanged);
		const removedEvents = editorStream.collect<DeviceRemovedEvent>(EventKind.deviceRemoved);

		sb.stub(flutterDaemon, "checkIfPlatformGloballyDisabled").resolves(false);
		const executeCommandStub = sb.stub(vs.commands, "executeCommand").callThrough();
		executeCommandStub.withArgs("_flutter.create", sinon.match.any).resolves();

		const getSupportedPlatforms = await addTestDevices(deviceManager, [physicalAndroidMobile, emulatediOSMobile], ["android"]);

		// Select iOS first and wait for it before clearing, so selecting Android always proves a fresh deviceSelected event.
		await deviceManager.selectDeviceById(emulatediOSMobile.id);
		await waitForResult(
			() => selectedEvents.some((event) => event.deviceId === emulatediOSMobile.id),
			"deviceSelected event for iOS simulator was not sent to the daemon",
		);
		selectedEvents.length = 0;

		await deviceManager.selectDeviceById(physicalAndroidMobile.id);
		await waitForResult(
			() => selectedEvents.some((event) => event.deviceId === physicalAndroidMobile.id),
			"deviceSelected event was not sent to the daemon",
		);

		getSupportedPlatforms.resolves(["android", "ios"]);
		await deviceManager.enablePlatformType("ios", undefined);
		await waitForResult(
			() => changedEvents.some((event) => event.device.id === emulatediOSMobile.id && event.device.supported),
			"deviceChanged event was not sent to the daemon",
		);

		await deviceManager.deviceRemoved(physicalAndroidMobile);
		await waitForResult(
			() => removedEvents.some((event) => event.deviceId === physicalAndroidMobile.id),
			"deviceRemoved event was not sent to the daemon",
		);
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

	it("returns sorted devices with workspace support flags from Editor.getDevices", async () => {
		const daemon = privateApi.toolingDaemon;
		const deviceManager = privateApi.deviceManager;
		assert.ok(daemon);
		assert.ok(deviceManager);
		await daemon.connected;
		await waitForResult(
			() => daemon.registeredServiceMethods.has(ServiceMethod.editorGetDevices),
			"Editor.getDevices was not registered",
		);

		await addTestDevices(deviceManager, [physicalAndroidMobile, emulatediOSMobile], ["android"]);
		await deviceManager.selectDeviceById(physicalAndroidMobile.id);

		const result = await daemon.callMethod(ServiceMethod.editorGetDevices) as GetDevicesResult;
		assert.equal(result.type, "GetDevicesResult");
		assert.equal(result.selectedDeviceId, physicalAndroidMobile.id);

		const androidDevice = result.devices.find((device) => device.id === physicalAndroidMobile.id);
		const iosDevice = result.devices.find((device) => device.id === emulatediOSMobile.id);
		assert.ok(androidDevice);
		assert.ok(iosDevice);

		assert.equal(androidDevice.name, physicalAndroidMobile.name);
		assert.equal(androidDevice.platform, physicalAndroidMobile.platform);
		assert.equal(androidDevice.supported, true);
		assert.equal(androidDevice.emulator, false);
		assert.equal(androidDevice.emulatorId, undefined);
		assert.equal(androidDevice.ephemeral, true);
		assert.equal(androidDevice.platformType, "android");
		assert.equal(androidDevice.category, "mobile");
		assert.equal(androidDevice.rawDeviceName, physicalAndroidMobile.name);

		assert.equal(iosDevice.name, emulatediOSMobile.name);
		assert.equal(iosDevice.platform, emulatediOSMobile.platform);
		assert.equal(iosDevice.supported, false);
		assert.equal(iosDevice.emulator, true);
		assert.equal(iosDevice.emulatorId, emulatediOSMobile.emulatorId);
		assert.equal(iosDevice.ephemeral, true);
		assert.equal(iosDevice.platformType, "ios");
		assert.equal(iosDevice.category, "mobile");
		assert.equal(iosDevice.rawDeviceName, emulatediOSMobile.name);

		// Devices are sorted by name ("iOS Simulator" before "My eyePhone").
		assert.ok(result.devices.indexOf(iosDevice) < result.devices.indexOf(androidDevice));
	});
});
