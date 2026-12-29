# Interactive Forms

This document explains how Dart-Code integrates with Interactive Forms, the high-level LSP flow and key UX/validation decisions, and how it coexists with older refactor flows.

> **Key Implementing Files:**
> - **[`src/shared/vscode/form.ts`](../src/shared/vscode/form.ts)**: LSP client feature, capability negotiation, `command/resolve` loop, native field prompts, and client-side validation.
> - **[`extensions/dart/src/extension/analysis/analyzer.ts`](../extensions/dart/src/extension/analysis/analyzer.ts)**: Feature registration behind `dart.interactiveForms` alongside older refactor flows.
> - **[`src/shared/vscode/interactive_refactors.ts`](../src/shared/vscode/interactive_refactors.ts)**: Earlier Dart-specific `CodeAction` parameter-rewriting refactor flow.
> - **[`extensions/dart/src/extension/analysis/features/legacy_refactors.ts`](../extensions/dart/src/extension/analysis/features/legacy_refactors.ts)**: Legacy `refactor.perform` pre-validation and hard-coded name prompts.
>
> **Related Documentation:**
> - **[Analysis and Language Server Integration](analysis-and-language-server.md)**: SDK/extension responsibility split, LSP client startup, and middleware layering.
> - **[Extension Architecture, Lifecycle, and Background Services](architecture-and-lifecycle.md)**: Extension activation, configuration reloads, and `src/shared/` invariants.
>
> **Important:** Any changes to how Dart-Code integrates Interactive Forms, its coexistence with older refactor flows, or `dart.interactiveForms` gating must be kept in sync between this document and the implementing files above.

---

## 1. Purpose, Ownership, and Protocol Flow

- **Shared, externally aligned implementation**: Interactive Forms implements the proposed LSP interactive-resolve extension ([microsoft/language-server-protocol#1164](https://github.com/microsoft/language-server-protocol/issues/1164), initiated in [golang/go#76331](https://github.com/golang/go/issues/76331)) adopted by Dart-Code and the Dart SDK analysis server ([#6054](https://github.com/Dart-Code/Dart-Code/issues/6054), [dart-lang/sdk#63371](https://github.com/dart-lang/sdk/issues/63371)) so any LSP command—not just `CodeAction`s—can collect structured user input. Treat [`src/shared/vscode/form.ts`](../src/shared/vscode/form.ts) (and its tests in [`src/test/dart/refactors/interactive_forms.test.ts`](../src/test/dart/refactors/interactive_forms.test.ts)) as if pulled from an external source rather than adding Dart-specific logic to it; if adopted into LSP, it is expected to come from upstream (potentially supporting two protocol versions temporarily if an upstream LSP spec diverges).
- **Capability-driven command resolution**: Registered as a standalone `StaticFeature`, `InteractiveFormsFeature` activates based on LSP capabilities (`interactiveResolve` and server `interactiveResolveProvider` for `"command"`) rather than SDK version checks. When supported, command execution probes `command/resolve`, loops over native VS Code prompts (using `interactive/listEnum` for dynamic enums) until the server omits or returns empty form fields, and then invokes `workspace/executeCommand` with the validated answers via dedicated interactive middleware so standard `executeCommand` middleware stays backward-compatible.

> **Why `command/resolve` instead of `codeAction/resolve`:** Editors frequently call `codeAction/resolve` eagerly (for example, to render previews), which would pop up prompts prematurely. Intercepting execution with `command/resolve` ensures prompts appear only after explicit user intent.

---

## 2. Key UX and Validation Decisions

Detailed field schemas, supported input kinds, and client-side validators evolve with the shared implementation in [`src/shared/vscode/form.ts`](../src/shared/vscode/form.ts) rather than being specified here. Two notable UX decisions in Dart-Code's integration are:

- **Split file-picker flow and ancestor fallback**: When a file field accepts both existing and new paths, Dart-Code first prompts to choose **Select Existing** (`showOpenDialog`) vs. **Create New** (`showSaveDialog`), and walks up parent directories from a non-existent default URI before opening `showOpenDialog` ([#6164](https://github.com/Dart-Code/Dart-Code/issues/6164)). This avoids native Save dialogs showing a misleading *"replace existing file?"* warning when the server only needs a target URI (such as appending to an existing file), and prevents VS Code from ignoring a non-existent `defaultUri` and opening an unrelated folder.
- **Two-layer validation** ([#6092](https://github.com/Dart-Code/Dart-Code/issues/6092)): Server-side validation during `command/resolve` is always authoritative (reporting errors as warning notifications and re-prompting failing or unanswered fields), while optional isolated client-side validators give immediate inline `InputBox` feedback for common checks (like valid identifiers) so users do not have to rely solely on distant, persistent warning notifications.

---

## 3. Older Refactor Flows and Feature Gating

- **Coexistence across three generations**: All three refactor features remain registered side-by-side in [`extensions/dart/src/extension/analysis/analyzer.ts`](../extensions/dart/src/extension/analysis/analyzer.ts) so older SDKs and unmigrated refactors keep working; the server chooses the protocol per refactor from advertised client capabilities (falling back to legacy commands when newer capabilities are absent):
  - **Legacy Refactors** ([`legacy_refactors.ts`](../extensions/dart/src/extension/analysis/features/legacy_refactors.ts)): Intercepts legacy `refactor.perform` / `dart.refactor.perform`, running server pre-validation before hard-coded `EXTRACT_METHOD` and `EXTRACT_WIDGET` name prompts so users are not prompted when a refactor cannot run.
  - **Original Interactive Refactors** ([`interactive_refactors.ts`](../src/shared/vscode/interactive_refactors.ts)): Earlier `CodeAction`-only parameter-rewriting flow (`_dart.interactiveRefactor`, `saveUri`), prompting once with no multi-round server validation loop.
  - **Interactive Forms** ([`form.ts`](../src/shared/vscode/form.ts)): Command-level successor replacing both older mechanisms as SDK refactors migrate (Dart 3.13+).
- **Temporary `dart.interactiveForms` gating**: Defaults to `true` and is read when constructing the LSP analyzer (requiring an analyzer restart or extension reload to take effect, not an automatic silent reload). Disabling it omits the feature and client capability so supporting servers fall back to older refactor flows.

> **Why `dart.interactiveForms` remains as a temporary toggle:** Rather than removing the setting immediately when graduating from the earlier opt-in experiment flag (`dart.experimentalInteractiveForms`), Dart-Code inverted and kept it as a temporary opt-out kill switch in case any critical issues came up (allowing users to fall back to older flows or isolate Interactive Forms issues).
