import { strict as assert } from "assert";
import * as path from "path";
import * as vs from "vscode";
import { ExtensionRestartReason, flutterExtensionIdentifier } from "../../shared/constants";
import { Sdks } from "../../shared/interfaces";
import { ServiceMethod } from "../../shared/services/tooling_daemon_services";
import { fsPath } from "../../shared/utils/fs";
import { hasFlutterExtension } from "../../shared/vscode/extension_utils";
import { activateWithoutAnalysis, closeAllOpenFiles, defer, ext, extApi, logger, myPackageFolder, privateApi, sb, waitForResult } from "../helpers";

describe("test environment", () => {
	it("has opened the correct folder", () => {
		const wfs = vs.workspace.workspaceFolders ?? [];
		assert.equal(wfs.length, 1);
		assert.ok(
			fsPath(wfs[0].uri).endsWith(path.sep + "flutter_hello_world"),
			`${fsPath(wfs[0].uri)} doesn't end with ${path.sep}flutter_hello_world`,
		);
	});
});

describe("extension", () => {
	it("activated", async () => {
		await activateWithoutAnalysis();
		assert.equal(ext.isActive, true);
	});
	it("found the Dart and Flutter SDK", async () => {
		await activateWithoutAnalysis();
		assert.ok(privateApi);
		const sdks: Sdks = privateApi.workspaceContext.sdks;
		assert.ok(sdks);
		assert.ok(sdks.dart);
		assert.ok(sdks.dartVersion);
		assert.ok(sdks.flutter);
		assert.ok(sdks.flutterVersion);
		logger.info("        " + JSON.stringify(sdks, undefined, 8).trim().slice(1, -1).trim());
		assert.equal(extApi.sdks.dart, sdks.dart);
		assert.equal(extApi.sdks.dartVersion, sdks.dartVersion);
		assert.equal(extApi.sdks.flutter, sdks.flutter);
		assert.equal(extApi.sdks.flutterVersion, sdks.flutterVersion);
	});
	it("used Flutter's version of the Dart SDK", async () => {
		await activateWithoutAnalysis();
		assert.ok(privateApi);
		const sdks: Sdks = privateApi.workspaceContext.sdks;
		assert.ok(sdks);
		assert.ok(sdks.dart);
		assert.equal(sdks.dartSdkIsFromFlutter, true);
		assert.notEqual(sdks.dart.toLowerCase().indexOf("flutter"), -1);
	});
	it("set FLUTTER_ROOT", async () => {
		await activateWithoutAnalysis();
		const toolEnv = privateApi.getToolEnv();
		assert.ok(toolEnv?.FLUTTER_ROOT);
		assert.equal(toolEnv?.FLUTTER_ROOT, privateApi.workspaceContext.sdks.flutter);
	});
	it("uses 'Dart & Flutter' as the TestController label", async () => {
		await activateWithoutAnalysis();
		assert.equal(privateApi.testController?.controller.label, "Dart & Flutter");
	});
	it("installed and activated the Flutter extension", async () => {
		await activateWithoutAnalysis();
		assert.equal(hasFlutterExtension, true);
		const flutterExt = vs.extensions.getExtension<void>(flutterExtensionIdentifier);
		assert.ok(flutterExt, "Expected Flutter extension to be installed");
		await waitForResult(() => flutterExt.isActive, "Expected Flutter extension to activate");
		// Calling activate() reuses the existing activation result and rejects if Flutter's activate() threw.
		await flutterExt.activate();
		await waitForResult(() => /^Flutter extension: .+ \(activated\)$/m.test(privateApi.getLogHeader()), "Expected log header to show Flutter extension as activated");
	});

	it("clears flutterDaemon, deviceManager, and FLUTTER_ROOT when reloading into a Dart-only workspace", async () => {
		await activateWithoutAnalysis();
		await waitForResult(() => !!privateApi.deviceManager?.currentDevice, "Expected a Flutter device to be selected");
		const initialDeviceManager = privateApi.deviceManager;
		assert.ok(initialDeviceManager);
		const initialDevice = initialDeviceManager.currentDevice;
		assert.ok(initialDevice);
		const previousDeviceName = initialDevice.name;
		assert.ok(privateApi.flutterDaemon);
		assert.equal(privateApi.getToolEnv().FLUTTER_ROOT, privateApi.workspaceContext.sdks.flutter);

		if (privateApi.dartCapabilities.supportsToolingDaemon) {
			const initialDtd = privateApi.toolingDaemon;
			assert.ok(initialDtd);
			await initialDtd.connected;
			await waitForResult(
				() => initialDtd.registeredServiceMethods.has(ServiceMethod.editorGetDevices),
				"Expected Editor.getDevices to be registered in Flutter mode",
			);
		}

		await closeAllOpenFiles();
		const workspaceFoldersStub = sb.stub(vs.workspace, "workspaceFolders").value([
			{ index: 0, name: "my_package", uri: myPackageFolder },
		]);
		defer("Restore workspaceFolders and reload extension", async () => {
			workspaceFoldersStub.restore();
			await vs.commands.executeCommand("_dart.reloadExtension", ExtensionRestartReason.Test);
		});

		await vs.commands.executeCommand("_dart.reloadExtension", ExtensionRestartReason.Test);

		assert.equal(privateApi.workspaceContext.hasAnyFlutterProjects, false);
		assert.equal(privateApi.flutterDaemon, undefined);
		assert.equal(privateApi.deviceManager, undefined);
		assert.equal(privateApi.getToolEnv().FLUTTER_ROOT, undefined);

		const logHeader = privateApi.getLogHeader();
		assert.match(logHeader, /\(No device\)/);
		assert.equal(logHeader.includes(previousDeviceName), false);

		if (privateApi.dartCapabilities.supportsToolingDaemon) {
			const reloadedDtd = privateApi.toolingDaemon;
			assert.ok(reloadedDtd);
			await reloadedDtd.connected;
			await waitForResult(
				() => reloadedDtd.registeredServiceMethods.has(ServiceMethod.editorOpenDevToolsPage)
					&& reloadedDtd.registeredServiceMethods.has(ServiceMethod.editorGetActiveLocation),
				"Expected Editor services to be registered after reload",
			);
			assert.equal(reloadedDtd.registeredServiceMethods.has(ServiceMethod.editorGetDevices), false);
			assert.equal(reloadedDtd.registeredServiceMethods.has(ServiceMethod.editorSelectDevice), false);
			assert.equal(reloadedDtd.registeredServiceMethods.has(ServiceMethod.editorEnablePlatformType), false);
			await assert.rejects(() => reloadedDtd.callMethod(ServiceMethod.editorGetDevices));
		}
	});

	it("clears maybeAnalyzer, flutterDaemon, deviceManager, and FLUTTER_ROOT when reloading with missing SDKs", async () => {
		await activateWithoutAnalysis();
		const initialAnalyzer = privateApi.analyzer;
		const initialDaemon = privateApi.flutterDaemon;
		assert.ok(initialAnalyzer);
		assert.ok(initialDaemon);
		assert.ok(privateApi.deviceManager);
		assert.ok(privateApi.getToolEnv().FLUTTER_ROOT);

		const analyzerDisposeSpy = sb.spy(initialAnalyzer, "dispose");
		const daemonShutdownSpy = sb.spy(initialDaemon, "shutdown");

		const sshHostStub = sb.stub(privateApi.config, "analyzerSshHost").get(() => "fake-ssh-host");
		const sdkPathStub = sb.stub(privateApi.config, "sdkPath").get(() => undefined);
		defer("Restore SDK config stubs and reload extension", async () => {
			sshHostStub.restore();
			sdkPathStub.restore();
			await vs.commands.executeCommand("_dart.reloadExtension", ExtensionRestartReason.Test);
		});

		await vs.commands.executeCommand("_dart.reloadExtension", ExtensionRestartReason.Test);

		assert.equal(privateApi.analyzer, undefined);
		assert.equal(privateApi.flutterDaemon, undefined);
		assert.equal(privateApi.deviceManager, undefined);
		assert.equal(privateApi.toolingDaemon, undefined);
		assert.equal(privateApi.getToolEnv().FLUTTER_ROOT, undefined);
		assert.equal(extApi.sdks.dart, undefined);
		assert.equal(extApi.sdks.flutter, undefined);

		const disposeCountAfterFirstReload = analyzerDisposeSpy.callCount;
		const shutdownCountAfterFirstReload = daemonShutdownSpy.callCount;
		assert.ok(disposeCountAfterFirstReload >= 1);
		assert.equal(shutdownCountAfterFirstReload, 1);

		// Restore SDK config and switch to Dart-only to verify that a subsequent reload does
		// not re-dispose or re-shutdown the previous instances and that FLUTTER_ROOT is cleared.
		sshHostStub.restore();
		sdkPathStub.restore();
		await closeAllOpenFiles();
		const workspaceFoldersStub = sb.stub(vs.workspace, "workspaceFolders").value([
			{ index: 0, name: "my_package", uri: myPackageFolder },
		]);
		defer("Restore workspaceFolders stub", () => workspaceFoldersStub.restore());

		await vs.commands.executeCommand("_dart.reloadExtension", ExtensionRestartReason.Test);

		assert.equal(analyzerDisposeSpy.callCount, disposeCountAfterFirstReload);
		assert.equal(daemonShutdownSpy.callCount, shutdownCountAfterFirstReload);
		assert.equal(privateApi.getToolEnv().FLUTTER_ROOT, undefined);
	});
});
