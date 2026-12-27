import { strict as assert } from "assert";
import * as fs from "fs";
import * as path from "path";
import * as vs from "vscode";
import { executableNames } from "../../../shared/constants";
import { fsPath } from "../../../shared/utils/fs";
import { activateWithoutAnalysis, closeAllOpenFiles, defer, emptyFile, fixPath, getRandomTempFolder, helloWorldExampleSubFolder, helloWorldFolder, openFile, privateApi, sb, tryDelete } from "../../helpers";

describe("dart tasks", () => {
	before("activate", () => activateWithoutAnalysis());

	function addBuildRunnerToPubspec(): void {
		const pubspecPath = path.join(fsPath(helloWorldFolder), "pubspec.yaml");
		const originalPubspec = fs.readFileSync(pubspecPath, "utf8");
		fs.writeFileSync(pubspecPath, originalPubspec + "\n  build_runner:");
		defer("revert pubspec", () => fs.writeFileSync(pubspecPath, originalPubspec));
	}

	function createTempFlutterProject(): string {
		const dir = fsPath(vs.Uri.file(getRandomTempFolder()));
		defer("delete temp flutter project", () => tryDelete(dir));
		fs.writeFileSync(
			path.join(dir, "pubspec.yaml"),
			"name: temp_flutter\ndependencies:\n  flutter:\n    sdk: flutter\n",
		);
		return dir;
	}

	it("dart.task.dartdoc causes documentation to be generated", async () => {
		await openFile(emptyFile);
		const executeTask = sb.stub(vs.tasks, "executeTask").resolves(undefined);

		await vs.commands.executeCommand("dart.task.dartdoc");

		assert.ok(executeTask.calledOnce);
		const task = executeTask.firstCall.args[0];
		assert.ok(task.scope && typeof task.scope === "object" && "uri" in task.scope);
		assert.equal(fsPath(task.scope.uri), fsPath(helloWorldFolder));
		assert.ok(task.execution instanceof vs.ProcessExecution);
		assert.ok(task.execution.process.endsWith(executableNames.dart), `Task execution process was ${task.execution.process}`);
		assert.deepEqual(task.execution.args, ["doc", "."]);
		assert.equal(task.execution.options?.cwd, "");
	});

	it("dart.task.dartdoc runs directly in the passed workspace subfolder without prompting", async () => {
		const executeTask = sb.stub(vs.tasks, "executeTask").resolves(undefined);
		const showQuickPick = sb.stub(vs.window, "showQuickPick").resolves(undefined);

		await vs.commands.executeCommand("dart.task.dartdoc", helloWorldExampleSubFolder);

		assert.equal(showQuickPick.notCalled, true);
		assert.ok(executeTask.calledOnce);
		const task = executeTask.firstCall.args[0];
		assert.ok(task.scope && typeof task.scope === "object" && "uri" in task.scope);
		assert.equal(fsPath(task.scope.uri), fsPath(helloWorldFolder));
		assert.ok(task.execution instanceof vs.ProcessExecution);
		assert.ok(task.execution.process.endsWith(executableNames.dart), `Task execution process was ${task.execution.process}`);
		assert.deepEqual(task.execution.args, ["doc", "."]);
		assert.equal(task.execution.options?.cwd, fsPath(helloWorldExampleSubFolder));
	});

	it("dart.task.dartdoc does not execute a task when project selection is cancelled", async () => {
		await closeAllOpenFiles();
		const showQuickPick = sb.stub(vs.window, "showQuickPick").resolves(undefined);
		const executeTask = sb.stub(vs.tasks, "executeTask").resolves(undefined);

		await vs.commands.executeCommand("dart.task.dartdoc");

		assert.ok(showQuickPick.calledOnce);
		assert.equal(executeTask.notCalled, true);
	});

	it("dart.task.dartdoc does not execute a task when the selected folder is outside the workspace", async () => {
		await closeAllOpenFiles();
		const outsideFolder = fsPath(vs.Uri.file(getRandomTempFolder()));
		defer("delete temp folder", () => tryDelete(outsideFolder));
		const pickedItem: vs.QuickPickItem & { path: string } = { label: "outside", path: outsideFolder };
		const showQuickPick = sb.stub(vs.window, "showQuickPick").resolves(pickedItem);
		const executeTask = sb.stub(vs.tasks, "executeTask").resolves(undefined);

		await vs.commands.executeCommand("dart.task.dartdoc");

		assert.ok(showQuickPick.calledOnce);
		assert.equal(executeTask.notCalled, true);
	});

	it("includes build_runner tasks that use 'dart run'", async () => {
		addBuildRunnerToPubspec();

		// Check for task.
		const tasks = await vs.tasks.fetchTasks();
		const buildTask = tasks.find((t) => t.name === "dart run build_runner build");
		assert.ok(buildTask, "build_runner task not found");

		// Verify command is as expected.
		assert.ok(buildTask.execution instanceof vs.ProcessExecution);
		assert.ok(buildTask.execution.process.endsWith(executableNames.dart), `Task execution process was ${buildTask.execution.process}`);
		assert.deepEqual(buildTask.execution.args, ["run", "build_runner", "build"]);
	});

	it("applies buildRunnerAdditionalArgs and task options to build_runner tasks", async () => {
		addBuildRunnerToPubspec();
		sb.stub(privateApi.config, "buildRunnerAdditionalArgs").get(() => ["--delete-conflicting-outputs"]);

		const tasks = await privateApi.dartTaskProvider.provideTasks();
		const buildTask = tasks.find((t) => t.name === "dart run build_runner build" && t.detail === "");
		const testTask = tasks.find((t) => t.name === "dart run build_runner test" && t.detail === "");
		assert.ok(buildTask, "build_runner build task not found");
		assert.ok(testTask, "build_runner test task not found");

		assert.ok(buildTask.execution instanceof vs.ProcessExecution);
		assert.deepEqual(buildTask.execution.args, ["run", "build_runner", "build", "--delete-conflicting-outputs"]);
		assert.equal(buildTask.group, vs.TaskGroup.Build);
		assert.equal(buildTask.isBackground, true);
		assert.deepEqual(buildTask.problemMatchers, ["$dart-build_runner"]);

		assert.ok(testTask.execution instanceof vs.ProcessExecution);
		assert.deepEqual(testTask.execution.args, ["run", "build_runner", "test", "--delete-conflicting-outputs"]);
		assert.equal(testTask.group, vs.TaskGroup.Test);
		assert.equal(testTask.isBackground, true);
		assert.deepEqual(testTask.problemMatchers, ["$dart-build_runner"]);
	});

	it("omits pub and build_runner tasks when dart.enablePub is false", async () => {
		addBuildRunnerToPubspec();
		sb.stub(privateApi.config, "enablePub").get(() => false);

		const tasks = await privateApi.dartTaskProvider.provideTasks();
		const helloWorldTaskNames = tasks.filter((t) => t.detail === "").map((t) => t.name);
		assert.deepEqual(helloWorldTaskNames, ["dart doc ."]);
	});

	describe("resolveTask", () => {
		it("rewrites pub tasks to flutter pub when cwd is a Flutter project", async () => {
			const flutterProjectDir = createTempFlutterProject();
			const fakeFlutterSdk = fixPath("/fake/flutter-sdk");
			sb.stub(privateApi.workspaceContext.sdks, "flutter").value(fakeFlutterSdk);

			// Case 1: pub with args in a Flutter project.
			const taskWithArgs = new vs.Task(
				{ type: "dart", command: "pub", args: ["get"], cwd: flutterProjectDir },
				vs.TaskScope.Workspace,
				"pub get",
				"dart",
			);
			const resolvedWithArgs = await privateApi.dartTaskProvider.resolveTask(taskWithArgs);
			assert.equal(resolvedWithArgs.definition.command, "flutter");
			assert.deepEqual(resolvedWithArgs.definition.args, ["pub", "get"]);
			assert.ok(resolvedWithArgs.execution instanceof vs.ProcessExecution);
			assert.equal(resolvedWithArgs.execution.process, path.join(fakeFlutterSdk, "bin", executableNames.flutter));
			assert.deepEqual(resolvedWithArgs.execution.args, ["pub", "get"]);
			assert.equal(resolvedWithArgs.execution.options?.cwd, flutterProjectDir);

			// Case 2: pub with omitted args in a Flutter project.
			const taskWithoutArgs = new vs.Task(
				{ type: "dart", command: "pub", cwd: flutterProjectDir },
				vs.TaskScope.Workspace,
				"pub",
				"dart",
			);
			const resolvedWithoutArgs = await privateApi.dartTaskProvider.resolveTask(taskWithoutArgs);
			assert.ok(resolvedWithoutArgs.execution instanceof vs.ProcessExecution);
			assert.deepEqual(resolvedWithoutArgs.execution.args, ["pub"]);

			// Case 3: pub in a non-Flutter workspace folder with omitted cwd.
			const wsFolder = vs.workspace.getWorkspaceFolder(helloWorldFolder);
			assert.ok(wsFolder);
			const dartPubTask = new vs.Task(
				{ type: "dart", command: "pub", args: ["get"] },
				wsFolder,
				"pub get",
				"dart",
			);
			const resolvedDartPub = await privateApi.dartTaskProvider.resolveTask(dartPubTask);
			assert.equal(resolvedDartPub.definition.command, "pub");
			assert.ok(resolvedDartPub.execution instanceof vs.ProcessExecution);
			assert.equal(resolvedDartPub.execution.process, path.join(privateApi.workspaceContext.sdks.dart, "bin", executableNames.pub));
			assert.deepEqual(resolvedDartPub.execution.args, ["get"]);
			assert.equal(resolvedDartPub.execution.options?.cwd, fsPath(helloWorldFolder));
		});

		it("returns a task without execution when command is missing", async () => {
			const task = new vs.Task({ type: "dart" }, vs.TaskScope.Workspace, "missing command", "dart");
			const resolved = await privateApi.dartTaskProvider.resolveTask(task);
			assert.equal(resolved.execution, undefined);
			assert.equal(resolved.name, "missing command");
		});

		it("appends definition.runtimeArgs to execution args", async () => {
			const taskWithRuntimeArgs = new vs.Task(
				{ type: "dart", command: "dart", args: ["analyze"], runtimeArgs: () => Promise.resolve(["--fatal-infos"]) },
				vs.TaskScope.Workspace,
				"dart analyze",
				"dart",
			);
			const resolvedWithRuntimeArgs = await privateApi.dartTaskProvider.resolveTask(taskWithRuntimeArgs);
			assert.ok(resolvedWithRuntimeArgs.execution instanceof vs.ProcessExecution);
			assert.deepEqual(resolvedWithRuntimeArgs.execution.args, ["analyze", "--fatal-infos"]);

			const taskWithUndefinedRuntimeArgs = new vs.Task(
				{ type: "dart", command: "dart", args: ["analyze"], runtimeArgs: () => undefined },
				vs.TaskScope.Workspace,
				"dart analyze",
				"dart",
			);
			const resolvedWithUndefinedRuntimeArgs = await privateApi.dartTaskProvider.resolveTask(taskWithUndefinedRuntimeArgs);
			assert.ok(resolvedWithUndefinedRuntimeArgs.execution instanceof vs.ProcessExecution);
			assert.deepEqual(resolvedWithUndefinedRuntimeArgs.execution.args, ["analyze"]);
		});

		it("matches task options after stripping command prefixes and preserves explicit task settings", async () => {
			const wsFolder = vs.workspace.getWorkspaceFolder(helloWorldFolder);
			assert.ok(wsFolder);

			const buildRunnerTestTask = new vs.Task(
				{ type: "dart", command: "pub", args: ["run", "build_runner", "test"] },
				wsFolder,
				"build_runner test",
				"dart",
			);
			const resolvedTestTask = await privateApi.dartTaskProvider.resolveTask(buildRunnerTestTask);
			assert.equal(resolvedTestTask.group, vs.TaskGroup.Test);
			assert.equal(resolvedTestTask.isBackground, true);
			assert.deepEqual(resolvedTestTask.problemMatchers, ["$dart-build_runner"]);

			const flutterBuildTask = new vs.Task(
				{ type: "dart", command: "flutter", args: ["build", "apk"] },
				wsFolder,
				"flutter build apk",
				"dart",
			);
			flutterBuildTask.group = vs.TaskGroup.Clean;
			flutterBuildTask.detail = "custom detail";
			const resolvedBuildTask = await privateApi.dartTaskProvider.resolveTask(flutterBuildTask);
			assert.equal(resolvedBuildTask.group, vs.TaskGroup.Clean);
			assert.equal(resolvedBuildTask.detail, "custom detail");
			assert.equal(resolvedBuildTask.isBackground, true);
		});
	});
});
