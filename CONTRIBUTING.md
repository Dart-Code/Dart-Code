[![Discord Chat](https://img.shields.io/badge/chat-discord-blue.svg)](https://discord.gg/xSTPEqm)
[![Follow on Twitter](https://img.shields.io/badge/twitter-dartcode-blue.svg)](https://twitter.com/DartCode)
[![Follow on Bluesky](https://img.shields.io/badge/bluesky-dartcode.org-blue.svg)](https://bsky.app/profile/dartcode.org)

# Raising Issues in Dart Code

If you've found an issue or have a suggestion for Dart Code, please do [open an issue](https://github.com/Dart-Code/Dart-Code/issues/new). For bugs, it is beneficial to attach a log file recorded while reproducing the issue. Information on using the `Capture Logs` command or enabling background logging is available [on the Dart Code website](https://dartcode.org/docs/logging/).

# Contributing Code to Dart Code

If you're going to work on an issue, please add a comment to the issue so others know it's being looked at. If there isn't an issue for the work you want to do, please create one. The [good first issue](https://github.com/Dart-Code/Dart-Code/labels/good%20first%20issue%20%3Aoctocat%3A) issues might make good starting points for new contributors.

For general details on developing VS Code extensions see the [VS Code API docs](https://code.visualstudio.com/api).

## LSP and DAP

The Dart and Flutter extensions use a [Language Server Protocol](https://microsoft.github.io/language-server-protocol/) implementation [in the Dart analysis server](https://github.com/dart-lang/sdk/blob/main/pkg/analysis_server/tool/lsp_spec/README.md) for language integration and a [Debug Adapter Protocol](https://microsoft.github.io/debug-adapter-protocol/) implementation shipped in the [Dart](https://github.com/dart-lang/sdk/blob/main/third_party/pkg/dap/tool/README.md) and [Flutter](https://github.com/flutter/flutter/blob/master/packages/flutter_tools/lib/src/debug_adapters/README.md) SDKs for debugging.

A legacy TypeScript DAP implementation remains in `extensions/dart/src/debug` for older SDKs, but new language and debugging work should generally be done in the SDK LSP/DAP servers (except where the protocols do not support the required functionality).

## Project Structure

Dart Code is currently written in TypeScript. Extension configuration and contributions are defined in `extensions/dart/package.json` and `extensions/flutter/package.json`, with extension entry points at `extensions/dart/src/extension/extension.ts` and `extensions/flutter/src/extension.ts`. Functionality is split into classes that provide small pieces of functionality via the Code APIs ([which are documented here](https://code.visualstudio.com/docs/extensionAPI/vscode-api)).

Source code is split into several main folders:

### extensions/dart/src/extension

The folder contains VS Code extension-specific code for the Dart extension - for example VS Code providers and the extension activation/deactivation code. This code should not be imported directly into any files outside of `extensions/dart/src/extension/`.

The `extensions/dart/src/extension/analysis` and `extensions/dart/src/extension/lsp` folders contain classes for interacting with the Dart LSP analysis server and layering additional VS Code features on top of LSP.

The `extensions/dart/src/extension/commands` folder contains commands that Dart Code handles that are not tied to API providers, such as the command executed when a debug session starts and commands added to the command palette like **Dart: Get Packages**.

The `extensions/dart/src/extension/providers` folder contains VS Code providers wired up in `extensions/dart/src/extension/extension.ts` during activation for features not handled directly by the LSP client (such as debug configuration/adapter providers, MCP server definitions, and snippet completions).

### extensions/dart/src/debug

This folder contains the original Debug adapter code that implements the [Debug Adapter Protocol](https://microsoft.github.io/debug-adapter-protocol/) which is being superseded by the Dart/Flutter SDK implementations. This code (or the SDK equiv) is in charge of launching Dart and Flutter apps and forwarding the DAP requests on to the VM via the [Dart VM Service protocol](https://github.com/dart-lang/sdk/blob/master/runtime/vm/service/service.md).

Debug adapters run out-of-process from the main extension code. Code in this folder should therefore not call any VS Code APIs directly (only DAP APIs). `CustomEvent`s can be used to communicate with the main VS Code extension host process.

Code in this folder must not be imported outside of `extensions/dart/src/debug` or `src/test`. Code in this folder may import code from `src/shared` as long as it's not inside a folder named `vscode`.

### extensions/flutter/src

This folder contains the VS Code extension-specific code for the Flutter extension (such as its activation entry point and Flutter-specific SDK commands). This code should not be imported directly into any files outside of `extensions/flutter/`.

### src/shared

This folder contains all shared code that can be used by extension, debug, and test code (including `src/shared/services` for spawning and communicating with daemons and tools over `stdin`/`stdout` or WebSockets). This code should not contain any global state, nor should it define classes that may be tested with `instanceof`. This is because the extension code is packed with webpack and any state/classes will be duplicated in both packed and unpacked code (leading to multiple copies and unexpected behaviour during test runs). Any code in here that uses the `vscode` module should be inside a folder named `vscode` to allow the lints to detect it being imported into debug adapters (`extensions/dart/src/debug`).

### src/test

Code for automated tests, including some test projects (in `src/test/test_projects`) required by the tests. Code here should not be imported into any files outside of this folder. Small classes are tested with unit tests, but classes that interact directly with VS Code are usually tested with integration tests which can run with both Dart Code+SDK implementations of the DAP (via different launch configurations).


## Cloning and Running Dart Code

Running Dart Code from source is relatively straight forward. You should:

1. Clone the Dart Code repository (or your own fork)
2. Run `npm install` to install dependencies
3. Run `git submodule init` and `git submodule update` to fetch submodules that contain Flutter images
4. Open the repository root folder in Visual Studio Code
5. Run the **Dart: Get Packages** command to fetch packages for the nested integration test projects
6. Ensure **Extensions** (or **Extension (Dart only)** to test without the Flutter extension) is selected in the Debug side bar
7. Press `F5`

The **Extensions** configuration compiles and launches both the Dart (`extensions/dart`) and Flutter (`extensions/flutter`) extensions together in the **Extension Development Host**. To debug the Dart extension in isolation (for example, reproducing issues where the Flutter extension is not installed), select **Extension (Dart only)** instead, which loads only `extensions/dart` and disables `Dart-Code.flutter`. In the original VS Code instance you should be able to add breakpoints in either extension's source code and hit them in the Extension Development Host. If you make code changes you'll want to click the `Restart` button in the standard instance (or press `Ctrl+Shift+F5`) in order to reload changes.

## Automated Tests

Automated tests live in the `src/test` folder and each sub-folder has a launch configuration you can select from the Debug side bar to run them (for example the `test/dart` folder can be run with the **Dart Tests** debug configuration). You can also use `npm test` to run the whole suite in one go (or set the `BOT` environment variable, such as `BOT=dart`, to run a single bot's tests). Running the test suite may spawn Code windows multiple times during execution as multiple workspaces are tested.

To run an individual test file from the command line, pass a file path or glob to `npm run test <...test-file-globs>`. When launching tests from the VS Code Debug side bar, you can also add `.only()` to `describe()` or `it()` calls (such as `describe.only()` or `it.only()`), though `.only()` is forbidden when running via `npm test`.

All tests will be run on all supported platforms via GitHub Actions periodically, and for a subset of platforms on the `master` branch and PRs.

## Debugging the Debug Adapters

Debug adapters run out-of-process so are not directly debuggable with the extension. There are launch configurations that will run them in server-mode and attach the debugger so that they can be debugged simultaneously with the extension code (this also applies to running automated tests), although this only applies to the legacy Dart Code implementations of the DAP. The new SDK DAPs cannot currently be debugged this way (and should be developed/debugged in the SDK repo using its own tests).

## Code Etiquette and Style

- If your branch lives for a long time, rebase on top of `master` before sending pull requests to ensure any conflicts are dealt with
- Try to keep the bulk of work out of `extension.ts` by creating new files/classes but do keep the wire-up code in `extension.ts` as a central place to track what's set up
- Code Style (these are mostly enforced with lints)
  - Use PascalCase for type names and enum values
  - Use camelCase for function names
  - Use camelCase for property names and local variables
  - Do not use `_` as a prefix for private properties
  - Use whole words in names when possible
  - Prefer double quotes `"` over single quotes `'` as they're easier to distinguise from backticks `` ` `` (which TS uses for Template Strings)
  - Prefer positively-named booleans/settings (`showTodos`) and set defaults accordingly rather than negatively-named (`disableLogging`) to avoid double-negatives (`if (!disableLogging) { log(); }`).
  - Indent with tabs
  - Reformat files (`Alt+Shift+F`) before committing (or use `editor.formatOnSave`/`editor.formatOnType`)
  - Prefer arrow functions over anonymous function expressions
  - Only surround arrow function parameters with parens when necessary


## Issue Triage

If an issue doesn't have enough information to investigate, the required information should be noted on the issue and the **awaiting info** label applied. Issues with this tag will automatically be commented on and closed by a bot after some period with no updates.

Issues blocked by an upstream change (for example Dart, Flutter or VS Code) should be labelled with **blocked on xxx**.

Issues that have been fixed by changes upstream (for example Dart, Flutter or VS Code) should be labelled with **fixed in xxx**.

The green **in xxx** labels should be used to categorise the area the issue exists in. Read the label descriptions for specifics.

The blue **is xxx** labels should describe the type of issue (bug, enhancement, performance, automated testing).

If an issue appears to be specific to a platform, the appropriate lime **on xxx** platform label should be added.

## Release Procedure

Both the Dart (`extensions/dart`) and Flutter (`extensions/flutter`) extensions are released together in lock-step using the automated [`.github/workflows/release.yml`](.github/workflows/release.yml) GitHub Actions workflow.

- **[Releasing (Step-by-Step Guide)](docs/releasing.md)**: Instructions for the manual testing checklist, preparing website release notes, triggering pre-releases, stable minor releases, and patch releases, post-release checks, and recovering from failed runs.
- **[Release Process (Technical Details)](docs/release-process.md)**: Overview of the versioning scheme, workflow steps, safety checks, and Trusted Publishing configuration.
