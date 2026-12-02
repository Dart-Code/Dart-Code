# SDK Discovery and Workspace Classification

This document explains how Dart-Code scans workspace folders, classifies workspace types, resolves Dart and Flutter SDK search precedence, initializes Flutter/Snap installations, and handles missing SDKs and reloads.

> **Key Implementing Files:**
> - **[`extensions/dart/src/extension/sdk/utils.ts`](../extensions/dart/src/extension/sdk/utils.ts)**: Workspace scanning, SDK search precedence, symlink/init-script resolution, custom SDK commands, and missing-SDK prompts.
> - **[`extensions/dart/src/extension/sdk/flutter.ts`](../extensions/dart/src/extension/sdk/flutter.ts)**: Flutter SDK initialization (`bin/dart --version` fast path with `flutter --help` fallback).
> - **[`src/shared/utils/fs.ts`](../src/shared/utils/fs.ts)**: Project traversal, Flutter `pubspec.yaml`/repo detection, `.dart_tool/package_config.json` extraction, and SDK version reading.
> - **[`src/shared/vscode/utils.ts`](../src/shared/vscode/utils.ts)**: Project folder caching, `analysis_options.yaml` exclusions, and path resolution.
> - **[`src/shared/utils/workspace.ts`](../src/shared/utils/workspace.ts)** and **[`src/shared/workspace.ts`](../src/shared/workspace.ts)**: Special workspace overrides (Dart SDK repo, Bazel, Fuchsia) and `WorkspaceContext` model.
>
> **Related Documentation:**
> - **[Extension Architecture, Lifecycle, and Background Services](architecture-and-lifecycle.md)**: Startup ordering, companion Flutter activation, and `_dart.reloadExtension` lifecycle.
>
> **Important:** Any changes to workspace classification, SDK search precedence, initialization ordering, or missing-SDK and reload behavior must be kept in sync between this document and the implementing files above.

---

## 1. Project Scanning, Exclusions, and Caching

Project discovery finds Dart and Flutter project roots within local (`file:`) workspace folders without scanning dependency trees or stalling startup:

- **Bounded breadth-first discovery**: Walks down to `dart.projectSearchDepth` levels (default `5`, workspace roots as level 1) with bounded concurrency so startup does not contend with VS Code or exhaust file descriptors.
- **Project folder criteria**: Primarily folders containing `pubspec.yaml`. During general workspace scanning, folders with a `flutter.create` trigger file or matching a Flutter SDK checkout (`bin/cache/dart-sdk` alongside `bin/flutter`, or `bin/flutter.bat` on Windows) also match.
- **Exclusions**:
  - Prunes child folders starting with `.` (`.git`, `.dart_tool`, `.fvm`, `.gradle`), plus `bin`, `cache`, and `node_modules`. Matching only child folder names ensures hidden ancestors *above* a workspace root never exclude the workspace itself.
  - `build/` folders are skipped *unless* they directly contain `pubspec.yaml`, ignoring build outputs while preserving real packages named `build` (such as `dart-lang/build`).
  - `dart.analysisExcludedFolders` prunes during traversal; whole-folder `analyzer.exclude` entries in discovered projects' `analysis_options.yaml` files (allowing a trailing `/**` while ignoring other wildcards) filter results afterward.
- **Slow-scan progress and caching**: Long scans show a cancellable progress notification; cancelling skips remaining candidates while keeping already-found folders without caching partial results. Completed scans are cached in memory for a short period, coalescing concurrent callers onto any in-progress walk. All-projects scans satisfy subsequent pubspec-only queries (not the reverse), and caches clear on activation/reload, `**/.dart_tool/package_config.json` changes, and project creation.

---

## 2. Workspace Classification

Workspace scanning classifies the open workspace into `WorkspaceContext` with resolved SDKs and workspace overrides:

- **Remote SSH short-circuit (`dart.analyzerSshHost`)**: Evaluated before local scanning or SDK validation. Because only the analysis server runs over SSH remotely (other tooling does not, and the remote path is absent locally), Dart-Code skips local scanning/validation and uses `dart.sdkPath` directly with no Flutter SDK.
- **Dart vs. Flutter classification**:
  - Discovered project folders are inspected in BFS order. A project counts as **Flutter** if its `pubspec.yaml` depends on `flutter`, `flutter_test`, `flutter_goldens`, or `sky_engine`, contains `flutter.create`, or is a Flutter SDK checkout (enabling Flutter support when opening the Flutter repo).
  - Scanning stops early once both a Flutter project and a standard Dart project are found, avoiding extra file reads in large monorepos.
  - Detecting Flutter projects also gates non-awaited activation of `Dart-Code.flutter` (see [`architecture-and-lifecycle.md`](architecture-and-lifecycle.md)).
- **Special repository and build-system workspaces**: Walking upward from each workspace folder applies workspace overrides:
  - **Dart SDK repo** (git root with `README.dart-sdk` and `DEPS`): Disables automatic `pub get` so the SDK checkout is not mutated.
  - **Bazel workspace** (ancestor with `WORKSPACE`): Disables automatic `pub get`, SDK update checks, and DTD. On non-Windows platforms, if `dart/config/ide/flutter.json` exists under the Bazel root, Dart-Code forces Flutter mode, skips standard Flutter initialization, treats the Flutter SDK version as latest, applies Bazel capability overrides, and loads custom SDK paths, wrapper scripts, and user messages from that file.
  - **Fuchsia workspace** (ancestor with `.jiri_root`): Disables automatic `pub get`, SDK update checks, and DTD, and includes Fuchsia-tree SDK paths in SDK discovery.
- **Fallback detection without `pubspec.yaml`**: If no projects are found, a shallow top-level/standard-folder `.dart` probe checks for standalone scripts without a full scan. If still no Dart or Flutter code is found (e.g., coarse activation in an unrelated workspace), Dart-Code suppresses analytics, startup prompts, and SDK update checks.

---

## 3. SDK Search Precedence and Resolution

### Path Normalization, Symlinks, and Validation

- **Path expansion and `/bin` probing**: Candidate paths expand `~/` and resolve relative paths against the saved `.code-workspace` directory (when present) or first workspace folder, building and deduplicating `<path>` and `<path>/bin` candidates before probing disk.
- **Symlinks and package manager init scripts**: Symlinks resolve on the executable (`realpath`), stepping up two levels (`<sdk>/bin/<exe>` → `<sdk>`). If resolving a symlink changes the executable basename (e.g., a `flutter` shim pointing to `snap` or `hermit`), Dart-Code treats it as an init script rather than an SDK root.
- **Marker checks and custom commands**: Candidate roots must pass SDK marker checks (executable plus SDK-specific artifacts) so system folders like `/usr` (via `/usr/bin/flutter`) never match. `dart.getFlutterSdkCommand` and `dart.getDartSdkCommand` run when a workspace is open and must print an existing path (warning with a settings shortcut on failure). When `dart.flutterSdkPath` (Flutter workspaces) or `dart.sdkPath` (non-Flutter, non-Fuchsia workspaces) is set but another SDK is matched instead, Dart-Code warns that the configured path is invalid.

### Flutter SDK Search Order

When Bazel `flutter.json` forces Flutter mode, its configured Flutter SDK home is used directly. Otherwise, Flutter SDK candidates are searched in order:

1. `dart.flutterSdkPath` setting.
2. `dart.getFlutterSdkCommand` output.
3. Fuchsia tree locations (`lib/flutter`, `third_party/dart-pkg/git/flutter`), when in a Fuchsia workspace.
4. Project-local paths relative to the first Flutter project root: the project root itself (Flutter SDK checkouts), `.flutter`, and `vendor/flutter`.
5. `PATH` environment entries.
6. `.dart_tool/package_config.json` in the first Flutter project (`flutterRoot` or the `flutter` package URI).
7. Built-in fallbacks: `FLUTTER_ROOT`, `~/snap/flutter/common/flutter` (Linux only), `~/flutter-sdk`, `/google/flutter`, and `/opt/flutter`.

> **Why `.dart_tool/package_config.json` comes after `PATH`:** Developers frequently switch or upgrade the Flutter SDK on `PATH` and expect Dart-Code to follow immediately. Checking `package_config.json` before `PATH` would keep pinning the workspace to an older SDK recorded by an earlier `pub get`, whereas checking it afterward still locates SDKs omitted from `PATH` while pub checks handle version mismatches separately.

### Dart SDK Search Order

Dart SDK candidates are searched in order:

1. Fuchsia tree prebuilt/source Dart SDK paths, when in a Fuchsia workspace.
2. **Flutter's embedded Dart SDK (`<flutterSdk>/bin/cache/dart-sdk`)** — prioritized ahead of `dart.sdkPath` and `PATH` **only** when a Flutter project was detected.
3. `dart.sdkPath` setting.
4. `dart.getDartSdkCommand` output.
5. `PATH` environment entries.
6. **Flutter's embedded Dart SDK (`<flutterSdk>/bin/cache/dart-sdk`)** — fallback after `PATH` when not matched earlier (for example, non-Flutter or Bazel workspaces without a detected Flutter project).
7. Default Dart SDK configured by Bazel `flutter.json` (if present).

> **Why Flutter's embedded Dart SDK appears before and after `PATH`:**
> - **Before `dart.sdkPath` and `PATH` when a Flutter project is detected:** Flutter requires the exact Dart SDK bundled in `bin/cache/dart-sdk`; a mismatched standalone SDK breaks `dart:ui`, the analyzer, and Flutter tooling.
> - **After `PATH` in non-Flutter workspaces:** Standard Dart projects should use the configured or `PATH` Dart SDK rather than Flutter's bundled copy, while keeping it as a fallback lets Flutter-only setups activate in empty workspaces or standalone scripts.

### Versions and Environment Propagation

- **SDK versions**: Dart reads `<dartSdk>/version`; Flutter reads `<flutterSdk>/bin/cache/flutter.version.json`, falling back to `<flutterSdk>/version` (unless Bazel overrides it). Missing Flutter `version` files (common on `main`/`master` checkouts) fall back to a high sentinel version so version-gated features remain enabled.
- **Tool and terminal environment**: Sets `FLUTTER_ROOT` in internal tool environment for Flutter workspaces and, when `dart.addSdkToTerminalPath` is enabled, prepends the active SDK's `bin` (`flutter/bin` for Flutter, else `dart/bin`) to VS Code's integrated terminal `PATH` (explicitly clearing it when disabled).

---

## 4. Flutter and Snap Initialization Ordering

Initializing the Flutter SDK downloads or refreshes Flutter's `bin/cache/dart-sdk` and artifacts on fresh installs or channel switches. Dart-Code runs this **before** searching for the Dart SDK and spawning tools so it neither misses `bin/cache/dart-sdk` nor launches tools while Flutter overwrites it:

- **Fast path and fallback**: For standard Flutter SDKs that provide `bin/dart` (`bin/dart.bat` on Windows) and already have a readable Flutter version file (`bin/cache/flutter.version.json` or `version`), Dart-Code runs `bin/dart --version` instead of `flutter --suppress-analytics --help`. Both wrappers execute Flutter's shared cache/Dart SDK update step, but `bin/dart --version` avoids loading the large `flutter_tools` snapshot on every startup. Because Flutter's wrapper deletes version metadata when invalidating the cache while only `flutter` regenerates `bin/cache/flutter.version.json`, Dart-Code falls back to `flutter --suppress-analytics --help` whenever no valid Flutter version file exists before or after `bin/dart --version` (as well as for custom package-manager init scripts or older SDKs without `bin/dart`).
- **Progress and failures**: Long runs show a cancellable progress notification logged to the `flutter initialization` output channel; non-zero exits, spawn errors, signal terminations, or in-flight cancellations skip any fallback command, reveal the channel, show an error notification, and continue activation rather than hanging. Cancelling between `bin/dart --version` and the fallback logs a warning and skips spawning the fallback without revealing the channel or showing an error notification.
- **Checkpoints**: (1) If Flutter lookup found no real SDK but saw a package-manager init script (e.g., an uninitialized Flutter Snap), initialize that script and re-search; (2) in Flutter workspaces (unless skipped by workspace config), initialize the matched Flutter SDK before searching for Dart; (3) if no Dart SDK matched after searching, a Flutter SDK exists, and initialization has neither run nor been skipped by workspace config, initialize Flutter and re-check `<flutterSdk>/bin/cache/dart-sdk` (supporting empty-workspace commands like `Flutter: Create New Project`).

---

## 5. Missing-SDK Behavior (Prompting vs. Suppression)

- **Activation gate**: Activation returns `undefined` early—without starting LSP, Flutter Daemon, DTD, or language/debug providers—if **either** no Dart SDK was found **or** Flutter projects exist without a Flutter SDK (allowing [`extensions/flutter/src/extension.ts`](../extensions/flutter/src/extension.ts) to exit cleanly; see [`architecture-and-lifecycle.md`](architecture-and-lifecycle.md)).
- **Non-Flutter workspaces without Flutter**: Activate normally; Flutter commands (`flutter.doctor`, `flutter.upgrade`, `flutter.createProject`, `_dart.flutter.createSampleProject`) check for Flutter on demand and prompt when run.
- **Prompting vs. suppression**: Minimal fallback handlers on key entry commands (`flutter.createProject`, `dart.createProject`, `_dart.flutter.createSampleProject`, `flutter.doctor`, `flutter.upgrade`) immediately show the missing-SDK prompt and re-run the command once resolved. After a brief startup delay (so activating commands prompt first), Flutter workspaces prompt for Flutter (or prompt the user to run `flutter doctor` in a terminal and reload if only embedded Dart is missing), standard Dart workspaces prompt for Dart, and workspaces with neither suppress prompts and log an error.
- **Recovery actions**: **Locate SDK** (validates and saves global `dart.sdkPath` / `dart.flutterSdkPath`, reloads, and re-runs any pending command), **Download SDK** (opens Dart download instructions, or clones Flutter `stable` via `git` if available and offers to update `PATH`), and **Show Log** (opens the ring log).

---

## 6. Workspace and SDK Changes Triggering Reloads

Because SDKs and classification are bound at activation in `WorkspaceContext`, changes that alter them flow through `_dart.reloadExtension` (see [`architecture-and-lifecycle.md`](architecture-and-lifecycle.md)):

- **Workspace folder changes**: Re-scans the workspace and triggers an **automatic silent reload** if Flutter or Fuchsia classification changed; otherwise clears caches and re-checks packages.
- **Flutter added to Dart-only workspace (`FlutterProjectWatcher`)**: Watches `**/pubspec.yaml` creations/edits (excluding hidden folders and `build/`), prompting at most once per session to reload if Flutter dependencies appear.
- **SDK setting changes**: Changes to `dart.sdkPath`, `dart.flutterSdkPath`, or `dart.sdkPaths`/`dart.flutterSdkPaths` lengths debounce and trigger an **automatic silent reload**. Interactive switching (`dart.changeSdk` in non-Flutter workspaces, `dart.changeFlutterSdk` in Flutter workspaces, respecting `dart.sdkSwitchingTarget`) uses this same path. Changes to `dart.sdkPath`/`dart.flutterSdkPath` right after activation starts warn users to check logs and report an issue (helping surface external tools causing startup restart churn).
- **In-place SDK upgrades**: Watches `<dartSdk>/version` for actual `mtime` changes—ignoring raw `fs.watch` events alone (which fire on Windows file access) and without requiring recent timestamps (since archive extraction preserves older timestamps)—issuing rate-limited reload prompts.
