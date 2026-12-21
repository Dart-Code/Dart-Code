import * as fs from "fs";
import * as path from "path";
import * as stream from "stream";
import * as vs from "vscode";
import * as ls from "vscode-languageclient";
import { LanguageClient, StreamInfo, StreamMessageReader, StreamMessageWriter } from "vscode-languageclient/node";
import { AugmentationRequest, AugmentedRequest, ConnectToDtdRequest, DiagnosticServerRequest, ImportsRequest, OpenUriNotification, ReanalyzeRequest, SuperRequest } from "../../../../../src/shared/analysis/lsp/custom_protocol";
import { Analyzer } from "../../../../../src/shared/analyzer";
import { DartCapabilities } from "../../../../../src/shared/capabilities/dart";
import { dartVMPath, ExtensionRestartReason, getServerStartReason } from "../../../../../src/shared/constants";
import { LogCategory } from "../../../../../src/shared/enums";
import { DartSdks, Logger, SpawnedProcess } from "../../../../../src/shared/interfaces";
import { CategoryLogger } from "../../../../../src/shared/logging";
import { safeKill } from "../../../../../src/shared/processes";
import { DartToolingDaemon } from "../../../../../src/shared/services/tooling_daemon";
import { fsPath } from "../../../../../src/shared/utils/fs";
import { AnalyzerUpdateDiagnosticInformationFeature } from "../../../../../src/shared/vscode/analyzer_update_diagnostic_information";
import { CachingMiddlewareFeature } from "../../../../../src/shared/vscode/caching_middleware";
import { ANALYSIS_FILTERS } from "../../../../../src/shared/vscode/constants";
import { cleanDartdoc, createMarkdownString, extensionVersion } from "../../../../../src/shared/vscode/extension_utils";
import {
	InteractiveFormsFeature,
	InteractiveMiddleware
} from "../../../../../src/shared/vscode/form";
import { InteractiveRefactors } from "../../../../../src/shared/vscode/interactive_refactors";
import { CommonCapabilitiesFeature } from "../../../../../src/shared/vscode/lsp_common_capabilities";
import { LspUriConverters } from "../../../../../src/shared/vscode/lsp_uri_converters";
import { withProgressIfSlow } from "../../../../../src/shared/vscode/progress";
import { getLanguageStatusItem } from "../../../../../src/shared/vscode/status_bar";
import { envUtils, hostKind, isRunningLocally } from "../../../../../src/shared/vscode/utils";
import { WorkspaceContext } from "../../../../../src/shared/workspace";
import { Analytics } from "../analytics";
import { config } from "../config";
import { ClosingLabelsFeature } from "../lsp/closing_labels_decorations";
import { AddDependencyCodeActionProvider } from "../providers/add_dependency_code_action_provider";
import { checkForLargeNumberOfTodos } from "../user_prompts";
import { promptToReloadExtension } from "../utils";
import { reportAnalyzerTerminatedWithError } from "../utils/misc";
import { safeToolSpawn } from "../utils/processes";
import { getDiagnosticErrorCode } from "../utils/vscode/diagnostics";
import { SnippetTextEditFeature } from "./analyzer_snippet_text_edits";
import { LegacyRefactors } from "./features/legacy_refactors";
import { FileTracker } from "./file_tracker";

// Globals so we only show these errors once per session.
let hasShownAnalysisServerVersionMismatchError = false;
let hasShownDartOsVersionError = false;
let serverStartReason = "clean-start";

export function setAnalysisServerStartReason(reason: ExtensionRestartReason | undefined): void {
	serverStartReason = reason ? getServerStartReason(reason) : "clean-start";
}

export class LspAnalyzer extends Analyzer {
	public readonly client: LanguageClient;
	private readonly clientStartPromise: Promise<void>;
	public readonly fileTracker: FileTracker;
	private readonly cachingMiddleware: CachingMiddlewareFeature | undefined;
	private readonly snippetTextEdits: SnippetTextEditFeature;
	public readonly refactors: InteractiveRefactors;
	public readonly updateDiagnosticInformation: AnalyzerUpdateDiagnosticInformationFeature | undefined;
	private readonly statusItem = getLanguageStatusItem("dart.analysisServer", ANALYSIS_FILTERS);

	constructor(logger: Logger, sdks: DartSdks, private readonly dartCapabilities: DartCapabilities, wsContext: WorkspaceContext, private readonly dtd: DartToolingDaemon | undefined, private readonly analytics: Analytics) {
		super(new CategoryLogger(logger, LogCategory.Analyzer));

		this.setupStatusItem();

		this.client = this.createClient(this.logger, sdks, dartCapabilities, wsContext, this.buildMiddleware());
		this.disposables.push({
			dispose: async () => {
				// If the client is still starting, calling `stop()` immediately will throw
				// ("Client is not running and can't be stopped") and leave `clientStartPromise`
				// to finish initializing and registering duplicate commands/providers in the
				// background. Wait for `clientStartPromise` to settle first, then stop the client.
				//
				// This will not hang if the server is unresponsive during startup because
				// `Analyzer.dispose()` runs all `this.disposables` in parallel via `Promise.allSettled`
				// (bounded by `disposeAllAsync`'s 3s timeout), including `handleDisposeCleanup(process)`
				// which kills the server process after 3s (closing stdio and rejecting `clientStartPromise`).
				try {
					await this.clientStartPromise;
					if (this.client.state === ls.State.Running)
						await this.client.stop();
				} catch {
					// Ignore startup/shutdown errors if the server failed to start or was killed during disposal.
				}
			},
		});
		this.disposables.push(this.client.onDidChangeState((e) => {
			if (e.newState === ls.State.Running) {
				// Connect (or reconnect after a server restart) to DTD whenever the client reaches Running.
				void this.connectToDtd(this.dtd);
			}
			if (e.oldState === ls.State.Running) {
				// If the server stops or crashes mid-analysis, it will never send the "end" work-done
				// progress notification for "ANALYZING", which would leave the status item and
				// isAnalyzing state stuck as busy. Reset them when leaving the Running state.
				if (this.statusItem.busy) {
					this.statusItem.busy = false;
					this.onAnalysisStatusChangeEmitter.fire({ isAnalyzing: false, suppressProgress: true });
				}
			}
		}));


		// Set up features that register capabilities and may also wrap client middleware.
		if (config.lspCachingMiddleware)
			this.disposables.push(this.cachingMiddleware = new CachingMiddlewareFeature(this.client));
		this.disposables.push(this.refactors = new InteractiveRefactors(logger, this.client));
		this.disposables.push(this.snippetTextEdits = new SnippetTextEditFeature(this.client));
		this.disposables.push(this.fileTracker = new FileTracker(this.client, wsContext));
		this.disposables.push(this.updateDiagnosticInformation = new AnalyzerUpdateDiagnosticInformationFeature(logger, this.client));

		// Register all language client features.
		this.client.registerFeature(new CommonCapabilitiesFeature().feature);
		this.client.registerFeature(new ClosingLabelsFeature());
		if (this.cachingMiddleware)
			this.client.registerFeature(this.cachingMiddleware);
		if (config.interactiveForms)
			this.client.registerFeature(new InteractiveFormsFeature(this.client));
		this.client.registerFeature(new AddDependencyCodeActionProvider(this.client).feature);
		this.client.registerFeature(new LegacyRefactors(this.logger, this.client).feature);
		this.client.registerFeature(this.refactors.feature);
		this.client.registerFeature(this.snippetTextEdits.feature);
		this.client.registerFeature(this.updateDiagnosticInformation.feature);

		this.clientStartPromise = this.client.start();
		void this.clientStartPromise.then(() => {
			if (this.isDisposed)
				return;
			this.statusItem.text = "Dart Analysis Server";
			// Reminder: These onNotification calls only hold ONE handler!
			this.client.onNotification(OpenUriNotification.type, (params) => {
				const uri = vs.Uri.parse(params.uri);
				switch (uri.scheme) {
					case "file":
						void vs.window.showTextDocument(uri);
						break;
					case "http":
					case "https":
						void envUtils.openInBrowser(uri.toString());
						break;
					default:
						this.logger.error(`Unable to open URI ${uri.toString()} as requested by LSP server. Unknown scheme.`);

				}
			});
			this.onReadyCompleter.resolve();
		}).catch(() => {
			// Handled by initializationFailedHandler / DartErrorHandler.
		});
	}

	public async connectToDtd(dtd: DartToolingDaemon | undefined): Promise<void> {
		if (!dtd)
			return;

		// If we have DTD and the SDK supports LSP-over-DTD, tell the server to connect.
		if (this.dartCapabilities.supportsLspOverDtd) {
			const registerExperimentalHandlers = !!config.experimentalDtdHandlers;
			try {
				const dtdUri = await dtd?.dtdUri;
				if (dtdUri && !this.isDisposed)
					await this.client.sendRequest(ConnectToDtdRequest.type, { uri: dtdUri, registerExperimentalHandlers });
			} catch (e) {
				if (!this.isDisposed)
					this.logger.error(`Failed to call connectToDtd. Does this version of the SDK support it? ${String(e)}`);
			}
		}
	}

	private setupStatusItem() {
		const statusItem = this.statusItem;
		statusItem.text = "Dart Language Server Starting…";

		statusItem.command = {
			command: "dart.restartAnalysisServer",
			title: "restart",
			tooltip: "Restarts the Dart Language Server",
		};
	}

	private buildMiddleware(): InteractiveMiddleware {
		// Why need this 🤷‍♂️?
		function isLanguageValuePair(input: unknown): input is { language: string; value: string } {
			return typeof input === "object" && input !== null && "language" in input && typeof input.language === "string" && "value" in input && typeof input.value === "string";
		}

		function cleanDocString<T extends vs.MarkedString | vs.MarkdownString | string>(input: T): T {
			if (input instanceof vs.MarkdownString)
				return createMarkdownString(cleanDartdoc(input.value)) as T;
			else if (typeof input === "string")
				return cleanDartdoc(input) as T;
			else if (isLanguageValuePair(input))
				return { language: input.language, value: cleanDartdoc(input.value) } as T;
			else
				return input;
		}

		/// Whether or not to trigger completion again when completing on this item. This is used
		/// for convenience, eg. when completing the "import '';" snippet people expect completion
		/// to immediately reopen.
		function shouldTriggerCompletionAgain(item: vs.CompletionItem): boolean {
			const label = typeof item.label === "string" ? item.label : item.label.label;

			if (label === "import '';")
				return true;

			// When completing on named args, re-trigger for the value.
			if (label.trimRight().endsWith(":"))
				return true;

			if (item.kind === vs.CompletionItemKind.Folder)
				return label.endsWith("/");

			return false;
		}

		const signatureHelpValidPattern = new RegExp("\\(\\${?[01]");

		/// Whether or not to trigger signature help on this item. This is used because if a user doesn't
		/// type the ( manually (but it's inserted as part of the completion) then the parameter hints do
		/// not show up.
		function shouldTriggerSignatureHelp(item: vs.CompletionItem): boolean {
			let insertText: string | undefined;
			if (item.insertText) {
				if (typeof item.insertText === "string")
					insertText = item.insertText;
				else
					insertText = item.insertText.value;
			} else {
				const label = typeof item.label === "string" ? item.label : item.label.label;
				insertText = label;
			}
			if (insertText && signatureHelpValidPattern.test(insertText))
				return true;

			return false;
		}

		const startTimer = (message: string): ({ end: (message: string | undefined) => void }) => {
			const startTime = process.hrtime();
			return {
				end: (endMessage?: string) => {
					const timeTaken = process.hrtime(startTime);
					const timeTakenMs = Math.round(timeTaken[0] * 1000 + timeTaken[1] / 1000000);
					this.logger.info(`[ ${timeTakenMs} ms ] ${message} ${endMessage}`.trim(), LogCategory.AnalyzerTiming);
				},
			};
		};

		let isFirstAnalysisCompletion = true;
		return {
			handleWorkDoneProgress: (token: ls.ProgressToken, params: ls.WorkDoneProgressBegin | ls.WorkDoneProgressReport | ls.WorkDoneProgressEnd, next: ls.HandleWorkDoneProgressSignature) => {
				// TODO: Handle nested/overlapped progresses.
				if (token === "ANALYZING") {
					if (params.kind === "begin") {
						this.statusItem.busy = true;
						this.onAnalysisStatusChangeEmitter.fire({ isAnalyzing: true, suppressProgress: true });
					} else if (params.kind === "end") {
						if (isFirstAnalysisCompletion) {
							isFirstAnalysisCompletion = false;
							void checkForLargeNumberOfTodos(this.client.diagnostics);
						}
						this.statusItem.busy = false;
						this.onAnalysisStatusChangeEmitter.fire({ isAnalyzing: false, suppressProgress: true });
					}
				}

				next(token, params);
			},

			handleDiagnostics(uri, diagnostics, next) {
				for (const diagnostic of diagnostics) {
					const errorCode = getDiagnosticErrorCode(diagnostic);
					if (errorCode === "file_names") {
						diagnostic.message += "\nYou may need to close the file and restart VS Code after renaming a file by only casing.";
					}
				}
				next(uri, diagnostics);
			},

			provideCompletionItem: async (document: vs.TextDocument, position: vs.Position, context: vs.CompletionContext, token: vs.CancellationToken, next: ls.ProvideCompletionItemsSignature) => {
				const range = document.getWordRangeAtPosition(position);
				const prefix = range ? document.getText(range) : undefined;
				const timer = startTimer(`Completion: ${prefix ?? ""}`);
				const results = await next(document, position, context, token);
				let items: vs.CompletionItem[];
				let isIncomplete = false;

				// Handle either a CompletionItem[] or CompletionList.
				if (!results) {
					items = [];
				} else if ("isIncomplete" in results) {
					items = results.items;
					isIncomplete = results.isIncomplete ?? false;
				} else {
					items = results as vs.CompletionItem[];
				}
				timer.end(`${items.length} results ${isIncomplete ? "(incomplete)" : ""} ${token.isCancellationRequested ? "(cancelled)" : ""}`);

				if (!items.length)
					return;

				const parameterHintsEnabled = !!vs.workspace.getConfiguration("editor").get("parameterHints.enabled");
				for (const item of items) {
					if (!item?.label) {
						console.warn(`Got completion item with no label: ${JSON.stringify(item)}\n\nItem count: ${items.length}\nDocument: ${document.uri.toString()}\nPosition: ${position.line}:${position.character}`);
					}

					if (shouldTriggerCompletionAgain(item)) {
						item.command = {
							command: "editor.action.triggerSuggest",
							title: "Suggest",
						};
					} else if (parameterHintsEnabled && shouldTriggerSignatureHelp(item)) {
						item.command = {
							command: "editor.action.triggerParameterHints",
							title: "Suggest",
						};
					}
				}

				return results;
			},

			async provideInlayHints(document: vs.TextDocument, viewPort: vs.Range, token: vs.CancellationToken, next: ls.ProvideInlayHintsSignature) {
				const hints = await next(document, viewPort, token);
				if (hints) {
					for (const hint of hints) {
						const pos = hint.position;
						let isValid = pos.character >= 0;

						const labelParts = Array.isArray(hint.label) ? hint.label : [];
						for (const labelPart of labelParts) {
							if (labelPart.location && (labelPart.location.range.start.character < 0 || labelPart.location.range.end.character < 0))
								isValid = false;
						}

						if (!isValid)
							console.warn(`Got invalid InlayHint from server: ${document.uri.toString()}, ${viewPort.start.line}:${viewPort.start.character}-${viewPort.end.line}:${viewPort.end.character} ${JSON.stringify(hint)}`);
					}
				}

				return hints;
			},

			resolveCompletionItem: async (item: vs.CompletionItem, token: vs.CancellationToken, next: ls.ResolveCompletionItemSignature) => {
				const resolvedItem = await next(item, token);
				if (resolvedItem?.documentation)
					resolvedItem.documentation = cleanDocString(resolvedItem.documentation);
				return resolvedItem;
			},

			provideHover: async (document: vs.TextDocument, position: vs.Position, token: vs.CancellationToken, next: ls.ProvideHoverSignature) => {
				const item = await next(document, position, token);
				if (item?.contents)
					item.contents = item.contents.map((s) => cleanDocString(s));
				return item;
			},

			workspace: {
				configuration: async (params: ls.ConfigurationParams, token: vs.CancellationToken, next: ls.ConfigurationRequest.HandlerSignature) => {
					const results = await next(params, token);

					if (Array.isArray(results)) {
						for (let i = 0; i < results.length; i++) {
							const requestedSection = params.items[i].section;
							const result = results[i] as Record<string, unknown>;

							// Only inject values into the Dart config. The server might ask for other values
							// (such as "editor.formatOnSave") for diagnostic reports.
							if (requestedSection === "dart") {
								// Replace any instance of enableSnippets with the value of enableServerSnippets.
								result.enableSnippets = config.enableServerSnippets;

								// Keep a high default on Dart SDKs affected by the inverted completion truncation bug
								// (see https://github.com/Dart-Code/Dart-Code/issues/6775 and https://github.com/dart-lang/sdk/issues/61676).
								// Otherwise set an explicit default here so we can more quickly change if we see regressions from
								// isIncomplete=true (see https://github.com/Dart-Code/Dart-Code/issues/3894).
								const defaultMaxCompletionItems = this.dartCapabilities.hasInvertedCompletionTruncationIssue ? 100000 : 1000;
								result.maxCompletionItems = result.maxCompletionItems ?? defaultMaxCompletionItems;
								// We also default to no docs in remote sessions because they can be huge and slow across remote connections.
								if (isRunningLocally) {
									result.documentation = result.documentation ?? "full";
								} else {
									result.documentation = result.documentation ?? "none";
								}
							}
						}
					}

					return results;
				},
			},
		} satisfies InteractiveMiddleware;
	}

	public async getDiagnosticServerPort(): Promise<{ port: number } | undefined> {
		const cancellationTokenSource = new vs.CancellationTokenSource();
		try {
			return await withProgressIfSlow(
				this.client.sendRequest(DiagnosticServerRequest.type, cancellationTokenSource.token),
				cancellationTokenSource,
				"Opening Analyzer Diagnostics / Insights..."
			);
		} catch (e) {
			if (cancellationTokenSource.token.isCancellationRequested)
				return undefined;
			else
				throw e;
		} finally {
			cancellationTokenSource.dispose();
		}
	}

	public async forceReanalyze(): Promise<void> {
		try {
			return await this.client.sendRequest(ReanalyzeRequest.type);
		} catch {
			void vs.window.showErrorMessage("Reanalyze is not supported by this version of the Dart SDK's LSP server.");
		}
	}

	public async getSuper(params: ls.TextDocumentPositionParams): Promise<ls.Location | null> {
		return this.client.sendRequest(
			SuperRequest.type,
			params,
		);
	}

	public async getImports(params: ls.TextDocumentPositionParams): Promise<ls.Location[] | null> {
		return this.client.sendRequest(
			ImportsRequest.type,
			params,
		);
	}

	public async getAugmented(params: ls.TextDocumentPositionParams): Promise<ls.Location | null> {
		return this.client.sendRequest(
			AugmentedRequest.type,
			params,
		);
	}

	public async getAugmentation(params: ls.TextDocumentPositionParams): Promise<ls.Location | null> {
		return this.client.sendRequest(
			AugmentationRequest.type,
			params,
		);
	}

	private createClient(logger: Logger, sdks: DartSdks, dartCapabilities: DartCapabilities, wsContext: WorkspaceContext, middleware: InteractiveMiddleware): LanguageClient {
		const converters = new LspUriConverters(!!config.normalizeFileCasing);
		const clientOptions: ls.LanguageClientOptions = {
			errorHandler: new DartErrorHandler(
				logger,
				{
					checkDisposed: () => this.isDisposed,
					checkDuringStartup: () => this.client.state === ls.State.Starting || this.client.state === ls.State.StartFailed,
				},
			),
			initializationFailedHandler: (error: ls.ResponseError<ls.InitializeError> | Error | undefined) => {
				logger.warn(`Failed to initialize LSP server: ${error}`);
				return false; // Let client handle reinitialization.
			},
			initializationOptions: {
				allowOpenUri: true,
				appHost: vs.env.appHost,

				// In Oct 2026, we switched to preferring a capability for these instead
				// of initializationOption, but we still pass this for compatibility with
				// older SDKs.
				closingLabels: config.closingLabels,

				completionBudgetMilliseconds: config.completionBudgetMilliseconds,
				// Flutter Outline notifications/data are used for Flutter UI Guides and
				// icon previews, so we still need this even though the outline itself
				// has been removed.
				flutterOutline: wsContext.hasAnyFlutterProjects,
				hostKind,
				onlyAnalyzeProjectsWithOpenFiles: config.onlyAnalyzeProjectsWithOpenFiles,
				outline: true,
				// For legacy SDKs, removed from server in https://dart-review.googlesource.com/c/sdk/+/349742
				// Can be removed in future when the SDKs that needed the flag is a small enough portion that
				// it's ok for them to not get the surveys.
				previewSurveys: true,
				remoteName: vs.env.remoteName,
				suggestFromUnimportedLibraries: config.autoImportCompletions,
				useInEditorDartFixPrompt: true,
			},
			markdown: {
				supportHtml: true,
			},
			middleware,
			outputChannelName: "LSP",
			revealOutputChannelOn: ls.RevealOutputChannelOn.Never,
			// We intentionally do not enable `textSynchronization.delayOpenNotifications`.
			// Although it avoids sending didOpen/didClose notifications for transient opens
			// (such as Ctrl+hover previews), it has had ordering races in vscode-languageclient
			// and appears rarely used by other extensions. Its main benefit was with
			// `dart.onlyAnalyzeProjectsWithOpenFiles` (which is being deprecated), so the small
			// performance benefit is not worth the ongoing risk of bugs and races.
			// https://github.com/Dart-Code/Dart-Code/issues/6088
			uriConverters: {
				// Don't just use "converters" here because LSP doesn't bind "this".
				code2Protocol: (uri) => converters.code2Protocol(uri),
				protocol2Code: (file) => converters.protocol2Code(file),
			},
		};

		const client = new LanguageClient(
			"dartAnalysisLSP",
			"Dart Analysis Server",
			async () => {
				try {
					const streamInfo = await this.spawnServer(logger, sdks);
					const jsonEncoder = ls.RAL().applicationJson.encoder;

					return {
						detached: streamInfo.detached,
						reader: new StreamMessageReader(streamInfo.reader),
						writer: new StreamMessageWriter(streamInfo.writer, {
							contentTypeEncoder: {
								encode: (msg, options) => {
									const timedMsg = msg as unknown as { clientRequestTime?: number };
									timedMsg.clientRequestTime = Date.now();
									return jsonEncoder.encode(msg, options);
								},
								name: "withTiming",
							},
						}),
					};
				} catch (e) {
					vs.window.showErrorMessage(`Unable to start the Dart Analysis Server. Please verify your SDK. ${String(e)}`);
					throw e;
				}
			},
			clientOptions,
		);

		interface ProtocolToCodeConverter {
			asCodeAction(item: ls.CodeAction | undefined | null, token?: vs.CancellationToken): Promise<vs.CodeAction | undefined>;
			asCodeActionResult(items: Array<ls.Command | ls.CodeAction>, token?: vs.CancellationToken): Promise<Array<vs.Command | vs.CodeAction>>;
			asCommand(item: ls.Command): vs.Command;
			asUri(uri: string): vs.Uri;
			asRange(range: ls.Range): vs.Range;
			asTextEdit(item: ls.TextEdit): vs.TextEdit;
			asWorkspaceEdit(item: ls.WorkspaceEdit | undefined | null, token?: vs.CancellationToken): Promise<vs.WorkspaceEdit | undefined>;
		}
		const clientWithP2c = client as unknown as { _p2c: ProtocolToCodeConverter };
		const p2c = clientWithP2c._p2c; // eslint-disable-line no-underscore-dangle
		// HACK: Override the asCodeActionResult result to use our own custom asWorkspaceEdit so we can carry
		//       insertTextFormat from the protocol through to the middleware to handle snippets.
		//       This can be removed when we have a better way to do this.
		//       https://github.com/microsoft/vscode-languageserver-node/issues/1000
		const originalAsCodeAction = p2c.asCodeAction; // eslint-disable-line @typescript-eslint/unbound-method

		function asWorkspaceEditSync(item: ls.WorkspaceEdit | undefined | null, _token?: vs.CancellationToken): vs.WorkspaceEdit | undefined {
			if (!item) return undefined;

			// Instead of the original asWorkspaceEdit, call our custom one that fixes keepWhitespace.
			const result = asWorkspaceEditWithKeepWhitespaceSnippets(item);

			LspAnalyzer.rewriteUnofficialSnippetEdits(item, result);

			return result;
		}

		async function asCodeAction(item: ls.CodeAction | undefined | null, token?: vs.CancellationToken): Promise<vs.CodeAction | undefined> {
			const result = await originalAsCodeAction(item, token);
			if (result && item?.edit !== undefined) {
				result.edit = asWorkspaceEditSync(item.edit, token);
			}
			return result;
		}

		function asCodeActionResult(items: Array<ls.Command | ls.CodeAction>, token?: vs.CancellationToken): Promise<Array<vs.Command | vs.CodeAction>> {
			return Promise.all(items.map(async (item): Promise<vs.Command | vs.CodeAction> => {
				if (ls.Command.is(item)) {
					return p2c.asCommand(item);
				} else {
					return (await asCodeAction(item, token))!;
				}
			}));
		}

		/**
		 * A clone of the LSP client's asWorkspaceEdit() function, but that sets keepWhitespace=true on SnippetTextEdits
		 * to prevent VS Code from messing with the indentation.
		 *
		 * See:
		 *  - https://github.com/microsoft/language-server-protocol/issues/2290
		 *  - https://github.com/Dart-Code/Dart-Code/issues/6120
		 *  - https://github.com/dart-lang/sdk/issues/63790
		 */
		function asWorkspaceEditWithKeepWhitespaceSnippets(item: ls.WorkspaceEdit): vs.WorkspaceEdit {
			const metadata = new Map<string, vs.WorkspaceEditEntryMetadata>();
			for (const [id, annotation] of Object.entries(item.changeAnnotations ?? {})) {
				metadata.set(id, {
					label: annotation.label,
					needsConfirmation: !!annotation.needsConfirmation,
					description: annotation.description,
				});
			}
			const asMetadata = (annotation: ls.ChangeAnnotationIdentifier | undefined) => annotation === undefined ? undefined : metadata.get(annotation);

			const result = new vs.WorkspaceEdit();
			if (item.documentChanges) {
				for (const change of item.documentChanges) {
					if (ls.CreateFile.is(change)) {
						result.createFile(p2c.asUri(change.uri), change.options, asMetadata(change.annotationId));
					} else if (ls.RenameFile.is(change)) {
						result.renameFile(p2c.asUri(change.oldUri), p2c.asUri(change.newUri), change.options, asMetadata(change.annotationId));
					} else if (ls.DeleteFile.is(change)) {
						result.deleteFile(p2c.asUri(change.uri), change.options, asMetadata(change.annotationId));
					} else if (ls.TextDocumentEdit.is(change)) {
						const edits: Array<[vs.TextEdit | vs.SnippetTextEdit, vs.WorkspaceEditEntryMetadata | undefined]> = [];
						for (const edit of change.edits) {
							if (ls.AnnotatedTextEdit.is(edit)) {
								edits.push([new vs.TextEdit(p2c.asRange(edit.range), edit.newText), asMetadata(edit.annotationId)]);
							} else if (ls.SnippetTextEdit.is(edit)) {
								const snippetEdit = new vs.SnippetTextEdit(p2c.asRange(edit.range), new vs.SnippetString(edit.snippet.value));
								// ############################################
								// This is the change from the stock LSP client
								// ############################################
								snippetEdit.keepWhitespace = true;
								edits.push([snippetEdit, asMetadata(edit.annotationId)]);
							} else {
								edits.push([new vs.TextEdit(p2c.asRange(edit.range), edit.newText), undefined]);
							}
						}
						result.set(p2c.asUri(change.textDocument.uri), edits);
					} else {
						throw new Error(`Unknown workspace edit change received:\n${JSON.stringify(change, undefined, 4)}`);
					}
				}
			} else if (item.changes) {
				for (const [uri, edits] of Object.entries(item.changes))
					result.set(p2c.asUri(uri), edits.map((e) => p2c.asTextEdit(e)));
			}
			return result;
		}

		// Wrap in a Promise to match the LSP client's ProtocolToCodeConverter interface while preserving rejection on synchronous throws.
		p2c.asWorkspaceEdit = (item, token) => new Promise((resolve) => resolve(asWorkspaceEditSync(item, token)));
		p2c.asCodeAction = asCodeAction;
		p2c.asCodeActionResult = asCodeActionResult;

		return client;
	}

	/**
	 * Marks converted VS Code edits that correspond to non-standard snippet edits specified by rust-analyzer.
	 * https://github.com/rust-analyzer/rust-analyzer/blob/b35559a2460e7f0b2b79a7029db0c5d4e0acdb44/docs/dev/lsp-extensions.md#snippet-textedit
	 */
	private static rewriteUnofficialSnippetEdits(serverEdit: ls.WorkspaceEdit | null | undefined, vsCodeEdit: vs.WorkspaceEdit) {
		if (!serverEdit)
			return;

		const snippetKeys = new Set<string>();
		const editKey = (uri: vs.Uri, newText: string, start: { line: number; character: number }) =>
			`${fsPath(uri)}:${newText}:${start.line}:${start.character}`;
		const collectSnippetEdits = (uriString: string, edits: ReadonlyArray<ls.TextEdit | ls.AnnotatedTextEdit | ls.SnippetTextEdit>) => {
			const uri = vs.Uri.parse(uriString);
			for (const edit of edits) {
				const customEdit = edit as { range: ls.Range; newText?: string; insertTextFormat?: ls.InsertTextFormat };
				if (customEdit.newText && customEdit.insertTextFormat === ls.InsertTextFormat.Snippet)
					snippetKeys.add(editKey(uri, customEdit.newText, customEdit.range.start));
			}
		};

		// Figure out which are custom Snippets using the Rust-specified format.
		for (const change of serverEdit.documentChanges ?? []) {
			if (ls.TextDocumentEdit.is(change))
				collectSnippetEdits(change.textDocument.uri, change.edits);
		}
		for (const [uriString, edits] of Object.entries(serverEdit.changes ?? {}))
			collectSnippetEdits(uriString, edits);

		if (snippetKeys.size === 0)
			return;

		for (const [uri, changes] of vsCodeEdit.entries()) {
			for (const change of changes) {
				// Runtime entries can include vs.SnippetTextEdit instances whose newText is undefined.
				if (change.newText && snippetKeys.has(editKey(uri, change.newText, change.range.start))) {
					const customChange = change as vs.TextEdit & { isCustomSnippet?: boolean };
					customChange.isCustomSnippet = true;
				}
			}
		}
	}

	public spawnServer(logger: Logger, sdks: DartSdks): Promise<StreamInfo> {
		// TODO: Replace with constructing an Analyzer that passes LSP flag (but still reads config
		// from paths etc) and provide it's process.
		const vmPath = path.join(sdks.dart, dartVMPath);
		const args = this.getAnalyzerArgs(logger, this.dartCapabilities);

		logger.info(`Spawning ${vmPath} with args ${JSON.stringify(args)}`);
		const analysisServerStartTime = Date.now();
		const process = safeToolSpawn(undefined, vmPath, args);
		// Ensure during dispose we terminate the process if it doesn't
		// naturally exit in time.
		this.disposables.push({
			dispose: () => this.handleDisposeCleanup(process)
		});
		logger.info(`    PID: ${process.pid}`);

		const reader = process.stdout.pipe(new LoggingTransform(logger, "<=="));
		const writer = new LoggingTransform(logger, "==>");
		writer.pipe(process.stdin);

		process.stderr.on("data", (data: Buffer | string) => {
			const errorOutput = data.toString();

			// Handle some well-known kinds of errors to help troubleshoot.
			if (typeof errorOutput === "string") {
				const isFromSourceLanguageVersionMismatch = errorOutput.includes("analysis_server.dart") && errorOutput.includes("The specified language version is too high");
				const isFromSourceOptionMismatch = errorOutput.includes("FormatException: Could not find an option named");
				if (!hasShownAnalysisServerVersionMismatchError && config.analyzerPath && (isFromSourceLanguageVersionMismatch || isFromSourceOptionMismatch)) {
					hasShownAnalysisServerVersionMismatchError = true;
					void promptToReloadExtension(logger, {
						prompt: "Running the analysis server from source failed because of a version mismatch between the Dart SDK and the analysis server.",
						offerLog: true,
						severity: "ERROR",
						restartReason: ExtensionRestartReason.AnalysisServerFromSourceMismatch
					});
				}
				if (!hasShownDartOsVersionError && errorOutput.includes("Current Mac OS X version") && errorOutput.includes("is lower than minimum supported version")) {
					hasShownDartOsVersionError = true;
					vs.window.showErrorMessage(`Dart requires a new OS version: ${errorOutput}`);
				}
			}

			logger.error(errorOutput);
		});

		const processName = "Analysis server";
		process.on("close", (code, signal) => logger.info(`${processName} closed (${code}, ${signal})`));
		process.on("exit", (code, signal) => {
			logger.info(`${processName} exited (${code}, ${signal})`);

			if (!config.analyzerPath) { // Don't report for devs running from source.
				const durationMs = Date.now() - analysisServerStartTime;
				this.analytics.logAnalysisServerTerminate(code ?? 0, durationMs);
			}
		});
		process.on("error", (error) => logger.error(`${processName} errored: ${error}`));
		// StreamMessageReader / StreamMessageWriter attach error handlers to the piped
		// LoggingTransform streams, not to process.stdout / process.stdin, and .pipe()
		// does not forward stream error events. Handle errors (such as EPIPE during
		// shutdown) on the underlying stdio streams so they do not become uncaught exceptions.
		process.stdin.on("error", (error) => logger.info(`${processName} stdin errored: ${error}`));
		process.stdout.on("error", (error) => logger.info(`${processName} stdout errored: ${error}`));
		process.stderr.on("error", (error) => logger.info(`${processName} stderr errored: ${error}`));

		return Promise.resolve({ reader, writer });
	}

	public getAnalyzerArgs(logger: Logger, dartCapabilities: DartCapabilities): string[] {
		return getAnalyzerArgs(logger, dartCapabilities);
	}

	public setServerStartReason(reason: ExtensionRestartReason | undefined): void {
		setAnalysisServerStartReason(reason);
	}

	/**
	 * Handle a call to dispose by waiting for the process to exit, or
	 * if that hasn't happened within 3s, terminates the process.
	 *
	 * Returns a promise that resolves when either the process exits or the
	 * 3s kill occurs. Shutdown should await this.
	 */
	public handleDisposeCleanup(process: SpawnedProcess): Promise<void> {
		if (process.exitCode !== null || process.signalCode !== null || !process.pid || process.pid <= 0) {
			return Promise.resolve(); // Already exited or never spawned, so exit won't fire.
		}

		return new Promise((resolve) => {
			// 1. Normal exit with no error.
			process.once("exit", () => {
				clearTimeout(timer);
				resolve();
			});

			// 2. A 3s timer to kill the server if it did not shutdown in time.
			const timer = setTimeout(() => {
				safeKill(process);
				resolve();
			}, 3000);
		});
	}
}

class LoggingTransform extends stream.Transform {
	constructor(private readonly logger: Logger, private readonly prefix: string, opts?: stream.TransformOptions) {
		super(opts);
	}
	public _transform(chunk: Buffer | string, encoding: BufferEncoding, callback: () => void): void {
		this.logger.info(`${this.prefix} ${chunk.toString()}`);
		this.push(chunk, encoding);
		callback();
	}
}

function getAnalyzerArgs(logger: Logger, dartCapabilities: DartCapabilities) {
	// Use || so an empty string in settings still falls back to "language-server".
	const analyzerPath = config.analyzerPath || "language-server"; // eslint-disable-line @typescript-eslint/prefer-nullish-coalescing

	// If the ssh host is set, then we are running the analyzer on a remote machine, that same analyzer
	// might not exist on the local machine.
	if (!config.analyzerSshHost && analyzerPath !== "language-server" && !fs.existsSync(analyzerPath)) {
		const msg = "Could not find a Dart Analysis Server at " + analyzerPath;
		void vs.window.showErrorMessage(msg);
		logger.error(msg);
		throw new Error(msg);
	}

	let analyzerArgs = [];

	// Optionally start the VM service for the analyzer.
	const vmServicePort = config.analyzerVmServicePort;
	if (vmServicePort) {
		analyzerArgs.push(`--enable-vm-service=${vmServicePort}`);
		// When using LSP, printing the VM Service URI will break the protocol and
		// stop the client from working, so it needs to be hidden.
		analyzerArgs.push(`-DSILENT_OBSERVATORY=true`);
		analyzerArgs.push(`-DSILENT_VM_SERVICE=true`);
		analyzerArgs.push(`--disable-service-auth-codes`);
		analyzerArgs.push(`--no-dds`);
		analyzerArgs.push("--no-serve-devtools");
	}

	// Allow arbitrary VM args to be passed to the analysis server.
	if (config.analyzerVmAdditionalArgs)
		analyzerArgs = analyzerArgs.concat(config.analyzerVmAdditionalArgs);

	analyzerArgs.push(analyzerPath);

	if (analyzerPath === "language-server") {
		analyzerArgs.push("--protocol=lsp");
	} else {
		analyzerArgs.push("--lsp");
	}

	// Optionally start the analyzer's diagnostic web server on the given port.
	if (config.analyzerDiagnosticsPort)
		analyzerArgs.push(`--port=${config.analyzerDiagnosticsPort}`);

	// Add info about the extension that will be collected for crash reports etc.
	const clientID = isRunningLocally ? "VS-Code" : "VS-Code-Remote";
	analyzerArgs.push(`--client-id=${clientID}`);
	analyzerArgs.push(`--client-version=${extensionVersion}`);
	if (dartCapabilities.supportsServerStartReason)
		analyzerArgs.push(`--start-reason=${serverStartReason}`);

	// The analysis server supports verboses log files.
	if (config.analyzerInstrumentationLogFile)
		analyzerArgs.push(`--instrumentation-log-file=${config.analyzerInstrumentationLogFile}`);
	if (config.analyzerSessionLogFile)
		analyzerArgs.push(`--session-log=${config.analyzerSessionLogFile}`);

	// Allow arbitrary args to be passed to the analysis server.
	if (config.analyzerAdditionalArgs)
		analyzerArgs = analyzerArgs.concat(config.analyzerAdditionalArgs);

	return analyzerArgs;
}

/// An implementation of the default error handler that provides improved
/// error messages.
///
// https://github.com/microsoft/vscode-languageserver-node/blob/d810d51297c667bd3a3f46912eb849055beb8b6b/client/src/common/client.ts#L439
class DartErrorHandler implements ls.ErrorHandler {
	private readonly restarts: number[] = [];
	private readonly checkDisposed: () => boolean;
	private readonly checkDuringStartup: () => boolean;

	readonly maxRestartCount = 2;

	constructor(
		private readonly logger: Logger,
		{ checkDisposed, checkDuringStartup = () => false }: { checkDisposed: () => boolean; checkDuringStartup?: () => boolean },
	) {
		this.checkDisposed = checkDisposed;
		this.checkDuringStartup = checkDuringStartup;
	}

	public error(error: Error, message: ls.Message, count: number): ls.ErrorHandlerResult {
		// If the analyzer has been disposed, do not continue or log errors if the
		// server process is terminated during shutdown.
		if (this.checkDisposed())
			return { action: ls.ErrorAction.Shutdown, handled: true };
		this.logger.warn(`LSP Client error: (error: ${error}, count: ${count})`);
		if (count && count < this.maxRestartCount) {
			return { action: ls.ErrorAction.Continue };
		}
		return { action: ls.ErrorAction.Shutdown };
	}

	public closed(): ls.CloseHandlerResult {
		// If the analyzer has been disposed (for example, if the server was killed by
		// `handleDisposeCleanup` before the client reached `Stopping`), do not restart it.
		if (this.checkDisposed())
			return { action: ls.CloseAction.DoNotRestart, handled: true };
		// If the connection closed while the server was still starting/initializing (for example,
		// the server process exited before responding to `initialize`), `vscode-languageclient`
		// fails `initialize` and transitions to `StartFailed`. Even if `closed()` returned `Restart`,
		// the first `start()`'s `catch` block still transitions `$state` to `StartFailed` while
		// `initialize` unwinds, so it cannot recover automatically.
		// Note: `checkDuringStartup` checks `client.state` (`Starting` or `StartFailed`) rather than
		// `client.initializeResult` because `vscode-languageclient` only clears `_initializeResult`
		// on `stop()`, not when restarting after a crash.
		if (this.checkDuringStartup()) {
			reportAnalyzerTerminatedWithError(this.logger, { duringStartup: true });
			return { action: ls.CloseAction.DoNotRestart, handled: true };
		}
		this.restarts.push(Date.now());
		this.logger.warn(`LSP Client closed (${this.restarts.length} recent restarts recorded)`);
		if (this.restarts.length <= this.maxRestartCount) {
			serverStartReason = "server-crash-automatic-restart";
			reportAnalyzerTerminatedWithError(this.logger, { automaticallyRestarted: true });
			return { action: ls.CloseAction.Restart };
		} else {
			const diff = this.restarts[this.restarts.length - 1] - this.restarts[0];
			if (diff <= 3 * 60 * 1000) {
				const prompt = `The Dart Analysis Server crashed ${this.maxRestartCount + 1} times in the last 3 minutes and will not restart. Please [file an issue on GitHub](https://github.com/dart-lang/sdk/issues/new/choose) with any error from the end of the log.`;
				void promptToReloadExtension(this.logger, {
					prompt,
					offerLog: true,
					severity: "ERROR",
					specificLog: config.analyzerLogFile,
					restartReason: ExtensionRestartReason.AnalysisServerCrashedManyTimes
				});
				return {
					action: ls.CloseAction.DoNotRestart,
					handled: true,
				};
			} else {
				this.restarts.shift();
				serverStartReason = "server-crash-automatic-restart";
				reportAnalyzerTerminatedWithError(this.logger, { automaticallyRestarted: true });
				return {
					action: ls.CloseAction.Restart,
				};
			}
		}
	}
}
