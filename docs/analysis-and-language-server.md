# Analysis and Language Server Integration

This document describes the responsibility split between the Dart SDK LSP analysis server and the extension, LSP client startup and configuration, crash recovery, and cross-cutting client conventions.

> **Key Implementing Files:**
> - **[`extensions/dart/src/extension/analysis/analyzer.ts`](../extensions/dart/src/extension/analysis/analyzer.ts)**: LSP client startup, configuration, middleware, DTD connection, crash recovery, and disposal.
> - **[`extensions/dart/src/extension/analysis/file_tracker.ts`](../extensions/dart/src/extension/analysis/file_tracker.ts)**: Shared caching and event broadcasting for server-pushed Outlines.
> - **[`src/shared/vscode/lsp_uri_converters.ts`](../src/shared/vscode/lsp_uri_converters.ts)** and **[`src/shared/utils/fs.ts`](../src/shared/utils/fs.ts)**: Cross-platform URI conversion and path/casing normalization helpers.
> - **[`src/shared/vscode/lsp_common_capabilities.ts`](../src/shared/vscode/lsp_common_capabilities.ts)** and **[`src/shared/analysis/lsp/custom_protocol.ts`](../src/shared/analysis/lsp/custom_protocol.ts)**: Custom client/server capability negotiation, context keys, and Dart LSP messages.
> - **[`extensions/dart/src/extension/commands/analyzer.ts`](../extensions/dart/src/extension/commands/analyzer.ts)**: User-facing analyzer diagnostics, restart, and reanalysis commands.
>
> **Related Documentation:**
> - **[Extension Architecture, Lifecycle, and Background Services](architecture-and-lifecycle.md)**: Activation ordering, `_dart.reloadExtension` triggers, and shutdown teardown.
> - **[SDK Discovery and Workspace Classification](sdk-and-workspace-discovery.md)**: Active SDK resolution and `dart.analyzerSshHost` remote-analyzer short-circuiting.
> - **[Interactive Forms](interactive-forms.md)**: Multi-step LSP command resolution, key UX and validation decisions, and how Interactive Forms relate to older refactor flows.
> - **[Test Discovery, Test Model, and Test Explorer](test-explorer.md)**: Static test discovery from shared LSP Outlines.
>
> **Important:** Any changes to the SDK/extension responsibility split, LSP client startup or configuration, crash recovery, URI/path normalization, or middleware and outline layering must be kept in sync between this document and the implementing files above.

---

## 1. SDK Server vs. Extension Responsibilities

Dart-Code communicates exclusively with the Dart SDK's LSP analysis server (or a custom server via `dart.analyzerPath`). All Dart parsing, semantic resolution, diagnostics, completions, hovers, formatting, code actions, and refactors live in the SDK server so language behavior stays matched to the active SDK and consistent across editors (see [`architecture-and-lifecycle.md`](architecture-and-lifecycle.md)).

Extension code must not implement Dart parsers, lexers, or tokenizers in TypeScript. Features needing structural awareness consume server Outlines or LSP responses—or use a simple documented heuristic where protocol data is ambiguous. Editor integration intentionally on the extension side falls into four categories:

- **VS Code UI and host integration**: Editor decorations (closing labels, Flutter UI guides, gutter icons), CodeLenses, language status reporting, user prompts, and VS Code-specific editing or navigation commands.
- **Host-adaptation middleware**: Shaping LSP responses to VS Code conventions (Dartdoc cleanup, local icon asset rewriting, completion/signature re-triggering, workspace-configuration defaults, snippet compatibility fixes, and response caching).
- **Workspace- and Pub-aware flows**: Flows combining LSP signals or editor edits with Pub/workspace tooling the server does not run directly—such as missing-`package:` quick fixes and one-time warnings when editing files outside the workspace or in the Pub cache ([`extensions/dart/src/extension/analysis/file_change_warnings.ts`](../extensions/dart/src/extension/analysis/file_change_warnings.ts)).
- **Basic typing rules and legacy snippet fallback**: Language configuration rules for comment/string continuation and static fallback snippets, which automatically yield to server snippets whenever `dart.enableServerSnippets` is enabled (the default).

---

## 2. Client Startup, Capabilities, and Configuration

### Process Spawning and Capabilities

- **Server launch and VM debugging**: Spawns the SDK language server with client identity (distinguishing local vs. remote VS Code and start reason) and optional diagnostic/logging settings. When debugging the server's VM service via `dart.analyzerVmServicePort`, Dart-Code suppresses VM Service stdout banners and auxiliary servers because any non-LSP output on stdout breaks the JSON-RPC stream, and reminds the user to unset the port afterward.
- **Explicit capabilities and SDK-adaptive UI**: [`CommonCapabilitiesFeature`](../src/shared/vscode/lsp_common_capabilities.ts) advertises client support for `window/showMessageRequest` and `dart.goToLocation`, and mirrors server-advertised commands and experimental requests into VS Code context keys so menus and commands adapt to the active SDK version.

> **Why `window/showMessageRequest` is advertised explicitly:** The LSP specification assumes all clients implement `window/showMessageRequest` even though many do not ([language-server-protocol#1635](https://github.com/microsoft/language-server-protocol/issues/1635)). Advertising support explicitly lets the Dart server know it can safely send interactive prompts.

### Configuration Decisions, DTD, and Diagnostics

- **Initialization and dynamic overrides**: Client initialization enables Outlines, keeps `flutterOutline` enabled when Flutter projects exist (still required for UI guides and gutter icons even though the Flutter Outline sidebar view was removed), and advertises closing labels as a client capability while retaining the legacy initialization option for older SDKs. Config middleware overrides `"dart"` section lookups to enforce `dart.enableServerSnippets`, defaults `dart.maxCompletionItems` to a smaller limit on newer SDKs while keeping a high default on Dart 3.7–3.9 SDKs to avoid their inverted completion truncation bug ([#6775](https://github.com/Dart-Code/Dart-Code/issues/6775)), and omits inline documentation by default in remote sessions to shrink payload size.

> **Why `textSynchronization.delayOpenNotifications` is disabled:** Although delaying `didOpen`/`didClose` can skip transient hover-preview opens, `vscode-languageclient` has suffered ordering races with delayed opens ([#6088](https://github.com/Dart-Code/Dart-Code/issues/6088)), and its main benefit applied to the deprecated `dart.onlyAnalyzeProjectsWithOpenFiles` setting.

- **DTD and status milestones**: Activation starts DTD before LSP (see [`architecture-and-lifecycle.md`](architecture-and-lifecycle.md)), and the client reconnects to DTD on every transition into the running state. Analysis progress updates the language status item and gates deferred startup work (such as initial `pub` checks and a one-shot TODO diagnostic prompt).
- **Diagnostics and restarts**: Troubleshooting commands expose the server's diagnostic web UI, push selected editor/Dart settings to diagnostic reports, and trigger in-place reanalysis (`dart.forceReanalyze`), whereas `dart.restartAnalysisServer` triggers `_dart.reloadExtension` so LSP, DTD, DevTools, and extension state restart together.

---

## 3. Crash Recovery, Restarts, and Disposal

- **Silent configuration reloads**: Changing startup-bound analyzer settings triggers an automatic silent reload via `_dart.reloadExtension` rather than restarting the analyzer alone (see [`architecture-and-lifecycle.md`](architecture-and-lifecycle.md)); cosmetic closing-label settings apply dynamically without reloading.
- **Automatic restarts vs. user prompts**: Unexpected post-startup crashes auto-restart up to a bounded retry limit within a sliding window while surfacing a log notification. Startup crashes, crash loops, and known fatal setup errors (such as a mismatched source analyzer) stop automatic restarts and prompt the user to reload with logs.

> **Why startup crashes do not auto-restart:** Checking live client startup state avoids trusting stale initialization data left over from prior restarts, and `vscode-languageclient` still transitions into a failed start state if initialization fails mid-flight—making a full extension reload the only clean recovery path.

- **State consistency and safe disposal**: Transitioning out of the running state clears busy analysis indicators so mid-analysis crashes never leave progress spinners or waiters stuck. Disposal suppresses error-handler restarts, awaits any in-flight startup before stopping the client (preventing duplicate provider registration), and force-kills stalled processes after a bounded timeout so teardown cannot hang.

---

## 4. Cross-Cutting Client Conventions and Feature Layering

- **Cross-platform URI and path casing**: VS Code lowercases Windows drive letters in URIs while the server expects consistent casing, so [`LspUriConverters`](../src/shared/vscode/lsp_uri_converters.ts) uppercases drive letters on outbound URIs and ESLint enforces `fsPath()` across the codebase instead of direct `.fsPath`/`.fileName` access. When `dart.normalizeFileCasing` is enabled, outbound paths adopt on-disk casing without dereferencing symlinks, and document caches normalize keys using platform casing rules.
- **Shared outlines and unversioned notifications**: [`FileTracker`](../extensions/dart/src/extension/analysis/file_tracker.ts) caches Dart and Flutter Outlines for CodeLenses, Flutter UI guides/gutter icons, and Test Explorer (see [`test-explorer.md`](test-explorer.md)). Because Outline and closing-label notifications omit document versions, consumers guard against stale offsets before applying edits or decorations so labels never flicker into wrong positions.
- **Middleware, workarounds, and interactive flows**:
  - **Response shaping and caching**: Middleware cleans Dartdoc markdown, rewrites icon blocks to local assets, chains follow-up completion/parameter hints, and coalesces concurrent `documentSymbol` requests per document version (`dart.lspCachingMiddleware`).
  - **Client-layered quick fixes and snippets**: Client providers layer Pub-backed missing-dependency quick fixes alongside server actions and patch snippet workspace edits to preserve indentation (`keepWhitespace`) across VS Code and older servers ([#6120](https://github.com/Dart-Code/Dart-Code/issues/6120), [#3996](https://github.com/Dart-Code/Dart-Code/issues/3996)).
  - **Interactive refactors and safe navigation**: Refactor support spans legacy server-validated prompts, parameter-based interactive refactors, and newer Interactive Forms (`dart.interactiveForms`; see [`interactive-forms.md`](interactive-forms.md)). Custom navigation commands reuse open editor groups when jumping to locations and restrict server-requested URI opens to `file`, `http`, and `https`.
