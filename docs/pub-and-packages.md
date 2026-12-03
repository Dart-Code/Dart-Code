# Pub and Package Management

This document explains how Dart-Code detects stale dependencies, handles Pub Workspaces, schedules automatic and interactive `pub` operations, and invalidates caches on `.dart_tool/package_config.json` changes.

> **Key Implementing Files:**
> - **[`src/shared/vscode/pub.ts`](../src/shared/vscode/pub.ts)**: Dependency staleness checks (`pub get` vs. `pub upgrade`) and Pub Workspace root resolution and folding.
> - **[`extensions/dart/src/extension/commands/packages.ts`](../extensions/dart/src/extension/commands/packages.ts)**: Package commands, `pubspec.yaml` watching, debounced auto-fetch and prompting, and post-`pub get` workarounds.
> - **[`extensions/dart/src/extension/commands/sdk.ts`](../extensions/dart/src/extension/commands/sdk.ts)** and **[`extensions/dart/src/extension/commands/batch_progress.ts`](../extensions/dart/src/extension/commands/batch_progress.ts)**: Dart/Flutter `pub` process execution, duplicate chaining, and bounded-concurrency batch runs.
> - **[`src/shared/pub/package_map.ts`](../src/shared/pub/package_map.ts)** and **[`extensions/dart/src/extension/views/packages_view.ts`](../extensions/dart/src/extension/views/packages_view.ts)**: `.dart_tool/package_config.json` loading and Packages sidebar view refresh handling.
>
> **Related Documentation:**
> - **[Extension Architecture, Lifecycle, and Background Services](architecture-and-lifecycle.md)**: Activation ordering, deferred startup package checks, and teardown cancellation.
> - **[SDK Discovery and Workspace Classification](sdk-and-workspace-discovery.md)**: Project discovery exclusions, special workspaces (`disableAutomaticPub`), and `.dart_tool/package_config.json` fallback during SDK lookup.
>
> **Important:** Any changes to staleness detection, Pub Workspace resolution, automatic triggers, command execution, or `.dart_tool/package_config.json` cache invalidation must be kept in sync between this document and the implementing files above.

---

## 1. Staleness Detection and Opt-Outs

- **Eligibility and evaluation**: Dart-Code skips missing or template folders, standalone packages without dependencies, and Pub Workspace members (which are evaluated via their root). For remaining roots, it compares the active Dart SDK major/minor version against `.dart_tool/package_config.json`, checks whether `pubspec.lock` or `pubspec.yaml` is newer than the package config, and checks whether a Flutter workspace's resolved `flutter` package lies outside the active Flutter SDK.
- **`pub upgrade` vs. `pub get` precedence**: Newer Dart SDK major/minor versions require `pub upgrade`, whereas missing configs, SDK downgrades, timestamp staleness, and Flutter SDK path mismatches require `pub get`. When startup or workspace checks find *any* project needing `pub upgrade`, one combined **`Run 'pub upgrade'`** prompt covers all out-of-sync projects.

> **Why SDK major/minor upgrades trigger `pub upgrade` while downgrades and Flutter path mismatches trigger `pub get`:** Newer major/minor SDKs often relax or require newer package constraints than those pinned in `pubspec.lock`, whereas downgrades or switching Flutter SDK paths only need `pub get` to regenerate the package config. Patch releases are ignored to avoid noisy prompts on hotfixes.

- **Opt-outs and exclusions**: `dart.enablePub` disables all Pub commands, menus, watchers, and the Packages view; special workspaces (`Dart SDK`, `Bazel`, `Fuchsia`) set `disableAutomaticPub` to suppress automatic checks without blocking explicit user commands (see [`sdk-and-workspace-discovery.md`](sdk-and-workspace-discovery.md)); and `dart.promptToGetPackages` opts folders out of staleness prompts without blocking `"always"` save-triggered auto-fetches. General discovery exclusions live in [`sdk-and-workspace-discovery.md`](sdk-and-workspace-discovery.md); Pub watching additionally skips hidden folders relative to the workspace root and ignores non-editor events inside `build/`.

> **Why hidden-folder checks are relative to the workspace root, and why `build/` allows editor saves:** Workspaces nested under a hidden ancestor (such as `~/.worktrees`) would otherwise be ignored, and generated `pubspec.yaml` files in build outputs should not trigger automatic fetches while deliberate edits to a real `build` package still run.

---

## 2. Pub Workspaces

Pub Workspaces share one root lockfile and `.dart_tool/package_config.json` across member packages:

- **Root resolution and status checks**: Member packages declaring `resolution: workspace` never run `pub` directly. Dart-Code walks upward from a member to find its declaring `workspace:` root—even outside opened VS Code workspace folders—and evaluates the root and all listed member `pubspec.yaml` files together against the root lockfile and `.dart_tool/package_config.json`.
- **Root folding vs. per-package operations**: Batch `get`/`upgrade` commands and workspace-folded folder pickers collapse members onto their workspace root so `pub` runs once per workspace. By contrast, adding or removing dependencies operates on individual packages (and active-editor command targeting preserves the focused package) because dependencies are declared in each member's `pubspec.yaml`.

---

## 3. Automatic Triggers and Prompt Policy

- **Startup and workspace-folder checks (always prompt)**: Startup checks defer until initial LSP analysis (or a fallback timeout) so they neither compete with analyzer startup nor hang, cancel cleanly on reload or deactivation (see [`architecture-and-lifecycle.md`](architecture-and-lifecycle.md)), and **always prompt** rather than running `pub` silently.
- **`pubspec.yaml` watching and debouncing**: Watching `pubspec.yaml` and `pubspec_overrides.yaml` honors per-folder `dart.runPubGetOnPubspecChanges` (`"always"`, `"prompt"`, or `"never"`). In-IDE auto-saves debounce substantially longer than manual saves or external edits so `pub` does not run mid-edit, while project creation suppresses non-editor watcher bursts (including late template events after creation exits).
- **Post-debounce run vs. prompt policy**: Under `"always"`, re-scanning workspace staleness runs `pub get` automatically when at most one project is out of sync (optionally fetching nested projects per `dart.runPubGetOnNestedProjects`), whereas **multiple out-of-sync projects** downgrade to a single prompt.

> **Why multi-project `pubspec.yaml` changes downgrade to a prompt:** Operations like switching Git branches or pulling often touch many `pubspec.yaml` files at once. Debouncing and re-scanning turns that burst into one confirmation prompt instead of silently spawning bulk background `pub` runs.

---

## 4. Command Execution, Concurrency, and Workarounds

- **Dart vs. Flutter CLI and safety rules**: Targets inside Flutter projects (or adding Flutter SDK packages) invoke `flutter pub`; others invoke `dart pub`. `pub get` honors `dart.offline` and always passes `--no-example`, upgrading major versions warns once before mutating `pubspec.yaml`, and Flutter SDK packages are added individually because `pub add --sdk` rejects multiple packages in one invocation.

> **Why `pub get` always passes `--no-example`:** Without `--no-example`, `pub get` implicitly resolves nested `example/` subpackages with the same CLI—failing when a pure-Dart package has a Flutter `example/` subpackage (which requires `flutter pub get`, [#4709](https://github.com/Dart-Code/Dart-Code/issues/4709)) and redundantly resolving nested projects Dart-Code already manages independently.

- **Chaining, output visibility, and concurrency**: Identical command invocations in the same folder chain onto an active process with at most one queued follow-up, auto-revealing output only on failures or slow runs. Multi-folder `pub get` and `pub upgrade` batches share one cancellable progress notification and run with bounded concurrency when `dart.runPubConcurrently` is enabled.
- **Post-`pub get` timestamp workaround**: On Dart `>= 3.7.0`, Dart-Code touches `pubspec.lock` and `.dart_tool/package_config.json` after a zero-exit `pub get`.

> **Why Dart-Code touches `pubspec.lock` and `.dart_tool/package_config.json` after `pub get`:** Starting in Dart 3.7, `pub get` skips rewriting those files when resolved dependencies are unchanged (such as comment or formatting edits to `pubspec.yaml`), leaving their timestamps older than `pubspec.yaml` and causing repeated staleness prompts ([#5549](https://github.com/Dart-Code/Dart-Code/issues/5549), [dart-lang/pub#4672](https://github.com/dart-lang/pub/issues/4672)).

---

## 5. `.dart_tool/package_config.json` Watching and Cache Invalidation

- **Invalidation on package map changes**: Creating, modifying, or deleting `.dart_tool/package_config.json` clears project-discovery caches, cached `package:test` capabilities, lazily loaded `PackageMap` instances (used for terminal/document `package:` links), and the Packages sidebar view.
- **`PackageMap` loading invariants**: [`PackageMap`](../src/shared/pub/package_map.ts) walks upward to support subdirectories and Pub Workspaces, parses lazily, and degrades to an empty map on missing, malformed, or incompatible cross-platform `file:` URIs (such as Linux-generated configs opened on Windows, [#5909](https://github.com/Dart-Code/Dart-Code/issues/5909)).

> **Why the Packages view throttles refreshes:** Running `pub deps --json` to populate the Packages sidebar can itself update `.dart_tool/package_config.json`. Suppressing follow-up change events briefly after each refresh prevents rebuilding the tree from triggering an infinite refresh loop.
