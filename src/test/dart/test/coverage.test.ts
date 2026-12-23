import { strict as assert } from "assert";
import * as fs from "fs";
import * as path from "path";
import { CoverageParser } from "../../../shared/test/coverage";
import { activate, defer, getRandomTempFolder, privateApi, sb, tryDelete } from "../../helpers";

describe("coverage", () => {
	beforeEach("activate", () => activate());

	it("parses line and branch data correctly", () => {
		const content = `
SF:lib\\main.dart
DA:1,1
# include a dupe with a zero to ensure that doesn't trip is up
DA:1,0
DA:2,2
DA:3,3
DA:4,0
DA:5,0
# Fake numbers because we can't use these for Dart because they exclude "branch lines"
LF:100
LH:1000
BRDA:1,0,0,0
BRDA:2,0,0,0
BRDA:4,0,0,0
BRDA:5,0,0,1
BRDA:6,0,0,0
BRDA:7,0,0,1
BRDA:8,0,0,2
end_of_record
SF:lib\\main2.dart
DA:4,0
end_of_record
		`.trim();

		const parser = new CoverageParser(privateApi.logger);
		const results = parser.parseLcovContent(content);

		assert.equal(results.length, 2);
		const result1 = results[0];
		const result2 = results[1];

		assert.equal(result1.sourceFilePath, "lib\\main.dart");
		assert.deepStrictEqual(result1.coverableLines, new Set<number>([1, 2, 3, 4, 5, 6, 7, 8]));
		assert.deepStrictEqual(result1.coveredLines, new Set<number>([1, 2, 3, 5, 7, 8]));

		assert.equal(result2.sourceFilePath, "lib\\main2.dart");
		assert.deepStrictEqual(result2.coverableLines, new Set<number>([4]));
		assert.deepStrictEqual(result2.coveredLines, new Set<number>([]));
	});

	it("handles absolute Windows file paths with colons after drive letters", () => {
		const content = `
SF:C:\\lib\\main.dart
DA:1,1
end_of_record
		`.trim();

		const parser = new CoverageParser(privateApi.logger);
		const results = parser.parseLcovContent(content);

		assert.equal(results.length, 1);
		const result1 = results[0];

		assert.equal(result1.sourceFilePath, "C:\\lib\\main.dart");
	});

	it("reads and parses an LCOV file from disk", () => {
		const tempFolder = getRandomTempFolder();
		defer("delete temp folder", () => tryDelete(tempFolder));
		const lcovPath = path.join(tempFolder, "lcov.info");
		fs.writeFileSync(lcovPath, "SF:lib/main.dart\nDA:1,1\nend_of_record\n");

		const loggerError = sb.spy(privateApi.logger, "error");
		const parser = new CoverageParser(privateApi.logger);
		const results = parser.parseLcovFile(lcovPath);

		assert.equal(loggerError.notCalled, true);
		assert.equal(results.length, 1);
		assert.equal(results[0].sourceFilePath, "lib/main.dart");
		assert.deepStrictEqual(results[0].coverableLines, new Set<number>([1]));
		assert.deepStrictEqual(results[0].coveredLines, new Set<number>([1]));
	});

	it("logs an error and returns empty results when reading a missing LCOV file", () => {
		const tempFolder = getRandomTempFolder();
		defer("delete temp folder", () => tryDelete(tempFolder));
		const missingPath = path.join(tempFolder, "missing.info");

		const loggerError = sb.spy(privateApi.logger, "error");
		const parser = new CoverageParser(privateApi.logger);
		const results = parser.parseLcovFile(missingPath);

		assert.deepStrictEqual(results, []);
		assert.equal(loggerError.calledOnce, true);
		const message = String(loggerError.firstCall.args[0]);
		assert.ok(message.startsWith(`Failed to read expected coverage file "${missingPath}": `), message);
	});

	it("ignores TN test name lines, unknown fields, and CRLF line endings", () => {
		const content = [
			"TN:my_test",
			"SF:lib/main.dart",
			"FNF:1",
			"DA:1,1,checksum",
			"BRDA:2,0,0,-",
			"BRDA:3,0,0,1",
			"end_of_record",
			"SF:lib/other.dart",
			"DA:4,0",
			"end_of_record",
			"",
		].join("\r\n");

		const loggerError = sb.spy(privateApi.logger, "error");
		const parser = new CoverageParser(privateApi.logger);
		const results = parser.parseLcovContent(content);

		assert.equal(loggerError.notCalled, true);
		assert.equal(results.length, 2);
		assert.equal(results[0].sourceFilePath, "lib/main.dart");
		assert.deepStrictEqual(results[0].coverableLines, new Set<number>([1, 2, 3]));
		assert.deepStrictEqual(results[0].coveredLines, new Set<number>([1, 3]));
		assert.equal(results[1].sourceFilePath, "lib/other.dart");
		assert.deepStrictEqual(results[1].coverableLines, new Set<number>([4]));
		assert.deepStrictEqual(results[1].coveredLines, new Set<number>([]));
	});

	it("logs an error and skips malformed lines without a colon", () => {
		const content = [
			"SF:lib/main.dart",
			"not_a_valid_lcov_line",
			"DA:1,1",
			"end_of_record",
		].join("\n");

		const loggerError = sb.spy(privateApi.logger, "error");
		const parser = new CoverageParser(privateApi.logger);
		const results = parser.parseLcovContent(content);

		assert.equal(results.length, 1);
		assert.equal(results[0].sourceFilePath, "lib/main.dart");
		assert.deepStrictEqual(results[0].coverableLines, new Set<number>([1]));
		assert.deepStrictEqual(results[0].coveredLines, new Set<number>([1]));
		assert.equal(loggerError.calledOnceWithExactly("Skipping invalid lcov record line: \"not_a_valid_lcov_line\""), true);
	});

	it("logs an error and skips records missing a source file path", () => {
		const content = [
			"TN:missing_sf",
			"DA:1,1",
			"end_of_record",
			"SF:lib/valid.dart",
			"DA:2,1",
			"end_of_record",
		].join("\n");

		const loggerError = sb.spy(privateApi.logger, "error");
		const parser = new CoverageParser(privateApi.logger);
		const results = parser.parseLcovContent(content);

		assert.equal(results.length, 1);
		assert.equal(results[0].sourceFilePath, "lib/valid.dart");
		assert.deepStrictEqual(results[0].coverableLines, new Set<number>([2]));
		assert.deepStrictEqual(results[0].coveredLines, new Set<number>([2]));
		assert.equal(loggerError.calledOnceWithExactly("Skipping coverage record due to missing source file path"), true);
	});
});
