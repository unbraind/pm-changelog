import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { childEnvironment } from "./support/child-environment.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { decode } from "@toon-format/toon";
import { runCreate, runInit, runUpdate, schemaAddField } from "@unbrained/pm-cli/sdk";
import { activateExtensionForTest, runRegisteredCommandForTest } from "@unbrained/pm-cli/sdk/testing";
import { fixtureEnvironment, initGitFixture } from "./git-fixture.ts";
import extension from "../src/extension.ts";
import { auditChangelogClaims, buildAudienceContracts, buildChangelogDocument, createChangelog, createChangelogSummary,
  createReleaseMilestone, DirectoryReleaseMilestoneStore, explainChangelogSelection, formatClaimAudit, formatSummaryLine,
  readTrackerReleaseSnapshot, resolveGitReleaseMembership, resolveTrackerReleaseHistory, suggestSemver } from "../src/index.ts";
import type { GenerateChangelogOptions, PmItem } from "../src/types.ts";

const url = "https://github.com/example/project/issues/42";
const delivery: PmItem = { id: "demo-delivery", type: "Feature", title: "Curated delivery", close_reason: "Shipped the change",
  tags: ["GH:Example/Project#42"], release: "1.0.0", status: "closed" };
const edge = { kind: "related", id: delivery.id! };
const mirror: PmItem = { id: "demo-mirror", type: "Issue", title: "Original issue", author: "pm-github", github_url: url,
  github_number: 42, github_link_only: false, tags: ["gh:example/project#42"], dependencies: [edge], release: "1.0.0", status: "closed" };
const linked = { mirror_id: mirror.id };
const publicLinked = { ...linked, url };
const publicLinks = { includeLinks: true, publicGithubRepositories: new Set(["example/project"]) };

/** Require the ordinary text, structured release and compact summary to agree on each release's entries. */
function identities(items: PmItem[], settings: Partial<GenerateChangelogOptions> = {}) {
  const options = { items, groupBy: "release" as const, ...settings };
  const generated = createChangelog(options);
  const document = buildChangelogDocument(options);
  const summary = createChangelogSummary(options);
  assert.equal(generated.itemCount, document.item_count);
  assert.equal(generated.itemCount, generated.markdown.split("\n").filter(line => line.startsWith("- ")).length);
  assert.equal(summary.length, document.item_count);
  const rows = document.releases.flatMap(release => release.sections.flatMap(section =>
    section.items.map(item => [release.heading, item.id, item.linked_issue])));
  assert.deepEqual(summary.map(entry => [entry.heading, entry.id, entry.linked_issue]), rows);
  return rows;
}

test("same-release native citation uses the delivery and retains mirror, tracker and public issue references", () => {
  for (const items of [[mirror, delivery], [delivery, mirror], [
    { ...mirror, author: undefined, github_import: true, github_number: undefined, dependencies: [], github_url: url + "?view=compact" },
    { ...delivery, tags: undefined, github_url: url.toUpperCase() + "/", dependencies: [{ id: mirror.id, kind: "related_to", source_kind: "local" }] },
  ]]) {
    const before = structuredClone(items);
    assert.deepEqual(identities(items, publicLinks), [["1.0.0", delivery.id, publicLinked]]);
    const options = { ...publicLinks, items, entryFrom: "close_reason" as const, groupBy: "release" as const };
    const generated = createChangelog(options);
    assert.deepEqual(JSON.parse(JSON.stringify(generated.sections))[0].items[0].linked_issue, publicLinked);
    const text = generated.markdown;
    assert.deepEqual(text.trimEnd().split("\n"), ["# Changelog", "", "## 1.0.0", "", "### Added", "",
      `- Shipped the change (demo-delivery) (demo-mirror) ([#42](${url}))`]);
    assert.equal(formatSummaryLine(createChangelogSummary(options)[0]!), `[1.0.0] Added: Shipped the change (demo-delivery) (demo-mirror) ${url}`);
    assert.equal(explainChangelogSelection(options).stage_counts.visible_items, 1);
    assert.deepEqual(suggestSemver(options).counts, { breaking: 0, feature: 1, fix: 0, other: 0 });
    for (const itemRefStyle of ["auto", "label", "toon", "github"] as const) {
      const line = createChangelog({ ...options, itemRefStyle, itemUrlBase: "https://example.org/tracker" }).markdown;
      assert.equal(line.split(url).length, itemRefStyle === "label" ? 1 : 2);
      if (itemRefStyle === "auto" || itemRefStyle === "toon") {
        assert.ok(line.includes("/tracker/issues/demo-mirror.toon")); assert.ok(line.includes("/tracker/features/demo-delivery.toon"));
      } else {
        assert.ok(line.includes("(demo-delivery) (demo-mirror)")); assert.ok(!line.includes(".toon"));
      }
    }
    const audit = auditChangelogClaims(options);
    assert.equal(audit.claim_count, 1);
    assert.deepEqual(audit.claims[0]!.items, [delivery.id, mirror.id]);
    const toon = decode(formatClaimAudit(audit, "toon")) as { claims: { items: string; claim: string }[] };
    const json = JSON.parse(formatClaimAudit(audit, "json"));
    assert.equal(toon.claims.length, json.claim_count);
    assert.equal(toon.claims[0].claim, json.claims[0].claim);
    assert.deepEqual(JSON.parse(toon.claims[0].items), json.claims[0].items);
    assert.deepEqual(items, before);
    assert.equal(createChangelog(options, undefined, "2026.11.12").itemCount, 2);
    assert.deepEqual(buildAudienceContracts({ items }).ledger.map(row => row.item).sort(), [delivery.id, mirror.id]);
  }
});

test("a pair preserves unrelated rows rendered in the same release", () => {
  const unrelated = { ...delivery, id: "demo-unrelated", title: "Keep the status badge", tags: ["ui"] };
  const reference = { ...publicLinks, items: [unrelated], groupBy: "release" as const };
  const before = createChangelog(reference).markdown.split("\n").filter(line => line.startsWith("- "));
  for (const items of [[mirror, delivery, unrelated], [unrelated, delivery, mirror]]) {
    const options = { ...reference, items };
    const after = createChangelog(options);
    assert.equal(after.itemCount, 2);
    assert.equal(after.markdown.split("\n").filter(line => line === before[0]).length, 1);
    assert.deepEqual(buildChangelogDocument(options).releases.flatMap(release => release.sections.flatMap(section => section.items))
      .find(row => row.id === unrelated.id), buildChangelogDocument(reference).releases[0].sections[0].items[0]);
    assert.equal(createChangelogSummary(options).find(row => row.id === unrelated.id)?.linked_issue, undefined);
  }
});

test("label grouping and breaking highlights emit the paired delivery once per release in every format", () => {
  const feature = { ...delivery, tags: ["api", ...delivery.tags!, "other"] };
  assert.deepEqual(identities([mirror, feature], { sectionBy: "label" }), [["1.0.0", delivery.id, linked]]);
  assert.equal(createChangelogSummary({ items: [mirror, feature], sectionBy: "label" })[0].category, "api");
  for (const sectionBy of ["category", "type", "status", "label"] as const) {
    const options = { items: [mirror, { ...feature, breaking: true }], sectionBy, breakingChanges: true };
    const markdown = createChangelog(options).markdown;
    assert.equal(markdown.split("Curated delivery").length, 2);
    assert.match(markdown, /### Breaking Changes\n\n- Curated delivery/);
    const release = buildChangelogDocument(options).releases[0];
    assert.deepEqual(release.sections, []);
    assert.deepEqual(release.breaking_changes?.map(row => [row.id, row.linked_issue]), [[delivery.id, linked]]);
    assert.deepEqual(createChangelogSummary(options).map(row => [row.category, row.id, row.linked_issue]), [["Breaking Changes", delivery.id, linked]]);
    assert.equal(suggestSemver(options).bump, "major");
    assert.equal(auditChangelogClaims(options).claim_count, 1);
  }
});

test("pairing preserves the eligible breaking classification of either source in every projection", () => {
  const cases: { name: string; fields: Partial<PmItem>; breaking: boolean }[] = [
    { name: "flag", fields: { breaking: true }, breaking: true },
    { name: "legacy flag", fields: { breaking: " YES " }, breaking: true },
    { name: "metadata", fields: { metadata: { breaking: 1 } }, breaking: true },
    { name: "tag", fields: { tags: [" BREAKING_CHANGE "] }, breaking: true },
    { name: "title", fields: { title: "Breaking input changes" }, breaking: true },
    { name: "type", fields: { type: "Breaking migration" }, breaking: true },
    { name: "negation", fields: { title: "This is not a breaking change" }, breaking: false },
    { name: "neutral issue", fields: { type: "Issue", close_reason: "Investigation complete", breaking: true }, breaking: false },
    { name: "false flag", fields: { breaking: "false", metadata: { breaking: 0 } }, breaking: false },
  ];
  const repairedMirror = { ...mirror, close_reason: "Fixed input handling" };
  const repairDelivery = { ...delivery, close_reason: "Fixed delivery" };
  for (const [index, source] of [repairedMirror, repairDelivery].entries()) {
    for (const { name, fields, breaking } of cases) {
      const changed = { ...source, ...fields, tags: [...source.tags!, ...(fields.tags ?? [])] };
      const items = index === 0 ? [changed, delivery] : [mirror, changed];
      const context = `${index === 0 ? "mirror" : "delivery"}: ${name}`;
      assert.equal(suggestSemver({ items: [changed] }).counts.breaking, Number(breaking), context);
      for (const records of [items, [...items].reverse()]) {
        const options = { items: records, entryFrom: "close_reason" as const, breakingChanges: true, suggestSemver: true };
        const { markdown, itemCount } = createChangelog(options);
        const document = buildChangelogDocument(options);
        const [summary] = createChangelogSummary(options);
        const audit = auditChangelogClaims(options);
        assert.equal(itemCount, 1, context);
        assert.equal(markdown.includes("### Breaking Changes\n"), breaking, context);
        assert.equal(markdown.split("\n").filter(line => line.startsWith("- ")).length, 1, context);
        assert.equal(markdown.includes("- Fixed input handling"), false, context);
        assert.equal(document.item_count, 1, context);
        assert.deepEqual(document.releases[0].breaking_changes?.map(row => [row.id, row.linked_issue]),
          breaking ? [[delivery.id, linked]] : [], context);
        assert.equal(document.suggested_semver?.counts.breaking, Number(breaking), context);
        assert.deepEqual(document.suggested_semver, suggestSemver(options), context);
        assert.equal(document.suggested_semver?.bump === "major", breaking, context);
        assert.equal(summary.category === "Breaking Changes", breaking, context);
        assert.equal(summary.id, delivery.id, context);
        assert.deepEqual(summary.linked_issue, linked, context);
        assert.equal(audit.claim_count, 1, context);
        assert.equal(audit.claims[0].section === "Breaking Changes", breaking, context);
        assert.deepEqual(audit.claims[0].items, [delivery.id, mirror.id], context);
      }
    }
  }

  const breakingMirror = { ...repairedMirror, breaking: true };
  const neutralDelivery = { ...delivery, type: "Issue", close_reason: "Investigation complete" };
  assert.equal(suggestSemver({ items: [breakingMirror, neutralDelivery] }).bump, "major");
  assert.equal(suggestSemver({ items: [breakingMirror, { ...repairDelivery, breaking: true }] }).counts.breaking, 1);
  assert.equal(suggestSemver({ items: [{ ...breakingMirror, close_reason: "Not planned" }, delivery] }).bump, "minor");
  const split = {
    items: [breakingMirror, { ...delivery, release: "2.0.0" }],
    releaseWindows: [{ heading: "2.0.0", releaseTag: "v2.0.0" }, { heading: "1.0.0", releaseTag: "v1.0.0" }],
  };
  assert.equal(suggestSemver(split).bump, "major");
  assert.equal(suggestSemver({ ...split, limit: 1 }).bump, "minor");

  const declared = { ...delivery, contract_change: { before: "Allowed", after: "Refused", migrate: "Handle the refusal" } };
  const contract = buildChangelogDocument({ items: [breakingMirror, declared], breakingChanges: true, suggestSemver: true });
  assert.deepEqual(contract.releases[0].breaking_changes, []);
  assert.equal(contract.releases[0].sections[0].heading, "Changed (SDK contract)");
  assert.equal(contract.suggested_semver?.bump, "major");
});

test("a paired entry publishes and audits one declaration with delivery-first precedence", () => {
  const upstream = { api: " upstream ", before: "Old mirror shape", after: "New mirror shape", migrate: "Switch the upstream input" };
  const curated = { api: "curated", before: "Old delivery shape", after: "New delivery shape", migrate: "Switch the delivery input" };
  const empty = { before: "", after: "", migrate: "" };
  const baseDelivery = { ...delivery, close_reason: "Delivered PR #7", tests: [{ command: "check-delivery" }] };
  const baseMirror = { ...mirror, close_reason: "Delivered PR #8", tests: [{ command: "check-mirror" }] };
  const receipts = [
    { item: delivery.id!, command: "check-delivery", outcome: "passed" as const, reference: "delivery-run" },
    { item: mirror.id!, command: "check-mirror", outcome: "passed" as const, reference: "mirror-run" },
  ];
  const cases: { local: Partial<PmItem>; upstream: Partial<PmItem>; selected: typeof empty & { api?: string }; gaps: string[] }[] = [
    { local: {}, upstream: { contract_change: upstream }, selected: { ...upstream, api: "upstream" }, gaps: [] },
    { local: {}, upstream: { contract_change: null, metadata: { contract_change: upstream } }, selected: { ...upstream, api: "upstream" }, gaps: [] },
    { local: { contract_change: curated }, upstream: { contract_change: {} }, selected: curated, gaps: [] },
    { local: { metadata: { contract_change: curated } }, upstream: { metadata: { contract_change: {} } }, selected: curated, gaps: [] },
    { local: { contract_change: curated }, upstream: { contract_change: upstream }, selected: curated, gaps: [] },
    { local: { contract_change: {} }, upstream: { contract_change: upstream }, selected: empty, gaps: ["contract_change", "migration"] },
    { local: { contract_change: null }, upstream: { contract_change: upstream }, selected: empty, gaps: ["contract_change", "migration"] },
    { local: {}, upstream: { metadata: { contract_change: { before: upstream.before } } }, selected: { ...empty, before: upstream.before }, gaps: ["contract_change", "migration"] },
  ];
  for (const { local, upstream: report, selected, gaps } of cases) {
    const rows = [{ ...baseDelivery, ...local }, { ...baseMirror, ...report }];
    const original = structuredClone(rows);
    for (const items of [rows, [...rows].reverse()]) {
      for (const sectionBy of ["category", "type", "status", "label"] as const) {
        const options = { items, sectionBy, entryFrom: "close_reason" as const, breakingChanges: true };
        const generated = createChangelog(options);
        assert.equal(generated.itemCount, 1);
        assert.deepEqual(generated.markdown.split("\n").filter(line => line.startsWith("- ")), [
          `- Curated delivery: ${selected.before || String.raw`\[missing before\]`} → ${selected.after || String.raw`\[missing after\]`}. Migrate: ${selected.migrate || String.raw`\[missing migration\]`} (demo-delivery) (demo-mirror)`,
        ]);
        const [release] = buildChangelogDocument(options).releases;
        assert.deepEqual(release.breaking_changes, []);
        const [section] = release.sections;
        assert.equal(section.heading, "Changed (SDK contract)");
        assert.equal(section.items[0].id, delivery.id);
        assert.deepEqual(section.items[0].contract_change, selected);
        const [summary] = createChangelogSummary(options);
        assert.deepEqual([summary.title, summary.category], [delivery.title, section.heading]);
        const audit = auditChangelogClaims(options, receipts);
        assert.equal(audit.unsupported_count, gaps.length ? 1 : 0);
        assert.deepEqual(audit.claims.map(claim => [claim.items, claim.gaps]), [[[delivery.id, mirror.id], gaps]]);
        assert.deepEqual(audit.evidence.map(row => row.tests), [["check-delivery"], ["check-mirror"]]);
        const toon = decode(formatClaimAudit(audit, "toon")) as { claims: { gaps: string }[] };
        assert.deepEqual(JSON.parse(toon.claims[0].gaps), gaps);
      }
    }
    assert.deepEqual(rows, original);
  }

  const split = auditChangelogClaims({ groupBy: "release", items: [
    { ...baseDelivery, release: "2.0.0", contract_change: curated },
    { ...baseMirror, contract_change: {} },
  ] }, receipts);
  assert.deepEqual(split.claims.map(claim => [claim.items, claim.gaps]),
    [[[delivery.id], []], [[mirror.id], ["contract_change", "migration"]]]);
});

test("split releases and filtered, non-change or active records retain their original attribution", () => {
  const rows = identities([mirror, { ...delivery, release: "2.0.0" }]);
  assert.deepEqual(rows, [["2.0.0", delivery.id, undefined], ["1.0.0", mirror.id, undefined]]);
  const items = [mirror, delivery].map(item => ({ ...item, release: undefined }));
  const releaseWindows = [{ heading: "Unreleased" }, { heading: "1.0.0", releaseTag: "v1.0.0" }];
  assert.deepEqual(identities(items, { releaseWindows, releaseMembership: new Map([[mirror.id!, "1.0.0"], [delivery.id!, "Unreleased"]]) }),
    [["Unreleased", delivery.id, undefined], ["1.0.0", mirror.id, undefined]]);
  assert.deepEqual(identities([{ ...mirror, status: "open" }, delivery]), [["1.0.0", delivery.id, undefined]]);
  assert.deepEqual(identities([{ ...mirror, close_reason: "Not planned" }, delivery]), [["1.0.0", delivery.id, undefined]]);
  for (const active of [mirror, delivery]) assert.equal(identities([mirror, delivery].map(item => item === active ? { ...item, status: "open" } : item),
    { includeStatuses: ["open", "closed"] }).length, 2);
});

test("shared tags, unrelated edges and unproven mirrors preserve the original release bytes", () => {
  const cases: PmItem[][] = [
    [{ ...mirror, dependencies: [] }, delivery], [mirror, { ...delivery, tags: ["gh:example/another#42"] }],
    [{ ...mirror, dependencies: [{ ...edge, kind: "blocks" }] }, delivery],
    [{ ...mirror, dependencies: [null, {}, { ...edge, id: "" }, { ...edge, id: mirror.id }, { ...edge, source_kind: "global" }, { ...edge, source_kind: 1 }] }, delivery],
    [mirror, { ...delivery, author: "pm-github", github_url: url.replace("42", "43") }],
    [{ ...mirror, author: "editor" }, delivery], [{ ...mirror, github_link_only: true }, delivery], [{ ...mirror, github_link_only: "true" }, delivery],
    [{ ...mirror, github_number: 7 }, delivery], [{ ...mirror, github_url: undefined }, delivery],
    ...["https://github.com/../project/issues/42", "https://github.com/example/./issues/42", url + "999999999999999999", url + "/files"].map(github_url => [{ ...mirror, github_url }, delivery]),
    [mirror, { ...delivery, tags: [""], github_url: "https://example.org/example/project/issues/42" }],
    [mirror, { ...delivery, id: undefined }],
  ];
  for (const items of cases) {
    assert.equal(createChangelog({ items }).markdown, createChangelog({ items }, undefined, "2026.11.12").markdown);
    assert.equal(identities(items).length, 2);
  }
});

test("ambiguous one-to-many and many-to-one groups retain every eligible item in either order", () => {
  const second = { ...delivery, id: "demo-second" };
  const many = [{ ...mirror, dependencies: [edge, { ...edge, id: second.id }] }, delivery, second];
  const shared = [mirror, { ...mirror, id: "demo-another-mirror", github_url: url.replace("42", "43"), github_number: 43 },
    { ...delivery, tags: [...delivery.tags!, "gh:example/project#43"] }];
  for (const items of [many, [...many].reverse(), shared, [...shared].reverse(), [mirror, delivery, { ...delivery }], [mirror, { ...mirror }, delivery]]) {
    assert.equal(identities(items).length, 3);
    assert.ok(identities(items).every(row => row[2] === undefined));
  }
  assert.equal(identities([many[0], delivery, { ...second, status: "open" }]).length, 2);
});

test("historical source occurrences cannot borrow a later citation or related edge", () => {
  const oldMirror = { ...mirror, dependencies: [], release: "0.9.0" };
  const oldDelivery = { ...delivery, release: "0.9.0" };
  for (const historic of [[oldMirror, oldDelivery], [{ ...oldMirror, dependencies: [edge] }, { ...oldDelivery, tags: [] }], [oldMirror, { ...oldDelivery, author: "pm-github" }]]) {
    const rows = identities([...historic, mirror, delivery]);
    assert.deepEqual(rows[0], ["1.0.0", delivery.id, linked]);
    assert.equal(rows.length, 3);
    assert.ok(rows.slice(1).every(row => row[0] === "0.9.0" && row[2] === undefined));
  }
});

test("frozen milestones retain captured uniqueness and ambiguity despite changes to live rows", async t => {
  const root = mkdtempSync(join(tmpdir(), "changelog-pair-history-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = new DirectoryReleaseMilestoneStore(root);
  const competitor = { ...delivery, id: "demo-competitor", status: "open", dependencies: [{ kind: "related", id: mirror.id }] };
  const unique = await createReleaseMilestone(store, "1.0.0", { capturedAt: "2026-11-28T00:00:00Z", items: [mirror, delivery] });
  const ambiguous = await createReleaseMilestone(store, "2.0.0", {
    capturedAt: "2026-11-29T00:00:00Z", items: [mirror, delivery, competitor],
  });
  for (const [capture, count] of [[unique, 1], [ambiguous, 2]] as const) {
    const baseline = buildChangelogDocument(resolveTrackerReleaseHistory([capture], [])).releases[0];
    assert.equal(baseline.item_count, count);
    for (const current of [[], [competitor], [{ ...competitor, status: "closed" }], [{ ...competitor, tags: [] }],
      [{ ...mirror, dependencies: [] }, { ...delivery, title: "Later edit" }, competitor]]) {
      const history = resolveTrackerReleaseHistory([capture], current);
      const document = buildChangelogDocument(history);
      assert.deepEqual(document.releases.find(release => release.version === capture.name), baseline);
      assert.equal(createChangelogSummary(history).filter(entry => entry.version === capture.name).length, count);
      assert.equal(explainChangelogSelection(history).stage_counts.visible_items, document.item_count);
    }
  }
  const splitCapture = await createReleaseMilestone(store, "3.0.0", {
    capturedAt: "2026-11-30T00:00:00Z", items: [mirror, { ...delivery, status: "open" }],
  });
  const closedDelivery = await createReleaseMilestone(store, "4.0.0", {
    capturedAt: "2026-12-01T00:00:00Z", items: [mirror, delivery],
  });
  const history = resolveTrackerReleaseHistory([splitCapture, closedDelivery], []);
  assert.equal(createChangelog({ ...history, releaseWindows: undefined }).itemCount, 2);
});

test("a paired reference redacts unknown GitHub scope across styles and projections", () => {
  const secret = "example/nonpublic-fixture";
  const location = `https://github.com/${secret}/issues/42`;
  const report = { ...mirror, github_url: location, tags: [`gh:${secret}#42`] };
  const local = { ...delivery, github_url: location, url: location + "?view=detail", tags: [`gh:${secret}#42`, "public-label"] };
  for (const itemRefStyle of ["auto", "label", "toon", "github"] as const) {
    for (const includeLinks of [false, true]) {
      const options = { items: [report, local], itemRefStyle, includeLinks, sectionBy: "label" as const,
        publicGithubRepositories: new Set(["example/project", secret + "-public"]) };
      const markdown = createChangelog(options);
      const document = buildChangelogDocument(options);
      const summary = createChangelogSummary(options);
      const audit = auditChangelogClaims(options);
      for (const output of [JSON.stringify(markdown), JSON.stringify(document), JSON.stringify(summary),
        formatSummaryLine(summary[0]), formatClaimAudit(audit, "json"), formatClaimAudit(audit, "toon")]) {
        assert.equal(output.includes(secret), false);
        assert.equal(output.includes("demo-mirror"), true);
      }
      assert.deepEqual(document.releases[0].sections.map(section => [section.heading, section.items[0].tags]), [["public-label", ["public-label"]]]);
      assert.deepEqual(document.releases[0].sections[0].items[0].linked_issue, linked);
    }
  }
  for (const authoredUrl of [location + "/comments", `https://api.github.com/repos/${secret}/issues/42`, `https://github.com./${secret}`]) {
    const options = { items: [report, { ...local, url: authoredUrl }], includeLinks: true };
    assert.equal(buildChangelogDocument(options).releases[0].sections[0].items[0].url, undefined);
    assert.equal(createChangelog(options).markdown.includes(secret), false);
  }
  assert.deepEqual(createChangelogSummary({ items: [mirror, delivery], includeLinks: true })[0].linked_issue, linked);
  const options = { ...publicLinks, items: [mirror, delivery] };
  assert.deepEqual(createChangelogSummary(options)[0].linked_issue, publicLinked);
  for (const flags of [{ includeLinks: false }, { itemRefStyle: "label" as const }]) {
    assert.deepEqual(createChangelogSummary({ ...options, ...flags })[0].linked_issue, linked);
  }
  for (const ordinary of ["https://example.org/release", "legacy note"]) {
    assert.equal(buildChangelogDocument({ items: [mirror, { ...delivery, url: ordinary }] }).releases[0].sections[0].items[0].url, ordinary);
  }
});

test("one paired entry retains the strongest eligible non-breaking semver contribution", () => {
  const classes = [
    { type: "Issue", close_reason: "Investigation complete", bump: "none" },
    { type: "Task", close_reason: "Completed the task", bump: "patch" },
    { type: "Issue", close_reason: "Fixed the input", bump: "patch" },
    { type: "Feature", close_reason: "Delivered PR #7", bump: "minor" },
  ] as const;
  for (const [left, fromMirror] of classes.entries()) {
    for (const [right, fromDelivery] of classes.entries()) {
      const options = { items: [{ ...mirror, ...fromMirror }, { ...delivery, ...fromDelivery }], suggestSemver: true };
      const document = buildChangelogDocument(options);
      const expected = Math.max(left, right);
      assert.equal(document.item_count, 1);
      assert.deepEqual(document.suggested_semver, suggestSemver(options));
      assert.equal(document.suggested_semver?.bump, classes[expected].bump);
      assert.deepEqual(document.suggested_semver?.counts,
        { breaking: 0, feature: Number(expected === 3), fix: Number(expected === 2), other: Number(expected === 1) });
    }
  }
});

test("nonprimitive GitHub identifiers and tags are inert in SDK and stdin exports", () => {
  const invalid = { toString: "invalid", valueOf: "invalid" };
  const badNumbers = [invalid, [42], { valueOf: 42 }, false, null, 0, 42.5, 43, "042", " 42 "];
  const records = badNumbers.map((github_number, i) => ({ ...mirror, id: `demo-invalid-${i}`, github_number }));
  for (const malformed of records) {
    assert.equal(buildChangelogDocument({ items: [malformed] }).item_count, 1);
    assert.equal(buildChangelogDocument({ items: [malformed, delivery] }).item_count, 2);
  }
  for (const number of [undefined, 42, "42"]) {
    assert.equal(buildChangelogDocument({ items: [{ ...mirror, github_number: number }, delivery] }).item_count, 1);
  }
  const tagged = { ...delivery, tags: [invalid, ...delivery.tags!] as unknown as string[] };
  const tagMap = { ...delivery, id: "demo-invalid-tags", tags: invalid as unknown as string[] };
  assert.equal(createChangelog({ items: [tagMap], itemRefStyle: "github" }).itemCount, 1);
  assert.equal(buildChangelogDocument({ items: [mirror, tagged] }).item_count, 1);
  const opts = { items: [...records, tagged], excludeTags: ["skip"], itemRefStyle: "github" as const };
  assert.equal(createChangelog(opts).itemCount, records.length + 1);
  const args = [resolve("dist/cli.js"), "--stdin", "--changelog-json", "--exclude-tag", "skip", "--item-ref-style", "github"];
  const output = execFileSync(process.execPath, args, {
    input: JSON.stringify(opts.items), encoding: "utf8", env: childEnvironment({ ...process.env }),
  });
  assert.equal(JSON.parse(output).item_count, records.length + 1);
});

test("a native non-Git tracker renders the same pair through the CLI, extension, export and frozen milestones", async t => {
  const cwd = mkdtempSync(join(tmpdir(), "changelog-citation-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const root = join(cwd, ".agents/pm");
  await runInit("demo", { path: root }, { defaults: true, agentGuidance: "skip" });
  await schemaAddField("github_url", { type: "string" }, { pmRoot: root });
  await runCreate({ id: delivery.id, type: "Feature", title: delivery.title, status: "closed", closeReason: "Delivered", createMode: "progressive", tags: delivery.tags![0] }, { path: root, author: "fixture" });
  const env = { ...process.env, PM_PATH: root, PM_GLOBAL_PATH: join(cwd, "global"), PM_TELEMETRY_DISABLED: "1", PM_SENTRY_DISABLED: "1" };
  execFileSync(process.execPath, [resolve("node_modules/@unbrained/pm-cli/dist/cli.js"), "--pm-path", root,
    "create", "--id", mirror.id!, "--type", "Issue", "--title", "Breaking upstream input", "--status", "closed", "--close-reason", "Fixed input handling",
    "--create-mode", "progressive", "--github-url", url + "?view=source", "--dep", `id=${delivery.id},kind=related`], { cwd, env: childEnvironment({ ...env, PM_AUTHOR: "pm-github" }) });
  const cli = (flags: string[]) => execFileSync(process.execPath, [resolve("dist/cli.js"), "--pm-root", root, ...flags], { cwd, encoding: "utf8", env: childEnvironment(env) });
  const doc = JSON.parse(cli(["--changelog-json"]));
  assert.equal(doc.item_count, 1, JSON.stringify((await readTrackerReleaseSnapshot(root)).items));
  assert.deepEqual(doc.releases[0].sections[0].items[0].linked_issue, linked);
  const activation = await activateExtensionForTest(extension, { name: "pm-changelog", capabilities: ["commands", "schema", "renderers", "importers"] });
  assert.deepEqual(activation.failed, []);
  const markdown = cli(["--stdout"]);
  for (const command of ["changelog generate", "changelog export"]) {
    const { result } = await runRegisteredCommandForTest(activation.commands, { command, pmRoot: root, options: command === "changelog generate" ? { stdout: true } : {} });
    assert.ok(result && typeof result === "object" && "changelog" in result);
    assert.equal(result.changelog, markdown);
  }
  const snapshot = await readTrackerReleaseSnapshot(root);
  assert.equal(snapshot.items.find(item => item.id === mirror.id)!.github_url, url);
  const capture = await createReleaseMilestone(new DirectoryReleaseMilestoneStore(root), "first", { ...snapshot,
    items: snapshot.items.map(item => item.id === mirror.id ? { ...item, author: "fixture", github_import: true } : item) });
  assert.doesNotMatch(JSON.stringify(capture), /view=source/);
  await runUpdate(delivery.id!, { title: "Later edit" }, { path: root, author: "fixture" });
  const replay = resolveTrackerReleaseHistory([capture], (await readTrackerReleaseSnapshot(root)).items);
  assert.equal(replay.releaseMembership.get(mirror.id!), replay.releaseMembership.get(delivery.id!));
  assert.equal(replay.releaseMembership.size, 2);
  assert.equal(createChangelog(replay).itemCount, 1);
  assert.match(cli(["--milestones", "--stdout"]), /Curated delivery \(demo-delivery\) \(demo-mirror\)/);
  const replayDocument = JSON.parse(cli(["--milestones", "--changelog-json", "--breaking-changes", "--suggest-semver"]));
  assert.equal(replayDocument.suggested_semver.bump, "major");
  assert.deepEqual(replayDocument.releases[0].breaking_changes.map((row: { id: string }) => row.id), [delivery.id]);

  // Both completion dates precede the first tag, but only the delivery was in its Git tree.
  initGitFixture(cwd);
  const git = (...args: string[]) => execFileSync("git", args, { cwd, env: fixtureEnvironment(), stdio: "pipe" });
  git("add", ".agents/pm/features", ".agents/pm/settings.json", ".agents/pm/schema");
  git("-c", "user.name=unbrained", "-c", "user.email=1153461+unbraind@users.noreply.github.com", "commit", "-m", "Release delivery");
  git("tag", "v1.0.0");
  const items = [...snapshot.items];
  const boundary = new Date(Date.now() + 60000).toISOString();
  const releaseWindows = [{ heading: "Unreleased", since: boundary }, { heading: "1.0.0", releaseTag: "v1.0.0", until: boundary }];
  const membership = await resolveGitReleaseMembership({ items, releaseWindows }, root);
  assert.equal(membership.get(mirror.id!), "Unreleased");
  assert.deepEqual(identities(items, { releaseWindows, releaseMembership: membership }), [["Unreleased", mirror.id, undefined], ["1.0.0", delivery.id, undefined]]);
});

test("paired late closures retain the delivery's declaration in every entry projection", () => {
  const unrelated = { ...delivery, id: "demo-unrelated", release: undefined, late_declared_release: "forged" };
  const time = "2026-12-09T12:00:00Z";
  const options = {
    items: [mirror, delivery, unrelated],
    releaseWindows: [{ heading: "Unreleased" },
      { heading: "1.0.0", releaseTag: "v1.0.0", until: "2026-12-08T12:00:00Z" }],
    lateRecordedClosures: new Map([[mirror, time], [delivery, time], [unrelated, time]]),
  };
  const generated = createChangelog(options);
  assert.match(generated.markdown, /\(demo-delivery\) \(demo-mirror\) \(recorded late, declared release 1\.0\.0\)$/mu);
  const fields = createChangelogSummary(options).map(item => [item.id, item.late_declared_release]);
  assert.deepEqual(fields, [[delivery.id, "1.0.0"], [unrelated.id, undefined]]);
  assert.equal(Object.hasOwn(generated.sections[0]!.items[1]!, "late_declared_release"), false);
  assert.equal(Object.hasOwn(createChangelog({ items: [unrelated] }).sections[0]!.items[0]!, "late_declared_release"), false);
  assert.equal(buildChangelogDocument(options, "source-items").releases[0]?.sections
    .flatMap(section => section.items).find(item => item.id === mirror.id)?.late_declared_release, "1.0.0");
});
