# Analysis and Language Server Integration

This document describes the responsibility split between the Dart SDK LSP analysis server and the extension, LSP client startup and configuration, crash recovery and disposal, and cross-cutting client conventions for Dart analysis integration.

> **Key Implementing Files:**
> - **[`extensions/dart/src/extension/analysis/analyzer.ts`](../extensions/dart/src/extension/analysis/analyzer.ts)**: `LspAnalyzer` process spawning, `vscode-languageclient` options, middleware, DTD connection, error/restart handling, and disposal.
> - **[`extensions/dart/src/extension/analysis/file_tracker.ts`](../extensions/dart/src/extension/analysis/file_tracker.ts)**: `FileTracker` caching and event broadcasting for LSP Outline and Flutter Outline notifications.
> - **[`src/shared/vscode/lsp_uri_converters.ts`](../src/shared/vscode/lsp_uri_converters.ts)** and **[`src/shared/utils/fs.ts`](../src/shared/utils/fs.ts)**: Cross-platform URI conversion, Windows drive-letter normalization, optional disk-casing normalization, and `fsPath()` / `uriComparisonString()` helpers.
> - **[`src/shared/vscode/lsp_common_capabilities.ts`](../src/shared/vscode/lsp_common_capabilities.ts)** and **[`src/shared/analysis/lsp/custom_protocol.ts`](../src/shared/analysis/lsp/custom_protocol.ts)**: Custom client/server capability negotiation, VS Code context keys, and Dart-specific LSP message definitions.
> - **[`extensions/dart/src/extension/commands/analyzer.ts`](../extensions/dart/src/extension/commands/analyzer.ts)**: User-facing analyzer commands (`dart.openAnalyzerDiagnostics`, `dart.restartAnalysisServer`, `dart.forceReanalyze`, `dart.toggleShowTodos`).
>
> **Related Documentation:**
> - **[Extension Architecture, Lifecycle, and Background Services](architecture-and-lifecycle.md)**: Activation ordering (new-project scaffolding and DTD before LSP), `_dart.reloadExtension`, and shutdown teardown.
> - **[SDK Discovery and Workspace Classification](sdk-and-workspace-discovery.md)**: Active SDK resolution and `dart.analyzerSshHost` remote-analyzer short-circuiting.
> - **[Test Discovery, Test Model, and Test Explorer](test-explorer.md)**: Static test discovery from `FileTracker` LSP Outlines.
>
> **Important:** Any changes to the SDK/extension responsibility split, LSP client startup or configuration, crash recovery, URI/path normalization, or middleware and outline feature layering must be kept in sync between this document and the implementing files above.

---

## 1. SDK Language Server vs. Extension Responsibilities

Dart-Code communicates exclusively with the Dart SDK's LSP analysis server (`dart language-server --protocol=lsp`, or `--lsp` when running a custom snapshot or source entry point via `dart.analyzerPath`). All Dart parsing, semantic resolution, diagnostics, completions, hovers, formatting, code actions, refactors, semantic tokens, and symbol queries live in the SDK server so behavior stays matched to the active SDK version and consistent across editors (see [`architecture-and-lifecycle.md`](architecture-and-lifecycle.md)).

Extension code must not implement Dart parsers, lexers, or tokenizers in TypeScript. Features needing structural knowledge of Dart code consume server-published Outlines or standard/custom LSP responses—or, where protocol data is ambiguous, use a small documented heuristic rather than parsing Dart source. Editor integration that intentionally belongs on the extension side includes:

- **VS Code UI and host integration**: Editor decorations (closing labels, Flutter UI guides, Flutter gutter icons), CodeLenses (`Run`/`Debug`/`Profile`, tests, Flutter DartPad samples), language status reporting, user prompts, and VS Code-specific editing/navigation commands (such as `dart.writeRecommendedSettings` and comment toggling).
- **Editor-side polish and host workarounds**: Middleware adapting LSP responses to VS Code conventions (Dartdoc cleanup and local icon rewriting, re-triggering completions or signature help after certain insertions, workspace-configuration defaults, snippet/whitespace compatibility workarounds, and response caching).
- **Workspace- and Pub-aware flows**: Behavior combining LSP diagnostics or editor events with workspace/Pub tooling the analysis server does not invoke directly—such as quick fixes to add missing `package:` imports via `pub add` and one-time warnings when editing Dart files outside the workspace or in the Pub cache ([`extensions/dart/src/extension/analysis/file_change_warnings.ts`](../extensions/dart/src/extension/analysis/file_change_warnings.ts)).
- **Static typing ergonomics and legacy snippet fallback**: Regex-based `OnEnterRule` comment and multiline-string continuation ([`extensions/dart/src/extension/providers/dart_language_configuration.ts`](../extensions/dart/src/extension/providers/dart_language_configuration.ts)) and static JSON snippet completions ([`extensions/dart/src/extension/providers/snippet_completion_item_provider.ts`](../extensions/dart/src/extension/providers/snippet_completion_item_provider.ts)), which automatically yield whenever `dart.enableServerSnippets` is enabled (the default) so the server provides context- and language-version-aware snippets.

---

## 2. Client Startup, Configuration, and Diagnostics

### Process Spawning and Transport

- **Arguments and overrides**: `LspAnalyzer` spawns the active Dart VM with `language-server --protocol=lsp` (or a validated local `dart.analyzerPath` with `--lsp`, skipping local existence validation when `dart.analyzerSshHost` is set). It passes client identity (`--client-id` distinguishing local vs. remote VS Code, `--client-version`, and `--start-reason` on supporting SDKs to classify clean starts, manual restarts, and crash restarts), optional diagnostic/logging flags (`dart.analyzerDiagnosticsPort`, `dart.analyzerInstrumentationLogFile`, `dart.analyzerSessionLogFile`), and extra VM/server arguments (`dart.analyzerVmAdditionalArgs`, `dart.analyzerAdditionalArgs`).
- **Debugging the analysis server (`dart.analyzerVmServicePort`)**: Enabling the server's VM service also passes flags silencing VM Service/Observatory stdout banners (`-DSILENT_VM_SERVICE=true`, `-DSILENT_OBSERVATORY=true`, `--no-dds`, `--no-serve-devtools`, `--disable-service-auth-codes`) because any non-LSP output on stdout breaks the JSON-RPC stream. On startup completion, Dart-Code notifies the user to unset the port once finished.
- **Stream logging, error safety, and timing**: Stdio passes through logging transforms feeding `LogCategory.Analyzer` (`dart.analyzerLogFile`), with LSP output channel reveal disabled so server logs never steal focus. Error handlers attach directly to `process.stdin`, `process.stdout`, and `process.stderr` because Node `.pipe()` does not forward stream errors (preventing uncaught `EPIPE` errors on shutdown). A custom message encoder stamps `clientRequestTime` onto outgoing JSON-RPC messages for server-side latency tracking.

### Capabilities, Initialization Options, and Configuration

- **Static features and capabilities**: Before starting `LanguageClient`, `LspAnalyzer` registers static LSP features for common capabilities, closing labels, optional response caching (`dart.lspCachingMiddleware`), optional interactive forms (`dart.interactiveForms`), add-dependency quick fixes, legacy and interactive refactors, snippet text edits, and server diagnostic information updates.
- **Initialization options**: Passes workspace and feature flags (`onlyAnalyzeProjectsWithOpenFiles`, `suggestFromUnimportedLibraries` from `dart.autoImportCompletions`, `completionBudgetMilliseconds`, `allowOpenUri`, `outline: true`, and host metadata `appHost`, `hostKind`, `remoteName`). `flutterOutline` is enabled whenever Flutter projects are present—still required for Flutter UI guides and gutter icons even though the Flutter Outline sidebar view was removed. Closing labels are advertised via an experimental client capability ([`ClosingLabelsFeature`](../extensions/dart/src/extension/lsp/closing_labels_decorations.ts)) while still passing the legacy `closingLabels` initialization option for older SDKs.
- **Capability-driven VS Code contexts**: [`CommonCapabilitiesFeature`](../src/shared/vscode/lsp_common_capabilities.ts) advertises client support for `window/showMessageRequest` and the `dart.goToLocation` command, and mirrors known server-advertised commands and experimental `textDocument` requests into VS Code context keys (`dart-code:lsp.command.*` and `dart-code:lsp.request.*`) so commands and menus reflect the active SDK's capabilities.
- **Dynamic configuration overrides**: `workspace/configuration` middleware intercepts `"dart"` section requests (leaving other sections such as `"editor"` untouched) to override the server's `enableSnippets` value with `dart.enableServerSnippets` and supply local vs. remote defaults when `dart.maxCompletionItems` or `dart.documentation` is unset (full docs and a large limit locally; `"none"` and a smaller limit remotely to reduce payload size).

> **Why `textSynchronization.delayOpenNotifications` is disabled:** Although delaying `didOpen`/`didClose` can skip transient opens such as hover previews, `vscode-languageclient` has suffered ordering races with delayed opens ([#6088](https://github.com/Dart-Code/Dart-Code/issues/6088)), and its main benefit applied to the deprecated `dart.onlyAnalyzeProjectsWithOpenFiles` setting.

### DTD Connection, Status Reporting, and Diagnostics

- **DTD integration**: Activation starts DTD before LSP (see [`architecture-and-lifecycle.md`](architecture-and-lifecycle.md)). On every transition of the LSP client into `Running` (initial start and automatic restarts), `LspAnalyzer` sends `dart/connectToDtd` with the DTD URI when supported by the SDK (forwarding `dart.experimentalDtdHandlers`).
- **Status reporting and analysis milestones**: A `dart.analysisServer` language status item scoped to Dart, `pubspec.yaml`, and `analysis_options.yaml` files (`ANALYSIS_FILTERS`) surfaces server state and triggers `dart.restartAnalysisServer`. Middleware watches the server's `"ANALYZING"` work-done progress token to toggle the status item's busy spinner and drive `onInitialAnalysis` (gating deferred startup `pub` checks and a one-shot prompt to disable TODO diagnostics when many TODOs exist and `dart.showTodos` is unset), `onCurrentAnalysisComplete`, and `onNextAnalysisComplete`.
- **Diagnostics and troubleshooting commands**:
  - `dart.openAnalyzerDiagnostics` requests `dart/diagnosticServer` (showing cancellable progress if slow) and opens the server's local diagnostics web UI; `dart.analyzerDiagnosticsPort` fixes its port at launch.
  - [`AnalyzerUpdateDiagnosticInformationFeature`](../src/shared/vscode/analyzer_update_diagnostic_information.ts) pushes `hostKind` and selected Dart/editor settings (`dart.onlyAnalyzeProjectsWithOpenFiles`, `editor.formatOnSave`, `formatOnPaste`, `formatOnType`, `codeActionsOnSave`) via `dart/updateDiagnosticInformation` on each server initialization (including automatic restarts) and when those settings change.
  - `dart.forceReanalyze` sends `dart/reanalyze` in place, whereas `dart.restartAnalysisServer` snapshots the in-memory ring log and invokes `_dart.reloadExtension` so LSP, DTD, DevTools, and extension state restart together. Repeated manual restarts or forced reanalyses prompt the user to file an issue with an instrumentation log.

---

## 3. Crash Recovery, Restarts, and Disposal

### Silent Reload vs. Automatic Restart vs. User Prompt

- **Startup-bound configuration changes (silent reload)**: Changing analyzer launch or registration settings (`dart.analyzerPath`, `dart.analyzerDiagnosticsPort`, `dart.analyzerVmServicePort`, analyzer log paths, `dart.analyzerAdditionalArgs`, `dart.analyzerVmAdditionalArgs`, or `dart.closingLabels`) triggers an **automatic silent extension reload** via `_dart.reloadExtension` (see [`architecture-and-lifecycle.md`](architecture-and-lifecycle.md)). Cosmetic closing-label settings (`dart.closingLabelsPrefix`, `dart.closingLabelsTextStyle`) apply dynamically without reloading.
- **Unexpected post-startup crashes (automatic restart + log notice)**: The client error handler lets `vscode-languageclient` automatically restart the server up to a bounded retry limit within a sliding window (recording an automatic crash start reason), while notifying the user with a **Show Log** action pointing to `dart.analyzerLogFile` or the ring log so crashes remain visible.
- **Startup crashes and crash loops (prompt to reload)**: If the connection closes while starting (`Starting` or `StartFailed`), or once crashes exceed the bounded retry limit within the sliding window, automatic restarts stop (`DoNotRestart`) and Dart-Code prompts the user to reload the extension with log and Dart SDK issue-tracker links.
- **Targeted stderr diagnostics**: Stderr is checked once per session for known fatal setup errors—running a custom `dart.analyzerPath` from source against an incompatible Dart SDK (prompting to reload with logs) and unsupported macOS versions—and termination analytics are skipped when running from a custom `dart.analyzerPath`.

> **Why startup crashes do not auto-restart:** Checking `client.state` (`Starting` or `StartFailed`) rather than `client.initializeResult` avoids stale initialization results left over from prior restarts, and returning `Restart` while `initialize` is unwinding still transitions `vscode-languageclient` into `StartFailed`—making a full extension reload the only clean recovery path.

### State Consistency Across Restarts and Disposal

- **DTD reconnection and busy-state reset**: Listening to `client.onDidChangeState` ensures every transition *into* `Running` reconnects DTD, while every transition *out of* `Running` clears the status item's `busy` state and emits an idle analysis status event so a mid-analysis crash (which never delivers an `"ANALYZING"` work-done `end` notification) cannot leave progress indicators or waiters stuck.
- **Startup-safe, timeout-bounded disposal**: Disposing `LspAnalyzer` marks it disposed (suppressing error-handler logs and restarts), awaits the in-flight client start promise before calling `client.stop()` (avoiding errors or duplicate provider registration when torn down mid-startup), and waits in parallel for the server process to exit—force-killing a stalled process after a bounded timeout so teardown cannot hang.

---

## 4. Cross-Cutting Client Conventions and Feature Layering

### Cross-Platform URI and Path Casing Normalization

- **Windows drive letters and `fsPath()`**: VS Code lowercases Windows drive letters in URIs (including non-`file` schemes), while the analysis server expects consistent casing. [`LspUriConverters`](../src/shared/vscode/lsp_uri_converters.ts) rewrites outbound URIs (`code2Protocol`) to uppercase Windows drive letters, and `fsPath()` in [`src/shared/utils/fs.ts`](../src/shared/utils/fs.ts) is enforced codebase-wide by ESLint (`no-restricted-properties` banning direct `.fsPath` / `.fileName`).
- **Optional real-casing normalization (`dart.normalizeFileCasing`)**: When enabled, `code2Protocol` resolves on-disk casing via native `realpath` *only* when the resolved path differs solely by case, so symlinks are never dereferenced. Independently, activation warns if an open workspace folder's path casing differs from disk, and diagnostic middleware appends a casing-rename hint to `file_names` diagnostics.
- **Case-normalized document caches**: `DocumentCache` and [`VersionedDocumentCache`](../src/shared/vscode/document_cache.ts) key entries with `uriComparisonString()`, which normalizes `file:` / `*+file:` URIs via `fsPath()` and lowercases them on Windows (matching VS Code's platform casing rules) while preserving case on macOS and Linux.

### Outlines, Decorations, and CodeLens Layering

- **Shared outline cache**: [`FileTracker`](../extensions/dart/src/extension/analysis/file_tracker.ts) caches server-pushed Dart and Flutter Outlines per document and broadcasts updates to downstream consumers—`MainCodeLensProvider`, `TestCodeLensProvider`, `FlutterDartPadSamplesCodeLensProvider`, `TestDiscoverer` (see [`test-explorer.md`](test-explorer.md)), `PublicDartExtensionApi.workspace.getOutline`, `FlutterUiGuideDecorations` (with optional live keypress tracking via `dart.previewFlutterUiGuidesCustomTracking`), and `FlutterIconDecorations`.
- **Staleness guards without versioned notifications**: Because Outline and Closing Label notifications omit document versions, `FileTracker` provides length-matching waits (comparing the outline's end offset to document length) for consumers needing up-to-date ranges, while [`LspClosingLabelsDecorations`](../extensions/dart/src/extension/lsp/closing_labels_decorations.ts) debounces updates and checks that each range ends at `)` or `]` before rendering—bailing out quietly on stale ranges rather than flickering misplaced labels.

### Middleware Pipeline, Protocol Workarounds, and Interactive Flows

- **Response shaping and completion polish**: Core middleware cleans Dartdoc markdown and rewrites Material/Cupertino icon HTML blocks to bundled local assets on hovers and completion resolution, records completion timing (`LogCategory.AnalyzerTiming`), and attaches follow-up VS Code commands (`editor.action.triggerSuggest` / `editor.action.triggerParameterHints`) when completing named arguments, folders, `import '';`, or snippet-parameterized calls.
- **Versioned response caching (`dart.lspCachingMiddleware`)**: [`CachingMiddlewareFeature`](../src/shared/vscode/caching_middleware.ts) coalesces concurrent and repeated `textDocument/documentSymbol` requests for the same document version using `VersionedDocumentCache` and a composite cancellation token that cancels the server request only when *all* coalesced callers cancel.
- **Client-layered quick fixes and snippet edit bridges**:
  - [`AddDependencyCodeActionProvider`](../extensions/dart/src/extension/providers/add_dependency_code_action_provider.ts) layers `Add '<pkg>' to dependencies` / `dev_dependencies` quick fixes onto LSP `provideCodeActions` results for missing `package:` diagnostics (skipping packages already in `pubspec.yaml`, deduplicating overlapping diagnostics, and attaching the diagnostic so VS Code sorts them alongside server quick fixes).
  - `LspAnalyzer` patches `vscode-languageclient`'s `ProtocolToCodeConverter` (`asWorkspaceEdit` / `asCodeAction`) to set `keepWhitespace = true` on standard `SnippetTextEdit`s so VS Code preserves indentation ([#6120](https://github.com/Dart-Code/Dart-Code/issues/6120)), and to carry non-standard `insertTextFormat: Snippet` metadata into [`SnippetTextEditFeature`](../extensions/dart/src/extension/analysis/analyzer_snippet_text_edits.ts) (`dart.lspSnippetTextEdits`), which rewrites single-edit snippet code actions into `_dart.applySnippetTextEdit` (using `editor.insertSnippet()` with `keepWhitespace: true`, warning on version mismatch, and upgrading legacy `${0|...|}` choice tabstops to `${1|...|}`, [#3996](https://github.com/Dart-Code/Dart-Code/issues/3996)).
- **Interactive refactors and custom navigation**:
  - Client middleware supports three generations of interactive refactor prompts: **Interactive Forms** ([`src/shared/vscode/form.ts`](../src/shared/vscode/form.ts), gated by `dart.interactiveForms`, driving a `command/resolve` / `interactive/listEnum` / `workspace/executeCommand` loop), original **Interactive Refactors** ([`src/shared/vscode/interactive_refactors.ts`](../src/shared/vscode/interactive_refactors.ts), rewriting refactor actions with `data.parameters` through `_dart.interactiveRefactor` and normalizing Windows drive casing on chosen URIs), and **Legacy Refactors** ([`extensions/dart/src/extension/analysis/features/legacy_refactors.ts`](../extensions/dart/src/extension/analysis/features/legacy_refactors.ts), validating `EXTRACT_METHOD`/`EXTRACT_WIDGET` on the server *before* prompting for a name).
  - Custom navigation commands (`dart.goToSuper`, `dart.goToImports`, `dart.goToAugmented`, `dart.goToAugmentation` in [`extensions/dart/src/extension/lsp/go_to.ts`](../extensions/dart/src/extension/lsp/go_to.ts)) delegate to VS Code's `editor.action.goToLocations`; `dart.goToLocation` lets the server navigate while reusing an already-open tab's editor group; and `dart/openUri` restricts server-requested opens to `file`, `http`, and `https` schemes.

> **Why Interactive Forms use `command/resolve` instead of `codeAction/resolve`:** Editors invoke `codeAction/resolve` eagerly to render previews before the user chooses an action, which would pop up input dialogs prematurely. Using a dedicated `command/resolve` loop ensures prompts appear only after explicit user invocation.
