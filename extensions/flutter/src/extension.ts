import * as vs from "vscode";
import { dartCodeExtensionIdentifier } from "../../../src/shared/constants";
import { PublicDartExtensionApi } from "../../../src/shared/vscode/extension_api";
import { SdkCommands } from "./commands/sdk";

export async function activate(context: vs.ExtensionContext): Promise<void> {
	// Ensure we have a Dart extension.
	const dartExt = vs.extensions.getExtension<PublicDartExtensionApi | undefined>(dartCodeExtensionIdentifier);
	if (!dartExt) {
		// This should not happen since the Flutter extension has a dependency on the Dart one
		// but just in case, we'd like to give a useful error message.
		throw new Error("The Dart extension is not installed, Flutter extension is unable to activate.");
	}
	await dartExt.activate();

	if (!dartExt.exports) {
		console.error("The Dart extension did not provide an exported API. Maybe it failed to activate or is not the latest version?");
		return;
	}

	// Register SDK commands.
	new SdkCommands(context, dartExt.exports);
}
