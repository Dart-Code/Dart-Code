# Debugging and Launch Configuration Resolution

This document explains how Dart-Code resolves launch configurations, selects debugger types and adapters, runs pre-launch checks, and manages debug session lifecycles.

> **Key Implementing Files:**
> - **[`extensions/dart/src/extension/providers/debug_config_provider.ts`](../extensions/dart/src/extension/providers/debug_config_provider.ts)**: `DebugConfigProvider` (launch resolution, `program` and `cwd` inference, debugger selection, pre-launch checks, and last-session snapshots) plus initial and dynamic configuration providers.
> - **[`extensions/dart/src/extension/providers/debug_adapter_descriptor_factory.ts`](../extensions/dart/src/extension/providers/debug_adapter_descriptor_factory.ts)**: `DartDebugAdapterDescriptorFactory` selecting SDK, custom, or legacy Node debug adapters.
> - **[`extensions/dart/src/extension/commands/debug.ts`](../extensions/dart/src/extension/commands/debug.ts)**: `DebugCommands` managing active sessions, custom DAP events, hot reload/restart commands, DevTools integration, and rerun-last state.
> - **[`extensions/dart/src/extension/dart/hot_reload_save_handler.ts`](../extensions/dart/src/extension/dart/hot_reload_save_handler.ts)**: `HotReloadOnSaveHandler` scheduling debounced hot reloads on save or file-watcher events.
> - **[`extensions/dart/src/extension/flutter/vm_service_extensions.ts`](../extensions/dart/src/extension/flutter/vm_service_extensions.ts)**: `VmServiceExtensions` tracking VM services, service extensions, context keys, and toggle persistence across hot restarts.
> - **[`src/shared/vscode/debugger.ts`](../src/shared/vscode/debugger.ts)**: Launch template lookup and merging (`templateFor` and `codeLens`).
>
> **Related Documentation:**
> - **[Extension Architecture, Lifecycle, and Background Services](architecture-and-lifecycle.md)**: Tracker/provider registration, SDK vs. legacy adapter ownership, and process boundaries.
> - **[SDK Discovery and Workspace Classification](sdk-and-workspace-discovery.md)**: Workspace overrides (Bazel, Flutter detection) and SDK paths.
> - **[Test Discovery, Test Model, and Test Explorer](test-explorer.md)**: Pre-assigned session IDs, whole-suite pruning flags, and test execution paths.
>
> **Important:** Any changes to launch config resolution, debugger selection, pre-launch validation, tracker ordering, or session lifecycle behavior must be kept in sync between this document and the implementing files above.

---

## 1. Launch Configuration Resolution, Templates, and Entry Points

### Two-Phase Resolution and Return Semantics

- **Pre-substitution (`resolveDebugConfiguration`)**: Assigns a unique session ID ahead of launch (so early DAP events correlate before `onDidStartDebugSession`; see [`test-explorer.md`](test-explorer.md)) and defaults `type` to `"dart"` and `request` to `"launch"`. Starter `launch.json` entries and dynamic per-project/device/test configs come from `InitialLaunchJsonDebugConfigProvider` and `DynamicDebugConfigProvider` (feature-detected on `DebugConfigurationProviderTriggerKind` for hosts like Theia/Gitpod).
- **Post-substitution (`resolveDebugConfigurationWithSubstitutedVariables`)**: Preserves any `?…` query string on `program` (line-based test runs) during path resolution and reattaches it before launch.
- **Return semantics (`null` vs. `undefined`)**: Returning `null` tells VS Code to open `launch.json` and is reserved for editable config issues (unresolved `${...}` variables in `program` or `cwd`, or non-attach launches with no resolvable `program`). Returning `undefined` aborts silently after dedicated messages or cancellation (Flutter in a Dart-only workspace, missing/ambiguous `test_driver` app, unsupported `WebTest`, missing attach URI, unavailable device/emulator, failed dependency install, or aborting at the pre-launch error prompt).

> **Why `null` and `undefined` differ:** VS Code treats `null` as a prompt to open or create `launch.json`, whereas `undefined` cancels quietly. Reserving `null` for actionable config edits stops environment errors or cancelled prompts from unexpectedly opening `launch.json`.

### Entry Point (`program`) and Working Directory (`cwd`) Precedence

- **Active editor scoping**: When VS Code targets a specific Dart workspace folder, any active editor outside that folder is ignored so folder-scoped launches never pick up an unrelated open file ([#5670](https://github.com/Dart-Code/Dart-Code/issues/5670)).
- **Working directory (`cwd`) precedence**: When omitted, `cwd` defaults in order to: (1) the workspace folder containing an absolute `program` (or, lacking `program`, an absolute active editor file); (2) the target workspace folder passed by VS Code when no absolute entry point exists; or (3) the single open workspace folder, or the common ancestor across multi-root folders. Relative `cwd` and `program` paths resolve against the workspace folder and `cwd`.
- **Entry point (`program`) inference**: On non-attach launches without `program`, considering the active editor only within the preferred folder:
  1. The active file directly if runnable (any `.dart` file in a no-folder workspace; otherwise a test file, a `.dart` file in `bin/`, `tool/`, or `test_driver/`, or `lib/main.dart`).
  2. Walking up from the active file (within the workspace) to its project root—or using the preferred folder directly when no active file yields a root—and probing `lib/main.dart`, `bin/main.dart`, and `bin/<projectFolderName>.dart`.
  3. If none match and neither `bin/` nor `web/` exists, recursing into `example/`.
  4. In a no-folder workspace, falling back to the active editor file.
- **Project root walk-up vs. `cwd`**: Walking up from `program` for `pubspec.yaml` or `.dart_tool/package_config.json` intentionally allows roots *outside* the workspace so external utility scripts still resolve their package root for debugger detection and DevTools ([#4867](https://github.com/Dart-Code/Dart-Code/issues/4867)). An omitted `cwd` narrows to that root only if inside the workspace-derived default `cwd` (falling back to the workspace folder path when unset, such as attach sessions without `program`). Windows paths uppercase drive letters, warn on casing mismatches, and warn if a resolved `program` does not exist on disk (unless the workspace omits target flags, as in Bazel).

### Template Merging (`templateFor` and `codeLens`)

- **Pre-launch merging**: Editor launch commands (`dart.startDebugging`, `dart.startWithoutDebugging`), CodeLens providers, and test runner commands resolve `launch.json` templates *before* calling `vs.debug.startDebugging`, merging the match underneath run-specific fields (`program`, `noDebug`, test filters, coverage flags) so shared `args`, `toolArgs`, `env`, `cwd`, `deviceId`, or `flutterMode` pass through `DebugConfigProvider`.
- **`templateFor` matching**: `"type": "dart"` configs with `templateFor` apply to files at or under that workspace-relative path (`""` applies workspace-wide), preferring an exact `noDebug` match for Run vs. Debug over a match omitting `noDebug` (and injecting the requested `noDebug`).
- **`codeLens` templates**: Configs with `codeLens.for` target `run-file`, `debug-file`, `run-test-file`, `debug-test-file`, `run-test`, or `debug-test` (filtered by workspace-relative `codeLens.path` or `**/` glob, substituting `${debugType}` in titles). When none match, CodeLens falls back to `templateFor` defaults; templates resolving to `"Run"`, `"Debug"`, or (on non-test Flutter files) `"Profile"` replace rather than duplicate built-in lenses.

---

## 2. Debugger Type Selection

Unless `debuggerType` is explicitly set (by name or enum value), `DebugConfigProvider` selects from six `DebuggerType` values (`Dart`, `DartTest`, `Flutter`, `FlutterTest`, `Web`, `WebTest`):

- **Base detection** (first path segment of `program` relative to the discovered project root or `cwd`):
  1. `bin/`, `tool/`, or `.dart_tool/` → **`Dart`**, even inside a Flutter project, so CLI and build scripts run on the Dart VM rather than `flutter run`.
  2. Flutter project folder or workspace Flutter debug override → **`Flutter`**.
  3. Non-Flutter `web/` folder → **`Web`**.
  4. Otherwise → **`Dart`**.
- **Test promotion** (for `_test.dart` files in `test/`, `integration_test/`, or `test_driver/`—or anywhere under `dart.allowTestsOutsideTestFolder`—and folders under `test/` or `integration_test/`, checked relative to the workspace folder so ancestor directory names above the workspace never misclassify projects):
  - `Dart` → **`DartTest`** when the project supports `package:test` (`pubspec.yaml` or workspace override); otherwise stays **`Dart`** (for example, standalone scripts or the Dart SDK repo).
  - `Flutter` → **`FlutterTest`** by default and silently for `integration_test/` (even with `runTestsOnDevice: true`). For non-integration tests, `runTestsOnDevice: true` keeps **`Flutter`** (`flutter run`) when no test filter (`--name`, `--pname`, or `?line=`) is present, or warns and falls back to **`FlutterTest`** if a filter is present.
  - `Web` → **`WebTest`**, which is unsupported and aborts with an error without opening `launch.json`.
- **Post-selection constraints**:
  - **Flutter in a Dart-only workspace**: Launching `Flutter` or `FlutterTest` without discovered Flutter projects aborts, guiding users to open closer to the project root or increase `dart.projectSearchDepth` (since Flutter services and the daemon are inactive; see [`sdk-and-workspace-discovery.md`](sdk-and-workspace-discovery.md)).
  - **`test_driver/` targeting a running instrumented app**: Launching a `FlutterTest` in `test_driver/` without `env.VM_SERVICE_URL` requires **exactly one** active debug session with `ext.flutter.driver` loaded and a VM Service URI (aborting on zero, multiple, or uninitialized sessions), sends `hotRestart` for clean state, and injects its URI into `env.VM_SERVICE_URL`.
  - **Flutter test folder runs**: Any `FlutterTest` targeting a directory forces `noDebug = true`.

> **Why Flutter test folder runs downgrade to `noDebug`:** Unlike `dart test`, which runs files as isolates inside one VM Service session, `flutter test <folder>` spawns a separate VM Service session per file. Because the debug adapter attaches to at most one VM Service session per debug session, folder runs must disable debugging.

---

## 3. Pre-Launch Checks, Adapter Selection, and Tracker Pipeline

### Pre-Launch Validation and Configuration Setup

- **Attach VM Service resolution**: Non-Flutter `attach` configs without `vmServiceInfoFile` accept `vmServiceUri` (or legacy Observatory URI), converting bare ports to `http://127.0.0.1:<port>`, prompting via `dart.promptForVmService` if empty, and aborting if still unset. `flutter.attach` delegates discovery to `flutter attach`, while `flutter.attachProcess` explicitly invokes `dart.promptForVmService`.
- **Device resolution and validation**: Checks `emulatorId` (reusing a matching running emulator device or launching it), then `deviceId` (waiting briefly for arrival), then `FlutterDeviceManager.currentDevice`; missing an explicit `emulatorId` or `deviceId` aborts. Non-attach `Flutter` launches and `integration_test` runs require a supported device (exempting `flutter-tester`): Dart-Code queries supported platforms from the Flutter daemon, shows the device picker if needed (unless prompts are suppressed), and **re-queries supported platforms afterward** because picking a platform can enable it. Valid Flutter sessions append the device label to the session name so concurrent multi-device launches stay distinct ([#4491](https://github.com/Dart-Code/Dart-Code/issues/4491)).
- **Dependencies, tool arguments, and forced debug mode**: Legacy `Web` launches ensure `webdev` is installed via `pub global`. `DebugConfigProvider` maps settings and launch options (additional CLI/test/Flutter args, `dart.suppressTestTimeouts`, `flutterMode`, `flutterPlatform`, `dart.flutterWebRenderer`, `dart.shareDevToolsWithFlutter`, and Bazel custom tool scripts) into `toolArgs` and adapter fields, leaving debugger-internal flags (such as starting paused) to the adapter. `dart.cliConsole` applies only to Dart CLI launches; `"terminal"` or `"externalTerminal"` on Flutter warns and is ignored. For Flutter app `noDebug` launches (not tests or attach) when supported by the SDK and `dart.allowFlutterForcedDebugMode` is enabled, Dart-Code flags the config so the tracker pipeline forces a VM Service connection for features like Widget Inspector navigation while VS Code keeps the session in Run Without Debugging mode ([#4878](https://github.com/Dart-Code/Dart-Code/issues/4878)).
- **Pre-launch error check (`dart.promptToRunIfErrors`)**: On non-attach launches with a `cwd` (when enabled and prompts are allowed), Dart-Code scans `"dart"` error diagnostics under `cwd`, **ignoring errors in `test/` and `integration_test/` unless inside the launched `program`** so unrelated broken tests never block launches. Existing errors trigger a modal **Run Anyway** / **Show Errors** prompt (aborting if not **Run Anyway**).
- **Test suite flagging**: For `DartTest` and `FlutterTest`, Dart-Code flags matching `TestModel` suites (including internal multi-suite test paths) *after* building `toolArgs`—so setting-injected filters count toward whole-suite pruning—before stripping internal-only fields (see Section 4 and [`test-explorer.md`](test-explorer.md)).

### Adapter Selection (`DartDebugAdapterDescriptorFactory`)

1. **Developer overrides**: `dart.customDartDapPath` (`Dart`/`DartTest`) or `dart.customFlutterDapPath` (`Flutter`/`FlutterTest`) runs via the Dart VM.
2. **SDK DAP** (`dart debug_adapter` or `flutter debug_adapter`, or Bazel's custom Flutter tools script, adding `--test` for test types): Used for `Dart`, `DartTest`, `Flutter`, `FlutterTest`, and workspace-forced Flutter sessions.
3. **Legacy Node DAP**: `extensions/dart/out/dist/debug.js` serves only legacy `Web` sessions (frozen; see [`architecture-and-lifecycle.md`](architecture-and-lifecycle.md)).

### Debug Adapter Tracker Pipeline and Ordering

[`extensions/dart/src/extension/extension.ts`](../extensions/dart/src/extension/extension.ts) registers `DebugAdapterTrackerFactory` instances on `"dart"` (plus a read-only `setExceptionBreakpoints` telemetry observer in [`extensions/dart/src/extension/analytics.ts`](../extensions/dart/src/extension/analytics.ts)) to normalize DAP traffic:

- **Message-mutating trackers** (all registered before the logger):
  - *Global evaluation context*: Rewrites `"repl"` evaluate contexts to the active Dart editor URI with unescaped colons and uppercased Windows drive letters ([#5237](https://github.com/Dart-Code/Dart-Code/issues/5237)).
  - *Hex value formatting*: Detects `supportsValueFormattingOptions` on `initialize`, sets `dart-code:supportsDebugValueFormat`, injects `format.hex` from `dart.showDebuggerNumbersAsHex`, and invalidates variables when changed.
  - *Forced debug mode*: Clears `noDebug` on DAP `launch` requests when flagged for Flutter forced debug mode ([#4878](https://github.com/Dart-Code/Dart-Code/issues/4878)).
  - *ANSI color and single-thread compatibility*: Defaults `supportsANSIStyling` to `true` on `initialize` ([#5302](https://github.com/Dart-Code/Dart-Code/issues/5302)) and `allThreadsContinued`/`allThreadsStopped` to `false` on `continued` and `stopped` DAP events ([#5252](https://github.com/Dart-Code/Dart-Code/issues/5252)) for older SDKs.
  - *Error `showUser` stripping*: Clears `showUser` on error responses so VS Code applies default error handling without extra prompts ([#4930](https://github.com/Dart-Code/Dart-Code/issues/4930)).
  - *Default exception pause mode*: Sets `All` and `Unhandled` filter defaults on `initialize` from `dart.defaultExceptionPauseMode`.
- **Lifecycle and logging trackers**:
  - *Launch status progress* (read-only observer): Shows `"Starting debug session…"` after a short grace period (avoiding flicker on fast launches; [#5682](https://github.com/Dart-Code/Dart-Code/issues/5682)) and closes on `launch` response, output, `dart.progress*`, test events, or exit.
  - *DAP logger (`DartDebugAdapterLoggerFactory`, registered last)*: Logs DAP traffic to the `DAP` category and optional `dart.dapLogFile` (expanding `${name}` and `${kind}`).

> **Why `DartDebugAdapterLoggerFactory` is registered last:** VS Code invokes `DebugAdapterTracker`s in registration order. Registering the logger after all mutating trackers ensures captured logs record the exact mutated payloads exchanged with VS Code and the adapter.

---

## 4. Debug Session Lifecycle

### Session Tracking, Custom Events, and Debug Options

- **Active session management (`DebugCommands`)**: Tracks active `"dart"` sessions, updates the Debug Sessions status item (`dart.copyVmServiceUri`) and `"Debug my code / + packages / + SDK"` toggle (sending live `updateDebugOptions` requests and warning once when a breakpoint is set outside the workspace in `"my code"` mode), and updates `dart-code:currentFileIsRunnable` from active editors and LSP outlines for top-level `main()`.
- **Early custom-event queue**: Because VS Code can deliver `onDidReceiveDebugSessionCustomEvent` before `onDidStartDebugSession` ([vscode#71651](https://github.com/microsoft/vscode/issues/71651)), events for unrecognized session IDs are queued and replayed when the start event fires.
- **Custom DAP events**: Handles `dart.debuggerUris` (launching or prompting for DevTools per `openDevTools`), `dart.progress*` (collapsing overlapping hot reload/restart notifications), `dart.exposeUrl` / `flutter.forwardedRequest` (`app.exposeUrl`), `dart.webLaunchUrl` / `flutter.forwardedEvent` (`app.webLaunchUrl`, `app.warning`), Widget Inspector error deep links (`dart.flutter.devToolsDeepLink` and legacy `dart.flutter.widgetErrorInspectData`), `flutter.appStart` / `flutter.appStarted`, `dart.debugMetrics` (heap memory status item), and `dart.log`.

### Hot Reload and Hot Restart

- **Manual and protocol triggers**: `dart.hotReload` and `flutter.hotReload` send DAP `hotReload` (toolbar/touchbar commands run a timeout-bounded `saveAll` first so slow `codeActionsOnSave` do not stall reloading), while `flutter.hotRestart` sends DAP `hotRestart`. DTD `Editor` services (`hotReload` / `hotRestart`) and DevTools sidebar requests forward to the targeted session, and when the debug adapter handles an externally triggered restart or reload (such as VS Code's built-in Restart button sending a DAP `restart` request), it emits `dart.hotRestartRequest` / `dart.hotReloadRequest` back to `DebugCommands` so extension listeners still fire.
- **On-save hot reload (`HotReloadOnSaveHandler`)**: Triggers **hot reload** (never hot restart) on document save, or via a `**/*.dart` file watcher when `dart.previewHotReloadOnSaveWatcher` is enabled (toggled dynamically without reloading). Skips files outside the workspace, inside `.dart_tool/`, files not matching reloadable extensions (`.dart`, `.htm`, `.html`, `.css`, `.frag`, or `dart.hotReloadPatterns`), and **files with active Dart analysis errors**.
- **Save-mode filtering and debouncing**: Configured independently via `dart.hotReloadOnSave` (default `"never"`, `Dart`/`Web`) and `dart.flutterHotReloadOnSave` (default `"manual"`, `Flutter` after `flutter.appStarted`), honoring `never`, `manual`, `manualIfDirty`, `all`, and `allIfDirty` modes (filtering auto-saves and clean saves) and debouncing Dart and Flutter separately so multi-file "Save All" collapses into one reload.

### VM Service Extensions, Context Keys, and Rerun Tracking

- **Services and extensions (`VmServiceExtensions`)**: Tracks `dart.serviceRegistered` (`dart-code:service.<service>`) and `dart.serviceExtensionAdded` (`dart-code:serviceExtension.<ext>`) to gate Flutter debug commands; on `flutter.appStarted`, `noDebug` sessions supporting restart synthesize `reloadSources` so hot reload stays enabled. When the Flutter Inspector's pub-root extension loads, Dart-Code pushes workspace folder paths (`file:///` on Windows, `google3:///` in Google Bazel workspaces).
- **Toggle persistence across hot restarts**: User-toggled Flutter extensions (debug paint, performance overlay, brightness, platform override, repaint rainbow, slow animations, debug banner, paint baselines, inspector select mode) apply across active sessions and cache Dart-Code's overrides. Hot restart clears loaded extension state, and cached overrides automatically re-apply when the new isolate re-registers each extension—unless another tool updates the value via `flutter.serviceExtensionStateChanged`, clearing Dart-Code's override.
- **Session mode, inspector, and cleanup contexts**: `DebugCommands` maintains `dart-code:isInDartDebugSession` (for `Dart` sessions) and the three Flutter mode contexts (`dart-code:isInFlutterDebugModeDebugSession`, `dart-code:isInFlutterProfileModeDebugSession`, and `dart-code:isInFlutterReleaseModeDebugSession`, shared by both `Flutter` and `Web` sessions), plus `dart-code:flutter.isInspectingWidget` (updated via `flutter.serviceExtensionStateChanged`, with `flutter.inspectWidget.autoCancel` exiting select mode briefly after navigation). Services, extensions, mode contexts, and overrides are tracked globally across sessions—resetting toggle overrides when the first fresh session starts and clearing service/extension flags, status items, and the four mode contexts (not `dart-code:flutter.isInspectingWidget`) when the **last** active session exits.
- **Re-running the last session or test**: `DebugConfigProvider` caches the last resolved launch config and workspace folder globally for `dart.rerunLastDebugSession` (`dart-code:hasLastDebugConfig`, `Ctrl/Cmd+Shift+F5` outside debug mode) and separately for test launches (`dart.rerunLastTestDebugSession`, `dart-code:hasLastTestDebugConfig`). Snapshots are captured **after** reattaching any `?…` query string and setting `debuggerType`, but **before** stripping internal multi-suite test paths, so re-running a multi-suite session still flags all suites for Test Explorer pruning before stripping internal fields again prior to adapter launch.
