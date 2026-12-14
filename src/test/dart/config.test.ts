import { strict as assert } from "assert";
import * as vs from "vscode";
import { activateWithoutAnalysis, defer, privateApi, sb } from "../helpers";

type InspectResult = ReturnType<vs.WorkspaceConfiguration["inspect"]>;

describe("Config.hasExplicitShowTodosSetting", () => {
	beforeEach("activate", () => activateWithoutAnalysis());

	function stubDartConfigInspect(result: InspectResult) {
		const realConfig = vs.workspace.getConfiguration("dart");
		const inspectStub = sb.stub().returns(result);

		function get<T>(section: string): T | undefined;
		function get<T>(section: string, defaultValue: T): T;
		function get<T>(section: string, defaultValue?: T): T | undefined {
			return arguments.length > 1 ? realConfig.get(section, defaultValue) : realConfig.get<T>(section);
		}

		const fakeConfig: vs.WorkspaceConfiguration = {
			get,
			has: (section: string) => realConfig.has(section),
			inspect: inspectStub,
			update: (section: string, value: unknown, configurationTarget?: vs.ConfigurationTarget | boolean | null, overrideInLanguage?: boolean) =>
				realConfig.update(section, value, configurationTarget, overrideInLanguage),
		};

		const getConfiguration = sb.stub(vs.workspace, "getConfiguration").callThrough();
		getConfiguration.withArgs("dart").returns(fakeConfig);
		// Restore before privateApi.config.reload() because defer() runs before sb.restore().
		defer("Restore config", () => {
			getConfiguration.restore();
			privateApi.config.reload();
		});
		privateApi.config.reload();
		return inspectStub;
	}

	it("returns false when inspect returns undefined", () => {
		const inspectStub = stubDartConfigInspect(undefined);

		assert.equal(privateApi.config.hasExplicitShowTodosSetting, false);
		assert.ok(inspectStub.calledOnceWithExactly("showTodos"));
	});

	it("returns false when only defaultValue is set", () => {
		stubDartConfigInspect({ defaultValue: true, key: "dart.showTodos" });

		assert.equal(privateApi.config.hasExplicitShowTodosSetting, false);
	});

	it("returns true when globalValue is set (including false)", () => {
		stubDartConfigInspect({ defaultValue: true, globalValue: false, key: "dart.showTodos" });

		assert.equal(privateApi.config.hasExplicitShowTodosSetting, true);
	});

	it("returns true when workspaceValue is set (including false)", () => {
		stubDartConfigInspect({ defaultValue: true, key: "dart.showTodos", workspaceValue: false });

		assert.equal(privateApi.config.hasExplicitShowTodosSetting, true);
	});

	it("returns true when workspaceFolderValue is set (including false)", () => {
		stubDartConfigInspect({ defaultValue: true, key: "dart.showTodos", workspaceFolderValue: false });

		assert.equal(privateApi.config.hasExplicitShowTodosSetting, true);
	});
});
