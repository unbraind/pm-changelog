import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runCreate, runInit } from "@unbrained/pm-cli/sdk";
import { describeChangelogDrift, formatChangelogDrift } from "pm-changelog";
import type { ChangelogDriftOptions, ChangelogDriftResult } from "pm-changelog";
import * as packageEntry from "pm-changelog";
import { describeChangelogDrift as describeSource, formatChangelogDrift as formatSource } from "../src/index.ts";
import { childEnvironment } from "./support/child-environment.ts";

// Check the shipped JavaScript and exercise the source for the native coverage gate.
const implementations = [
  { describe: describeChangelogDrift, format: formatChangelogDrift },
  { describe: describeSource, format: formatSource },
];

test("the built package root exports the public drift API without exposing its internal helpers", () => {
  assert.equal(typeof describeChangelogDrift, "function");
  assert.equal(typeof formatChangelogDrift, "function");
  assert.equal("observeCheckDrift" in packageEntry, false);
  assert.equal("describeCheckDrift" in packageEntry, false);
});

test("the public drift verdicts and diagnostic bytes agree with the built check", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "pm-public-drift-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
  const output = join(cwd, "CHANGELOG.md");
  const pmRoot = join(cwd, ".agents", "pm");
  await runInit("drift", { path: pmRoot }, { defaults: true, agentGuidance: "skip" });
  /** Seed a closed item and use the ID assigned by this tracker. */
  const addItem = async (id: string, title: string) => (await runCreate({
    id, title, type: "Task", status: "closed", createMode: "progressive",
    closeReason: `Delivered ${title}`, completedAt: "2026-12-08T12:00:00Z",
  }, { path: pmRoot })).item.id;
  const alpha = await addItem("alpha", "Alpha");
  const beta = await addItem("beta", "Beta");
  // Use mutable milestones so the writer compares the bodies without tag evidence.
  const args = ["--pm-root", pmRoot, "--output", output, "--group-by", "milestone",
    "--item-url-base", "https://example.org/items"];
  /** Run the standalone consumer entry against a real, non-Git tracker. */
  const run = (...flags: string[]) => spawnSync(process.execPath, [cli, ...args, ...flags],
    { cwd, encoding: "utf8", env: childEnvironment() });
  const projection = run("--stdout");
  assert.equal(projection.status, 0, projection.stderr);
  const generated = projection.stdout;
  const release = "Unreleased";
  const bullets = generated.split("\n").filter((line) => line.startsWith("- "));
  assert.equal(bullets.length, 2);
  assert.ok(bullets[0]!.includes(`[${alpha}]`));
  assert.ok(bullets[1]!.includes(`[${beta}]`));
  assert.ok(generated.includes(bullets.join("\n")));
  const reordered = generated.replace(bullets.join("\n"), [...bullets].reverse().join("\n"));
  const replaced = generated.replaceAll(alpha, "drift-old");
  const position = (row: number) => ({ section: release, row });
  const fixtures: [string, ChangelogDriftResult, string][] = [
    [reordered, {
      verdict: "order_only", membership_changed: false, changed_releases: [release],
      rows: [
        { item: beta, before: position(1), after: position(2) },
        { item: alpha, before: position(2), after: position(1) },
      ],
    }, "0 added, 0 removed"],
    [replaced, {
      verdict: "membership_changed", membership_changed: true, changed_releases: [release], rows: [],
    }, "1 added, 1 removed"],
  ];
  for (const [committed, expected, counts] of fixtures) {
    writeFileSync(output, committed);
    const check = run("--check", "--check-pending");
    assert.equal(check.status, 1, check.stderr);
    assert.equal(check.stdout, "");
    const header = `Changelog is out of date: ${output}\n`;
    assert.ok(check.stderr.startsWith(header), check.stderr);
    const end = check.stderr.indexOf("\nDrift classification:");
    assert.ok(end > header.length, check.stderr);
    const actualDiagnostic = check.stderr.slice(header.length, end);
    assert.ok(actualDiagnostic.startsWith(`Drift: ${counts},`), actualDiagnostic);
    for (const { describe, format } of implementations) {
      const report = describe(committed, generated, { checkPending: true });
      assert.deepEqual(report, expected);
      assert.deepEqual(JSON.parse(JSON.stringify(report)), expected);
      assert.deepEqual(Buffer.from(format(committed, generated, { checkPending: true })), Buffer.from(actualDiagnostic));
    }
  }
});

test("pending scope and link withholding are available through the public options", () => {
  const committed = "# Changelog\n\n## Next\n\n- Before [cite](https://example.org/before)\n";
  const generated = committed.replace("Before", "After").replace("/before", "/after");
  const options: ChangelogDriftOptions = { pendingReleaseHeading: "Next", hideRowLinks: true };
  for (const { describe, format } of implementations) {
    const before = committed.replace("## Next", "## Unreleased");
    const after = generated.replace("## Next", "## Unreleased");
    assert.deepEqual(describe(before, after), {
      verdict: "other", membership_changed: false, changed_releases: [], rows: [],
    });
    assert.equal(format(before, after), format(before, before, {}));
    assert.deepEqual(describe(committed, generated, options), {
      verdict: "other", membership_changed: false, changed_releases: [], rows: [],
    });
    const strict = { ...options, checkPending: true };
    assert.deepEqual(describe(committed, generated, strict), {
      verdict: "membership_uncertain", membership_changed: false, changed_releases: ["Next"], rows: [],
    });
    const diagnostic = format(committed, generated, strict);
    assert.match(diagnostic, /Unidentified: committed Next #1 \[text withheld\]$/);
    assert.doesNotMatch(diagnostic, /https:\/\//);
  }
});
