# Extension Architecture, Lifecycle, and Background Services

This document describes the high-level process topology, activation and reload lifecycle, and bundle/API boundaries of the **Dart** and **Flutter** extensions in the Dart-Code repository.

> **Key Implementing Files:**
> - **[`extensions/dart/src/extension/extension.ts`](../extensions/dart/src/extension/extension.ts)**: Dart extension `activate()` / `deactivate()`, `_dart.reloadExtension`, configuration-change reload detection, and `privateApi` exposure.
> - **[`extensions/flutter/src/extension.ts`](../extensions/flutter/src/extension.ts)**: Companion Flutter extension entry point consuming `PublicDartExtensionApi`.
> - **[`extensions/dart/src/extension/api/extension_api.ts`](../extensions/dart/src/extension/api/extension_api.ts)** & **[`src/shared/vscode/extension_api.ts`](../src/shared/vscode/extension_api.ts)**: Public extension API contract and implementation.
> - **[`src/shared/vscode/interfaces.ts`](../src/shared/vscode/interfaces.ts)**: Test-only `InternalExtensionApi` (`privateApi`) contract.
> - **[`webpack.config.js`](../webpack.config.js)**, **[`tsconfig.json`](../tsconfig.json)**, **[`tsconfig.build.json`](../tsconfig.build.json)**, & **[`eslint.config.js`](../eslint.config.js)**: Bundle entry points, test compilation layout, and module import/state boundary lint rules.
>
> **Important:** Keep this document and the implementing files above in sync whenever architecture, startup ordering, reload/disposal behavior, or bundle/API boundaries change.

---

## 1. Process Topology and Ownership Boundaries

### Dual-Extension Monorepo & SDK Boundary

Dart-Code houses two VS Code extensions—**Dart** (`Dart-Code.dart-code` in [`extensions/dart/package.json`](../extensions/dart/package.json)) and **Flutter** (`Dart-Code.flutter` in [`extensions/flutter/package.json`](../extensions/flutter/package.json))—alongside shared root code (`src/shared/`) and tests (`src/test/`). Both extensions are built, tested, packaged, and released in lock-step (Dart first, then Flutter) from this repository, replacing the legacy standalone `Dart-Code/Flutter` repository.

Both extensions declare `extensionKind: ["workspace"]` and act as **workspace-host coordinators** rather than reimplementing language tooling in TypeScript:

- **Dart vs. Flutter extension split**: Almost all Dart *and* Flutter tooling—SDK/workspace discovery, LSP, DTD, DevTools, Flutter Daemon, DAP adapters, Widget Preview, commands, trees, and settings—lives in `extensions/dart/`. `extensions/flutter/` is a thin companion extension declaring `"extensionDependencies": ["Dart-Code.dart-code"]`; its `activate()` ([`extensions/flutter/src/extension.ts`](../extensions/flutter/src/extension.ts)) awaits `Dart-Code.dart-code`, guards against `undefined` exports (for example if Dart exited early due to missing SDKs), and consumes [`PublicDartExtensionApi`](../src/shared/vscode/extension_api.ts).
- **Dart and Flutter SDKs own language and runtime tooling**: Parsing, type analysis, diagnostics, completion, refactoring, formatting, DAP debug adapters, the Dart Tooling Daemon (DTD), DevTools, the MCP server, and Flutter build/device commands all live in the SDKs. Keeping them there ensures behavior matches the active SDK version and is shared across editors.
- **No Dart parsing in TypeScript**: Do not write Dart parsers, lexers, or tokenizers in extension code. Language semantics belong in the Dart analysis server / LSP; if protocol output is ambiguous, prefer updating the SDK server or using a simple documented heuristic.

### Coordinated External Processes

The Dart extension coordinates seven external tool surfaces, sharing [`StdIOService`](../src/shared/services/stdio_service.ts) for custom line-delimited JSON stdio daemons (`FlutterDaemon`, `DartToolingDaemonProcess`, `DevToolsService`, and `FlutterWidgetPreviewServer`):

- **LSP Analysis Server** (`dart language-server --protocol=lsp`, [`extensions/dart/src/extension/analysis/analyzer.ts`](../extensions/dart/src/extension/analysis/analyzer.ts)): Long-lived stdio language server managed via `vscode-languageclient`. Provides diagnostics, navigation, completions, refactors, outlines, and closing labels, and connects to DTD over WebSocket when LSP-over-DTD is supported.
- **Dart Tooling Daemon (DTD)** (`dart tooling-daemon --machine`, [`extensions/dart/src/extension/dart/tooling_daemon.ts`](../extensions/dart/src/extension/dart/tooling_daemon.ts), [`src/shared/services/tooling_daemon.ts`](../src/shared/services/tooling_daemon.ts)): Shared WebSocket/JSON-RPC hub spawned by the extension. Dart-Code pushes IDE workspace roots (via `FileSystem.setIDEWorkspaceRoots`), registers `Editor` services (active editor location, devices, debug sessions, code navigation, hot reload/restart, and DevTools page opening), and forwards VM Service registrations so LSP, DevTools, Widget Preview, MCP clients, and third-party extensions can coordinate through one daemon.
- **DevTools Server** (`dart devtools --machine --allow-embedding`, [`extensions/dart/src/extension/sdk/dev_tools/manager.ts`](../extensions/dart/src/extension/sdk/dev_tools/manager.ts)): Serves the DevTools web app for embedded editor webviews, sidebar views, and external browsers; receives VM Service registrations and connects to DTD.
- **Flutter Daemon** (`flutter daemon`, [`extensions/dart/src/extension/flutter/flutter_daemon.ts`](../extensions/dart/src/extension/flutter/flutter_daemon.ts)): Long-lived stdio daemon started only for Flutter workspaces to track devices, emulators, and supported platforms. In remote/custom workspaces, it can attach to a forwarded local daemon port via `nc` (`dart.daemonPort` or a local device-exposer extension) instead of spawning `flutter daemon` remotely.
- **DAP Debug Adapters** (`dart debug_adapter` / `flutter debug_adapter`, [`extensions/dart/src/extension/providers/debug_adapter_descriptor_factory.ts`](../extensions/dart/src/extension/providers/debug_adapter_descriptor_factory.ts)): Spawned per debug or test session by VS Code. Dart and Flutter sessions (and forced-Flutter workspaces) use the SDK DAP adapters; legacy TypeScript adapters in `extensions/dart/src/debug/` (bundled to `extensions/dart/out/dist/debug.js`) exist only for the remaining legacy Web debug target (`WebDebugSession`) and should not be modified.
- **Dart SDK MCP Server & LM Tools** (`dart mcp-server`, [`extensions/dart/src/extension/providers/mcp_server_definition_provider.ts`](../extensions/dart/src/extension/providers/mcp_server_definition_provider.ts), [`src/shared/vscode/mcp.ts`](../src/shared/vscode/mcp.ts)): Registered declaratively via `vs.lm.registerMcpServerDefinitionProvider` so VS Code spawns and manages `dart mcp-server` lazily when requested, paired with IDE-integrated Language Model Tools (`get_dart_tooling_daemon_dtd_uri`, `dart_format`, `dart_fix`).
- **Flutter Widget Preview** (`flutter widget-preview start --machine --web-server`, [`extensions/dart/src/extension/flutter/widget_preview/widget_preview_manager.ts`](../extensions/dart/src/extension/flutter/widget_preview/widget_preview_manager.ts), [`extensions/dart/src/extension/flutter/widget_preview_server.ts`](../extensions/dart/src/extension/flutter/widget_preview_server.ts)): Optional Flutter web server for embedded or sidebar widget previews; waits for DTD (and DevTools if already starting) before launching.

---

## 2. Activation Ordering and Eager vs. Deferred Startup

VS Code activates the Dart extension from [`extensions/dart/package.json`](../extensions/dart/package.json) activation events (`pubspec.yaml`, `analysis_options.yaml`, `.dart_tool`, `*.dart`, `dart.create`/`flutter.create` trigger files, explicit `onCommand:` triggers for Flutter commands implemented in Dart, Dart/Flutter task types, URI handling, and dynamic debug configuration); [`extensions/flutter/package.json`](../extensions/flutter/package.json) declares `"extensionDependencies": ["Dart-Code.dart-code"]`, contributes the pre-activation global Flutter commands (`flutter.createProject`, `flutter.doctor`, `flutter.upgrade`, which implicitly activate Flutter and its Dart dependency via `onCommand:`), declares `onUri`, and is otherwise activated on demand by Dart when a workspace uses Flutter. Inside `activate()` ([`extensions/dart/src/extension/extension.ts`](../extensions/dart/src/extension/extension.ts)), initialization follows strict ordering constraints:

1. **Early environment and config wiring before SDK scanning**: Caches are cleared, logging and `_dart.reloadExtension` are registered, `toolEnv` is initialized, and the initial `onDidChangeConfiguration` listener is attached *before* `sdkUtils.scanWorkspace()`. This ensures interactive SDK selection (such as "Locate SDK") reloads `config` and `toolEnv` immediately. If required SDKs are still missing, `activate()` delegates to `sdkUtils.handleMissingSdks()` and returns `undefined` early without starting background services (which dependents such as [`extensions/flutter/src/extension.ts`](../extensions/flutter/src/extension.ts) check via `!dartExt.exports`).
2. **Scoped terminal `PATH` injection**: When `dart.addSdkToTerminalPath` is enabled, only the active SDK's `bin/` directory (`flutter/bin` for Flutter workspaces, otherwise `dart/bin`) is prepended to `context.environmentVariableCollection` (keeping internal `toolEnv` overrides out of user terminals). When disabled, the collection is explicitly cleared because VS Code persists it across reloads.
3. **New-project triggers before starting the analyzer**: On initial activation (`!isRestart`), `await handleNewProjects()` ([`extensions/dart/src/extension/user_prompts.ts`](../extensions/dart/src/extension/user_prompts.ts)) runs to completion before creating DTD or `LspAnalyzer`. Waiting prevents transient errors during scaffolding/initial `pub get` and avoids startup races such as Dart-Code#2793.
4. **DTD before LSP and downstream consumers**: `VsCodeDartToolingDaemon` is instantiated before `LspAnalyzer`, `DevToolsManager`, `FlutterWidgetPreviewManager`, and `McpTools` so every consumer receives the shared `dtdUri` promise and `extensionApiModel` can publish it. DTD's working directory is set to the first Dart project (or first Dart workspace folder) because DTD uses its CWD as the project root (`dart-lang/sdk#64641`). Because `DebugCommands` depends on `analyzer.fileTracker` and `devTools`, it is created later and handed to DTD asynchronously via `debugCommandsCompleter`.
5. **Eager vs. lazy service startup**:
   - **Eager**: `FlutterDaemon` (in Flutter workspaces), DTD (when supported and not disabled), and `LspAnalyzer`.
   - **DevTools Server (lazy by default, eager when shared)**: Starts on first DevTools launch, unless `workspaceContext.config.startDevToolsServerEagerly` is set—which happens automatically for Flutter workspaces with `dart.shareDevToolsWithFlutter` enabled (so a running DevTools URL can be passed to `flutter run`) and in custom Bazel workspace configurations ([`src/shared/utils/workspace.ts`](../src/shared/utils/workspace.ts)).
   - **Widget Preview (configurable)**: Driven by `dart.flutterWidgetPreview` (`startLazily`, `startEagerly`, or `disabled`). In sidebar mode, the webview container registers immediately and starts the server once resolved (or immediately when `startEagerly` is configured).
   - **MCP & LM Tools (VS Code-managed, feature-detected)**: `DartMcpServerDefinitionProvider` and `McpTools` are guarded by API feature checks and `try`/`catch` blocks so unsupported or older VS Code builds fail gracefully without breaking activation.
6. **Deferred startup `pub` checks**: Initial package checks (`checkForPackages()`) are scheduled via `runWhenReadyOrAfterTimeout(analyzer.onInitialAnalysis, fiveSecondsInMs, ...)` ([`src/shared/utils/promises.ts`](../src/shared/utils/promises.ts)) unless `disableAutomaticPub` is set. Deferring avoids competing with the LSP initialization handshake on startup while guaranteeing checks still run on large workspaces or if initial analysis fails to complete.
7. **Non-awaited companion Flutter extension activation**: When `workspaceContext.shouldLoadFlutterExtension` is true, `flutterExtension.activate()` is triggered without `await`ing it (with an error handler and log-header rebuild on completion). Because [`extensions/flutter/src/extension.ts`](../extensions/flutter/src/extension.ts) awaits `dartExt.activate()` to read its exported API, awaiting Flutter from Dart's `activate()` would cause a mutual activation deadlock.
8. **Post-startup workspace watchers**: Dart-only workspaces register `FlutterProjectWatcher` ([`extensions/dart/src/extension/flutter/flutter_project_watcher.ts`](../extensions/dart/src/extension/flutter/flutter_project_watcher.ts)) to prompt for a reload if a Flutter `pubspec.yaml` appears. `onDidChangeWorkspaceFolders` rescans and prompts for a reload if Flutter or Fuchsia workspace classification changed (otherwise firing `onPackageMapChange` and re-checking packages), and a `**/.dart_tool/package_config.json` watcher clears caches and fires `onPackageMapChange`.

---

## 3. Internal Reloads, Restarts, and Disposal

### Coalesced Internal Reloads (`_dart.reloadExtension`)

Rather than forcing a full VS Code window reload when SDKs, workspace classification, or startup settings change, Dart-Code supports an in-process restart via `_dart.reloadExtension` ([`extensions/dart/src/extension/extension.ts`](../extensions/dart/src/extension/extension.ts)):

- **Sequence**: `deactivate(true, reason)` → `disposeAllAsync(context.subscriptions)` → `activate(context, true)`, tagged with an [`ExtensionRestartReason`](../src/shared/constants.ts) for telemetry and analyzer `--start-reason`. User-confirmed restarts route through [`promptToReloadExtension()`](../extensions/dart/src/extension/utils.ts).
- **Overlap coalescing**: Concurrent reload requests share a single module-level `reloadPromise` so teardown and re-activation never interleave or spawn duplicate background processes.
- **Unified server restart**: Manual `dart.restartAnalysisServer` ([`extensions/dart/src/extension/commands/analyzer.ts`](../extensions/dart/src/extension/commands/analyzer.ts)) captures a `ringLog` snapshot and invokes `_dart.reloadExtension` rather than restarting only LSP, keeping DTD, DevTools, and dependent state consistent.

### Reload Triggers and Settings Categories

Configuration changes are debounced (`dart.configChangeDebounceDelayMs`, default 2 seconds) and diffed against `getSettingsThatRequireRestart()` in [`extensions/dart/src/extension/extension.ts`](../extensions/dart/src/extension/extension.ts) (see that helper for the exact list). Four categories require an automatic internal reload:

- **SDK paths & discovery**: Configured Dart/Flutter SDK locations and multi-SDK list lengths (for example, `dart.sdkPath`, `dart.flutterSdkPath`).
- **Analyzer startup & diagnostics**: Custom analyzer paths, VM/diagnostic ports, and extra server or VM arguments.
- **Log file paths**: Per-category and analyzer instrumentation/session log files opened during startup.
- **Activation-time registrations & device startup**: Editor decorations/CodeLenses registered during activation and startup-only device behavior (such as `dart.closingLabels`, `dart.showMainCodeLens`, and `dart.flutterSelectDeviceWhenConnected`).

Settings outside `getSettingsThatRequireRestart()` do not trigger an automatic reload: some apply dynamically (such as `dart.env` / telemetry flags updating `toolEnv`, `dart.showSkippedTests` updating `TestModel`, or `dart.mcpServer*` refreshing MCP definitions), whereas other activation-only settings (such as `dart.addSdkToTerminalPath` and startup-only UI or service toggles) require a manual restart to take effect. If `sdkPath` or `flutterSdkPath` changes within 1.5 seconds of activation, Dart-Code displays a warning with filtered startup logs so users can identify external tools causing restart churn.

Non-configuration events that also trigger `_dart.reloadExtension` (directly or via prompt) include workspace folder Flutter/Fuchsia classification changes, `FlutterProjectWatcher`, SDK `version` file updates on disk, interactive SDK locate/clone/upgrade flows, enabling a new Flutter platform, and unrecoverable daemon failures.

### Crash and Restart Recovery Principles

- **LSP Analysis Server (`DartErrorHandler`)**: Automatically restarts after unexpected post-startup crashes up to `maxRestartCount = 2` times within a 3-minute sliding window, notifying the user with logs. Whenever the client enters `Running`, it reconnects to DTD; whenever it leaves `Running`, it resets `statusItem.busy` and `isAnalyzing` so progress never sticks. It refuses automatic restarts when already disposed, when a crash occurs during startup (`Starting` or `StartFailed`), or when the crash-loop threshold (3 crashes within 3 minutes) is exceeded, prompting the user to reload instead.
- **Flutter Daemon**: Prompts to reload (throttled to 10 minutes) on unclean exit, failed stdin writes, or missed 60-second `daemon.version` pings for remote forwarded (`nc`) daemons. Key startup/discovery calls (`device.enable`, `emulator.getEmulators`, `daemon.getSupportedPlatforms`) wrap requests with `withRecordedTimeout` (20-second caller fallback; 2-minute hang detection logging telemetry and prompting on macOS), and startup callers waiting on daemon initialization settle quietly if the daemon exits mid-startup (or during shutdown) while explicit post-exit actions still surface the prompt.
- **DTD**: Does not auto-respawn independently because connected tools and extensions hold its ephemeral WebSocket URI and auth secret. WebSocket closure clears the live connection, settles `connected`, rejects pending requests, and waits 5 seconds before showing a reload prompt (10-minute throttle) so process termination takes precedence; on process exit, its status bar item also becomes a manual reload trigger.
- **DevTools & Widget Preview**: DevTools clears `devtoolsUrl`, resets its status bar item, and resets `portToBind` to `0` on non-zero exit so a conflicting reused port does not poison future retries. Widget Preview rejects its `previewUrl` promise on exit so pending webviews fail cleanly.

### Staged Teardown and `deactivate()` Cleanup

`deactivate()` ([`extensions/dart/src/extension/extension.ts`](../extensions/dart/src/extension/extension.ts)) performs staged teardown with bounded disposal timeouts for subscriptions and the analyzer:

- Cancels `pendingConfigReloadTimer` and `startupPackageCheck`, and clears `previousSettingsObject` immediately so configuration events firing during teardown cannot schedule a new reload.
- Clears `extensionApiModel`, then runs `tryCleanup()` in `Promise.allSettled` across command context resets, `LspAnalyzer.dispose()`, `flutterDaemon.shutdown()`, and per-category file loggers.
- [`disposeAllAsync()`](../src/shared/utils.ts) bounds `LspAnalyzer.dispose()` and the subsequent `context.subscriptions` disposal (run after `deactivate()` during `_dart.reloadExtension`) to **3 seconds**. `LspAnalyzer` awaits `clientStartPromise` before calling `client.stop()` while `handleDisposeCleanup()` force-kills the analyzer process after 3 seconds if it has not exited (which also unblocks a stalled startup), and `StdIOService.dispose()` terminates tracked `additionalPidsToTerminate` alongside the main child process. By contrast, `flutterDaemon.shutdown()` runs inside `deactivate()` before `context.subscriptions` disposal by racing `daemon.shutdown` against `processExit` without its own timeout if the daemon neither replies nor exits.
- Waits briefly (100 ms) for log queues to flush; on full shutdown it then closes `logger`, `ringLogger`, and `extensionLog`, whereas on internal restarts (`isRestart = true`) it waits 300 ms before re-activating.

### State Preserved Across Internal Restarts vs. Persistent Storage

During `_dart.reloadExtension` (`isRestart = true`), specific module-level state intentionally survives across `deactivate()`/`activate()`:

- **API and log singletons**: `exportedApi` and `extensionApiModel` keep object identity (on `deactivate()`, `extensionApiModel.clear()` clears live internal references and `codeLensSuppressions`; `activate()` repopulates Dart's internal references, while external callers must re-register any CodeLens suppressions if needed), preserving external extension references and `onSdksChanged`/`onDtdUriChanged` subscriptions. `ringLog` (last 500 events), `ringLogger`, `EmittingLogger`, and the main `extensionLog` (unless `extensionLogFile` changed) also persist.
- **DevTools continuity**: `portToBind` and `devToolsEmbeddedViews` in [`extensions/dart/src/extension/sdk/dev_tools/manager.ts`](../extensions/dart/src/extension/sdk/dev_tools/manager.ts) persist across restarts so open DevTools browser tabs remain valid on the same port and open embedded panels reload cleanly against the new server/DTD.
- **Session-level flags and initial-only skips**: `extensionTotalSessionStart`, `experiments`, `perSessionWebviewStateKey`, `dartCapabilities`/`flutterCapabilities` singletons (updated in place), and one-shot/rate-limited session guards (`forcedReanalyzeCount`, one-shot TODO/analyzer error flags) persist. `handleNewProjects()` and `analytics.logExtensionActivated()` are skipped when `isRestart` is true, and `showUserPrompts()` is skipped both on internal restarts (`isRestart`) and during test runs (`isDartCodeTestRun`) so co-loading `Dart-Code.flutter` in tests does not trigger live survey fetches or settings prompts.

For durable storage across VS Code sessions, all state goes through the [`Context`](../src/shared/vscode/workspace.ts) wrapper (enforced by the `dart-code/no-extension-context-state` ESLint rule) with explicit scoping: `globalState` (cross-profile user JSON file), `profileState` (active VS Code profile), and `workspaceState` (active workspace).

---

## 4. Bundle and API Boundaries

### Monorepo Packaging, Bundles, and Test Compilation

Build, packaging, and test compilation split the monorepo cleanly along extension and runtime boundaries:

- **Root workspace vs. pure extension manifests**: Root [`package.json`](../package.json) (`"name": "dart-code-workspace"`, `"private": true`) holds shared scripts and dependencies/lockfile. [`extensions/dart/package.json`](../extensions/dart/package.json) and [`extensions/flutter/package.json`](../extensions/flutter/package.json) are pure VS Code extension manifests (no `scripts`, `dependencies`, `devDependencies`, `optionalDependencies`, or `overrides`) kept in sync on `version`, `publisher`, and `engines.vscode` and packaged independently with `vsce package --no-dependencies`. Automated tests in [`src/test/dart/extension.test.ts`](../src/test/dart/extension.test.ts) verify manifest sync and ensure root `@types/vscode` does not exceed `engines.vscode`.
- **Single Webpack config & three runtime bundles ([`webpack.config.js`](../webpack.config.js))**: Outputs three CommonJS bundles under `extensions/`:
  - `extensions/dart/out/dist/extension.js` ← [`extensions/dart/src/extension/extension.ts`](../extensions/dart/src/extension/extension.ts)
  - `extensions/dart/out/dist/debug.js` ← [`extensions/dart/src/debug/debug_entry.ts`](../extensions/dart/src/debug/debug_entry.ts) (legacy standalone debug adapter)
  - `extensions/flutter/out/dist/extension.js` ← [`extensions/flutter/src/extension.ts`](../extensions/flutter/src/extension.ts)
  A single Webpack configuration with `ts-loader` (`onlyCompileBundledFiles: true`) shares one TypeScript program and emits one summary per watch cycle, avoiding a `MultiStats` pitfall where VS Code's `$ts-webpack-watch` task matcher completes before reading errors from a second compiler.
- **Unpacked test compilation ([`tsconfig.json`](../tsconfig.json), [`tsconfig.build.json`](../tsconfig.build.json))**: `npm run build-tests` compiles `src/shared/` and `src/test/` unpacked into `extensions/dart/out/` (`extensions/dart/src/extension`, `extensions/dart/src/debug`, and `extensions/flutter/src` are excluded from `tsconfig.build.json` root inputs, though `tsc` still compiles any legacy helper modules in `extensions/dart/src/debug/` directly imported by tests, which ESLint permits while blocking extension imports). Emitting compiled tests inside `extensions/dart/out/` ensures VS Code resolves `require("vscode")` inside tests against `Dart-Code.dart-code`'s extension context.
- **Local dev and test co-loading ([`.vscode/launch.json`](../.vscode/launch.json), [`src/test/test_all.ts`](../src/test/test_all.ts))**: The default `"Extensions"` launch configuration and Flutter/multi-project test suites pass dual `--extensionDevelopmentPath` arguments to co-load both `extensions/dart` and `extensions/flutter` (exercising real Flutter extension activation, verified by [`src/test/flutter/extension.test.ts`](../src/test/flutter/extension.test.ts)). `"Extension (Dart only)"` and pure-Dart test suites load only `extensions/dart` with `--disable-extension=Dart-Code.flutter` to keep Dart-only behavior tested in isolation.

### Enforced Import Rules & Multi-Bundle `src/shared/` Invariant

[`eslint.config.js`](../eslint.config.js) enforces three import boundaries:

- Code in `extensions/dart/src/extension/` and `extensions/flutter/src/` cannot be imported outside its own extension folder (blocking cross-extension runtime imports as well as imports from `src/shared/` or `src/test/`).
- Code in `extensions/dart/src/debug/` cannot be imported outside itself (except in `src/test/`).
- Code in `src/shared/` cannot import `vscode` except inside `vscode/` subfolders (`src/shared/vscode/`), keeping core shared utilities host-agnostic.

Because `src/shared/` is bundled separately into each Webpack bundle (`extensions/dart/out/dist/{extension,debug}.js`, `extensions/flutter/out/dist/extension.js`) *and* loaded unpacked from `extensions/dart/out/src/shared/` during tests, every `src/shared/` module can be instantiated multiple times in the same host process. Consequently, `src/shared/` must not hold mutable global/singleton state (immutable constants and lazy caches of deterministic environment values such as OS/WSL detection are fine), and `instanceof` must not be used on `src/shared/` classes across any bundle boundary (extension↔test or Dart↔Flutter) because constructors differ across module graphs.

### Public Extension API (`PublicDartExtensionApi`)

Defined in [`src/shared/vscode/extension_api.ts`](../src/shared/vscode/extension_api.ts) and implemented by `PublicDartExtensionApiImpl` / `extensionApiModel` in [`extensions/dart/src/extension/api/extension_api.ts`](../extensions/dart/src/extension/api/extension_api.ts), the public API is returned by `activate()` (or `undefined` if required SDKs were missing) for the companion Flutter extension and third-party extensions:

- **Shared contract, versioned and immutable**: Placing the interface in `src/shared/` lets `extensions/dart/`, `extensions/flutter/`, and `src/test/` share identical types without cross-extension imports. The API exposes `version` (`3`), SDK discovery (`sdks`, `onSdksChanged`), DTD URI (`dtdUri`, `onDtdUriChanged`), `workspace` (`getOutline`, `findProjectFolders`), `sdk` (`runDart`, `runPub`, `startDart`), and `features` (`codeLens.suppress` with stackable disposables). Returned objects and events provide copies/snapshots so callers cannot mutate internal state.
- **Stable across internal reloads**: `exportedApi` is instantiated once at module load and backed by `extensionApiModel`, keeping caller references and event subscriptions valid across `_dart.reloadExtension`.

### Test-Only Private API (`privateApi`)

Defined by [`InternalExtensionApi`](../src/shared/vscode/interfaces.ts) and attached to `exportedApi` under [`internalApiSymbol`](../src/shared/symbols.ts) (`"_privateApi"`) **only when `isDartCodeTestRun` (`DART_CODE_IS_TEST_RUN`) is set**:

- **Cross-bundle test bridge**: Gives tests access to internal extension services without importing `extensions/dart/src/extension/` (which would violate ESLint and load duplicate unpacked extension state).
- **String property key**: `internalApiSymbol` uses a string literal rather than a JavaScript `Symbol()` because `src/shared/symbols.ts` is duplicated across the Webpack bundle and unpacked test code, where distinct `Symbol()` instances would not match.
- **Live property attachment**: Copied onto `exportedApi[internalApiSymbol]` with `Object.defineProperties()` so getters and references stay live across internal reloads.
