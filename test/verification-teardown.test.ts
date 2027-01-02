import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { readTrackerReleaseSnapshot } from "../src/milestones.ts";
import { childEnvironment } from "./support/child-environment.ts";
import { createLegacyClaimFixture, trackerFixture } from "./support/tracker-fixture.ts";

const repository = resolve(import.meta.dirname, "..");

/** Exercise each script's normal entry point with controlled failures and sibling scratch. */
function verifyFault(t: TestContext, command: string, fault: string, args: string[] = [], expectedStatus = 1) {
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
  assert.equal(result.status, expectedStatus, result.stderr);
  assert.equal(readFileSync(sibling, "utf8"), "keep");
  return { ...result, events: readFileSync(journal, "utf8").trim().split("\n"), remaining: readdirSync(parent) };
}

const bunRuns = ["run npm", "run add", "run cli", "run x", "remove pm-bunx-smoke-", "remove pm-bun-smoke-"];
test("the measured Bun smoke reports success after both installations and cleanup", (t) => {
  const { coverageGate } = JSON.parse(readFileSync("package.json", "utf8")) as { coverageGate: { sources: string[] } };
  assert.ok(coverageGate.sources.includes("scripts/bun-packed-smoke.ts"), "coverage gate must measure the Bun smoke");
  const result = verifyFault(t, "bun-packed-smoke", "success", [], 0);
  assert.match(result.stdout, /^Bun packed project install and bunx help passed$/m);
  assert.equal(result.stderr, "");
  assert.deepEqual(result.events, bunRuns);
  assert.deepEqual(result.remaining.sort(), ["events", "sibling"]);
});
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

for (const [command, fault, status, prefixes] of [
  ["bun-packed-smoke", "watchdog-exits", 1, ["pm-bunx-smoke-", "pm-bun-smoke-"]],
  ["accept-release-corrections", "watchdog-exits", 1, ["pm-correction-pack-"]],
  ["bun-packed-smoke", "watchdog-live", 1, ["pm-bunx-smoke-", "pm-bun-smoke-"]],
  ["bun-packed-smoke", "watchdog-SIGTERM", 143, ["pm-bunx-smoke-", "pm-bun-smoke-"]],
  ["bun-packed-smoke", "watchdog-SIGINT", 130, ["pm-bunx-smoke-", "pm-bun-smoke-"]],
  ["expected-refusal", "watchdog-refusal-SIGTERM", 143, ["pm-correction-pack-"]],
  ["expected-refusal", "watchdog-refusal-SIGINT", 130, ["pm-correction-pack-"]],
] as const) test(`${command} waits for writers on ${fault} before releasing owned scratch`, {
  skip: process.platform === "win32", timeout: 40_000,
}, t => {
  const parent = mkdtempSync(join(tmpdir(), "pm-watchdog-teardown-test-"));
  const journal = join(parent, "events");
  const pidFile = join(parent, "writer-pid");
  t.after(() => {
    if (existsSync(pidFile)) {
      const pid = Number(readFileSync(pidFile, "utf8"));
      if (Number.isSafeInteger(pid) && pid > 0) {
        try { process.kill(-pid, "SIGKILL"); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
      }
    }
    rmSync(parent, { recursive: true, force: true });
  });
  const last = fault.split("-").at(-1);
  const signal = last === "SIGTERM" || last === "SIGINT" ? last : undefined;
  const script = command === "expected-refusal" ? ["test/fixtures/sleeping-process-tree.ts", command] : [`scripts/${command}.ts`];
  const result = spawnSync(process.execPath, ["--import", "./test/support/verification-teardown-faults.ts", ...script], {
    // A writer that stays takes the whole grace of three seconds, and a busy host needs time beside it.
    cwd: repository, encoding: "utf8", timeout: 30_000,
    env: childEnvironment({ ...process.env, VERIFY_FAULT_PARENT: parent, VERIFY_FAULT_CASE: fault, PM_TEST_TIME_SCALE: signal ? "1" : "0.0007" }),
  });
  assert.ifError(result.error);
  const unconfirmed = fault === "watchdog-live" || command === "expected-refusal";
  if (unconfirmed) {
    // The writer's inherited pipes have closed, but its process group still has a live member.
    // The command has ended, but on a busy machine the member may still be starting.
    for (let waited = 0; waited < 4_000 && !existsSync(`${journal}.writer`); waited += 20) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    const writerPid = Number(readFileSync(`${journal}.writer`, "utf8"));
    assert.ok(Number.isSafeInteger(writerPid) && writerPid > 0 && process.kill(writerPid, 0));
    for (const prefix of prefixes) assert.ok(readdirSync(parent).some(entry => entry.startsWith(prefix)), prefix);
  }
  assert.match(result.stderr, signal ? new RegExp(`cancelled by ${signal}`) : /timed out after \d+ ms \(budget \d+ ms\)/);
  assert.match(result.stderr, /Termination failed.*controlled EPERM/);
  assert.equal(result.status, status, result.stderr);
  assert.equal(result.stdout, "");
  const events = readFileSync(journal, "utf8").trim().split("\n");
  const commands = command === "bun-packed-smoke" ? ["run npm", "run add"] : [command === "expected-refusal" ? "run node" : "run npm"];
  if (unconfirmed) {
    assert.match(result.stderr, /Writer exit could not be confirmed/);
    assert.deepEqual(events, commands);
  } else {
    assert.deepEqual(events, [...commands, "writer finished", ...prefixes.map(prefix => `remove ${prefix}`)]);
    for (const prefix of prefixes) assert.ok(!readdirSync(parent).some(entry => entry.startsWith(prefix)), prefix);
  }
});
