import { runEmptySectionProof, stageProofWorkspace } from "./proof-workspace.ts";
/** Prove native tracker publication tests reject the pre-337 empty-section rule. */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertEmptySectionRevert, emptyUnreleasedMutation } from "./empty-unreleased-proof.ts";

const scratch = mkdtempSync(join(tmpdir(), "pm-native-tracker-revert-"));
try {
  stageProofWorkspace(scratch, ["src", "package.json"], ["include-empty-tracker.test.ts", "git-fixture.ts"]);
  const file = join(scratch, "src/generator.ts");
  const fixed = readFileSync(file, "utf8");
  /** Run the same source tests before, during and after the single-function revert. */
  const run = () => runEmptySectionProof(scratch, "test/include-empty-tracker.test.ts");
  const baseline = run();
  assert.equal(baseline.status, 0, baseline.stdout + baseline.stderr);
  assert.match(baseline.stdout, /# pass 10\b/);
  const mutation = emptyUnreleasedMutation(fixed, "restore-empty-Unreleased-visibility");
  try {
    const revertedStdout = assertEmptySectionRevert(file, fixed, mutation, run, 3);
    const failed = [...revertedStdout.matchAll(/^not ok \d+ - (.+)$/gm)].map((match) => match[1]);
    assert.equal(failed.length, 3);
    for (const name of failed) assert.match(name, /native tracker: (empty|dependency-only|item-bearing), include-empty=true/);
    assert.match(revertedStdout, /Changelog is out of date/);
    console.log(JSON.stringify({ mutation: mutation.name, fixed_pass: 10, reverted_pass: 7, reverted_fail: 3, failed_tests: failed }));
  } finally { writeFileSync(file, fixed); }
  const restored = run();
  assert.equal(restored.status, 0, restored.stdout + restored.stderr);
  assert.match(restored.stdout, /# pass 10\b/);
  console.log(JSON.stringify({ restored_pass: 10 }));
} finally { rmSync(scratch, { recursive: true, force: true }); }
