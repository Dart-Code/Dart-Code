import { strict as assert } from "assert";
import * as fs from "fs";
import * as path from "path";
import * as vs from "vscode";
import { fsPath } from "../../../shared/utils/fs";
import { waitFor } from "../../../shared/utils/promises";
import { activate, defer, privateApi, sb, tryDelete } from "../../helpers";

describe("Pub Status language status item", () => {
	before("activate", () => activate());

	function pubStatusItem() {
		const item = privateApi.pubStatusItem;
		assert.ok(item, "pubStatusItem should be created for the test workspace");
		return item;
	}

	function languageStatusItem() {
		return pubStatusItem().statusItem;
	}

	it("is registered as a 'Pub Status' language status item", () => {
		const item = languageStatusItem();
		assert.equal(item.name, "Pub Status");
	});

	it("tracks busy state across overlapping package commands", () => {
		const state = privateApi.pubPackageCommandState;
		const item = languageStatusItem();
		const wasBusy = state.busy;
		defer("reset pub command state", () => {
			while (state.busy)
				state.end();
		});

		state.begin();
		assert.equal(state.busy, true);
		assert.equal(item.busy, state.busy);

		// A second concurrent command must not clear the spinner when the
		// first one finishes.
		state.begin();
		state.end();
		assert.equal(state.busy, true);
		assert.equal(item.busy, true);

		state.end();
		assert.equal(state.busy, wasBusy);
		assert.equal(item.busy, state.busy);
	});

	it("refresh reports the workspace pub status", async () => {
		await pubStatusItem().refresh();
		const item = languageStatusItem();
		assert.match(item.text, /^Pub: (Up to date|Out of sync|\d+ out of sync|Upgrade recommended|No projects)$/);
		assert.equal(item.command?.command, "dart.pubStatus.actions");
		// hello_world has dependencies but no package_config.json, so at least
		// one project always requires "pub get" in this workspace.
		assert.equal(item.severity, vs.LanguageStatusSeverity.Warning);
	});

	function stubActionPickers() {
		const pickBatches: vs.QuickPickItem[][] = [];
		const executed: Array<{ command: string, args: unknown[] }> = [];
		let nextPickLabel: string | undefined;

		sb.stub(vs.window, "showQuickPick").callsFake((items) => {
			const list = items as vs.QuickPickItem[];
			pickBatches.push([...list]);
			return Promise.resolve(list.find((item) => item.label === nextPickLabel));
		});

		const originalExecuteCommand = vs.commands.executeCommand;
		sb.stub(vs.commands, "executeCommand").callsFake(((command: string, ...args: unknown[]) => {
			if (command === "dart.getPackages" || command === "dart.upgradePackages" || command === "dart.listOutdatedPackages") {
				executed.push({ command, args });
				return Promise.resolve(undefined);
			}
			return originalExecuteCommand(command, ...args);
		}) as typeof vs.commands.executeCommand);

		return {
			pickBatches,
			executed,
			runAction: async (label: string) => {
				nextPickLabel = label;
				await vs.commands.executeCommand("dart.pubStatus.actions");
			},
		};
	}

	it("routes quick pick actions to the correct commands", async () => {
		await pubStatusItem().refresh();
		const { pickBatches, executed, runAction } = stubActionPickers();

		await runAction("Run 'pub get'");
		const getCall = executed.find((e) => e.command === "dart.getPackages");
		assert.ok(getCall, "expected dart.getPackages to be executed");
		// Out-of-sync projects should be passed directly rather than showing
		// the project picker.
		assert.ok(Array.isArray(getCall.args[0]) && (getCall.args[0] as unknown[]).length > 0);

		await runAction("Run 'pub upgrade'");
		const upgradeCall = executed.find((e) => e.command === "dart.upgradePackages");
		assert.ok(upgradeCall, "expected dart.upgradePackages to be executed");
		// No upgrades are recommended in this workspace, so it delegates to the
		// project picker by passing undefined.
		assert.equal(upgradeCall.args[0], undefined);

		await runAction("Run 'pub outdated'");
		const outdatedCall = executed.find((e) => e.command === "dart.listOutdatedPackages");
		assert.ok(outdatedCall, "expected dart.listOutdatedPackages to be executed");
		assert.equal(outdatedCall.args[0], undefined);

		// The base ordering offers "pub get" first when no upgrade is warranted.
		const labels = pickBatches[pickBatches.length - 1].map((p) => p.label);
		assert.deepStrictEqual(labels.slice(0, 3), ["Run 'pub get'", "Run 'pub upgrade'", "Run 'pub outdated'"]);
		assert.ok(labels.includes("Show out-of-sync details"));
		assert.ok(labels.includes("Dismiss warning"));
	});

	it("shows out-of-sync details in the 'Pub Status' output channel", async () => {
		await pubStatusItem().refresh();
		const { runAction } = stubActionPickers();
		const channel = privateApi.getOutputChannel("Pub Status");
		const appendLine = sb.spy(channel, "appendLine");

		await runAction("Show out-of-sync details");
		assert.ok(
			appendLine.args.some((args) => typeof args[0] === "string" && /Out of sync|Upgrade recommended/.test(args[0])),
			"expected out-of-sync details to be written to the channel",
		);
	});

	it("places 'pub upgrade' first when an SDK upgrade is recommended", async () => {
		const workspaceRoot = fsPath(vs.workspace.workspaceFolders![0].uri);
		const tempRoot = path.join(workspaceRoot, "temp", `pub_status_upgrade_${Date.now()}`);
		defer("clean up temp project", () => tryDelete(tempRoot));

		// A project whose package_config was generated by an older SDK major.minor
		// reports UPGRADE.
		const project = path.join(tempRoot, "proj");
		fs.mkdirSync(path.join(project, ".dart_tool"), { recursive: true });
		fs.writeFileSync(path.join(project, "pubspec.yaml"), "name: proj\ndependencies:\n  collection: any\n");
		fs.writeFileSync(path.join(project, ".dart_tool", "package_config.json"), JSON.stringify({
			configVersion: 2,
			packages: [],
			generated: "2020-01-01T00:00:00.000Z",
			generator: "pub",
			generatorVersion: "1.0.0",
		}));

		// The project folder search is cached; clear it so the new project is found.
		privateApi.clearCaches();
		await pubStatusItem().refresh();
		const item = languageStatusItem();
		assert.equal(item.text, "Pub: Upgrade recommended");
		assert.equal(item.severity, vs.LanguageStatusSeverity.Warning);

		const { pickBatches, executed, runAction } = stubActionPickers();
		await runAction("Run 'pub upgrade'");

		const labels = pickBatches[pickBatches.length - 1].map((p) => p.label);
		assert.equal(labels[0], "Run 'pub upgrade'");
		const upgradeCall = executed.find((e) => e.command === "dart.upgradePackages");
		assert.ok(upgradeCall);
		// The upgrade should target only the project that warrants it.
		const uris = upgradeCall.args[0] as vs.Uri[];
		assert.equal(uris.length, 1);
		assert.equal(fsPath(uris[0]), project);
	});

	it("dismisses the warning until the next pubspec change", async () => {
		// Ensure the warning state is showing first.
		pubStatusItem().notifyPubspecChanged();
		await waitFor(() => languageStatusItem().severity === vs.LanguageStatusSeverity.Warning, 100, 10000);
		assert.equal(languageStatusItem().severity, vs.LanguageStatusSeverity.Warning);

		const { runAction } = stubActionPickers();
		await runAction("Dismiss warning");
		assert.equal(languageStatusItem().severity, vs.LanguageStatusSeverity.Information);

		// A pubspec change resets the dismissal.
		pubStatusItem().notifyPubspecChanged();
		await waitFor(() => languageStatusItem().severity === vs.LanguageStatusSeverity.Warning, 100, 10000);
		assert.equal(languageStatusItem().severity, vs.LanguageStatusSeverity.Warning);
	});
});
