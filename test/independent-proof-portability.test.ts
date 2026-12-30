import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { childEnvironment } from "./support/child-environment.ts";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import test from "node:test";
import { scaledBudget } from "../scripts/acceptance-process.ts";
import {
  proofEnvironment, proofFileManifest, proofHasBun, readProofSource, resolveProofCache, restoreProofSource,
  runEmptySectionProof, stageDriftProofTracker, stageProofWorkspace, withProofDirectory,
} from "../scripts/proof-workspace.ts";
import { normalizeLineEndings } from "../src/line-endings.ts";

test("proof subprocesses use a regular empty Git config inside their workspace", (t) => {
  const home = mkdtempSync(join(tmpdir(), "pm-proof-git-config-"));
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }));
  const savedNodeOptions = process.env.NODE_OPTIONS;
  process.env.NODE_OPTIONS = "--require=proof-isolation-probe";
  let env: NodeJS.ProcessEnv;
  try {
    env = proofEnvironment(home);
    assert.equal(env.NODE_OPTIONS, undefined, "caller NODE_OPTIONS preloads must not reach proof children");
  } finally {
    if (savedNodeOptions === undefined) delete process.env.NODE_OPTIONS; else process.env.NODE_OPTIONS = savedNodeOptions;
  }
  assert.ok(env.GIT_CONFIG_GLOBAL);
  assert.equal(dirname(env.GIT_CONFIG_GLOBAL), home);
  assert.ok(statSync(env.GIT_CONFIG_GLOBAL).isFile());
  assert.equal(readFileSync(env.GIT_CONFIG_GLOBAL, "utf8"), "");
  const git = spawnSync("git", ["init", "--quiet"], { cwd: home, env: childEnvironment(env), encoding: "utf8" });
  assert.equal(git.status, 0, git.error?.message ?? git.stderr);
});

test("the Bun probe distinguishes a Node-only environment from a required Bun gate", (t) => {
  const missing = mkdtempSync(join(tmpdir(), "pm-proof-no-bun-"));
  t.after(() => rmSync(missing, { recursive: true, force: true }));
  const errors: string[] = [];
  const writeError = console.error;
  console.error = (message: unknown) => { errors.push(String(message)); };
  try {
    assert.equal(proofHasBun({ PATH: missing }), false);
    // A .cmd-only Bun shim cannot launch without a shell; the skip must say so.
    assert.match(errors.at(-1)!, /Bun executable not found.*Node-only/u);
    assert.throws(() => proofHasBun({ PATH: missing, PM_TEST_REQUIRE_BUN: "1" }), /requires Bun/);
    assert.equal(errors.length, 1, "the required-Bun refusal is not a logged skip");
  } finally {
    console.error = writeError;
  }
});

test("the shared proof cache root resolves once for explicit and default roots", () => {
  const scratch = mkdtempSync(join(tmpdir(), "pm-proof-cache-"));
  try {
    assert.equal(resolveProofCache(undefined, scratch), scratch);
    const explicit = resolveProofCache("nested-cache", scratch);
    assert.equal(explicit, resolve("nested-cache"));
    assert.ok(isAbsolute(explicit), "a relative cache argument resolves against the repository, not each child cwd");
  } finally {
    rmSync(scratch, { recursive: true, force: true, maxRetries: 5 });
  }
});

const cases = [
  { script: "prove-contract-changes-revert.ts", rule: "shared entry-source policy", target: "src/generator.ts", identity: "rule" },
  { script: "prove-agent-contract-drift-revert.ts", rule: "complete release replay", target: "src/agent-contract-drift.ts", identity: "rule" },
  { script: "prove-agent-contract-drift-revert.ts", rule: "producer bounds", target: "src/agent-contract-drift.ts", identity: "rule" },
  { script: "prove-stable-fixture-hygiene.ts", rule: "stale-packed-dist", target: "scripts/packed-proof-fixture.ts", identity: "mutation" },
];

test("the measured proof workspace stages native inputs, runs controls, and restores the original bytes", () => {
  const { coverageGate } = JSON.parse(readFileSync("package.json", "utf8")) as { coverageGate: { sources: string[] } };
  assert.ok(coverageGate.sources.includes("scripts/proof-workspace.ts"), "coverage gate must measure the proof workspace");
  const path = withProofDirectory("pm-proof-controls-", scratch => {
    stageProofWorkspace(scratch, ["manifest.json"], ["fixed-run-diagnostic.test.ts"]);
    assert.deepEqual(readFileSync(join(scratch, "manifest.json")), readFileSync("manifest.json"));
    assert.ok(existsSync(join(scratch, "test/fixed-run-diagnostic.test.ts")));
    assert.equal(proofFileManifest(stageDriftProofTracker(scratch)).length, 9);
    proofHasBun(process.env);
    if (process.platform !== "win32") {
      writeFileSync(join(scratch, "bun"), "#!/bin/sh\n", { mode: 0o600 });
      assert.throws(() => proofHasBun({ PATH: scratch }), /EACCES/);
    }
    const file = join(scratch, "test", "control.test.ts");
    const content = Buffer.from('import test from "node:test";\r\ntest("control", () => {});\r\n');
    writeFileSync(file, content);
    const { original, source } = readProofSource(file);
    assert.equal(source, content.toString("utf8").replaceAll("\r\n", "\n"));
    writeFileSync(file, 'throw new Error("mutated control");\n');
    const refusal = runEmptySectionProof(scratch, file);
    assert.equal(refusal.status, 1, refusal.stderr);
    assert.match(refusal.stdout, /mutated control/);
    assert.equal(restoreProofSource(file, original), createHash("sha256").update(content).digest("hex"));
    assert.deepEqual(readFileSync(file), content);
    const control = runEmptySectionProof(scratch, file);
    assert.equal(control.status, 0, control.stderr);
    assert.match(control.stdout, /# pass 1/);
    return scratch;
  });
  assert.equal(existsSync(path), false);
});

for (const { script, rule, target, identity } of cases) {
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
      env: childEnvironment({ ...process.env }),
    });
    assert.equal(result.status, 0, result.error?.message ?? result.stdout + result.stderr);
    const records = result.stdout.trim().split(/\r?\n/).map((line) => JSON.parse(line) as Record<string, unknown>);
    const [receipt] = records;
    // Pin the receipt key each script actually prints instead of accepting either.
    if (identity === "mutation") {
      assert.equal(receipt.mutation, rule);
      assert.equal("rule" in receipt, false, "the hygiene proof reports its mutation, not a rule");
      assert.ok(receipt.reverted_fail);
      assert.equal("behavioral_revert_fail" in receipt, false);
    } else {
      assert.equal(receipt.rule, rule);
      assert.equal("mutation" in receipt, false, "the revert proofs report their rule, not a mutation");
      assert.ok(receipt.behavioral_revert_fail);
      assert.equal("reverted_fail" in receipt, false);
    }
    assert.ok(receipt.fixed_pass);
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
