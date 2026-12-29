import { strict as assert } from "assert";
import * as vs from "vscode";
import { DebuggerType } from "../../../shared/enums";
import { startFakeDebugSession } from "../../debug_helpers";
import { activate, currentDoc, deferUntilLast, delay, openFile, setConfigForTest, setTestContent } from "../../helpers";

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
	 * Captures the original contents of `doc` and schedules a deferred restore via
	 * the editor so saving does not dirty the tracked fixture or race with
	 * out-of-band disk writes.
	 */
	function deferRestoreFixtureFile(doc: vs.TextDocument): void {
		const originalContent = doc.getText();
		// Use deferUntilLast so setConfigForTest() and fake debug session cleanup run first.
		deferUntilLast("Restore fixture file", async () => {
			const editor = vs.window.activeTextEditor?.document === doc
				? vs.window.activeTextEditor
				: await openFile(doc.uri);
			if (editor.document.getText() !== originalContent) {
				const all = new vs.Range(
					editor.document.positionAt(0),
					editor.document.positionAt(editor.document.getText().length),
				);
				await editor.edit((eb) => eb.replace(all, originalContent));
				await editor.document.save();
			}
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
