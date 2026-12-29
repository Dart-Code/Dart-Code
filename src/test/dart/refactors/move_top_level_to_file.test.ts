import * as path from "path";
import * as vs from "vscode";
import { fsPath } from "../../../shared/utils/fs";
import { activate, defer, ensureFileContent, ensureTestContent, executeCodeAction, helloWorldFolder, privateApi, rangeOf, sb, setTestContent, tryDelete } from "../../helpers";

describe("move top level to file refactor", () => {

	beforeEach("activate", () => activate());

	describe("without interactive forms", () => {
		beforeEach(function () {
			// TODO(dantup): this is never the case so consider just removing these tests.
			if (privateApi.dartCapabilities.supportsInteractiveForms)
				this.skip();
		});

		it("can move a simple class", async () => {
			const newFile = vs.Uri.file(path.join(fsPath(helloWorldFolder), "lib/my_new_class.dart"));
			defer("Delete moved file", () => tryDelete(newFile));
			const showSaveDialog = sb.stub(vs.window, "showSaveDialog");
			showSaveDialog.resolves(newFile);

			await setTestContent(`
class A {}

class B {}

class C {}
		`);

			await executeCodeAction({ title: "Move 'B' to file" }, rangeOf("class |B|"));

			await ensureTestContent(`
class A {}

class C {}
		`);
			await ensureFileContent(newFile, `
class B {}
		`);
		});
	});

	describe("with interactive forms", () => {
		beforeEach(function () {
			if (!privateApi.dartCapabilities.supportsInteractiveForms)
				this.skip();
		});

		it("can move a simple class", async () => {
			// Stub the quick-pick to select the "Create New File" option.
			// eslint-disable-next-line @typescript-eslint/require-await -- Keep exceptions async.
			sb.stub(vs.window, "showQuickPick").callsFake(async (items: vs.QuickPickItem[]) => {
				const expectedLabel = "Create New File";
				const selection = items.find((item) => item.label.includes(expectedLabel));
				if (!selection)
					throw new Error(`Did not find QuickPick entry ${expectedLabel} in: ${items.map((item) => `"${item.label}"`).join(", ")}`);
				return selection;
			});

			// Stub the save dialog to return a new URI.
			const newFile = vs.Uri.file(path.join(fsPath(helloWorldFolder), "lib/my_new_class.dart"));
			defer("Delete moved file", () => tryDelete(newFile));
			const showSaveDialog = sb.stub(vs.window, "showSaveDialog");
			showSaveDialog.resolves(newFile);

			await setTestContent(`
class A {}

class B {}

class C {}
		`);

			await executeCodeAction({ title: "Move 'B' to file" }, rangeOf("class |B|"));

			await ensureTestContent(`
class A {}

class C {}
		`);
			await ensureFileContent(newFile, `
class B {}
		`);
		});
	});
});
