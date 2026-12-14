import assert from "node:assert/strict";
import { withTeardownSync } from "../src/teardown.ts";
import type { SpawnSyncReturns } from "node:child_process";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { normalizeLineEndings } from "../src/line-endings.ts";

/** Canonicalize checkout text in the disposable package before reading seams or running controls. */
export function normalizeDriftProofInputs(scratch: string): void {
  for (const entry of readdirSync(scratch, { withFileTypes: true })) {
    const path = join(scratch, entry.name);
    if (entry.isDirectory()) normalizeDriftProofInputs(path);
    if (!entry.isFile() || !/\.(?:ts|md|json|ya?ml)$/.test(entry.name)) continue;
    const source = readFileSync(path, "utf8");
    const normalized = normalizeLineEndings(source);
    if (source !== normalized) writeFileSync(path, normalized);
  }
}

/** Run the same selected tests against the fixed, mutated and restored target. */
export function proveDriftMutation(
  run: () => SpawnSyncReturns<string>,
  expectedFailures: number,
  withMutation: (check: () => void) => void,
) {
  /** Count passing assertions from the selected file and pattern. */
  function control(phase: string): number {
    const result = run();
    assert.equal(result.status, 0, `${phase} control: ${result.stdout}${result.stderr}`);
    // Node can report the file itself as one passing test after an empty TAP plan.
    assert.doesNotMatch(result.stdout, /^1\.\.0\s*$/m, `${phase} control matched no tests`);
    const count = Number(/^# pass (\d+)\s*$/m.exec(result.stdout)?.[1]);
    assert.ok(count >= expectedFailures, `${phase} control selected too few passing tests: ${result.stdout}`);
    return count;
  }

  const fixed = control("fixed");
  let detected = false;
  withTeardownSync(() => {
    withMutation(() => {
      const result = run();
      assert.equal(result.status, 1, result.stdout + result.stderr);
      assert.match(result.stdout, new RegExp(`^# fail ${expectedFailures}\\s*$`, "m"));
      assert.match(result.stdout, /ERR_ASSERTION|AssertionError/);
      detected = true;
    });
    assert.ok(detected, "Mutation was never tested");
  }, () => {
    assert.equal(control("restored"), fixed, "Restoration changed the selected pass count");
  });
  return { fixed_pass: fixed, reverted_fail: expectedFailures, restored_pass: fixed };
}
