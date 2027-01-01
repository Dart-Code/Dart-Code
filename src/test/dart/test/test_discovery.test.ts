import { strict as assert } from "assert";
import * as fs from "fs";
import * as path from "path";
import * as vs from "vscode";
import { DartVsCodeLaunchArgs } from "../../../shared/debugging/interfaces";
import { TestStatus } from "../../../shared/enums";
import { NodeDidChangeEvent, TestSource } from "../../../shared/test/test_model";
import { fsPath } from "../../../shared/utils/fs";
import { waitFor } from "../../../shared/utils/promises";
import { TestOutlineVisitor } from "../../../shared/utils/outline";
import { suiteLoadTestName } from "../../../shared/utils/test";
import { captureStartDebuggingConfigs, captureTestDebugConfiguration, captureTestDebugConfigurationForItems, captureTestDebugConfigurations } from "../../debug_helpers";
import { activate, checkTreeNodeResults, clearTestTree, defer, delay, fakeCancellationToken, findProjectNode, findSuiteNode, getCodeLens, getExpectedOutline, getExpectedResults, getPackages, helloWorldExampleSubFolder, helloWorldExampleSubFolderProjectTestFile, helloWorldFolder, helloWorldRenameTestFile, helloWorldTestBrokenFile, helloWorldTestDiscoveryFile, helloWorldTestDiscoveryLargeFile, helloWorldTestFolder, helloWorldTestMainFile, helloWorldTestSelective1File, helloWorldTestSelective2File, logger, makeTestTextTree, openFile, positionOf, privateApi, sb, setConfigForTest, setTestContent, tryDelete, waitForResult } from "../../helpers";

describe("dart tests", () => {
	before("get packages", () => getPackages());
	beforeEach("activate", () => activate());
	beforeEach("clear test tree", () => clearTestTree());

	it("discovers test when opening a file", async () => {
		// Ensure no results before we start.
		const initialResults = makeTestTextTree({ uriFilter: helloWorldTestDiscoveryFile }).join("\n");
		assert.equal(initialResults, "");

		await openFile(helloWorldTestDiscoveryFile);

		// Try to wait for the tree to update and include the test.
		await waitFor(() => makeTestTextTree({ uriFilter: helloWorldTestDiscoveryFile }).join("\n").includes("test 1"));

		const expectedResults = getExpectedResults();
		const actualResults = makeTestTextTree({ uriFilter: helloWorldTestDiscoveryFile }).join("\n");

		assert.ok(expectedResults);
		assert.ok(actualResults);
		checkTreeNodeResults(actualResults, expectedResults);
	});

	it("discovers tests from outline for paths containing reserved URI characters", async () => {
		// https://github.com/Dart-Code/Dart-Code/issues/6682
		const tempTestFolder = path.join(fsPath(helloWorldTestFolder), "my#project&1+2@3");
		const tempTestFile = path.join(tempTestFolder, "sample_test.dart");
		const tempTestUri = vs.Uri.file(tempTestFile);
		defer("Cleanup test folder", () => tryDelete(tempTestFolder));

		fs.mkdirSync(tempTestFolder, { recursive: true });
		fs.writeFileSync(tempTestFile, `
import "package:test/test.dart";

void main() {
  group("math", () {
    test("adds two numbers", () {});
  });
}
		`);

		assert.equal(makeTestTextTree({ uriFilter: tempTestUri }).join("\n"), "");

		await openFile(tempTestUri);
		await waitForResult(() => makeTestTextTree({ uriFilter: tempTestUri }).join("\n").includes("adds two numbers"));

		checkTreeNodeResults(makeTestTextTree({ uriFilter: tempTestUri }).join("\n"), `
hello_world
    test/my#project&1+2@3/sample_test.dart [0/1 passed] Unknown
        math [0/1 passed] Unknown
            adds two numbers Unknown
		`);
	});

	it("matches runtime nodes only to dynamic Outline nodes of the same kind and full name", () => {
		const model = privateApi.testModel;
		const suitePath = path.join(path.dirname(fsPath(helloWorldTestDiscoveryFile)), "dynamic_node_matching_test.dart");
		const session = "dynamic_node_matching";
		const suite = model.suiteDiscovered(session, suitePath);

		const staticGroup = model.groupDiscovered(session, suitePath, TestSource.Outline, 1, "auth", undefined, suitePath, undefined);
		const dynamicGroup = model.groupDiscovered(session, suitePath, TestSource.Outline, 2, "group $name suffix", undefined, suitePath, undefined);
		const dynamicTestWithGroupName = model.testDiscovered(session, suitePath, TestSource.Outline, 1, "cross $name", undefined, suitePath, undefined, undefined);
		const dynamicTest = model.testDiscovered(session, suitePath, TestSource.Outline, 2, "test $name suffix", undefined, suitePath, undefined, undefined);
		// A different node kind with the same exact name must not block a
		// matching dynamic Outline node of the requested kind.
		const dynamicGroupWithExactTest = model.groupDiscovered(session, suitePath, TestSource.Outline, 3, "paired group $name", undefined, suitePath, undefined);
		const exactTestWithGroupName = model.testDiscovered(session, suitePath, TestSource.Outline, 3, "paired group alpha", undefined, suitePath, undefined, undefined);
		const dynamicTestWithExactGroup = model.testDiscovered(session, suitePath, TestSource.Outline, 4, "paired test $name", undefined, suitePath, undefined, undefined);
		const exactGroupWithTestName = model.groupDiscovered(session, suitePath, TestSource.Outline, 4, "paired test alpha", undefined, suitePath, undefined);
		// Even when the dynamic pattern appears first, an exact same-kind sibling
		// must keep the result node as a sibling rather than capture it.
		model.groupDiscovered(session, suitePath, TestSource.Outline, 20, "exact $name", undefined, suitePath, undefined);
		model.groupDiscovered(session, suitePath, TestSource.Outline, 21, "exact alpha", undefined, suitePath, undefined);
		const exactGroupAfterDynamic = model.groupDiscovered(session, suitePath, TestSource.Result, 22, "exact alpha", undefined, suitePath, undefined);

		// Matching also applies below a real GroupNode, reached via groupID.
		const nestedParent = model.groupDiscovered(session, suitePath, TestSource.Outline, 30, "nested parent", undefined, suitePath, undefined);
		const nestedDynamicTest = model.testDiscovered(session, suitePath, TestSource.Outline, 30, "nested $name", 30, suitePath, undefined, undefined);
		const nestedResult = model.testDiscovered(session, suitePath, TestSource.Result, 31, "nested alpha", 30, suitePath, undefined, undefined);

		// Fixed Outline groups containing literal "$" (escaped or raw strings) must
		// not be treated as wildcard patterns for unrelated runtime groups.
		model.groupDiscovered(session, suitePath, TestSource.Outline, 40, "price $5", undefined, suitePath, undefined, false, [{ isDynamic: false, name: "price $5" }]);
		model.groupDiscovered(session, suitePath, TestSource.Outline, 41, "price $foo", undefined, suitePath, undefined, false, [{ isDynamic: false, name: "price $foo" }]);
		const fixedDollarResult1 = model.groupDiscovered(session, suitePath, TestSource.Result, 42, "price 99", undefined, suitePath, undefined);
		const fixedDollarResult2 = model.groupDiscovered(session, suitePath, TestSource.Result, 43, "price bar", undefined, suitePath, undefined);

		// Multiline interpolations followed by another interpolation must preserve literal
		// text between them so unrelated runtime groups are not captured.
		const multilineMultiInterpGroup = model.groupDiscovered(session, suitePath, TestSource.Outline, 50, "phase ${\n n\n} end ${other}", undefined, suitePath, undefined, false, [{ isDynamic: true, name: "phase ${\n n\n} end ${other}" }]);
		const matchingMultilineMultiInterpResult = model.groupDiscovered(session, suitePath, TestSource.Result, 51, "phase 1 end alpha", undefined, suitePath, undefined);
		const unrelatedMultilineResult = model.groupDiscovered(session, suitePath, TestSource.Result, 52, "phase unrelated", undefined, suitePath, undefined);

		const prefixMatch = model.groupDiscovered(session, suitePath, TestSource.Result, 11, "auth_service", undefined, suitePath, undefined);
		const partialDynamicGroupMatch = model.groupDiscovered(session, suitePath, TestSource.Result, 12, "group alpha suffix extra", undefined, suitePath, undefined);
		const matchingDynamicGroup = model.groupDiscovered(session, suitePath, TestSource.Result, 13, "group alpha suffix", undefined, suitePath, undefined);
		const wrongKindForGroup = model.groupDiscovered(session, suitePath, TestSource.Result, 14, "cross alpha", undefined, suitePath, undefined);
		const matchingDynamicTest = model.testDiscovered(session, suitePath, TestSource.Result, 11, "test alpha suffix", undefined, suitePath, undefined, undefined);
		const wrongKindForTest = model.testDiscovered(session, suitePath, TestSource.Result, 12, "group alpha suffix", undefined, suitePath, undefined, undefined);
		model.groupDiscovered(session, suitePath, TestSource.Result, 15, "result $name", undefined, suitePath, undefined);
		const resultNodeShouldNotMatch = model.groupDiscovered(session, suitePath, TestSource.Result, 16, "result actual", undefined, suitePath, undefined);
		const matchingGroupDespiteExactTest = model.groupDiscovered(session, suitePath, TestSource.Result, 17, "paired group alpha", undefined, suitePath, undefined);
		const matchingTestDespiteExactGroup = model.testDiscovered(session, suitePath, TestSource.Result, 13, "paired test alpha", undefined, suitePath, undefined, undefined);

		// Purely interpolated Outline tests must not capture synthetic nodes such as (loading) or (setUpAll).
		model.testDiscovered(session, suitePath, TestSource.Outline, 60, "$name", undefined, suitePath, undefined, undefined);
		model.testDiscovered(session, suitePath, TestSource.Outline, 61, "nested parent $name", 30, suitePath, undefined, undefined);
		const loadFailureNode = model.testDiscovered(session, suitePath, TestSource.Result, 62, suiteLoadTestName, undefined, suitePath, undefined, undefined);
		const nestedSetUpAllNode = model.testDiscovered(session, suitePath, TestSource.Result, 63, "nested parent (setUpAll)", 30, suitePath, undefined, undefined);

		assert.equal(prefixMatch.parent === suite.node, true, "static group prefixes should not capture runtime groups");
		assert.equal(partialDynamicGroupMatch.parent === suite.node, true, "dynamic group patterns should match the full name");
		assert.equal(matchingDynamicGroup.parent === dynamicGroup, true);
		assert.equal(wrongKindForGroup.parent === suite.node, true, "a dynamic TestNode must not capture a runtime GroupNode");
		assert.equal(matchingDynamicTest.parent === dynamicTest, true);
		assert.equal(wrongKindForTest.parent === suite.node, true, "a dynamic GroupNode must not capture a runtime TestNode");
		assert.equal(resultNodeShouldNotMatch.parent === suite.node, true, "Result nodes must not be used as dynamic patterns");
		assert.equal(matchingGroupDespiteExactTest.parent === dynamicGroupWithExactTest, true, "an exact-name TestNode must not block a dynamic GroupNode");
		assert.equal(matchingTestDespiteExactGroup.parent === dynamicTestWithExactGroup, true, "an exact-name GroupNode must not block a dynamic TestNode");
		assert.equal(exactGroupAfterDynamic.parent === suite.node, true, "an exact same-kind sibling must take precedence over a preceding dynamic group");
		assert.equal(nestedParent.parent === suite.node, true);
		assert.equal(nestedResult.parent === nestedDynamicTest, true, "dynamic matching should also work within a GroupNode");
		assert.equal(exactTestWithGroupName.parent === suite.node, true);
		assert.equal(exactGroupWithTestName.parent === suite.node, true);
		assert.equal(staticGroup.parent === suite.node, true);
		assert.equal(dynamicTestWithGroupName.parent === suite.node, true);
		assert.equal(fixedDollarResult1.parent === suite.node, true, "fixed literal-dollar Outline group must not capture unrelated runtime groups");
		assert.equal(fixedDollarResult2.parent === suite.node, true, "fixed literal-dollar Outline group must not capture unrelated runtime groups");
		assert.equal(matchingMultilineMultiInterpResult.parent === multilineMultiInterpGroup, true);
		assert.equal(unrelatedMultilineResult.parent === suite.node, true, "multiline interpolation followed by another interpolation must not swallow literal text between them");
		assert.equal(loadFailureNode.parent === suite.node, true, "synthetic (loading) node must not be captured by dynamic test pattern");
		assert.equal(nestedSetUpAllNode.parent === nestedParent, true, "synthetic group (setUpAll) node must not be captured by dynamic test pattern");
	});

	it("merges same-name groups and tests across outline rediscovery and runtime results", () => {
		const model = privateApi.testModel;
		const suitePath = path.join(path.dirname(fsPath(helloWorldTestDiscoveryFile)), "dupe_merge_model_test.dart");
		const session = "dupe_merge_model";
		const suite = model.suiteDiscovered(session, suitePath);
		const range = (line: number) => ({ start: { line, character: 0 }, end: { line: line + 3, character: 0 } });

		const firstGroup = model.groupDiscovered(session, suitePath, TestSource.Outline, 1, "group", undefined, suitePath, range(10));
		const secondGroup = model.groupDiscovered(session, suitePath, TestSource.Outline, 2, "group", undefined, suitePath, range(20));
		assert.equal(secondGroup, firstGroup, "same-name groups should merge");

		const firstTest = model.testDiscovered(session, suitePath, TestSource.Outline, 1, "group test", 1, suitePath, range(11), undefined);
		const secondTest = model.testDiscovered(session, suitePath, TestSource.Outline, 2, "group test", 2, suitePath, range(21), undefined);
		assert.equal(secondTest, firstTest, "same-name tests should merge");
		assert.equal(firstTest.label, "test", "the group prefix should not appear in test labels");
		assert.equal(firstTest.parent, firstGroup);
		assert.equal(suite.node.children.filter((c) => c.name === "group").length, 1);
		assert.equal(firstGroup.children.filter((c) => c.name === "group test").length, 1);

		// Outline updates use a new discovery session and prune only nodes not re-discovered.
		const outlineSession = "dupe_merge_model_rediscovered";
		model.markAllAsPotentiallyDeleted(suite, TestSource.Outline);
		const shiftedGroup = model.groupDiscovered(outlineSession, suitePath, TestSource.Outline, 21, "group", undefined, suitePath, range(29));
		const shiftedTest = model.testDiscovered(outlineSession, suitePath, TestSource.Outline, 22, "group test", 21, suitePath, range(30), undefined);
		model.removeAllPotentiallyDeletedNodes(suite, TestSource.Outline);
		assert.equal(shiftedGroup, firstGroup);
		assert.equal(shiftedTest, firstTest);
		assert.deepEqual(firstGroup.range, range(29));
		assert.deepEqual(firstTest.range, range(30));
		assert.equal(firstTest.parent, firstGroup);
		assert.equal(suite.node.children.filter((c) => c.name === "group").length, 1);

		// Runtime results use another session and must reuse the existing shifted nodes.
		const resultSession = "dupe_merge_model_result";
		const resultGroup = model.groupDiscovered(resultSession, suitePath, TestSource.Result, 101, "group", undefined, suitePath, range(29));
		const resultTest = model.testDiscovered(resultSession, suitePath, TestSource.Result, 102, "group test", 101, suitePath, range(30), undefined);
		assert.equal(resultGroup, firstGroup);
		assert.equal(resultTest, firstTest);
		assert.equal(firstGroup.children.filter((c) => c.name === "group test").length, 1);
		assert.equal(suite.node.children.filter((c) => c.name === "group").length, 1);
	});

	it("propagates Outline range updates to matching Result children only when dynamicTestTracking is disabled", () => {
		let dynamicTestTracking = false;
		sb.stub(privateApi.config, "dynamicTestTracking").get(() => dynamicTestTracking);

		const model = privateApi.testModel;
		const suitePath = path.join(path.dirname(fsPath(helloWorldTestDiscoveryFile)), "dynamic_range_tracking_test.dart");
		const session = "dynamic_range_tracking";
		model.suiteDiscovered(session, suitePath);
		const range = (line: number) => ({ start: { line, character: 0 }, end: { line: line + 3, character: 0 } });

		const outlineTest = model.testDiscovered(session, suitePath, TestSource.Outline, 1, "dynamic $name", undefined, suitePath, range(10), undefined);
		const sameRangeChild = model.testDiscovered(session, suitePath, TestSource.Result, 2, "dynamic same", undefined, suitePath, range(10), undefined);
		const missingRangeChild = model.testDiscovered(session, suitePath, TestSource.Result, 3, "dynamic missing", undefined, suitePath, undefined, undefined);
		const distinctRangeChild = model.testDiscovered(session, suitePath, TestSource.Result, 4, "dynamic distinct", undefined, suitePath, range(25), undefined);

		assert.equal(sameRangeChild.parent, outlineTest);
		assert.equal(missingRangeChild.parent, outlineTest);
		assert.equal(distinctRangeChild.parent, outlineTest);

		// When dynamicTestTracking is false, Outline updates propagate to Result children with matching or missing ranges.
		model.testDiscovered(session, suitePath, TestSource.Outline, 1, "dynamic $name", undefined, suitePath, range(15), undefined);
		assert.deepEqual(outlineTest.range, range(15));
		assert.deepEqual(sameRangeChild.range, range(15));
		assert.deepEqual(missingRangeChild.range, range(15));
		assert.deepEqual(distinctRangeChild.range, range(25));

		// When dynamicTestTracking is true, Result children keep their own tracked ranges.
		dynamicTestTracking = true;
		model.testDiscovered(session, suitePath, TestSource.Outline, 1, "dynamic $name", undefined, suitePath, range(20), undefined);
		assert.deepEqual(outlineTest.range, range(20));
		assert.deepEqual(sameRangeChild.range, range(15));
		assert.deepEqual(missingRangeChild.range, range(15));
		assert.deepEqual(distinctRangeChild.range, range(25));
	});

	it("moves existing groups and tests between parents when re-parented", () => {
		const model = privateApi.testModel;
		const suitePath = path.join(path.dirname(fsPath(helloWorldTestDiscoveryFile)), "reparent_model_test.dart");
		const session = "reparent_model";
		model.suiteDiscovered(session, suitePath);

		const groupA = model.groupDiscovered(session, suitePath, TestSource.Outline, 1, "group a", undefined, suitePath, undefined);
		const groupB = model.groupDiscovered(session, suitePath, TestSource.Outline, 2, "group b", undefined, suitePath, undefined);
		const childGroup = model.groupDiscovered(session, suitePath, TestSource.Outline, 3, "child group", 1, suitePath, undefined);
		const childTest = model.testDiscovered(session, suitePath, TestSource.Outline, 10, "child test", 1, suitePath, undefined, undefined);

		const events: NodeDidChangeEvent[] = [];
		const sub = model.onDidChangeTreeData((e) => {
			if (e)
				events.push(e);
		});
		defer("Dispose test model listener", () => sub.dispose());

		const movedGroup = model.groupDiscovered(session, suitePath, TestSource.Outline, 4, "child group", 2, suitePath, undefined);
		const movedTest = model.testDiscovered(session, suitePath, TestSource.Outline, 11, "child test", 2, suitePath, undefined, undefined);

		assert.equal(movedGroup, childGroup);
		assert.equal(movedTest, childTest);
		assert.equal(childGroup.parent, groupB);
		assert.equal(childTest.parent, groupB);
		assert.equal(groupA.children.includes(childGroup), false);
		assert.equal(groupA.children.includes(childTest), false);
		assert.equal(groupB.children.filter((c) => c === childGroup).length, 1);
		assert.equal(groupB.children.filter((c) => c === childTest).length, 1);
		assert.deepEqual(events, [
			{ node: childGroup, previousParent: groupA },
			{ node: groupA },
			{ node: childTest, previousParent: groupA },
			{ node: groupA },
		]);
	});

	it("does not statically discover children of dynamic groups while preserving CodeLenses", async function () {
		// https://github.com/Dart-Code/Dart-Code/issues/3910
		const editor = await openFile(helloWorldRenameTestFile);
		await setTestContent(`
import "package:test/test.dart";

void main() {
  for (final testType in ["a", "b"]) {
    group("group $testType", () {
      test("does X", () {});
      group("nested", () {
        test("does Y", () {});
      });
    });
  }
  test("regular test", () {});
}
		`);

		await getExpectedOutline();
		privateApi.testDiscoverer.forceUpdate(helloWorldRenameTestFile);

		const expectedTree = `
hello_world
    test/rename_test.dart [0/1 passed] Unknown
        group $testType
        regular test Unknown
		`;
		checkTreeNodeResults(makeTestTextTree({ uriFilter: helloWorldRenameTestFile }).join("\n"), expectedTree);

		// Unrun dynamic groups with no static children must stay visible even when
		// skipped tests are hidden.
		await setConfigForTest("dart", "showSkippedTests", false);
		privateApi.testModel.handleSkippedTestsConfigChange();
		checkTreeNodeResults(makeTestTextTree({ uriFilter: helloWorldRenameTestFile }).join("\n"), expectedTree);

		// CodeLenses for tests and nested groups inside the dynamic group must still be provided.
		const fileCodeLens = await getCodeLens(editor.document);
		const expectedTargets = [
			{ search: `group^("group $testType"`, fullName: "group $testType" },
			{ search: `test^("does X"`, fullName: "group $testType does X" },
			{ search: `group^("nested"`, fullName: "group $testType nested" },
			{ search: `test^("does Y"`, fullName: "group $testType nested does Y" },
		];
		for (const target of expectedTargets) {
			const targetPos = positionOf(target.search);
			const codeLenses = fileCodeLens.filter((cl) => cl.range.start.line === targetPos.line);
			assert.equal(codeLenses.length, 2, `Expected Run and Debug CodeLenses for ${target.fullName}`);
			// If there's no command, skip the test. This happens very infrequently and appears to be a VS Code
			// race condition. Rather than failing our test runs, skip.
			// TODO: Remove this if https://github.com/microsoft/vscode/issues/79805 gets a reliable fix.
			if (!codeLenses[0].command)
				this.skip();
			const runAction = codeLenses.find((cl) => cl.command!.title === "Run");
			assert.ok(runAction, `Expected Run CodeLens for ${target.fullName}`);
			assert.equal((runAction.command!.arguments![0] as { fullName: string }).fullName, target.fullName);
		}
	});

	it("statically discovers children of groups with escaped or raw dollar signs", async () => {
		await openFile(helloWorldRenameTestFile);
		await setTestContent(`
import "package:test/test.dart";

void main() {
  const x = "x";
  group('price \\$5', () {
    test('calculates tax', () {});
  });
  group("price \\$foo", () {
    test("calculates discount", () {});
  });
  group(r'raw price $5', () {
    test('calculates total', () {});
  });
  group(r"raw price $foo", () {
    test("calculates subtotal", () {});
  });
  group('dynamic $x', () {
    test('hidden until run', () {});
  });
}
		`);

		await getExpectedOutline();
		privateApi.testDiscoverer.forceUpdate(helloWorldRenameTestFile);

		const expectedTree = `
hello_world
    test/rename_test.dart [0/4 passed] Unknown
        price $5 [0/1 passed] Unknown
            calculates tax Unknown
        price $foo [0/1 passed] Unknown
            calculates discount Unknown
        raw price $5 [0/1 passed] Unknown
            calculates total Unknown
        raw price $foo [0/1 passed] Unknown
            calculates subtotal Unknown
        dynamic $x
		`;
		checkTreeNodeResults(makeTestTextTree({ uriFilter: helloWorldRenameTestFile }).join("\n"), expectedTree);
	});

	it("preserves literal dollar parent segments in CodeLens selections for dynamic child tests", async () => {
		await setConfigForTest("dart", "testInvocationMode", "name");
		await openFile(helloWorldRenameTestFile);
		await setTestContent(`
import "package:test/test.dart";

void main() {
  const n = 1;
  group(r"price $foo", () {
    test("tax $n", () {});
  });
  group("price bar", () {
    test("tax 1", () {});
  });
}
		`);

		const codeLensConfig = await captureTestDebugConfiguration(
			helloWorldRenameTestFile,
			(test) => !test.isGroup && test.fullName === "price $foo tax $n",
		);

		const expectedPattern = "^price \\$foo tax .*( \\(variant: .*\\))?$";
		assert.deepStrictEqual(codeLensConfig.toolArgs, ["--name", expectedPattern, "--run-skipped"]);

		const selectionRegex = new RegExp(expectedPattern);
		assert.equal(selectionRegex.test("price $foo tax 1"), true);
		assert.equal(selectionRegex.test("price bar tax 1"), false);
	});

	it("preserves literal dollar parent segments in tree-node selections for dynamic child tests", async () => {
		await setConfigForTest("dart", "testInvocationMode", "name");
		await openFile(helloWorldRenameTestFile);
		await setTestContent(`
import "package:test/test.dart";

void main() {
  const n = 1;
  group(r"price $foo", () {
    test("tax $n", () {});
  });
  group("price bar", () {
    test("tax 1", () {});
  });
}
		`);

		const treeNodeConfig = await captureTestDebugConfigurationForItems(
			helloWorldRenameTestFile,
			(suiteNode) => {
				const literalDollarGroup = Array.from(suiteNode.children, ([, item]) => item).find((item) => item.label === "price $foo");
				assert.ok(literalDollarGroup, "Expected literal-dollar parent group in test tree");
				const dynamicChild = Array.from(literalDollarGroup.children, ([, item]) => item).find((item) => item.label === "tax $n");
				assert.ok(dynamicChild, "Expected dynamic child test in test tree");
				return [dynamicChild];
			},
		);

		const expectedPattern = "^price \\$foo tax .*( \\(variant: .*\\))?$";
		assert.deepStrictEqual(treeNodeConfig.toolArgs, ["--name", expectedPattern, "--run-skipped"]);

		const selectionRegex = new RegExp(expectedPattern);
		assert.equal(selectionRegex.test("price $foo tax 1"), true);
		assert.equal(selectionRegex.test("price bar tax 1"), false);
	});

	it("preserves literal text between multiline and subsequent interpolations in CodeLens selections", async () => {
		await setConfigForTest("dart", "testInvocationMode", "name");
		await openFile(helloWorldRenameTestFile);
		await setTestContent(`
import "package:test/test.dart";

void main() {
  const n = 1;
  const other = "alpha";
  group("phase \${'''
$n'''.trim()} end \${other}", () {
    test("runs", () {});
  });
  group("phase unrelated", () {
    test("other", () {});
  });
}
		`);

		const codeLensConfig = await captureTestDebugConfiguration(
			helloWorldRenameTestFile,
			(test) => test.isGroup && test.fullName.startsWith("phase ") && test.fullName !== "phase unrelated",
		);

		const expectedPattern = "^phase .* end .*";
		assert.deepStrictEqual(codeLensConfig.toolArgs, ["--name", expectedPattern, "--run-skipped"]);

		const selectionRegex = new RegExp(expectedPattern);
		assert.equal(selectionRegex.test("phase 1 end alpha"), true);
		assert.equal(selectionRegex.test("phase unrelated"), false);
	});

	it("preserves literal text between multiline and subsequent interpolations in tree-node selections", async () => {
		await setConfigForTest("dart", "testInvocationMode", "name");
		await openFile(helloWorldRenameTestFile);
		await setTestContent(`
import "package:test/test.dart";

void main() {
  const n = 1;
  const other = "alpha";
  group("phase \${'''
$n'''.trim()} end \${other}", () {
    test("runs", () {});
  });
  group("phase unrelated", () {
    test("other", () {});
  });
}
		`);

		const treeNodeConfig = await captureTestDebugConfigurationForItems(
			helloWorldRenameTestFile,
			(suiteNode) => {
				const dynamicGroup = Array.from(suiteNode.children, ([, item]) => item).find((item) => item.label.startsWith("phase ") && item.label !== "phase unrelated");
				assert.ok(dynamicGroup, "Expected multiline dynamic group in test tree");
				return [dynamicGroup];
			},
		);

		const expectedPattern = "^phase .* end .*";
		assert.deepStrictEqual(treeNodeConfig.toolArgs, ["--name", expectedPattern]);
	});

	it("discovers and builds name filters for triple-quoted interpolated test and group names without stray quotes", async () => {
		// https://github.com/Dart-Code/Dart-Code/issues/6709
		await setConfigForTest("dart", "testInvocationMode", "name");
		await openFile(helloWorldRenameTestFile);
		await setTestContent(`
import "package:test/test.dart";

void main() {
  const x = 1;

  test('''hello $x''', () {});

  group("""grp $x""", () {
    test('inner', () {});
  });

  test('''
  multiline $x
''', () {});
}
		`.trim());

		const outline = await getExpectedOutline();
		privateApi.testDiscoverer.forceUpdate(helloWorldRenameTestFile);

		checkTreeNodeResults(makeTestTextTree({ uriFilter: helloWorldRenameTestFile }).join("\n"), `
hello_world
    test/rename_test.dart [0/2 passed] Unknown
        hello $x Unknown
        grp $x
        multiline $x Unknown
		`);

		const visitor = new TestOutlineVisitor(logger, fsPath(helloWorldRenameTestFile));
		visitor.visit(outline);
		const helloTest = visitor.tests.find((test) => !test.isGroup && test.fullName === "hello $x");
		const grpGroup = visitor.tests.find((test) => test.isGroup && test.fullName === "grp $x");
		const innerTest = visitor.tests.find((test) => !test.isGroup && test.fullName === "grp $x inner");
		assert.ok(helloTest);
		assert.ok(grpGroup);
		assert.ok(innerTest);

		const suiteNode = findSuiteNode(fsPath(helloWorldRenameTestFile));
		const multilineItem = Array.from(suiteNode.children, ([, item]) => item).find((item) => item.label === "multiline $x");
		assert.ok(multilineItem, "Expected multiline triple-quoted test item in test tree");
		const controller = privateApi.testController;
		assert.ok(controller);

		const configs = await captureStartDebuggingConfigs(async () => {
			await vs.commands.executeCommand("_dart.startWithoutDebuggingTestFromOutline", helloTest, undefined);
			await vs.commands.executeCommand("_dart.startWithoutDebuggingTestFromOutline", grpGroup, undefined);
			await vs.commands.executeCommand("_dart.startWithoutDebuggingTestFromOutline", innerTest, undefined);
			await controller.runTests(false, false, new vs.TestRunRequest([multilineItem]), fakeCancellationToken);
		});

		assert.deepStrictEqual(configs.map((config) => config.toolArgs), [
			["--name", "^hello .*( \\(variant: .*\\))?$", "--run-skipped"],
			["--name", "^grp .*", "--run-skipped"],
			["--name", "^grp .* inner( \\(variant: .*\\))?$", "--run-skipped"],
			["--name", "^  multiline .*\\n( \\(variant: .*\\))?$", "--run-skipped"],
		]);
	});

	it("hides dynamic groups and tests when showSkippedTests is false before running and all runtime children are skipped", async () => {
		await openFile(helloWorldRenameTestFile);
		await setTestContent(`
import "package:test/test.dart";

void main() {
  const x = "a";
  group("group $x", () {
    test("skipped child", () {}, skip: true);
  });
  test("test $x", () {}, skip: true);
  test("passing test", () {});
}
		`);

		await getExpectedOutline();
		privateApi.testDiscoverer.forceUpdate(helloWorldRenameTestFile);

		await setConfigForTest("dart", "showSkippedTests", false);
		privateApi.testModel.handleSkippedTestsConfigChange();

		// Unrun dynamic nodes start visible before their runtime children report skipped.
		const beforeRunTree = `
hello_world
    test/rename_test.dart [0/2 passed] Unknown
        group $x
        test $x Unknown
        passing test Unknown
		`;
		checkTreeNodeResults(makeTestTextTree({ uriFilter: helloWorldRenameTestFile }).join("\n"), beforeRunTree);

		const model = privateApi.testModel;
		const suitePath = fsPath(helloWorldRenameTestFile);
		const session = "skipped_dynamic_session";
		model.suiteStarted(session, suitePath);
		model.groupDiscovered(session, suitePath, TestSource.Result, 10, "group a", undefined, suitePath, undefined);
		model.testDiscovered(session, suitePath, TestSource.Result, 101, "group a skipped child", 10, suitePath, undefined, undefined, true);
		model.testDone(session, suitePath, 101, "skipped", undefined);
		model.testDiscovered(session, suitePath, TestSource.Result, 102, "test a", undefined, suitePath, undefined, undefined, true);
		model.testDone(session, suitePath, 102, "skipped", undefined);
		model.testDiscovered(session, suitePath, TestSource.Result, 103, "passing test", undefined, suitePath, undefined, undefined, true);
		model.testDone(session, suitePath, 103, "success", undefined);
		model.suiteDone(session, suitePath);

		const afterRunTree = `
hello_world
    test/rename_test.dart [1/1 passed] Passed
        passing test Passed
		`;
		checkTreeNodeResults(makeTestTextTree({ uriFilter: helloWorldRenameTestFile }).join("\n"), afterRunTree);
	});

	it("restores hidden skipped groups and nested dynamic parent tests when a child starts running", async () => {
		// https://github.com/Dart-Code/Dart-Code/issues/6698
		await setConfigForTest("dart", "showSkippedTests", false);
		const errorSpy = sb.spy(privateApi.logger, "error");

		const controller = privateApi.testController!;
		const model = privateApi.testModel;
		const suitePath = path.join(path.dirname(fsPath(helloWorldTestDiscoveryFile)), "hidden_skipped_group_test.dart");
		const suiteUri = vs.Uri.file(suitePath);

		const createTrackedRun = (sessionID: string) => {
			const run = controller.controller.createTestRun(new vs.TestRunRequest());
			const started: vs.TestItem[] = [];
			const passed: vs.TestItem[] = [];
			const skipped: vs.TestItem[] = [];
			const startedSpy = sb.spy(run, "started");
			const passedSpy = sb.spy(run, "passed");
			const skippedSpy = sb.spy(run, "skipped");
			controller.registerTestRun(sessionID, run, { wasStartedByTestRunner: true });
			defer(`End test session ${sessionID}`, () => {
				controller.handleDebugSessionEnd({ configuration: { dartCodeDebugSessionID: sessionID } } as unknown as vs.DebugSession);
				run.end();
			});
			const collect = () => {
				started.splice(0, started.length, ...startedSpy.getCalls().map((c) => c.args[0]));
				passed.splice(0, passed.length, ...passedSpy.getCalls().map((c) => c.args[0]));
				skipped.splice(0, skipped.length, ...skippedSpy.getCalls().map((c) => c.args[0]));
			};
			return { collect, passed, skipped, started };
		};

		// Outline discovery with nested groups and a dynamic parent test inside a group.
		const outlineSession = "hidden_skipped_outline";
		const suite = model.suiteDiscovered(outlineSession, suitePath);
		model.groupDiscovered(outlineSession, suitePath, TestSource.Outline, 1, "outer", undefined, suitePath, undefined);
		model.groupDiscovered(outlineSession, suitePath, TestSource.Outline, 2, "outer inner", 1, suitePath, undefined);
		model.testDiscovered(outlineSession, suitePath, TestSource.Outline, 3, "outer inner my test", 2, suitePath, undefined, undefined);
		model.groupDiscovered(outlineSession, suitePath, TestSource.Outline, 4, "dyn group", undefined, suitePath, undefined);
		model.testDiscovered(outlineSession, suitePath, TestSource.Outline, 5, "dyn group dyn $x", 4, suitePath, undefined, undefined, false, [
			{ isDynamic: false, name: "dyn group" },
			{ isDynamic: true, name: "dyn $x" },
		]);
		model.testDiscovered(outlineSession, suitePath, TestSource.Outline, 6, "visible test", undefined, suitePath, undefined, undefined);
		model.updateSuiteTestCountLabels(suite, true);

		// Run 1: my test and dyn 1 are skipped, hiding outer, inner, dyn group, and dyn $x.
		const session1 = "hidden_skipped_run_1";
		const run1 = createTrackedRun(session1);
		model.suiteStarted(session1, suitePath);
		model.groupDiscovered(session1, suitePath, TestSource.Result, 10, "outer", undefined, suitePath, undefined);
		model.groupDiscovered(session1, suitePath, TestSource.Result, 11, "outer inner", 10, suitePath, undefined);
		model.testDiscovered(session1, suitePath, TestSource.Result, 101, "outer inner my test", 11, suitePath, undefined, undefined, true);
		model.testDone(session1, suitePath, 101, "skipped", undefined);
		model.groupDiscovered(session1, suitePath, TestSource.Result, 12, "dyn group", undefined, suitePath, undefined);
		model.testDiscovered(session1, suitePath, TestSource.Result, 102, "dyn group dyn 1", 12, suitePath, undefined, undefined, true);
		model.testDone(session1, suitePath, 102, "skipped", undefined);
		model.testDiscovered(session1, suitePath, TestSource.Result, 103, "visible test", undefined, suitePath, undefined, undefined, true);
		model.testDone(session1, suitePath, 103, "success", undefined);
		model.suiteDone(session1, suitePath);
		run1.collect();

		const suiteItem = findSuiteNode(suitePath);
		assert.equal(suiteItem.children.get(`GROUP:${suitePath}:outer`), undefined);
		assert.equal(suiteItem.children.get(`GROUP:${suitePath}:dyn group`), undefined);
		assert.ok(suiteItem.children.get(`TEST:${suitePath}:visible test`));
		// run.skipped must still receive the exact started TestItem even after hiding deletes mappings.
		assert.equal(run1.started.length, 3);
		assert.equal(run1.skipped.length, 2);
		assert.equal(run1.skipped[0], run1.started[0]);
		assert.equal(run1.skipped[1], run1.started[1]);
		assert.equal(run1.passed.length, 1);
		assert.equal(run1.passed[0], run1.started[2]);

		// Refreshing hidden nodes while still skipped must not log "Failed to find parent".
		model.updateSuiteTestCountLabels(suite, true);
		model.testDiscovered(outlineSession, suitePath, TestSource.Outline, 3, "outer inner my test", 2, suitePath, undefined, undefined);
		assert.equal(errorSpy.callCount, 0);

		// Run 2: starting my test and dyn 1 restores live ancestor chains before run.started fires.
		const session2 = "hidden_skipped_run_2";
		const run2 = createTrackedRun(session2);
		model.suiteStarted(session2, suitePath);
		model.groupDiscovered(session2, suitePath, TestSource.Result, 20, "outer", undefined, suitePath, undefined);
		model.groupDiscovered(session2, suitePath, TestSource.Result, 21, "outer inner", 20, suitePath, undefined);
		model.testDiscovered(session2, suitePath, TestSource.Result, 201, "outer inner my test", 21, suitePath, undefined, undefined, true);
		run2.collect();

		const outerItem = suiteItem.children.get(`GROUP:${suitePath}:outer`);
		assert.ok(outerItem, "Expected outer group to reappear when child starts running");
		const innerItem = outerItem.children.get(`GROUP:${suitePath}:outer inner`);
		assert.ok(innerItem, "Expected inner group to reappear when child starts running");
		const myTestItem = innerItem.children.get(`TEST:${suitePath}:outer inner my test`);
		assert.ok(myTestItem, "Expected my test to reappear under live inner group");
		assert.equal(run2.started[0], myTestItem);
		assert.equal(run2.started[0].parent, innerItem);
		assert.equal(innerItem.parent, outerItem);
		assert.equal(outerItem.parent, suiteItem);

		model.testDone(session2, suitePath, 201, "success", undefined);
		model.groupDiscovered(session2, suitePath, TestSource.Result, 22, "dyn group", undefined, suitePath, undefined);
		model.testDiscovered(session2, suitePath, TestSource.Result, 202, "dyn group dyn 1", 22, suitePath, undefined, undefined, true);
		run2.collect();

		const dynGroupItem = suiteItem.children.get(`GROUP:${suitePath}:dyn group`);
		assert.ok(dynGroupItem, "Expected dyn group to reappear when runtime child starts running");
		const dynParentItem = dynGroupItem.children.get(`TEST:${suitePath}:dyn group dyn $x`);
		assert.ok(dynParentItem, "Expected dynamic parent test to reappear when runtime child starts running");
		const dyn1Item = dynParentItem.children.get(`TEST:${suitePath}:dyn group dyn 1`);
		assert.ok(dyn1Item, "Expected dyn 1 to reappear under live dynamic parent test");
		assert.equal(run2.started[1], dyn1Item);

		model.testDone(session2, suitePath, 202, "success", undefined);
		model.suiteDone(session2, suitePath);
		run2.collect();

		assert.equal(run2.passed.length, 2);
		assert.equal(run2.passed[0], run2.started[0]);
		assert.equal(run2.passed[1], run2.started[1]);
		assert.equal(errorSpy.callCount, 0);
		checkTreeNodeResults(makeTestTextTree({ sortByLabel: true, uriFilter: suiteUri }).join("\n"), `
hello_world
    test/hidden_skipped_group_test.dart [3/3 passed] Passed
        dyn group [1/1 passed] Passed
            dyn $x [1/1 passed] Passed
                dyn 1 Passed
        outer [1/1 passed] Passed
            inner [1/1 passed] Passed
                my test Passed
        visible test Passed
		`);
	});

	it("restores a hidden skipped group for a new runtime test while keeping skipped siblings hidden and completes re-skipped tests", async () => {
		// https://github.com/Dart-Code/Dart-Code/issues/6698
		await setConfigForTest("dart", "showSkippedTests", false);
		const errorSpy = sb.spy(privateApi.logger, "error");

		const controller = privateApi.testController!;
		const model = privateApi.testModel;
		const suitePath = path.join(path.dirname(fsPath(helloWorldTestDiscoveryFile)), "hidden_skipped_sibling_test.dart");
		const suiteUri = vs.Uri.file(suitePath);

		const run = controller.controller.createTestRun(new vs.TestRunRequest());
		const startedSpy = sb.spy(run, "started");
		const passedSpy = sb.spy(run, "passed");
		const skippedSpy = sb.spy(run, "skipped");
		const sessionID = "hidden_skipped_sibling_session";
		controller.registerTestRun(sessionID, run, { wasStartedByTestRunner: true });
		defer("End hidden skipped sibling test session", () => {
			controller.handleDebugSessionEnd({ configuration: { dartCodeDebugSessionID: sessionID } } as unknown as vs.DebugSession);
			run.end();
		});

		// Run 1: skipped sibling runs and skips, hiding both sibling and group.
		model.suiteStarted(sessionID, suitePath);
		model.groupDiscovered(sessionID, suitePath, TestSource.Result, 1, "skipped group", undefined, suitePath, undefined);
		model.testDiscovered(sessionID, suitePath, TestSource.Result, 10, "skipped group skipped sibling", 1, suitePath, undefined, undefined, true);
		model.testDone(sessionID, suitePath, 10, "skipped", undefined);

		const suiteItem = findSuiteNode(suitePath);
		assert.equal(suiteItem.children.get(`GROUP:${suitePath}:skipped group`), undefined);
		assert.equal(skippedSpy.firstCall.args[0], startedSpy.firstCall.args[0]);

		// Run 2: skipped sibling starts and skips again; group restores live, then hides again with run.skipped on the started item.
		model.testDiscovered(sessionID, suitePath, TestSource.Result, 11, "skipped group skipped sibling", 1, suitePath, undefined, undefined, true);
		const reShownGroup = suiteItem.children.get(`GROUP:${suitePath}:skipped group`);
		assert.ok(reShownGroup);
		const reShownSibling = reShownGroup.children.get(`TEST:${suitePath}:skipped group skipped sibling`);
		assert.ok(reShownSibling);
		assert.equal(startedSpy.secondCall.args[0], reShownSibling);

		model.testDone(sessionID, suitePath, 11, "skipped", undefined);
		assert.equal(suiteItem.children.get(`GROUP:${suitePath}:skipped group`), undefined);
		assert.equal(skippedSpy.secondCall.args[0], reShownSibling);

		// Discovering a new runtime test under the hidden group restores the group and keeps the skipped sibling hidden.
		model.testDiscovered(sessionID, suitePath, TestSource.Result, 12, "skipped group new runtime test", 1, suitePath, undefined, undefined, true);
		const liveGroup = suiteItem.children.get(`GROUP:${suitePath}:skipped group`);
		assert.ok(liveGroup);
		const newTestItem = liveGroup.children.get(`TEST:${suitePath}:skipped group new runtime test`);
		assert.ok(newTestItem);
		assert.equal(liveGroup.children.get(`TEST:${suitePath}:skipped group skipped sibling`), undefined);
		assert.equal(startedSpy.thirdCall.args[0], newTestItem);

		model.testDone(sessionID, suitePath, 12, "success", undefined);
		model.suiteDone(sessionID, suitePath);
		assert.equal(passedSpy.firstCall.args[0], newTestItem);
		assert.equal(errorSpy.callCount, 0);
		checkTreeNodeResults(makeTestTextTree({ uriFilter: suiteUri }).join("\n"), `
hello_world
    test/hidden_skipped_sibling_test.dart [1/1 passed] Passed
        skipped group [1/1 passed] Passed
            new runtime test Passed
		`);
	});

	it("handles renaming of discovered tests", async () => {
		await openFile(helloWorldRenameTestFile);
		await setTestContent(`
import "package:test/test.dart";

void main() => test("test 1", () {});
		`);

		// Wait for the current outline, then update discovery without waiting for the debounce.
		await getExpectedOutline();
		privateApi.testDiscoverer.forceUpdate(helloWorldRenameTestFile);

		let actualResults = makeTestTextTree({ uriFilter: helloWorldRenameTestFile }).join("\n");
		checkTreeNodeResults(actualResults, `
hello_world
    test/rename_test.dart [0/1 passed] Unknown
        test 1 Unknown
		`);

		await setTestContent(`
import "package:test/test.dart";

void main() => test("test 2", () {});
		`);

		// Wait for the debounced outline update to discover the new name end-to-end.
		await waitFor(() => makeTestTextTree({ uriFilter: helloWorldRenameTestFile }).join("\n").includes("test 2"));

		actualResults = makeTestTextTree({ uriFilter: helloWorldRenameTestFile }).join("\n");
		checkTreeNodeResults(actualResults, `
hello_world
    test/rename_test.dart [0/1 passed] Unknown
        test 2 Unknown
		`);
	});

	it("does not remove TestSource.Result nodes when an outline update arrives during a test run", async () => {
		// https://github.com/Dart-Code/Dart-Code/issues/6400
		await openFile(helloWorldRenameTestFile);
		// Use distinct-length names so a stale outline can never satisfy the
		// document-length check in getExpectedOutline().
		await setTestContent(`
import "package:test/test.dart";

void main() => test("test 1 before run", () {});
		`);

		await getExpectedOutline();
		privateApi.testDiscoverer.forceUpdate(helloWorldRenameTestFile);

		const suitePath = fsPath(helloWorldRenameTestFile);
		const model = privateApi.testModel;
		const suite = model.suites.getForPath(suitePath)!;
		model.testDiscovered("session-1", suitePath, TestSource.Result, 99, "(tearDownAll)", undefined, suitePath, undefined, undefined, false);
		model.testDone("session-1", suitePath, 99, "success", undefined);

		assert.ok(makeTestTextTree({ uriFilter: helloWorldRenameTestFile }).join("\n").includes("(tearDownAll)"));

		// Start a new whole-suite run (which marks TestSource.Result nodes as isPotentiallyDeleted)
		// and trigger an Outline update before the run finishes.
		model.flagSuiteStart(suite, true);
		await setTestContent(`
import "package:test/test.dart";

void main() => test("test 2 renamed during run", () {});
		`);

		await getExpectedOutline();
		privateApi.testDiscoverer.forceUpdate(helloWorldRenameTestFile);
		// The outline update must have actually renamed the discovered test
		// before we check that the TestSource.Result node survived.
		const treeAfterRename = makeTestTextTree({ uriFilter: helloWorldRenameTestFile }).join("\n");
		assert.ok(treeAfterRename.includes("test 2 renamed during run"), "tree should contain the renamed test");
		assert.ok(!treeAfterRename.includes("test 1 before run"), "tree should no longer contain the old test name");
		// The TestSource.Result node should still be present while the suite run is in progress.
		assert.ok(treeAfterRename.includes("(tearDownAll)"));

		// Once suiteDone runs without "(tearDownAll)" having been re-discovered, it should be removed.
		model.suiteDone("session-2", suitePath);
		assert.equal(makeTestTextTree({ uriFilter: helloWorldRenameTestFile }).join("\n").includes("(tearDownAll)"), false);
	});

	it("drops removed nodes and descendants from SuiteData so same-name reuse under a new parent does not corrupt unrelated siblings", () => {
		const model = privateApi.testModel;
		const suitePath = path.join(path.dirname(fsPath(helloWorldTestDiscoveryFile)), "removed_node_reuse_test.dart");
		const outlineSession1 = "removed_node_outline_1";
		const suite = model.suiteDiscovered(outlineSession1, suitePath);

		const authGroup = model.groupDiscovered(outlineSession1, suitePath, TestSource.Outline, 1, "auth", undefined, suitePath, undefined);
		const loginGroup = model.groupDiscovered(outlineSession1, suitePath, TestSource.Outline, 2, "auth login", 1, suitePath, undefined);
		const worksTest = model.testDiscovered(outlineSession1, suitePath, TestSource.Outline, 3, "auth login works", 2, suitePath, undefined, undefined);
		const logoutTest = model.testDiscovered(outlineSession1, suitePath, TestSource.Outline, 4, "auth logout works", 1, suitePath, undefined, undefined);
		const dynamicGroup = model.groupDiscovered(outlineSession1, suitePath, TestSource.Outline, 5, "group $x", undefined, suitePath, undefined);
		const dynamicRuntimeChildGroup = model.groupDiscovered("runtime_1", suitePath, TestSource.Result, 6, "group a", undefined, suitePath, undefined);
		const dynamicRuntimeChildTest = model.testDiscovered("runtime_1", suitePath, TestSource.Result, 7, "group a leaf", 6, suitePath, undefined, undefined);
		assert.equal(dynamicRuntimeChildGroup.parent, dynamicGroup);
		assert.equal(dynamicRuntimeChildTest.parent, dynamicRuntimeChildGroup);
		model.updateSuiteTestCountLabels(suite, true);

		// Delete nested "auth login" and "group $x" via Outline update.
		const outlineSession2 = "removed_node_outline_2";
		model.markAllAsPotentiallyDeleted(suite, TestSource.Outline);
		model.groupDiscovered(outlineSession2, suitePath, TestSource.Outline, 1, "auth", undefined, suitePath, undefined);
		model.testDiscovered(outlineSession2, suitePath, TestSource.Outline, 2, "auth logout works", 1, suitePath, undefined, undefined);
		model.removeAllPotentiallyDeletedNodes(suite, TestSource.Outline);
		model.updateSuiteTestCountLabels(suite, true);

		assert.equal(loginGroup.parent, undefined);
		assert.equal(worksTest.parent, undefined);
		assert.equal(dynamicRuntimeChildGroup.parent, undefined);
		assert.equal(dynamicRuntimeChildTest.parent, undefined);
		assert.equal(suite.getAllGroups().includes(loginGroup), false);
		assert.equal(suite.getAllGroups().includes(dynamicRuntimeChildGroup), false);
		assert.equal(suite.getAllTests().includes(worksTest), false);
		assert.equal(suite.getAllTests().includes(dynamicRuntimeChildTest), false);
		assert.equal(suite.reuseMatchingGroup("auth login"), undefined);
		assert.equal(suite.reuseMatchingGroup("group a"), undefined);
		assert.equal(suite.reuseMatchingTest("auth login works"), undefined);
		assert.equal(suite.reuseMatchingTest("group a leaf"), undefined);
		assert.equal(suite.getMyGroup(outlineSession1, 2), undefined);
		assert.equal(suite.getCurrentTest(outlineSession1, 3), undefined);
		assert.equal(suite.getMyGroup("runtime_1", 6), undefined);
		assert.equal(suite.getCurrentTest("runtime_1", 7), undefined);

		// Re-adding a top-level "auth login" group must create fresh nodes without splicing "auth".
		const outlineSession3 = "removed_node_outline_3";
		model.markAllAsPotentiallyDeleted(suite, TestSource.Outline);
		model.groupDiscovered(outlineSession3, suitePath, TestSource.Outline, 1, "auth", undefined, suitePath, undefined);
		model.testDiscovered(outlineSession3, suitePath, TestSource.Outline, 2, "auth logout works", 1, suitePath, undefined, undefined);
		const topLevelLoginGroup = model.groupDiscovered(outlineSession3, suitePath, TestSource.Outline, 3, "auth login", undefined, suitePath, undefined);
		const topLevelWorksTest = model.testDiscovered(outlineSession3, suitePath, TestSource.Outline, 4, "auth login works", 3, suitePath, undefined, undefined);
		model.removeAllPotentiallyDeletedNodes(suite, TestSource.Outline);
		model.updateSuiteTestCountLabels(suite, true);

		assert.notEqual(topLevelLoginGroup, loginGroup);
		assert.notEqual(topLevelWorksTest, worksTest);
		assert.deepStrictEqual(authGroup.children, [logoutTest]);
		assert.equal(suite.node.testCount, 2);

		checkTreeNodeResults(makeTestTextTree({ uriFilter: vs.Uri.file(suitePath) }).join("\n"), `
hello_world
    test/removed_node_reuse_test.dart [0/2 passed] Unknown
        auth [0/1 passed] Unknown
            logout works Unknown
        auth login [0/1 passed] Unknown
            works Unknown
		`);
	});

	it("does not corrupt SuiteNode children when refactoring static tests into a dynamic test and ignores late updates to removed nodes", () => {
		const model = privateApi.testModel;
		const suitePath = path.join(path.dirname(fsPath(helloWorldTestDiscoveryFile)), "refactor_to_dynamic_test.dart");
		const suite = model.suiteDiscovered("refactor_outline_1", suitePath);

		model.testDiscovered("refactor_outline_1", suitePath, TestSource.Outline, 1, "case 1", undefined, suitePath, undefined, undefined);
		model.testDiscovered("refactor_outline_1", suitePath, TestSource.Outline, 2, "case 2", undefined, suitePath, undefined, undefined);
		const unrelatedTest = model.testDiscovered("refactor_outline_1", suitePath, TestSource.Outline, 3, "unrelated test", undefined, suitePath, undefined, undefined);
		model.updateSuiteTestCountLabels(suite, true);

		// Refactor "case 1" and "case 2" into dynamic "case $i".
		model.markAllAsPotentiallyDeleted(suite, TestSource.Outline);
		const dynamicTest = model.testDiscovered(
			"refactor_outline_2",
			suitePath,
			TestSource.Outline,
			10,
			"case $i",
			undefined,
			suitePath,
			undefined,
			undefined,
			false,
			[{ isDynamic: true, name: "case $i" }],
		);
		model.testDiscovered("refactor_outline_2", suitePath, TestSource.Outline, 11, "unrelated test", undefined, suitePath, undefined, undefined);
		model.removeAllPotentiallyDeletedNodes(suite, TestSource.Outline);
		model.updateSuiteTestCountLabels(suite, true);

		// Simulate running only the dynamic test (including synthetic "(loading)").
		const runSession = "refactor_run_1";
		model.flagSuiteStart(suite, false);
		model.suiteStarted(runSession, suitePath);
		const loadingNode = model.testDiscovered(runSession, suitePath, TestSource.Result, 1, suiteLoadTestName, undefined, suitePath, undefined, undefined, true);
		model.testDone(runSession, suitePath, 1, "success", undefined, true);
		const case1Node = model.testDiscovered(runSession, suitePath, TestSource.Result, 2, "case 1", undefined, suitePath, undefined, undefined, true);
		model.testDone(runSession, suitePath, 2, "success", undefined);
		const case2Node = model.testDiscovered(runSession, suitePath, TestSource.Result, 3, "case 2", undefined, suitePath, undefined, undefined, true);
		model.testDone(runSession, suitePath, 3, "success", undefined);
		model.suiteDone(runSession, suitePath);

		assert.deepStrictEqual(suite.node.children, [unrelatedTest, dynamicTest, loadingNode]);
		assert.deepStrictEqual(dynamicTest.children, [case1Node, case2Node]);
		assert.equal(suite.node.testCount, 3);
		assert.equal(suite.node.testCountPass, 2);

		checkTreeNodeResults(makeTestTextTree({ uriFilter: vs.Uri.file(suitePath) }).join("\n"), `
hello_world
    test/refactor_to_dynamic_test.dart [2/3 passed] Unknown
        unrelated test Unknown
        case $i [2/2 passed] Passed
            case 1 Passed
            case 2 Passed
		`);

		// Removing a group and test during an in-flight run must not crash late notifications.
		const concurrentSession = "concurrent_remove_session";
		model.suiteStarted(concurrentSession, suitePath);
		model.groupDiscovered(concurrentSession, suitePath, TestSource.Result, 20, "transient group", undefined, suitePath, undefined, true);
		const transientTest = model.testDiscovered(concurrentSession, suitePath, TestSource.Result, 21, "transient group t1", 20, suitePath, undefined, undefined, true);

		model.markAllAsPotentiallyDeleted(suite, TestSource.Outline);
		model.testDiscovered("refactor_outline_3", suitePath, TestSource.Outline, 30, "case $i", undefined, suitePath, undefined, undefined, false, [{ isDynamic: true, name: "case $i" }]);
		model.testDiscovered("refactor_outline_3", suitePath, TestSource.Outline, 31, "unrelated test", undefined, suitePath, undefined, undefined);
		model.removeAllPotentiallyDeletedNodes(suite, TestSource.Outline);
		// Also remove transient group/test (which were TestSource.Result) via suite-wide pruning.
		model.markAllAsPotentiallyDeleted(suite, TestSource.Result);
		model.removeAllPotentiallyDeletedNodes(suite, TestSource.Result);

		assert.doesNotThrow(() => {
			model.testDone(concurrentSession, suitePath, 21, "success", undefined);
			model.testDiscovered(concurrentSession, suitePath, TestSource.Result, 22, "late orphan", 20, suitePath, undefined, undefined, true);
		});
		assert.equal(transientTest.parent, undefined);
	});

	it("promotes reused TestSource.Result nodes to TestSource.Outline when discovered in an Outline update", async () => {
		await openFile(helloWorldRenameTestFile);
		await setTestContent("// line\n".repeat(12));
		const model = privateApi.testModel;
		const suitePath = fsPath(helloWorldRenameTestFile);
		const range = (line: number) => ({ end: { character: 0, line: line + 2 }, start: { character: 0, line } });
		const suite = model.suiteDiscovered("promote_result_1", suitePath);

		const deletedTest = model.testDiscovered("promote_result_1", suitePath, TestSource.Result, 1, "deleted test", undefined, suitePath, range(2), undefined, true);
		model.testDone("promote_result_1", suitePath, 1, "success", undefined);
		const keptTest = model.testDiscovered("promote_result_1", suitePath, TestSource.Result, 2, "kept test", undefined, suitePath, range(5), undefined, true);
		model.testDone("promote_result_1", suitePath, 2, "success", undefined);
		const groupNode = model.groupDiscovered("promote_result_1", suitePath, TestSource.Result, 3, "my group", undefined, suitePath, range(8), true);
		const nestedTest = model.testDiscovered("promote_result_1", suitePath, TestSource.Result, 4, "my group nested", 3, suitePath, range(9), undefined, true);
		model.testDone("promote_result_1", suitePath, 4, "success", undefined);
		model.suiteDone("promote_result_1", suitePath);

		assert.equal(deletedTest.testSource, TestSource.Result);
		assert.equal(groupNode.testSource, TestSource.Result);
		assert.ok(deletedTest.rangeTracker, "Result node should have a range tracker when dynamicTestTracking is enabled");
		assert.ok(groupNode.rangeTracker, "Result group should have a range tracker when dynamicTestTracking is enabled");

		// Outline update reuses the Result nodes, promotes them to Outline, and disposes their range trackers.
		model.markAllAsPotentiallyDeleted(suite, TestSource.Outline);
		const reusedDeleted = model.testDiscovered("promote_outline_1", suitePath, TestSource.Outline, 1, "deleted test", undefined, suitePath, range(2), undefined);
		const reusedKept = model.testDiscovered("promote_outline_1", suitePath, TestSource.Outline, 2, "kept test", undefined, suitePath, range(5), undefined);
		const reusedGroup = model.groupDiscovered("promote_outline_1", suitePath, TestSource.Outline, 3, "my group", undefined, suitePath, range(8));
		const reusedNested = model.testDiscovered("promote_outline_1", suitePath, TestSource.Outline, 4, "my group nested", 3, suitePath, range(9), undefined);
		model.removeAllPotentiallyDeletedNodes(suite, TestSource.Outline);
		model.updateSuiteTestCountLabels(suite, true);

		assert.equal(reusedDeleted, deletedTest);
		assert.equal(reusedKept, keptTest);
		assert.equal(reusedGroup, groupNode);
		assert.equal(reusedNested, nestedTest);
		for (const node of [deletedTest, keptTest, groupNode, nestedTest]) {
			assert.equal(node.testSource, TestSource.Outline);
			assert.equal(node.rangeTracker, undefined);
		}

		// Subsequent Result updates must keep Outline ownership.
		model.testDiscovered("promote_result_2", suitePath, TestSource.Result, 1, "kept test", undefined, suitePath, range(5), undefined, true);
		model.testDone("promote_result_2", suitePath, 1, "success", undefined);
		assert.equal(keptTest.testSource, TestSource.Outline);

		// Deleting "deleted test" in a later Outline edit must now prune it cleanly.
		model.markAllAsPotentiallyDeleted(suite, TestSource.Outline);
		model.testDiscovered("promote_outline_2", suitePath, TestSource.Outline, 1, "kept test", undefined, suitePath, range(2), undefined);
		model.testDiscovered("promote_outline_2", suitePath, TestSource.Outline, 2, "new test", undefined, suitePath, range(5), undefined);
		model.groupDiscovered("promote_outline_2", suitePath, TestSource.Outline, 3, "my group", undefined, suitePath, range(8));
		model.testDiscovered("promote_outline_2", suitePath, TestSource.Outline, 4, "my group nested", 3, suitePath, range(9), undefined);
		model.removeAllPotentiallyDeletedNodes(suite, TestSource.Outline);
		model.updateSuiteTestCountLabels(suite, true);

		assert.equal(deletedTest.parent, undefined);
		checkTreeNodeResults(makeTestTextTree({ uriFilter: helloWorldRenameTestFile }).join("\n"), `
hello_world
    test/rename_test.dart [2/3 passed] Unknown
        kept test Passed
        new test Unknown
        my group [1/1 passed] Passed
            nested Passed
		`);

		// With dynamicTestTracking disabled, Outline promotion must also update TestItem.range
		// and allow dynamic child capture and range propagation on later Outline edits.
		sb.stub(privateApi.config, "dynamicTestTracking").get(() => false);
		const dynSuitePath = path.join(path.dirname(fsPath(helloWorldTestDiscoveryFile)), "promote_no_tracking_test.dart");
		model.suiteDiscovered("promote_no_track_1", dynSuitePath);
		const dynParent = model.testDiscovered("promote_no_track_1", dynSuitePath, TestSource.Result, 1, "dyn $i", undefined, dynSuitePath, range(10), undefined, false);
		const dynSuiteItem = findSuiteNode(dynSuitePath);
		assert.equal(dynSuiteItem.children.get(`TEST:${dynSuitePath}:dyn $i`)?.range?.start.line, 10);

		model.testDiscovered("promote_no_track_outline_1", dynSuitePath, TestSource.Outline, 1, "dyn $i", undefined, dynSuitePath, range(20), undefined, false, [{ isDynamic: true, name: "dyn $i" }]);
		assert.equal(dynParent.testSource, TestSource.Outline);
		assert.equal(dynSuiteItem.children.get(`TEST:${dynSuitePath}:dyn $i`)?.range?.start.line, 20);

		const dynChild = model.testDiscovered("promote_no_track_1", dynSuitePath, TestSource.Result, 2, "dyn 1", undefined, dynSuitePath, range(20), undefined, true);
		model.testDone("promote_no_track_1", dynSuitePath, 2, "success", undefined);
		assert.equal(dynChild.parent, dynParent);

		model.testDiscovered("promote_no_track_outline_2", dynSuitePath, TestSource.Outline, 1, "dyn $i", undefined, dynSuitePath, range(30), undefined, false, [{ isDynamic: true, name: "dyn $i" }]);
		assert.deepStrictEqual(dynChild.range, range(30));
		assert.equal(dynSuiteItem.children.get(`TEST:${dynSuitePath}:dyn $i`)?.range?.start.line, 30);
	});

	it("removes old TestItem from previous parent when re-parenting groups or tests", () => {
		const model = privateApi.testModel;
		const suitePath = path.join(path.dirname(fsPath(helloWorldTestDiscoveryFile)), "reparent_items_test.dart");
		const suite = model.suiteDiscovered("reparent_1", suitePath);

		model.groupDiscovered("reparent_1", suitePath, TestSource.Outline, 1, "auth", undefined, suitePath, undefined);
		model.groupDiscovered("reparent_1", suitePath, TestSource.Outline, 2, "auth login", 1, suitePath, undefined);
		model.testDiscovered("reparent_1", suitePath, TestSource.Outline, 3, "auth login works", 2, suitePath, undefined, undefined);
		model.testDiscovered("reparent_1", suitePath, TestSource.Outline, 4, "auth logout works", 1, suitePath, undefined, undefined);
		model.testDiscovered("reparent_1", suitePath, TestSource.Outline, 5, "auth reset works", undefined, suitePath, undefined, undefined);
		model.updateSuiteTestCountLabels(suite, true);

		// Move "auth login" group to suite root, "auth logout works" test to suite root,
		// and "auth reset works" test into "auth" group in a single Outline update.
		model.markAllAsPotentiallyDeleted(suite, TestSource.Outline);
		model.groupDiscovered("reparent_2", suitePath, TestSource.Outline, 1, "auth", undefined, suitePath, undefined);
		model.testDiscovered("reparent_2", suitePath, TestSource.Outline, 2, "auth reset works", 1, suitePath, undefined, undefined);
		model.groupDiscovered("reparent_2", suitePath, TestSource.Outline, 3, "auth login", undefined, suitePath, undefined);
		model.testDiscovered("reparent_2", suitePath, TestSource.Outline, 4, "auth login works", 3, suitePath, undefined, undefined);
		model.testDiscovered("reparent_2", suitePath, TestSource.Outline, 5, "auth logout works", undefined, suitePath, undefined, undefined);
		model.removeAllPotentiallyDeletedNodes(suite, TestSource.Outline);
		model.updateSuiteTestCountLabels(suite, true);

		const suiteItem = findSuiteNode(suitePath);
		const authItem = suiteItem.children.get(`GROUP:${suitePath}:auth`);
		assert.ok(authItem);
		assert.equal(authItem.children.get(`GROUP:${suitePath}:auth login`), undefined);
		assert.equal(authItem.children.get(`TEST:${suitePath}:auth logout works`), undefined);
		assert.equal(authItem.children.get(`TEST:${suitePath}:auth reset works`)?.label, "reset works");
		assert.equal(suiteItem.children.get(`GROUP:${suitePath}:auth login`)?.label, "auth login");
		assert.equal(suiteItem.children.get(`TEST:${suitePath}:auth logout works`)?.label, "auth logout works");
		assert.equal(suiteItem.children.get(`TEST:${suitePath}:auth reset works`), undefined);

		checkTreeNodeResults(makeTestTextTree({ uriFilter: vs.Uri.file(suitePath) }).join("\n"), `
hello_world
    test/reparent_items_test.dart [0/3 passed] Unknown
        auth [0/1 passed] Unknown
            reset works Unknown
        auth login [0/1 passed] Unknown
            works Unknown
        auth logout works Unknown
		`);

		// Move a TestSource.Result test from "auth" under a newly added top-level dynamic Outline test.
		model.groupDiscovered("reparent_result_1", suitePath, TestSource.Result, 10, "auth", undefined, suitePath, undefined, true);
		model.testDiscovered("reparent_result_1", suitePath, TestSource.Result, 11, "auth case 1", 10, suitePath, undefined, undefined, true);
		model.testDone("reparent_result_1", suitePath, 11, "success", undefined);
		assert.equal(authItem.children.get(`TEST:${suitePath}:auth case 1`)?.label, "case 1");

		model.markAllAsPotentiallyDeleted(suite, TestSource.Outline);
		model.groupDiscovered("reparent_3", suitePath, TestSource.Outline, 1, "auth", undefined, suitePath, undefined);
		model.testDiscovered("reparent_3", suitePath, TestSource.Outline, 2, "auth reset works", 1, suitePath, undefined, undefined);
		model.groupDiscovered("reparent_3", suitePath, TestSource.Outline, 3, "auth login", undefined, suitePath, undefined);
		model.testDiscovered("reparent_3", suitePath, TestSource.Outline, 4, "auth login works", 3, suitePath, undefined, undefined);
		model.testDiscovered("reparent_3", suitePath, TestSource.Outline, 5, "auth logout works", undefined, suitePath, undefined, undefined);
		model.testDiscovered("reparent_3", suitePath, TestSource.Outline, 6, "auth case $i", undefined, suitePath, undefined, undefined, false, [{ isDynamic: true, name: "auth case $i" }]);
		model.removeAllPotentiallyDeletedNodes(suite, TestSource.Outline);
		model.testDiscovered("reparent_result_2", suitePath, TestSource.Result, 1, "auth case 1", undefined, suitePath, undefined, undefined, true);
		model.testDone("reparent_result_2", suitePath, 1, "success", undefined);
		model.updateSuiteTestCountLabels(suite, true);

		assert.equal(authItem.children.get(`TEST:${suitePath}:auth case 1`), undefined);
		assert.equal(suiteItem.children.get(`TEST:${suitePath}:auth case 1`), undefined);
		const dynamicItem = suiteItem.children.get(`TEST:${suitePath}:auth case $i`);
		assert.ok(dynamicItem);
		assert.equal(dynamicItem.children.get(`TEST:${suitePath}:auth case 1`)?.label, "auth case 1");
	});

	it("re-parents flattened groups in a single Outline edit without leaving duplicate TestItems", async () => {
		await openFile(helloWorldRenameTestFile);
		await setTestContent(`
import "package:test/test.dart";

void main() {
  group("auth", () {
    group("login", () {
      test("works", () {});
    });
    test("logout works", () {});
  });
}
		`);
		await getExpectedOutline();
		privateApi.testDiscoverer.forceUpdate(helloWorldRenameTestFile);

		checkTreeNodeResults(makeTestTextTree({ uriFilter: helloWorldRenameTestFile }).join("\n"), `
hello_world
    test/rename_test.dart [0/2 passed] Unknown
        auth [0/2 passed] Unknown
            login [0/1 passed] Unknown
                works Unknown
            logout works Unknown
		`);

		await setTestContent(`
import "package:test/test.dart";

void main() {
  group("auth", () {
    test("logout works", () {});
  });
  group("auth login", () {
    test("works", () {});
  });
}
		`);

		await waitFor(() => makeTestTextTree({ uriFilter: helloWorldRenameTestFile }).join("\n").includes("auth login"));

		checkTreeNodeResults(makeTestTextTree({ uriFilter: helloWorldRenameTestFile }).join("\n"), `
hello_world
    test/rename_test.dart [0/2 passed] Unknown
        auth [0/1 passed] Unknown
            logout works Unknown
        auth login [0/1 passed] Unknown
            works Unknown
		`);
	});

	it("discovers tests and subgroups inside unnamed group('') statically and reuses them for runtime results", async () => {
		const editor = await openFile(helloWorldRenameTestFile);
		await setTestContent(`
import "package:test/test.dart";

void main() {
  test("top level test", () {});
  group("", () {
    test("in unnamed group", () {});
    group("", () {
      test("nested unnamed test", () {});
    });
    group("nested group", () {
      test("nested test", () {});
    });
  });
  group("named outer", () {
    group("", () {
      test("inner test", () {});
    });
  });
}
		`.trim());
		await getExpectedOutline(editor.document);
		privateApi.testDiscoverer.forceUpdate(helloWorldRenameTestFile);

		const expectedBeforeRun = `
hello_world
    test/rename_test.dart [0/5 passed] Unknown
        top level test Unknown
        in unnamed group Unknown
        nested unnamed test Unknown
        nested group [0/1 passed] Unknown
            nested test Unknown
        named outer [0/1 passed] Unknown
            inner test Unknown
		`;
		checkTreeNodeResults(makeTestTextTree({ uriFilter: helloWorldRenameTestFile }).join("\n"), expectedBeforeRun);

		// CodeLenses are generated for tests and named subgroups inside group(""), not for the unnamed group("") wrapper.
		const codeLenses = await getCodeLens(editor.document);
		assert.equal(codeLenses.some((cl) => cl.range.start.line === positionOf(`group^("", () {`).line), false);
		for (const search of [`test^("in unnamed group"`, `test^("nested unnamed test"`, `group^("nested group"`, `test^("nested test"`, `test^("inner test"`]) {
			const pos = positionOf(search);
			assert.equal(codeLenses.filter((cl) => cl.range.start.line === pos.line).length, 2, `Expected Run/Debug CodeLens at ${search}`);
		}

		// Runtime nodes via TestSessionCoordinator reuse the Outline nodes rather than duplicating them.
		const suitePath = fsPath(helloWorldRenameTestFile);
		const model = privateApi.testModel;
		const suite = model.suites.getForPath(suitePath)!;
		const outlineInUnnamed = suite.reuseMatchingTest(" in unnamed group");
		const outlineNestedGroup = suite.reuseMatchingGroup(" nested group");
		const outlineInner = suite.reuseMatchingTest("named outer  inner test");
		assert.ok(outlineInUnnamed);
		assert.ok(outlineNestedGroup);
		assert.ok(outlineInner);
		assert.equal(outlineInUnnamed.label, "in unnamed group");
		assert.equal(outlineNestedGroup.label, "nested group");
		assert.equal(outlineInner.label, "inner test");

		const coordinator = privateApi.testCoordinator;
		const sessionID = "session-static-unnamed-reuse";
		const debugSessionID = "dbg-static-unnamed-reuse";
		defer("End test coordinator session", () => {
			coordinator.handleDebugSessionEnd(debugSessionID, sessionID);
			privateApi.testController?.handleDebugSessionEnd({ configuration: { dartCodeDebugSessionID: sessionID } } as unknown as vs.DebugSession);
		});
		coordinator.handleDebugSessionStart(debugSessionID, sessionID, fsPath(helloWorldFolder));
		for (const evt of [
			{ suite: { id: 0, path: suitePath, platform: "vm" }, time: 0, type: "suite" },
			{ group: { id: 2, name: "", parentID: undefined, suiteID: 0, testCount: 5 }, time: 1, type: "group" },
			{ test: { groupIDs: [2], id: 3, name: "top level test", suiteID: 0 }, time: 2, type: "testStart" },
			{ hidden: false, result: "success", skipped: false, testID: 3, time: 3, type: "testDone" },
			{ group: { id: 4, name: "", parentID: 2, suiteID: 0, testCount: 3 }, time: 4, type: "group" },
			{ test: { groupIDs: [2, 4], id: 5, name: " in unnamed group", suiteID: 0 }, time: 5, type: "testStart" },
			{ hidden: false, result: "failure", skipped: false, testID: 5, time: 6, type: "testDone" },
			{ group: { id: 6, name: " ", parentID: 4, suiteID: 0, testCount: 1 }, time: 7, type: "group" },
			{ test: { groupIDs: [2, 4, 6], id: 7, name: "  nested unnamed test", suiteID: 0 }, time: 8, type: "testStart" },
			{ hidden: false, result: "success", skipped: false, testID: 7, time: 9, type: "testDone" },
			{ group: { id: 8, name: " nested group", parentID: 4, suiteID: 0, testCount: 1 }, time: 10, type: "group" },
			{ test: { groupIDs: [2, 4, 8], id: 9, name: " nested group nested test", suiteID: 0 }, time: 11, type: "testStart" },
			{ hidden: false, result: "success", skipped: false, testID: 9, time: 12, type: "testDone" },
			{ group: { id: 10, name: "named outer", parentID: 2, suiteID: 0, testCount: 1 }, time: 13, type: "group" },
			{ group: { id: 11, name: "named outer ", parentID: 10, suiteID: 0, testCount: 1 }, time: 14, type: "group" },
			{ test: { groupIDs: [2, 10, 11], id: 12, name: "named outer  inner test", suiteID: 0 }, time: 15, type: "testStart" },
			{ hidden: false, result: "success", skipped: false, testID: 12, time: 16, type: "testDone" },
		])
			coordinator.handleDebugSessionCustomEvent(debugSessionID, sessionID, "dart.testNotification", evt);
		coordinator.handleDebugSessionEnd(debugSessionID, sessionID);
		privateApi.testController?.handleDebugSessionEnd({ configuration: { dartCodeDebugSessionID: sessionID } } as unknown as vs.DebugSession);

		assert.equal(suite.reuseMatchingTest(" in unnamed group"), outlineInUnnamed);
		assert.equal(suite.reuseMatchingGroup(" nested group"), outlineNestedGroup);
		assert.equal(suite.reuseMatchingTest("named outer  inner test"), outlineInner);
		assert.equal(outlineInUnnamed.testSource, TestSource.Outline);

		checkTreeNodeResults(makeTestTextTree({ uriFilter: helloWorldRenameTestFile }).join("\n"), `
hello_world
    test/rename_test.dart [4/5 passed] Failed
        top level test Passed
        in unnamed group Failed
        nested unnamed test Passed
        nested group [1/1 passed] Passed
            nested test Passed
        named outer [1/1 passed] Passed
            inner test Passed
		`);
	});

	it("resolves parent group nodes in TestModel when protocol group ID is 0", () => {
		const model = privateApi.testModel;
		const suitePath = path.join(path.dirname(fsPath(helloWorldTestDiscoveryFile)), "zero_parent_id_model_test.dart");
		const session = "zero_parent_id";
		model.suiteDiscovered(session, suitePath);

		const zeroGroup = model.groupDiscovered(session, suitePath, TestSource.Result, 0, "zero group", undefined, suitePath, undefined);
		const nestedGroup = model.groupDiscovered(session, suitePath, TestSource.Result, 1, "zero group nested", 0, suitePath, undefined);
		const childTest = model.testDiscovered(session, suitePath, TestSource.Result, 2, "zero group nested child", 1, suitePath, undefined, undefined);
		const directTest = model.testDiscovered(session, suitePath, TestSource.Result, 3, "zero group direct", 0, suitePath, undefined, undefined);

		assert.equal(nestedGroup.parent, zeroGroup);
		assert.equal(childTest.parent, nestedGroup);
		assert.equal(directTest.parent, zeroGroup);
	});

	it("updates parent test counts when a range-tracked TestSource.Result node is deleted in the editor", async () => {
		const editor = await openFile(helloWorldRenameTestFile);
		await setTestContent("// line 0\n// line 1\n// line 2\n");

		const suitePath = fsPath(helloWorldRenameTestFile);
		const model = privateApi.testModel;
		const suite = model.suiteDiscovered("tracked_delete", suitePath);
		const trackedRange = { end: { character: 7, line: 1 }, start: { character: 3, line: 1 } };
		const resultTest = model.testDiscovered("tracked_delete", suitePath, TestSource.Result, 1, "runtime test", undefined, suitePath, trackedRange, undefined, true);
		model.testDone("tracked_delete", suitePath, 1, "success", undefined);
		assert.equal(suite.node.testCount, 1);
		assert.equal(suite.node.description, "1/1 passed");

		await editor.edit((e) => e.delete(new vs.Range(0, 0, 2, 0)));

		await waitForResult(() => resultTest.parent === undefined);
		assert.equal(suite.node.testCount, 0);
		assert.equal(suite.node.description, "");
		assert.equal(suite.reuseMatchingTest("runtime test"), undefined);
	});

	it("handles renaming of test files discovered from outline before suite discovery", async () => {
		const originalFilename = "disk_rename_before_discovery_original_test.dart";
		const originalFilePath = path.join(fsPath(helloWorldTestFolder), originalFilename);
		defer("Cleanup original", () => tryDelete(originalFilePath));

		const newFilename = "disk_rename_before_discovery_new_test.dart";
		const newFilePath = path.join(fsPath(helloWorldTestFolder), newFilename);
		defer("Cleanup new", () => tryDelete(newFilePath));

		fs.writeFileSync(originalFilePath, `
import "package:test/test.dart";

void main() => test("test 1", () {});
		`);

		// Open the file so it is discovered via the Outline before ensureSuitesDiscovered() has run.
		await openFile(vs.Uri.file(originalFilePath));
		await waitForResult(() => makeTestTextTree().some((s) => s.includes(originalFilename)));

		// Rename the file on disk before full suite discovery has run.
		fs.renameSync(originalFilePath, newFilePath);
		await delay(500);

		// Now trigger full suite discovery (eg. opening the Testing view or running all tests).
		await privateApi.testDiscoverer.ensureSuitesDiscovered();

		await waitForResult(() => makeTestTextTree().some((s) => s.includes(newFilename)));
		assert.equal(makeTestTextTree().some((s) => s.includes(originalFilename)), false);
	});

	it("discovers a large number of tests in a reasonable time", async () => {
		const expectedTestCount = 1250 /* tests */ + 5 /* groups */ + 1 /* file */ + 1 /* project */;
		// Ensure no results before we start.
		const initialResults = makeTestTextTree({ uriFilter: helloWorldTestDiscoveryLargeFile }).join("\n");
		assert.equal(initialResults, "");

		// Open the file and allow time for the outline.
		const startTime = process.hrtime();
		await openFile(helloWorldTestDiscoveryLargeFile);

		// Try to wait for the tree to update and include all of the expected tests.
		await waitForResult(() => makeTestTextTree({ uriFilter: helloWorldTestDiscoveryLargeFile }).length === expectedTestCount);

		const testTree = makeTestTextTree({ uriFilter: helloWorldTestDiscoveryLargeFile });
		assert.equal(testTree.length, expectedTestCount);
		const timeTaken = process.hrtime(startTime);
		const timeTakenMs = Math.round(timeTaken[0] * 1000 + timeTaken[1] / 1000000);

		// This outout needs to be high enough to not trigger on slow bots like GH Actions. If
		// this test ends up flaky, we may need tweak it (or use `allowSlowSubscriptionTests`).
		assert.ok(timeTakenMs < 5000, `Took ${timeTakenMs}ms to discover tests`);
	});

	it("does not discover tests in folders excluded by settings", async () => {
		await privateApi.testDiscoverer.ensureSuitesDiscovered();
		const results = makeTestTextTree();
		// Ensure results are valid.
		assert.equal(!!results.find((suite) => suite.includes("basic_test")), true, "basic_test was missing from the test list");
		// Ensure exclusion.
		assert.equal(!!results.find((suite) => suite.includes("excluded_by_setting")), false, "excluded_by_setting was in the test list");
	});

	it("does not discover tests in folders excluded by analysis_options", async () => {
		await privateApi.testDiscoverer.ensureSuitesDiscovered();
		const results = makeTestTextTree();
		// Ensure results are valid.
		assert.equal(!!results.find((suite) => suite.includes("basic_test")), true);
		// Ensure exclusion.
		assert.equal(!!results.find((suite) => suite.includes("excluded_by_analysis_options")), false, "excluded_by_analysis_options was in the test list");
	});

	it("does not discover tests in folders excluded with trailing separators or unnormalized paths", async () => {
		// https://github.com/Dart-Code/Dart-Code/issues/6687
		const tempProjectFolder = path.join(fsPath(helloWorldFolder), "temp_excluded_slash");
		const tempTestFolder = path.join(tempProjectFolder, "test");
		const keptTestFile = path.join(tempTestFolder, "kept_test.dart");
		const ignoredSettingDir = path.join(tempTestFolder, "ignored_by_setting_slash");
		const ignoredOptionsDir = path.join(tempTestFolder, "ignored_by_analysis_options_slash");
		const ignoredAbsoluteDir = path.join(tempTestFolder, "ignored_by_absolute_path");
		defer("Clear project folder cache", () => privateApi.clearCaches());
		defer("Cleanup temp excluded project", () => tryDelete(tempProjectFolder));

		fs.mkdirSync(ignoredSettingDir, { recursive: true });
		fs.mkdirSync(ignoredOptionsDir, { recursive: true });
		fs.mkdirSync(ignoredAbsoluteDir, { recursive: true });
		fs.writeFileSync(path.join(tempProjectFolder, "pubspec.yaml"), "name: temp_excluded_slash\n");
		fs.writeFileSync(path.join(tempProjectFolder, "analysis_options.yaml"), "analyzer:\n  exclude:\n    - test/ignored_by_analysis_options_slash/\n");
		fs.writeFileSync(keptTestFile, "");
		fs.writeFileSync(path.join(ignoredSettingDir, "my_test.dart"), "");
		fs.writeFileSync(path.join(ignoredOptionsDir, "my_test.dart"), "");
		fs.writeFileSync(path.join(ignoredAbsoluteDir, "my_test.dart"), "");

		const unnormalizedAbsoluteExclusion = `${ignoredAbsoluteDir.replace("ignored_by_absolute_path", "IGNORED_BY_ABSOLUTE_PATH")}${path.sep}`.replace(/\\/g, "/");
		const relativeSettingExclusion = "temp_excluded_slash/test/ignored_by_setting_slash/";
		const origGetConfiguration = vs.workspace.getConfiguration.bind(vs.workspace);
		sb.stub(vs.workspace, "getConfiguration").callsFake((section?: string, scope?: vs.ConfigurationScope | null) => {
			const cfg = origGetConfiguration(section, scope);
			if (section !== "dart")
				return cfg;
			return {
				get: <T>(key: string, defaultValue?: T): T => {
					const value = defaultValue === undefined ? cfg.get<T>(key) : cfg.get<T>(key, defaultValue);
					if (key === "analysisExcludedFolders" && Array.isArray(value))
						return [...value, relativeSettingExclusion, unnormalizedAbsoluteExclusion] as T;
					return value as T;
				},
				has: (key: string) => cfg.has(key),
				inspect: <T>(key: string) => cfg.inspect<T>(key),
				update: (key: string, value: unknown, configurationTarget?: vs.ConfigurationTarget | boolean | null, overrideInLanguage?: boolean) =>
					cfg.update(key, value, configurationTarget, overrideInLanguage),
			};
		});

		privateApi.clearCaches();
		await privateApi.testDiscoverer.ensureSuitesDiscovered();

		const excludedFolders = [...(privateApi.testDiscoverer.excludedFolders ?? [])];
		assert.equal(excludedFolders.some((f) => f.endsWith(`ignored_by_setting_slash${path.sep}`)), true, "Expected trailing separator on setting exclusion");
		assert.equal(excludedFolders.some((f) => f.endsWith(`ignored_by_analysis_options_slash${path.sep}`)), true, "Expected trailing separator on analysis_options exclusion");
		assert.equal(excludedFolders.includes(unnormalizedAbsoluteExclusion), true, "Expected unnormalized absolute exclusion");

		const results = makeTestTextTree();
		assert.equal(results.some((suite) => suite.includes("kept_test.dart")), true, "kept_test.dart was missing from the test list");
		assert.equal(results.some((suite) => suite.includes("ignored_by_setting_slash")), false, "ignored_by_setting_slash was in the test list");
		assert.equal(results.some((suite) => suite.includes("ignored_by_analysis_options_slash")), false, "ignored_by_analysis_options_slash was in the test list");
		assert.equal(results.some((suite) => suite.includes("ignored_by_absolute_path")), false, "ignored_by_absolute_path was in the test list");
	});

	it("handles create/delete of test files on disk", async () => {
		await privateApi.testDiscoverer.ensureSuitesDiscovered();

		const newFilename = "disk_create_test.dart";
		const newFilePath = path.join(fsPath(helloWorldTestFolder), newFilename);
		defer("Cleanup new", () => tryDelete(newFilePath));

		fs.writeFileSync(newFilePath, `
import "package:test/test.dart";

void main() => test("test inside ${newFilename}", () {});
			`);

		// Ensure the file shows up after it was created.
		await waitForResult(() => makeTestTextTree().some((s) => s.includes(newFilename)));

		// Ensure the test inside it shows up if the file is opened.
		await openFile(vs.Uri.file(newFilePath));
		await waitForResult(() => makeTestTextTree().some((s) => s.includes(`test inside ${newFilename}`)));

		// Ensure both disappear if the file is deleted.
		fs.unlinkSync(newFilePath);
		await waitForResult(() => !makeTestTextTree().some((s) => s.includes(newFilename)));
	});

	it("handles renaming of test files on disk", async () => {
		await privateApi.testDiscoverer.ensureSuitesDiscovered();

		const originalFilename = "disk_rename_original_test.dart";
		const originalFilePath = path.join(fsPath(helloWorldTestFolder), originalFilename);
		defer("Cleanup original", () => tryDelete(originalFilePath));

		const newFilename = "disk_rename_new_test.dart";
		const newFilePath = path.join(fsPath(helloWorldTestFolder), newFilename);
		defer("Cleanup new", () => tryDelete(newFilePath));

		fs.writeFileSync(originalFilePath, "");

		await waitForResult(() => makeTestTextTree().some((s) => s.includes(originalFilename)));

		fs.renameSync(originalFilePath, newFilePath);

		await waitForResult(() => !makeTestTextTree().some((s) => s.includes(originalFilename)));
		await waitForResult(() => makeTestTextTree().some((s) => s.includes(newFilename)));
	});

	it("handles renaming of test folders on disk", async () => {
		await privateApi.testDiscoverer.ensureSuitesDiscovered();

		const originalFoldername = "disk_rename_folder_original";
		const originalFolderPath = path.join(fsPath(helloWorldTestFolder), originalFoldername);
		const originalFilePath = path.join(originalFolderPath, "my_test.dart");
		defer("Cleanup original", () => tryDelete(originalFolderPath));

		const newFoldername = "disk_rename_folder_new";
		const newFolderPath = path.join(fsPath(helloWorldTestFolder), newFoldername);
		defer("Cleanup new", () => tryDelete(newFolderPath));

		fs.mkdirSync(originalFolderPath, { recursive: true });
		fs.writeFileSync(originalFilePath, "");

		await waitForResult(() => makeTestTextTree().some((s) => s.includes(path.join(originalFoldername, "my_test.dart"))));

		fs.renameSync(originalFolderPath, newFolderPath);

		await waitForResult(() => !makeTestTextTree().some((s) => s.includes(path.join(originalFoldername, "my_test.dart"))));
		await waitForResult(() => makeTestTextTree().some((s) => s.includes(path.join(newFoldername, "my_test.dart"))));
	});

	it("discovers tests if runTests is called with undefined include", async () => {
		preventTestSpawning();

		const request = new vs.TestRunRequest();
		const controller = privateApi.testController!;
		await controller.runTests(false, false, request, fakeCancellationToken);
		assert.ok(privateApi.testDiscoverer.testDiscoveryPerformed);
	});

	it("does not discover tests if runTests is called with a test", async () => {
		preventTestSpawning();

		const request = new vs.TestRunRequest([]);
		const controller = privateApi.testController!;
		await controller.runTests(false, false, request, fakeCancellationToken);
		assert.ok(!privateApi.testDiscoverer.testDiscoveryPerformed);
	});

	it("tags project nodes as runnable", async () => {
		await privateApi.testDiscoverer.ensureSuitesDiscovered();

		const projectNode = findProjectNode(fsPath(helloWorldExampleSubFolder));
		assert.ok(projectNode.tags.some((tag) => tag.id === "DartRunnableTest"));
	});

	it("does not launch duplicate test sessions when workspace folders are nested", async () => {
		// https://github.com/Dart-Code/Dart-Code/issues/6215
		await privateApi.testDiscoverer.ensureSuitesDiscovered();
		privateApi.clearCaches();
		defer("Clear project folder cache", () => privateApi.clearCaches());

		// Simulate a multi-root workspace that contains both the parent folder and the nested project folder.
		sb.stub(vs.workspace, "workspaceFolders").value([
			{ index: 0, name: "Hub", uri: helloWorldFolder },
			{ index: 1, name: "App", uri: helloWorldExampleSubFolder },
		]);

		const suiteNode = findSuiteNode(fsPath(helloWorldExampleSubFolderProjectTestFile));
		const configs = await captureTestDebugConfigurations(() => new vs.TestRunRequest([suiteNode]));

		assert.deepStrictEqual(
			configs.map((config) => path.basename(config.program!)),
			["project_test.dart"],
		);
	});

	it("does not run integration tests across multiple projects concurrently", async () => {
		// https://github.com/Dart-Code/Dart-Code/issues/6243
		const mainIntegrationFolder = path.join(fsPath(helloWorldFolder), "integration_test");
		const mainIntegrationTestFile = path.join(mainIntegrationFolder, "app_test.dart");
		defer("Cleanup main integration_test", () => tryDelete(mainIntegrationFolder));

		// `example` is a nested sub-project with its own pubspec.yaml.
		const exampleIntegrationFolder = path.join(fsPath(helloWorldExampleSubFolder), "integration_test");
		const exampleIntegrationTestFile = path.join(exampleIntegrationFolder, "app_test.dart");
		defer("Cleanup example integration_test", () => tryDelete(exampleIntegrationFolder));

		fs.mkdirSync(mainIntegrationFolder, { recursive: true });
		fs.writeFileSync(mainIntegrationTestFile, "");
		fs.mkdirSync(exampleIntegrationFolder, { recursive: true });
		fs.writeFileSync(exampleIntegrationTestFile, "");

		await privateApi.testDiscoverer.ensureSuitesDiscovered();

		let activeSessions = 0;
		let maxConcurrentSessions = 0;
		const startDebugging = sb.stub(vs.debug, "startDebugging").callsFake(async () => {
			activeSessions++;
			maxConcurrentSessions = Math.max(maxConcurrentSessions, activeSessions);
			// Yield briefly while this session is active so any concurrently-started session overlaps.
			await delay(50);
			activeSessions--;
			// Return false so `runTests` resolves immediately instead of waiting for `onDidTerminateDebugSession`.
			return false;
		});

		const mainSuiteNode = findSuiteNode(mainIntegrationTestFile);
		const exampleSuiteNode = findSuiteNode(exampleIntegrationTestFile);
		const controller = privateApi.testController!;
		await controller.runTests(false, false, new vs.TestRunRequest([mainSuiteNode, exampleSuiteNode]), fakeCancellationToken);

		assert.equal(startDebugging.callCount, 2);
		assert.equal(maxConcurrentSessions, 1);
	});

	it("shows a cancellable progress notification when running multiple test sessions", async () => {
		// https://github.com/Dart-Code/Dart-Code/issues/6246
		const mainIntegrationFolder = path.join(fsPath(helloWorldFolder), "integration_test");
		const mainIntegrationTestFile = path.join(mainIntegrationFolder, "app_test.dart");
		defer("Cleanup main integration_test", () => tryDelete(mainIntegrationFolder));

		const exampleIntegrationFolder = path.join(fsPath(helloWorldExampleSubFolder), "integration_test");
		const exampleIntegrationTestFile = path.join(exampleIntegrationFolder, "app_test.dart");
		defer("Cleanup example integration_test", () => tryDelete(exampleIntegrationFolder));

		fs.mkdirSync(mainIntegrationFolder, { recursive: true });
		fs.writeFileSync(mainIntegrationTestFile, "");
		fs.mkdirSync(exampleIntegrationFolder, { recursive: true });
		fs.writeFileSync(exampleIntegrationTestFile, "");

		await privateApi.testDiscoverer.ensureSuitesDiscovered();

		const progressCts = new vs.CancellationTokenSource();
		defer("Dispose progress cancellation token source", () => progressCts.dispose());
		const report = sb.stub();
		const withProgress = sb.stub(vs.window, "withProgress").callsFake(async (_options, task) => {
			await task({ report }, progressCts.token);
		});

		const { startDebugging, disconnectedSessionIds } = stubDebugSessionsWithCancellation(() => {
			// Cancel the progress notification while the first session is running.
			progressCts.cancel();
		});

		const mainSuiteNode = findSuiteNode(mainIntegrationTestFile);
		const exampleSuiteNode = findSuiteNode(exampleIntegrationTestFile);
		const controller = privateApi.testController!;
		await controller.runTests(false, false, new vs.TestRunRequest([mainSuiteNode, exampleSuiteNode]), fakeCancellationToken);

		assert.equal(withProgress.callCount, 1);
		assert.deepStrictEqual(withProgress.firstCall.args[0], {
			cancellable: true,
			location: vs.ProgressLocation.Notification,
			title: "Running",
		});
		assert.equal(report.callCount, 2);
		assert.ok(report.firstCall.calledWithExactly({ increment: undefined, message: "example Integration Tests... (1/2)" }));
		assert.ok(report.secondCall.calledWithExactly({ increment: 50, message: "example Integration Tests... (1/2)" }));
		assert.equal(disconnectedSessionIds.length, 1);
		assert.equal(startDebugging.stub.callCount, 1);
	});

	it("updates progress message and count accurately when concurrent sessions finish out of order", async () => {
		// https://github.com/Dart-Code/Dart-Code/issues/6246
		const mainIntegrationFolder = path.join(fsPath(helloWorldFolder), "integration_test");
		const mainIntegrationTestFile = path.join(mainIntegrationFolder, "app_test.dart");
		defer("Cleanup main integration_test", () => tryDelete(mainIntegrationFolder));

		// Second sub-project also named `example` to verify duplicate project folder basenames don't collide.
		const nestedParentFolder = path.join(fsPath(helloWorldFolder), "nested_pkg");
		const nestedExampleFolder = path.join(nestedParentFolder, "example");
		const nestedExamplePubspecFile = path.join(nestedExampleFolder, "pubspec.yaml");
		const nestedExampleTestFolder = path.join(nestedExampleFolder, "test");
		const nestedExampleTestFile = path.join(nestedExampleTestFolder, "app_test.dart");
		defer("Cleanup nested_pkg", () => tryDelete(nestedParentFolder));
		privateApi.clearCaches();
		defer("Clear project folder cache", () => privateApi.clearCaches());

		fs.mkdirSync(mainIntegrationFolder, { recursive: true });
		fs.writeFileSync(mainIntegrationTestFile, "");
		fs.mkdirSync(nestedExampleTestFolder, { recursive: true });
		fs.writeFileSync(nestedExamplePubspecFile, "name: nested_example\n");
		fs.writeFileSync(nestedExampleTestFile, "");

		await privateApi.testDiscoverer.ensureSuitesDiscovered();

		const progressCts = new vs.CancellationTokenSource();
		defer("Dispose progress cancellation token source", () => progressCts.dispose());
		const report = sb.stub();
		sb.stub(vs.window, "withProgress").callsFake(async (_options, task) => {
			await task({ report }, progressCts.token);
		});

		const didTerminateEmitter = new vs.EventEmitter<vs.DebugSession>();
		defer("Dispose terminate emitter", () => didTerminateEmitter.dispose());
		sb.stub(vs.debug, "onDidTerminateDebugSession").callsFake(didTerminateEmitter.event);

		let finishSecondBeforeFirst = true;
		let sessions: vs.DebugSession[] = [];
		// eslint-disable-next-line @typescript-eslint/require-await -- Keep exceptions async.
		sb.stub(vs.debug, "startDebugging").callsFake(async (_folder, launchConfig) => {
			const session = { configuration: launchConfig as vs.DebugConfiguration } as unknown as vs.DebugSession;
			sessions.push(session);
			if (sessions.length === 2) {
				setTimeout(() => {
					if (finishSecondBeforeFirst) {
						// Finish the second-started session (`hello_world Tests`) first, then the first-started (`example Tests`).
						didTerminateEmitter.fire(sessions[1]);
						didTerminateEmitter.fire(sessions[0]);
					} else {
						// Finish the first-started session (`example Tests`) first, then the second-started (`hello_world Tests`).
						didTerminateEmitter.fire(sessions[0]);
						didTerminateEmitter.fire(sessions[1]);
					}
				}, 0);
			} else if (sessions.length === 3) {
				// Sequential integration test session started after both non-integration sessions finished.
				setTimeout(() => didTerminateEmitter.fire(sessions[2]), 0);
			}
			return true;
		});

		const suiteNode1 = findSuiteNode(fsPath(helloWorldTestMainFile));
		const suiteNode2 = findSuiteNode(fsPath(helloWorldExampleSubFolderProjectTestFile));
		const integrationSuiteNode = findSuiteNode(mainIntegrationTestFile);
		const controller = privateApi.testController!;

		// Case 1: 2nd-started concurrent session finishes before 1st-started, followed by an integration test session.
		await controller.runTests(false, false, new vs.TestRunRequest([suiteNode1, suiteNode2, integrationSuiteNode]), fakeCancellationToken);

		assert.equal(report.callCount, 6);
		assert.ok(report.getCall(0).calledWithExactly({ increment: undefined, message: "example Tests... (1/3)" }));
		assert.ok(report.getCall(1).calledWithExactly({ increment: undefined, message: "example Tests (+ 1 others)... (1/3)" }));
		assert.ok(report.getCall(2).calledWithExactly({ increment: 100 / 3, message: "example Tests... (2/3)" }));
		assert.ok(report.getCall(3).calledWithExactly({ increment: 100 / 3, message: "example Tests... (2/3)" }));
		assert.ok(report.getCall(4).calledWithExactly({ increment: undefined, message: "hello_world Integration Tests... (3/3)" }));
		assert.ok(report.getCall(5).calledWithExactly({ increment: 100 / 3, message: "hello_world Integration Tests... (3/3)" }));

		// Case 2: 1st-started concurrent session finishes before 2nd-started.
		report.resetHistory();
		sessions = [];
		finishSecondBeforeFirst = false;
		await controller.runTests(false, false, new vs.TestRunRequest([suiteNode1, suiteNode2]), fakeCancellationToken);

		assert.equal(report.callCount, 4);
		assert.ok(report.getCall(0).calledWithExactly({ increment: undefined, message: "example Tests... (1/2)" }));
		assert.ok(report.getCall(1).calledWithExactly({ increment: undefined, message: "example Tests (+ 1 others)... (1/2)" }));
		assert.ok(report.getCall(2).calledWithExactly({ increment: 50, message: "hello_world Tests... (2/2)" }));
		assert.ok(report.getCall(3).calledWithExactly({ increment: 50, message: "hello_world Tests... (2/2)" }));

		// Case 3: Two projects with the same folder basename (`example`) do not collide in `activeProjects`.
		const nestedExampleSuiteNode = findSuiteNode(nestedExampleTestFile);
		report.resetHistory();
		sessions = [];
		await controller.runTests(false, false, new vs.TestRunRequest([suiteNode2, nestedExampleSuiteNode]), fakeCancellationToken);

		assert.equal(report.callCount, 4);
		assert.ok(report.getCall(0).calledWithExactly({ increment: undefined, message: "example Tests... (1/2)" }));
		assert.ok(report.getCall(1).calledWithExactly({ increment: undefined, message: "example Tests (+ 1 others)... (1/2)" }));
		assert.ok(report.getCall(2).calledWithExactly({ increment: 50, message: "example Tests... (2/2)" }));
		assert.ok(report.getCall(3).calledWithExactly({ increment: 50, message: "example Tests... (2/2)" }));
	});

	it("cancels active session and skips remaining integration test projects when token is cancelled in runAllTestsWithoutDebugging", async () => {
		// https://github.com/Dart-Code/Dart-Code/issues/6247
		const mainIntegrationFolder = path.join(fsPath(helloWorldFolder), "integration_test");
		const mainIntegrationTestFile = path.join(mainIntegrationFolder, "app_test.dart");
		defer("Cleanup main integration_test", () => tryDelete(mainIntegrationFolder));

		const exampleIntegrationFolder = path.join(fsPath(helloWorldExampleSubFolder), "integration_test");
		const exampleIntegrationTestFile = path.join(exampleIntegrationFolder, "app_test.dart");
		defer("Cleanup example integration_test", () => tryDelete(exampleIntegrationFolder));

		fs.mkdirSync(mainIntegrationFolder, { recursive: true });
		fs.writeFileSync(mainIntegrationTestFile, "");
		fs.mkdirSync(exampleIntegrationFolder, { recursive: true });
		fs.writeFileSync(exampleIntegrationTestFile, "");

		await privateApi.testDiscoverer.ensureSuitesDiscovered();

		const { startDebugging, disconnectedSessionIds } = stubDebugSessionsWithCancellation((_session, tokenSource) => {
			tokenSource.cancel();
		});

		const mainSuiteNode = findSuiteNode(mainIntegrationTestFile);
		const exampleSuiteNode = findSuiteNode(exampleIntegrationTestFile);
		const controller = privateApi.testController!;
		await controller.runTests(false, false, new vs.TestRunRequest([mainSuiteNode, exampleSuiteNode]), startDebugging.tokenSource.token);

		assert.equal(startDebugging.stub.callCount, 1);
		assert.equal(disconnectedSessionIds.length, 1);
	});

	it("excludes test_driver suites from bulk runs unless explicitly targeted", async () => {
		const testDriverFolder = path.join(fsPath(helloWorldFolder), "test_driver");
		const testDriverTestFile = path.join(testDriverFolder, "app_test.dart");
		defer("Cleanup test_driver", () => tryDelete(testDriverFolder));

		fs.mkdirSync(testDriverFolder, { recursive: true });
		fs.writeFileSync(testDriverTestFile, "");

		await privateApi.testDiscoverer.ensureSuitesDiscovered();

		const didTerminateEmitter = new vs.EventEmitter<vs.DebugSession>();
		defer("Dispose terminate emitter", () => didTerminateEmitter.dispose());
		sb.stub(vs.debug, "onDidTerminateDebugSession").callsFake(didTerminateEmitter.event);

		const launchConfigs: vs.DebugConfiguration[] = [];
		// eslint-disable-next-line @typescript-eslint/require-await -- Keep exceptions async.
		sb.stub(vs.debug, "startDebugging").callsFake(async (_folder, launchConfig) => {
			assert.notEqual(typeof launchConfig, "string");
			if (typeof launchConfig !== "string")
				launchConfigs.push(launchConfig);
			const session = { configuration: launchConfig } as unknown as vs.DebugSession;
			setTimeout(() => didTerminateEmitter.fire(session), 0);
			return true;
		});

		const controller = privateApi.testController!;
		const driverSuiteNode = findSuiteNode(testDriverTestFile);
		const mainSuiteNode = findSuiteNode(fsPath(helloWorldTestMainFile));

		// Case 1: Run All excludes test_driver/.
		await controller.runTests(false, false, new vs.TestRunRequest(), fakeCancellationToken);
		const helloWorldConfig = launchConfigs.find((c) => c.cwd === fsPath(helloWorldFolder));
		assert.ok(helloWorldConfig);
		assert.equal(helloWorldConfig.program, path.join(fsPath(helloWorldFolder), "test"));
		assert.deepStrictEqual(helloWorldConfig.args, []);

		// Case 2: Mixed batch excludes test_driver/ even when passed first.
		launchConfigs.length = 0;
		await controller.runTests(false, false, new vs.TestRunRequest([driverSuiteNode, mainSuiteNode]), fakeCancellationToken);
		assert.equal(launchConfigs.length, 1);
		assert.equal(launchConfigs[0].program, fsPath(helloWorldTestMainFile));
		assert.deepStrictEqual(launchConfigs[0].args, []);

		// Case 3: Explicitly targeting only test_driver/ still runs it.
		launchConfigs.length = 0;
		await controller.runTests(false, false, new vs.TestRunRequest([driverSuiteNode]), fakeCancellationToken);
		assert.equal(launchConfigs.length, 1);
		assert.equal(launchConfigs[0].program, testDriverTestFile);
		assert.deepStrictEqual(launchConfigs[0].args, []);
	});

	it("cancels single-suite test run when TestRunRequest token is cancelled", async () => {
		// https://github.com/Dart-Code/Dart-Code/issues/6247
		await privateApi.testDiscoverer.ensureSuitesDiscovered();

		const { startDebugging, disconnectedSessionIds } = stubDebugSessionsWithCancellation((_session, tokenSource) => {
			tokenSource.cancel();
		});

		const suiteNode = findSuiteNode(fsPath(helloWorldTestMainFile));
		const controller = privateApi.testController!;
		// Use debug=true so we take the single-suite path rather than runAllTestsWithoutDebugging.
		await controller.runTests(true, false, new vs.TestRunRequest([suiteNode]), startDebugging.tokenSource.token);

		assert.equal(startDebugging.stub.callCount, 1);
		assert.equal(disconnectedSessionIds.length, 1);
	});

	it("cancels multi-suite test run and skips remaining suites when TestRunRequest token is cancelled", async () => {
		// https://github.com/Dart-Code/Dart-Code/issues/6247
		await privateApi.testDiscoverer.ensureSuitesDiscovered();

		const progressCts = new vs.CancellationTokenSource();
		defer("Dispose progress cancellation token source", () => progressCts.dispose());
		const report = sb.stub();
		sb.stub(vs.window, "withProgress").callsFake(async (_options, task) => {
			await task({ report }, progressCts.token);
		});

		const { startDebugging, disconnectedSessionIds } = stubDebugSessionsWithCancellation((_session, tokenSource) => {
			tokenSource.cancel();
		});

		const suiteNode1 = findSuiteNode(fsPath(helloWorldTestMainFile));
		const suiteNode2 = findSuiteNode(fsPath(helloWorldExampleSubFolderProjectTestFile));
		const controller = privateApi.testController!;
		// Use debug=true with two suites so we take the multi-suite withProgress path.
		await controller.runTests(true, false, new vs.TestRunRequest([suiteNode1, suiteNode2]), startDebugging.tokenSource.token);

		assert.equal(startDebugging.stub.callCount, 1);
		assert.equal(disconnectedSessionIds.length, 1);
		assert.equal(report.callCount, 2);
		assert.ok(report.firstCall.calledWithExactly({ message: "basic_test.dart... (1/2)" }));
		assert.ok(report.secondCall.calledWithExactly({ increment: 50, message: "basic_test.dart... (1/2)" }));
	});

	it("disconnects session if token is cancelled before onDidStartDebugSession fires and does not start if already cancelled", async () => {
		// https://github.com/Dart-Code/Dart-Code/issues/6247
		await privateApi.testDiscoverer.ensureSuitesDiscovered();

		const { startDebugging, disconnectedSessionIds } = stubDebugSessionsWithCancellation((_session, tokenSource) => {
			tokenSource.cancel();
		}, { cancelBeforeSessionStartEvent: true });

		const suiteNode = findSuiteNode(fsPath(helloWorldTestMainFile));
		const controller = privateApi.testController!;
		await controller.runTests(true, false, new vs.TestRunRequest([suiteNode]), startDebugging.tokenSource.token);

		assert.equal(startDebugging.stub.callCount, 1);
		assert.equal(disconnectedSessionIds.length, 1);

		// Calling again with an already-cancelled token should not invoke startDebugging at all.
		await controller.runTests(true, false, new vs.TestRunRequest([suiteNode]), startDebugging.tokenSource.token);
		assert.equal(startDebugging.stub.callCount, 1);
	});

	describe("exclusions", () => {
		function createExclusionRunHarness() {
			const controller = privateApi.testController!;
			const createTestRunOriginal = controller.controller.createTestRun.bind(controller.controller);
			const enqueuedItems: vs.TestItem[] = [];
			sb.stub(controller.controller, "createTestRun").callsFake((...args: Parameters<typeof controller.controller.createTestRun>) => {
				const run = createTestRunOriginal(...args);
				const enqueuedOriginal = run.enqueued.bind(run);
				sb.stub(run, "enqueued").callsFake((item: vs.TestItem) => {
					enqueuedItems.push(item);
					enqueuedOriginal(item);
				});
				return run;
			});

			const startDebugging = sb.stub(vs.debug, "startDebugging").resolves(false);
			const showErrorMessage = sb.stub(vs.window, "showErrorMessage").resolves(undefined);

			return {
				async run(debug: boolean, includeCoverage: boolean, request: vs.TestRunRequest) {
					enqueuedItems.length = 0;
					startDebugging.resetHistory();
					showErrorMessage.resetHistory();
					await controller.runTests(debug, includeCoverage, request, fakeCancellationToken);
					return {
						configs: startDebugging.getCalls().map((call) => call.args[1] as vs.DebugConfiguration & DartVsCodeLaunchArgs),
						enqueuedItems: [...enqueuedItems],
						showErrorMessageCalled: showErrorMessage.called,
					};
				},
			};
		}

		async function prepareBrokenSuite() {
			await privateApi.testDiscoverer.ensureSuitesDiscovered();
			const editor = await openFile(helloWorldTestBrokenFile);
			await getExpectedOutline(editor.document);
			privateApi.testDiscoverer.forceUpdate(helloWorldTestBrokenFile);

			const brokenPath = fsPath(helloWorldTestBrokenFile);
			const suiteItem = findSuiteNode(brokenPath);
			const groupItem = suiteItem.children.get(`GROUP:${brokenPath}:might fail`)!;
			const todayItem = groupItem.children.get(`TEST:${brokenPath}:might fail today`)!;
			const notTodayItem = groupItem.children.get(`TEST:${brokenPath}:might fail not today`)!;
			return { brokenPath, groupItem, notTodayItem, suiteItem, todayItem };
		}

		function getLaunchedPaths(config: vs.DebugConfiguration & DartVsCodeLaunchArgs): string[] {
			const cwd = config.cwd;
			const rawPaths = [config.program!, ...(config.args ?? [])];
			return rawPaths.map((p) => (cwd && !path.isAbsolute(p) ? path.join(cwd, p) : p));
		}

		it("excludes hidden suite from Run All and Debug All while keeping unaffected projects on the fast path", async () => {
			await privateApi.testDiscoverer.ensureSuitesDiscovered();
			const brokenPath = fsPath(helloWorldTestBrokenFile);
			const brokenSuiteItem = findSuiteNode(brokenPath);

			const harness = createExclusionRunHarness();
			const { configs, enqueuedItems, showErrorMessageCalled } = await harness.run(
				false,
				false,
				new vs.TestRunRequest(undefined, [brokenSuiteItem]),
			);

			assert.equal(showErrorMessageCalled, false);
			assert.equal(enqueuedItems.includes(brokenSuiteItem), false);

			const helloWorldConfig = configs.find((c) => c.cwd === fsPath(helloWorldFolder));
			const exampleConfig = configs.find((c) => c.cwd === fsPath(helloWorldExampleSubFolder));
			assert.ok(helloWorldConfig, "Expected hello_world fast-path session");
			assert.ok(exampleConfig, "Expected example fast-path session");

			const helloWorldLaunched = getLaunchedPaths(helloWorldConfig);
			assert.equal(helloWorldLaunched.includes(brokenPath), false, "Excluded suite must not be launched");
			assert.equal(helloWorldLaunched.includes(fsPath(helloWorldTestMainFile)), true);
			// Unaffected project still collapses to its top-level `test` folder.
			assert.deepStrictEqual(exampleConfig.program, path.join(fsPath(helloWorldExampleSubFolder), "test"));
			assert.deepStrictEqual(exampleConfig.args, []);

			// Debug All (debug=true) also omits the excluded suite.
			const { configs: debugConfigs } = await harness.run(true, false, new vs.TestRunRequest(undefined, [brokenSuiteItem]));
			const debugPrograms = debugConfigs.map((c) => c.program);
			assert.equal(debugPrograms.includes(brokenPath), false);
			assert.equal(debugPrograms.includes(fsPath(helloWorldTestMainFile)), true);
			assert.equal(debugPrograms.includes(fsPath(helloWorldExampleSubFolderProjectTestFile)), true);
		});

		it("excludes hidden project and workspace folder items", async () => {
			await privateApi.testDiscoverer.ensureSuitesDiscovered();
			const exampleProjectItem = findProjectNode(fsPath(helloWorldExampleSubFolder));
			const exampleSuitePath = fsPath(helloWorldExampleSubFolderProjectTestFile);

			const harness = createExclusionRunHarness();
			const { configs } = await harness.run(false, false, new vs.TestRunRequest(undefined, [exampleProjectItem]));
			assert.equal(configs.length, 1);
			assert.equal(configs[0].cwd, fsPath(helloWorldFolder));
			assert.equal(configs.some((c) => getLaunchedPaths(c).includes(exampleSuitePath)), false);

			// Multi-root WorkspaceFolderNode containing a nested ProjectNode and an excluded child suite.
			await clearTestTree();
			privateApi.clearCaches();
			defer("Clear project folder cache", () => privateApi.clearCaches());

			const extraRoot = path.join(fsPath(helloWorldFolder), "extra_ws_root");
			const extraRootUri = vs.Uri.file(extraRoot);
			sb.stub(vs.workspace, "workspaceFolders").value([
				{ index: 0, name: "Hub", uri: helloWorldFolder },
				{ index: 1, name: "Extra", uri: extraRootUri },
			]);
			const originalGetWorkspaceFolder = vs.workspace.getWorkspaceFolder.bind(vs.workspace);
			sb.stub(vs.workspace, "getWorkspaceFolder").callsFake((uri: vs.Uri) =>
				fsPath(uri) === fsPath(helloWorldExampleSubFolder)
					? { index: 0, name: "Hub", uri: helloWorldFolder }
					: originalGetWorkspaceFolder(uri),
			);

			const model = privateApi.testModel;
			const exampleSuite1Path = fsPath(helloWorldExampleSubFolderProjectTestFile);
			const exampleSuite2Path = path.join(fsPath(helloWorldExampleSubFolder), "test", "second_test.dart");
			model.suiteDiscovered("wf1", exampleSuite1Path);
			model.suiteDiscovered("wf2", exampleSuite2Path);

			const wfItem = privateApi.testController!.controller.items.get(`WF:${fsPath(helloWorldFolder)}`)!;
			assert.ok(wfItem, "Expected WorkspaceFolderNode in multi-root workspace");
			const excludedSuiteItem = findSuiteNode(exampleSuite2Path);

			const { configs: wfConfigs } = await harness.run(false, false, new vs.TestRunRequest([wfItem], [excludedSuiteItem]));
			assert.equal(wfConfigs.length, 1);
			assert.deepStrictEqual(getLaunchedPaths(wfConfigs[0]), [exampleSuite1Path]);
		});

		it("keeps unaffected suites on the fast path during Run All when a single TestNode is excluded", async () => {
			const { brokenPath, notTodayItem, todayItem } = await prepareBrokenSuite();
			const harness = createExclusionRunHarness();

			const { configs, enqueuedItems, showErrorMessageCalled } = await harness.run(
				false,
				false,
				new vs.TestRunRequest(undefined, [todayItem]),
			);

			assert.equal(showErrorMessageCalled, false);
			assert.equal(enqueuedItems.includes(todayItem), false);
			assert.equal(enqueuedItems.includes(notTodayItem), true);

			// Unaffected suites in hello_world and example still use the fast path, without running broken_test unfiltered.
			const helloWorldFastPath = configs.find((c) => c.cwd === fsPath(helloWorldFolder) && c.program !== brokenPath);
			const exampleFastPath = configs.find((c) => c.cwd === fsPath(helloWorldExampleSubFolder));
			const brokenPerSuite = configs.find((c) => c.program === brokenPath);
			assert.ok(helloWorldFastPath, "Expected unaffected hello_world suites to stay on fast path");
			assert.ok(exampleFastPath, "Expected unaffected example project to stay on fast path");
			assert.ok(brokenPerSuite, "Expected partially-excluded suite to run via per-suite path");

			assert.equal(getLaunchedPaths(helloWorldFastPath).includes(brokenPath), false);
			assert.deepStrictEqual(exampleFastPath.program, path.join(fsPath(helloWorldExampleSubFolder), "test"));
			assert.deepStrictEqual(brokenPerSuite.toolArgs, ["--name", "^might fail not today( \\(variant: .*\\))?$"]);
		});

		it("suppresses prompts on both fast-path and per-suite sessions in a split 2-suite run", async () => {
			const { brokenPath, suiteItem, todayItem } = await prepareBrokenSuite();
			const mainPath = fsPath(helloWorldTestMainFile);
			const mainSuiteItem = findSuiteNode(mainPath);
			const harness = createExclusionRunHarness();

			const { configs } = await harness.run(false, false, new vs.TestRunRequest([mainSuiteItem, suiteItem], [todayItem]));
			assert.equal(configs.length, 2);
			const fastPathConfig = configs.find((c) => c.program === mainPath);
			const perSuiteConfig = configs.find((c) => c.program === brokenPath);
			assert.ok(fastPathConfig);
			assert.ok(perSuiteConfig);
			assert.equal(fastPathConfig.suppressPromptsForBatch, true);
			assert.equal(perSuiteConfig.suppressPromptsForBatch, true);
		});

		it("does not launch test_driver suites when exclusions remove or split non-test_driver suites", async () => {
			const testDriverFolder = path.join(fsPath(helloWorldFolder), "test_driver");
			const testDriverTestFile = path.join(testDriverFolder, "app_test.dart");
			defer("Cleanup test_driver", () => tryDelete(testDriverFolder));
			fs.mkdirSync(testDriverFolder, { recursive: true });
			fs.writeFileSync(testDriverTestFile, "");

			const { brokenPath, notTodayItem, suiteItem, todayItem } = await prepareBrokenSuite();
			const driverSuiteItem = findSuiteNode(testDriverTestFile);
			const projectItem = findProjectNode(fsPath(helloWorldFolder));
			const harness = createExclusionRunHarness();

			// Whole-suite exclusion removing the only other explicitly included suite.
			const { configs: excludedConfigs, showErrorMessageCalled: excludedError } = await harness.run(
				false,
				false,
				new vs.TestRunRequest([driverSuiteItem, suiteItem], [suiteItem]),
			);
			assert.deepStrictEqual(excludedConfigs, []);
			assert.equal(excludedError, false);

			// Mixed split-run leaving test_driver as the only whole suite alongside a per-suite test.
			const { configs: splitConfigs, enqueuedItems: splitEnqueued, showErrorMessageCalled: splitError } = await harness.run(
				false,
				false,
				new vs.TestRunRequest([driverSuiteItem, suiteItem], [todayItem]),
			);
			assert.equal(splitError, false);
			assert.equal(splitEnqueued.includes(notTodayItem), true);
			assert.equal(splitConfigs.length, 1);
			assert.equal(splitConfigs[0].program, brokenPath);
			assert.equal(splitConfigs[0].suppressPromptsForBatch, undefined);

			// Running the project node with a test excluded never promotes test_driver into the fast path.
			const { configs: projectConfigs, showErrorMessageCalled: projectError } = await harness.run(
				false,
				false,
				new vs.TestRunRequest([projectItem], [todayItem]),
			);
			assert.equal(projectError, false);
			assert.equal(projectConfigs.some((c) => getLaunchedPaths(c).includes(testDriverTestFile)), false);
			assert.equal(projectConfigs.some((c) => c.program === brokenPath), true);
		});

		it("excludes child suites, groups, and tests when running Project, Suite, or Group nodes (Run, Debug, Coverage)", async () => {
			const { brokenPath, groupItem, notTodayItem, suiteItem, todayItem } = await prepareBrokenSuite();
			const harness = createExclusionRunHarness();

			// ProjectNode with excluded SuiteNode.
			const projectItem = findProjectNode(fsPath(helloWorldFolder));
			const { configs: projectConfigs } = await harness.run(false, false, new vs.TestRunRequest([projectItem], [suiteItem]));
			assert.equal(projectConfigs.some((c) => getLaunchedPaths(c).includes(brokenPath)), false);
			assert.equal(projectConfigs.some((c) => getLaunchedPaths(c).includes(fsPath(helloWorldTestMainFile))), true);

			// SuiteNode with excluded TestNode (Run, Debug, and Run with Coverage).
			for (const [debug, includeCoverage] of [[false, false], [true, false], [false, true]] as const) {
				const { configs, enqueuedItems } = await harness.run(debug, includeCoverage, new vs.TestRunRequest([suiteItem], [todayItem]));
				assert.equal(enqueuedItems.includes(todayItem), false);
				assert.equal(enqueuedItems.includes(notTodayItem), true);
				assert.equal(configs.length, 1);
				assert.equal(configs[0].program, brokenPath);
				assert.equal(configs[0].noDebug, !debug);
				assert.ok(configs[0].toolArgs?.includes("--name"));
				assert.ok(configs[0].toolArgs?.includes("^might fail not today( \\(variant: .*\\))?$"));
				assert.equal(configs[0].toolArgs?.includes("--run-skipped"), false);
				if (includeCoverage)
					assert.ok(configs[0].toolArgs?.includes("--branch-coverage"));
			}

			// GroupNode with excluded child TestNode.
			const { configs: groupConfigs } = await harness.run(false, false, new vs.TestRunRequest([groupItem], [todayItem]));
			assert.equal(groupConfigs.length, 1);
			assert.deepStrictEqual(groupConfigs[0].toolArgs, ["--name", "^might fail not today( \\(variant: .*\\))?$"]);
		});

		it("omits synthetic nodes and does not pass --run-skipped when container expansion leaves one test", async () => {
			await privateApi.testDiscoverer.ensureSuitesDiscovered();
			const suitePath = fsPath(helloWorldTestSelective1File);
			const model = privateApi.testModel;
			model.suiteDiscovered("synthetic_exclusion", suitePath);
			model.testDiscovered("synthetic_exclusion", suitePath, TestSource.Result, 1, "(setUpAll)", undefined, suitePath, undefined, undefined, false);
			model.testDiscovered("synthetic_exclusion", suitePath, TestSource.Result, 2, "kept test", undefined, suitePath, undefined, undefined, false);
			model.testDone("synthetic_exclusion", suitePath, 2, "skipped", undefined);
			model.testDiscovered("synthetic_exclusion", suitePath, TestSource.Result, 3, "hidden test", undefined, suitePath, undefined, undefined, false);
			// Also add a failed (loading) node to verify synthetic loading items are skipped during expansion.
			const loadingNode = model.testDiscovered("synthetic_exclusion", suitePath, TestSource.Result, 4, suiteLoadTestName, undefined, suitePath, undefined, undefined, false);
			loadingNode.status = TestStatus.Failed;
			model.updateNode({ node: loadingNode });

			const suiteItem = findSuiteNode(suitePath);
			const hiddenItem = suiteItem.children.get(`TEST:${suitePath}:hidden test`)!;
			const keptItem = suiteItem.children.get(`TEST:${suitePath}:kept test`)!;

			const harness = createExclusionRunHarness();
			const { configs, enqueuedItems } = await harness.run(false, false, new vs.TestRunRequest([suiteItem], [hiddenItem]));
			assert.deepStrictEqual(enqueuedItems, [keptItem]);
			assert.equal(configs.length, 1);
			assert.deepStrictEqual(configs[0].toolArgs, ["--name", "^kept test( \\(variant: .*\\))?$"]);
			assert.equal(configs[0].toolArgs?.includes("--run-skipped"), false);

			// Running the single TestNode directly still enables --run-skipped.
			const { configs: directConfigs } = await harness.run(false, false, new vs.TestRunRequest([keptItem]));
			assert.equal(directConfigs.length, 1);
			assert.deepStrictEqual(directConfigs[0].toolArgs, ["--name", "^kept test( \\(variant: .*\\))?$", "--run-skipped"]);
		});

		it("excludes concrete runtime children under dynamic TestNodes and excluded GroupNodes", async () => {
			await privateApi.testDiscoverer.ensureSuitesDiscovered();
			const suitePath = fsPath(helloWorldTestSelective2File);
			const model = privateApi.testModel;
			model.groupDiscovered("dyn_excl", suitePath, TestSource.Outline, 1, "excluded group", undefined, suitePath, undefined);
			model.testDiscovered("dyn_excl", suitePath, TestSource.Outline, 2, "excluded group child", 1, suitePath, undefined, undefined);
			model.testDiscovered("dyn_excl", suitePath, TestSource.Outline, 3, "dyn $i", undefined, suitePath, undefined, undefined, false, [{ isDynamic: true, name: "dyn $i" }]);
			model.testDiscovered("dyn_excl", suitePath, TestSource.Result, 4, "dyn 0", undefined, suitePath, undefined, undefined, true);
			model.testDone("dyn_excl", suitePath, 4, "success", undefined);
			model.testDiscovered("dyn_excl", suitePath, TestSource.Result, 5, "dyn 1", undefined, suitePath, undefined, undefined, true);
			model.testDone("dyn_excl", suitePath, 5, "skipped", undefined);

			const suiteItem = findSuiteNode(suitePath);
			const excludedGroupItem = suiteItem.children.get(`GROUP:${suitePath}:excluded group`)!;
			const dynParentItem = suiteItem.children.get(`TEST:${suitePath}:dyn $i`)!;
			const dyn0Item = dynParentItem.children.get(`TEST:${suitePath}:dyn 0`)!;
			const dyn1Item = dynParentItem.children.get(`TEST:${suitePath}:dyn 1`)!;

			const harness = createExclusionRunHarness();
			const { configs, enqueuedItems } = await harness.run(false, false, new vs.TestRunRequest([suiteItem], [excludedGroupItem, dyn0Item]));
			assert.deepStrictEqual(enqueuedItems, [dyn1Item]);
			assert.equal(configs.length, 1);
			assert.deepStrictEqual(configs[0].toolArgs, ["--name", "^dyn 1( \\(variant: .*\\))?$"]);

			// Narrowing a dynamic parent TestNode container directly around an exclusion also omits --run-skipped.
			const { configs: dynParentConfigs, enqueuedItems: dynParentEnqueued } = await harness.run(false, false, new vs.TestRunRequest([dynParentItem], [dyn0Item]));
			assert.deepStrictEqual(dynParentEnqueued, [dyn1Item]);
			assert.equal(dynParentConfigs.length, 1);
			assert.deepStrictEqual(dynParentConfigs[0].toolArgs, ["--name", "^dyn 1( \\(variant: .*\\))?$"]);

			// Running the dynamic parent TestNode directly without exclusions still enables --run-skipped.
			const { configs: directDynParentConfigs } = await harness.run(false, false, new vs.TestRunRequest([dynParentItem]));
			assert.equal(directDynParentConfigs.length, 1);
			assert.deepStrictEqual(directDynParentConfigs[0].toolArgs, ["--name", "^dyn .*( \\(variant: .*\\))?$", "--run-skipped"]);
		});

		it("does not launch or enqueue anything when all included items or ancestors are excluded", async () => {
			const { groupItem, notTodayItem, suiteItem, todayItem } = await prepareBrokenSuite();
			const harness = createExclusionRunHarness();

			const cases: Array<[string, () => vs.TestRunRequest]> = [
				["included item is directly excluded", () => new vs.TestRunRequest([suiteItem], [suiteItem])],
				["included test has an excluded ancestor group", () => new vs.TestRunRequest([todayItem], [groupItem])],
				["included test has an excluded ancestor suite", () => new vs.TestRunRequest([todayItem], [suiteItem])],
				["all child tests of an included suite are excluded", () => new vs.TestRunRequest([suiteItem], [todayItem, notTodayItem])],
				["all root items are excluded on Run All", () => {
					const roots: vs.TestItem[] = [];
					privateApi.testController!.controller.items.forEach((item) => roots.push(item));
					return new vs.TestRunRequest(undefined, roots);
				}],
			];

			for (const [label, createRequest] of cases) {
				const { configs, enqueuedItems, showErrorMessageCalled } = await harness.run(false, false, createRequest());
				assert.deepStrictEqual(enqueuedItems, [], `Expected no enqueued items when ${label}`);
				assert.deepStrictEqual(configs, [], `Expected no debug configs when ${label}`);
				assert.equal(showErrorMessageCalled, false, `Expected no error message when ${label}`);
			}
		});

		it("does not invoke runAllTestsWithoutDebugging or show an error on Debug All when no suites exist", async () => {
			sb.stub(privateApi.testDiscoverer, "ensureSuitesDiscovered").resolves();
			const executeCommand = sb.spy(vs.commands, "executeCommand");
			const harness = createExclusionRunHarness();

			const { configs, enqueuedItems, showErrorMessageCalled } = await harness.run(true, false, new vs.TestRunRequest());
			assert.deepStrictEqual(enqueuedItems, []);
			assert.deepStrictEqual(configs, []);
			assert.equal(showErrorMessageCalled, false);
			assert.equal(executeCommand.calledWith("_dart.runAllTestsWithoutDebugging"), false);
		});

		it("does not launch partially excluded suites when the batch progress notification is cancelled", async () => {
			const { brokenPath, todayItem } = await prepareBrokenSuite();

			const progressCts = new vs.CancellationTokenSource();
			const requestCts = new vs.CancellationTokenSource();
			defer("Dispose batch cancellation token sources", () => {
				progressCts.dispose();
				requestCts.dispose();
			});

			const report = sb.stub();
			sb.stub(vs.window, "withProgress").callsFake(async (_options, task) => {
				await task({ report }, progressCts.token);
			});

			const executeCommand = sb.spy(vs.commands, "executeCommand");
			const { startDebugging, disconnectedSessionIds } = stubDebugSessionsWithCancellation(() => {
				progressCts.cancel();
			});

			const controller = privateApi.testController!;
			await controller.runTests(false, false, new vs.TestRunRequest(undefined, [todayItem]), requestCts.token);

			assert.equal(progressCts.token.isCancellationRequested, true);
			assert.equal(requestCts.token.isCancellationRequested, false);
			assert.ok(startDebugging.stub.callCount >= 1);
			assert.equal(disconnectedSessionIds.length, startDebugging.stub.callCount);
			assert.equal(
				startDebugging.stub.getCalls().some((call) => (call.args[1] as vs.DebugConfiguration).program === brokenPath),
				false,
				"Partially excluded suite must not launch after batch cancellation",
			);

			const batchCall = executeCommand.getCalls().find((call) => call.args[0] === "_dart.runAllTestsWithoutDebugging");
			assert.ok(batchCall, "Expected _dart.runAllTestsWithoutDebugging to be invoked");
			assert.equal(await (batchCall.returnValue as Thenable<boolean>), true);
		});
	});

	function stubDebugSessionsWithCancellation(
		onSessionStarted: (session: vs.DebugSession, tokenSource: vs.CancellationTokenSource) => void,
		options?: { cancelBeforeSessionStartEvent?: boolean },
	) {
		const tokenSource = new vs.CancellationTokenSource();
		const didStartEmitter = new vs.EventEmitter<vs.DebugSession>();
		const didTerminateEmitter = new vs.EventEmitter<vs.DebugSession>();
		defer("Dispose cancellation test resources", () => {
			tokenSource.dispose();
			didStartEmitter.dispose();
			didTerminateEmitter.dispose();
		});

		sb.stub(vs.debug, "onDidStartDebugSession").callsFake(didStartEmitter.event);
		sb.stub(vs.debug, "onDidTerminateDebugSession").callsFake(didTerminateEmitter.event);

		const disconnectedSessionIds: string[] = [];
		// eslint-disable-next-line @typescript-eslint/require-await -- Keep exceptions async.
		const stub = sb.stub(vs.debug, "startDebugging").callsFake(async (_folder, launchConfig) => {
			const config = launchConfig as vs.DebugConfiguration;
			const session = {
				configuration: config,
				// eslint-disable-next-line @typescript-eslint/require-await -- Keep exceptions async.
				customRequest: async (command: string) => {
					if (command === "disconnect") {
						disconnectedSessionIds.push(config.dartCodeDebugSessionID as string);
						didTerminateEmitter.fire(session);
					}
				},
			} as unknown as vs.DebugSession;

			if (options?.cancelBeforeSessionStartEvent) {
				onSessionStarted(session, tokenSource);
				didStartEmitter.fire(session);
			} else {
				didStartEmitter.fire(session);
				onSessionStarted(session, tokenSource);
			}

			return true;
		});

		return { startDebugging: { stub, tokenSource }, disconnectedSessionIds };
	}

	function preventTestSpawning() {
		const executeCommand = sb.stub(vs.commands, "executeCommand").callThrough();
		executeCommand.withArgs("_dart.runAllTestsWithoutDebugging").resolves();
		executeCommand.withArgs("_dart.startDebuggingTestsFromVsTestController").resolves();
		executeCommand.withArgs("_dart.startWithoutDebuggingTestsFromVsTestController").resolves();
	}
});
