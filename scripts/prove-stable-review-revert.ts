/** Prove every review regression rejects its old behavior in a disposable copy. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { isMainInvocation } from "./main-invocation.ts";
import { newProofDirectory, proofEnvironment, readProofSource, stageProofWorkspace } from "./proof-workspace.ts";
import { applyProofTarget } from "./proof-targets.ts";

/** Pin the exact comparator being reverted instead of silently accepting a new body. */
const REVIEW_COMPARATOR = `function compareSameInstantTagNames(a: string, b: string): number {
  const left = tagOrderKey(a);
  const right = tagOrderKey(b);
  const group = compareTagNames(left.group, right.group);
  if (group !== 0) return group;
  if (left.phase !== right.phase) return left.phase - right.phase;
  if (left.counter !== right.counter) return left.counter > right.counter ? -1 : 1;
  const identity = compareTagNames(left.identity, right.identity);
  if (identity !== 0) return identity;
  // Case aliases of one release: the all-lowercase spelling wins whenever it exists, so publishing an
  // uppercase alias later (V…, -RC.1) never changes the rendered heading of an unchanged changelog.
  const lowered = Number(a !== a.toLowerCase()) - Number(b !== b.toLowerCase());
  if (lowered !== 0) return lowered;
  return compareTagNames(a, b);
}
`;

/** Literal targets shared by the standalone proof and PR CI. */
export const stableReviewMutations = [
    { name: "pair-dependent-ordering", path: "src/release-context.ts", test: "release-context.test.ts", pattern: "uses a total alias-invariant order", from: REVIEW_COMPARATOR, to: `function compareSameInstantTagNames(a: string, b: string): number {
      const left = formatTagVersion(a).match(/^(\\d{4}\\.\\d{1,2}\\.\\d{1,2})(?:-(\\d+))?$/);
      const right = formatTagVersion(b).match(/^(\\d{4}\\.\\d{1,2}\\.\\d{1,2})(?:-(\\d+))?$/);
      if (left && right && left[1] === right[1]) {
        const x = BigInt(left[2] ?? "0"), y = BigInt(right[2] ?? "0");
        if (x !== y) return x > y ? -1 : 1;
      }
      return compareTagNames(a, b);
    }
` },
    { name: "case-sensitive-ref-guard", path: "test/git-fixture.ts", test: "stable-itemless-check.test.ts", pattern: "^alias fixture", from: "existing.toLowerCase() === name.toLowerCase()", to: "existing === name" },
    { name: "stale-options-contract", path: "docs/usage.md", test: "shipped-docs.test.ts", pattern: "documents the empty Unreleased exception", from: "Keep empty versioned release sections as `No changes.` (the requested `--version` or tag windows with `--all-release-tags`). Empty `Unreleased` sections are always omitted. Without this flag, empty release sections are omitted.", to: "Emit an empty section when no items match. When using `--all-release-tags`, empty release windows are omitted by default; pass this flag to keep them as `No changes.` sections." },
];

/** Run the behavioral reverts only on direct invocation. */
function main(): void {
  const scratch = newProofDirectory("pm-stable-review-revert-");
  try {
    stageProofWorkspace(scratch, ["src", "docs", "README.md", "CHANGELOG.md", "package.json"], ["stable-itemless-check.test.ts", "release-context.test.ts", "shipped-docs.test.ts", "git-fixture.ts"]);
    const env = proofEnvironment(scratch);
    for (const mutation of stableReviewMutations) {
      const file = join(scratch, mutation.path);
      const { source, original } = readProofSource(file);
      const run = () => spawnSync(process.execPath, ["--test", "--test-concurrency=2", `--test-name-pattern=${mutation.pattern}`, `test/${mutation.test}`], { cwd: scratch, encoding: "utf8", timeout: 120000, env });
      const fixed = run();
      assert.equal(fixed.status, 0, fixed.stdout + fixed.stderr);
      try {
        writeFileSync(file, applyProofTarget(source, mutation, mutation.name));
        const reverted = run();
        assert.equal(reverted.status, 1, reverted.stdout + reverted.stderr);
        assert.match(reverted.stdout, /fail 1\b/);
        assert.match(reverted.stdout, /ERR_ASSERTION|AssertionError/);
      } finally { writeFileSync(file, original); }
      const restored = run();
      assert.equal(restored.status, 0, restored.stdout + restored.stderr);
      assert.match(restored.stdout, /pass 1\b/);
      console.log(JSON.stringify({ mutation: mutation.name, fixed_pass: 1, reverted_fail: 1, restored_pass: 1 }));
    }
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}

if (isMainInvocation(process.argv, import.meta.url)) main();
