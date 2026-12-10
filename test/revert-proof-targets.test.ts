import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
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
