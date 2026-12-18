import { strict as assert } from "assert";
import * as vs from "vscode";
import { ExtensionRestartReason } from "../../../shared/constants";
import { activate, defer, privateApi, sb } from "../../helpers";
import { ChildProcessSpawnStub } from "../../mocks/child_process_spawn_stub";

describe("flutter widget preview", () => {
	beforeEach("activate", () => activate());

	it("settles cleanly and warns when the preview server fails to spawn asynchronously", async function () {
		if (!privateApi.flutterCapabilities.supportsWidgetPreviewByDefault)
			this.skip();

		defer("Reload extension", () => vs.commands.executeCommand("_dart.reloadExtension", ExtensionRestartReason.Test));

		ChildProcessSpawnStub.flutterWidgetPreview({ error: Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" }) });
		const showWarning = sb.stub(vs.window, "showWarningMessage").resolves(undefined);

		await vs.commands.executeCommand("flutter.showWidgetPreview");

		assert.equal(showWarning.calledOnce, true);
		assert.ok((showWarning.firstCall.args[0] as string).includes("Widget Preview server process terminated"));
	});
});
