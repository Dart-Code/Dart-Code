import { strict as assert } from "assert";
import * as vs from "vscode";
import { oneSecondInMs } from "../../../shared/constants";
import { PromiseCompleter } from "../../../shared/utils";
import { withProgressIfSlow } from "../../../shared/vscode/progress";
import { defer, sb, waitForResult } from "../../helpers";

describe("withProgressIfSlow", () => {
	function trackUnhandledRejections(): unknown[] {
		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown) => unhandled.push(reason);
		process.on("unhandledRejection", onUnhandled);
		defer("Remove unhandledRejection listener", () => process.off("unhandledRejection", onUnhandled));
		return unhandled;
	}

	function useFakeTimers() {
		const clock = sb.useFakeTimers({ shouldClearNativeTimers: true, toFake: ["setTimeout", "clearTimeout"] });
		defer("Restore fake timers", () => clock.restore());
		return clock;
	}

	it("does not show progress when action settles before delay", async () => {
		const clock = useFakeTimers();

		const withProgress = sb.spy(vs.window, "withProgress");
		const cts = new vs.CancellationTokenSource();
		defer("Dispose cancellation token source", () => cts.dispose());

		const completer = new PromiseCompleter<string>();
		const resultPromise = withProgressIfSlow(completer.promise, cts, "Working...", { showAfterMs: 1000 });

		clock.tick(999);
		assert.equal(withProgress.called, false);

		completer.resolve("done");
		assert.equal(await resultPromise, "done");

		clock.tick(1000);
		assert.equal(withProgress.called, false);
	});

	it("does not show progress or emit unhandled rejection when action rejects before delay", async () => {
		const clock = useFakeTimers();

		const unhandled = trackUnhandledRejections();
		const withProgress = sb.spy(vs.window, "withProgress");
		const cts = new vs.CancellationTokenSource();
		defer("Dispose cancellation token source", () => cts.dispose());

		const completer = new PromiseCompleter<void>();
		const resultPromise = withProgressIfSlow(completer.promise, cts, "Working...", { showAfterMs: 1000 });

		clock.tick(500);
		completer.reject(new Error("early failure"));
		await assert.rejects(() => resultPromise, /early failure/);

		clock.tick(1000);
		await new Promise((resolve) => setImmediate(resolve));

		assert.equal(withProgress.called, false);
		assert.deepEqual(unhandled, []);
	});

	it("shows progress after delay and forwards cancellation", async () => {
		const clock = useFakeTimers();

		const progressCts = new vs.CancellationTokenSource();
		defer("Dispose progress cancellation token source", () => progressCts.dispose());
		const withProgress = sb.stub(vs.window, "withProgress").callsFake(async (_options, task) => task({ report: () => undefined }, progressCts.token));

		const cts = new vs.CancellationTokenSource();
		defer("Dispose cancellation token source", () => cts.dispose());
		const completer = new PromiseCompleter<string>();
		const resultPromise = withProgressIfSlow(completer.promise, cts, "Working...");

		clock.tick(oneSecondInMs - 1);
		assert.equal(withProgress.called, false);

		clock.tick(1);
		assert.equal(withProgress.calledOnce, true);
		assert.deepStrictEqual(withProgress.firstCall.args[0], {
			title: "Working...",
			location: vs.ProgressLocation.Notification,
			cancellable: true,
		});
		assert.equal(cts.token.isCancellationRequested, false);

		progressCts.cancel();
		assert.equal(cts.token.isCancellationRequested, true);

		completer.resolve("finished");
		assert.equal(await resultPromise, "finished");
	});

	it("does not emit unhandled rejection when action rejects after progress is shown", async () => {
		const unhandled = trackUnhandledRejections();
		const withProgress = sb.spy(vs.window, "withProgress");
		const cts = new vs.CancellationTokenSource();
		defer("Dispose cancellation token source", () => cts.dispose());

		const completer = new PromiseCompleter<void>();
		const resultPromise = withProgressIfSlow(completer.promise, cts, "Working...", { showAfterMs: 1 });

		await waitForResult(() => withProgress.calledOnce);
		completer.reject(new Error("late failure"));

		await assert.rejects(() => resultPromise, /late failure/);
		// Wait a turn so Node can emit any unhandledRejection for the unawaited withProgress Thenable.
		await new Promise((resolve) => setImmediate(resolve));

		assert.equal(withProgress.calledOnce, true);
		assert.deepEqual(unhandled, []);
	});

	it("does not emit unhandled rejection when fake async withProgress rejects after delay", async () => {
		const clock = useFakeTimers();

		const unhandled = trackUnhandledRejections();
		const progressCts = new vs.CancellationTokenSource();
		defer("Dispose progress cancellation token source", () => progressCts.dispose());
		const withProgress = sb.stub(vs.window, "withProgress").callsFake(async (_options, task) => await task({ report: () => undefined }, progressCts.token));

		const cts = new vs.CancellationTokenSource();
		defer("Dispose cancellation token source", () => cts.dispose());
		const completer = new PromiseCompleter<void>();
		cts.token.onCancellationRequested(() => completer.reject(new Error("cancelled failure")));
		const resultPromise = withProgressIfSlow(completer.promise, cts, "Working...", { showAfterMs: 1000 });

		clock.tick(1000);
		assert.equal(withProgress.calledOnce, true);

		progressCts.cancel();
		await assert.rejects(() => resultPromise, /cancelled failure/);
		await new Promise((resolve) => setImmediate(resolve));

		assert.equal(cts.token.isCancellationRequested, true);
		assert.deepEqual(unhandled, []);
	});

	it("handles stubs returning undefined from withProgress", async () => {
		const clock = useFakeTimers();

		const unhandled = trackUnhandledRejections();
		const withProgress = sb.stub(vs.window, "withProgress");

		const cts = new vs.CancellationTokenSource();
		defer("Dispose cancellation token source", () => cts.dispose());
		const completer = new PromiseCompleter<void>();
		const resultPromise = withProgressIfSlow(completer.promise, cts, "Working...", { showAfterMs: 1000 });

		clock.tick(1000);
		assert.equal(withProgress.calledOnce, true);

		completer.reject(new Error("stubbed failure"));
		await assert.rejects(() => resultPromise, /stubbed failure/);
		await new Promise((resolve) => setImmediate(resolve));

		assert.deepEqual(unhandled, []);
	});
});
