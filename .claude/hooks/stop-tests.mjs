#!/usr/bin/env node
// Stop: before Claude says it's done, run the full Node suite (~4 s) when
// JS/SQL/config changed, and pytest when Python changed and the uv env
// exists. Mirrors .github/workflows/test.yml so "done" means "CI will pass".
// Skips when nothing changed since the last green run.
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let input = {};
try {
  input = JSON.parse(readFileSync(0, "utf8"));
} catch {}
if (input.stop_hook_active) process.exit(0);
const root = process.env.CLAUDE_PROJECT_DIR || input.cwd || process.cwd();

const git = (args) => spawnSync("git", args, { cwd: root, encoding: "utf8" }).stdout || "";
const changed = git(["status", "--porcelain", "--untracked-files=all"]).split("\n").map((l) => l.slice(3).trim()).filter(Boolean);
if (!changed.length) process.exit(0);

const stamp = createHash("sha256").update(git(["diff", "HEAD"]) + changed.join("\n")).digest("hex").slice(0, 16);
const stampFile = join(tmpdir(), `buildingseattle-stop-${createHash("sha256").update(root).digest("hex").slice(0, 8)}`);
if (existsSync(stampFile) && readFileSync(stampFile, "utf8") === stamp) process.exit(0);

// CLAUDE.md and the deploy runbook are asserted by tests/schema_migrations.test.js.
const js = changed.some((f) => /\.(m?js|sql|json|toml)$/.test(f) || f === "CLAUDE.md" || f === "docs/deploy-runbook.md");
const py = changed.some((f) => /\.py$/.test(f));
const failures = [];

function run(label, cmd, args) {
  const r = spawnSync(cmd, args, { cwd: root, encoding: "utf8", timeout: 300_000 });
  if (r.status !== 0) {
    const out = `${r.stdout || ""}${r.stderr || ""}`;
    const lines = out.split("\n").filter((l) => /not ok|FAILED|Error|assert|expected|actual/i.test(l)).slice(0, 40);
    failures.push(`${label}:\n${lines.join("\n") || out.slice(-3000)}`);
  }
}

if (js) {
  run("node --check worker.js", process.execPath, ["--check", "worker.js"]);
  run("node --test", process.execPath, ["--test", "tests/**/*.test.js"]);
}
if (py && existsSync(join(root, ".venv"))) {
  run("pytest", "uv", ["run", "--no-sync", "--extra", "dev", "pytest", "tests/", "-q", "-x"]);
}

if (failures.length) {
  process.stderr.write(`Tests fail on the current changes; fix them before finishing:\n\n${failures.join("\n\n")}\n`);
  process.exit(2);
}
writeFileSync(stampFile, stamp);
process.exit(0);
