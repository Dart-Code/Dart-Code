# Interactive Forms

This document explains how Interactive Forms let the Dart SDK language server request structured user input through Dart-Code, how command resolution and validation work, and how the feature relates to the older refactor flows.

> **Key Implementing Files:**
> - **[`src/shared/vscode/form.ts`](../src/shared/vscode/form.ts)**: Protocol types, client capabilities, `workspace/executeCommand` interception, form prompting, validation, cancellation, and retry handling.
> - **[`extensions/dart/src/extension/analysis/analyzer.ts`](../extensions/dart/src/extension/analysis/analyzer.ts)**: Feature registration and middleware ordering relative to legacy refactor support.
> - **[`src/shared/vscode/interactive_refactors.ts`](../src/shared/vscode/interactive_refactors.ts)**: Older parameter-driven interactive refactors that rewrite code-action commands.
> - **[`extensions/dart/src/extension/analysis/features/legacy_refactors.ts`](../extensions/dart/src/extension/analysis/features/legacy_refactors.ts)**: Legacy `refactor.perform`/`dart.refactor.perform` validation and command-specific prompts.
>
> **Related Documentation:**
> - **[Analysis and Language Server Integration](analysis-and-language-server.md)**: SDK/extension ownership boundaries, LSP capabilities, and middleware layering.
>
> **Important:** Any changes to the Interactive Forms protocol flow, field or validation model, `dart.interactiveForms` gating, or relationship with legacy refactor paths must be kept in sync between this document and the implementing files above.

---

## 1. Purpose and Capability Negotiation

Interactive Forms provide a generic way for server commands—most commonly refactors—to ask for structured input and perform server-driven validation before execution. The server owns the command semantics, form schema, defaults, and authoritative validation; the extension owns VS Code prompt selection, host filesystem dialogs, and command plumbing.

- **Client capability**: When `dart.interactiveForms` is enabled, `InteractiveFormsFeature` advertises the supported input types and client-side validators under `experimental.interactiveResolve`. This tells the server which field kinds can be rendered safely.
- **Server capability**: The interception middleware activates only when the initialized server advertises `experimental.interactiveResolveProvider` for commands. Otherwise every command passes through the original `workspace/executeCommand` middleware unchanged.
- **Setting gate**: `dart.interactiveForms` defaults on and controls both capability advertisement and middleware registration. Turning it off is a compatibility escape hatch: the client does not opt into the new flow, while older refactor paths remain available for servers that still use them.

> **Why `codeAction/resolve` is not used for form prompts:** Editors may eagerly resolve code actions to render previews. Putting prompts there would surface input UI before the user explicitly selected the action. Interactive Forms therefore resolve at command-execution time, when intent is unambiguous.

---

## 2. Command Resolution and Execution Flow

- **Execution interception**: Interactive Forms wraps `workspace/executeCommand` rather than rewriting each Code Action. A selected command is first sent to the server's dedicated `command/resolve` request with its command name and arguments.
- **Prompt/validate loop**: The server either returns `formFields` describing required input, or omits them to signal resolution is complete. After the client collects answers, it sends another `command/resolve` request containing `formAnswers`; the server may return a revised form with per-field errors, preserving valid previous answers while re-prompting only fields marked as invalid. The loop is bounded so a misbehaving server cannot prompt forever.
- **Final execution**: Once no form remains, the client sends `workspace/executeCommand` with the validated `formAnswers`. Commands that collected no answers continue through the ordinary execute-command middleware; commands with answers use a separate `interactiveExecuteCommand` hook so existing middleware signatures remain backward compatible.
- **Dynamic enum values**: `lazyEnum` fields query the server through `interactive/listEnum` while the picker is active. The extension treats the source and static config as opaque data and sends the user's query to the server; matching semantics stay server-defined so large or expensive option sets do not have to be shipped in the form schema.
- **Cancellation and conflicts**: Cancelling any prompt aborts the whole command without sending final execution. VS Code's single active input UI means a newer interactive flow can interrupt an earlier prompt; the earlier flow treats that as cancellation rather than continuing with stale answers.

---

## 3. Field and Validation Model

- **Rendered field concepts**: The client advertises support for text, numbers, booleans, fixed enums, lazy enums, and file URIs. File fields describe whether files and/or directories are allowed, whether new or existing resources are acceptable, and extension filters; the extension maps those constraints onto open/save dialogs.
- **File-selection UX**: If a field permits both new and existing resources, the client first asks whether to select or create. This avoids sending users through a native save dialog that misleadingly warns about overwriting a file when the server only needs the URI.
- **Client-side checks**: Required values, numeric parsing, string regex validators, list-item validation, and file-picker constraints provide immediate feedback. Unknown validators are ignored and malformed regexes are skipped rather than crashing the flow.
- **Server-side authority**: Client checks are UX conveniences, not protocol guarantees. The server must revalidate submitted answers during `command/resolve`; only its successful omission of `formFields` completes validation. Answers are keyed by field ID rather than array position so reordered or revised forms still map values to the correct question.
- **List caveat**: The schema and local prompt support include lists of primitive strings and numbers, but the current advertised `inputTypes` do not include `list`. Servers should not assume clients can render list fields unless capability advertisement changes.

---

## 4. Relationship to Older Refactor Flows

- **Legacy Refactors**: `LegacyRefactors` remains an outer `workspace/executeCommand` compatibility layer for the old `refactor.perform`/`dart.refactor.perform` protocol. It validates first, supplies command-specific prompts such as method/widget names, and translates legacy refactor failures into editor errors before delegating onward. Commands it does not own fall through to the newer generic interception.
- **Interactive Refactors**: `InteractiveRefactors` is the older generic mechanism: it inspects refactor Code Actions and rewrites qualifying server commands into a local `_dart.interactiveRefactor` command. That command prompts for metadata encoded in the action's `data.parameters` (currently save-URI input) and then invokes the original command. It remains for SDKs and actions that still use that parameter contract.
- **Interactive Forms**: The newer flow removes command-specific prompt knowledge from the client. The server supplies the complete form schema and validates iterative answers through `command/resolve`, so new input kinds and validation changes do not require another hard-coded refactor branch.
- **Layering is deliberate**: These mechanisms coexist rather than replacing each other wholesale. The active SDK chooses which protocol its commands use, `dart.interactiveForms` controls only the new form capability/middleware, and preserving the older paths avoids breaking refactor compatibility during SDK transitions.
