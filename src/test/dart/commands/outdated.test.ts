import { strict as assert } from "assert";
import * as vs from "vscode";
import { RunProcessResult } from "../../../shared/processes";
import { fsPath } from "../../../shared/utils/fs";
import { activate, captureOutput, closeAllOpenFiles, helloWorldFolder, helloWorldPubspec, sb, setConfigForTest } from "../../helpers";
import { ChildProcessSpawnStub } from "../../mocks/child_process_spawn_stub";

describe("pub outdated", () => {
	beforeEach("activate", () => activate());

	it("does nothing when pub is disabled", async () => {
		await setConfigForTest("dart", "enablePub", false);
		const dartSpawn = ChildProcessSpawnStub.dartPub();
		const flutterSpawn = ChildProcessSpawnStub.flutterPub();
		await vs.commands.executeCommand("dart.listOutdatedPackages", helloWorldPubspec);
		dartSpawn.assertCalls([]);
		flutterSpawn.assertCalls([]);
	});

	it("does nothing when folder selection is cancelled", async () => {
		await closeAllOpenFiles();
		const showQuickPick = sb.stub(vs.window, "showQuickPick").resolves();
		const dartSpawn = ChildProcessSpawnStub.dartPub();
		const flutterSpawn = ChildProcessSpawnStub.flutterPub();
		await vs.commands.executeCommand("dart.listOutdatedPackages");
		assert.equal(showQuickPick.calledOnce, true);
		dartSpawn.assertCalls([]);
		flutterSpawn.assertCalls([]);
	});

	it("runs and prints output", async () => {
		const buffer = captureOutput("dart (package:hello_world)");
		ChildProcessSpawnStub.dartPub({ stdout: "Outdated dependencies\n" });
		const result: RunProcessResult = await vs.commands.executeCommand("pub.outdated");
		assert.equal(result.exitCode, 0);

		const output = buffer.join("").trim();
		assert.equal(output.startsWith(`--\n\n[package:hello_world] dart pub outdated`), true);
		assert.notEqual(output.indexOf("Outdated dependencies"), -1);
		assert.equal(output.endsWith("exit code 0"), true);
	});

	it("runs directly for a provided URI without prompting", async () => {
		const showQuickPick = sb.stub(vs.window, "showQuickPick");
		const spawn = ChildProcessSpawnStub.dartPub({ stdout: "Outdated dependencies\n" });

		const result: RunProcessResult = await vs.commands.executeCommand("dart.listOutdatedPackages", helloWorldFolder);

		assert.equal(result.exitCode, 0);
		assert.equal(showQuickPick.called, false);
		spawn.assertDartCalls([{ cwd: fsPath(helloWorldFolder), args: ["pub", "outdated"] }]);
	});
});
