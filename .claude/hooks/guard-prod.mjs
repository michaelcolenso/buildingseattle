#!/usr/bin/env node
// PreToolUse (Bash): a push to main deploys production (Workers Builds), and
// several wrangler/ingest commands write to the live D1 database. Deny the
// ones nobody should run from an agent session; ask for the runbook steps
// that are sometimes right but always need a human (docs/deploy-runbook.md).
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

let input;
try {
  input = JSON.parse(readFileSync(0, "utf8"));
} catch {
  process.stderr.write("guard-prod: could not read hook input\n");
  process.exit(2);
}
const cmd = String(input?.tool_input?.command || "");
const cwd = input?.cwd || process.cwd();

function decide(permissionDecision, reason) {
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision, permissionDecisionReason: reason },
  }));
  process.exit(0);
}

function currentBranch() {
  try {
    return execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd, encoding: "utf8" }).trim();
  } catch {
    return "";
  }
}

// Split on shell separators so `cd x && git push` is checked part by part.
const parts = cmd.split(/&&|\|\||;|\n|\|/).map((p) => p.trim()).filter(Boolean);

for (const part of parts) {
  // git push to main: deploys production immediately.
  if (/^git\b.*\bpush\b/.test(part)) {
    const targetsMain = /(\s|:|\/)(main|master)(\s|$)/.test(part) || /\s--all\b|\s--mirror\b/.test(part);
    const bare = !/\bpush\s+\S+\s+\S+/.test(part.replace(/\s-{1,2}[\w-]+(=\S+)?/g, ""));
    if (targetsMain || (bare && ["main", "master"].includes(currentBranch()))) {
      decide("deny", "Pushing main deploys production (Workers Builds). Push a feature branch and open a PR instead.");
    }
    if (/\s(-f|--force)(\s|$)/.test(part) && !/--force-with-lease/.test(part)) {
      decide("ask", "Force push: confirm the branch is yours and nobody else has pushed to it.");
    }
  }

  if (/\bwrangler\b/.test(part)) {
    if (/\bdeploy\b/.test(part) && !/--dry-run\b/.test(part)) {
      decide("deny", "wrangler deploy ships production. CI and Workers Builds deploy from main; use `npx wrangler deploy --dry-run --outdir /tmp/wb` to check the bundle.");
    }
    if (/\b(versions\s+deploy|rollback|delete)\b/.test(part) && !/\bd1\b/.test(part)) {
      decide("deny", "This changes the live Worker. Do it from the Cloudflare dashboard or ask Michael.");
    }
    if (/\bd1\s+delete\b/.test(part)) {
      decide("deny", "Deleting a D1 database is not something to run from an agent session.");
    }
    if (/\bd1\b.*\bexecute\b.*--remote\b.*--file\b|\bd1\b.*\bexecute\b.*--file\b.*--remote\b/.test(part)) {
      decide("deny", "Never run schema.sql or a migration file against production with d1 execute --file (CLAUDE.md, Database migrations). Use `wrangler d1 migrations apply --remote` after Michael approves.");
    }
    if (/\bd1\b.*\b(migrations\s+apply\b.*--remote|time-travel\s+restore)\b/.test(part)) {
      decide("ask", "Production D1 change from the deploy runbook. Confirm the Time Travel bookmark is recorded before going on.");
    }
    if (/\bd1\b.*\bexecute\b.*--remote\b/.test(part)) {
      const sql = (part.match(/--command[= ]+(["'])([\s\S]*?)\1/) || [])[2] || "";
      if (!/^\s*(select|pragma|explain|with\s[\s\S]*\bselect\b)/i.test(sql) || /\b(insert|update|delete|drop|alter|create|replace)\b/i.test(sql)) {
        decide("ask", "This d1 execute --remote is not a plain read. Production D1 writes need Michael's yes.");
      }
    }
    if (/\bsecret\s+(put|delete|bulk)\b/.test(part)) {
      decide("ask", "This changes a production Worker secret.");
    }
  }

  if (/\bdirect_import\.py\b/.test(part) || (/\bcurl\b/.test(part) && /\/(ingest|admin)\//.test(part) && /buildingseattle\.com/.test(part))) {
    decide("ask", "This writes to production through the ingest or admin API.");
  }
}

process.exit(0);
