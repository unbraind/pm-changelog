import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { scaledBudget } from "../scripts/acceptance-process.ts";
import { proofEnvironment, proofHasBun } from "../scripts/proof-workspace.ts";
import { normalizeLineEndings } from "../src/line-endings.ts";

test("proof subprocesses use a regular empty Git config inside their workspace", (t) => {
  const home = mkdtempSync(join(tmpdir(), "pm-proof-git-config-"));
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }));
  const env = proofEnvironment(home);
  assert.ok(env.GIT_CONFIG_GLOBAL);
  assert.equal(dirname(env.GIT_CONFIG_GLOBAL), home);
  assert.ok(statSync(env.GIT_CONFIG_GLOBAL).isFile());
  assert.equal(readFileSync(env.GIT_CONFIG_GLOBAL, "utf8"), "");
  const git = spawnSync("git", ["init", "--quiet"], { cwd: home, env, encoding: "utf8" });
  assert.equal(git.status, 0, git.error?.message ?? git.stderr);
});

test("the Bun probe distinguishes a Node-only environment from a required Bun gate", (t) => {
  const missing = mkdtempSync(join(tmpdir(), "pm-proof-no-bun-"));
  t.after(() => rmSync(missing, { recursive: true, force: true }));
  assert.equal(proofHasBun({ PATH: missing }), false);
  assert.throws(() => proofHasBun({ PATH: missing, PM_TEST_REQUIRE_BUN: "1" }), /requires Bun/);
});

const cases = [
  { script: "prove-contract-changes-revert.ts", rule: "shared entry-source policy", target: "src/generator.ts" },
  { script: "prove-agent-contract-drift-revert.ts", rule: "complete release replay", target: "src/agent-contract-drift.ts" },
  { script: "prove-agent-contract-drift-revert.ts", rule: "producer bounds", target: "src/agent-contract-drift.ts" },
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
    assert.equal(receipt.restored_sha256, createHash("sha256").update(crlf, "utf8").digest("hex"));
    assert.equal(readFileSync(file, "utf8"), crlf);
    if (rule === "stale-packed-dist") {
      const bun = process.env.PM_TEST_REQUIRE_BUN === "1" || proofHasBun(process.env);
      assert.deepEqual(records.slice(1).map(({ installer }) => installer), bun ? ["npm", "bun"] : ["npm"]);
      for (const result of records.slice(1)) {
        assert.equal(result.node_check, true);
        assert.equal(result.bun_check, bun);
        assert.equal(result.projections, bun ? 7 : 5);
      }
    }
  });
}
