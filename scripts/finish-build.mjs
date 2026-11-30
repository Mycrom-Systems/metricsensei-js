/**
 * Runs after both compiles (npm run build): marks dist/cjs as CommonJS and dist/esm as an ES module, so Node
 * reads each folder's .js files the right way whatever the package's own "type" says.
 */
import { writeFileSync } from "node:fs";

writeFileSync(new URL("../dist/cjs/package.json", import.meta.url), '{\n  "type": "commonjs"\n}\n');
writeFileSync(new URL("../dist/esm/package.json", import.meta.url), '{\n  "type": "module"\n}\n');
