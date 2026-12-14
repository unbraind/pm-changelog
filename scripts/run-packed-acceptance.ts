/** Bound the complete packed installation matrix and terminate all inherited descendants on expiry. */
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { reportAcceptanceCancellation, runCommand, scaledBudget, ACCEPTANCE_TOTAL_BUDGET_MS, ACCEPTANCE_CLEANUP_GRACE_MS } from "./acceptance-process.ts";

await runCommand(process.execPath, ["scripts/accept-release-corrections.ts"], {
  cwd: resolve(import.meta.dirname, ".."),
  timeoutMs: scaledBudget(ACCEPTANCE_TOTAL_BUDGET_MS),
  terminationGraceMs: ACCEPTANCE_CLEANUP_GRACE_MS,
}).then(result => {
  assert.equal(result.status, 0, result.stderr);
  process.stdout.write(result.stdout);
}, reportAcceptanceCancellation);
