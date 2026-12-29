import { strict as assert } from "assert";
import * as fs from "fs";
import * as vs from "vscode";
import { versionIsAtLeast } from "../../../shared/utils";
import { fsPath } from "../../../shared/utils/fs";
import { activate, currentDoc, defer, emptyFile, ensureTestContent, getCodeActions, helloWorldCreateMethodClassAFile, helloWorldCreateMethodClassBFile, missingFile, openFile, privateApi, rangeOf, setTestContent, tryDelete, uncommentTestFile, waitForNextAnalysis } from "../../helpers";

describe("fix_code_action_provider", () => {
	beforeEach("activate", () => activate());

	it("modifies correct file when single edit is not in the original file", async () => {
		defer("Revert modified class A file", async () => {
			const doc = vs.workspace.textDocuments.find((d) => d.uri.scheme === "file" && fsPath(d.uri) === fsPath(helloWorldCreateMethodClassAFile));
			if (doc?.isDirty) {
				if (vs.window.activeTextEditor?.document !== doc)
					await openFile(doc.uri);
				await vs.commands.executeCommand("workbench.action.files.revert");
			}
		});
		await openFile(helloWorldCreateMethodClassBFile);
		await waitForNextAnalysis(() => uncommentTestFile());
		const fixResults = await vs.commands.executeCommand<vs.CodeAction[]>("vscode.executeCodeActionProvider", currentDoc().uri, rangeOf("createNon||ExistentMethod"));
		assert.ok(fixResults);
		assert.ok(fixResults.length);

		const createMethodFix = fixResults.find((r) => r.title.includes("Create method 'createNonExistentMethod'"));
		assert.ok(createMethodFix);

		if (createMethodFix.edit)
			await vs.workspace.applyEdit(createMethodFix.edit);
		if (createMethodFix.command)
			await (vs.commands.executeCommand(createMethodFix.command.command, ...createMethodFix.command.arguments ?? [])); // eslint-disable-line @typescript-eslint/no-unsafe-argument

		const fileA = await openFile(helloWorldCreateMethodClassAFile);
		const fileB = await openFile(helloWorldCreateMethodClassBFile);

		assert.notEqual(fileA.document.getText().indexOf("void createNonExistentMethod()"), -1, "Edit did not appear in file A");
		assert.equal(fileB.document.getText().indexOf("void createNonExistentMethod()"), -1, "Edit unexpectedly appeared in file B");
	});

	it("can create", async () => {
		defer("Remove missing file", () => tryDelete(missingFile));
		await openFile(emptyFile);
		await setTestContent("import 'missing.dart'");
		const fixResults = await vs.commands.executeCommand<vs.CodeAction[]>("vscode.executeCodeActionProvider", currentDoc().uri, rangeOf("|missing.dart|"));
		assert.ok(fixResults);
		assert.ok(fixResults.length);

		const createFileFix = fixResults.find((r) => r.title.includes("Create file 'missing.dart'"));
		assert.ok(createFileFix, "Fix was not found");

		if (createFileFix.edit)
			await vs.workspace.applyEdit(createFileFix.edit);
		if (createFileFix.command)
			await (vs.commands.executeCommand(createFileFix.command.command, ...createFileFix.command.arguments ?? [])); // eslint-disable-line @typescript-eslint/no-unsafe-argument

		assert.ok(fs.existsSync(fsPath(missingFile)));
	});

	it("inserts correct indenting for create_method", async function () {
		await openFile(emptyFile);
		await setTestContent(`
main() {
	missing();
}
		`);
		const fixResults = await vs.commands.executeCommand<vs.CodeAction[]>("vscode.executeCodeActionProvider", currentDoc().uri, rangeOf("|missing()|"));
		assert.ok(fixResults);
		assert.ok(fixResults.length);

		const createFunctionFix = fixResults.find((r) => r.title.includes("Create function 'missing'"));
		assert.ok(createFunctionFix, "Fix was not found");

		// Older servers have simple edit, but newer has snippets.
		if (createFunctionFix.edit) {
			await vs.workspace.applyEdit(createFunctionFix.edit);
		} else if (createFunctionFix.command) {
			await vs.commands.executeCommand(
				createFunctionFix.command.command,
				...createFunctionFix.command.arguments ?? [], // eslint-disable-line @typescript-eslint/no-unsafe-argument
			);
		} else {
			// If there's no edit or command, skip the test. This happens very infrequently and appears to be a VS Code
			// race condition. Rather than failing our test runs, skip.
			// TODO: Remove this when https://github.com/microsoft/vscode/issues/86403 is fixed/responded to.
			this.skip();
		}

		// TODO(dantup): This was failing in 3.12.0-327.4.beta even though it seems like the change was included, so
		//  use a version above that and we'll see how it goes.
		const functionBody = versionIsAtLeast(privateApi.dartCapabilities.version, "3.12.0-328") ? "" : "\n";
		await ensureTestContent(`
main() {
	missing();
}

void missing() {${functionBody}}
		`);
	});

	it("supports adding missing dependencies (root)", async () => {
		await openFile(emptyFile);
		await setTestContent(`import 'package:abc/def.dart';`);

		await getCodeActions({ title: "Add 'abc' to dependencies", requireExactlyOne: true }, rangeOf("pack||age"));
	});

	it("supports adding missing dependencies (nested)", async () => {
		await openFile(emptyFile);
		await setTestContent(`import 'package:abc/def/ghi.dart';`);

		await getCodeActions({ title: "Add 'abc' to dependencies", requireExactlyOne: true }, rangeOf("pack||age"));
	});

	it("deduplicates missing dependency quick fixes across multiple imports in range", async () => {
		await openFile(emptyFile);
		await waitForNextAnalysis(() => setTestContent(`
import 'package:abc/one.dart';
import 'package:abc/two.dart';
import 'package:xyz/three.dart';
		`));

		const fullRange = new vs.Range(currentDoc().positionAt(0), currentDoc().positionAt(currentDoc().getText().length));
		await getCodeActions({ title: "Add 'abc' to dependencies", requireExactlyOne: true }, fullRange);
		await getCodeActions({ title: "Add 'xyz' to dependencies", requireExactlyOne: true }, fullRange);
	});
});
