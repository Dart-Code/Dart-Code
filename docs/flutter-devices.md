# Flutter Device Management and Daemon Lifecycle

This document explains how Dart-Code manages the Flutter daemon process, target device auto-selection and persistence, emulator discovery and platform enablement, and remote daemon forwarding and recovery.

> **Key Implementing Files:**
> - **[`extensions/dart/src/extension/flutter/flutter_daemon.ts`](../extensions/dart/src/extension/flutter/flutter_daemon.ts)**: Daemon startup modes, initialization handshake, dual-tier timeouts, remote ping watchdog, and recovery.
> - **[`src/shared/vscode/device_manager.ts`](../src/shared/vscode/device_manager.ts)**: Device tracking, auto-selection and persistence, status bar, device/emulator pickers, custom emulators, and platform enablement.
> - **[`extensions/dart/src/extension/flutter/daemon_message_handler.ts`](../extensions/dart/src/extension/flutter/daemon_message_handler.ts)**: Daemon output-channel routing and user message notifications.
> - **[`extensions/dart/src/extension/providers/debug_config_provider.ts`](../extensions/dart/src/extension/providers/debug_config_provider.ts)**: Launch-time device/emulator resolution, platform validation, and forwarded daemon port propagation.
>
> **Related Documentation:**
> - **[Extension Architecture, Lifecycle, and Background Services](architecture-and-lifecycle.md)**: Activation ordering, `_dart.reloadExtension` setting triggers, and cross-service teardown.
> - **[SDK Discovery and Workspace Classification](sdk-and-workspace-discovery.md)**: Flutter workspace classification, Bazel `flutter.json` overrides, and project discovery.
>
> **Important:** Any changes to device auto-selection rules, emulator visibility or launching, platform enablement, or Flutter daemon startup, forwarding, timeout, or recovery behavior must be kept in sync between this document and the implementing files above.

---

## 1. Component Boundaries and Local vs. Remote Distinction

Flutter device management starts during activation only when the workspace contains Flutter projects and a Flutter SDK is available:

- **Daemon vs. device manager**: `FlutterDaemon` owns the long-lived daemon process (or forwarded remote socket), capabilities, timeouts, and exit recovery; `FlutterDeviceManager` owns connected device and emulator state, auto-selection, workspace persistence, status bar reporting, pickers, and platform enablement (also surfaced via DTD `Editor` services).
- **Daemon log routing**: [`daemon_message_handler.ts`](../extensions/dart/src/extension/flutter/daemon_message_handler.ts) writes daemon logs to the `flutter daemon` log channel (`LogOutputChannel`) and displays daemon messages directly—auto-revealing the channel only for curated actionable error patterns because the daemon routinely logs transient `adb` and tooling errors during normal operation. Errors, warnings, the spawn command, unhandled `stdout`, and `daemon.log` / `daemon.logMessage` use the matching log level. Raw JSON-RPC traffic (`==>` / `<==`) is written at `trace`, and lines that contain `toolEnv` are omitted. It subscribes to `logger.onLog` *before* spawning the process so synchronous launch errors, raw `stderr`, process errors, and unclean exits (non-zero codes or signals) still surface in the `flutter daemon` channel if startup fails before the JSON protocol connects.
- **Local vs. remote sessions**: [`src/shared/vscode/utils.ts`](../src/shared/vscode/utils.ts) treats a session as local only outside cloud IDEs and remote extension hosts. That single distinction coordinates hiding local GUI emulators by default, exposing and preferring `web-server`, allowing remote web URL exposure, and querying the remote local-device exposer in Bazel workspaces.

---

## 2. Device Auto-Selection, Persistence, and Platform Filtering

- **Workspace supported-platform filtering**: Workspace supported platforms are cached briefly as the union across discovered projects (or queried directly with an empty path in Bazel forced-Flutter workspaces, skipping `pubspec.yaml` scanning) so startup device bursts do not hammer the daemon. Devices without a reported platform type (such as older daemons or standalone custom emulators) are always treated as supported.
- **Auto-selection priority and persistence**:
  - **Ephemeral vs. non-ephemeral devices**: Non-ephemeral targets (host desktop, `chrome`, `web-server`) do not displace an already-selected device by default, whereas ephemeral targets (phones, emulators) are eligible when `dart.flutterSelectDeviceWhenConnected` is enabled. If nothing is selected, any supported device is chosen.
  - **Remembered device**: Explicitly selecting a device (or launching/creating an emulator from the device picker or emulator launcher) persists its ID per workspace when `dart.flutterRememberSelectedDevice` is enabled. A remembered device can displace non-ephemeral devices when it connects, and newly connected devices will not displace it while active.
  - **Remote `web-server` and Chrome overrides**: In remote workspaces, `web-server` can displace another non-ephemeral device when auto-selection is enabled; separately, `chrome` can replace `web-server` unless `web-server` was explicitly remembered. Auto-selection re-checks eligibility after querying workspace platforms so slow queries do not overwrite an intervening user selection.

> **Why Chrome and remote `web-server` have special auto-selection overrides:** In remote workspaces, host desktop targets (such as Linux) often report as non-ephemeral devices on a headless machine the user cannot view, so preferring `web-server` avoids defaulting to an unusable target. Conversely, when both `web-server` and `chrome` are available, `web-server` can report first; promoting `chrome` over a non-remembered `web-server` avoids stranding users on the headless server unless they explicitly chose it.

- **Disconnection fallback and launch matching**: When the active device disconnects, Dart-Code selects the first remaining supported device (or clears selection), re-checking that the removed device is still active after querying workspace platforms so slow queries do not overwrite a concurrent selection, reconnection, or clear. Launch configurations specifying `deviceId` or `emulatorId` resolve targets case-insensitively across ID and name (preferring exact ID), waiting briefly for late `deviceId` arrival or launching offline `emulatorId` targets.

---

## 3. Device Picker, Emulators, and Platform Enablement

- **Live device picker and emulator launcher**: `flutter.selectDevice` uses a live picker that updates in place as devices connect or disconnect and loads emulators asynchronously so connected devices stay selectable right away, grouping supported devices, offline emulators, and unsupported-platform enablement items. `flutter.launchEmulator` lists emulators only, cancels automatically if a physical device connects while the user is choosing, and clears any currently selected device once an emulator is chosen to launch or create.
- **Emulator visibility, filtering, and custom emulators**: `dart.flutterShowEmulators` defaults to `"local"` so hidden remote GUI emulators stay out of the UI unless enabled (`"always"` / `"never"`). Enumeration filters out noisy Android CLI log lines leaking into Flutter's emulator output ([#5052](https://github.com/Dart-Code/Dart-Code/issues/5052)), caches Android emulator display names, adds Android cold-boot and creation actions when supported, and lets `dart.flutterCustomEmulators` override daemon emulators by ID or register standalone custom entries.

> **Why friendly emulator names apply only to Android:** Running Android emulators often report generic hardware strings as their device name, so substituting the AVD display name from `emulator.getEmulators` is clearer. By contrast, iOS simulators report specific model names on the connected device while the emulator entry is only a generic `"iOS Simulator"`, so iOS devices intentionally keep their device name.

- **Enabling unsupported platforms**: Choosing to enable a platform checks global Flutter configuration (enabling the platform if explicitly disabled), scaffolds minimal platform support in the project, and prompts to reload if global config changed so the daemon restarts with the new platform enabled—otherwise refreshing caches and selecting an already-connected device when triggered from the picker.

---

## 4. Flutter Daemon Lifecycle, Remote Forwarding, and Recovery

- **Startup precedence**: `FlutterDaemon` connects in strict order: (1) the companion local-device-exposer extension in remote Bazel forced-Flutter workspaces, (2) a manually forwarded `dart.daemonPort` in forced-Flutter workspaces, or (3) a local `flutter daemon` process (forwarding the daemon port to `flutter run` and `flutter attach` in remote modes).
- **Initialization and PID tracking**: On connection, `FlutterDaemon` records the daemon's real PID for locally spawned daemons (so teardown terminates the underlying daemon rather than only a wrapper script), but skips PID tracking for forwarded remote `nc` daemons so teardown only stops the local `nc` process and never signals an unrelated local PID.
- **Startup settle delay and dual-tier timeouts**: After enabling device discovery, startup waits briefly before releasing queued emulator and platform queries, and wraps key startup queries in a short caller fallback timeout paired with a longer hang-detection timeout (logging telemetry once per session and prompting macOS users with [#5793](https://github.com/Dart-Code/Dart-Code/issues/5793) if a live daemon stalls).

> **Why device enablement and startup queries use dual-tier timeouts and a settle delay:** Daemon startup hangs—especially on macOS ([#5793](https://github.com/Dart-Code/Dart-Code/issues/5793))—previously stalled `device.enable` or initial emulator queries indefinitely. Spacing out post-enablement requests reduces contention, while the shorter caller fallback unblocks UI initialization without losing hang telemetry or recovery prompts.

- **Remote ping watchdog and exit recovery**: Remote forwarded daemons run a periodic ping watchdog because `nc` can exit cleanly with status `0` when a forwarded tunnel drops silently. Unclean exits wait for stdio `close` so buffered `stdout`/`stderr` and exit status are flushed into the output channel and ring log before the reload prompt snapshots the log. Unclean exits and write failures show a rate-limited reload prompt (pointing to `dart.flutterAdditionalArgs` when set), while mid-startup exits settle queued initialization callers quietly and post-exit actions still surface recovery prompts.
- **Shutdown and reloads**: Shutdown races `daemon.shutdown` against process exit so VS Code exit never stalls ([#6015](https://github.com/Dart-Code/Dart-Code/issues/6015)) before terminating tracked PIDs. See [`architecture-and-lifecycle.md`](architecture-and-lifecycle.md) for settings that trigger automatic silent reloads.
