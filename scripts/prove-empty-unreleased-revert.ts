import { runEmptySectionProof, stageProofWorkspace } from "./proof-workspace.ts";
/** Prove issue 337 regressions reject behavioral reverts in an owned disposable copy. */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProofRun } from "./proof-run.ts";
import { assertEmptySectionRevert, emptyUnreleasedMutation } from "./empty-unreleased-proof.ts";

import { isMainInvocation } from "./main-invocation.ts";
import { assertProofTargets, type ReadProofTarget } from "./proof-targets.ts";

/** Source-derived cases exercised by the standalone proof. */
const mutationNames = ["restore-empty-Unreleased-visibility", "revert-prepend-cleanup", "drop-nonempty-Unreleased", "drop-dependency-only-sections"];

/** Validate the source-derived targets used by this proof. */
export function assertEmptyUnreleasedMutationTargets(readSource: ReadProofTarget): void {
  const path = "src/generator.ts";
  const source = readSource(path);
  assertProofTargets(readSource, mutationNames.map((name) => ({ path, ...emptyUnreleasedMutation(source, name) })));
}

/** Run the behavioral reverts only on direct invocation. */
function main(): void {
  const scratch = mkdtempSync(join(tmpdir(), "pm-empty-unreleased-revert-"));
  try {
    stageProofWorkspace(scratch, ["src", "package.json"], ["empty-unreleased.test.ts", "git-fixture.ts"]);
    const file = join(scratch, "src/generator.ts");
    const fixed = readFileSync(file, "utf8");
    const run = () => runEmptySectionProof(scratch, "test/empty-unreleased.test.ts");
    const proof = new ProofRun();
    proof.run("fixed-controls", () => {
      const baseline = run();
      assert.equal(baseline.status, 0, baseline.stdout + baseline.stderr);
      assert.match(baseline.stdout, /# pass 9\b/);
    });
    for (const name of mutationNames) {
      proof.run(name, () => {
        const mutation = emptyUnreleasedMutation(fixed, name);
        try {
          const revertedStdout = assertEmptySectionRevert(file, fixed, mutation, run);
          assert.match(revertedStdout, /ERR_ASSERTION|AssertionError/);
          const failed = [...revertedStdout.matchAll(/^not ok \d+ - (.+)$/gm)].map((match) => match[1]);
          assert.equal(failed.length, mutation.failures);
          console.log(JSON.stringify({ mutation: mutation.name, fixed_pass: 9, reverted_fail: mutation.failures, failed_tests: failed }));
        } finally { writeFileSync(file, fixed); }
      });
    }
    proof.run("restored-controls", () => {
      const restored = run();
      assert.equal(restored.status, 0, restored.stdout + restored.stderr);
      assert.match(restored.stdout, /# pass 9\b/);
      console.log(JSON.stringify({ restored_pass: 9 }));
    });
    proof.finish();
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}

if (isMainInvocation(process.argv, import.meta.url)) main();
