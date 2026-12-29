import { strict as assert } from "assert";
import * as fs from "fs";
import * as vs from "vscode";
import { DebuggerType } from "../../../shared/enums";
import { fsPath } from "../../../shared/utils/fs";
import { startFakeDebugSession } from "../../debug_helpers";
import { activate, currentDoc, defer, delay, openFile, setConfigForTest, setTestContent } from "../../helpers";

describe("hot reloads on save", () => {
	beforeEach("activate emptyFile", () => activate());

	function startSession(debuggerType: DebuggerType, hasStarted = true) {
		return startFakeDebugSession({
			debuggerType,
			hasStarted,
			id: "foo",
			name: "Fake Debug Session (hot reloads on save tests)",
		});
	}

	/**
	 * Captures the original contents of `doc` on disk and registers a deferred
	 * restore plus editor revert so saving does not dirty the tracked fixture.
	 */
	function deferRestoreFixtureFile(doc: vs.TextDocument): void {
		const filePath = fsPath(doc.uri);
		const originalContent = fs.readFileSync(filePath);
		defer("Restore fixture file", async () => {
			fs.writeFileSync(filePath, originalContent);
			if (vs.window.activeTextEditor?.document !== doc)
				await openFile(doc.uri);
			await vs.commands.executeCommand("workbench.action.files.revert");
		});
	}

	it("for Dart", async () => {
		await setConfigForTest("dart", "hotReloadOnSave", "manual");
		await setConfigForTest("dart", "flutterHotReloadOnSave", "never");

		const session = startSession(DebuggerType.Dart);

		const doc = currentDoc();
		deferRestoreFixtureFile(doc);
		await setTestContent(doc.getText() + "// 1 ");

		assert.equal(session.hotReloadCount, 0);
		await doc.save();
		await delay(400); // Dart has 200ms debounce
		assert.equal(session.hotReloadCount, 1);
	});

	it("for Flutter", async () => {
		await setConfigForTest("dart", "hotReloadOnSave", "never");
		await setConfigForTest("dart", "flutterHotReloadOnSave", "manual");

		const session = startSession(DebuggerType.Flutter);

		const doc = currentDoc();
		deferRestoreFixtureFile(doc);
		await setTestContent(doc.getText() + "// 1 ");

		assert.equal(session.hotReloadCount, 0);
		await doc.save();
		await delay(210); // Flutter has 10ms debounce
		assert.equal(session.hotReloadCount, 1);
	});

	it("for Flutter is skipped if app not started", async () => {
		await setConfigForTest("dart", "hotReloadOnSave", "never");
		await setConfigForTest("dart", "flutterHotReloadOnSave", "manual");

		const session = startSession(DebuggerType.Flutter, false);

		const doc = currentDoc();
		deferRestoreFixtureFile(doc);
		await setTestContent(doc.getText() + "// 1 ");

		assert.equal(session.hotReloadCount, 0);
		await doc.save();
		await delay(210); // Flutter has 10ms debounce
		assert.equal(session.hotReloadCount, 0); // No reload, we didn't set appStarted
	});
});
