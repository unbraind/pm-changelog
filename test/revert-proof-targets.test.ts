import { readFileSync } from "node:fs";
import test from "node:test";
import { assertItemlessMutationTargets } from "../scripts/prove-itemless-pending-revert.ts";

test("itemless revert proof targets match exactly once in the current source", () => {
  assertItemlessMutationTargets((file) => readFileSync(new URL(`../src/${file}`, import.meta.url), "utf8"));
});
