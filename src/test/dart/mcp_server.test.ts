import { strict as assert } from "assert";
import * as path from "path";
import * as sinon from "sinon";
import * as vs from "vscode";
import { DartCapabilities } from "../../shared/capabilities/dart";
import { dartVMPath } from "../../shared/constants";
import { fsPath } from "../../shared/utils/fs";
import { McpTools } from "../../shared/vscode/mcp";
import { activate, activateWithoutAnalysis, closeAllOpenFiles, currentDoc, defer, emptyFile, fakeCancellationToken, getRandomTempFolder, helloWorldFolder, helloWorldPubspec, validateExpectedEnv as ensureExpectedEnvVariables, privateApi, sb, setConfigForTest, tryDelete, waitForResult } from "../helpers";

/** Extracts all string values from `LanguageModelTextPart` entries in a tool result. */
function getToolResultText(result: vs.LanguageModelToolResult | undefined): string[] {
	return (result?.content ?? [])
		.filter((part): part is vs.LanguageModelTextPart => part instanceof vs.LanguageModelTextPart)
		.map((part) => part.value);
}

describe("MCP server", () => {
	let originalCapabilitiesVersion: string;

	beforeEach(async () => {
		await activateWithoutAnalysis(null);
		originalCapabilitiesVersion = privateApi.dartCapabilities.version;
	});

	afterEach(() => {
		privateApi.dartCapabilities.version = originalCapabilitiesVersion;
	});

	function getExcludedTools(server: vs.McpServerDefinition): string[] {
		const stdIoServer = server as vs.McpStdioServerDefinition;
		const args = stdIoServer.args;
		const excludedTools: string[] = [];
		for (let i = 0; i < args.length - 1; i++) {
			if (args[i] === "--exclude-tool") {
				const nextArg = args[i + 1];
				excludedTools.push(nextArg);
			}
		}
		return excludedTools;
	}

	it("sets expected dash env vars", async () => {
		privateApi.dartCapabilities.version = "3.10.0";

		const provider = privateApi.mcpServerProvider!;
		const servers = await provider.provideMcpServerDefinitions(new vs.CancellationTokenSource().token);
		const server = servers![0] as vs.McpStdioServerDefinition;

		// Just check some basics, there's another test for more specific values.
		ensureExpectedEnvVariables(server.env);
	});

	it("passes --exclude-tool for run_tests by default", async () => {
		privateApi.dartCapabilities.version = "3.10.0";

		const provider = privateApi.mcpServerProvider!;
		const servers = await provider.provideMcpServerDefinitions(new vs.CancellationTokenSource().token);
		const excludedTools = getExcludedTools(servers![0]);
		assert.deepStrictEqual(excludedTools, ["analyze_files", "dart_fix", "dart_format", "run_tests"]);
	});

	it("merges excluded tools with defaults", async () => {
		privateApi.dartCapabilities.version = "3.10.0";

		await setConfigForTest("dart", "mcpServerTools", { tool1: false, tool2: true });

		const provider = privateApi.mcpServerProvider!;
		const servers = await provider.provideMcpServerDefinitions(new vs.CancellationTokenSource().token);
		const excludedTools = getExcludedTools(servers![0]);
		assert.deepStrictEqual(excludedTools, ["analyze_files", "dart_fix", "dart_format", "run_tests", "tool1"]);
	});

	it("allows default exclusions to be included", async () => {
		privateApi.dartCapabilities.version = "3.10.0";

		// eslint-disable-next-line camelcase
		await setConfigForTest("dart", "mcpServerTools", { tool1: false, tool2: true, run_tests: true });

		const provider = privateApi.mcpServerProvider!;
		const servers = await provider.provideMcpServerDefinitions(new vs.CancellationTokenSource().token);
		const excludedTools = getExcludedTools(servers![0]);
		assert.deepStrictEqual(excludedTools, ["analyze_files", "dart_fix", "dart_format", "tool1"]);
	});

	/** Calls the active MCP server definition provider and returns its definitions. */
	async function getMcpServers(): Promise<vs.McpServerDefinition[]> {
		const provider = privateApi.mcpServerProvider;
		assert.ok(provider);
		const servers = await provider.provideMcpServerDefinitions(fakeCancellationToken);
		assert.ok(servers);
		return servers;
	}

	/** Calls the active MCP server definition provider and asserts it returns a single stdio server. */
	async function getSingleMcpServer(): Promise<vs.McpStdioServerDefinition> {
		const servers = await getMcpServers();
		assert.equal(servers.length, 1);
		const server = servers[0];
		assert.ok(server instanceof vs.McpStdioServerDefinition);
		return server;
	}

	it("returns no servers when Dart SDK does not support MCP server", async () => {
		privateApi.dartCapabilities.version = "3.9.0-162";

		assert.deepStrictEqual(await getMcpServers(), []);
	});

	it("returns no servers when dart.mcpServer is disabled", async () => {
		privateApi.dartCapabilities.version = "3.10.0";
		await setConfigForTest("dart", "mcpServer", false);

		assert.deepStrictEqual(await getMcpServers(), []);
	});

	it("passes --experimental-mcp-server only on SDK versions that require it", async () => {
		const dartSdk = privateApi.workspaceContext.sdks.dart;
		assert.ok(dartSdk);

		privateApi.dartCapabilities.version = "3.9.0-200";
		const experimentalServer = await getSingleMcpServer();
		assert.equal(experimentalServer.command, path.join(dartSdk, dartVMPath));
		assert.deepStrictEqual(experimentalServer.args, ["mcp-server", "--experimental-mcp-server"]);

		privateApi.dartCapabilities.version = "3.9.0-293";
		const server = await getSingleMcpServer();
		assert.deepStrictEqual(server.args, ["mcp-server"]);
	});

	it("passes --log-file when configured and supported by the SDK", async () => {
		const tempFolder = getRandomTempFolder();
		defer("Delete temp folder", () => tryDelete(tempFolder));
		const logFile = path.join(tempFolder, "mcp.log");
		await setConfigForTest("dart", "mcpServerLogFile", logFile);

		privateApi.dartCapabilities.version = "3.10.0";
		const server = await getSingleMcpServer();
		const logFileIndex = server.args.indexOf("--log-file");
		assert.notEqual(logFileIndex, -1);
		assert.equal(server.args[logFileIndex + 1], logFile);

		privateApi.dartCapabilities.version = "3.9.0-300";
		const olderServer = await getSingleMcpServer();
		assert.equal(olderServer.args.includes("--log-file"), false);
	});

	it("fires onDidChangeMcpServerDefinitions only when MCP settings change", async () => {
		const provider = privateApi.mcpServerProvider;
		assert.ok(provider);
		const onDidChange = provider.onDidChangeMcpServerDefinitions;
		assert.ok(onDidChange);
		let changeCount = 0;
		const sub = onDidChange(() => changeCount++);
		defer("Dispose MCP change listener", () => sub.dispose());

		const tempFolder = getRandomTempFolder();
		defer("Delete temp folder", () => tryDelete(tempFolder));

		await setConfigForTest("dart", "mcpServer", false);
		await waitForResult(() => changeCount === 1);

		await setConfigForTest("dart", "mcpServerLogFile", path.join(tempFolder, "mcp.log"));
		await waitForResult(() => changeCount === 2);

		await setConfigForTest("dart", "mcpServerTools", { tool1: false });
		await waitForResult(() => changeCount === 3);

		await setConfigForTest("dart", "lineLength", 100);
		assert.equal(changeCount, 3);
	});

	it("does not pass --exclude-tool when unsupported", async () => {
		privateApi.dartCapabilities.version = "3.9.0";

		const provider = privateApi.mcpServerProvider!;
		const servers = await provider.provideMcpServerDefinitions(new vs.CancellationTokenSource().token);
		const excludedTools = getExcludedTools(servers![0]);
		assert.deepStrictEqual(excludedTools, []);
	});
});

describe("MCP tools", () => {
	beforeEach(async () => activate(null));

	it("dart_format invokes editor.action.formatDocument", async () => {
		await closeAllOpenFiles();
		const formatDocument = sb.stub(vs.commands, "executeCommand").callThrough()
			.withArgs("editor.action.formatDocument").resolves();


		await vs.lm.invokeTool("dart_format", { input: { filePath: emptyFile.path }, toolInvocationToken: undefined });

		const doc = currentDoc();
		assert.equal(fsPath(doc.uri), fsPath(emptyFile));
		assert.ok(formatDocument.calledOnce, "formatDocument should have been called");
		assert.equal(doc.isDirty, false);
	});

	it("dart_fix with filePath invokes editor.action.fixAll", async () => {
		await closeAllOpenFiles();
		const fixAll = sb.stub(vs.commands, "executeCommand").callThrough()
			.withArgs("editor.action.fixAll").resolves();

		await vs.lm.invokeTool("dart_fix", { input: { filePath: emptyFile.path }, toolInvocationToken: undefined });

		const doc = currentDoc();
		assert.equal(fsPath(doc.uri), fsPath(emptyFile));
		assert.ok(fixAll.calledOnce, "fixAll should have been called");
		assert.equal(doc.isDirty, false);
	});

	it("dart_fix without filePath invokes dart.edit.fixAllInWorkspace", async () => {
		const fixAllInWorkspace = sb.stub(vs.commands, "executeCommand").callThrough()
			.withArgs("dart.edit.fixAllInWorkspace").resolves();

		await vs.lm.invokeTool("dart_fix", { input: {}, toolInvocationToken: undefined });

		assert.ok(fixAllInWorkspace.calledOnce, "fixAllInWorkspace should be called");
	});

	it("get_dart_tooling_daemon_dtd_uri throws when DTD is not supported", async () => {
		sb.stub(privateApi.dartCapabilities, "supportsToolingDaemon").get(() => false);

		await assert.rejects(
			() => Promise.resolve(vs.lm.invokeTool("get_dart_tooling_daemon_dtd_uri", { input: {}, toolInvocationToken: undefined })),
			/DTD is not available for this version of Flutter\/Dart, please upgrade\./,
		);
	});

	it("get_dart_tooling_daemon_dtd_uri returns DTD URI when available", async function () {
		if (!privateApi.toolingDaemon)
			this.skip();

		sb.stub(privateApi.dartCapabilities, "supportsToolingDaemon").get(() => true);
		sb.stub(privateApi.toolingDaemon, "dtdUri").get(() => Promise.resolve("ws://127.0.0.1:12345/ws"));

		const result = await vs.lm.invokeTool("get_dart_tooling_daemon_dtd_uri", { input: {}, toolInvocationToken: undefined });

		assert.deepStrictEqual(getToolResultText(result), ["ws://127.0.0.1:12345/ws"]);
	});

	it("get_dart_tooling_daemon_dtd_uri cancels when DTD URI is unavailable", async function () {
		if (!privateApi.toolingDaemon)
			this.skip();

		sb.stub(privateApi.dartCapabilities, "supportsToolingDaemon").get(() => true);
		sb.stub(privateApi.toolingDaemon, "dtdUri").get(() => Promise.resolve(undefined));

		// VS Code treats an undefined tool result from invoke() as a canceled invocation.
		await assert.rejects(
			() => Promise.resolve(vs.lm.invokeTool("get_dart_tooling_daemon_dtd_uri", { input: {}, toolInvocationToken: undefined })),
			/Canceled/,
		);
	});

	it("dart_format rejects relative filePath", async () => {
		const formatDocument = sb.stub(vs.commands, "executeCommand").callThrough()
			.withArgs("editor.action.formatDocument").resolves();

		await assert.rejects(
			() => Promise.resolve(vs.lm.invokeTool("dart_format", { input: { filePath: path.join("lib", "main.dart") }, toolInvocationToken: undefined })),
			/The Dart format tool requires an absolute path for the 'filePath' property\./,
		);
		assert.ok(formatDocument.notCalled);
	});

	it("dart_format rejects non-dart filePath", async () => {
		const formatDocument = sb.stub(vs.commands, "executeCommand").callThrough()
			.withArgs("editor.action.formatDocument").resolves();

		await assert.rejects(
			() => Promise.resolve(vs.lm.invokeTool("dart_format", { input: { filePath: fsPath(helloWorldPubspec) }, toolInvocationToken: undefined })),
			/The Dart format tool can only format \.dart files\./,
		);
		assert.ok(formatDocument.notCalled);
	});

	it("dart_fix rejects relative filePath", async () => {
		const fixAll = sb.stub(vs.commands, "executeCommand").callThrough()
			.withArgs("editor.action.fixAll").resolves();

		await assert.rejects(
			() => Promise.resolve(vs.lm.invokeTool("dart_fix", { input: { filePath: path.join("lib", "main.dart") }, toolInvocationToken: undefined })),
			/The Dart fix tool requires an absolute path for the 'filePath' property if provided\./,
		);
		assert.ok(fixAll.notCalled);
	});

	it("dart_fix rejects non-dart filePath", async () => {
		const fixAll = sb.stub(vs.commands, "executeCommand").callThrough()
			.withArgs("editor.action.fixAll").resolves();

		await assert.rejects(
			() => Promise.resolve(vs.lm.invokeTool("dart_fix", { input: { filePath: fsPath(helloWorldPubspec) }, toolInvocationToken: undefined })),
			/The Dart fix tool can only fix \.dart files\./,
		);
		assert.ok(fixAll.notCalled);
	});
});

// Stub `vs.lm.registerTool` to test handlers directly where `vs.lm.invokeTool` cannot reach them
// (schema validation rejects missing/non-string inputs before `invoke()` runs, and `invokeTool`
// does not expose `prepareInvocation()`, `dartToolingDaemon === undefined`, or `dispose()`).
describe("McpTools direct handlers", () => {
	/** Registers a fresh `McpTools` instance with `vs.lm.registerTool` stubbed and returns its handlers and disposable spies. */
	function registerMcpTools(dartCapabilities = new DartCapabilities("3.10.0")) {
		const tools = new Map<string, vs.LanguageModelTool<unknown>>();
		const disposeSpies: sinon.SinonSpy[] = [];
		sb.stub(vs.lm, "registerTool").callsFake((name: string, tool: vs.LanguageModelTool<unknown>) => {
			tools.set(name, tool);
			const dispose = sb.spy();
			disposeSpies.push(dispose);
			return { dispose };
		});

		const mcpTools = new McpTools(dartCapabilities, undefined);
		defer("Dispose McpTools", () => mcpTools.dispose());

		return { disposeSpies, mcpTools, tools };
	}

	/** Looks up a registered tool by name and asserts its presence. */
	function getTool(tools: Map<string, vs.LanguageModelTool<unknown>>, name: string): vs.LanguageModelTool<unknown> {
		const tool = tools.get(name);
		assert.ok(tool, `Expected tool ${name} to be registered`);
		return tool;
	}

	it("get_dart_tooling_daemon_dtd_uri returns undefined when DTD is not provided", async () => {
		const { tools } = registerMcpTools();
		const tool = getTool(tools, "get_dart_tooling_daemon_dtd_uri");

		const result = await tool.invoke({ input: {}, toolInvocationToken: undefined }, fakeCancellationToken);

		assert.equal(result, undefined);
	});

	it("dart_format rejects missing or non-string filePath", async () => {
		const { tools } = registerMcpTools();
		const tool = getTool(tools, "dart_format");

		await assert.rejects(
			() => Promise.resolve(tool.invoke({ input: undefined, toolInvocationToken: undefined }, fakeCancellationToken)),
			/The Dart format tool requires a string 'filePath' property\./,
		);
		await assert.rejects(
			() => Promise.resolve(tool.invoke({ input: {}, toolInvocationToken: undefined }, fakeCancellationToken)),
			/The Dart format tool requires a string 'filePath' property\./,
		);
		await assert.rejects(
			() => Promise.resolve(tool.invoke({ input: { filePath: 123 }, toolInvocationToken: undefined }, fakeCancellationToken)),
			/The Dart format tool requires a string 'filePath' property\./,
		);
	});

	it("dart_fix rejects truthy non-string filePath", async () => {
		const { tools } = registerMcpTools();
		const tool = getTool(tools, "dart_fix");

		await assert.rejects(
			() => Promise.resolve(tool.invoke({ input: { filePath: 123 }, toolInvocationToken: undefined }, fakeCancellationToken)),
			/The Dart fix tool only accepts string or falsy 'filePath' property\./,
		);
	});

	it("prepareInvocation returns expected messages for dart_format and dart_fix", async () => {
		const { tools } = registerMcpTools();
		const dartFormat = getTool(tools, "dart_format");
		const dartFix = getTool(tools, "dart_fix");
		const dartFilePath = path.join(fsPath(helloWorldFolder), "lib", "main.dart");

		assert.deepStrictEqual(
			await dartFormat.prepareInvocation?.({ input: { filePath: dartFilePath } }, fakeCancellationToken),
			{ invocationMessage: "Formatting main.dart" },
		);
		assert.deepStrictEqual(
			await dartFormat.prepareInvocation?.({ input: {} }, fakeCancellationToken),
			{ invocationMessage: "Formatting Dart file" },
		);
		assert.deepStrictEqual(
			await dartFormat.prepareInvocation?.({ input: undefined }, fakeCancellationToken),
			{ invocationMessage: "Formatting Dart file" },
		);
		assert.deepStrictEqual(
			await dartFix.prepareInvocation?.({ input: { filePath: dartFilePath } }, fakeCancellationToken),
			{ invocationMessage: "Fixing main.dart" },
		);
		assert.deepStrictEqual(
			await dartFix.prepareInvocation?.({ input: {} }, fakeCancellationToken),
			{ invocationMessage: "Fixing all in workspace" },
		);
		assert.deepStrictEqual(
			await dartFix.prepareInvocation?.({ input: { filePath: "" } }, fakeCancellationToken),
			{ invocationMessage: "Fixing all in workspace" },
		);
		assert.deepStrictEqual(
			await dartFix.prepareInvocation?.({ input: undefined }, fakeCancellationToken),
			{ invocationMessage: "Fixing all in workspace" },
		);
	});

	it("dispose disposes all registered tools", () => {
		const { disposeSpies, mcpTools } = registerMcpTools();

		mcpTools.dispose();

		assert.equal(disposeSpies.length, 3);
		assert.ok(disposeSpies.every((spy) => spy.calledOnce));
	});
});
