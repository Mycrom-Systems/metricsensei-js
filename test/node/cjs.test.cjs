/** The package as CommonJS (`require`), from its built files, by its own name. */
const { test } = require("node:test");

const sdk = require("@metricsensei/sdk");
const { checks } = require("./shared.cjs");

checks(test, sdk, "require");
