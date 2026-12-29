# Dart-Code VS Code Extension Agent Guide

This document provides an overview of the Dart-Code VS Code extension project for AI assistants.

## Project Overview

This project is the source code for the **Dart** and **Flutter** Visual Studio Code extensions, which provides rich support for the [Dart](https://dart.dev) and [Flutter](https://flutter.dev) frameworks.

The extension is written in **TypeScript** and interacts with the Dart SDK and Flutter SDK tools to provide features to the user.

The owner and repository name are both **Dart-Code** with the repository hosted at `https://github.com/Dart-Code/Dart-Code/`. These values should be used when interacting with GitHub unless another repository is specifically given.


## Project Structure

See [`docs/repository-layout.md`](docs/repository-layout.md) for the canonical directory layout, build/lint boundaries, test suite structure, and planned target layout. At a high level:

- `extensions/dart/` (`src/extension/extension.ts` entry point) and `extensions/flutter/` (`src/extension.ts` companion): Dart and Flutter extension manifests, assets, and sources. `extensions/dart/src/debug/` holds frozen legacy Web debug adapters that must not be modified.
- `extensions/dart/out/` and `extensions/flutter/out/`: Compiled TypeScript and Webpack output that must not be examined or modified.
- `src/shared/`: Shared code across extensions, legacy debug, and tests (`vscode` imports go under `src/shared/vscode/`).
- `src/test/`: Automated test harness, helpers, mocks, test suites, and sample `test_projects/`.
- `docs/`: Maintainer and contributor design documentation (indexed in [`docs/README.md`](docs/README.md)).


## Rules

### General Project Rules

- All code and tests must be cross-platform across Windows, macOS, and Linux (for example, using `path.join()`, `path.delimiter`, `tryDelete()` for Windows file locks, and taking care when spawning processes).
- Never access `.fsPath` (on `Uri`) or `.fileName` (on `TextDocument`) directly (enforced by lints). Always use the `fsPath()` helper in `src/shared/utils/fs.ts` (for example `fsPath(uri)` or `fsPath(doc.uri)`), which normalizes Windows drive letters and path casing.
- Never access `globalState`, `workspaceState`, `globalStorageUri`, or `storageUri` directly on VS Code's `ExtensionContext` (enforced by lints). Always use the `Context` wrapper in `src/shared/vscode/workspace.ts` (`globalState` across all profiles, `profileState` per VS Code profile, `workspaceState` per workspace, and `extensionStorageUri`).
- Never import `extensions/dart/src/extension/` or `extensions/flutter/src/` outside its own extension folder, and do not add new imports of `extensions/dart/src/debug/` (enforced by ESLint). In tests, access live extension internals via `privateApi` (`InternalExtensionApi` in `src/shared/vscode/interfaces.ts` and `extensions/dart/src/extension/extension.ts`) or stateless `src/shared/` helpers. See [`docs/repository-layout.md`](docs/repository-layout.md) for full bundle and import boundary rules.
- Keep `src/shared/` free of mutable global/singleton state (immutable constants and lazy deterministic environment caches such as OS detection are fine) and never use `instanceof` on `src/shared/` classes across the bundled/unpacked extension↔test or Dart↔Flutter boundaries (see [`docs/repository-layout.md`](docs/repository-layout.md) for why).
- Reuse existing helpers, mocks, and shared utilities (check `src/shared/` and `src/test/` before adding new ones, and run `npm run find-duplicates` after adding or refactoring code). Prefer simple, minimal implementations over complex abstractions.
- Avoid unsafe type assertions (`!`, `as any`, `as never`, or chained inline casts like `(x as Foo).bar`); prefer optional chaining (`?.`), assigning a narrowed local variable, or typing unknown payloads as `unknown` and checking discriminators (such as `command`) first. In tests, expose test-only members/types on `InternalExtensionApi` (`privateApi`) instead of casting private internals.
- All extension settings use the format `dart.*` or `dart.flutter*` and are accessed through a wrapper in `extensions/dart/src/extension/config.ts`.
- New language and debugging features generally belong in the Dart/Flutter SDK LSP/DAP servers rather than the extension (unless the protocols lack support). Do not write Dart parsers, lexers, or tokenizers in TypeScript, and avoid brittle extension-side heuristics to infer SDK/process failures when the SDK should report them directly; if protocol data is ambiguous, prefer a simple heuristic with a comment explaining the trade-off (or ask the user).
- The `docs/` folder (indexed in `docs/README.md`) is the source of truth for high-level concepts, behavioral contracts, and design decisions. Before modifying a documented area, read the relevant doc; whenever a PR changes documented behavior or introduces an important new design decision, update the existing docs (or add and index a new doc in `docs/README.md`) in the same PR. When writing or updating docs, follow the style, structure, and level-of-detail guidelines (and examples) in `docs/README.md`—focus on high-level design, invariants, and *why* decisions exist so deliberate behavior is not accidentally changed, without duplicating code-level implementation details.

### Testing Rules

- Place tests in the appropriate suite and existing matching test file / `describe` block where one exists: `src/test/dart/` runs on `dart` CI bots **without** a Flutter SDK or the Flutter extension enabled, so tests requiring Flutter belong under `src/test/flutter*/` (and non-Flutter tests should not live under `src/test/flutter/`).
- Keep tests fast: avoid `delay()` and real long timeouts—wait on `waitForResult()` (`src/test/helpers.ts`), stub/promise resolution, `sb.useFakeTimers()`, or minimal debounce values (for example `1`ms in DTD tests); if a short `delay()` is genuinely required, comment why. Avoid redundant `activate()`, `_dart.reloadExtension` calls, or real SDK/DTD process spawns when shared fixtures, `privateApi`, or `ChildProcessSpawnStub` suffice.
- In tests, use the `defer()` helper (in `src/test/helpers.ts`) instead of `try`/`finally` when cleaning up or resetting state at the end of a test.
- Use existing test helpers in `src/test/helpers.ts`: `sb` (Sinon sandbox) for auto-restored stubs/spies, `setConfigForTest()` to modify settings (or stub `privateApi.config` getters via `sb.stub()` to avoid config-change reloads; test environments start clean so redundant `undefined` resets aren't needed), and `getRandomTempFolder()` / `createTempPubPackage()` (which auto-defer deletion by default via `defer()` / `deferForTestRun()`; pass `{ deferDelete: false }` to `getRandomTempFolder()` to opt out, use `tryDelete()` for manual cleanup since it retries Windows file locks, and wrap with `fsPath(vs.Uri.file(...))` when comparing normalized paths). Use `sb.spy(privateApi.logger, ...)` instead of `sb.stub(...)` so logs aren't suppressed, and clear shared IDE state (such as `await vs.env.clipboard.writeText("")`) before asserting on it.
- In tests that stub `child_process.spawn`, always use static factory methods on `ChildProcessSpawnStub` (in `src/test/mocks/child_process_spawn_stub.ts`) rather than calling `new ChildProcessSpawnStub()` or `sb.stub(childProcess, "spawn")` directly. Multiple `ChildProcessSpawnStub` factories compose cleanly in the same test (each tracking its own `calls`), so prefer small single-command static methods over combined multi-command factories when stubbing new commands.
- Avoid skipping tests with `posixOnly`/`winOnly` guards when stubs/helpers (such as `ChildProcessSpawnStub` or `fixPath()`) allow running them on all platforms.
- Ensure tests assert meaningful extension behavior (do not add coverage-only tests without assertions, or tests for VS Code's own built-in defaults). When removing or trimming tests or code, remove orphaned helpers (`src/test/helpers.ts`), fixtures (`src/test/test_projects/`), hooks, or `src/shared/capabilities/` getters with zero remaining callers, and verify extension branch coverage is not unintentionally dropped.

### Code Style

- Indent with tabs.
- Use double quotes for strings.
- No trailing spaces.
- Include full stops on comment sentences.
- Keep comments focused on the current code: avoid describing what used to be there (such as removed tests or cases) or documenting implementation details and internal file paths of external repositories (such as Dart SDK or Flutter test files). In minimal test suites whose broader coverage lives upstream, a brief note such as `// Most functionality is tested in the server; we just test the basics here.` is enough.
- Use JSDoc (`/** ... */`) for documentation comments rather than Dart-style `///` comments. Only convert existing `///` comments when adding or modifying them.
- Add JSDoc comments to all non-trivial functions and methods (even if not exported), and add inline comments explaining complex statements, regexes, or non-obvious logic.
- Put non-obvious rationale (why a workaround, fallback, or ESLint ignore exists, with links where helpful) in code comments rather than only in PR descriptions/comments, and update existing JSDoc, comments, and test names whenever behavior or types change.
- Avoid braces for simple one-line if/else blocks.


## Components

- **LSP**: The Language Server Protocol. A lot of language functionality is provided by an LSP server that lives in the Dart SDK.
- **DAP**: The Debug Adapter Protocol. Debugging functionality is provided by Debug Adapters that live in the Dart and Flutter SDKs. A legacy TypeScript version of these debug adapters lives in `extensions/dart/src/debug/` for older versions of the SDKs.
- **DTD** or **The Dart Tooling Daemon**: A daemon spawned by the extension to communicate (in both directions) with some other Dart tools.
- **Flutter Device Daemon**: A daemon spawned by the extension to get updates about available target devices and emulators for Flutter applications.
- **Pub**: The package manager for Dart, used to manage dependencies.
- **MCP & Language Model Tools**: `DartMcpServerDefinitionProvider` registers the Dart SDK MCP server (`dart mcp-server`) with VS Code, and `languageModelTools` in `extensions/dart/package.json` exposes IDE-integrated tools (such as `dart_format`, `dart_fix`, and `get_dart_tooling_daemon_dtd_uri`) to AI agents.


## Useful Commands

Here are some useful commands when working on the project.

- `npm install`: Installs dependencies. Always run `npm install` first when working in a new worktree or if `node_modules` is missing, before running `npm run lint`, `npm run build`, or `npm test`.
- `npm run lint`: Run the linter (`eslint`) to ensure code conforms to enabled lints. Pass a relative file path to lint only that file.
- `npm run lint:fix`: Fixes lints that can be fixed automatically.
- `npm run find-duplicates`: Run `jscpd` to detect duplicated blocks across `extensions/` and `src/shared/`.
- `npm run build`: Builds the extension bundles (`extensions/dart/src/extension/`, `extensions/dart/src/debug/`, and `extensions/flutter/src/`) with Webpack.
- `npm run build-tests`: Compiles and typechecks `src/test/` and `src/shared/` (`tsc -p ./tsconfig.build.json`), which are not compiled by `npm run build`.
- `npm run test <...test-file-globs>`: Runs tests matching the given glob or file path (for example `BOT=dart npm run test src/test/dart/utils/fs.test.ts`). This should be used while working on an individual feature because it is faster than running all tests. Note that `npm test` sets `MOCHA_FORBID_ONLY=true`, so use CLI file filters rather than `.only`.
- `npm run test`: Runs _all_ automatic tests for _all_ bots without coverage instrumentation. This can be run with the `BOT` env variable set to (as defined in `test_all.ts`, for example to `"dart"`) to run only a single bot's tests. The test suite is large and this can be slow.
- `npm run test:with-coverage`: Same as `npm run test` (and also accepts optional `<...test-file-globs>`), but cleans `.nyc_output` first, instruments the compiled output with `nyc`, and writes LCOV and console coverage reports.
- `npm run test-grammar`: Runs snapshot tests for the textmate grammar.
- `npm run update-grammar-snapshots`: Updates the textmate grammar snapshots.
