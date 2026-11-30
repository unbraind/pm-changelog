import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { describeCheckDrift, observeCheckDrift } from "../src/check-diagnostics.ts";
import { createChangelog } from "../src/generator.ts";
import type { PmItem, WriteChangelogOptions } from "../src/types.ts";

/** Build a release with the generator's normal heading and row layout. */
function release(name: string, ...rows: string[]): string {
  return `## ${name}\n\n### Fixed\n\n${rows.map((row) => "- " + row).join("\n")}\n\n`;
}

test("drift membership compares item identities even when the counts are equal", () => {
  const before = release("2.0.0", "Old name (pm-old)", "Existing (PM-Keep\\_legacy)");
  const after = release("2.0.0", "New item (pm-new)", "Updated title ([pm-keep\\_legacy](https://example.com/tasks/pm-keep_legacy.toon))");
  assert.deepEqual(observeCheckDrift(before, after), {
    items_added: 1, items_removed: 1, sections_changed: 1, rows_moved: 0, rows_reassigned: 0,
    membership_changed: true, order_only: false, affected_sections: ["2.0.0"], moved_rows: [],
  });
});

test("drift names both releases when the same item changes release", () => {
  const before = release("2.0.0", "Stable (pm-stable)") + release("1.0.0", "Original (pm-moved)");
  const after = release("2.0.0", "Stable (pm-stable)", "Renamed (pm-moved)") + release("1.0.0", "Other (pm-new)");
  const drift = observeCheckDrift(before, after);
  assert.equal(drift.rows_reassigned, 1);
  assert.equal(drift.rows_moved, 1);
  assert.deepEqual(drift.affected_sections, ["2.0.0", "1.0.0"]);
  assert.deepEqual(drift.moved_rows, [{ item: "pm-moved", before: { section: "1.0.0", row: 1 }, after: { section: "2.0.0", row: 2 } }]);
  const receipt = describeCheckDrift(before, after, { items: [] }, {}, ["pm-changelog"]);
  assert.match(receipt.message, /Moved: pm-moved 1.0.0 #1 → 2.0.0 #2/);
  assert.equal(receipt.guidance, undefined);
  const onlyReassigned = observeCheckDrift(before, after.replace("- Other (pm-new)\n", ""));
  assert.equal(onlyReassigned.membership_changed, false);
  assert.equal(onlyReassigned.order_only, false);
});

test("drift reports exact counts ahead of bounded section and move samples", () => {
  const rows = Array.from({ length: 10 }, (_, index) => `Item (pm-${index})`);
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
  assert.deepEqual(refusal.guidance?.argv, ["pm-changelog"]);
});

test("drift keeps rendered mirrors, duplicate breaking rows and optional entry trailers in the same item set", () => {
  const mirror = " ([pm-mirror](https://example.com/issues/pm-mirror.toon))";
  const issue = " ([#42](https://github.com/example/project/issues/42))";
  const old = release("1.0.0", "Delivery (pm-local)", `Mirror${mirror}`, "Delivery (pm-local)");
  const next = release("1.0.0", `Delivery (pm-local)${mirror}${issue} _type:Task_ [link](https://example.com/) — See also \\(text\\)`);
  assert.equal(observeCheckDrift(old, next).membership_changed, false);
  assert.equal(observeCheckDrift(old, release("1.0.0", "Delivery ([pm-local](https://example.com/tasks/pm-local.toon))" + mirror)).membership_changed, false);
  assert.equal(observeCheckDrift(release("1.0.0", "Delivered (end-to-end) (pm-local)"),
    release("1.0.0", "Delivered (quickstart) (pm-local)")).membership_changed, false);
  assert.equal(observeCheckDrift(next, release("1.0.0", "Delivery (pm-local)")).items_removed, 1);
  assert.equal(observeCheckDrift(release("1.0.0", "Delivered" + issue), release("1.0.0", "Renamed" + issue.replace("example/project", "Example/Project"))).membership_changed, false);
  assert.equal(observeCheckDrift("", release("1.0.0", "Delivered" + issue)).items_added, 1);
});

test("drift keeps prose and fences out of row membership and reports section-only changes", () => {
  const first = release("2.0.0", "Stay (pm-one)") + "```md\n## Faux\n- Sample (pm-fenced)\n```\n\n> - Nested (pm-quoted)\n\n";
  const second = release("1.0.0", "Other (pm-two)") + "+ Alternate (pm-plus)\n\n1. Ordered (pm-ordered)\n\n";
  const before = "# Changelog\n\n" + first + second;
  const after = "# Changelog\n\n" + second + first.replace("pm-fenced", "pm-example").replace("pm-quoted", "pm-quote");
  const drift = observeCheckDrift(before, after);
  assert.equal(drift.order_only, false);
  assert.equal(drift.membership_changed, false);
  assert.equal(drift.rows_moved, 0);
  assert.deepEqual(drift.affected_sections, ["2.0.0", "1.0.0"]);
  assert.deepEqual(observeCheckDrift(before, before.replace("# Changelog", "# Release notes")).affected_sections, []);
  assert.deepEqual(observeCheckDrift(before, release("3.0.0", "New (pm-new)") + before).affected_sections, ["3.0.0"]);
});

test("drift matches normalized release names, and caps untrusted heading and row labels", () => {
  const long = "x".repeat(100);
  const before = release("[2026.01.01] - 2026-01-01", "Other row", `Item (pm-${long})`);
  const after = release("2026.1.1 - 2026-01-02", `Item (pm-${long})`, "Other row");
  const drift = observeCheckDrift(before, after);
  assert.equal(drift.rows_reassigned, 0);
  assert.equal(drift.rows_moved, 2);
  assert.equal(drift.order_only, false);
  assert.equal(drift.moved_rows[0]?.item, null);
  assert.match(describeCheckDrift(before, after, { items: [] }, {}, ["pm-changelog"]).message, /Moved: Row/);
  assert.equal(Buffer.byteLength(drift.moved_rows[1]!.item!), 80);
  assert.equal(Buffer.byteLength(observeCheckDrift("", release(long)).affected_sections[0]!), 80);
  const wide = observeCheckDrift("", release("🏔".repeat(40))).affected_sections[0]!;
  assert.match(wide, /^🏔+…$/u);
  assert.ok(Buffer.byteLength(wide) <= 80);
});

test("drift cannot call a combined preamble and release permutation order-only", () => {
  const before = "# Changelog\n\n- First\n- Second\n\n" + release("1.0.0", "One (pm-one)", "Two (pm-two)");
  const after = before.replace("- First\n- Second", "- Second\n- First").replace("- One (pm-one)\n- Two (pm-two)", "- Two (pm-two)\n- One (pm-one)");
  const drift = observeCheckDrift(before, after);
  assert.equal(drift.rows_moved, 2);
  assert.equal(drift.membership_changed, false);
  assert.equal(drift.order_only, false);
});


test("standalone refusal prints counts before capped samples and leaves JSON details independent of the diff", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "pm-check-diagnostics-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const input = join(cwd, "items.json");
  const output = join(cwd, "CHANGELOG.md");
  const items = Array.from({ length: 10 }, (_, index) => ({
    id: `pm-check-${index}`, title: `Change ${index}`, type: "Task", status: "closed",
    completed_at: "2026-11-01T00:00:00Z", close_reason: "Implemented change",
  }));
  writeFileSync(input, JSON.stringify(items));
  const run = (extra: string[] = []) => spawnSync(process.execPath, [
    resolve("src/cli.ts"), "--input", input, "--output", output, "--version", "1.2.0", "--date", "2026-11-01", ...extra,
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
  const before = release("First", "A (pm-alpha)") + release("First", "B (pm-beta)") + "##\n\n- Ignored (pm-example)\n";
  const after = before.replace("A (pm-alpha)", "A (pm-gamma)");
  const drift = observeCheckDrift(before, after);
  assert.deepEqual(drift.affected_sections, ["First"]);
  assert.equal(drift.items_added, 1);
  assert.equal(drift.items_removed, 1);
  assert.equal(observeCheckDrift("", before).items_added, 2);
});


test("git dependency subjects do not manufacture item identities", () => {
  const before = release("1.0.0", "Bump the legacy client (lts)").replace("### Fixed", "### Dependencies");
  const after = before.replace("(lts)", "(stable)");
  assert.equal(observeCheckDrift(before, after).membership_changed, false);
  assert.equal(observeCheckDrift(before, after, false).membership_changed, true,
    "a custom item grouping named Dependencies can contain real tracker refs");
});


test("drift attaches trailing content whitespace to its release", () => {
  const before = release("1.0.0", "A (pm-alpha)").trimEnd() + "\n";
  assert.deepEqual(observeCheckDrift(before, before + "\n").affected_sections, ["1.0.0"]);
  assert.deepEqual(observeCheckDrift(before, before + "\n" + release("0.9.0", "New (pm-new)")).affected_sections, ["0.9.0"]);
});


test("drift treats a tracker-shaped title suffix as title text with or without a matching tracker item", () => {
  const item: PmItem = { id: "pm-alpha", title: "Document integration (pm-cli)", type: "Task", status: "closed", close_reason: "Implemented change" };
  const options = { items: [
    { ...item, title: "Document integration (pm-sdk)" },
    { id: "pm-cli", type: "Task", status: "open", title: "Existing source item" },
  ], version: "1.0.0" };
  const before = createChangelog({ ...options, items: [item, options.items[1]!] }).markdown;
  const after = createChangelog(options).markdown;
  const { drift } = describeCheckDrift(before, after, options, {}, ["pm-changelog"]).details;
  assert.equal(drift.items_added, 0);
  assert.equal(drift.items_removed, 0);
  assert.equal(drift.membership_changed, false);
  assert.equal(drift.order_only, false);
});

/** Build a genuine linked-delivery pair in the generator's native item shape. */
function deliveryItems(): PmItem[] {
  const url = "https://github.com/example/project/issues/42";
  return [
    { id: "pm-local", type: "Task", status: "closed", close_reason: "Implemented", title: "Delivery", tags: ["gh:example/project#42"] },
    { id: "pm-mirror", type: "Issue", status: "closed", close_reason: "Fixed parser", title: "Mirror", author: "pm-github",
      github_url: url, dependencies: [{ id: "pm-local", kind: "related" }] },
  ];
}

test("drift recognizes plain paired identifiers from the same renderer's claimed rows", () => {
  const options = { items: deliveryItems(), version: "1.0.0" };
  const before = createChangelog(options, undefined, "2026.11.12").markdown;
  const after = createChangelog(options).markdown;
  assert.match(after, /Delivery \(pm-local\) \(pm-mirror\)/);
  assert.notEqual(before, after);
  const { drift } = describeCheckDrift(before, after, options, {}, ["pm-changelog"]).details;
  assert.equal(drift.items_added, 0);
  assert.equal(drift.items_removed, 0);
  assert.equal(drift.membership_changed, false);
});


test("drift keeps global membership when a committed pair becomes two rows", () => {
  const items = deliveryItems();
  const before = createChangelog({ items, version: "1.0.0" }).markdown;
  const options = { items: [{ ...items[0]! }, { ...items[1]!, dependencies: [] }], version: "1.0.0" };
  const after = createChangelog(options).markdown;
  assert.match(before, /Delivery \(pm-local\) \(pm-mirror\)/);
  assert.match(after, /- Delivery \(pm-local\)\n/);
  assert.match(after, /- Mirror \(pm-mirror\)/);
  const { drift } = describeCheckDrift(before, after, options, {}, ["pm-changelog"]).details;
  assert.equal(drift.items_added, 0);
  assert.equal(drift.items_removed, 0);
  assert.equal(drift.membership_changed, false);
  assert.equal(drift.order_only, false);
});

test("drift keeps an unrelated mirror title distinct from a reconstructed delivery pair", () => {
  const [delivery, mirror] = deliveryItems();
  const local: PmItem = { ...delivery!, tags: ["breaking"] };
  const oldMirror: PmItem = { ...mirror!, dependencies: [], title: "Delivery (pm-local)" };
  const anonymous: PmItem = { type: "Task", status: "closed", close_reason: "Implemented change", title: "No reference" };
  const legacy: PmItem = { ...anonymous, id: "legacy id", title: "Opaque reference" };
  const options = { items: [local, { ...oldMirror, title: "Independent report" }, anonymous, legacy],
    version: "1.0.0", contributors: true, breakingChanges: true };
  const before = createChangelog({ ...options, items: [local, oldMirror, anonymous, legacy] }).markdown;
  const after = createChangelog(options).markdown;
  assert.match(before, /Delivery \(pm-local\) \(pm-mirror\)/);
  assert.match(after, /### Contributors/);
  const { drift } = describeCheckDrift(before, after, options, {}, ["pm-changelog"]).details;
  assert.equal(drift.items_added, 0);
  assert.equal(drift.items_removed, 0);
  assert.equal(drift.membership_changed, false);
});

test("every identity in a paired row has release coordinates in either comparison direction", () => {
  const members = ["pm-delivery", "pm-mirror"] as const;
  const refs = members.map((id) => `([${id}](https://example.com/tasks/${id}.toon))`);
  const coordinate = { section: "1.0.0", row: 1 };
  const destination = { section: "2.0.0", row: 1 };
  const paired = release("1.0.0", `Delivery ${refs.join(" ")}`) + release("2.0.0");
  for (const [index, item] of members.entries()) {
    const split = release("1.0.0", `Stays ${refs[1 - index]}`) + release("2.0.0", `Moves ${refs[index]}`);
    for (const [before, after, from, to] of [[paired, split, coordinate, destination], [split, paired, destination, coordinate]] as const) {
      const drift = observeCheckDrift(before, after);
      assert.equal(drift.membership_changed, false, item);
      assert.equal(drift.rows_reassigned, 1, item);
      assert.deepEqual(drift.moved_rows[0], { item, before: from, after: to });
    }
  }
  const whole = release("1.0.0") + release("2.0.0", `Delivery ${refs.join(" ")}`);
  const drift = observeCheckDrift(paired, whole);
  assert.equal(drift.rows_moved, 1);
  assert.equal(drift.rows_reassigned, 1);
  assert.deepEqual(drift.moved_rows, [{ item: members[0], items: [...members], before: coordinate, after: destination }]);
});

test("committed pair membership survives selection changes on either endpoint", () => {
  for (const entryFrom of ["title", "close_reason"] as const) {
    const items = deliveryItems();
    const options = { items, version: "1.0.0", entryFrom };
    const before = createChangelog(options).markdown;
    assert.match(before, /\(pm-local\) \(pm-mirror\)/);
    const describe = (current: WriteChangelogOptions) => describeCheckDrift(before, createChangelog(current).markdown, current, {}, ["pm-changelog"]).details.drift;
    assert.equal(describe(options).membership_changed, false);
    for (const [index, item] of items.entries()) {
      const reopened = items.map((record, offset) => offset === index ? { ...record, status: "open" } : record);
      const filtered = items.map((record, offset) => offset === index ? { ...record, tags: [...(record.tags ?? []), "hidden"] } : record);
      const splitAndFiltered = filtered.map((record) => ({ ...record, dependencies: [] }));
      for (const selected of [reopened, filtered, splitAndFiltered]) {
        const drift = describe({ ...options, items: selected, excludeTags: ["hidden"] });
        assert.equal(drift.items_added, 0, item.id);
        assert.equal(drift.items_removed, 1, item.id);
        assert.equal(drift.membership_changed, true, item.id);
      }
    }
    const withoutPair = items.map(record => ({ ...record, tags: [...(record.tags ?? []), "hidden"] }));
    const drift = describe({ ...options, items: withoutPair, excludeTags: ["hidden"] });
    assert.equal(drift.items_added, 0);
    assert.equal(drift.items_removed, 2);
    assert.equal(drift.membership_changed, true);
  }
});

test("paired diagnostics retain historical witnesses with repeated physical rows and source occurrences", () => {
  const items = deliveryItems();
  const options = { items, version: "1.0.0" };
  const rendered = createChangelog(options).markdown;
  const row = rendered.split("\n").find((line) => /\(pm-local\) \(pm-mirror\)/.test(line))!;
  const committed = rendered.replace(row, `${row}\n${row}`);
  const result = describeCheckDrift(committed, "", { ...options, items: [
    { ...items[0]!, status: "open" },
    { ...items[0]!, status: "open", title: "Later delivery revision" },
    { ...items[1]!, status: "open" },
  ] }, {}, ["pm-changelog"]).details.drift;
  assert.equal(result.items_removed, 2);
  assert.equal(result.items_added, 0);
});

test("cross-release samples describe paired and anonymous bullets without inflating physical counts", () => {
  const pair = "Delivery ([pm-local](https://example.com/tasks/pm-local.toon)) ([pm-mirror](https://example.com/issues/pm-mirror.toon))";
  const before = release("1.0.0", "Dependency note", pair) + release("2.0.0");
  const after = release("1.0.0") + release("2.0.0", pair, "Dependency note");
  const receipt = describeCheckDrift(before, after, { items: [] }, {}, ["pm-changelog"]);
  assert.equal(receipt.details.drift.rows_reassigned, 2);
  assert.equal(receipt.details.drift.moved_rows[0]?.item, null);
  assert.deepEqual(receipt.details.drift.moved_rows[1]?.items, ["pm-local", "pm-mirror"]);
  assert.match(receipt.message, /pm-local \+ pm-mirror 1.0.0 #2 → 2.0.0 #1/);
});

test("an ambiguous trailer cannot promote an unreadable renderer claim to a pair", () => {
  const items = deliveryItems();
  const local: PmItem = { ...items[0]!, id: "pm local" };
  const mirror: PmItem = { ...items[1]!, dependencies: [{ id: local.id!, kind: "related" }] };
  const ambiguous: PmItem = { id: "pm-other", title: "Reference (pm-local)", type: "Task", status: "closed", close_reason: "Implemented" };
  const options = { items: [local, mirror, ambiguous], version: "1.0.0" };
  const generated = createChangelog(options).markdown;
  assert.match(generated, /Delivery \(pm local\) \(pm-mirror\)/);
  assert.equal(describeCheckDrift(generated, generated, options, {}, ["pm-changelog"]).details.drift.membership_changed, false);
});

test("verified pairs keep their identities across committed prose changes", () => {
  for (const entryFrom of ["title", "close_reason"] as const) {
    const items = deliveryItems();
    const before = createChangelog({ items, version: "1.0.0", entryFrom }).markdown;
    for (const wording of ["Updated delivery", "New wording (pm-other)", "Updated `(pm-other)`"]) {
      const updated = { ...items[0]!, title: wording, close_reason: wording };
      const options = { items: [updated, items[1]!], version: "1.0.0", entryFrom };
      const after = createChangelog(options).markdown;
      assert.notEqual(before, after);
      assert.match(after, /\(pm-local\) \(pm-mirror\)/);
      const { drift } = describeCheckDrift(before, after, options, {}, ["pm-changelog"]).details;
      assert.equal(drift.items_added, 0, wording);
      assert.equal(drift.items_removed, 0, wording);
      assert.equal(drift.membership_changed, false, wording);
      assert.equal(drift.order_only, false, wording);
    }
  }
});

test("committed title references do not imply a pair when the mirror record is absent", () => {
  const local = deliveryItems()[0]!;
  const formerlyVisible: PmItem = { id: "pm-absent", title: "Mention (pm-local)", type: "Task", status: "closed", close_reason: "Implemented" };
  const options = { items: [local], version: "1.0.0" };
  const before = createChangelog({ ...options, items: [local, formerlyVisible] }).markdown;
  const after = createChangelog(options).markdown;
  const { drift } = describeCheckDrift(before, after, options, {}, ["pm-changelog"]).details;
  assert.equal(drift.items_added, 0);
  assert.equal(drift.items_removed, 1);
  assert.equal(drift.membership_changed, true);
});
