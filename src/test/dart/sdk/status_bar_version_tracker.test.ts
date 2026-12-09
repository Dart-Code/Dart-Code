import { strict as assert } from "assert";
import { MAX_VERSION, MISSING_VERSION_FILE_VERSION } from "../../../shared/constants";
import { formatSdkVersionStatusText } from "../../../shared/vscode/status_bar";

describe("formatSdkVersionStatusText", () => {

	it("returns undefined when the version is undefined or empty", () => {
		assert.equal(formatSdkVersionStatusText("Dart", undefined), undefined);
		assert.equal(formatSdkVersionStatusText("Flutter", undefined), undefined);
		assert.equal(formatSdkVersionStatusText("Dart", ""), undefined);
		assert.equal(formatSdkVersionStatusText("Flutter", ""), undefined);
	});

	it("prefixes regular versions with v", () => {
		assert.equal(formatSdkVersionStatusText("Dart", "3.15.0"), "Dart: v3.15.0");
		assert.equal(formatSdkVersionStatusText("Flutter", "3.27.0"), "Flutter: v3.27.0");
	});

	it("maps sentinel versions without a v prefix", () => {
		assert.equal(formatSdkVersionStatusText("Dart", MAX_VERSION), "Dart: latest");
		assert.equal(formatSdkVersionStatusText("Dart", MISSING_VERSION_FILE_VERSION), "Dart: unknown");
		assert.equal(formatSdkVersionStatusText("Flutter", MAX_VERSION), "Flutter: latest");
		assert.equal(formatSdkVersionStatusText("Flutter", MISSING_VERSION_FILE_VERSION), "Flutter: unknown");
	});

	it("appends (Flutter) after determining the version prefix", () => {
		assert.equal(formatSdkVersionStatusText("Dart", "3.15.0", { isFromFlutter: true }), "Dart: v3.15.0 (Flutter)");
		assert.equal(formatSdkVersionStatusText("Dart", MAX_VERSION, { isFromFlutter: true }), "Dart: latest (Flutter)");
		assert.equal(formatSdkVersionStatusText("Dart", MISSING_VERSION_FILE_VERSION, { isFromFlutter: true }), "Dart: unknown (Flutter)");
		assert.equal(formatSdkVersionStatusText("Dart", undefined, { isFromFlutter: true }), undefined);
	});
});
