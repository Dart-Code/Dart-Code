
import { strict as assert } from "assert";
import * as fs from "fs";
import * as path from "path";
import sinon from "sinon";
import * as vs from "vscode";
import { isWin } from "../../../shared/constants";
import { Sdks, WorkspaceConfig } from "../../../shared/interfaces";
import { PackageMap } from "../../../shared/pub/package_map";
import { fsPath } from "../../../shared/utils/fs";
import { DartFileUriLinkProvider } from "../../../shared/vscode/terminal/file_uri_link_provider";
import { DartPackageUriLinkProvider } from "../../../shared/vscode/terminal/package_uri_link_provider";
import { DartPackageUriLink, findFileUriLinks, findPackageUriLinks } from "../../../shared/vscode/terminal_link_provider_utils";
import { clearCaches } from "../../../shared/vscode/utils";
import { WorkspaceContext } from "../../../shared/workspace";
import { activate, currentDoc, defer, emptyFile, fakeCancellationToken, getRandomTempFolder, helloWorldExampleSubFolder, helloWorldFolder, helloWorldMainFile, helloWorldMainLibFile, helloWorldPubspec, logger, openFile, rangeOf, sb, setTestContent, tryDelete } from "../../helpers";

function terminalLinkContext(line: string): vs.TerminalLinkContext {
	return { line, terminal: undefined as unknown as vs.Terminal };
}

describe("DartFileUriTerminalLinkProvider", () => {
	beforeEach("activate", () => activate());

	const provider = new DartFileUriLinkProvider();

	it("detects macOS/Linux links without drive letters", function () {
		if (isWin)
			this.skip();
		expectLink("file:///foo/bar.dart", "/foo/bar.dart");
		expectLink("file:///foo/bar.dart:5:8", "/foo/bar.dart", 5, 8);
		expectLink("file:///foo/bar.dart 5:8", "/foo/bar.dart", 5, 8);
		expectLink("file:///foo/bar.dart line 5", "/foo/bar.dart", 5);
		expectLink("aaa file:///foo/bar.dart:5:8 bbb", "/foo/bar.dart", 5, 8);
	});

	it("detects Windows links with drive letters", function () {
		if (!isWin)
			this.skip();
		expectLink("file:///C:/foo/bar.dart", "C:\\foo\\bar.dart");
		expectLink("file:///C:/foo/bar.dart:5:8", "C:\\foo\\bar.dart", 5, 8);
		expectLink("file:///C:/foo/bar.dart 5:8", "C:\\foo\\bar.dart", 5, 8);
		expectLink("file:///C:/foo/bar.dart line 5", "C:\\foo\\bar.dart", 5);
		expectLink("aaa file:///C:/foo/bar.dart:5:8 bbb", "C:\\foo\\bar.dart", 5, 8);
	});

	it("detects Windows links with lowercase drive letters", function () {
		if (!isWin)
			this.skip();
		expectLink("file:///c:/foo/bar.dart", "C:\\foo\\bar.dart");
		expectLink("file:///c:/foo/bar.dart:5:8", "C:\\foo\\bar.dart", 5, 8);
		expectLink("file:///c:/foo/bar.dart 5:8", "C:\\foo\\bar.dart", 5, 8);
		expectLink("file:///c:/foo/bar.dart line 5", "C:\\foo\\bar.dart", 5);
		expectLink("aaa file:///c:/foo/bar.dart:5:8 bbb", "C:\\foo\\bar.dart", 5, 8);
	});

	it("returns empty array when no file URI links match", () => {
		assert.deepStrictEqual(provider.provideTerminalLinks(terminalLinkContext("plain text without file links"), fakeCancellationToken), []);
	});

	it("provides multiple file URI links on one line", () => {
		const mainUri = helloWorldMainFile.toString();
		const libUri = helloWorldMainLibFile.toString();
		const firstMatch = `${mainUri}:5:8`;
		const secondMatch = `${libUri} line 12`;
		const lineText = `prefix ${firstMatch} middle ${secondMatch} suffix`;

		const results = provider.provideTerminalLinks(terminalLinkContext(lineText), fakeCancellationToken);
		assert.deepStrictEqual(
			results.map((r) => ({
				col: r.col,
				length: r.length,
				line: r.line,
				path: fsPath(r.uri),
				startIndex: r.startIndex,
				tooltip: r.tooltip,
			})),
			[
				{
					col: 8,
					length: firstMatch.length,
					line: 5,
					path: fsPath(helloWorldMainFile),
					startIndex: lineText.indexOf(firstMatch),
					tooltip: "Open file in editor",
				},
				{
					col: undefined,
					length: secondMatch.length,
					line: 12,
					path: fsPath(helloWorldMainLibFile),
					startIndex: lineText.indexOf(secondMatch),
					tooltip: "Open file in editor",
				},
			],
		);
	});

	it("handles terminal links by jumping to the normalized file URI and location", () => {
		const executeCommand = sb.stub(vs.commands, "executeCommand").callThrough();
		const jumpToLineCol = executeCommand.withArgs("_dart.jumpToLineColInUri").resolves();

		const cases = [
			{ line: 5, col: 8 },
			{ line: 12, col: undefined },
			{ line: undefined, col: undefined },
		];

		for (const { line, col } of cases) {
			jumpToLineCol.resetHistory();
			provider.handleTerminalLink({
				col,
				length: 0,
				line,
				startIndex: 0,
				tooltip: "Open file in editor",
				uri: helloWorldMainFile,
			});

			assert.equal(jumpToLineCol.calledOnce, true);
			const args = jumpToLineCol.firstCall.args as unknown[];
			assert.equal(args.length, 4);
			const targetUri = args[1];
			assert.ok(targetUri instanceof vs.Uri);
			assert.equal(fsPath(targetUri), fsPath(helloWorldMainFile));
			assert.equal(args[2], line);
			assert.equal(args[3], col);
		}

		if (isWin) {
			jumpToLineCol.resetHistory();
			provider.handleTerminalLink({
				col: 8,
				length: 0,
				line: 5,
				startIndex: 0,
				tooltip: "Open file in editor",
				uri: vs.Uri.parse("file:///c:/foo/bar.dart"),
			});

			assert.equal(jumpToLineCol.calledOnce, true);
			const args = jumpToLineCol.firstCall.args as unknown[];
			assert.equal(args.length, 4);
			const targetUri = args[1];
			assert.ok(targetUri instanceof vs.Uri);
			// Assert raw .path so fsPath() does not mask a missing normalization in handleTerminalLink.
			assert.equal(targetUri.path, "/C:/foo/bar.dart");
			assert.equal(args[2], 5);
			assert.equal(args[3], 8);
		}
	});

	describe("provideDocumentLinks", () => {
		it("returns empty array when document contains no file URI links", async () => {
			await openFile(emptyFile);
			await setTestContent("plain text without file links\n");
			assert.deepStrictEqual(provider.provideDocumentLinks(currentDoc(), fakeCancellationToken), []);
		});

		it("provides document links with ranges and line/column fragments", async () => {
			await openFile(emptyFile);

			const mainUri = helloWorldMainFile.toString();
			const libUri = helloWorldMainLibFile.toString();
			await setTestContent([
				`// See ${mainUri}:5:8 for details`,
				`// Also ${libUri} line 12`,
				`// And ${mainUri}`,
			].join("\n"));

			const doc = currentDoc();
			const links = provider.provideDocumentLinks(doc, fakeCancellationToken);
			assert.equal(links.length, 3);

			const expected = [
				{ fragment: "5,8", path: fsPath(helloWorldMainFile), text: `|${mainUri}:5:8|` },
				{ fragment: "12", path: fsPath(helloWorldMainLibFile), text: `|${libUri} line 12|` },
				{ fragment: "", path: fsPath(helloWorldMainFile), text: `// And |${mainUri}|` },
			];

			for (const [index, exp] of expected.entries()) {
				const link = links[index];
				assert.deepStrictEqual(link.range, rangeOf(exp.text, doc));
				const target = link.target;
				assert.ok(target);
				assert.equal(fsPath(target), exp.path);
				assert.equal(target.fragment, exp.fragment);
			}
		});
	});

	function expectLink(lineText: string, filePath: string, line?: number, col?: number) {
		const results = provider.provideTerminalLinks(terminalLinkContext(lineText), fakeCancellationToken);
		assert.equal(results.length, 1);
		const result = results[0];
		assert.equal(fsPath(result.uri), filePath);
		assert.equal(result.line, line);
		assert.equal(result.col, col);
	}
});

describe("terminal_link_provider_utils", () => {
	beforeEach("activate", () => activate());

	it("parses multiple file and package URI links on one line and skips invalid URIs", () => {
		const fileLine = "aaa file:///foo/bad.dart:1:2 bbb file:///foo/one.dart:5:8 ccc file:///foo/two.dart line 12";
		const packageLine = "aaa package:bad/one.dart:1 bbb package:unknown/skip.dart:2 ccc package:foo/main.dart:3:4 ddd package:bar/other.dart line 9";

		const originalParse = vs.Uri.parse.bind(vs.Uri);
		sb.stub(vs.Uri, "parse").callsFake((value: string, strict?: boolean) => {
			if (value.includes("/bad.dart") || value.startsWith("package:bad/"))
				throw new Error("Invalid URI");
			return originalParse(value, strict);
		});

		const fileLinks = findFileUriLinks(fileLine);
		assert.equal(fileLinks.length, 2);
		assert.deepStrictEqual(
			fileLinks.map((l) => ({
				col: l.col,
				isUri: l.uri instanceof vs.Uri,
				length: l.length,
				line: l.line,
				startIndex: l.startIndex,
				tooltip: l.tooltip,
				uriString: l.uri.toString(),
			})),
			[
				{
					col: 8,
					isUri: true,
					length: "file:///foo/one.dart:5:8".length,
					line: 5,
					startIndex: fileLine.indexOf("file:///foo/one.dart:5:8"),
					tooltip: "Open file in editor",
					uriString: "file:///foo/one.dart",
				},
				{
					col: undefined,
					isUri: true,
					length: "file:///foo/two.dart line 12".length,
					line: 12,
					startIndex: fileLine.indexOf("file:///foo/two.dart line 12"),
					tooltip: "Open file in editor",
					uriString: "file:///foo/two.dart",
				},
			],
		);

		const checkedPackages: string[] = [];
		const packageLinks = findPackageUriLinks(packageLine, (name) => {
			checkedPackages.push(name);
			return name !== "unknown";
		});
		assert.deepStrictEqual(checkedPackages, ["unknown", "foo", "bar"]);
		assert.deepStrictEqual(packageLinks, [
			{
				col: 4,
				length: "package:foo/main.dart:3:4".length,
				line: 3,
				packageName: "foo",
				startIndex: packageLine.indexOf("package:foo/main.dart:3:4"),
				tooltip: "Open file in editor",
				uri: "package:foo/main.dart",
			},
			{
				col: undefined,
				length: "package:bar/other.dart line 9".length,
				line: 9,
				packageName: "bar",
				startIndex: packageLine.indexOf("package:bar/other.dart line 9"),
				tooltip: "Open file in editor",
				uri: "package:bar/other.dart",
			},
		]);
	});
});

describe("DartPackageUriTerminalLinkProvider", () => {
	beforeEach("activate", () => activate());

	let bestProjectRoot: string | undefined;
	const workspaceContext = new WorkspaceContext({ dartSdkIsFromFlutter: false } as Sdks, {} satisfies WorkspaceConfig, false, false, false, false, undefined, undefined);
	const provider = new DartPackageUriLinkProvider(logger, workspaceContext, () => bestProjectRoot, () => [], 2);
	const file1 = fsPath(helloWorldMainFile);
	const file2 = fsPath(helloWorldMainLibFile);
	const link: DartPackageUriLink = { startIndex: 0, length: 0, tooltip: "", packageName: "foo", uri: "package:foo/main.dart", line: 1, col: 2 };

	function fakePackageMap(packages: Record<string, string>, resolvePackageUri: (uri: string) => string | undefined): PackageMap {
		return { packages, resolvePackageUri } as unknown as PackageMap;
	}

	beforeEach("reset provider state", () => {
		bestProjectRoot = undefined;
		provider.packageMaps = undefined;
		provider.packageMapDiscovery = undefined;
	});

	it("discovers package maps, reuses in-flight discovery, filters to known packages, and invalidates on package map change", async () => {
		const loadForProject = sb.stub(PackageMap, "loadForProject").callsFake((_logger, projectFolder) => {
			if (projectFolder === fsPath(helloWorldFolder))
				return fakePackageMap({ foo: fsPath(helloWorldFolder) }, () => file1);
			return fakePackageMap({}, () => undefined);
		});
		const helloWorldLoadCalls = () => loadForProject.withArgs(sinon.match.any, fsPath(helloWorldFolder)).callCount;

		// Trigger two concurrent calls while packageMaps is uninitialized; both should share the in-flight discovery promise.
		const promise1 = provider.provideTerminalLinks(terminalLinkContext("package:foo/main.dart:1:2 and package:unknown/main.dart:3:4"), fakeCancellationToken);
		const firstDiscoveryPromise = provider.packageMapDiscovery;
		assert.ok(firstDiscoveryPromise);

		const promise2 = provider.provideTerminalLinks(terminalLinkContext("package:foo/other.dart:5:6"), fakeCancellationToken);
		assert.strictEqual(provider.packageMapDiscovery, firstDiscoveryPromise);

		const [links1, links2] = await Promise.all([promise1, promise2]);
		assert.equal(helloWorldLoadCalls(), 1);

		assert.equal(links1.length, 1);
		assert.equal(links1[0].packageName, "foo");
		assert.equal(links1[0].uri, "package:foo/main.dart");
		assert.equal(links1[0].line, 1);
		assert.equal(links1[0].col, 2);

		assert.equal(links2.length, 1);
		assert.equal(links2[0].packageName, "foo");
		assert.equal(links2[0].uri, "package:foo/other.dart");
		assert.equal(links2[0].line, 5);
		assert.equal(links2[0].col, 6);

		// Subsequent call uses cached packageMaps without re-running discovery.
		await provider.provideTerminalLinks(terminalLinkContext("package:foo/main.dart"), fakeCancellationToken);
		assert.equal(helloWorldLoadCalls(), 1);

		// Firing onPackageMapChange clears the cache so the next call re-discovers package maps.
		workspaceContext.events.onPackageMapChange.fire();
		assert.equal(provider.packageMaps, undefined);
		assert.equal(provider.packageMapDiscovery, undefined);

		await provider.provideTerminalLinks(terminalLinkContext("package:foo/main.dart"), fakeCancellationToken);
		assert.equal(helloWorldLoadCalls(), 2);

		// Firing onPackageMapChange while discovery is in-flight clears packageMapDiscovery so a concurrent call starts fresh discovery.
		workspaceContext.events.onPackageMapChange.fire();
		const inFlight1 = provider.provideTerminalLinks(terminalLinkContext("package:foo/main.dart"), fakeCancellationToken);
		const invalidatedDiscoveryPromise = provider.packageMapDiscovery;
		assert.ok(invalidatedDiscoveryPromise);
		workspaceContext.events.onPackageMapChange.fire();
		assert.equal(provider.packageMapDiscovery, undefined);
		const inFlight2 = provider.provideTerminalLinks(terminalLinkContext("package:foo/main.dart"), fakeCancellationToken);
		assert.ok(provider.packageMapDiscovery);
		assert.notStrictEqual(provider.packageMapDiscovery, invalidatedDiscoveryPromise);
		await Promise.all([inFlight1, inFlight2]);
		assert.equal(helloWorldLoadCalls(), 4);
	});

	it("shows an error message when no results", () => {
		const showErrorMessage = sb.stub(vs.window, "showErrorMessage").resolves();
		const executeCommand = sb.stub(vs.commands, "executeCommand").callThrough();

		// When packageMaps is not initialized.
		provider.handleTerminalLink(link);
		assert.equal(showErrorMessage.calledOnceWithExactly("Unable to find root for package foo"), true);

		// When packageMaps is initialized but no project resolves the URI.
		showErrorMessage.resetHistory();
		provider.packageMaps = {
			project1: fakePackageMap({}, () => undefined),
		};
		provider.handleTerminalLink(link);
		assert.equal(showErrorMessage.calledOnceWithExactly("Unable to find root for package foo"), true);
		assert.equal(executeCommand.called, false);
	});

	it("navigates directly for a single result", () => {
		provider.packageMaps = {
			project1: fakePackageMap({}, () => file1),
		};
		const executeCommand = sb.stub(vs.commands, "executeCommand").callThrough();
		const jumpToLineCol = executeCommand.withArgs("_dart.jumpToLineColInUri", sinon.match.any, 1, 2).resolves();

		provider.handleTerminalLink(link);

		assert.equal(jumpToLineCol.calledOnce, true);
		const [, uri] = jumpToLineCol.firstCall.args as [unknown, vs.Uri];
		assert.equal(fsPath(uri), file1);
	});

	it("deduplicates identical and equivalent resolved paths across multiple projects", () => {
		const equivalentDotPath = [path.dirname(file1), "sub", "..", path.basename(file1)].join(path.sep);
		provider.packageMaps = {
			project1: fakePackageMap({}, () => file1),
			project2: fakePackageMap({}, () => file1),
			project3: fakePackageMap({}, () => equivalentDotPath),
			...(isWin ? { project4: fakePackageMap({}, () => file1.toLowerCase()) } : {}),
		};
		const executeCommand = sb.stub(vs.commands, "executeCommand").callThrough();
		const jumpToLineCol = executeCommand.withArgs("_dart.jumpToLineColInUri", sinon.match.any, 1, 2).resolves();
		const goToLocations = executeCommand.withArgs("editor.action.goToLocations", sinon.match.any, sinon.match.any, sinon.match.any, "gotoAndPeek", sinon.match.any).resolves();

		provider.handleTerminalLink(link);

		assert.equal(jumpToLineCol.calledOnce, true);
		assert.equal(goToLocations.called, false);
		const [, uri] = jumpToLineCol.firstCall.args as [unknown, vs.Uri];
		assert.equal(fsPath(uri), file1);
	});

	it("deduplicates duplicate paths while keeping distinct results for peek", () => {
		const caseVariant = path.join(path.dirname(file1), path.basename(file1).toUpperCase());
		provider.packageMaps = {
			project1: fakePackageMap({}, () => file1),
			project2: fakePackageMap({}, () => file1),
			project3: fakePackageMap({}, () => file2),
			project4: fakePackageMap({}, () => caseVariant),
		};
		const executeCommand = sb.stub(vs.commands, "executeCommand").callThrough();
		const jumpToLineCol = executeCommand.withArgs("_dart.jumpToLineColInUri", sinon.match.any, 1, 2).resolves();
		const goToLocations = executeCommand.withArgs("editor.action.goToLocations", sinon.match.any, sinon.match.any, sinon.match.any, "gotoAndPeek", sinon.match.any).resolves();

		provider.handleTerminalLink(link);

		assert.equal(jumpToLineCol.called, false);
		assert.equal(goToLocations.calledOnce, true);
		const [, uri, , locations] = goToLocations.firstCall.args as [unknown, vs.Uri, vs.Position, vs.Location[], unknown];
		const expectedFiles = isWin ? [file1, file2] : [file1, file2, caseVariant];
		assert.equal(fsPath(uri), file1);
		assert.deepStrictEqual(locations.map((l) => fsPath(l.uri)), expectedFiles);
	});

	it("deduplicates resolved links in a Pub Workspace sharing a root package_config.json", async () => {
		const tempFolder = fsPath(vs.Uri.file(getRandomTempFolder()));
		defer("delete temp folder", () => tryDelete(tempFolder));
		clearCaches();
		defer("clear caches", () => clearCaches());
		sb.stub(vs.workspace, "workspaceFolders").get(() => [
			{ index: 0, name: path.basename(tempFolder), uri: vs.Uri.file(tempFolder) },
		]);

		const pkgAFolder = path.join(tempFolder, "pkg_a");
		const pkgBFolder = path.join(tempFolder, "pkg_b");
		const pkgAFile = path.join(pkgAFolder, "lib", "a.dart");
		fs.mkdirSync(path.join(tempFolder, ".dart_tool"), { recursive: true });
		fs.mkdirSync(path.dirname(pkgAFile), { recursive: true });
		fs.mkdirSync(pkgBFolder, { recursive: true });
		fs.writeFileSync(path.join(tempFolder, "pubspec.yaml"), "name: _\nworkspace:\n  - pkg_a\n  - pkg_b\n");
		fs.writeFileSync(path.join(pkgAFolder, "pubspec.yaml"), "name: pkg_a\nresolution: workspace\n");
		fs.writeFileSync(pkgAFile, "void a() {}\n");
		fs.writeFileSync(path.join(pkgBFolder, "pubspec.yaml"), "name: pkg_b\nresolution: workspace\n");
		fs.writeFileSync(path.join(tempFolder, ".dart_tool", "package_config.json"), JSON.stringify({
			configVersion: 2,
			packages: [
				{ name: "pkg_a", rootUri: "../pkg_a", packageUri: "lib/" },
				{ name: "pkg_b", rootUri: "../pkg_b", packageUri: "lib/" },
			],
		}));

		const links = await provider.provideTerminalLinks(terminalLinkContext("package:pkg_a/a.dart:6:3"), fakeCancellationToken);
		assert.deepStrictEqual(Object.keys(provider.packageMaps ?? {}).sort(), [pkgAFolder, pkgBFolder, tempFolder].sort());
		assert.equal(links.length, 1);

		const executeCommand = sb.stub(vs.commands, "executeCommand").callThrough();
		const jumpToLineCol = executeCommand.withArgs("_dart.jumpToLineColInUri", sinon.match.any, 6, 3).resolves();
		const goToLocations = executeCommand.withArgs("editor.action.goToLocations", sinon.match.any, sinon.match.any, sinon.match.any, "gotoAndPeek", sinon.match.any).resolves();

		provider.handleTerminalLink(links[0]);

		assert.equal(jumpToLineCol.calledOnce, true);
		assert.equal(goToLocations.called, false);
		const [, uri] = jumpToLineCol.firstCall.args as [unknown, vs.Uri];
		assert.equal(fsPath(uri), pkgAFile);
	});

	it("shows peek when multiple results", () => {
		provider.packageMaps = {
			project1: fakePackageMap({}, () => file1),
			project2: fakePackageMap({}, () => file2),
		};
		const executeCommand = sb.stub(vs.commands, "executeCommand").callThrough();
		const goToLocations = executeCommand.withArgs("editor.action.goToLocations", sinon.match.any, sinon.match.any, sinon.match.any, "gotoAndPeek", sinon.match.any).resolves();

		const cases = [
			{ line: link.line, col: link.col, expectedLine: 0, expectedChar: 1 },
			{ line: 5, col: 8, expectedLine: 4, expectedChar: 7 },
			{ line: 5, col: undefined, expectedLine: 4, expectedChar: 0 },
			{ line: undefined, col: undefined, expectedLine: 0, expectedChar: 0 },
			{ line: 0, col: 0, expectedLine: 0, expectedChar: 0 },
		];

		for (const { line, col, expectedLine, expectedChar } of cases) {
			goToLocations.resetHistory();
			provider.handleTerminalLink({ ...link, line, col });

			assert.equal(goToLocations.calledOnce, true);
			const [, uri, position, locations,] = goToLocations.firstCall.args as [unknown, vs.Uri, vs.Position, vs.Location[], unknown];
			assert.equal(fsPath(uri), file1);
			assert.equal(position.line, expectedLine);
			assert.equal(position.character, expectedChar);
			assert.equal(locations.length, 2);
			for (const [index, expectedFile] of [file1, file2].entries()) {
				assert.equal(fsPath(locations[index].uri), expectedFile);
				assert.equal(locations[index].range.start.line, expectedLine);
				assert.equal(locations[index].range.start.character, expectedChar);
			}
		}
	});

	describe("provideDocumentLinks", () => {
		it("returns empty array for non-Dart documents or when project root is not found", async () => {
			// Populate a valid project root and package map with a resolvable link so each
			// sub-case fails if its guard stops returning an empty array.
			bestProjectRoot = fsPath(helloWorldFolder);
			provider.packageMaps = {
				[fsPath(helloWorldFolder)]: fakePackageMap({ foo: "/foo" }, () => file1),
			};

			await openFile(helloWorldPubspec);
			await setTestContent("# See package:foo/main.dart:5:8 for details\n");
			assert.deepStrictEqual(await provider.provideDocumentLinks(currentDoc(), fakeCancellationToken), []);

			await openFile(emptyFile);
			await setTestContent("// See package:foo/main.dart:5:8 for details\n");
			const dartDoc = currentDoc();
			bestProjectRoot = undefined;
			assert.deepStrictEqual(await provider.provideDocumentLinks(dartDoc, fakeCancellationToken), []);

			bestProjectRoot = "/unknown/project";
			assert.deepStrictEqual(await provider.provideDocumentLinks(dartDoc, fakeCancellationToken), []);

			// Also returns empty array if onPackageMapChange invalidates packageMaps during discovery.
			bestProjectRoot = fsPath(helloWorldFolder);
			provider.packageMaps = undefined;
			provider.packageMapDiscovery = undefined;
			let packageMapInvalidated = false;
			sb.stub(PackageMap, "loadForProject").callsFake((_logger, projectFolder) => {
				if (projectFolder.endsWith("nested_flutter_example")) {
					packageMapInvalidated = true;
					workspaceContext.events.onPackageMapChange.fire();
				}
				return fakePackageMap({ foo: "/foo" }, () => file1);
			});
			assert.deepStrictEqual(await provider.provideDocumentLinks(dartDoc, fakeCancellationToken), []);
			assert.equal(packageMapInvalidated, true);
		});

		it("does not throw or publish stale package maps when invalidated on the first project folder", async () => {
			bestProjectRoot = fsPath(helloWorldFolder);
			await openFile(emptyFile);
			await setTestContent("// See package:foo/main.dart:5:8 for details\n");
			const dartDoc = currentDoc();

			let loadCallCount = 0;
			sb.stub(PackageMap, "loadForProject").callsFake(() => {
				loadCallCount++;
				if (loadCallCount === 1)
					workspaceContext.events.onPackageMapChange.fire();
				return fakePackageMap({ foo: "/foo" }, () => file1);
			});

			assert.deepStrictEqual(await provider.provideDocumentLinks(dartDoc, fakeCancellationToken), []);
			assert.ok(loadCallCount > 1, "Expected multiple project folders in discovery");
			assert.equal(provider.packageMaps, undefined);
		});

		it("discovers package maps and resolves links from current project or fallback projects", async () => {
			bestProjectRoot = fsPath(helloWorldFolder);
			sb.stub(PackageMap, "loadForProject").callsFake((_logger, projectFolder) => {
				if (projectFolder === fsPath(helloWorldFolder)) {
					return fakePackageMap(
						{ foo: "/foo", unresolvable: "/unresolvable", invalidated: "/invalidated" },
						(uri: string) => {
							if (uri === "package:foo/main.dart")
								return file1;
							if (uri === "package:invalidated/gone.dart")
								workspaceContext.events.onPackageMapChange.fire();
							return undefined;
						},
					);
				}
				if (projectFolder === fsPath(helloWorldExampleSubFolder)) {
					return fakePackageMap(
						{ bar: "/bar" },
						// Also resolve invalidated/gone.dart so fallback resolution produces an extra link if packageMaps was not cleared.
						(uri: string) => uri === "package:bar/other.dart" || uri === "package:invalidated/gone.dart" ? file2 : undefined,
					);
				}
				return fakePackageMap({}, () => undefined);
			});

			await openFile(emptyFile);
			await setTestContent([
				"// See package:foo/main.dart:5:8 for details",
				"// Also package:bar/other.dart:10 and package:unresolvable/missing.dart",
				"// And package:invalidated/gone.dart",
			].join("\n"));

			const doc = currentDoc();
			const links = await provider.provideDocumentLinks(doc, fakeCancellationToken);

			assert.equal(links.length, 2);
			assert.deepStrictEqual(links[0].range, rangeOf("|package:foo/main.dart:5:8|", doc));
			assert.equal(fsPath(links[0].target!), file1);
			assert.equal(links[0].target!.fragment, "5,8");

			assert.deepStrictEqual(links[1].range, rangeOf("|package:bar/other.dart:10|", doc));
			assert.equal(fsPath(links[1].target!), file2);
			assert.equal(links[1].target!.fragment, "10");
			assert.equal(provider.packageMaps, undefined);
		});
	});
});
