/** The package as an ES module (`import`), from its built files, by its own name. */
import { createRequire } from "node:module";
import { test } from "node:test";

import * as sdk from "@metricsensei/sdk";

const { checks } = createRequire(import.meta.url)("./shared.cjs");
checks(test, sdk, "import");
