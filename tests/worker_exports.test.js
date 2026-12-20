import assert from "node:assert/strict";
import test from "node:test";

import * as worker from "../worker.js";

// The Workers runtime rejects non-function named exports from the entry
// module, so `wrangler dev` fails at startup (CLAUDE.md). `wrangler deploy
// --dry-run` in CI does not start the Worker, so this is the only check
// that catches it before production.
test("worker.js exports only functions besides the default handler", () => {
  const bad = Object.entries(worker)
    .filter(([name, value]) => name !== "default" && typeof value !== "function")
    .map(([name, value]) => `${name} (${typeof value})`);
  assert.deepEqual(bad, [], `move these to a sibling module: ${bad.join(", ")}`);
});

test("worker.js default export has fetch and scheduled handlers", () => {
  assert.equal(typeof worker.default?.fetch, "function");
  assert.equal(typeof worker.default?.scheduled, "function");
});
