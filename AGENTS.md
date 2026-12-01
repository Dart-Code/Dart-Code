# Dart-Code VS Code Extension Agent Guide

This document provides an overview of the Dart-Code VS Code extension project for AI assistants.

## Project Overview

This project is the source code for the **Dart** and **Flutter** Visual Studio Code extensions, which provides rich support for the [Dart](https://dart.dev) and [Flutter](https://flutter.dev) frameworks.

The extension is written in **TypeScript** and interacts with the Dart SDK and Flutter SDK tools to provide features to the user.

The owner and repository name are both **Dart-Code** with the repository hosted at `https://github.com/Dart-Code/Dart-Code/`. These values should be used when interacting with GitHub unless another repository is specifically given.


## Project Structure

- `extensions/dart/`: Contains the Dart VS Code extension manifest (`package.json`), assets, snippets, syntax grammars, and source code.
- `extensions/dart/src/extension/`: Contains the main Dart extension logic.
- `extensions/dart/src/extension/extension.ts`: The main entry point to the Dart extension (`activate()`).
- `extensions/dart/src/debug/`: Legacy debug adapters that should not be modified. DAP debug adapters now live inside the Dart and Flutter SDKs.
- `extensions/flutter/`: Contains the Flutter VS Code extension manifest (`package.json`), assets, and source code.
- `extensions/flutter/src/`: Contains the main Flutter extension logic (`extension.ts` is the entry point).
- `src/shared/`: Contains code that may be shared between the extension code, legacy debug adapters and tests. Any code that uses the VS Code APIs must be inside a `vscode` sub-folder.
- `src/test/`: Contains automated tests for the extension, shared into tests for different areas.
- `src/test/test_projects/`: Sample Dart/Flutter projects that are used by the automated tests.
- `extensions/dart/out/` and `extensions/flutter/out/`: Compiled TypeScript and Webpack output that should not be examined or modified.
- `docs/`: Maintainer and contributor documentation serving as the source of truth for high-level concepts, processes, and design decisions (indexed in `docs/README.md`).


## Rules

### General Project Rules

- All code must be cross-platform, working on Windows, macOS and Linux. This means using things like `path.join()` and taking care when spawning processes.
- Never access `.fsPath` (on `Uri`) or `.fileName` (on `TextDocument`) directly (enforced by lints). Always use the `fsPath()` helper in `src/shared/utils/fs.ts` (for example `fsPath(uri)` or `fsPath(doc.uri)`), which normalizes Windows drive letters and path casing.
- Code in `extensions/dart/src/extension/` and `extensions/flutter/src/` must not be imported outside of its own extension folder, and code in `extensions/dart/src/debug/` must not be imported outside of `extensions/dart/src/debug/` or `src/test/` (enforced by lints). In particular, tests in `src/test/` must never import runtime code from `extensions/dart/src/extension/` or `extensions/flutter/src/` (which would compile an unpacked duplicate copy into `extensions/dart/out/`); instead, access extension internals through `privateApi` (`InternalExtensionApi` in `src/shared/vscode/interfaces.ts` and `extensions/dart/src/extension/extension.ts`) or move shared/pure code to `src/shared/`.
- Code in `src/shared/` must not contain mutable global/singleton state (immutable constants and lazy caches of deterministic, immutable environment values such as OS detection are fine), and `instanceof` must not be used on classes from `src/shared/` across the extension/test boundary (for example, checking `instanceof` in `src/test/` on an object created by the extension via `privateApi`, or passing a class instance constructed in `src/test/` into `privateApi`), because `extensions/dart/src/extension/` and `extensions/flutter/src/` are bundled with Webpack (`extensions/*/out/dist/`) while tests run unpacked (`extensions/dart/out/src/`), which duplicates module definitions and class constructors across the two environments. Using `instanceof` on `src/shared/` classes within the same side of the boundary (such as inside `src/shared/`, `extensions/dart/src/extension/`, or `extensions/flutter/src/` on extension-owned instances) is fine.
- All extension settings use the format `dart.*` or `dart.flutter*` and are accessed through a wrapper in `extensions/dart/src/extension/config.ts`.
- In tests, use the `defer()` helper (in `src/test/helpers.ts`) instead of `try`/`finally` when cleaning up or resetting state at the end of a test.
- In tests that stub `child_process.spawn`, always use static factory methods on `ChildProcessSpawnStub` (in `src/test/mocks/child_process_spawn_stub.ts`) rather than calling `new ChildProcessSpawnStub()` or `sb.stub(childProcess, "spawn")` directly. Add a new static method to `ChildProcessSpawnStub` when stubbing a new command or workflow.
- Do not write Dart parsers, lexers, or tokenizers in the TypeScript extension code (for example, scanning Dart expressions to track nested braces, string literals, or comments). Dart language semantics belong in the Dart analysis server / LSP; if protocol data is ambiguous, prefer a simple heuristic with a comment explaining the trade-off (or ask the user) rather than parsing Dart source in TypeScript.
- The `docs/` folder (indexed in `docs/README.md`) is the source of truth for high-level concepts, behavioral contracts, and design decisions. Before modifying a documented area, read the relevant doc; whenever a PR changes documented behavior or introduces an important new design decision, update the existing docs (or add and index a new doc in `docs/README.md`) in the same PR. When writing or updating docs, follow the style, structure, and level-of-detail guidelines (and examples) in `docs/README.md`—focus on high-level design, invariants, and *why* decisions exist so deliberate behavior is not accidentally changed, without duplicating code-level implementation details.

### Code Style

- Indent with tabs.
- Use double quotes for strings.
- No trailing spaces.
- Include full stops on comment sentences.
- Use JSDoc (`/** ... */`) for documentation comments rather than Dart-style `///` comments. Only convert existing `///` comments when adding or modifying them.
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
- `npm run build`: Builds the extension bundles (`extensions/dart/src/extension/`, `extensions/dart/src/debug/`, and `extensions/flutter/src/`) with Webpack.
- `npm run build-tests`: Compiles and typechecks `src/test/` and `src/shared/` (`tsc -p ./tsconfig.build.json`), which are not compiled by `npm run build`.
- `npm run test <...test-file-globs>`: Runs tests matching the given glob or file path (for example `BOT=dart npm run test src/test/dart/utils/fs.test.ts`). This should be used while working on an individual feature because it is faster than running all tests. Note that `npm test` sets `MOCHA_FORBID_ONLY=true`, so use CLI file filters rather than `.only`.
- `npm run test`: Runs _all_ automatic tests for _all_ bots without coverage instrumentation. This can be run with the `BOT` env variable set to (as defined in `test_all.ts`, for example to `"dart"`) to run only a single bot's tests. The test suite is large and this can be slow.
- `npm run test:with-coverage`: Same as `npm run test` (and also accepts optional `<...test-file-globs>`), but cleans `.nyc_output` first, instruments the compiled output with `nyc`, and writes LCOV and console coverage reports.
- `npm run test-grammar`: Runs snapshot tests for the textmate grammar.
- `npm run update-grammar-snapshots`: Updates the textmate grammar snapshots.
