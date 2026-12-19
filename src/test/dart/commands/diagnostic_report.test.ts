import { strict as assert } from "assert";
import * as path from "path";
import * as vs from "vscode";
import { flutterPath, platformDisplayName } from "../../../shared/constants";
import { fsPath } from "../../../shared/utils/fs";
import { extensionVersion } from "../../../shared/vscode/extension_utils";
import { activate, closeAllOpenFiles, currentDoc, defer, helloWorldFolder, privateApi, sb, tryDelete } from "../../helpers";
import { ChildProcessSpawnStub } from "../../mocks/child_process_spawn_stub";

describe("diagnostic report", () => {
	beforeEach("activate", () => activate());

	const fakeFlutterSdk = path.join(fsPath(helloWorldFolder), "fake_flutter_sdk");

	function stubWithProgress(tokenSource: vs.CancellationTokenSource) {
		const progressMessages: Array<string | undefined> = [];
		const withProgress = sb.stub(vs.window, "withProgress").callsFake(
			(_options, task) => task({ report: ({ message }) => progressMessages.push(message) }, tokenSource.token),
		);
		return { progressMessages, withProgress };
	}

	function cleanupCurrentReport() {
		const doc = currentDoc();
		const logPath = fsPath(doc.uri);
		defer("Close and delete diagnostic report", async () => {
			await closeAllOpenFiles();
			tryDelete(logPath);
		});
		return { contents: doc.getText(), logPath };
	}

	function createTokenSource() {
		const tokenSource = new vs.CancellationTokenSource();
		defer("Dispose cancellation token source", () => tokenSource.dispose());
		return tokenSource;
	}

	it("opens a log with the expected contents", async () => {
		await vs.commands.executeCommand("dart.generateDiagnosticReport");

		const { contents, logPath } = cleanupCurrentReport();
		assert.ok(logPath.endsWith(".md"));
		assert.ok(contents.includes("⚠️ PLEASE REVIEW THIS REPORT FOR SENSITIVE INFORMATION BEFORE SHARING ⚠️"));
		assert.ok(contents.includes(`Dart Code extension: ${extensionVersion}`));
		assert.ok(contents.includes(`App: ${vs.env.appName}`));
		assert.ok(contents.includes(`App Host: desktop`));
		assert.ok(contents.includes(`Version: ${platformDisplayName} ${vs.version}`));
		assert.ok(contents.includes(`<summary><strong>Output from 'dart info'</strong></summary>`));
		assert.ok(contents.includes(`#### Project info`));
		assert.ok(contents.includes(`dependencies: `));
		assert.ok(contents.includes(`#### Process info`));
	});

	it("includes flutter doctor output wrapped in a code block for Flutter workspaces", async () => {
		sb.stub(privateApi.workspaceContext, "hasAnyFlutterProjects").value(true);
		sb.stub(privateApi.workspaceContext, "sdks").value({
			...privateApi.workspaceContext.sdks,
			flutter: fakeFlutterSdk,
		});
		const dartInfoSpawn = ChildProcessSpawnStub.dartInfo({ exitCode: 0, stdout: "fake dart info output\n" });
		const flutterDoctorSpawn = ChildProcessSpawnStub.flutterDoctor({ exitCode: 0, stdout: "[✓] Flutter (Channel stable)\n" });
		const { progressMessages } = stubWithProgress(createTokenSource());

		await vs.commands.executeCommand("dart.generateDiagnosticReport");

		const { contents } = cleanupCurrentReport();
		dartInfoSpawn.assertDartCalls([{ args: ["info"], cwd: fsPath(helloWorldFolder) }]);
		flutterDoctorSpawn.assertCalls([{ args: ["doctor", "-v"], bin: path.join(fakeFlutterSdk, flutterPath), cwd: fsPath(helloWorldFolder) }]);
		assert.ok(contents.includes("<summary><strong>Output from 'dart info'</strong></summary>"));
		assert.ok(contents.includes("fake dart info output"));
		assert.ok(contents.includes("<summary><strong>Output from 'flutter doctor'</strong></summary>"));
		assert.ok(contents.includes("```text\n[✓] Flutter (Channel stable)\n```"));
		assert.deepStrictEqual(progressMessages, ["dart info…", undefined, "flutter doctor…", undefined]);
	});

	it("skips flutter doctor when a Flutter workspace has no Flutter SDK configured", async () => {
		sb.stub(privateApi.workspaceContext, "hasAnyFlutterProjects").value(true);
		sb.stub(privateApi.workspaceContext, "sdks").value({
			...privateApi.workspaceContext.sdks,
			flutter: undefined,
		});
		ChildProcessSpawnStub.dartInfo({ exitCode: 0, stdout: "fake dart info output\n" });
		const flutterDoctorSpawn = ChildProcessSpawnStub.flutterDoctor();

		await vs.commands.executeCommand("dart.generateDiagnosticReport");

		const { contents } = cleanupCurrentReport();
		assert.deepStrictEqual(flutterDoctorSpawn.calls, []);
		assert.ok(contents.includes("<summary><strong>Output from 'dart info'</strong></summary>"));
		assert.ok(!contents.includes("<summary><strong>Output from 'flutter doctor'</strong></summary>"));
	});

	it("includes exit code, stdout, and stderr when a diagnostic command fails", async () => {
		ChildProcessSpawnStub.dartInfo({
			exitCode: 2,
			stderr: "diagnostic error details\n",
			stdout: "partial stdout\n",
		});

		await vs.commands.executeCommand("dart.generateDiagnosticReport");

		const { contents } = cleanupCurrentReport();
		assert.ok(contents.includes("**Failed to run dart info (exit code 2):**"));
		assert.ok(contents.includes("#### STDOUT\n```text\npartial stdout\n```"));
		assert.ok(contents.includes("#### STDERR\n```text\ndiagnostic error details\n```"));
	});

	it("records unexpected errors in the report when a diagnostic command fails to spawn", async () => {
		ChildProcessSpawnStub.dartInfo({ error: new Error("spawn ENOENT") });

		await vs.commands.executeCommand("dart.generateDiagnosticReport");

		const { contents } = cleanupCurrentReport();
		assert.ok(contents.includes("<summary><strong>Workspace Environment</strong></summary>"));
		assert.ok(contents.includes("Failed to generate log: Error: spawn ENOENT"));
	});

	it("stops without running commands or opening a report when cancelled before dart info", async () => {
		const tokenSource = createTokenSource();
		tokenSource.cancel();
		stubWithProgress(tokenSource);
		const dartInfoSpawn = ChildProcessSpawnStub.dartInfo();
		const showTextDocument = sb.spy(vs.window, "showTextDocument");

		await vs.commands.executeCommand("dart.generateDiagnosticReport");

		assert.equal(dartInfoSpawn.calls.length, 0);
		assert.equal(showTextDocument.called, false);
	});

	it("stops without running flutter doctor or opening a report when cancelled during dart info", async () => {
		sb.stub(privateApi.workspaceContext, "hasAnyFlutterProjects").value(true);
		sb.stub(privateApi.workspaceContext, "sdks").value({
			...privateApi.workspaceContext.sdks,
			flutter: fakeFlutterSdk,
		});
		const tokenSource = createTokenSource();
		stubWithProgress(tokenSource);
		const dartInfoSpawn = ChildProcessSpawnStub.dartInfo(() => {
			tokenSource.cancel();
			return { exitCode: 0, stdout: "fake dart info" };
		});
		const flutterDoctorSpawn = ChildProcessSpawnStub.flutterDoctor();
		const showTextDocument = sb.spy(vs.window, "showTextDocument");

		await vs.commands.executeCommand("dart.generateDiagnosticReport");

		assert.equal(dartInfoSpawn.calls.length, 1);
		assert.equal(flutterDoctorSpawn.calls.length, 0);
		assert.equal(showTextDocument.called, false);
	});

	it("stops without opening a report when cancelled during flutter doctor", async () => {
		sb.stub(privateApi.workspaceContext, "hasAnyFlutterProjects").value(true);
		sb.stub(privateApi.workspaceContext, "sdks").value({
			...privateApi.workspaceContext.sdks,
			flutter: fakeFlutterSdk,
		});
		const tokenSource = createTokenSource();
		stubWithProgress(tokenSource);
		const dartInfoSpawn = ChildProcessSpawnStub.dartInfo({ exitCode: 0, stdout: "fake dart info" });
		const flutterDoctorSpawn = ChildProcessSpawnStub.flutterDoctor(() => {
			tokenSource.cancel();
			return { exitCode: 0, stdout: "fake flutter doctor" };
		});
		const showTextDocument = sb.spy(vs.window, "showTextDocument");

		await vs.commands.executeCommand("dart.generateDiagnosticReport");

		assert.equal(dartInfoSpawn.calls.length, 1);
		assert.equal(flutterDoctorSpawn.calls.length, 1);
		assert.equal(showTextDocument.called, false);
	});
});
