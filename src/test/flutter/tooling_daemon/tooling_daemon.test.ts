import { strict as assert } from "assert";
import * as vs from "vscode";
import { ExtensionRestartReason } from "../../../shared/constants";
import * as f from "../../../shared/flutter/daemon_interfaces";
import { DtdErrorCode, EventKind, ServiceMethod, Stream } from "../../../shared/services/tooling_daemon_services";
import { PromiseCompleter } from "../../../shared/utils";
import { activateWithoutAnalysis, defer, delay, privateApi, sb, waitForResult } from "../../helpers";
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
