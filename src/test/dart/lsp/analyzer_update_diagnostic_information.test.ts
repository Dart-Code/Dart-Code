import { strict as assert } from "assert";
import * as sinon from "sinon";
import * as vs from "vscode";
import { ServerCapabilities } from "vscode-languageclient";
import { LanguageClient } from "vscode-languageclient/node";
import { BufferedLogger } from "../../../shared/utils";
import { AnalyzerUpdateDiagnosticInformationFeature, UpdateDiagnosticInformationRequest } from "../../../shared/vscode/analyzer_update_diagnostic_information";
import { defer, sb, waitForResult } from "../../helpers";

interface DiagnosticInfoPayload {
	hostKind: string | undefined;
	settings: Record<string, Record<string, unknown>>;
}

type FolderConfigValues = Record<string, Record<string, { workspaceFolderValue?: unknown; workspaceFolderLanguageValue?: unknown }>>;

interface ConfigValues {
	global?: Record<string, Record<string, unknown>>;
	folders?: Map<string, FolderConfigValues>;
}

describe("AnalyzerUpdateDiagnosticInformationFeature", () => {
	function createFeature(rejectWith?: Error) {
		const logger = new BufferedLogger();
		const warnSpy = sb.spy(logger, "warn");
		const sendRequest = rejectWith ? sb.stub().rejects(rejectWith) : sb.stub().resolves(undefined);
		const client = { sendRequest } as unknown as LanguageClient;
		const feature = new AnalyzerUpdateDiagnosticInformationFeature(logger, client);
		defer("Dispose diagnostic information feature", () => feature.dispose());
		return { feature, logger, warnSpy, sendRequest };
	}

	function stubConfiguration(values: ConfigValues) {
		sb.stub(vs.workspace, "getConfiguration").callsFake((section?: string, scope?: vs.ConfigurationScope | null) => {
			const scopeUri = scope && typeof scope === "object" && "uri" in scope ? scope.uri : undefined;
			const sectionName = section ?? "";
			return {
				get: (key: string) => values.global?.[sectionName]?.[key],
				inspect: (key: string) => scopeUri
					? values.folders?.get(scopeUri.toString())?.[sectionName]?.[key]
					: undefined,
			} as unknown as vs.WorkspaceConfiguration;
		});
	}

	function makeWorkspaceFolder(index: number, folderPath: string): vs.WorkspaceFolder {
		return {
			index,
			name: `folder_${index}`,
			uri: vs.Uri.file(folderPath),
		};
	}

	function getSentPayload(sendRequest: sinon.SinonStub, callIndex = 0): DiagnosticInfoPayload {
		return sendRequest.getCall(callIndex).args[1] as DiagnosticInfoPayload;
	}

	it("collects global settings and only distinct workspace folder overrides", async () => {
		const folder0 = makeWorkspaceFolder(0, "/workspace/folder0");
		const folder1 = makeWorkspaceFolder(1, "/workspace/folder1");
		const folder2 = makeWorkspaceFolder(2, "/workspace/folder2");
		sb.stub(vs.workspace, "workspaceFolders").value([folder0, folder1, folder2]);

		stubConfiguration({
			global: {
				dart: {
					onlyAnalyzeProjectsWithOpenFiles: false,
				},
				editor: {
					formatOnSave: true,
					codeActionsOnSave: { "source.fixAll": "explicit" },
				},
			},
			folders: new Map<string, FolderConfigValues>([
				// folder0 matches global values exactly (including object value) -> omitted completely.
				[folder0.uri.toString(), {
					dart: {
						onlyAnalyzeProjectsWithOpenFiles: { workspaceFolderValue: false },
					},
					editor: {
						codeActionsOnSave: { workspaceFolderValue: { "source.fixAll": "explicit" } },
					},
				}],
				// folder1 overrides language-specific value over folder value and overrides a setting not set globally.
				[folder1.uri.toString(), {
					dart: {
						onlyAnalyzeProjectsWithOpenFiles: {
							workspaceFolderValue: false,
							workspaceFolderLanguageValue: true,
						},
					},
					editor: {
						formatOnPaste: { workspaceFolderValue: true },
					},
				}],
				// folder2 overrides object value.
				[folder2.uri.toString(), {
					editor: {
						codeActionsOnSave: { workspaceFolderValue: { "source.organizeImports": "always" } },
					},
				}],
			]),
		});

		const { feature, sendRequest } = createFeature();
		feature.feature.initialize({ experimental: { updateDiagnosticInformation: true } } as ServerCapabilities, undefined);
		await waitForResult(() => sendRequest.calledOnce);

		assert.ok(sendRequest.firstCall.calledWith(UpdateDiagnosticInformationRequest.type, sinon.match.object));
		assert.deepEqual(getSentPayload(sendRequest).settings, {
			global: {
				"dart.onlyAnalyzeProjectsWithOpenFiles": false,
				"editor.formatOnSave": true,
				"editor.codeActionsOnSave": { "source.fixAll": "explicit" },
			},
			["folder_1"]: {
				"dart.onlyAnalyzeProjectsWithOpenFiles": true,
				"editor.formatOnPaste": true,
			},
			["folder_2"]: {
				"editor.codeActionsOnSave": { "source.organizeImports": "always" },
			},
		});
	});

	it("collects workspace folder overrides when no global settings are defined", async () => {
		const folder0 = makeWorkspaceFolder(0, "/workspace/folder0");
		sb.stub(vs.workspace, "workspaceFolders").value([folder0]);

		stubConfiguration({
			folders: new Map<string, FolderConfigValues>([
				[folder0.uri.toString(), {
					editor: {
						formatOnType: { workspaceFolderValue: true },
					},
				}],
			]),
		});

		const { feature, sendRequest } = createFeature();
		feature.feature.initialize({ experimental: { updateDiagnosticInformation: true } } as ServerCapabilities, undefined);
		await waitForResult(() => sendRequest.calledOnce);

		assert.deepEqual(getSentPayload(sendRequest).settings, {
			["folder_0"]: {
				"editor.formatOnType": true,
			},
		});
	});

	it("updates on relevant global or folder configuration changes and stops after clear", async () => {
		const folder0 = makeWorkspaceFolder(0, "/workspace/folder0");
		sb.stub(vs.workspace, "workspaceFolders").value([folder0]);
		stubConfiguration({});

		const configEmitter = new vs.EventEmitter<vs.ConfigurationChangeEvent>();
		defer("Dispose config change emitter", () => configEmitter.dispose());
		sb.stub(vs.workspace, "onDidChangeConfiguration").callsFake(configEmitter.event);

		const { feature, sendRequest } = createFeature();
		const lspFeature = feature.feature;
		lspFeature.initialize({ experimental: { updateDiagnosticInformation: true } } as ServerCapabilities, undefined);
		await waitForResult(() => sendRequest.callCount === 1);

		// Unrelated configuration change should not trigger a request.
		configEmitter.fire({
			affectsConfiguration: () => false,
		});
		await feature.updateDiagnosticInformationIfSupported();
		assert.equal(sendRequest.callCount, 2);

		// Global Dart section change triggers a request.
		configEmitter.fire({
			affectsConfiguration: (section, scope) =>
				section === "dart" && scope !== undefined && typeof scope === "object" && !("uri" in scope) && "languageId" in scope && scope.languageId === "dart",
		});
		await waitForResult(() => sendRequest.callCount === 3);

		// Workspace folder editor section change triggers a request.
		configEmitter.fire({
			affectsConfiguration: (section, scope) =>
				section === "editor" && scope !== undefined && typeof scope === "object" && "uri" in scope && scope.uri?.toString() === folder0.uri.toString() && "languageId" in scope && scope.languageId === "dart",
		});
		await waitForResult(() => sendRequest.callCount === 4);

		// After clear(), config changes and direct calls must no longer send requests.
		lspFeature.clear();
		configEmitter.fire({
			affectsConfiguration: () => true,
		});
		await feature.updateDiagnosticInformationIfSupported();
		assert.equal(sendRequest.callCount, 4);
	});

	it("logs a warning without throwing when sendRequest rejects", async () => {
		sb.stub(vs.workspace, "workspaceFolders").value(undefined);
		stubConfiguration({});

		const { feature, warnSpy } = createFeature(new Error("boom"));
		feature.feature.initialize({ experimental: { updateDiagnosticInformation: true } } as ServerCapabilities, undefined);
		await waitForResult(() => warnSpy.calledOnce);

		assert.ok(String(warnSpy.firstCall.args[0]).includes("boom"));
	});
});
