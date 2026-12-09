import { strict as assert } from "assert";
import * as path from "path";
import * as vs from "vscode";
import { DebuggerType, VmService } from "../../../shared/enums";
import { fsPath } from "../../../shared/utils/fs";
import { DartDebugClient } from "../../dart_debug_client";
import { createDebugClient, ensureVariable, startDebugger, waitAllThrowIfTerminates } from "../../debug_helpers";
import { activateWithoutAnalysis, closeAllOpenFiles, customScriptExt, defer, delay, ensureHasRunWithArgsStarting, getLaunchConfiguration, getPackages, logger, openFile, positionOf, prepareHasRunFile, privateApi, sb, setConfigForTest, waitForResult, watchPromise, webBrokenIndexFile, webBrokenMainFile, webHelloWorldExampleSubFolder, webHelloWorldExampleSubFolderIndexFile, webHelloWorldFolder, webHelloWorldIndexFile, webHelloWorldMainFile, webProjectContainerFolder } from "../../helpers";

describe("web debugger", () => {
	before("get packages (0)", () => getPackages(webHelloWorldIndexFile));
	before("get packages (1)", () => getPackages(webBrokenIndexFile));

	beforeEach("activate webHelloWorldIndexFile", () => activateWithoutAnalysis(webHelloWorldIndexFile));

	let dc: DartDebugClient;
	beforeEach("create debug client", () => {
		dc = createDebugClient(DebuggerType.Web);
	});

	it("runs a web application and remains active until told to quit", async () => {
		const config = await startDebugger(dc, webHelloWorldIndexFile);
		await waitAllThrowIfTerminates(dc,
			watchPromise("assertOutputContains(serving web on)", dc.assertOutputContains("console", "Serving `web` on http://127.0.0.1:")),
			watchPromise("configurationSequence", dc.configurationSequence()),
			watchPromise("launch", dc.launch(config)),
		);

		// Ensure we're still responsive after 1 second.
		await delay(1000);
		await watchPromise("threadsRequest", dc.threadsRequest());

		await waitAllThrowIfTerminates(dc,
			watchPromise("waitForEvent(terminated)", dc.waitForEvent("terminated")),
			watchPromise("terminateRequest", dc.terminateRequest()),
		);
	});

	it("can run using a custom tool", async () => {
		const root = fsPath(webHelloWorldFolder);
		const hasRunFile = prepareHasRunFile(root, "web");

		const config = await startDebugger(dc, webHelloWorldIndexFile, {
			customTool: path.join(root, `scripts/custom_web.${customScriptExt}`),
			// (dart) pub global run webdev daemon
			customToolReplacesArgs: 5,
			toolArgs: "--",
		});
		await waitAllThrowIfTerminates(dc,
			watchPromise("assertOutputContains(serving web on)", dc.assertOutputContains("console", "Serving `web` on http://127.0.0.1:")),
			watchPromise("configurationSequence", dc.configurationSequence()),
			watchPromise("launch", dc.launch(config)),
		);
		await waitAllThrowIfTerminates(dc,
			watchPromise("waitForEvent(terminated)", dc.waitForEvent("terminated")),
			watchPromise("terminateRequest", dc.terminateRequest()),
		);

		ensureHasRunWithArgsStarting(root, hasRunFile, "--");
	});

	it("expected debugger services are available in debug mode", async () => {
		const config = await startDebugger(dc, webHelloWorldIndexFile);
		await waitAllThrowIfTerminates(dc,
			dc.configurationSequence(),
			dc.launch(config),
		);

		await waitForResult(() => privateApi.debugCommands.vmServices.serviceIsRegistered(VmService.HotReload) === false); // TODO: Make true when supported!

		await waitAllThrowIfTerminates(dc,
			dc.waitForEvent("terminated"),
			dc.terminateRequest(),
		);

		await waitForResult(() => privateApi.debugCommands.vmServices.serviceIsRegistered(VmService.HotReload) === false);
	});

	it("expected debugger services are available in noDebug mode", async () => {
		const config = await startDebugger(dc, webHelloWorldIndexFile);
		config.noDebug = true;
		await waitAllThrowIfTerminates(dc,
			dc.configurationSequence(),
			dc.launch(config),
		);

		await waitForResult(() => privateApi.debugCommands.vmServices.serviceIsRegistered(VmService.HotReload) === false); // TODO: Make true when supported!

		await waitAllThrowIfTerminates(dc,
			dc.waitForEvent("terminated"),
			dc.terminateRequest(),
		);

		await waitForResult(() => privateApi.debugCommands.vmServices.serviceIsRegistered(VmService.HotReload) === false);
	});

	// Skipped because this is super-flaky. If we quit to early, the processes are not
	// cleaned up properly. This should be fixed when we move to the un-forked version.
	it.skip("can quit during a build", async () => {
		const config = await startDebugger(dc, webHelloWorldIndexFile);
		// Kick off a build, but do not await it...
		// eslint-disable-next-line @typescript-eslint/no-floating-promises
		Promise.all([
			dc.configurationSequence(),
			dc.launch(config),
		]);

		// Wait 2 seconds to ensure the build is in progress...
		await delay(2000);

		// Send a disconnect request and ensure it happens within 5 seconds.
		await Promise.race([
			Promise.all([
				dc.waitForEvent("terminated"),
				dc.terminateRequest(),
			]),
			new Promise((resolve, reject) => setTimeout(() => reject(new Error("Did not complete terminateRequest within 5s")), 5000)),
		]);
	});

	it("resolves relative paths", async () => {
		const config = await getLaunchConfiguration(
			path.relative(fsPath(webProjectContainerFolder), fsPath(webHelloWorldMainFile)),
		);
		assert.equal(config!.program, fsPath(webHelloWorldMainFile));
	});

	it("hot restarts successfully", async () => {
		const config = await startDebugger(dc, webHelloWorldIndexFile);
		await waitAllThrowIfTerminates(dc,
			dc.configurationSequence(),
			dc.launch(config),
		);

		// If we restart too fast, things fail :-/
		await delay(500);

		await waitAllThrowIfTerminates(dc,
			dc.assertOutputContains("stdout", "Restarted app"),
			dc.customRequest("hotRestart"),
		);

		await waitAllThrowIfTerminates(dc,
			dc.waitForEvent("terminated"),
			dc.terminateRequest(),
		);
	});

	it.skip("resolves project program/cwds in sub-folders when the open file is in a project sub-folder", async () => {
		await openFile(webHelloWorldExampleSubFolderIndexFile);
		const config = await getLaunchConfiguration();
		assert.equal(config!.program, fsPath(webHelloWorldExampleSubFolderIndexFile));
		assert.equal(config!.cwd, fsPath(webHelloWorldExampleSubFolder));
	});

	it.skip("can run projects in sub-folders when cwd is set to a project sub-folder", async () => {
		await closeAllOpenFiles();
		const config = await getLaunchConfiguration(undefined, { cwd: "example" });
		assert.equal(config!.program, fsPath(webHelloWorldExampleSubFolderIndexFile));
		assert.equal(config!.cwd, fsPath(webHelloWorldExampleSubFolder));
	});

	it("can launch DevTools externally", async () => {
		await setConfigForTest("dart", "devToolsLocation", "external");

		const openBrowserCommand = sb.stub(privateApi.envUtils, "openInBrowser").resolves();

		const config = await startDebugger(dc, webHelloWorldIndexFile);
		await waitAllThrowIfTerminates(dc,
			watchPromise("launchDevTools->start->configurationSequence", dc.configurationSequence()),
			watchPromise("launchDevTools->start->launch", dc.launch(config)),
		);

		logger.info("Executing dart.openDevTools");
		const devTools = await vs.commands.executeCommand<{ url: string, dispose: () => void }>("dart.openDevTools");
		assert.ok(openBrowserCommand.calledOnce);
		assert.ok(devTools);
		assert.ok(devTools.url);
		defer("Dispose DevTools", devTools.dispose);

		const serverResponse = await privateApi.webClient.fetch(devTools.url);
		assert.notEqual(serverResponse.indexOf("flutter_bootstrap.js"), -1, `Expected response to contain "flutter_bootstrap.js" but was ${serverResponse}`);

		await waitAllThrowIfTerminates(dc,
			dc.waitForEvent("terminated"),
			dc.terminateRequest(),
		);
	});

	describe("can evaluate at breakpoint", () => {
		// A single debug session evaluates several expressions: a literal, a
		// complex expression, and one returning an object (to check
		// variablesReference). Broader expression/scope/frame coverage lives
		// upstream in dwds (dwds_test_common evaluate.dart) — each additional
		// session here costs a full web debug launch. See
		// https://github.com/Dart-Code/Dart-Code/issues/6544.
		it("evaluates expressions", async () => {
			await openFile(webHelloWorldMainFile);
			const config = await startDebugger(dc, webHelloWorldIndexFile);
			await waitAllThrowIfTerminates(dc,
				dc.hitBreakpoint(config, {
					line: positionOf("^// BREAKPOINT1").line, // positionOf is 0-based, and seems to want 1-based, BUT comment is on next line!
					path: fsPath(webHelloWorldMainFile),
				}, {}),
			);

			// getTopFrameId may only be called once per test, so fetch the
			// frame once and reuse it for all evaluations.
			const frameId = await dc.getTopFrameId();

			const literalResult = await dc.evaluateForFrame(`"test"`, { frameId });
			assert.ok(literalResult);
			assert.equal(literalResult.result, `"test"`);
			assert.equal(literalResult.variablesReference, 0);

			// DateTime evaluation requires the web module to be loaded, which
			// some SDK versions cannot do (hasWebModuleNotLoadedIssue).
			if (privateApi.dartCapabilities.hasWebModuleNotLoadedIssue)
				return;

			const complexResult = await dc.evaluateForFrame(`(new DateTime.now()).year`, { frameId });
			assert.ok(complexResult);
			assert.equal(complexResult.result, (new Date()).getFullYear().toString());
			assert.equal(complexResult.variablesReference, 0);

			const variableResult = await dc.evaluateForFrame(`new DateTime.now()`, { frameId });
			const thisYear = new Date().getFullYear().toString();
			assert.ok(variableResult);
			assert.ok(variableResult.result.startsWith("DateTime (" + thisYear), `Result '${variableResult.result}' did not start with ${thisYear}`);
			assert.ok(variableResult.variablesReference);
		});
	});

	// Skipped because of:
	// - https://github.com/dart-lang/webdev/issues/2381
	// - https://github.com/dart-lang/webdev/issues/2382
	it.skip("stops on exception", async () => {
		await openFile(webBrokenMainFile);
		const config = await startDebugger(dc, webBrokenIndexFile);
		await waitAllThrowIfTerminates(dc,
			dc.configurationSequence(),
			dc.assertStoppedLocation("exception", {
				line: positionOf("^Oops").line + 1, // positionOf is 0-based, but seems to want 1-based
				path: fsPath(webBrokenMainFile),
			}),
			dc.launch(config),
		);
	});

	// Skipped because of:
	// - https://github.com/dart-lang/webdev/issues/2381
	// - https://github.com/dart-lang/webdev/issues/2382
	it.skip("provides exception details when stopped on exception", async () => {
		await openFile(webBrokenMainFile);
		const config = await startDebugger(dc, webBrokenIndexFile);
		await waitAllThrowIfTerminates(dc,
			dc.configurationSequence(),
			dc.assertStoppedLocation("exception", {
				line: positionOf("^Oops").line + 1, // positionOf is 0-based, but seems to want 1-based
				path: fsPath(webBrokenMainFile),
			}),
			dc.launch(config),
		);

		const variables = await dc.getTopFrameVariables("Exceptions");
		ensureVariable(variables, "$_threadException.message", "message", `"(TODO WHEN UNSKIPPING)"`);
	});

	it("logs expected text (and does not stop) at a logpoint", async function () {
		if (privateApi.dartCapabilities.hasWebModuleNotLoadedIssue)
			this.skip();

		await openFile(webHelloWorldMainFile);
		const config = await watchPromise("logs_expected_text->startDebugger", startDebugger(dc, webHelloWorldIndexFile));
		await waitAllThrowIfTerminates(dc,
			watchPromise("logs_expected_text->waitForEvent:initialized", dc.waitForEvent("initialized"))
				.then(() => watchPromise("logs_expected_text->setBreakpointsRequest", dc.setBreakpointsRequest({
					breakpoints: [{
						line: positionOf("^// BREAKPOINT1").line,
						// VS Code says to use {} for expressions, but we want to support Dart's native too, so
						// we have examples of both (as well as "escaped" brackets).
						logMessage: "The \\{year} is {(new DateTime.now()).year}",
					}],
					source: { path: fsPath(webHelloWorldMainFile) },
				}))).then(() => watchPromise("logs_expected_text->configurationDoneRequest", dc.configurationDoneRequest())),
			watchPromise("logs_expected_text->assertOutputContainsYear", dc.assertOutputContains("stdout", `The {year} is ${(new Date()).getFullYear()}\n`)),
			watchPromise("logs_expected_text->launch", dc.launch(config)),
		);
	});

	// Skipped due to https://github.com/dart-lang/webdev/issues/837.
	it.skip("writes failure output", async () => {
		// This test really wants to check stderr, but since the widgets library catches the exception is
		// just comes via stdout.
		await openFile(webBrokenMainFile);
		const config = await startDebugger(dc, webBrokenIndexFile);
		await waitAllThrowIfTerminates(dc,
			watchPromise("writes_failure_output->configurationSequence", dc.configurationSequence()),
			watchPromise("writes_failure_output->assertOutputContains", dc.assertOutputContains("stderr", "Exception: Oops\n")),
			watchPromise("writes_failure_output->launch", dc.launch(config)),
		);
	});

	// Skipped due to https://github.com/dart-lang/webdev/issues/837.
	it.skip("moves known files from call stacks to metadata", async () => {
		await openFile(webBrokenMainFile);
		const config = await startDebugger(dc, webBrokenIndexFile);
		await waitAllThrowIfTerminates(dc,
			watchPromise("writes_failure_output->configurationSequence", dc.configurationSequence()),
			watchPromise(
				"writes_failure_output->assertOutputContains",
				dc.assertOutputContains("stderr", "methodThatThrows")
					.then((event) => {
						assert.equal(event.body.output.indexOf("package:broken/main.dart"), -1);
						assert.equal(event.body.source!.name, "package:broken/main.dart");
						dc.assertPath(event.body.source!.path, fsPath(webBrokenMainFile));
						assert.equal(event.body.line, positionOf("^Oops").line + 1); // positionOf is 0-based, but seems to want 1-based
						assert.equal(event.body.column, 5);
					}),
			),
			watchPromise("writes_failure_output->launch", dc.launch(config)),
		);
	});
});
