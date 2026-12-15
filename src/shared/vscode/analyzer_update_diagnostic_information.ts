import { ConfigurationChangeEvent, workspace } from "vscode";
import { ClientCapabilities, FeatureState, RequestType, StaticFeature } from "vscode-languageclient";
import { LanguageClient } from "vscode-languageclient/node";
import { IAmDisposable, Logger } from "../interfaces";
import { disposeAll } from "../utils";
import { hostKind } from "./utils";

const interestingSettings: Record<string, string[]> = {
	dart: [
		"onlyAnalyzeProjectsWithOpenFiles",
	],
	editor: [
		"formatOnSave",
		"formatOnPaste",
		"formatOnType",
		"codeActionsOnSave",
	],
};

export class AnalyzerUpdateDiagnosticInformationFeature implements IAmDisposable {
	private disposables: IAmDisposable[] = [];
	private isSupported = false;

	constructor(private readonly logger: Logger, private readonly client: LanguageClient) { }

	public get feature(): StaticFeature {
		return {
			clear: () => {
				// Called by LanguageClient when the server stops or restarts.
				this.isSupported = false;
				disposeAll(this.disposables);
			},
			fillClientCapabilities(_capabilities: ClientCapabilities) { },
			getState(): FeatureState {
				return { kind: "static" };
			},
			initialize: (serverCapabilities) => {
				// Called by LanguageClient on every server initialization (including automatic restarts).
				const experimental = serverCapabilities.experimental as { updateDiagnosticInformation?: boolean } | undefined;
				this.isSupported = !!experimental?.updateDiagnosticInformation;
				if (this.isSupported) {
					this.disposables.push(workspace.onDidChangeConfiguration((e) => this.updateDiagnosticInformationIfRelevantConfigChanged(e)));
					void this.updateDiagnosticInformationIfSupported();
				}
			},
		};
	}

	private async updateDiagnosticInformationIfRelevantConfigChanged(e: ConfigurationChangeEvent) {
		if (!this.isSupported)
			return;

		const sections = Object.keys(interestingSettings);
		const folders = workspace.workspaceFolders ?? [];
		const affected = sections.some((section) =>
			e.affectsConfiguration(section, { languageId: "dart" })
			|| folders.some((folder) => e.affectsConfiguration(section, { uri: folder.uri, languageId: "dart" })),
		);

		if (affected)
			await this.updateDiagnosticInformationIfSupported();
	}

	public async updateDiagnosticInformationIfSupported(): Promise<void> {
		if (!this.isSupported)
			return;

		try {
			const diagnosticInfo = {
				hostKind,
				settings: this.getInterestingSettings(),
			};
			return await this.client.sendRequest(UpdateDiagnosticInformationRequest.type, diagnosticInfo);
		} catch (error) {
			this.logger.warn(`Failed to update diagnostic information on the server: ${String(error)}`);
		}
	}

	private getInterestingSettings(): Record<string, Record<string, unknown>> {
		const results: Record<string, Record<string, unknown>> = {};
		const settingEntries = Object.entries(interestingSettings);

		for (const [section, settings] of settingEntries) {
			const c = workspace.getConfiguration(section, { languageId: "dart" });
			for (const setting of settings) {
				const v = c.get(setting);
				if (v !== undefined) {
					results.global ??= {};
					results.global[`${section}.${setting}`] = v;
				}
			}
		}

		for (const [i, folder] of (workspace.workspaceFolders ?? []).entries()) {
			for (const [section, settings] of settingEntries) {
				const c = workspace.getConfiguration(section, { uri: folder.uri, languageId: "dart" });
				for (const setting of settings) {
					const vs = c.inspect(setting);
					const v = vs?.workspaceFolderLanguageValue ?? vs?.workspaceFolderValue;
					if (v === undefined)
						continue;

					const key = `${section}.${setting}`;
					if (JSON.stringify(v) !== JSON.stringify(results.global?.[key])) {
						results[`folder_${i}`] ??= {};
						results[`folder_${i}`][key] = v;
					}
				}
			}
		}

		return results;
	}

	public dispose(): void {
		disposeAll(this.disposables);
	}
}

export class UpdateDiagnosticInformationRequest {
	public static type = new RequestType<object, void, void>("dart/updateDiagnosticInformation");
}
