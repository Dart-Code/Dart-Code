# Pub and Package Management

This document explains how Dart-Code detects missing or stale dependencies, resolves Pub Workspaces, schedules automatic and interactive `pub` operations, executes Dart and Flutter `pub` commands, and reacts to `.dart_tool/package_config.json` changes.

> **Key Implementing Files:**
> - **[`src/shared/vscode/pub.ts`](../src/shared/vscode/pub.ts)**: Dependency staleness checks (`pub get` vs. `pub upgrade`), Pub Workspace root resolution and folding, and prompt formatting.
> - **[`extensions/dart/src/extension/commands/packages.ts`](../extensions/dart/src/extension/commands/packages.ts)**: Package commands (`get`, `upgrade`, `outdated`), `pubspec.yaml` watching, debounced auto-fetch and prompting, nested-project fetching, and post-`pub get` timestamp workarounds.
> - **[`extensions/dart/src/extension/commands/sdk.ts`](../extensions/dart/src/extension/commands/sdk.ts)** and **[`extensions/dart/src/extension/commands/batch_progress.ts`](../extensions/dart/src/extension/commands/batch_progress.ts)**: Dart/Flutter `pub` process execution, command chaining, project-creation suppression state, and bounded-concurrency batch runs.
> - **[`extensions/dart/src/extension/utils/vscode/projects.ts`](../extensions/dart/src/extension/utils/vscode/projects.ts)**: Project and Pub Workspace folder picker resolution.
> - **[`src/shared/pub/package_map.ts`](../src/shared/pub/package_map.ts)** and **[`extensions/dart/src/extension/views/packages_view.ts`](../extensions/dart/src/extension/views/packages_view.ts)**: `.dart_tool/package_config.json` loading and Packages view (`pub deps --json`) refresh handling.
>
> **Related Documentation:**
> - **[Extension Architecture, Lifecycle, and Background Services](architecture-and-lifecycle.md)**: Activation ordering, deferred startup package checks, and teardown cancellation.
> - **[SDK Discovery and Workspace Classification](sdk-and-workspace-discovery.md)**: Project discovery exclusions and caching, special workspaces (Dart SDK repo, Bazel, Fuchsia), and `.dart_tool/package_config.json` fallback during Flutter SDK lookup.
>
> **Important:** Any changes to staleness detection, Pub Workspace resolution, automatic triggers, command execution, or `.dart_tool/package_config.json` cache invalidation must be kept in sync between this document and the implementing files above.

---

## 1. Staleness Detection (`pub get` vs. `pub upgrade`) and Exclusions

### Evaluation Precedence per Folder

Before prompting or skipping automatic fetches, Dart-Code evaluates each candidate folder in [`src/shared/vscode/pub.ts`](../src/shared/vscode/pub.ts) in order:

1. **Missing or template folders**: Skipped if the folder or `pubspec.yaml` is missing, or if the path contains `__` or `{` (template folders such as Mason bricks).
2. **No dependencies**: Non-workspace-root packages with neither `dependencies:` nor `dev_dependencies:` are skipped; Pub Workspace roots proceed because they resolve member dependencies.
3. **Pub Workspace members**: Packages declaring `resolution: workspace` never require `pub` directly and are evaluated via their workspace root.
4. **Missing `.dart_tool/package_config.json`**: Requires `pub get`.
5. **Dart SDK `major.minor` change**: Compares the active Dart SDK's `major.minor` against `generatorVersion` in `.dart_tool/package_config.json` (when valid semver is present, ignoring patch versions). A newer `major.minor` requires `pub upgrade`; an older `major.minor` requires `pub get`. Flutter workspaces compare Flutter's embedded Dart SDK here before timestamp or path checks.
6. **Timestamp staleness**: `pubspec.lock` newer than `.dart_tool/package_config.json` requires `pub get` (`pubspec.lock` trigger); `pubspec.yaml` (the package's own, plus every member listed under `workspace:` for a Pub Workspace root) newer than `.dart_tool/package_config.json` or `pubspec.lock` requires `pub get` (`pubspec.yaml` trigger).
7. **Flutter SDK path mismatch**: When a Flutter SDK is active and `.dart_tool/package_config.json` resolves the `flutter` package outside the active Flutter SDK root, requires `pub get`.
8. Otherwise, the project is up-to-date.

When SDK-upgrade checking is enabled (startup and workspace-folder checks), if *any* out-of-sync project requires `pub upgrade`, Dart-Code shows one **`Run 'pub upgrade'`** prompt across all out-of-sync projects (listing an upgrade-requiring project first). Otherwise it shows **`Run 'pub get'`**, naming `pubspec.yaml` or `pubspec.lock` when every out-of-sync project shares that trigger file and using general wording otherwise.

> **Why SDK `major.minor` upgrades trigger `pub upgrade` while downgrades and Flutter path mismatches trigger `pub get`:** Newer `major.minor` SDKs often support or require newer constraints than those pinned in `pubspec.lock`, whereas downgrades or switching Flutter SDK paths only need `pub get` to regenerate `.dart_tool/package_config.json`. Patch releases are ignored to avoid noisy prompts on hotfixes.

### Opt-Outs and Exclusions

- **`dart.enablePub`** (default `true`): Master switch hiding Pub commands, menus, and the Packages view, suppressing Pub tasks, and turning package commands, the `pubspec` watcher, and fetch/prompt flows into no-ops.
- **Workspace `disableAutomaticPub`** ([`src/shared/utils/workspace.ts`](../src/shared/utils/workspace.ts)): Set automatically in Dart SDK checkouts, Bazel workspaces, and Fuchsia workspaces (see [`sdk-and-workspace-discovery.md`](sdk-and-workspace-discovery.md)), suppressing startup checks, `pubspec` watcher triggers, and `pub deps --json` calls in the Packages view without blocking explicit user commands.
- **`dart.promptToGetPackages`** (default `true`, resource-scoped): Filters folders out of staleness checks and prompts (save-triggered auto-fetches under `"always"` are governed by `dart.runPubGetOnPubspecChanges`).
- **Folder exclusions**: Project discovery skips hidden folders, `build/` (unless directly containing `pubspec.yaml`), `dart.analysisExcludedFolders`, and whole-folder exclusions in `analysis_options.yaml` (see [`sdk-and-workspace-discovery.md`](sdk-and-workspace-discovery.md)). Template folders (`__` or `{`) are skipped during both status checks and `pub get`/`pub upgrade` execution. The `pubspec` watcher skips hidden folders *relative to the containing workspace folder* and skips non-editor events inside `build/` folders while allowing in-IDE editor saves in a real `build` package.

> **Why hidden-folder checks are relative to the workspace root, and why `build/` allows editor saves:** Workspaces under a hidden ancestor (such as `~/.worktrees`) would otherwise be ignored, and generated `pubspec.yaml` files inside build outputs should not trigger automatic fetches while deliberate edits to a real `build` package still run.

---

## 2. Pub Workspaces

Pub Workspaces share one root lockfile and `.dart_tool/package_config.json` across member packages:

- **Root resolution**: Resolving a member package declaring `resolution: workspace` walks upward from its parent directory until finding a `pubspec.yaml` declaring `workspace:`—even outside opened VS Code workspace folders—falling back to the member's folder if none is found before the filesystem root.
- **Status checks**: Member packages always report up-to-date on their own because resolution happens at the root. When discovered members belong to a workspace root absent from the scanned folder set (for example, only member subfolders are open), Dart-Code walks upward to locate and check that root once, checking the root's and every listed member's `pubspec.yaml` against the root's lockfile and `.dart_tool/package_config.json`.
- **Folding in batch commands and pickers**:
  - `dart.getPackages`, `dart.getPackages.all`, and `dart.upgradePackages` (plus `pub.*` and `flutter.packages.*` aliases) map folder or `pubspec.yaml` targets up to their pub roots (dropping non-`file:` URIs in batch arrays, deduplicating, and sorting), running `pub` once per workspace root and once per standalone package.
  - Folder pickers for package commands (`get`, `upgrade`, `upgrade --major-versions`, and `outdated`) collapse workspace members into one root entry showing its member count (`Pub Workspace, N packages`) and skip prompting when all discovered projects collapse to one workspace root, even outside opened workspace folders.
- **Per-package exceptions and shared consumers**:
  - `dart.addDependency` and `dart.addDevDependency` (via a multi-select picker when no target URI is supplied), as well as dependency removal from the Packages view (targeting the clicked project node directly), operate on individual packages because dependencies live in each member's `pubspec.yaml`.
  - When invoked without an explicit target while an active editor file resolves to a project root, the shared command-folder resolver returns that project root directly before falling back to the workspace-folded picker, and `pub outdated` / `pub upgrade --major-versions` do not remap an explicit member URI up to its workspace root.
  - Ancestor `.dart_tool/package_config.json` lookup (`PackageMap`) and Flutter Widget Preview's working directory also resolve up to the Pub Workspace root.

---

## 3. Automatic Triggers, Debouncing, and Prompt Policy

- **Startup and workspace-folder checks (always prompt)**:
  - Startup checks wait for initial LSP analysis or a fallback timeout so they neither compete with LSP startup nor stall on large workspaces or analyzer failures, and are cancelled on `deactivate()` or reload (see [`architecture-and-lifecycle.md`](architecture-and-lifecycle.md)).
  - Workspace folder changes that do not alter Flutter or Fuchsia classification (and thus do not reload) invalidate caches via `onPackageMapChange` and re-run the check.
  - Both paths **always prompt** rather than auto-running `pub`, and both enable SDK-upgrade detection.
- **`pubspec.yaml` and `pubspec_overrides.yaml` watching**:
  - Watches `**/pubspec{,_overrides}.yaml` for creates and changes (registered regardless of `dart.enablePub` so setting changes apply without recreating watchers) and respects per-folder `dart.runPubGetOnPubspecChanges` (`"always"` default, `"prompt"`, or `"never"`, mapping legacy `true`/`false` booleans).
  - **In-IDE saves vs. external edits**: Briefly records the editor save reason on `onWillSaveTextDocument` so the watcher event distinguishes manual saves, auto-saves (`FocusOut`/`AfterDelay`), and external edits. Auto-saves debounce substantially longer than manual saves or external edits to avoid running mid-edit, with each event resetting the timer.
  - **Project creation suppression**: `dart create` and `flutter create` mark scaffolding active and suppress non-editor watcher events, keeping suppression active for a short cooldown after creation exits so late filesystem events (such as `example/pubspec.yaml` in a plugin project) do not trigger a redundant `pub get`.
- **Post-debounce run vs. prompt policy**:
  - Serializes checks with an in-flight guard that auto-clears after a short timeout so an ignored, auto-hidden notification never permanently blocks subsequent save-triggered fetches.
  - Under `"prompt"`, Dart-Code always prompts for out-of-sync projects. Under `"always"`, it re-scans workspace staleness: a single out-of-sync project (or zero out-of-sync projects with a triggering URI, such as editing `pubspec_overrides.yaml`) runs `pub get` automatically, whereas **multiple out-of-sync projects** downgrade to a single prompt across all of them.
  - Automatic single-project runs consult `dart.runPubGetOnNestedProjects` (`"none"` default, `"above"`, `"below"`, or `"both"`) to optionally fetch ancestor and/or descendant projects in the same workspace-folded batch.

> **Why multi-project `pubspec.yaml` changes downgrade to a prompt:** Operations like branch switches or pulls often touch many `pubspec.yaml` files at once. Debouncing and re-scanning workspace staleness turns that burst into one confirmation prompt instead of silently spawning bulk background `pub` runs.

---

## 4. Command Execution, Concurrency, and Workarounds

- **Commands and dependency editing**:
  - Registers `dart.getPackages`, `dart.getPackages.all`, `dart.upgradePackages`, `dart.upgradePackages.majorVersions`, and `dart.listOutdatedPackages` alongside `pub.*` and `flutter.packages.*` aliases (shown conditionally on `pubspec.yaml` menus based on whether Flutter projects are loaded).
  - `dart.upgradePackages.majorVersions` displays a one-time warning persisted in global state before running because `--major-versions` mutates `pubspec.yaml`.
  - `dart.addDependency` and `dart.addDevDependency` (plus internal add/remove commands in [`extensions/dart/src/extension/commands/add_dependency.ts`](../extensions/dart/src/extension/commands/add_dependency.ts)) back package completions with a cached index from `PUB_HOSTED_URL` (default `https://pub.dev`), support local path and Git dependencies, and run `pub add <pkg> --sdk flutter` individually for known Flutter SDK packages (`flutter`, `flutter_test`, `flutter_driver`, `flutter_localizations`, `integration_test`) because `pub add --sdk` rejects multiple packages.
- **Dart vs. Flutter invocation and default flags**:
  - Targets inside a Flutter project (or adding a Flutter SDK package when a Flutter SDK is available) run `flutter pub ...` with global Flutter args and per-folder `dart.flutterAdditionalArgs`; others run `dart pub ...` with per-folder `dart.pubAdditionalArgs`.
  - `dart.getPackages` adds `--offline` when `dart.offline` is enabled and always passes `--no-example`.

> **Why `pub get` always passes `--no-example`:** Without `--no-example`, `pub get` implicitly resolves nested `example/` subpackages with the same CLI—failing when a pure-Dart package has a Flutter `example/` subpackage (requiring `flutter pub get`, [#4709](https://github.com/Dart-Code/Dart-Code/issues/4709)) and redundantly resolving nested projects that Dart-Code already manages independently.

- **Chaining, output visibility, and batch concurrency**:
  - **Duplicate command chaining**: Identical `(folder, command, args)` invocations chain sequentially onto an active process with at most one queued follow-up (extra duplicates while queued are dropped; cancelling a queued run before it starts skips spawning).
  - **Output channels**: Output streams per package; `pub outdated` reveals its channel immediately, whereas `pub get` and `pub upgrade` report under a cancellable progress notification and auto-reveal output only on non-zero exit or slow runs.
  - **Bounded batch concurrency**: Multi-folder `pub get` and `pub upgrade` batches share one cancellable progress notification and run with bounded concurrency when `dart.runPubConcurrently` is `true` (default), or serially when `false`.
- **Post-`pub get` timestamp workaround**: On Dart `>= 3.7.0` ([`src/shared/capabilities/dart.ts`](../src/shared/capabilities/dart.ts)), after `pub get` exits with code `0`, Dart-Code touches `pubspec.lock` and `.dart_tool/package_config.json` at the pub root.

> **Why Dart-Code touches `pubspec.lock` and `.dart_tool/package_config.json` after `pub get`:** Starting in Dart 3.7, `pub get` skips rewriting those files when resolved dependencies are unchanged (such as comment or formatting edits to `pubspec.yaml`), leaving their timestamps older than `pubspec.yaml` and causing repeated staleness prompts ([#5549](https://github.com/Dart-Code/Dart-Code/issues/5549), [dart-lang/pub#4672](https://github.com/dart-lang/pub/issues/4672)).

- **Global CLI packages (`PubGlobal`)**: [`extensions/dart/src/extension/pub/global.ts`](../extensions/dart/src/extension/pub/global.ts) manages on-demand global tools (such as `webdev`) via `dart pub global list`/`activate`/`deactivate`, rate-limiting update checks against `PUB_HOSTED_URL` / `pub.dev` and treating retracted latest versions as valid so prompts do not repeat.

---

## 5. `.dart_tool/package_config.json` Watching and Cache Invalidation

- **Watcher and event**: [`extensions/dart/src/extension/extension.ts`](../extensions/dart/src/extension/extension.ts) watches `**/.dart_tool/package_config.json` (create, change, and delete) to fire `onPackageMapChange` (also fired once at activation and on non-reloading workspace folder changes).
- **Invalidated caches and listeners**:
  - **Discovery and test capability caches**: Clears project folder discovery caches and active search tracking ([`src/shared/vscode/utils.ts`](../src/shared/vscode/utils.ts)) plus cached `package:test` capabilities read from `.dart_tool/package_graph.json` ([`src/shared/test/version.ts`](../src/shared/test/version.ts)).
  - **`package:` URI links ([`src/shared/vscode/terminal/package_uri_link_provider.ts`](../src/shared/vscode/terminal/package_uri_link_provider.ts))**: Clears lazily loaded per-project `PackageMap` instances so terminal and document `package:` links re-resolve immediately.
  - **Packages sidebar view ([`extensions/dart/src/extension/views/packages_view.ts`](../extensions/dart/src/extension/views/packages_view.ts))**: Combines `PackageMap` with `pub deps --json` ([`src/shared/pub/deps.ts`](../src/shared/pub/deps.ts), supporting pre-workspace and Pub Workspace JSON schemas, trimming any leading Flutter banner before `{`, computing shortest paths for transitive dependencies, and skipping when `disableAutomaticPub` is set), suppressing follow-up `onPackageMapChange` events briefly after each refresh.
- **`PackageMap` loading invariants ([`src/shared/pub/package_map.ts`](../src/shared/pub/package_map.ts))**: Walks upward to locate the nearest `.dart_tool/package_config.json` (supporting Pub Workspaces and subdirectories), parses mappings lazily on first access, degrades to an empty map on missing or malformed JSON instead of throwing, and ignores invalid cross-platform `file:` URIs (such as Linux-generated configs opened on Windows, [#5909](https://github.com/Dart-Code/Dart-Code/issues/5909)).

> **Why the Packages view throttles `onPackageMapChange` refreshes:** Running `pub deps --json` to populate the tree can itself update `.dart_tool/package_config.json`. Suppressing `onPackageMapChange` events briefly after refreshing prevents rebuilding the tree from re-triggering the watcher in an infinite loop.
