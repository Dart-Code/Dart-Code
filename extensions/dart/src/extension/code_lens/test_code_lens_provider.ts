import { CancellationToken, CodeLens, TextDocument } from "vscode";
import { Logger } from "../../../../../src/shared/interfaces";
import { flatMap } from "../../../../../src/shared/utils";
import { fsPath } from "../../../../../src/shared/utils/fs";
import { TestOutlineInfo, TestOutlineVisitor } from "../../../../../src/shared/utils/outline";
import { getTemplatedLaunchConfigs } from "../../../../../src/shared/vscode/debugger";
import { lspToRange } from "../../../../../src/shared/vscode/utils";
import { LspAnalyzer } from "../analysis/analyzer";
import { isTestFile } from "../utils";
import { OutlineCodeLensProvider } from "./outline_code_lens_provider";

export class TestCodeLensProvider extends OutlineCodeLensProvider {
	constructor(logger: Logger, analyzer: LspAnalyzer) {
		super(logger, analyzer, "test");
	}

	protected async provideOutlineCodeLenses(document: TextDocument, token: CancellationToken): Promise<CodeLens[] | undefined> {
		// We should only show the CodeLens for projects we know can actually handle `pub run` (for ex. the
		// SDK codebase cannot, and will therefore run all tests when you click them).
		if (!this.analyzer.fileTracker.supportsPackageTest(document.uri))
			return;

		// If we don't consider this a test file, we should also not show links (since we may try to run the
		// app with 'flutter run' instead of 'flutter test' which will fail due to no `-name` argument).
		if (!isTestFile(fsPath(document.uri)))
			return;

		// Without version numbers, the best we have to tell if an outline is likely correct or stale is
		// if its end position matches the document exactly.
		const outline = await this.analyzer.fileTracker.waitForOutlineWithLength(document, token);
		if (!outline?.children?.length)
			return;

		const templates = getTemplatedLaunchConfigs(document.uri, "test");
		const templatesHaveRun = !!templates.find((t) => t.name === "Run");
		const templatesHaveDebug = !!templates.find((t) => t.name === "Debug");

		const visitor = new TestOutlineVisitor(this.logger, fsPath(document.uri));
		visitor.visit(outline);
		return flatMap(
			visitor.tests
				.filter((test) => test.range)
				.map((test) => {
					const results: CodeLens[] = [];
					if (!templatesHaveRun)
						results.push(this.createCodeLens(document, test, "Run", false));
					if (!templatesHaveDebug)
						results.push(this.createCodeLens(document, test, "Debug", true));
					return results.concat(templates.map((t) => this.createCodeLens(document, test, t.name, !t.noDebug, t)));
				}),
			(x) => x,
		);
	}

	private createCodeLens(document: TextDocument, test: TestOutlineInfo, name: string, debug: boolean, template?: { name: string }): CodeLens {
		return new CodeLens(
			lspToRange(test.range),
			{
				arguments: template ? [test, template] : [test],
				command: debug ? "_dart.startDebuggingTestFromOutline" : "_dart.startWithoutDebuggingTestFromOutline",
				title: name,
			}
		);
	}
}
