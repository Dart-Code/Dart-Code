# Extension Architecture, Lifecycle, and Background Services

This document describes the process topology, activation and reload lifecycle, and bundle/API boundaries of the **Dart** and **Flutter** extensions.

> **Key Implementing Files:**
> - **[`extensions/dart/src/extension/extension.ts`](../extensions/dart/src/extension/extension.ts)**: Dart extension `activate()` / `deactivate()`, `_dart.reloadExtension`, and config reload handling.
> - **[`extensions/flutter/src/extension.ts`](../extensions/flutter/src/extension.ts)**: Companion Flutter extension entry point consuming `PublicDartExtensionApi`.
> - **[`src/shared/vscode/extension_api.ts`](../src/shared/vscode/extension_api.ts)** and **[`extensions/dart/src/extension/api/extension_api.ts`](../extensions/dart/src/extension/api/extension_api.ts)**: Public extension API contract and implementation.
> - **[`src/shared/vscode/interfaces.ts`](../src/shared/vscode/interfaces.ts)**: Test-only `InternalExtensionApi` (`privateApi`) contract.
> - **[`webpack.config.js`](../webpack.config.js)**, **[`tsconfig.build.json`](../tsconfig.build.json)**, and **[`eslint.config.js`](../eslint.config.js)**: Bundle entry points, unpacked test compilation, and import/state lint rules.
>
> **Related Documentation:**
> - **[SDK Discovery and Workspace Classification](sdk-and-workspace-discovery.md)**: Project scanning, workspace classification, SDK search precedence, and missing-SDK behavior.
> - **[Release Process (Technical Details)](release-process.md)**: Lock-step Dart and Flutter packaging and release pipeline.
>
> **Important:** Any changes to process ownership, startup ordering, reload/disposal behavior, or bundle/API boundaries must be kept in sync between this document and the implementing files above.

---

## 1. Process Topology and Ownership Boundaries

### Dual-Extension Monorepo and SDK Boundary

Dart-Code houses **Dart** (`Dart-Code.dart-code` in [`extensions/dart/package.json`](../extensions/dart/package.json)) and **Flutter** (`Dart-Code.flutter` in [`extensions/flutter/package.json`](../extensions/flutter/package.json)), plus shared code (`src/shared/`) and tests (`src/test/`). Both extensions are built, tested, packaged, and released in lock-step (Dart first, then Flutter; see [`release-process.md`](release-process.md)), replacing the standalone `Dart-Code/Flutter` repository.

Both declare `extensionKind: ["workspace"]` and act as workspace-host coordinators rather than reimplementing language tooling:

- **Dart vs. Flutter split**: Nearly all Dart and Flutter tooling—discovery, LSP, DTD, DevTools, Flutter Daemon, DAP adapters, Widget Preview, commands, trees, and settings—lives in `extensions/dart/`. `extensions/flutter/` is a thin companion declaring `"extensionDependencies": ["Dart-Code.dart-code"]`; its `activate()` awaits `Dart-Code.dart-code`, exits cleanly if no API was exported (e.g., missing SDKs), and consumes [`PublicDartExtensionApi`](../src/shared/vscode/extension_api.ts).
- **SDKs own language and runtime tooling**: Parsing, analysis, diagnostics, completion, refactoring, formatting, DAP adapters, DTD, DevTools, the MCP server, and Flutter build/device commands live in the SDKs so behavior matches the active SDK version and is shared across editors.
- **No Dart parsing in TypeScript**: Do not write Dart parsers, lexers, or tokenizers in extension code. Language semantics belong in the SDK analysis server / LSP; when protocol output is ambiguous, update the SDK server or use a simple documented heuristic.

### Coordinated External Processes

The Dart extension coordinates seven external tool surfaces, sharing [`StdIOService`](../src/shared/services/stdio_service.ts) for custom line-delimited JSON stdio daemons:

- **LSP Analysis Server** (`dart language-server --protocol=lsp`, [`extensions/dart/src/extension/analysis/analyzer.ts`](../extensions/dart/src/extension/analysis/analyzer.ts)): Long-lived stdio server via `vscode-languageclient` providing language intelligence, outlines, and closing labels; connects to DTD over WebSocket when supported.
- **Dart Tooling Daemon (DTD)** (`dart tooling-daemon --machine`, [`extensions/dart/src/extension/dart/tooling_daemon.ts`](../extensions/dart/src/extension/dart/tooling_daemon.ts)): Shared WebSocket/JSON-RPC hub. Dart-Code pushes workspace roots (`FileSystem.setIDEWorkspaceRoots`), registers `Editor` services (active location, devices, debug sessions, navigation, hot reload/restart, DevTools pages), and forwards VM Service registrations across LSP, DevTools, Widget Preview, MCP clients, and third-party extensions.
- **DevTools Server** (`dart devtools --machine --allow-embedding`, [`extensions/dart/src/extension/sdk/dev_tools/manager.ts`](../extensions/dart/src/extension/sdk/dev_tools/manager.ts)): Serves DevTools for embedded editor tabs, sidebar views, and external browsers; connects to DTD and tracks VM Service registrations.
- **Flutter Daemon** (`flutter daemon`, [`extensions/dart/src/extension/flutter/flutter_daemon.ts`](../extensions/dart/src/extension/flutter/flutter_daemon.ts)): Long-lived stdio daemon started for Flutter workspaces to track devices, emulators, and supported platforms (or attached to a forwarded local port via `nc` / `dart.daemonPort` in Bazel Flutter workspaces).
- **DAP Debug Adapters** (`dart debug_adapter` / `flutter debug_adapter`, [`extensions/dart/src/extension/providers/debug_adapter_descriptor_factory.ts`](../extensions/dart/src/extension/providers/debug_adapter_descriptor_factory.ts)): Spawned per session by VS Code. Dart and Flutter targets use SDK DAP adapters; legacy TypeScript adapters in `extensions/dart/src/debug/` remain only for the legacy `Web` target and should not be modified.
- **Dart SDK MCP Server and LM Tools** (`dart mcp-server`, [`extensions/dart/src/extension/providers/mcp_server_definition_provider.ts`](../extensions/dart/src/extension/providers/mcp_server_definition_provider.ts)): Registered declaratively via `vs.lm.registerMcpServerDefinitionProvider` for VS Code-managed lazy spawning, paired with Language Model Tools (`get_dart_tooling_daemon_dtd_uri`, `dart_format`, `dart_fix`).
- **Flutter Widget Preview** (`flutter widget-preview start --machine --web-server`, [`extensions/dart/src/extension/flutter/widget_preview/widget_preview_manager.ts`](../extensions/dart/src/extension/flutter/widget_preview/widget_preview_manager.ts)): Optional web server for embedded or sidebar widget previews; waits for DTD (and DevTools if starting) before launching.

---

## 2. Activation Ordering and Eager vs. Deferred Startup

VS Code activates Dart via [`extensions/dart/package.json`](../extensions/dart/package.json) events (project/Dart files, tasks, URIs, dynamic debug configs, and explicit `onCommand:` triggers for global Flutter commands implemented in Dart); [`extensions/flutter/package.json`](../extensions/flutter/package.json) declares `"extensionDependencies": ["Dart-Code.dart-code"]`, contributes the pre-activation global Flutter commands (`flutter.createProject`, `flutter.doctor`, `flutter.upgrade`, which implicitly activate Flutter and its Dart dependency), declares `onUri`, and is otherwise activated on demand by Dart. Startup inside `activate()` enforces strict ordering:

1. **Environment and config wiring before SDK scanning**: Clears caches, registers core logging and `_dart.reloadExtension`, initializes tool environment, and attaches the core config/environment listener *before* workspace scanning so interactive SDK selection updates config and environment immediately. If required SDKs are missing, `activate()` returns `undefined` early without starting background services (see [`sdk-and-workspace-discovery.md`](sdk-and-workspace-discovery.md) for scanning, terminal `PATH` injection, and missing-SDK behavior).
2. **New-project scaffolding before analyzer startup**: On initial activation (not internal restarts), new-project triggers finish before DTD or LSP start, avoiding transient errors during `pub get` and startup races like [#2793](https://github.com/Dart-Code/Dart-Code/issues/2793).
3. **DTD before LSP and downstream consumers**: DTD starts before LSP, DevTools, Widget Preview, and MCP tools so consumers share one DTD URI. DTD's working directory uses the first Dart project (or workspace folder) because DTD treats its CWD as the project root ([dart-lang/sdk#64641](https://github.com/dart-lang/sdk/issues/64641)).
4. **Eager vs. lazy services**:
   - **Eager**: Flutter Daemon (Flutter workspaces), DTD (when enabled/supported), and LSP Analysis Server.
   - **DevTools Server**: Eager by default in Flutter workspaces (since `dart.shareDevToolsWithFlutter` defaults to `true`, supplying a DevTools URL to `flutter run`) and under Bazel overrides; lazy (starts on first launch) in non-Flutter workspaces or when `dart.shareDevToolsWithFlutter` is disabled.
   - **Widget Preview**: Controlled by `dart.flutterWidgetPreview` (`startLazily`, `startEagerly`, or `disabled`).
   - **MCP and LM Tools**: VS Code-managed and feature-detected so older hosts degrade gracefully.
5. **Deferred startup `pub` checks**: Initial package checks wait for initial LSP analysis or a fallback timeout so they neither compete with LSP startup nor stall on large workspaces.
6. **Non-awaited companion Flutter activation**: When Flutter projects exist, `Dart-Code.flutter` activation is triggered without `await`.

> **Why Flutter activation is not awaited:** [`extensions/flutter/src/extension.ts`](../extensions/flutter/src/extension.ts) calls `await dartExt.activate()` to obtain `PublicDartExtensionApi`. Awaiting Flutter from Dart's `activate()` would cause a mutual activation deadlock.

7. **Post-startup watchers**: Dart-only workspaces register `FlutterProjectWatcher` to prompt for a reload if a Flutter `pubspec.yaml` appears. Workspace folder changes re-scan and trigger an **automatic silent reload** if Flutter or Fuchsia classification changed (otherwise clearing caches and re-checking packages), and `package_config.json` changes invalidate caches (see [`sdk-and-workspace-discovery.md`](sdk-and-workspace-discovery.md)).

---

## 3. Internal Reloads, Recovery, and Disposal

### Coalesced Internal Reloads (`_dart.reloadExtension`)

Rather than reloading the entire VS Code window when SDKs, workspace classification, or startup settings change, Dart-Code runs an in-process restart:

- **Sequence and coalescing**: `deactivate()` → dispose subscriptions → `activate()`, tagged with an [`ExtensionRestartReason`](../src/shared/constants.ts). Concurrent reloads share one in-flight promise so teardown and startup never interleave or duplicate processes.
- **Unified server restart**: `dart.restartAnalysisServer` captures a ring-log snapshot and calls `_dart.reloadExtension` instead of restarting LSP alone, keeping DTD, DevTools, and extension state aligned.
- **Configuration triggers**: Setting changes are debounced and diffed against restart-requiring settings in [`extensions/dart/src/extension/extension.ts`](../extensions/dart/src/extension/extension.ts)—SDK paths/list lengths, analyzer startup/diagnostic paths and flags (including `dart.closingLabels`), log file paths, activation-time registrations (e.g., `dart.showMainCodeLens`), and selected daemon/device settings (e.g., `dart.flutterAdbConnectOnChromeOs`, `dart.flutterSelectDeviceWhenConnected`)—triggering an **automatic silent reload**. Other settings apply dynamically (e.g., `dart.showSkippedTests`, `dart.mcpServer*`, and `dart.env` for newly spawned processes) or require a manual restart (e.g., `dart.addSdkToTerminalPath`). See [`sdk-and-workspace-discovery.md`](sdk-and-workspace-discovery.md) for SDK/workspace reload triggers.

### Service Recovery Policies

- **LSP Analysis Server**: Auto-restarts after unexpected post-startup crashes up to a bounded retry limit within a sliding window, notifying the user with logs. Entering `Running` reconnects DTD; leaving `Running` clears busy/analyzing indicators so progress never sticks. Startup crashes and crash loops stop auto-restarts and prompt to reload.
- **Flutter Daemon**: Prompts to reload (throttled) on unclean exit, write failure, or missed pings on remote forwarded daemons. Key startup/discovery calls use timeout and hang detection; callers awaiting initial startup settle quietly if the daemon exits mid-startup, while post-exit actions surface the prompt.
- **DTD**: Does not auto-respawn independently because connected tools and extensions hold its ephemeral WebSocket URI and auth secret. WebSocket closure rejects pending requests and triggers a throttled reload prompt (delayed briefly so process exit takes precedence); on exit, its status bar item becomes a manual reload trigger.
- **DevTools and Widget Preview**: DevTools clears its URL, resets its status item, and clears its bound port on non-zero exit so a conflicting port does not poison retries. Widget Preview rejects its pending URL promise on exit so webviews fail cleanly.

### Teardown and Preserved State

- **Staged teardown**: `deactivate()` immediately cancels pending config timers and startup package checks and clears tracked settings so late config events cannot schedule reloads. It clears live API references, independently cleans up command contexts, the LSP analyzer (timeout-bounded, force-killing stalled processes), the Flutter daemon, and category loggers, then flushes logs before closing core loggers on shutdown or pausing before restart. During `_dart.reloadExtension`, timeout-bounded subscription disposal runs immediately *after* `deactivate()` (force-killing stalled daemons and tracked child PIDs) before `activate()` restarts.
- **Preserved across internal restarts**:
  - **API and log singletons**: The exported API object and backing model preserve identity across `_dart.reloadExtension` so external callers keep valid references and listeners (`onSdksChanged`, `onDtdUriChanged`). Deactivation clears live internal references and `codeLens.suppress` overrides; activation repopulates Dart's references (external callers must re-register CodeLens suppressions if needed). Core logs (ring log and main extension log unless `dart.extensionLogFile` changed) also persist.
  - **DevTools continuity**: The bound port and open embedded panel references survive restarts so browser tabs remain valid and embedded panels reload against the new server/DTD.
  - **Session guards and test isolation**: Total session timestamps, experiments, capability singletons, and module-level one-shot guards persist across internal restarts (service-instance rate-limiters reset on reconstruction). Initial-only flows (new-project handling, activation telemetry) skip on restart, and user prompts (such as surveys) skip on both restarts and test runs (`DART_CODE_IS_TEST_RUN`) so co-loading Flutter in tests does not trigger live prompts.
- **Durable storage**: Persistent state across sessions goes through the [`Context`](../src/shared/vscode/workspace.ts) wrapper (`globalState`, `profileState`, `workspaceState`), enforced by ESLint (`dart-code/no-extension-context-state`).

---

## 4. Bundle and API Boundaries

### Packaging, Bundles, and Test Compilation

- **Pure extension manifests**: Root [`package.json`](../package.json) holds shared scripts and dependencies; [`extensions/dart/package.json`](../extensions/dart/package.json) and [`extensions/flutter/package.json`](../extensions/flutter/package.json) are pure manifests kept in sync on `version`, `publisher`, and `engines.vscode` (tested automatically) and packaged independently with `vsce package --no-dependencies`.
- **Single Webpack config ([`webpack.config.js`](../webpack.config.js))**: Outputs three CommonJS bundles—Dart extension (`extensions/dart/out/dist/extension.js`), legacy debug adapter (`extensions/dart/out/dist/debug.js`), and Flutter extension (`extensions/flutter/out/dist/extension.js`)—sharing one TypeScript program to avoid a `MultiStats` pitfall where VS Code's `$ts-webpack-watch` matcher completes before reading errors from later compilers.
- **Unpacked test compilation ([`tsconfig.build.json`](../tsconfig.build.json))**: Compiles `src/shared/` and `src/test/` unpacked into `extensions/dart/out/` (excluding extension sources from root inputs while allowing direct test imports of legacy helpers in `extensions/dart/src/debug/`) so `require("vscode")` in tests resolves against `Dart-Code.dart-code`.
- **Dev and test co-loading ([`.vscode/launch.json`](../.vscode/launch.json), [`src/test/test_all.ts`](../src/test/test_all.ts))**: `"Extensions"` launch configs and Flutter/multi-project test suites pass dual `--extensionDevelopmentPath` arguments to co-load both extensions; `"Extension (Dart only)"` and pure-Dart suites pass `--disable-extension=Dart-Code.flutter`.

### Import Rules and Multi-Bundle Shared Code

[`eslint.config.js`](../eslint.config.js) enforces three boundaries: `extensions/dart/src/extension/` and `extensions/flutter/src/` cannot be imported outside their own extension folder; `extensions/dart/src/debug/` cannot be imported outside itself except in `src/test/`; and `src/shared/` cannot import `vscode` except under `src/shared/vscode/`.

> **Why `src/shared/` forbids mutable global state and cross-bundle `instanceof`:** Because `src/shared/` is bundled separately into each Webpack bundle *and* loaded unpacked during tests, every `src/shared/` module can be instantiated multiple times in one host process. Immutable constants and lazy deterministic environment caches are safe, whereas mutable singletons and cross-bundle `instanceof` checks (extension↔test or Dart↔Flutter) fail across separate module graphs.

### Public and Test-Only Extension APIs

- **Public API (`PublicDartExtensionApi`)**: Defined in [`src/shared/vscode/extension_api.ts`](../src/shared/vscode/extension_api.ts) so Dart, Flutter, and tests share identical types without cross-extension imports. Returned by `activate()` (or `undefined` when SDKs are missing), versioned, returns defensive copies/snapshots (SDKs, DTD URI, outlines/projects, SDK runners, stackable CodeLens suppression), and keeps identity across internal reloads.
- **Test-Only Private API (`privateApi`)**: Defined by `InternalExtensionApi` in [`src/shared/vscode/interfaces.ts`](../src/shared/vscode/interfaces.ts) and attached onto the exported API under [`internalApiSymbol`](../src/shared/symbols.ts) only when `DART_CODE_IS_TEST_RUN` is set. It uses a **string property key** rather than a JavaScript `Symbol()` (since `src/shared/symbols.ts` is duplicated across bundled and unpacked module graphs where distinct `Symbol()` instances would not match) and updates property descriptors on that preserved object in place across internal reloads.
