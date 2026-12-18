import { strict as assert } from "assert";
import { mock } from "node:test";
import * as vscode from "vscode";
import { ClientCapabilities, LanguageClient, LanguageClientOptions, ServerCapabilities } from "vscode-languageclient/node";
import { FileExistence, FileType, FormEnumEntry, FormField, InteractiveFormsFeature, StringValidator, ValidationSeverity } from "../../../shared/vscode/form";

describe("interactive forms", () => {
	afterEach("reset mocks", () => mock.reset());

	it("fills client capabilities with supported inputs", () => {
		const mockClient = {
			clientOptions: {},
			initializeResult: {}
		} as unknown as LanguageClient;

		const feature = new InteractiveFormsFeature(mockClient);
		const capabilities = {} as ClientCapabilities;
		feature.fillClientCapabilities(capabilities);

		const experimental = capabilities.experimental as { interactiveResolve?: unknown } | undefined;
		assert.deepEqual(experimental?.interactiveResolve, {
			inputTypes: ["bool", "file", "enum", "lazyEnum", "number", "string"],
			validators: {
				// eslint-disable-next-line id-blacklist
				string: ["regex"]
			}
		});
	});

	it("forwards through middleware when not supported", async () => {
		const flow = await runInteractiveFormTest({
			serverCapabilities: {},
			command: "fooCommand",
			commandArguments: ["barArg", "bazArg"],
		});

		// We expect the middleware to forward the request on to nextMock.
		assert.equal(flow.nextMock.mock.callCount(), 1);
		assert.deepEqual(flow.nextMock.mock.calls[0].arguments, ["fooCommand", ["barArg", "bazArg"]]);
	});

	describe("field types", () => {
		describe("string", () => {
			it("handles and validates required", async () => {
				// eslint-disable-next-line @typescript-eslint/require-await -- Keep exceptions async.
				const showInputBoxMock = mock.method(vscode.window, "showInputBox", async (options: vscode.InputBoxOptions) => {
					assert.equal(options.prompt, "What is your name?");
					assert.equal(options.value, "Alice");

					// Check validation.
					// eslint-disable-next-line @typescript-eslint/unbound-method
					assert.ok(options.validateInput);
					assert.deepStrictEqual(options.validateInput(""), error("Please enter a value"));
					assert.deepStrictEqual(options.validateInput(" "), error("Please enter a value"));
					assert.deepStrictEqual(options.validateInput("Bob"), null);
					assert.deepStrictEqual(options.validateInput("foo"), error('Cannot be "foo"'));
					assert.deepStrictEqual(options.validateInput("bar"), warning('Should not be "bar"'));
					assert.deepStrictEqual(options.validateInput("baz"), warning("Should begin with a capital B"));

					return "Bob";
				});

				const flow = await runInteractiveFormTest({
					formFields: [
						{
							id: "name",
							description: "What is your name?",
							type: {
								kind: "string",
								validators: [
									{
										kind: "regex",
										pattern: "^bar$", matchIsValid: false, severity: ValidationSeverity.Warning,
										message: 'Should not be "bar"'
									},
									{
										kind: "regex",
										pattern: "^B", matchIsValid: true, severity: ValidationSeverity.Warning,
										message: "Should begin with a capital B"
									},
									{
										kind: "regex",
										pattern: "^foo$", matchIsValid: false, severity: ValidationSeverity.Error,
										message: 'Cannot be "foo"'
									},
									{
										kind: "regex",
										pattern: "[[[[[[[[[[[[[[[[[[[", matchIsValid: true, severity: ValidationSeverity.Warning,
										message: "Invalid regex to ensure we don't crash"
									},
									{
										kind: "unknown_future_validator",
									} as unknown as StringValidator,
								]
							},
							required: true,
							default: "Alice"
						}
					],
				});

				assert.equal(showInputBoxMock.mock.callCount(), 1);
				assert.equal(flow.nextMock.mock.callCount(), 0);
				assert.deepEqual(flow.executeCallRequestParams.formAnswers, [
					{ id: "name", value: "Bob" }
				]);
			});

			it("handles and validates optional", async () => {
				// eslint-disable-next-line @typescript-eslint/require-await -- Keep exceptions async.
				const showInputBoxMock = mock.method(vscode.window, "showInputBox", async (options: vscode.InputBoxOptions) => {
					assert.equal(options.prompt, "What is your nickname?");

					// All inputs are allowed for optional fields.
					// eslint-disable-next-line @typescript-eslint/unbound-method
					assert.ok(options.validateInput);
					assert.deepStrictEqual(options.validateInput(""), null);
					assert.deepStrictEqual(options.validateInput(" "), null);
					assert.deepStrictEqual(options.validateInput("Bob"), null);
					assert.deepStrictEqual(options.validateInput("foo"), error('Cannot be "foo"'));

					return "   ";
				});

				const flow = await runInteractiveFormTest({
					formFields: [
						{
							id: "nickname",
							description: "What is your nickname?",
							type: {
								kind: "string",
								validators: [
									{
										kind: "regex",
										pattern: "^foo$", matchIsValid: false, severity: ValidationSeverity.Error,
										message: 'Cannot be "foo"'
									}
								]
							},
							required: false
						}
					],
				});

				assert.equal(showInputBoxMock.mock.callCount(), 1);
				assert.deepEqual(flow.executeCallRequestParams.formAnswers, [
					{ id: "nickname", value: null }
				]);
			});
		});

		describe("number", () => {
			it("handles and validates required", async () => {
				// eslint-disable-next-line @typescript-eslint/require-await -- Keep exceptions async.
				const showInputBoxMock = mock.method(vscode.window, "showInputBox", async (options: vscode.InputBoxOptions) => {
					assert.equal(options.prompt, "How old are you?");
					assert.equal(options.value, "25");

					// Check validation.
					// eslint-disable-next-line @typescript-eslint/unbound-method
					assert.ok(options.validateInput);
					assert.deepStrictEqual(options.validateInput("not-a-number"), error("Please enter a valid number"));
					assert.deepStrictEqual(options.validateInput(""), error("Please enter a number"));
					assert.deepStrictEqual(options.validateInput("  "), error("Please enter a number"));
					assert.deepStrictEqual(options.validateInput("42"), null);
					assert.deepStrictEqual(options.validateInput("42.12"), null); // Currently we don't validate whole numbers.

					return "30";
				});

				const flow = await runInteractiveFormTest({
					formFields: [
						{
							id: "age",
							description: "How old are you?",
							type: { kind: "number" },
							required: true,
							default: 25
						}
					],
				});

				assert.equal(showInputBoxMock.mock.callCount(), 1);
				assert.deepEqual(flow.executeCallRequestParams.formAnswers, [
					{ id: "age", value: 30 }
				]);
			});

			it("handles and validates optional", async () => {
				// eslint-disable-next-line @typescript-eslint/require-await -- Keep exceptions async.
				const showInputBoxMock = mock.method(vscode.window, "showInputBox", async (options: vscode.InputBoxOptions) => {
					assert.equal(options.prompt, "What is your favorite number?");

					// All inputs are allowed for optional fields, but they
					// must still be numbers.
					// eslint-disable-next-line @typescript-eslint/unbound-method
					assert.ok(options.validateInput);
					assert.deepStrictEqual(options.validateInput(""), null);
					assert.deepStrictEqual(options.validateInput(" "), null);
					assert.deepStrictEqual(options.validateInput("not-a-number"), error("Please enter a valid number"));
					assert.deepStrictEqual(options.validateInput("7"), null);

					return "";
				});

				const flow = await runInteractiveFormTest({
					formFields: [
						{
							id: "favNumber",
							description: "What is your favorite number?",
							type: { kind: "number" },
							required: false
						}
					],
				});

				assert.equal(showInputBoxMock.mock.callCount(), 1);
				assert.deepEqual(flow.executeCallRequestParams.formAnswers, [
					{ id: "favNumber", value: null }
				]);
			});
		});

		describe("boolean", () => {
			it("handles using QuickPick", async () => {
				// eslint-disable-next-line @typescript-eslint/require-await -- Keep exceptions async.
				const showQuickPickMock = mock.method(vscode.window, "showQuickPick", async (items: vscode.QuickPickItem[], options: vscode.QuickPickOptions) => {
					assert.equal(options.placeHolder, "Enable feature?");
					assert.deepEqual(items, [
						{ label: "Yes", value: true },
						{ label: "No", value: false }
					]);
					return { label: "Yes", value: true };
				});

				const flow = await runInteractiveFormTest({
					formFields: [
						{
							id: "enable",
							description: "Enable feature?",
							type: { kind: "bool" },
							required: true
						}
					],
				});

				assert.equal(showQuickPickMock.mock.callCount(), 1);
				assert.deepEqual(flow.executeCallRequestParams.formAnswers, [
					{ id: "enable", value: true }
				]);
			});
		});

		describe("enum", () => {
			it("handles using QuickPick", async () => {
				// eslint-disable-next-line @typescript-eslint/require-await -- Keep exceptions async.
				const showQuickPickMock = mock.method(vscode.window, "showQuickPick", async (items: vscode.QuickPickItem[], options: vscode.QuickPickOptions) => {
					assert.equal(options.placeHolder, "Select environment");
					assert.deepEqual(items, [
						{ label: "Production environment", description: "prod", value: "prod" },
						{ label: "Staging environment", description: "staging", value: "staging" }
					]);
					return { label: "Production environment", value: "prod" };
				});

				const flow = await runInteractiveFormTest({
					formFields: [
						{
							id: "env",
							description: "Select environment",
							type: {
								kind: "enum",
								entries: [
									{ value: "prod", description: "Production environment" },
									{ value: "staging", description: "Staging environment" }
								]
							},
							required: true
						}
					],
				});

				assert.equal(showQuickPickMock.mock.callCount(), 1);
				assert.deepEqual(flow.executeCallRequestParams.formAnswers, [
					{ id: "env", value: "prod" }
				]);
			});
		});

		describe("lazy enum", () => {
			function createQuickPickMock({ deferHide = false }: { deferHide?: boolean } = {}) {
				const onDidChangeValueCallbacks: Array<(v: string) => void> = [];
				const onDidAcceptCallbacks: Array<() => void> = [];
				const onDidHideCallbacks: Array<() => void> = [];
				let busy = false;
				let items: Array<vscode.QuickPickItem & { value: string }> = [];
				let shownResolve: (() => void) | undefined;
				const shownPromise = new Promise<void>((resolve) => {
					shownResolve = resolve;
				});

				const quickPickMock = {
					title: "",
					placeholder: "",
					matchOnDescription: false,
					value: "",
					disposed: false,
					disposeCount: 0,
					busyAssignmentsAfterDispose: 0,
					itemsAssignmentsAfterDispose: 0,
					get busy() {
						return busy;
					},
					set busy(v: boolean) {
						if (quickPickMock.disposed)
							quickPickMock.busyAssignmentsAfterDispose++;
						busy = v;
					},
					get items() {
						return items;
					},
					set items(v: Array<vscode.QuickPickItem & { value: string }>) {
						if (quickPickMock.disposed)
							quickPickMock.itemsAssignmentsAfterDispose++;
						items = v;
					},
					onDidChangeValue: (cb: (v: string) => void) => {
						onDidChangeValueCallbacks.push(cb);
						return { dispose: () => { } };
					},
					onDidAccept: (cb: () => void) => {
						onDidAcceptCallbacks.push(cb);
						return { dispose: () => { } };
					},
					onDidHide: (cb: () => void) => {
						onDidHideCallbacks.push(cb);
						return { dispose: () => { } };
					},
					show: () => {
						shownResolve?.();
					},
					hide: () => {
						if (!deferHide)
							onDidHideCallbacks.forEach((cb) => cb());
					},
					fireHide: () => {
						onDidHideCallbacks.forEach((cb) => cb());
					},
					dispose: () => {
						quickPickMock.disposed = true;
						quickPickMock.disposeCount++;
					},
					selectedItems: [] as Array<vscode.QuickPickItem & { value: string }>,
					waitUntilShown: () => shownPromise,
					fireChangeValue: (value: string) => {
						quickPickMock.value = value;
						onDidChangeValueCallbacks.forEach((cb) => cb(value));
					},
					fireAccept: () => {
						onDidAcceptCallbacks.forEach((cb) => cb());
					},
				};

				return quickPickMock;
			}

			async function flushMicrotasks() {
				for (let i = 0; i < 10; i++)
					await Promise.resolve();
			}

			const lazyEnumFormFields: FormField[] = [
				{
					id: "lazy",
					description: "Search things",
					type: {
						kind: "lazyEnum",
						source: "workspace/symbols"
					},
					required: true
				}
			];

			it("handles using createQuickPick", async () => {
				const quickPickMock = createQuickPickMock();
				const createQuickPickMockFn = mock.method(vscode.window, "createQuickPick", () => quickPickMock);
				let interactionPromise: Promise<void> | undefined;

				const flow = await runInteractiveFormTest({
					formFields: lazyEnumFormFields,
					lazyEnumEntries: [
						{ value: "custom-lazy-val", description: "Custom Lazy Value" }
					],
					mockUserInteraction() {
						interactionPromise = (async () => {
							try {
								await quickPickMock.waitUntilShown();
								quickPickMock.selectedItems = [{ label: "Custom Lazy Value", value: "custom-lazy-val" }];
								quickPickMock.fireAccept();
							} finally {
								if (!quickPickMock.disposed)
									quickPickMock.hide();
							}
						})();
					}
				});
				await interactionPromise;

				assert.equal(createQuickPickMockFn.mock.callCount(), 1);
				assert.deepEqual(flow.executeCallRequestParams.formAnswers, [
					{ id: "lazy", value: "custom-lazy-val" }
				]);
			});

			it("cancels pending debounce timer when accepted within debounce window", async () => {
				mock.timers.enable({ apis: ["setTimeout"] });
				try {
					const quickPickMock = createQuickPickMock({ deferHide: true });
					mock.method(vscode.window, "createQuickPick", () => quickPickMock);
					const queries: string[] = [];
					let interactionPromise: Promise<void> | undefined;

					const flow = await runInteractiveFormTest({
						formFields: lazyEnumFormFields,
						onListEnum: (query) => {
							queries.push(query);
							return Promise.resolve([{ value: "initial-val", description: "Initial Value" }]);
						},
						mockUserInteraction() {
							interactionPromise = (async () => {
								try {
									await quickPickMock.waitUntilShown();
									await flushMicrotasks();
									assert.deepEqual(queries, [""]);
									assert.equal(quickPickMock.busy, false);

									quickPickMock.fireChangeValue("Main");
									mock.timers.tick(200);
									quickPickMock.selectedItems = [{ label: "Initial Value", value: "initial-val" }];
									quickPickMock.fireAccept();

									// Advance past debounce window before hide completes (simulating async VS Code hide).
									mock.timers.tick(500);
									await flushMicrotasks();
									assert.deepEqual(queries, [""]);
									assert.equal(quickPickMock.items.length, 1);
									assert.equal(quickPickMock.busy, false);

									quickPickMock.fireHide();
								} finally {
									if (!quickPickMock.disposed)
										quickPickMock.fireHide();
								}
							})();
						}
					});
					await interactionPromise;

					assert.equal(quickPickMock.disposeCount, 1);
					assert.equal(quickPickMock.busyAssignmentsAfterDispose, 0);
					assert.equal(quickPickMock.itemsAssignmentsAfterDispose, 0);
					assert.deepEqual(flow.executeCallRequestParams.formAnswers, [
						{ id: "lazy", value: "initial-val" }
					]);
				} finally {
					mock.timers.reset();
				}
			});

			it("cancels pending debounce timer when hidden within debounce window", async () => {
				mock.timers.enable({ apis: ["setTimeout"] });
				try {
					const quickPickMock = createQuickPickMock();
					mock.method(vscode.window, "createQuickPick", () => quickPickMock);
					const queries: string[] = [];
					let interactionPromise: Promise<void> | undefined;

					const flow = await runInteractiveFormTest({
						formFields: lazyEnumFormFields,
						onListEnum: (query) => {
							queries.push(query);
							return Promise.resolve([{ value: "initial-val", description: "Initial Value" }]);
						},
						mockUserInteraction() {
							interactionPromise = (async () => {
								try {
									await quickPickMock.waitUntilShown();
									await flushMicrotasks();
									assert.deepEqual(queries, [""]);

									quickPickMock.fireChangeValue("esc_within_400ms");
									mock.timers.tick(200);
									quickPickMock.hide();

									mock.timers.tick(500);
									await flushMicrotasks();
									assert.deepEqual(queries, [""]);
								} finally {
									if (!quickPickMock.disposed)
										quickPickMock.hide();
								}
							})();
						}
					});
					await interactionPromise;

					assert.equal(quickPickMock.disposeCount, 1);
					assert.equal(quickPickMock.busyAssignmentsAfterDispose, 0);
					assert.equal(quickPickMock.itemsAssignmentsAfterDispose, 0);
					assert.equal(flow.executeCallRequestParams, null);
					assert.equal(flow.result, undefined);
				} finally {
					mock.timers.reset();
				}
			});

			it("ignores in-flight response and error arriving after dismissal", async () => {
				mock.timers.enable({ apis: ["setTimeout"] });
				try {
					const quickPickMock = createQuickPickMock();
					mock.method(vscode.window, "createQuickPick", () => quickPickMock);
					let resolveInitial!: (entries: FormEnumEntry[]) => void;
					let rejectSecond!: (err: Error) => void;
					let callIndex = 0;
					let interactionPromise: Promise<void> | undefined;

					const flow = await runInteractiveFormTest({
						formFields: lazyEnumFormFields,
						onListEnum: () => {
							callIndex++;
							if (callIndex === 1) {
								return new Promise<FormEnumEntry[]>((resolve) => {
									resolveInitial = resolve;
								});
							}
							return new Promise<FormEnumEntry[]>((_, reject) => {
								rejectSecond = reject;
							});
						},
						mockUserInteraction() {
							interactionPromise = (async () => {
								try {
									await quickPickMock.waitUntilShown();
									assert.equal(quickPickMock.busy, true);

									// Trigger a second search so two requests are pending, then dismiss before either finishes.
									quickPickMock.fireChangeValue("abc");
									mock.timers.tick(400);
									assert.equal(callIndex, 2);

									quickPickMock.hide();
									assert.equal(quickPickMock.disposed, true);

									resolveInitial([{ value: "late-val", description: "Late Value" }]);
									rejectSecond(new Error("late failure"));
									await flushMicrotasks();
								} finally {
									if (!quickPickMock.disposed)
										quickPickMock.hide();
								}
							})();
						}
					});
					await interactionPromise;

					assert.equal(quickPickMock.items.length, 0);
					assert.equal(quickPickMock.busyAssignmentsAfterDispose, 0);
					assert.equal(quickPickMock.itemsAssignmentsAfterDispose, 0);
					assert.equal(flow.executeCallRequestParams, null);
				} finally {
					mock.timers.reset();
				}
			});

			it("ignores stale responses and keeps busy until latest request completes", async () => {
				mock.timers.enable({ apis: ["setTimeout"] });
				try {
					const quickPickMock = createQuickPickMock();
					mock.method(vscode.window, "createQuickPick", () => quickPickMock);
					const deferred = new Map<string, { resolve: (entries: FormEnumEntry[] | undefined) => void; reject: (err: Error) => void }>();
					const getDeferred = (query: string) => {
						const entry = deferred.get(query);
						assert.ok(entry, `Expected deferred request for "${query}"`);
						return entry;
					};
					let interactionPromise: Promise<void> | undefined;

					const flow = await runInteractiveFormTest({
						formFields: lazyEnumFormFields,
						onListEnum: (query) => {
							if (query === "")
								return Promise.resolve([]);
							return new Promise<FormEnumEntry[] | undefined>((resolve, reject) => {
								deferred.set(query, { resolve, reject });
							});
						},
						mockUserInteraction() {
							interactionPromise = (async () => {
								try {
									await quickPickMock.waitUntilShown();
									await flushMicrotasks();
									assert.equal(quickPickMock.busy, false);

									// Start slow query "p", then newer slower query "pq".
									quickPickMock.fireChangeValue("p");
									mock.timers.tick(400);
									assert.equal(quickPickMock.busy, true);

									quickPickMock.fireChangeValue("pq");
									mock.timers.tick(400);
									assert.equal(quickPickMock.busy, true);

									// Older "p" finishes first while "pq" is still pending -> must not overwrite items or clear busy.
									getDeferred("p").resolve([{ value: "stale-p", description: "Stale P" }]);
									await flushMicrotasks();
									assert.equal(quickPickMock.busy, true);
									assert.equal(quickPickMock.items.length, 0);

									// Start "a" and "ab", where "ab" finishes before "a" (and "a" later resolves and another older query rejects).
									quickPickMock.fireChangeValue("a");
									mock.timers.tick(400);
									quickPickMock.fireChangeValue("ab");
									mock.timers.tick(400);

									// Newer "ab" finishes first.
									getDeferred("ab").resolve([{ value: "fresh-ab", description: "Fresh AB" }]);
									await flushMicrotasks();
									assert.equal(quickPickMock.busy, false);
									assert.deepEqual(quickPickMock.items.map((i) => i.value), ["fresh-ab"]);

									// Late "pq" resolves to undefined and late "a" rejects -> neither must overwrite or clear "fresh-ab" items.
									getDeferred("pq").resolve(undefined);
									getDeferred("a").reject(new Error("stale failure"));
									await flushMicrotasks();
									assert.equal(quickPickMock.busy, false);
									assert.deepEqual(quickPickMock.items.map((i) => i.value), ["fresh-ab"]);

									// Start "x" and "xy" where late "x" resolves with non-empty entries after "xy" finishes.
									quickPickMock.fireChangeValue("x");
									mock.timers.tick(400);
									quickPickMock.fireChangeValue("xy");
									mock.timers.tick(400);
									getDeferred("xy").resolve([{ value: "fresh-xy", description: "Fresh XY" }]);
									await flushMicrotasks();
									getDeferred("x").resolve([{ value: "stale-x", description: "Stale X" }]);
									await flushMicrotasks();
									assert.equal(quickPickMock.busy, false);
									assert.deepEqual(quickPickMock.items.map((i) => i.value), ["fresh-xy"]);

									quickPickMock.selectedItems = [quickPickMock.items[0]];
									quickPickMock.fireAccept();
								} finally {
									if (!quickPickMock.disposed)
										quickPickMock.hide();
								}
							})();
						}
					});
					await interactionPromise;

					assert.deepEqual(flow.executeCallRequestParams.formAnswers, [
						{ id: "lazy", value: "fresh-xy" }
					]);
				} finally {
					mock.timers.reset();
				}
			});
		});

		describe("file input", () => {
			it("handles for existing resource using showOpenDialog", async () => {
				const existingFolderUri = vscode.workspace.workspaceFolders![0].uri;
				const nonExistentFileUri = vscode.Uri.joinPath(vscode.workspace.workspaceFolders![0].uri, "non_existent_file.txt");

				// eslint-disable-next-line @typescript-eslint/require-await -- Keep exceptions async.
				const showOpenDialogMock = mock.method(vscode.window, "showOpenDialog", async (options: vscode.OpenDialogOptions) => {
					assert.equal(options.defaultUri?.toString(), existingFolderUri.toString());
					assert.equal(options.canSelectFiles, true);
					assert.equal(options.canSelectFolders, false);
					assert.equal(options.title, "Select existing workspace file");
					assert.deepEqual(options.filters, { "Supported Files": ["dart"] });
					return [vscode.Uri.parse("file:///workspace/app.dart")];
				});

				const flow = await runInteractiveFormTest({
					formFields: [
						{
							id: "existingFile",
							description: "Select existing workspace file",
							type: {
								kind: "file",
								existence: FileExistence.Existing,
								type: FileType.Regular,
								filters: ["dart"],
							},
							required: true,
							default: nonExistentFileUri.toString(),
						}
					],
				});

				assert.equal(showOpenDialogMock.mock.callCount(), 1);
				assert.deepEqual(flow.executeCallRequestParams.formAnswers, [
					{ id: "existingFile", value: "file:///workspace/app.dart" }
				]);
			});

			it("handles for new resource using showSaveDialog", async () => {
				// eslint-disable-next-line @typescript-eslint/require-await -- Keep exceptions async.
				const showSaveDialogMock = mock.method(vscode.window, "showSaveDialog", async (options: vscode.SaveDialogOptions) => {
					assert.equal(options.title, "Create new output file");
					return vscode.Uri.parse("file:///workspace/output.dart");
				});

				const flow = await runInteractiveFormTest({
					formFields: [
						{
							id: "newFile",
							description: "Create new output file",
							type: {
								kind: "file",
								existence: FileExistence.New,
								type: FileType.Regular
							},
							required: true
						}
					],
				});

				assert.equal(showSaveDialogMock.mock.callCount(), 1);
				assert.deepEqual(flow.executeCallRequestParams.formAnswers, [
					{ id: "newFile", value: "file:///workspace/output.dart" }
				]);
			});

			it("handles for existing or new resource via additional QuickPick", async () => {
				const showQuickPickMock = mock.method(vscode.window, "showQuickPick", <T>(items: T[]) => Promise.resolve(items[0]));

				const showOpenDialogMock = mock.method(vscode.window, "showOpenDialog", () => Promise.resolve([vscode.Uri.parse("file:///workspace/selected.dart")]));

				// eslint-disable-next-line no-bitwise
				const combinationExistence = FileExistence.New | FileExistence.Existing;

				const flow = await runInteractiveFormTest({
					formFields: [
						{
							id: "anyFile",
							description: "Pick any file",
							type: {
								kind: "file",
								existence: combinationExistence,
								type: FileType.Regular
							},
							required: true
						}
					],
				});

				assert.equal(showQuickPickMock.mock.callCount(), 1);
				assert.equal(showOpenDialogMock.mock.callCount(), 1);
				assert.deepEqual(flow.executeCallRequestParams.formAnswers, [
					{ id: "anyFile", value: "file:///workspace/selected.dart" }
				]);
			});
		});

		describe("list", () => {
			it("handles and validates required strings", async () => {
				// eslint-disable-next-line @typescript-eslint/require-await -- Keep exceptions async.
				const showInputBoxMock = mock.method(vscode.window, "showInputBox", async (options: vscode.InputBoxOptions) => {
					assert.equal(options.prompt, "Tags (comma separated)");

					// Check validation.
					// eslint-disable-next-line @typescript-eslint/unbound-method
					assert.ok(options.validateInput);
					assert.deepStrictEqual(options.validateInput(""), error("Please enter at least one item"));
					assert.deepStrictEqual(options.validateInput(" "), error("Please enter at least one item"));
					assert.deepStrictEqual(options.validateInput("apple, banana"), null);
					assert.deepStrictEqual(options.validateInput("apple, foo"), warning('Should not be "foo"'));
					// Error validation should come first, even across multiple items.
					assert.deepStrictEqual(options.validateInput("apple, foo, bar"), error('Cannot be "bar"'));

					return "apple, banana, cherry";
				});

				const flow = await runInteractiveFormTest({
					formFields: [
						{
							id: "tags",
							description: "Tags",
							type: {
								kind: "list",
								elementType: {
									kind: "string",
									validators: [
										{
											kind: "regex",
											pattern: "^foo$", matchIsValid: false, severity: ValidationSeverity.Warning,
											message: 'Should not be "foo"'
										},
										{
											kind: "regex",
											pattern: "^bar$", matchIsValid: false, severity: ValidationSeverity.Error,
											message: 'Cannot be "bar"'
										}
									]
								}
							},
							required: true
						}
					],
				});

				assert.equal(showInputBoxMock.mock.callCount(), 1);
				assert.deepEqual(flow.executeCallRequestParams.formAnswers, [
					{ id: "tags", value: ["apple", "banana", "cherry"] }
				]);
			});

			it("handles and validates optional strings", async () => {
				// eslint-disable-next-line @typescript-eslint/require-await -- Keep exceptions async.
				const showInputBoxMock = mock.method(vscode.window, "showInputBox", async (options: vscode.InputBoxOptions) => {
					assert.equal(options.prompt, "Tags (comma separated)");

					// All inputs are allowed for optional fields.
					// eslint-disable-next-line @typescript-eslint/unbound-method
					assert.ok(options.validateInput);
					assert.deepStrictEqual(options.validateInput(""), null);
					assert.deepStrictEqual(options.validateInput("   "), null);

					return "   ";
				});

				const flow = await runInteractiveFormTest({
					formFields: [
						{
							id: "tags",
							description: "Tags",
							type: {
								kind: "list",
								elementType: { kind: "string" }
							},
							required: false
						}
					],
				});

				assert.equal(showInputBoxMock.mock.callCount(), 1);
				assert.deepEqual(flow.executeCallRequestParams.formAnswers, [
					{ id: "tags", value: null }
				]);
			});

			it("handles and validates required numbers", async () => {
				// eslint-disable-next-line @typescript-eslint/require-await -- Keep exceptions async.
				const showInputBoxMock = mock.method(vscode.window, "showInputBox", async (options: vscode.InputBoxOptions) => {
					assert.equal(options.prompt, "Ages (comma separated)");

					// Check validation.
					// eslint-disable-next-line @typescript-eslint/unbound-method
					assert.ok(options.validateInput);
					assert.deepStrictEqual(options.validateInput(""), error("Please enter at least one item"));
					assert.deepStrictEqual(options.validateInput(" "), error("Please enter at least one item"));
					assert.deepStrictEqual(options.validateInput("10, not a number, 20"), error("Please enter only valid numbers"));
					assert.deepStrictEqual(options.validateInput("10, 20"), null);

					return "10, 20";
				});

				const flow = await runInteractiveFormTest({
					formFields: [
						{
							id: "ages",
							description: "Ages",
							type: {
								kind: "list",
								elementType: { kind: "number" }
							},
							required: true
						}
					],
				});

				assert.equal(showInputBoxMock.mock.callCount(), 1);
				assert.deepEqual(flow.executeCallRequestParams.formAnswers, [
					{ id: "ages", value: [10, 20] }
				]);
			});

			it("handles and validates optional numbers", async () => {
				// eslint-disable-next-line @typescript-eslint/require-await -- Keep exceptions async.
				const showInputBoxMock = mock.method(vscode.window, "showInputBox", async (options: vscode.InputBoxOptions) => {
					assert.equal(options.prompt, "Ages (comma separated)");

					// All inputs are allowed for optional fields, but they
					// must still be numbers.
					// eslint-disable-next-line @typescript-eslint/unbound-method
					assert.ok(options.validateInput);
					assert.deepStrictEqual(options.validateInput(""), null);
					assert.deepStrictEqual(options.validateInput("   "), null);
					assert.deepStrictEqual(options.validateInput("10, not a number, 20"), error("Please enter only valid numbers"));

					return "";
				});

				const flow = await runInteractiveFormTest({
					formFields: [
						{
							id: "ages",
							description: "Ages",
							type: {
								kind: "list",
								elementType: { kind: "number" }
							},
							required: false
						}
					],
				});

				assert.equal(showInputBoxMock.mock.callCount(), 1);
				assert.deepEqual(flow.executeCallRequestParams.formAnswers, [
					{ id: "ages", value: null }
				]);
			});

			it("warns and fails when list elements are unsupported", async () => {
				// eslint-disable-next-line @typescript-eslint/require-await -- Keep exceptions async.
				const showErrorMessageMock = mock.method(vscode.window, "showErrorMessage", async (msg: string) => {
					assert.ok(msg.includes("List input for bool is not supported"));
					return undefined;
				});

				const flow = await runInteractiveFormTest({
					formFields: [
						{
							id: "boolList",
							description: "Bools",
							type: {
								kind: "list",
								elementType: { kind: "bool" }
							},
							required: true
						}
					],
				});

				assert.equal(showErrorMessageMock.mock.callCount(), 1);
				assert.equal(flow.executeCallRequestParams, null);
			});
		});
	});

	describe("validation and errors", () => {
		it("shows warning messages for validation errors from the server", async () => {
			const showWarningMessageMock = mock.method(vscode.window, "showWarningMessage", () => Promise.resolve(undefined));

			const showInputBoxMock = mock.method(vscode.window, "showInputBox", () => Promise.resolve("user-attempt"));

			const flow = await runInteractiveFormTest({
				formFields: [
					{
						id: "username",
						description: "Username",
						type: { kind: "string" },
						required: true,
						error: "Username is already taken"
					}
				],
				mockUserInteraction() { }
			});

			assert.ok(flow);
			assert.equal(showInputBoxMock.mock.callCount(), 1);
			const warnings = showWarningMessageMock.mock.calls.map((c) => c.arguments[0]!);
			assert.ok(warnings.includes("Question 1: Username is already taken"));
		});

		it("aborts when the server exceeds maximum retry attempts", async () => {
			const showWarningMessageMock = mock.method(vscode.window, "showWarningMessage", () => Promise.resolve(undefined));

			mock.method(vscode.window, "showInputBox", () => Promise.resolve("some-input"));

			const flow = await runInteractiveFormTest({
				formFields: [
					{
						id: "forever",
						description: "Try again",
						type: { kind: "string" },
						required: true
					}
				],
				returnFormFieldsIndefinitely: true,
			});

			assert.equal(flow.result, undefined);
			assert.equal(flow.resolveCallCount, 5);

			const warnings = showWarningMessageMock.mock.calls.map((c) => c.arguments[0]!);
			assert.ok(warnings.some((w: string) => w.includes("exceeds the maximum allowed attempts")));
		});

		it("cancels execution if the user cancels an input prompt", async () => {
			const showInputBoxMock = mock.method(vscode.window, "showInputBox", () => Promise.resolve(undefined));

			const flow = await runInteractiveFormTest({
				formFields: [
					{
						id: "cancelled",
						description: "Enter string",
						type: { kind: "string" },
						required: true
					}
				],
				mockUserInteraction() { }
			});

			assert.equal(showInputBoxMock.mock.callCount(), 1);
			assert.equal(flow.executeCallRequestParams, null);
			assert.equal(flow.result, undefined);
		});
	});
});


/**
 * Helper to run form tests and verify command execution/resolution flow.
 */
async function runInteractiveFormTest(params: {
	// Fields to return from `/resolve`.
	formFields?: FormField[];
	// Function to call to allow the test to simulate user interaction.
	mockUserInteraction?: () => void;
	// If testing lazy enum, the mock response to return from `interactive/listEnum`.
	lazyEnumEntries?: Array<{ value: string; description: string }>;
	// Server capabilities. If not supplied, we assume interactive forms are supported.
	serverCapabilities?: ServerCapabilities;
	// Whether `/resolve` should keep returning formFields indefinitely. If not set, will
	// only return formFields on the first request.
	returnFormFieldsIndefinitely?: boolean;
	// The command to execute.
	command?: string;
	// The arguments to pass to the command.
	commandArguments?: string[];
	// Optional custom handler for `interactive/listEnum` queries.
	onListEnum?: (query: string) => FormEnumEntry[] | Promise<FormEnumEntry[] | undefined> | undefined;
}) {
	// Options passed to the client. Our middleware gets installed here.
	const clientOptions: LanguageClientOptions = {};

	// How many times `/resolve` was called.
	let resolveCallCount = 0;

	// Capture the params send to the underlying execute command for test
	// validation.
	let executeCallRequestParams: Record<string, unknown> | null = null;

	const serverCapabilities = params.serverCapabilities ?? {
		experimental: {
			interactiveResolveProvider: {
				kinds: ["command"]
			}
		}
	};

	const mockClient = {
		clientOptions,
		initializeResult: {
			capabilities: serverCapabilities
		},
		sendRequest: async (method: string, requestParams: Record<string, unknown>) => {
			if (method === "command/resolve") {
				resolveCallCount++;
				if (resolveCallCount === 1 || params.returnFormFieldsIndefinitely) {
					return {
						command: requestParams.command,
						arguments: requestParams.arguments,
						formFields: params.formFields,
						formAnswers: requestParams.formAnswers
					};
				} else {
					return {
						command: requestParams.command,
						arguments: requestParams.arguments,
						formAnswers: requestParams.formAnswers
					};
				}
			}
			if (method === "interactive/listEnum") {
				assert.ok(requestParams.source);
				assert.notEqual(requestParams.query, undefined); // Will be empty string for initial request.
				if (params.onListEnum && typeof requestParams.query === "string")
					return params.onListEnum(requestParams.query);
				return params.lazyEnumEntries;
			}
			if (method === "workspace/executeCommand") {
				assert.ok(requestParams.command);
				assert.ok(requestParams.arguments);
				executeCallRequestParams = requestParams;
				return { success: true };
			}
			throw new Error(`Unknown request to mock client: ${method}`);
		},
		handleFailedRequest: (_type: unknown, _value: unknown, requestError: unknown, _token: unknown) => {
			throw requestError;
		}
	} as unknown as LanguageClient;

	new InteractiveFormsFeature(mockClient);

	// Trigger any mock user interaction function provided by the test.
	if (params.mockUserInteraction)
		params.mockUserInteraction();

	// Execute the middleware with a stub next function.
	const executeCommand = clientOptions.middleware!.executeCommand!;
	const nextMock = mock.fn();
	const result = await executeCommand(params.command ?? "testCommand", params.commandArguments ?? ["testArg1"], nextMock) as unknown;

	// Return anything that the test may require to verify against.
	return {
		result, // executeCommand response.
		executeCallRequestParams: executeCallRequestParams!, // params passed to the final executeCommand() after form completion.
		nextMock, // Mock used as the next() implementation (called in middleware when not completing forms).
		resolveCallCount, // The number of times `/resolve` was called.
	};
}

function error(message: string) {
	return { message, severity: vscode.InputBoxValidationSeverity.Error };
}

function warning(message: string) {
	return { message, severity: vscode.InputBoxValidationSeverity.Warning };
}

