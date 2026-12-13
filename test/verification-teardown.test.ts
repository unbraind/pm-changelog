import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { readTrackerReleaseSnapshot } from "../src/milestones.ts";
import { childEnvironment } from "./support/child-environment.ts";
import { createLegacyClaimFixture, trackerFixture } from "./support/tracker-fixture.ts";

const repository = resolve(import.meta.dirname, "..");

/** Exercise each script's normal entry point with controlled failures and sibling scratch. */
function verifyFault(t: TestContext, command: string, fault: string, args: string[] = []) {
  const parent = mkdtempSync(join(tmpdir(), "pm-verification-teardown-test-"));
  const sibling = join(parent, "sibling");
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  writeFileSync(sibling, "keep");
  const journal = join(parent, "events");
  writeFileSync(journal, "");
  const result = spawnSync(process.execPath, ["--import", "./test/support/verification-teardown-faults.ts", `scripts/${command}.ts`, ...args], {
    cwd: repository, encoding: "utf8", timeout: 15_000,
    env: childEnvironment({ ...process.env, VERIFY_FAULT_PARENT: parent, VERIFY_FAULT_CASE: fault }),
  });
  assert.equal(result.status, 1, result.stderr);
  assert.equal(readFileSync(sibling, "utf8"), "keep");
  return { ...result, events: readFileSync(journal, "utf8").trim().split("\n"), remaining: readdirSync(parent) };
}

const bunRuns = ["run npm", "run add", "run cli", "run x", "remove pm-bunx-smoke-", "remove pm-bun-smoke-"];
for (const [fault, diagnostic, expected] of [
  ["operation", /bunx command failed/, bunRuns],
  ["cleanup", /scratch removal denied/, bunRuns],
  ["allocate", /ephemeral creation denied/, ["remove pm-bun-smoke-"]],
] as const) {
  test(`Bun smoke handles ${fault} before releasing all owned scratch`, (t) => {
    const result = verifyFault(t, "bun-packed-smoke", fault);
    assert.match(result.stderr, diagnostic);
    assert.equal(result.stdout, "");
    assert.deepEqual(result.events, expected);
    assert.equal(result.remaining.filter((entry) => entry.startsWith("pm-bun-smoke-")).length, fault === "allocate" ? 1 : 0);
  });
}

const verificationCommands = [
  ["accept-markdown-retention", /verification command failed/, "pm-markdown-consumers-", "npm", []],
  ["accept-stable-review", /verification command failed/, "pm-stable-review-pack-", "npm", []],
  ["accept-release-corrections", /Packed command failed with status 7/, "pm-correction-pack-", "npm", []],
  ["verify-stable-check-fleet", /verification command failed/, "pm-stable-fleet-", "git", ["."]],
] as const;

const proofCommands = [
  ["prove-agent-contract-drift-revert", "pm-drift-revert-"],
  ["prove-check-generator-drift-revert", "pm-check-drift-revert-"],
  ["prove-contract-changes-revert", "pm-contract-revert-"],
  ["prove-empty-unreleased-revert", "pm-empty-unreleased-revert-"],
  ["prove-include-empty-tracker-revert", "pm-native-tracker-revert-"],
  ["prove-itemless-fleet-churn", "pm-itemless-fleet-"],
  ["prove-itemless-pending-revert", "pm-itemless-revert-"],
  ["prove-markdown-retention-revert", "pm-markdown-revert-"],
  ["prove-stable-fixture-hygiene", "pm-stable-hygiene-proof-"],
  ["prove-stable-itemless-check-revert", "pm-stable-revert-"],
  ["prove-stable-review-revert", "pm-stable-review-revert-"],
  ["verify-release-lifecycles", "pm-lifecycle-reverts-"],
] as const;

const cases = [
  ...verificationCommands.map(([command, diagnostic, prefix, executable, args]) => ({
    command, fault: "acceptance", diagnostic, prefix, event: `run ${executable}`, args: [...args],
  })),
  ...proofCommands.map(([command, prefix]) => ({
    command, fault: "proof", diagnostic: /proof staging denied/, prefix, event: "stage inputs", args: [],
  })),
];

for (const { command, fault, diagnostic, prefix, event, args } of cases) {
  test(`${command} preserves operation failure when scratch removal fails`, (t) => {
    const result = verifyFault(t, command, fault, args);
    assert.match(result.stderr, diagnostic);
    assert.deepEqual(result.events, [event, `remove ${prefix}`]);
  });
}

test("validate-release-corrections preserves copy failure when scratch removal fails", async (t) => {
  const { root } = await trackerFixture(t, "pm-correction-validation-fixture-", "validate");
  await createLegacyClaimFixture(root, "fixture", "validate-claim", "Released wording");
  await readTrackerReleaseSnapshot(root);
  const result = verifyFault(t, "validate-release-corrections", "proof", [root]);
  assert.match(result.stderr, /proof staging denied/);
  assert.deepEqual(result.events, ["stage inputs", "remove pm-correction-public-"]);
});
