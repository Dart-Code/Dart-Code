"use strict";

const { createInstrumenter } = require("istanbul-lib-instrument");

// Wrap istanbul-lib-instrument directly as a small Webpack 5 loader instead of
// using unmaintained community loaders (istanbul-instrumenter-loader,
// @jsdevtools/coverage-istanbul-loader) that depend on older
// istanbul-lib-instrument versions and Webpack 4's loader-utils. Using
// istanbul-lib-instrument v6 directly also matches the version used by nyc.
//
// Webpack Loader API: https://webpack.js.org/api/loaders/
// istanbul-lib-instrument: https://github.com/istanbuljs/istanbuljs/tree/main/packages/istanbul-lib-instrument
const instrumenter = createInstrumenter({
	autoWrap: true,
	compact: false,
	// Must match the global read by src/test/mocha_coverage_reporter.ts.
	coverageVariable: "__coverage__",
	embedSource: true,
	esModules: true,
	preserveComments: true,
	// Produce an updated source map so Webpack chains ts-loader's TS->JS map.
	produceSourceMap: true,
});

/**
 * Webpack loader that instruments compiled JS and chains its input source map.
 *
 * This loader instruments whatever Webpack passes to it; restricting coverage
 * instrumentation to first-party TypeScript source is enforced by the
 * `exclude: /node_modules/` and `test: /\.ts$/` rule in `webpack.config.js`.
 */
module.exports = function istanbulLoader(source, inputSourceMap) {
	if (this.cacheable)
		this.cacheable();

	const instrumented = instrumenter.instrumentSync(
		source,
		this.resourcePath,
		inputSourceMap || undefined,
	);
	this.callback(null, instrumented, instrumenter.lastSourceMap() ?? undefined);
};
