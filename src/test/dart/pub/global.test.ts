import { strict as assert } from "assert";
import * as sinon from "sinon";
import * as vs from "vscode";
import { isCI, moreInfoAction, pubGlobalDocsUrl, twoHoursInMs } from "../../../shared/constants";
import { LogCategory, VersionStatus } from "../../../shared/enums";
import { activate, defer, privateApi, sb } from "../../helpers";
import { ChildProcessSpawnStub, FakeSpawnResult } from "../../mocks/child_process_spawn_stub";

const alreadyInstalledPackage = "crypto";
const installedButBelowMinimumPackage1 = "args";
const installedButBelowMinimumPackage1NewVersion = "2.3.1";
const installedButBelowMinimumPackage2 = "meta";
const installedButBelowMinimumPackage2NewVersion = "1.8.0";
const installedButOutOfDatePackage1 = "lints";
const installedButOutOfDatePackage2 = "json_annotation";
const definitelyNotInstalledPackage1 = "path";
const definitelyNotInstalledPackage2 = "usage";

describe("pub global", () => {
	beforeEach("activate", () => activate(null));
	beforeEach("skip if not CI because the right packages will not be set up", function () {
		// CI sets up the right packages for these tests that verify we're invoking `pub global`
		// correctly and verifying the results.
		if (!isCI)
			this.skip();
	});

	it("reports not-installed for a package that's not installed", async () => {
		const installedVersion = await privateApi.pubGlobal.getInstalledVersion(definitelyNotInstalledPackage1, definitelyNotInstalledPackage1);
		const status = await privateApi.pubGlobal.checkVersionStatus(definitelyNotInstalledPackage1, installedVersion);
		assert.equal(status, VersionStatus.NotInstalled);
	});

	it("reports valid for a package that's installed and up-to-date", async () => {
		const installedVersion = await privateApi.pubGlobal.getInstalledVersion(alreadyInstalledPackage, alreadyInstalledPackage);
		const status = await privateApi.pubGlobal.checkVersionStatus(alreadyInstalledPackage, installedVersion, "0.0.1");
		assert.equal(status, VersionStatus.Valid);
	});

	it("reports update-required for a package installed but old", async () => {
		// DevTools is installed by CI scripts. Probably it'll never reach v999.999.999.
		const installedVersion = await privateApi.pubGlobal.getInstalledVersion(alreadyInstalledPackage, alreadyInstalledPackage);
		const status = await privateApi.pubGlobal.checkVersionStatus(alreadyInstalledPackage, installedVersion, "999.999.999");
		assert.equal(status, VersionStatus.UpdateRequired);
	});

	/** Sets a package's last-checked timestamp and restores the previous value after the test. */
	function setPackageLastCheckedForUpdatesForTest(packageID: string, value: number | undefined): void {
		const previousValue = privateApi.context.globalState.getPackageLastCheckedForUpdates(packageID);
		defer(`Reset last-checked timestamp for ${packageID}`, () => privateApi.context.globalState.setPackageLastCheckedForUpdates(packageID, previousValue));
		privateApi.context.globalState.setPackageLastCheckedForUpdates(packageID, value);
	}

	it("does not report update-available for an out-of-date package if checked within 24 hours", async () => {
		setPackageLastCheckedForUpdatesForTest(installedButOutOfDatePackage1, Date.now() - twoHoursInMs);

		const installedVersion = await privateApi.pubGlobal.getInstalledVersion(installedButOutOfDatePackage1, installedButOutOfDatePackage1);
		const status = await privateApi.pubGlobal.checkVersionStatus(installedButOutOfDatePackage1, installedVersion);
		assert.equal(status, VersionStatus.Valid);
	});

	it("does report update-available for an out-of-date package last checked over 24 hours ago", async () => {
		const twentyFiveHoursInMs = 1000 * 60 * 60 * 25;
		setPackageLastCheckedForUpdatesForTest(installedButOutOfDatePackage1, Date.now() - twentyFiveHoursInMs);

		const installedVersion = await privateApi.pubGlobal.getInstalledVersion(installedButOutOfDatePackage1, installedButOutOfDatePackage1);
		const status = await privateApi.pubGlobal.checkVersionStatus(installedButOutOfDatePackage1, installedVersion);
		assert.equal(status, VersionStatus.UpdateAvailable);
	});

	it("can install a package that's not installed", async () => {
		setPackageLastCheckedForUpdatesForTest(definitelyNotInstalledPackage2, undefined);

		const installPrompt = sb.stub(vs.window, "showWarningMessage").resolves(`Activate ${definitelyNotInstalledPackage2}`);

		let installedVersion = await privateApi.pubGlobal.installIfRequired({ packageID: definitelyNotInstalledPackage2 });
		assert.ok(installedVersion);
		assert.equal(installPrompt.calledOnce, true);

		// Ensure new status checks includes it.
		defer("Uninstall installed package", () => privateApi.pubGlobal.uninstall(definitelyNotInstalledPackage2));
		// Prompt to install it, and ensure it's successful.
		installedVersion = await privateApi.pubGlobal.getInstalledVersion(definitelyNotInstalledPackage2, definitelyNotInstalledPackage2);
		const status = await privateApi.pubGlobal.checkVersionStatus(definitelyNotInstalledPackage2, installedVersion);
		assert.equal(status, VersionStatus.Valid);
	});

	it("can prompt to update a below-minimum package", async () => {
		setPackageLastCheckedForUpdatesForTest(installedButBelowMinimumPackage1, undefined);

		const installPrompt = sb.stub(vs.window, "showWarningMessage").resolves(`Update ${installedButBelowMinimumPackage1}`);

		// Prompt to update it, and ensure it's successful.
		let installedVersion = await privateApi.pubGlobal.installIfRequired({ packageID: installedButBelowMinimumPackage1, requiredVersion: installedButBelowMinimumPackage1NewVersion });
		assert.ok(installedVersion);
		assert.equal(installPrompt.calledOnce, true);

		// Ensure new status checks includes it.
		installedVersion = await privateApi.pubGlobal.getInstalledVersion(installedButBelowMinimumPackage1, installedButBelowMinimumPackage1);
		const status = await privateApi.pubGlobal.checkVersionStatus(installedButBelowMinimumPackage1, installedVersion);
		assert.equal(status, VersionStatus.Valid);
	});

	it("can prompt to update an out-of-date package", async () => {
		setPackageLastCheckedForUpdatesForTest(installedButOutOfDatePackage1, undefined);

		const installPrompt = sb.stub(vs.window, "showWarningMessage").resolves(`Update ${installedButOutOfDatePackage1}`);

		// Prompt to update it, and ensure it's successful.
		let installedVersion = await privateApi.pubGlobal.installIfRequired({ packageID: installedButOutOfDatePackage1 });
		assert.ok(installedVersion);
		assert.equal(installPrompt.calledOnce, true);

		// Ensure new status checks includes it.
		installedVersion = await privateApi.pubGlobal.getInstalledVersion(installedButOutOfDatePackage1, installedButOutOfDatePackage1);
		const status = await privateApi.pubGlobal.checkVersionStatus(installedButOutOfDatePackage1, installedVersion);
		assert.equal(status, VersionStatus.Valid);
	});

	it("can auto-update a below-minimum package", async () => {
		setPackageLastCheckedForUpdatesForTest(installedButBelowMinimumPackage2, undefined);
		const installPrompt = sb.stub(vs.window, "showWarningMessage");

		// Ensure we're not prompted but it's updated.
		let installedVersion = await privateApi.pubGlobal.installIfRequired({ packageID: installedButBelowMinimumPackage2, requiredVersion: installedButBelowMinimumPackage2NewVersion, updateSilently: true });
		assert.ok(installedVersion);
		assert.equal(installPrompt.called, false);

		// Ensure new status checks includes it.
		installedVersion = await privateApi.pubGlobal.getInstalledVersion(installedButBelowMinimumPackage2, installedButBelowMinimumPackage2);
		const status = await privateApi.pubGlobal.checkVersionStatus(installedButBelowMinimumPackage2, installedVersion);
		assert.equal(status, VersionStatus.Valid);
	});

	it("can auto-update an out-of-date package", async () => {
		const installPrompt = sb.stub(vs.window, "showWarningMessage");

		// Ensure we're not prompted but it's updated.
		let installedVersion = await privateApi.pubGlobal.installIfRequired({ packageID: installedButOutOfDatePackage2, updateSilently: true });
		assert.ok(installedVersion);
		assert.equal(installPrompt.called, false);

		// Ensure new status checks includes it.
		installedVersion = await privateApi.pubGlobal.getInstalledVersion(installedButOutOfDatePackage2, installedButOutOfDatePackage2);
		const status = await privateApi.pubGlobal.checkVersionStatus(installedButOutOfDatePackage2, installedVersion);
		assert.equal(status, VersionStatus.Valid);
	});

	it("does not prompt to install a package that's already installed", async () => {
		const installPrompt = sb.stub(vs.window, "showWarningMessage");

		const installedVersion = await privateApi.pubGlobal.installIfRequired({ packageID: alreadyInstalledPackage });
		assert.ok(installedVersion);
		assert.equal(installPrompt.called, false);
	});
});

describe("pub global (stubbed)", () => {
	const stubbedPackageID = "dart_code_test_pkg";
	let fetchStub: sinon.SinonStub;

	beforeEach("activate", () => activate(null));
	beforeEach("reset state and stub network calls", () => {
		privateApi.context.globalState.setPackageLastCheckedForUpdates(stubbedPackageID, undefined);
		defer("Reset package last-checked timestamp", () => privateApi.context.globalState.setPackageLastCheckedForUpdates(stubbedPackageID, undefined));
		fetchStub = sb.stub(privateApi.webClient, "fetch").rejects(new Error("Unexpected webClient.fetch call"));
	});

	/** Stubs the pub.dev package metadata response for `stubbedPackageID`. */
	function stubPubApiPackage(version: string, { retracted = false } = {}): void {
		fetchStub.resolves(JSON.stringify({
			latest: { retracted, version },
			name: stubbedPackageID,
			versions: [],
		}));
	}

	/** Stubs `dart pub global list` and `dart pub global activate` invocations for `stubbedPackageID`. */
	function stubDartPubGlobal({
		installedVersion,
		afterActivateVersion,
		activateResult,
	}: {
		installedVersion?: string;
		afterActivateVersion?: string;
		activateResult?: FakeSpawnResult;
	}) {
		let currentVersion = installedVersion;
		return ChildProcessSpawnStub.dartPub((args) => {
			if (args[0] === "pub" && args[1] === "global" && args[2] === "list")
				return { exitCode: 0, stdout: currentVersion ? `${stubbedPackageID} ${currentVersion}\n` : "" };
			if (args[0] === "pub" && args[1] === "global" && args[2] === "activate" && args[3] === stubbedPackageID) {
				const result = activateResult ?? { exitCode: 0 };
				if (!result.error && (result.exitCode ?? 0) === 0)
					currentVersion = afterActivateVersion ?? currentVersion;
				return result;
			}
			return undefined;
		});
	}

	it("returns Valid when latest pub.dev version is retracted", async () => {
		stubPubApiPackage("2.0.0", { retracted: true });

		const status = await privateApi.pubGlobal.checkVersionStatus(stubbedPackageID, "1.0.0");
		assert.equal(status, VersionStatus.Valid);
	});

	it("returns Valid and logs a warning when checking pub.dev fails", async () => {
		fetchStub.rejects(new Error("network offline"));
		const warnSpy = sb.spy(privateApi.logger, "warn");

		const status = await privateApi.pubGlobal.checkVersionStatus(stubbedPackageID, "1.0.0");
		assert.equal(status, VersionStatus.Valid);
		assert.equal(warnSpy.calledOnce, true);
		assert.match(String(warnSpy.firstCall.args[0]), new RegExp(`Failed to check for new version of ${stubbedPackageID}.*network offline`));
		assert.equal(warnSpy.firstCall.args[1], LogCategory.CommandProcesses);
	});

	it("skips optional updates when skipOptionalUpdates is true", async () => {
		const spawn = stubDartPubGlobal({ installedVersion: "1.0.0" });
		stubPubApiPackage("2.0.0");
		const showWarningMessage = sb.stub(vs.window, "showWarningMessage");

		const installedVersion = await privateApi.pubGlobal.installIfRequired({
			packageID: stubbedPackageID,
			skipOptionalUpdates: true,
		});
		assert.equal(installedVersion, "1.0.0");
		assert.equal(showWarningMessage.called, false);
		spawn.assertDartCalls([{ cwd: undefined, args: ["pub", "global", "list"] }]);
	});

	it("installs silently without prompts or progress when silent is true", async () => {
		const spawn = stubDartPubGlobal({ afterActivateVersion: "2.0.0", installedVersion: undefined });
		stubPubApiPackage("2.0.0");
		const showWarningMessage = sb.stub(vs.window, "showWarningMessage");
		const withProgressSpy = sb.spy(vs.window, "withProgress");

		const installedVersion = await privateApi.pubGlobal.installIfRequired({
			packageID: stubbedPackageID,
			silent: true,
		});
		assert.equal(installedVersion, "2.0.0");
		assert.equal(showWarningMessage.called, false);
		assert.equal(withProgressSpy.called, false);
		spawn.assertDartCalls([
			{ cwd: undefined, args: ["pub", "global", "list"] },
			{ cwd: undefined, args: ["pub", "global", "activate", stubbedPackageID] },
			{ cwd: undefined, args: ["pub", "global", "list"] },
		]);
	});

	it("opens moreInfoLink and returns undefined when user selects More Info on install prompt", async () => {
		const spawn = stubDartPubGlobal({ installedVersion: undefined });
		const showWarningMessage = sb.stub(vs.window, "showWarningMessage").resolves(moreInfoAction);
		const openInBrowser = sb.stub(privateApi.envUtils, "openInBrowser").resolves(true);

		const installedVersion = await privateApi.pubGlobal.installIfRequired({
			moreInfoLink: "https://example.com/custom-docs",
			packageID: stubbedPackageID,
		});
		assert.equal(installedVersion, undefined);
		assert.equal(showWarningMessage.calledOnce, true);
		assert.equal(openInBrowser.calledOnceWithExactly("https://example.com/custom-docs"), true);
		spawn.assertDartCalls([{ cwd: undefined, args: ["pub", "global", "list"] }]);
	});

	it("returns undefined without activating when user dismisses the prompt", async () => {
		const spawn = stubDartPubGlobal({ installedVersion: undefined });
		const showWarningMessage = sb.stub(vs.window, "showWarningMessage").resolves(undefined);
		const openInBrowser = sb.stub(privateApi.envUtils, "openInBrowser");

		const installedVersion = await privateApi.pubGlobal.installIfRequired({
			packageID: stubbedPackageID,
		});
		assert.equal(installedVersion, undefined);
		assert.equal(showWarningMessage.calledOnce, true);
		assert.equal(openInBrowser.called, false);
		spawn.assertDartCalls([{ cwd: undefined, args: ["pub", "global", "list"] }]);
	});

	it("logs a warning if version status is still not Valid after installing", async () => {
		const spawn = stubDartPubGlobal({ afterActivateVersion: undefined, installedVersion: undefined });
		sb.stub(vs.window, "showWarningMessage").resolves(`Activate ${stubbedPackageID}`);
		const withProgressSpy = sb.spy(vs.window, "withProgress");
		const warnSpy = sb.spy(privateApi.logger, "warn");

		const installedVersion = await privateApi.pubGlobal.installIfRequired({
			packageID: stubbedPackageID,
		});
		assert.equal(installedVersion, undefined);
		assert.equal(withProgressSpy.calledOnce, true);
		assert.equal(
			warnSpy.calledOnceWithExactly(`After installing ${stubbedPackageID}, version status was NotInstalled and not Valid!`),
			true,
		);
		spawn.assertDartCalls([
			{ cwd: undefined, args: ["pub", "global", "list"] },
			{ cwd: undefined, args: ["pub", "global", "activate", stubbedPackageID] },
			{ cwd: undefined, args: ["pub", "global", "list"] },
		]);
	});

	it("shows error message and opens default docs link when interactive activation fails and user selects More Info", async () => {
		stubDartPubGlobal({
			activateResult: { exitCode: 1, stderr: "activation failed", stdout: "out" },
			installedVersion: undefined,
		});
		sb.stub(vs.window, "showWarningMessage").resolves(`Activate ${stubbedPackageID}`);
		const showErrorMessage = sb.stub(vs.window, "showErrorMessage").resolves(moreInfoAction);
		const openInBrowser = sb.stub(privateApi.envUtils, "openInBrowser").resolves(true);
		const errorSpy = sb.spy(privateApi.logger, "error");

		const installedVersion = await privateApi.pubGlobal.installIfRequired({
			packageID: stubbedPackageID,
		});
		assert.equal(installedVersion, undefined);
		assert.equal(errorSpy.calledOnce, true);
		assert.ok(String(errorSpy.firstCall.args[0]).includes("exited with code 1"));
		assert.ok(String(errorSpy.firstCall.args[0]).includes("activation failed"));
		assert.equal(
			showErrorMessage.calledOnceWithExactly(
				`Activating ${stubbedPackageID} failed. Please try running 'pub global activate ${stubbedPackageID}' manually.`,
				moreInfoAction,
			),
			true,
		);
		assert.equal(openInBrowser.calledOnceWithExactly(pubGlobalDocsUrl), true);
	});

	it("does not open docs link when user dismisses interactive activation failure message", async () => {
		stubDartPubGlobal({
			activateResult: { exitCode: 1, stderr: "activation failed" },
			installedVersion: undefined,
		});
		sb.stub(vs.window, "showWarningMessage").resolves(`Activate ${stubbedPackageID}`);
		const showErrorMessage = sb.stub(vs.window, "showErrorMessage").resolves(undefined);
		const openInBrowser = sb.stub(privateApi.envUtils, "openInBrowser");
		const errorSpy = sb.spy(privateApi.logger, "error");

		const installedVersion = await privateApi.pubGlobal.installIfRequired({
			packageID: stubbedPackageID,
		});
		assert.equal(installedVersion, undefined);
		assert.equal(errorSpy.calledOnce, true);
		assert.equal(showErrorMessage.calledOnce, true);
		assert.equal(openInBrowser.called, false);
	});

	it("logs error without showing error message when silent activation fails", async () => {
		stubDartPubGlobal({
			activateResult: { exitCode: 65, stderr: "pub error" },
			installedVersion: undefined,
		});
		const showErrorMessage = sb.stub(vs.window, "showErrorMessage");
		const errorSpy = sb.spy(privateApi.logger, "error");

		const installedVersion = await privateApi.pubGlobal.installIfRequired({
			packageID: stubbedPackageID,
			silent: true,
		});
		assert.equal(installedVersion, undefined);
		assert.equal(errorSpy.calledOnce, true);
		assert.ok(String(errorSpy.firstCall.args[0]).includes("exited with code 65"));
		assert.equal(showErrorMessage.called, false);
	});

	it("still prompts when updateSilently is true and package is not installed", async () => {
		const spawn = stubDartPubGlobal({ installedVersion: undefined });
		const showWarningMessage = sb.stub(vs.window, "showWarningMessage").resolves(undefined);

		const installedVersion = await privateApi.pubGlobal.installIfRequired({
			packageID: stubbedPackageID,
			updateSilently: true,
		});
		assert.equal(installedVersion, undefined);
		assert.equal(
			showWarningMessage.calledOnceWithExactly(
				`${stubbedPackageID} needs to be installed with 'pub global activate ${stubbedPackageID}' to use this feature.`,
				`Activate ${stubbedPackageID}`,
				moreInfoAction,
			),
			true,
		);
		spawn.assertDartCalls([{ cwd: undefined, args: ["pub", "global", "list"] }]);
	});

	it("updates a below-minimum package with progress and no prompt when updateSilently is true", async () => {
		const spawn = stubDartPubGlobal({ afterActivateVersion: "2.0.0", installedVersion: "1.0.0" });
		stubPubApiPackage("2.0.0");
		const showWarningMessage = sb.stub(vs.window, "showWarningMessage");
		const withProgressSpy = sb.spy(vs.window, "withProgress");

		const installedVersion = await privateApi.pubGlobal.installIfRequired({
			packageID: stubbedPackageID,
			packageName: "Test Pkg",
			requiredVersion: "2.0.0",
			updateSilently: true,
		});
		assert.equal(installedVersion, "2.0.0");
		assert.equal(showWarningMessage.called, false);
		assert.equal(withProgressSpy.calledOnce, true);
		assert.equal(withProgressSpy.firstCall.args[0].title, "Updating Test Pkg...");
		spawn.assertDartCalls([
			{ cwd: undefined, args: ["pub", "global", "list"] },
			{ cwd: undefined, args: ["pub", "global", "activate", stubbedPackageID] },
			{ cwd: undefined, args: ["pub", "global", "list"] },
		]);
	});

	it("updates an out-of-date package with progress and no prompt when updateSilently is true", async () => {
		stubDartPubGlobal({ afterActivateVersion: "2.0.0", installedVersion: "1.0.0" });
		stubPubApiPackage("2.0.0");
		const showWarningMessage = sb.stub(vs.window, "showWarningMessage");
		const withProgressSpy = sb.spy(vs.window, "withProgress");

		const installedVersion = await privateApi.pubGlobal.installIfRequired({
			packageID: stubbedPackageID,
			updateSilently: true,
		});
		assert.equal(installedVersion, "2.0.0");
		assert.equal(showWarningMessage.called, false);
		assert.equal(withProgressSpy.calledOnce, true);
	});

	it("prompts with the required-update message and updates when accepted", async () => {
		stubDartPubGlobal({ afterActivateVersion: "2.0.0", installedVersion: "1.0.0" });
		stubPubApiPackage("2.0.0");
		const showWarningMessage = sb.stub(vs.window, "showWarningMessage").resolves("Update Test Pkg");
		const withProgressSpy = sb.spy(vs.window, "withProgress");

		const installedVersion = await privateApi.pubGlobal.installIfRequired({
			packageID: stubbedPackageID,
			packageName: "Test Pkg",
			requiredVersion: "2.0.0",
		});
		assert.equal(installedVersion, "2.0.0");
		assert.equal(
			showWarningMessage.calledOnceWithExactly(
				`Test Pkg needs to be updated with 'pub global activate ${stubbedPackageID}' to use this feature.`,
				"Update Test Pkg",
				moreInfoAction,
			),
			true,
		);
		assert.equal(withProgressSpy.calledOnce, true);
		assert.equal(withProgressSpy.firstCall.args[0].title, "Updating Test Pkg...");
	});

	it("prompts with the optional-update message and updates when accepted", async () => {
		stubDartPubGlobal({ afterActivateVersion: "2.0.0", installedVersion: "1.0.0" });
		stubPubApiPackage("2.0.0");
		const showWarningMessage = sb.stub(vs.window, "showWarningMessage").resolves(`Update ${stubbedPackageID}`);

		const installedVersion = await privateApi.pubGlobal.installIfRequired({
			packageID: stubbedPackageID,
		});
		assert.equal(installedVersion, "2.0.0");
		assert.equal(
			showWarningMessage.calledOnceWithExactly(
				`A new version of ${stubbedPackageID} is available and can be installed with 'pub global activate ${stubbedPackageID}'.`,
				`Update ${stubbedPackageID}`,
				moreInfoAction,
			),
			true,
		);
	});
});
