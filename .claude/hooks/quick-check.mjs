#!/usr/bin/env node
// PostToolUse (Edit|Write): the fastest useful check for the file just
// changed, so a broken edit surfaces in seconds instead of at CI. Exit 2
// shows stderr to Claude; the edit itself already happened.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { basename, join, relative } from "node:path";

let input;
try {
  input = JSON.parse(readFileSync(0, "utf8"));
} catch {
  process.exit(0);
}
const root = process.env.CLAUDE_PROJECT_DIR || input?.cwd || process.cwd();
const file = String(input?.tool_input?.file_path || "");
if (!file || !existsSync(file)) process.exit(0);
const rel = relative(root, file);
if (rel.startsWith("..")) process.exit(0);

function run(cmd, args) {
  const r = spawnSync(cmd, args, { cwd: root, encoding: "utf8", timeout: 120_000 });
  return { ok: r.status === 0, out: `${r.stdout || ""}${r.stderr || ""}` };
}

function fail(what, out) {
  const tail = out.split("\n").filter((l) => /not ok|Error|error|assert|expected|actual|✖|FAIL/i.test(l)).slice(0, 40).join("\n");
  process.stderr.write(`${what} failed after editing ${rel}:\n${tail || out.slice(-3000)}\n`);
  process.exit(2);
}

const tests = new Set();
if (/\.(m?js)$/.test(rel)) {
  const syntax = run(process.execPath, ["--check", file]);
  if (!syntax.ok) fail("node --check", syntax.out);
  const stem = basename(rel).replace(/\.(test\.)?m?js$/, "");
  if (rel.startsWith("tests/") && rel.endsWith(".test.js")) tests.add(rel);
  else if (existsSync(join(root, "tests", `${stem}.test.js`))) tests.add(`tests/${stem}.test.js`);
  if (rel === "worker.js") tests.add("tests/worker_exports.test.js");
}
if (rel === "schema.sql" || /^migrations\/\d{4}_.*\.sql$/.test(rel) || rel === "CLAUDE.md" || rel === "docs/deploy-runbook.md") tests.add("tests/schema_migrations.test.js");
if (rel === "data/sdci_mappings.json") tests.add("tests/sdci_mappings.test.js");
if (rel === "wrangler.toml") tests.add("tests/wrangler_config.test.js");

const existing = [...tests].filter((t) => existsSync(join(root, t)));
if (existing.length) {
  const r = run(process.execPath, ["--test", ...existing]);
  if (!r.ok) fail(`node --test ${existing.join(" ")}`, r.out);
}

if (rel.endsWith(".py")) {
  const r = run("python3", ["-m", "py_compile", file]);
  if (!r.ok) fail("python3 -m py_compile", r.out);
}
process.exit(0);
