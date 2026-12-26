import { strict as assert } from "assert";
import * as fs from "fs";
import * as path from "path";
import * as sinon from "sinon";
import * as vs from "vscode";
import { ExtensionRestartReason } from "../../shared/constants";
import { fsPath, isWithinPath } from "../../shared/utils/fs";
import { activateWithoutAnalysis, defer, getRandomTempFolder, privateApi, sb, tryDelete, waitForResult } from "../helpers";

const flutterPubspec = "name: sample_flutter\ndependencies:\n  flutter:\n    sdk: flutter\n";
const dartPubspec = "name: sample_dart\ndependencies:\n  path: ^1.8.0\n";
const reloadPromptMessage = "A Flutter project was added to the workspace. Reload to switch to the Flutter SDK?";

describe("FlutterProjectWatcher", () => {
	beforeEach("activate without analysis", () => activateWithoutAnalysis(null));

	function createHarness() {
		const tempWorkspaceDir = getRandomTempFolder();
		defer("Delete temp workspace folder", () => tryDelete(tempWorkspaceDir));
		const tempWorkspaceUri = vs.Uri.file(tempWorkspaceDir);
		const tempWorkspacePath = fsPath(tempWorkspaceUri);

		const getWorkspaceFolderStub = sb.stub(vs.workspace, "getWorkspaceFolder");
		getWorkspaceFolderStub.callsFake((uri) => isWithinPath(fsPath(uri), tempWorkspacePath)
			? { index: 0, name: "temp", uri: tempWorkspaceUri }
			: getWorkspaceFolderStub.wrappedMethod.call(vs.workspace, uri));

		const createEmitter = new vs.EventEmitter<vs.Uri>();
		const changeEmitter = new vs.EventEmitter<vs.Uri>();
		const deleteEmitter = new vs.EventEmitter<vs.Uri>();
		defer("Dispose test emitters", () => {
			createEmitter.dispose();
			changeEmitter.dispose();
			deleteEmitter.dispose();
		});

		let capturedOnCreate: ((uri: vs.Uri) => unknown) | undefined;
		const createSubDisposeSpy = sb.spy();
		const changeSubDisposeSpy = sb.spy();
		const watcherDisposeSpy = sb.spy();
		const fakeWatcher: vs.FileSystemWatcher = {
			dispose: watcherDisposeSpy,
			ignoreChangeEvents: false,
			ignoreCreateEvents: false,
			ignoreDeleteEvents: false,
			onDidChange: (listener, thisArgs, disposables) => {
				const sub = changeEmitter.event(listener, thisArgs, disposables);
				return new vs.Disposable(() => {
					changeSubDisposeSpy();
					sub.dispose();
				});
			},
			onDidCreate: (listener, thisArgs, disposables) => {
				capturedOnCreate = (uri) => listener.call(thisArgs, uri);
				const sub = createEmitter.event(listener, thisArgs, disposables);
				return new vs.Disposable(() => {
					createSubDisposeSpy();
					sub.dispose();
				});
			},
			onDidDelete: deleteEmitter.event,
		};
		const createWatcherStub = sb.stub(vs.workspace, "createFileSystemWatcher").returns(fakeWatcher);

		const showInformationMessage = sb.stub(vs.window, "showInformationMessage").resolves(undefined);
		const executeCommand = sb.stub(vs.commands, "executeCommand").callThrough();
		const reloadCommand = executeCommand.withArgs("_dart.reloadExtension", sinon.match.any, sinon.match.any).resolves();

		assert.ok(privateApi.createFlutterProjectWatcher);
		const watcher = privateApi.createFlutterProjectWatcher();
		defer("Dispose FlutterProjectWatcher", () => watcher.dispose());

		function writePubspec(relativeFolder: string, content: string): vs.Uri {
			const folder = path.join(tempWorkspacePath, relativeFolder);
			fs.mkdirSync(folder, { recursive: true });
			const pubspecPath = path.join(folder, "pubspec.yaml");
			fs.writeFileSync(pubspecPath, content);
			return vs.Uri.file(pubspecPath);
		}

		return {
			changeEmitter,
			changeSubDisposeSpy,
			createEmitter,
			createSubDisposeSpy,
			createWatcherStub,
			invokeCapturedOnCreate: (uri: vs.Uri) => capturedOnCreate?.(uri),
			reloadCommand,
			showInformationMessage,
			tempWorkspacePath,
			watcher,
			watcherDisposeSpy,
			writePubspec,
		};
	}

	it("prompts to reload and disposes the watcher when a Flutter pubspec.yaml is created", async () => {
		const {
			changeSubDisposeSpy,
			createEmitter,
			createSubDisposeSpy,
			createWatcherStub,
			reloadCommand,
			showInformationMessage,
			watcherDisposeSpy,
			writePubspec,
		} = createHarness();
		showInformationMessage.resolves("Reload");

		const pubspecUri = writePubspec("new_flutter_app", flutterPubspec);
		createEmitter.fire(pubspecUri);

		assert.ok(createWatcherStub.calledOnceWithExactly("**/pubspec.yaml"));
		assert.equal(watcherDisposeSpy.calledOnce, true);
		assert.equal(createSubDisposeSpy.calledOnce, true);
		assert.equal(changeSubDisposeSpy.calledOnce, true);
		assert.ok(showInformationMessage.calledOnceWithExactly(reloadPromptMessage, "Reload"));

		await waitForResult(() => reloadCommand.calledOnce);
		assert.ok(reloadCommand.calledOnceWithExactly(
			"_dart.reloadExtension",
			ExtensionRestartReason.FlutterProjectAdded,
			undefined,
		));
	});

	it("prompts on pubspec.yaml changes and does not reload when the prompt is dismissed", async () => {
		const {
			changeEmitter,
			reloadCommand,
			showInformationMessage,
			watcherDisposeSpy,
			writePubspec,
		} = createHarness();
		const promptPromise = Promise.resolve(undefined);
		showInformationMessage.returns(promptPromise);

		const pubspecUri = writePubspec("edited_app", flutterPubspec);
		changeEmitter.fire(pubspecUri);

		await promptPromise;
		// Allow the continuation inside promptToReloadExtension to settle after the prompt resolves.
		await new Promise((resolve) => setImmediate(resolve));

		assert.equal(watcherDisposeSpy.calledOnce, true);
		assert.ok(showInformationMessage.calledOnceWithExactly(reloadPromptMessage, "Reload"));
		assert.equal(reloadCommand.notCalled, true);
	});

	it("ignores non-Flutter pubspec.yaml files and continues watching", () => {
		const {
			changeEmitter,
			createEmitter,
			showInformationMessage,
			tempWorkspacePath,
			watcherDisposeSpy,
			writePubspec,
		} = createHarness();

		const dartPubspecUri = writePubspec("dart_app", dartPubspec);
		const missingPubspecUri = vs.Uri.file(path.join(tempWorkspacePath, "missing_app", "pubspec.yaml"));
		createEmitter.fire(dartPubspecUri);
		changeEmitter.fire(dartPubspecUri);
		createEmitter.fire(missingPubspecUri);

		assert.equal(showInformationMessage.notCalled, true);
		assert.equal(watcherDisposeSpy.notCalled, true);

		const flutterPubspecUri = writePubspec("flutter_app", flutterPubspec);
		createEmitter.fire(flutterPubspecUri);

		assert.equal(showInformationMessage.calledOnce, true);
		assert.equal(watcherDisposeSpy.calledOnce, true);
	});

	it("ignores pubspec.yaml files in hidden folders and build folders", () => {
		const {
			createEmitter,
			showInformationMessage,
			watcherDisposeSpy,
			writePubspec,
		} = createHarness();

		createEmitter.fire(writePubspec(".hidden", flutterPubspec));
		createEmitter.fire(writePubspec(path.join(".dart_tool", "nested"), flutterPubspec));
		createEmitter.fire(writePubspec("build", flutterPubspec));

		assert.equal(showInformationMessage.notCalled, true);
		assert.equal(watcherDisposeSpy.notCalled, true);
	});

	it("ignores pubspec.yaml changes when the workspace already has Flutter projects", () => {
		const {
			createEmitter,
			showInformationMessage,
			watcherDisposeSpy,
			writePubspec,
		} = createHarness();
		sb.stub(privateApi.workspaceContext, "hasAnyFlutterProjects").value(true);

		createEmitter.fire(writePubspec("flutter_app", flutterPubspec));

		assert.equal(showInformationMessage.notCalled, true);
		assert.equal(watcherDisposeSpy.notCalled, true);
	});

	it("prompts at most once even if a queued pubspec event arrives after prompting", () => {
		const {
			createEmitter,
			invokeCapturedOnCreate,
			showInformationMessage,
			watcherDisposeSpy,
			writePubspec,
		} = createHarness();

		const firstUri = writePubspec("first_app", flutterPubspec);
		const secondUri = writePubspec("second_app", flutterPubspec);
		createEmitter.fire(firstUri);
		invokeCapturedOnCreate(secondUri);

		assert.equal(showInformationMessage.calledOnce, true);
		assert.equal(watcherDisposeSpy.calledOnce, true);
	});

	it("disposes the file system watcher and subscriptions when disposed", () => {
		const {
			changeEmitter,
			changeSubDisposeSpy,
			createEmitter,
			createSubDisposeSpy,
			showInformationMessage,
			watcher,
			watcherDisposeSpy,
			writePubspec,
		} = createHarness();

		watcher.dispose();

		assert.equal(watcherDisposeSpy.calledOnce, true);
		assert.equal(createSubDisposeSpy.calledOnce, true);
		assert.equal(changeSubDisposeSpy.calledOnce, true);

		const pubspecUri = writePubspec("after_dispose", flutterPubspec);
		createEmitter.fire(pubspecUri);
		changeEmitter.fire(pubspecUri);
		assert.equal(showInformationMessage.notCalled, true);
	});
});
