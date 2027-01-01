import { strict as assert } from "assert";
import * as fs from "fs";
import * as path from "path";
import * as sinon from "sinon";
import { CancellationTokenSource, ConfigurationTarget, DebugAdapterTrackerFactory, Disposable, Range, TelemetryLogger, commands, debug, env, languages, workspace } from "vscode";
import * as ls from "vscode-languageclient";
import { Outline } from "../../shared/analysis/lsp/custom_protocol";
import { ExtensionRestartReason, isWin } from "../../shared/constants";
import { PublicSdks } from "../../shared/vscode/extension_api";
import { fsPath } from "../../shared/utils/fs";
import { activate, activateWithoutAnalysis, defer, delay, extApi, getRandomTempFolder, helloWorldExampleSubFolder, helloWorldFolder, helloWorldMainFile, privateApi, sb, setConfigForTest, waitForResult } from "../helpers";

describe("extension api", () => {
	it("provides the DTD Uri and notifies of changes", async () => {
		await activateWithoutAnalysis();
		await waitForResult(() => !!extApi.dtdUri);

		let didChange = false;
		const sub = extApi.onDtdUriChanged(() => didChange = true);
		defer("Dispose subscription", () => sub.dispose());
		await commands.executeCommand("_dart.reloadExtension", ExtensionRestartReason.Test);
		await waitForResult(() => didChange);
	});

	it("provides the Dart SDK and notifies of changes", async () => {
		await activateWithoutAnalysis();
		assert.ok(extApi.sdks.dart);

		let didChange = false;
		const sub = extApi.onSdksChanged(() => didChange = true);
		defer("Dispose subscription", () => sub.dispose());
		await commands.executeCommand("_dart.reloadExtension", ExtensionRestartReason.Test);
		await waitForResult(() => didChange);
	});

	it("coalesces overlapping extension reloads and disposes subscriptions without breaking the analyzer", async () => {
		await activateWithoutAnalysis();
		const initialAnalyzer = privateApi.analyzer;
		const warnSpy = sb.spy(privateApi.logger, "warn");
		const realRegisterDocumentLinkProvider = languages.registerDocumentLinkProvider.bind(languages);
		const linkProviderDisposeCounts: number[] = [];
		sb.stub(languages, "registerDocumentLinkProvider").callsFake((selector, provider) => {
			const disposable = realRegisterDocumentLinkProvider(selector, provider);
			const isTestDataSelector = typeof selector === "object"
				&& !Array.isArray(selector)
				&& "scheme" in selector
				&& selector.scheme === "vscode-test-data";
			if (!isTestDataSelector)
				return disposable;

			const index = linkProviderDisposeCounts.length;
			linkProviderDisposeCounts.push(0);
			return new Disposable(() => {
				linkProviderDisposeCounts[index]++;
				disposable.dispose();
			});
		});

		// Trigger two concurrent reloads; the second arrives while the first is still
		// deactivating and should coalesce into the first reload rather than spawning
		// a second deactivate/activate cycle.
		await Promise.all([
			commands.executeCommand("_dart.reloadExtension", ExtensionRestartReason.Test),
			commands.executeCommand("_dart.reloadExtension", ExtensionRestartReason.Test),
		]);

		// The overlapping reload requests should have coalesced into a single reload,
		// disposed the original analyzer, and replaced it with a new live analyzer.
		const firstReloadAnalyzer = privateApi.analyzer;
		assert.equal(warnSpy.withArgs(sinon.match("Performing extension reload")).callCount, 1);
		assert.equal(initialAnalyzer.isDisposed, true);
		assert.notStrictEqual(firstReloadAnalyzer, initialAnalyzer);
		assert.equal(firstReloadAnalyzer.isDisposed, false);
		assert.deepEqual(linkProviderDisposeCounts, [0, 0]);

		// Immediately trigger another reload while `firstReloadAnalyzer`'s LanguageClient
		// is still starting up in the background (before `initialAnalysis` completes),
		// verifying that disposing an in-flight analyzer waits for `clientStartPromise` to
		// settle and stops it cleanly without colliding with the next analyzer's registrations.
		assert.equal(firstReloadAnalyzer.client.state, ls.State.Starting);
		await commands.executeCommand("_dart.reloadExtension", ExtensionRestartReason.Test);
		assert.equal(firstReloadAnalyzer.isDisposed, true);
		assert.equal(firstReloadAnalyzer.client.state, ls.State.Stopped);
		assert.deepEqual(
			firstReloadAnalyzer.client.clientOptions.errorHandler!.closed(),
			{ action: ls.CloseAction.DoNotRestart, handled: true },
		);
		assert.notStrictEqual(privateApi.analyzer, firstReloadAnalyzer);
		assert.equal(privateApi.analyzer.isDisposed, false);
		assert.deepEqual(linkProviderDisposeCounts, [1, 1, 0, 0]);

		// Wait for initial/current analysis on the newly reloaded analyzer and verify
		// that it is functional and serving LSP requests (such as document outlines)
		// rather than hanging due to failed client initialization.
		await activate();
		const doc = await workspace.openTextDocument(helloWorldMainFile);
		const outline = (await extApi.workspace.getOutline(doc))!;
		assert.equal(outline.element.name, "<unit>");
	});

	it("disposes analytics, TelemetryLogger, and DebugAdapterExceptionSettingTrackerFactory across extension reloads", async () => {
		await activateWithoutAnalysis();

		const tempHome = getRandomTempFolder();

		const lifecycleEvents: string[] = [];
		const trackerRegistrations: Array<{ debugType: string; factory: DebugAdapterTrackerFactory; disposeCount: number }> = [];
		const realRegisterDebugAdapterTrackerFactory = debug.registerDebugAdapterTrackerFactory.bind(debug);
		const registerTrackerStub = sb.stub(debug, "registerDebugAdapterTrackerFactory").callsFake((debugType, factory) => {
			const disposable = realRegisterDebugAdapterTrackerFactory(debugType, factory);
			const entry = { debugType, factory, disposeCount: 0 };
			trackerRegistrations.push(entry);
			return new Disposable(() => {
				entry.disposeCount++;
				lifecycleEvents.push("tracker-disposed");
				disposable.dispose();
			});
		});

		const telemetryLoggerDisposeCounts: number[] = [];
		const realCreateTelemetryLogger = env.createTelemetryLogger.bind(env);
		const createTelemetryStub = sb.stub(env, "createTelemetryLogger").callsFake((sender, options) => {
			const realLogger = realCreateTelemetryLogger(sender, options);
			const index = telemetryLoggerDisposeCounts.length;
			telemetryLoggerDisposeCounts.push(0);
			const wrappedLogger: TelemetryLogger = {
				get onDidChangeEnableStates() { return realLogger.onDidChangeEnableStates; },
				get isUsageEnabled() { return realLogger.isUsageEnabled; },
				get isErrorsEnabled() { return realLogger.isErrorsEnabled; },
				logUsage: (eventName, data) => realLogger.logUsage(eventName, data),
				logError: (eventNameOrError: string | Error, data?: Record<string, unknown>) => {
					if (typeof eventNameOrError === "string")
						realLogger.logError(eventNameOrError, data);
					else
						realLogger.logError(eventNameOrError, data);
				},
				dispose: () => {
					telemetryLoggerDisposeCounts[index]++;
					lifecycleEvents.push("telemetry-logger-disposed");
					realLogger.dispose();
				},
			};
			return wrappedLogger;
		});

		// Registered after `getRandomTempFolder()` and before `Restore process.env` so LIFO cleanup
		// restores process.env first, restarts child processes with the restored env, and then deletes tempHome.
		defer("Reload extension with restored env", async () => {
			registerTrackerStub.restore();
			createTelemetryStub.restore();
			await commands.executeCommand("_dart.reloadExtension", ExtensionRestartReason.Test);
		});

		const envKeys = ["DO_NOT_TRACK", "HOME", "APPDATA", "PUB_CACHE"] as const;
		const origEnv = new Map(envKeys.map((k) => [
			k,
			Object.prototype.hasOwnProperty.call(process.env, k) ? process.env[k] : undefined,
		]));
		defer("Restore process.env", () => {
			for (const [key, value] of origEnv) {
				if (value === undefined)
					delete process.env[key];
				else
					process.env[key] = value;
			}
		});
		if (!process.env.PUB_CACHE) {
			const defaultPubCache = isWin
				? (process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, "Pub", "Cache") : undefined)
				: (process.env.HOME ? path.join(process.env.HOME, ".pub-cache") : undefined);
			if (defaultPubCache)
				process.env.PUB_CACHE = defaultPubCache;
		}
		delete process.env.DO_NOT_TRACK;
		process.env.HOME = tempHome;
		process.env.APPDATA = tempHome;

		const logSub = privateApi.logger.onLog((m) => {
			if (m.message === "Extension cleanup done")
				lifecycleEvents.push("deactivate-cleanup");
		});
		defer("Dispose log subscription", () => logSub.dispose());

		function captureReloadTrackers(startIndex: number) {
			const publicFactories = new Set(privateApi.trackerFactories as DebugAdapterTrackerFactory[]);
			const allTrackers = trackerRegistrations.slice(startIndex);
			const analyticsTrackers = allTrackers.filter((r) => !publicFactories.has(r.factory));
			assert.ok(publicFactories.size > 0);
			assert.equal(allTrackers.length, publicFactories.size + 1);
			assert.equal(analyticsTrackers.length, 1);
			assert.equal(allTrackers.every((r) => r.disposeCount === 0), true);
			return { allTrackers, analyticsTracker: analyticsTrackers[0] };
		}

		// Reload 1 (telemetry logger enabled): registers all tracker factories (including Analytics)
		// and creates a TelemetryLogger, none disposed yet.
		await commands.executeCommand("_dart.reloadExtension", ExtensionRestartReason.Test);
		const firstReload = captureReloadTrackers(0);
		assert.deepEqual(telemetryLoggerDisposeCounts, [0]);

		// Reload 2 (DO_NOT_TRACK=1): disposes Reload 1's Analytics tracker factory and TelemetryLogger
		// after deactivate() finishes cleanup, and registers Reload 2's tracker factory without a TelemetryLogger.
		lifecycleEvents.length = 0;
		process.env.DO_NOT_TRACK = "1";
		await commands.executeCommand("_dart.reloadExtension", ExtensionRestartReason.Test);
		const secondReload = captureReloadTrackers(firstReload.allTrackers.length);
		assert.equal(firstReload.analyticsTracker.disposeCount, 1);
		assert.equal(firstReload.allTrackers.every((r) => r.disposeCount === 1), true);
		assert.deepEqual(telemetryLoggerDisposeCounts, [1]);
		const cleanupIdx = lifecycleEvents.indexOf("deactivate-cleanup");
		const telemetryDisposedIdx = lifecycleEvents.indexOf("telemetry-logger-disposed");
		assert.ok(cleanupIdx !== -1);
		assert.ok(telemetryDisposedIdx > cleanupIdx);
		assert.ok(lifecycleEvents.indexOf("tracker-disposed") > cleanupIdx);

		// Reload 3 (telemetry logger enabled again): disposes Reload 2's Analytics tracker factory even
		// though Reload 2 created no TelemetryLogger, leaving only Reload 3's registrations active.
		delete process.env.DO_NOT_TRACK;
		await commands.executeCommand("_dart.reloadExtension", ExtensionRestartReason.Test);
		const thirdReload = captureReloadTrackers(firstReload.allTrackers.length + secondReload.allTrackers.length);
		assert.equal(secondReload.analyticsTracker.disposeCount, 1);
		assert.equal(secondReload.allTrackers.every((r) => r.disposeCount === 1), true);
		assert.equal(thirdReload.analyticsTracker.disposeCount, 0);
		assert.deepEqual(telemetryLoggerDisposeCounts, [1, 0]);
	});

	it("debounces configuration changes and ignores changes reverted before debounce expires", async () => {
		await activateWithoutAnalysis();

		const executeCommandStub = sb.stub(commands, "executeCommand").callThrough();
		const reloadStub = executeCommandStub.withArgs("_dart.reloadExtension", sinon.match.any, sinon.match.any).resolves();

		// Must leave enough headroom for consecutive async configuration.update() calls
		// (including the final reset updates) to land in the same debounce window on slower CI bots
		// so reloadStub.callCount === 2 cannot fire early with another reload still pending.
		const debounceDelayMs = 150;
		const afterDebounceDelayMs = debounceDelayMs + 100;
		sb.stub(privateApi.config, "configChangeDebounceDelayMs").get(() => debounceDelayMs);

		let configsReset = false;
		// Registered before setConfigForTest() so LIFO cleanup waits for the debounce
		// after settings are restored while reloadStub is still active.
		defer("Wait for debounced config reset", async () => {
			if (!configsReset)
				await delay(afterDebounceDelayMs);
		});

		// Change a restart-requiring setting and revert it before the debounce expires.
		const origClosingLabels = workspace.getConfiguration("dart").get<boolean>("closingLabels");
		await setConfigForTest("dart", "closingLabels", !origClosingLabels);
		await workspace.getConfiguration("dart").update("closingLabels", origClosingLabels, ConfigurationTarget.Global);
		await delay(afterDebounceDelayMs);
		assert.equal(reloadStub.callCount, 0);

		// Now make multiple rapid changes to restart-requiring settings within the debounce window
		// and verify only a single reload is triggered after the debounce settles.
		const tempFolder = getRandomTempFolder();
		await setConfigForTest("dart", "analyzerLogFile", path.join(tempFolder, "analyzer1.log"));
		await workspace.getConfiguration("dart").update("analyzerLogFile", path.join(tempFolder, "analyzer2.log"), ConfigurationTarget.Global);
		await setConfigForTest("dart", "devToolsLogFile", path.join(tempFolder, "devtools.log"));

		await waitForResult(() => reloadStub.callCount === 1);
		assert.ok(reloadStub.calledOnceWithExactly(
			"_dart.reloadExtension",
			ExtensionRestartReason.ConfigurationChange,
			"analyzerLogFile,devToolsLogFile",
		));

		// Reset back to undefined and wait for the debounced config handler to settle while stubbed.
		await workspace.getConfiguration("dart").update("analyzerLogFile", undefined, ConfigurationTarget.Global);
		await workspace.getConfiguration("dart").update("devToolsLogFile", undefined, ConfigurationTarget.Global);
		await waitForResult(() => reloadStub.callCount === 2);
		configsReset = true;
	});

	it("switches extensionLogFile and creates startup log files on configuration reload", async () => {
		await activateWithoutAnalysis();

		const tempFolder = getRandomTempFolder();
		const extLogPath = path.join(tempFolder, "extension.log");
		const analyzerLogPath = path.join(tempFolder, "analyzer.log");

		let configsReset = false;
		// Registered after getRandomTempFolder() and before setConfigForTest() so LIFO cleanup
		// restores log settings first, reloads to close log files and cancel any pending debounce,
		// and then deletes tempFolder.
		defer("Reload extension after restoring log settings", async () => {
			if (configsReset)
				return;
			const infoSpy = sb.spy(privateApi.logger, "info");
			await commands.executeCommand("_dart.reloadExtension", ExtensionRestartReason.Test);
			// If an in-flight reload coalesced our request, reload once more so restored
			// log settings take effect and tempFolder handles are closed before deletion.
			if (infoSpy.withArgs(sinon.match("Skipping overlapping extension reload")).called)
				await commands.executeCommand("_dart.reloadExtension", ExtensionRestartReason.Test);
		});

		// Leave enough headroom for consecutive async config updates at setup and cleanup to coalesce into one reload window.
		const debounceDelayMs = 100;
		sb.stub(privateApi.config, "configChangeDebounceDelayMs").get(() => debounceDelayMs);
		await setConfigForTest("dart", "extensionLogFile", extLogPath);
		await setConfigForTest("dart", "analyzerLogFile", analyzerLogPath);

		await waitForResult(() => fs.existsSync(extLogPath) && fs.existsSync(analyzerLogPath));
		privateApi.logger.info("Test general log message after reload");
		await waitForResult(() => fs.readFileSync(extLogPath, "utf8").includes("Test general log message after reload"));

		// Restore settings and wait for the reload back to defaults to complete before finishing the test.
		const initialAnalyzer = privateApi.analyzer;
		await workspace.getConfiguration("dart").update("extensionLogFile", undefined, ConfigurationTarget.Global);
		await workspace.getConfiguration("dart").update("analyzerLogFile", undefined, ConfigurationTarget.Global);
		await waitForResult(() => privateApi.analyzer !== initialAnalyzer && !privateApi.analyzer.isDisposed);
		configsReset = true;
	});

	it("workspace.getOutline", async () => {
		await activate();

		const doc = await workspace.openTextDocument(helloWorldMainFile);
		const outline = (await extApi.workspace.getOutline(doc))!;

		assert.equal(outline.element.name, "<unit>");
		assert.equal(outline.element.kind, "COMPILATION_UNIT");
		assert.ok(outline.range);
		assert.ok(outline.codeRange);

		const main = outline.children![0];
		assert.equal(main.element.name, "main");
		assert.equal(main.element.kind, "FUNCTION");
		assert.ok(main.range);
		assert.ok(main.codeRange);
	});

	it("workspace.findProjectFolders", async () => {
		await activate();

		const projects = await extApi.workspace.findProjectFolders();
		assert.deepStrictEqual(projects, [fsPath(helloWorldFolder), fsPath(helloWorldExampleSubFolder)]);
	});

	it("sdk.runDart with --help", async () => {
		await activate();

		const result = (await extApi.sdk.runDart(fsPath(helloWorldFolder), ["--help"]))!;
		assert.equal(result.exitCode, 0);
		assert.ok(result.stdout.includes("A command-line utility for Dart development"));
	});

	it("sdk.runPub with --help", async () => {
		await activate();

		const result = (await extApi.sdk.runPub(fsPath(helloWorldFolder), ["--help"]))!;
		assert.equal(result.exitCode, 0);
		assert.ok(result.stdout.includes("Work with packages."));
	});

	it("sdk.startDart with --help", async () => {
		await activate();

		const proc = (await extApi.sdk.startDart(fsPath(helloWorldFolder), ["--help"]))!;

		const stdout = await new Promise<string>((resolve) => {
			const stdoutChunks: string[] = [];
			proc.stdout?.on("data", (data: string) => stdoutChunks.push(data));
			proc.on("close", () => resolve(stdoutChunks.join("")));
		});

		assert.ok(stdout.includes("A command-line utility for Dart development"));
	});

	it("reports the API version and returns defensive copies of SDKs", async () => {
		await activateWithoutAnalysis();

		assert.equal(extApi.version, 3);
		const model = privateApi.extensionApiModel;
		assert.ok(model);

		const originalSdks = model.sdks;
		const sdksCopy = extApi.sdks;
		Object.assign(sdksCopy, { dart: "mutated" });
		assert.equal(extApi.sdks.dart, privateApi.workspaceContext.sdks.dart);

		// Register restore before subscribing so LIFO disposes the listener first.
		defer("Restore extensionApiModel SDKs", () => model.setSdks(originalSdks));

		const receiver = { events: [] as PublicSdks[] };
		const sub = extApi.onSdksChanged(function (this: { events: PublicSdks[] }, sdks) {
			this.events.push(sdks);
		}, receiver);
		defer("Dispose subscription", () => sub.dispose());

		model.setSdks(undefined);
		assert.deepStrictEqual(extApi.sdks, {});
		assert.deepStrictEqual(receiver.events, [{}]);

		const fakeSdks = { dart: "/fake/dart-sdk", dartSdkIsFromFlutter: false, dartVersion: "3.9.0", isPreReleaseSdk: false };
		model.setSdks(fakeSdks);
		assert.deepStrictEqual(receiver.events[1], fakeSdks);
		Object.assign(receiver.events[1], { dart: "mutated" });
		assert.equal(extApi.sdks.dart, "/fake/dart-sdk");
	});

	it("workspace.getOutline handles missing analyzer, missing outline, and element conversion details", async () => {
		await activateWithoutAnalysis();

		const model = privateApi.extensionApiModel;
		assert.ok(model);
		const doc = await workspace.openTextDocument(helloWorldMainFile);

		const analyzerStub = sb.stub(model, "analyzer").value(undefined);
		assert.equal(await extApi.workspace.getOutline(doc), undefined);
		analyzerStub.restore();

		const tokenSource = new CancellationTokenSource();
		defer("Dispose cancellation token source", () => tokenSource.dispose());
		const waitForOutlineStub = sb.stub(privateApi.fileTracker, "waitForOutline");
		waitForOutlineStub.resolves(undefined);
		assert.equal(await extApi.workspace.getOutline(doc, tokenSource.token), undefined);
		assert.ok(waitForOutlineStub.calledOnceWithExactly(doc, tokenSource.token));

		const rootRange = { start: { line: 0, character: 0 }, end: { line: 5, character: 1 } };
		const childRange = { start: { line: 1, character: 2 }, end: { line: 4, character: 3 } };
		const childCodeRange = { start: { line: 2, character: 2 }, end: { line: 4, character: 3 } };
		const childElementRange = { start: { line: 1, character: 4 }, end: { line: 1, character: 10 } };
		const syntheticOutline: Outline = {
			children: [
				{
					children: undefined,
					codeRange: childCodeRange,
					element: {
						kind: "FUNCTION",
						name: "helper",
						parameters: "(int x)",
						range: childElementRange,
						returnType: "void",
						typeParameters: "<T>",
					},
					range: childRange,
				},
			],
			codeRange: rootRange,
			element: {
				kind: "COMPILATION_UNIT",
				name: "<unit>",
				range: undefined,
			},
			range: rootRange,
		};
		waitForOutlineStub.resolves(syntheticOutline);

		const outline = await extApi.workspace.getOutline(doc);
		assert.ok(outline);
		assert.equal(outline.element.range, undefined);
		assert.ok(outline.range instanceof Range);
		assert.ok(outline.codeRange instanceof Range);
		assert.equal(outline.range.start.line, 0);
		assert.equal(outline.range.end.character, 1);

		const child = outline.children?.[0];
		assert.ok(child);
		assert.equal(child.element.name, "helper");
		assert.equal(child.element.kind, "FUNCTION");
		assert.equal(child.element.parameters, "(int x)");
		assert.equal(child.element.typeParameters, "<T>");
		assert.equal(child.element.returnType, "void");
		assert.ok(child.element.range instanceof Range);
		assert.equal(child.element.range.start.line, 1);
		assert.equal(child.element.range.start.character, 4);
		assert.equal(child.element.range.end.character, 10);
		assert.ok(child.range instanceof Range);
		assert.ok(child.codeRange instanceof Range);
		assert.equal(child.codeRange.start.line, 2);
	});

	it("workspace.findProjectFolders returns an empty array when projectFinder is unavailable", async () => {
		await activateWithoutAnalysis();

		const model = privateApi.extensionApiModel;
		assert.ok(model);
		sb.stub(model, "projectFinder").value(undefined);

		assert.deepStrictEqual(await extApi.workspace.findProjectFolders(), []);
	});

	it("sdk.runDart, sdk.runPub, and sdk.startDart reject when Dart SDK or sdkCommands are unavailable", async () => {
		await activateWithoutAnalysis();

		const model = privateApi.extensionApiModel;
		assert.ok(model);
		const folder = fsPath(helloWorldFolder);

		const sdkCommandsStub = sb.stub(model, "sdkCommands").value(undefined);
		await assert.rejects(extApi.sdk.runDart(folder, ["--version"]), /Dart SDK not available/);
		await assert.rejects(extApi.sdk.runPub(folder, ["--version"]), /Dart SDK not available/);
		sdkCommandsStub.restore();

		sb.stub(model, "sdks").value(undefined);
		await assert.rejects(extApi.sdk.runDart(folder, ["--version"]), /Dart SDK not available/);
		await assert.rejects(extApi.sdk.runPub(folder, ["--version"]), /Dart SDK not available/);
		await assert.rejects(extApi.sdk.startDart(folder, ["--version"]), /Dart SDK not available/);
	});
});
