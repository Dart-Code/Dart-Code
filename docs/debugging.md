# Debugging and Launch Configuration Resolution

This document explains how Dart-Code resolves launch configurations, selects debugger types and adapters, runs pre-launch checks, and manages debug session lifecycles.

> **Key Implementing Files:**
> - **[`extensions/dart/src/extension/providers/debug_config_provider.ts`](../extensions/dart/src/extension/providers/debug_config_provider.ts)**: Launch resolution, entry-point/`cwd` inference, debugger selection, pre-launch validation, and rerun-last snapshots.
> - **[`extensions/dart/src/extension/providers/debug_adapter_descriptor_factory.ts`](../extensions/dart/src/extension/providers/debug_adapter_descriptor_factory.ts)**: Selection among custom overrides, SDK DAP adapters, and the frozen legacy Node adapter.
> - **[`extensions/dart/src/extension/commands/debug.ts`](../extensions/dart/src/extension/commands/debug.ts)**: Active session tracking, custom DAP events, hot reload/restart commands, DevTools integration, and rerun-last execution.
> - **[`extensions/dart/src/extension/dart/hot_reload_save_handler.ts`](../extensions/dart/src/extension/dart/hot_reload_save_handler.ts)**: Debounced hot reload on save or file-watcher updates.
> - **[`extensions/dart/src/extension/flutter/vm_service_extensions.ts`](../extensions/dart/src/extension/flutter/vm_service_extensions.ts)**: VM service/extension state tracking and toggle persistence across hot restarts.
> - **[`src/shared/vscode/debugger.ts`](../src/shared/vscode/debugger.ts)**: Launch template lookup and merging for `templateFor` and `codeLens` configurations.
>
> **Related Documentation:**
> - **[Extension Architecture, Lifecycle, and Background Services](architecture-and-lifecycle.md)**: Tracker/provider registration, SDK vs. legacy adapter ownership, and process boundaries.
> - **[SDK Discovery and Workspace Classification](sdk-and-workspace-discovery.md)**: Workspace overrides (Bazel, Flutter detection) and SDK paths.
> - **[Test Discovery, Test Model, and Test Explorer](test-explorer.md)**: Pre-assigned session IDs, whole-suite pruning flags, and test execution paths.
>
> **Important:** Any changes to launch config resolution, debugger selection, pre-launch validation, tracker ordering, or session lifecycle behavior must be kept in sync between this document and the implementing files above.

---

## 1. Launch Configuration Resolution and Templates

Before VS Code spawns a debug adapter for a `"dart"` session, [`DebugConfigProvider`](../extensions/dart/src/extension/providers/debug_config_provider.ts) (implementing VS Code's `DebugConfigurationProvider` interface) resolves and validates the launch configuration, while companion initial and dynamic providers supply starter and on-the-fly configurations. Editor launch commands, CodeLenses, and test commands also merge `launch.json` templates before invoking VS Code's debugger.

- **Two-phase resolution**: Pre-substitution resolution assigns a unique session ID ahead of launch (so early DAP events correlate before VS Code's session start event; see [`test-explorer.md`](test-explorer.md)) and fills default `type`/`request` values. Post-substitution resolution preserves any line-filter query string on `program` across path normalization and reattaches it before launching.
- **`null` vs. `undefined` return semantics**: Returning `null` from `DebugConfigProvider` prompts VS Code to open `launch.json` and is reserved for editable config issues (unresolved variables or a missing launch `program`). Returning `undefined` aborts silently after dedicated errors or cancellation (unsupported workspaces/targets, missing attach URIs or devices, failed setup, or aborting at a pre-launch prompt).

> **Why `null` and `undefined` differ:** VS Code treats a `null` return from `DebugConfigurationProvider` as a prompt to open or create `launch.json`, whereas `undefined` cancels quietly. Reserving `null` for actionable config edits stops environment errors or cancelled prompts from unexpectedly opening `launch.json`.

- **Entry point (`program`) precedence**: When VS Code targets a specific workspace folder, active editors outside that folder are ignored so folder-scoped launches never pick up an unrelated open file ([#5670](https://github.com/Dart-Code/Dart-Code/issues/5670)). Omitted `program` infers a runnable active file or probes standard project entry points.
- **Working directory (`cwd`) precedence**: Omitted `cwd` defaults to the workspace folder containing the absolute `program` (or active editor), the targeted workspace folder, or the open workspace root/common ancestor. Walking up from `program` for a project root intentionally checks outside the workspace so external utility scripts resolve their package ([#4867](https://github.com/Dart-Code/Dart-Code/issues/4867)), while omitted `cwd` narrows to that root only if it lies inside the workspace-derived default.
- **Template merging (`templateFor` and `codeLens`)**: Editor launch commands, CodeLenses, and test commands resolve `launch.json` templates before starting debugging, merging the matched template beneath run-specific fields (`program`, `noDebug`, test filters, coverage flags). `templateFor` matches files by workspace-relative folder (preferring matching Run/Debug `noDebug` polarity), while `codeLens` templates target specific CodeLens slots and replace built-in lenses when titles match.
- **`toolArgs` ordering and override precedence**: `launch.json` `toolArgs` stay first (required by `customToolReplacesArgs`, where user arguments replace leading subcommands such as `run` or `test`), followed by settings-based additional args (`dart.*AdditionalArgs`), and then extension-generated defaults. Because Dart's `args` parser lets later single-value flags override earlier ones, extension-generated defaults skip any option already present in `toolArgs` or additional-args settings—accounting for `--option=value` forms, short/long aliases, negated flags, and mutually exclusive or equivalent flags (such as build-mode or timeout flags).

---

## 2. Debugger Type Selection

Unless `debuggerType` is specified explicitly, `DebugConfigProvider` selects from `Dart`, `DartTest`, `Flutter`, `FlutterTest`, `Web`, and `WebTest`:

- **Base detection**: Paths starting under `bin/`, `tool/`, or `.dart_tool/` resolve to `Dart` even inside Flutter projects so CLI and build scripts run on the Dart VM rather than `flutter run`. Remaining projects resolve to `Flutter` (when in a Flutter project or workspace override), `Web` (non-Flutter `web/` folders), or `Dart`.
- **Test promotion and workspace guards**: Test files and folders promote `Dart` to `DartTest` only when `package:test` is supported (otherwise remaining `Dart` for standalone scripts or the Dart SDK repo), and promote `Web` to `WebTest` (unsupported, aborting cleanly). Flutter tests promote to `FlutterTest`, except unfiltered non-integration tests with `runTestsOnDevice` enabled remain `Flutter`; launching Flutter targets in a Dart-only workspace aborts with guidance (see [`sdk-and-workspace-discovery.md`](sdk-and-workspace-discovery.md)).
- **`test_driver/` and test folder constraints**: `FlutterTest` runs under `test_driver/` without an explicit VM Service URI require a single active instrumented app session, hot-restart it, and inject its URI. Any `FlutterTest` targeting a directory forces `noDebug` to `true`.

> **Why Flutter test folder runs downgrade to `noDebug`:** Unlike `dart test`, which runs files as isolates inside one VM Service session, `flutter test` on a folder spawns a separate VM Service session per file. Because the debug adapter attaches to at most one VM Service session per debug session, folder runs must disable debugging.

---

## 3. Pre-Launch Checks, Adapter Selection, and Tracker Pipeline

- **Attach commands and URI discovery**: Non-Flutter attach launches prompt for a VM Service URI when omitted (via `dart.promptForVmService`, using a hybrid QuickPick to discover active local DTD sessions on supported SDKs or falling back to a plain input box; see [`devtools-and-dtd.md`](devtools-and-dtd.md)), whereas `flutter.attach` delegates discovery to `flutter attach`.
- **Flutter attach `cwd` and URI normalization**: Flutter attach requests with an explicit `vmServiceUri` normalize WebSocket URIs (`ws://.../ws`) to their HTTP base form (`http://.../`) because `flutter attach --debug-uri` appends `/ws` itself. Because attach requests have no `program` to narrow `cwd` from and `flutter attach` requires a Flutter project root, `flutter.attach` and `flutter.attachProcess` explicitly select `Flutter` and (outside forced-Flutter workspaces) resolve a Flutter project folder for `cwd` before launching ([#6635](https://github.com/Dart-Code/Dart-Code/issues/6635)).
- **Device checks and session naming**: Non-attach Flutter app and integration-test launches validate a project-supported device with the Flutter daemon against the resolved project root (falling back to `cwd`, and re-checking supported platforms if the device picker enabled one) and append the device label to the session name so concurrent multi-device sessions stay distinct ([#4491](https://github.com/Dart-Code/Dart-Code/issues/4491)).
- **Pre-launch error check and forced debug mode**: When `dart.promptToRunIfErrors` is enabled, non-attach launches scan Dart errors under `cwd`—intentionally **ignoring errors in `test/` and `integration_test/` unless launching that file** so unrelated broken tests never block app launches. For Flutter app `noDebug` launches when supported, Dart-Code flags the session for forced debug mode so the adapter connects a VM Service for tooling (such as Widget Inspector navigation) while VS Code keeps the session in Run Without Debugging mode ([#4878](https://github.com/Dart-Code/Dart-Code/issues/4878)). Test runs flag matching `TestModel` suites after building `toolArgs` so setting-injected filters count toward whole-suite pruning (see [`test-explorer.md`](test-explorer.md)).
- **Adapter selection and tracker pipeline**: [`DartDebugAdapterDescriptorFactory`](../extensions/dart/src/extension/providers/debug_adapter_descriptor_factory.ts) picks custom developer DAP overrides first, then SDK DAP adapters (`dart` / `flutter`), reserving the frozen legacy Node adapter only for legacy `Web` sessions (see [`architecture-and-lifecycle.md`](architecture-and-lifecycle.md)). A pipeline of `DebugAdapterTrackerFactory` observers and mutators bridges VS Code and SDK DAP differences (such as active-file REPL evaluation context, forced debug mode, older-SDK compatibility defaults, progress notifications, and DAP logging).

> **Why the DAP logger tracker is registered last:** VS Code invokes `DebugAdapterTracker`s in registration order. Registering the logger after all mutating trackers ensures captured logs record the exact mutated payloads exchanged with VS Code and the adapter.

---

## 4. Debug Session Lifecycle

- **Session tracking and early custom events**: `DebugCommands` tracks active sessions, debug-my-code library filtering, and custom DAP events (such as DevTools URIs, progress collapse, forwarded URLs, inspector deep links, and memory metrics). Because VS Code can deliver custom events before `onDidStartDebugSession` ([vscode#71651](https://github.com/microsoft/vscode/issues/71651)), events for unknown session IDs are queued and replayed once the start event fires.
- **Manual and on-save hot reload/restart**: Toolbar reload commands trigger a brief timeout-bounded save before reloading so slow save actions cannot stall hot reload, and externally triggered restarts emit internal notifications back to `DebugCommands` so extension listeners still run. On-save reload ([`HotReloadOnSaveHandler`](../extensions/dart/src/extension/dart/hot_reload_save_handler.ts)) triggers **hot reload** only (never hot restart), debounces Dart and Flutter saves separately across multi-file saves, skips files outside the workspace or inside `.dart_tool/`, and skips files with active Dart analysis errors.
- **VM Service extensions and session cleanup**: [`VmServiceExtensions`](../extensions/dart/src/extension/flutter/vm_service_extensions.ts) tracks registered services and Flutter UI toggles globally across sessions, re-applying user-toggled overrides after hot restarts unless another tool updates the extension state externally. Service, extension, and mode contexts reset only when the **last** active debug session exits.
- **Re-running the last session or test**: `DebugConfigProvider` captures separate pre-setup snapshots for the last launch and last test launch—retaining resolved `program`/query strings, `cwd`, explicit config options, coverage file settings, and internal multi-suite test paths, while excluding generated session IDs, batch prompt-suppression flags, setup-populated `toolArgs`, active-device assignments, and appended device name suffixes—so reruns re-resolve cleanly with a fresh session ID, follow the currently selected device unless pinned, avoid duplicating flags or name suffixes, still prompt normally on manual reruns, refresh extension-generated temporary `.lcov` paths (while leaving explicit `coverageFilePath` configs unchanged), and still flag all suites for Test Explorer pruning before adapter launch (see [`test-explorer.md`](test-explorer.md)).
