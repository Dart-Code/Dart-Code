import { strict as assert } from "assert";
import * as sinon from "sinon";
import * as vs from "vscode";
import { noThanksAction } from "../../../shared/constants";
import { activate, ext, privateApi, sb } from "../../helpers";

describe("devtools extensions recommendations", () => {
	beforeEach("activate", () => activate());

	beforeEach("skip if not supported", async function () {
		if (!privateApi.dartCapabilities.supportsDevToolsVsCodeExtensions)
			this.skip();

		await privateApi.context.profileState.clear();
	});

	it("prompts and installs", async () => {
		const executeCommand = sb.stub(vs.commands, "executeCommand").callThrough();
		const installExtension = executeCommand.withArgs("workbench.extensions.installExtension", sinon.match.any).resolves();

		const installExtensionPrompt = sb.stub(vs.window, "showInformationMessage")
			.withArgs("A third-party extension is available for package:my_package", sinon.match.any, sinon.match.any)
			.resolves("Install/Enable ms-vscode.hexeditor");

		await privateApi.devTools.start();
		await privateApi.devTools.promptForExtensionRecommendations();

		// Ensure we were prompted.
		assert.equal(installExtensionPrompt.calledOnce, true);
		// Ensure we tried to install the extension.
		assert.equal(installExtension.calledOnce, true);
	});

	it("prompts and does not install", async () => {
		const executeCommand = sb.stub(vs.commands, "executeCommand").callThrough();
		const installExtension = executeCommand.withArgs("workbench.extensions.installExtension", sinon.match.any).resolves();

		const installExtensionPrompt = sb.stub(vs.window, "showInformationMessage")
			.withArgs("A third-party extension is available for package:my_package", sinon.match.any, sinon.match.any)
			.resolves(noThanksAction);

		await privateApi.devTools.start();
		await privateApi.devTools.promptForExtensionRecommendations();

		// Ensure we were prompted.
		assert.equal(installExtensionPrompt.calledOnce, true);
		// Ensure we did not try to install the extension.
		assert.equal(installExtension.called, false);
	});

	it("does not prompt again after an extension recommendation is ignored", async () => {
		const executeCommand = sb.stub(vs.commands, "executeCommand").callThrough();
		const installExtension = executeCommand.withArgs("workbench.extensions.installExtension", sinon.match.any).resolves();

		const installExtensionPrompt = sb.stub(vs.window, "showInformationMessage")
			.withArgs("A third-party extension is available for package:my_package", sinon.match.any, sinon.match.any)
			.resolves(noThanksAction);

		await privateApi.devTools.start();
		await privateApi.devTools.promptForExtensionRecommendations();

		assert.equal(installExtensionPrompt.calledOnce, true);
		assert.deepEqual(privateApi.context.profileState.getIgnoredExtensionRecommendationIdentifiers(), ["ms-vscode.hexeditor"]);
		assert.equal(installExtension.called, false);

		await privateApi.devTools.promptForExtensionRecommendations();

		assert.equal(installExtensionPrompt.calledOnce, true);
		assert.equal(installExtension.called, false);

		// Matching ignores leading/trailing whitespace and case.
		await privateApi.context.profileState.clear();
		privateApi.context.profileState.ignoreExtensionRecommendation("  MS-VSCODE.HEXEDITOR  ");
		installExtensionPrompt.resetHistory();

		await privateApi.devTools.promptForExtensionRecommendations();

		assert.equal(installExtensionPrompt.called, false);
		assert.equal(installExtension.called, false);
	});

	it("does not prompt when the recommended extension is already installed", async () => {
		const executeCommand = sb.stub(vs.commands, "executeCommand").callThrough();
		const installExtension = executeCommand.withArgs("workbench.extensions.installExtension", sinon.match.any).resolves();

		const installExtensionPrompt = sb.stub(vs.window, "showInformationMessage")
			.withArgs("A third-party extension is available for package:my_package", sinon.match.any, sinon.match.any)
			.resolves("Install/Enable ms-vscode.hexeditor");

		sb.stub(vs.extensions, "getExtension").callThrough().withArgs("ms-vscode.hexeditor").returns(ext);

		await privateApi.devTools.start();
		await privateApi.devTools.promptForExtensionRecommendations();

		assert.equal(installExtensionPrompt.called, false);
		assert.equal(installExtension.called, false);
	});
});
