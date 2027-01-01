import { strict as assert } from "assert";
import * as net from "net";
import * as path from "path";
import * as sinon from "sinon";
import * as vs from "vscode";
import * as ws from "ws";
import { CommandSource, ExtensionRestartReason, isWin, restartReasonManual } from "../../../shared/constants";
import { DebuggerType } from "../../../shared/enums";
import { LogMessage } from "../../../shared/interfaces";
import { DartToolingDaemon } from "../../../shared/services/tooling_daemon";
import { ActiveLocation, ActiveLocationChangedEvent, DebugSessionChangedEvent, DebugSessionStartedEvent, DebugSessionStoppedEvent, DtdErrorCode, DtdResult, EventKind, GetDebugSessionsResult, RegisterVmServiceParams, Service, ServiceMethod, Stream, UnregisterVmServiceParams, VmServiceInfo } from "../../../shared/services/tooling_daemon_services";
import { PromiseCompleter } from "../../../shared/utils";
import { fsPath } from "../../../shared/utils/fs";
import { waitFor } from "../../../shared/utils/promises";
import { getActiveRealFileEditor } from "../../../shared/vscode/editors";
import { startFakeDebugSession } from "../../debug_helpers";
import { activate, captureLogMessages, captureUnhandledRejections, closeAllOpenFiles, defer, delay, flutterHelloWorldMainFile, getRandomTempFolder, helloWorldFolder, helloWorldMainFile, openFile, privateApi, sb, setConfigForTest, waitForResult } from "../../helpers";
import { ChildProcessSpawnStub } from "../../mocks/child_process_spawn_stub";
import { getNonLocationEventKinds, listenToEditorStream, sendDtdSuccess, startClosingTcpServer, startFakeDtdProcess, startMockDtdWebSocketServer } from "../../tooling_daemon_helpers";

// These are basic tests for DTD. There are also some tests in `../dart_debug`.
describe("dart tooling daemon", () => {
	beforeEach("activate", () => activate());

	beforeEach("skip if not supported", function () {
		if (!privateApi.dartCapabilities.supportsToolingDaemon)
			this.skip();
	});

	it("should respond with the correct set of IDE workspace roots", async () => {
		const daemon = privateApi.toolingDaemon;
		assert.ok(daemon);

		// Wait for daemon to be up and allow time for the extension to send roots.
		await daemon.connected;
		await delay(50);

		const result = await daemon.callMethod(ServiceMethod.getIDEWorkspaceRoots);
		assert.ok(result.ideWorkspaceRoots.length);
		const roots = vs.workspace.workspaceFolders?.map((wf) => wf.uri.toString()) ?? [];
		assert.deepStrictEqual(result.ideWorkspaceRoots, roots);
	});

	it("should be able to read files inside the workspace root", async function () {
		// https://github.com/Dart-Code/Dart-Code/issues/5210
		if (privateApi.dartCapabilities.version.startsWith("3.5."))
			this.skip();

		const daemon = privateApi.toolingDaemon;
		assert.ok(daemon);

		// Wait for daemon to be up and allow time for the extension to send roots.
		await daemon.connected;
		await delay(50);

		const initialResult = await daemon.callMethod(ServiceMethod.readFileAsString, { uri: helloWorldMainFile.toString() });
		assert.ok(initialResult.content);

		// If we're on Windows, try with different casings because it's easy to have different drive
		// letter casing from different APIs and we don't know the source of all other callers of this
		// API.
		if (isWin) {
			for (const replacer of [
				// Uppercase drive letter
				(_fullMatch, prefix, driveLetter) => `${prefix}${driveLetter.toUpperCase()}:`,
				// Lowercase drive letter
				(_fullMatch, prefix, driveLetter) => `${prefix}${driveLetter.toLowerCase()}:`,
				// Encoded colon
				(_fullMatch, prefix, driveLetter) => `${prefix}${driveLetter}%3a`,
				// Not-encoded colon
				(_fullMatch, prefix, driveLetter) => `${prefix}${driveLetter}:`,
			] as Array<(_fullMatch: string, prefix: string, driveLetter: string, colon: string) => string>) {
				const uri = helloWorldMainFile.toString().replace(/(file:\/\/\/)(\w)(:|%3a|%3A)/, replacer);
				const replacedUriResult = await daemon.callMethod(ServiceMethod.readFileAsString, { uri });
				assert.ok(replacedUriResult.content);
			}
		}
	});

	it("should not be able to read files outside the workspace root", async () => {
		const daemon = privateApi.toolingDaemon;
		assert.ok(daemon);

		// Wait for daemon to be up and allow time for the extension to send roots.
		await daemon.connected;
		await delay(50);

		try {
			const result = await daemon.callMethod(ServiceMethod.readFileAsString, { uri: flutterHelloWorldMainFile.toString() });
			assert.fail(`DTD returned content outside of workspace: (${flutterHelloWorldMainFile.toString()} / ${result.content.length} bytes)`);
		} catch (e) {
			const error = e as { code?: number; message?: string };
			assert.equal(error.code, 142);
			assert.equal(error.message, "Permission denied");
		}
	});

	it("should be able to navigate to code", async () => {
		await closeAllOpenFiles(); // Ensure no false positive.
		const daemon = privateApi.toolingDaemon;
		assert.ok(daemon);
		await daemon.connected;

		const targetLine = 5;
		const targetColumn = 1;
		await daemon.callMethod(ServiceMethod.editorNavigateToCode, {
			column: targetColumn,
			line: targetLine,
			uri: helloWorldMainFile.toString(),
		});

		const editor = getActiveRealFileEditor();
		assert.ok(editor);
		assert.equal(fsPath(editor.document.uri), fsPath(helloWorldMainFile));
		assert.equal(editor.selection.active.line, targetLine - 1);
		assert.equal(editor.selection.active.character, targetColumn - 1);
	});

	it("should return an error for unsupported URI schemes", async () => {
		const daemon = privateApi.toolingDaemon;
		assert.ok(daemon);
		await daemon.connected;
		await waitForResult(
			() => daemon.registeredServiceMethods.has(ServiceMethod.editorNavigateToCode),
			"Editor.navigateToCode was not registered",
		);

		for (const uri of ["https://dart.dev", "package:foo/bar.dart", "vscode-remote://ssh-remote+host/workspace/main.dart", "C:\\Users\\test\\main.dart"]) {
			await assert.rejects(
				daemon.callMethod(ServiceMethod.editorNavigateToCode, { uri }),
				(e: unknown) => {
					const error = e as { code?: number } | undefined;
					return error?.code === DtdErrorCode.unsupportedUriScheme;
				},
			);
		}
	});

	it("should validate parameters in Editor.navigateToCode and support Windows/WSL file URIs", async () => {
		const daemon = privateApi.toolingDaemon;
		assert.ok(daemon);
		await daemon.connected;
		await waitForResult(
			() => daemon.registeredServiceMethods.has(ServiceMethod.editorNavigateToCode),
			"Editor.navigateToCode was not registered",
		);

		const executeCommandStub = sb.stub(vs.commands, "executeCommand").callThrough();
		const jumpStub = executeCommandStub.withArgs("_dart.jumpToLineColInUri").resolves();

		for (const uri of [
			"file:///C:/Users/test/app/lib/main.dart",
			"file:///c%3A/Users/test/app/lib/main.dart",
			"file://wsl%24/Ubuntu/home/user/app/lib/main.dart",
			"file://wsl.localhost/Ubuntu/home/user/app/lib/main.dart",
		]) {
			jumpStub.resetHistory();
			assert.deepStrictEqual(
				await daemon.callMethod(ServiceMethod.editorNavigateToCode, { column: null, line: null, uri }),
				{ type: "Success" },
			);
			assert.equal(jumpStub.calledOnce, true);
			const passedUri = jumpStub.firstCall.args[1] as vs.Uri;
			assert.equal(passedUri.scheme, "file");
			assert.equal(jumpStub.firstCall.args[2], undefined);
			assert.equal(jumpStub.firstCall.args[3], undefined);
		}

		// Explicit 0 values for line/column are accepted as non-negative integers.
		jumpStub.resetHistory();
		assert.deepStrictEqual(
			await daemon.callMethod(ServiceMethod.editorNavigateToCode, { column: 0, line: 0, uri: helloWorldMainFile.toString() }),
			{ type: "Success" },
		);
		assert.equal(jumpStub.calledOnce, true);

		jumpStub.resetHistory();
		for (const invalidParams of [
			undefined,
			["file:///foo/bar.dart"],
			{},
			{ uri: undefined },
			{ uri: null },
			{ uri: "" },
			{ uri: 123 },
			{ uri: "/home/user/main.dart" },
			{ uri: "://bad" },
			{ line: "5", uri: helloWorldMainFile.toString() },
			{ line: -1, uri: helloWorldMainFile.toString() },
			{ line: 1.5, uri: helloWorldMainFile.toString() },
			{ column: "1", uri: helloWorldMainFile.toString() },
			{ column: -1, uri: helloWorldMainFile.toString() },
			{ column: 2.5, uri: helloWorldMainFile.toString() },
		]) {
			await assertDtdInvalidParams(daemon.callMethod(ServiceMethod.editorNavigateToCode, invalidParams));
		}

		assert.equal(jumpStub.called, false);
	});

	it("should validate page and optional parameters in Editor.openDevToolsPage", async () => {
		const daemon = privateApi.toolingDaemon;
		assert.ok(daemon);
		await daemon.connected;
		await waitForResult(
			() => daemon.registeredServiceMethods.has(ServiceMethod.editorOpenDevToolsPage),
			"Editor.openDevToolsPage was not registered",
		);

		const executeCommandStub = sb.stub(vs.commands, "executeCommand").callThrough();
		const openDevToolsStub = executeCommandStub.withArgs("dart.openDevTools").resolves();

		for (const validPage of ["inspector", "cpu-profiler", "provider_ext"]) {
			openDevToolsStub.resetHistory();
			assert.deepStrictEqual(
				await daemon.callMethod(ServiceMethod.editorOpenDevToolsPage, { page: validPage }),
				{ type: "Success" },
			);
			assert.equal(openDevToolsStub.calledOnceWithExactly("dart.openDevTools", {
				commandSource: CommandSource.dtdServiceRequest,
				debugSessionId: undefined,
				location: undefined,
				pageId: validPage,
				prefersDebugSession: undefined,
				requiresDebugSession: undefined,
			}), true);
		}

		// Omitted params, omitted page, and null page should keep working.
		for (const [params, expectedPageId] of [
			[undefined, undefined],
			[{}, undefined],
			[{ page: undefined }, undefined],
			[{ page: null }, null],
		] as Array<[unknown, string | null | undefined]>) {
			openDevToolsStub.resetHistory();
			assert.deepStrictEqual(
				await daemon.callMethod(ServiceMethod.editorOpenDevToolsPage, params),
				{ type: "Success" },
			);
			assert.equal(openDevToolsStub.calledOnceWithExactly("dart.openDevTools", {
				commandSource: CommandSource.dtdServiceRequest,
				debugSessionId: undefined,
				location: undefined,
				pageId: expectedPageId,
				prefersDebugSession: undefined,
				requiresDebugSession: undefined,
			}), true);
		}

		// Nullable optional flags/session IDs normalize null to undefined, while forceExternal maps to "external".
		openDevToolsStub.resetHistory();
		assert.deepStrictEqual(
			await daemon.callMethod(ServiceMethod.editorOpenDevToolsPage, {
				debugSessionId: null,
				forceExternal: true,
				page: "provider_ext",
				prefersDebugSession: null,
				requiresDebugSession: null,
			}),
			{ type: "Success" },
		);
		assert.equal(openDevToolsStub.calledOnceWithExactly("dart.openDevTools", {
			commandSource: CommandSource.dtdServiceRequest,
			debugSessionId: undefined,
			location: "external",
			pageId: "provider_ext",
			prefersDebugSession: undefined,
			requiresDebugSession: undefined,
		}), true);

		openDevToolsStub.resetHistory();
		const invalidParamsList: unknown[] = [["inspector"], { page: "" }, { page: "../inspector" }, { page: "inspector?foo=bar" }, { page: 123 }, { debugSessionId: 123 }, { forceExternal: "true" }, { requiresDebugSession: "false" }, { prefersDebugSession: 1 }];

		for (const invalidParams of invalidParamsList)
			await assertDtdInvalidParams(daemon.callMethod(ServiceMethod.editorOpenDevToolsPage, invalidParams));

		assert.equal(openDevToolsStub.called, false);
	});

	it("should validate parameters in Editor.hotReload and Editor.hotRestart", async () => {
		const daemon = privateApi.toolingDaemon;
		assert.ok(daemon);
		await daemon.connected;
		await waitForResult(
			() => daemon.registeredServiceMethods.has(ServiceMethod.editorHotReload)
				&& daemon.registeredServiceMethods.has(ServiceMethod.editorHotRestart),
			"Editor.hotReload/hotRestart were not registered",
		);

		const session = startFakeDebugSession({ debuggerType: DebuggerType.Dart, id: "dtd-hot-reload-session" });
		const customRequestSpy = sb.spy(session, "customRequest");

		assert.deepStrictEqual(
			await daemon.callMethod(ServiceMethod.editorHotReload, { debugSessionId: session.id }),
			{ type: "Success" },
		);
		assert.equal(customRequestSpy.calledOnceWithExactly("hotReload", sinon.match({ reason: restartReasonManual })), true);

		customRequestSpy.resetHistory();
		assert.deepStrictEqual(
			await daemon.callMethod(ServiceMethod.editorHotRestart, { debugSessionId: session.id }),
			{ type: "Success" },
		);
		assert.equal(customRequestSpy.calledOnceWithExactly("hotRestart", sinon.match({ reason: restartReasonManual })), true);

		// A valid string ID that does not match an active session still succeeds safely.
		customRequestSpy.resetHistory();
		assert.deepStrictEqual(
			await daemon.callMethod(ServiceMethod.editorHotReload, { debugSessionId: "non-existent-session" }),
			{ type: "Success" },
		);
		assert.equal(customRequestSpy.called, false);

		for (const method of [ServiceMethod.editorHotReload, ServiceMethod.editorHotRestart]) {
			for (const invalidParams of [undefined, ["session-id"], {}, { debugSessionId: "" }, { debugSessionId: 123 }]) {
				await assertDtdInvalidParams(daemon.callMethod(method, invalidParams));
			}
		}

		assert.equal(customRequestSpy.called, false);
	});

	it("should expose LSP methods via the analyzer", async function () {
		if (!privateApi.dartCapabilities.supportsLspOverDtd)
			this.skip();

		const daemon = privateApi.toolingDaemon;
		assert.ok(daemon);

		// Wait for daemon to be up.
		await daemon.connected;
		await delay(50);

		// Ensure expected LSP services are registered.
		const knownServices = daemon.registeredServiceMethods;
		assert.ok(knownServices.has("Lsp.experimental/echo"), `Did not find "Lsp.experimental/echo" in ${[...knownServices].join(", ")}`);
	});

	it("should send ActiveLocationChanged events when the selection changes", async () => {
		const dtdDebounceMs = 1;
		await setConfigForTest("dart", "dtdEditorActiveLocationDelay", dtdDebounceMs); // Reduce debounce time for test.

		const daemon = privateApi.toolingDaemon;
		assert.ok(daemon);
		await daemon.connected;
		await daemon.streamListen(Stream.Editor);

		const events: ActiveLocationChangedEvent[] = [];
		const listener = daemon.onNotification(Stream.Editor, EventKind[EventKind.activeLocationChanged], (event: ActiveLocationChangedEvent) => events.push(event));
		try {
			const editor = await openFile(helloWorldMainFile);
			editor.selection = new vs.Selection(new vs.Position(0, 0), new vs.Position(0, 0));
			// Discard any initial events for opening the file and resetting the selection to (0, 0).
			await waitForResult(() => events.at(-1)?.selections[0]?.active.line === 0);
			await delay(50); // Allow for unrelated events.
			events.length = 0;

			editor.selection = new vs.Selection(new vs.Position(1, 0), new vs.Position(2, 0));
			await waitFor(() => events.length >= 1);
			editor.selections = [
				new vs.Selection(new vs.Position(3, 0), new vs.Position(4, 0)),
				new vs.Selection(new vs.Position(5, 0), new vs.Position(6, 0)),
			];

			// Wait for both expected events. Use waitFor and don't throw on failure because the error message
			// from the assert below will be better (we use `waitFor` just to force a delay, but continue when
			// the condition is met).
			await waitFor(() => events.length >= 2);
			assert.deepStrictEqual(
				events.map(simplify),
				[
					{
						filePath: fsPath(helloWorldMainFile),
						selections: [
							{
								active: { line: 2, character: 0 },
								anchor: { line: 1, character: 0 }
							}
						]
					},
					{
						filePath: fsPath(helloWorldMainFile),
						selections: [
							{
								active: { line: 4, character: 0 },
								anchor: { line: 3, character: 0 }
							},
							{
								active: { line: 6, character: 0 },
								anchor: { line: 5, character: 0 }
							}
						]
					},
				],
			);
		} finally {
			listener.dispose();
			await daemon.streamCancel(Stream.Editor);
		}
	});

	it("should return the current active location", async () => {
		const dtdDebounceMs = 1;
		await setConfigForTest("dart", "dtdEditorActiveLocationDelay", dtdDebounceMs); // Reduce debounce time for test.

		const daemon = privateApi.toolingDaemon;
		assert.ok(daemon);
		await daemon.connected;

		const editor = await openFile(helloWorldMainFile);
		await delay(dtdDebounceMs + 50);

		// Ensure there's an initial location for this file after opening.
		let location = await daemon.callMethod(ServiceMethod.editorGetActiveLocation);
		assert.equal(fsPath(vs.Uri.parse(location.textDocument!.uri)), fsPath(helloWorldMainFile));


		// Test a single-position update. Set twice to ensure there's always a change regardless of the
		// original position restored when the file was opened.
		editor.selection = new vs.Selection(new vs.Position(0, 0), new vs.Position(0, 0));
		editor.selection = new vs.Selection(new vs.Position(1, 0), new vs.Position(2, 0));
		await delay(dtdDebounceMs + 50);

		location = await daemon.callMethod(ServiceMethod.editorGetActiveLocation);
		assert.deepStrictEqual(
			simplify(location),
			{
				filePath: fsPath(helloWorldMainFile),
				selections: [
					{
						active: { line: 2, character: 0 },
						anchor: { line: 1, character: 0 }
					}
				]
			},
		);


		// Test a multi-selection.
		editor.selections = [
			new vs.Selection(new vs.Position(3, 0), new vs.Position(4, 0)),
			new vs.Selection(new vs.Position(5, 0), new vs.Position(6, 0)),
		];
		await delay(dtdDebounceMs + 50);
		location = await daemon.callMethod(ServiceMethod.editorGetActiveLocation);
		assert.deepStrictEqual(
			simplify(location),
			{
				filePath: fsPath(helloWorldMainFile),
				selections: [
					{
						active: { line: 4, character: 0 },
						anchor: { line: 3, character: 0 }
					},
					{
						active: { line: 6, character: 0 },
						anchor: { line: 5, character: 0 }
					}
				]
			},
		);
	});

	it("still throws when sending an event while not connected and not shutting down", () => {
		// A daemon whose process cannot start never connects but is also not
		// (yet) shutting down, so a sendEvent here is an unexpected failure that
		// should still be surfaced rather than silently dropped.
		ChildProcessSpawnStub.dartToolingDaemon({ manual: true });
		const daemon = new DartToolingDaemon(
			privateApi.logger,
			{ dart: "does-not-exist", dartSdkIsFromFlutter: false, isPreReleaseSdk: false },
			privateApi.dartCapabilities,
			undefined,
			[],
			1000,
			() => ({}),
			async () => { },
		);
		defer("Dispose daemon", () => daemon.dispose());

		assert.throws(() => daemon.sendEvent(Stream.Editor, { kind: EventKind.deviceRemoved, deviceId: "fake" }));
	});

	it("drops and logs events sent while shutting down", () => {
		// Events sent after the daemon starts shutting down (for example from an
		// event handler that was in-flight during dispose) are expected failures
		// and should be logged and dropped rather than thrown.
		ChildProcessSpawnStub.dartToolingDaemon({ manual: true });
		const daemon = new DartToolingDaemon(
			privateApi.logger,
			{ dart: "does-not-exist", dartSdkIsFromFlutter: false, isPreReleaseSdk: false },
			privateApi.dartCapabilities,
			undefined,
			[],
			1000,
			() => ({}),
			async () => { },
		);
		defer("Dispose daemon", () => daemon.dispose());
		daemon.dispose();

		const logMessages: string[] = [];
		const logListener = privateApi.logger.onLog((msg: LogMessage) => logMessages.push(msg.message));
		defer("Dispose log listener", () => logListener.dispose());

		daemon.sendEvent(Stream.Editor, { kind: EventKind.deviceRemoved, deviceId: "fake" });
		assert.ok(
			logMessages.some((m) => m.includes("DTD connection is unavailable")),
			"the dropped event was not logged",
		);
	});

	it("does not send pending active-location events after dispose", async function () {
		if (!privateApi.dartCapabilities.supportsLspOverDtd)
			this.skip();

		defer("Reload extension", () => vs.commands.executeCommand("_dart.reloadExtension", ExtensionRestartReason.Test));

		const dtdDebounceMs = 1;
		await setConfigForTest("dart", "dtdEditorActiveLocationDelay", dtdDebounceMs);

		const daemon = privateApi.toolingDaemon!;
		await daemon.connected;

		const sendActiveLocation = sb.spy(daemon, "sendActiveLocation");
		const editor = await openFile(helloWorldMainFile);
		editor.selection = new vs.Selection(new vs.Position(0, 0), new vs.Position(0, 0));
		await waitForResult(
			() => sendActiveLocation.getCalls().some((call) => {
				const activeLocation = call.args[0];
				return !!activeLocation.textDocument?.uri
					&& fsPath(vs.Uri.parse(activeLocation.textDocument.uri)) === fsPath(helloWorldMainFile)
					&& activeLocation.selections[0]?.active.line === 0
					&& activeLocation.selections[0]?.active.character === 0
					&& activeLocation.selections[0]?.anchor.line === 0
					&& activeLocation.selections[0]?.anchor.character === 0;
			}),
			"initial active-location event was not sent",
		);
		sendActiveLocation.resetHistory();

		// Disposing inside a selection listener registered after the daemon's
		// own listener guarantees the debounced send is queued (by the daemon's
		// listener, which runs first) but has not yet fired when dispose() runs.
		let markerFired = false;
		const marker = vs.window.onDidChangeTextEditorSelection(() => {
			marker.dispose();
			markerFired = true;
			daemon.dispose();
		});
		defer("Dispose marker", () => marker.dispose());
		editor.selection = new vs.Selection(new vs.Position(1, 0), new vs.Position(2, 0));
		await waitForResult(() => markerFired, "selection-change event did not fire");

		await delay(dtdDebounceMs + 50);
		assert.equal(sendActiveLocation.called, false, "debounced active-location update ran after dispose");
	});

	it("does not reject a service response that is in-flight during dispose", async () => {
		const daemon = new DartToolingDaemon(
			privateApi.logger,
			privateApi.workspaceContext.sdks,
			privateApi.dartCapabilities,
			undefined,
			[],
			1000,
			() => ({}),
			async () => { },
		);
		defer("Dispose daemon", () => daemon.dispose());
		await daemon.connected;

		const logMessages: string[] = [];
		const logListener = privateApi.logger.onLog((msg: LogMessage) => logMessages.push(msg.message));
		defer("Dispose log listener", () => logListener.dispose());

		// Register our own service whose handler we can suspend mid-flight. The
		// DTD forwards requests to it back over our own socket because we are the
		// registered provider.
		const handlerGate = new PromiseCompleter<DtdResult & ActiveLocation>();
		let handlerStarted = false;
		await daemon.registerService(Service.Editor, "getActiveLocation", undefined, async () => {
			handlerStarted = true;
			return handlerGate.promise;
		});

		void daemon.callMethod(ServiceMethod.editorGetActiveLocation)
			.catch(() => { /* The response is dropped during shutdown. */ });
		await waitForResult(() => handlerStarted, "service handler did not start");

		// Disposing while the handler is suspended means the response is sent
		// after the connection is gone. Without the shutdown guard in send(),
		// the response send throws and the error-path send throws again, which
		// produced an unhandled rejection.
		daemon.dispose();
		handlerGate.resolve({ selections: [], textDocument: undefined, type: "ActiveLocation" });
		await delay(1);

		assert.ok(
			!logMessages.some((m) => m.includes("Failed handling service request")),
			"the in-flight service response was not dropped cleanly",
		);
	});

	// Creates a locally constructed daemon connected to its own DTD process so
	// tests can exercise disconnect/dispose behaviour without affecting the
	// extension's own daemon (privateApi.toolingDaemon).
	function createDaemon<T extends typeof DartToolingDaemon>(daemonClass?: T): InstanceType<T> {
		const daemon = new (daemonClass ?? DartToolingDaemon)(
			privateApi.logger,
			privateApi.workspaceContext.sdks,
			privateApi.dartCapabilities,
			undefined,
			[],
			1000,
			() => ({}),
			async () => { },
		);
		defer("Dispose daemon", () => daemon.dispose());
		return daemon as InstanceType<T>;
	}

	it("rejects pending requests and swallows fire-and-forget errors when disposed", async () => {
		const daemon = createDaemon(TestDartToolingDaemon);
		await daemon.connected;

		const logMessages: string[] = [];
		const logListener = privateApi.logger.onLog((msg: LogMessage) => logMessages.push(msg.message));
		defer("Dispose log listener", () => logListener.dispose());

		// The request cannot be answered once the daemon is disposed, so the
		// promise should reject rather than remain pending forever.
		const pending = daemon.callMethod(ServiceMethod.getIDEWorkspaceRoots);
		// sendWorkspaceFolders() is called fire-and-forget from real code paths,
		// so its callMethod rejection during dispose should be swallowed rather
		// than rejected or logged.
		const pendingFolders = daemon.sendWorkspaceFoldersForTest([]);
		daemon.dispose();
		await assert.rejects(pending, /DTD connection is unavailable/);
		await pendingFolders;

		await delay(1);
		assert.ok(
			!logMessages.some((m) => m.includes("DTD connection is unavailable")),
			`shutdown rejections produced error logging: ${logMessages.join(" | ")}`,
		);
	});

	it("handles an unexpected socket close", async () => {
		const daemon = createDaemon(TestDartToolingDaemon);
		await daemon.connected;

		const logMessages: string[] = [];
		const logListener = privateApi.logger.onLog((msg: LogMessage) => logMessages.push(msg.message));
		defer("Dispose log listener", () => logListener.dispose());

		// Terminating the real socket in the same tick that sent the requests
		// guarantees they are still pending (no response could have arrived),
		// and fires the real "close" event - the same path as an unexpected
		// network disconnect.
		const pending = daemon.callMethod(ServiceMethod.getIDEWorkspaceRoots);
		const pendingFolders = daemon.sendWorkspaceFoldersForTest([]);
		daemon.terminateSocketForTest();
		await assert.rejects(pending, /DTD connection is unavailable/);
		// Unlike during shutdown, the fire-and-forget rejection caused by an
		// unexpected disconnect should still be surfaced as an error log (but
		// resolved rather than rethrown, because there is nobody to propagate to).
		await pendingFolders;

		await waitForResult(() => !daemon.hasConnection, "connection was not cleared after socket close");
		// With the connection cleared, sends should fail with the expected
		// "unavailable" error rather than a raw WebSocket "not open" error.
		assert.throws(
			() => daemon.sendEvent(Stream.Editor, { kind: EventKind.deviceRemoved, deviceId: "fake" }),
			/DTD connection is unavailable/,
		);
		// And the fire-and-forget send helpers should skip cleanly rather than
		// attempt to send on the dead socket.
		await daemon.sendActiveLocationForTest({ textDocument: undefined, selections: [] });

		assert.ok(
			logMessages.some((m) => m.includes("Failed to call FileSystem.setIDEWorkspaceRoots")),
			`unexpected disconnect was not logged: ${logMessages.join(" | ")}`,
		);
	});

	it("does not send on a socket that is still connecting", async () => {
		// A TCP server that accepts connections but never responds leaves the
		// client WebSocket stuck in CONNECTING state, giving a deterministic
		// window to test sends against a real non-OPEN socket.
		const serverConnections = new Set<net.Socket>();
		const server = net.createServer((conn) => {
			serverConnections.add(conn);
			conn.on("close", () => serverConnections.delete(conn));
		}).listen(0, "127.0.0.1");
		await new Promise<void>((resolve) => server.once("listening", resolve));
		const socket = new ws.WebSocket(`ws://127.0.0.1:${(server.address() as net.AddressInfo).port}`, { followRedirects: false });
		defer("Terminate socket and close server", () => {
			socket.terminate();
			for (const conn of serverConnections)
				conn.destroy();
			return new Promise<void>((resolve) => server.close(() => resolve()));
		});

		// The test injects its own CONNECTING socket, so stub spawning rather
		// than racing against a real OS ENOENT error.
		ChildProcessSpawnStub.dartToolingDaemon({ manual: true });
		const daemon = new TestDartToolingDaemon(
			privateApi.logger,
			{ dart: "does-not-exist", dartSdkIsFromFlutter: false, isPreReleaseSdk: false },
			privateApi.dartCapabilities,
			undefined,
			[],
			1000,
			() => ({}),
			async () => { },
		);
		defer("Dispose daemon", () => daemon.dispose());
		daemon.setConnectionForTest(socket);
		assert.equal(socket.readyState, ws.WebSocket.CONNECTING);

		const logMessages: string[] = [];
		const logListener = privateApi.logger.onLog((msg: LogMessage) => logMessages.push(msg.message));
		defer("Dispose log listener", () => logListener.dispose());

		const sendSpy = sb.spy(socket, "send");
		assert.throws(
			() => daemon.sendEvent(Stream.Editor, { kind: EventKind.deviceRemoved, deviceId: "fake" }),
			/DTD connection is unavailable/,
		);
		await assert.rejects(
			daemon.callMethod(ServiceMethod.getIDEWorkspaceRoots),
			/DTD connection is unavailable/,
		);
		// Fire-and-forget helpers must not reject on a non-OPEN socket.
		// Active-location events are skipped, while failed method calls are logged.
		await daemon.sendActiveLocationForTest({ textDocument: undefined, selections: [] });
		await daemon.sendWorkspaceFoldersForTest([]);
		assert.ok(
			!logMessages.some((m) => m.includes("Failed to send active location")),
			`active-location was not silently skipped: ${logMessages.join(" | ")}`,
		);
		assert.ok(
			logMessages.some((m) => m.includes("Failed to call FileSystem.setIDEWorkspaceRoots")),
			`workspace-folders failure was not logged: ${logMessages.join(" | ")}`,
		);
		assert.equal(sendSpy.callCount, 0, "a send reached the non-OPEN socket");
	});

	it("resolves connected when disposed before connecting", async () => {
		// This test disposes before the process connects, so stub spawning
		// rather than racing against a real OS ENOENT error.
		ChildProcessSpawnStub.dartToolingDaemon({ manual: true });
		const daemon = new DartToolingDaemon(
			privateApi.logger,
			{ dart: "does-not-exist", dartSdkIsFromFlutter: false, isPreReleaseSdk: false },
			privateApi.dartCapabilities,
			undefined,
			[],
			1000,
			() => ({}),
			async () => { },
		);
		defer("Dispose daemon", () => daemon.dispose());
		daemon.dispose();
		// `connected` must settle even if dispose runs before the socket opened,
		// so continuations don't wait forever.
		assert.equal(await daemon.connected, undefined);
	});

	it("settles dtdUri and connected and prompts to reload when process fails to spawn asynchronously", async () => {
		const tempFolder = getRandomTempFolder();
		const missingWorkingDirectory = path.join(tempFolder, "missing_folder");
		const reloadPrompts: string[] = [];

		const daemon = new DartToolingDaemon(
			privateApi.logger,
			privateApi.workspaceContext.sdks,
			privateApi.dartCapabilities,
			missingWorkingDirectory,
			[],
			1000,
			() => ({}),
			(_logger, options) => {
				if (options.prompt)
					reloadPrompts.push(options.prompt);
				return Promise.resolve();
			},
		);
		defer("Dispose daemon", () => daemon.dispose());

		assert.equal(await daemon.dtdUri, undefined);
		assert.equal(await daemon.connected, undefined);
		await waitForResult(() => reloadPrompts.length === 1, "promptToReloadExtension was not called");
		assert.deepStrictEqual(reloadPrompts, ["The Dart Tooling Daemon process failed to start."]);
	});

	it("getVmServices forwards includeOtherDtds and secret and handles errors/disposal", async () => {
		const server = new ws.WebSocketServer({ host: "127.0.0.1", port: 0 });
		await new Promise<void>((resolve) => server.once("listening", resolve));
		const serverAddress = server.address() as net.AddressInfo;
		const socket = new ws.WebSocket(`ws://127.0.0.1:${serverAddress.port}`, { followRedirects: false });
		await new Promise<void>((resolve) => socket.once("open", resolve));
		defer("Close WebSocket client and server", () => {
			socket.terminate();
			for (const client of server.clients)
				client.terminate();
			return new Promise<void>((resolve) => server.close(() => resolve()));
		});

		// Stub spawning so the isolated daemon does not race against a real OS
		// ENOENT error while testing RPC behavior.
		ChildProcessSpawnStub.dartToolingDaemon({ manual: true });
		const daemon = new TestDartToolingDaemon(
			privateApi.logger,
			{ dart: "does-not-exist", dartSdkIsFromFlutter: false, isPreReleaseSdk: false },
			privateApi.dartCapabilities,
			undefined,
			[],
			1000,
			() => ({}),
			async () => { },
		);
		defer("Dispose daemon", () => daemon.dispose());
		daemon.setConnectionForTest(socket, "test-dtd-secret");

		const discovered: VmServiceInfo[] = [
			{
				ideName: "Visual Studio Code",
				name: "bin/main.dart",
				uri: "ws://127.0.0.1:8123/abc=/ws",
				workingDirectory: helloWorldFolder.toString(),
				workspaceRoots: [helloWorldFolder.toString()],
			},
		];
		const callMethod = sb.stub(daemon, "callMethod");
		callMethod.resolves({ type: "VmServicesResponse", vmServices: discovered });

		const localResult = await daemon.getVmServices(false);
		assert.deepStrictEqual(localResult, discovered);
		assert.ok(callMethod.calledOnceWithExactly(ServiceMethod.getVmServices, undefined));

		callMethod.resetHistory();
		const crossDtdResult = await daemon.getVmServices(true);
		assert.deepStrictEqual(crossDtdResult, discovered);
		assert.ok(callMethod.calledOnceWithExactly(ServiceMethod.getVmServices, {
			includeOtherDtds: true,
			secret: "test-dtd-secret",
		}));

		const logMessages: string[] = [];
		const logListener = privateApi.logger.onLog((msg: LogMessage) => logMessages.push(msg.message));
		defer("Dispose log listener", () => logListener.dispose());

		callMethod.resetHistory();
		callMethod.rejects(new Error("RPC failed"));
		assert.equal(await daemon.getVmServices(true), undefined);
		assert.ok(logMessages.some((m) => m.includes(`Failed to call ${ServiceMethod.getVmServices}`)));

		callMethod.resetHistory();
		daemon.dispose();
		assert.equal(await daemon.getVmServices(true), undefined);
		assert.equal(callMethod.called, false);
	});

	function triggerDebugSessionEvents(id = "dtd-listener-test-session") {
		const session = startFakeDebugSession({ debuggerType: DebuggerType.Dart, id });
		privateApi.debugCommands.handleDebugSessionCustomEvent({ body: {}, event: "flutter.appStarted", session });
		privateApi.debugCommands.handleDebugSessionEnd(session);
	}

	it("skips registerServices and leaves no debug listeners when WebSocket fails before opening", async () => {
		const { wsUri } = await startClosingTcpServer();
		const logMessages = captureLogMessages();
		const unhandledRejections = captureUnhandledRejections();

		const testDaemon = await startFakeDtdProcess(wsUri);
		const registerServiceSpy = sb.spy(testDaemon.daemon, "registerService");
		const sendEventSpy = sb.spy(testDaemon.daemon, "sendEvent");

		assert.equal(await testDaemon.daemon.connected, undefined);
		// Allow constructor `.connected.then(...)` continuation and catch handler to settle.
		await Promise.resolve();

		assert.equal(registerServiceSpy.called, false);
		assert.ok(
			!logMessages.some((m) => m.includes("Unable to call registerService")),
			`registerService error was logged: ${logMessages.join(" | ")}`,
		);

		triggerDebugSessionEvents();
		await delay(1);

		assert.equal(sendEventSpy.called, false);
		assert.deepStrictEqual(unhandledRejections, []);
		assert.ok(
			!logMessages.some((m) => m.includes("Unable to send event")),
			`sendEvent error was logged: ${logMessages.join(" | ")}`,
		);
	});

	it("disposes debug listeners when WebSocket closes after opening", async () => {
		const { closeAllSockets, wsUri } = await startMockDtdWebSocketServer();
		const logMessages = captureLogMessages();
		const unhandledRejections = captureUnhandledRejections();

		const testDaemon = await startFakeDtdProcess(wsUri);
		const registerServiceSpy = sb.spy(testDaemon.daemon, "registerService");
		const sendEventSpy = sb.spy(testDaemon.daemon, "sendEvent");

		assert.ok(await testDaemon.daemon.connected);
		await waitForResult(() => registerServiceSpy.callCount >= 6, "Editor services were not registered");
		await Promise.all(registerServiceSpy.returnValues);

		// Verify listeners are active while connected (ignoring any debounced activeLocationChanged).
		triggerDebugSessionEvents("dtd-listener-test-session-before-close");
		assert.deepStrictEqual(getNonLocationEventKinds(sendEventSpy), [
			EventKind.debugSessionStarted,
			EventKind.debugSessionChanged,
			EventKind.debugSessionStopped,
		]);
		sendEventSpy.resetHistory();

		closeAllSockets();
		await waitForResult(() => logMessages.some((m) => m.includes("DTD WebSocket connection closed")), "WebSocket close was not handled");

		triggerDebugSessionEvents("dtd-listener-test-session-after-close");
		await delay(1);
		assert.deepStrictEqual(getNonLocationEventKinds(sendEventSpy), []);
		assert.deepStrictEqual(unhandledRejections, []);
	});

	it("does not leak debug listeners when WebSocket closes mid-registration", async () => {
		const { wsUri } = await startMockDtdWebSocketServer((socket, msg) => {
			if (msg.method === ServiceMethod.registerService)
				socket.terminate();
			else
				sendDtdSuccess(socket, msg.id);
		});
		const logMessages = captureLogMessages();
		const unhandledRejections = captureUnhandledRejections();

		const testDaemon = await startFakeDtdProcess(wsUri);
		const registerServiceSpy = sb.spy(testDaemon.daemon, "registerService");
		const sendEventSpy = sb.spy(testDaemon.daemon, "sendEvent");

		assert.ok(await testDaemon.daemon.connected);
		await waitForResult(() => registerServiceSpy.callCount >= 6, "registerService calls were not started");
		const results = await Promise.allSettled(registerServiceSpy.returnValues);
		assert.ok(results.some((r) => r.status === "rejected"), "Expected at least one registerService call to reject");
		await waitForResult(() => logMessages.some((m) => m.includes("DTD WebSocket connection closed")), "WebSocket close was not handled");

		triggerDebugSessionEvents();
		await delay(1);
		assert.deepStrictEqual(getNonLocationEventKinds(sendEventSpy), []);
		assert.deepStrictEqual(unhandledRejections, []);
	});

	it("does not leak debug listeners when EditorServices.register fails", async () => {
		const { wsUri } = await startMockDtdWebSocketServer((socket, msg) => {
			if (msg.method === ServiceMethod.registerService && msg.params?.method === "hotReload")
				socket.send(JSON.stringify({ id: msg.id, jsonrpc: "2.0", error: { code: -32000, message: "Registration failed" } }));
			else
				sendDtdSuccess(socket, msg.id);
		});
		const logMessages = captureLogMessages();
		const unhandledRejections = captureUnhandledRejections();

		const testDaemon = await startFakeDtdProcess(wsUri);
		const registerServiceSpy = sb.spy(testDaemon.daemon, "registerService");
		const sendEventSpy = sb.spy(testDaemon.daemon, "sendEvent");

		assert.ok(await testDaemon.daemon.connected);
		await waitForResult(() => registerServiceSpy.callCount >= 6, "registerService calls were not started");
		const results = await Promise.allSettled(registerServiceSpy.returnValues);
		assert.ok(results.some((r) => r.status === "rejected"), "Expected registerService call to reject");
		await waitForResult(() => logMessages.some((m) => m.includes("Registration failed")), "Registration failure was not logged");

		triggerDebugSessionEvents();
		await delay(1);
		assert.deepStrictEqual(getNonLocationEventKinds(sendEventSpy), []);
		assert.deepStrictEqual(unhandledRejections, []);
	});

	it("copies the DTD URI via dart.copyDtdUri and falls back when unavailable", async () => {
		const originalClipboard = await vs.env.clipboard.readText();
		defer("Restore clipboard", () => vs.env.clipboard.writeText(originalClipboard));
		await vs.env.clipboard.writeText("");

		const daemon = privateApi.toolingDaemon;
		assert.ok(daemon);
		await daemon.connected;

		const expectedUri = await daemon.dtdUri;
		assert.ok(expectedUri);

		await vs.commands.executeCommand("dart.copyDtdUri");
		assert.equal(await vs.env.clipboard.readText(), expectedUri);

		sb.stub(daemon, "dtdUri").get(() => Promise.resolve(undefined));
		await vs.env.clipboard.writeText("");
		await vs.commands.executeCommand("dart.copyDtdUri");
		assert.equal(await vs.env.clipboard.readText(), "<dtd not available>");
	});

	it("serves Editor.getDebugSessions and emits debug session lifecycle events", async () => {
		const daemon = privateApi.toolingDaemon;
		assert.ok(daemon);
		await daemon.connected;
		await waitForResult(
			() => daemon.registeredServiceMethods.has(ServiceMethod.editorGetDebugSessions),
			"Editor.getDebugSessions was not registered",
		);

		const editorStream = await listenToEditorStream(daemon);
		const startedEvents = editorStream.collect<DebugSessionStartedEvent>(EventKind.debugSessionStarted);
		const changedEvents = editorStream.collect<DebugSessionChangedEvent>(EventKind.debugSessionChanged);
		const stoppedEvents = editorStream.collect<DebugSessionStoppedEvent>(EventKind.debugSessionStopped);

		const sessionId = "dtd-debug-session-lifecycle";
		const session = startFakeDebugSession({
			debuggerType: DebuggerType.Flutter,
			id: sessionId,
			name: "DTD Lifecycle Session",
		});

		await waitForResult(
			() => startedEvents.some((event) => event.debugSession.id === sessionId),
			"debugSessionStarted event was not sent to the daemon",
		);
		const startedEvent = startedEvents.find((event) => event.debugSession.id === sessionId);
		assert.ok(startedEvent);
		assert.equal(startedEvent.debugSession.debuggerType, "Flutter");
		assert.equal(startedEvent.debugSession.id, sessionId);
		assert.equal(startedEvent.debugSession.name, "DTD Lifecycle Session");

		const initialSessions = await daemon.callMethod(ServiceMethod.editorGetDebugSessions) as GetDebugSessionsResult;
		assert.equal(initialSessions.type, "GetDebugSessionsResult");
		const initialEntry = initialSessions.debugSessions.find((s) => s.id === sessionId);
		assert.ok(initialEntry);
		assert.equal(initialEntry.debuggerType, "Flutter");
		assert.equal(initialEntry.name, "DTD Lifecycle Session");
		assert.equal(initialEntry.flutterMode, undefined);
		assert.equal(initialEntry.flutterDeviceId, undefined);

		privateApi.debugCommands.handleDebugSessionCustomEvent({
			body: { deviceId: "chrome", mode: "debug", supportsRestart: true },
			event: "flutter.appStart",
			session,
		});

		await waitForResult(
			() => changedEvents.some((event) => event.debugSession.id === sessionId && event.debugSession.flutterMode === "debug" && event.debugSession.flutterDeviceId === "chrome"),
			"debugSessionChanged event was not sent to the daemon",
		);
		const updatedSessions = await daemon.callMethod(ServiceMethod.editorGetDebugSessions) as GetDebugSessionsResult;
		const updatedEntry = updatedSessions.debugSessions.find((s) => s.id === sessionId);
		assert.ok(updatedEntry);
		assert.equal(updatedEntry.flutterMode, "debug");
		assert.equal(updatedEntry.flutterDeviceId, "chrome");

		privateApi.debugCommands.handleDebugSessionEnd(session);
		await waitForResult(
			() => stoppedEvents.some((event) => event.debugSessionId === sessionId),
			"debugSessionStopped event was not sent to the daemon",
		);
		const finalSessions = await daemon.callMethod(ServiceMethod.editorGetDebugSessions) as GetDebugSessionsResult;
		assert.equal(finalSessions.debugSessions.some((s) => s.id === sessionId), false);
	});

	it("forwards exposed VM Service URIs and logs exposeUrl failures without registering", async function () {
		if (!privateApi.dartCapabilities.supportsDtdRegisterVmService)
			this.skip();

		const daemon = privateApi.toolingDaemon;
		assert.ok(daemon);
		await daemon.connected;
		await waitForResult(
			() => daemon.registeredServiceMethods.has(ServiceMethod.registerVmService),
			"ConnectedApp.registerVmService was not registered",
		);
		// Flush setUpVmServiceRegistrations()'s await on debugCommandsCompleter.promise so listeners are attached.
		await Promise.resolve();

		const errorSpy = sb.spy(privateApi.logger, "error");
		const callMethodStub = sb.stub(daemon, "callMethod").callThrough();
		const registerStub = callMethodStub.withArgs(ServiceMethod.registerVmService, sinon.match.any).resolves({ type: "Success" });
		const unregisterStub = callMethodStub.withArgs(ServiceMethod.unregisterVmService, sinon.match.any).resolves({ type: "Success" });

		// Sub-case A: exposeUrl rejects, so registerVmService must not be called.
		const exposeUrlStub = sb.stub(privateApi.envUtils, "exposeUrl").rejects(new Error("port forwarding unavailable"));
		const failSession = startFakeDebugSession({
			debuggerType: DebuggerType.DartTest,
			id: "dtd-vm-expose-fail",
			name: "Expose Fail Session",
		});
		const failUri = "ws://127.0.0.1:41001/fail=/ws";
		privateApi.debugCommands.handleDebugSessionCustomEvent({
			body: { vmServiceUri: failUri },
			event: "dart.debuggerUris",
			session: failSession,
		});

		await waitForResult(
			() => errorSpy.getCalls().some((call) => String(call.args[0]).includes(`Failed to expose VM Service URI ${failUri}`)),
			"exposeUrl failure was not logged",
		);
		assert.equal(registerStub.called, false);

		// End failSession while callMethod is still stubbed so deferred cleanup does not hit the real DTD.
		privateApi.debugCommands.handleDebugSessionEnd(failSession);
		await waitForResult(() => unregisterStub.called, "unregisterVmService was not called on session end");
		unregisterStub.resetHistory();

		// Sub-case B: exposeUrl rewrites the VM Service URI, so registerVmService includes exposedUri.
		exposeUrlStub.resolves("https://remote.example/vm-service");
		const rewriteSession = startFakeDebugSession({
			debuggerType: DebuggerType.DartTest,
			id: "dtd-vm-expose-rewrite",
			name: "Expose Rewrite Session",
		});
		const rewriteUri = "ws://127.0.0.1:41002/ok=/ws";
		privateApi.debugCommands.handleDebugSessionCustomEvent({
			body: { vmServiceUri: rewriteUri },
			event: "dart.debuggerUris",
			session: rewriteSession,
		});

		await waitForResult(() => registerStub.calledOnce, "registerVmService was not called with exposed URI");
		const registerParams = registerStub.firstCall.args[1] as RegisterVmServiceParams;
		assert.equal(registerParams.exposedUri, "https://remote.example/vm-service");
		assert.equal(registerParams.name, "Expose Rewrite Session");
		assert.equal(registerParams.uri, rewriteUri);
		assert.equal(typeof registerParams.secret, "string");
		assert.ok(registerParams.secret.length > 0);

		privateApi.debugCommands.handleDebugSessionEnd(rewriteSession);
		await waitForResult(() => unregisterStub.calledOnce, "unregisterVmService was not called for rewritten URI session");
		const unregisterParams = unregisterStub.firstCall.args[1] as UnregisterVmServiceParams;
		assert.equal(unregisterParams.uri, rewriteUri);
		assert.equal(typeof unregisterParams.secret, "string");
	});

	it("clears active location textDocument when a non-file editor becomes active", async function () {
		if (!privateApi.dartCapabilities.supportsLspOverDtd)
			this.skip();

		await setConfigForTest("dart", "dtdEditorActiveLocationDelay", 1);

		const daemon = privateApi.toolingDaemon;
		assert.ok(daemon);
		await daemon.connected;
		await waitForResult(
			() => daemon.registeredServiceMethods.has(ServiceMethod.editorGetActiveLocation),
			"Editor.getActiveLocation was not registered",
		);

		// Use closeAllEditors directly because closeAllOpenFiles() returns early when no file: editor is visible.
		defer("Close open editors", () => vs.commands.executeCommand("workbench.action.closeAllEditors"));

		await openFile(helloWorldMainFile);
		await waitForResult(
			async () => {
				const loc = await daemon.callMethod(ServiceMethod.editorGetActiveLocation);
				return loc.textDocument !== undefined && fsPath(vs.Uri.parse(loc.textDocument.uri)) === fsPath(helloWorldMainFile);
			},
			"Active location did not update to helloWorldMainFile",
		);

		const untitledDoc = await vs.workspace.openTextDocument({ language: "dart" });
		await vs.window.showTextDocument(untitledDoc);

		let location: ActiveLocation | undefined;
		await waitForResult(
			async () => {
				location = await daemon.callMethod(ServiceMethod.editorGetActiveLocation);
				return location.textDocument === undefined;
			},
			"Active location textDocument was not cleared for untitled editor",
		);
		assert.equal(location?.textDocument, undefined);
		assert.ok((location?.selections.length ?? 0) >= 1);
	});
});

function simplify(e: ActiveLocation) {
	return {
		filePath: fsPath(vs.Uri.parse(e.textDocument!.uri)),
		selections: e.selections
	};
}

async function assertDtdInvalidParams(promise: Promise<unknown>, pattern = /Invalid/) {
	await assert.rejects(
		promise,
		(e: unknown) => {
			const error = e as { code?: number; message?: string } | undefined;
			return error?.code === DtdErrorCode.invalidParams && typeof error.message === "string" && pattern.test(error.message);
		},
	);
}

class TestDartToolingDaemon extends DartToolingDaemon {
	public get hasConnection(): boolean {
		return this.connection !== undefined;
	}

	public terminateSocketForTest(): void {
		this.connection?.socket.terminate();
	}

	public setConnectionForTest(socket: ws.WebSocket, dtdSecret = ""): void {
		// Swallow "error" events like the real error handler in connect() would,
		// otherwise closing a CONNECTING socket produces an uncaught error event.
		socket.on("error", () => { });
		this.connection = { dtdSecret, dtdUri: "ws://127.0.0.1", socket };
		// A connection exists, so anything awaiting `connected` should proceed
		// (the real connect() resolves this when the socket opens).
		this.connectedCompleter.resolve(this.connection);
	}

	public sendWorkspaceFoldersForTest(workspaceFolderUris: string[]): Promise<void> {
		return this.sendWorkspaceFolders(workspaceFolderUris);
	}

	public sendActiveLocationForTest(activeLocation: ActiveLocation): Promise<void> {
		return this.sendActiveLocation(activeLocation);
	}
}
