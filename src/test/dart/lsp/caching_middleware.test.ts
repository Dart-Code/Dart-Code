import { strict as assert } from "assert";
import { mock } from "node:test";
import * as vs from "vscode";
import { LanguageClient, LanguageClientOptions } from "vscode-languageclient/node";
import { PromiseCompleter } from "../../../shared/utils";
import { CachingMiddlewareFeature } from "../../../shared/vscode/caching_middleware";
import { defer, fakeCancellationToken } from "../../helpers";

describe("caching middleware", () => {
	afterEach("reset mocks", () => mock.reset());

	describe("document symbols", () => {
		function createTestHarness() {
			const clientOptions: LanguageClientOptions = {};
			const mockClient = {
				clientOptions,
			} as unknown as LanguageClient;

			const feature = new CachingMiddlewareFeature(mockClient);
			defer("dispose feature", () => feature.dispose());

			const provideDocumentSymbols = clientOptions.middleware!.provideDocumentSymbols!;

			return { feature, provideDocumentSymbols, clientOptions };
		}

		function createFakeDocument(uriString: string, version = 1, isClosed = false): vs.TextDocument {
			return {
				uri: vs.Uri.parse(uriString),
				version,
				isClosed,
			} as unknown as vs.TextDocument;
		}

		function createFakeSymbol(name: string): vs.DocumentSymbol {
			const range = new vs.Range(new vs.Position(0, 0), new vs.Position(0, 10));
			return new vs.DocumentSymbol(name, "", vs.SymbolKind.Class, range, range);
		}

		function createCancellationTokenSource(): vs.CancellationTokenSource {
			const cts = new vs.CancellationTokenSource();
			defer("dispose cts", () => cts.dispose());
			return cts;
		}

		it("returns the same promise and serves the same results for concurrent requests for the same doc/version", async () => {
			const { provideDocumentSymbols } = createTestHarness();
			const doc = createFakeDocument("file:///test/a.dart", 1);
			const symbols = [createFakeSymbol("MyClass")];

			const completer = new PromiseCompleter<vs.DocumentSymbol[]>();
			const nextMock = mock.fn(() => completer.promise);

			const promise1 = provideDocumentSymbols(doc, fakeCancellationToken, nextMock);
			const promise2 = provideDocumentSymbols(doc, fakeCancellationToken, nextMock);

			assert.strictEqual(promise1, promise2);
			assert.equal(nextMock.mock.callCount(), 1);

			completer.resolve(symbols);

			const [res1, res2] = await Promise.all([promise1, promise2]);
			assert.strictEqual(res1, symbols);
			assert.strictEqual(res2, symbols);
			assert.equal(nextMock.mock.callCount(), 1);
		});

		it("serves cached results for subsequent requests for the same doc/version", async () => {
			const { provideDocumentSymbols } = createTestHarness();
			const doc = createFakeDocument("file:///test/a.dart", 1);
			const symbols = [createFakeSymbol("MyClass")];
			const nextMock = mock.fn(() => symbols);

			const res1 = await provideDocumentSymbols(doc, fakeCancellationToken, nextMock);
			const res2 = await provideDocumentSymbols(doc, fakeCancellationToken, nextMock);

			assert.strictEqual(res1, symbols);
			assert.strictEqual(res2, symbols);
			assert.equal(nextMock.mock.callCount(), 1);
		});

		it("re-fetches when document version changes", async () => {
			const { provideDocumentSymbols } = createTestHarness();
			const docV1 = createFakeDocument("file:///test/a.dart", 1);
			const docV2 = createFakeDocument("file:///test/a.dart", 2);
			const symbolsV1 = [createFakeSymbol("MyClassV1")];
			const symbolsV2 = [createFakeSymbol("MyClassV2")];

			let callCount = 0;
			const nextMock = mock.fn(() => ++callCount === 1 ? symbolsV1 : symbolsV2);

			const res1 = await provideDocumentSymbols(docV1, fakeCancellationToken, nextMock);
			const res2 = await provideDocumentSymbols(docV2, fakeCancellationToken, nextMock);
			const res3 = await provideDocumentSymbols(docV2, fakeCancellationToken, nextMock);

			assert.strictEqual(res1, symbolsV1);
			assert.strictEqual(res2, symbolsV2);
			assert.strictEqual(res3, symbolsV2);
			assert.equal(nextMock.mock.callCount(), 2);
		});

		it("caches independently per document", async () => {
			const { provideDocumentSymbols } = createTestHarness();
			const docA = createFakeDocument("file:///test/a.dart", 1);
			const docB = createFakeDocument("file:///test/b.dart", 1);
			const symbolsA = [createFakeSymbol("ClassA")];
			const symbolsB = [createFakeSymbol("ClassB")];

			const nextMock = mock.fn((d: vs.TextDocument) => d.uri.toString().endsWith("a.dart") ? symbolsA : symbolsB);

			const resA1 = await provideDocumentSymbols(docA, fakeCancellationToken, nextMock);
			const resB1 = await provideDocumentSymbols(docB, fakeCancellationToken, nextMock);
			const resA2 = await provideDocumentSymbols(docA, fakeCancellationToken, nextMock);
			const resB2 = await provideDocumentSymbols(docB, fakeCancellationToken, nextMock);

			assert.strictEqual(resA1, symbolsA);
			assert.strictEqual(resA2, symbolsA);
			assert.strictEqual(resB1, symbolsB);
			assert.strictEqual(resB2, symbolsB);
			assert.equal(nextMock.mock.callCount(), 2);
		});

		it("invalidates cache when document is edited", async () => {
			let changeListener: ((e: vs.TextDocumentChangeEvent) => void) | undefined;
			mock.method(vs.workspace, "onDidChangeTextDocument", (listener: (e: vs.TextDocumentChangeEvent) => void) => {
				changeListener = listener;
				return { dispose: () => { } };
			});

			const { provideDocumentSymbols } = createTestHarness();
			const docV1 = createFakeDocument("file:///test/edit.dart", 1);
			const docV2 = createFakeDocument("file:///test/edit.dart", 2);
			const symbols1 = [createFakeSymbol("A")];
			const symbols2 = [createFakeSymbol("B")];

			let callCount = 0;
			const nextMock = mock.fn(() => ++callCount === 1 ? symbols1 : symbols2);

			const res1 = await provideDocumentSymbols(docV1, fakeCancellationToken, nextMock);
			assert.strictEqual(res1, symbols1);
			assert.equal(nextMock.mock.callCount(), 1);

			assert.ok(changeListener);

			// A change event with the same version should not evict the cached entry.
			changeListener({ document: docV1, contentChanges: [], reason: undefined });
			const resUnchanged = await provideDocumentSymbols(docV1, fakeCancellationToken, nextMock);
			assert.strictEqual(resUnchanged, symbols1);
			assert.equal(nextMock.mock.callCount(), 1);

			// Simulate a document change event with a new version.
			changeListener({ document: docV2, contentChanges: [], reason: undefined });

			// Requesting again with version 1 should re-fetch because it was evicted on change.
			const res2 = await provideDocumentSymbols(docV1, fakeCancellationToken, nextMock);
			assert.strictEqual(res2, symbols2);
			assert.equal(nextMock.mock.callCount(), 2);
		});

		it("removes cached symbols when document closes", async () => {
			let closeListener: ((doc: vs.TextDocument) => void) | undefined;
			mock.method(vs.workspace, "onDidCloseTextDocument", (listener: (doc: vs.TextDocument) => void) => {
				closeListener = listener;
				return { dispose: () => { } };
			});

			const { provideDocumentSymbols } = createTestHarness();
			const doc = createFakeDocument("file:///test/close.dart", 1);
			const symbols1 = [createFakeSymbol("First")];
			const symbols2 = [createFakeSymbol("Second")];

			let callCount = 0;
			const nextMock = mock.fn(() => ++callCount === 1 ? symbols1 : symbols2);

			const res1 = await provideDocumentSymbols(doc, fakeCancellationToken, nextMock);
			assert.strictEqual(res1, symbols1);
			assert.equal(nextMock.mock.callCount(), 1);

			// Simulate document close event.
			assert.ok(closeListener);
			closeListener(doc);

			// Requesting again (even with version 1) should re-fetch because it was evicted on close.
			const res2 = await provideDocumentSymbols(doc, fakeCancellationToken, nextMock);
			assert.strictEqual(res2, symbols2);
			assert.equal(nextMock.mock.callCount(), 2);
		});

		it("does not cancel underlying request unless all callers cancel", async () => {
			const { provideDocumentSymbols } = createTestHarness();
			const doc = createFakeDocument("file:///test/cancel.dart", 1);
			const symbols = [createFakeSymbol("MyClass")];

			let capturedToken: vs.CancellationToken | undefined;
			const completer = new PromiseCompleter<vs.DocumentSymbol[]>();
			const nextMock = mock.fn((_doc: vs.TextDocument, token: vs.CancellationToken) => {
				capturedToken = token;
				return completer.promise;
			});

			const cts1 = new vs.CancellationTokenSource();
			const cts2 = new vs.CancellationTokenSource();
			defer("dispose cts", () => {
				cts1.dispose();
				cts2.dispose();
			});

			const promise1 = provideDocumentSymbols(doc, cts1.token, nextMock);
			const promise2 = provideDocumentSymbols(doc, cts2.token, nextMock);
			assert.strictEqual(promise1, promise2);
			assert.ok(capturedToken);

			// Cancelling only the first caller should not cancel the underlying request.
			cts1.cancel();
			assert.equal(capturedToken.isCancellationRequested, false);

			// Cancelling the second caller as well should cancel the underlying request.
			cts2.cancel();
			assert.equal(capturedToken.isCancellationRequested, true);

			completer.resolve(symbols);
			await Promise.all([promise1, promise2]);
		});

		for (const settleCancelledFirst of [true, false]) {
			it(`starts a fresh request instead of coalescing onto a cancelled in-flight request (${settleCancelledFirst ? "cancelled settles first" : "replacement settles first"})`, async () => {
				const { provideDocumentSymbols } = createTestHarness();
				const doc = createFakeDocument("file:///test/cancel-reopen.dart", 1);
				const symbols = [createFakeSymbol("MyClass")];

				const completers = [
					new PromiseCompleter<vs.DocumentSymbol[] | null>(),
					new PromiseCompleter<vs.DocumentSymbol[] | null>(),
				];
				const capturedTokens: vs.CancellationToken[] = [];
				const nextMock = mock.fn((_doc: vs.TextDocument, token: vs.CancellationToken) => {
					const callIndex = capturedTokens.length;
					capturedTokens.push(token);
					return completers[callIndex].promise;
				});

				const cts1 = createCancellationTokenSource();
				const cts2 = createCancellationTokenSource();

				const promise1 = provideDocumentSymbols(doc, cts1.token, nextMock);
				assert.equal(nextMock.mock.callCount(), 1);

				// Cancel the first request while it is still in-flight.
				cts1.cancel();
				assert.equal(capturedTokens[0].isCancellationRequested, true);

				// A subsequent active request for the same doc/version must start a fresh request.
				const promise2 = provideDocumentSymbols(doc, cts2.token, nextMock);
				assert.notStrictEqual(promise2, promise1);
				assert.equal(nextMock.mock.callCount(), 2);
				assert.equal(capturedTokens[1].isCancellationRequested, false);

				if (settleCancelledFirst) {
					completers[0].resolve(null);
					assert.equal(await promise1, null);
					completers[1].resolve(symbols);
					assert.strictEqual(await promise2, symbols);
				} else {
					completers[1].resolve(symbols);
					assert.strictEqual(await promise2, symbols);
					completers[0].resolve(null);
					assert.equal(await promise1, null);
				}

				// The completed replacement entry must stay cached regardless of settlement order.
				const res3 = await provideDocumentSymbols(doc, fakeCancellationToken, nextMock);
				assert.strictEqual(res3, symbols);
				assert.equal(nextMock.mock.callCount(), 2);
			});
		}

		it("starts a fresh request after all coalesced callers cancel while still in-flight", async () => {
			const { provideDocumentSymbols } = createTestHarness();
			const doc = createFakeDocument("file:///test/cancel-all-coalesced.dart", 1);
			const symbols = [createFakeSymbol("MyClass")];

			const completers = [
				new PromiseCompleter<vs.DocumentSymbol[] | null>(),
				new PromiseCompleter<vs.DocumentSymbol[] | null>(),
			];
			const capturedTokens: vs.CancellationToken[] = [];
			const nextMock = mock.fn((_doc: vs.TextDocument, token: vs.CancellationToken) => {
				const callIndex = capturedTokens.length;
				capturedTokens.push(token);
				return completers[callIndex].promise;
			});

			const cts1 = createCancellationTokenSource();
			const cts2 = createCancellationTokenSource();
			const cts3 = createCancellationTokenSource();
			const cts4 = createCancellationTokenSource();

			const promise1 = provideDocumentSymbols(doc, cts1.token, nextMock);
			const promise2 = provideDocumentSymbols(doc, cts2.token, nextMock);
			assert.strictEqual(promise1, promise2);

			// Cancelling one caller leaves the in-flight entry active for new callers.
			cts1.cancel();
			assert.equal(capturedTokens[0].isCancellationRequested, false);
			const promise3 = provideDocumentSymbols(doc, cts3.token, nextMock);
			assert.strictEqual(promise3, promise1);
			assert.equal(nextMock.mock.callCount(), 1);

			// Cancelling the remaining callers cancels the underlying request so the next caller starts fresh.
			cts2.cancel();
			cts3.cancel();
			assert.equal(capturedTokens[0].isCancellationRequested, true);

			const promise4 = provideDocumentSymbols(doc, cts4.token, nextMock);
			assert.notStrictEqual(promise4, promise1);
			assert.equal(nextMock.mock.callCount(), 2);
			assert.equal(capturedTokens[1].isCancellationRequested, false);

			completers[0].resolve(null);
			completers[1].resolve(symbols);
			assert.equal(await promise1, null);
			assert.strictEqual(await promise4, symbols);
		});

		it("does not cache or coalesce when cancelled synchronously during next()", async () => {
			const { provideDocumentSymbols } = createTestHarness();
			const doc = createFakeDocument("file:///test/sync-cancel.dart", 1);
			const symbols = [createFakeSymbol("MyClass")];

			const cts1 = createCancellationTokenSource();
			const cts2 = createCancellationTokenSource();
			const completers = [
				new PromiseCompleter<vs.DocumentSymbol[] | null>(),
				new PromiseCompleter<vs.DocumentSymbol[] | null>(),
			];
			let callCount = 0;
			const nextMock = mock.fn(() => {
				const index = callCount++;
				if (index === 0)
					cts1.cancel();
				return completers[index].promise;
			});

			const promise1 = provideDocumentSymbols(doc, cts1.token, nextMock);
			const promise2 = provideDocumentSymbols(doc, cts2.token, nextMock);
			assert.notStrictEqual(promise2, promise1);
			assert.equal(nextMock.mock.callCount(), 2);

			completers[0].resolve(null);
			completers[1].resolve(symbols);
			assert.equal(await promise1, null);
			assert.strictEqual(await promise2, symbols);
		});

		it("does not evict cached symbols when a caller token is cancelled after completion", async () => {
			const { provideDocumentSymbols } = createTestHarness();
			const doc = createFakeDocument("file:///test/cancel-after-complete.dart", 1);
			const symbols = [createFakeSymbol("MyClass")];
			const nextMock = mock.fn(() => symbols);

			const cts1 = createCancellationTokenSource();
			const res1 = await provideDocumentSymbols(doc, cts1.token, nextMock);
			assert.strictEqual(res1, symbols);

			cts1.cancel();

			const res2 = await provideDocumentSymbols(doc, fakeCancellationToken, nextMock);
			assert.strictEqual(res2, symbols);
			assert.equal(nextMock.mock.callCount(), 1);
		});

		it("does not cache if request fails or returns null", async () => {
			const { provideDocumentSymbols } = createTestHarness();
			const doc = createFakeDocument("file:///test/null.dart", 1);
			const symbols = [createFakeSymbol("Recovered")];

			let callCount = 0;
			// eslint-disable-next-line @typescript-eslint/require-await -- Keep exceptions async.
			const nextMock = mock.fn(async () => {
				callCount++;
				if (callCount === 1)
					return null;
				if (callCount === 2)
					throw new Error("Request failed");
				return symbols;
			});

			const res1 = await provideDocumentSymbols(doc, fakeCancellationToken, nextMock);
			assert.equal(res1, null);

			await assert.rejects(async () => provideDocumentSymbols(doc, fakeCancellationToken, nextMock), /Request failed/);

			const res3 = await provideDocumentSymbols(doc, fakeCancellationToken, nextMock);
			assert.strictEqual(res3, symbols);
			assert.equal(nextMock.mock.callCount(), 3);
		});
	});
});
