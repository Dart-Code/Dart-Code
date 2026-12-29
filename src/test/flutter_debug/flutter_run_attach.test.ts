import { DebugProtocol } from "@vscode/debugprotocol";
import { strict as assert } from "assert";
import * as os from "os";
import * as path from "path";
import * as vs from "vscode";
import { DartVsCodeLaunchArgs } from "../../shared/debugging/interfaces";
import { DebuggerType } from "../../shared/enums";
import { DartDebugClient } from "../dart_debug_client";
import { createDebugClient, flutterTestDeviceId, flutterTestDeviceIsWeb, killFlutterTester, spawnFlutterProcess, waitAllThrowIfTerminates, waitForFlutterTestDevice } from "../debug_helpers";
import { activateWithoutAnalysis, defer, deferUntilLast, delay, fileSafeCurrentTestName, flutterHelloWorldMainFile, getAttachConfiguration, getPackages, logger, tryDelete, watchPromise } from "../helpers";

describe("flutter run debugger (attach)", () => {
	beforeEach("Skip attach tests for web devices", function () {
		if (flutterTestDeviceIsWeb)
			this.skip();
	});

	before("get packages", () => getPackages());
	beforeEach("activate flutterHelloWorldMainFile", () => activateWithoutAnalysis(flutterHelloWorldMainFile));
	beforeEach("wait for device to be available", () => waitForFlutterTestDevice());

	beforeEach(() => {
		deferUntilLast("Kill flutter_tester", () => watchPromise("Killing flutter_tester processes", killFlutterTester()));
	});

	let dc: DartDebugClient;
	beforeEach("create debug client", () => {
		dc = createDebugClient(DebuggerType.Flutter);
	});

	async function attachDebugger(vmServiceUri?: string): Promise<vs.DebugConfiguration & DartVsCodeLaunchArgs> {
		const tempPidFile = path.join(os.tmpdir(), fileSafeCurrentTestName);
		defer("Delete temp pid file", () => tryDelete(tempPidFile));
		const config = await getAttachConfiguration({
			args: [
				// Disable DDS when connecting, because we launch processes with `flutter run` which
				// connects a VM Service client, which will prevent DDS from connecting. This should not
				// be required if the app was started as a native app (as would usually be the case, outside
				// of tests).
				"--disable-dds",
				// Use pid-file as a convenient way of getting the test name into the command line args
				// for easier debugging of processes that hang around on CI (we dump the process command
				// line at the end of the test run).
				"--pid-file", tempPidFile,
			],
			deviceId: flutterTestDeviceId,
			vmServiceUri,
		});
		if (!config)
			throw new Error(`Could not get attach configuration (got ${config})`);
		await dc.start();
		// Make sure any stdErr is logged to console + log file for debugging.
		dc.on("output", (event: DebugProtocol.OutputEvent) => {
			if (event.body.category === "stderr")
				logger.error(event.body.output);
		});
		return config;
	}

	it("attaches to a Flutter application, collects stdout, remains active, detaches without stopping it", async () => {
		const process = await spawnFlutterProcess(flutterHelloWorldMainFile);
		const vmServiceUri = await process.vmServiceUri;
		const config = await attachDebugger(vmServiceUri);

		// Attaches and collects stdout.
		{
			await waitAllThrowIfTerminates(dc,
				watchPromise("attaches_and_waits->debuggerReady", dc.debuggerReady()),
				watchPromise("attaches_and_collects_stdout->configurationSequence", dc.configurationSequence()),
				watchPromise("attaches_and_collects_stdout->output", dc.assertOutput("stdout", "Hello, world!")),
				watchPromise("attaches_and_collects_stdout->launch", dc.launch(config)),
			);
		}

		// Remains active.
		{
			await delay(500);
			await watchPromise("attaches_and_waits->threadsRequest", dc.threadsRequest());
		}

		// Detaches without stopping the process.
		{
			await waitAllThrowIfTerminates(dc,
				watchPromise("attaches_and_waits->waitForEvent:terminated", dc.waitForEvent("terminated")),
				watchPromise("attaches_and_waits->terminateRequest", dc.terminateRequest()),
			);
			await delay(500);
			assert.equal(process.hasExited, false);
		}
	});
});
