# Interactive Forms

This document explains the purpose, LSP protocol flow, field and validation model, and gating behind Interactive Forms, along with how it relates to older Dart-Code refactor flows.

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
> **Important:** Any changes to the Interactive Forms protocol flow, supported field or validation semantics, refactor feature coexistence, or `dart.interactiveForms` gating must be kept in sync between this document and the implementing files above.

---

## 1. Purpose and Protocol Flow

- **Shared LSP extension and capability negotiation**: Implements the proposed LSP interactive-resolve extension ([microsoft/language-server-protocol#1164](https://github.com/microsoft/language-server-protocol/issues/1164), initiated in [golang/go#76331](https://github.com/golang/go/issues/76331)) adopted by Dart-Code and the Dart SDK analysis server ([#6054](https://github.com/Dart-Code/Dart-Code/issues/6054), [dart-lang/sdk#63371](https://github.com/dart-lang/sdk/issues/63371)) so any LSP command—not just `CodeAction`s—can collect user input via a standalone `StaticFeature` in [`src/shared/vscode/form.ts`](../src/shared/vscode/form.ts). Activation is driven by LSP capabilities (`interactiveResolve` and server `interactiveResolveProvider` for `"command"`), not SDK version checks; when unsupported by the server, commands pass straight through to `workspace/executeCommand`.
- **Resolution and execution loop**: On command invocation, Dart-Code probes `command/resolve`, falling back to standard execution if no form fields are returned. Otherwise, it collects native prompts (querying `interactive/listEnum` for dynamic enums) and repeats `command/resolve` with answers keyed by field ID (so revised or reordered forms stay mapped) until form fields are omitted (bounded by a retry limit). Cancelling—or starting another command, since VS Code dismisses active prompts—aborts without a mutex. Validated answers invoke `workspace/executeCommand` through dedicated interactive middleware, keeping standard `executeCommand` middleware backward-compatible.

> **Why `command/resolve` instead of `codeAction/resolve`:** Editors frequently call `codeAction/resolve` eagerly (for example, to render previews), which would pop up prompts prematurely. Intercepting execution with `command/resolve` ensures prompts appear only after explicit user intent.

---

## 2. Form Fields and Validation Model

- **Supported field types and UX**: Supports text, number, boolean, static enum, dynamic `lazyEnum` (backed by `interactive/listEnum` for large or query-dependent sets), and file/directory URI inputs (with optional existence, type, and extension constraints), plus basic comma-separated string/number `list` handling (not yet advertised in client capabilities). Text and static quick-pick prompts enable `ignoreFocusOut` so users can inspect code mid-form; cancelling any prompt aborts the command, while submitting empty input for optional text, number, or list fields sends `null`.
- **File picker flow**: Existing-only and new-only file fields open `showOpenDialog` or `showSaveDialog` directly. Flexible fields (allowing both or unconstrained) first prompt to choose **Select Existing** vs. **Create New**, and `showOpenDialog` walks up parent directories from the default URI to the nearest existing resource ([#6164](https://github.com/Dart-Code/Dart-Code/issues/6164)).

> **Why flexible file fields split "Select Existing" and "Create New" (and walk up ancestors):** Native OS Save dialogs force an unavoidable *"replace existing file?"* warning even when the server only needs a target URI (such as appending to an existing file). Likewise, because flexible fields share one default URI (often a suggested new filename) and VS Code ignores non-existent `defaultUri` values in `showOpenDialog`, walking up to an existing ancestor opens the intended folder.

- **Client-side vs. server-side validation** ([#6092](https://github.com/Dart-Code/Dart-Code/issues/6092)): Isolated per-field client validators (required/numeric checks plus regex validators on strings matching `general.regularExpressions`) give inline `InputBox` feedback, ordered highest-severity first (`Error` blocks submission; `Warning` and `Info` do not) while ignoring unknown or invalid validators for forward compatibility. Server validation during `command/resolve` remains authoritative for semantic and cross-field checks; server field errors show as warning notifications and re-prompt only failing or unanswered fields (reusing valid previous answers).

> **Why both client-side and server-side validation exist:** Server validation reports errors via `window.showWarningMessage`, which can appear far from the input box and stays visible after correction. Client validators provide immediate inline feedback for common checks (such as valid identifiers) without duplicating Dart semantics or weakening server authority.

---

## 3. Older Refactor Flows and Feature Gating

- **Coexistence across three generations**: All three refactor features remain registered side-by-side in [`extensions/dart/src/extension/analysis/analyzer.ts`](../extensions/dart/src/extension/analysis/analyzer.ts) so older SDKs and unmigrated refactors keep working; the server chooses the protocol per refactor from advertised client capabilities (falling back to legacy commands when newer capabilities are absent):
  - **Legacy Refactors** ([`legacy_refactors.ts`](../extensions/dart/src/extension/analysis/features/legacy_refactors.ts)): Intercepts legacy `refactor.perform` / `dart.refactor.perform`, running server pre-validation before hard-coded `EXTRACT_METHOD` and `EXTRACT_WIDGET` name prompts so users are not prompted when a refactor cannot run.
  - **Original Interactive Refactors** ([`interactive_refactors.ts`](../src/shared/vscode/interactive_refactors.ts)): Earlier `CodeAction`-only parameter-rewriting flow (`_dart.interactiveRefactor`, `saveUri`), prompting once with no multi-round server validation loop.
  - **Interactive Forms** ([`form.ts`](../src/shared/vscode/form.ts)): Command-level successor replacing both older mechanisms as SDK refactors migrate (Dart 3.13+).
- **`dart.interactiveForms` gating**: Defaults to `true` and is read when constructing the LSP analyzer (requiring an analyzer restart or extension reload to take effect, not an automatic silent reload). Disabling it omits the feature and client capability so supporting servers fall back to older refactor flows.

> **Why `dart.interactiveForms` remains as a toggle:** Rather than removing the setting when graduating from the earlier opt-in experiment flag (`dart.experimentalInteractiveForms`), Dart-Code inverted and kept it as an opt-out kill switch so users can fall back to older flows or isolate Interactive Forms issues.
