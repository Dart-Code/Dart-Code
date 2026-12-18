# DevTools, DTD Integration, and Embedded Views

This document explains how Dart-Code manages the Dart Tooling Daemon (DTD), shares it across consumers, orchestrates DevTools launching and reuse, and hosts embedded Flutter and DevTools views.

> **Key Implementing Files:**
> - **[`extensions/dart/src/extension/dart/tooling_daemon.ts`](../extensions/dart/src/extension/dart/tooling_daemon.ts)**: DTD startup, workspace roots, active location, VM Service forwarding, and `Editor` services.
> - **[`src/shared/services/tooling_daemon.ts`](../src/shared/services/tooling_daemon.ts)**: DTD process spawning, WebSocket JSON-RPC client, and stream/service plumbing.
> - **[`extensions/dart/src/extension/sdk/dev_tools/manager.ts`](../extensions/dart/src/extension/sdk/dev_tools/manager.ts)** and **[`extensions/dart/src/extension/sdk/dev_tools/embedded_view.ts`](../extensions/dart/src/extension/sdk/dev_tools/embedded_view.ts)**: DevTools server lifecycle, port/panel reuse, routing, and editor-tab webviews.
> - **[`extensions/dart/src/extension/views/devtools/`](../extensions/dart/src/extension/views/devtools/)** and **[`extensions/dart/src/extension/views/shared.ts`](../extensions/dart/src/extension/views/shared.ts)**: Flutter Sidebar, Property Editor, sidebar DevTools, and cloud auth preloading.
> - **[`extensions/dart/src/extension/flutter/widget_preview/`](../extensions/dart/src/extension/flutter/widget_preview/)** and **[`extensions/dart/src/extension/flutter/widget_preview_server.ts`](../extensions/dart/src/extension/flutter/widget_preview_server.ts)**: Widget Preview enablement, server lifecycle, and webviews.
>
> **Related Documentation:**
> - **[Extension Architecture, Lifecycle, and Background Services](architecture-and-lifecycle.md)**: Activation order, `_dart.reloadExtension`, recovery, and `PublicDartExtensionApi`.
> - **[Debugging and Launch Configuration Resolution](debugging.md)**: Debug sessions and custom DAP events.
> - **[Flutter Device Management and Daemon Lifecycle](flutter-devices.md)**: Devices and platform enablement via DTD.
> - **[Analysis and Language Server Integration](analysis-and-language-server.md)**: LSP `connectToDtd` and DTD handlers.
> - **[SDK Discovery and Workspace Classification](sdk-and-workspace-discovery.md)**: Bazel/Fuchsia DTD and DevTools overrides.
>
> **Important:** Any changes to DTD lifecycle or `Editor` services, DevTools startup, routing, or closing rules, or embedded view enablement and hosting must be kept in sync between this document and the implementing files above.

---

## 1. Dart Tooling Daemon (DTD) Lifecycle and Services

- **Startup and process ownership**: DTD and DevTools are separate processes whose lifetimes views consume rather than own (see [`architecture-and-lifecycle.md`](architecture-and-lifecycle.md) for activation order, crash recovery, and teardown). When supported by the SDK and enabled for the workspace (Bazel/Fuchsia opt out; see [`sdk-and-workspace-discovery.md`](sdk-and-workspace-discovery.md)), Dart-Code spawns `dart tooling-daemon --machine` in the first Dart project or workspace folder (DTD treats CWD as project root, [dart-lang/sdk#64641](https://github.com/dart-lang/sdk/issues/64641)). Dart-Code reads the WebSocket URI and trusted-client secret emitted on stdout and connects over WebSocket with keepalive pings ([#5794](https://github.com/Dart-Code/Dart-Code/issues/5794)).
- **Workspace roots**: Authenticating with that trusted-client secret, Dart-Code pushes Dart workspace roots (`FileSystem.setIDEWorkspaceRoots`) at startup and on folder changes so DTD knows the full IDE project boundary despite its single CWD.
- **`Editor` services and events**: Dart-Code registers `Editor` service methods for active location, `file:` code navigation, debug sessions, hot reload/restart, opening DevTools pages (supporting forced external), and—with a Flutter device manager—device queries, selection, and platform enablement (see [`flutter-devices.md`](flutter-devices.md)). Separate `Editor` stream events emit only active-location, device, and debug-session updates.
- **Active editor location filtering**: Enabled with LSP-over-DTD support, debounced, and triggered on editor, selection, or active-document edits. Non-tab editors (Output panes, test diffs) are ignored to preserve prior state; real tabs with non-`file:` URIs clear the active document so consumers avoid stale paths or custom URIs; and Windows drive letters uppercase-normalize.

> **Why active location updates still publish when focus is in a non-editor pane:** When an embedded Widget Inspector jumps to code while keeping focus, no competing real text editor is active. Blocking updates only when another real text editor is active keeps consumers like the Property Editor synced with inspector navigation.

- **VM Service forwarding (`ConnectedApp`)**: Dart-Code watches DTD's `Service` stream and attaches forwarding once `ConnectedApp.registerVmService` appears so older SDKs do not fail, backfilling active sessions. Sessions register on VM Service URI arrival (with the secret and any remote-forwarded URI) and unregister on stop so detached sessions leave no stale entries. On supported SDKs, Dart-Code also queries `ConnectedApp.getVmServices` across active local DTD instances (authenticated with the trusted-client secret) to populate attach prompts with externally launched sessions ([#6279](https://github.com/Dart-Code/Dart-Code/issues/6279)).
- **Sharing DTD across consumers**: The single DTD URI feeds LSP (with optional experimental handlers; see [`analysis-and-language-server.md`](analysis-and-language-server.md)), DevTools (raw and remote-exposed URIs when rewritten), Widget Preview, extensions via [`PublicDartExtensionApi`](../src/shared/vscode/extension_api.ts), AI agents via `get_dart_tooling_daemon_dtd_uri` ([`src/shared/vscode/mcp.ts`](../src/shared/vscode/mcp.ts)) and [`DartMcpServerDefinitionProvider`](../extensions/dart/src/extension/providers/mcp_server_definition_provider.ts) (`dart.mcpServer`), and users via `dart.copyDtdUri`.

> **Why DTD uses a Language Model Tool alongside MCP registration:** VS Code spawns `dart mcp-server` lazily from the declarative provider rather than Dart-Code launching it directly, so `get_dart_tooling_daemon_dtd_uri` lets AI clients query the active DTD URI dynamically.

---

## 2. DevTools Server Lifecycle and Launch Behavior

### Server Startup, Continuity, and Discovery

- **Eager vs. lazy startup (`dart.shareDevToolsWithFlutter`)**: In Flutter workspaces with `dart.shareDevToolsWithFlutter` enabled (default) or Bazel Flutter overrides, [`DevToolsManager`](../extensions/dart/src/extension/sdk/dev_tools/manager.ts) starts `dart devtools --machine --allow-embedding` eagerly and silently so launches pass the server address to `flutter run` and enable widget-error inspect links. Elsewhere startup is lazy and coalesced; `dart.customDevTools` always shows progress.
- **Port and panel reuse across reloads**: Dart-Code retains the bound port (seeded from `dart.devToolsPort`, preserving reuse when `0`, omitting `--port` for `dart.customDevTools`) and preserves open embedded panels across `_dart.reloadExtension`. Non-zero exits clear the remembered port so conflicts do not poison retries (see [`architecture-and-lifecycle.md`](architecture-and-lifecycle.md) for exit handling).

> **Why DevTools remembers its port and embedded panels across reloads:** Internal reloads recreate `DevToolsManager` and restart the server. Re-binding the same port keeps open browser tabs valid, while retained panels reload against the new server and DTD instance.

- **Session tracking and extension discovery**: Once started, DevTools registers active and future sessions, reconnects disconnected embedded views on new sessions, and defers a check for package-recommended VS Code extensions, prompting for at most one unignored extension that is not installed.

### Location Routing, Launching, and Session Closing

- **`dart.devToolsLocation` routing**: Maps page IDs and `"default"` (normalizing legacy strings) to `"beside"`, `"active"`, `"sidebar"` (falling back to `"beside"` when unsupported), or `"external"`, defaulting to `"beside"` overall and `"sidebar"` for `"inspector"`. `"beside"` opens in the first column without a visible text editor before falling back to splitting beside.
- **Page picker and session rules**: Embedded launches without a page offer external launch or available pages filtered by Flutter workspace, SDK version, and active session. Static tools (e.g., Deep Links) require no session; extension pages (`*_ext`) without explicit flags prefer rather than require one ([#5208](https://github.com/Dart-Code/Dart-Code/issues/5208)).
- **External launch and remote URIs**: Local external launches with a session and `dart.devToolsBrowser` set to `"chrome"` (default) prefer the VM Service `launchDevTools` service (supporting window reuse), falling back to the default browser on failure; remote workspaces ignore `dart.devToolsBrowser` and forward URLs. External launches apply `dart.devToolsTheme` (default `"dark"`), while remote sessions with a machine-reachable client VM Service URI use it directly rather than forwarding the extension-host URI.
- **Auto-open and deep links (`dart.openDevTools`)**: Launch-config `openDevTools` takes precedence; otherwise, for non-test Dart, Flutter, and Web sessions, `dart.openDevTools` defaults Flutter to Widget Inspector and others externally (or shows a rate-limited prompt in supported local Flutter sessions when `"never"`). Rate-limited widget-error inspect prompts (`dart.showInspectorNotificationsForWidgetErrors`) open the widget, while inspector navigation skips source jumps when `"active"` (full-width).
- **Closing and unloading (`dart.closeDevTools`)**: On session end, editor-tab panels close if `dart.closeDevTools` is `"always"` or `"ifOpened"` (when auto-opened); remaining panels reconnect on the next session. Sidebar views stay alive, swapping non-static pages to "Not Connected" while static tools stay loaded.

---

## 3. Shared Embedded Webview Architecture

- **Iframe hosting and theme sync**: Embedded DevTools and Widget Preview views host the SDK web app in a persistent webview (`retainContextWhenHidden: true`), passing VS Code's light/dark theme and CSS colors (stripping `#` per [flutter/flutter#155992](https://github.com/flutter/flutter/issues/155992)) and pushing live theme updates.
- **Cache busting and editor interactions**: DevTools URLs include an SDK-version cache-bust parameter so SDK switches never serve stale assets. DevTools webviews bridge external links; editor tabs also forward keypresses to VS Code (excluding Select All per [flutter/devtools#5107](https://github.com/flutter/devtools/issues/5107)), restore iframe focus on window switch, and handle clipboard writes.
- **Per-session state isolation**: Webviews store iframe URLs under a randomized per-session key generated on module load so VS Code never restores stale URLs or ports across sessions ([vscode#240207](https://github.com/microsoft/vscode/issues/240207)).
- **Webview message validation**: Webviews distinguish messages from the extension host using a random per-webview token, and only accept iframe messages whose source and origin match the active embedded frame.

> **Why extension-host messages use a token instead of an origin check:** A webview's `message` listener receives events from both the extension host and embedded iframes. The extension host's webview origin varies across Desktop, Web, and cloud IDEs, so attaching a per-webview token reliably identifies host commands across environments without hardcoding host origins, while source and origin checks restrict iframe messages to the active DevTools or Widget Preview frame.

- **Cloud IDE authentication iframes**: In cloud IDEs requiring cookie-based port auth (currently Firebase Studio), [`extensions/dart/src/extension/views/shared.ts`](../extensions/dart/src/extension/views/shared.ts) maps WebSocket auth targets (DTD and VM Service URIs) to HTTP(S) origins and preloads them in temporary hidden iframes before setting the main iframe URL.

> **Why cloud IDEs preload hidden HTTP(S) iframes for WebSocket URLs:** Browser WebSocket upgrades to forwarded cloud ports fail unless auth cookies exist for those origins. Preloading each target's HTTP(S) origin completes the proxy auth handshake before DevTools or Widget Preview connects.

---

## 4. Embedded Views: Sidebar, Property Editor, Sidebar DevTools, and Widget Preview

All Flutter and DevTools sidebar views in [`extensions/dart/package.json`](../extensions/dart/package.json) require a loaded Flutter project:

- **Flutter Sidebar**: Uses the DTD-backed sidebar when DTD is active and supported by the SDK, falling back to the legacy `postMessage` sidebar on older SDKs or DTD-disabled workspaces; resolving starts DevTools lazily if needed.
- **Flutter Property Editor**: Enabled only when DTD is active and supported by the SDK (or experimentally), using DTD active-location events and LSP over DTD to inspect and edit widgets at the cursor.
- **Sidebar DevTools views**: `DevToolsManager` pre-registers providers and visibility contexts at startup for `"sidebar"` pages in `dart.devToolsLocation` (Inspector and Deep Links in dedicated containers; others in a collapsed shared container) to prevent infinite spinners; toggling `"sidebar"` requires restart. Non-static views buffer session URLs until revealed or force-shown so hidden iframes stay unloaded, while static tools load on first reveal.
- **Flutter Widget Preview**:
  - **Enablement and scoping**: Enabled when `dart.flutterWidgetPreview` is not `"disabled"`, a Flutter SDK and workspace folders exist, a Flutter project is loaded, and the SDK supports Widget Preview (by default or experimentally). Runs `flutter widget-preview start --machine --web-server` in the first Flutter project's Pub Workspace or package root ([flutter/flutter#173550](https://github.com/flutter/flutter/issues/173550)) and tracks its child PID.
  - **Startup and placement**: Launches per `dart.flutterWidgetPreview` (`"startLazily"` default on command/reveal, or `"startEagerly"`) and opens per `dart.flutterWidgetPreviewLocation` (`"sidebar"` pre-registered at activation by default, or `"beside"`); both require restart. In `"beside"` mode, the webview tab is deferred until startup succeeds (matching DevTools) so failures do not leave a blank tab, and re-running `flutter.showWidgetPreview` after closing the tab reopens it without restarting the server. In `"sidebar"` mode, startup failures show an unavailable message with a Retry action; eager startup failures wait for explicit Retry or `flutter.showWidgetPreview` rather than auto-retrying on reveal.

> **Why Widget Preview owns a separate server but still waits for DTD and DevTools URIs:** Widget Preview manages Flutter tooling state rather than another DevTools route, yet waits for DTD and any active eager DevTools startup promise to settle (without forcing lazy startup) before launching so a healthy session receives full connection details. If either promise rejects, Widget Preview logs the error and still starts without that flag (matching `flutter run`), and retries re-read the current eager DevTools promise rather than reusing a stale rejected one.
