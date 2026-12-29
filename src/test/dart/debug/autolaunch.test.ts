import { strict as assert } from "assert";
import * as fs from "fs";
import * as path from "path";
import { inspect } from "util";
import { debug, DebugConfiguration, DebugSession, EventEmitter, FileSystemWatcher, Uri, workspace } from "vscode";
import * as sinon from "sinon";
import * as ws from "ws";
import { autoLaunchFilename, isWin, thirtySecondsInMs } from "../../../shared/constants";
import * as f from "../../../shared/flutter/daemon_interfaces";
import { PromiseCompleter } from "../../../shared/utils";
import { fsPath } from "../../../shared/utils/fs";
import { waitFor } from "../../../shared/utils/promises";
import { AutoLaunch } from "../../../shared/vscode/autolaunch";
import { FlutterDeviceManager } from "../../../shared/vscode/device_manager";
import { defer, delay, getRandomTempFolder, helloWorldMainFile, logger, sb, tryDelete, waitForResult } from "../../helpers";

/// Use a unique named config folder so we don't trigger the built-in AutoLaunch for the main extension that's running.
const testDartCodeConfigFolder = ".test_dart_code";
const testDebounceDelayMs = 500; // Shorter debounce to use for faster tests.
const debounceOffset = 50; // Time to wait in addition to the debounce time.

describe("debug autolaunch", () => {
	// Restore stubbed activeDebugSession and fake timers before the root afterEach
	// waits for active debug sessions to end (which runs before defer() callbacks).
	const beforeRootAfterEach: Array<() => void> = [];
	afterEach(() => {
		while (beforeRootAfterEach.length)
			beforeRootAfterEach.pop()?.();
	});

	function useFakeTimersForTest() {
		const clock = sb.useFakeTimers({ shouldClearNativeTimers: true, toFake: ["setTimeout", "clearTimeout"] });
		beforeRootAfterEach.push(() => clock.restore());
		return clock;
	}

	function stubActiveDebugSession(session: DebugSession) {
		const stub = sb.stub(debug, "activeDebugSession").value(session);
		beforeRootAfterEach.push(() => stub.restore());
		return stub;
	}

	for (const alreadyExists of [true, false]) {

		const groupName = alreadyExists ? "with existing file" : "with file created later";
		describe(groupName, () => {

			for (const useCustomAbsolutePath of [false, true]) {
				const testName = useCustomAbsolutePath
					? "with config path set to an absolute path"
					: `with config path set to "${testDartCodeConfigFolder}"`;
				it(testName, async () => {
					const overridePath = useCustomAbsolutePath ? getRandomTargetFolder() : testDartCodeConfigFolder;
					const { wf, baseUri, filePath, startDebugSession } = createTestEnvironment(overridePath);
					const expectedWorkspaceFolder = baseUri || isWin ? wf : undefined;
					const launchConfig = createLaunchConfig(`${groupName} ${testName}`);

					if (alreadyExists) {
						await triggerAutoLaunch(filePath, launchConfig, overridePath);
						await waitFor(() => startDebugSession.called);
						assertCalledOnceWith(startDebugSession, expectedWorkspaceFolder, launchConfig);
					} else {
						createAutoLaunch(overridePath);
						await delay(500);

						const launchConfigs = { configurations: [launchConfig] };
						await fs.promises.writeFile(filePath, JSON.stringify(launchConfigs));

						await waitFor(() => startDebugSession.called);
						assertCalledOnceWith(startDebugSession, expectedWorkspaceFolder, launchConfig);
					}
				});
			}
		});
	}

	describe("file modifications", () => {
		it("should handle file modifications", async () => {
			const { wf, filePath, startDebugSession } = createTestEnvironment();
			const launchConfig = createLaunchConfig("File Modification Test");

			createAutoLaunch();

			// Create file initially with empty config.
			await writeAutoLaunch(filePath);
			await delay(testDebounceDelayMs + debounceOffset); // Wait for initial debounce.

			assert.ok(!startDebugSession.called, "Should not have called startDebugSession for empty config");

			// Now modify the file with a valid configuration.
			await writeAutoLaunch(filePath, launchConfig);

			await waitFor(() => startDebugSession.called);
			assertCalledOnceWith(startDebugSession, wf, launchConfig);
		});

		it("should debounce rapid file changes", async () => {
			const { wf, filePath, startDebugSession } = createTestEnvironment();
			const launchConfig1 = createLaunchConfig("Debounce Test 1");
			const launchConfig2 = createLaunchConfig("Debounce Test 2");
			const launchConfig3 = createLaunchConfig("Debounce Test 3");
			const launchConfig4 = createLaunchConfig("Debounce Test 4");

			createAutoLaunch();

			// Rapidly write multiple configs.
			await fs.promises.writeFile(filePath, JSON.stringify({ configurations: [launchConfig1] }));
			await delay(testDebounceDelayMs / 5);
			await fs.promises.writeFile(filePath, JSON.stringify({ configurations: [launchConfig2] }));
			await delay(testDebounceDelayMs / 5);
			await fs.promises.writeFile(filePath, JSON.stringify({ configurations: [launchConfig3] }));
			await delay(testDebounceDelayMs / 5);
			await fs.promises.writeFile(filePath, JSON.stringify({ configurations: [launchConfig4] }));

			// Wait for debounce a session to start, and then for the debounce time.
			await waitFor(() => startDebugSession.called);
			await delay(testDebounceDelayMs + debounceOffset);

			// Should only be called once with the final configuration.
			assertCalledOnceWith(startDebugSession, wf, launchConfig4);
		});
	});

	describe("VM Service probing", () => {
		let mockServer: ws.WebSocketServer | undefined;
		let serverPort: number;

		async function startMockServer() {
			mockServer = new ws.WebSocketServer({ port: serverPort });
			await new Promise<void>((resolve) => {
				mockServer!.on("listening", () => resolve());
			});
		}

		beforeEach(async () => {
			// Find an available port for our mock WebSocket server.
			serverPort = await new Promise<number>((resolve) => {
				const server = new ws.WebSocketServer({ port: 0 });
				server.on("listening", () => {
					const address = server.address();
					const port = typeof address === "object" && address ? address.port : 0;
					server.close(() => resolve(port));
				});
			});
		});

		afterEach(async () => {
			if (mockServer) {
				for (const client of mockServer.clients)
					client.terminate();
				await new Promise<void>((resolve) => {
					mockServer!.close(() => resolve());
				});
				mockServer = undefined;
			}
		});

		it("should handle already existing VM Service", async () => {
			const { wf, filePath, startDebugSession } = createTestEnvironment();
			const vmServiceUri = `ws://localhost:${serverPort}`;
			const launchConfig = createLaunchConfig("VM Service Test", vmServiceUri, 5000);

			await startMockServer();
			await triggerAutoLaunch(filePath, launchConfig);

			await waitFor(() => startDebugSession.called); // Don't wait long, it should connect immediately.
			assertCalledOnceWith(startDebugSession, wf, launchConfig);
		});

		it("should wait for VM Service to become available after a delay", async () => {
			const { wf, filePath, startDebugSession } = createTestEnvironment();
			const vmServiceUri = `ws://localhost:${serverPort}`;
			const launchConfig = createLaunchConfig("VM Service Delayed Test", vmServiceUri, 5000);

			await triggerAutoLaunch(filePath, launchConfig);
			void delay(1000).then(startMockServer);

			await waitFor(() => startDebugSession.called);
			assertCalledOnceWith(startDebugSession, wf, launchConfig);
		});

		it("should fail to start debugging if VM Service never becomes available", async () => {
			const { filePath, startDebugSession } = createTestEnvironment();
			const vmServiceUri = `ws://localhost:${serverPort}`;
			const timeout = 500;
			const launchConfig = createLaunchConfig("VM Service Timeout Test", vmServiceUri, timeout);
			const warnSpy = sb.spy(logger, "warn");

			await triggerAutoLaunch(filePath, launchConfig);
			// Don't start the mock server - VM Service should timeout.

			await waitForResult(
				() => warnSpy.getCalls().some((call) => String(call.args[0]).includes(`Failed to autolaunch because VM Service at ${vmServiceUri} was not accessible within ${timeout}ms`)),
				"Expected VM Service timeout warning to be logged",
			);
			assert.equal(startDebugSession.called, false);
		});

		it("should start debugging immediately if waitForVmServiceMs is provided but vmServiceUri is not", async () => {
			const { wf, filePath, startDebugSession } = createTestEnvironment();
			const launchConfig = createLaunchConfig("No VM Service Test", undefined, 5000);

			await triggerAutoLaunch(filePath, launchConfig);

			await waitFor(() => startDebugSession.called);
			assertCalledOnceWith(startDebugSession, wf, launchConfig);
		});

		it("should start debugging immediately if vmServiceUri is provided but waitForVmServiceMs is not", async () => {
			const { wf, filePath, startDebugSession } = createTestEnvironment();
			const vmServiceUri = `ws://localhost:${serverPort}`;
			const launchConfig = createLaunchConfig("VM Service No Timeout Test", vmServiceUri);

			await triggerAutoLaunch(filePath, launchConfig);

			await waitFor(() => startDebugSession.called);
			assertCalledOnceWith(startDebugSession, wf, launchConfig);
		});

		it("should abort launching if disposed while connecting to an available VM Service", async () => {
			const { wf, startDebugSession } = createTestEnvironment();
			const vmServiceUri = `ws://localhost:${serverPort}`;
			const launchConfig = createLaunchConfig("VM Service Dispose On Connect Test", vmServiceUri, 5000);
			const infoSpy = sb.spy(logger, "info");

			await startMockServer();
			const autoLaunch = createAutoLaunch();
			const startPromise = autoLaunch.startDebugSession(wf, launchConfig);
			void autoLaunch.dispose();
			await startPromise;

			assert.ok(infoSpy.getCalls().some((call) => String(call.args[0]).includes("Successfully connected to VM Service but we have disposed, so aborting!")));
			assert.equal(startDebugSession.called, false);
		});

		it("should abort promptly if disposed after a failed VM Service connection attempt", async () => {
			const { wf, startDebugSession } = createTestEnvironment();
			const vmServiceUri = `ws://localhost:${serverPort}`;
			const launchConfig = createLaunchConfig("VM Service Dispose On Failure Test", vmServiceUri, 5000);
			const infoSpy = sb.spy(logger, "info");
			const warnSpy = sb.spy(logger, "warn");

			const autoLaunch = createAutoLaunch();
			const startPromise = autoLaunch.startDebugSession(wf, launchConfig);
			void autoLaunch.dispose();
			await startPromise;

			const infoMessages = infoSpy.getCalls().map((call) => String(call.args[0]));
			assert.ok(infoMessages.some((m) => m.includes("Waiting for VM Service")));
			assert.equal(infoMessages.some((m) => m.includes("Failed to connect to VM Service, will retry")), false);
			assert.equal(warnSpy.getCalls().some((call) => String(call.args[0]).includes("Failed to connect to VM Service")), false);
			assert.equal(startDebugSession.called, false);
		});
	});

	describe("configuration validation and malformed JSON", () => {
		it("ignores invalid configurations with warnings and launches the valid one", async () => {
			const { wf, filePath, startDebugSession } = createTestEnvironment();
			const warnSpy = sb.spy(logger, "warn");
			const validConfig = createLaunchConfig("Valid Config");
			const configurations = [
				{ program: fsPath(helloWorldMainFile), request: "launch", type: "dart" },
				{ name: "Node Config", request: "launch", type: "node" },
				{ name: "Invalid Request", request: "invalid", type: "dart" },
				validConfig,
			];

			await fs.promises.writeFile(filePath, JSON.stringify({ configurations }), { flush: true });
			createAutoLaunch(undefined, 1);

			await waitFor(() => startDebugSession.called);
			assertCalledOnceWith(startDebugSession, wf, validConfig);
			const warnings = warnSpy.getCalls().map((call) => String(call.args[0]));
			assert.ok(warnings.some((w) => w.includes("Ignoring configuration without name")));
			assert.ok(warnings.some((w) => w.includes("Ignoring non-dart configuration")));
			assert.ok(warnings.some((w) => w.includes("Ignoring configuration with invalid request (invalid)")));
		});

		it("logs a warning and does not launch when autolaunch JSON is malformed", async () => {
			const { filePath, startDebugSession } = createTestEnvironment();
			const warnSpy = sb.spy(logger, "warn");

			await fs.promises.writeFile(filePath, "{ invalid json", { flush: true });
			createAutoLaunch(undefined, 1);

			await waitFor(() => warnSpy.getCalls().some((call) => String(call.args[0]).includes("Failed to process autolaunch file")));
			assert.equal(startDebugSession.called, false);
		});
	});

	describe("active debug session gating and URI filtering", () => {
		it("does not launch on startup or watcher events while a debug session is active", async () => {
			const { filePath, startDebugSession } = createTestEnvironment();
			const watcher = stubFileSystemWatcher();
			const startMethodSpy = sb.spy(AutoLaunch.prototype, "startDebugSession");
			const clock = useFakeTimersForTest();
			stubActiveDebugSession(createFakeDebugSession());

			await writeAutoLaunch(filePath, createLaunchConfig("Active Session Test"));
			createAutoLaunch(undefined, 1);
			watcher.onDidCreateEmitter.fire(Uri.file(filePath));
			watcher.onDidChangeEmitter.fire(Uri.file(filePath));
			await clock.tickAsync(50);

			assert.equal(startMethodSpy.called, false);
			assert.equal(startDebugSession.called, false);
		});

		it("ignores non-file URIs and still processes subsequent file URIs", async () => {
			const emptyFolder = getRandomTempFolder();
			defer(`delete ${emptyFolder}`, () => tryDelete(emptyFolder));
			const { wf, filePath, startDebugSession } = createTestEnvironment();
			const launchConfig = createLaunchConfig("Valid File URI Test");
			const watcher = stubFileSystemWatcher();
			const warnSpy = sb.spy(logger, "warn");
			const launchStarted = new PromiseCompleter<void>();
			startDebugSession.callsFake(() => {
				launchStarted.resolve();
				return Promise.resolve(true);
			});
			const clock = useFakeTimersForTest();

			await writeAutoLaunch(filePath, launchConfig);
			createAutoLaunch(emptyFolder, 1);
			// Use the existing valid file's path with a non-file scheme so removing the
			// scheme check in handleChange() would actually read and launch it.
			watcher.onDidChangeEmitter.fire(Uri.file(filePath).with({ scheme: "untitled" }));
			await clock.tickAsync(10);

			assert.equal(startDebugSession.called, false);
			assert.equal(warnSpy.called, false);

			watcher.onDidChangeEmitter.fire(Uri.file(filePath));
			await clock.tickAsync(10);
			await launchStarted.promise;

			assertCalledOnceWith(startDebugSession, wf, launchConfig);
		});

		it("aborts launching if a debug session becomes active while waiting for a device", async () => {
			const { wf, startDebugSession } = createTestEnvironment();
			const completer = new PromiseCompleter<f.Device | undefined>();
			const fakeDevice = createFakeDevice("my-device");
			const deviceManager = {
				findBestDevice: sb.stub().returns(fakeDevice),
				waitForBestDevice: sb.stub().returns(completer.promise),
			};
			const autoLaunch = createAutoLaunch(undefined, 1, deviceManager);
			const launchConfig: DebugConfiguration = { ...createLaunchConfig("Active Mid-Wait Test"), deviceId: "my-device" };

			const startPromise = autoLaunch.startDebugSession(wf, launchConfig);
			stubActiveDebugSession(createFakeDebugSession());
			completer.resolve(fakeDevice);
			await startPromise;

			assert.ok(deviceManager.findBestDevice.calledOnceWithExactly("my-device"));
			assert.equal(startDebugSession.called, false);
		});
	});

	describe("device waiting", () => {
		it("waits for the requested device and launches when found", async () => {
			const { wf, startDebugSession } = createTestEnvironment();
			const fakeDevice = createFakeDevice("my-device");
			const deviceManager = {
				findBestDevice: sb.stub().returns(fakeDevice),
				waitForBestDevice: sb.stub().resolves(fakeDevice),
			};
			const autoLaunch = createAutoLaunch(undefined, 1, deviceManager);
			const launchConfig: DebugConfiguration = { ...createLaunchConfig("Device Found Test"), deviceId: "my-device" };

			await autoLaunch.startDebugSession(wf, launchConfig);

			assert.ok(deviceManager.waitForBestDevice.calledOnceWithExactly("my-device", thirtySecondsInMs));
			assert.ok(deviceManager.findBestDevice.calledOnceWithExactly("my-device"));
			assertCalledOnceWith(startDebugSession, wf, launchConfig);
		});

		it("logs a warning and does not launch when the requested device is not found", async () => {
			const { wf, startDebugSession } = createTestEnvironment();
			const warnSpy = sb.spy(logger, "warn");
			const deviceManager = {
				findBestDevice: sb.stub().returns(undefined),
				waitForBestDevice: sb.stub().resolves(undefined),
			};
			const autoLaunch = createAutoLaunch(undefined, 1, deviceManager);
			const launchConfig: DebugConfiguration = { ...createLaunchConfig("Device Missing Test"), deviceId: "missing-device" };

			await autoLaunch.startDebugSession(wf, launchConfig);

			assert.ok(deviceManager.waitForBestDevice.calledOnceWithExactly("missing-device", thirtySecondsInMs));
			assert.ok(deviceManager.findBestDevice.calledOnceWithExactly("missing-device"));
			assert.ok(warnSpy.getCalls().some((call) => String(call.args[0]).includes("Failed to autolaunch because device missing-device was not found")));
			assert.equal(startDebugSession.called, false);
		});

		it("aborts without checking findBestDevice or launching if disposed while waiting for a device", async () => {
			const { wf, startDebugSession } = createTestEnvironment();
			const completer = new PromiseCompleter<f.Device | undefined>();
			const deviceManager = {
				findBestDevice: sb.stub().returns(createFakeDevice("my-device")),
				waitForBestDevice: sb.stub().returns(completer.promise),
			};
			const autoLaunch = createAutoLaunch(undefined, 1, deviceManager);
			const launchConfig: DebugConfiguration = { ...createLaunchConfig("Device Disposed Test"), deviceId: "my-device" };

			const startPromise = autoLaunch.startDebugSession(wf, launchConfig);
			void autoLaunch.dispose();
			completer.resolve(createFakeDevice("my-device"));
			await startPromise;

			assert.equal(deviceManager.findBestDevice.called, false);
			assert.equal(startDebugSession.called, false);
		});
	});

	describe("disposal and error handling", () => {
		it("returns immediately from startDebugSession when already disposed", async () => {
			const { wf, startDebugSession } = createTestEnvironment();
			const deviceManager = {
				findBestDevice: sb.stub().returns(undefined),
				waitForBestDevice: sb.stub().resolves(undefined),
			};
			const autoLaunch = createAutoLaunch(undefined, 1, deviceManager);
			void autoLaunch.dispose();

			await autoLaunch.startDebugSession(wf, { ...createLaunchConfig("Already Disposed Test"), deviceId: "my-device" });

			assert.equal(deviceManager.waitForBestDevice.called, false);
			assert.equal(startDebugSession.called, false);
		});

		it("logs a warning without throwing when debug.startDebugging rejects", async () => {
			const { wf, startDebugSession } = createTestEnvironment();
			startDebugSession.rejects(new Error("Launch failed"));
			const warnSpy = sb.spy(logger, "warn");
			const autoLaunch = createAutoLaunch();

			await autoLaunch.startDebugSession(wf, createLaunchConfig("Start Debugging Rejects Test"));

			assert.ok(warnSpy.getCalls().some((call) => {
				const message = String(call.args[0]);
				return message.includes("Failed to start debugging session from autolaunch file") && message.includes("Launch failed");
			}));
		});

		it("clears pending debounce timers on dispose", async () => {
			const { filePath, startDebugSession } = createTestEnvironment();
			stubFileSystemWatcher();
			const startMethodSpy = sb.spy(AutoLaunch.prototype, "startDebugSession");
			const clock = useFakeTimersForTest();

			await writeAutoLaunch(filePath, createLaunchConfig("Clear Timer On Dispose Test"));
			const autoLaunch = createAutoLaunch(undefined, 500);
			void autoLaunch.dispose();
			await clock.tickAsync(1000);

			assert.equal(startMethodSpy.called, false);
			assert.equal(startDebugSession.called, false);
		});
	});
});

function createLaunchConfig(name: string, vmServiceUri?: string, waitForVmServiceMs?: number) {
	return ({
		name,
		program: fsPath(helloWorldMainFile),
		request: vmServiceUri ? "attach" : "launch",
		type: "dart",
		...(vmServiceUri && { vmServiceUri }),
		...(waitForVmServiceMs && { waitForVmServiceMs }),
	});
}

/**
 *
 * Gets a random folder to use for writing the autolaunch file to.
 *
 * On Windows, we use a folder inside the workspace because %TEMP% the GitHub-hosted Windows runners do not trigger
 * watcher events (either through VS Code or the native node APIs). We still use temp on other platforms to test a path
 * outside of the workspace.
 */
function getRandomTargetFolder(): string {
	return isWin
		? fs.mkdtempSync(path.join(fsPath(workspace.workspaceFolders![0].uri), "dart-code-tests-"))
		: getRandomTempFolder();
}

function createTestEnvironment(overridePath?: string) {
	const wf = workspace.workspaceFolders![0];
	const baseUri = overridePath
		? path.isAbsolute(overridePath) ? undefined : wf.uri
		: undefined;
	const folderPath = overridePath
		? baseUri
			? fsPath(Uri.joinPath(baseUri, overridePath))
			: overridePath
		: fsPath(Uri.joinPath(wf.uri, testDartCodeConfigFolder));
	const filePath = path.join(folderPath, autoLaunchFilename);

	if (!fs.existsSync(folderPath))
		fs.mkdirSync(folderPath, { recursive: true });
	defer(`delete ${folderPath}`, () => tryDelete(folderPath));

	const startDebugSession = sb.stub(debug, "startDebugging").resolves(true);
	return { wf, baseUri, filePath, startDebugSession };
}

function assertCalledOnceWith(stub: sinon.SinonStub, ...expectedArgs: unknown[]) {
	if (!stub.calledOnceWith(...expectedArgs))
		assert.fail(`Expected one call with ${inspect(expectedArgs, { depth: null })}; actual calls: ${inspect(stub.getCalls().map((call) => call.args as unknown[]), { depth: null })}`);
}

async function writeAutoLaunch(filePath: string, launchConfig?: Record<string, unknown>) {
	const launchConfigs = launchConfig ? { configurations: [launchConfig] } : { configurations: [] };
	await fs.promises.writeFile(filePath, JSON.stringify(launchConfigs), { flush: true });
}

function createAutoLaunch(
	overridePath?: string,
	debounceDelayMs = testDebounceDelayMs,
	deviceManager?: Pick<FlutterDeviceManager, "waitForBestDevice" | "findBestDevice">,
): AutoLaunch {
	const autoLaunch = new AutoLaunch(overridePath ?? testDartCodeConfigFolder, logger, deviceManager, debounceDelayMs);
	defer("dispose AutoLaunch", () => autoLaunch.dispose());
	return autoLaunch;
}

function stubFileSystemWatcher() {
	const onDidCreateEmitter = new EventEmitter<Uri>();
	const onDidChangeEmitter = new EventEmitter<Uri>();
	const onDidDeleteEmitter = new EventEmitter<Uri>();
	defer("dispose watcher emitters", () => {
		onDidCreateEmitter.dispose();
		onDidChangeEmitter.dispose();
		onDidDeleteEmitter.dispose();
	});

	const watcher: FileSystemWatcher = {
		dispose: () => undefined,
		ignoreCreateEvents: false,
		ignoreChangeEvents: false,
		ignoreDeleteEvents: true,
		onDidChange: onDidChangeEmitter.event,
		onDidCreate: onDidCreateEmitter.event,
		onDidDelete: onDidDeleteEmitter.event,
	};
	sb.stub(workspace, "createFileSystemWatcher").returns(watcher);

	return { onDidChangeEmitter, onDidCreateEmitter, onDidDeleteEmitter };
}

function createFakeDebugSession(): DebugSession {
	return {
		configuration: { name: "Fake", request: "launch", type: "dart" },
		customRequest: () => Promise.resolve(undefined),
		getDebugProtocolBreakpoint: () => Promise.resolve(undefined),
		id: "fake-session",
		name: "Fake",
		type: "dart",
		workspaceFolder: undefined,
	};
}

function createFakeDevice(id: string): f.Device {
	return {
		category: "mobile",
		emulator: false,
		emulatorId: undefined,
		ephemeral: true,
		id,
		name: `Device ${id}`,
		platform: "android-arm64",
		platformType: "android",
		type: "device",
	};
}

async function triggerAutoLaunch(filePath: string, launchConfig?: Record<string, unknown>, overridePath?: string) {
	await writeAutoLaunch(filePath, launchConfig);
	await delay(10); // Small delay to ensure file exists before we create AutoLaunch (although we do flush in writeAutoLaunch).

	createAutoLaunch(overridePath);
}
