import { strict as assert } from "assert";
import * as os from "os";
import * as path from "path";
import * as sinon from "sinon";
import * as vs from "vscode";
import { restartReasonSave } from "../../shared/constants";
import { fsPath } from "../../shared/utils/fs";
import { activateWithoutAnalysis, defer, helloWorldFolder, helloWorldMainFile, privateApi, sb, setConfigForTest, waitForResult } from "../helpers";

type HotReloadOnSaveSetting = "never" | "manual" | "manualIfDirty" | "all" | "allIfDirty";

describe("HotReloadOnSaveHandler", () => {
	it("creates and disposes the **/*.dart watcher lazily based on dart.previewHotReloadOnSaveWatcher", async () => {
		await activateWithoutAnalysis();
		assert.ok(privateApi.hotReloadOnSaveHandler);
		assert.equal(privateApi.hotReloadOnSaveHandler.hasFileSystemWatcher, false);

		const disposeSpies: sinon.SinonSpy[] = [];
		const createWatcherStub = sb.stub(vs.workspace, "createFileSystemWatcher");
		createWatcherStub.callsFake((...args) => {
			const watcher = createWatcherStub.wrappedMethod.apply(vs.workspace, args);
			if (args[0] === "**/*.dart")
				disposeSpies.push(sb.spy(watcher, "dispose"));
			return watcher;
		});

		await setConfigForTest("dart", "previewHotReloadOnSaveWatcher", true);
		await waitForResult(() => createWatcherStub.withArgs("**/*.dart").calledOnce);
		assert.equal(privateApi.hotReloadOnSaveHandler.hasFileSystemWatcher, true);
		assert.equal(disposeSpies.length, 1);
		assert.equal(disposeSpies[0].called, false);

		await vs.workspace.getConfiguration("dart").update("previewHotReloadOnSaveWatcher", false, vs.ConfigurationTarget.Global);
		await waitForResult(() => disposeSpies[0].calledOnce);
		assert.equal(privateApi.hotReloadOnSaveHandler.hasFileSystemWatcher, false);
	});

	describe("unit tests", () => {
		beforeEach("activate without analysis", () => activateWithoutAnalysis(null));

		function createHarness(options?: {
			hotReloadOnSave?: HotReloadOnSaveSetting;
			flutterHotReloadOnSave?: HotReloadOnSaveSetting;
			previewHotReloadOnSaveWatcher?: boolean;
		}) {
			const clock = sb.useFakeTimers({ shouldClearNativeTimers: true, toFake: ["setTimeout", "clearTimeout"] });
			defer("Restore fake timers", () => clock.restore());

			const onWillSaveEmitter = new vs.EventEmitter<vs.TextDocumentWillSaveEvent>();
			const onDidSaveEmitter = new vs.EventEmitter<vs.TextDocument>();
			const onDidChangeConfigEmitter = new vs.EventEmitter<vs.ConfigurationChangeEvent>();
			const watcherChangeEmitter = new vs.EventEmitter<vs.Uri>();
			const watcherCreateEmitter = new vs.EventEmitter<vs.Uri>();
			const watcherDeleteEmitter = new vs.EventEmitter<vs.Uri>();
			defer("Dispose test emitters", () => {
				onWillSaveEmitter.dispose();
				onDidSaveEmitter.dispose();
				onDidChangeConfigEmitter.dispose();
				watcherChangeEmitter.dispose();
				watcherCreateEmitter.dispose();
				watcherDeleteEmitter.dispose();
			});

			sb.stub(vs.workspace, "onWillSaveTextDocument").callsFake(onWillSaveEmitter.event);
			sb.stub(vs.workspace, "onDidSaveTextDocument").callsFake(onDidSaveEmitter.event);
			sb.stub(vs.workspace, "onDidChangeConfiguration").callsFake(onDidChangeConfigEmitter.event);

			const watcherDisposeSpy = sb.spy();
			const fakeWatcher: vs.FileSystemWatcher = {
				dispose: watcherDisposeSpy,
				ignoreChangeEvents: false,
				ignoreCreateEvents: false,
				ignoreDeleteEvents: false,
				onDidChange: watcherChangeEmitter.event,
				onDidCreate: watcherCreateEmitter.event,
				onDidDelete: watcherDeleteEmitter.event,
			};
			const createWatcherStub = sb.stub(vs.workspace, "createFileSystemWatcher").returns(fakeWatcher);

			const state = {
				flutterHotReloadOnSave: options?.flutterHotReloadOnSave ?? "never",
				hotReloadOnSave: options?.hotReloadOnSave ?? "never",
				previewHotReloadOnSaveWatcher: options?.previewHotReloadOnSaveWatcher ?? false,
			};
			sb.stub(privateApi.config, "hotReloadOnSave").get(() => state.hotReloadOnSave);
			sb.stub(privateApi.config, "flutterHotReloadOnSave").get(() => state.flutterHotReloadOnSave);
			sb.stub(privateApi.config, "previewHotReloadOnSaveWatcher").get(() => state.previewHotReloadOnSaveWatcher);

			let diagnostics: vs.Diagnostic[] = [];
			sb.stub(vs.languages, "getDiagnostics").callsFake(((resource?: vs.Uri) => resource ? diagnostics : []) as typeof vs.languages.getDiagnostics);

			const executeCommand = sb.stub(vs.commands, "executeCommand").callThrough();
			const hotReloadCommand = executeCommand.withArgs("dart.hotReload", sinon.match.any).resolves();

			assert.ok(privateApi.createHotReloadOnSaveHandler);
			const handler = privateApi.createHotReloadOnSaveHandler();
			defer("Dispose HotReloadOnSaveHandler", () => handler.dispose());

			return {
				clock,
				createWatcherStub,
				fireSave: (doc: vs.TextDocument, reason = vs.TextDocumentSaveReason.Manual) => {
					onWillSaveEmitter.fire({ document: doc, reason, waitUntil: () => undefined });
					onDidSaveEmitter.fire(doc);
				},
				handler,
				hotReloadCommand,
				onDidChangeConfigEmitter,
				onDidSaveEmitter,
				onWillSaveEmitter,
				setDiagnostics: (diags: vs.Diagnostic[]) => { diagnostics = diags; },
				state,
				watcherChangeEmitter,
				watcherCreateEmitter,
				watcherDisposeSpy,
			};
		}

		function fakeDocument(uri: vs.Uri, { isDirty = true, isUntitled = false } = {}): vs.TextDocument {
			return { isDirty, isUntitled, uri } as unknown as vs.TextDocument;
		}

		it("debounces Dart and Flutter reloads separately and collapses rapid saves", () => {
			const { clock, fireSave, hotReloadCommand } = createHarness({
				flutterHotReloadOnSave: "manual",
				hotReloadOnSave: "manual",
			});

			const doc = fakeDocument(helloWorldMainFile);
			fireSave(doc);
			clock.tick(5);
			fireSave(doc);

			// Second save at t=5 resets Flutter's 10ms timer (due at t=15) and Dart's 200ms timer (due at t=205).
			clock.tick(9);
			assert.equal(hotReloadCommand.callCount, 0);

			clock.tick(1);
			assert.equal(hotReloadCommand.callCount, 1);
			assert.deepEqual(hotReloadCommand.firstCall.args, ["dart.hotReload", {
				debounce: true,
				onlyFlutter: true,
				reason: restartReasonSave,
			}]);

			clock.tick(189);
			assert.equal(hotReloadCommand.callCount, 1);

			clock.tick(1);
			assert.equal(hotReloadCommand.callCount, 2);
			assert.deepEqual(hotReloadCommand.secondCall.args, ["dart.hotReload", {
				onlyDart: true,
				reason: restartReasonSave,
			}]);
		});

		it("respects hotReloadOnSave modes for manual vs auto-saves and dirty vs clean documents", () => {
			const { clock, fireSave, hotReloadCommand, onDidSaveEmitter, onWillSaveEmitter, state } = createHarness();

			const cases: Array<{ setting: HotReloadOnSaveSetting; reason: vs.TextDocumentSaveReason; isDirty: boolean; expectedReload: boolean }> = [
				{ expectedReload: false, isDirty: true, reason: vs.TextDocumentSaveReason.Manual, setting: "never" },
				{ expectedReload: false, isDirty: true, reason: vs.TextDocumentSaveReason.FocusOut, setting: "manual" },
				{ expectedReload: false, isDirty: true, reason: vs.TextDocumentSaveReason.AfterDelay, setting: "manual" },
				{ expectedReload: true, isDirty: false, reason: vs.TextDocumentSaveReason.Manual, setting: "manual" },
				{ expectedReload: false, isDirty: false, reason: vs.TextDocumentSaveReason.Manual, setting: "manualIfDirty" },
				{ expectedReload: false, isDirty: true, reason: vs.TextDocumentSaveReason.AfterDelay, setting: "manualIfDirty" },
				{ expectedReload: true, isDirty: true, reason: vs.TextDocumentSaveReason.Manual, setting: "manualIfDirty" },
				{ expectedReload: false, isDirty: false, reason: vs.TextDocumentSaveReason.AfterDelay, setting: "allIfDirty" },
				{ expectedReload: true, isDirty: true, reason: vs.TextDocumentSaveReason.AfterDelay, setting: "allIfDirty" },
				{ expectedReload: true, isDirty: false, reason: vs.TextDocumentSaveReason.FocusOut, setting: "all" },
			];

			for (const c of cases) {
				hotReloadCommand.resetHistory();
				state.hotReloadOnSave = c.setting;
				fireSave(fakeDocument(helloWorldMainFile, { isDirty: c.isDirty }), c.reason);
				clock.tick(200);
				assert.equal(
					hotReloadCommand.callCount,
					c.expectedReload ? 1 : 0,
					`Expected ${c.expectedReload ? "reload" : "no reload"} for setting=${c.setting}, reason=${c.reason}, isDirty=${c.isDirty}`,
				);
			}

			// Multi-file save: dirty flag accumulates across onWillSave events and resets on triggerReload.
			hotReloadCommand.resetHistory();
			state.hotReloadOnSave = "manualIfDirty";
			onWillSaveEmitter.fire({ document: fakeDocument(helloWorldMainFile, { isDirty: true }), reason: vs.TextDocumentSaveReason.Manual, waitUntil: () => undefined });
			onWillSaveEmitter.fire({ document: fakeDocument(helloWorldMainFile, { isDirty: false }), reason: vs.TextDocumentSaveReason.Manual, waitUntil: () => undefined });
			onDidSaveEmitter.fire(fakeDocument(helloWorldMainFile, { isDirty: false }));
			clock.tick(200);
			assert.equal(hotReloadCommand.callCount, 1);

			fireSave(fakeDocument(helloWorldMainFile, { isDirty: false }));
			clock.tick(200);
			assert.equal(hotReloadCommand.callCount, 1);
		});

		it("skips hot reload when the saved file has Dart errors, but reloads for warnings and non-Dart errors", () => {
			const { clock, fireSave, hotReloadCommand, setDiagnostics } = createHarness({
				flutterHotReloadOnSave: "manual",
				hotReloadOnSave: "manual",
			});

			const range = new vs.Range(0, 0, 0, 1);
			const dartError = new vs.Diagnostic(range, "Dart error", vs.DiagnosticSeverity.Error);
			dartError.source = "dart";
			setDiagnostics([dartError]);

			fireSave(fakeDocument(helloWorldMainFile));
			clock.tick(200);
			assert.equal(hotReloadCommand.callCount, 0);

			const dartWarning = new vs.Diagnostic(range, "Dart warning", vs.DiagnosticSeverity.Warning);
			dartWarning.source = "dart";
			const otherError = new vs.Diagnostic(range, "Other error", vs.DiagnosticSeverity.Error);
			otherError.source = "other";
			setDiagnostics([dartWarning, otherError]);

			fireSave(fakeDocument(helloWorldMainFile));
			clock.tick(200);
			assert.equal(hotReloadCommand.callCount, 2);
		});

		it("ignores files inside .dart_tool, outside the workspace, untitled files, and non-reloadable files", () => {
			const { clock, fireSave, hotReloadCommand, onWillSaveEmitter, state } = createHarness({
				flutterHotReloadOnSave: "all",
				hotReloadOnSave: "all",
			});

			const dartToolUri = vs.Uri.file(path.join(fsPath(helloWorldFolder), ".dart_tool", "generated.dart"));
			const outsideWorkspaceUri = vs.Uri.file(path.join(os.tmpdir(), "dart_code_outside_workspace.dart"));
			const nonReloadableUri = vs.Uri.file(path.join(fsPath(helloWorldFolder), "README.txt"));

			fireSave(fakeDocument(dartToolUri));
			fireSave(fakeDocument(outsideWorkspaceUri));
			fireSave(fakeDocument(helloWorldMainFile, { isUntitled: true }));
			fireSave(fakeDocument(nonReloadableUri));
			clock.tick(200);
			assert.equal(hotReloadCommand.callCount, 0);

			// Ignored files during onWillSave must not leak dirty state to subsequent clean Dart saves.
			state.hotReloadOnSave = "manualIfDirty";
			state.flutterHotReloadOnSave = "never";
			onWillSaveEmitter.fire({
				document: fakeDocument(nonReloadableUri, { isDirty: true }),
				reason: vs.TextDocumentSaveReason.AfterDelay,
				waitUntil: () => undefined,
			});
			fireSave(fakeDocument(helloWorldMainFile, { isDirty: false }));
			clock.tick(200);
			assert.equal(hotReloadCommand.callCount, 0);
		});

		it("uses the file system watcher when previewHotReloadOnSaveWatcher is enabled and ignores queued events after disable", () => {
			const {
				clock,
				createWatcherStub,
				fireSave,
				handler,
				hotReloadCommand,
				onDidChangeConfigEmitter,
				state,
				watcherChangeEmitter,
				watcherCreateEmitter,
				watcherDisposeSpy,
			} = createHarness({
				flutterHotReloadOnSave: "all",
				hotReloadOnSave: "all",
				previewHotReloadOnSaveWatcher: true,
			});

			assert.ok(createWatcherStub.calledOnceWithExactly("**/*.dart"));
			assert.equal(handler.hasFileSystemWatcher, true);

			// Unrelated config change or redundant update when watcher already exists should be a no-op.
			onDidChangeConfigEmitter.fire({ affectsConfiguration: (section) => section === "dart.otherSetting" });
			onDidChangeConfigEmitter.fire({ affectsConfiguration: (section) => section === "dart.previewHotReloadOnSaveWatcher" });
			assert.equal(createWatcherStub.callCount, 1);
			assert.equal(watcherDisposeSpy.called, false);

			// TextDocument save events are skipped when watcher mode is active.
			fireSave(fakeDocument(helloWorldMainFile));
			clock.tick(200);
			assert.equal(hotReloadCommand.callCount, 0);

			watcherChangeEmitter.fire(helloWorldMainFile);
			clock.tick(200);
			assert.equal(hotReloadCommand.callCount, 2);

			watcherCreateEmitter.fire(helloWorldMainFile);
			clock.tick(200);
			assert.equal(hotReloadCommand.callCount, 4);

			// Queued watcher events arriving after the setting flips off are ignored even before disposal.
			state.previewHotReloadOnSaveWatcher = false;
			watcherChangeEmitter.fire(helloWorldMainFile);
			clock.tick(200);
			assert.equal(hotReloadCommand.callCount, 4);

			onDidChangeConfigEmitter.fire({ affectsConfiguration: (section) => section === "dart.previewHotReloadOnSaveWatcher" });
			assert.equal(watcherDisposeSpy.calledOnce, true);
			assert.equal(handler.hasFileSystemWatcher, false);
		});

		it("cancels pending reload timers when disposed", () => {
			const { clock, fireSave, handler, hotReloadCommand } = createHarness({
				flutterHotReloadOnSave: "manual",
				hotReloadOnSave: "manual",
			});

			fireSave(fakeDocument(helloWorldMainFile));
			handler.dispose();
			clock.tick(250);
			assert.equal(hotReloadCommand.callCount, 0);
		});
	});
});
