# Dart-Code VS Code Extension Agent Guide

Overview and rules for AI assistants working on the **Dart** and **Flutter** VS Code extensions (`https://github.com/Dart-Code/Dart-Code/`), written in TypeScript against the Dart and Flutter SDK tools.

## Project Structure

See [`docs/repository-layout.md`](docs/repository-layout.md) for the canonical layout, build/lint boundaries, and target layout.

- `extensions/dart/` (`src/extension/extension.ts`) and `extensions/flutter/` (`src/extension.ts`): extension manifests, assets, and sources. `extensions/dart/src/debug/` holds frozen legacy Web debug adapters—do not modify.
- `extensions/dart/out/` and `extensions/flutter/out/`: compiled output—do not examine or modify.
- `src/shared/`: shared code across extensions, legacy debug, and tests (`vscode` imports go under `src/shared/vscode/`).
- `src/test/`: test harness, helpers, mocks, suites, and `test_projects/`.
- `docs/`: high-level design docs indexed in [`docs/README.md`](docs/README.md).

## Rules

### General Project Rules

- Keep all code and tests cross-platform across Windows, macOS, and Linux (`path.join()`, `path.delimiter`, `tryDelete()`, safe process spawning).
- Never access `.fsPath` (`Uri`), `.fileName` (`TextDocument`), or `globalState`/`workspaceState`/`globalStorageUri`/`storageUri` (`ExtensionContext`) directly (lint-enforced). Use `fsPath()` (`src/shared/utils/fs.ts`) and the `Context` wrapper (`src/shared/vscode/workspace.ts`).
- Respect import boundaries (ESLint-enforced; see [`docs/repository-layout.md`](docs/repository-layout.md)): never import `extensions/dart/src/extension/` or `extensions/flutter/src/` outside its folder, and do not add imports of `extensions/dart/src/debug/`. In tests, access internals via `privateApi` (`InternalExtensionApi`) or stateless `src/shared/` helpers.
- Keep `src/shared/` free of mutable global/singleton state (immutable constants and lazy OS caches are fine) and never use `instanceof` on `src/shared/` classes across extension↔test or Dart↔Flutter boundaries.
- **Reuse and centralize helpers:** Check `src/shared/` and `src/test/` before adding helpers or mocks, and run `npm run find-duplicates` / `npm run find-duplicates:tests` after adding or refactoring code. Put helpers or cleanup shared by 2+ files in `src/shared/` or `src/test/helpers.ts`, and lift repeated per-test save/restore blocks into a suite-level `beforeEach` + `defer`. Never copy-paste locally to avoid touching a file modified by an in-flight PR—sequence or rebase instead.
- **Keep implementations minimal:** Prefer the simplest fix for the actual problem. Do not add speculative abstractions, retry/fallback loops, or defensive buffering for hypothetical edge cases—including when responding to automated review comments (push back on bloat rather than piling it on).
- Avoid unsafe type assertions (`!`, `as any`, `as never`, chained casts like `(x as Foo).bar`); use `?.`, narrowed locals, or `unknown` checks. Expose test-only members on `InternalExtensionApi` (`privateApi`).
- Extension settings use `dart.*` / `dart.flutter*` and are accessed through `extensions/dart/src/extension/config.ts`.
- Language and debugging features generally belong in the Dart/Flutter SDK LSP/DAP servers. Do not write Dart parsers/lexers in TypeScript or brittle heuristics for SDK failures; if protocol data is ambiguous, keep any heuristic simple and commented (or ask the user).
- Read relevant `docs/` before modifying a documented area, and update or add docs (indexed in `docs/README.md`) when behavior or design decisions change, following `docs/README.md` guidelines (high-level invariants and *why*, not code-level plumbing).

### Testing Rules

- Match existing test files/`describe` blocks: `src/test/dart/` runs **without** Flutter enabled, so Flutter tests belong under `src/test/flutter*/` (and non-Flutter tests outside `src/test/flutter/`).
- Keep tests fast: prefer `waitForResult()`, stub/promise resolution, `sb.useFakeTimers()`, or minimal debounces (e.g. `1`ms in DTD tests) over `delay()` or long timeouts. When a real debounce or `delay()` is required, define a single named constant with a brief comment explaining why, and derive related waits from it (e.g. `debounceDelayMs + ...`) instead of repeating magic numbers. Avoid redundant `activate()`, `_dart.reloadExtension`, or real SDK/DTD spawns.
- Use `defer()` (`src/test/helpers.ts`) instead of `try`/`finally` for test cleanup.
- Use `src/test/helpers.ts`: `sb` (Sinon sandbox), `setConfigForTest()` (or stub `privateApi.config` getters; environments start clean so skip redundant `undefined` resets), `getRandomTempFolder()` / `createTempPubPackage()` (auto-defer deletion; pass `{ deferDelete: false }` to opt out; use `tryDelete()` manually and `fsPath(vs.Uri.file(...))` for path comparisons), and `deferRestoreFile()` / `restoreFileContent()` for saved tracked fixtures instead of out-of-band `writeFileSync` + `revert`. Use `sb.spy(privateApi.logger, ...)` (not `sb.stub`), and clear shared IDE state (e.g. `await vs.env.clipboard.writeText("")`) before asserting.
- Always stub `child_process.spawn` via small single-command static factories on `ChildProcessSpawnStub` (`src/test/mocks/child_process_spawn_stub.ts`), not `new ChildProcessSpawnStub()` or `sb.stub(childProcess, "spawn")`.
- Avoid `posixOnly`/`winOnly` skips when stubs/helpers (`ChildProcessSpawnStub`, `fixPath()`) let tests run everywhere.
- Assert meaningful extension behavior (no coverage-only or VS Code-default tests). When removing code/tests, delete orphaned helpers, fixtures, hooks, and zero-caller `src/shared/capabilities/` getters, and preserve branch coverage.

### Code Style

- Tabs for indentation, double quotes for strings, no trailing spaces, no braces on simple one-line `if`/`else` blocks.
- Full stops on comment sentences; focus comments on current code (no removed-code history or external repo internal paths—a brief note like `// Most functionality is tested in the server; we just test the basics here.` suffices for thin suites).
- Use JSDoc (`/** ... */`), not `///` (only convert existing `///` when touching them). Add JSDoc to non-trivial functions/methods and inline comments for complex logic, regexes, or non-obvious rationale (why a workaround/fallback/ignore exists, with links). Update comments and test names when behavior changes.

## Components

- **LSP / DAP**: Dart/Flutter SDK language and debug servers (legacy TypeScript debug adapters remain in `extensions/dart/src/debug/`).
- **DTD**: Dart Tooling Daemon for bidirectional communication with Dart tools.
- **Flutter Device Daemon**: Provides target device and emulator updates.
- **Pub**: Dart package manager.
- **MCP & LM Tools**: `DartMcpServerDefinitionProvider` registers `dart mcp-server`; `languageModelTools` in `extensions/dart/package.json` exposes IDE tools (`dart_format`, `dart_fix`, `get_dart_tooling_daemon_dtd_uri`).

## Useful Commands

- `npm install`: Install dependencies (run first in new worktrees before lint/build/test).
- `npm run lint` / `npm run lint:fix`: Run ESLint (pass relative paths to scope).
- `npm run find-duplicates` / `npm run find-duplicates:tests`: Detect duplicated blocks via `jscpd` in `extensions/` + `src/shared/`, or `src/test/` (excluding `test_projects/`).
- `npm run build`: Bundle extensions with Webpack.
- `npm run build-tests`: Compile and typecheck `src/test/` and `src/shared/` (`tsconfig.build.json`).
- `npm run test <...globs>`: Run matching tests (e.g. `BOT=dart npm run test src/test/dart/utils/fs.test.ts`; `MOCHA_FORBID_ONLY=true`). Omit globs to run all suites (or filter with `BOT=`); `npm run test:with-coverage` adds `nyc` LCOV/console coverage.
- `npm run test-grammar` / `npm run update-grammar-snapshots`: Run or update TextMate grammar snapshots.
