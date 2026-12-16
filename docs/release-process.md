# Release Process (Technical Details)

This document explains how the automated extension release process works under the hood, in case you need to understand or modify it.

> **Related Documentation:**
> - **[Releasing (Step-by-Step Guide)](releasing.md)**: Step-by-step instructions for maintainers performing a pre-release, stable release, or patch release.
> - **[`.github/workflows/release.yml`](../.github/workflows/release.yml)**: The GitHub Actions workflow that implements the release process.
>
> **Important:** Any changes to the release workflow or process must be kept in sync across this file, [`docs/releasing.md`](releasing.md), and [`.github/workflows/release.yml`](../.github/workflows/release.yml).

---

## 1. Versioning Convention

Because the VS Code Marketplace does not support semver pre-release suffixes (such as `-dev` or `-beta`), both extensions use a matching **odd/even minor version** scheme:

- **`master` branch (`extensions/*/package.json`)**: `extensions/dart/package.json` and `extensions/flutter/package.json` are kept on matching versions and always sit at the next **even** minor version with a `-dev` suffix (for example, `3.150.0-dev`).
- **Pre-releases**: Always use **odd** minor versions (`minor - 1` relative to `extensions/*/package.json`) with the UTC date (`YYYYMMDD`) as the patch number (for example, `3.149.20261106`).
- **Stable releases**: Always use **even** minor versions (for example, `3.150.0` for a minor release, or `3.150.1` for a patch release).

When a `.0` stable release is published (such as `3.150.0`), any Marketplace users on the pre-release channel (`3.149.x`) are automatically updated to `3.150.0` because `3.150.0 > 3.149.x`. Publishing a `3.151.YYYYMMDD` pre-release immediately afterwards ensures there is always a newer pre-release than the latest stable release on the Marketplace, which keeps the **"Switch to Pre-Release Version"** button visible in VS Code.

---

## 2. Environment, Concurrency, and Trusted Publishing

Each run of [`.github/workflows/release.yml`](../.github/workflows/release.yml) publishes a lock-step release (`pre-release` or `stable`) of both the Dart and Flutter extensions configured with:

- **GitHub Environment (`release`)**: Configured in repository settings (**Settings → Environments → `release`**) with required reviewers (`DanTup`), so the job pauses for manual approval before running. Deployment branches are unrestricted so both `master` and `patch-*` branches can deploy.
- **Concurrency group (`release`)**: Configured not to cancel in-progress runs so an active release is never interrupted. (Note: GitHub Actions only holds one waiting run per concurrency group, so queuing multiple unapproved runs will cancel older waiting runs.)
- **VS Code Marketplace Trusted Publishing (OIDC)**:
  - The workflow uses GitHub Actions OIDC to exchange a short-lived token with the VS Code Marketplace, avoiding the need to store a long-lived Personal Access Token.
  - On the VS Code Marketplace (**Manage Publishers → `Dart-Code` → Trusted Publishing**), `Dart-Code/Dart-Code` has a Trusted Publishing policy restricting token exchange to `release.yml` and the `release` environment.
  - Note that Marketplace Trusted Publishing policies are scoped to the **Publisher** (`Dart-Code`), not individual extensions, so `Dart-Code/Dart-Code` can publish both `Dart-Code.dart-code` and `Dart-Code.flutter`. For this reason, the test repository (`Dart-Code/Test-Extension`) uses a separate Marketplace publisher (`Dart-Code-Testing`) so it cannot publish production extensions.
- **Open VSX Trusted Publishing (OIDC)**:
  - The workflow also uses GitHub Actions OIDC to exchange a short-lived token with the [Open VSX Registry](https://open-vsx.org/), avoiding the need to store a long-lived Personal Access Token.
  - On Open VSX (**Settings → Trusted Publishers** under the `Dart-Code` namespace), each extension (`dart-code` and `flutter`) has a Trusted Publisher policy restricting token exchange to `Dart-Code/Dart-Code`, workflow `release.yml`, and environment `release`.

---

## 3. Workflow Steps (`release.yml`)

When triggered manually and approved in the `release` environment, the workflow performs the following steps in order:

1. **Checkout the target commit**:
   - Checks out the commit that was at the tip of the selected branch when the workflow was triggered (including submodules and full history/tags), rather than the latest branch head at checkout time.
   - This ensures that re-running a failed job always packages and tags the exact same commit, even if new commits have landed on the branch in the meantime.
2. **Compute and validate the release version**:
   - Verifies that `extensions/dart/package.json` and `extensions/flutter/package.json` both have the `Dart-Code` publisher, expected extension names, and matching versions.
   - **Pre-releases**: Uses the explicit version input if provided; otherwise derives `X.(Y-1).YYYYMMDD` from `X.Y.0-dev` in `extensions/*/package.json` using the workflow run's UTC creation date (so re-running a failed job across UTC midnight still targets the same version). Enforces that the minor version is **odd**.
   - **Stable releases**: Requires an explicit `X.Y.Z` version input and enforces that the minor version is **even** (allowing `patch-*` branches whose manifests sit at a release version rather than `-dev`).
   - Verifies that the release tag (`vX.Y.Z`) does not already exist in the repository.
   - For `.0` stable releases, also computes the next development version (`X.(Y+2).0-dev`) for the post-release version bump.
3. **Verify the Merge Queue is empty**:
   - Checks that no pull requests are currently queued in the target branch's Merge Queue so a release isn't cut while changes are mid-merge.
4. **Verify CI passed on the target commit**:
   - Unless bypassed via the `skip_ci_check` input, verifies that a `push` or `schedule` run of the test workflow ([`.github/workflows/build-and-test.yml`](../.github/workflows/build-and-test.yml)) has completed and passed on the target commit (ignoring `merge_group` and manual `workflow_dispatch` runs, which may only run a subset of jobs).
   - For patch releases, this is why the branch name **must** match `patch-*` (so the test workflow runs automatically when the branch is pushed).
5. **Install dependencies, lint, build, package, and verify both `.vsix` files**:
   - Installs dependencies, runs the linter, verifies the icon submodule and builds production bundles for both extensions, updates both extension manifests (`extensions/*/package.json`) to the release version, and builds both `.vsix` packages (flagged as pre-release when appropriate).
   - Verifies both packaged `.vsix` archives via [`.github/actions/verify-vsix/action.yml`](../.github/actions/verify-vsix/action.yml) (shared with [`.github/workflows/nightly-build.yml`](../.github/workflows/nightly-build.yml)) to confirm required files (such as `extension/LICENSE.txt`, entry points, and assets) are present and unintended development or build files are excluded before uploading or publishing.
   - Uploads both packaged `.vsix` files as workflow artifacts so they are preserved for inspection or manual recovery if a later step fails.
6. **Publish Dart and Flutter to the VS Code Marketplace**:
   - Publishes the Dart `.vsix` before the Flutter `.vsix` (since the Flutter extension depends on the Dart extension) to the VS Code Marketplace using OIDC Trusted Publishing, or skips Marketplace publication when `dry_run` is enabled (the default; `dry_run` only skips registry publishing, not the subsequent tag/release steps).
   - Duplicate version errors are ignored so that if a later step fails after Marketplace publication succeeds, the job can be safely re-run without failing on an already-published version.
7. **Publish Dart and Flutter to Open VSX**:
   - Publishes the Dart `.vsix` before the Flutter `.vsix` to the Open VSX Registry using OIDC Trusted Publishing, or skips Open VSX publication when `dry_run` is enabled.
   - Because packaging already embeds the pre-release flag into each `.vsix` manifest when building a pre-release, Open VSX publication automatically detects whether each `.vsix` is a pre-release or stable build without passing a separate pre-release flag.
   - Duplicate version errors are ignored so that if a later step fails after Open VSX publication succeeds, the job can be safely re-run.
8. **Commit and push the release tag**:
   - Commits the updated `extensions/*/package.json` manifests as `Publish vX.Y.Z`, creates the git tag `vX.Y.Z`, and pushes the tag to the repository.
   - Because `master` is protected by a Merge Queue, the workflow pushes only the tag rather than pushing directly to the branch. The tag permanently retains the release commit (and any ancestor commits on a `patch-*` branch) in the repository.
9. **Create a GitHub Release (`stable` only)**:
   - Creates a single GitHub Release (`Dart Code vX.Y.Z`) for `vX.Y.Z` with both `.vsix` files attached and release notes linking to both extensions on the VS Code Marketplace and `dartcode.org/releases/vX-Y/`.
10. **Trigger the full test suite on the release tag (`stable` only)**:
    - Because tags pushed by `GITHUB_TOKEN` do not trigger `on: push` workflows automatically, the workflow explicitly dispatches a run of `build-and-test.yml` against the new `vX.Y.Z` tag to run the full test matrix (stable across all OSes and beta on Linux).
11. **Open a pull request for the next `-dev` version (`.0` `stable` releases only)**:
    - Branches `version-bump/X.(Y+2).0-dev` from the commit prior to the `Publish vX.Y.Z` commit, updates both `extensions/*/package.json` manifests to the next `-dev` version, and opens a pull request against the base branch (requires **Allow GitHub Actions to create and approve pull requests** in repository settings).
    - Because GitHub treats PRs opened by `github-actions[bot]` as requiring contributor workflow approval when *"Require approval for first-time contributors"* is enabled, a maintainer must click **Approve and run** on the PR for its CI checks to start.
12. **Report recovery instructions on partial failure**:
    - For non-dry-run runs, if any step fails after at least one extension/registry publish step has succeeded, logs a warning reminding the maintainer that the job can be safely re-run (after cleaning up any partial tag or GitHub Release) because duplicate versions are ignored.
