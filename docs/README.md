# Dart-Code Documentation

This folder contains maintainer and contributor documentation for the Dart-Code and Flutter VS Code extensions, serving as the source of truth for high-level concepts, processes, and design decisions.

## Contents

### Architecture and Subsystems

- **[Extension Architecture, Lifecycle, and Background Services](architecture-and-lifecycle.md)**: Dual-extension monorepo topology, SDK/extension ownership boundaries, activation ordering, internal reloads and shutdown cleanup, and Public/Private Extension API boundaries.
- **[Repository Layout and Target Structure](repository-layout.md)**: Top-level directory layout, Webpack/TypeScript build outputs, ESLint import and shared-state boundaries, test suite organization and `BOT=` dispatch, and planned target layout.
- **[Debugging and Launch Configuration Resolution](debugging.md)**: Launch configuration resolution (`program`, `cwd`, templates, and `null`/`undefined` semantics), debugger type selection, pre-launch checks, adapter/tracker pipeline ordering, and debug session lifecycle.
- **[SDK Discovery and Workspace Classification](sdk-and-workspace-discovery.md)**: Project scanning and caching, workspace classification (Dart, Flutter, Bazel, Fuchsia, SDK checkouts, remote SSH), Dart/Flutter SDK precedence, Flutter/Snap initialization, and missing-SDK or reload behavior.
- **[Analysis and Language Server Integration](analysis-and-language-server.md)**: SDK server vs. extension responsibilities, LSP client startup and capabilities, crash recovery, URI/path casing normalization, and outline/middleware layering.
- **[Interactive Forms](interactive-forms.md)**: Shared LSP command-resolution flow (`command/resolve` and `interactive/listEnum`), treating `form.ts` as an externally shared implementation, key UX and validation decisions, coexistence with older refactor flows, and temporary `dart.interactiveForms` gating.
- **[Flutter Device Management and Daemon Lifecycle](flutter-devices.md)**: Flutter daemon startup modes and remote forwarding, timeout/hang recovery, device auto-selection and persistence, emulator visibility, and platform enablement.
- **[Test Discovery, Test Model, and Test Explorer](test-explorer.md)**: High-level design and behavioral contracts for static and dynamic test discovery, node merging and pruning, synthetic nodes and counts, debug-session ownership, and LCOV coverage integration.
- **[Pub and Package Management](pub-and-packages.md)**: Dependency staleness rules (`pub get` vs. `pub upgrade`), Pub Workspace root resolution and folding, startup and `pubspec.yaml` triggers, `pub` execution and concurrency, and package-map cache invalidation.
- **[DevTools, DTD Integration, and Embedded Views](devtools-and-dtd.md)**: DTD lifecycle, `Editor` services, and consumer sharing; DevTools server startup, port/panel continuity, location routing, and closing behavior; and embedded Flutter Sidebar, Property Editor, Sidebar DevTools, and Widget Preview views.

### Release and Maintenance

- **[Releasing (Step-by-Step Guide)](releasing.md)**: Instructions for maintainers performing a lock-step pre-release, stable minor release, or patch release of the Dart and Flutter extensions, as well as how to recover from a failed release run.
- **[Release Process (Technical Details)](release-process.md)**: Technical overview of how the versioning scheme, lock-step Dart and Flutter releases in `.github/workflows/release.yml`, safety guards, and VS Code Marketplace / Open VSX Trusted Publishing work under the hood.

---

## Documentation Guidelines

### Purpose

Documentation here is the source of truth for **high-level design, behavioral contracts, invariants, and *why* decisions were made**. Rather than forcing maintainers and AI agents to infer intent from source code, docs explain what behavior is **deliberate** (and why) versus accidental, so code follows documented decisions and intentional behavior is not broken during refactoring or bug fixes.

### What to Include vs. Leave in Code

- **Include**:
  - High-level architecture, component and process boundaries, and ownership splits (SDK vs. extension, Dart vs. Flutter, `src/shared/` invariants).
  - Ordering constraints, precedence rules, and deliberate trade-offs—especially counterintuitive behaviors that might otherwise look like bugs or legacy quirks, along with *why* they exist.
  - Behavioral contracts across user-facing or cross-component boundaries (relevant `dart.*` settings, command IDs, public/test APIs, recovery policies, and known deliberate limitations or tracked gaps).
- **Leave in code (avoid duplicating)**:
  - Private or internal identifiers (helper functions, local variables, internal boolean fields, internal constants, parameter names). Reference files, top-level components, public APIs, and user-facing settings or commands instead of internal plumbing.
  - Exact internal tuning values (debounce delays, cache TTLs, concurrency limits, buffer sizes, retry/throttle windows, sleep durations) unless the exact value is a user-facing or protocol contract. State the policy instead (for example, "debounced", "rate-limited", "bounded concurrency", or "short-lived in-memory cache").
  - Line-by-line control flow, data-structure mechanics, or routine API boilerplate (such as `Promise.allSettled`, `Math.max`, or 1-based to 0-based line conversions).
  - Exhaustive catalogs of CLI flags, settings, commands, context keys, custom protocol/event names, or internal class/provider names—mention only those central to a design decision and let readers inspect the linked implementing files for the complete list.
  - Code summaries that repeat *what* the code does without explaining *why*—capture the rationale behind non-obvious behaviors and protocol choices.
  - Wall-of-text compression: do not pack dense 100+ word bullets just to stay under a line limit; keep prose genuinely high-level and scannable.
  - Duplicated explanations of topics owned by another doc—keep one canonical home per topic and cross-link from other docs.

### Examples (Good vs. Too Detailed)

1. **Internal fields and control flow → behavioral contract and *why***:
   - **Avoid (too detailed)**: "`flagSuiteStart` sets `isRunningWholeSuite` when neither `?line=` nor `--name` is set, sets `isStale = true` on all nodes and `isPotentiallyDeleted = true` on `Result` nodes, and `suiteDone` deletes nodes still marked `isPotentiallyDeleted`."
   - **Prefer (decision-focused)**: "Starting a test run marks the suite's items as stale until each test completes. Only whole-suite runs (unfiltered by line or name) prune missing runtime results when the suite finishes, so filtered runs never delete unselected dynamic tests while whole-suite runs clean up deleted or renamed ones."

2. **Internal tuning constants and mechanics → high-level policy and *why***:
   - **Avoid (too detailed)**: "Traversal runs 8 concurrent operations with targeted `stat` checks at the leaf depth, shows progress after 2 seconds, and caches results for 5 minutes keyed by `onlyWorkspaceRoots`."
   - **Prefer (decision-focused)**: "Project discovery uses bounded breadth-first traversal (up to `dart.projectSearchDepth`, default `5`) with bounded concurrency so startup does not stall VS Code or exhaust file descriptors. Slow scans show a cancellable progress notification (preserving partial results without caching them), and completed scans are cached in memory with concurrent callers coalesced onto any in-progress scan."

3. **Deliberate non-obvious behavior (why it belongs in docs)**:
   - **Good**: "`build/` folders are skipped *unless* they directly contain a `pubspec.yaml`, so generated build outputs are ignored while real Dart packages named `build` (such as `dart-lang/build`) are still discovered."
   - *Why this works*: Without noting this exception and its rationale, someone tightening folder exclusions could assume the `pubspec.yaml` check is accidental or redundant and accidentally break package discovery in repos like `dart-lang/build`.

4. **CLI flags and protocol quirks → high-level purpose and *why***:
   - **Avoid (repeating the code)**: "Passes `-DSILENT_VM_SERVICE=true`, `-DSILENT_OBSERVATORY=true`, `--no-dds`, `--no-serve-devtools`, and `--disable-service-auth-codes` when `dart.analyzerVmServicePort` is set, and advertises `supportsWindowShowMessageRequest` in experimental client capabilities."
   - **Prefer (purpose and *why*)**: "When debugging the server's VM service (`dart.analyzerVmServicePort`), Dart-Code silences VM Service stdout banners and auxiliary servers because any non-LSP output on stdout breaks the JSON-RPC stream. Similarly, Dart-Code explicitly advertises `window/showMessageRequest` support because the LSP spec assumes every client implements it even though many do not, letting the server know it can safely send prompts."

### Structure and Style Conventions

- **Target length and density**: Aim for concise, scannable prose matching [`release-process.md`](release-process.md) (typically ~70–110 lines / ~900–1,400 words). If a doc grows much longer, trim implementation details or split across focused docs.
- **Header block**: Start with `# Title` and a 1–2 sentence overview, followed by a blockquote listing **`Key Implementing Files:`** (typically 3–6 primary entry points using bold relative Markdown links, such as `- **[`extensions/dart/src/extension/extension.ts`](../extensions/dart/src/extension/extension.ts)**: Brief role.`), optional **`Related Documentation:`** links to sibling docs, and an **`Important:`** sync reminder. (Step-by-step guides and workflow/process docs such as [`releasing.md`](releasing.md) and [`release-process.md`](release-process.md) may use **`Related Documentation:`** in place of **`Key Implementing Files:`**.)
- **Sections**: Use numbered `## 1. ...`, `## 2. ...` headings separated by `---`, preferring `and` (with the Oxford comma) over `&`. Use `###` subheadings only when a section genuinely needs grouping.
- **Highlighting rationale ("Why")**: State short reasons inline; use a `> **Why ...:**` blockquote callout for prominent or counterintuitive design decisions.
- **Links**: Use relative Markdown links for repository files and sibling docs (verified by Lychee in CI). Link GitHub issues and PRs as full Markdown URLs (for example, `[#6518](https://github.com/Dart-Code/Dart-Code/issues/6518)`) rather than unlinked or backticked issue numbers.
- **Keeping docs current**: Whenever a PR changes documented behavior or introduces an important new design decision, update the affected docs (and index any new doc under `## Contents`) in the same PR. Document current repository behavior rather than unlanded plans.
- **Avoid unnecessary churn**: When reviewing or updating existing docs, only make substantive fixes and improvements (such as correcting factual inaccuracies, documenting changed or missing behavioral contracts, or resolving broken links and clear structural/guideline issues). Do not make lots of tiny, inconsequential wording tweaks, stylistic rephrasing, or micro-optimizations (for example, rewording accurate prose solely to shave a few words off an approximate target length) that add diff noise without meaningfully improving accuracy or clarity.
