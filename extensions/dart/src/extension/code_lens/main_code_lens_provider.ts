import * as path from "path";
import { CancellationToken, CodeLens, CodeLensProvider, Event, EventEmitter, TextDocument } from "vscode";
import { Outline } from "../../../../../src/shared/analysis/lsp/custom_protocol";
import { IAmDisposable, Logger } from "../../../../../src/shared/interfaces";
import { disposeAll } from "../../../../../src/shared/utils";
import { fsPath } from "../../../../../src/shared/utils/fs";
import { positionsEqual } from "../../../../../src/shared/utils/positions";
import { getTemplatedLaunchConfigs } from "../../../../../src/shared/vscode/debugger";
import { lspToRange } from "../../../../../src/shared/vscode/utils";
import { LspAnalyzer } from "../analysis/analyzer";
import { extensionApiModel } from "../api/extension_api";
import { isInsideFlutterProject, isTestFile } from "../utils";

export class MainCodeLensProvider implements CodeLensProvider, IAmDisposable {
	private disposables: IAmDisposable[] = [];
	private onDidChangeCodeLensesEmitter: EventEmitter<void> = new EventEmitter<void>();
	public readonly onDidChangeCodeLenses: Event<void> = this.onDidChangeCodeLensesEmitter.event;

	constructor(private readonly logger: Logger, private readonly analyzer: LspAnalyzer) {
		this.disposables.push(this.analyzer.fileTracker.onOutline(() => {
			this.onDidChangeCodeLensesEmitter.fire();
		}));
		this.disposables.push(extensionApiModel.codeLensSuppressions.onDidChange(() => this.onDidChangeCodeLensesEmitter.fire()));
	}

	public async provideCodeLenses(document: TextDocument, token: CancellationToken): Promise<CodeLens[] | undefined> {
		// Check if main code lenses are suppressed for this document
		const suppressions = extensionApiModel.codeLensSuppressions.getOverrides(document.uri);
		if (suppressions.main) {
			return undefined;
		}

		// Without version numbers, the best we have to tell if an outline is likely correct or stale is
		// if its end position matches the document exactly.
		const filename = path.basename(fsPath(document.uri));
		const outline = await this.analyzer.fileTracker.waitForOutline(document, token);
		if (!outline)
			this.logger.info(`Failed to get outline for ${filename}, so unable to provide main CodeLens`);
		else {
			// Compare positions rather than `document.offsetAt(...)`, which clamps positions past EOF.
			const expectedEnd = document.positionAt(document.getText().length);
			if (!positionsEqual(outline.range.end, expectedEnd))
				this.logger.info(`Outline for ${filename} ends at ${outline.range.end.line}:${outline.range.end.character} but expected ${expectedEnd.line}:${expectedEnd.character}, so main CodeLens may be stale`);
		}
		if (!outline?.children?.length)
			return;

		const fileType = isTestFile(fsPath(document.uri)) ? "test-file" : "file";
		const templates = getTemplatedLaunchConfigs(document.uri, fileType);
		const templatesHaveRun = !!templates.find((t) => t.name === "Run");
		const templatesHaveDebug = !!templates.find((t) => t.name === "Debug");
		const templatesHaveProfile = !!templates.find((t) => t.name === "Profile");

		const mainFunction = outline.children?.find((o) => o.element.name === "main");
		if (!mainFunction)
			return;

		const results: CodeLens[] = [];
		if (!templatesHaveRun)
			results.push(this.createCodeLens(document, mainFunction, "Run", false));
		if (!templatesHaveDebug)
			results.push(this.createCodeLens(document, mainFunction, "Debug", true));
		if (fileType === "file" && !templatesHaveProfile && isInsideFlutterProject(document.uri))
			results.push(this.createCodeLens(document, mainFunction, "Profile", false, { flutterMode: "profile", openDevTools: "performance" }));
		return results.concat(templates.map((t) => this.createCodeLens(document, mainFunction, t.name, !t.noDebug, t)));
	}

	private createCodeLens(document: TextDocument, mainFunction: Outline, name: string, debug: boolean, template?: Record<string, unknown>): CodeLens {
		return new CodeLens(
			lspToRange(mainFunction.codeRange),
			{
				arguments: [{ resource: document.uri, launchTemplate: template }],
				command: debug ? "dart.startDebugging" : "dart.startWithoutDebugging",
				title: name,
			}
		);
	}

	public dispose(): void {
		disposeAll(this.disposables);
	}
}
