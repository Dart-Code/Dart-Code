import { strict as assert } from "assert";
import * as path from "path";
import { defaultTestFileMappings, getCandidateImplementationFiles, getCandidateTestFiles, TestFileMappings } from "../../../shared/utils/test_file_mappings";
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
	});
});
