import { strict as assert } from "assert";
import { maxStackFrameMessageLength, parseStackFrame } from "../../../../extensions/dart/src/debug/stack_trace";

const texts = [
	"",
	// Dart
	"#0      List.[] ",
	"#1      main ",
	"#2      _startIsolate.<anonymous closure> ",
	"#345    _RawReceivePortImpl._handleMessage ",
	// Flutter
	"flutter:   Builder ",
	// Flutter web
	"[_firstBuild] ",
	"<fn> ",
];
const uris = [
	"dart:async/async.dart",
	"package:test_api/test.dart",
	"dart:isolate-patch/isolate_patch.dart",
	"package:foo/foo.dart",
	"package:flutter/src/scheduler/binding.dart",
	"file:///Users/danny/Dev/flutter_gallery/lib/pages/demo.dart",
	"file:///c:/Users/danny/Dev/flutter_gallery/lib/pages/demo.dart",
	"file://c:/Users/danny/Dev/flutter_gallery/lib/pages/demo.dart",
	// Flutter web
	"lib/_engine/engine/window.dart",
];
const lineNumber = 123;
const col = 45;

function getValidStackFrames(prefix: string, uri: string, withLineCol: boolean): string[] {
	const frames = withLineCol
		? [
			// Dart/Flutter
			`${prefix}(${uri}:${lineNumber}:${col})`,
			`${prefix}(${uri}:${lineNumber}:${col}))`, // This extra closing paren exists in Dart stacks 🤷‍♂️
			// Flutter web
			`${uri} ${lineNumber}:${col}        ${prefix}`,
		]
		: [
			// Dart/Flutter
			`${prefix}(${uri})`,
			`${prefix}(${uri}))`, // This extra closing paren exists in Dart stacks 🤷‍♂️
			// Flutter web
			`${uri}        ${prefix}`,
		];

	// Assertion failure
	if (!prefix) {
		if (withLineCol)
			frames.push(`'${uri}': Failed assertion: line ${lineNumber} pos ${col}: '!keyReservation.contains(key)': is not true.`);
		else
			frames.push(`'${uri}': Failed assertion: '!keyReservation.contains(key)': is not true.`);
	}

	return frames;
}

describe("stack trace parser", () => {
	it(`parses strings over ${maxStackFrameMessageLength} characters quickly`, () => {
		// Strings over 1000 characters skip the stack parsing regex.
		const token = " foo.dart";
		const largeString = "A".repeat(maxStackFrameMessageLength + 1 - token.length) + token;
		const startTime = Date.now();
		const result = parseStackFrame(largeString);
		const endTime = Date.now();
		const timeTakenMilliseconds = endTime - startTime;
		assert.equal(result, undefined);
		assert.ok(timeTakenMilliseconds < 50);
	});

	it(`parses strings of ${maxStackFrameMessageLength} characters quickly`, () => {
		// Strings of 1000 characters are run through the regex.
		const token = " foo.dart";
		const largeString = "A".repeat(maxStackFrameMessageLength - token.length) + token;
		const startTime = Date.now();
		const result = parseStackFrame(largeString);
		const endTime = Date.now();
		const timeTakenMilliseconds = endTime - startTime;
		assert.equal(result?.sourceUri, "foo.dart");
		assert.equal(result?.isStackFrame, true);
		assert.ok(timeTakenMilliseconds < 100, `Took ${timeTakenMilliseconds}ms to parse ${maxStackFrameMessageLength} character message`);
	});

	it(`retains URIs in the middle of lines`, () => {
		const line = "Launching lib/foo.dart on Chrome device";
		const result = parseStackFrame(line);
		assert.equal(result?.text, line);
	});

	describe("parses", () => {
		for (const text of texts) {
			for (const uri of uris) {
				for (const withLineCol of [true, false]) {
					const validStackFrames = getValidStackFrames(text, uri, withLineCol);
					for (const validStackFrame of validStackFrames) {
						it(validStackFrame, () => {
							const result = parseStackFrame(validStackFrame);
							assert.ok(result);
							const expectedText = withLineCol && text.trim() ? text.trim() : validStackFrame.trim();
							assert.equal(result.text, expectedText);
							assert.equal(result.sourceUri, uri);
							assert.equal(result.line, withLineCol ? lineNumber : undefined);
							assert.equal(result.col, withLineCol ? col : undefined);
						});
					}
				}
			}
		}
	});
});
