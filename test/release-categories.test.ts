import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { decode } from "@toon-format/toon";
import {
  buildChangelogDocument, createChangelog, createChangelogExport, createChangelogSummary,
  lintChangelogEntries, suggestSemver, writeChangelog,
} from "../src/generator.ts";
import { encodeUnicodeOutput } from "../src/output-unicode.ts";
import { resolveReleaseTagWindows } from "../src/release-context.ts";
import type { ChangelogDocument, PmItem, WriteChangelogOptions } from "../src/types.ts";
import { commitDatedFixture, fixtureEnvironment, fixtureGitIdentity, gitFixtureDirectory, initGitFixture, textGitFixture } from "./git-fixture.ts";

const closed = "2026-12-02T00:00:00Z";
const report = "The security guide fails to open";
const repair = "Open all guides from the reader";
const feature = "Preview deprecated commands";
const refactor = "Refactor the quick fix lookup";
const items: PmItem[] = [
  { id: "reader", type: "Issue", status: "closed", completed_at: closed, title: report, author: "pm-github",
    github_url: "https://github.com/example/project/issues/17", files: [{ path: "src/reader.ts" }],
    github_close_reason: `Closed on GitHub as completed on ${closed}; closing PR https://github.com/example/project/pull/42 ("${repair}")` },
  { id: "preview", type: "Feature", status: "closed", completed_at: closed, title: feature },
  { id: "lookup", type: "Task", status: "closed", completed_at: closed, title: refactor, tags: ["refactor"] },
];
const current = [`Added: ${feature} (preview)`, `Changed: ${refactor} (lookup)`, `Fixed: ${repair} (reader)`];
const retained = [`Deprecated: ${feature} (preview)`, `Fixed: ${refactor} (lookup)`, `Security: ${report} (reader)`];

/** Project the category and title fields encoded by each structured and summary surface. */
function entries(options: WriteChangelogOptions): string[][] {
  const document = buildChangelogDocument(options);
  return [
    ...[JSON.parse(JSON.stringify(document)), (decode(encodeUnicodeOutput({ document })) as unknown as { document: ChangelogDocument }).document]
      .map((copy: ChangelogDocument) => copy.releases.flatMap(release => release.sections.flatMap(section =>
        section.items.map(item => `${section.heading}: ${item.title} (${item.id})`)))),
    ...[false, true].map(headings => createChangelogSummary(options, headings)
      .map(entry => `${entry.category}: ${entry.title} (${entry.id})`)),
  ];
}

/** Create a release repository and publish literal fixture changelog bytes. */
function releaseFixture(t: TestContext) {
  const cwd = gitFixtureDirectory(t, "release-categories-");
  initGitFixture(cwd, ["-b", "main"]);
  const env = { ...fixtureEnvironment(), ...fixtureGitIdentity };
  const git = textGitFixture(cwd, env);
  commitDatedFixture(cwd, env, "2026-12-01T00:00:00Z", "Start project");
  const output = join(cwd, "CHANGELOG.md");
  const options = { items, output, changelogPath: "CHANGELOG.md", gitCwd: cwd, dependencyUpdates: false };
  return {
    cwd, options, git,
    publish(markdown: string, version: string, date = "2026-12-03T00:00:00Z") {
      writeFileSync(output, markdown);
      git("add", "CHANGELOG.md");
      commitDatedFixture(cwd, env, date, `Publish ${version}`);
      git("tag", `v${version}`);
    },
  };
}

for (const version of ["2026.12.3", "2.3.4"]) {
  test(`preparing and tagging ${version} preserve the Unreleased categories and titles`, t => {
    const { cwd, options, publish } = releaseFixture(t);
    const unreleased = createChangelog(options).markdown;
    for (const result of entries(options)) assert.deepEqual(result, current);
    const pending = { ...options, releaseWindows: resolveReleaseTagWindows({ cwd, pendingVersion: version }) };
    const prepared = writeChangelog(pending).markdown;
    assert.equal(prepared, unreleased.replace("## Unreleased", `## ${version}`));
    assert.equal(writeChangelog({ ...pending, check: true, checkPending: true }).changed, false);
    for (const result of entries(pending)) assert.deepEqual(result, current);
    assert.deepEqual(suggestSemver(pending), suggestSemver(options));
    assert.deepEqual(lintChangelogEntries(pending), lintChangelogEntries(options));
    const claims = new Map<string | undefined, string | undefined>();
    createChangelog(pending, source => claims.set(source.items[0]?.id, source.category));
    assert.deepEqual([...claims], [["preview", "Added"], ["lookup", "Changed"], ["reader", "Fixed"]]);

    publish(prepared, version);
    const tagged = { ...options, releaseWindows: resolveReleaseTagWindows({ cwd }) };
    assert.equal(writeChangelog({ ...tagged, check: true, checkPending: true }).changed, false);
    assert.equal(createChangelogExport(tagged).markdown, prepared);
    for (const result of entries(tagged)) assert.deepEqual(result, current);
  });
}

test("all formats retain the categories from the selected published copy", t => {
  const { cwd, options, publish } = releaseFixture(t);
  const old = `## 2.3.4\n\n### Deprecated\n\n- ${feature} (preview)\n\n### Fixed\n\n- ${refactor} (lookup)\n\n### Security\n\n- ${report} (reader)\n`;
  publish("# Changelog\n\n" + old, "2.3.4");
  const corrected = createChangelog(options).markdown.split("## Unreleased")[1]!
    .replace("### Added", "### 🎉 Features")
    .replace("### Fixed", "### 🐛 Bug Fixes")
    .replace("(preview)", "([preview](https://example.test/items/preview.toon))");
  const later = "## 2.3.5\n\nNo changes.\n\n";
  const latest = "# Changelog\n\n" + later + "## 2.3.4" + corrected;
  publish(latest, "2.3.5", "2026-12-04T00:00:00Z");
  const tagged = { ...options, releaseWindows: resolveReleaseTagWindows({ cwd }), includeEmpty: true };
  assert.equal(createChangelogExport(tagged).markdown, latest);
  for (const result of entries(tagged)) assert.deepEqual(result, current);
  const withoutReceipts = { ...tagged, items: items.map(item => ({ ...item, github_close_reason: undefined })) };
  assert.deepEqual(createChangelogSummary(withoutReceipts, false).map(entry => entry.category), ["Added", "Changed", "Fixed"]);
  const restored = "# Changelog\n\n## 2.3.6\n\nNo changes.\n\n" + later + old;
  publish(restored, "2.3.6", "2026-12-05T00:00:00Z");
  tagged.releaseWindows = resolveReleaseTagWindows({ cwd });
  assert.equal(createChangelogExport(tagged).markdown, restored);
  for (const result of entries(tagged)) assert.deepEqual(result.sort(), retained);
});

test("a tagged section with no readable published copy retains historical reconstruction", t => {
  const { cwd, options, git } = releaseFixture(t);
  git("tag", "v2.3.4");
  const tagged = { ...options, version: "2.3.4", dependencyUntilRef: "v2.3.4" };
  assert.match(createChangelogExport(tagged).markdown, /### Security\n\n- The security guide fails to open \(reader\)/u);
  for (const result of entries(tagged)) assert.deepEqual(result.sort(), retained);
});

test("published categories use the bullet reference slot, even when another title quotes the ID", t => {
  const { cwd, options, publish } = releaseFixture(t);
  const title = "Parser fails to open";
  publish(`# Changelog\n\n## 2.3.4\n\n### Added\n\n- Read about the old parser (parser) (docs)\n\n### Security\n\n- ${title} (parser)\n`, "2.3.4");
  const selected = [{ ...items[0]!, id: "parser", title }];
  const tagged = { ...options, items: selected, releaseWindows: resolveReleaseTagWindows({ cwd }) };
  for (const result of entries(tagged)) assert.deepEqual(result, [`Security: ${title} (parser)`]);
});

test("Fixed wording replay accepts the complete prefix before an em dash", t => {
  const { cwd, options, publish } = releaseFixture(t);
  const restore = items[0]!.github_close_reason as string;
  publish(`# Changelog\n\n## 2.3.4\n\n### Fixed\n\n- ${report} (alpha)\n- Restore (alpha) — and keep the cursor (beta)\n`
    + "- Restore ([beta](https://example.test/items/beta.toon)) — see [alpha](https://example.test/items/alpha.toon)\n", "2.3.4");
  const selected = [{ ...items[0]!, id: "alpha", github_close_reason: restore.replace(repair, "Restore") }];
  const tagged = { ...options, items: selected, releaseWindows: resolveReleaseTagWindows({ cwd }) };
  for (const result of entries(tagged)) assert.deepEqual(result, ["Fixed: Restore (alpha)"]);
});

test("reference links defined in the release supply published categories and Fixed wording", t => {
  const { cwd, options, publish } = releaseFixture(t);
  const restore = items[0]!.github_close_reason as string;
  publish("# Changelog\n\n## 2.3.4\n\n### Fixed\n\n- Restore ([reader][r])\n\n### Deprecated\n\n"
    + `- ${feature} ([preview][p])\n\n[r]: https://example.test/items/reader.toon\n[p]: https://example.test/items/preview.toon\n`, "2.3.4");
  const selected = [{ ...items[0]!, github_close_reason: restore.replace(repair, "Restore") }, items[1]!];
  const tagged = { ...options, items: selected, releaseWindows: resolveReleaseTagWindows({ cwd }) };
  for (const result of entries(tagged)) assert.deepEqual(result.sort(), [`Deprecated: ${feature} (preview)`, "Fixed: Restore (reader)"]);
});

test("a section rejected for external definitions supplies no published categories", t => {
  const { cwd, options, publish } = releaseFixture(t);
  publish("# Changelog\n\n[external]: https://example.test/source\n\n## 2.3.4\n\n### Added\n\n"
    + `- ${feature} (preview) [Source][external]\n`, "2.3.4");
  const tagged = { ...options, items: [items[1]!], releaseWindows: resolveReleaseTagWindows({ cwd }) };
  assert.match(createChangelogExport(tagged).markdown, /### Deprecated/u);
  for (const result of entries(tagged)) assert.deepEqual(result, [`Deprecated: ${feature} (preview)`]);
});

test("a published Fixed heading cannot promote a closure without repair evidence", t => {
  const { cwd, options, publish } = releaseFixture(t);
  publish(`# Changelog\n\n## 2.3.4\n\n### Fixed\n\n- ${report} (reader)\n`, "2.3.4");
  const selected = [{ ...items[0]!, files: undefined }];
  const tagged = { ...options, items: selected, releaseWindows: resolveReleaseTagWindows({ cwd }) };
  for (const result of entries(tagged)) assert.deepEqual(result, [`Closed: Closed: ${report} (reader)`]);
});

test("tagging an Issue delivery preserves the linked feature mirror’s minor bump", t => {
  const { cwd, options, publish } = releaseFixture(t);
  const selected = [
    { ...items[0]!, id: "delivery", author: "maintainer", github_url: undefined, tags: ["gh:example/project#17"] },
    { ...items[0]!, id: "mirror", tags: ["feature"], dependencies: [{ kind: "related", id: "delivery" }] },
  ];
  const pending = { ...options, items: selected, suggestSemver: true, releaseWindows: resolveReleaseTagWindows({ cwd, pendingVersion: "2.3.4" }) };
  const draft = createChangelog(pending).markdown;
  assert.match(draft, /### Fixed\n\n- .* \(delivery\) \(mirror\)/u);
  const suggestion = suggestSemver(pending);
  assert.equal(suggestion.bump, "minor");
  publish(draft, "2.3.4");
  const tagged = { ...pending, releaseWindows: resolveReleaseTagWindows({ cwd }) };
  assert.deepEqual(suggestSemver(tagged), suggestion);
  assert.deepEqual(buildChangelogDocument(tagged).suggested_semver, suggestion);
});

test("repeated IDs in Security yield to an exact Fixed title and reference", t => {
  const { cwd, options, publish } = releaseFixture(t);
  const link = "([reader](https://example.test/items/reader.toon))";
  publish(`# Changelog\n\n## 2.3.4\n\n### Fixed\n\n- ${repair} ${link}\n\n### Security\n\n- Old title ${link}\n- Another old title ${link}\n`, "2.3.4");
  const tagged = { ...options, items: [items[0]!], releaseWindows: resolveReleaseTagWindows({ cwd }) };
  for (const result of entries(tagged)) assert.deepEqual(result, [`Fixed: ${repair} (reader)`]);
});

test("a Security pair matches the delivery even when the mirror only has a GitHub URL", t => {
  const { cwd, options, publish } = releaseFixture(t);
  const selected = pairedIssues();
  publish(`# Changelog\n\n## 2.3.4\n\n### Security\n\n- ${report} (delivery) (mirror) ([#17](https://github.com/example/project/issues/17))\n`, "2.3.4");
  const tagged = { ...options, items: selected, includeLinks: true, publicGithubRepositories: new Set(["example/project"]),
    releaseWindows: resolveReleaseTagWindows({ cwd }) };
  for (const result of entries(tagged)) assert.deepEqual(result, [`Security: ${report} (delivery)`]);
});

/** Create the local delivery and its imported GitHub mirror. */
function pairedIssues(): PmItem[] {
  return [
    { ...items[0]!, id: "delivery", author: "maintainer", github_url: undefined, tags: ["gh:example/project#17"] },
    { ...items[0]!, id: "mirror", title: feature, dependencies: [{ kind: "related", id: "delivery" }] },
  ];
}

for (const [name, title, trailer, marker = "-"] of [
  ["parentheses and an em dash in a closing title", "Restore (CLI) — keep the cursor", ""],
  ["an extra PR link", "Restore", " [PR](https://github.com/example/project/pull/42)"],
  ["a trailing link.toon URL", "Restore", " [link](https://example.test/link.toon)"],
  ["a * list marker", "Restore", "", "*"],
  ["a + list marker", "Restore", "", "+"],
  ["a numbered list marker", "Restore", "", "1."],
] as const) {
  test(`Fixed replay accepts ${name}`, t => {
    const { cwd, options, publish } = releaseFixture(t);
    const reason = items[0]!.github_close_reason as string;
    const selected = [{ ...items[0]!, github_close_reason: reason.replace(repair, title) }];
    publish(`# Changelog\n\n## 2.3.4\n\n### Fixed\n\n${marker} ${title} (reader)${trailer}\n`, "2.3.4");
    const tagged = { ...options, items: selected, releaseWindows: resolveReleaseTagWindows({ cwd }) };
    for (const result of entries(tagged)) assert.deepEqual(result, [`Fixed: ${title} (reader)`]);
  });
}

test("a wrapped tracker link preserves the published Deprecated category", t => {
  const { cwd, options, publish } = releaseFixture(t);
  publish(`# Changelog\n\n## 2.3.4\n\n### Deprecated\n\n- ${feature}\n  ([preview](https://example.test/items/preview.toon))\n`, "2.3.4");
  const tagged = { ...options, items: [items[1]!], releaseWindows: resolveReleaseTagWindows({ cwd }) };
  for (const result of entries(tagged)) assert.deepEqual(result, [`Deprecated: ${feature} (preview)`]);
});

for (const [name, section, item, expected] of [
  ["a renamed item keeps its category through its plain reference", "### Deprecated\n\n- Preview commands (preview)",
    { ...items[1]!, title: "Preview new commands" }, "Deprecated: Preview new commands (preview)"],
  ["an extra link is not the reference of an item named link",
    "### Security\n\n- Repair output (actual) [link](https://example.test/link.toon)",
    { ...items[1]!, id: "link" }, `Added: ${feature} (link)`],
  ["a reference label with a dotless i resolves its definition",
    "### Deprecated\n\n- Preview commands ([preview][f\u0131x])\n\n[f\u0131x]: https://example.test/items/preview.toon",
    items[1]!, `Deprecated: ${feature} (preview)`],
  ["a readable copy without category bullets uses the current classifier", "Only prose.",
    { ...items[1]!, title: "Preview deprecated commands" }, "Added: Preview deprecated commands (preview)"],
  ["a label quoted in another entry is not its reference",
    "### Deprecated\n\n- Old commands ([preview](https://example.test/items/preview.toon))\n\n### Security\n\n- Document `run (preview)` (docs)",
    items[1]!, `Deprecated: ${feature} (preview)`],
  ["a mention next to another entry's reference is not its reference",
    "### Deprecated\n\n- Old commands (preview)\n\n### Security\n\n- Document the workaround ([preview](https://example.test/items/preview.toon)) (docs)",
    items[1]!, `Deprecated: ${feature} (preview)`],
  ["an item link and an issue link in different categories leave the category open",
    "### Deprecated\n\n- Old commands ([preview](https://example.test/items/preview.toon))\n\n### Security\n\n- Old output ([#17](https://github.com/example/project/issues/17))",
    { ...items[1]!, tags: ["gh:example/project#17"] as string[] }, `Added: ${feature} (preview)`],
  ["a mention inside the text is not the entry's reference",
    "### Deprecated\n\n- Old commands (preview)\n\n### Security\n\n- Document ([preview](https://example.test/items/preview.toon)) for readers (docs)",
    items[1]!, `Deprecated: ${feature} (preview)`],
  ["metadata and a late release marker do not hide the reference",
    "### Deprecated\n\n- Old commands (preview) _type:Feature_ (recorded late, declared release v2.3.3)",
    items[1]!, `Deprecated: ${feature} (preview)`],
  ["a label with escaped parentheses is a reference", "### Deprecated\n\n- Old commands (item\\(qa\\))",
    { ...items[1]!, id: "item(qa)" }, `Deprecated: ${feature} (item(qa))`],
  ["a label with one escaped parenthesis is a reference", "### Deprecated\n\n- Old commands (preview\\))",
    { ...items[1]!, id: "preview)" }, `Deprecated: ${feature} (preview))`],
  ["a published bullet before any category heading keeps the current category",
    "- Old commands (preview)\n\n### Security\n\n- Another change",
    items[1]!, "Added: Preview deprecated commands (preview)"],
  ["an entry published under two categories keeps the current category",
    "### Deprecated\n\n- Preview deprecated commands (preview)\n\n### Security\n\n- Preview deprecated commands (preview)",
    items[1]!, "Added: Preview deprecated commands (preview)"],
] as const) {
  test(name, t => {
    const { cwd, options, publish } = releaseFixture(t);
    publish(`# Changelog\n\n## 2.3.4\n\n${section}\n`, "2.3.4");
    const tagged = { ...options, items: [item], releaseWindows: resolveReleaseTagWindows({ cwd }) };
    for (const result of entries(tagged)) assert.deepEqual(result, [expected]);
  });
}

test("semver uses the historical classifier for both sources without published entries", t => {
  const { cwd, options, git } = releaseFixture(t);
  git("tag", "v2.3.4");
  const selected = pairedIssues();
  selected[0]!.title = "Repair the reader";
  selected[1]!.tags = ["feature"];
  const tagged = { ...options, items: selected.map(item => ({ ...item, release: "2.3.4" })),
    suggestSemver: true, releaseWindows: resolveReleaseTagWindows({ cwd }) };
  assert.equal(createChangelogSummary(tagged)[0]?.category, "Fixed");
  assert.equal(suggestSemver(tagged).bump, "patch");
  assert.equal(buildChangelogDocument(tagged).suggested_semver?.bump, "patch");
});

test("generated titles round-trip to their own published bullets across reference styles", t => {
  const { cwd, options, publish } = releaseFixture(t);
  const fragments = ["(CLI)", "— keep the cursor", "[preview]", "`--show`", "(item-0)", "(item-7)", "  more text"];
  const tags = ["security", "deprecated", "refactor"];
  let seed = 193;
  const generated = Array.from({ length: 48 }, (_, index): PmItem => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const tokens = [seed, seed >>> 8, seed >>> 16].map(value => fragments[value % fragments.length]);
    return { id: index % 5 ? `item-${index}` : `item(${index})`, status: "closed", completed_at: closed, type: "Feature",
      title: `Change ${index} ${tokens.join(" ")}`, tags: [tags[index % tags.length]!, `gh:example/project#${index + 1}`] };
  });
  const expected = new Map(createChangelogSummary({ ...options, items: generated }).map(row => [row.id, [row.category, row.title]]));
  for (const [index, [itemRefStyle, includeMetadata]] of (["label", "toon", "github"] as const).flatMap(style => [[style, false], [style, true]] as const).entries()) {
    const version = `2.3.${index + 4}`;
    const draft = { ...options, version, items: generated, itemRefStyle, includeMetadata, itemUrlBase: "https://example.test/items" };
    publish(createChangelog(draft).markdown, version);
    const changed = generated.map(item => ({ ...item, tags: item.tags!.slice(1) }));
    const rows = createChangelogSummary({ ...options, items: changed, version, dependencyUntilRef: `v${version}` });
    assert.equal(rows.length, generated.length);
    assert.deepEqual(new Map(rows.map(row => [row.id, [row.category, row.title]])), expected, itemRefStyle);
    const renamed = changed.map((item, position) => ({ ...item, title: `Renamed ${position}` }));
    const kept = createChangelogSummary({ ...options, items: renamed, version, dependencyUntilRef: `v${version}` });
    assert.deepEqual(new Map(kept.map(row => [row.id, row.category])), new Map([...expected].map(([id, [category]]) => [id, category])), `${itemRefStyle} renamed`);
  }
});
