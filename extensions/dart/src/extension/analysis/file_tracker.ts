import { CancellationToken, TextDocument, Uri, workspace } from "vscode";
import { LanguageClient } from "vscode-languageclient/node";
import { URI } from "vscode-uri";
import { FlutterOutline, FlutterOutlineParams, Outline, OutlineParams, PublishFlutterOutlineNotification, PublishOutlineNotification } from "../../../../../src/shared/analysis/lsp/custom_protocol";
import { EventEmitter } from "../../../../../src/shared/events";
import { IAmDisposable, Position } from "../../../../../src/shared/interfaces";
import { disposeAll } from "../../../../../src/shared/utils";
import { DocumentCache } from "../../../../../src/shared/utils/document_cache";
import { fsPath } from "../../../../../src/shared/utils/fs";
import { positionsEqual } from "../../../../../src/shared/utils/positions";
import { waitFor } from "../../../../../src/shared/utils/promises";
import { locateBestProjectRoot } from "../../../../../src/shared/vscode/project";
import { WorkspaceContext } from "../../../../../src/shared/workspace";
import * as util from "../utils";

export class FileTracker implements IAmDisposable {
	private disposables: IAmDisposable[] = [];
	private readonly outlines = new DocumentCache<Outline>();
	private readonly flutterOutlines = new DocumentCache<FlutterOutline>();
	private readonly pubRunTestSupport = new DocumentCache<boolean>();

	protected readonly onOutlineEmitter = new EventEmitter<OutlineParams>();
	public readonly onOutline = this.onOutlineEmitter.event;
	protected readonly onFlutterOutlineEmitter = new EventEmitter<FlutterOutlineParams>();
	public readonly onFlutterOutline = this.onFlutterOutlineEmitter.event;

	constructor(private readonly analyzer: LanguageClient, private readonly wsContext: WorkspaceContext) {
		this.disposables.push(this.analyzer.onNotification(PublishOutlineNotification.type, (n) => {
			const uri = Uri.parse(n.uri);
			this.outlines.set(uri, n.outline);
			this.onOutlineEmitter.fire(n);
		}));
		this.disposables.push(this.analyzer.onNotification(PublishFlutterOutlineNotification.type, (n) => {
			const uri = Uri.parse(n.uri);
			this.flutterOutlines.set(uri, n.outline);
			this.onFlutterOutlineEmitter.fire(n);
		}));
		this.watchPubspec();
	}

	public getOutlineFor(uri: URI): Outline | undefined {
		return this.outlines.get(uri);
	}

	public async waitForOutline(document: TextDocument, token?: CancellationToken): Promise<Outline | undefined> {
		return waitFor(() => this.getOutlineFor(document.uri), 50, 5000, token);
	}

	/**
	 * Waits for an Outline for `document` whose end position matches the document's EOF position.
	 */
	// TODO: Change this to withVersion when server sends versions.
	public async waitForOutlineWithLength(document: TextDocument, token?: CancellationToken): Promise<Outline | undefined> {
		return this.waitForOutlineMatchingEnd(() => this.getOutlineFor(document.uri), document, token);
	}

	public getFlutterOutlineFor(uri: URI): FlutterOutline | undefined {
		return this.flutterOutlines.get(uri);
	}

	/**
	 * Waits for a FlutterOutline for `document` whose end position matches the document's EOF position.
	 */
	// TODO: Change this to withVersion when server sends versions.
	public async waitForFlutterOutlineWithLength(document: TextDocument, token?: CancellationToken): Promise<FlutterOutline | undefined> {
		return this.waitForOutlineMatchingEnd(() => this.getFlutterOutlineFor(document.uri), document, token);
	}

	private async waitForOutlineMatchingEnd<T extends { range: { end: Position } }>(getOutline: () => T | undefined, document: TextDocument, token?: CancellationToken): Promise<T | undefined> {
		// Compare the outline's end position against the document's EOF position rather than
		// `document.offsetAt(...)`, because `offsetAt` clamps out-of-bounds positions past EOF
		// to `document.getText().length`.
		const expectedEnd = document.positionAt(document.getText().length);
		return waitFor(() => {
			const outline = getOutline();
			return outline && positionsEqual(outline.range.end, expectedEnd) ? outline : undefined;
		}, 50, 5000, token);
	}

	public supportsPackageTest(uri: URI): boolean | undefined {
		// Handle explicit flags.
		if (this.wsContext.config.supportsPackageTest === true)
			return true;
		else if (this.wsContext.config.supportsPackageTest === false)
			return false;

		// TODO: Both FileTrackers have a copy of this!
		const filePath = fsPath(uri);
		if (!util.isRunnableTestFile(filePath))
			return false;
		if (!this.pubRunTestSupport.has(uri)) {
			const projectRoot = locateBestProjectRoot(filePath);
			this.pubRunTestSupport.set(uri, !!(projectRoot && util.projectCanUsePackageTest(projectRoot, this.wsContext.config)));
		}
		return this.pubRunTestSupport.get(uri);
	}

	private watchPubspec() {
		const clearCachedPubRunTestData = () => this.pubRunTestSupport.clear();

		const watcher = workspace.createFileSystemWatcher("**/pubspec.yaml");
		this.disposables.push(watcher);
		watcher.onDidChange(clearCachedPubRunTestData, this);
		watcher.onDidCreate(clearCachedPubRunTestData, this);
	}

	public dispose(): void {
		disposeAll(this.disposables);
	}
}
