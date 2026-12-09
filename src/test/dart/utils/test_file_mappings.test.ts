import { strict as assert } from "assert";
import * as path from "path";
import * as vs from "vscode";
import { resolveTestOrImplementationFiles, TestFileMappings } from "../../../shared/utils/test_file_mappings";

describe("test_file_mappings", () => {
	const projectRoot = path.join(path.sep, "workspace", "my_app");
	const p = (...segments: string[]) => path.join(projectRoot, ...segments);

	let defaultMappings: TestFileMappings;
	before("Load default mappings from extension manifest", () => {
		const configuredDefault = vs.workspace.getConfiguration("dart").inspect<TestFileMappings>("testFileMappings")?.defaultValue;
		assert.ok(configuredDefault, "Expected dart.testFileMappings defaultValue in extension manifest");
		defaultMappings = configuredDefault;
	});

	describe("default mappings from package.json", () => {
		it("maps lib files to test files and back", () => {
			assert.deepStrictEqual(
				resolveTestOrImplementationFiles(p("lib", "foo.dart"), projectRoot, defaultMappings, false),
				{
					candidateFiles: [
						p("test", "foo_test.dart"),
						p("lib", "foo_test.dart"),
					],
					isTest: false,
					searchFileName: undefined,
				},
			);

			assert.deepStrictEqual(
				resolveTestOrImplementationFiles(p("lib", "ui", "button.dart"), projectRoot, defaultMappings, false),
				{
					candidateFiles: [
						p("test", "ui", "button_test.dart"),
						p("lib", "ui", "button_test.dart"),
					],
					isTest: false,
					searchFileName: undefined,
				},
			);

			assert.deepStrictEqual(
				resolveTestOrImplementationFiles(p("lib", "src", "foo.dart"), projectRoot, defaultMappings, false),
				{
					candidateFiles: [
						p("test", "src", "foo_test.dart"),
						p("test", "foo_test.dart"),
						p("lib", "src", "foo_test.dart"),
					],
					isTest: false,
					searchFileName: undefined,
				},
			);

			assert.deepStrictEqual(
				resolveTestOrImplementationFiles(p("test", "foo_test.dart"), projectRoot, defaultMappings, true),
				{
					candidateFiles: [
						p("lib", "foo.dart"),
						p("lib", "src", "foo.dart"),
						p("test", "foo.dart"),
					],
					isTest: true,
					searchFileName: undefined,
				},
			);

			assert.deepStrictEqual(
				resolveTestOrImplementationFiles(p("test", "ui", "button_test.dart"), projectRoot, defaultMappings, true),
				{
					candidateFiles: [
						p("lib", "ui", "button.dart"),
						p("lib", "src", "ui", "button.dart"),
						p("test", "ui", "button.dart"),
					],
					isTest: true,
					searchFileName: undefined,
				},
			);
		});

		it("prefers root lib/test over nested lib/test segments", () => {
			assert.deepStrictEqual(
				resolveTestOrImplementationFiles(p("lib", "lib", "foo.dart"), projectRoot, defaultMappings, false),
				{
					candidateFiles: [
						p("test", "lib", "foo_test.dart"),
						p("lib", "test", "foo_test.dart"),
						p("lib", "lib", "foo_test.dart"),
					],
					isTest: false,
					searchFileName: undefined,
				},
			);

			assert.deepStrictEqual(
				resolveTestOrImplementationFiles(p("test", "lib", "foo_test.dart"), projectRoot, defaultMappings, true),
				{
					candidateFiles: [
						p("lib", "lib", "foo.dart"),
						p("lib", "src", "lib", "foo.dart"),
						p("test", "lib", "foo.dart"),
					],
					isTest: true,
					searchFileName: undefined,
				},
			);
		});

		it("maps nested sibling lib and test folders inside a project", () => {
			assert.deepStrictEqual(
				resolveTestOrImplementationFiles(p("tools", "lib", "widget.dart"), projectRoot, defaultMappings, false),
				{
					candidateFiles: [
						p("tools", "test", "widget_test.dart"),
						p("tools", "lib", "widget_test.dart"),
					],
					isTest: false,
					searchFileName: undefined,
				},
			);

			assert.deepStrictEqual(
				resolveTestOrImplementationFiles(p("tools", "lib", "src", "sub", "widget.dart"), projectRoot, defaultMappings, false),
				{
					candidateFiles: [
						p("tools", "test", "src", "sub", "widget_test.dart"),
						p("tools", "test", "sub", "widget_test.dart"),
						p("tools", "lib", "src", "sub", "widget_test.dart"),
					],
					isTest: false,
					searchFileName: undefined,
				},
			);

			assert.deepStrictEqual(
				resolveTestOrImplementationFiles(p("tools", "test", "widget_test.dart"), projectRoot, defaultMappings, true),
				{
					candidateFiles: [
						p("tools", "lib", "widget.dart"),
						p("tools", "lib", "src", "widget.dart"),
						p("tools", "test", "widget.dart"),
					],
					isTest: true,
					searchFileName: undefined,
				},
			);
		});

		it("treats _test.dart implementations inside lib as implementations when allowTestsOutsideTestFolder is disabled", () => {
			assert.deepStrictEqual(
				resolveTestOrImplementationFiles(p("lib", "src", "normality_test.dart"), projectRoot, defaultMappings, false),
				{
					candidateFiles: [
						p("test", "src", "normality_test_test.dart"),
						p("test", "normality_test_test.dart"),
						p("lib", "src", "normality_test_test.dart"),
					],
					isTest: false,
					searchFileName: undefined,
				},
			);

			assert.deepStrictEqual(
				resolveTestOrImplementationFiles(p("lib", "src", "normality_test.dart"), projectRoot, defaultMappings, true),
				{
					candidateFiles: [
						p("lib", "src", "normality.dart"),
					],
					isTest: true,
					searchFileName: undefined,
				},
			);
		});

		it("handles colocated files and ignores parent lib folders outside projectRoot", () => {
			const varLibProject = path.join(path.sep, "var", "lib", "my_app");
			assert.deepStrictEqual(
				resolveTestOrImplementationFiles(path.join(varLibProject, "bin", "main.dart"), varLibProject, defaultMappings, false),
				{
					candidateFiles: [
						path.join(varLibProject, "bin", "main_test.dart"),
					],
					isTest: false,
					searchFileName: undefined,
				},
			);

			assert.deepStrictEqual(
				resolveTestOrImplementationFiles(p("foo_test.dart"), projectRoot, defaultMappings, true),
				{
					candidateFiles: [
						p("foo.dart"),
					],
					isTest: true,
					searchFileName: undefined,
				},
			);
		});

		it("maps loose files when projectRoot is the filesystem root", () => {
			assert.deepStrictEqual(
				resolveTestOrImplementationFiles("/tmp/lib/foo.dart", "/", defaultMappings, false, path.posix),
				{
					candidateFiles: [
						"/tmp/test/foo_test.dart",
						"/tmp/lib/foo_test.dart",
					],
					isTest: false,
					searchFileName: undefined,
				},
			);

			assert.deepStrictEqual(
				resolveTestOrImplementationFiles("/tmp/test/foo_test.dart", "/", defaultMappings, true, path.posix),
				{
					candidateFiles: [
						"/tmp/lib/foo.dart",
						"/tmp/lib/src/foo.dart",
						"/tmp/test/foo.dart",
					],
					isTest: true,
					searchFileName: undefined,
				},
			);

			assert.deepStrictEqual(
				resolveTestOrImplementationFiles("C:\\tmp\\lib\\foo.dart", "C:\\", defaultMappings, false, path.win32),
				{
					candidateFiles: [
						"C:\\tmp\\test\\foo_test.dart",
						"C:\\tmp\\lib\\foo_test.dart",
					],
					isTest: false,
					searchFileName: undefined,
				},
			);
		});
	});

	describe("custom mappings", () => {
		it("respects pattern order and supports string or array test targets", () => {
			const mappings: TestFileMappings = {
				"lib/features/${dir}/${name}.dart": [
					"test/features/${dir}/${name}_unit_test.dart",
					"integration_test/${dir}/${name}_test.dart",
				],
				"lib/${dir}/${name}.dart": "test/${dir}/${name}_test.dart",
			};

			assert.deepStrictEqual(
				resolveTestOrImplementationFiles(p("lib", "features", "auth", "login.dart"), projectRoot, mappings, false),
				{
					candidateFiles: [
						p("test", "features", "auth", "login_unit_test.dart"),
						p("integration_test", "auth", "login_test.dart"),
						p("test", "features", "auth", "login_test.dart"),
					],
					isTest: false,
					searchFileName: undefined,
				},
			);

			assert.deepStrictEqual(
				resolveTestOrImplementationFiles(p("integration_test", "auth", "login_test.dart"), projectRoot, mappings, true),
				{
					candidateFiles: [
						p("lib", "features", "auth", "login.dart"),
					],
					isTest: true,
					searchFileName: undefined,
				},
			);
		});

		it("handles leading slashes, ./ prefixes, Windows separators, and regex metacharacters", () => {
			const mappings: TestFileMappings = {
				"/lib/(v1)+/${dir}/${name}.g.dart": ["./test\\(v1)+\\${dir}\\${name}_test.g.dart"],
			};

			assert.deepStrictEqual(
				resolveTestOrImplementationFiles(p("lib", "(v1)+", "models", "user.g.dart"), projectRoot, mappings, false),
				{
					candidateFiles: [
						p("test", "(v1)+", "models", "user_test.g.dart"),
					],
					isTest: false,
					searchFileName: undefined,
				},
			);

			assert.deepStrictEqual(
				resolveTestOrImplementationFiles(p("test", "(v1)+", "models", "user_test.g.dart"), projectRoot, mappings, true),
				{
					candidateFiles: [
						p("lib", "(v1)+", "models", "user.g.dart"),
					],
					isTest: true,
					searchFileName: undefined,
				},
			);
		});

		it("supports repeated ${dir} and ${name} backreferences including numeric suffixes", () => {
			const mappings: TestFileMappings = {
				"lib/${dir}/${name}.dart": [
					"test/${dir}/${dir}2/${name}_${name}_test.dart",
					"test/${dir}/fixtures/${dir}/${name}_test.dart",
				],
			};

			assert.deepStrictEqual(
				resolveTestOrImplementationFiles(p("lib", "ui", "button.dart"), projectRoot, mappings, false),
				{
					candidateFiles: [
						p("test", "ui", "ui2", "button_button_test.dart"),
						p("test", "ui", "fixtures", "ui", "button_test.dart"),
					],
					isTest: false,
					searchFileName: undefined,
				},
			);

			assert.deepStrictEqual(
				resolveTestOrImplementationFiles(p("test", "ui", "ui2", "button_button_test.dart"), projectRoot, mappings, true),
				{
					candidateFiles: [
						p("lib", "ui", "button.dart"),
					],
					isTest: true,
					searchFileName: undefined,
				},
			);

			assert.deepStrictEqual(
				resolveTestOrImplementationFiles(p("test", "ui", "fixtures", "widgets", "fixtures", "ui", "fixtures", "widgets", "button_test.dart"), projectRoot, mappings, true),
				{
					candidateFiles: [
						p("lib", "ui", "fixtures", "widgets", "button.dart"),
					],
					isTest: true,
					searchFileName: undefined,
				},
			);

			// Empty ${dir} round-trips cleanly.
			assert.deepStrictEqual(
				resolveTestOrImplementationFiles(p("lib", "button.dart"), projectRoot, mappings, false),
				{
					candidateFiles: [
						p("test", "2", "button_button_test.dart"),
						p("test", "fixtures", "button_test.dart"),
					],
					isTest: false,
					searchFileName: undefined,
				},
			);

			assert.deepStrictEqual(
				resolveTestOrImplementationFiles(p("test", "2", "button_button_test.dart"), projectRoot, mappings, true),
				{
					candidateFiles: [
						p("lib", "button.dart"),
					],
					isTest: true,
					searchFileName: undefined,
				},
			);
		});

		it("supports leading **/ in custom mappings without rescanning parent placeholders", () => {
			const mappings: TestFileMappings = {
				"**/lib/${dir}/${name}.dart": ["**/test/unit_tests/${dir}/${name}_test.dart"],
			};

			assert.deepStrictEqual(
				resolveTestOrImplementationFiles(p("packages", "${name}", "lib", "ui", "button.dart"), projectRoot, mappings, false),
				{
					candidateFiles: [
						p("packages", "${name}", "test", "unit_tests", "ui", "button_test.dart"),
					],
					isTest: false,
					searchFileName: undefined,
				},
			);

			assert.deepStrictEqual(
				resolveTestOrImplementationFiles(p("packages", "${name}", "test", "unit_tests", "ui", "button_test.dart"), projectRoot, mappings, true),
				{
					candidateFiles: [
						p("packages", "${name}", "lib", "ui", "button.dart"),
					],
					isTest: true,
					searchFileName: undefined,
				},
			);
		});

		it("handles lossy mappings and preserves configured filename patterns in searchFileName", () => {
			const flattenedMappings: TestFileMappings = {
				"lib/${dir}/ui_${name}_widget.dart": ["test/${name}_test.dart"],
			};
			assert.deepStrictEqual(
				resolveTestOrImplementationFiles(p("test", "button_test.dart"), projectRoot, flattenedMappings, true),
				{
					candidateFiles: [],
					isTest: true,
					searchFileName: "ui_button_widget.dart",
				},
			);

			const unresolvableBasenameMappings: TestFileMappings = {
				"lib/${dir}/${dir}_${name}.dart": ["test/${name}_test.dart"],
			};
			assert.deepStrictEqual(
				resolveTestOrImplementationFiles(p("test", "button_test.dart"), projectRoot, unresolvableBasenameMappings, true),
				{
					candidateFiles: [],
					isTest: true,
					searchFileName: undefined,
				},
			);

			const lossyGlobstarMappings: TestFileMappings = {
				"**/lib/${dir}/${name}.dart": ["test/${dir}/${name}_test.dart"],
			};
			assert.deepStrictEqual(
				resolveTestOrImplementationFiles(p("test", "foo_test.dart"), projectRoot, lossyGlobstarMappings, true),
				{
					candidateFiles: [],
					isTest: true,
					searchFileName: "foo.dart",
				},
			);
		});

		it("lets explicit implementation patterns override isFileRecognizedAsTest", () => {
			const mappings: TestFileMappings = {
				"lib/connection_test.dart": ["test/connection_spec.dart"],
			};

			assert.deepStrictEqual(
				resolveTestOrImplementationFiles(p("lib", "connection_test.dart"), projectRoot, mappings, true),
				{
					candidateFiles: [
						p("test", "connection_spec.dart"),
					],
					isTest: false,
					searchFileName: undefined,
				},
			);

			assert.deepStrictEqual(
				resolveTestOrImplementationFiles(p("test", "connection_spec.dart"), projectRoot, mappings, false),
				{
					candidateFiles: [
						p("lib", "connection_test.dart"),
					],
					isTest: true,
					searchFileName: undefined,
				},
			);
		});

		it("recognizes explicit colocated test patterns even when allowTestsOutsideTestFolder is disabled", () => {
			const mappings: TestFileMappings = {
				"lib/${dir}/${name}.dart": ["lib/${dir}/${name}_test.dart"],
			};

			assert.deepStrictEqual(
				resolveTestOrImplementationFiles(p("lib", "foo_test.dart"), projectRoot, mappings, false),
				{
					candidateFiles: [
						p("lib", "foo.dart"),
					],
					isTest: true,
					searchFileName: undefined,
				},
			);
		});

		it("does not fall back to default rules when custom mappings are configured", () => {
			const mappings: TestFileMappings = {
				"bin/${name}.dart": ["test/${name}_spec.dart"],
			};

			assert.deepStrictEqual(
				resolveTestOrImplementationFiles(p("lib", "foo.dart"), projectRoot, mappings, false),
				{
					candidateFiles: [],
					isTest: false,
					searchFileName: undefined,
				},
			);

			assert.deepStrictEqual(
				resolveTestOrImplementationFiles(p("lib", "foo.dart"), projectRoot, {}, false),
				{
					candidateFiles: [],
					isTest: false,
					searchFileName: undefined,
				},
			);
		});

		it("excludes the source file itself from candidates", () => {
			const mappings: TestFileMappings = {
				"lib/${dir}/${name}.dart": ["test/${dir}/${name}_test.dart"],
				"${dir}/${name}.dart": ["${dir}/${name}.dart"],
			};

			assert.deepStrictEqual(
				resolveTestOrImplementationFiles(p("lib", "foo.dart"), projectRoot, mappings, false),
				{
					candidateFiles: [
						p("test", "foo_test.dart"),
					],
					isTest: false,
					searchFileName: undefined,
				},
			);
		});

		it("returns empty candidates when file is outside projectRoot", () => {
			assert.deepStrictEqual(
				resolveTestOrImplementationFiles("/other/lib/foo.dart", "/workspace/my_app", defaultMappings, false, path.posix),
				{
					candidateFiles: [],
					isTest: false,
				},
			);

			assert.deepStrictEqual(
				resolveTestOrImplementationFiles("D:\\other\\test\\foo_test.dart", "C:\\App", defaultMappings, true, path.win32),
				{
					candidateFiles: [],
					isTest: true,
				},
			);
		});

		it("matches Windows paths case-insensitively while preserving captured casing", () => {
			const mappings: TestFileMappings = {
				"lib/${dir}/${name}.dart": ["test/unit/${dir}/${name}_test.dart"],
			};

			assert.deepStrictEqual(
				resolveTestOrImplementationFiles("c:\\app\\Test\\Unit\\Widget_test.dart", "C:\\App", mappings, true, path.win32),
				{
					candidateFiles: [
						"C:\\App\\lib\\Widget.dart",
					],
					isTest: true,
					searchFileName: undefined,
				},
			);

			assert.deepStrictEqual(
				resolveTestOrImplementationFiles("c:\\app\\TEST\\SubDir\\MyWidget_test.dart", "C:\\App", defaultMappings, true, path.win32),
				{
					candidateFiles: [
						"C:\\App\\lib\\SubDir\\MyWidget.dart",
						"C:\\App\\lib\\src\\SubDir\\MyWidget.dart",
						"C:\\App\\TEST\\SubDir\\MyWidget.dart",
					],
					isTest: true,
					searchFileName: undefined,
				},
			);
		});

		it("ignores malformed non-string target entries without throwing", () => {
			const mappings = {
				"bin/${name}.dart": null,
				"tool/${name}.dart": 123,
				"example/${name}.dart": {},
				"lib/${dir}/${name}.dart": [null, 42, "test/${dir}/${name}_test.dart"],
			} as unknown as TestFileMappings;

			assert.deepStrictEqual(
				resolveTestOrImplementationFiles(p("bin", "script.dart"), projectRoot, mappings, false),
				{
					candidateFiles: [],
					isTest: false,
					searchFileName: undefined,
				},
			);

			assert.deepStrictEqual(
				resolveTestOrImplementationFiles(p("lib", "foo.dart"), projectRoot, mappings, false),
				{
					candidateFiles: [
						p("test", "foo_test.dart"),
					],
					isTest: false,
					searchFileName: undefined,
				},
			);
		});

		it("lets more specific explicit test rules beat earlier broad implementation rules", () => {
			const mappings: TestFileMappings = {
				"lib/${dir}/${name}.dart": ["test/${dir}/${name}_test.dart"],
				"lib/widgets/button.dart": ["lib/widgets/button_spec.dart"],
			};

			assert.deepStrictEqual(
				resolveTestOrImplementationFiles(p("lib", "widgets", "button_spec.dart"), projectRoot, mappings, false),
				{
					candidateFiles: [
						p("lib", "widgets", "button.dart"),
					],
					isTest: true,
					searchFileName: undefined,
				},
			);

			const wildcardSpecMappings: TestFileMappings = {
				"lib/${dir}/${name}.dart": ["test/${dir}/${name}_test.dart"],
				"lib/widgets/${name}.dart": ["lib/widgets/${name}_spec.dart"],
			};

			assert.deepStrictEqual(
				resolveTestOrImplementationFiles(p("lib", "widgets", "button_spec.dart"), projectRoot, wildcardSpecMappings, false),
				{
					candidateFiles: [
						p("lib", "widgets", "button.dart"),
					],
					isTest: true,
					searchFileName: undefined,
				},
			);

			// Default `lib/` rules still beat the generic `_test.dart` fallback for `_test.dart` implementation files.
			assert.deepStrictEqual(
				resolveTestOrImplementationFiles(p("lib", "src", "normality_test.dart"), projectRoot, defaultMappings, false),
				{
					candidateFiles: [
						p("test", "src", "normality_test_test.dart"),
						p("test", "normality_test_test.dart"),
						p("lib", "src", "normality_test_test.dart"),
					],
					isTest: false,
					searchFileName: undefined,
				},
			);
		});

		it("resolves nested sibling implementations under outer test directories before same-directory fallbacks", () => {
			assert.deepStrictEqual(
				resolveTestOrImplementationFiles(p("test", "fixtures", "test", "button_test.dart"), projectRoot, defaultMappings, true),
				{
					candidateFiles: [
						p("lib", "fixtures", "test", "button.dart"),
						p("test", "fixtures", "lib", "button.dart"),
						p("lib", "src", "fixtures", "test", "button.dart"),
						p("test", "fixtures", "lib", "src", "button.dart"),
						p("test", "fixtures", "test", "button.dart"),
					],
					isTest: true,
					searchFileName: undefined,
				},
			);
		});

		it("supports filename-only mappings when resolved relative to the containing directory", () => {
			const mappings: TestFileMappings = {
				"${name}.dart": ["${name}_spec.dart"],
			};

			assert.deepStrictEqual(
				resolveTestOrImplementationFiles("/tmp/button.dart", "/tmp", mappings, false, path.posix),
				{
					candidateFiles: [
						"/tmp/button_spec.dart",
					],
					isTest: false,
					searchFileName: undefined,
				},
			);

			assert.deepStrictEqual(
				resolveTestOrImplementationFiles("/tmp/button_spec.dart", "/tmp", mappings, false, path.posix),
				{
					candidateFiles: [
						"/tmp/button.dart",
					],
					isTest: true,
					searchFileName: undefined,
				},
			);
		});

		it("evaluates multiple loose-file roots per rule in configured mapping order", () => {
			const mixedMappings: TestFileMappings = {
				"${name}.dart": ["${name}_spec.dart"],
				"**/${name}.dart": ["**/${name}_test.dart"],
			};

			assert.deepStrictEqual(
				resolveTestOrImplementationFiles("/tmp/loose/button.dart", ["/tmp/loose", "/"], mixedMappings, false, path.posix),
				{
					candidateFiles: [
						"/tmp/loose/button_spec.dart",
						"/tmp/loose/button_test.dart",
					],
					isTest: false,
					searchFileName: undefined,
				},
			);

			assert.deepStrictEqual(
				resolveTestOrImplementationFiles("/tmp/loose/button_spec.dart", ["/tmp/loose", "/"], mixedMappings, false, path.posix),
				{
					candidateFiles: [
						"/tmp/loose/button.dart",
					],
					isTest: true,
					searchFileName: undefined,
				},
			);

			const lossyAndConcreteMappings: TestFileMappings = {
				"**/lib/${dir}/ui_${name}.dart": ["**/${name}_test.dart"],
				"${name}.dart": ["${name}_test.dart"],
			};

			assert.deepStrictEqual(
				resolveTestOrImplementationFiles("/tmp/loose/button_test.dart", ["/tmp/loose", "/"], lossyAndConcreteMappings, true, path.posix),
				{
					candidateFiles: [
						"/tmp/loose/button.dart",
					],
					isTest: true,
					searchFileName: undefined,
				},
			);

			assert.deepStrictEqual(
				resolveTestOrImplementationFiles("/tmp/lib/button.dart", ["/tmp/lib", "/"], defaultMappings, false, path.posix),
				{
					candidateFiles: [
						"/tmp/test/button_test.dart",
						"/tmp/lib/button_test.dart",
					],
					isTest: false,
					searchFileName: undefined,
				},
			);
		});
	});
});
