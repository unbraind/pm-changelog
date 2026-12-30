import assert from "node:assert/strict";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { applyProofTarget, assertProofTargets } from "../scripts/proof-targets.ts";
import { assertAgentContractMutationTargets } from "../scripts/prove-agent-contract-drift-revert.ts";
import { assertGeneratorDriftMutationTargets } from "../scripts/prove-check-generator-drift-revert.ts";
import { contractChangeMutations } from "../scripts/prove-contract-changes-revert.ts";
import { assertEmptyUnreleasedMutationTargets } from "../scripts/prove-empty-unreleased-revert.ts";
import { assertIncludeEmptyTrackerMutationTargets } from "../scripts/prove-include-empty-tracker-revert.ts";
import { assertItemlessMutationTargets } from "../scripts/prove-itemless-pending-revert.ts";
import { markdownRetentionMutations } from "../scripts/prove-markdown-retention-revert.ts";
import { stableFixtureMutations } from "../scripts/prove-stable-fixture-hygiene.ts";
import { stableItemlessMutations } from "../scripts/prove-stable-itemless-check-revert.ts";
import { stableReviewMutations } from "../scripts/prove-stable-review-revert.ts";
import { scratchDirectory } from "./support/scratch.ts";

/** Read repository-relative targets without running the standalone scripts. */
const readSource = (file: string): string => readFileSync(new URL(`../${file}`, import.meta.url), "utf8");

const targetGuards = {
  "prove-agent-contract-drift-revert.ts": () => assertAgentContractMutationTargets(readSource),
  "prove-check-generator-drift-revert.ts": () => assertGeneratorDriftMutationTargets(readSource),
  "prove-contract-changes-revert.ts": () => assertProofTargets(readSource, contractChangeMutations),
  "prove-empty-unreleased-revert.ts": () => assertEmptyUnreleasedMutationTargets(readSource),
  "prove-include-empty-tracker-revert.ts": () => assertIncludeEmptyTrackerMutationTargets(readSource),
  "prove-itemless-pending-revert.ts": () => assertItemlessMutationTargets(readSource),
  "prove-markdown-retention-revert.ts": () => assertProofTargets(readSource, markdownRetentionMutations),
  "prove-stable-fixture-hygiene.ts": () => assertProofTargets(readSource, stableFixtureMutations),
  "prove-stable-itemless-check-revert.ts": () => assertProofTargets(readSource, stableItemlessMutations),
  "prove-stable-review-revert.ts": () => assertProofTargets(readSource, stableReviewMutations),
};

test("all revert proof targets match exactly once in application order", async (t) => {
  const proofs = readdirSync(new URL("../scripts/", import.meta.url))
    // Fleet churn replaces a whole packed build, not literal source text.
    .filter((name) => /^prove-.*\.ts$/.test(name) && name !== "prove-itemless-fleet-churn.ts");
  assert.deepEqual(proofs.sort(), Object.keys(targetGuards).sort());
  for (const [proof, check] of Object.entries(targetGuards)) await t.test(proof, check);
});

test("secondary targets are checked after the primary replacement, including ambiguity", () => {
  const target = { path: "src/example.ts", from: "before", to: "middle", extraFrom: "middle", extraTo: "after" };
  assert.equal(applyProofTarget("before", target, "sequential edit"), "after");
  assert.throws(() => applyProofTarget("before middle", target, "sequential edit"), /extraFrom .* found 2/);
  assert.throws(() => applyProofTarget("before", { ...target, to: "other" }, "sequential edit"), /extraFrom .* found 0/);
});

test("the measured proof guard labels unnamed targets and refuses empty or partial edits", (t) => {
  const { coverageGate } = JSON.parse(readSource("package.json")) as { coverageGate: { sources: string[] } };
  assert.ok(coverageGate.sources.includes("scripts/proof-targets.ts"), "coverage gate must measure the proof guard");
  const root = scratchDirectory(t, "pm-proof-target-");
  const target = { path: "fixture.ts", from: "before\nafter", to: "changed" };
  writeFileSync(join(root, target.path), "before\r\nafter");
  /** Read the target bytes without modifying the fixture. */
  const read = (file: string): string => readFileSync(join(root, file), "utf8");
  assert.doesNotThrow(() => assertProofTargets(read, [target]));
  assert.throws(() => assertProofTargets(read, [{ ...target, from: "" }]), /mutation from in fixture\.ts: empty target/);
  assert.throws(() => assertProofTargets(read, [{ ...target, extraFrom: "changed" }]), /mutation: secondary edit needs both/);
  assert.equal(read(target.path), "before\r\nafter");
});
