import { strict as assert } from "assert";
import { cleanPubOutput, getMaxConcurrentPubProcesses, runWithConcurrencyLimit } from "../../../shared/pub/utils";
import { PromiseCompleter } from "../../../shared/utils";

describe("pub command concurrency", () => {
	const oneToFifteen = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15];

	it("computes max concurrency as half of CPU count with a floor of one", () => {
		assert.equal(getMaxConcurrentPubProcesses(1), 1);
		assert.equal(getMaxConcurrentPubProcesses(2), 1);
		assert.equal(getMaxConcurrentPubProcesses(3), 1);
		assert.equal(getMaxConcurrentPubProcesses(4), 2);
		assert.equal(getMaxConcurrentPubProcesses(8), 4);
	});

	it("runs tasks with a bounded concurrency and reports completion counts", async () => {
		const cancellationToken = { isCancellationRequested: false };
		let activeTasks = 0;
		let maxActiveTasks = 0;
		const completionCounts: number[] = [];
		const startedItems: number[] = [];
		const completers = oneToFifteen.map(() => new PromiseCompleter<void>());

		const runPromise = runWithConcurrencyLimit(
			oneToFifteen,
			2,
			cancellationToken,
			async (item: number) => {
				activeTasks++;
				maxActiveTasks = Math.max(maxActiveTasks, activeTasks);
				await completers[item - 1].promise;
				activeTasks--;
			},
			(completed: number) => completionCounts.push(completed),
			(item: number) => startedItems.push(item),
		);

		assert.deepEqual(startedItems, [1, 2]);
		assert.equal(activeTasks, 2);
		for (const completer of completers)
			completer.resolve();
		await runPromise;

		assert.equal(maxActiveTasks, 2);
		assert.deepEqual(completionCounts, oneToFifteen);
		assert.deepEqual(startedItems.sort((a, b) => a - b), oneToFifteen);
	});

	it("stops scheduling new tasks after cancellation", async () => {
		const cancellationToken = { isCancellationRequested: false };
		const processedItems: number[] = [];
		const completers = oneToFifteen.map(() => new PromiseCompleter<void>());

		const runPromise = runWithConcurrencyLimit(
			oneToFifteen,
			2,
			cancellationToken,
			async (item: number) => {
				processedItems.push(item);
				await completers[item - 1].promise;
			},
		);

		assert.deepEqual(processedItems, [1, 2]);
		cancellationToken.isCancellationRequested = true;
		for (const completer of completers)
			completer.resolve();
		await runPromise;

		assert.deepEqual(processedItems, [1, 2]);
	});

	it("returns immediately when given an empty list", async () => {
		let taskCalls = 0;
		let startedCalls = 0;
		let completedCalls = 0;

		await runWithConcurrencyLimit(
			[],
			2,
			{ isCancellationRequested: false },
			() => {
				taskCalls++;
				return Promise.resolve();
			},
			() => {
				completedCalls++;
			},
			() => {
				startedCalls++;
			},
		);

		assert.equal(taskCalls, 0);
		assert.equal(startedCalls, 0);
		assert.equal(completedCalls, 0);
	});

	it("stops scheduling new tasks when a task fails and rethrows the error", async () => {
		const items = [1, 2, 3, 4];
		const completers = items.map(() => new PromiseCompleter<void>());
		const startedItems: number[] = [];
		const completedItems: number[] = [];
		const expectedError = new Error("task 1 failed");

		const runPromise = runWithConcurrencyLimit(
			items,
			2,
			{ isCancellationRequested: false },
			async (item: number) => {
				await completers[item - 1].promise;
			},
			(_completed, _total, item) => completedItems.push(item),
			(item) => startedItems.push(item),
		);

		assert.deepEqual(startedItems, [1, 2]);
		// Attach rejection assertion before rejecting to avoid unhandled rejection events.
		const rejection = assert.rejects(runPromise, (err: unknown) => err === expectedError);
		completers[0].reject(expectedError);
		completers[1].resolve();
		await rejection;

		assert.deepEqual(startedItems, [1, 2]);
		assert.deepEqual(completedItems, [2]);
	});

	it("waits for in-flight tasks and rethrows the first error when multiple concurrent tasks fail", async () => {
		const items = [1, 2, 3];
		const completers = items.map(() => new PromiseCompleter<void>());
		const startedItems: number[] = [];
		const firstError = new Error("first failure");
		const secondError = new Error("second failure");
		let settled = false;

		const runPromise = runWithConcurrencyLimit(
			items,
			2,
			{ isCancellationRequested: false },
			async (item: number) => {
				await completers[item - 1].promise;
			},
			undefined,
			(item) => startedItems.push(item),
		);

		const outcome = runPromise.then(
			() => {
				settled = true;
				return undefined;
			},
			(err: unknown) => {
				settled = true;
				return err;
			},
		);

		completers[0].reject(firstError);
		// Let worker 1 record firstError before failing the second in-flight task.
		await new Promise((resolve) => setImmediate(resolve));
		assert.equal(settled, false);

		completers[1].reject(secondError);
		const caughtError = await outcome;

		assert.strictEqual(caughtError, firstError);
		assert.deepEqual(startedItems, [1, 2]);
	});
});

describe("cleanPubOutput", () => {
	it("strips Precompiling and Precompiled header lines while preserving payload", () => {
		const input = "Precompiling executable...\nPrecompiled test:test.\n[{\"name\":\"console-full\"}]";
		const cleaned = cleanPubOutput(input);

		assert.equal(cleaned, "\n\n[{\"name\":\"console-full\"}]");
		assert.deepEqual(JSON.parse(cleaned), [{ name: "console-full" }]);
	});

	it("leaves output without precompiling headers unchanged", () => {
		const input = "[{\"name\":\"console-full\",\"description\":\"Precompiled template\"}]";

		assert.equal(cleanPubOutput(input), input);
	});
});
