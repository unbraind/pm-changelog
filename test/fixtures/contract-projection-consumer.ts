/** Real installed-package acceptance; inputs are synthetic caller projections. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { decode } from "@toon-format/toon";
import { listAllComplete, runCreate, runInit } from "@unbrained/pm-cli/sdk";
import { activateExtensionForTest, runRegisteredCommandForTest } from "@unbrained/pm-cli/sdk/testing";
import { auditChangelogClaims, buildChangelogDocument, createChangelog, createChangelogSummary, createReleaseMilestone, DirectoryReleaseMilestoneStore, formatClaimAudit, formatSummaryLine, resolveTrackerReleaseHistory } from "pm-changelog";
import type { PmItem } from "pm-changelog";
import extension from "pm-changelog/extension";

const cwd = process.argv[2]; assert.ok(cwd);
const root = join(cwd, ".agents/pm");
await runInit("pm", { path: root }, { defaults: true, agentGuidance: "skip" });
await runCreate({ title: "Native fixture", type: "Task", status: "closed", closeReason: "Delivered PR #12", createMode: "progressive" }, { path: root, author: "fixture" });
const native = (await listAllComplete({}, { pmRoot: root })).items[0] as PmItem;
const declaration = { before: "Allowed", after: "Refused", migrate: "Handle the refusal" };
const item = { ...native, title: "Declared\n behavior\r\nchanged", contract_change: null, metadata: { contract_change: declaration } };
const neutral: PmItem = { ...native, id: "fixture-neutral", title: "Neutral closure", type: "Issue", close_reason: "Investigation complete",
  files: [], tests: [], links: [], resolution: undefined, actual_result: undefined, contract_change: {}, metadata: undefined };
const capture = await createReleaseMilestone(new DirectoryReleaseMilestoneStore(root), "1.0.0", { capturedAt: new Date().toISOString(), items: [item, neutral] });
const history = resolveTrackerReleaseHistory([capture], []);
const entries = createChangelogSummary({ ...history, entryFrom: "close_reason" });
assert.equal(entries.length, 2);
assert.equal(entries[0].title, "Declared behavior changed");
assert.equal(formatSummaryLine(entries[0]).split("\n").length, 1);
const document = buildChangelogDocument(history);
assert.equal(document.releases[0].sections[0].items[0].title, entries[0].title);
assert.deepEqual(document.releases[0].sections[0].items[0].contract_change, declaration);
assert.match(createChangelog(history).markdown, /Allowed → Refused\. Migrate: Handle the refusal/);
const neutralDocument = document.releases[0].sections.flatMap((section) => section.items).find((row) => row.id === neutral.id)!;
assert.equal(neutralDocument.title, "Neutral closure");
assert.deepEqual(neutralDocument.contract_change, { before: "", after: "", migrate: "" });
const report = auditChangelogClaims(history);
const neutralClaim = report.claims.find((claim) => claim.items.includes(neutral.id!))!;
assert.deepEqual(neutralClaim.gaps, ["contract_change", "delivery", "migration", "test_result", "tests"]);
assert.equal(report.claims[0].gaps.includes("migration"), false);
assert.equal(report.claims[0].gaps.includes("contract_change"), false);
/** TOON's documented JSON scalar columns preserve the complete claim arrays. */
function toonClaims(output: string): unknown {
  const decoded = decode(output) as { claims: { items: string; gaps: string }[] };
  return decoded.claims.map((row) => ({ ...row, items: JSON.parse(row.items), gaps: JSON.parse(row.gaps) }));
}
assert.deepEqual(toonClaims(formatClaimAudit(report, "toon")), report.claims);
const cli = join(dirname(fileURLToPath(import.meta.resolve("pm-changelog/package.json"))), "dist/cli.js");
/** Invoke the installed CLI with the same runtime as its SDK consumer. */
function run(args: string[], milestones = true): string {
  const result = spawnSync(process.execPath, [cli, ...args, ...(milestones ? ["--milestones"] : []), "--pm-root", root], { cwd, env: process.env, encoding: "utf8", timeout: 30000 });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}
assert.equal(run(["--summary"]).trimEnd().split("\n").length, entries.length);
assert.equal(JSON.parse(run(["--summary", "--format", "json"])).entries[0].title, entries[0].title);
assert.deepEqual(JSON.parse(run(["--changelog-json"])).releases[0].sections[0].items[0].contract_change, declaration);
assert.match(run(["--stdout"]), /Allowed → Refused\. Migrate: Handle the refusal/);
assert.deepEqual(toonClaims(run(["audit"])), JSON.parse(run(["audit", "--format", "json"])).claims);
const input = join(cwd, "items.json"); writeFileSync(input, JSON.stringify([item, neutral]));
assert.equal(JSON.parse(run(["--input", input, "--summary", "--format", "json"], false)).entries[0].title, entries[0].title);
assert.deepEqual(JSON.parse(run(["--input", input, "--changelog-json"], false)).releases[0].sections[0].items[0].contract_change, declaration);
const activated = await activateExtensionForTest(extension, { name: "pm-changelog", capabilities: ["commands", "schema", "importers", "renderers"] });
assert.deepEqual(activated.failed, []);
const plain = await runRegisteredCommandForTest(activated.commands, { command: "changelog generate", pmRoot: root, options: { milestones: true, summary: true } });
assert.equal((plain.result as { summary: string }).summary.split("\n").length, entries.length);
const json = await runRegisteredCommandForTest(activated.commands, { command: "changelog generate", pmRoot: root, options: { milestones: true, summary: true, format: "json" } });
assert.equal(JSON.parse((json.result as { output: string }).output).entries[0].title, entries[0].title);
for (const format of ["json", "toon"]) {
  const audit = await runRegisteredCommandForTest(activated.commands, { command: "changelog audit", pmRoot: root, global: { json: false }, options: { milestones: true, format: format === "json" ? "json" : "md" } });
  const output = (audit.result as { output: string }).output;
  if (format === "json") assert.deepEqual(JSON.parse(output), report);
  else assert.deepEqual(toonClaims(output), report.claims);
}
const url = "https://github.com/example/project/issues/42";
const paired = [
  { ...native, id: "fixture-delivery", tags: ["gh:example/project#42"] },
  { ...neutral, id: "fixture-mirror", author: "pm-github", github_url: url, contract_change: undefined,
    dependencies: [{ id: "fixture-delivery", kind: "related" }] },
];
writeFileSync(input, JSON.stringify(paired));
const packedDocument = buildChangelogDocument({ items: paired });
assert.equal(packedDocument.item_count, 1);
assert.deepEqual(packedDocument.releases[0].sections[0].items[0].linked_issue, { mirror_id: "fixture-mirror" });
assert.deepEqual(JSON.parse(run(["--input", input, "--changelog-json"], false)), JSON.parse(JSON.stringify(packedDocument)));
assert.equal(run(["--input", input, "--stdout"], false), createChangelog({ items: paired }).markdown);
const verified = buildChangelogDocument({ items: paired, includeLinks: true, publicGithubRepositories: new Set(["example/project"]) });
assert.deepEqual(verified.releases[0].sections[0].items[0].linked_issue, { mirror_id: "fixture-mirror", url });
const breakingPair = [paired[0], { ...paired[1], close_reason: "Fixed input handling", breaking: true }];
writeFileSync(input, JSON.stringify(breakingPair));
const packedBreaking = buildChangelogDocument({ items: breakingPair, breakingChanges: true, suggestSemver: true });
assert.equal(packedBreaking.suggested_semver?.bump, "major");
assert.deepEqual(packedBreaking.releases[0].breaking_changes?.map(row => [row.id, row.linked_issue]),
  [["fixture-delivery", { mirror_id: "fixture-mirror" }]]);
assert.deepEqual(JSON.parse(run(["--input", input, "--changelog-json", "--breaking-changes", "--suggest-semver"], false)),
  JSON.parse(JSON.stringify(packedBreaking)));
const contractPair = [paired[0], { ...paired[1], contract_change: declaration }];
writeFileSync(input, JSON.stringify(contractPair));
const packedContract = buildChangelogDocument({ items: contractPair });
assert.deepEqual(packedContract.releases[0].sections.map(section => [section.heading, section.items[0].contract_change]),
  [["Changed (SDK contract)", declaration]]);
assert.deepEqual(JSON.parse(run(["--input", input, "--changelog-json"], false)), JSON.parse(JSON.stringify(packedContract)));
assert.equal(existsSync(join(cwd, ".git")), false);
console.log("packed projections passed: SDK, CLI, host, Markdown, JSON, TOON, non-git tracker");
