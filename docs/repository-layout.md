# Repository Layout and Target Structure

This document describes the current repository directory layout, build outputs, ESLint import and state boundaries, and test organization, alongside the planned target layout.

> **Related Documentation:**
> - **[Extension Architecture, Lifecycle, and Background Services](architecture-and-lifecycle.md)**: Process topology, activation/reload lifecycle, and Public/Private Extension API contracts.
> - **[Release Process (Technical Details)](release-process.md)**: Lock-step Dart and Flutter packaging, `.vsix` verification, and publishing.
>
> **Important:** Any changes to top-level layout, build/lint boundaries, or test suite structure must be kept in sync with this document.

---

## 1. Current Repository Layout

```text
extensions/dart/               # Dart extension (package.json, media/, snippets/, syntaxes/)
├─ media/                      # Icons and assets, including doc-icons/ (Dart-Code/Icons submodule)
├─ snippets/                   # Dart and Flutter code snippets
├─ syntaxes/                   # TextMate grammar definitions for Dart
├─ src/extension/              # Entry (extension.ts), config, analytics, experiments, prompts, utils.ts
│  ├─ analysis/                # LSP analyzer client, file_tracker, snippet edits, file_change_warnings
│  │  └─ features/             # Legacy LSP feature shims (legacy_refactors.ts)
│  ├─ api/                     # PublicDartExtensionApi implementation and feature overrides
│  ├─ code_lens/               # Main, Test, and Flutter DartPad sample CodeLens providers
│  ├─ commands/                # Command handlers (dart, flutter, debug, test, packages, sdk, analyzer)
│  ├─ dart/                    # dart_task_provider, hot_reload_save_handler, tooling_daemon
│  ├─ decorations/             # Flutter icon and UI guide editor decorations
│  ├─ flutter/                 # Flutter daemon, handlers, project watcher, tasks, l10n, VM extensions
│  │  └─ widget_preview/       # Widget preview manager and webview panels
│  ├─ lsp/                     # closing_labels_decorations, go_to, test_discoverer (LSP-only)
│  ├─ providers/               # DebugConfigProvider, 11 debug_adapter_* factories, MCP, snippets, lang
│  ├─ pub/                     # Pub global and webdev package helpers
│  ├─ recommendations/         # Extension recommendations and ARB hints
│  ├─ sdk/                     # Flutter SDK helper, docs snippets, status bar tracker, utils.ts
│  │  ├─ dart/                 # Project scaffolding (dart_create.ts)
│  │  └─ dev_tools/            # DevTools server manager and embedded editor views
│  ├─ test/                    # VS Code TestController (vs_test_controller.ts)
│  ├─ utils/                   # log.ts, misc.ts, processes.ts
│  │  └─ vscode/               # Extension VS Code helpers (diagnostics, input, projects, terminals)
│  └─ views/                   # packages_view.ts and shared.ts tree helpers
│     └─ devtools/             # DevTools sidebar, Property Editor, base webview provider
│        └─ legacy_post_message_sidebar/ # Legacy postMessage DevTools sidebar implementation
├─ src/debug/                  # Frozen legacy Web debug adapter (debug_entry.ts — do not modify)
└─ out/                        # Compiled Webpack and TypeScript output (never inspect or edit)

extensions/flutter/            # Thin companion Flutter extension (package.json, media/, out/)
└─ src/extension.ts            # Minimal entry point consuming PublicDartExtensionApi

src/shared/                    # Shared across bundles, legacy Web debug, and tests (constants, enums,
                               # events, interfaces, logging, processes, symbols, utils.ts, workspace)
├─ analysis/lsp/               # Shared custom LSP protocol definitions (custom_protocol.ts)
├─ capabilities/               # SDK/tool capabilities (dart, dart_test, devtools_server, flutter, vscode)
├─ debugging/                  # Shared debug configuration and launch interfaces
├─ flutter/                    # Flutter daemon interfaces and Flutter helpers
├─ pub/                        # Pub API, deps, package_map.ts, pub_add.ts, and utils.ts
├─ services/                   # StdIOService base, DTD client/services, and service interfaces
├─ test/                       # TestModel, DAP test coordinator, LCOV coverage, pkg:test version checks
├─ utils/                      # 14 pure utility modules (fs, array, promises, outline, cache, ws, etc.)
└─ vscode/                     # 33-file grab-bag of vscode-importing classes and utils
   ├─ terminal/                # File and package URI terminal link providers
   └─ uri_handlers/            # vscode:// URI handlers (including flutter_sample_handler)

src/test/                      # Flat root: test_all, test_runner, vscode_test_cache, mocha_*, helpers,
                               # debug_helpers, dart_debug_client, debug_client_ms
├─ mocks/                      # Process/service stubs (ChildProcessSpawnStub, FakeStdIOService)
├─ shared/                     # debugger_types.ts (shared across dart_debug and flutter_debug)
├─ dart/                       # Main Dart suite (commands, providers, refactors, pub, test, views, etc.)
│  └─ utils/                   # Shared utility unit tests + test_runner.test.ts and helpers.test.ts
├─ flutter/                    # Main Flutter suite + flutter_test_devices.ts helper
├─ dart_debug/                 # Dart CLI/test debug + tooling_daemon/
├─ flutter_debug/              # Flutter run/attach debug (device and web)
├─ flutter_test_debug/         # Flutter test debug (nested under debug/)
├─ flutter_bazel/              # Bazel workspace tests (commands/, debug/)
├─ web_debug/                  # Legacy Web debug adapter tests (nested under debug/)
├─ flutter_snap/               # Snap Flutter SDK smoke suite (opt-in BOT=flutter_snap)
├─ flutter_repository/         # Full Flutter repo test suite (opt-in BOT=flutter_repo)
├─ multi_root/                 # Multi-root .code-workspace tests (commands/, views/)
├─ multi_project_folder/       # Opens all of test_projects/ as one multi-project folder
├─ dart_create_tests/          # Dart project creation suite
├─ flutter_create_tests/       # Flutter project creation suite
├─ dart_nested/                # Nested Dart projects suite
├─ dart_nested_flutter/        # Dart suite with nested Flutter excluded via settings
├─ dart_nested_flutter2/       # Dart suite with nested Flutter excluded via analysis_options.yaml
├─ not_activated/              # Tests expecting extension not yet active on empty workspace
│  ├─ dart_create/             # Dart template creation when unactivated
│  └─ flutter_create/          # Flutter template creation when unactivated
└─ test_projects/              # Sample workspaces and *.code-workspace fixtures
   ├─ hello_world/             # Used by dart/, dart_debug/, and projects.code-workspace
   ├─ my_package/              # Local path dependency referenced by hello_world/
   ├─ flutter_hello_world/     # Used by flutter/, flutter_debug/, flutter_test_debug/, projects.code-workspace
   ├─ bazel_workspace/         # Used by flutter_bazel/ via bazel.code-workspace
   ├─ web/                     # Used by web_debug/
   ├─ empty/                   # Used by not_activated/* and flutter_snap/
   ├─ dart_nested/             # Used by dart_nested/
   ├─ dart_nested_flutter/     # Used by dart_nested_flutter/
   ├─ dart_nested_flutter2/    # Used by dart_nested_flutter2/
   ├─ dart_create_template/    # Used by dart_create_tests/ via dart_create_tests.code-workspace
   ├─ flutter_create_*/        # 5 templates (basic/module/package/plugin/sample) via .code-workspace
   ├─ projects.code-workspace  # Used by multi_root/ (flutter_hello_world + hello_world)
   └─ grammar_testing/         # TextMate grammar snapshots (run via npm run test-grammar)

docs/                          # Maintainer and contributor design documentation (indexed in docs/README.md)
build/                         # Build helpers such as Webpack coverage instrumentation (istanbul-loader.js)
.vscode/                       # Workspace launch configurations (launch.json) and watch tasks (tasks.json)
.github/                       # CI/release workflows (build-and-test.yml, release.yml) and templates
package.json                   # Root scripts and shared dependencies
webpack.config.js              # Webpack bundle entry points (Dart, legacy Web debug, Flutter)
tsconfig.json                  # Base TypeScript configuration
tsconfig.build.json            # Unpacked compilation of src/shared/ and src/test/
eslint.config.js               # Import boundary and shared-state lint configuration
```

---

## 2. Build Outputs, Packaging, and Import Boundaries

- **Manifests**: Root [`package.json`](../package.json) owns shared scripts and dependencies; [`extensions/dart/package.json`](../extensions/dart/package.json) and [`extensions/flutter/package.json`](../extensions/flutter/package.json) are pure lock-step manifests kept in sync on `version`, `publisher`, and `engines.vscode`.
- **Extension bundles (`npm run build`)**: [`webpack.config.js`](../webpack.config.js) emits Dart, legacy Web debug, and Flutter bundles from one TypeScript program so watch builds report all errors together.
- **Test compilation (`npm run build-tests`)**: [`tsconfig.build.json`](../tsconfig.build.json) compiles `src/shared/` and `src/test/` unpacked into `extensions/dart/out/` (excluded from `.vsix` packages via [`extensions/dart/.vscodeignore`](../extensions/dart/.vscodeignore)).

> **Why tests compile into `extensions/dart/out/`:** VS Code resolves `require("vscode")` from the extension directory containing the executing file, so emitting tests under `extensions/dart/out/` binds them to `Dart-Code.dart-code`.

- **Co-loading**: Flutter and multi-project runs load both extensions via dual `--extensionDevelopmentPath` ([`.vscode/launch.json`](../.vscode/launch.json), [`src/test/test_all.ts`](../src/test/test_all.ts)); Dart-only runs disable `Dart-Code.flutter`.
- **Import and shared-state boundaries ([`eslint.config.js`](../eslint.config.js))**:
  - Extension code (`extensions/dart/src/extension/`, `extensions/flutter/src/`) cannot be imported outside its own extension; tests use `privateApi` (see [`architecture-and-lifecycle.md`](architecture-and-lifecycle.md)).
  - Legacy debug code (`extensions/dart/src/debug/`) cannot be imported outside itself except in `src/test/` (temporary legacy exception).
  - `src/shared/` cannot directly import `vscode` outside `src/shared/vscode/`, must not hold mutable global state, and must not rely on cross-bundle `instanceof` checks.

> **Why `src/shared/` forbids mutable state and cross-bundle `instanceof`:** `src/shared/` is bundled separately into each extension *and* loaded unpacked in tests, creating multiple module copies in one process (which is also why [`src/shared/symbols.ts`](../src/shared/symbols.ts) uses a string key instead of `Symbol()`).

---

## 3. Current Test Execution (`BOT=` Dispatch and Filtering)

- **`BOT=` dispatch**: [`src/test/test_all.ts`](../src/test/test_all.ts) maps `BOT=` values (`dart`, `flutter`, `dart_debug`, `flutter_debug`, `flutter_test_debug`, `misc`, plus explicit-only bots `dart_web_debug`, `flutter_debug_chrome`, `flutter_snap`, `flutter_repo`, and IDE suffixes such as `dart-antigravity`) to suite folders and workspaces. Pure Node unit tests (such as [`helpers.test.ts`](../src/test/dart/utils/helpers.test.ts), [`test_runner.test.ts`](../src/test/dart/utils/test_runner.test.ts), and `src/test/dart/utils/*.test.ts`) currently live under `src/test/dart/` and run inside a VS Code Extension Host on `hello_world`.
- **CLI filtering**: Passing paths or globs to `npm run test <...globs>` sets `DART_CODE_TEST_FILTER`, matching from `src/test/` onward in [`src/test/test_runner.ts`](../src/test/test_runner.ts) and skipping VS Code launches for suites with no matched files.

---

## 4. Planned Target Layout

To make placement unambiguous for new classes and utilities:

- **Domain-first `extensions/dart/src/extension/`**: Group features, providers, CodeLenses, decorations, and views by domain (`analysis/`, `debugging/`, `devtools/`, `flutter/`, `pub/`, `sdk/`, `test/`, `tooling/`) alongside `commands/`, workbench hooks (`recommendations/`, `terminal/`, `uri_handlers/`), and a single `utils/` folder.
- **Minimal, stateless `src/shared/` ([#6010](https://github.com/Dart-Code/Dart-Code/issues/6010))**: Keep only stateless code shared at runtime by both extensions or by extensions and tests; move Dart-only and stateful code into `extensions/dart/src/extension/` (accessed in tests via `privateApi` and ESLint-enforced `import type` with `allowTypeImports: true`); and copy/inline the small subset used by frozen `extensions/dart/src/debug/` so `src/shared/vscode/` can be removed.
- **Structured `src/test/`**: Separate `runner/`, `helpers/` (pure Node vs. VS Code/debug), `mocks/`, `unit/` (plain Node Mocha), `integration/` (aligned with `BOT=` and `launch.json`), `grammar/`, and isolated `test_projects/`.

```text
extensions/dart/                    # Manifest, media/, snippets/, syntaxes/, out/
├─ src/extension/                   # Entry (extension.ts), config, analytics, diagnostic_report, experiments
│  ├─ analysis/                     # LSP client, file tracker, outlines, closing labels, go-to, snippets, warns
│  │  └─ refactors/                 # Legacy refactors, interactive refactors, interactive forms
│  ├─ api/                          # PublicDartExtensionApi implementation and feature overrides
│  ├─ commands/                     # Command Palette handlers (dart, flutter, debug, test, pub, sdk, logs)
│  ├─ debugging/                    # DebugConfigProvider, descriptor factory, autolaunch, hot reload, Main CL
│  │  └─ trackers/                  # DebugAdapterTrackerFactory classes (ANSI, debug mode, eval, status, etc.)
│  ├─ devtools/                     # DevTools server manager and embedded editor tabs
│  │  └─ views/                     # DevTools sidebar, Property Editor, legacy sidebar
│  ├─ flutter/                      # Flutter daemon, device manager, project watcher, tasks, l10n, DartPad
│  │  ├─ decorations/               # Flutter icon and UI guide editor decorations
│  │  └─ widget_preview/            # Widget preview server, manager, and webviews
│  ├─ pub/                          # Pub staleness/global/webdev, add-dep code action, Packages sidebar view
│  ├─ recommendations/              # Extension recommendations and ARB hints
│  ├─ sdk/                          # SDK discovery/manager, update checks, status bar, dart create, tasks
│  ├─ terminal/                     # File and package URI terminal link providers
│  ├─ test/                         # VS Code TestController, TestDiscoverer, Test CodeLens, VS Code coverage
│  ├─ tooling/                      # Dart Tooling Daemon (DTD) and MCP server / Language Model tools
│  ├─ uri_handlers/                 # vscode:// URI handlers
│  └─ utils/                        # Single extension-only utils (editors, input, log, processes, Context)
└─ src/debug/                       # Self-contained legacy Web debug (until retired; no src/test/ imports)

extensions/flutter/                 # Thin companion extension (package.json, media/, out/)
└─ src/extension.ts                 # Minimal entry point consuming PublicDartExtensionApi

src/shared/                         # Strictly stateless runtime-shared code (constants, enums, events,
                                    # logging, symbols; no vscode/ split; single utils/ folder)
├─ api/                             # PublicDartExtensionApi, InternalExtensionApi, LSP/daemon/debug/test types
├─ capabilities/                    # Stateless SDK/tool version capability checks
├─ pub/                             # Stateless Pub parsing shared with unit tests (package_map, deps, add)
├─ services/                        # Stateless stdio/DTD/process/fetch helpers shared with tests
├─ test/                            # Pure stateless TestModel, DAP coordinator, LCOV coverage, version checks
└─ utils/                           # Single shared stateless utils (fs, array, promises, outline, cache, ws)

src/test/
├─ runner/                          # BOT= orchestrator, Mocha runner, VS Code download cache, reporters
├─ helpers/                         # Shared test helpers split cleanly by runtime dependency
│  ├─ node.ts                       # Pure Node/Mocha/Sinon helpers (defer, sb, temp dirs)
│  ├─ vscode.ts                     # VS Code activation, editor, and workspace test helpers
│  └─ debug.ts                      # Debug helpers, DAP test clients, debugger_types, flutter_test_devices
├─ mocks/                           # Shared test doubles and process/service stubs
├─ unit/                            # Fast pure Node/Mocha unit tests runnable without VS Code
│  ├─ shared/                       # Mirrors src/shared/ (utils, test, services, pub, capabilities)
│  └─ test/                         # Unit tests for runner/ and helpers/
├─ integration/                     # VS Code suites aligned with BOT= and .vscode/launch.json
│  ├─ dart/                         # Core Dart suite (mirroring extension/ domains inside)
│  ├─ flutter/                      # Core Flutter suite (mirroring extension/ domains inside)
│  ├─ dart_debug/                   # Dart CLI/test debug suite
│  ├─ flutter_debug/                # Flutter run/attach debug suite
│  ├─ flutter_test_debug/           # Flutter test debug suite (flat, no extra debug/ nesting)
│  ├─ flutter_bazel/                # Bazel workspace suite
│  ├─ web_debug/                    # Legacy Web debug adapter suite (flat, no extra debug/ nesting)
│  ├─ dart_create/                  # Dart project creation suite (no redundant _tests suffix)
│  ├─ flutter_create/               # Flutter project creation suite (no redundant _tests suffix)
│  ├─ not_activated/                # Unactivated empty-workspace suites
│  │  ├─ dart_create/               # Dart template creation when unactivated
│  │  └─ flutter_create/            # Flutter template creation when unactivated
│  ├─ multi_root/                   # Multi-root .code-workspace suite
│  ├─ multi_project_folder/         # Dedicated multi-project folder suite
│  ├─ dart_nested/                  # Nested Dart projects suite
│  ├─ dart_nested_flutter_settings/ # Nested Flutter excluded via VS Code settings
│  ├─ dart_nested_flutter_options/  # Nested Flutter excluded via analysis_options.yaml
│  ├─ flutter_snap/                 # Opt-in Snap Flutter SDK smoke suite
│  └─ flutter_repo/                 # Opt-in full Flutter repository suite
├─ grammar/                         # TextMate grammar snapshot tests (moved out of test_projects/)
└─ test_projects/                   # Sample Dart/Flutter workspaces and *.code-workspace fixtures
   ├─ hello_world/                  # Used by integration/dart/, dart_debug/, projects.code-workspace
   ├─ my_package/                   # Local path dependency referenced by hello_world/
   ├─ flutter_hello_world/          # Used by integration/flutter/, flutter_debug/, flutter_test_debug/
   ├─ bazel_workspace/              # Used by integration/flutter_bazel/ via bazel.code-workspace
   ├─ web/                          # Used by integration/web_debug/
   ├─ empty/                        # Used by integration/not_activated/* and flutter_snap/
   ├─ dart_nested/                  # Used by integration/dart_nested/
   ├─ dart_nested_flutter/          # Used by integration/dart_nested_flutter_settings/
   ├─ dart_nested_flutter_options/  # Used by integration/dart_nested_flutter_options/
   ├─ dart_create_template/         # Used by integration/dart_create/ via dart_create.code-workspace
   ├─ flutter_create_*/             # 5 templates used by integration/flutter_create/ via .code-workspace
   ├─ projects.code-workspace       # Used by integration/multi_root/ (flutter_hello_world + hello_world)
   └─ multi_project_folder/         # Dedicated fixture folder for integration/multi_project_folder/
```
