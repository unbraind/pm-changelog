import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { childEnvironment } from "./support/child-environment.ts";
import { scratchDirectory } from "./support/scratch.ts";

const cases = [
  ["prove-stable-review-revert", "src/release-context.ts"],
  ["prove-itemless-pending-revert", "src/generator.ts"],
  ["prove-check-generator-drift-revert", "tracker"],
] as const;

for (const [script, target] of cases) {
  for (const [operationFails, cleanupFails] of [[true, true], [false, true], [true, false]] as const) {
    test(`${script} restoration with operation failure ${operationFails} and restoration failure ${cleanupFails}`, (t) => {
      const parent = scratchDirectory(t, "pm-proof-restoration-fault-");
      const sibling = join(parent, "sibling");
      writeFileSync(sibling, "retain sister workspace");
      const source = target === "tracker" ? ".agents/pm/issues/pmc-total-item-order.toon" : target;
      const original = readFileSync(source);
      const args = target === "tracker" ? ["--input-type=module", "--eval", [
        'import { proveGeneratorDrift } from "./scripts/prove-check-generator-drift-revert.ts";',
        'await proveGeneratorDrift(/^remove-2026-11-7-upgrade-action$/);',
      ].join("\n")] : [`scripts/${script}.ts`];
      const result = spawnSync(process.execPath, ["--import", "./test/support/nested-proof-teardown-faults.ts", ...args], {
        encoding: "utf8", timeout: 90_000,
        env: childEnvironment({
          PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec,
          PATHEXT: process.env.PATHEXT, NODE_OPTIONS: process.env.NODE_OPTIONS,
          PM_TEST_TIME_SCALE: process.env.PM_TEST_TIME_SCALE, PROOF_FAULT_PARENT: parent, PROOF_FAULT_TARGET: target,
          PROOF_OPERATION_FAILS: String(Number(operationFails)), PROOF_CLEANUP_FAILS: String(Number(cleanupFails)),
        }),
      });
      const output = result.stdout + result.stderr;
      assert.equal(result.status, 1, result.error?.message ?? output);
      const label = target === "tracker" ? "tracker" : "source";
      assert.deepEqual(readFileSync(join(parent, "events"), "utf8").trim().split("\n"), [
        "fixed control exited", `mutate ${label}`, "reverted control exited", `restore ${label}`,
        ...(target === "tracker" ? ["restored control exited"] : []),
        "remove workspace",
      ]);
      assert.deepEqual(readdirSync(parent).sort(), ["events", "sibling"]);
      assert.equal(readFileSync(sibling, "utf8"), "retain sister workspace");
      assert.deepEqual(readFileSync(source), original);
      assert.match(output, operationFails ? /reverted control failed/ : new RegExp(`${label} restoration denied`));
      if (operationFails) assert.doesNotMatch(output, /restoration denied/);
    });
  }
}
