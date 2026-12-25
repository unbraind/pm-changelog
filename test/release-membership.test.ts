import { captureTextStdout } from "./support/cli-fixture.ts";
import { initGitFixture, removeGitFixture } from "./git-fixture.ts";
import { deepEqual, equal, rejects, throws } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { childEnvironment } from "./support/child-environment.ts";
import fs, { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { readSettings, serializeItemDocument, SETTINGS_DEFAULTS } from "@unbrained/pm-cli/sdk";
import { activateExtensionForTest, runRegisteredCommandForTest } from "@unbrained/pm-cli/sdk/testing";

import { createChangelog, explainChangelogSelection } from "../src/generator.ts";
import { cliTestSurface } from "../src/cli.ts";
import extension from "../src/extension.ts";
import { parseReleaseItemStatuses, resolveGitReleaseHistory, resolveGitReleaseMembership } from "../src/release-membership.ts";
import { resolveReleaseTagWindows } from "../src/release-context.ts";
import type { PmItem } from "../src/types.ts";

/** Run Git against the isolated fixture, retaining deterministic commit dates. */
function git(root: string, args: string[], date = "2026-09-10T04:00:00Z"): string {
  return execFileSync("git", args, {
    cwd: root,
    encoding: "utf8",
    env: childEnvironment({ ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date }),
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

/** Persist one fixture item through the SDK's canonical TOON serializer. */
function writeItem(root: string, status: "open" | "closed", format: "toon" | "json_markdown" = "toon"): void {
  writeFileSync(join(root, `.agents/pm/tasks/pm-test.${format === "toon" ? "toon" : "md"}`), serializeItemDocument({
    metadata: {
      id: "pm-test", title: "Ship branch work", description: "Release fixture", type: "Task", status,
      priority: 2, tags: [], author: "Test",
      created_at: "2026-09-10T04:00:00Z", updated_at: "2026-09-10T05:00:00Z",
      ...(status === "closed" ? { completed_at: "2026-09-10T05:00:00Z" } : {}),
    },
    body: "",
  }, { format }));
}

/** Create a clean real Git fixture with a valid tracker and one open item. */
function createRepository(): string {
  const root = mkdtempSync(join(tmpdir(), "pm-changelog-membership-"));
  mkdirSync(join(root, ".agents/pm/tasks"), { recursive: true });
  writeFileSync(join(root, ".agents/pm/settings.json"), JSON.stringify(SETTINGS_DEFAULTS));
  initGitFixture(root, ["-b", "main"]);
  git(root, ["config", "user.name", "Test"]);
  git(root, ["config", "user.email", "test@example.com"]);
  writeItem(root, "open");
  git(root, ["add", "."]);
  git(root, ["commit", "-m", "Initial work"]);
  return root;
}

test("a completion predating an unrelated tag is released only by the first containing tag", async () => {
  const root = createRepository();
  try {
    git(root, ["checkout", "-b", "feature"]);
    writeItem(root, "closed");
    git(root, ["commit", "-am", "Complete work"], "2026-09-10T05:00:00Z");
    git(root, ["checkout", "main"]);
    git(root, ["commit", "--allow-empty", "-m", "Unrelated release"], "2026-09-10T07:00:00Z");
    git(root, ["tag", "v2026.9.10"]);
    git(root, ["checkout", "feature"]);
    git(root, ["merge", "main", "--no-edit"], "2026-09-10T08:00:00Z");

    const items: PmItem[] = [{
      id: "pm-test", title: "Ship branch work", type: "Task", status: "closed",
      completed_at: "2026-09-10T05:00:00Z",
    }];
    const options = { items, releaseWindows: resolveReleaseTagWindows({ cwd: root }) };
    const releaseMembership = await resolveGitReleaseMembership(options, join(root, ".agents/pm"));
    deepEqual([...releaseMembership], [["pm-test", "Unreleased"]]);
    equal(createChangelog({ ...options, releaseMembership }).sections[0]!.items.length, 1);
    equal(explainChangelogSelection({ ...options, releaseMembership }).attribution_provenance?.release_membership, 1);

    git(root, ["checkout", "main"]);
    git(root, ["merge", "feature", "--no-edit"], "2026-09-10T09:00:00Z");
    git(root, ["commit", "--allow-empty", "-m", "Containing release"], "2026-09-11T07:00:00Z");
    git(root, ["tag", "v2026.9.11"]);
    git(root, ["commit", "--allow-empty", "-m", "Later release"], "2026-09-12T07:00:00Z");
    git(root, ["tag", "v2026.9.12"]);
    const laterOptions = { items, releaseWindows: resolveReleaseTagWindows({ cwd: root }) };
    const laterMembership = await resolveGitReleaseMembership(laterOptions, join(root, ".agents/pm"));
    deepEqual([...laterMembership], [["pm-test", "2026.9.11 - 2026-09-11"]]);
    const generated = createChangelog({ ...laterOptions, releaseMembership: laterMembership });
    equal(generated.itemCount, 1);
    equal(generated.sections.find((section) => section.items.length === 1)!.heading, "2026.9.11 - 2026-09-11");
  } finally {
    removeGitFixture(root);
  }
});

test("membership preserves declarations and explicit omission and pending-window intent", async (t) => {
  const root = createRepository();
  t.after(() => removeGitFixture(root));
  git(root, ["commit", "--allow-empty", "-m", "Release"], "2026-09-10T07:00:00Z");
  git(root, ["tag", "v2026.9.10"]);
  const pmRoot = join(root, ".agents/pm");
  const item: PmItem = { id: "pm-test", title: "Closed work", status: "closed", completed_at: "2026-09-10T05:00:00Z" };
  const releaseWindows = resolveReleaseTagWindows({ cwd: root });
  const options = { items: [item], releaseWindows };
  for (const declared of [{ ...item, release: "2026.9.10" }, { ...item, metadata: { release: "2026.9.10" } }]) {
    equal((await resolveGitReleaseMembership({ ...options, items: [declared] }, pmRoot)).size, 0);
    const declaredHistory = await resolveGitReleaseHistory({ ...options, items: [declared] }, pmRoot);
    deepEqual(declaredHistory.items, [declared]);
    equal(declaredHistory.releaseMembership.size, 0);
    equal(createChangelog({ ...options, items: [declared], releaseMembership: new Map([["pm-test", null]]) }).itemCount, 1);
  }
  equal((await resolveGitReleaseMembership({ items: [item] }, pmRoot)).size, 0);
  equal((await resolveGitReleaseMembership(options, join(root, "missing"))).size, 0);
  equal((await resolveGitReleaseMembership({ ...options, items: [{ ...item, id: undefined }] }, pmRoot)).size, 0);
  const withoutPending = { ...options, releaseWindows: releaseWindows.slice(1) };
  const omitted = await resolveGitReleaseMembership(withoutPending, pmRoot);
  deepEqual([...omitted], [["pm-test", null]]);
  equal(createChangelog({ ...withoutPending, releaseMembership: omitted }).itemCount, 0);
  const pending = {
    ...options,
    releaseWindows: [{ heading: "2026.9.11", releaseTag: "v2026.9.11" }, ...releaseWindows.slice(1)],
  };
  deepEqual([...(await resolveGitReleaseMembership(pending, pmRoot))], [["pm-test", "2026.9.11"]]);
  deepEqual([...(await resolveGitReleaseMembership({ ...options, items: [{ ...item, status: undefined }], includeStatuses: [] }, pmRoot))], [["pm-test", "Unreleased"]]);
  deepEqual([...(await resolveGitReleaseMembership({ ...options, items: [{ ...item, id: "pm-absent", status: undefined }], includeStatuses: [] }, pmRoot))], [["pm-absent", "Unreleased"]]);
  throws(() => createChangelog({ ...options, releaseMembership: new Map([["pm-test", "missing"]]) }), /Unknown release membership window/);
  equal(explainChangelogSelection({ items: [item], releaseMembership: new Map([["pm-test", "Unreleased"]]) }).attribution_provenance?.authoritative, 1);
  writeItem(root, "closed");
  const output = join(root, "CHANGELOG.md");
  await cliTestSurface.main(["--all-release-tags", "--pm-cwd", root, "--pm-root", pmRoot, "--output", output, "--explain"]);
  equal(readFileSync(output, "utf8").split("\n")[2], "## Unreleased");
});

test("membership reads Markdown blobs, ignores nested package documents, and handles untracked items", async (t) => {
  const root = createRepository();
  t.after(() => removeGitFixture(root));
  rmSync(join(root, ".agents/pm/tasks/pm-test.toon"));
  writeItem(root, "closed", "json_markdown");
  writeFileSync(join(root, ".agents/pm/settings.json"), JSON.stringify({ ...SETTINGS_DEFAULTS, item_format: "json_markdown" }));
  mkdirSync(join(root, ".agents/pm/extensions/example/tasks"), { recursive: true });
  writeFileSync(join(root, ".agents/pm/extensions/example/tasks/pm-test.toon"), "not a tracker item");
  git(root, ["add", "."]);
  git(root, ["commit", "-m", "Release Markdown item"], "2026-09-10T07:00:00Z");
  git(root, ["tag", "v2026.9.10"]);
  const item: PmItem = { id: "pm-test", title: "Closed work", status: "closed", completed_at: "2026-09-10T05:00:00Z" };
  const options = { items: [item], releaseWindows: resolveReleaseTagWindows({ cwd: root }) };
  equal((await resolveGitReleaseMembership(options, join(root, ".agents/pm"))).size, 0);
  deepEqual([...(await resolveGitReleaseMembership({ ...options, items: [{ ...item, id: "pm-untracked" }] }, join(root, ".agents/pm")))], [["pm-untracked", "Unreleased"]]);

  mkdirSync(join(root, ".agents/pm/issues"));
  writeFileSync(join(root, ".agents/pm/issues/pm-test.md"), readFileSync(join(root, ".agents/pm/tasks/pm-test.md")));
  git(root, ["add", "."]);
  git(root, ["commit", "-m", "Duplicate item corruption"], "2026-09-11T07:00:00Z");
  git(root, ["tag", "v2026.9.11"]);
  await rejects(resolveGitReleaseMembership({ ...options, releaseWindows: [{ heading: "corrupt", releaseTag: "v2026.9.11", until: "2026-09-11T07:00:00Z" }] }, join(root, ".agents/pm")), /duplicate item/);

  const activation = await activateExtensionForTest(extension, {
    name: "pm-changelog", capabilities: ["commands", "schema", "importers", "renderers"],
  });
  await rejects(runRegisteredCommandForTest(activation.commands, {
    command: "changelog generate", pmRoot: join(root, ".agents/pm"),
    options: { "all-release-tags": true, "release-tag-pattern": "v2026.9.11", stdout: true, status: "closed" },
  }), /Cannot verify release membership/);
});

test("tags without tracker documents retain historical timestamp placement", async (t) => {
  const root = createRepository();
  t.after(() => removeGitFixture(root));
  git(root, ["rm", ".agents/pm/tasks/pm-test.toon"]);
  git(root, ["commit", "-m", "Pre-tracker release"], "2026-09-10T07:00:00Z");
  git(root, ["tag", "v2026.9.10"]);
  const options = {
    items: [{ id: "pm-test", title: "Historical work", status: "closed", completed_at: "2026-09-10T05:00:00Z" }],
    releaseWindows: resolveReleaseTagWindows({ cwd: root }),
  };
  equal((await resolveGitReleaseMembership(options, join(root, ".agents/pm"))).size, 0);
});

test("Git links cannot masquerade as release item documents", async (t) => {
  const root = createRepository();
  t.after(() => removeGitFixture(root));
  const head = git(root, ["rev-parse", "HEAD"]);
  git(root, ["update-index", "--add", "--cacheinfo", `160000,${head},.agents/pm/tasks/pm-link.toon`]);
  git(root, ["commit", "-m", "Git link"], "2026-09-10T07:00:00Z");
  git(root, ["tag", "v2026.9.10"]);
  await rejects(resolveGitReleaseMembership({
    items: [{ id: "pm-link", title: "Invalid item path", status: "closed", completed_at: "2026-09-10T05:00:00Z" }],
    releaseWindows: resolveReleaseTagWindows({ cwd: root }),
  }, join(root, ".agents/pm")), /not a Git blob/);
});

test("Git batch decoding rejects truncated, mismatched, and ambiguous evidence", async (t) => {
  const root = createRepository();
  t.after(() => removeGitFixture(root));
  const { schema } = await readSettings(join(root, ".agents/pm"));
  const content = readFileSync(join(root, ".agents/pm/tasks/pm-test.toon"));
  const hash = "a".repeat(40);
  const blobs = new Map([["pm-test", { hash, format: "toon" as const }]]);
  const valid = Buffer.concat([Buffer.from(`${hash} blob ${content.length}\n`), content, Buffer.from("\n")]);
  deepEqual([...parseReleaseItemStatuses(valid, blobs, schema)], [["pm-test", "open"]]);
  for (const malformed of [
    Buffer.from(hash), Buffer.from(`wrong blob 1\nx\n`), Buffer.from(`${hash} tree 1\nx\n`),
    Buffer.from(`${hash} blob NaN\nx\n`), Buffer.from(`${hash} blob -1\nx\n`),
    Buffer.from(`${hash} blob 999\nx\n`), Buffer.from(`${hash} blob 1\nx!`),
    Buffer.concat([valid, Buffer.from("extra")]),
  ]) {
    throws(() => parseReleaseItemStatuses(malformed, blobs, schema), /Git blob/);
  }
  throws(() => parseReleaseItemStatuses(valid, new Map([["pm-other", { hash, format: "toon" }]]), schema), /identity disagree/);
});

test("repository-root and symlinked trackers retain correct Git path membership", async (t) => {
  const root = createRepository();
  const aliasRoot = mkdtempSync(join(tmpdir(), "pm-changelog-root-alias-"));
  t.after(() => { removeGitFixture(aliasRoot); removeGitFixture(root); });
  renameSync(join(root, ".agents/pm/tasks"), join(root, "tasks"));
  renameSync(join(root, ".agents/pm/settings.json"), join(root, "settings.json"));
  git(root, ["add", "."]);
  git(root, ["commit", "-m", "Root tracker"], "2026-09-10T07:00:00Z");
  git(root, ["tag", "v2026.9.10"]);
  symlinkSync(root, join(aliasRoot, "workspace"), "dir");
  const options = {
    items: [{ id: "pm-test", title: "Branch completion", status: "closed", completed_at: "2026-09-10T05:00:00Z" }],
    releaseWindows: resolveReleaseTagWindows({ cwd: root }),
  };
  for (const pmRoot of [root, join(aliasRoot, "workspace")]) {
    deepEqual([...(await resolveGitReleaseMembership(options, pmRoot))], [["pm-test", "Unreleased"]]);
  }
});

test("historical inline and file-backed schemas survive current schema evolution", async (t) => {
  const root = createRepository();
  t.after(() => removeGitFixture(root));
  const pmRoot = join(root, ".agents/pm");
  const historicalSchema = { ...SETTINGS_DEFAULTS.schema, statuses: [...SETTINGS_DEFAULTS.schema.statuses, { id: "reviewed", roles: ["active" as const] }] };
  const document = {
    metadata: {
      id: "pm-test", title: "Historical custom status", description: "Schema evolution fixture", type: "LegacyTask", status: "reviewed",
      priority: 2 as const, tags: [], created_at: "2026-09-10T04:00:00Z", updated_at: "2026-09-10T05:00:00Z",
      legacy_field: "previously allowed",
    }, body: "",
  };
  writeFileSync(join(pmRoot, "settings.json"), JSON.stringify({ ...SETTINGS_DEFAULTS, schema: historicalSchema }));
  writeFileSync(join(pmRoot, "tasks/pm-test.toon"), serializeItemDocument(document, { schema: historicalSchema }));
  git(root, ["add", "."]);
  git(root, ["commit", "-m", "Release inline schema"], "2026-09-10T07:00:00Z");
  git(root, ["tag", "v2026.9.10"]);

  mkdirSync(join(root, "schema"));
  writeFileSync(join(root, "schema/statuses.json"), JSON.stringify({ statuses: historicalSchema.statuses }));
  writeFileSync(join(pmRoot, "settings.json"), JSON.stringify({ ...SETTINGS_DEFAULTS, schema: { files: { statuses: "../../schema/statuses.json" } } }));
  git(root, ["add", "."]);
  git(root, ["commit", "-m", "Release file-backed schema"], "2026-09-11T07:00:00Z");
  git(root, ["tag", "v2026.9.11"]);
  writeFileSync(join(pmRoot, "settings.json"), JSON.stringify({ ...SETTINGS_DEFAULTS, schema: { unknown_field_policy: "reject" } }));
  const options = {
    items: [{ id: "pm-test", title: "Current completion", status: "closed", completed_at: "2026-09-10T05:00:00Z" }],
    releaseWindows: resolveReleaseTagWindows({ cwd: root }),
  };
  deepEqual([...(await resolveGitReleaseMembership(options, pmRoot))], [["pm-test", "Unreleased"]]);
  writeFileSync(join(pmRoot, "settings.json"), JSON.stringify({ ...SETTINGS_DEFAULTS, schema: historicalSchema }));
  writeFileSync(join(pmRoot, "tasks/pm-test.toon"), serializeItemDocument({ ...document, metadata: { ...document.metadata, status: "closed" } }, { schema: historicalSchema }));
  git(root, ["add", "."]);
  git(root, ["commit", "-m", "Release legacy field completion"], "2026-09-12T07:00:00Z");
  git(root, ["tag", "v2026.9.12"]);
  writeFileSync(join(pmRoot, "settings.json"), JSON.stringify({ ...SETTINGS_DEFAULTS, schema: { unknown_field_policy: "reject" } }));
  deepEqual([...(await resolveGitReleaseMembership({ ...options, releaseWindows: resolveReleaseTagWindows({ cwd: root }) }, pmRoot))], [["pm-test", "2026.9.12 - 2026-09-12"]]);
});

test("tags that share their schema documents read each of them once", async (t) => {
  const root = createRepository();
  t.after(() => removeGitFixture(root));
  const pmRoot = join(root, ".agents/pm");
  mkdirSync(join(pmRoot, "schema"), { recursive: true });
  writeFileSync(join(pmRoot, "schema/statuses.json"), JSON.stringify({ statuses: SETTINGS_DEFAULTS.schema.statuses }));
  const tags = [10, 11, 12].map((day) => ({ tag: `v2026.9.${day}`, date: `2026-09-${day}T07:00:00Z` }));
  for (const { tag, date } of tags) {
    writeFileSync(join(root, "source.txt"), tag);
    git(root, ["add", "."]);
    git(root, ["commit", "-m", tag], date);
    git(root, ["tag", tag]);
  }
  const trace = join(root, ".git", "membership.trace");
  const saved = process.env.GIT_TRACE;
  t.after(() => { if (saved === undefined) delete process.env.GIT_TRACE; else process.env.GIT_TRACE = saved; });
  const releaseWindows = resolveReleaseTagWindows({ cwd: root });
  process.env.GIT_TRACE = trace;
  const membership = await resolveGitReleaseMembership({
    items: [{ id: "pm-test", title: "Current completion", status: "closed", completed_at: "2026-09-10T05:00:00Z" }], releaseWindows,
  }, pmRoot);
  delete process.env.GIT_TRACE;
  // Every tag still shows the item open, so each of them is read.
  deepEqual([...membership], [["pm-test", "Unreleased"]]);
  const calls = readFileSync(trace, "utf8");
  equal(calls.match(/git ls-tree/gu)?.length, tags.length);
  for (const path of [".agents/pm/settings.json", ".agents/pm/schema/statuses.json"]) {
    const hash = git(root, ["rev-parse", `HEAD:${path}`]);
    equal(calls.split(`cat-file blob ${hash}`).length - 1, 1, `${path} is read once`);
  }
});

test("historical schema evidence fails closed for malformed documents and escaping paths", async (t) => {
  const root = createRepository();
  t.after(() => removeGitFixture(root));
  const pmRoot = join(root, ".agents/pm");
  const settingsPath = join(pmRoot, "settings.json");
  const samples = [
    "{", "null", "[]", "3", "{}",
    ...[null, [], 3, { files: [] }, { files: null }].map((schema) => JSON.stringify({ ...SETTINGS_DEFAULTS, schema })),
    ...[false, "", "/outside/schema.json", "../../..", "../../../escape.json"].map((statuses) =>
      JSON.stringify({ ...SETTINGS_DEFAULTS, schema: { files: { statuses } } })),
  ];
  for (const [index, content] of samples.entries()) {
    writeFileSync(settingsPath, content);
    git(root, ["add", "."]);
    git(root, ["commit", "-m", `Malformed schema ${index}`]);
    const tag = `invalid-schema-${index}`;
    git(root, ["tag", tag]);
    await rejects(resolveGitReleaseMembership({
      items: [{ id: "pm-test", title: "Historical work", status: "closed", completed_at: "2026-09-10T03:00:00Z" }],
      releaseWindows: [{ heading: tag, releaseTag: tag, until: "2026-09-10T07:00:00Z" }],
    }, pmRoot), /JSON|tagged|Tagged/);
  }

  writeFileSync(settingsPath, JSON.stringify(SETTINGS_DEFAULTS));
  mkdirSync(join(pmRoot, "schema"), { recursive: true });
  writeFileSync(join(pmRoot, "schema/statuses.json"), "{malformed");
  git(root, ["add", "."]);
  git(root, ["commit", "-m", "Malformed schema file"]);
  git(root, ["tag", "invalid-schema-file"]);
  await rejects(resolveGitReleaseMembership({
    items: [{ id: "pm-test", title: "Historical work", status: "closed", completed_at: "2026-09-10T03:00:00Z" }],
    releaseWindows: [{ heading: "bad-file", releaseTag: "invalid-schema-file", until: "2026-09-10T07:00:00Z" }],
  }, pmRoot), /Invalid tagged schema evidence/);

  git(root, ["rm", ".agents/pm/settings.json"]);
  git(root, ["commit", "-m", "Legacy tracker without tagged settings"]);
  git(root, ["tag", "no-settings"]);
  writeFileSync(settingsPath, JSON.stringify(SETTINGS_DEFAULTS));
  const options = {
    items: [{ id: "pm-test", title: "Historical work", status: "open", completed_at: "2026-09-10T03:00:00Z" }], includeStatuses: ["open"],
    releaseWindows: [{ heading: "legacy", releaseTag: "no-settings", until: "2026-09-10T07:00:00Z" }],
  };
  equal((await resolveGitReleaseMembership(options, pmRoot)).size, 0);
  rmSync(join(pmRoot, "schema"), { recursive: true });
  const { schema: unusedSchema, ...withoutSchema } = SETTINGS_DEFAULTS;
  writeFileSync(settingsPath, JSON.stringify(withoutSchema));
  git(root, ["add", "."]);
  git(root, ["commit", "-m", "Default schema"]);
  git(root, ["tag", "default-schema"]);
  equal((await resolveGitReleaseMembership({ ...options, releaseWindows: [{ heading: "default", releaseTag: "default-schema", until: "2026-09-10T07:00:00Z" }] }, pmRoot)).size, 0);
});

test("tagged schema cleanup preserves failure precedence and invocation ownership", async (t) => {
  const root = createRepository();
  t.after(() => removeGitFixture(root));
  const pmRoot = join(root, ".agents/pm");
  const goodTag = "v2026.9.10";
  const badTag = "v2026.9.11";
  const settings = join(pmRoot, "settings.json");
  writeItem(root, "closed");
  git(root, ["commit", "-am", "Valid tagged schema"], "2026-09-10T07:00:00Z");
  git(root, ["tag", goodTag]);
  writeFileSync(settings, JSON.stringify({
    ...SETTINGS_DEFAULTS, schema: { files: { types: "../../../outside.json" } },
  }));
  git(root, ["commit", "-am", "Escaping tagged schema"], "2026-09-11T07:00:00Z");
  git(root, ["tag", badTag]);
  writeFileSync(settings, JSON.stringify(SETTINGS_DEFAULTS));
  const activation = await activateExtensionForTest(extension, {
    name: "pm-changelog", capabilities: ["commands", "schema", "importers", "renderers"],
  });
  const sibling = mkdtempSync(join(root, "pm-changelog-tag-schema-"));
  const marker = join(sibling, "sentinel");
  writeFileSync(marker, "sibling contents");
  const items = [{
    id: "pm-test", title: "Ship branch work", status: "closed", completed_at: "2026-09-10T05:00:00Z",
  }];
  const { mkdtempSync: makeScratch, rmSync: removeScratch, writeFileSync: persist } = fs;
  const cleanupError = Object.assign(new Error("Cannot remove tagged schema scratch"), { code: "EACCES" });
  const validationMessage = "Tagged schema path is outside the repository: types";
  const readError = Object.assign(new Error("Cannot materialize tagged settings"), { code: "EIO" });
  for (const scenario of [
    { name: "validation failure wins", tag: badTag, cleanupFails: true },
    { name: "materialization failure wins", tag: goodTag, cleanupFails: true, readFails: true },
    { name: "dirty success rejects", tag: goodTag, cleanupFails: true },
    { name: "clean success removes scratch", tag: goodTag, cleanupFails: false },
  ]) {
    await t.test(scenario.name, async (subtest) => {
      const owned: string[] = [];
      const removals: string[] = [];
      const schemaPrefix = "pm-changelog-tag-schema-";
      subtest.mock.method(fs, "mkdtempSync", (prefix: string) => {
        if (prefix !== join(tmpdir(), schemaPrefix)) return makeScratch(prefix);
        const scratch = makeScratch(join(root, schemaPrefix));
        owned.push(scratch);
        return scratch;
      });
      subtest.mock.method(fs, "writeFileSync", (...args: Parameters<typeof writeFileSync>) => {
        if (scenario.readFails && owned.some((scratch) => args[0] === join(scratch, ".agents/pm/settings.json"))) throw readError;
        persist(...args);
      });
      subtest.mock.method(fs, "rmSync", (path: Parameters<typeof rmSync>[0], options?: Parameters<typeof rmSync>[1]) => {
        const target = String(path);
        removals.push(target);
        equal(owned.includes(target), true, "remove only invocation-owned scratch");
        if (scenario.cleanupFails) throw cleanupError;
        removeScratch(path, options);
      });
      syncBuiltinESMExports();
      try {
        const result = resolveGitReleaseHistory({
          items, releaseWindows: [{ heading: scenario.tag, releaseTag: scenario.tag, until: "2026-09-10T07:00:00Z" }],
        }, pmRoot);
        if (scenario.tag === badTag) {
          await rejects(result, { message: validationMessage });
        } else if (scenario.readFails) {
          await rejects(result, (error: unknown) => error === readError);
        } else if (scenario.cleanupFails) {
          await rejects(result, (error: unknown) => error === cleanupError);
        } else {
          deepEqual((await result).items, items);
        }
        equal(owned.length, 1);
        if (scenario.cleanupFails && !scenario.readFails) {
          const expected = scenario.tag === badTag ? validationMessage : cleanupError.message;
          const writes = captureTextStdout(subtest);
          for (const json of [false, true]) {
            await rejects(cliTestSurface.main([
              "--all-release-tags", "--release-tag-pattern", scenario.tag, "--pm-cwd", root, "--pm-root", pmRoot,
              "--audit-evidence", ...(json ? ["--format", "json"] : []),
            ]), { message: expected });
            await rejects(runRegisteredCommandForTest(activation.commands, {
              command: "changelog generate", pmRoot,
              options: { "all-release-tags": true, "release-tag-pattern": scenario.tag, "audit-evidence": true,
                ...(json ? { format: "json" } : {}) },
            }), { message: `Cannot verify release membership: Error: ${expected}` });
          }
          deepEqual(writes, []);
          equal(owned.length, 5);
        }
        deepEqual(removals, owned);
        deepEqual(owned.map((scratch) => fs.existsSync(scratch)), owned.map(() => scenario.cleanupFails));
        equal(readFileSync(marker, "utf8"), "sibling contents");
      } finally {
        subtest.mock.restoreAll();
        syncBuiltinESMExports();
      }
    });
  }
});

test("membership reports the tracker root when Git has no working tree", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pm-changelog-bare-"));
  t.after(() => removeGitFixture(root));
  initGitFixture(root, ["--bare"]);
  writeFileSync(join(root, "settings.json"), JSON.stringify(SETTINGS_DEFAULTS));
  await rejects(resolveGitReleaseMembership({ items: [], releaseWindows: [{ heading: "tag", releaseTag: "v2026.9.10" }] }, root),
    (error: Error) => error.message.includes(`Cannot locate the Git work tree for ${root}`) && error.message.includes("git rev-parse"));
});


test("reopened canonical items retain each shipped occurrence and original prose", async (t) => {
  const root = createRepository();
  t.after(() => removeGitFixture(root));
  const pmRoot = join(root, ".agents/pm");
  const first: PmItem = {
    id: "pm-test", title: "Original shipped feature", type: "Task", status: "closed",
    tags: ["feature"], completed_at: "2026-09-10T05:00:00Z",
  };
  /** Write the observable tracker state, including changes made by reopening. */
  const persist = (item: PmItem): void => {
    writeFileSync(join(pmRoot, "tasks/pm-test.toon"), serializeItemDocument({
      metadata: { id: "pm-test", title: item.title, type: "Task", status: item.status ?? "open",
        description: "Reopened history fixture", priority: 2, author: "Test", created_at: "2026-09-10T04:00:00Z",
        updated_at: "2026-09-10T05:00:00Z", tags: item.tags ?? [],
        ...(item.completed_at ? { completed_at: item.completed_at } : {}) }, body: "",
    }, { format: "toon" }));
  };
  persist(first);
  git(root, ["commit", "-am", "Ship original feature"], "2026-09-10T07:00:00Z");
  git(root, ["tag", "v2026.9.10"]);
  git(root, ["commit", "--allow-empty", "-m", "No new occurrence"], "2026-09-11T07:00:00Z");
  git(root, ["tag", "v2026.9.11"]);
  const reopened: PmItem = { id: "pm-test", title: "Fix new recurrence", type: "Task", status: "open", tags: ["bug"] };
  persist(reopened);
  const windows = resolveReleaseTagWindows({ cwd: root });
  const legacy = { ...first, completed_at: undefined, closed_at: "2026-09-10T05:00:00.000Z" };
  const legacyHistory = await resolveGitReleaseHistory({ items: [legacy], releaseWindows: windows }, pmRoot);
  equal(createChangelog({ ...legacyHistory, releaseWindows: windows }).itemCount, 1);
  equal(legacyHistory.releaseMembership.size, 0);
  const openHistory = await resolveGitReleaseHistory({ items: [reopened], releaseWindows: windows }, pmRoot);
  const openChangelog = createChangelog({ ...openHistory, releaseWindows: windows });
  equal(openChangelog.itemCount, 1);
  equal(openChangelog.sections.find((section) => section.items.length)!.heading, "2026.9.10 - 2026-09-10");
  equal(openChangelog.sections.flatMap((section) => section.items)[0]!.title, first.title);
  const recurrence: PmItem = { ...reopened, status: "closed", completed_at: "2026-09-11T06:00:00Z" };
  persist(recurrence);
  const history = await resolveGitReleaseHistory({ items: [recurrence], releaseWindows: windows }, pmRoot);
  const generated = createChangelog({ ...history, releaseWindows: windows });
  equal((await resolveGitReleaseHistory({ ...history, releaseWindows: windows }, pmRoot)).items.length, 2);
  equal(generated.itemCount, 2);
  equal(generated.sections.find((section) => section.heading === "Unreleased")!.items[0]!.title, recurrence.title);
  equal(generated.sections.find((section) => section.heading.startsWith("2026.9.10"))!.items[0]!.title, first.title);
  equal(generated.sections.find((section) => section.heading.startsWith("2026.9.11"))!.items.length, 0);
  equal(generated.markdown.includes("### Added\n\n- Original shipped feature"), true);
  equal(generated.markdown.includes("### Fixed\n\n- Fix new recurrence"), true);
  const output = join(root, "CHANGELOG.md");
  await cliTestSurface.main(["--all-release-tags", "--pm-cwd", root, "--pm-root", pmRoot, "--output", output]);
  equal(readFileSync(output, "utf8"), generated.markdown);
  const activation = await activateExtensionForTest(extension, {
    name: "pm-changelog", capabilities: ["commands", "schema", "importers", "renderers"],
  });
  await runRegisteredCommandForTest(activation.commands, {
    command: "changelog generate", pmRoot,
    options: { "all-release-tags": true, output, status: "closed", mode: "replace" },
  });
  equal(readFileSync(output, "utf8"), generated.markdown);
  git(root, ["commit", "-am", "Ship recurrence"], "2026-09-12T07:00:00Z");
  git(root, ["tag", "v2026.9.12"]);
  const third: PmItem = { ...recurrence, title: "Fix third occurrence", completed_at: "2026-09-12T06:00:00Z" };
  const finalWindows = resolveReleaseTagWindows({ cwd: root });
  const finalHistory = await resolveGitReleaseHistory({ items: [third], releaseWindows: finalWindows }, pmRoot);
  const final = createChangelog({ ...finalHistory, releaseWindows: finalWindows });
  equal(final.itemCount, 3);
  deepEqual(final.sections.filter((section) => section.items.length).map((section) => [section.heading, section.items[0]!.title]), [
    ["Unreleased", third.title], ["2026.9.12 - 2026-09-12", recurrence.title], ["2026.9.10 - 2026-09-10", first.title],
  ]);
  equal((await resolveGitReleaseHistory({ items: [third] }, pmRoot)).items.length, 1);
});

test("a dated completion cannot match an undated closed tag snapshot", async (t) => {
  const root = createRepository();
  t.after(() => removeGitFixture(root));
  writeFileSync(join(root, ".agents/pm/tasks/pm-test.toon"), serializeItemDocument({
    metadata: {
      id: "pm-test", title: "Legacy undated closure", description: "Release fixture", type: "Task", status: "closed",
      priority: 2, tags: [], author: "Test", created_at: "2026-09-10T04:00:00Z", updated_at: "2026-09-10T05:00:00Z",
    }, body: "",
  }, { format: "toon" }));
  git(root, ["commit", "-am", "Legacy closed record"], "2026-09-10T07:00:00Z");
  git(root, ["tag", "v2026.9.10"]);
  const options = {
    items: [{ id: "pm-test", title: "New dated completion", status: "closed", completed_at: "2026-09-10T06:00:00Z" }],
    releaseWindows: resolveReleaseTagWindows({ cwd: root }),
  };
  const history = await resolveGitReleaseHistory(options, join(root, ".agents/pm"));
  deepEqual([...history.releaseMembership], [["pm-test", "Unreleased"]]);
  const generated = createChangelog({ ...options, ...history });
  equal(generated.itemCount, 1);
  equal(generated.sections.find((section) => section.items.length)!.heading, "Unreleased");
});


test("Git-resolved non-change counts survive live reopening across CLI and extension", async (t) => {
  const root = createRepository();
  t.after(() => removeGitFixture(root));
  const pmRoot = join(root, ".agents/pm");
  writeFileSync(join(pmRoot, "tasks/pm-test.toon"), serializeItemDocument({ metadata: {
    id: "pm-test", title: "Frozen non-change closure", description: "Synthetic release fixture", priority: 2, tags: [], author: "Test", type: "Task", status: "closed", close_reason: "Not planned",
    created_at: "2026-09-10T04:00:00Z", updated_at: "2026-09-10T05:00:00Z", completed_at: "2026-09-10T05:00:00Z",
  }, body: "" }, { format: "toon" }));
  git(root, ["commit", "-am", "Record non-change closure"], "2026-09-10T07:00:00Z");
  git(root, ["tag", "v2026.9.10"]);
  writeItem(root, "open");
  const activation = await activateExtensionForTest(extension, { name: "pm-changelog", capabilities: ["commands", "schema", "importers", "renderers"] });
  const writes = captureTextStdout(t);
  for (const mode of ["summary", "suggest-semver"]) {
    for (const explain of [false, true]) {
      writes.length = 0;
      await cliTestSurface.main(["--all-release-tags", "--pm-cwd", root, "--pm-root", pmRoot, `--${mode}`, "--format", "json", ...(explain ? ["--explain"] : [])]);
      equal(JSON.parse(writes.join("")).excluded_non_change_count, 1, `CLI ${mode}, explain=${explain}`);
      const result = await runRegisteredCommandForTest(activation.commands, { command: "changelog generate", pmRoot,
        options: { "all-release-tags": true, [mode]: true, format: "json", "explain-selection": explain } });
      equal(JSON.parse((result.result as { output: string }).output).excluded_non_change_count, 1, `extension ${mode}, explain=${explain}`);
    }
  }
});
