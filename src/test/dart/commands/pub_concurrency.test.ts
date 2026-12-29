import { strict as assert } from "assert";
import { getMaxConcurrentPubProcesses, runWithConcurrencyLimit } from "../../../shared/pub/utils";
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
});
