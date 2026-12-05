# Dart Tooling Daemon, DevTools, and Embedded Views

This document explains how Dart-Code owns the Dart Tooling Daemon (DTD), runs and reuses the DevTools server, and hosts DTD/DevTools-powered editor and sidebar views.

> **Key Implementing Files:**
> - **[`extensions/dart/src/extension/dart/tooling_daemon.ts`](../extensions/dart/src/extension/dart/tooling_daemon.ts)**: VS Code-side DTD lifecycle, workspace/active-editor reporting, VM service registration, and `Editor` services.
> - **[`src/shared/services/tooling_daemon.ts`](../src/shared/services/tooling_daemon.ts)**: DTD process startup, websocket protocol, request/stream plumbing, and shutdown handling.
> - **[`extensions/dart/src/extension/sdk/dev_tools/manager.ts`](../extensions/dart/src/extension/sdk/dev_tools/manager.ts)**: DevTools server startup/reuse, debug-session registration, launch routing, and embedded-panel lifecycle.
> - **[`extensions/dart/src/extension/views/devtools/`](../extensions/dart/src/extension/views/devtools/)**: Sidebar, Property Editor, and shared iframe/message plumbing for DevTools-backed views.
> - **[`extensions/dart/src/extension/flutter/widget_preview/`](../extensions/dart/src/extension/flutter/widget_preview/)**: Widget Preview view ownership and server startup coordination.
>
> **Related Documentation:**
> - **[Extension Architecture, Lifecycle, and Background Services](architecture-and-lifecycle.md)**: Activation ordering, disposable ownership, and reload/shutdown behavior.
> - **[Debugging and Launch Configuration Resolution](debugging.md)**: Debug-session ownership, launch arguments, and VM service propagation.
> - **[Flutter Device Management and Daemon Lifecycle](flutter-devices.md)**: Device state exposed through DTD `Editor` services.
>
> **Important:** Any changes to DTD startup or registration contracts, DevTools launch/location behavior, embedded-view enablement, or the Widget Preview lifecycle must be kept in sync between this document and the implementing files above.

---

## 1. Component Boundaries and Startup Enablement

- **DTD and DevTools are separate processes**: `DartToolingDaemon` owns a `dart tooling-daemon --machine` process and its websocket control channel, while `DevToolsManager` owns an on-demand DevTools server. Views consume those services; they do not own their lifetimes.
- **DTD starts only for supported, non-disabled workspaces**: Activation requires Dart SDK DTD support and is skipped when workspace discovery marks DTD as unavailable (for example some specialized SDK workspaces). Its working directory is the first Dart project or workspace folder because DTD treats its startup directory as a project root ([#64641](https://github.com/dart-lang/sdk/issues/64641)).
- **Connection negotiation is output-driven**: The daemon emits a machine-readable URI and trusted-client secret; Dart-Code then opens a websocket and exposes the URI to other components only after startup succeeds.
- **DTD is a shared service bus**: The same URI is supplied to the LSP server when LSP-over-DTD is supported, to DevTools through its startup arguments, to MCP tooling and the extension API for other extensions, and to Widget Preview. This keeps editor-aware tooling on one DTD instance instead of giving every feature a private daemon.

---

## 2. Workspace, Editor, and Debug-State Services

- **Workspace roots are pushed, not pulled**: Dart-Code sends the current Dart workspace roots to DTD—authenticated with the startup secret—and resends them when workspace folders change. DTD therefore sees the IDE's project boundary even though it was spawned with only one working directory.
- **Active location is deliberately filtered and debounced**: On SDKs that support LSP-over-DTD, editor/selection/document changes update a lightweight `Editor` event and `getActiveLocation` service. Only file-backed editors that occupy real editor tabs are reported; output panes, custom URIs, unsaved documents, and pseudo-editors are excluded, and changes are debounced so typing and focus churn do not flood DTD clients.
- **The `Editor` service is the IDE contract**: Dart-Code registers methods that let DTD clients query devices and debug sessions, select devices or enable platforms, navigate to code, trigger hot reload/restart, and open DevTools pages. Device and debug-session lifecycle events are also posted so clients do not need to poll.
- **VM service registration follows availability, not session start alone**: When DTD advertises `ConnectedApp.registerVmService`, Dart-Code registers each debug session only after its VM service URI exists, supplies a remotely exposed URI when needed, includes the trusted-client secret, and unregisters when the session ends. Sessions already running when the service appears are registered too.

> **Why VM service registration waits for both the service method and the URI:** DTD registration is a discovery contract, not merely a debug-session mirror. Registering early would publish unusable endpoints; registering only new sessions would miss sessions started before DTD finished advertising the method.

---

## 3. DevTools Server Lifecycle and Debug Integration

- **Startup is normally lazy**: The DevTools process starts the first time a command, DevTools-backed view, or launch configuration needs it, unless workspace tooling configuration explicitly requests eager startup. `DevToolsManager.devtoolsUrl` is created before spawning so concurrent callers share one startup rather than racing multiple servers.
- **Flutter sharing forces eager startup**: In a Flutter workspace with `dart.shareDevToolsWithFlutter`, activation marks the DevTools server as eagerly required so the server address can be passed to `flutter run` as `--devtools-server-address`. This preserves one DevTools server between the IDE and the running app; disabling the setting leaves startup lazy unless another workspace configuration requests eager startup.
- **Ports and views survive manager restarts**: Dart-Code prefers `dart.devToolsPort`, then the port most recently bound in this VS Code session, so open browser windows remain valid across silent extension restarts. A failed remembered bind is cleared so automatic assignment is used unless a configured port still applies.
- **VM services are registered with DevTools independently of DTD**: Once the server starts, existing VM service URIs are registered and later sessions are registered when their URIs become available. A new session can also retarget a live embedded view that lost its previous session instead of opening another panel.

---

## 4. Launch Locations and Panel Lifecycle

- **Location is page-aware**: `dart.devToolsLocation` chooses `beside`, `active`, `external`, or a supported `sidebar` placement per page, falling back to the configured default and then `beside`. Asking for an embedded launch without a page prompts for a page or an explicit external launch.
- **External launch prefers the running app's Chrome integration**: For a local debug session with Chrome configured, Dart-Code asks the app's VM service to launch/reuse a DevTools window; failure or unavailable support falls back to opening the exposed server URL in the system browser. Remote URLs are exposed through VS Code so links target the user's machine rather than the extension host.
- **Embedded panels are iframe hosts with managed auth and theme**: `beside` and `active` launches use a shared `DevToolsEmbeddedView`, add embedding/theme parameters, authenticate DTD and VM service URLs before setting the iframe URL, and preserve the frame URL for webview restoration.
- **Sidebar DevTools pages are pre-registered but lazily populated**: Pages configured for `sidebar` receive a `SidebarDevTools` view during manager construction. Static tools load when first shown, while session-bound tools can store a URL without loading it and show a disconnected placeholder until the sidebar is visible or a session arrives.
- **Automatic launches are tracked for cleanup**: The `dart.openDevTools` setting and launch-configuration `openDevTools` launches record that they were triggered automatically. That marker participates in end-of-session cleanup, while manual opens are treated as user-owned panels.
- **Session end is page- and setting-aware**: Session-bound sidebar views unload; embedded editor views close only when `dart.closeDevTools` allows it and either they were opened automatically or the setting is `always`. This avoids deleting a manually opened inspector while still cleaning up auto-opened panels.

---

## 5. Feature-Specific Embedded Views

- **Flutter Sidebar**: Current SDKs use the DTD-backed `editorSidebar` DevTools route and communicate through DTD `Editor` services. Older supported SDKs use the legacy post-message sidebar route with a Dart-tooling API bridge, so the same VS Code view ID can serve both generations.
- **Property Editor**: This is a DevTools `propertyEditor` route registered only when DTD is available and the SDK advertises support (or `dart.experimentalPropertyEditor` is enabled). Its context key controls the view's visibility rather than creating a permanently unavailable view.
- **Widget Preview**: This is not a DevTools server page; it starts `flutter widget-preview start --machine --web-server`, passing the DTD URI when available and the DevTools server address when the manager has already started or is starting one. It is enabled only for supported Flutter SDKs and eligible workspaces, with `dart.flutterWidgetPreview` selecting eager, lazy, or disabled behavior and `dart.flutterWidgetPreviewLocation` selecting editor or sidebar placement.

> **Why Widget Preview owns a separate server but still waits for shared URIs:** Previewing widgets is Flutter tooling state, not just another DevTools route. Waiting for DTD and DevTools URIs before spawning avoids passing stale or partial connection details to a long-lived server.

---

## 6. Failure Handling and Shutdown

- **Failures distinguish process loss from socket loss**: Pending DTD requests are rejected when either endpoint fails. Process termination prompts a rate-limited extension reload immediately; a websocket-only close delays its prompt briefly so an imminent process-exit diagnostic wins. Callers also check the live socket because the original connection promise can remain resolved after the socket closes.
- **DevTools server failure is surfaced, not silently retried**: A non-zero process exit clears `devtoolsUrl`, resets the status item, rejects the startup waiter, and clears the remembered port. DevTools view providers that cannot obtain a URL render an explicit unavailable state.
- **Shutdown tolerates in-flight work**: Disposal marks DTD, DevTools, and Widget Preview as shutting down, resolves or rejects outstanding URI/request waiters, closes sockets and processes, and suppresses expected errors from requests that were already in flight when VS Code unloaded them.
