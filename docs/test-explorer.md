# Test Discovery, Test Model, and Test Explorer

This document explains the high-level design, behavioral contracts, and key decisions behind test discovery, the in-memory test tree model, Test Explorer integration, and test coverage.

> **Key Implementing Files:**
> - **[`src/shared/test/test_model.ts`](../src/shared/test/test_model.ts)**: Canonical in-memory test tree (`TestModel`), node hierarchy, merging and re-parenting, counts, status rollup, and pruning.
> - **[`src/shared/test/coordinator.ts`](../src/shared/test/coordinator.ts)**: Translates DAP `dart.testNotification` (`package:test` JSON) events into `TestModel` updates and tracks debug-session suite ownership.
> - **[`extensions/dart/src/extension/test/vs_test_controller.ts`](../extensions/dart/src/extension/test/vs_test_controller.ts)**: VS Code `TestController` bridge (`VsCodeTestController`) mapping `TestModel` nodes to `TestItem`s, managing `TestRun` lifecycle, run profiles, and coverage.
> - **[`extensions/dart/src/extension/lsp/test_discoverer.ts`](../extensions/dart/src/extension/lsp/test_discoverer.ts)**: Lazy workspace suite discovery, file watchers, and static discovery from LSP Outlines (`TestDiscoverer`).
>
> **Related Documentation:**
> - **[Analysis and Language Server Integration](analysis-and-language-server.md)**: Shared LSP Outlines consumed for static test discovery.
> - **[Debugging and Launch Configuration Resolution](debugging.md)**: Pre-assigned session IDs, launch template merging, and rerun snapshots.
> - **[SDK Discovery and Workspace Classification](sdk-and-workspace-discovery.md)**: Project discovery and exclusion rules.
>
> **Important:** Any changes to test discovery, model behavior, synthetic node handling, debug-session ownership, or coverage integration must be kept in sync between this document and the implementing files above.

---

## 1. Architecture and Component Responsibilities

Test Explorer for both Dart and Flutter lives in `extensions/dart/` and `src/shared/` (the Flutter extension delegates test discovery, execution, and UI to Dart) across four components, keeping the tree model and protocol handling decoupled from VS Code Testing UI APIs:

- **`TestDiscoverer`**: Lazily discovers test suite files, watches file/folder changes, and feeds static LSP Outline structures into `TestModel`.
- **`TestSessionCoordinator`**: Processes debug-session lifecycle events and `dart.testNotification` custom DAP events (`package:test`'s JSON reporter), feeding runtime updates into `TestModel`.
- **`TestModel`**: Lives in `src/shared/` (without VS Code UI dependencies) as the canonical merged test tree tracking pass/skip counts, status rollup, staleness, and pruning.
- **`VsCodeTestController`**: Mirrors `TestModel` to VS Code's `vs.TestController`, manages `vs.TestRun` output/results, registers Run/Debug/Coverage profiles, and reports LCOV coverage. Controller creation is feature-detected for hosts without Testing API support (such as Theia), using `"Dart & Flutter"` when Flutter projects are present and `"Dart"` otherwise.

---

## 2. Tree Hierarchy, Labels, and Node Identity

- **Node hierarchy**: Workspace folder → Project → Suite → Group / Test. Groups nest arbitrarily, and dynamically-named outline groups and tests can parent concrete runtime children.
- **Workspace folder elision**: Single-root and no-folder workspaces omit the workspace folder level. Multi-root workspaces group projects under their workspace folder *except* when a project root equals the workspace folder path itself, avoiding a redundant wrapper level.
- **Suite eligibility and exclusions**: `_test.dart` files inside `test/`, `integration_test/`, or `test_driver/` (or anywhere when `dart.allowTestsOutsideTestFolder` is enabled) count as suites. Hidden folders, `dart.analysisExcludedFolders`, and whole-folder exclusions in `analysis_options.yaml` (`analyzer.exclude`, allowing a trailing `/**` while ignoring other wildcards) are skipped during discovery and watcher events.
- **Labels**: Suite labels are relative to their parent project or workspace folder (or file basename if parentless). Group and test labels strip enclosing ancestor prefixes so nested items show only their local name.
- **Identity vs. navigation URI**: Group and test `TestItem` IDs key on suite path plus full name rather than the node's own file path so shared setup/teardown helpers stay distinct per suite. Each item's `uri` uses the node's own path: normal tests and groups prefer the **root call-site location** inside the executed suite (falling back to the helper location), whereas synthetic setup/teardown hooks prefer their **actual definition location** so navigation jumps directly to shared hook definitions.
- **Runnability**: Projects and runnable suites, groups, and tests are marked runnable (plus coverage-capable when supported under a project). Workspace folders, synthetic nodes, and suites (plus their child groups and tests) without `package:test` support remain untagged so they cannot be run directly.

---

## 3. Static vs. Dynamic Discovery, Merging, and Pruning

### Static Discovery (LSP Outlines)

- **On-demand discovery and expansion**: Suite discovery initializes lazily when VS Code first expands the Testing view or runs all tests, then watches file/folder additions and deletions. Suites without visible children advertise lazy expansion, opening the file and requesting LSP analysis to trigger Outline delivery. The first Outline applies immediately; subsequent edits are debounced.
- **Scoped to top-level `main()`**: Static discovery traverses only top-level `main()` and skips helper functions and other top-level functions. (By contrast, editor CodeLens in [`src/shared/utils/outline.ts`](../src/shared/utils/outline.ts) scans the whole file and flags non-`main()` entries so run-by-name omits `^` anchoring and `"auto"` mode prefers running saved files by line.)
- **Unnamed group elision**: Both static Outline visitors and `TestSessionCoordinator` skip unnamed `group('', ...)` wrappers (attaching descendants to the nearest enclosing named group or suite root) while retaining the empty prefix segment in full names so static nodes, `--name` filters, and runtime results align.
- **Dynamic-name heuristic and stopping recursion**: Because analyzer Outlines preserve Dart string quotes for interpolated descriptions rather than evaluating them, [`src/shared/utils/test.ts`](../src/shared/utils/test.ts) detects quote-wrapped names containing `$ident` or `${...}` as dynamic while keeping literal `$` constants (`'price \$5'`, `r'price $5'`) static, and `TestDiscoverer` stops recursing inside dynamically-named groups. *(A constant string whose evaluated text itself starts/ends with quotes and contains `$foo` is indistinguishable in Outline and intentionally treated as dynamic rather than parsing Dart in TypeScript.)*

> **Why static discovery stops at `main()` and dynamically-named groups:** Helper-function tests depend on call-site context for hierarchy and interpolated names—registering them at the suite root would create phantom nodes distorting `X/Y passed` counts. Static children inside dynamically-named groups would carry unresolved prefixes and duplicate runtime items. Both populate dynamically when run.

### Dynamic Results (`package:test` via DAP)

- Handles `suite`, `group`, `testStart`, `testDone`, `print`, and `error` notifications via `dart.testNotification`, resolving relative suite paths against `cwd` and normalizing Windows slashes/drive casing.
- Omits unnamed wrapper groups (root and nested `group('', ...)`), remapping descendants to the nearest named group or suite root, while binding empty-evaluating dynamic groups (matched by location) directly to their dynamic Outline group.
- Snapshots the suite's latest LSP Outline at suite start so runtime nodes inherit full source ranges for "Run Test at Cursor" (falling back to single-line ranges), and filters solo-skip prints (`Skip: does not have "solo"`) plus Flutter's boilerplate wrapper error (`Test failed. See exception logs above...`) so Test Error Peek shows the underlying failure.

### Merging, Re-Parenting, and Live Range Tracking

- **Dual indexing**: Suites index groups and tests by `(session, protocol ID)` (preventing concurrent numeric ID collisions) and by full name (enabling reuse across runs and sources). Removing a node clears it and its descendants from both indexes and detaches parent links so later discoveries with the same name cannot reuse stale removed nodes.
- **Exact reuse and source ownership**: Incoming runtime results reuse exact-name matches in the suite while preserving the node's original source (preventing outline nodes from being pruned as runtime-only). Conversely, incoming outline updates reusing an existing runtime-result node promote it to outline ownership (and stop live range tracking) so subsequent outline edits can update or prune it.
- **Dynamic re-parenting**: Independently, for non-synthetic runtime results (new or reused on re-runs), matching dynamic outline nodes of the same kind under the parent capture concrete runtime nodes beneath them, with exact same-kind direct siblings taking precedence. Whenever a node changes parents, its item is removed from the previous parent in Test Explorer rather than leaving duplicates.
- **Live range tracking (`dart.dynamicTestTracking`)**: When enabled (default), runtime result nodes track live edits and drop nodes whose spans are deleted or invalidated externally on reopen. When disabled, outline updates propagate range changes from dynamic outline tests to matching runtime children and controller updates avoid overwriting positions with stale result ranges.

### Staleness and Pruning

- **Outline refresh**: Marks outline-owned nodes, clears visited nodes and ancestors, and removes unvisited outline nodes. Runtime-only nodes survive ordinary edits unless an enclosing deleted or renamed outline parent is removed.
- **Whole-suite pruning**: Starting a run marks suite items stale until each test completes. **Only whole-suite runs** (unfiltered by a `program` query string such as `?line=` or CLI name filter flags) mark runtime-only nodes for pruning and delete missing ones when the suite ends, ensuring filtered runs never delete unselected dynamic tests while whole-suite runs clean up deleted or renamed ones.
- **Multi-suite flagging**: Multi-suite fast-path runs pass their extra test file/folder targets explicitly to launch-config resolution (stripped before launching the debug adapter) so all suites in the run are flagged without parsing arbitrary CLI flags out of `args`; hand-written `launch.json` configs that pass extra test paths directly in `args` are intentionally not parsed.

---

## 4. Synthetic Nodes, Counts, Skipped Tests, and Status Rollup

### Synthetic Nodes

- `package:test` emits `loading <path>` while compiling/loading a suite and `(setUpAll)` / `(tearDownAll)` lifecycle hooks. `(loading)` renders as `"Loading..."` while running and `"Failed to load"` on failure, hiding and disappearing once loading succeeds or cancels.
- Passing `(setUpAll)` and `(tearDownAll)` hooks stay visible even when `package:test` marks them hidden so navigation and gutter icons remain available. Out-of-band errors emitted after a synthetic node already passed trigger a synthetic failing completion because `package:test` emits no second completion event.

> **Why `(loading)` is isolated from `TestRun` unless it fails:** VS Code's Testing API permanently retains any `TestItem` passed to `enqueued`, `started`, or `appendOutput` in Test Results even after removal from the tree. Streaming `(loading)` output at run level and marking failure on the item only if loading fails keeps passing runs clean while surfacing load errors.

### Counts, Skipped Tests, and Status Rollup

- **Pass/total counts (`X/Y passed`)**: Recomputed on completions, outline rebuilds, and config changes, excluding hidden and synthetic nodes and displayed on non-empty containers (suites, groups, and dynamic parent tests with children).
- **Skipped tests (`dart.showSkippedTests`)**: When `true` (default), skipped items remain visible and count toward `Y`. When `false`, skipped tests and all-skipped groups/dynamic parent tests hide (suites remain visible), skipped tests subtract from `Y`, and the tree refreshes live on config changes. Running a single test directly from Test Explorer (rather than a container narrowed to one test by exclusions), or an individual test or group via CodeLens, passes `--run-skipped`.
- **Status rollup (`TestModel`)**: `TestStatus` ([`src/shared/enums.ts`](../src/shared/enums.ts)) orders `Waiting < Skipped < Passed < Unknown < Failed < Running`, rolling up descendant tests by highest precedence (excluding `Skipped` when requested except on an all-skipped suite so it does not appear as `Unknown`), and dynamic parent tests derive status and staleness from their concrete children. In VS Code's Testing UI, container status is aggregated by VS Code from leaf `TestRun` outcomes.

---

## 5. Execution Paths, Debug-Session Ownership, and Coverage

### Run Profiles and Invocation Paths

- `VsCodeTestController` registers **Run**, **Debug**, and **Run with Coverage** profiles, pruning redundant descendants from include/exclude sets and expanding included containers around excluded descendants (excluding synthetic nodes) before launching. Because partial exclusions expand over currently discovered tree items, suites with dynamically registered or reflective tests outside `main()` need an initial run before hiding individual tests without omitting undiscovered tests.
- **Whole-suite fast path**: Non-debug runs batch any items resolving to whole suites (implemented in [`extensions/dart/src/extension/commands/test.ts`](../extensions/dart/src/extension/commands/test.ts)) by closest project root and integration (`integration_test/`) vs. non-integration tests into one `dart test` / `flutter test` session per group, sorting relative test paths deterministically, while suites with partial exclusions expand to non-excluded items and run via the per-suite path. Unfiltered "Run All" runs (without exclusions in that project and test-type group) collapse suite arguments to top-level directories (such as `test`) to avoid Windows command-line limits—deliberately letting the CLI discover suites directly without applying static exclusions. `test_driver/` suites (which require a separately running instrumented app) are excluded from whole-suite fast-path batches unless explicitly targeted on their own. Non-integration projects run concurrently; integration projects run serially so they do not compete for the target device.
- **Per-suite path**: Debugging or filtered runs launch one debug session per suite using `--name` or `?line=` per `dart.testInvocationMode` (`"name"`, `"line"`, or `"auto"`, preferring line mode for saved files when a name contains `$` or sits outside `main()`, when supported by Flutter or `package:test >= 1.23.1`).
- **Empty-match name-filter hint**: When a session launched with a Dart-Code-computed `--name` filter outputs `No tests match regular expression ...` before any non-loading test starts, `DartDebugTestNameFilterHintFactory` appends a message explaining that bare variable names (such as `group(name, ...)`) can cause this and suggesting string interpolation (such as `group('$name', ...)`), and forwards it to the active `vs.TestRun`.

### Debug-Session Ownership and Cleanup

- Launch configs receive a pre-assigned unique session ID before launching (Test Explorer/CodeLens) or during resolution (external launches)—ahead of VS Code's own ID, since early DAP events can arrive before `onDidStartDebugSession`—to correlate `vs.TestRun`s and isolate per-session protocol IDs.
- Test Explorer runs create a `vs.TestRun` up-front (spanning child sessions); external launches (`F5` / CodeLens / reruns) lazily create one on the first model event and enqueue suite items only for whole-suite runs. When an external session is configured with `coverageFilePath`, early debug-session tracking (ahead of `onDidStartDebugSession`) associates the lazily created `vs.TestRun` with the coverage `TestRunProfile` so VS Code invokes `loadDetailedCoverage` for line-level details.
- `TestSessionCoordinator` tracks which debug session owns each active suite and ends all owned suites on session termination—ensuring cancellations, errors, or crashes prune dynamic nodes (on whole-suite runs), revert `Running` tests to `Unknown`, and hide unfinished `(loading)` nodes. On termination, `VsCodeTestController` parses and attaches coverage **before** ending any lazily created `vs.TestRun` because VS Code ignores `addCoverage()` after `end()`.

### Code Coverage (LCOV)

Implemented in [`src/shared/test/coverage.ts`](../src/shared/test/coverage.ts) and [`src/shared/test/version.ts`](../src/shared/test/version.ts):

- **Capability gating**: Always enabled for Flutter; gated on `package:test >= 1.27.0` for Dart (read from `.dart_tool/package_graph.json` and time-cached).
- **Collection and reporting**: Collects temporary LCOV branch coverage (scoping to workspace packages on Flutter or `package:test >= 1.29.0`). Reruns refresh extension-generated temporary `.lcov` paths (leaving explicit user `coverageFilePath` configs untouched) so a failed rerun cannot read stale results from an earlier run. On exit, resolves relative `SF` paths against `cwd`, excludes `dart.coverageExcludePatterns`, and lazily loads line coverage details.
- **Intentional parsing rules**: Ignores LCOV `LF`/`LH` summary totals because Dart branch reporting makes them inaccurate, folds `BRDA` branch records into line coverage, and treats line hit counts as boolean covered/uncovered.
