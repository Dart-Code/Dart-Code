import { strict as assert } from "assert";
import * as path from "path";
import * as vs from "vscode";
import { dartVMPath, debugAdapterPath, executableNames, flutterPath } from "../../../shared/constants";
import { DebuggerType } from "../../../shared/enums";
import { activateWithoutAnalysis, privateApi, sb } from "../../helpers";

function getExecutableDescriptor(debuggerType: DebuggerType): vs.DebugAdapterExecutable {
	const descriptor = privateApi.debugAdapterDescriptorFactory.descriptorForType(debuggerType);
	assert.ok(descriptor instanceof vs.DebugAdapterExecutable);
	return descriptor;
}

describe("DartDebugAdapterDescriptorFactory.descriptorForType", () => {
	beforeEach("activate", () => activateWithoutAnalysis());

	it("returns SDK DAP descriptors for Dart and DartTest", () => {
		const dartVmExecutable = path.join(privateApi.workspaceContext.sdks.dart, dartVMPath);

		const dartDescriptor = getExecutableDescriptor(DebuggerType.Dart);
		assert.equal(dartDescriptor.command, dartVmExecutable);
		assert.deepStrictEqual(dartDescriptor.args, ["debug_adapter"]);
		assert.ok(dartDescriptor.options?.env);

		const dartTestDescriptor = getExecutableDescriptor(DebuggerType.DartTest);
		assert.equal(dartTestDescriptor.command, dartVmExecutable);
		assert.deepStrictEqual(dartTestDescriptor.args, ["debug_adapter", "--test"]);
		assert.ok(dartTestDescriptor.options?.env);
	});

	it("uses customDartDapPath only for Dart and DartTest", () => {
		const dartVmExecutable = path.join(privateApi.workspaceContext.sdks.dart, dartVMPath);
		const customDapPath = path.join(path.sep, "custom", "dart_dap.dart");
		sb.stub(privateApi.config, "customDartDapPath").get(() => customDapPath);

		const dartDescriptor = getExecutableDescriptor(DebuggerType.Dart);
		assert.equal(dartDescriptor.command, dartVmExecutable);
		assert.deepStrictEqual(dartDescriptor.args, [customDapPath, "debug_adapter"]);

		const dartTestDescriptor = getExecutableDescriptor(DebuggerType.DartTest);
		assert.equal(dartTestDescriptor.command, dartVmExecutable);
		assert.deepStrictEqual(dartTestDescriptor.args, [customDapPath, "debug_adapter", "--test"]);

		const flutterDescriptor = getExecutableDescriptor(DebuggerType.Flutter);
		assert.notEqual(flutterDescriptor.args[0], customDapPath);
		assert.deepStrictEqual(flutterDescriptor.args, ["debug_adapter"]);
	});

	it("uses customFlutterDapPath only for Flutter and FlutterTest", () => {
		const dartVmExecutable = path.join(privateApi.workspaceContext.sdks.dart, dartVMPath);
		const customDapPath = path.join(path.sep, "custom", "flutter_dap.dart");
		sb.stub(privateApi.config, "customFlutterDapPath").get(() => customDapPath);

		const flutterDescriptor = getExecutableDescriptor(DebuggerType.Flutter);
		assert.equal(flutterDescriptor.command, dartVmExecutable);
		assert.deepStrictEqual(flutterDescriptor.args, [customDapPath, "debug_adapter"]);

		const flutterTestDescriptor = getExecutableDescriptor(DebuggerType.FlutterTest);
		assert.equal(flutterTestDescriptor.command, dartVmExecutable);
		assert.deepStrictEqual(flutterTestDescriptor.args, [customDapPath, "debug_adapter", "--test"]);

		const dartDescriptor = getExecutableDescriptor(DebuggerType.Dart);
		assert.notEqual(dartDescriptor.args[0], customDapPath);
		assert.deepStrictEqual(dartDescriptor.args, ["debug_adapter"]);
	});

	it("resolves Flutter SDK DAP executable in precedence order", () => {
		const fakeFlutterSdk = path.join(path.sep, "fake", "flutter-sdk");
		const customFlutterScript = path.join(path.sep, "custom", "flutter_tools.sh");
		const flutterSdkStub = sb.stub(privateApi.workspaceContext.sdks, "flutter").value(fakeFlutterSdk);
		const configStub = sb.stub(privateApi.workspaceContext, "config").value({
			...privateApi.workspaceContext.config,
			flutterToolsScript: { script: customFlutterScript, replacesArgs: undefined },
		});

		const customScriptDescriptor = getExecutableDescriptor(DebuggerType.Flutter);
		assert.equal(customScriptDescriptor.command, customFlutterScript);
		assert.deepStrictEqual(customScriptDescriptor.args, ["debug_adapter"]);

		const customScriptTestDescriptor = getExecutableDescriptor(DebuggerType.FlutterTest);
		assert.equal(customScriptTestDescriptor.command, customFlutterScript);
		assert.deepStrictEqual(customScriptTestDescriptor.args, ["debug_adapter", "--test"]);

		configStub.value({
			...privateApi.workspaceContext.config,
			flutterToolsScript: undefined,
		});
		const sdkFlutterDescriptor = getExecutableDescriptor(DebuggerType.Flutter);
		assert.equal(sdkFlutterDescriptor.command, path.join(fakeFlutterSdk, flutterPath));
		assert.deepStrictEqual(sdkFlutterDescriptor.args, ["debug_adapter"]);

		flutterSdkStub.value(undefined);
		const fallbackDescriptor = getExecutableDescriptor(DebuggerType.Flutter);
		assert.equal(fallbackDescriptor.command, executableNames.flutter);
		assert.deepStrictEqual(fallbackDescriptor.args, ["debug_adapter"]);
	});

	it("sets cwd to flutterSdkHome when configured for SDK DAP", () => {
		const fakeFlutterSdkHome = path.join(path.sep, "fake", "flutter-home");
		const configStub = sb.stub(privateApi.workspaceContext, "config").value({
			...privateApi.workspaceContext.config,
			flutterSdkHome: undefined,
		});

		const withoutHome = getExecutableDescriptor(DebuggerType.Dart);
		assert.equal(withoutHome.options?.cwd, undefined);

		configStub.value({
			...privateApi.workspaceContext.config,
			flutterSdkHome: fakeFlutterSdkHome,
		});
		const withHome = getExecutableDescriptor(DebuggerType.Dart);
		assert.equal(withHome.options?.cwd, fakeFlutterSdkHome);
	});

	it("uses the legacy Node adapter for Web unless forceFlutterWorkspace is set", () => {
		const fakeFlutterSdk = path.join(path.sep, "fake", "flutter-sdk");
		sb.stub(privateApi.workspaceContext.sdks, "flutter").value(fakeFlutterSdk);
		const configStub = sb.stub(privateApi.workspaceContext, "config").value({
			...privateApi.workspaceContext.config,
			flutterToolsScript: undefined,
			forceFlutterWorkspace: false,
		});

		const legacyDescriptor = getExecutableDescriptor(DebuggerType.Web);
		assert.equal(legacyDescriptor.command, "node");
		assert.equal(legacyDescriptor.args.length, 2);
		assert.ok(legacyDescriptor.args[0].endsWith(path.normalize(debugAdapterPath)));
		assert.equal(legacyDescriptor.args[1], "web");
		assert.equal(legacyDescriptor.options, undefined);

		configStub.value({
			...privateApi.workspaceContext.config,
			flutterToolsScript: undefined,
			forceFlutterWorkspace: true,
		});
		const forcedSdkDescriptor = getExecutableDescriptor(DebuggerType.Web);
		assert.equal(forcedSdkDescriptor.command, path.join(fakeFlutterSdk, flutterPath));
		assert.deepStrictEqual(forcedSdkDescriptor.args, ["debug_adapter"]);
	});
});
