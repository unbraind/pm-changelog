import { scratchDirectory } from "./support/scratch.ts";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import { describeCheckDrift, observeCheckDrift } from "../src/check-diagnostics.ts";
import { regenerationCommand } from "../src/check-drift.ts";
import { createChangelog, writeChangelog } from "../src/generator.ts";
import { fixtureEnvironment, initGitFixture, textGitFixture } from "./git-fixture.ts";

/** Build a release with the generator's normal heading and row layout. */
function release(name: string, ...rows: string[]): string {
  return `## ${name}\n\n### Fixed\n\n${rows.map((row) => "- " + row).join("\n")}\n\n`;
}

/** Reverse the two adjacent list entries without changing any other bytes. */
function reverseTwoRows(markdown: string): string {
  const rows = markdown.split("\n").filter((line) => line.startsWith("- "));
  assert.equal(rows.length, 2);
  return markdown.replace(rows.join("\n"), [rows[1], rows[0]].join("\n"));
}

/** Check the exact strict order-only receipt and repair guidance. */
function assertOrderRepair(reordered: string, expected: string, options: Parameters<typeof describeCheckDrift>[2], heading: string): void {
  const receipt = describeCheckDrift(reordered, expected, options, {}, ["pm-changelog"]);
  assert.equal(receipt.details.drift.order_only, true);
  assert.deepEqual(receipt.details.drift.affected_sections, [heading]);
  assert.equal(receipt.guidance?.command, "pm-changelog");
}

/** Distinguish moved rows from a proved order-only change. */
function assertUnprovenOrder(before: string, after: string) {
  const { drift } = describeCheckDrift(before, after, { items: [] }, {}, ["pm-changelog"]).details;
  assert.equal(drift.rows_moved, 2);
  assert.equal(drift.order_only, false);
  return drift;
}

test("#517 regeneration suggestions drop the omission check along with the check mode", () => {
  const plan = regenerationCommand({ check: true, "fail-on-omitted": true, output: "CHANGELOG.md" }, ["pm-changelog"]);
  assert.deepEqual(plan.argv, ["pm-changelog", "--output=CHANGELOG.md"]);
});

test("shared citations in different releases remain unidentified when an occurrence disappears", () => {
  const citation = " ([#42](https://github.com/example/project/issues/42))";
  const old = release("2.0.0", "Change" + citation) + release("1.0.0", "Change" + citation);
  const after = release("2.0.0", "Change" + citation);
  const options = { items: [{ id: "pm-survivor", title: "Change", tags: ["gh:example/project#42"], type: "Fix", status: "closed" }] };
  const { drift } = describeCheckDrift(old, after, options, {}, ["pm-changelog"]).details;
  assert.deepEqual([drift.items_added, drift.items_removed, drift.membership_uncertain], [0, 0, true]);
  assert.equal(drift.unidentified_rows_count, 1);
  assert.deepEqual(drift.unidentified_rows, [{ side: "committed", section: "1.0.0", row: 1, text: "Change" + citation }]);
  const both = describeCheckDrift(old, "", { items: [] }, {}, ["pm-changelog"]).details.drift;
  assert.equal(both.unidentified_rows_count, 2);
  assert.deepEqual(both.unidentified_rows?.map(({ section }) => section), ["2.0.0", "1.0.0"]);
});

test("only strict failure receipts include stale Unreleased rows", () => {
  const pending = release("Unreleased", "Stale ([pm-stale](https://example.com/items/pm-stale.toon))");
  const versioned = release("2.0.0", "Stable ([pm-stable](https://example.com/items/pm-stable.toon))");
  const after = "# Current title\n\n" + versioned.trimEnd() + "\n";
  for (const oldBody of [pending + versioned, versioned + pending]) {
    for (const checkPending of [false, true]) {
      const { drift } = describeCheckDrift("# Old title\n\n" + oldBody.trimEnd() + "\n", after, { items: [], checkPending }, {}, ["pm-changelog"]).details;
      assert.deepEqual([drift.items_removed, drift.affected_sections], checkPending ? [1, ["Unreleased"]] : [0, []]);
    }
  }
});

test("receipts use the writer's indented ATX heading identities", () => {
  const title = "# Changelog\n\n";
  const pending = release("Unreleased", "Stale ([pm-stale](https://example.com/items/pm-stale.toon))")
    .replace("## Unreleased", "  ## Unreleased ###") + "Pending context.\n\n";
  const released = release("2.0.0", "Stable ([pm-stable](https://example.com/items/pm-stable.toon))")
    .replace("## 2.0.0", "   ## 2.0.0 ##");
  const before = title + pending + released;
  const after = title + released.replace("Stable", "Updated");
  for (const checkPending of [false, true]) {
    const { drift } = describeCheckDrift(before, after, { items: [], checkPending }, {}, ["pm-changelog"]).details;
    assert.equal(drift.items_removed, checkPending ? 1 : 0);
    assert.deepEqual(drift.affected_sections, checkPending ? ["Unreleased", "2.0.0"] : ["2.0.0"]);
  }
});

test("ordinary receipts preserve released hard breaks beside trailing pending notes", () => {
  const releaseWithBreak = release("2.0.0", "Stable  ");
  const pending = release("Unreleased", "Stale");
  const after = release("2.0.0", "Stable").trimEnd() + "\n";
  for (const before of [releaseWithBreak.slice(0, -1), releaseWithBreak + pending]) {
    const { drift } = describeCheckDrift(before, after, { items: [] }, {}, ["pm-changelog"]).details;
    assert.deepEqual(drift.affected_sections, ["2.0.0"]);
    assert.equal(drift.order_only, false);
  }
});

test("ordinary receipts preserve content after an Unreleased section's heading boundary", () => {
  const pending = release("Unreleased", "Stale ([pm-stale](https://example.com/items/pm-stale.toon))");
  const beforeRelease = release("2.0.0", "A", "B");
  const afterRelease = release("2.0.0", "B", "A");
  for (const heading of ["# Appendix", "Appendix\n========", "Appendix\n--------"]) {
    const appendix = `${heading}\n\nExisting prose.\n\n`;
    const before = pending + appendix + beforeRelease;
    for (const prefix of [release("Unreleased", "Fresh"), ""]) {
      const after = prefix + appendix + afterRelease;
      const unchangedAppendix = describeCheckDrift(before, after, { items: [] }, {}, ["pm-changelog"]);
      assert.equal(unchangedAppendix.details.drift.order_only, true, heading);
      assert.equal(unchangedAppendix.guidance, undefined, heading);
      const editedAppendix = describeCheckDrift(before, after.replace("Existing prose", "Updated prose"), { items: [] }, {}, ["pm-changelog"]);
      assert.equal(editedAppendix.details.drift.items_removed, 0, heading);
      assert.equal(editedAppendix.details.drift.rows_moved, 2, heading);
      assert.equal(editedAppendix.details.drift.order_only, false, heading);
      assert.equal(editedAppendix.guidance, undefined, heading);
    }
  }
});

test("strict order-only checks offer regeneration for pending and mutable milestone groups", (t) => {
  const cwd = scratchDirectory(t, "pm-mutable-order-");
  const items = [
    { id: "alpha", title: "Alpha", type: "Task", status: "closed", milestone: "Next" },
    { id: "beta", title: "Beta", type: "Task", status: "closed", milestone: "Next" },
  ];
  for (const [groupBy, heading] of [["release", "Unreleased"], ["milestone", "Next"]] as const) {
    const output = join(cwd, `${groupBy}.md`);
    const options = { items, groupBy, output };
    const generated = writeChangelog(options).markdown;
    const reordered = reverseTwoRows(generated);
    writeFileSync(output, reordered);
    const check = { ...options, checkPending: true };
    const result = writeChangelog(check);
    assert.equal(result.changed, true);
    assertOrderRepair(reordered, result.markdown, check, heading);
    writeChangelog(options);
    assert.equal(writeChangelog(check).changed, false);
  }
});

test("strict prepared-release reorder guidance refreshes notes without rewriting published sections", (t) => {
  const cwd = scratchDirectory(t, "pm-prepared-order-");
  const heading = "2.0.0 - 2026-11-30";
  const published = "## 1.0.0 - 2026-11-29";
  const taggedBlock = `${published}\n\n### Other\n\n- Published entry  \n`;
  initGitFixture(cwd, ["-b", "main"]);
  const git = textGitFixture(cwd, fixtureEnvironment());
  writeFileSync(join(cwd, "CHANGELOG.md"), "# Changelog\n\n" + taggedBlock);
  git("add", "CHANGELOG.md");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false",
    "commit", "-m", "Record the published notes");
  git("tag", "--no-sign", "v1.0.0");
  const options = {
    gitCwd: cwd,
    changelogPath: "CHANGELOG.md",
    items: [
      { title: "First feature", type: "Feature", status: "closed", completed_at: "2026-11-30T10:00:00Z" },
      { title: "Another feature", type: "Feature", status: "closed", completed_at: "2026-11-30T11:00:00Z" },
      { title: "Published entry", type: "Task", status: "closed", completed_at: "2026-11-29T10:00:00Z" },
    ],
    releaseWindows: [
      { heading, releaseTag: "v2.0.0", pending: true as const, since: "2026-11-29T12:00:00Z" },
      { heading: published.slice(3), releaseTag: "v1.0.0", until: "2026-11-29T12:00:00Z" },
    ],
  };
  for (const mode of ["replace", "prepend"] as const) {
    const write = { ...options, mode, output: join(cwd, `${mode}.md`) };
    const fresh = writeChangelog(write).markdown;
    const publishedStart = fresh.indexOf(published);
    assert.ok(publishedStart > 0);
    const publishedBytes = fresh.slice(publishedStart);
    assert.equal(publishedBytes, taggedBlock);
    const pending = fresh.slice(0, publishedStart);
    const reorderedPending = reverseTwoRows(pending);
    const reordered = reorderedPending + publishedBytes;
    writeFileSync(write.output, reordered);
    assert.equal(writeChangelog({ ...write, check: true }).classification, "pending_only");
    const strict = { ...write, checkPending: true };
    const result = writeChangelog(strict);
    assert.equal(result.changed, true);
    assertOrderRepair(reordered, result.markdown, strict, heading);

    writeFileSync(write.output, reorderedPending + publishedBytes.replace(/  \n$/u, "\n"));
    assert.equal(writeChangelog(strict).markdown, fresh);
    assert.equal(writeChangelog(write).markdown, fresh);
    assert.equal(readFileSync(write.output, "utf8"), fresh);

    const staleHeading = reorderedPending.replace(heading, "2.0.0 - 2026-11-28");
    writeFileSync(write.output, staleHeading + publishedBytes);
    assert.equal(writeChangelog({ ...write, check: true }).changed, true);
    assert.equal(writeChangelog(write).markdown, fresh);
  }
});

test("parenthetical titles supplied without a rendered ID stay unidentified", () => {
  const old = release("1.0.0", "Support HTTPS (stable)");
  const after = release("1.0.0", "Support HTTPS (beta)");
  const { drift } = describeCheckDrift(old, after, { items: [] }, {}, ["pm-changelog", "--stdin"]).details;
  assert.deepEqual([drift.items_added, drift.items_removed, drift.membership_uncertain], [0, 0, true]);
  assert.deepEqual(drift.unidentified_rows, [
    { side: "committed", section: "1.0.0", row: 1, text: "Support HTTPS (stable)" },
    { side: "generated", section: "1.0.0", row: 1, text: "Support HTTPS (beta)" },
  ]);
});

test("drift membership compares item identities even when the counts are equal", () => {
  const before = release("2.0.0", "Old name ([pm-old](https://example.com/items/pm-old.toon))", "Existing ([PM-Keep\\_legacy](https://example.com/items/PM-Keep_legacy.toon))");
  const after = release("2.0.0", "New item ([pm-new](https://example.com/items/pm-new.toon))", "Updated title ([pm-keep\\_legacy](https://example.com/tasks/pm-keep_legacy.toon))");
  assert.deepEqual(observeCheckDrift(before, after), {
    items_added: 1, items_removed: 1, sections_changed: 1, rows_moved: 0, rows_reassigned: 0,
    membership_changed: true, order_only: false, affected_sections: ["2.0.0"], moved_rows: [],
  });
});

test("drift names both releases when the same item changes release", () => {
  const before = release("2.0.0", "Stable ([pm-stable](https://example.com/items/pm-stable.toon))") + release("1.0.0", "Original ([pm-moved](https://example.com/items/pm-moved.toon))");
  const after = release("2.0.0", "Stable ([pm-stable](https://example.com/items/pm-stable.toon))", "Renamed ([pm-moved](https://example.com/items/pm-moved.toon))") + release("1.0.0", "Other ([pm-new](https://example.com/items/pm-new.toon))");
  const drift = observeCheckDrift(before, after);
  assert.equal(drift.rows_reassigned, 1);
  assert.equal(drift.rows_moved, 1);
  assert.deepEqual(drift.affected_sections, ["2.0.0", "1.0.0"]);
  assert.deepEqual(drift.moved_rows, [{ item: "pm-moved", before: { section: "1.0.0", row: 1 }, after: { section: "2.0.0", row: 2 } }]);
  const receipt = describeCheckDrift(before, after, { items: [] }, {}, ["pm-changelog"]);
  assert.match(receipt.message, /Moved: pm-moved 1.0.0 #1 → 2.0.0 #2/);
  assert.equal(receipt.guidance, undefined);
  const onlyReassigned = observeCheckDrift(before, after.replace("- Other ([pm-new](https://example.com/items/pm-new.toon))\n", ""));
  assert.equal(onlyReassigned.membership_changed, false);
  assert.equal(onlyReassigned.order_only, false);
  const regrouped = observeCheckDrift(after, after.replace("### Fixed", "### Added"));
  assert.deepEqual([regrouped.items_added, regrouped.items_removed], [0, 0]);
});

test("drift reports exact counts ahead of bounded section and move samples", () => {
  const rows = Array.from({ length: 10 }, (_, index) => `Item ([pm-${index}](https://example.com/items/pm-${index}.toon))`);
  const versions = Array.from({ length: 8 }, (_, index) => `release-${index}`);
  const before = versions.map((version) => release(version, ...rows)).join("");
  const after = versions.map((version) => release(version, ...[...rows].reverse())).join("");
  const drift = observeCheckDrift(before, after);
  assert.equal(drift.sections_changed, 8);
  assert.equal(drift.rows_moved, 80);
  assert.equal(drift.membership_changed, false);
  assert.equal(drift.order_only, true);
  assert.deepEqual(drift.affected_sections, versions.slice(0, 5));
  assert.equal(drift.moved_rows.length, 5);
  assert.deepEqual(drift.moved_rows[0], { item: "pm-0", before: { section: "release-0", row: 1 }, after: { section: "release-0", row: 10 } });
  const refusal = describeCheckDrift(before, after, { items: [] }, {}, ["pm-changelog"]);
  assert.match(refusal.message, /sections changed: 8[\s\S]*Sections: release-0, release-1, release-2, …/);
  assert.equal(refusal.guidance, undefined);
});

test("drift keeps rendered mirrors, duplicate breaking rows and optional entry trailers in the same item set", () => {
  const mirror = " ([pm-mirror](https://example.com/issues/pm-mirror.toon))";
  const issue = " ([#42](https://github.com/example/project/issues/42))";
  const old = release("1.0.0", "Delivery ([pm-local](https://example.com/items/pm-local.toon))", `Mirror${mirror}`, "Delivery ([pm-local](https://example.com/items/pm-local.toon))");
  const next = release("1.0.0", `Delivery ([pm-local](https://example.com/items/pm-local.toon))${mirror}${issue} _type:Task_ [link](https://example.com/) — See also \\(text\\)`);
  assert.equal(observeCheckDrift(old, next).membership_changed, false);
  assert.equal(observeCheckDrift(old, release("1.0.0", "Delivery ([pm-local](https://example.com/tasks/pm-local.toon))" + mirror)).membership_changed, false);
  assert.equal(observeCheckDrift(release("1.0.0", "Delivered (end-to-end) ([pm-local](https://example.com/items/pm-local.toon))"),
    release("1.0.0", "Delivered (quickstart) ([pm-local](https://example.com/items/pm-local.toon))")).membership_changed, false);
  assert.equal(observeCheckDrift(next, release("1.0.0", "Delivery ([pm-local](https://example.com/items/pm-local.toon))")).items_removed, 1);
});

test("drift keeps prose and fences out of row membership and reports section-only changes", () => {
  const first = release("2.0.0", "Stay ([pm-one](https://example.com/items/pm-one.toon))") + "```md\n## Faux\n- Sample ([pm-fenced](https://example.com/items/pm-fenced.toon))\n```\n\n> - Nested ([pm-quoted](https://example.com/items/pm-quoted.toon))\n\n";
  const second = release("1.0.0", "Other ([pm-two](https://example.com/items/pm-two.toon))") + "+ Alternate ([pm-plus](https://example.com/items/pm-plus.toon))\n\n1. Ordered ([pm-ordered](https://example.com/items/pm-ordered.toon))\n\n";
  const before = "# Changelog\n\n" + first + second;
  const after = "# Changelog\n\n" + second + first.replace("pm-fenced", "pm-example").replace("pm-quoted", "pm-quote");
  const drift = observeCheckDrift(before, after);
  assert.equal(drift.order_only, false);
  assert.equal(drift.membership_changed, false);
  assert.equal(drift.rows_moved, 0);
  assert.deepEqual(drift.affected_sections, ["2.0.0", "1.0.0"]);
  assert.deepEqual(observeCheckDrift(before, before.replace("# Changelog", "# Release notes")).affected_sections, []);
  assert.deepEqual(observeCheckDrift(before, release("3.0.0", "New ([pm-new](https://example.com/items/pm-new.toon))") + before).affected_sections, ["3.0.0"]);

  const options = { items: [], title: "Changelog\n\n## Fixture notes\n\n- Unclaimed bullet" };
  const rendered = createChangelog(options).markdown;
  const preserved = describeCheckDrift(rendered, rendered, options, {}, ["pm-changelog"]).details.drift;
  assert.equal(preserved.membership_changed, false);
});

test("drift matches normalized release names, and caps untrusted heading and row labels", () => {
  const long = "x".repeat(100);
  const before = release("[2026.01.01] - 2026-01-01", "Other row", `Item ([pm-${long}](https://example.com/items/pm-${long}.toon))`);
  const after = release("2026.1.1 - 2026-01-02", `Item ([pm-${long}](https://example.com/items/pm-${long}.toon))`, "Other row");
  const drift = observeCheckDrift(before, after);
  assert.equal(drift.rows_reassigned, 0);
  assert.equal(drift.rows_moved, 2);
  assert.equal(drift.order_only, false);
  assert.equal(drift.moved_rows[0]?.item, null);
  assert.match(describeCheckDrift(before, after, { items: [] }, {}, ["pm-changelog"]).message, /Moved: Unidentified row Other row/);
  assert.equal(Buffer.byteLength(drift.moved_rows[1]!.item!), 80);
  assert.equal(Buffer.byteLength(observeCheckDrift("", release(long)).affected_sections[0]!), 80);
  const wide = observeCheckDrift("", release("🏔".repeat(40))).affected_sections[0]!;
  assert.match(wide, /^🏔+…$/u);
  assert.ok(Buffer.byteLength(wide) <= 80);
});

test("drift cannot call a combined preamble and release permutation order-only", () => {
  const before = "# Changelog\n\n- First\n- Second\n\n" + release("1.0.0", "One ([pm-one](https://example.com/items/pm-one.toon))", "Two ([pm-two](https://example.com/items/pm-two.toon))");
  const after = before.replace("- First\n- Second", "- Second\n- First").replace("- One ([pm-one](https://example.com/items/pm-one.toon))\n- Two ([pm-two](https://example.com/items/pm-two.toon))", "- Two ([pm-two](https://example.com/items/pm-two.toon))\n- One ([pm-one](https://example.com/items/pm-one.toon))");
  const drift = observeCheckDrift(before, after);
  assert.equal(drift.rows_moved, 2);
  assert.equal(drift.membership_changed, false);
  assert.equal(drift.order_only, false);
});

test("standalone refusal prints counts before capped samples and leaves JSON details independent of the diff", (t) => {
  const cwd = scratchDirectory(t, "pm-check-diagnostics-");
  const input = join(cwd, "items.json");
  const output = join(cwd, "CHANGELOG.md");
  const items = Array.from({ length: 10 }, (_, index) => ({
    id: `pm-check-${index}`, title: `Change ${index}`, type: "Task", status: "closed",
    completed_at: "2026-11-01T00:00:00Z", close_reason: "Implemented change",
  }));
  writeFileSync(input, JSON.stringify(items));
  const run = (extra: string[] = []) => spawnSync(process.execPath, [
    resolve("src/cli.ts"), "--input", input, "--output", output, "--version", "1.2.0", "--date", "2026-11-01", "--mode=prepend", ...extra,
  ], { cwd, encoding: "utf8" });
  assert.equal(run().status, 0);
  const generated = readFileSync(output, "utf8");
  const rows = generated.split("\n").filter((line) => line.startsWith("- "));
  assert.equal(rows.length, 10);
  const edited = generated.replace(rows.join("\n"), rows.reverse().join("\n"));
  writeFileSync(output, edited);
  const text = run(["--check", "--no-check-diff"]);
  assert.equal(text.status, 1);
  assert.match(text.stderr, /rows moved: 10[\s\S]*Sections: 1.2.0[\s\S]*Moved: /);
  const sample = text.stderr.split("\n").find((line) => line.startsWith("Moved: "))!;
  assert.equal([...sample.matchAll(/ → /g)].length, 3);
  assert.match(sample, /…/);
  const json = run(["--check", "--json", "--no-check-diff"]);
  assert.equal(json.status, 1);
  const { drift } = JSON.parse(json.stdout);
  assert.equal(drift.rows_moved, 10);
  assert.equal(drift.moved_rows.length, 5);
  assert.equal(readFileSync(output, "utf8"), edited);
});

test("drift keeps duplicate releases distinct and excludes an empty Markdown heading", () => {
  const before = release("First", "A ([pm-alpha](https://example.com/items/pm-alpha.toon))") + release("First", "B ([pm-beta](https://example.com/items/pm-beta.toon))") + "##\n\n- Ignored ([pm-example](https://example.com/items/pm-example.toon))\n";
  const after = before.replace("A ([pm-alpha](https://example.com/items/pm-alpha.toon))", "A ([pm-gamma](https://example.com/items/pm-gamma.toon))");
  const drift = observeCheckDrift(before, after);
  assert.deepEqual(drift.affected_sections, ["First [1]"]);
  assert.equal(drift.items_added, 1);
  assert.equal(drift.items_removed, 1);
  assert.equal(observeCheckDrift("", before).items_added, 2);
  assert.equal(describeCheckDrift(before, after, { items: [] }, {}, ["pm-changelog"]).details.drift.items_added, 1);
});

test("drift attaches trailing content whitespace to its release", () => {
  const before = release("1.0.0", "A ([pm-alpha](https://example.com/items/pm-alpha.toon))").trimEnd() + "\n";
  assert.deepEqual(observeCheckDrift(before, before + "\n").affected_sections, ["1.0.0"]);
  assert.deepEqual(observeCheckDrift(before, before + "\n" + release("0.9.0", "New ([pm-new](https://example.com/items/pm-new.toon))")).affected_sections, ["0.9.0"]);
});

test("README stdin recovery guidance requires replaying the input", () => {
  const readme = readFileSync(resolve("README.md"), "utf8");
  assert.match(readme, /With `--stdin`, rerun the\s+original pipe with the same input and omit the check flag/);
});

test("release move samples distinguish section labels with the same bounded prefix", () => {
  for (const prefix of ["x".repeat(95), "界".repeat(30)]) {
    const reserved = release("x".repeat(73) + "… [1]", "Existing ([pm-existing](https://example.com/items/pm-existing.toon))");
    const before = release(prefix + " A", "Delivery ([pm-one](https://example.com/items/pm-one.toon))") + reserved;
    const after = release(prefix + " B", "Delivery ([pm-one](https://example.com/items/pm-one.toon))") + reserved;
    const receipt = describeCheckDrift(before, after, { items: [] }, {}, ["pm-changelog"]);
    const move = receipt.details.drift.moved_rows[0]!;
    assert.notEqual(move.before.section, move.after.section);
    assert.ok(Buffer.byteLength(move.before.section) <= 80);
    assert.ok(Buffer.byteLength(move.after.section) <= 80);
    assert.equal(new Set(receipt.details.drift.affected_sections).size, 2);
    assert.ok(receipt.message.includes(`→ ${move.after.section} #1`));
  }
  const left = release("Repeated", "Delivery ([pm-one](https://example.com/items/pm-one.toon))");
  const right = release("Repeated", "Fix ([pm-two](https://example.com/items/pm-two.toon))");
  const repeated = observeCheckDrift(left + right, right + left);
  assert.equal(repeated.rows_reassigned, 2);
  assert.ok(repeated.moved_rows.every((move) => move.before.section !== move.after.section));

});

test("every affected duplicate release uses its own sampled coordinate", () => {
  for (const name of ["Same version", "界".repeat(45)]) {
    const left = release(name, "Delivery ([pm-one](https://example.com/items/pm-one.toon))");
    const right = release(name, "Fix ([pm-two](https://example.com/items/pm-two.toon))");
    const drift = observeCheckDrift(left + right, right + left);
    assert.equal(drift.sections_changed, 2);
    assert.equal(new Set(drift.affected_sections).size, 2);
    assert.deepEqual(new Set(drift.affected_sections), new Set(drift.moved_rows.map(({ before }) => before.section)));
  }
});

test("the standalone check scopes pending rows and reports real stdin parentheticals as unidentified", (t) => {
  const cwd = scratchDirectory(t, "pm-check-stdin-parentheses-");
  const output = join(cwd, "CHANGELOG.md");
  const run = (title: string, extra: string[] = []) => spawnSync(process.execPath, [
    resolve("src/cli.ts"), "--stdin", "--output", output, "--version", "1.0.0", "--date", "2026-11-01", "--mode=prepend", ...extra,
  ], { cwd, encoding: "utf8", input: JSON.stringify([{ title, type: "Task", status: "closed" }]) });
  assert.equal(run("Support HTTPS (stable)").status, 0);
  const check = run("Support HTTPS (beta)", ["--check", "--json", "--no-check-diff"]);
  assert.equal(check.status, 1, check.stderr);
  const parenthetical = JSON.parse(check.stdout).drift;
  assert.deepEqual([parenthetical.items_added, parenthetical.items_removed, parenthetical.membership_uncertain], [0, 0, true]);
  assert.deepEqual(parenthetical.unidentified_rows.map(({ text }: { text: string }) => text), ["Support HTTPS (stable)", "Support HTTPS (beta)"]);

  assert.equal(run("Support HTTPS (stable)").status, 0);
  const generated = readFileSync(output, "utf8");
  writeFileSync(output, generated.replace("# Changelog\n\n", "# Old title\n\n" +
    release("Unreleased", "Stale ([pm-stale](https://example.com/items/pm-stale.toon))")));
  for (const flag of ["--check", "--check-pending"]) {
    const result = run("Support HTTPS (stable)", [flag, "--json", "--no-check-diff", "--mode=replace"]);
    assert.equal(result.status, 1, result.stderr);
    const { drift } = JSON.parse(result.stdout);
    assert.deepEqual(drift.affected_sections, flag === "--check" ? [] : ["Unreleased"]);
  }
});

test("only explicit matching TOON references establish durable IDs", () => {
  const verified = "Change ([legacy id](https://example.com/items/legacy%20id.toon?version=2#source))";
  assert.equal(observeCheckDrift("", release("1.0.0", verified)).items_added, 1);
  for (const text of [
    "Prose (pm-like-an-id)",
    "Cited ([#42](https://github.com/example/project/issues/42))",
    "Wrong label ([pm-one](https://example.com/items/pm-two.toon))",
    "Malformed ([pm-one](https://example.com/items/%zz.toon))",
    "Empty filename ([pm-one](https://example.com/items/.toon))",
    "Decorated ([**pm-one**](https://example.com/items/pm-one.toon))",
    "Mixed label ([pm-**one**](https://example.com/items/pm-one.toon))",
    "Unmarked [pm-one](https://example.com/items/pm-one.toon)",
    "<!-- hidden row -->",
  ]) {
    const drift = observeCheckDrift("", release("1.0.0", text));
    assert.equal(drift.items_added, 0, text);
  }
  const opaque = release("1.0.0", "Same prose (legacy id)");
  const linked = release("1.0.0", verified);
  for (const [before, after] of [[opaque, linked], [linked, opaque]] as const) {
    const drift = observeCheckDrift(before, after);
    assert.deepEqual([drift.items_added, drift.items_removed, drift.membership_uncertain], [0, 0, true]);
  }
  const mixed = release("1.0.0", "Same prose (legacy id)", verified);
  for (const [before, after] of [[opaque, mixed], [mixed, opaque]] as const) {
    const drift = observeCheckDrift(before, after);
    assert.deepEqual([drift.items_added, drift.items_removed, drift.membership_uncertain], [0, 0, true]);
    assert.equal(drift.unidentified_rows, undefined);
  }
});

test("membership compares rendered TOON pairs and reports plain reorders as unidentified moves", () => {
  const items = [
    { id: "pm-local", type: "Task", status: "closed", close_reason: "Implemented", title: "Delivery", tags: ["gh:example/project#42"] },
    { id: "pm-mirror", type: "Task", status: "closed", close_reason: "Fixed parser", title: "Mirror", author: "pm-github",
      github_url: "https://github.com/example/project/issues/42", dependencies: [{ id: "pm-local", kind: "related" as const }] },
    { id: "pm-other", type: "Task", status: "closed", close_reason: "Implemented", title: "Another change" },
  ];
  for (const itemRefStyle of ["toon", "label"] as const) {
    const options = { items, version: "1.0.0", sectionBy: "type" as const, itemRefStyle, itemUrlBase: "https://example.com/items" };
    const generated = createChangelog(options).markdown;
    const reordered = reverseTwoRows(generated);
    const receipt = describeCheckDrift(reordered, generated, options, {}, ["pm-changelog"]);
    assert.equal(receipt.details.drift.order_only, true);
    assert.equal(receipt.details.drift.rows_moved, 2);
    assert.equal(receipt.guidance, undefined);
    const movedPair = receipt.details.drift.moved_rows.find((row) => row.items?.length === 2 || row.text?.startsWith("Delivery"));
    assert.ok(movedPair);
    if (itemRefStyle === "toon") assert.deepEqual(movedPair.items, ["pm-local", "pm-mirror"]);
    else {
      assert.equal(movedPair.item, null);
      assert.match(movedPair.text!, /^Delivery \(pm-local\) \(pm-mirror\)/u);
    }
  }
});

test("each explicit ID contributes its own move when a row splits or joins inside a release", () => {
  const ref = (id: string) => `([${id}](https://example.com/items/${id}.toon))`;
  for (const [first, second] of [["pm-local", "pm-mirror"], ["pm-mirror", "pm-local"]] as const) {
    const paired = release("1.0.0", `Pair ${ref(first)} ${ref(second)}`, `Other ${ref("pm-other")}`);
    for (const [stays, moves] of [[first, second], [second, first]] as const) {
      const split = release("1.0.0", `Stays ${ref(stays)}`, `Other ${ref("pm-other")}`, `Moves ${ref(moves)}`);
      for (const [before, after, from, to] of [[paired, split, 1, 3], [split, paired, 3, 1]] as const) {
        const drift = observeCheckDrift(before, after);
        assert.deepEqual([drift.rows_moved, drift.rows_reassigned, drift.membership_changed], [1, 0, false]);
        assert.deepEqual(drift.moved_rows, [{ item: moves, before: { section: "1.0.0", row: from }, after: { section: "1.0.0", row: to } }]);
      }
    }
  }
});

test("preserved Git dependency notes stay out of prepend membership counts", (t) => {
  const cwd = scratchDirectory(t, "pm-check-git-rows-");
  initGitFixture(cwd, ["-b", "main"]);
  const git = (...args: string[]) => execFileSync("git", args, { cwd, env: fixtureEnvironment(), stdio: "pipe" });
  git("-c", "user.name=unbrained", "-c", "user.email=1153461+unbraind@users.noreply.github.com",
    "commit", "--allow-empty", "-m", "build(deps): bump client to v2 (lts)");
  git("tag", "v1.0.0");
  const note = { gitCwd: cwd, dependencyUpdates: true, sectionBy: "type" as const, items: [], version: "1.0.0" };
  const committed = createChangelog(note).markdown;
  const output = join(cwd, "CHANGELOG.md");
  writeFileSync(output, committed);
  const item = { id: "lts", title: "Bump client to v2", status: "closed", type: "Dependencies", close_reason: "Implemented" };
  const current = { ...note, items: [item], version: "2.0.0", dependencySinceRef: "v1.0.0", mode: "prepend" as const, output, check: true };
  const generated = writeChangelog(current).markdown;
  assert.equal(generated.match(/Bump client to v2 \(lts\)/gu)?.length, 2);
  const { drift } = describeCheckDrift(committed, generated, current, {}, ["pm-changelog"]).details;
  assert.deepEqual([drift.items_added, drift.items_removed, drift.membership_uncertain], [0, 0, true]);
  assert.deepEqual(drift.unidentified_rows, [{ side: "generated", section: "2.0.0", row: 1, text: "Bump client to v2 (lts)" }]);

  const removed = describeCheckDrift(committed, createChangelog({ ...note, dependencySinceRef: "v1.0.0" }).markdown,
    { ...note, items: [item], dependencySinceRef: "v1.0.0" }, {}, ["pm-changelog"]).details.drift;
  assert.deepEqual([removed.items_removed, removed.membership_uncertain], [0, true]);
});

test("unidentified row samples are bounded even when all row texts change", () => {
  const before = release("1.0.0", ...Array.from({ length: 10 }, (_, index) => "old " + index + "界".repeat(90)));
  const after = release("1.0.0", ...Array.from({ length: 10 }, (_, index) => "new " + index));
  const result = describeCheckDrift(before, after, { items: [] }, {}, ["pm-changelog"]);
  assert.equal(result.details.drift.unidentified_rows_count, 20);
  assert.equal(result.details.drift.unidentified_rows?.length, 5);
  assert.ok(result.details.drift.unidentified_rows?.every(({ text }) => Buffer.byteLength(text) <= 80));
  assert.equal(result.message.split("\n").filter((line) => line.startsWith("Unidentified:")).length, 1);
});

test("pending link definitions used by released rows prevent an order-only verdict when changed", () => {
  const before = "# Changelog\n\n## Unreleased\n\n[link]: https://example.com/old\n\n" +
    release("1.0.0", "A [document][link]", "B");
  const after = "# Changelog\n\n## Unreleased\n\n[link]: https://example.com/new\n\n" +
    release("1.0.0", "B", "A [document][link]");
  const drift = assertUnprovenOrder(before, after);
  assert.deepEqual(drift.affected_sections, ["1.0.0"]);
});

test("the order of released references does not change their pending definitions", () => {
  const pending = "## Unreleased\n\n[first]: https://example.com/first\n[second]: https://example.com/second\n\n";
  const before = pending + release("1.0.0", "A [first]", "B [second]");
  const after = pending + release("1.0.0", "B [second]", "A [first]");
  const receipt = describeCheckDrift(before, after, { items: [] }, {}, ["pm-changelog"]);
  assert.equal(receipt.details.drift.rows_moved, 2);
  assert.equal(receipt.details.drift.order_only, true);
  assert.equal(receipt.guidance, undefined);
});

test("unresolvable reference definitions cannot confirm an order-only change", () => {
  const privateUseCharacters = Array.from({ length: 0x1900 }, (_, index) => String.fromCharCode(0xE000 + index)).join("");
  const reference = `[link]: https://example.com/ı\n\n${privateUseCharacters}\n\n`;
  const before = reference + release("1.0.0", "A [document][link]", "B");
  const after = reference + release("1.0.0", "B", "A [document][link]");
  assertUnprovenOrder(before, after);
});

test("strict reorders cannot change which definition released links resolve to", () => {
  const first = "First [document][link]\n\n  [link]: https://example.com/first";
  const second = "Second [document][link]\n\n  [link]: https://example.com/second";
  const before = release("1.0.0", first, second);
  const after = release("1.0.0", second, first);
  for (const checkPending of [false, true]) {
    const receipt = describeCheckDrift(before, after, { items: [], checkPending }, {}, ["pm-changelog"]);
    assert.equal(receipt.details.drift.rows_moved, 2);
    assert.equal(receipt.details.drift.order_only, false, `checkPending=${checkPending}`);
    assert.equal(receipt.guidance, undefined);
  }
});
