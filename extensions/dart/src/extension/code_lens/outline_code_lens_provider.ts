import { CancellationToken, CodeLens, CodeLensProvider, Event, EventEmitter, TextDocument } from "vscode";
import { IAmDisposable, Logger } from "../../../../../src/shared/interfaces";
import { disposeAll } from "../../../../../src/shared/utils";
import { PublicCodeLensSuppressOptions } from "../../../../../src/shared/vscode/extension_api";
import { LspAnalyzer } from "../analysis/analyzer";
import { extensionApiModel } from "../api/extension_api";

/**
 * Base class for CodeLens providers backed by LSP outline notifications.
 *
 * Subscribes to outline updates (and optional public API suppression overrides)
 * and disposes all subscriptions along with the change event emitter.
 */
export abstract class OutlineCodeLensProvider implements CodeLensProvider, IAmDisposable {
	protected readonly disposables: IAmDisposable[] = [];
	private readonly onDidChangeCodeLensesEmitter: EventEmitter<void> = new EventEmitter<void>();
	public readonly onDidChangeCodeLenses: Event<void> = this.onDidChangeCodeLensesEmitter.event;

	constructor(
		protected readonly logger: Logger,
		protected readonly analyzer: LspAnalyzer,
		private readonly suppressionKey?: keyof PublicCodeLensSuppressOptions,
	) {
		this.disposables.push(this.analyzer.fileTracker.onOutline(() => {
			this.onDidChangeCodeLensesEmitter.fire();
		}));
		if (this.suppressionKey)
			this.disposables.push(extensionApiModel.codeLensSuppressions.onDidChange(() => this.onDidChangeCodeLensesEmitter.fire()));
		// Dispose the emitter after subscriptions so listeners never fire on a disposed emitter.
		this.disposables.push(this.onDidChangeCodeLensesEmitter);
	}

	/**
	 * Returns CodeLenses for `document`, or `undefined` when suppressed via the public API.
	 */
	public async provideCodeLenses(document: TextDocument, token: CancellationToken): Promise<CodeLens[] | undefined> {
		if (this.suppressionKey && extensionApiModel.codeLensSuppressions.getOverrides(document.uri)[this.suppressionKey])
			return undefined;

		return this.provideOutlineCodeLenses(document, token);
	}

	protected abstract provideOutlineCodeLenses(document: TextDocument, token: CancellationToken): Promise<CodeLens[] | undefined>;

	public dispose(): void {
		disposeAll(this.disposables);
	}
}
