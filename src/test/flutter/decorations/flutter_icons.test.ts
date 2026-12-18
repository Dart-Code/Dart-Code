import { strict as assert } from "assert";
import * as sinon from "sinon";
import * as vs from "vscode";
import { ExtensionRestartReason } from "../../../shared/constants";
import { IconRangeComputerLsp } from "../../../shared/vscode/icon_range_computer";
import { activate, defer, getExpectedFlutterOutline, getPackages, privateApi, rangeOf, sb, setConfigForTest, setTestContent, waitForNextAnalysis, waitForResult } from "../../helpers";

describe("flutter_icon_decorations", () => {
	before("get packages", () => getPackages());
	beforeEach("activate", () => activate());

	function trackIconDecorationTypes() {
		const realCreateDecorationType = vs.window.createTextEditorDecorationType.bind(vs.window);
		const created: Array<{ iconPath: string; disposeSpy: sinon.SinonSpy }> = [];
		sb.stub(vs.window, "createTextEditorDecorationType").callsFake((options) => {
			const decorationType = realCreateDecorationType(options);
			if (!options.gutterIconPath)
				return decorationType;

			const disposeSpy = sb.spy();
			const wrapped: vs.TextEditorDecorationType = {
				key: decorationType.key,
				dispose: () => {
					disposeSpy();
					decorationType.dispose();
				},
			};
			created.push({
				iconPath: typeof options.gutterIconPath === "string" ? options.gutterIconPath : options.gutterIconPath.toString(),
				disposeSpy,
			});
			return wrapped;
		});
		return created;
	}

	it("locates the expected icons", async () => {
		await waitForNextAnalysis(() => setTestContent(`
import 'package:flutter/material.dart';
import 'package:flutter/cupertino.dart' show CupertinoIcons;

var btn1 = RaisedButton.icon(
  icon: const Icon(Icons.add, size: 16.0),
  label: const Text('BUTTON TEXT'),
  onPressed: () {},
);

var btn2 = RaisedButton.icon(
  icon: const Icon(CupertinoIcons.battery_75_percent, size: 16.0),
  label: const Text('BUTTON TEXT'),
  onPressed: () {},
);
		`));

		const outline = await getExpectedFlutterOutline();
		const results = new IconRangeComputerLsp(privateApi.logger).compute(outline);

		assert.ok(results);
		assert.deepStrictEqual(Object.keys(results), ["material/add", "cupertino/battery_75_percent"]);
		assert.equal(results["material/add"].length, 1);
		assert.ok(results["material/add"][0].isEqual(rangeOf("|Icons.add|")));
		assert.equal(results["cupertino/battery_75_percent"].length, 1);
		assert.ok(results["cupertino/battery_75_percent"][0].isEqual(rangeOf("|CupertinoIcons.battery_75_percent|")));
	});

	it("disposes icon decoration types across extension reloads", async () => {
		const created = trackIconDecorationTypes();

		// Reload once so the active FlutterIconDecorations instance uses our stubbed createTextEditorDecorationType.
		await vs.commands.executeCommand("_dart.reloadExtension", ExtensionRestartReason.Test);
		await activate();

		await waitForNextAnalysis(() => setTestContent(`
import 'package:flutter/material.dart';
import 'package:flutter/cupertino.dart' show CupertinoIcons;

var btn1 = ElevatedButton.icon(
  icon: const Icon(Icons.add, size: 16.0),
  label: const Text('BUTTON TEXT'),
  onPressed: () {},
);

var btn2 = ElevatedButton.icon(
  icon: const Icon(CupertinoIcons.battery_75_percent, size: 16.0),
  label: const Text('BUTTON TEXT'),
  onPressed: () {},
);
		`));
		await getExpectedFlutterOutline();

		await waitForResult(
			() => created.some((d) => d.iconPath.includes("material/add"))
				&& created.some((d) => d.iconPath.includes("cupertino/battery_75_percent")),
			"Wait for icon decoration types to be created",
		);
		const firstRunDecorations = [...created];
		for (const d of firstRunDecorations)
			assert.equal(d.disposeSpy.callCount, 0);

		// Reload while flutterGutterIcons remains enabled: pre-reload decoration types must be
		// disposed and new ones created once analysis completes for the open editor.
		await vs.commands.executeCommand("_dart.reloadExtension", ExtensionRestartReason.Test);
		await privateApi.initialAnalysis;
		await privateApi.currentAnalysis();

		for (const d of firstRunDecorations)
			assert.equal(d.disposeSpy.calledOnce, true);

		await waitForResult(
			() => created.filter((d) => d.iconPath.includes("material/add")).length === 2
				&& created.filter((d) => d.iconPath.includes("cupertino/battery_75_percent")).length === 2,
			"Wait for icon decoration types to be recreated after reload",
		);
		const secondRunDecorations = created.slice(firstRunDecorations.length);
		for (const d of secondRunDecorations)
			assert.equal(d.disposeSpy.callCount, 0);

		// Disable flutterGutterIcons and reload: all existing icon decoration types must be
		// disposed and none recreated. Register the reload defer before setConfigForTest so LIFO
		// restores the setting first and then reloads.
		defer("Reload extension after restoring flutterGutterIcons", () => vs.commands.executeCommand("_dart.reloadExtension", ExtensionRestartReason.Test));
		await setConfigForTest("dart", "flutterGutterIcons", false);
		await vs.commands.executeCommand("_dart.reloadExtension", ExtensionRestartReason.Test);
		await privateApi.initialAnalysis;
		await privateApi.currentAnalysis();

		for (const d of secondRunDecorations)
			assert.equal(d.disposeSpy.calledOnce, true);
		assert.equal(created.length, firstRunDecorations.length + secondRunDecorations.length);
	});
});
