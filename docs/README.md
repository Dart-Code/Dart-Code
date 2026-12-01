# Dart-Code Documentation

This folder contains maintainer and contributor documentation for the Dart-Code and Flutter VS Code extensions, serving as the source of truth for high-level concepts, processes, and design decisions.

> **Maintaining these docs:** Keep documentation high-level and focused on concepts, invariants, and *why* decisions were made rather than duplicating implementation details from code. Whenever a change alters documented behavior or introduces an important new design decision, update the relevant doc (and ensure any new doc is indexed below) in the same PR.

## Contents

- **[Extension Architecture, Lifecycle, and Background Services](architecture-and-lifecycle.md)**: High-level overview of the dual-extension monorepo topology, SDK/extension ownership boundaries, activation ordering, internal reloads and shutdown cleanup, and bundle/API boundaries.
- **[Releasing (Step-by-Step Guide)](releasing.md)**: Instructions for maintainers performing a lock-step pre-release, stable minor release, or patch release of the Dart and Flutter extensions, as well as how to recover from a failed release run.
- **[Release Process (Technical Details)](release-process.md)**: Technical overview of how the versioning scheme, lock-step Dart and Flutter releases in `.github/workflows/release.yml`, safety guards, and VS Code Marketplace / Open VSX Trusted Publishing work under the hood.
- **[Test Discovery, Test Model, and Test Explorer](test-explorer.md)**: High-level design and behavioral contracts for static and dynamic test discovery, node merging and pruning, synthetic nodes and counts, debug-session ownership, and LCOV coverage integration.
- **[SDK Discovery and Workspace Classification](sdk-and-workspace-discovery.md)**: How Dart-Code scans and caches project folders, classifies workspaces (Dart, Flutter, Bazel, Fuchsia, SDK repos, remote SSH), resolves Dart/Flutter SDK precedence, initializes Flutter/Snap SDKs, and handles missing SDKs and reloads.
