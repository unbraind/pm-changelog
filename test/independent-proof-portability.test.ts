import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { scaledBudget } from "../scripts/acceptance-process.ts";
import { normalizeLineEndings } from "../src/line-endings.ts";

const cases = [
  { script: "prove-contract-changes-revert.ts", rule: "shared entry-source policy", target: "src/generator.ts" },
  { script: "prove-agent-contract-drift-revert.ts", rule: "complete release replay", target: "src/agent-contract-drift.ts" },
  { script: "prove-stable-fixture-hygiene.ts", rule: "stale-packed-dist", target: "scripts/accept-stable-review.ts" },
];

for (const { script, rule, target } of cases) {
  test(`CRLF proof: ${rule}`, (t) => {
    const scratch = mkdtempSync(join(tmpdir(), "pm-crlf-proof-"));
    t.after(() => rmSync(scratch, { recursive: true, force: true, maxRetries: 5 }));
    for (const path of ["src", "dist", "scripts", "test", "docs", "README.md", "CHANGELOG.md", "package.json", "manifest.json", "tsconfig.json"]) {
      cpSync(resolve(path), join(scratch, path), { recursive: true });
    }
    symlinkSync(resolve("node_modules"), join(scratch, "node_modules"), "junction");
    const file = join(scratch, target);
    const crlf = normalizeLineEndings(readFileSync(file, "utf8")).replaceAll("\n", "\r\n");
    assert.ok(crlf.includes("\r\n"));
    writeFileSync(file, crlf);
    const result = spawnSync(process.execPath, [`scripts/${script}`, rule], {
      cwd: scratch, encoding: "utf8", timeout: scaledBudget(900_000), maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env, PM_TELEMETRY_DISABLED: "1", PM_SENTRY_DISABLED: "1" },
    });
    assert.equal(result.status, 0, result.error?.message ?? result.stdout + result.stderr);
    const records = result.stdout.trim().split(/\r?\n/).map((line) => JSON.parse(line) as Record<string, unknown>);
    const [receipt] = records;
    assert.equal(receipt.rule ?? receipt.mutation, rule);
    assert.ok(receipt.fixed_pass);
    assert.ok(receipt.behavioral_revert_fail ?? receipt.reverted_fail);
    assert.ok(receipt.restored_pass);
    assert.equal(readFileSync(file, "utf8"), crlf);
    if (rule === "stale-packed-dist") assert.deepEqual(records.slice(1).map(({ installer }) => installer), ["npm", "bun"]);
  });
}
