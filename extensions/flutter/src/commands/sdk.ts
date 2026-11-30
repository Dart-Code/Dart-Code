import * as vs from "vscode";
import { PublicDartExtensionApi } from "../../../../src/shared/vscode/extension_api";

export class SdkCommands {
	constructor(context: vs.ExtensionContext, private dartExtensionApi: PublicDartExtensionApi) {

		// context.subscriptions.push(vs.commands.registerCommand("flutter.createSampleProject",
		// 	(_) => this.runFunctionIfSupported(dartExtensionApi.flutterCreateSampleProject)));
	}

	private async runFunctionIfSupported<T>(f: () => Promise<T>): Promise<T | undefined> {
		if (!f) {
			this.showApiMismatchError();
			return undefined;
		}

		return await f();
	}

	private showApiMismatchError(): void {
		void vs.window.showErrorMessage("The installed version of the Dart extension does not support this feature.");
	}
}
