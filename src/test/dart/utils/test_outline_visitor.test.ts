import { strict as assert } from "assert";
import { fsPath } from "../../../shared/utils/fs";
import { TestOutlineVisitor } from "../../../shared/utils/outline";
import { getTestSelectionForOutline, makeRegexForTests, parseTestNameFromOutline } from "../../../shared/utils/test";
import { activate, getExpectedOutline, getPackages, helloWorldRenameTestFile, helloWorldTestDiscoveryFile, helloWorldTestDynamicFile, helloWorldTestMainFile, logger, openFile, setTestContent } from "../../helpers";

describe("test_outline_visitor", () => {

	before("get packages", () => getPackages());
	beforeEach("activate", () => activate(helloWorldTestMainFile));

	it("reads the correct groups and tests", async () => {
		const outline = await getExpectedOutline();

		const visitor = new TestOutlineVisitor(logger, fsPath(helloWorldTestMainFile));
		visitor.visit(outline);

		assert.equal(visitor.tests.length, 12);
		assert.equal(visitor.tests[0].isGroup, true);
		assert.equal(visitor.tests[0].fullName, "String");
		assert.equal(visitor.tests[1].isGroup, false);
		assert.equal(visitor.tests[1].fullName, "String .split() splits the string on the delimiter");
		assert.equal(visitor.tests[2].isGroup, false);
		assert.equal(visitor.tests[2].fullName, "String .split() splits the string on the delimiter 2");
		assert.equal(visitor.tests[3].isGroup, false);
		assert.equal(visitor.tests[3].fullName, "String .trim() removes surrounding whitespace");

		assert.equal(visitor.tests[4].isGroup, true);
		assert.equal(visitor.tests[4].fullName, "int");
		assert.equal(visitor.tests[5].isGroup, false);
		assert.equal(visitor.tests[5].fullName, "int .remainder() returns the remainder of division");
		assert.equal(visitor.tests[6].isGroup, false);
		assert.equal(visitor.tests[6].fullName, "int .toRadixString() returns a hex string");

		assert.equal(visitor.tests[7].isGroup, true);
		assert.equal(visitor.tests[7].fullName, "greater than");
		assert.equal(visitor.tests[8].isGroup, false);
		assert.equal(visitor.tests[8].fullName, "greater than without quotes List<String>");
		assert.equal(visitor.tests[9].isGroup, false);
		assert.equal(visitor.tests[9].fullName, `greater than with quotes ">= foo"`);
		assert.equal(visitor.tests[10].isGroup, false);
		assert.equal(visitor.tests[10].fullName, "`with backticks`");
		assert.equal(visitor.tests[11].isGroup, false);
		assert.equal(visitor.tests[11].fullName, "ensure coverage data");
	});

	it("marks tests inside nested local functions as not from main()", async () => {
		// dynamic_test.dart declares customTest() inside main(), and customTest's
		// body contains a test() call. That inner test is not a main() test, but
		// tests appearing after the local function in main() still are.
		await openFile(helloWorldTestDynamicFile);
		const outline = await getExpectedOutline();

		const visitor = new TestOutlineVisitor(logger, fsPath(helloWorldTestDynamicFile));
		visitor.visit(outline);

		const notFromMain = visitor.tests.filter((test) => test.isOutlineNodeNotFromMainFunction);
		assert.ok(notFromMain.length > 0, "expected tests inside nested local functions to be flagged");
		assert.ok(
			notFromMain.every((test) => test.fullName.includes("extra text")),
			`expected only the customTest body test to be flagged, got ${JSON.stringify(notFromMain.map((t) => t.fullName))}`,
		);

		const fromMain = visitor.tests.filter((test) => !test.isOutlineNodeNotFromMainFunction);
		assert.ok(fromMain.length > 0, "expected tests directly inside main() to remain unflagged");
	});

	it("classifies tests in top-level and nested helpers against discovery_test.dart", async () => {
		// discovery_test.dart contains a top-level helperWithTests() outside
		// main(), a nestedHelper() local function inside main() followed by a
		// regular test, and regular groups/tests inside main().
		await openFile(helloWorldTestDiscoveryFile);
		const outline = await getExpectedOutline();

		const visitor = new TestOutlineVisitor(logger, fsPath(helloWorldTestDiscoveryFile));
		visitor.visit(outline);

		assert.deepStrictEqual(
			visitor.tests.map((test) => ({
				fullName: test.fullName,
				isDynamic: test.isDynamic,
				isGroup: test.isGroup,
				isOutlineNodeNotFromMainFunction: test.isOutlineNodeNotFromMainFunction,
			})),
			[
				{ fullName: "group 1", isDynamic: false, isGroup: true, isOutlineNodeNotFromMainFunction: false },
				{ fullName: "group 1 test 1", isDynamic: false, isGroup: false, isOutlineNodeNotFromMainFunction: false },
				{ fullName: "group 1 test interpolated ${1 + 1}", isDynamic: true, isGroup: false, isOutlineNodeNotFromMainFunction: false },
				{ fullName: "group interpolated ${1 + 1}", isDynamic: true, isGroup: true, isOutlineNodeNotFromMainFunction: false },
				{ fullName: "group interpolated ${1 + 1} test 1", isDynamic: true, isGroup: false, isOutlineNodeNotFromMainFunction: false },
				{ fullName: "test 1", isDynamic: false, isGroup: false, isOutlineNodeNotFromMainFunction: false },
				{ fullName: "nested helper test", isDynamic: false, isGroup: false, isOutlineNodeNotFromMainFunction: true },
				{ fullName: "after nested helper", isDynamic: false, isGroup: false, isOutlineNodeNotFromMainFunction: false },
				{ fullName: "helper group", isDynamic: false, isGroup: true, isOutlineNodeNotFromMainFunction: true },
				{ fullName: "helper group helper test", isDynamic: false, isGroup: false, isOutlineNodeNotFromMainFunction: true },
				{ fullName: "another helper test", isDynamic: false, isGroup: false, isOutlineNodeNotFromMainFunction: true },
			],
		);
	});

	it("distinguishes literal dollar signs from interpolated test names in outlines", () => {
		// Unquoted descriptions come from analyzer stringValue (fixed strings,
		// including escaped \$ and raw r'...' strings).
		assert.deepStrictEqual(parseTestNameFromOutline(`group("price $5")`), { isDynamic: false, name: "price $5" });
		assert.deepStrictEqual(parseTestNameFromOutline(`group("price $foo")`), { isDynamic: false, name: "price $foo" });
		assert.deepStrictEqual(parseTestNameFromOutline(`group("price \${1 + 1}")`), { isDynamic: false, name: "price ${1 + 1}" });

		// Quote-wrapped descriptions come from analyzer toSource() fallback for interpolations.
		assert.deepStrictEqual(parseTestNameFromOutline(`group("'group $testType'")`), { isDynamic: true, name: "group $testType" });
		assert.deepStrictEqual(parseTestNameFromOutline(`group(""group \${1 + 1}"")`), { isDynamic: true, name: "group ${1 + 1}" });
		assert.deepStrictEqual(parseTestNameFromOutline(`group("'multiline \${\n value\n}'")`), { isDynamic: true, name: "multiline ${\n value\n}" });
		assert.deepStrictEqual(parseTestNameFromOutline(`group("r'group ' '$testType'")`), { isDynamic: true, name: "r'group ' '$testType'" });
		assert.deepStrictEqual(parseTestNameFromOutline(`group("('group $testType')")`), { isDynamic: true, name: "('group $testType')" });

		// Quote-wrapped constant string containing non-interpolation "$5" (e.g. r'"price $5"').
		assert.deepStrictEqual(parseTestNameFromOutline(`group(""price $5"")`), { isDynamic: false, name: "price $5" });
		// A constant string whose value itself is quote-wrapped with "$ident" (e.g. r'"price $foo"')
		// is indistinguishable from toSource() for an interpolated string; we intentionally treat it as dynamic.
		assert.deepStrictEqual(parseTestNameFromOutline(`group(""price $foo"")`), { isDynamic: true, name: "price $foo" });

		// Triple-quoted interpolated descriptions (including multiline leading whitespace+newline).
		assert.deepStrictEqual(parseTestNameFromOutline(`test("'''hello $x'''")`), { isDynamic: true, name: "hello $x" });
		assert.deepStrictEqual(parseTestNameFromOutline(`group(""""grp $x"""")`), { isDynamic: true, name: "grp $x" });
		assert.deepStrictEqual(parseTestNameFromOutline(`test("'''\${1 + 1}'''")`), { isDynamic: true, name: "${1 + 1}" });
		assert.deepStrictEqual(parseTestNameFromOutline(`test("'''\nhello $x'''")`), { isDynamic: true, name: "hello $x" });
		assert.deepStrictEqual(parseTestNameFromOutline(`group("""" \t\r\n  grp \${1 + 1}\n"""")`), { isDynamic: true, name: "  grp ${1 + 1}\n" });
		assert.deepStrictEqual(parseTestNameFromOutline(`test("'''\r\n  multiline $x\r\n  line 2\rline 3\r\n'''")`), { isDynamic: true, name: "  multiline $x\n  line 2\nline 3\n" });
		assert.deepStrictEqual(parseTestNameFromOutline(`test("'''\n\nhello $x'''")`), { isDynamic: true, name: "\nhello $x" });
		assert.deepStrictEqual(parseTestNameFromOutline(`test("'''"$x"'''")`), { isDynamic: true, name: "\"$x\"" });
		assert.deepStrictEqual(parseTestNameFromOutline(`group(""""'$x'"""")`), { isDynamic: true, name: "'$x'" });
		assert.deepStrictEqual(parseTestNameFromOutline(`group("'''price $5'''")`), { isDynamic: false, name: "price $5" });

		// Edge cases: partial quotes, single/triple-quote names, unclosed "${", empty/malformed inputs.
		assert.deepStrictEqual(parseTestNameFromOutline(`test("with quotes ">= foo"")`), { isDynamic: false, name: `with quotes ">= foo"` });
		assert.deepStrictEqual(parseTestNameFromOutline(`test("'")`), { isDynamic: false, name: "'" });
		assert.deepStrictEqual(parseTestNameFromOutline(`test("'''")`), { isDynamic: false, name: "'''" });
		assert.deepStrictEqual(parseTestNameFromOutline(`test("''''")`), { isDynamic: false, name: "''''" });
		assert.deepStrictEqual(parseTestNameFromOutline(`test("'''''")`), { isDynamic: false, name: "'''''" });
		assert.deepStrictEqual(parseTestNameFromOutline(`test("''''''")`), { isDynamic: false, name: "" });
		assert.deepStrictEqual(parseTestNameFromOutline(`test("'''foo'")`), { isDynamic: false, name: "'''foo'" });
		assert.deepStrictEqual(parseTestNameFromOutline(`test("'''hello ''' '$x'")`), { isDynamic: true, name: "'''hello ''' '$x'" });
		assert.deepStrictEqual(parseTestNameFromOutline(`test("'mismatched"")`), { isDynamic: false, name: `'mismatched"` });
		assert.deepStrictEqual(parseTestNameFromOutline(`group("'price \${unclosed'")`), { isDynamic: false, name: "price ${unclosed" });
		assert.equal(parseTestNameFromOutline(""), undefined);
		assert.equal(parseTestNameFromOutline("invalid"), undefined);
	});

	it("builds matching regexes from parsed triple-quoted interpolated test and group outlines", () => {
		const singleLineTest = parseTestNameFromOutline(`test("'''hello $x'''")`);
		assert.ok(singleLineTest);
		const singleLineRegex = new RegExp(makeRegexForTests([{ isDynamic: singleLineTest.isDynamic, isGroup: false, name: singleLineTest.name, position: undefined, segments: [singleLineTest] }]));
		assert.equal(singleLineRegex.test("hello 1"), true);
		assert.equal(singleLineRegex.test("hello 1 (variant: linux)"), true);
		assert.equal(singleLineRegex.test("''hello 1''"), false);

		const multilineTest = parseTestNameFromOutline(`test("'''\r\n  multiline $x\r\n'''")`);
		assert.ok(multilineTest);
		const multilineRegex = new RegExp(makeRegexForTests([{ isDynamic: multilineTest.isDynamic, isGroup: false, name: multilineTest.name, position: undefined, segments: [multilineTest] }]));
		assert.equal(multilineRegex.test("  multiline 1\n"), true);

		const tripleDoubleGroup = parseTestNameFromOutline(`group(""""grp $x"""")`);
		assert.ok(tripleDoubleGroup);
		const groupRegex = new RegExp(makeRegexForTests([{ isDynamic: tripleDoubleGroup.isDynamic, isGroup: true, name: tripleDoubleGroup.name, position: undefined, segments: [tripleDoubleGroup] }]));
		assert.equal(groupRegex.test("grp 1"), true);
		assert.equal(groupRegex.test("grp 1 inner"), true);
	});

	it("preserves literal dollar signs in makeRegexForTests when isDynamic is false", () => {
		assert.equal(
			makeRegexForTests([{ name: "raw price $foo calculates total", isDynamic: false, isGroup: false, position: undefined }]),
			"^raw price \\$foo calculates total( \\(variant: .*\\))?$",
		);
		assert.equal(
			makeRegexForTests([{ name: "group $foo test", isDynamic: true, isGroup: false, position: undefined }]),
			"^group .* test( \\(variant: .*\\))?$",
		);
		assert.equal(
			makeRegexForTests([{ name: "multiline ${\n value\n} test", isDynamic: true, isGroup: false, position: undefined }]),
			"^multiline .* test( \\(variant: .*\\))?$",
		);
		assert.equal(
			makeRegexForTests([{
				isDynamic: true,
				isGroup: false,
				name: "price $foo tax $n",
				position: undefined,
				segments: [
					{ isDynamic: false, name: "price $foo" },
					{ isDynamic: true, name: "tax $n" },
				],
			}]),
			"^price \\$foo tax .*( \\(variant: .*\\))?$",
		);
		assert.equal(
			makeRegexForTests([{ name: "price $5", isGroup: false, position: undefined }]),
			"^price \\$5( \\(variant: .*\\))?$",
		);
	});

	it("replaces multiple and multiline interpolations without swallowing literal text between them", () => {
		assert.equal(
			makeRegexForTests([{ name: "phase ${\n n\n} end ${other}", isDynamic: true, isGroup: true, position: undefined }]),
			"^phase .* end .*",
		);
		assert.equal(
			makeRegexForTests([{ name: "phase ${n} end ${other}", isDynamic: true, isGroup: false, position: undefined }]),
			"^phase .* end .*( \\(variant: .*\\))?$",
		);
		assert.equal(
			makeRegexForTests([{ name: "pair ${a}$b done", isDynamic: true, isGroup: false, position: undefined }]),
			"^pair .* done( \\(variant: .*\\))?$",
		);
		assert.equal(
			makeRegexForTests([{ name: "price $5 tax $n", isDynamic: true, isGroup: true, position: undefined }]),
			"^price \\$5 tax .*",
		);
		assert.equal(
			makeRegexForTests([{ name: "price ${\"unterminated", isDynamic: true, isGroup: true, position: undefined }]),
			"^price \\$\\{\"unterminated",
		);
	});

	it("skips unnamed group('') wrappers while preserving empty segments for child tests and subgroups", async () => {
		await openFile(helloWorldRenameTestFile);
		await setTestContent(`
import "package:test/test.dart";

void main() {
  group("", () {
    test("top unnamed", () {});
    group("nested", () {
      test("leaf", () {});
    });
  });
  group("named outer", () {
    group("", () {
      test("inner", () {});
    });
  });
}
		`.trim());
		const outline = await getExpectedOutline();

		const visitor = new TestOutlineVisitor(logger, fsPath(helloWorldRenameTestFile));
		visitor.visit(outline);

		assert.deepStrictEqual(
			visitor.tests.map((test) => ({ fullName: test.fullName, isGroup: test.isGroup })),
			[
				{ fullName: " top unnamed", isGroup: false },
				{ fullName: " nested", isGroup: true },
				{ fullName: " nested leaf", isGroup: false },
				{ fullName: "named outer", isGroup: true },
				{ fullName: "named outer  inner", isGroup: false },
			],
		);

		const topUnnamedRegex = new RegExp(makeRegexForTests([getTestSelectionForOutline(visitor.tests[0])]));
		assert.equal(topUnnamedRegex.test(" top unnamed"), true);
		assert.equal(topUnnamedRegex.test("top unnamed"), false);

		const innerRegex = new RegExp(makeRegexForTests([getTestSelectionForOutline(visitor.tests[4])]));
		assert.equal(innerRegex.test("named outer  inner"), true);
	});
});
