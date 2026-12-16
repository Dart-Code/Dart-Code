import { strict as assert } from "assert";
import * as path from "path";
import * as semver from "semver";
import * as vs from "vscode";
import { flutterExtensionIdentifier } from "../../shared/constants";
import { debuggerTypeFromString } from "../../shared/enums";
import { Sdks } from "../../shared/interfaces";
import { fsPath } from "../../shared/utils/fs";
import { hasFlutterExtension, readJson } from "../../shared/vscode/extension_utils";
import { activateWithoutAnalysis, ext, extApi, logger, privateApi, repoRoot, validateExpectedEnv } from "../helpers";

interface ExtensionManifest {
	version?: string;
	publisher?: string;
	engines?: {
		vscode?: string;
	};
	activationEvents?: string[];
	contributes?: {
		commands?: Array<{ command: string }>;
		debuggers?: Array<{
			type: string;
			configurationAttributes?: {
				launch?: { properties?: Record<string, { type?: string; enum?: string[]; markdownDescription?: string }> };
				attach?: { properties?: Record<string, { type?: string; enum?: string[]; markdownDescription?: string }> };
			};
		}>;
		menus?: {
			commandPalette?: Array<{ command: string; when?: string }>;
		};
	};
}

interface RootPackageJson {
	devDependencies?: Record<string, string>;
}

describe("test environment", () => {
	it("has opened the correct folder", () => {
		const wfs = vs.workspace.workspaceFolders ?? [];
		assert.equal(wfs.length, 1);
		assert.ok(
			fsPath(wfs[0].uri).endsWith(path.sep + "hello_world"),
			`${fsPath(wfs[0].uri)} doesn't end with ${path.sep}hello_world`,
		);
	});
});

describe("extension", () => {
	it("activated", async () => {
		await activateWithoutAnalysis();
		assert.equal(ext.isActive, true);
	});
	it("found the Dart SDK", async () => {
		await activateWithoutAnalysis();
		assert.ok(privateApi);
		const sdks: Sdks = privateApi.workspaceContext.sdks;
		assert.ok(sdks);
		assert.ok(sdks.dart);
		assert.ok(sdks.dartVersion);
		logger.info("        " + JSON.stringify(sdks, undefined, 8).trim().slice(1, -1).trim());
		assert.equal(extApi.sdks.dart, sdks.dart);
		assert.equal(extApi.sdks.dartVersion, sdks.dartVersion);
	});
	it("did not try to use Flutter's version of the Dart SDK", async () => {
		await activateWithoutAnalysis();
		assert.ok(privateApi);
		const sdks: Sdks = privateApi.workspaceContext.sdks;
		assert.ok(sdks);
		assert.ok(sdks.dart);
		assert.equal(sdks.dartSdkIsFromFlutter, false);
		assert.equal(sdks.dart.toLowerCase().indexOf("flutter"), -1);
	});
	it("did not set FLUTTER_ROOT", async () => {
		await activateWithoutAnalysis();
		const toolEnv = privateApi.getToolEnv();
		assert.equal(toolEnv?.FLUTTER_ROOT, undefined);
	});
	it("did read custom env", async () => {
		await activateWithoutAnalysis();
		assert.equal(privateApi.getToolEnv().CUSTOM_DART_ENV, "x");
	});
	it("did set the expected DASH__ env variables", async () => {
		await activateWithoutAnalysis();
		const toolEnv = privateApi.getToolEnv();
		validateExpectedEnv(toolEnv);
	});
	it("uses 'Dart' as the TestController label", async () => {
		await activateWithoutAnalysis();
		assert.equal(privateApi.testController?.controller.label, "Dart");
	});
	it("did not load the Flutter extension", async () => {
		await activateWithoutAnalysis();
		assert.equal(hasFlutterExtension, false);
		assert.equal(vs.extensions.getExtension(flutterExtensionIdentifier), undefined);
	});
	it("includes Flutter extension status in the log header", async () => {
		await activateWithoutAnalysis();
		const logHeader = privateApi.getLogHeader();
		assert.match(logHeader, /^Flutter extension: not installed$/m);
	});
	it("declares commandPalette entries with when conditions for all non-global commands", () => {
		const packageJson = ext.packageJSON as {
			contributes: {
				commands: Array<{ command: string }>;
				menus: {
					commandPalette: Array<{ command: string; when?: string }>;
				};
			};
		};
		const declaredCommands = new Set(packageJson.contributes.commands.map((c) => c.command));
		const commandPaletteEntries = packageJson.contributes.menus.commandPalette;
		const commandPaletteMap = new Map(commandPaletteEntries.map((m) => [m.command, m]));

		const missingFromCommandPalette = [...declaredCommands].filter((c) => !commandPaletteMap.has(c));
		assert.deepStrictEqual(missingFromCommandPalette, []);

		const unknownInCommandPalette = commandPaletteEntries.map((m) => m.command).filter((c) => !declaredCommands.has(c));
		assert.deepStrictEqual(unknownInCommandPalette, []);

		const allowedGlobalCommands = new Set([
			"dart.createProject",
			"dart.generateDiagnosticReport",
		]);
		const missingWhen = commandPaletteEntries
			.filter((m) => !m.when && !allowedGlobalCommands.has(m.command))
			.map((m) => m.command);
		assert.deepStrictEqual(missingWhen, []);

		const visibleInternalCommands = commandPaletteEntries
			.filter((m) => m.command.startsWith("_") && m.when !== "false")
			.map((m) => m.command);
		assert.deepStrictEqual(visibleInternalCommands, []);
	});
});

describe("extension manifests", () => {
	it("keeps Dart and Flutter manifests in sync as pure manifests", () => {
		const dartManifest = readJson(path.join(repoRoot, "extensions", "dart", "package.json")) as ExtensionManifest;
		const flutterManifest = readJson(path.join(repoRoot, "extensions", "flutter", "package.json")) as ExtensionManifest;

		assert.ok(dartManifest.version);
		assert.ok(dartManifest.publisher);
		assert.ok(dartManifest.engines?.vscode);
		assert.equal(flutterManifest.version, dartManifest.version);
		assert.equal(flutterManifest.publisher, dartManifest.publisher);
		assert.equal(flutterManifest.engines?.vscode, dartManifest.engines.vscode);

		const disallowedFields = ["scripts", "dependencies", "devDependencies", "optionalDependencies", "overrides"];
		for (const [name, manifest] of [["dart", dartManifest], ["flutter", flutterManifest]] as const) {
			for (const field of disallowedFields)
				assert.equal(field in manifest, false, `Expected extensions/${name}/package.json not to declare "${field}"`);
		}
	});

	it("has compatible @types/vscode and engines.vscode versions", () => {
		const dartManifest = readJson(path.join(repoRoot, "extensions", "dart", "package.json")) as ExtensionManifest;
		const rootPackageJson = readJson(path.join(repoRoot, "package.json")) as RootPackageJson;

		const vscodeEngineRange = dartManifest.engines?.vscode;
		const vscodeTypesRange = rootPackageJson.devDependencies?.["@types/vscode"];
		assert.ok(vscodeEngineRange, "Expected engines.vscode in extensions/dart/package.json");
		assert.ok(vscodeTypesRange, "Expected @types/vscode in root package.json devDependencies");
		assert.ok(vscodeTypesRange.startsWith("~"), `Expected @types/vscode range "${vscodeTypesRange}" to start with "~"`);

		const engineMin = semver.minVersion(vscodeEngineRange);
		const typesMin = semver.minVersion(vscodeTypesRange);
		assert.ok(engineMin, `Could not parse engines.vscode minVersion from "${vscodeEngineRange}"`);
		assert.ok(typesMin, `Could not parse @types/vscode minVersion from "${vscodeTypesRange}"`);
		assert.ok(
			typesMin.major < engineMin.major || (typesMin.major === engineMin.major && typesMin.minor <= engineMin.minor),
			`@types/vscode (${typesMin.version}) must not exceed engines.vscode (${engineMin.version}) major.minor`,
		);
	});

	it("declares pre-activation global Flutter commands only in the Flutter manifest", () => {
		const dartManifest = readJson(path.join(repoRoot, "extensions", "dart", "package.json")) as ExtensionManifest;
		const flutterManifest = readJson(path.join(repoRoot, "extensions", "flutter", "package.json")) as ExtensionManifest;

		const dartActivationEvents = new Set(dartManifest.activationEvents ?? []);
		const dartCommands = new Set((dartManifest.contributes?.commands ?? []).map((c) => c.command));
		const dartCommandPalette = new Map((dartManifest.contributes?.menus?.commandPalette ?? []).map((m) => [m.command, m]));
		const flutterActivationEvents = new Set(flutterManifest.activationEvents ?? []);
		const flutterCommands = new Set((flutterManifest.contributes?.commands ?? []).map((c) => c.command));
		const flutterCommandPalette = new Map((flutterManifest.contributes?.menus?.commandPalette ?? []).map((m) => [m.command, m]));

		for (const command of ["flutter.createProject", "flutter.doctor", "flutter.upgrade"]) {
			assert.equal(flutterCommands.has(command), true, `Expected extensions/flutter/package.json to declare "${command}"`);
			assert.equal(flutterActivationEvents.has(`onCommand:${command}`), false, `Expected extensions/flutter/package.json not to duplicate implicit activationEvent "onCommand:${command}"`);
			assert.equal(flutterCommandPalette.has(command), false, `Expected extensions/flutter/package.json not to hide or duplicate "${command}" in commandPalette`);
			assert.equal(dartCommands.has(command), false, `Expected extensions/dart/package.json not to declare "${command}"`);
			assert.equal(dartCommandPalette.has(command), false, `Expected extensions/dart/package.json not to list "${command}" in commandPalette`);
			assert.equal(dartActivationEvents.has(`onCommand:${command}`), true, `Expected extensions/dart/package.json to declare activationEvent "onCommand:${command}"`);
		}

		for (const sidebarCommand of ["flutter.createProject.sidebar", "flutter.doctor.sidebar"]) {
			assert.equal(dartCommands.has(sidebarCommand), true, `Expected extensions/dart/package.json to keep "${sidebarCommand}"`);
			assert.equal(dartCommandPalette.get(sidebarCommand)?.when, "false", `Expected extensions/dart/package.json to keep "${sidebarCommand}" hidden from commandPalette`);
		}
	});

	it("allows attach and Flutter run-mode Command Palette commands while in a debug session", () => {
		const dartManifest = readJson(path.join(repoRoot, "extensions", "dart", "package.json")) as ExtensionManifest;
		const commandPaletteEntries = dartManifest.contributes?.menus?.commandPalette ?? [];
		const commandPaletteMap = new Map(commandPaletteEntries.map((m) => [m.command, m]));

		for (const command of ["dart.attach", "flutter.attach", "flutter.attachProcess", "flutter.runProfileMode", "flutter.runReleaseMode"]) {
			const when = commandPaletteMap.get(command)?.when;
			assert.ok(when, `Expected "${command}" to have a commandPalette when clause`);
			assert.equal(/\binDebugMode\b/.test(when), false, `Expected "${command}" commandPalette when clause not to depend on "inDebugMode", got "${when}"`);
		}

		// Concurrent debug sessions are supported, so no Command Palette command should hide behind !inDebugMode
		// (debug-session commands legitimately require positive `inDebugMode`, and only the dart.rerunLastDebugSession
		// keybinding keeps !inDebugMode so it does not shadow Restart Debugging).
		const commandsBlockedInDebugMode = commandPaletteEntries
			.filter((m) => /!\s*inDebugMode\b/.test(m.when ?? ""))
			.map((m) => m.command);
		assert.deepStrictEqual(commandsBlockedInDebugMode, []);
	});

	it("declares debuggerType under both launch and attach configurationAttributes", () => {
		const dartManifest = readJson(path.join(repoRoot, "extensions", "dart", "package.json")) as ExtensionManifest;
		const dartDebugger = dartManifest.contributes?.debuggers?.find((d) => d.type === "dart");
		assert.ok(dartDebugger, "Expected Dart debugger contribution in extensions/dart/package.json");

		const launchDebuggerType = dartDebugger.configurationAttributes?.launch?.properties?.debuggerType;
		assert.ok(launchDebuggerType, "Expected debuggerType in configurationAttributes.launch.properties");
		assert.equal(launchDebuggerType.type, "string");
		assert.ok(launchDebuggerType.markdownDescription?.length);
		assert.deepStrictEqual(launchDebuggerType.enum, ["dart", "dartTest", "flutter", "flutterTest", "web", "webTest"]);

		const attachDebuggerType = dartDebugger.configurationAttributes?.attach?.properties?.debuggerType;
		assert.ok(attachDebuggerType, "Expected debuggerType in configurationAttributes.attach.properties");
		assert.equal(attachDebuggerType.type, "string");
		assert.ok(attachDebuggerType.markdownDescription?.length);
		assert.deepStrictEqual(attachDebuggerType.enum, ["dart", "flutter"]);

		for (const value of [...(launchDebuggerType.enum ?? []), ...(attachDebuggerType.enum ?? [])])
			assert.notEqual(debuggerTypeFromString(value), undefined, `Expected debuggerTypeFromString("${value}") to resolve`);
	});
});
