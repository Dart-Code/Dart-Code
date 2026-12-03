"use strict";

const { createInstrumenter } = require("istanbul-lib-instrument");

const instrumenter = createInstrumenter({
	autoWrap: true,
	compact: false,
	coverageVariable: "__coverage__",
	embedSource: true,
	esModules: true,
	preserveComments: true,
	produceSourceMap: true,
});

/**
 * Webpack loader that instruments first-party TypeScript output for coverage
 * and chains the input source map from ts-loader.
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
