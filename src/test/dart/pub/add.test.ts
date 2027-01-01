import { strict as assert } from "assert";
import * as fs from "fs";
import * as path from "path";
import * as sinon from "sinon";
import * as vs from "vscode";
import { ExtensionRestartReason } from "../../../shared/constants";
import { PackageCacheData } from "../../../shared/pub/pub_add";
import { PromiseCompleter } from "../../../shared/utils";
import { fsPath } from "../../../shared/utils/fs";
import { activate, createTempPubPackage, currentDoc, defer, getCodeActions, getRandomTempFolder, helloWorldExampleSubFolder, helloWorldFolder, helloWorldPubspec, privateApi, rangeOf, sb, setTestContent, waitForNextAnalysis } from "../../helpers";
import { ChildProcessSpawnStub } from "../../mocks/child_process_spawn_stub";

describe("pub add", () => {
	const pubspecPath = fsPath(helloWorldPubspec);
	beforeEach("activate", () => activate());

	function pubspecContainsPackage(packageName: string) {
		const contents = fs.readFileSync(pubspecPath);
		return contents.includes(`\n  ${packageName}:`);
	}

	function stubQuickPick(result: string | { label: string; marker?: "PATH" | "GIT"; packageNames?: string } | undefined, userInput = "", dismissed = false) {
		const handlers: {
			onDidAccept?: () => void;
			onDidChangeValue?: (value: string) => void;
			onDidHide?: () => void;
		} = {};
		const quickPick = {
			dispose: sb.stub(),
			items: [] as vs.QuickPickItem[],
			onDidAccept: sb.stub().callsFake((handler: () => void) => {
				handlers.onDidAccept = handler;
				return { dispose: () => undefined };
			}),
			onDidChangeValue: sb.stub().callsFake((handler: (value: string) => void) => {
				handlers.onDidChangeValue = handler;
				return { dispose: () => undefined };
			}),
			onDidHide: sb.stub().callsFake((handler: () => void) => {
				handlers.onDidHide = handler;
				return { dispose: () => undefined };
			}),
			placeholder: undefined as string | undefined,
			selectedItems: typeof result === "string" || !result ? [] : [result],
			show: sb.stub().callsFake(() => {
				if (dismissed) {
					handlers.onDidHide?.();
					return;
				}
				quickPick.value = userInput;
				handlers.onDidChangeValue?.(userInput);
				handlers.onDidAccept?.();
			}),
			title: undefined as string | undefined,
			value: "",
		};

		sb.stub(vs.window, "createQuickPick").returns(quickPick as unknown as vs.QuickPick<vs.QuickPickItem>);

		return quickPick;
	}

	it("can add a dependency using command", async () => {
		const spawn = ChildProcessSpawnStub.dartPub();
		sb.stub(privateApi.addDependencyCommand, "promptForPackageInfo").resolves("collection");
		sb.stub(vs.window, "showQuickPick").resolves([{ path: fsPath(helloWorldFolder) }]);

		await vs.commands.executeCommand("dart.addDependency");

		spawn.assertDartCalls([{ cwd: fsPath(helloWorldFolder), args: ["pub", "add", "collection"] }]);
	});

	it("can add a dependency to multiple projects", async () => {
		const spawn = ChildProcessSpawnStub.dartPub();
		sb.stub(privateApi.addDependencyCommand, "promptForPackageInfo").resolves("collection");
		sb.stub(vs.window, "showQuickPick").callsFake((items: Array<vs.QuickPickItem & { path: string }>) => {
			// Ensure the `picked` fields are set correctly.
			assert.equal(items.length, 2);
			assert.equal(items[0].path, fsPath(helloWorldFolder));
			assert.equal(items[0].picked, true);
			assert.equal(items[1].path, fsPath(helloWorldExampleSubFolder));
			assert.equal(items[1].picked, false);
			return items;
		});

		await vs.commands.executeCommand("dart.addDependency");

		spawn.assertDartCalls([
			{ cwd: fsPath(helloWorldFolder), args: ["pub", "add", "collection"] },
			{ cwd: fsPath(helloWorldExampleSubFolder), args: ["pub", "add", "collection"] },
		]);
	});

	for (const separator of [",", " ", ", "]) {
		it(`can add multiple dependencies separated by "${separator}" using command`, async () => {
			const spawn = ChildProcessSpawnStub.dartPub();
			sb.stub(privateApi.addDependencyCommand, "promptForPackageInfo").resolves(`path${separator}crypto`);
			sb.stub(vs.window, "showQuickPick").resolves([{ path: fsPath(helloWorldFolder) }]);

			await vs.commands.executeCommand("dart.addDependency");

			spawn.assertDartCalls([{ cwd: fsPath(helloWorldFolder), args: ["pub", "add", "path", "crypto"] }]);
		});
	}

	it("can add a dependency with trailing whitespace using command", async () => {
		const spawn = ChildProcessSpawnStub.dartPub();
		sb.stub(privateApi.addDependencyCommand, "promptForPackageInfo").resolves("collection ");
		sb.stub(vs.window, "showQuickPick").resolves([{ path: fsPath(helloWorldFolder) }]);

		await vs.commands.executeCommand("dart.addDependency");

		spawn.assertDartCalls([{ cwd: fsPath(helloWorldFolder), args: ["pub", "add", "collection"] }]);
	});

	it("can add a dev-dependency using command", async () => {
		const spawn = ChildProcessSpawnStub.dartPub();
		sb.stub(privateApi.addDependencyCommand, "promptForPackageInfo").resolves("collection");
		sb.stub(vs.window, "showQuickPick").resolves([{ path: fsPath(helloWorldFolder) }]);

		await vs.commands.executeCommand("dart.addDevDependency");

		spawn.assertDartCalls([{ cwd: fsPath(helloWorldFolder), args: ["pub", "add", "collection", "--dev"] }]);
	});

	it("can remove a dependency using the tree view command", async () => {
		const spawn = ChildProcessSpawnStub.dartPub();

		await vs.commands.executeCommand("_dart.removeDependency", helloWorldFolder, "convert");

		spawn.assertDartCalls([{ cwd: fsPath(helloWorldFolder), args: ["pub", "remove", "convert"] }]);
	});

	it("can remove a dependency using a string folder path", async () => {
		const spawn = ChildProcessSpawnStub.dartPub();

		await vs.commands.executeCommand("_dart.removeDependency", fsPath(helloWorldFolder), "convert");

		spawn.assertDartCalls([{ cwd: fsPath(helloWorldFolder), args: ["pub", "remove", "convert"] }]);
	});

	it("can add a dependency by selecting a package dropdown item", async () => {
		const spawn = ChildProcessSpawnStub.dartPub();
		sb.stub(privateApi.addDependencyCommand, "promptForPackageInfo").resolves({ label: "collection", marker: undefined, packageNames: "collection" });
		sb.stub(vs.window, "showQuickPick").resolves([{ path: fsPath(helloWorldFolder) }]);

		await vs.commands.executeCommand("dart.addDependency");

		spawn.assertDartCalls([{ cwd: fsPath(helloWorldFolder), args: ["pub", "add", "collection"] }]);
	});

	it("skips the project picker when dart.addDependency receives a Uri", async () => {
		const spawn = ChildProcessSpawnStub.dartPub();
		sb.stub(privateApi.addDependencyCommand, "promptForPackageInfo").resolves("collection");
		const showQuickPick = sb.stub(vs.window, "showQuickPick");

		await vs.commands.executeCommand("dart.addDependency", helloWorldFolder);

		assert.equal(showQuickPick.called, false);
		spawn.assertDartCalls([{ cwd: fsPath(helloWorldFolder), args: ["pub", "add", "collection"] }]);
	});

	it("can add a local path dependency by pasting a path", async () => {
		const spawn = ChildProcessSpawnStub.dartPub();
		const tempFolder = createTempPubPackage("local_pkg");
		const localPkgPath = fsPath(vs.Uri.file(tempFolder));
		sb.stub(privateApi.addDependencyCommand, "promptForPackageInfo").resolves(localPkgPath);
		sb.stub(vs.window, "showQuickPick").resolves([{ path: fsPath(helloWorldFolder) }]);

		await vs.commands.executeCommand("dart.addDependency");

		spawn.assertDartCalls([{ cwd: fsPath(helloWorldFolder), args: ["pub", "add", "local_pkg", `--path=${localPkgPath}`] }]);
	});

	it("can add a local path dependency by selecting the PATH option", async () => {
		const spawn = ChildProcessSpawnStub.dartPub();
		const tempFolder = createTempPubPackage("selected_local_pkg");
		const localPkgPath = fsPath(vs.Uri.file(tempFolder));
		sb.stub(privateApi.addDependencyCommand, "promptForPackageInfo").resolves({ label: "Local Path Package", marker: "PATH" });
		sb.stub(vs.window, "showOpenDialog").resolves([vs.Uri.file(tempFolder)]);
		sb.stub(vs.window, "showQuickPick").resolves([{ path: fsPath(helloWorldFolder) }]);

		await vs.commands.executeCommand("dart.addDependency");

		spawn.assertDartCalls([{ cwd: fsPath(helloWorldFolder), args: ["pub", "add", "selected_local_pkg", `--path=${localPkgPath}`] }]);
	});

	it("can add a dependency by URL by pasting", async () => {
		const spawn = ChildProcessSpawnStub.dartPub();
		sb.stub(privateApi.addDependencyCommand, "promptForPackageInfo").resolves("https://github.com/dart-lang/timing");
		sb.stub(privateApi.addDependencyCommand, "promptForPackageName").resolves("timing");
		sb.stub(privateApi.addDependencyCommand, "promptForGitRef").resolves("");
		sb.stub(privateApi.addDependencyCommand, "promptForGitPath").resolves("");
		sb.stub(vs.window, "showQuickPick").resolves([{ path: fsPath(helloWorldFolder) }]);

		await vs.commands.executeCommand("dart.addDependency");

		spawn.assertDartCalls([{ cwd: fsPath(helloWorldFolder), args: ["pub", "add", "timing", "--git-url=https://github.com/dart-lang/timing"] }]);
	});

	it("can add a dependency by URL with ref and path", async () => {
		const spawn = ChildProcessSpawnStub.dartPub();
		sb.stub(privateApi.addDependencyCommand, "promptForPackageInfo").resolves("https://github.com/dart-lang/timing");
		sb.stub(privateApi.addDependencyCommand, "promptForPackageName").resolves("timing");
		sb.stub(privateApi.addDependencyCommand, "promptForGitRef").resolves("main");
		sb.stub(privateApi.addDependencyCommand, "promptForGitPath").resolves("packages/timing");
		sb.stub(vs.window, "showQuickPick").resolves([{ path: fsPath(helloWorldFolder) }]);

		await vs.commands.executeCommand("dart.addDependency");

		spawn.assertDartCalls([{
			args: ["pub", "add", "timing", "--git-url=https://github.com/dart-lang/timing", "--git-ref=main", "--git-path=packages/timing"],
			cwd: fsPath(helloWorldFolder),
		}]);
	});

	it("can add a dependency by URL by selecting the GIT option", async () => {
		const spawn = ChildProcessSpawnStub.dartPub();
		sb.stub(privateApi.addDependencyCommand, "promptForPackageInfo").resolves({ label: "Git Repository URL", marker: "GIT" });
		sb.stub(privateApi.addDependencyCommand, "promptForGitUrl").resolves("https://github.com/dart-lang/timing");
		sb.stub(privateApi.addDependencyCommand, "promptForPackageName").resolves("timing");
		sb.stub(privateApi.addDependencyCommand, "promptForGitRef").resolves("");
		sb.stub(privateApi.addDependencyCommand, "promptForGitPath").resolves("");
		sb.stub(vs.window, "showQuickPick").resolves([{ path: fsPath(helloWorldFolder) }]);

		await vs.commands.executeCommand("dart.addDependency");

		spawn.assertDartCalls([{ cwd: fsPath(helloWorldFolder), args: ["pub", "add", "timing", "--git-url=https://github.com/dart-lang/timing"] }]);
	});

	it("does not run pub add when package selection is cancelled", async () => {
		const spawn = ChildProcessSpawnStub.dartPub();
		sb.stub(privateApi.addDependencyCommand, "promptForPackageInfo").resolves(undefined);
		const showQuickPick = sb.stub(vs.window, "showQuickPick");

		await vs.commands.executeCommand("dart.addDependency");

		assert.equal(showQuickPick.called, false);
		spawn.assertDartCalls([]);
	});

	it("does not run pub add when project selection is cancelled", async () => {
		const spawn = ChildProcessSpawnStub.dartPub();
		sb.stub(privateApi.addDependencyCommand, "promptForPackageInfo").resolves("collection");
		sb.stub(vs.window, "showQuickPick").resolves(undefined);

		await vs.commands.executeCommand("dart.addDependency");

		spawn.assertDartCalls([]);
	});

	it("does not run pub add when Git URL prompt is cancelled", async () => {
		const spawn = ChildProcessSpawnStub.dartPub();
		sb.stub(privateApi.addDependencyCommand, "promptForPackageInfo").resolves({ label: "Git Repository URL", marker: "GIT" });
		sb.stub(privateApi.addDependencyCommand, "promptForGitUrl").resolves(undefined);

		await vs.commands.executeCommand("dart.addDependency");

		spawn.assertDartCalls([]);
	});

	it("does not run pub add when Git package name prompt is cancelled", async () => {
		const spawn = ChildProcessSpawnStub.dartPub();
		sb.stub(privateApi.addDependencyCommand, "promptForPackageInfo").resolves("https://github.com/dart-lang/timing");
		sb.stub(privateApi.addDependencyCommand, "promptForPackageName").resolves(undefined);

		await vs.commands.executeCommand("dart.addDependency");

		spawn.assertDartCalls([]);
	});

	it.skip("is available as a quick fix before the ignores", async () => {
		// Because we've enabled the depend_on_referenced_packages lint, we'll get two diagnostics
		// for this, but expect only one fix.
		const packageName = "built_value";
		assert.equal(pubspecContainsPackage(packageName), false);
		await waitForNextAnalysis(() => setTestContent(`import 'package:${packageName}/${packageName}.dart';`));

		const fixResults = await vs.commands.executeCommand<vs.CodeAction[]>("vscode.executeCodeActionProvider", currentDoc().uri, rangeOf(`|package:${packageName}|`));
		const addDependencyIndex = fixResults.findIndex((r) => r.title.includes(`Add '${packageName}' to dependencies`));
		const firstIgnoreIndex = fixResults.findIndex((r) => r.title.startsWith(`Ignore`));

		// TODO(dantup): This test fails because vscode.executeCodeActionProvider doesn't allow us to pass the diagnostic
		//  and therefore it's not attached to the fix, and VS Code sorts using the diagnostics.
		//  The functionality works when manually tested, and we should try to add a test if there becomes a way to
		//  fetch all code actions with context.

		assert.ok(addDependencyIndex >= 0);
		assert.ok(firstIgnoreIndex >= 0);
		assert.ok(firstIgnoreIndex >= addDependencyIndex);
	});

	it("can add from a quick fix if not listed in pubspec.yaml", async () => {
		// Because we've enabled the depend_on_referenced_packages lint, we'll get two diagnostics
		// for this, but expect only one fix.
		const packageName = "built_value";
		const spawn = ChildProcessSpawnStub.dartPub();
		await waitForNextAnalysis(() => setTestContent(`import 'package:${packageName}/${packageName}.dart';`));

		const [addDependencyFix] = await getCodeActions({ title: `Add '${packageName}' to dependencies`, requireExactlyOne: true }, rangeOf(`|package:${packageName}|`));

		await vs.commands.executeCommand(addDependencyFix.command!.command, ...addDependencyFix.command!.arguments!); // eslint-disable-line @typescript-eslint/no-unsafe-argument
		spawn.assertDartCalls([{ cwd: fsPath(helloWorldFolder), args: ["pub", "add", packageName] }]);
	});

	it("can add from a quick fix if listed only in dev_dependencies and imported from lib", async () => {
		const packageName = "meta";
		const spawn = ChildProcessSpawnStub.dartPub();
		assert.equal(pubspecContainsPackage(packageName), true);
		await waitForNextAnalysis(() => setTestContent(`import 'package:${packageName}/meta.dart';`));

		const range = rangeOf(`|package:${packageName}|`);
		const [addDependencyFix] = await getCodeActions({ title: `Add '${packageName}' to dependencies`, requireExactlyOne: true }, range);
		const addDevDependencyFixes = await getCodeActions({ title: `Add '${packageName}' to dev_dependencies`, waitForMatch: false }, range);
		assert.equal(addDevDependencyFixes.length, 0);

		assert.ok(addDependencyFix.command);
		await vs.commands.executeCommand(addDependencyFix.command.command, ...(addDependencyFix.command.arguments ?? [])); // eslint-disable-line @typescript-eslint/no-unsafe-argument
		spawn.assertDartCalls([{ cwd: fsPath(helloWorldFolder), args: ["pub", "add", packageName] }]);
	});

	it("cannot add from a quick fix if already listed in pubspec.yaml", async () => {
		const packageName = "convert";
		assert.equal(pubspecContainsPackage(packageName), true);
		await waitForNextAnalysis(() => setTestContent(`import 'package:${packageName}/${packageName}.dart';`));

		const fixResults = await vs.commands.executeCommand<vs.CodeAction[]>("vscode.executeCodeActionProvider", currentDoc().uri, rangeOf(`|package:${packageName}|`));
		const addDependencyFixes = fixResults.filter((r) => r.title.includes(`Add '${packageName}' to dependencies`));
		assert.equal(addDependencyFixes.length, 0);
	});

	describe("returns the correct completion items", () => {
		beforeEach(() => {
			const originalCache = privateApi.addDependencyCommand.cache;
			defer("Restore addDependencyCommand.cache", () => {
				privateApi.addDependencyCommand.cache = originalCache;
			});
			privateApi.addDependencyCommand.cache = PackageCacheData.fromPackageNames([
				"collection",
				"convert",
				"crypto",
				"path",
				"pedantic",
			]);
		});

		it("with no user input", () => {
			const results = privateApi.addDependencyCommand.getPackageEntries("")
				.map((item) => item.label);

			assert.deepStrictEqual(results, [
				"Local Path Package",
				"Git Repository URL",
				"collection",
				"convert",
				"crypto",
				"path",
				"pedantic",
			]);
		});

		it("for Flutter SDK packages", () => {
			const results = privateApi.addDependencyCommand.getPackageEntries("flutter")
				.map((item) => item.label);

			assert.deepStrictEqual(results, [
				"flutter",
				"flutter_test",
				"flutter_driver",
				"flutter_localizations",
			]);
		});

		it("for a single package prefix", () => {
			const results = privateApi.addDependencyCommand.getPackageEntries("co")
				.map((item) => item.label);

			assert.deepStrictEqual(results, [
				"collection",
				"convert",
			]);
		});

		it("for multiple packages separated by spaces", () => {
			const results = privateApi.addDependencyCommand.getPackageEntries("path co")
				.map((item) => item.label);

			assert.deepStrictEqual(results, [
				"path collection",
				"path convert",
			]);
		});

		it("for multiple packages separated by commas", () => {
			const results = privateApi.addDependencyCommand.getPackageEntries("path,co")
				.map((item) => item.label);

			assert.deepStrictEqual(results, [
				"path,collection",
				"path,convert",
			]);
		});

		it("for multiple packages separated by commas and spaces", () => {
			const results = privateApi.addDependencyCommand.getPackageEntries("path, co")
				.map((item) => item.label);

			assert.deepStrictEqual(results, [
				"path, collection",
				"path, convert",
			]);
		});

		describe("returns only the matching item when input ends with", () => {
			// We shouldn't provide the full package list for the next package due to
			// https://github.com/Dart-Code/Dart-Code/issues/5952, they should only show
			// up when a character is typed.
			it("space", () => {
				const results = privateApi.addDependencyCommand.getPackageEntries("foo ")
					.map((item) => item.label);

				assert.deepStrictEqual(results, ["foo "]);
			});

			it("comma", () => {
				const results = privateApi.addDependencyCommand.getPackageEntries("foo,")
					.map((item) => item.label);

				// Th improve formatting, we inject a space if the user doesn't type it.
				assert.deepStrictEqual(results, ["foo, "]);
			});

			it("comma space", () => {
				const results = privateApi.addDependencyCommand.getPackageEntries("foo, ")
					.map((item) => item.label);

				assert.deepStrictEqual(results, ["foo, "]);
			});
		});

		describe("with dev: prefix", () => {
			it("and no package name", () => {
				const results = privateApi.addDependencyCommand.getPackageEntries("dev:")
					.map((item) => item.label);

				assert.deepStrictEqual(results, [
					"dev:collection",
					"dev:convert",
					"dev:crypto",
					"dev:path",
					"dev:pedantic",
				]);
			});

			it("for a single package prefix", () => {
				const results = privateApi.addDependencyCommand.getPackageEntries("dev:co")
					.map((item) => item.label);

				assert.deepStrictEqual(results, [
					"dev:collection",
					"dev:convert",
				]);
			});

			it("for multiple packages separated by spaces", () => {
				const results = privateApi.addDependencyCommand.getPackageEntries("path dev:co")
					.map((item) => item.label);

				assert.deepStrictEqual(results, [
					"path dev:collection",
					"path dev:convert",
				]);
			});

			it("for multiple packages separated by commas", () => {
				const results = privateApi.addDependencyCommand.getPackageEntries("path,dev:co")
					.map((item) => item.label);

				assert.deepStrictEqual(results, [
					"path,dev:collection",
					"path,dev:convert",
				]);
			});

			it("for multiple packages separated by commas and spaces", () => {
				const results = privateApi.addDependencyCommand.getPackageEntries("path, dev:co")
					.map((item) => item.label);

				assert.deepStrictEqual(results, [
					"path, dev:collection",
					"path, dev:convert",
				]);
			});
		});
	});

	describe("prompt helpers", () => {
		beforeEach(() => {
			const originalCache = privateApi.addDependencyCommand.cache;
			defer("Restore addDependencyCommand.cache", () => {
				privateApi.addDependencyCommand.cache = originalCache;
			});
			privateApi.addDependencyCommand.cache = PackageCacheData.fromPackageNames([
				"collection",
				"convert",
				"crypto",
			]);
		});

		it("promptForPackageInfo - git", async () => {
			const quickPick = stubQuickPick({ label: "Git Repository URL", marker: "GIT" });

			const result = await privateApi.addDependencyCommand.promptForPackageInfo();

			assert.deepStrictEqual(result, { label: "Git Repository URL", marker: "GIT" });
			assert.equal(quickPick.placeholder, "package name(s), URL or path (use commas or spaces to separate multiple package names)");
			assert.equal(quickPick.title, "Enter package name(s), URL or local path");
			assert.ok(quickPick.dispose.calledOnce);
		});

		it("promptForPackageInfo - package name", async () => {
			const quickPick = stubQuickPick("col", "col");

			const result = await privateApi.addDependencyCommand.promptForPackageInfo();

			assert.equal(result, "col");
			assert.deepStrictEqual(quickPick.items.map((item: { label: string }) => item.label), ["collection"]);
			assert.ok(quickPick.dispose.calledOnce);
		});

		it("promptForPackageInfo returns undefined and disposes when dismissed", async () => {
			const quickPick = stubQuickPick(undefined, "", true);

			const result = await privateApi.addDependencyCommand.promptForPackageInfo();

			assert.equal(result, undefined);
			assert.ok(quickPick.dispose.calledOnce);
		});

		it("promptForPathPackageInfo uses supplied path and reads package name", async () => {
			const tempFolder = createTempPubPackage("sample_package");

			const result = await privateApi.addDependencyCommand.promptForPathPackageInfo(tempFolder);

			assert.deepStrictEqual(result, {
				marker: "PATH",
				packageName: "sample_package",
				path: tempFolder,
			});
		});

		it("promptForPathPackageInfo returns undefined when folder dialog is cancelled", async () => {
			sb.stub(vs.window, "showOpenDialog").resolves(undefined);

			const result = await privateApi.addDependencyCommand.promptForPathPackageInfo();

			assert.equal(result, undefined);
		});

		it("promptForPathPackageInfo logs and shows an error when the folder has no pubspec.yaml", async () => {
			const tempFolder = getRandomTempFolder();
			const errorSpy = sb.spy(privateApi.logger, "error");
			const showErrorMessage = sb.stub(vs.window, "showErrorMessage").resolves(undefined);

			const result = await privateApi.addDependencyCommand.promptForPathPackageInfo(tempFolder);

			assert.equal(result, undefined);
			assert.ok(errorSpy.calledOnce);
			assert.ok(showErrorMessage.calledOnceWithExactly("The selected folder does not appear to be a valid Pub package"));
		});

		it("promptForPathPackageInfo returns undefined without showing an error when pubspec.yaml lacks a valid name", async () => {
			const tempFolder = getRandomTempFolder();
			fs.writeFileSync(path.join(tempFolder, "pubspec.yaml"), "environment:\n  sdk: ^3.0.0\n");
			const showErrorMessage = sb.stub(vs.window, "showErrorMessage").resolves(undefined);

			const result = await privateApi.addDependencyCommand.promptForPathPackageInfo(tempFolder);

			assert.equal(result, undefined);
			assert.equal(showErrorMessage.called, false);
		});

		it("promptForPathPackageInfo prompts for a folder when no path is supplied", async () => {
			const tempFolder = createTempPubPackage("selected_package");
			const showOpenDialog = sb.stub(vs.window, "showOpenDialog").resolves([vs.Uri.file(tempFolder)]);

			const result = await privateApi.addDependencyCommand.promptForPathPackageInfo();

			assert.ok(showOpenDialog.calledOnce);
			assert.deepStrictEqual(showOpenDialog.firstCall.args[0], {
				canSelectFiles: false,
				canSelectFolders: true,
				canSelectMany: false,
				openLabel: "Select package folder",
			});
			assert.deepStrictEqual(result, {
				marker: "PATH",
				packageName: "selected_package",
				path: tempFolder,
			});
		});

		it("promptForGitUrl uses the expected input box options", async () => {
			// eslint-disable-next-line @typescript-eslint/require-await -- Keep exceptions async.
			const showInputBox = sb.stub(vs.window, "showInputBox").callsFake(async (options) => {
				assert.deepStrictEqual(options, {
					ignoreFocusOut: true,
					placeHolder: "git repo url",
					title: "Enter a Git repository url",
				});
				return "https://github.com/dart-lang/timing";
			});

			const result = await privateApi.addDependencyCommand.promptForGitUrl();

			assert.equal(result, "https://github.com/dart-lang/timing");
			assert.equal(showInputBox.callCount, 1);
		});

		it("promptForGitPath uses the expected input box options", async () => {
			// eslint-disable-next-line @typescript-eslint/require-await -- Keep exceptions async.
			const showInputBox = sb.stub(vs.window, "showInputBox").callsFake(async (options) => {
				assert.deepStrictEqual(options, {
					ignoreFocusOut: true,
					placeHolder: "path to package",
					title: "Enter the path to the package in the repository (press <enter> for default)",
				});
				return "packages/timing";
			});

			const result = await privateApi.addDependencyCommand.promptForGitPath();

			assert.equal(result, "packages/timing");
			assert.equal(showInputBox.callCount, 1);
		});

		it("promptForGitRef uses the expected input box options", async () => {
			// eslint-disable-next-line @typescript-eslint/require-await -- Keep exceptions async.
			const showInputBox = sb.stub(vs.window, "showInputBox").callsFake(async (options) => {
				assert.deepStrictEqual(options, {
					ignoreFocusOut: true,
					placeHolder: "commit/branch",
					title: "Enter the commit/branch to use (press <enter> for default)",
				});
				return "main";
			});

			const result = await privateApi.addDependencyCommand.promptForGitRef();

			assert.equal(result, "main");
			assert.equal(showInputBox.callCount, 1);
		});

		it("promptForPackageName uses the expected input box options", async () => {
			// eslint-disable-next-line @typescript-eslint/require-await -- Keep exceptions async.
			const showInputBox = sb.stub(vs.window, "showInputBox").callsFake(async (options) => {
				assert.deepStrictEqual(options, {
					ignoreFocusOut: true,
					placeHolder: "package name",
					title: "Enter the packages name",
					value: "timing",
				});
				return "custom_timing";
			});

			const result = await privateApi.addDependencyCommand.promptForPackageName("timing");

			assert.equal(result, "custom_timing");
			assert.equal(showInputBox.callCount, 1);
		});
	});

	describe("package cache timer and disposal", () => {
		function createTestCommand(options?: { cacheData?: PackageCacheData; autoDispose?: boolean }) {
			const tempFolder = getRandomTempFolder();
			if (options?.cacheData)
				fs.writeFileSync(path.join(tempFolder, "package_cache.json"), options.cacheData.toJson());
			const storageUri = vs.Uri.file(tempFolder);

			sb.stub(vs.commands, "registerCommand").returns({ dispose: () => undefined });
			const clock = sb.useFakeTimers({ shouldClearNativeTimers: true, toFake: ["setTimeout", "clearTimeout"] });
			defer("Restore fake timers", () => clock.restore());

			const createCommand = privateApi.createAddDependencyCommandForTest;
			assert.ok(createCommand);
			const cmd = createCommand(storageUri);
			if (options?.autoDispose !== false)
				defer("Dispose AddDependencyCommand", () => cmd.dispose());

			return { clock, cmd, storageUri };
		}

		it("clears pending package name fetch timer on disposal", async () => {
			const fetchStub = sb.stub(privateApi.webClient, "fetch").resolves(JSON.stringify({ packages: ["refreshed_pkg"] }));
			const { clock, cmd } = createTestCommand({
				cacheData: new PackageCacheData(
					Date.now() - PackageCacheData.maxCacheAgeMs + 10_000,
					new Map([["initial_pkg", undefined]]),
				),
			});
			await cmd.initialLoadPromise;

			assert.deepStrictEqual(cmd.cache?.packageNames, ["initial_pkg"]);
			assert.equal(cmd.hasPendingPackageNameFetchTimeout, true);
			assert.equal(fetchStub.called, false);

			cmd.dispose();

			assert.equal(cmd.isDisposed, true);
			assert.equal(cmd.hasPendingPackageNameFetchTimeout, false);
			assert.equal(cmd.cache, undefined);

			await clock.tickAsync(PackageCacheData.maxCacheAgeMs + 1000);
			assert.equal(fetchStub.called, false);
		});

		it("does not cache or schedule refresh if disposed while loading cache", async () => {
			const fetchStub = sb.stub(privateApi.webClient, "fetch").resolves(JSON.stringify({ packages: ["refreshed_pkg"] }));
			const { clock, cmd } = createTestCommand({
				autoDispose: false,
				cacheData: PackageCacheData.fromPackageNames(["initial_pkg"]),
			});
			cmd.dispose();
			await cmd.initialLoadPromise;

			assert.equal(cmd.isDisposed, true);
			assert.equal(cmd.cache, undefined);
			assert.equal(cmd.hasPendingPackageNameFetchTimeout, false);

			await clock.tickAsync(PackageCacheData.maxCacheAgeMs + 1000);
			assert.equal(fetchStub.called, false);
		});

		it("does not cache, write file, or reschedule if disposed while fetching resolves", async () => {
			const fetchCompleter = new PromiseCompleter<string>();
			const fetchStub = sb.stub(privateApi.webClient, "fetch").returns(fetchCompleter.promise);
			const { clock, cmd, storageUri } = createTestCommand();
			await cmd.initialLoadPromise;
			assert.equal(cmd.hasPendingPackageNameFetchTimeout, true);

			await clock.tickAsync(0);
			assert.equal(fetchStub.calledOnce, true);
			assert.ok(cmd.currentFetchPromise);

			cmd.dispose();
			fetchCompleter.resolve(JSON.stringify({ packages: ["should_not_cache"] }));
			await cmd.currentFetchPromise;

			assert.equal(cmd.cache, undefined);
			assert.equal(fs.existsSync(path.join(fsPath(storageUri), "package_cache.json")), false);
			assert.equal(cmd.hasPendingPackageNameFetchTimeout, false);

			await clock.tickAsync(PackageCacheData.maxCacheAgeMs + 1000);
			assert.equal(fetchStub.callCount, 1);
		});

		it("does not log errors or reschedule if disposed while fetching rejects", async () => {
			const fetchCompleter = new PromiseCompleter<string>();
			const fetchStub = sb.stub(privateApi.webClient, "fetch").returns(fetchCompleter.promise);
			const errorSpy = sb.spy(privateApi.logger, "error");
			const { clock, cmd } = createTestCommand();
			await cmd.initialLoadPromise;

			await clock.tickAsync(0);
			assert.equal(fetchStub.calledOnce, true);
			assert.ok(cmd.currentFetchPromise);

			cmd.dispose();
			fetchCompleter.reject(new Error("Simulated fetch failure"));
			await cmd.currentFetchPromise;

			assert.equal(cmd.hasPendingPackageNameFetchTimeout, false);
			assert.equal(errorSpy.withArgs(sinon.match("Failed to fetch Pub package names")).called, false);
			assert.equal(errorSpy.withArgs(sinon.match("Pub package name results were invalid")).called, false);

			await clock.tickAsync(PackageCacheData.maxCacheAgeMs + 1000);
			assert.equal(fetchStub.callCount, 1);
		});

		function stubCacheWriteFile(getTargetCacheUri: () => string, onWrite: () => Promise<void>) {
			const origFs = vs.workspace.fs;
			const fsStub = {
				...origFs,
				readFile: (uri: vs.Uri) => origFs.readFile(uri),
				writeFile: (uri: vs.Uri, content: Uint8Array) => {
					const targetCacheUri = getTargetCacheUri();
					if (targetCacheUri && uri.toString() === targetCacheUri)
						return onWrite();
					return origFs.writeFile(uri, content);
				},
			};
			sb.stub(vs.workspace, "fs").get(() => fsStub);
		}

		it("logs an error and reschedules when Pub package name response is invalid", async () => {
			sb.stub(privateApi.webClient, "fetch").resolves(JSON.stringify({}));
			const errorSpy = sb.spy(privateApi.logger, "error");
			const { clock, cmd } = createTestCommand();
			await cmd.initialLoadPromise;

			await clock.tickAsync(0);
			await cmd.currentFetchPromise;

			assert.equal(errorSpy.withArgs("Pub package name results were invalid").calledOnce, true);
			assert.equal(cmd.cache, undefined);
			assert.equal(cmd.hasPendingPackageNameFetchTimeout, true);
		});

		it("logs an error and reschedules when saving the package cache file fails", async () => {
			sb.stub(privateApi.webClient, "fetch").resolves(JSON.stringify({ packages: ["fetched_pkg"] }));
			const errorSpy = sb.spy(privateApi.logger, "error");
			let targetCacheUri = "";
			stubCacheWriteFile(() => targetCacheUri, () => Promise.reject(new Error("Simulated write failure")));

			const { clock, cmd, storageUri } = createTestCommand();
			targetCacheUri = vs.Uri.joinPath(storageUri, "package_cache.json").toString();
			await cmd.initialLoadPromise;

			await clock.tickAsync(0);
			await cmd.currentFetchPromise;

			assert.deepStrictEqual(cmd.cache?.packageNames, ["fetched_pkg"]);
			assert.equal(errorSpy.withArgs(sinon.match("Failed to save package cache file")).calledOnce, true);
			assert.equal(cmd.hasPendingPackageNameFetchTimeout, true);
		});

		it("does not reschedule if disposed while saving package cache", async () => {
			const fetchStub = sb.stub(privateApi.webClient, "fetch").resolves(JSON.stringify({ packages: ["fetched_pkg"] }));

			const writeCompleter = new PromiseCompleter<void>();
			let writeStarted = false;
			let targetCacheUri = "";
			stubCacheWriteFile(() => targetCacheUri, () => {
				writeStarted = true;
				return writeCompleter.promise;
			});

			const { clock, cmd, storageUri } = createTestCommand();
			targetCacheUri = vs.Uri.joinPath(storageUri, "package_cache.json").toString();
			await cmd.initialLoadPromise;

			await clock.tickAsync(0);
			assert.equal(writeStarted, true);
			assert.ok(cmd.currentFetchPromise);

			cmd.dispose();
			writeCompleter.resolve();
			await cmd.currentFetchPromise;

			assert.equal(cmd.cache, undefined);
			assert.equal(cmd.hasPendingPackageNameFetchTimeout, false);

			await clock.tickAsync(PackageCacheData.maxCacheAgeMs + 1000);
			assert.equal(fetchStub.callCount, 1);
		});

		it("disposes previous AddDependencyCommand on extension reload", async () => {
			const initialCommand = privateApi.addDependencyCommand;
			assert.equal(initialCommand.isDisposed, false);

			await vs.commands.executeCommand("_dart.reloadExtension", ExtensionRestartReason.Test);

			assert.equal(initialCommand.isDisposed, true);
			assert.equal(initialCommand.hasPendingPackageNameFetchTimeout, false);
			assert.equal(initialCommand.cache, undefined);
			assert.notStrictEqual(privateApi.addDependencyCommand, initialCommand);
			assert.equal(privateApi.addDependencyCommand.isDisposed, false);
		});
	});

});
