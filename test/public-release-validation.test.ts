import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, readFileSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { runCreate, schemaAddField } from "@unbrained/pm-cli/sdk";
import { proofFileManifest } from "../scripts/proof-workspace.ts";
import { fixtureEnvironment } from "./git-fixture.ts";
import { trackerFixture } from "./support/tracker-fixture.ts";

/** Run a measured validator against a disposable native tracker. */
function validate(script: string, root: string, status: number): string {
  const { coverageGate } = JSON.parse(readFileSync("package.json", "utf8")) as { coverageGate: { sources: string[] } };
  assert.ok(coverageGate.sources.includes(script), `coverage gate must measure ${script}`);
  chmodSync(root, 0o555);
  try {
    const result = spawnSync(process.execPath, [script, root], {
      env: fixtureEnvironment(), encoding: "utf8", timeout: 25_000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, status, result.stdout + result.stderr);
    return status === 0 ? result.stdout : result.stderr;
  } finally {
    chmodSync(root, 0o700);
  }
}

test("the public drift validator agrees with the CLI and preserves the native source", async (t) => {
  const { root } = await trackerFixture(t, "pm-validation-drift-", "validate");
  await schemaAddField("change_facets", { type: "array" }, { pmRoot: root });
  const facets = [
    { audience: "agent-behavior", text: "Read a revision before writing" },
    { audience: "operator", text: "Keep the review record" },
  ];
  await runCreate({
    type: "Task", title: "Native release fixture", status: "closed", release: "2026.10.1",
    closeReason: "Implemented", createMode: "progressive", ...{ changeFacets: JSON.stringify(facets) },
  }, { path: root });
  await runCreate({ type: "Task", title: "Other release fixture", createMode: "progressive" }, { path: root });
  const before = proofFileManifest(root);
  const output = JSON.parse(validate("scripts/validate-agent-contract-drift.ts", root, 0)) as Record<string, unknown>;
  assert.equal(output.input_items, 2);
  assert.equal(output.declared_facets, 1);
  assert.equal(output.sdk_cli_equal, true);
  assert.equal(output.git_required, false);
  assert.deepEqual(proofFileManifest(root), before);
});

test("the public correction validator keeps source history and refuses non-regular inputs", async (t) => {
  const { root } = await trackerFixture(t, "pm-validation-corrections-", "validate");
  const script = "scripts/validate-release-corrections.ts";
  assert.match(validate(script, root, 1), /Public source has no delivered items/);
  await runCreate({
    id: "validate-delivered", type: "Task", title: "Delivered correction fixture",
    status: "closed", closeReason: "Implemented", createMode: "progressive",
  }, { path: root });
  const before = proofFileManifest(root);
  const output = JSON.parse(validate(script, root, 0)) as Record<string, unknown>;
  assert.equal(output.corrections_created, 2);
  assert.equal(output.replay_created, 0);
  assert.equal(output.chain_length, 2);
  assert.equal(output.unchanged_source, true);
  assert.deepEqual(proofFileManifest(root), before);
  symlinkSync(join(root, "schema"), join(root, "linked"), "junction");
  assert.match(validate(script, root, 1), /Public source copy must contain regular files only/);
});
