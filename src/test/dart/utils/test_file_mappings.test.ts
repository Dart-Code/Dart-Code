import { strict as assert } from "assert";
import * as path from "path";
import {
	defaultTestFileMappings,
	getCandidateImplementationFiles,
	getCandidateTestFiles,
	getDefaultCandidateImplementationFiles,
	getDefaultCandidateTestFiles,
	matchConfiguredTestFile,
	TestFileMappings,
} from "../../../shared/utils/test_file_mappings";
import { readJson } from "../../../shared/vscode/extension_utils";
import { repoRoot } from "../../helpers";

interface ExtensionManifestWithConfig {
	contributes?: {
		configuration?: Array<{
			properties?: Record<string, { default?: unknown }>;
		}>;
	};
}

describe("test_file_mappings", () => {
	const projectRoot = path.join(path.sep, "workspace", "my_app");
	const p = (...segments: string[]) => path.join(projectRoot, ...segments);

	describe("defaultTestFileMappings", () => {
		it("matches package.json default", () => {
			const dartManifest = readJson(path.join(repoRoot, "extensions", "dart", "package.json")) as ExtensionManifestWithConfig;
			const settingDefault = dartManifest.contributes?.configuration
				?.map((section) => section.properties?.["dart.testFileMappings"]?.default)
				.find((value) => value !== undefined);
			assert.deepStrictEqual(settingDefault, defaultTestFileMappings);
		});

		it("resolves implementation -> test candidates matching legacy defaults", () => {
			assert.deepStrictEqual(
				getCandidateTestFiles(p("lib", "foo.dart"), projectRoot, defaultTestFileMappings),
				[p("test", "foo_test.dart"), p("lib", "foo_test.dart")],
			);
			assert.deepStrictEqual(
				getCandidateTestFiles(p("lib", "goto", "foo.dart"), projectRoot, defaultTestFileMappings),
				[p("test", "goto", "foo_test.dart"), p("lib", "goto", "foo_test.dart")],
			);
			assert.deepStrictEqual(
				getCandidateTestFiles(p("lib", "src", "foo.dart"), projectRoot, defaultTestFileMappings),
				[p("test", "src", "foo_test.dart"), p("test", "foo_test.dart"), p("lib", "src", "foo_test.dart")],
			);
			assert.deepStrictEqual(
				getCandidateTestFiles(p("lib", "src", "goto", "foo.dart"), projectRoot, defaultTestFileMappings),
				[p("test", "src", "goto", "foo_test.dart"), p("test", "goto", "foo_test.dart"), p("lib", "src", "goto", "foo_test.dart")],
			);
			assert.deepStrictEqual(
				getCandidateTestFiles(p("foo.dart"), projectRoot, defaultTestFileMappings),
				[p("foo_test.dart")],
			);
		});

		it("resolves test -> implementation candidates matching legacy defaults", () => {
			assert.deepStrictEqual(
				getCandidateImplementationFiles(p("test", "foo_test.dart"), projectRoot, defaultTestFileMappings),
				[p("lib", "foo.dart"), p("lib", "src", "foo.dart"), p("test", "foo.dart")],
			);
			assert.deepStrictEqual(
				getCandidateImplementationFiles(p("test", "goto", "foo_test.dart"), projectRoot, defaultTestFileMappings),
				[p("lib", "goto", "foo.dart"), p("lib", "src", "goto", "foo.dart"), p("test", "goto", "foo.dart")],
			);
			assert.deepStrictEqual(
				getCandidateImplementationFiles(p("test", "src", "goto", "foo_test.dart"), projectRoot, defaultTestFileMappings),
				[p("lib", "src", "goto", "foo.dart"), p("lib", "src", "src", "goto", "foo.dart"), p("test", "src", "goto", "foo.dart")],
			);
			assert.deepStrictEqual(
				getCandidateImplementationFiles(p("lib", "goto", "foo_test.dart"), projectRoot, defaultTestFileMappings),
				[p("lib", "goto", "foo.dart")],
			);
		});
	});

	describe("getDefaultCandidateTestFiles / getDefaultCandidateImplementationFiles", () => {
		it("resolves nested sibling lib/test directories without a nested pubspec", () => {
			assert.deepStrictEqual(
				getDefaultCandidateTestFiles(p("tools", "lib", "widget.dart"), projectRoot),
				[p("tools", "test", "widget_test.dart"), p("tools", "lib", "widget_test.dart")],
			);
			assert.deepStrictEqual(
				getDefaultCandidateImplementationFiles(p("tools", "test", "widget_test.dart"), projectRoot),
				[
					p("tools", "lib", "widget.dart"),
					p("tools", "lib", "src", "widget.dart"),
					p("tools", "test", "widget.dart"),
				],
			);
			assert.deepStrictEqual(
				getDefaultCandidateTestFiles(p("tools", "lib", "src", "widget.dart"), projectRoot),
				[
					p("tools", "test", "src", "widget_test.dart"),
					p("tools", "test", "widget_test.dart"),
					p("tools", "lib", "src", "widget_test.dart"),
				],
			);

			const winRoot = "C:\\Workspace\\MyApp";
			assert.deepStrictEqual(
				getDefaultCandidateTestFiles("C:\\Workspace\\MyApp\\tools\\lib\\widget.dart", winRoot, path.win32),
				[
					"C:\\Workspace\\MyApp\\tools\\test\\widget_test.dart",
					"C:\\Workspace\\MyApp\\tools\\lib\\widget_test.dart",
				],
			);
			assert.deepStrictEqual(
				getDefaultCandidateImplementationFiles("C:\\Workspace\\MyApp\\tools\\test\\widget_test.dart", winRoot, path.win32),
				[
					"C:\\Workspace\\MyApp\\tools\\lib\\widget.dart",
					"C:\\Workspace\\MyApp\\tools\\lib\\src\\widget.dart",
					"C:\\Workspace\\MyApp\\tools\\test\\widget.dart",
				],
			);
		});

		it("does not rewrite ancestor lib/test folders outside projectRoot", () => {
			const rootUnderVarLib = path.join(path.sep, "var", "lib", "my_app");
			assert.deepStrictEqual(
				getDefaultCandidateTestFiles(path.join(rootUnderVarLib, "bin", "main.dart"), rootUnderVarLib),
				[path.join(rootUnderVarLib, "bin", "main_test.dart")],
			);

			// Without a projectRoot, loose files fall back to segment swapping across the full path.
			assert.deepStrictEqual(
				getDefaultCandidateTestFiles(path.join(path.sep, "tmp", "lib", "foo.dart"), undefined),
				[path.join(path.sep, "tmp", "test", "foo_test.dart"), path.join(path.sep, "tmp", "lib", "foo_test.dart")],
			);
		});

		it("preserves _test in test-suffixed implementation filenames", () => {
			assert.deepStrictEqual(
				getDefaultCandidateTestFiles(p("lib", "src", "normality_test.dart"), projectRoot),
				[
					p("test", "src", "normality_test_test.dart"),
					p("test", "normality_test_test.dart"),
					p("lib", "src", "normality_test_test.dart"),
				],
			);
			assert.deepStrictEqual(
				getDefaultCandidateImplementationFiles(p("test", "src", "normality_test_test.dart"), projectRoot),
				[
					p("lib", "src", "normality_test.dart"),
					p("lib", "src", "src", "normality_test.dart"),
					p("test", "src", "normality_test.dart"),
				],
			);
		});
	});

	describe("custom mappings", () => {
		it("supports custom nested test folder with empty and multi-level ${dir}", () => {
			const mappings: TestFileMappings = {
				"lib/${dir}/${name}.dart": ["test/unit_tests/${dir}/${name}_test.dart"],
			};

			assert.deepStrictEqual(
				getCandidateTestFiles(p("lib", "foo.dart"), projectRoot, mappings),
				[p("test", "unit_tests", "foo_test.dart")],
			);
			assert.deepStrictEqual(
				getCandidateTestFiles(p("lib", "features", "auth", "login.dart"), projectRoot, mappings),
				[p("test", "unit_tests", "features", "auth", "login_test.dart")],
			);
			assert.deepStrictEqual(
				getCandidateImplementationFiles(p("test", "unit_tests", "foo_test.dart"), projectRoot, mappings),
				[p("lib", "foo.dart")],
			);
			assert.deepStrictEqual(
				getCandidateImplementationFiles(p("test", "unit_tests", "features", "auth", "login_test.dart"), projectRoot, mappings),
				[p("lib", "features", "auth", "login.dart")],
			);
		});

		it("supports multiple test patterns per implementation in configured order", () => {
			const mappings: TestFileMappings = {
				"lib/${dir}/${name}.dart": [
					"test/unit_tests/${dir}/${name}_test.dart",
					"test/golden_tests/${dir}/${name}_golden_test.dart",
				],
			};

			assert.deepStrictEqual(
				getCandidateTestFiles(p("lib", "widgets", "button.dart"), projectRoot, mappings),
				[
					p("test", "unit_tests", "widgets", "button_test.dart"),
					p("test", "golden_tests", "widgets", "button_golden_test.dart"),
				],
			);
			assert.deepStrictEqual(
				getCandidateImplementationFiles(p("test", "unit_tests", "widgets", "button_test.dart"), projectRoot, mappings),
				[p("lib", "widgets", "button.dart")],
			);
			assert.deepStrictEqual(
				getCandidateImplementationFiles(p("test", "golden_tests", "widgets", "button_golden_test.dart"), projectRoot, mappings),
				[p("lib", "widgets", "button.dart")],
			);
		});

		it("supports overlapping suffixes in the same directory", () => {
			const mappings: TestFileMappings = {
				"lib/${dir}/${name}.dart": [
					"test/${dir}/${name}_golden_test.dart",
					"test/${dir}/${name}_test.dart",
				],
			};

			assert.deepStrictEqual(
				getCandidateImplementationFiles(p("test", "widgets", "button_golden_test.dart"), projectRoot, mappings),
				[p("lib", "widgets", "button.dart"), p("lib", "widgets", "button_golden.dart")],
			);
			assert.deepStrictEqual(
				getCandidateImplementationFiles(p("test", "widgets", "button_test.dart"), projectRoot, mappings),
				[p("lib", "widgets", "button.dart")],
			);
		});

		it("supports single string shorthand values", () => {
			const mappings: TestFileMappings = {
				"lib/${dir}/${name}.dart": "test/unit_tests/${dir}/${name}_test.dart",
			};

			assert.deepStrictEqual(
				getCandidateTestFiles(p("lib", "foo.dart"), projectRoot, mappings),
				[p("test", "unit_tests", "foo_test.dart")],
			);
			assert.deepStrictEqual(
				getCandidateImplementationFiles(p("test", "unit_tests", "foo_test.dart"), projectRoot, mappings),
				[p("lib", "foo.dart")],
			);
		});

		it("supports custom filename prefixes and suffixes without _test.dart", () => {
			const mappings: TestFileMappings = {
				"lib/${dir}/${name}.dart": [
					"tests/${dir}/${name}_spec.dart",
					"test/${dir}/test_${name}.dart",
				],
			};

			assert.deepStrictEqual(
				getCandidateTestFiles(p("lib", "sub", "my_widget.dart"), projectRoot, mappings),
				[
					p("tests", "sub", "my_widget_spec.dart"),
					p("test", "sub", "test_my_widget.dart"),
				],
			);
			assert.deepStrictEqual(
				getCandidateImplementationFiles(p("tests", "sub", "my_widget_spec.dart"), projectRoot, mappings),
				[p("lib", "sub", "my_widget.dart")],
			);
			assert.deepStrictEqual(
				getCandidateImplementationFiles(p("test", "sub", "test_my_widget.dart"), projectRoot, mappings),
				[p("lib", "sub", "my_widget.dart")],
			);
		});

		it("supports static exact mappings with no placeholders", () => {
			const mappings: TestFileMappings = {
				"lib/main.dart": "test/widget_test.dart",
			};

			assert.deepStrictEqual(
				getCandidateTestFiles(p("lib", "main.dart"), projectRoot, mappings),
				[p("test", "widget_test.dart")],
			);
			assert.deepStrictEqual(
				getCandidateImplementationFiles(p("test", "widget_test.dart"), projectRoot, mappings),
				[p("lib", "main.dart")],
			);
			assert.deepStrictEqual(
				getCandidateTestFiles(p("lib", "other.dart"), projectRoot, mappings),
				[],
			);
		});

		it("enforces consistency for repeated ${name} and ${dir} placeholders", () => {
			const mappings: TestFileMappings = {
				"lib/${dir}/sub/${dir}/${name}.dart": "test/${dir}/${name}/${name}_test.dart",
			};

			assert.deepStrictEqual(
				getCandidateTestFiles(p("lib", "a", "sub", "a", "foo.dart"), projectRoot, mappings),
				[p("test", "a", "foo", "foo_test.dart")],
			);
			assert.deepStrictEqual(
				getCandidateTestFiles(p("lib", "a", "sub", "b", "foo.dart"), projectRoot, mappings),
				[],
			);
			assert.deepStrictEqual(
				getCandidateImplementationFiles(p("test", "a", "foo", "foo_test.dart"), projectRoot, mappings),
				[p("lib", "a", "sub", "a", "foo.dart")],
			);
			assert.deepStrictEqual(
				getCandidateImplementationFiles(p("test", "a", "foo", "bar_test.dart"), projectRoot, mappings),
				[],
			);
		});

		it("escapes regex metacharacters and preserves literal $ in filenames", () => {
			const mappings: TestFileMappings = {
				"lib/v1.0/${dir}/${name}.dart": "test/v1.0/${dir}/${name}_test.dart",
			};

			assert.deepStrictEqual(
				getCandidateTestFiles(p("lib", "v1x0", "foo.dart"), projectRoot, mappings),
				[],
			);
			assert.deepStrictEqual(
				getCandidateTestFiles(p("lib", "v1.0", "foo$$bar$&baz$'qux.dart"), projectRoot, mappings),
				[p("test", "v1.0", "foo$$bar$&baz$'qux_test.dart")],
			);
			assert.deepStrictEqual(
				getCandidateImplementationFiles(p("test", "v1.0", "foo$$bar$&baz$'qux_test.dart"), projectRoot, mappings),
				[p("lib", "v1.0", "foo$$bar$&baz$'qux.dart")],
			);
		});

		it("normalizes backslashes and leading ./ or / in patterns", () => {
			const mappings: TestFileMappings = {
				"./lib\\${dir}\\${name}.dart": ["/test\\${dir}\\${name}_test.dart"],
			};

			assert.deepStrictEqual(
				getCandidateTestFiles(p("lib", "sub", "foo.dart"), projectRoot, mappings),
				[p("test", "sub", "foo_test.dart")],
			);
			assert.deepStrictEqual(
				getCandidateImplementationFiles(p("test", "sub", "foo_test.dart"), projectRoot, mappings),
				[p("lib", "sub", "foo.dart")],
			);
		});

		it("handles Windows paths and case-insensitive self-match filtering", () => {
			const winRoot = "C:\\Workspace\\MyApp";
			assert.deepStrictEqual(
				getCandidateTestFiles("C:\\Workspace\\MyApp\\lib\\src\\goto\\foo.dart", winRoot, defaultTestFileMappings, path.win32),
				[
					"C:\\Workspace\\MyApp\\test\\src\\goto\\foo_test.dart",
					"C:\\Workspace\\MyApp\\test\\goto\\foo_test.dart",
					"C:\\Workspace\\MyApp\\lib\\src\\goto\\foo_test.dart",
				],
			);
			assert.deepStrictEqual(
				getCandidateImplementationFiles("C:\\Workspace\\MyApp\\test\\goto\\foo_test.dart", winRoot, defaultTestFileMappings, path.win32),
				[
					"C:\\Workspace\\MyApp\\lib\\goto\\foo.dart",
					"C:\\Workspace\\MyApp\\lib\\src\\goto\\foo.dart",
					"C:\\Workspace\\MyApp\\test\\goto\\foo.dart",
				],
			);

			const selfMappings: TestFileMappings = {
				"lib/${dir}/${name}.dart": "LIB/${dir}/${name}.dart",
			};
			assert.deepStrictEqual(
				getCandidateTestFiles("c:\\workspace\\myapp\\lib\\foo.dart", winRoot, selfMappings, path.win32),
				[],
			);
		});

		it("handles edge cases, malformed values, and deduplication", () => {
			assert.deepStrictEqual(getCandidateTestFiles(p("lib", "foo.dart"), projectRoot, {}), []);
			assert.deepStrictEqual(getCandidateImplementationFiles(p("test", "foo_test.dart"), projectRoot, {}), []);

			// Outside projectRoot (POSIX and Windows cross-drive).
			assert.deepStrictEqual(
				getCandidateTestFiles(path.join(path.sep, "other", "lib", "foo.dart"), projectRoot, defaultTestFileMappings),
				[],
			);
			assert.deepStrictEqual(
				getCandidateTestFiles("D:\\other\\lib\\foo.dart", "C:\\workspace\\my_app", defaultTestFileMappings, path.win32),
				[],
			);

			// File named `..foo.dart` inside projectRoot is valid (not treated as `..`).
			assert.deepStrictEqual(
				getCandidateTestFiles(p("..foo.dart"), projectRoot, defaultTestFileMappings),
				[p("..foo_test.dart")],
			);

			// Malformed mapping values and target requiring missing ${name}.
			const edgeMappings = {
				"lib/${dir}/index.dart": "test/${dir}/${name}_test.dart",
				"lib/${dir}/${name}.dart": [
					"",
					null,
					123,
					"test/${dir}/${name}_test.dart",
					"test\\${dir}\\${name}_test.dart",
				],
			} as unknown as TestFileMappings;
			assert.deepStrictEqual(
				getCandidateTestFiles(p("lib", "sub", "index.dart"), projectRoot, edgeMappings),
				[p("test", "sub", "index_test.dart")],
			);
			assert.deepStrictEqual(
				getCandidateTestFiles(p("lib", "sub", "index.dart"), projectRoot, { "lib/${dir}/index.dart": "test/${dir}/${name}_test.dart" }),
				[],
			);
		});

		it("treats flattened / lossy mappings as forward-only in reverse", () => {
			const flattenedTestMappings: TestFileMappings = {
				"lib/${dir}/${name}.dart": ["test/${name}_test.dart"],
			};

			assert.deepStrictEqual(
				getCandidateTestFiles(p("lib", "widgets", "button.dart"), projectRoot, flattenedTestMappings),
				[p("test", "button_test.dart")],
			);
			assert.deepStrictEqual(
				getCandidateTestFiles(p("lib", "button.dart"), projectRoot, flattenedTestMappings),
				[p("test", "button_test.dart")],
			);
			assert.deepStrictEqual(
				getCandidateImplementationFiles(p("test", "button_test.dart"), projectRoot, flattenedTestMappings),
				[],
			);
			assert.deepStrictEqual(
				matchConfiguredTestFile(p("test", "button_test.dart"), projectRoot, flattenedTestMappings),
				{ dir: undefined, name: "button" },
			);

			const flattenedSpecMappings: TestFileMappings = {
				"lib/${dir}/${name}.dart": ["tests/${name}_spec.dart"],
			};
			assert.deepStrictEqual(
				getCandidateImplementationFiles(p("tests", "button_spec.dart"), projectRoot, flattenedSpecMappings),
				[],
			);
			assert.deepStrictEqual(
				matchConfiguredTestFile(p("tests", "button_spec.dart"), projectRoot, flattenedSpecMappings),
				{ dir: undefined, name: "button" },
			);

			// Non-lossy empty ${dir} still resolves back to the top-level implementation.
			const preservingMappings: TestFileMappings = {
				"lib/${dir}/${name}.dart": ["test/${dir}/${name}_test.dart"],
			};
			assert.deepStrictEqual(
				getCandidateImplementationFiles(p("test", "button_test.dart"), projectRoot, preservingMappings),
				[p("lib", "button.dart")],
			);
			assert.deepStrictEqual(
				matchConfiguredTestFile(p("test", "button_test.dart"), projectRoot, preservingMappings),
				{ dir: "", name: "button" },
			);
		});

		it("supports repeated ${dir} containing separator directories via backtracking", () => {
			const mappings: TestFileMappings = {
				"lib/${dir}/${name}.dart": ["test/${dir}/fixtures/${dir}/${name}_test.dart"],
			};

			// Non-empty ${dir} containing the separator directory ("fixtures").
			const nestedImpl = p("lib", "ui", "fixtures", "widgets", "button.dart");
			const nestedTest = p("test", "ui", "fixtures", "widgets", "fixtures", "ui", "fixtures", "widgets", "button_test.dart");
			assert.deepStrictEqual(getCandidateTestFiles(nestedImpl, projectRoot, mappings), [nestedTest]);
			assert.deepStrictEqual(getCandidateImplementationFiles(nestedTest, projectRoot, mappings), [nestedImpl]);

			// Empty ${dir}.
			const rootImpl = p("lib", "button.dart");
			const rootTest = p("test", "fixtures", "button_test.dart");
			assert.deepStrictEqual(getCandidateTestFiles(rootImpl, projectRoot, mappings), [rootTest]);
			assert.deepStrictEqual(getCandidateImplementationFiles(rootTest, projectRoot, mappings), [rootImpl]);

			// ${dir} equal to the separator directory itself.
			const separatorImpl = p("lib", "fixtures", "button.dart");
			const separatorTest = p("test", "fixtures", "fixtures", "fixtures", "button_test.dart");
			assert.deepStrictEqual(getCandidateTestFiles(separatorImpl, projectRoot, mappings), [separatorTest]);
			assert.deepStrictEqual(getCandidateImplementationFiles(separatorTest, projectRoot, mappings), [separatorImpl]);

			// Unequal repeated ${dir} does not match.
			assert.deepStrictEqual(
				getCandidateImplementationFiles(p("test", "ui", "fixtures", "widgets", "button_test.dart"), projectRoot, mappings),
				[],
			);
			assert.deepStrictEqual(
				getCandidateImplementationFiles(p("test", "fixtures", "fixtures", "button_test.dart"), projectRoot, mappings),
				[],
			);
		});
	});
});
