import * as path from "path";
import { CancellationToken, CodeLens, commands, Range, TextDocument } from "vscode";
import { FlutterSdks, Logger } from "../../../../../src/shared/interfaces";
import { fsPath } from "../../../../../src/shared/utils/fs";
import { ClassOutlineVisitor } from "../../../../../src/shared/utils/outline";
import { envUtils, lspToPosition, lspToRange } from "../../../../../src/shared/vscode/utils";
import { LspAnalyzer } from "../analysis/analyzer";
import { OutlineCodeLensProvider } from "./outline_code_lens_provider";

const dartPadSamplePattern = new RegExp("\\{@tool\\s+dartpad");

export class FlutterDartPadSamplesCodeLensProvider extends OutlineCodeLensProvider {
	private readonly flutterPackagesFolder: string;

	constructor(logger: Logger, analyzer: LspAnalyzer, sdks: FlutterSdks) {
		super(logger, analyzer);

		this.disposables.push(commands.registerCommand("_dart.openDartPadSample", async (sample: DartPadSampleInfo) => {
			// Link down to first code snippet.
			const fragment = `#${sample.libraryName}.${sample.className}.1`;
			const suffix = sample.elementKind === "MIXIN"
				? "mixin"
				: sample.elementKind === "EXTENSION"
					? "extension-type"
					: "class";
			const url = `https://api.flutter.dev/flutter/${sample.libraryName}/${sample.className}-${suffix}.html${fragment}`;
			await envUtils.openInBrowser(url);
		}));

		this.flutterPackagesFolder = path.join(sdks.flutter, "packages/flutter/lib/src/").toLowerCase();
	}

	protected async provideOutlineCodeLenses(document: TextDocument, token: CancellationToken): Promise<CodeLens[] | undefined> {
		// Ensure this file is a Flutter package file.
		const filePath = fsPath(document.uri);
		if (!filePath.toLowerCase().startsWith(this.flutterPackagesFolder))
			return;

		// Without version numbers, the best we have to tell if an outline is likely correct or stale is
		// if its end position matches the document exactly.
		const outline = await this.analyzer.fileTracker.waitForOutlineWithLength(document, token);
		if (!outline?.children?.length)
			return;

		const libraryName = filePath.substr(this.flutterPackagesFolder.length).replace("\\", "/").split("/")[0];

		const visitor = new ClassOutlineVisitor(this.logger);
		visitor.visit(outline);

		// Filter classes to those with DartPad samples.
		const samples = visitor.classes.filter((cl) => {
			// HACK: DartDocs are between the main offset and codeOffset.
			const docs = document.getText(new Range(lspToPosition(cl.range.start), lspToPosition(cl.codeRange.start)));
			return dartPadSamplePattern.test(docs);
		}).map((cl) => ({ ...cl, libraryName }));

		return samples
			.filter((sample) => sample.codeRange)
			.map((sample) => new CodeLens(
				lspToRange(sample.codeRange),
				{
					arguments: [sample],
					command: "_dart.openDartPadSample",
					title: `Open online interactive samples for ${sample.className}`,
				},
			));
	}
}

interface DartPadSampleInfo {
	libraryName: string;
	className: string;
	elementKind: string;
	offset: number;
	length: number;
}
