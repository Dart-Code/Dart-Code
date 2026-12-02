# Flutter Device Management and Daemon Lifecycle

This document explains how Dart-Code manages the Flutter daemon process, target device auto-selection and persistence, emulator discovery and launching, project platform enablement, and remote daemon forwarding and recovery.

> **Key Implementing Files:**
> - **[`extensions/dart/src/extension/flutter/flutter_daemon.ts`](../extensions/dart/src/extension/flutter/flutter_daemon.ts)**: `FlutterDaemon` process/socket wrapper, startup modes, initialization handshake, timeouts, ping watchdog, and exit recovery.
> - **[`src/shared/vscode/device_manager.ts`](../src/shared/vscode/device_manager.ts)**: `FlutterDeviceManager` device tracking, auto-selection and persistence, status bar, device/emulator pickers, custom emulators, and platform enablement.
> - **[`extensions/dart/src/extension/flutter/daemon_message_handler.ts`](../extensions/dart/src/extension/flutter/daemon_message_handler.ts)**: Daemon log routing (`flutter daemon` output channel) and `daemon.showMessage` notifications.
> - **[`extensions/dart/src/extension/extension.ts`](../extensions/dart/src/extension/extension.ts)**: Daemon/device manager activation wiring, remote local device exposer lookup, user commands, and shutdown hooks.
> - **[`extensions/dart/src/extension/providers/debug_config_provider.ts`](../extensions/dart/src/extension/providers/debug_config_provider.ts)**: Launch-time device/emulator resolution, platform validation, dynamic per-device launch configs, and forwarded daemon port propagation.
>
> **Related Documentation:**
> - **[Extension Architecture, Lifecycle, and Background Services](architecture-and-lifecycle.md)**: Activation ordering, `_dart.reloadExtension` lifecycle, and cross-service teardown.
> - **[SDK Discovery and Workspace Classification](sdk-and-workspace-discovery.md)**: Flutter workspace classification, Bazel `flutter.json` overrides, and project discovery.
>
> **Important:** Any changes to device auto-selection rules, emulator visibility or launching, platform enablement, or Flutter daemon startup, forwarding, timeout, or recovery behavior must be kept in sync between this document and the implementing files above.

---

## 1. Component Boundaries and Integration Surfaces

Flutter device management starts during extension activation only when the workspace contains Flutter projects and a Flutter SDK is available:

- **`FlutterDaemon`**: Extends [`StdIOService`](../src/shared/services/stdio_service.ts) to manage the long-lived `flutter daemon` JSON-stdio process (or a forwarded remote daemon socket), protocol framing, [`DaemonCapabilities`](../src/shared/capabilities/flutter.ts) (gating `flutter.attach`, platform-type queries, emulator creation, and Android AVD cold boot), startup/hang timeouts, remote ping watchdog, and recovery prompts.
- **`FlutterDeviceManager`**: Owns connected device and emulator state, auto-selection and workspace persistence, the **Flutter Device** status bar item (showing the active device name, platform/emulator label, and connected vs. workspace-supported counts in its tooltip), device and emulator pickers, custom emulators, and platform enablement.
- **Message and log routing**: [`extensions/dart/src/extension/flutter/daemon_message_handler.ts`](../extensions/dart/src/extension/flutter/daemon_message_handler.ts) writes `daemon.log` and `daemon.logMessage` events to the `flutter daemon` output channel—auto-revealing the channel only for curated actionable error substrings (such as Android emulator stderr or hardware-acceleration failures) because the daemon routinely logs transient `adb` and tooling errors during normal operation—and surfaces `daemon.showMessage` notifications directly.
- **User commands and tooling consumers**:
  - `flutter.selectDevice` opens the device picker (also bound to the status bar item); `flutter.launchEmulator` opens the emulator-only picker (visibility gated by `dart.flutterShowEmulators`); and `flutter.getSelectedDeviceId` is hidden from the Command Palette but exposed for variable substitution in user tasks and launch configurations.
  - `DebugConfigProvider` resolves launch targets (`emulatorId`, `deviceId`, or current device), validates devices for non-attach Flutter runs and Flutter integration tests (excluding `flutter-tester`), and synthesizes per-device dynamic launch configurations. [`AutoLaunch`](../src/shared/vscode/autolaunch.ts) waits for configured `deviceId` targets to connect before starting debug sessions.
  - DTD `Editor` services ([`extensions/dart/src/extension/dart/tooling_daemon.ts`](../extensions/dart/src/extension/dart/tooling_daemon.ts)) and the legacy post-message DevTools sidebar expose device lists, selection, platform enablement, and live add/remove/change/selection events.
- **Local vs. remote workspace detection**: [`src/shared/vscode/utils.ts`](../src/shared/vscode/utils.ts) treats a session as local only when it is neither a known cloud IDE nor running on a remote extension host. That single distinction coordinates hiding local GUI emulators by default, exposing and preferring `web-server`, passing `--web-allow-expose-url` to `flutter run`, and querying the remote local device exposer in Bazel workspaces.

---

## 2. Device Auto-Selection, Persistence, and Platform Filtering

### Workspace Supported-Platform Filtering

- **Project union and caching**: Workspace supported platforms are computed as the deduplicated union of `daemon.getSupportedPlatforms` across discovered `pubspec.yaml` projects (respecting excluded folders and `dart.projectSearchDepth`), or an empty path directly in Bazel forced-Flutter workspaces (skipping `pubspec.yaml` project scanning). Results are briefly cached in memory (with concurrent callers sharing the in-flight query) so a burst of startup `device.added` events does not hammer the daemon; enabling a platform invalidates the cache immediately.
- **Protocol compatibility and filtering semantics**: Individual project queries (`daemon.getSupportedPlatforms`) are timeout-bounded and read the legacy `platforms` array first when present, falling back to the `platformTypes` map (the replacement after `platforms` was removed in [flutter/flutter#140473](https://github.com/flutter/flutter/issues/140473)). Passing an `undefined` platform list disables filtering—preserved when `DaemonCapabilities` lacks platform-type support (for single-project validation and the device picker) or when a single-project launch/picker query fails or times out—whereas an empty list treats no typed platforms as supported. By contrast, workspace-wide aggregation (used by auto-selection, status bar updates, DTD, and the sidebar, and by the device picker once platform-type support is available) does not gate on `DaemonCapabilities` and collapses `undefined` per-project results to `[]`, so if all project queries fail/time out or no `pubspec.yaml` projects exist in a non-Bazel workspace, it yields `[]` rather than `undefined`. Devices without a reported `platformType` (such as older daemons or standalone custom emulators) are always treated as supported.

### Auto-Selection and Persistence Rules

When a `device.added` event arrives, `FlutterDeviceManager` decides whether the new device becomes the selected device:

- **Ephemeral vs. non-ephemeral devices**: Devices with `ephemeral: false` (always-present targets such as host desktop, `chrome`, or `web-server`) do not displace an already-selected device by default. Ephemeral devices (`ephemeral: true`, or `undefined` treated as ephemeral for backwards compatibility) such as plugged-in phones or newly started emulators are eligible to take over. If no device is currently selected, any workspace-supported device—including non-ephemeral ones—can be selected regardless of `dart.flutterSelectDeviceWhenConnected`.
- **Remembered device (`dart.flutterRememberSelectedDevice`, default `true`)**: Explicitly picking a device persists its ID per workspace in `workspaceState` (disabling the setting clears the stored ID on selection). Launching or creating an emulator or custom emulator from the device picker (`flutter.selectDevice`) clears the current selection and marks the next eligible newly connected device to be remembered as if explicitly selected (launching directly via `flutter.launchEmulator` or an `emulatorId` launch configuration does not). When the remembered device connects, it can displace the current device even if non-ephemeral (when `dart.flutterSelectDeviceWhenConnected` is enabled); conversely, while the remembered device is selected, newly connected devices (including ephemeral mobile devices) will not displace it.
- **`dart.flutterSelectDeviceWhenConnected` (default `true`)**: Gates replacing an already-selected device with newly connected eligible devices. Changing this setting triggers an automatic silent extension reload.
- **Remote `web-server` and Chrome overrides**: In remote workspaces, `web-server` is allowed to displace an already-selected non-ephemeral device (when `dart.flutterSelectDeviceWhenConnected` is enabled). Separately, if `web-server` is currently selected and is **not** the remembered device, `chrome` is allowed to replace it even though Chrome is non-ephemeral and regardless of `dart.flutterSelectDeviceWhenConnected`.
- **Workspace validation and async re-check**: Auto-selection always checks workspace-supported platforms last, and re-checks selection eligibility *after* awaiting that query so a non-ephemeral fallback or Chrome-over-`web-server` switch will not overwrite an intervening selection; however, because preferred-device status and device eligibility are captured before the `await`, an ephemeral device (with `dart.flutterSelectDeviceWhenConnected` enabled) can still displace a device selected while the query is in flight.

> **Why Chrome and remote `web-server` have special auto-selection overrides:** In remote workspaces, host desktop targets (such as Linux) often report as non-ephemeral devices on a headless machine the user cannot view, so preferring `web-server` avoids defaulting to an unusable desktop target. Conversely, when both `web-server` and `chrome` are available, `web-server` can report first; promoting `chrome` over a non-remembered `web-server` avoids stranding users on the headless web server unless they explicitly chose it.

### Disconnection Fallback and Fuzzy Launch Matching

- **Disconnection (`device.removed`)**: If the active device disconnects, `FlutterDeviceManager` selects the first remaining workspace-supported device, or clears the selection to `"No Device"` if none remain.
- **Fuzzy target resolution**: Launch configs specifying `emulatorId` or `deviceId` (and `AutoLaunch`) resolve targets case-insensitively with ID preferred over name at each tier (exact ID → exact name → ID prefix → name prefix → ID substring → name substring; running emulator devices match by `emulatorId` exact → prefix → substring). `deviceId` lookups wait briefly with a progress notification so startup launches tolerate late device discovery; `emulatorId` lookups launch the matching emulator if it is not already running.

---

## 3. Device Picker, Emulators, and Platform Enablement

### Device Picker and Emulator Launcher

- **Live device picker (`flutter.selectDevice`)**: Uses a live `QuickPick` (ignoring focus loss) that updates in place if devices connect or disconnect while open, and fetches emulators asynchronously with a busy indicator so connected devices are immediately selectable without waiting on emulator enumeration. Items group into up to three sections:
  1. **Available Devices**: Supported connected devices, current device first (annotated `"Current Device"`), then alphabetical by name, with mobile/web/desktop icons.
  2. **Offline Emulators**: Supported emulators excluding any whose ID matches a running connected device's `emulatorId`.
  3. **Other Available Platforms**: Distinct unsupported `platformType` values present among connected devices or emulators, offering `Enable <platform> for this project`.
- **Emulator-only launcher (`flutter.launchEmulator`)**: Lists emulators without connected devices and automatically cancels the picker if a real device connects while the user is deciding (or returns immediately when automatic selection is permitted and a device connects during loading).

### Emulator Visibility, Naming, Cold Boot, and Custom Emulators

- **Local vs. remote visibility (`dart.flutterShowEmulators`, default `"local"`)**: `"local"` hides emulators in remote workspaces because remote GUI emulators are typically neither visible nor interactive; `"always"` exposes them in remote sessions where GUI forwarding is available; `"never"` hides them everywhere. This setting controls both the picker's offline emulators section and Command Palette visibility of `flutter.launchEmulator`.
- **Bogus entry filtering and friendly naming**: Emulator enumeration filters out entries whose `id` or `name` starts with `INFO`, `WARN`, or `ERR` and contains `|` to work around noisy Android emulator CLI log lines leaking into Flutter's emulator output ([#5052](https://github.com/Dart-Code/Dart-Code/issues/5052)). At startup, `FlutterDeviceManager` fetches emulators once to cache ID-to-name mappings for Android emulator labels.

> **Why friendly emulator names apply only to Android:** Running Android emulators often report generic hardware strings as their device name, so substituting the AVD's display name from `emulator.getEmulators` is clearer. By contrast, iOS simulators report specific model names (such as an iPhone model) on the connected device while the emulator entry is only a generic `"iOS Simulator"`, so iOS devices intentionally keep their device name.

- **Cold boot and emulator creation**: When supported by `DaemonCapabilities`, Android emulators gain an additional `(cold boot)` entry passing `coldBoot: true` to `emulator.launch`, and a pinned `Create Android emulator` option invokes `emulator.create` and launches the new AVD when `android` is supported.
- **Custom emulators (`dart.flutterCustomEmulators`)**: User-defined emulator entries (`id`, `name`, `executable`, optional `args` and `env`) spawn directly (expanding `~/` in `executable`). Matching an existing daemon emulator `id` overrides it while preserving unspecified metadata such as `category` and `platformType`; standalone entries default to `category: "custom"` with no `platformType`.
- **Launch polling**: Launching an emulator or custom emulator polls with a progress notification before waiting a brief settle period to avoid startup races: daemon emulators poll until a connected device matches by `emulatorId`, whereas custom emulators poll for any active current device (relying on the device picker clearing the selection beforehand and auto-selection picking up the new device, while failing fast on a non-zero process exit—so launching a custom emulator via `flutter.launchEmulator` while another device is already selected returns on the first poll).

### Enabling Unsupported Platforms

Selecting an `Enable <platform> for this project` entry (or invoking DTD's `Editor.enablePlatformType`) runs a three-step flow:

1. Queries `flutter config --machine` to check whether `enable-<platform>` is explicitly `false` (unset keys are intentionally not treated as disabled). If disabled, runs `flutter config --enable-<platform>`.
2. Runs `_flutter.create` ([`extensions/dart/src/extension/commands/flutter.ts`](../extensions/dart/src/extension/commands/flutter.ts)) with `--platforms <platform>` and `--empty` (adding platform scaffolding without generating full starter boilerplate), prompting for a Flutter project folder if no specific project root was supplied.
3. If the platform had to be enabled globally, prompts to reload the extension (`_dart.reloadExtension`) so the daemon restarts with the newly enabled global platform. Otherwise (or if reload is skipped), invalidates the supported-platforms cache, emits device change events, and selects an already-connected device for that platform when triggered from the device picker.

---

## 4. Flutter Daemon Lifecycle, Remote Forwarding, and Recovery

### Startup Modes and Process Configuration

`FlutterDaemon` connects in strict precedence order:

1. **Remote local device exposer (Bazel forced-Flutter workspaces)**: When a Bazel `flutter.json` workspace forces Flutter mode and runs remotely, activation invokes the companion command `flutter-local-device-exposer.startDaemon` with a timeout. If it returns a remote port, `FlutterDaemon` connects over `nc localhost <port>`, starts the ping watchdog, and records a port override on `FlutterDeviceManager`. Missing exposer extensions are logged quietly; unrecognized error responses are shown to the user.
2. **Manual forwarded port (`dart.daemonPort`)**: In Bazel forced-Flutter workspaces without an exposer port, setting `dart.daemonPort` connects over `nc localhost <port>` and starts the ping watchdog (using Bazel's `restartMacDaemonMessage` if configured). In both forwarded-port modes, `DebugConfigProvider` passes `--daemon-connection-port <port>` to `flutter run` and `flutter attach` (not `flutter test`), preferring the exposer override over `dart.daemonPort`.
3. **Standard local daemon (`flutter daemon`)**: Spawns `flutter daemon` (or Bazel's custom `daemonScript`) with global Flutter args, `dart.flutterAdditionalArgs`, `--show-web-server-device` (when remote or when `dart.flutterShowWebServerDevice` is `"always"`, default `"remote"`), and `--show-test-device` during extension test runs. On Chrome OS, enabling `dart.flutterAdbConnectOnChromeOs` also runs `adb connect 100.115.92.2:5555` alongside daemon startup.

### Framing, Initialization Handshake, and Timeouts

- **Framing and unhandled stdout**: Protocol messages are bracket-wrapped JSON lines (`[{...}]`). Non-JSON stdout lines are inspected for out-of-date/new-version warnings (offering `flutter.upgrade`), one-time `"Flutter requires..."` startup errors, and pre-startup setup lines (`Building ...`, `Downloading ...`, `Starting ...`, `Running ...`, intentionally excluding `"Starting device daemon"` which prints on normal startups) shown as a `"Flutter Setup"` progress notification until the first valid JSON message arrives.
- **Initialization handshake**: On `daemon.connected`, `FlutterDaemon` records the daemon's reported `pid` for teardown (so disposal terminates the actual daemon process rather than only a wrapper script), updates `DaemonCapabilities` and the `dart-code:flutterSupportsAttach` context key, sends `device.enable`, and waits a short settle delay after `device.enable` settles before unblocking queued `emulator.getEmulators` and `daemon.getSupportedPlatforms` calls.
- **Dual-tier timeouts and hang detection**: `device.enable`, `emulator.getEmulators`, and `daemon.getSupportedPlatforms` run with a shorter caller fallback timeout (returning safe empty defaults) paired with a longer hang-detection timeout that stays armed until the daemon actually responds. If a live, started daemon hits the hang threshold, Dart-Code logs the error and timeout analytics once per session, and on macOS prompts to reload with a diagnostic link to [#5793](https://github.com/Dart-Code/Dart-Code/issues/5793); slow responses arriving before the hang threshold do not log a hang.

> **Why `device.enable` and startup queries use dual-tier timeouts and a settle delay:** Daemon startup hangs—especially on macOS ([#5793](https://github.com/Dart-Code/Dart-Code/issues/5793))—previously left `device.enable` or initial emulator requests stuck indefinitely. Spacing out post-`device.enable` requests reduces early contention, while a caller fallback ensures `device.enable` timing out still unblocks initialization and keeps the UI responsive without losing telemetry or recovery prompts when the daemon truly hangs.

- **Mid-startup exit vs. post-exit requests**: If the daemon exits *while* startup callers are awaiting initialization, exit handling resolves the startup gate and those callers settle quietly with empty defaults instead of firing duplicate `"is not running"` reload prompts. Explicit requests started *after* the daemon has already exited still proceed to the process-exited path so user actions (such as opening the device picker after a crash) re-surface the reload prompt.

### Ping Watchdog, Recovery, and Shutdown

- **Remote ping watchdog**: Both `nc`-backed remote modes periodically send `daemon.version` with a timeout (failing immediately if the process exited or stdin is closed). Because `nc` can exit cleanly with status `0` when a forwarded tunnel drops—which exit handling does not classify as an unclean exit—the ping watchdog catches silent disconnects and prompts to reload once, while unclean exits cancel the timer to avoid duplicate prompts.
- **Unclean exit, no-device callback, and write errors**: Non-zero daemon exits (when not shutting down) either invoke Bazel's one-shot `restartMacDaemonMessage` prompt (also triggered if zero devices connect shortly after startup when configured) or show a rate-limited reload warning with daemon log access (`dart.flutterDaemonLogFile`). Stdin write failures and post-exit API calls also surface reload prompts.
- **Graceful shutdown and settings reloads**: During `deactivate()` (see [`architecture-and-lifecycle.md`](architecture-and-lifecycle.md)), `FlutterDaemon` clears startup timers and the ping interval, skips `daemon.shutdown` if the daemon never started or already exited, and otherwise races `daemon.shutdown` against process exit so VS Code shutdown never stalls ([#6015](https://github.com/Dart-Code/Dart-Code/issues/6015)); disposal then terminates both tracked daemon PIDs and the spawned process. Changing `dart.flutterDaemonLogFile`, `dart.flutterSelectDeviceWhenConnected`, or `dart.flutterAdbConnectOnChromeOs` triggers an automatic silent reload; `dart.flutterShowEmulators`, `dart.flutterCustomEmulators`, and `dart.flutterRememberSelectedDevice` apply dynamically; `dart.flutterShowWebServerDevice` and `dart.daemonPort` require a manual reload.
