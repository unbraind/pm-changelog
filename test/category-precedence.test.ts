import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { listAllComplete } from "@unbrained/pm-cli/sdk";
import { buildConsumerUpgrades } from "../src/consumer-upgrades.ts";
import { buildChangelogDocument, createChangelog, createChangelogSummary, lintChangelogEntries, PREVIOUS_RENDERING_VERSION, RENDERING_VERSION, suggestSemver, writeChangelog } from "../src/generator.ts";
import type { PmItem } from "../src/types.ts";

// Exercise the public projections with a single row so duplicate or missing
// entries fail alongside incorrect placement. Include controls for each tier.
const cases: [string, string, Partial<PmItem>][] = [
  ["Security", "Rotate the signing key", { tags: ["security"] }],
  ["Security", "Deprecated client", { type: "Vulnerability" }],
  ["Deprecated", "Security guide", { tags: ["deprecation"] }],
  ["Removed", "Security setting", { tags: ["remove"] }],
  ["Fixed", "Deprecated parser", { tags: ["regression"] }],
  ["Added", "Fix the deprecated security command", { type: "Feature" }],
  ["Changed", "Fix a bug in the old parser", { tags: ["refactor"] }],
  ["Fixed", "Security setting fails", { type: "Issue", resolution: "Fixed the parser" }],
  ["Fixed", "Deprecated API", { type: "Defect", resolution: "Fixed the parser" }],
  ["Other", "Exclude the dependency-security doc from the tarball", { tags: ["release"] }],
  ["Other", "Exclude the repository-specific dependency-security and algorithm-portfolio docs from the npm tarball to restore publication headroom", { tags: ["artifact", "npm", "package-size", "release"] }],
  ["Other", "Read docs/security/DEPRECATED.md", { tags: ["release"] }],
  ["Other", "Exclude the dependency guide from the tarball", { tags: ["release"] }],
  ["Other", "Inspect --security --deprecated --fix", {}],
  ["Closed", "Security regression", { type: "Issue", tags: ["security"] }],
  ["Changed (SDK contract)", "Security setting", { contract_change: { before: "Optional", after: "Required" } }],
  ["Security", "Address CVE-2026-1234", { tags: ["release"] }],
  ["Security", "Harden security-sensitive files against symlink attacks", {}],
  ["Security", "Harden security-sensitive docs", {}],
  ["Security", "Restrict access to security-sensitive files", {}],
  ["Security", 'Review "security-sensitive files: setup.md"', {}],
  ["Security", "Review `security-sensitive files:\tsetup.md`", {}],
  ["Security", "Review security-sensitive files: setup.md", {}],
  ["Security", 'Review "security-sensitive files; setup.md"', {}],
  ["Security", "Review `security-sensitive files;\tsetup.md`", {}],
  ["Other", 'Review "implementation notes; security.md"', {}],
  ["Other", 'Inspect "security guide.md"', {}],
  ["Other", 'Inspect "C:\\docs\\security guide.md"', {}],
  ["Other", 'Inspect "C:/docs/security guide.md"', {}],
  ["Other", 'Inspect "docs/security:guide.md"', {}],
  ["Other", 'Inspect "docs/security;guide.md"', {}],
  ["Deprecated", "Deprecated endpoints", {}],
  ["Fixed", "Fix the parser", {}],
  ["Added", "Add a parser", {}],
  ["Changed", "Update docs/security.md", {}],
  ["Removed", "Remove an endpoint", {}],
];

for (const [category, title, fields] of cases) {
  test(`category precedence: ${category} for ${title}`, () => {
    const options = { items: [{ id: "entry", type: "Task", status: "closed", title, ...fields }] };
    const { markdown } = createChangelog(options);
    assert.deepEqual(markdown.match(/^### .+$/gm), [`### ${category}`]);
    const [{ sections }] = buildChangelogDocument(options).releases;
    assert.deepEqual(sections.map(group => [group.heading, group.items.map(item => item.id)]), [[category, ["entry"]]]);
    assert.deepEqual(createChangelogSummary(options).map(entry => entry.category), [category]);
  });
}

const categoryKeywords = {
  Security: ["security", "cve", "vulnerability"],
  Deprecated: ["deprecated", "deprecation"],
  Fixed: ["fix", "fixed", "bug", "bugfix", "hotfix", "regression"],
  Added: ["feature", "feat", "added", "add", "new"],
  Changed: ["change", "changed", "refactor", "update", "updated", "improve"],
  Removed: ["removed", "remove", "deleted", "delete"],
};

test("document filtering preserves every category keyword in descriptive compounds", () => {
  for (const [category, words] of Object.entries(categoryKeywords)) {
    for (const word of words) {
      for (const compound of [`${word}-sensitive`, `tenant-${word}`]) {
        for (const noun of ["doc", "docs", "file", "files"]) {
          const title = `Restrict access to ${compound} ${noun} described in notes/security.md`;
          const items = [{ id: "entry", type: "Task", status: "closed", title }];
          assert.equal(createChangelogSummary({ items })[0]?.category, category, title);
        }
      }
    }
  }
});

test("document filtering matches complete filenames and a confirmed shorthand", () => {
  for (const [title, category] of [
    ["Inspect docs/tenant-security.MDX.", "Other"],
    ["Inspect docs/tenant-deprecated.rst", "Other"],
    ["Inspect docs/tenant-fix.adoc", "Other"],
    ["Inspect docs/tenant-feature.txt", "Other"],
    ["Inspect docs/tenant-update.md", "Other"],
    ["Inspect docs/tenant-remove.md", "Other"],
    ["Inspect docs/tenant-security-日本語.md", "Other"],
    ["Inspect docs/tenant-セキュリティ.md", "Other"],
    ["Inspect docs/security-café.md", "Other"],
    ["Inspect docs/security-cafe\u0301.md", "Other"],
    ["Inspect docs/security+guide.md", "Other"],
    ["Inspect docs/security@tenant.md", "Other"],
    ["Inspect security-team's-handbook.md", "Other"],
    ["Inspect (docs/security.md)", "Other"],
    ["Inspect [docs/security.md]", "Other"],
    ["Inspect [the guide](docs/security.md#installation)", "Other"],
    ["Inspect [guide](security.md#installation)", "Other"],
    ["Inspect [x](docs/security.md#install \"Title\")", "Other"],
    ["Inspect [x](docs/security.md#install 'Title')", "Other"],
    ["Inspect [x](docs/security.md#install (Title))", "Other"],
    ["Inspect [x](<docs/security.md#install>)", "Other"],
    ["Inspect [x](<docs/security.md#install> \"Title\")", "Other"],
    ["Read [x](docs/setup.md#install) and harden security", "Security"],
    ["Address [CVE-2026-1234](advisory.md)", "Security"],
    ["Address [security-guide](docs/x.md)", "Security"],
    ["Address [CVE-2026-1234](advisory.md#details)", "Security"],
    ["Inspect [docs/security.md](setup.md)", "Other"],
    ["Inspect [the guide]( docs/security.md#installation)", "Other"],
    ["Inspect [guide](\tdocs/security.md#install)", "Other"],
    ["Inspect [guide](<docs/security guide.md>)", "Other"],
    ["Inspect [guide](<docs/security guide.md#install>)", "Other"],
    ["Inspect {docs/security.md}", "Other"],
    ["Inspect docs/security.md!", "Other"],
    ["Inspect security(2).md", "Other"],
    ["Inspect security.md[backup] files", "Security"],
    ["Inspect [the guide](security.md[backup])", "Security"],
    ["Inspect security.md(2) files", "Security"],
    ["Inspect security.md{draft} files", "Security"],
    ["Inspect security.mdx-notes files", "Security"],
    ["Inspect security.md-shaped files", "Security"],
    ["Inspect security.md.backup files", "Security"],
    ["Inspect security.md日本語 files", "Security"],
    ["Inspect security.md\u0301 files", "Security"],
    ["Inspect security.md+draft files", "Security"],
    ["Exclude the tenant-dependency-security doc from the tarball", "Security"],
    ["Exclude the dependency-security, algorithm-portfolio, and lifecycle-reference docs from the tarball", "Other"],
  ]) {
    const items = [{ id: "entry", type: "Task", status: "closed", title }];
    assert.equal(createChangelogSummary({ items })[0]?.category, category, title);
  }
});

test("quoted document paths remove every category keyword from the full filename", () => {
  const delimiters = [["`", "`"], ["``", "``"], ['"', '"'], ["'", "'"], ["“", "”"], ["‘", "’"]];
  const filenameBodies = [
    (word: string, extension: string) => `docs/${word} handbook/maintenance guide.${extension}`,
    (word: string, extension: string) => `docs/${word} handbook/maintenance guide-日本語.${extension}`,
    (word: string, extension: string) => `docs/日本語-${word}/ガイド.${extension}`,
    (word: string, extension: string) => `docs/${word} handbook/café-guide.${extension}`,
    (word: string, extension: string) => `docs/${word} handbook/cafe\u0301-guide.${extension}`,
    (word: string, extension: string) => `docs/${word}+checklist@tenant.${extension}`,
    // A connective glued into a hyphenated compound stays a filename part.
    (word: string, extension: string) => `docs/${word} handbook/how-to guide.${extension}`,
    (word: string, extension: string) => `docs/${word}-of-the-week.${extension}`,
    // Connectives inside path components belong to the filename token.
    (word: string, extension: string) => `docs/${word} handbook/guide.in.${extension}`,
    (word: string, extension: string) => `docs/${word} in progress/guide.${extension}`,
    (word: string, extension: string) => `docs/${word}-handbook/of/guide.${extension}`,
  ];
  for (const words of Object.values(categoryKeywords)) {
    for (const word of words) {
      for (const extension of ["md", "MDX", "rst", "adoc", "txt"]) {
        for (const [open, close] of delimiters) {
          for (const body of filenameBodies) {
            const title = `Inspect ${open}${body(word, extension)}${close}`;
            const items = [{ id: "entry", type: "Task", status: "closed", title }];
            assert.equal(createChangelogSummary({ items })[0]?.category, "Other", title);
          }
        }
      }
    }
  }
});

test("quoted document filtering keeps adjacent prose and incomplete names", () => {
  for (const [title, expected] of [
    ["Inspect `security guide.md`", "Other"],
    ["Inspect \"security guide.md\"", "Other"],
    ["Review \"security guidance in setup.md\"", "Security"],
    ["Inspect docs/security-日本語.md", "Other"],
    ["Inspect `docs/security-日本語.md`", "Other"],
    ['Inspect the example “see `security guide.md` for details”', "Other"],
    ['Inspect "security --option=guide.md"', "Other"],
    ["Inspect \"security team's handbook.md\"", "Other"],
    ["Inspect \"security teams' handbook.md\"", "Other"],
    ["Inspect 'security teams' handbook.md'", "Other"],
    ["Inspect “security teams’ handbook.md”", "Other"],
    ["Inspect “security チーム’ handbook.md”", "Other"],
    ["Inspect \"security-cafe\u0301's guide.md\"", "Other"],
    ["Inspect `docs/security handbook/how-to guide.md`", "Other"],
    ["Inspect `docs/feature handbook/guide.in.md`", "Other"],
    ["Inspect \"docs/security in progress/security.md\"", "Other"],
    ['Inspect "docs\\security in progress\\guide.md"', "Other"],
    ["Inspect \"docs/security-handbook/of/security.md\"", "Other"],
    ["Inspect \"docs/security-of/security.md\"", "Other"],
    ["Inspect \"docs/security-of-the-week.md\"", "Other"],
    ['Run --config="notes guide.md",security check', "Other"],
    ['Inspect "security team/first aid.md" and document the vulnerability', "Security"],
    ['Inspect `security.md-shaped files`', "Security"],
    ['Inspect "security-sensitive files"', "Security"],
    ['Inspect "security guide.md.backup"', "Security"],
    ['Inspect `security guide.md``', "Security"],
    ['Inspect "security guide.md', "Security"],
  ]) {
    const options = { items: [{ id: "entry", type: "Task", status: "closed", title }] };
    assert.deepEqual(createChangelog(options).markdown.match(/^### .+$/gm), [`### ${expected}`], title);
    assert.equal(buildChangelogDocument(options).releases[0]?.sections[0]?.heading, expected, title);
    assert.equal(createChangelogSummary(options)[0]?.category, expected, title);
  }
});

test("quoted prose retains category keywords around nested document references", () => {
  for (const [category, words] of Object.entries(categoryKeywords)) {
    for (const word of words) {
      for (const title of [
        'Review ‘' + word + ' guidance in `setup.md` and README.md’',
        'Review “' + word + ' guidance in "setup guide.md" and README.md”',
        'Review "' + word + ' guidance in setup.md and README.md"',
        'Review `' + word + ' guidance in "setup guide.md" and README.md`',
        'Review "' + word + ' guidance in setup.md"',
        'Review ‘' + word + ' guidance in setup.md’',
        'Review "' + word + ' checklist of the release notes.md"',
      ]) {
        const options = { items: [{ id: "entry", type: "Task", status: "closed", title }] };
        assert.equal(createChangelogSummary(options)[0]?.category, category, title);
      }
    }
  }
});

test("command-flag-only category keywords were already ignored by the previous profile", () => {
  for (const title of [
    ...Object.values(categoryKeywords).flatMap(words => words.map(word => `Run --${word} check`)),
    "Run --url=docs/security.md,deprecated check",
    'Run --config="notes.md",security check',
  ]) {
    const options = { items: [{ id: "entry", type: "Task", status: "closed", title }] };
    const earlier = createChangelog(options, undefined, "2026.11.29").markdown;
    assert.match(earlier, /^### Other$/m, title);
    assert.equal(createChangelog(options).markdown, earlier, title);
  }
});

test("semver and defect-title lint use the same category as the release entry", () => {
  const items = [
    { id: "feature", type: "Feature", status: "closed", title: "Deprecated client" },
    { id: "issue", type: "Issue", status: "closed", title: "Security setting fails", resolution: "Fixed the parser" },
  ];
  assert.deepEqual(suggestSemver({ items }).counts, { breaking: 0, feature: 1, fix: 1, other: 0 });
  assert.match(lintChangelogEntries({ items }).join("\n"), /defect_title: issue:/);
});

test("historical rendering retains the original section and claim category", () => {
  const options = { items: [{ id: "feature", type: "Feature", status: "closed", title: "Deprecated client" }] };
  for (const [version, category] of [[undefined, "Added"], ["2026.11.29", "Deprecated"]] as const) {
    const claims: (string | undefined)[] = [];
    const { markdown } = createChangelog(options, claim => claims.push(claim.category), version);
    assert.deepEqual(markdown.match(/^### .+$/gm), [`### ${category}`]);
    assert.deepEqual(claims, [category]);
  }
});

test("category precedence upgrade action covers document-only changes and existing flag handling", async () => {
  const items = (await listAllComplete({}, { pmRoot: ".agents/pm" })).items;
  const item = items.find(entry => entry.id === "pmc-github-7ddbccc1c082-340");
  assert.ok(item);
  const report = buildConsumerUpgrades({
    items: [{ ...item, status: "closed", close_reason: "Fixed category precedence", release: RENDERING_VERSION }],
    audience: "operator", from: PREVIOUS_RENDERING_VERSION, to: RENDERING_VERSION,
  });
  const step = report.steps.find(action => action.id === "regenerate-category-precedence-340");
  assert.ok(step);
  assert.match(step.body ?? "", /^Regenerate Unreleased/);
  assert.match(step.body ?? "", /type or tags/);
  assert.match(step.body ?? "", /dependency-security\.md/);
  assert.match(step.body ?? "", /quoted filename security guide\.md/);
  assert.match(step.body ?? "", /--security were already ignored/);
});

const categoryUpgrade = {
  groupBy: "release" as const,
  items: [
    { id: "pending", type: "Feature", status: "closed", title: "Parser fix fails on restart" },
    { id: "shipped", type: "Feature", status: "closed", title: "Parser fix fails on restart", release: "2.0.0" },
    { id: "older", type: "Feature", status: "closed", title: "Deprecated client", release: "1.0.0" },
  ],
  suggestSemver: true,
};

test("published categories stay byte-identical across a classifier change in every release", () => {
  const prior = createChangelog(categoryUpgrade, undefined, PREVIOUS_RENDERING_VERSION).markdown;
  const claims: (string | undefined)[] = [];
  const current = createChangelog(categoryUpgrade, claim => claims.push(claim.category)).markdown;
  const firstRelease = "## 2.0.0\n";
  assert.match(prior, /## Unreleased\n\n### Fixed\n/);
  assert.match(current, /## Unreleased\n\n### Added\n/);
  assert.match(current, /## 2\.0\.0\n\n### Fixed\n/);
  assert.match(current, /## 1\.0\.0\n\n### Deprecated\n/);
  assert.equal(current.slice(current.indexOf(firstRelease)), prior.slice(prior.indexOf(firstRelease)));

  const groups = ["Added", "Fixed", "Deprecated"];
  const document = buildChangelogDocument(categoryUpgrade);
  assert.deepEqual(document.releases.flatMap(release => release.sections.map(section => section.heading)), groups);
  assert.deepEqual(createChangelogSummary(categoryUpgrade).map(entry => entry.category), groups);
  assert.deepEqual(claims, groups);
  const counts = { breaking: 0, feature: 1, fix: 1, other: 1 };
  assert.deepEqual(document.suggested_semver?.counts, counts);
  assert.deepEqual(suggestSemver(categoryUpgrade).counts, counts);
  assert.deepEqual(lintChangelogEntries(categoryUpgrade).map(warning => warning.split(": ")[1]), ["shipped"]);

  const feature = { items: [{ id: "feature", status: "closed", type: "Feature", title: "Deprecated client" }] };
  assert.equal(createChangelogSummary(feature)[0]?.category, "Added");
  assert.equal(createChangelogSummary({ ...feature, version: "3.0.0" })[0]?.category, "Deprecated");
});

test("defect-title lint emits one warning for an item shared across release windows", () => {
  const boundary = "2026-11-30T12:00:00Z";
  const item: PmItem = {
    id: "shared",
    type: "Feature",
    status: "closed",
    title: "Parser fix fails on restart",
    completed_at: boundary,
  };
  const options = {
    items: [item],
    releaseWindows: [
      { heading: "Unreleased", since: boundary },
      { heading: "2.0.0", releaseTag: "v2.0.0", since: boundary, until: boundary },
      { heading: "1.0.0", releaseTag: "v1.0.0", until: boundary },
    ],
  };
  const entries = createChangelogSummary(options);
  assert.deepEqual(entries.map(({ heading, category }) => [heading, category]), [
    ["Unreleased", "Added"],
    ["2.0.0", "Fixed"],
    ["1.0.0", "Fixed"],
  ]);

  const warnings = lintChangelogEntries(options);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /^defect_title: shared: closed Fixed entry/);
});

test("released file bytes survive replace and prepend when Unreleased is regrouped", t => {
  const dir = mkdtempSync(join(tmpdir(), "category-release-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const output = join(dir, "CHANGELOG.md");
  const prior = createChangelog(categoryUpgrade, undefined, PREVIOUS_RENDERING_VERSION).markdown;
  const start = prior.indexOf("## 2.0.0\n");
  assert.ok(start > 0);
  const oldest = prior.indexOf("## 1.0.0\n", start);
  assert.ok(oldest > start);
  const newestRelease = prior.slice(start, oldest);
  const oldestRelease = prior.slice(oldest);
  // One whole release uses CRLF and its neighbor uses LF.
  const mixed = newestRelease.replaceAll("\n", "\r\n") + oldestRelease;
  assert.equal(mixed.split("\r\n").length, newestRelease.split("\n").length);
  assert.ok(mixed.endsWith(oldestRelease));
  for (const mode of ["replace", "prepend"] as const) {
    const options = { ...categoryUpgrade, output, mode };
    const checkout = createChangelog(categoryUpgrade).markdown.replaceAll("\n", "\r\n");
    writeFileSync(output, checkout);
    const unchanged = writeChangelog(options);
    assert.equal(unchanged.changed, false);
    assert.equal(unchanged.markdown, checkout);
    assert.deepEqual(readFileSync(output), Buffer.from(checkout));

    const pending = prior.slice(0, start).replace("# Changelog\n\n", "# Changelog\r\n\r\n");
    for (const shipped of [mixed, prior.slice(start).trimEnd(), prior.slice(start) + "\n\n"]) {
      writeFileSync(output, pending + shipped);
      assert.equal(writeChangelog({ ...options, check: true }).classification, "pending_only");
      const result = writeChangelog(options);
      assert.match(result.markdown, /^# Changelog\r\n\r\n## Unreleased\n\n### Added\n/);
      const bytes = readFileSync(output);
      assert.deepEqual(bytes.subarray(bytes.indexOf("## 2.0.0")), Buffer.from(shipped));
      assert.deepEqual(Buffer.from(result.markdown), bytes);
      assert.equal(writeChangelog({ ...options, checkPending: true }).changed, false);
      writeFileSync(output, result.markdown.replace("Deprecated client", "Stale release entry"));
      assert.equal(writeChangelog({ ...options, check: true }).changed, true);
    }
  }
  writeFileSync(output, "# Project\r\n");
  assert.equal(writeChangelog({ output, items: [] }).markdown.includes("\r"), false);
});

test("replace mode keeps a published hard break on the last bullet when Unreleased is regrouped", t => {
  const dir = mkdtempSync(join(tmpdir(), "category-hard-break-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const output = join(dir, "CHANGELOG.md");
  const prior = createChangelog(categoryUpgrade, undefined, PREVIOUS_RENDERING_VERSION).markdown;
  // The published file keeps the prior profile's Fixed grouping for the pending
  // entry and ends the final release with a Markdown hard break: two spaces on
  // the last content line. Replace mode's drift check ignores those spaces, so
  // regrouping the Unreleased entry must not strip them from the released bytes.
  const published = prior.replace(/\(older\)\n$/, "(older)  \n");
  assert.ok(published.endsWith("  \n"));
  writeFileSync(output, published);
  const result = writeChangelog({ ...categoryUpgrade, output, mode: "replace" });
  assert.equal(result.changed, true, "the regrouped Unreleased entry is real drift");
  assert.match(result.markdown, /^# Changelog\n\n## Unreleased\n\n### Added\n/);
  assert.ok(result.markdown.endsWith("(older)  \n"), "the published hard break stays byte-identical");
  const bytes = readFileSync(output);
  assert.deepEqual(bytes.subarray(bytes.indexOf("## 1.0.0\n")), Buffer.from(published.slice(published.indexOf("## 1.0.0\n"))));

  // A changed bullet text still rewrites the final section, hard break or not.
  writeFileSync(output, published.replace("Deprecated client", "Stale release entry"));
  const rewritten = writeChangelog({ ...categoryUpgrade, output, mode: "replace" });
  assert.equal(rewritten.markdown.includes("Stale release entry"), false);
  assert.ok(rewritten.markdown.endsWith("(older)\n"), "a changed bullet rewrites the section");

  // Prepend mode compares hard-break spaces as content, so its writer rewrites.
  writeFileSync(output, published);
  const prepended = writeChangelog({ ...categoryUpgrade, output, mode: "prepend" });
  assert.ok(prepended.markdown.endsWith("(older)\n"), "prepend mode rewrites hard breaks as content");
});

test("backfilling an older release keeps the published bytes and adds only the boundary line", t => {
  const dir = mkdtempSync(join(tmpdir(), "category-backfill-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const output = join(dir, "CHANGELOG.md");
  const items = [
    { id: "pending", type: "Feature", status: "closed", title: "Pending work" },
    { id: "shipped", type: "Feature", status: "closed", title: "Ship it", release: "2.0.0" },
    { id: "older", type: "Feature", status: "closed", title: "Old delivery", release: "1.0.0" },
  ];
  // The published checkout is CRLF throughout and ends with the 2.0.0
  // release. Backfilling 1.0.0 below it makes 2.0.0 nonfinal, so the writer
  // must keep its committed bytes and add only the blank line the new
  // boundary needs, in the section's own line-ending style.
  const existing = createChangelog({ groupBy: "release", items: items.slice(0, 2) }).markdown.replaceAll("\n", "\r\n");
  const published = existing.slice(existing.indexOf("## 2.0.0"));
  assert.ok(published.endsWith("- Ship it (shipped)\r\n"));
  for (const mode of ["replace", "prepend"] as const) {
    const options = { groupBy: "release" as const, items: items.slice(0, 2), output, mode };
    writeFileSync(output, existing);
    const backfilled = writeChangelog({ ...options, items });
    assert.equal(backfilled.changed, true);
    const bytes = readFileSync(output);
    assert.deepEqual(bytes.subarray(bytes.indexOf("## 2.0.0"), bytes.indexOf("## 1.0.0")), Buffer.from(published + "\r\n"), `${mode} keeps the published bytes`);
    assert.deepEqual(Buffer.from(backfilled.markdown), bytes);
    // The retained boundary is stable: a second regeneration reports no drift.
    assert.equal(writeChangelog({ ...options, items, check: true, checkPending: true }).changed, false);
  }
  // A changed bullet in the published release still rewrites the section.
  const options = { groupBy: "release" as const, items: items.slice(0, 2), output, mode: "replace" as const };
  writeFileSync(output, existing.replace("Ship it (shipped)", "Ship it now (shipped)"));
  const rewritten = writeChangelog({ ...options, items });
  const slice = rewritten.markdown.slice(rewritten.markdown.indexOf("## 2.0.0"), rewritten.markdown.indexOf("## 1.0.0"));
  assert.equal(slice, "## 2.0.0\n\n### Added\n\n- Ship it (shipped)\n\n");
  // A hard break on the last bullet of a nonfinal published section is real
  // drift the writer reports mid-file, so the backfill rewrites the section
  // wholesale instead of half-retaining bytes around the boundary.
  writeFileSync(output, existing.replace("Ship it (shipped)\r\n", "Ship it (shipped)  \r\n"));
  const hardBroken = writeChangelog({ ...options, items });
  const brokenSlice = hardBroken.markdown.slice(hardBroken.markdown.indexOf("## 2.0.0"), hardBroken.markdown.indexOf("## 1.0.0"));
  assert.equal(brokenSlice, "## 2.0.0\n\n### Added\n\n- Ship it (shipped)\n\n");
});

test("bug-like repairs default to Fixed before a CVE or deprecation in title prose", () => {
  for (const title of ["CVE-2026-1234: patch prototype pollution", "Deprecated parser"]) {
    const row = { id: "entry", status: "closed", resolution: "Fixed parser", title };
    for (const type of ["Issue", "Bug", "Bugfix", "Defect"]) {
      assert.equal(createChangelogSummary({ items: [{ ...row, type }] })[0]?.category, "Fixed", type);
    }
    assert.equal(createChangelogSummary({ items: [{ ...row, type: "Issue", tags: ["security"] }] })[0]?.category, "Security");
    assert.equal(createChangelogSummary({ items: [{ ...row, type: "Task" }] })[0]?.category, title.startsWith("CVE") ? "Security" : "Deprecated");
  }
});

test("category guidance lists all repaired types and scopes regeneration to Unreleased", () => {
  const readme = readFileSync("README.md", "utf8");
  assert.match(readme, /Issue, Bug, Bugfix or Defect defaults to Fixed/);
  const guide = readFileSync("docs/consumer-upgrades.md", "utf8");
  assert.match(guide, /2026\.11\.29-1`.*, regenerate Unreleased/);
});

test("README filename exclusions match the supported extensions in Unreleased", () => {
  const readme = readFileSync("README.md", "utf8").replace(/\s+/g, " ");
  assert.match(readme, /Title matching skips filenames ending in `\.md`, `\.mdx`, `\.rst`, `\.adoc` or `\.txt`, including quoted paths with spaces\./);
  assert.match(readme, /a Task titled `Inspect security\.pdf` falls under Security\./);

  for (const [extension, category] of [
    ["md", "Other"], ["mdx", "Other"], ["rst", "Other"], ["adoc", "Other"],
    ["txt", "Other"], ["pdf", "Security"],
  ]) {
    for (const filename of [`security.${extension}`, `"security guide.${extension}"`]) {
      const items = [{ id: "entry", type: "Task", status: "closed", title: `Inspect ${filename}` }];
      assert.equal(createChangelogSummary({ items })[0]?.category, category, filename);
    }
  }
});

test("structured issue receipts identify the release contract and its evidence", async () => {
  const items = (await listAllComplete({}, { pmRoot: ".agents/pm" })).items;
  const issue = items.find(row => row.id === "pmc-github-7ddbccc1c082-340");
  assert.ok(issue);
  assert.match(String(issue.expected_result), /every released section byte for byte/i);
  assert.match(String(issue.actual_result), /2026\.10\.23/);
  assert.match(String(issue.acceptance_criteria), /Unreleased/);
  assert.ok(issue.files?.some(file => file.path === "CHANGELOG.md"));
  assert.ok(issue.docs?.some(doc => doc.path === "docs/consumer-upgrades.md"));
  assert.ok(issue.tests?.some(testRef => testRef.command?.includes("published categories")));
});
