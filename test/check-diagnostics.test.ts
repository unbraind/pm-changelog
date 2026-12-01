import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { describeCheckDrift, observeCheckDrift } from "../src/check-diagnostics.ts";
import { createChangelog, writeChangelog } from "../src/generator.ts";
import type { PmItem, WriteChangelogOptions } from "../src/types.ts";
import { fixtureEnvironment, initGitFixture } from "./git-fixture.ts";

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

  const options = { items: [], title: "Changelog\n\n## Fixture notes\n\n- Unclaimed bullet" };
  const rendered = createChangelog(options).markdown;
  const preserved = describeCheckDrift(rendered, rendered, options, {}, ["pm-changelog"]).details.drift;
  assert.equal(preserved.membership_changed, false);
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
  assert.deepEqual(drift.affected_sections, ["First [1]"]);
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
  const multiline = { ...local, id: "line\nbreak", title: "Curated `example (hint) _status`" };
  const multilineOptions = { ...options, items: [multiline, { ...mirror, dependencies: [{ id: multiline.id, kind: "related" as const }] }] };
  const rendered = createChangelog(multilineOptions).markdown;
  assert.match(rendered, /\(line\nbreak\) \(pm-mirror\)/);
  assert.equal(describeCheckDrift(rendered, rendered, multilineOptions, {}, ["pm-changelog"]).details.drift.membership_changed, false);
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
      const alternate = after.replace(/ \(pm-mirror\)(?=\n)/, " (pm-mirror) _type:Task_");
      assert.notEqual(alternate, after);
      const retained = describeCheckDrift(before, alternate, options, {}, ["pm-changelog"]).details.drift;
      assert.equal(retained.membership_changed, false, wording);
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

test("committed pair membership survives a deleted delivery with surviving mirror evidence", () => {
  for (const entryFrom of ["title", "close_reason"] as const) {
    const [delivery, source] = deliveryItems();
    for (const [id, dangling, title] of [
      ["pm-local", true, source!.title], ["pm-local", false, source!.title], ["legacy", true, source!.title],
      ["pm-local", false, "Delivery (pm-local)"],
    ] as const) {
      const currentMirror = { ...source!, author: dangling ? undefined : "pm-github", github_import: dangling,
        title, dependencies: [{ id, kind: "related" as const }] };
      const items = [{ ...delivery!, id }, currentMirror];
      const options = { items: [{ ...currentMirror, dependencies: dangling ? currentMirror.dependencies : [] }], version: "1.0.0", entryFrom };
      const before = createChangelog({ ...options, items }).markdown;
      const after = createChangelog(options).markdown;
      const drift = describeCheckDrift(before, after, options, {}, ["pm-changelog"]).details.drift;
      assert.equal(drift.items_added, 0);
      assert.equal(drift.items_removed, 1);
      assert.equal(drift.membership_changed, true);
    }
  }
});

test("current pairing cannot rewrite an old mirror title into a historical release placement", () => {
  for (const title of ["Independent issue (pm-local)", "Delivery (pm-local)"]) {
    const [delivery, source] = deliveryItems();
    const mirror = { ...source!, title, release: "2.0.0" };
    const options = { items: [{ ...delivery!, release: "2.0.0" }, mirror], groupBy: "release" as const };
    const before = createChangelog({ ...options, items: [{ ...delivery!, release: "1.0.0" }, mirror] }).markdown;
    const after = createChangelog(options).markdown;
    const drift = describeCheckDrift(before, after, options, {}, ["pm-changelog"]).details.drift;
    assert.equal(drift.membership_changed, false, title);
    assert.equal(drift.rows_reassigned, 1, title);
    assert.deepEqual(drift.moved_rows[0], { item: "pm-local", before: { section: "1.0.0", row: 1 }, after: { section: "2.0.0", row: 1 } }, title);

    assert.equal(describeCheckDrift(after, after, options, {}, ["pm-changelog"]).details.drift.membership_changed, false);

    const historicalMirror = createChangelog({ ...options, items: [mirror] }).markdown;
    const updated = { ...options, items: [{ ...delivery!, title: "Later delivery", release: "2.0.0" }, mirror] };
    const added = describeCheckDrift(historicalMirror, createChangelog(updated).markdown, updated, {}, ["pm-changelog"]).details.drift;
    assert.equal(added.items_added, 1, title);
    assert.equal(added.rows_reassigned, 0, title);
  }
});

test("shared GitHub references preserve distinct tracker occurrences across titles and filters", () => {
  for (const secondTitle of ["Second change", "First change"]) {
    const base = { type: "Task", status: "closed", close_reason: "Implemented change", tags: ["gh:example/project#42"] };
    const first = { ...base, id: "pm-first", title: "First change" };
    const second = { ...base, id: "pm-second", title: secondTitle };
    const options = { items: [first, second], version: "1.0.0", itemRefStyle: "github" as const };
    const before = createChangelog(options).markdown;
    assert.equal([...before.matchAll(/issues\/42/g)].length, 2);
    for (const kept of [first, second]) {
      const current = { ...options, items: [kept] };
      const after = createChangelog(current).markdown;
      for (const drift of [
        describeCheckDrift(before, after, current, {}, ["pm-changelog"]).details.drift,
        observeCheckDrift(before, after),
      ]) {
        assert.equal(drift.items_added, 0);
        assert.equal(drift.items_removed, 1);
        assert.equal(drift.membership_changed, true);
      }
    }
  }
  const reference = " ([#42](https://github.com/example/project/issues/42))";
  const firstRelease = release("1.0.0", "Same text" + reference);
  const secondRelease = release("2.0.0", "Same text" + reference);
  assert.equal(observeCheckDrift(firstRelease + secondRelease, secondRelease).rows_reassigned, 0,
    "a citation already present in the surviving release cannot be an incoming move");

  const records = ["Alpha", "Beta"].map((title, index) => ({
    id: `pm-${title.toLowerCase()}`, title, type: "Task", status: "closed",
    close_reason: "Implemented change", tags: ["gh:example/project#42", `slot-${index}`],
  }));
  const uncited = { type: "Task", status: "closed", title: "Uncited change", close_reason: "Implemented change" };
  const options = { items: [...records, uncited, { ...uncited, id: "pm-uncited" }], version: "1.0.0", itemRefStyle: "github" as const };
  const old = createChangelog({ ...options, excludeTags: ["slot-1"] }).markdown;
  const current = { ...options, excludeTags: ["slot-0"] };
  const drift = describeCheckDrift(old, createChangelog(current).markdown, current, {}, ["pm-changelog"]).details.drift;
  assert.equal(drift.items_added, 1);
  assert.equal(drift.items_removed, 1);
  assert.equal(drift.membership_changed, true);
});

test("Git dependency bullets stay out of item membership for every section grouping", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "pm-check-dependency-kind-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  initGitFixture(cwd, ["-b", "main"]);
  const unrelated = mkdtempSync(join(tmpdir(), "pm-check-inherited-git-"));
  t.after(() => rmSync(unrelated, { recursive: true, force: true }));
  initGitFixture(unrelated, ["-b", "unrelated"]);
  /** Write fixture commits while a parent Git environment points at a different repository. */
  const commit = (subject: string): void => {
    const inherited = { GIT_DIR: process.env.GIT_DIR, GIT_INDEX_FILE: process.env.GIT_INDEX_FILE };
    process.env.GIT_DIR = join(unrelated, ".git");
    process.env.GIT_INDEX_FILE = join(unrelated, ".git", "index");
    try {
      execFileSync("git", [
        "-c", "user.name=unbrained", "-c", "user.email=1153461+unbraind@users.noreply.github.com",
        "commit", "--allow-empty", "-m", subject,
      ], { cwd, env: fixtureEnvironment(), stdio: "pipe" });
    } finally {
      for (const [key, prior] of Object.entries(inherited)) {
        if (prior === undefined) delete process.env[key];
        else process.env[key] = prior;
      }
    }
  };
  commit("Fixture start");
  const items = [{ id: "pm-custom", type: "Dependencies", status: "closed", title: "Actual tracker task", close_reason: "Implemented" }];
  const layouts = (["category", "type", "status", "label"] as const).map((sectionBy) => ({
    items: items.map((item) => ({ ...item, tags: ["Dependencies"] })),
    version: "1.0.0", gitCwd: cwd, dependencyUpdates: true, sectionBy,
  }));
  const committed = layouts.map((options) => createChangelog(options).markdown);
  commit("build(deps): bump client to v2 (lts)");
  for (const [index, options] of layouts.entries()) {
    const generated = createChangelog(options).markdown;
    assert.match(generated, /- Bump client to v2 \(lts\)/);
    const drift = describeCheckDrift(committed[index]!, generated, options, {}, ["pm-changelog"]).details.drift;
    assert.equal(drift.items_added, 0, options.sectionBy);
    assert.equal(drift.items_removed, 0, options.sectionBy);
    assert.equal(drift.membership_changed, false, options.sectionBy);
    const withoutCustom = { ...options, items: [] };
    const dropped = describeCheckDrift(generated, createChangelog(withoutCustom).markdown, withoutCustom, {}, ["pm-changelog"]).details.drift;
    assert.equal(dropped.items_removed, 1, options.sectionBy);
    const filtered = { ...options, excludeTags: ["Dependencies"] };
    const simultaneous = describeCheckDrift(committed[index]!, createChangelog(filtered).markdown, filtered, {}, ["pm-changelog"]).details.drift;
    assert.equal(simultaneous.items_removed, 1, options.sectionBy);
    assert.equal(simultaneous.items_added, 0, options.sectionBy);
  }
});

test("citation identity lookup includes the complete title before an issue link", () => {
  for (const [left, right] of [
    ["Alpha (client) (linux)", "Beta (server) (windows)"],
    ["Alpha (pm-first) (pm-second)", "Beta (pm-first) (pm-second)"],
    ["Alpha ([core]) (edge)", "Beta (edge) ([core])"],
  ]) {
    const shared = { type: "Task", status: "closed", close_reason: "Implemented" };
    const items = [left, right].map((title, index) => ({
      ...shared, id: `pm-${index}`, title, tags: ["gh:example/project#42", `slot-${index}`],
    }));
    const settings = { items, version: "1.0.0", itemRefStyle: "github" as const };
    for (const side of [0, 1]) {
      const old = createChangelog({ ...settings, excludeTags: [`slot-${side}`] }).markdown;
      const updated = { ...settings, excludeTags: [`slot-${1 - side}`] };
      const { drift } = describeCheckDrift(old, createChangelog(updated).markdown, updated, {}, ["pm-changelog"]).details;
      assert.deepEqual([drift.items_added, drift.items_removed, drift.membership_changed], [1, 1, true], left);
    }
  }
});

test("a disappearing custom Dependencies group needs renderer evidence before it is treated as Git notes", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "pm-check-plain-dependencies-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  for (const sectionBy of ["type", "label"] as const) {
    for (const itemRefStyle of ["label", "toon", "github"] as const) {
      const items = [{ id: "pm-custom", type: "Dependencies", status: "closed", title: "Configure (lts)", close_reason: "Implemented",
        tags: ["Dependencies", "gh:example/project#43"] }];
      const settings = { items, version: "1.0.0", gitCwd: cwd, dependencyUpdates: true, sectionBy, itemRefStyle,
        itemUrlBase: "https://example.com/items", itemTypeFolders: { Dependencies: "dependencies" } };
      const old = createChangelog(settings).markdown;
      assert.match(old, /### Dependencies\n\n- Configure/);
      for (const gitCwd of [cwd, undefined]) {
        const updated = { ...settings, items: [], gitCwd };
        const { drift } = describeCheckDrift(old, createChangelog(updated).markdown, updated, {}, ["pm-changelog"]).details;
        assert.deepEqual([drift.items_added, drift.items_removed, drift.membership_changed], [0, 1, true], itemRefStyle);
      }
    }
  }
});

test("imported singleton prose cannot supply a deleted delivery ID", () => {
  const mirror = { ...deliveryItems()[1]!, dependencies: [] };
  for (const title of ["Imported integration (api-v2)", "Imported integration (pm-local)", "Imported integration (feature.preview-2)"]) {
    for (const entryFrom of ["title", "close_reason"] as const) {
      const settings = { items: [{ ...mirror, title: "Imported integration", close_reason: "Imported integration" }], version: "1.0.0", entryFrom };
      const old = createChangelog({ ...settings, items: [{ ...mirror, title, close_reason: title }] }).markdown;
      const { drift } = describeCheckDrift(old, createChangelog(settings).markdown, settings, {}, ["pm-changelog"]).details;
      assert.deepEqual([drift.items_added, drift.items_removed, drift.membership_changed], [0, 0, false], title);
    }
  }
  const dangling = { ...deliveryItems()[1]!, title: "Imported integration (pm-local)" };
  const settings = { items: [dangling], version: "1.0.0" };
  const rendered = createChangelog(settings).markdown;
  const headingless = rendered.replace(/### Fixed\n\n/u, "");
  assert.notEqual(headingless, rendered);
  const known = describeCheckDrift(headingless, rendered, settings, {}, ["pm-changelog"]).details.drift;
  assert.equal(known.membership_changed, false);
  assert.equal(known.membership_uncertain, undefined);

});

test("citation counts distinguish duplicated breaking presentation from distinct tracker items", () => {
  const one = { id: "pm-one", title: "Same prose", type: "Task", status: "closed", close_reason: "Implemented", tags: ["gh:example/project#42", "breaking"] };
  const two = { ...one, id: "pm-two", tags: ["gh:example/project#42"] };
  for (const emojiPrefix of [false, true]) {
    for (const sectionBy of ["category", "label", "type"] as const) {
      const settings = { version: "1.0.0", breakingChanges: true, emojiPrefix, itemRefStyle: "github" as const, sectionBy };
      for (const items of [[one], [one, two], [one, { ...two, tags: one.tags }]]) {
        const old = createChangelog({ ...settings, items }).markdown;
        for (const remaining of [[], [items[0]!]]) {
          const updated = { ...settings, items: remaining };
          const drift = describeCheckDrift(old, createChangelog(updated).markdown, updated, {}, ["pm-changelog"]).details.drift;
          assert.equal(drift.items_removed, items.length - remaining.length, old);
          assert.equal(drift.items_added, 0, old);
        }
      }
    }
  }
});

test("opaque source labels retain their identity across title edits", () => {
  const manual = release("1.0.0", "Existing (pm-real) _type:Task_ (historical context)");
  assert.equal(observeCheckDrift(manual, release("1.0.0", "Existing (pm-real)")).membership_changed, false);
  for (const id of ["legacy id", "legacy [integration]", "_legacy id"]) {
    for (const itemRefStyle of ["label", "toon"] as const) {
      const item = { id, title: "Old prose (api-v2)", type: "Task", status: "closed", close_reason: "Implemented" };
      const settings = { items: [{ ...item, title: "New prose" }], version: "1.0.0", itemRefStyle, itemUrlBase: "https://example.com/items" };
      const old = createChangelog({ ...settings, items: [item] }).markdown;
      const drift = describeCheckDrift(old, createChangelog(settings).markdown, settings, {}, ["pm-changelog"]).details.drift;
      assert.deepEqual([drift.items_added, drift.items_removed, drift.membership_changed], [0, 0, false], id);
    }
  }
});

test("a breaking row keeps its witnessed identity when an identical ordinary row belongs to another item", () => {
  const first = { id: "pm-first", title: "Same prose", type: "Task", status: "closed", close_reason: "Implemented",
    tags: ["breaking", "gh:example/project#42"] };
  const second = { ...first, id: "pm-second", type: "Feature", tags: ["gh:example/project#42"] };
  const settings = { items: [first, second], version: "1.0.0", sectionBy: "type" as const, itemRefStyle: "github" as const, breakingChanges: true };
  const generated = createChangelog(settings).markdown;
  const preserved = generated.replace(/### Task\n\n- Same prose[^\n]*\n*/u, "");
  assert.notEqual(preserved, generated);
  const drift = describeCheckDrift(generated, preserved, settings, {}, ["pm-changelog"]).details.drift;
  assert.equal(drift.items_removed, 0);
  assert.equal(drift.items_added, 0);
});

test("duplicate membership moves use the surviving ordinary occurrence", () => {
  const first = { id: "pm-first", title: "Alpha", type: "Fix", status: "closed", close_reason: "Implemented", completed_at: "2026-11-02T00:00:00Z" };
  const second = { ...first, id: "pm-second", title: "Beta", completed_at: "2026-11-01T00:00:00Z" };
  for (const sectionBy of ["category", "type"] as const) {
    const settings = { items: [first, second], version: "1.0.0", sectionBy, breakingChanges: true };
    const old = createChangelog({ ...settings, items: [first, { ...second, tags: ["breaking"] }] }).markdown;
    const drift = describeCheckDrift(old, createChangelog(settings).markdown, settings, {}, ["pm-changelog"]).details.drift;
    assert.equal(drift.membership_changed, false);
    assert.deepEqual(drift.moved_rows.find(({ item }) => item === "pm-second"), {
      item: "pm-second", before: { section: "1.0.0", row: 3 }, after: { section: "1.0.0", row: 2 },
    });
  }
});

test("adding a pair cannot turn a renamed committed singleton into a former delivery", () => {
  const [delivery, source] = deliveryItems();
  for (const oldTitle of ["Independent issue (pm-local)", "Delivery (pm-local)"]) {
    const mirror = { ...source!, title: "Independent issue" };
    const settings = { items: [delivery!, mirror], version: "1.0.0" };
    const old = createChangelog({ ...settings, items: [{ ...mirror, title: oldTitle }] }).markdown;
    const drift = describeCheckDrift(old, createChangelog(settings).markdown, settings, {}, ["pm-changelog"]).details.drift;
    assert.deepEqual([drift.items_added, drift.items_removed, drift.membership_changed], [1, 0, true], oldTitle);
  }
});

test("splitting a committed pair and renaming its delivery preserves membership", () => {
  const source = deliveryItems();
  for (const sectionBy of ["category", "type"] as const) {
    const settings = { items: [{ ...source[0]!, title: "Renamed delivery" }, { ...source[1]!, dependencies: [] }], version: "1.0.0", sectionBy };
    const old = createChangelog({ ...settings, items: source }).markdown;
    const drift = describeCheckDrift(old, createChangelog(settings).markdown, settings, {}, ["pm-changelog"]).details.drift;
    assert.deepEqual([drift.items_added, drift.items_removed, drift.membership_changed], [0, 0, false], sectionBy);
  }
  const sameType = [source[0]!, { ...source[1]!, type: "Task" }];
  const settings = { items: [{ ...sameType[0]!, title: "Renamed delivery" }, { ...sameType[1]!, dependencies: [] }],
    version: "1.0.0", sectionBy: "type" as const, itemRefStyle: "github" as const,
    includeLinks: true, publicGithubRepositories: new Set(["example/project"]) };
  const old = createChangelog({ ...settings, items: sameType }).markdown;
  assert.match(old, /Delivery \(pm-local\) \(pm-mirror\) \(\[#42\]/);
  const proven = describeCheckDrift(old, createChangelog(settings).markdown, settings, {}, ["pm-changelog"]).details.drift;
  assert.equal(proven.membership_changed, false);
  assert.equal(proven.membership_uncertain, undefined);
  const unverifiable = old.replaceAll(/#42|issues\/42/g, (value) => value.replace("42", "43"));
  const unresolved = describeCheckDrift(unverifiable, createChangelog(settings).markdown, settings, {}, ["pm-changelog"]).details.drift;
  assert.equal(unresolved.items_removed, 0);
  assert.equal(unresolved.membership_changed, false);
  assert.equal(unresolved.membership_uncertain, true);
});

test("same-group historical ambiguity is exposed without a confirmed membership change", () => {
  const [delivery, source] = deliveryItems();
  for (const breakingChanges of [false, true]) {
    const mirror = { ...source!, title: "Current issue", type: "Task", tags: ["breaking"] };
    const local = { ...delivery!, tags: [...delivery!.tags!, "breaking"] };
    const settings = { items: [local, mirror], version: "1.0.0", sectionBy: "type" as const, breakingChanges };
    for (const oldTitle of ["Historical issue (pm-local)", "Current issue (pm-local)"]) {
      const current = oldTitle.startsWith("Current")
        ? { ...settings, items: [local, { ...mirror, title: oldTitle }] } : settings;
      const old = createChangelog({ ...settings, items: [{ ...mirror, title: oldTitle }] }).markdown;
      const receipt = describeCheckDrift(old, createChangelog(current).markdown, current, {}, ["pm-changelog"]);
      assert.equal(receipt.details.drift.items_added, 0);
      assert.equal(receipt.details.drift.membership_changed, false);
      assert.equal(receipt.details.drift.membership_uncertain, true);
      assert.match(receipt.message, /Some historical membership is uncertain/);
    }
  }
  const survivor = { ...source!, type: "Task" };
  const settings = { items: [survivor], version: "1.0.0", sectionBy: "type" as const };
  const committed = createChangelog({ ...settings, items: [delivery!, survivor] }).markdown;
  const drift = describeCheckDrift(committed, createChangelog(settings).markdown, settings, {}, ["pm-changelog"]).details.drift;
  assert.equal(drift.items_removed, 0);
  assert.equal(drift.membership_uncertain, true);
});

test("README stdin recovery guidance requires replaying the input", () => {
  const readme = readFileSync(resolve("README.md"), "utf8");
  assert.match(readme, /With `--stdin`, rerun the\s+original pipe with the same input and omit the check flag/);
});

test("prepend preserves witnessed identities of unchanged historical citation rows", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "pm-check-historical-citation-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const output = join(cwd, "CHANGELOG.md");
  for (const sectionBy of ["category", "type", "label"] as const) {
    const source = { type: "Feature", status: "closed", close_reason: "Implemented", title: "Shared prose" };
    const previous = { ...source, id: "pm-previous", closed_at: "2026-01-01T12:00:00Z", tags: ["gh:example/project#42", "old"] };
    const next = { ...source, id: "pm-next", closed_at: "2026-06-01T12:00:00Z", tags: ["gh:example/project#43", "new"] };
    const options = { items: [previous, next], output, check: true, mode: "prepend" as const, itemRefStyle: "github" as const, sectionBy };
    const committed = createChangelog({ ...options, items: [previous], version: "1.0.0" }).markdown;
    writeFileSync(output, committed);
    for (const since of ["2026-05-01T00:00:00Z", undefined]) {
      const current = { ...options, since, version: "2.0.0" };
      const rendered = writeChangelog(current).markdown;
      assert.match(rendered, /## 2\.0\.0[\s\S]*## 1\.0\.0/);
      const drift = describeCheckDrift(committed, rendered, current, {}, ["pm-changelog"]).details.drift;
      assert.deepEqual([drift.items_added, drift.items_removed, drift.rows_reassigned], [1, 0, 0], sectionBy);
    }
  }
});

test("shared citation and prose still distinguish items from different rendered groups", () => {
  const shared = { title: "Change (edge) (client)", status: "closed", close_reason: "Implemented" };
  const items = ["Fix", "Feature"].map((type, index) => ({
    ...shared, id: `pm-${index}`, type, tags: ["gh:example/project#42", `slot-${index}`],
  }));
  for (const sectionBy of ["category", "type", "label", "status"] as const) {
    const source = sectionBy === "status"
      ? [...items.map((item, index) => ({ ...item, type: "Feature", status: index === 0 ? "closed" : "resolved" })),
        { type: "Feature", title: "No recorded status", close_reason: "Implemented" }]
      : items;
    for (const side of [0, 1]) {
      const options = { items: source, includeStatuses: ["closed", "resolved"], version: "1.0.0", itemRefStyle: "github" as const, emojiPrefix: true, sectionBy };
      const committed = createChangelog({ ...options, excludeTags: [`slot-${side}`] }).markdown;
      const current = { ...options, excludeTags: [`slot-${1 - side}`] };
      const drift = describeCheckDrift(committed, createChangelog(current).markdown, current, {}, ["pm-changelog"]).details.drift;
      assert.deepEqual([drift.items_added, drift.items_removed, drift.membership_changed], [1, 1, true], sectionBy);
    }
  }
  const options = { items: [items[0]!], version: "1.0.0", itemRefStyle: "github" as const, sectionBy: "type" as const };
  const old = createChangelog(options).markdown.replace("### Fix", "### Renamed group");
  assert.match(old, /### Renamed group/);
  const updated = { ...options, itemRefStyle: "label" as const };
  const drift = describeCheckDrift(old, createChangelog(updated).markdown, updated, {}, ["pm-changelog"]).details.drift;
  assert.equal(drift.membership_changed, false);

});

test("a surviving delivery witnesses its historical pair when the mirror item is deleted", () => {
  for (const entryFrom of ["title", "close_reason"] as const) {
    for (const sectionBy of ["category", "type"] as const) {
      for (const itemRefStyle of ["label", "github"] as const) {
        const [delivery, mirror] = deliveryItems();
        // The surviving edge distinguishes this fixture from a deleted singleton with the same rendered prose.
        const survivor = { ...delivery!, dependencies: [{ id: mirror!.id!, kind: "related" as const }] };
        const options = { items: [survivor], version: "1.0.0", entryFrom, sectionBy, itemRefStyle };
        const before = createChangelog({ ...options, items: [survivor, mirror!] }).markdown;
        const after = createChangelog(options).markdown;
        const drift = describeCheckDrift(before, after, options, {}, ["pm-changelog"]).details.drift;
        assert.deepEqual([drift.items_added, drift.items_removed, drift.membership_uncertain], [0, 1, undefined], itemRefStyle);
      }
    }
  }
  const [delivery, mirror] = deliveryItems();
  const linked = { ...delivery!, dependencies: [{ id: mirror!.id!, kind: "related" as const }] };
  const options = { items: [{ ...linked, title: "Edited delivery" }], version: "1.0.0" };
  const before = createChangelog({ ...options, items: [linked, mirror!] }).markdown;
  const drift = describeCheckDrift(before, createChangelog(options).markdown, options, {}, ["pm-changelog"]).details.drift;
  assert.deepEqual([drift.items_added, drift.items_removed, drift.membership_uncertain], [0, 1, true]);

});

test("historical dependency bullets keep their kind after a release window excludes their commits", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "pm-check-dependency-window-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  initGitFixture(cwd, ["-b", "main"]);
  const git = (...args: string[]) => execFileSync("git", args, { cwd, env: fixtureEnvironment(), stdio: "pipe" });
  git("-c", "user.name=unbrained", "-c", "user.email=1153461+unbraind@users.noreply.github.com",
    "commit", "--allow-empty", "-m", "build(deps): bump client to v2 (lts)");
  git("-c", "user.name=unbrained", "-c", "user.email=1153461+unbraind@users.noreply.github.com",
    "commit", "--allow-empty", "-m", "build(deps): bump another module to v3");
  git("tag", "v1.0.0");
  const items = [{ id: "pm-note", type: "Dependencies", status: "closed", title: "Tracker change", close_reason: "Implemented",
    tags: ["Dependencies"] }];
  for (const sectionBy of ["category", "type", "status", "label"] as const) {
    const options = { items, version: "1.0.0", sectionBy, gitCwd: cwd, dependencyUpdates: true };
    const before = createChangelog(options).markdown;
    assert.match(before, /Bump client to v2 \(lts\)/);
    const current = { ...options, dependencySinceRef: "v1.0.0" };
    const after = createChangelog(current).markdown;
    assert.doesNotMatch(after, /Bump client to v2 \(lts\)/);
    const drift = describeCheckDrift(before, after, current, {}, ["pm-changelog"]).details.drift;
    assert.deepEqual([drift.items_added, drift.items_removed, drift.membership_changed], [0, 0, false], sectionBy);
  }
  const lookalike = { ...items[0]!, id: "lts", title: "Bump client to v2" };
  const options = { items: [lookalike], version: "1.0.0", sectionBy: "type" as const, gitCwd: cwd,
    itemRefStyle: "toon" as const, itemUrlBase: "https://example.com/items", itemTypeFolders: { Dependencies: "dependencies" } };
  const custom = createChangelog({ ...options, dependencyUpdates: false }).markdown;
  const current = { ...options, dependencyUpdates: true, dependencySinceRef: "v1.0.0", excludeTags: ["Dependencies"] };
  const drift = describeCheckDrift(custom, createChangelog(current).markdown, current, {}, ["pm-changelog"]).details.drift;
  assert.deepEqual([drift.items_added, drift.items_removed, drift.membership_changed], [0, 1, true]);

});

test("breaking presentation preserves historical delivery moves after a pair splits", () => {
  const [delivery, mirror] = deliveryItems();
  for (const sectionBy of ["category", "type"] as const) {
    const local = { ...delivery!, release: "1.0.0", tags: [...delivery!.tags!, "breaking"] };
    const imported = { ...mirror!, release: "1.0.0" };
    const options = { items: [local, imported], groupBy: "release" as const, sectionBy, breakingChanges: true };
    const before = createChangelog(options).markdown;
    assert.match(before, /### Breaking Changes\n\n- Delivery \(pm-local\) \(pm-mirror\)/);
    const current = { ...options, items: [{ ...local, release: "2.0.0", title: "Renamed delivery" }, imported] };
    const drift = describeCheckDrift(before, createChangelog(current).markdown, current, {}, ["pm-changelog"]).details.drift;
    assert.deepEqual([drift.items_added, drift.items_removed, drift.rows_reassigned], [0, 0, 1], sectionBy);
    assert.deepEqual(drift.moved_rows[0], { item: "pm-local", before: { section: "1.0.0", row: 1 }, after: { section: "2.0.0", row: 1 } });
  }
});

test("documentation explains uncertain membership and the order-only condition", () => {
  const readme = readFileSync(resolve("README.md"), "utf8");
  const usage = readFileSync(resolve("docs/usage.md"), "utf8");
  assert.match(readme, /receipt includes\s+`membership_uncertain: true` when an old row could represent either a pair or a\s+single item/);
  assert.match(usage, /`membership_changed` compares the set of tracker IDs across all releases/);
  assert.match(usage, /coordinates are its release name and one-based bullet position/);
  assert.match(usage, /`order_only: true` requires a pure reorder within a release and certain item\s+membership/);
});

test("exact paired rows retain both identities through a pure reorder", () => {
  const [delivery, source] = deliveryItems();
  const mirror = { ...source!, type: "Task" };
  const sibling = { ...delivery!, id: "pm-sibling", title: "Another delivery", tags: [] };
  for (const itemRefStyle of ["label", "github"] as const) {
    const options = { items: [delivery!, mirror, sibling], version: "1.0.0", itemRefStyle, sectionBy: "type" as const };
    const generated = createChangelog(options).markdown;
    const rows = generated.split("\n").filter((line) => line.startsWith("- "));
    assert.equal(rows.length, 2);
    const committed = generated.replace(rows.join("\n"), [...rows].reverse().join("\n"));
    const receipt = describeCheckDrift(committed, generated, options, {}, ["pm-changelog"]);
    assert.equal(receipt.details.drift.rows_moved, 2);
    assert.equal(receipt.details.drift.order_only, true);
    assert.equal(receipt.details.drift.membership_uncertain, undefined);
    assert.ok(receipt.guidance?.command);
  }
});

test("committed custom dependency groups retain tracker IDs across a layout change", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "pm-check-historical-layout-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const output = join(cwd, "CHANGELOG.md");
  for (const id of ["pm-dependency", "legacy id"]) {
    const item = { id, title: "Tracker update (lts)", type: "Dependencies", status: "closed",
      closed_at: "2026-01-01T12:00:00Z", close_reason: "Implemented", tags: ["Dependencies", "gh:example/project#42"] };
    for (const sectionBy of ["type", "label"] as const) {
      for (const itemRefStyle of ["label", "github", "toon"] as const) {
        const current = { items: [item], version: "1.0.0", sectionBy: "category" as const, itemRefStyle,
          itemUrlBase: "https://example.com/items", itemTypeFolders: { Dependencies: "dependencies" } };
        const committed = createChangelog({ ...current, sectionBy }).markdown;
        assert.match(committed, /### Dependencies/);
        const drift = describeCheckDrift(committed, createChangelog(current).markdown, current, {}, ["pm-changelog"]).details.drift;
        assert.deepEqual([drift.items_added, drift.items_removed, drift.membership_uncertain], [0, 0, undefined], itemRefStyle);
        writeFileSync(output, committed);
        const sibling = { ...item, id: "pm-next", title: "New release task", closed_at: "2026-06-01T12:00:00Z", tags: [] };
        const prepend = { ...current, items: [item, sibling], mode: "prepend" as const, output, check: true,
          version: "2.0.0", since: "2026-05-01T00:00:00Z" };
        const preserved = describeCheckDrift(committed, writeChangelog(prepend).markdown, prepend, {}, ["pm-changelog"]).details.drift;
        assert.deepEqual([preserved.items_added, preserved.items_removed, preserved.membership_uncertain], [1, 0, undefined], itemRefStyle);
      }
    }
  }
});

test("a unique citation survives a title edit and a reference style change", () => {
  const original = { id: "pm-one", title: "Old title (client) (linux)", close_reason: "Old description", type: "Task", status: "closed",
    tags: ["gh:example/project#42"] };
  for (const entryFrom of ["title", "close_reason"] as const) {
    for (const itemRefStyle of ["label", "toon"] as const) {
      const current = { items: [{ ...original, title: "New title", close_reason: "New description" }], version: "1.0.0",
        entryFrom, itemRefStyle, itemUrlBase: "https://example.com/items" };
      const committed = createChangelog({ ...current, items: [original], itemRefStyle: "github" }).markdown;
      const drift = describeCheckDrift(committed, createChangelog(current).markdown, current, {}, ["pm-changelog"]).details.drift;
      assert.deepEqual([drift.items_added, drift.items_removed, drift.membership_uncertain], [0, 0, undefined], itemRefStyle);
    }
  }
});

test("a deleted opaque label reports uncertainty until the ID has durable evidence", () => {
  for (const id of ["legacy id", "legacy [integration]", "_legacy id"]) {
    const item = { id, title: "Opaque tracker task", type: "Task", status: "closed", close_reason: "Implemented" };
    const current = { items: [], version: "1.0.0", itemUrlBase: "https://example.com/items" };
    const plain = createChangelog({ ...current, items: [item], itemRefStyle: "label" }).markdown;
    const linked = createChangelog({ ...current, items: [item], itemRefStyle: "toon" }).markdown;
    const inspect = (committed: string) => describeCheckDrift(committed, createChangelog(current).markdown, current, {}, ["pm-changelog"]).details.drift;
    assert.deepEqual([inspect(plain).items_removed, inspect(plain).membership_uncertain], [0, true], id);
    assert.deepEqual([inspect(linked).items_removed, inspect(linked).membership_uncertain], [1, undefined], id);
    const preserved = describeCheckDrift(plain, plain.replace("# Changelog", "# Updated notes"), current, {}, ["pm-changelog"]).details.drift;
    assert.equal(preserved.membership_uncertain, undefined, id);
  }
});

test("ambiguous deleted counterparts do not turn identical singleton prose into a proven pair", () => {
  const [delivery, mirror] = deliveryItems();
  const options = { items: [delivery!], version: "1.0.0", sectionBy: "type" as const };
  const prior = { ...mirror!, type: "Task", title: "Delivery (pm-local)", dependencies: [] };
  const committed = createChangelog({ ...options, items: [prior] }).markdown;
  const pair = createChangelog({ ...options, items: [delivery!, mirror!] }).markdown;
  assert.equal(committed, pair);
  const drift = describeCheckDrift(committed, createChangelog(options).markdown, options, {}, ["pm-changelog"]).details.drift;
  assert.deepEqual([drift.items_added, drift.items_removed, drift.membership_uncertain], [0, 1, true]);
});

test("identical Git and tracker prose preserves known kind and flags missing evidence", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "pm-check-ambiguous-kind-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  initGitFixture(cwd, ["-b", "main"]);
  const git = (...args: string[]) => execFileSync("git", args, { cwd, env: fixtureEnvironment(), stdio: "pipe" });
  git("-c", "user.name=unbrained", "-c", "user.email=1153461+unbraind@users.noreply.github.com",
    "commit", "--allow-empty", "-m", "build(deps): bump client to v2 (lts)");
  git("tag", "v1.0.0");
  const item = { id: "lts", title: "Bump client to v2", type: "Dependencies", status: "closed", close_reason: "Implemented",
    tags: ["filtered"] };
  const settings = { items: [item], version: "1.0.0", sectionBy: "type" as const, gitCwd: cwd };
  const committed = createChangelog({ ...settings, dependencyUpdates: false }).markdown;
  const current = { ...settings, dependencyUpdates: true, excludeTags: ["filtered"] };
  const generated = createChangelog(current).markdown;
  assert.equal(committed, generated);
  const separateGroups = createChangelog({ ...settings, dependencyUpdates: true }).markdown;
  assert.equal(separateGroups.match(/^### Dependencies$/gmu)?.length, 2);
  const witnessed = describeCheckDrift(separateGroups, generated, current, {}, ["pm-changelog"]).details.drift;
  assert.deepEqual([witnessed.items_added, witnessed.items_removed, witnessed.membership_uncertain], [0, 1, undefined]);
  const deleted = { ...current, items: [], dependencySinceRef: "v1.0.0" };
  const unresolved = describeCheckDrift(committed, createChangelog(deleted).markdown, deleted, {}, ["pm-changelog"]).details.drift;
  assert.deepEqual([unresolved.items_added, unresolved.items_removed, unresolved.membership_uncertain], [0, 0, true]);
  git("-c", "user.name=unbrained", "-c", "user.email=1153461+unbraind@users.noreply.github.com",
    "commit", "--allow-empty", "-m", "build(deps): bump another module to v3");
  const notes = { ...current, items: [] };
  const rendered = createChangelog(notes).markdown;
  const rows = rendered.split("\n").filter((line) => line.startsWith("- "));
  assert.equal(rows.length, 2);
  const reordered = rendered.replace(rows.join("\n"), [...rows].reverse().join("\n"));
  const clean = describeCheckDrift(reordered, rendered, notes, {}, ["pm-changelog"]).details.drift;
  assert.equal(clean.order_only, true);
  assert.equal(clean.membership_uncertain, undefined);

});

test("equivalent shared citations preserve uncertainty in either reference style", () => {
  const common = { title: "Same prose", status: "closed", type: "Task", close_reason: "Implemented" };
  const items = [1, 2].map((id) => ({ ...common, id: `pm-${id}`, tags: ["gh:example/project#42", `slot-${id}`] }));
  for (const itemRefStyle of ["github", "label"] as const) {
    const options = { items, version: "1.0.0", itemRefStyle };
    const committed = createChangelog({ ...options, itemRefStyle: "github", excludeTags: ["slot-2"], title: "Previous notes" }).markdown;
    const current = { ...options, excludeTags: ["slot-1"] };
    const drift = describeCheckDrift(committed, createChangelog(current).markdown, current, {}, ["pm-changelog"]).details.drift;
    assert.deepEqual([drift.items_added, drift.items_removed, drift.membership_uncertain], [0, 0, true], itemRefStyle);
  }
});

test("release move samples distinguish section labels with the same bounded prefix", () => {
  for (const prefix of ["x".repeat(95), "界".repeat(30)]) {
    const reserved = release("x".repeat(73) + "… [1]", "Existing (pm-existing)");
    const before = release(prefix + " A", "Delivery (pm-one)") + reserved;
    const after = release(prefix + " B", "Delivery (pm-one)") + reserved;
    const receipt = describeCheckDrift(before, after, { items: [] }, {}, ["pm-changelog"]);
    const move = receipt.details.drift.moved_rows[0]!;
    assert.notEqual(move.before.section, move.after.section);
    assert.ok(Buffer.byteLength(move.before.section) <= 80);
    assert.ok(Buffer.byteLength(move.after.section) <= 80);
    assert.equal(new Set(receipt.details.drift.affected_sections).size, 2);
    assert.ok(receipt.message.includes(`→ ${move.after.section} #1`));
  }
  const left = release("Repeated", "Delivery (pm-one)");
  const right = release("Repeated", "Fix (pm-two)");
  const repeated = observeCheckDrift(left + right, right + left);
  assert.equal(repeated.rows_reassigned, 2);
  assert.ok(repeated.moved_rows.every((move) => move.before.section !== move.after.section));

});

test("every affected duplicate release uses its own sampled coordinate", () => {
  for (const name of ["Same version", "界".repeat(45)]) {
    const left = release(name, "Delivery (pm-one)");
    const right = release(name, "Fix (pm-two)");
    const drift = observeCheckDrift(left + right, right + left);
    assert.equal(drift.sections_changed, 2);
    assert.equal(new Set(drift.affected_sections).size, 2);
    assert.deepEqual(new Set(drift.affected_sections), new Set(drift.moved_rows.map(({ before }) => before.section)));
  }
});

test("shared citation witnesses cannot absorb a surplus ordinary row", () => {
  const common = { title: "Same prose", status: "closed", type: "Task", tags: ["gh:example/project#42"] };
  const items = [1, 2, 3, 4].map((id) => ({ ...common, id: `pm-shared-${id}` }));
  for (const count of [2, 3]) {
    const old = { items: items.slice(0, count + 1), version: "1.0.0", itemRefStyle: "github" as const };
    const committed = createChangelog(old).markdown;
    for (const itemRefStyle of ["github", "label", "toon"] as const) {
      const current = { ...old, items: items.slice(0, count), itemRefStyle, itemUrlBase: "https://example.com/items" };
      const drift = describeCheckDrift(committed, createChangelog(current).markdown, current, {}, ["pm-changelog"]).details.drift;
      assert.deepEqual([drift.items_added, drift.items_removed, drift.membership_changed], [0, 1, true], itemRefStyle);
    }
  }
});

test("a current Git note competing with tracker prose stays uncertain in either historical origin", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "pm-check-note-witness-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  initGitFixture(cwd, ["-b", "main"]);
  const commit = (subject: string) => execFileSync("git", [
    "-c", "user.name=unbrained", "-c", "user.email=1153461+unbraind@users.noreply.github.com", "commit", "--allow-empty", "-m", subject,
  ], { cwd, env: fixtureEnvironment(), stdio: "pipe" });
  commit("build(deps): bump client to v2 (lts)");
  const item = { id: "lts", title: "Bump client to v2", type: "Dependencies", status: "closed",
    close_reason: "Implemented", tags: ["filtered"] };
  const options = { items: [item], sectionBy: "type" as const, version: "1.0.0", gitCwd: cwd };
  const tracker = createChangelog(options).markdown;
  const current = { ...options, excludeTags: ["filtered"], dependencyUpdates: true };
  const note = createChangelog(current).markdown;
  assert.equal(tracker, note);
  commit("build(deps): bump another module to v3");
  const rendered = createChangelog(current).markdown;
  assert.notEqual(rendered, note);
  for (const committed of [tracker, note]) {
    const drift = describeCheckDrift(committed, rendered, current, {}, ["pm-changelog"]).details.drift;
    assert.deepEqual([drift.items_added, drift.items_removed, drift.membership_uncertain], [0, 0, true]);
  }
});

test("usage limits legacy-label uncertainty to unmatched rows", () => {
  for (const path of ["README.md", "docs/usage.md"]) {
    assert.match(readFileSync(path, "utf8"), /unmatched (?:plain )?legacy label/u, path);
  }
});

test("committed citation candidates cannot reuse a witnessed ordinary slot", () => {
  const cited = { id: "pm-retired", title: "Retired task (old) (client)", type: "Task", status: "closed",
    close_reason: "Implemented", tags: ["shared", "gh:example/project#42"] };
  const survivor = { ...cited, id: "pm-live", title: "Surviving task", tags: ["shared"] };
  for (const sectionBy of ["category", "type", "status", "label"] as const) {
    for (const itemUrlBase of [undefined, "https://example.com/items"]) {
      for (const sameTitle of [false, true]) {
        const retired = sameTitle ? { ...cited, title: survivor.title } : cited;
        const settings = { version: "1.0.0", itemRefStyle: "github" as const, itemUrlBase, sectionBy };
        const before = createChangelog({ ...settings, items: [retired, survivor] }).markdown;
        for (const itemRefStyle of ["github", "label", "toon"] as const) {
          const options = { ...settings, itemRefStyle, items: [{ ...survivor, tags: cited.tags }] };
          const drift = describeCheckDrift(before, createChangelog(options).markdown, options, {}, ["pm-changelog"]).details.drift;
          assert.deepEqual([drift.items_added, drift.items_removed, drift.membership_changed], [0, 1, true],
            `${sectionBy}/${itemRefStyle}/sameTitle=${sameTitle}/linked=${Boolean(itemUrlBase)}`);
        }
      }
    }
  }
});

test("committed citation presentations reconcile independently of current layout", () => {
  const common = { title: "Same prose", type: "Task", status: "closed", close_reason: "Implemented" };
  const remove = { ...common, id: "pm-remove", tags: ["breaking", "compatibility", "gh:example/project#42"] };
  const keep = { ...common, id: "pm-keep", tags: ["gh:example/project#42", "retained"] };
  for (const sectionBy of ["category", "type", "label"] as const) {
    for (const emojiPrefix of [false, true]) {
      for (const currentSection of ["category", "label", "status"] as const) {
        for (const itemRefStyle of ["github", "label"] as const) {
          for (const survivor of [keep, { ...keep, tags: ["gh:example/project#99", "retained"] }]) {
            const old = { version: "1.0.0", items: [remove, survivor], sectionBy, breakingChanges: true, emojiPrefix, itemRefStyle: "github" as const };
            const committed = createChangelog(old).markdown;
            const options = { ...old, sectionBy: currentSection, breakingChanges: false, items: [survivor], itemRefStyle };
            const drift = describeCheckDrift(committed, createChangelog(options).markdown, options, {}, ["pm-changelog"]).details.drift;
            assert.deepEqual([drift.items_added, drift.items_removed, drift.membership_changed], [0, 1, true],
              `${sectionBy}->${currentSection}/${itemRefStyle}/emoji=${emojiPrefix}/${survivor.tags[0]}`);
          }
        }
      }
    }
  }
});

test("historical presentation lookalikes report uncertainty when their evidence disappears", () => {
  const options = { version: "1.0.0", itemRefStyle: "github" as const, sectionBy: "type" as const };
  const shared = { title: "Same prose", status: "closed", close_reason: "Implemented",
    tags: ["gh:example/project#42", "retired"] };
  for (const emojiPrefix of [false, true]) {
    const ordinary = { ...shared, id: "pm-ordinary", type: "Task" };
    const layout = { ...options, emojiPrefix };
    for (const heading of ["Breaking Changes", "Gh:Example/Project#42"]) {
      const separate = { ...shared, id: "pm-custom", type: heading };
      const custom = createChangelog({ ...layout, items: [separate, ordinary] }).markdown;
      const repeated = heading === "Breaking Changes"
        ? createChangelog({ ...layout, items: [{ ...ordinary, tags: [...ordinary.tags, "breaking"] }], breakingChanges: true }).markdown
        : createChangelog({ ...layout, sectionBy: "label", items: [{
          ...ordinary, tags: [ordinary.tags[0]!, "Task"],
        }] }).markdown.replace(ordinary.tags[0]!, heading);
      assert.equal(custom, repeated);
      const withoutRecords = { ...layout, items: [] };
      const filtered = { ...layout, items: [separate, ordinary], excludeTags: ["retired"] };
      const withSurvivor = { ...layout, items: [{ ...ordinary, tags: [...ordinary.tags, "Task"] }] };
      for (const committed of [custom, repeated]) {
        const regenerated = createChangelog(withoutRecords).markdown;
        const unknown = describeCheckDrift(committed, regenerated, withoutRecords, {}, ["pm-changelog"]).details.drift;
        for (const drift of [unknown, observeCheckDrift(committed, regenerated)]) {
          assert.deepEqual([drift.items_removed, drift.membership_changed, drift.membership_uncertain], [1, true, true]);
        }
        const retained = describeCheckDrift(committed, committed.replace("# Changelog", "# Revised notes"), withoutRecords, {}, ["pm-changelog"]).details.drift;
        assert.equal(retained.membership_uncertain, undefined);
        const partial = describeCheckDrift(committed, createChangelog(withSurvivor).markdown, withSurvivor, {}, ["pm-changelog"]).details.drift;
        assert.deepEqual([partial.items_removed, partial.membership_changed, partial.membership_uncertain], [0, false, true]);
      }
      const witnessed = describeCheckDrift(custom, createChangelog(filtered).markdown, filtered, {}, ["pm-changelog"]).details.drift;
      assert.deepEqual([witnessed.items_removed, witnessed.membership_uncertain], [2, undefined]);
      if (heading === "Breaking Changes") {
        const replacement = { ...ordinary, id: "pm-unrelated", tags: [...ordinary.tags, "breaking"] };
        const projection = { ...layout, items: [replacement], breakingChanges: true };
        assert.equal(createChangelog(projection).markdown, custom);
        const rendered = createChangelog({ ...projection, breakingChanges: false }).markdown;
        const drift = describeCheckDrift(custom, rendered, projection, {}, ["pm-changelog"]).details.drift;
        assert.deepEqual([drift.items_removed, drift.membership_uncertain], [0, true]);
      }
    }
  }
});

test("unchanged prepend history keeps resolved Git notes out of membership", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "pm-check-prepend-git-kind-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  initGitFixture(cwd, ["-b", "main"]);
  execFileSync("git", ["-c", "user.name=unbrained", "-c", "user.email=1153461+unbraind@users.noreply.github.com",
    "commit", "--allow-empty", "-m", "build(deps): bump client to v2 (lts)"], { cwd, env: fixtureEnvironment(), stdio: "pipe" });
  execFileSync("git", ["tag", "v1.0.0"], { cwd, env: fixtureEnvironment(), stdio: "pipe" });
  const note = { gitCwd: cwd, dependencyUpdates: true, sectionBy: "type" as const, items: [], version: "1.0.0" };
  const committed = createChangelog(note).markdown;
  const output = join(cwd, "CHANGELOG.md");
  writeFileSync(output, committed);
  const next = { id: "pm-next", title: "Next release", status: "closed", type: "Feature", close_reason: "Implemented" };
  const prepend = { ...note, items: [next], version: "2.0.0", dependencySinceRef: "v1.0.0",
    mode: "prepend" as const, output, check: true };
  const generated = writeChangelog(prepend).markdown;
  assert.match(generated, /## 1\.0\.0[\s\S]*Bump client to v2 \(lts\)/u);
  const drift = describeCheckDrift(committed, generated, prepend, {}, ["pm-changelog"]).details.drift;
  assert.deepEqual([drift.items_added, drift.items_removed, drift.membership_uncertain], [1, 0, undefined]);

  const tracker = { id: "lts", title: "Bump client to v2", status: "closed", type: "Dependencies",
    close_reason: "Implemented", tags: ["hidden"] };
  const custom = createChangelog({ ...note, items: [tracker], dependencyUpdates: false }).markdown;
  assert.equal(committed, custom);
  for (const title of [tracker.title, "Renamed tracker row"]) {
    for (const otherItems of [[], [next]]) {
      const reassigned = { ...prepend, items: [{ ...tracker, title }, ...otherItems] };
      const withSameId = writeChangelog(reassigned).markdown;
      assert.match(withSameId, /## 2\.0\.0[\s\S]*\(lts\)[\s\S]*## 1\.0\.0/u);
      const possiblyExisting = describeCheckDrift(custom, withSameId, reassigned, {}, ["pm-changelog"]).details.drift;
      assert.deepEqual([possiblyExisting.items_added, possiblyExisting.items_removed, possiblyExisting.membership_changed,
        possiblyExisting.membership_uncertain], [otherItems.length, 0, otherItems.length > 0, true]);
    }
  }
  const filtered = { ...note, items: [tracker], dependencySinceRef: "v1.0.0", excludeTags: ["hidden"] };
  for (const prior of [committed, custom]) {
    const removed = describeCheckDrift(prior, createChangelog(filtered).markdown, filtered, {}, ["pm-changelog"]).details.drift;
    assert.deepEqual([removed.items_added, removed.items_removed, removed.membership_uncertain], [0, 0, true]);
  }
});

test("reordering identical pair prose preserves a supported historical singleton alternative", () => {
  const [delivery, source] = deliveryItems();
  const mirror = { ...source!, type: "Task", title: "Delivery (pm-local)" };
  const sibling = { ...delivery!, id: "pm-sibling", title: "Another delivery", tags: [] };
  const options = { items: [delivery!, mirror, sibling], version: "1.0.0", itemRefStyle: "label" as const, sectionBy: "type" as const };
  const generated = createChangelog(options).markdown;
  const singleton = createChangelog({ ...options, items: [mirror, sibling] }).markdown;
  const rows = singleton.split("\n").filter((line) => line.startsWith("- "));
  assert.equal(rows.length, 2);
  assert.equal(generated, singleton);
  const committed = singleton.replace(rows.join("\n"), [...rows].reverse().join("\n"));
  const receipt = describeCheckDrift(committed, generated, options, {}, ["pm-changelog"]);
  assert.equal(receipt.details.drift.membership_uncertain, true);
  assert.equal(receipt.details.drift.order_only, false);
});
