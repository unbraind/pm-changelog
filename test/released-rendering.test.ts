import assert from "node:assert/strict";
import { randomInt } from "node:crypto";
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { fromMarkdown } from "mdast-util-from-markdown";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { listAllComplete, PmCliError, runCreate, runInit, runUpdate, schemaAddField } from "@unbrained/pm-cli/sdk";
import { runRegisteredCommandForTest } from "@unbrained/pm-cli/sdk/testing";
import { buildChangelogDocument, ChangelogOmissionError, createChangelog, generateChangelog, resolveReleaseTagWindows, writeChangelog, type ChangelogDocument, type ChangelogSummaryEntry } from "../src/index.ts";
import { describeCheckDrift } from "../src/check-diagnostics.ts";
import { additiveEntryFingerprint, publicationEntryFingerprint, readRelocationEntries } from "../src/published-relocations.ts";
import { conflictingRestoredReference } from "../src/check-drift.ts";
import { assertRequestedRelease, createChangelogExport, PREVIOUS_RENDERING_VERSION, publishedSectionReceipt, regenerationClearsCheck, restorePublishedEntries } from "../src/generator.ts";
import { commitDatedFixture, fixtureEnvironment, fixtureGitIdentity, gitFixtureDirectory, initGitFixture, textGitFixture } from "./git-fixture.ts";
import { captureConsoleErrors, decodeReport, runNodeFixture } from "./support/cli-fixture.ts";
import { installBuiltExtension } from "./support/installed-extension.ts";
import { activateChangelog } from "./support/manifest-activation.ts";
import { trackerFixture } from "./support/tracker-fixture.ts";

const RELEASE = "2026.11.19";
const CUT = "2026-11-19T12:00:00Z";
const HEADING = `## ${RELEASE} - 2026-11-19`;

/** Put tracker state, generated Markdown, and the tagged release timeline in one real checkout. */
async function fixture(t: TestContext) {
  const cwd = gitFixtureDirectory(t, "pm-released-rendering-");
  const pmRoot = join(cwd, ".agents/pm");
  const output = join(cwd, "CHANGELOG.md");
  const env = { ...fixtureEnvironment(), ...fixtureGitIdentity };
  initGitFixture(cwd, ["-b", "main"]);
  const git = textGitFixture(cwd, env);
  await runInit("released", { path: pmRoot }, { defaults: true, agentGuidance: "skip" });
  /** Commit the tracker and optionally its changelog at a controlled release boundary. */
  const commit = (date: string, changelog: boolean) => {
    git("add", ".agents/pm", ...(changelog ? ["CHANGELOG.md"] : []));
    commitDatedFixture(cwd, env, date, "Record fixture state", ["-c", "commit.gpgsign=false"]);
  };
  /** Exercise the standalone entry point used by installed fleet wrappers. */
  const run = (...args: string[]) => runNodeFixture([resolve("src/cli.ts"), "--all-release-tags", "--mode=replace", "--pm-root=.agents/pm",
    "--no-dependency-updates", "--respect-item-release", "--pm-bin", resolve("node_modules/.bin/pm"), ...args], cwd, env);
  return { cwd, pmRoot, output, git, commit, run };
}

/** Commit the edited changelog after the release cut, then build render options over every completed item. */
async function afterCutOptions(f: Awaited<ReturnType<typeof fixture>>) {
  f.commit("2026-11-20T09:00:00Z", true);
  const { items } = await listAllComplete({ includeBody: true }, { pmRoot: f.pmRoot });
  return { items, output: f.output, gitCwd: f.cwd, releaseWindows: resolveReleaseTagWindows({ cwd: f.cwd }), dependencyUpdates: false };
}

/** Record a native completed issue whose displayed completion need not be its recording time. */
function close(pmRoot: string, id: string, title: string, completedAt: string, extra: Partial<Parameters<typeof runCreate>[0]> = {}) {
  return runCreate({ id, title, type: "Issue", status: "closed", closeReason: "Fixed", completedAt, createMode: "progressive", ...extra }, { path: pmRoot });
}

test("file-targeted stdout and file check reuse the tagged section after a linked issue is closed", async (t) => {
  const { cwd, pmRoot, output, git, commit, run } = await fixture(t);
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-11-19T10:00:00Z") });
  await schemaAddField("github_url", { type: "string" }, { pmRoot });
  await close(pmRoot, "released-delivery", "Fix a captured delivery", "2026-11-19T10:00:00Z", { release: RELEASE, tags: "gh:example/project#42" });
  const published = `# Changelog\n\n${HEADING}\n\n### Fixed\n\n- Fix a captured delivery (released-delivery)\n`;
  writeFileSync(output, published);
  commit(CUT, true);
  git("tag", "--no-sign", `v${RELEASE}`);
  t.mock.timers.setTime(Date.parse("2026-11-20T08:00:00Z"));
  const mirror = { author: "pm-github", release: RELEASE, githubUrl: "https://github.com/example/project/issues/42",
    dep: ["id=released-delivery,kind=related"] };
  await close(pmRoot, "released-mirror", "Original tracked issue", CUT, mirror);
  t.mock.timers.reset();
  const working = published + "\n### Closed\n\n- Closed: Original tracked issue (released-mirror)\n";
  writeFileSync(output, working);
  commit("2026-11-20T09:00:00Z", true);

  const { items } = await listAllComplete({ includeBody: true }, { pmRoot });
  const legacy = writeChangelog({
    items, output, gitCwd: cwd, releaseWindows: resolveReleaseTagWindows({ cwd }), dependencyUpdates: false,
  }, "2026.12.4");
  assert.equal(legacy.markdown, working);
  const projection = run("--stdout");
  assert.equal(projection.status, 0, projection.stderr);
  assert.match(projection.stdout, /\(released-delivery\) \(released-mirror\)/u);
  const preview = run("--output=CHANGELOG.md", "--stdout");
  assert.equal(preview.status, 0, preview.stderr);
  assert.equal(readFileSync(output, "utf8"), working, "stdout must leave the file to the caller");
  writeFileSync(output, preview.stdout);
  const checked = run("--output=CHANGELOG.md", "--check");
  assert.equal(checked.status, 0, checked.stderr);
  assert.equal(preview.stdout, published);
  const written = run("--output=CHANGELOG.md");
  assert.equal(written.status, 0, written.stderr);
  assert.equal(readFileSync(output, "utf8"), published);
});

const TITLE = "# Changelog\n\n";
const PRIOR_RELEASE = "2026.11.18";
const PRIOR_HEADING = `## ${PRIOR_RELEASE} - 2026-11-18`;

/** Publish a changelog, then record a close pinned to its already-tagged release. */
async function fixtureWithOmittedClose(t: TestContext) {
  const f = await fixture(t);
  const published = TITLE + HEADING + "\n\n- Ship the published fix (released-published-fix)\n";
  await close(f.pmRoot, "released-published-fix", "Ship the published fix", "2026-11-19T09:00:00Z", { release: RELEASE });
  writeFileSync(f.output, published);
  f.commit(CUT, true);
  f.git("tag", "--no-sign", `v${RELEASE}`);
  await close(f.pmRoot, "released-late-pin", "Ship the late fix", "2026-11-20T08:00:00Z", { release: `v${RELEASE}` });
  return { f, published };
}

test("#517 omission checks keep the default bytes and report the same refusal on every surface", async t => {
  const { f, published } = await fixtureWithOmittedClose(t);
  const cli = resolve("dist/cli.js");
  const host = resolve("node_modules/@unbrained/pm-cli/dist/cli.js");
  const shared = ["--all-release-tags", "--no-verify-remote-release-tags",
    "--no-dependency-updates", "--mode=replace", "--output=CHANGELOG.md", "--status=closed"];
  const trackerArgs = ["--pm-root=.agents/pm", "--respect-item-release", "--pm-bin", resolve("node_modules/.bin/pm")];
  /** Invoke the compiled standalone binary under the same flags as the host. */
  const standalone = (...flags: string[]) => runNodeFixture([cli, ...shared, ...trackerArgs, ...flags], f.cwd, fixtureEnvironment());
  /** Invoke the installed host using its native success and failure encoding. */
  const hosted = (format: string, ...flags: string[]) => runNodeFixture([host, "--path", f.pmRoot,
    "--output-format", format, "changelog", "generate", ...shared, ...flags], f.cwd, fixtureEnvironment());

  await t.test("default standalone JSON golden", () => {
    const warning = 'closed_item_omitted: "released-late-pin" appears in no section because release "2026.11.19" keeps its published section. Check its release assignment.';
    const result = standalone("--check", "--json");
    const expected = { output: f.output, mode: "replace", action: "unchanged", changed: false,
      itemCount: 2, warnings: [warning], excluded_non_change_count: 0, bytes: 91, check: true,
      rendering_version: "2026.12.26", previous_rendering_version: "2026.12.22",
      published_section_omitted_items: [{ version: "2026.11.19", ids: ["released-late-pin"] }] };
    assert.deepEqual([result.status, result.stdout, result.stderr],
      [0, JSON.stringify(expected) + "\n", `Warning: ${warning}\n`]);
  });

  await close(f.pmRoot, "released-next-pin", "Ship another late fix", "2026-11-20T09:00:00Z", { release: RELEASE });
  const options = { ...await afterCutOptions(f), respectItemRelease: true };
  const advisory = writeChangelog({ ...options, check: true });
  assert.equal(advisory.changed, false);
  const warnings = advisory.warnings!;
  assert.deepEqual(warnings.map(warning => warning.split('"')[1]).sort(), ["released-late-pin", "released-next-pin"]);
  assert.ok(warnings.every(warning => warning.includes('release "2026.11.19"')));
  const expected = { code: "closed_item_omitted", exit_code: 1, message: warnings.join("\n"), warnings,
    published_section_omitted_items: advisory.publishedSectionOmittedItems };
  installBuiltExtension(f.pmRoot);

  for (const [name, generate] of [
    ["SDK writeChangelog", writeChangelog],
    ["SDK createChangelog", createChangelog],
    ["SDK generateChangelog", generateChangelog],
  ] as const) {
    await t.test(name, () => {
      assert.throws(() => generate({ ...options, check: true, failOnOmitted: true }), (error: unknown) => {
        assert.ok(error instanceof ChangelogOmissionError);
        assert.equal(error.code, expected.code);
        assert.deepEqual(error.receipt, expected);
        return true;
      });
    });
  }
  await t.test("registered generate handler", async () => {
    const { commands } = await activateChangelog();
    const failure = await runRegisteredCommandForTest(commands, {
      command: "changelog generate", pmRoot: f.pmRoot,
      options: { check: true, "fail-on-omitted": true, output: f.output, mode: "replace", "all-release-tags": true,
        "no-dependency-updates": true, "no-verify-remote-release-tags": true },
    });
    assert.deepEqual(failure.result, expected);
  });
  for (const [name, invoke, json, channel] of [
    ["standalone default encoding", (flag: string) => standalone(flag, "--fail-on-omitted"), true, "stderr"],
    ["standalone JSON", (flag: string) => standalone(flag, "--fail-on-omitted", "--json"), true, "stderr"],
    ["hosted JSON", (flag: string) => hosted("json", flag, "--fail-on-omitted"), true, "stdout"],
    ["hosted TOON", (flag: string) => hosted("toon", flag, "--fail-on-omitted"), false, "stdout"],
  ] as const) {
    await t.test(name, () => {
      for (const flag of ["--check", "--check-pending", "--check-preview"]) {
        const result = invoke(flag);
        assert.equal(result.status, 1, result.stdout || result.stderr);
        assert.deepEqual(decodeReport(result[channel], json), expected);
      }
    });
  }
  await t.test("repository changelog wrapper", () => {
    const result = runNodeFixture([resolve("scripts/project-changelog.ts"), ...shared, ...trackerArgs,
      "--release-version=" + RELEASE, "--title=Changelog", "--check", "--fail-on-omitted", "--json"], f.cwd, fixtureEnvironment());
    assert.equal(result.status, 1, result.stdout || result.stderr);
    assert.deepEqual(decodeReport(result.stderr, true), expected);
  });
  assert.equal(readFileSync(f.output, "utf8"), published);
});

test("#517 omission policy rejects unsupported modes before writes and passes with nothing omitted", async t => {
  const { cwd, root } = await trackerFixture(t, "pm-omission-check-", "omissions");
  const output = join(cwd, "CHANGELOG.md");
  await close(root, "visible-closed", "Ship a visible fix", "2026-11-19T09:00:00Z");
  const { items } = await listAllComplete({ includeBody: true }, { pmRoot: root });
  const options = { items, output, gitCwd: cwd, failOnOmitted: true };
  const invalid = { code: "fail_on_omitted_requires_check" };
  assert.throws(() => writeChangelog(options), invalid);
  assert.throws(() => createChangelog(options), invalid);
  assert.throws(() => createChangelog({ ...options, check: true }, () => {}), invalid);
  assert.throws(() => writeChangelog({ ...options, check: true }, PREVIOUS_RENDERING_VERSION), invalid);

  installBuiltExtension(root);
  const cli = [resolve("dist/cli.js"), "--pm-root=.agents/pm", "--pm-bin", resolve("node_modules/.bin/pm")];
  const host = [resolve("node_modules/@unbrained/pm-cli/dist/cli.js"), "--path", root, "--output-format", "json", "changelog", "generate"];
  const unsupportedModes = [[], ["--check", "--summary"], ["--check", "--stdout"]];
  for (const [entry, channel, modes] of [
    [cli, "stderr", unsupportedModes],
    [host, "stdout", unsupportedModes],
    [[cli[0]!, "audit", ...cli.slice(1)], "stderr", [["--check"]]],
    [[...host.slice(0, -1), "audit"], "stdout", [["--check"]]],
  ] as const) {
    for (const flags of modes) {
      const result = runNodeFixture([...entry, "--fail-on-omitted", ...flags], cwd, fixtureEnvironment());
      const receipt = JSON.parse(result[channel]);
      assert.equal(receipt.code, invalid.code);
      assert.equal(result.status, receipt.exit_code);
      assert.notEqual(result.status, 0);
    }
  }
  assert.equal(existsSync(output), false);
  const existing = writeChangelog({ items, output, gitCwd: cwd });
  const checked = writeChangelog({ ...options, checkPending: true });
  assert.equal(checked.changed, false);
  assert.equal(checked.warnings, undefined);
  assert.equal(createChangelog({ ...options, check: true }).markdown, existing.markdown);
  const pass = runNodeFixture([...cli, "--check", "--fail-on-omitted"], cwd, fixtureEnvironment());
  assert.equal(pass.status, 0, pass.stderr);
  assert.equal(readFileSync(output, "utf8"), existing.markdown);
});

test("#471 warns when pinning a late close removes it from every changelog section", async (t) => {
  const { pmRoot, output, git, commit, run } = await fixture(t);
  const published = TITLE + HEADING + "\n\n- Ship the published fix (released-published-fix)\n";
  await close(pmRoot, "released-published-fix", "Ship the published fix", "2026-11-19T09:00:00Z", { release: RELEASE });
  writeFileSync(output, published);
  commit(CUT, true);
  git("tag", "--no-sign", `v${RELEASE}`);
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-11-20T08:00:00Z") });
  await close(pmRoot, "released-late-pin", "Ship the late fix", "2026-11-19T10:00:00Z");
  const args = ["--output=CHANGELOG.md", "--status=closed", "--json"];
  const unpinned = run(...args);
  assert.equal(unpinned.status, 0, unpinned.stderr);
  const expectedUnpinned = readFileSync(output, "utf8");
  assert.match(expectedUnpinned, /## Unreleased[^]*\(released-late-pin\)/u);
  assert.ok(expectedUnpinned.endsWith(published.slice(TITLE.length)));
  assert.equal(JSON.parse(unpinned.stdout).warnings, undefined);

  await runUpdate("released-late-pin", { release: `v${RELEASE}` }, { path: pmRoot });
  const pinned = run(...args);
  assert.equal(pinned.status, 0, pinned.stderr);
  assert.equal(readFileSync(output, "utf8"), published);
  const receipt = JSON.parse(pinned.stdout);
  assert.equal(receipt.check, false);
  const warning = /closed_item_omitted: .*released-late-pin.*2026\.11\.19.*published/u;
  for (const flags of [["--stdout"], ["--check"], ["--check-pending"]]) {
    const checked = run(...args, ...flags);
    assert.equal(checked.status, 0, checked.stderr);
    assert.equal(readFileSync(output, "utf8"), published);
    assert.equal(JSON.parse(checked.stdout).changed, false);
    assert.match(checked.stderr, warning);
    assert.deepEqual(JSON.parse(checked.stdout).warnings, receipt.warnings);
  }

  await runUpdate("released-late-pin", { unset: ["release"] }, { path: pmRoot });
  const cleared = run(...args);
  assert.equal(cleared.status, 0, cleared.stderr);
  assert.equal(readFileSync(output, "utf8"), expectedUnpinned);
  assert.equal(JSON.parse(cleared.stdout).warnings, undefined);

  assert.match(pinned.stderr, warning);
  assert.equal(receipt.warnings.length, 1);
  assert.match(receipt.warnings[0], warning);
});

test("#471 reports omissions in installed pm JSON and TOON file receipts and exports", async (t) => {
  const { f, published } = await fixtureWithOmittedClose(t);
  installBuiltExtension(f.pmRoot);

  const expected = /closed_item_omitted: .*released-late-pin.*2026\.11\.19.*published/u;
  const host = resolve("node_modules/@unbrained/pm-cli/dist/cli.js");
  /** Read the real installed extension receipt using the selected host encoding. */
  const invoke = (json: boolean, ...args: string[]) => {
    const result = runNodeFixture([host, "--path", f.pmRoot, "--output-format", json ? "json" : "toon",
      "changelog", ...args], f.cwd, fixtureEnvironment());
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, expected);
    const receipt = decodeReport(result.stdout, json) as { warnings: string[]; changelog?: string; markdown?: string; changed?: boolean };
    assert.equal(receipt.warnings.length, 1);
    assert.match(receipt.warnings[0]!, expected);
    return receipt;
  };
  for (const json of [true, false]) {
    const args = ["generate", "--all-release-tags", "--no-verify-remote-release-tags",
      "--no-dependency-updates", "--mode=replace", "--output=CHANGELOG.md"];
    assert.equal(invoke(json, ...args, "--check-preview").changelog, published);
    assert.equal(invoke(json, ...args, "--check").changed, false);
  }
  const args = ["export", "--release-version", RELEASE, "--until-release-tag", "--respect-item-release", "--no-dependency-updates"];
  assert.equal(invoke(true, ...args, "--format=json").markdown, published);
  assert.equal(invoke(false, ...args).changelog, published);
  const staged = join(f.cwd, "export.json");
  const exported = invoke(true, ...args, "--format=json", "--output", staged);
  assert.deepEqual(JSON.parse(readFileSync(staged, "utf8")).warnings, exported.warnings);
  const { commands } = await activateChangelog();
  const errors: string[] = [];
  captureConsoleErrors(t, errors);
  /** Run the source extension over the same files as the installed host. */
  const generate = (flag: "check" | "check-preview") => runRegisteredCommandForTest(commands, {
    command: "changelog generate", pmRoot: f.pmRoot,
    options: { [flag]: true, output: f.output, mode: "replace", "all-release-tags": true, "no-verify-remote-release-tags": true },
  });
  for (const flag of ["check-preview", "check"] as const) {
    const { result } = await generate(flag);
    const receipt = result as { warnings: string[]; changed: boolean };
    assert.deepEqual(receipt.warnings, exported.warnings);
    assert.equal(receipt.changed, false);
  }
  const { result } = await runRegisteredCommandForTest(commands, {
    command: "changelog export", pmRoot: f.pmRoot,
    options: { "release-version": RELEASE, "until-release-tag": true, "respect-item-release": true, format: "json" },
  });
  assert.deepEqual(JSON.parse((result as { output: string }).output).warnings, exported.warnings);
  await runUpdate("released-late-pin", { unset: ["release"] }, { path: f.pmRoot });
  const cleared = (await generate("check-preview")).result as { warnings?: string[]; changelog: string };
  assert.equal(cleared.warnings, undefined);
  assert.match(cleared.changelog, /## Unreleased[^]*\(released-late-pin\)/u);
  assert.equal(errors.filter(line => expected.test(line)).length, 3);
  assert.equal(readFileSync(f.output, "utf8"), published);
});

test("#471 respects release scope and recognizes placements in corrected release bullets", async (t) => {
  const f = await fixture(t);
  const { output, git, commit } = f;
  const earlier = PRIOR_HEADING + "\n\n- First shipped entry\n";
  writeFileSync(output, TITLE + earlier);
  commit("2026-11-18T12:00:00Z", true);
  git("tag", "--no-sign", `v${PRIOR_RELEASE}`);
  const later = HEADING + "\n\n- Fixed [linked][tracker], ([inline](https://example.com/items/by-inline.toon)), (by-label) and [issue][].\n"
    + "- Fixed the linked delivery (linked-delivery) (linked-mirror).\n"
    + "- [Empty target]() and `(only-code)`.\n- > Quoted example (only-quote).\n\n"
    + "[tracker]: https://example.com/items/by-reference.toon\n"
    + "[tracker]: https://example.com/items/shadowed.toon\n"
    + "[issue]: https://github.com/example/project/issues/51\n"
    + "[unused]: https://example.com/items/unused.toon\n";
  const published = TITLE + later + "\n" + earlier;
  writeFileSync(output, published);
  commit(CUT, true);
  git("tag", "--no-sign", `v${RELEASE}`);
  const options = await afterCutOptions(f);
  const pinned = { title: "Pinned issue", status: "closed", release: `v${PRIOR_RELEASE}` };
  const items = ["by-reference", "by-inline", "by-label", "by-issue", "shadowed", "unused", "only-code", "only-quote"]
    .map(id => ({ ...pinned, id, tags: id === "by-issue" ? ["gh:example/project#51"] : [] }));
  items.push({ ...pinned, id: "excluded", tags: ["hidden"] }, { ...pinned, id: "open", status: "open", tags: [] });
  const linkedDelivery = { ...pinned, id: "linked-delivery", type: "Feature", tags: ["gh:example/project#52"] };
  const linkedMirror = { ...pinned, id: "linked-mirror", type: "Issue", author: "pm-github", github_number: 52,
    github_url: "https://github.com/example/project/issues/52", tags: linkedDelivery.tags,
    dependencies: [{ id: linkedDelivery.id, kind: "related" }] };
  const scope = { ...options, items: [...items, linkedDelivery, linkedMirror, { id: "no-window", title: "No available window", status: "closed" },
    { ...pinned, id: "duplicate", close_reason: "Duplicate" }], excludeTags: ["hidden"], includeStatuses: ["closed", "open"] };
  const expected = ["no-window", "only-code", "only-quote", "shadowed", "unused"];
  for (const mode of ["prepend", "replace"] as const) {
    const result = writeChangelog({ ...scope, mode, check: true });
    assert.equal(result.markdown, published);
    assert.equal(result.changed, false);
    assert.deepEqual(result.warnings?.map(w => w.split('"')[1]).sort(), expected);
    assert.match(result.warnings!.find(w => w.includes('"no-window"'))!, /no release window matched/u);
  }
  const withUnreleased = writeChangelog({ ...scope, checkPending: true, items: [...scope.items,
    { id: "next-release", title: "Upcoming work", status: "closed", completed_at: "2026-11-20T08:00:00Z" }] });
  assert.match(withUnreleased.markdown, /## Unreleased[^]*\(next-release\)/u);
  assert.deepEqual(withUnreleased.warnings?.map(w => w.split('"')[1]).sort(), expected);
  assert.equal(writeChangelog({ ...scope, sinceVersion: RELEASE, check: true }).warnings, undefined);
  const exportResult = createChangelogExport({ ...scope, version: PRIOR_RELEASE, releaseWindows: undefined,
    dependencyUntilRef: `v${PRIOR_RELEASE}` });
  assert.equal(exportResult.markdown, TITLE + earlier);
  assert.deepEqual(exportResult.warnings?.map(w => w.split('"')[1]).sort(),
    ["by-inline", "by-issue", "by-label", "by-reference", "linked-delivery", "linked-mirror", "only-code", "only-quote", "shadowed", "unused"]);
});

test("#471 counts formatted and nested links in published bullets", async (t) => {
  const f = await fixture(t);
  const document = TITLE + HEADING + "\n\n"
    + "- Fixed **[item][tracker]**.\n"
    + "- Fixed *[item](https://example.com/issues/italic.toon)*.\n"
    + "- Fixed ~~**[item][struck]**~~.\n"
    + "- Follow-up notes\n  - **[*item*](https://example.com/issues/nested.toon)**\n"
    + "- > See **[item][quoted]**.\n"
    + "- Example `[item](https://example.com/issues/code.toon)`.\n\n"
    + "[tracker]: https://example.com/issues/bold.toon\n"
    + "[struck]: https://example.com/issues/struck.toon\n"
    + "[quoted]: https://example.com/issues/quoted.toon\n";
  writeFileSync(f.output, document);
  f.commit(CUT, true);
  f.git("tag", "--no-sign", `v${RELEASE}`);
  const options = await afterCutOptions(f);
  const items = ["bold", "italic", "struck", "nested", "quoted", "code", "unlisted"]
    .map(id => ({ id, title: id, status: "closed", release: RELEASE }));
  for (const result of [writeChangelog({ ...options, items, check: true }), createChangelogExport({ ...options, items })]) {
    assert.equal(result.markdown, document);
    assert.deepEqual(result.warnings?.map(w => w.split('"')[1]).sort(), ["code", "unlisted"]);
  }
});

test("#471 counts preamble-defined references and ignores preamble or appendix lists", async (t) => {
  const f = await fixture(t);
  const document = TITLE + "- Example (unlisted)\n\n[tracker]: https://example.com/issues/by-link.toon\n\n"
    + HEADING + "\n\n- Fixed [linked][tracker].\n\n# Appendix\n\n- Example (unlisted)\n";
  writeFileSync(f.output, document);
  f.commit(CUT, true);
  f.git("tag", "--no-sign", `v${RELEASE}`);
  const options = { ...await afterCutOptions(f), changelogPath: f.output, mode: "prepend" as const };
  const items = ["by-link", "unlisted"].map(id => ({ id, title: id, status: "closed", release: RELEASE }));
  const result = writeChangelog({ ...options, items, check: true });
  assert.equal(result.markdown, document);
  assert.deepEqual(result.warnings?.map(w => w.split('"')[1]), ["unlisted"]);
});

for (const scenario of [
  {
    name: "falls back when a tagged guide is defined in the preamble",
    tagged: TITLE + "[guide]: /shipped\n\n" + HEADING + "\n\n- Read [guide].\n",
    inherited: HEADING + "\n\n- Read the guide.\n",
  },
  {
    name: "falls back for two tags sharing a guide label with different URLs",
    priorTag: TITLE + "[guide]: /v1\n\n" + PRIOR_HEADING + "\n\n- Read the [first guide][guide].\n",
    tagged: TITLE + "[guide]: /v2\n\n" + HEADING + "\n\n- Read the [second guide][guide].\n",
    inherited: HEADING + "\n\n- Read the [second guide](/v2).\n\n" + PRIOR_HEADING + "\n\n- Read the [first guide](/v1).\n",
  },
  {
    name: "replaces an edited guide without moving its definition to the preamble",
    tagged: TITLE + HEADING + "\n\n- Read [guide].\n\n[guide]: /shipped\n",
    edited: HEADING + "\n\n- Edited [guide].\n\n[guide]: /edited\n",
  },
  {
    name: "restores a self-contained tagged block byte-for-byte",
    tagged: TITLE + HEADING + "\n\n- Read [guide] and see ![label][diagram].  \n  More context.[^note]\n\n"
      + "[guide]: </shipped> \"Published guide\"\n[diagram]: /picture.svg\n\n[^note]: A published footnote.\n",
    edited: HEADING + "\n\n- Edited inline link and footnote.\n",
  },
  {
    name: "falls back for a reference image defined in a different block",
    tagged: TITLE + HEADING + "\n\n- See ![picture][diagram].\n\n# Appendix\n\n[diagram]: /picture.svg\n",
    inherited: HEADING + "\n\n- See the diagram at its original location.\n",
  },
  {
    name: "falls back for a footnote defined in a different block",
    tagged: TITLE + HEADING + "\n\n- Read the note.[^note]\n\n# Appendix\n\n[^note]: A published footnote.\n",
    inherited: HEADING + "\n\n- Read the note in place.\n",
  },
  {
    name: "generates a release if its tag needs an outside definition and there is no inherited block",
    tagged: TITLE + "[guide]: /shipped\n\n" + HEADING + "\n\n- Read [guide].\n",
    inherited: "",
  },
]) {
  test(scenario.name, async (t) => {
    const f = await fixture(t);
    const { pmRoot, output, git, commit } = f;
    if (scenario.priorTag) {
      await close(pmRoot, "prior-guide", "Ship an earlier guide", "2026-11-18T10:00:00Z", { release: PRIOR_RELEASE });
      writeFileSync(output, scenario.priorTag);
      commit("2026-11-18T12:00:00Z", true);
      git("tag", "--no-sign", `v${PRIOR_RELEASE}`);
    }
    await close(pmRoot, "published-guide", "Ship a guide", "2026-11-19T10:00:00Z", { release: RELEASE });
    writeFileSync(output, scenario.tagged);
    commit(CUT, true);
    git("tag", "--no-sign", `v${RELEASE}`);
    const before = TITLE + (scenario.inherited ?? scenario.edited);
    writeFileSync(output, before);
    const options = await afterCutOptions(f);
    for (const mode of ["replace", "prepend"] as const) {
      writeFileSync(output, before);
      const opts = { ...options, mode };
      const preview = writeChangelog({ ...opts, checkPending: true });
      assert.equal(readFileSync(output, "utf8"), before, "preview is read-only");
      const written = writeChangelog(opts);
      assert.equal(written.markdown, preview.markdown, `${mode} preview and write agree`);
      const checked = writeChangelog({ ...opts, checkPending: true });
      assert.equal(checked.changed, false, `${mode} converges after writing`);
      assert.equal(checked.referenceDrift, undefined);
      assert.equal(checked.markdown, written.markdown);
      if (scenario.inherited === "") {
        assert.match(written.markdown, /Ship a guide/u);
        assert.doesNotMatch(written.markdown, /\[guide\]/u);
      } else {
        const expected = scenario.inherited === undefined ? scenario.tagged : TITLE + scenario.inherited;
        assert.equal(written.markdown, expected, `${mode} selects the expected release bytes without copying definitions`);
      }
    }
  });
}

test("the previous renderer can recover a self-contained tag without an inherited block", async (t) => {
  const f = await fixture(t);
  const { pmRoot, output, git, commit } = f;
  await close(pmRoot, "published-guide", "Ship a guide", "2026-11-19T10:00:00Z", { release: RELEASE });
  const published = TITLE + HEADING + "\n\n- Read [guide].\n\n[guide]: /shipped\n";
  writeFileSync(output, published);
  commit(CUT, true);
  git("tag", "--no-sign", `v${RELEASE}`);
  writeFileSync(output, TITLE);
  const options = await afterCutOptions(f);
  assert.equal(writeChangelog(options, PREVIOUS_RENDERING_VERSION).markdown, published);
  assert.equal(writeChangelog({ ...options, checkPending: true }, PREVIOUS_RENDERING_VERSION).changed, false);
});

test("a committed preamble that shadows a self-contained tag's destination is reported as manual reference drift", async (t) => {
  const f = await fixture(t);
  await close(f.pmRoot, "published-guide", "Ship a guide", "2026-11-19T10:00:00Z", { release: RELEASE });
  const block = HEADING + "\n\n- Read [guide].\n\n[guide]: /shipped\n";
  writeFileSync(f.output, TITLE + block);
  f.commit(CUT, true);
  f.git("tag", "--no-sign", `v${RELEASE}`);
  // Markdown keeps the first definition of a label, so this preamble line moves the tagged link to /elsewhere.
  const shadowed = TITLE + "[guide]: /elsewhere\n\n" + block;
  writeFileSync(f.output, shadowed);
  const options = await afterCutOptions(f);

  const checked = writeChangelog({ ...options, mode: "replace", checkPending: true });
  assert.deepEqual(checked.referenceDrift, [HEADING.slice("## ".length)]);
  assert.equal(checked.changed, true);
  const { classification, message, guidance } = describeCheckDrift(shadowed, checked.markdown, { ...options, mode: "replace", checkPending: true },
    {}, ["pm-changelog"], undefined, checked.referenceDrift);
  assert.equal(classification, "tracker_changed");
  assert.equal(guidance, undefined, "regeneration cannot repair a shadowed destination");
  assert.match(message, /Preamble reference definitions change published release link destinations\./u);
  assert.match(message, /Remedy: Manual repair required\./u);
});

test("closeout rewrites a generated tagged block when a reopened issue gains an upstream marker", async (t) => {
  const { pmRoot, output, git, commit, run } = await fixture(t);
  await close(pmRoot, "package-delivery", "Fix package behavior", "2026-11-19T10:00:00Z", { release: RELEASE });
  await close(pmRoot, "host-mitigation", "Mitigate an upstream behavior", "2026-11-19T10:00:00Z");
  commit(CUT, false);
  git("tag", "--no-sign", `v${RELEASE}`);
  const flags = ["--output=CHANGELOG.md", "--exclude-tag=upstream", "--no-pending-release"];
  const first = run(...flags);
  assert.equal(first.status, 0, first.stderr);
  assert.match(readFileSync(output, "utf8"), /host-mitigation/);
  // The consumer's current-item reader assigns the upstream release marker
  // before replay, so the tag's old closed row is no longer selected.
  await runUpdate("host-mitigation", { status: "open", addTags: ["upstream"], release: "upstream" }, { path: pmRoot });
  const refreshed = run(...flags);
  assert.equal(refreshed.status, 0, refreshed.stderr);
  assert.doesNotMatch(readFileSync(output, "utf8"), /host-mitigation/);
  assert.match(readFileSync(output, "utf8"), /package-delivery/);
  const check = run(...flags, "--check");
  assert.equal(check.status, 0, check.stderr);
});

test("write then strict check converges for generated trackers and tag sets", async (t) => {
  const { cwd, pmRoot, output, git, commit } = await fixture(t);
  let seed = 0x451cafe;
  const next = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) >>> 8;
  for (let day = 1; day <= 6; day++) {
    const version = `2026.11.${day}`;
    await close(pmRoot, `delivery-${day}`, `Fix package behavior ${next()}`, `2026-11-0${day}T08:00:00Z`, { release: version });
    const { items } = await listAllComplete({ includeBody: true }, { pmRoot });
    const flags = { items, output, gitCwd: cwd, dependencyUpdates: false, includeEmpty: Boolean(next() & 1) };
    writeChangelog({ ...flags, version, date: `2026-11-0${day}` });
    commit(`2026-11-0${day}T12:00:00Z`, day % 2 === 0);
    git("tag", "--no-sign", `v${version}`);
    const releaseWindows = resolveReleaseTagWindows({ cwd });
    for (const mode of ["replace", "prepend"] as const) {
      const opts = { ...flags, mode, releaseWindows };
      const written = writeChangelog(opts);
      const verified = writeChangelog({ ...opts, checkPending: true });
      assert.equal(verified.changed, false, `${version}, ${mode}, ${releaseWindows.length} windows`);
      assert.equal(verified.markdown, written.markdown);
      assert.equal(readFileSync(output, "utf8"), written.markdown);
    }
  }
});

test("full-file link checks validate the retained tag before writing or emitting anything", async (t) => {
  const f = await fixture(t);
  const { item } = await close(f.pmRoot, "linked-guide", "Ship a guide", "2026-11-19T10:00:00Z", { release: RELEASE });
  const base = "https://example.invalid/items";
  const working = TITLE + "Working file.\n";
  const flags = ["--output=CHANGELOG.md", "--check-links", `--item-url-base=${base}`];
  for (const exists of [false, true]) {
    const target = exists ? item.id : "absent-preview-item";
    const published = TITLE + HEADING + `\n\n- Read [the guide](${base}/issues/${target}.toon).\n`;
    writeFileSync(f.output, published);
    f.commit(CUT, true);
    f.git("tag", "--no-sign", "-f", `v${RELEASE}`);
    writeFileSync(f.output, working);
    for (const outputArgs of [["--stdout"], ["--stdout", "--json"], ["--check-preview", "--mode=prepend"], ["--check"], []]) {
      const result = f.run(...flags, ...outputArgs);
      const isWrite = outputArgs.length === 0;
      if (exists) {
        const checking = outputArgs.includes("--check");
        assert.equal(result.status, checking ? 1 : 0, result.stderr);
        assert.doesNotMatch(result.stderr, /no tracker file/u);
        if (outputArgs.includes("--json")) assert.equal(JSON.parse(result.stdout).markdown, published);
        else if (!checking && !isWrite) assert.match(result.stdout, /Read \[the guide\]/u);
      } else {
        assert.equal(result.status, 1, result.stdout);
        assert.match(result.stderr, /no tracker file.*absent-preview-item|absent-preview-item.*no tracker file/su);
        assert.equal(result.stdout, "");
      }
      assert.equal(readFileSync(f.output, "utf8"), exists && isWrite ? published : working);
    }
  }
});

for (const source of ["inherited", "tracker", "tag"] as const) {
  test(`project regeneration advice matches the ${source} release source`, async (t) => {
    const f = await fixture(t);
    writeFileSync(join(f.cwd, "package.json"), JSON.stringify({ name: "release-fixture", version: RELEASE }));
    await close(f.pmRoot, "corrected-history", "Old title", "2026-11-19T10:00:00Z", { release: RELEASE });
    const inherited = TITLE + HEADING + "\n\n- Published title.\n";
    const outsideReference = TITLE + "[guide]: /outside\n\n" + HEADING + "\n\n- Read [guide].\n";
    if (source !== "inherited") writeFileSync(f.output, source === "tag" ? inherited : outsideReference);
    f.commit(CUT, source !== "inherited");
    f.git("tag", "--no-sign", `v${RELEASE}`);
    await runUpdate("corrected-history", { title: "Corrected title" }, { path: f.pmRoot });
    if (source === "inherited") writeFileSync(f.output, inherited);
    if (source === "tracker") writeFileSync(f.output, TITLE);
    f.commit("2026-11-20T09:00:00Z", true);

    const result = runNodeFixture([resolve("scripts/project-changelog.ts"), "--no-dependency-updates", "--pm-bin", resolve("node_modules/.bin/pm")],
      f.cwd, fixtureEnvironment());
    assert.equal(result.status, 0, result.stderr);
    const markdown = readFileSync(f.output, "utf8");
    assert.match(markdown, source === "tracker" ? /Corrected title/u : /Published title/u);
    assert.match(markdown, /when neither committed source supplies a usable section/u);
    if (source === "tracker") assert.match(markdown, /self-contained section from the release tag takes precedence/u);
  });
}

test("inherited links keep their committed destinations in prepend checks", async (t) => {
  const f = await fixture(t);
  await close(f.pmRoot, "published-guide", "Ship a guide", "2026-11-19T10:00:00Z", { release: RELEASE });
  const document = (destination: string) => TITLE + `[guide]: /${destination}\n\n` + HEADING + "\n\n- Read [guide].\n";
  writeFileSync(f.output, document("tag"));
  f.commit(CUT, true);
  f.git("tag", "--no-sign", `v${RELEASE}`);
  const inherited = document("published");
  writeFileSync(f.output, inherited);
  const options = { ...await afterCutOptions(f), mode: "prepend" as const };
  assert.equal(writeChangelog(options).markdown, inherited);
  assert.equal(writeChangelog({ ...options, checkPending: true }).changed, false);
  const edited = document("edited");
  writeFileSync(f.output, edited);
  const checked = writeChangelog({ ...options, check: true });
  assert.equal(checked.changed, true);
  assert.deepEqual(checked.referenceDrift, [HEADING.slice(3)]);
  assert.equal(readFileSync(f.output, "utf8"), edited);
  const cli = f.run("--mode=prepend", "--check", "--json");
  assert.equal(cli.status, 1, cli.stderr);
  const receipt = JSON.parse(cli.stdout);
  assert.deepEqual(receipt.drift.affected_sections, [HEADING.slice(3)]);
  assert.match(receipt.message, /Preamble reference definitions change published release link destinations/u);
  assert.equal(receipt.regeneration_command, undefined);
});

test("replace reconstructs a release when both committed sections use outside definitions", async (t) => {
  const f = await fixture(t);
  await close(f.pmRoot, "published-guide", "Reconstructed guide", "2026-11-19T10:00:00Z", { release: RELEASE });
  const block = HEADING + "\n\n- Read [guide] and see ![image][diagram].[^note]\n";
  const preamble = (source: string) => TITLE + `[guide]: /${source}\n[diagram]: /${source}.png\n\n[^note]: ${source} footnote.\n\n`;
  writeFileSync(f.output, preamble("tag") + block);
  f.commit(CUT, true);
  f.git("tag", "--no-sign", `v${RELEASE}`);
  const inherited = preamble("inherited") + block;
  writeFileSync(f.output, inherited);
  const options = await afterCutOptions(f);
  assert.equal(writeChangelog({ ...options, mode: "prepend" }).markdown, inherited);
  assert.equal(writeChangelog({ ...options, mode: "prepend", checkPending: true }).changed, false);
  const legacy = writeChangelog({ ...options, mode: "replace", check: true }, "2026.12.11-1");
  assert.match(legacy.markdown, /Read \[guide\]/u, "the 2026.12.11-1 renderer remains available for diagnostics");
  assert.doesNotMatch(legacy.markdown, /\[guide\]:/u);
  const exported = createChangelogExport(options);
  const written = writeChangelog({ ...options, mode: "replace" });
  assert.match(written.markdown, /Reconstructed guide/u);
  assert.equal(exported.markdown, written.markdown);
  assert.doesNotMatch(written.markdown, /\[guide\]|\[diagram\]|\[\^note\]/u);
  const checked = writeChangelog({ ...options, mode: "replace", checkPending: true });
  assert.equal(checked.changed, false);
  assert.equal(checked.markdown, written.markdown);
});

test("a released section keeps the correction that a later release tag published (#472)", async (t) => {
  const f = await fixture(t);
  const { pmRoot, output, git, commit, run } = f;
  await close(pmRoot, "first-shipped", "Ship the first fix", "2026-11-18T08:00:00Z", { release: PRIOR_RELEASE });
  writeFileSync(output, TITLE + PRIOR_HEADING + "\n\n### Fixed\n\n- Ship the first fix (first-shipped)\n");
  commit("2026-11-18T12:00:00Z", true);
  git("tag", "--no-sign", `v${PRIOR_RELEASE}`);
  // The prior release shipped this change, but it was recorded after that tag.
  // The next release's changelog corrects the prior section to list it.
  await close(pmRoot, "recorded-late", "Ship the late-recorded fix", "2026-11-18T09:00:00Z", { release: PRIOR_RELEASE });
  await close(pmRoot, "second-shipped", "Ship the second fix", "2026-11-19T10:00:00Z", { release: RELEASE });
  const corrected = TITLE + HEADING + "\n\n### Fixed\n\n- Ship the second fix (second-shipped)\n\n" + PRIOR_HEADING
    + "\n\n### Fixed\n\n- Ship the first fix (first-shipped)\n- Ship the late-recorded fix (recorded-late)\n";
  writeFileSync(output, corrected);
  commit(CUT, true);
  git("tag", "--no-sign", `v${RELEASE}`);
  // Columned tag listings must not hide which tags contain the release.
  git("config", "column.tag", "always");
  const columns = process.env.COLUMNS;
  process.env.COLUMNS = "20";
  t.after(() => { if (columns === undefined) delete process.env.COLUMNS; else process.env.COLUMNS = columns; });
  // A later branch edit to the released section is not published, so it is still replaced (#431).
  const edited = corrected.replace("- Ship the first fix (first-shipped)", "- Ship the first fix, edited on the branch (first-shipped)");
  writeFileSync(output, edited);
  const options = await afterCutOptions(f);

  for (const mode of ["replace", "prepend"] as const) {
    writeFileSync(output, edited);
    const written = writeChangelog({ ...options, mode });
    assert.equal(written.markdown, corrected, `${mode} takes each released section from the newest release tag`);
    assert.equal(writeChangelog({ ...options, mode, checkPending: true }).changed, false, `${mode} check accepts the written file`);
  }
  // 2026.12.12-1 copied each section from its own tag, so the corrected entry was listed nowhere.
  writeFileSync(output, edited);
  const legacy = writeChangelog({ ...options, mode: "replace" }, "2026.12.12-1").markdown;
  assert.doesNotMatch(legacy, /recorded-late/u);
  assert.match(legacy, /second-shipped/u);
  const checked = writeChangelog({ ...options, mode: "replace", checkPending: true });
  assert.equal(checked.changed, true);
  const drift = describeCheckDrift(legacy, checked.markdown, { ...options, mode: "replace", checkPending: true }, {}, ["pm-changelog"]);
  assert.equal(drift.classification, "rendering_changed", "a file the previous generator wrote is a one-time regeneration");
  assert.equal(drift.details.rendering_changed_in, "2026.12.13-1");
  assert.equal(drift.details.compared_rendering_version, "2026.12.12-1");

  // The standalone CLI writes and then checks the same bytes.
  const written = run("--output=CHANGELOG.md");
  assert.equal(written.status, 0, written.stderr);
  assert.equal(readFileSync(output, "utf8"), corrected);
  const cliCheck = run("--output=CHANGELOG.md", "--check");
  assert.equal(cliCheck.status, 0, cliCheck.stderr);
});

const OLDEST_RELEASE = "2026.11.17";
const OLDEST_HEADING = `## ${OLDEST_RELEASE} - 2026-11-17`;
const FIRST = OLDEST_HEADING + "\n\n- Ship the first fix (first-shipped)\n";
const SECOND = PRIOR_HEADING + "\n\n- Ship the second fix (second-shipped)\n";
const THIRD = HEADING + "\n\n- Ship the third fix (third-shipped)\n";

/** Record one item per release, plus any extra items, and cut the oldest release with only its own entry. */
async function threeReleases(t: TestContext, extra: (pmRoot: string) => Promise<unknown> = async () => undefined) {
  const f = await fixture(t);
  await close(f.pmRoot, "first-shipped", "Ship the first fix", "2026-11-17T08:00:00Z", { release: OLDEST_RELEASE });
  await extra(f.pmRoot);
  await close(f.pmRoot, "second-shipped", "Ship the second fix", "2026-11-18T08:00:00Z", { release: PRIOR_RELEASE });
  await close(f.pmRoot, "third-shipped", "Ship the third fix", "2026-11-19T08:00:00Z", { release: RELEASE });
  writeFileSync(f.output, TITLE + FIRST);
  f.commit("2026-11-17T12:00:00Z", true);
  f.git("tag", "--no-sign", `v${OLDEST_RELEASE}`);
  return f;
}

/** Cut the prior release with its own section above the oldest one. */
function cutPrior(f: Awaited<ReturnType<typeof fixture>>): void {
  writeFileSync(f.output, TITLE + SECOND + "\n" + FIRST);
  f.commit("2026-11-18T12:00:00Z", true);
  f.git("tag", "--no-sign", `v${PRIOR_RELEASE}`);
}

/** Replace a working file holding the newest and oldest sections after the cut. */
async function replacedAfterCut(f: Awaited<ReturnType<typeof fixture>>): Promise<string> {
  const options = await afterCutOptions(f);
  writeFileSync(f.output, TITLE + THIRD + "\n" + FIRST);
  return writeChangelog({ ...options, mode: "replace" }).markdown;
}

/** Cut the newest release with the given changelog file. */
function cutNewest(f: Awaited<ReturnType<typeof fixture>>, markdown: string): void {
  writeFileSync(f.output, markdown);
  f.commit(CUT, true);
  f.git("tag", "--no-sign", `v${RELEASE}`);
}

test("a correction published by an intermediate tag survives a newest tag without a usable copy (#472)", async (t) => {
  for (const newestCopy of ["omitted", "outside-definition"] as const) {
    const f = await threeReleases(t, pmRoot =>
      close(pmRoot, "recorded-late", "Ship the late-recorded fix", "2026-11-17T09:00:00Z", { release: OLDEST_RELEASE }));
    const { output, git, commit } = f;
    const [first, second] = [FIRST, SECOND];
    const corrected = OLDEST_HEADING + "\n\n- Ship the first fix (first-shipped)\n- Ship the late-recorded fix (recorded-late)\n";
    writeFileSync(output, TITLE + second + "\n" + corrected);
    commit("2026-11-18T12:00:00Z", true);
    git("tag", "--no-sign", `v${PRIOR_RELEASE}`);
    const third = THIRD;
    // The newest tag either drops the oldest section or keeps it only with a link defined outside it.
    const newest = newestCopy === "omitted" ? TITLE + third + "\n" + second
      : TITLE + "[fix]: /fixes\n\n" + third + "\n" + second + "\n" + OLDEST_HEADING + "\n\n- Ship the [first fix][fix] (first-shipped)\n";
    writeFileSync(output, newest);
    commit(CUT, true);
    git("tag", "--no-sign", `v${RELEASE}`);
    writeFileSync(output, TITLE + third + "\n" + second + "\n" + first);
    const options = await afterCutOptions(f);
    for (const mode of ["replace", "prepend"] as const) {
      writeFileSync(output, TITLE + third + "\n" + second + "\n" + first);
      const written = writeChangelog({ ...options, mode });
      assert.equal(written.markdown, TITLE + third + "\n" + second + "\n" + corrected, `${newestCopy}, ${mode}`);
      assert.equal(writeChangelog({ ...options, mode, checkPending: true }).changed, false, `${newestCopy}, ${mode} converges`);
    }
  }
});

test("a tag that does not contain the release never supplies its section, even at the same commit time (#472)", async (t) => {
  const f = await fixture(t);
  const { pmRoot, output, git, commit } = f;
  await close(pmRoot, "second-shipped", "Ship the second fix", "2026-11-18T08:00:00Z", { release: PRIOR_RELEASE });
  await close(pmRoot, "third-shipped", "Ship the third fix", "2026-11-19T08:00:00Z", { release: RELEASE });
  const prepared = HEADING.replace(" - 2026-11-19", "") + "\n\nNo changes.\n";
  const second = PRIOR_HEADING + "\n\n- Ship the second fix (second-shipped)\n";
  // Both release commits share one timestamp, so window order alone cannot tell which came later.
  writeFileSync(output, TITLE + prepared + "\n" + second);
  commit(CUT, true);
  git("tag", "--no-sign", `v${PRIOR_RELEASE}`);
  const third = HEADING + "\n\n- Ship the third fix (third-shipped)\n";
  writeFileSync(output, TITLE + third + "\n" + second);
  commit(CUT, true);
  git("tag", "--no-sign", `v${RELEASE}`);
  const options = await afterCutOptions(f);
  for (const mode of ["replace", "prepend"] as const) {
    const written = writeChangelog({ ...options, mode });
    assert.match(written.markdown, /Ship the third fix \(third-shipped\)/u, mode);
    assert.doesNotMatch(written.markdown, /No changes\./u, mode);
    assert.equal(writeChangelog({ ...options, mode, checkPending: true }).changed, false, `${mode} converges`);
  }
});

test("the first copy of a repeated release heading in a tag is the one restored (#472)", async (t) => {
  const f = await fixture(t);
  const { pmRoot, output, git, commit } = f;
  await close(pmRoot, "kept-entry", "Keep me", "2026-11-19T08:00:00Z", { release: RELEASE });
  const published = TITLE + HEADING + "\n\n- Keep me. (kept-entry)\n\n" + `## [v${RELEASE}] - 2026-11-19` + "\n\nNo changes.\n";
  writeFileSync(output, published);
  commit(CUT, true);
  git("tag", "--no-sign", `v${RELEASE}`);
  writeFileSync(output, TITLE);
  const options = await afterCutOptions(f);
  const written = writeChangelog({ ...options, mode: "replace" });
  assert.match(written.markdown, /Keep me\. \(kept-entry\)/u);
  assert.equal(writeChangelog({ ...options, mode: "replace", checkPending: true }).changed, false);
});

test("a restored section that ended its tag's file without a blank line does not run into the next section (#472)", async (t) => {
  for (const end of ["", "\n"]) {
    const f = await threeReleases(t);
    const { output } = f;
    cutPrior(f);
    const corrected = PRIOR_HEADING + "\n\n- Ship the second fix, corrected (second-shipped)" + end;
    cutNewest(f, TITLE + THIRD + "\n" + corrected);
    const options = await afterCutOptions(f);
    for (const mode of ["replace", "prepend"] as const) {
      writeFileSync(output, TITLE + THIRD + "\n" + FIRST);
      const written = writeChangelog({ ...options, mode });
      assert.equal(written.markdown, TITLE + THIRD + "\n" + corrected.trimEnd() + "\n\n" + FIRST, `${JSON.stringify(end)}, ${mode}`);
      assert.equal(writeChangelog({ ...options, mode, checkPending: true }).changed, false, `${JSON.stringify(end)}, ${mode} converges`);
    }
  }
});

test("a later tag that shares the release's commit time still supplies its correction (#472)", async (t) => {
  const f = await fixture(t);
  const { pmRoot, output, git, commit } = f;
  await close(pmRoot, "recorded-late", "Ship the late-recorded fix", "2026-11-18T09:00:00Z", { release: PRIOR_RELEASE });
  await close(pmRoot, "third-shipped", "Ship the third fix", "2026-11-19T08:00:00Z", { release: RELEASE });
  await close(pmRoot, "second-shipped", "Ship the second fix", "2026-11-18T08:00:00Z", { release: PRIOR_RELEASE });
  writeFileSync(output, TITLE + SECOND);
  commit(CUT, true);
  git("tag", "--no-sign", `v${PRIOR_RELEASE}`);
  // Same commit time: window order alone may list the earlier release first.
  const corrected = PRIOR_HEADING + "\n\n- Ship the second fix (second-shipped)\n- Ship the late-recorded fix (recorded-late)\n";
  writeFileSync(output, TITLE + THIRD + "\n" + corrected);
  commit(CUT, true);
  git("tag", "--no-sign", `v${RELEASE}`);
  writeFileSync(output, TITLE + THIRD + "\n" + SECOND);
  const options = await afterCutOptions(f);
  for (const mode of ["replace", "prepend"] as const) {
    writeFileSync(output, TITLE + THIRD + "\n" + SECOND);
    const written = writeChangelog({ ...options, mode });
    assert.match(written.markdown, /Ship the late-recorded fix \(recorded-late\)/u, mode);
    assert.match(written.markdown, /Ship the third fix \(third-shipped\)/u, mode);
    assert.equal(writeChangelog({ ...options, mode, checkPending: true }).changed, false, `${mode} converges`);
  }
});

test("a newer copy that would hide the next release heading is skipped (#472)", async (t) => {
  for (const tail of ["~~~js\nconst corrected = true;\n", "<!-- note\n", "<pre>\n"]) {
    const f = await threeReleases(t);
    const { output } = f;
    cutPrior(f);
    cutNewest(f, TITLE + THIRD + "\n" + SECOND + "\n" + tail);
    const all = TITLE + THIRD + "\n" + SECOND + "\n" + FIRST;
    const options = await afterCutOptions(f);
    for (const mode of ["replace", "prepend"] as const) {
      writeFileSync(output, all);
      const written = writeChangelog({ ...options, mode });
      assert.equal(written.markdown, all, `${JSON.stringify(tail)}, ${mode} keeps the prior release's own copy`);
      assert.equal(writeChangelog({ ...options, mode, checkPending: true }).changed, false, `${JSON.stringify(tail)}, ${mode} converges`);
    }
  }
});

test("a descendant tag's correction outranks an earlier tag that shares its commit time (#472)", async (t) => {
  const f = await threeReleases(t, pmRoot =>
    close(pmRoot, "recorded-late", "Ship the late-recorded fix", "2026-11-17T09:00:00Z", { release: OLDEST_RELEASE }));
  const { output, git, commit } = f;
  writeFileSync(output, TITLE + SECOND + "\n" + FIRST);
  commit(CUT, true);
  git("tag", "--no-sign", `v${PRIOR_RELEASE}`);
  const corrected = FIRST + "- Ship the late-recorded fix (recorded-late)\n";
  writeFileSync(output, TITLE + THIRD + "\n" + SECOND + "\n" + corrected);
  commit(CUT, true);
  git("tag", "--no-sign", `v${RELEASE}`);
  const options = await afterCutOptions(f);
  // Equal commit times leave window order to the tag names, which can list the earlier release first.
  assert.deepEqual(options.releaseWindows.flatMap(window => window.releaseTag ?? []).slice(0, 2), [`v${PRIOR_RELEASE}`, `v${RELEASE}`]);
  for (const mode of ["replace", "prepend"] as const) {
    writeFileSync(output, TITLE + THIRD + "\n" + SECOND + "\n" + FIRST);
    const written = writeChangelog({ ...options, mode });
    assert.equal(written.markdown, TITLE + THIRD + "\n" + SECOND + "\n" + corrected, mode);
    assert.equal(writeChangelog({ ...options, mode, checkPending: true }).changed, false, `${mode} converges`);
  }
});

test("tags beside a diverged release never let its stale sibling supply a section (#472)", async (t) => {
  for (const beside of ["build tag", "later release"] as const) {
    const f = await threeReleases(t, pmRoot =>
      close(pmRoot, "recorded-late", "Ship the late-recorded fix", "2026-11-17T09:00:00Z", { release: OLDEST_RELEASE }));
    const { output, git, commit } = f;
    // The prior release branches off the oldest one and keeps its original copy.
    git("checkout", "-q", "-b", "side");
    cutPrior(f);
    git("checkout", "-q", "main");
    const corrected = FIRST + "- Ship the late-recorded fix (recorded-late)\n";
    cutNewest(f, TITLE + THIRD + "\n" + corrected);
    if (beside === "build tag") {
      git("tag", "--no-sign", "build-42");
    } else {
      // A later release that omits the section comes first but cannot supply it.
      writeFileSync(output, TITLE + "## 2026.11.20 - 2026-11-20\n\n- Ship the fourth fix (fourth-shipped)\n\n" + THIRD);
      commit("2026-11-20T06:00:00Z", true);
      git("tag", "--no-sign", "v2026.11.20");
    }
    git("-c", "commit.gpgsign=false", "merge", "-q", "--no-edit", "-s", "ours", "side");
    assert.ok((await replacedAfterCut(f)).endsWith("\n" + corrected), beside);
  }
});

test("a later tag without the section does not hand a correction to a stale sibling branch (#472)", async (t) => {
  const f = await threeReleases(t, pmRoot =>
    close(pmRoot, "recorded-late", "Ship the late-recorded fix", "2026-11-17T09:00:00Z", { release: OLDEST_RELEASE }));
  const { output, git, commit } = f;
  const corrected = FIRST + "- Ship the late-recorded fix (recorded-late)\n";
  writeFileSync(output, TITLE + SECOND + "\n" + corrected);
  commit(CUT, true);
  git("tag", "--no-sign", `v${PRIOR_RELEASE}`);
  // A sibling branch of the oldest release keeps the original copy.
  git("checkout", "-q", "-b", "side", `v${OLDEST_RELEASE}`);
  cutNewest(f, TITLE + THIRD + "\n" + FIRST);
  git("checkout", "-q", "main");
  // A later release on the corrected branch omits the section; all three share one commit time.
  writeFileSync(output, TITLE + "## 2026.11.20 - 2026-11-20\n\n- Ship the fourth fix (fourth-shipped)\n\n" + SECOND);
  commit(CUT, true);
  git("tag", "--no-sign", "v2026.11.20");
  git("-c", "commit.gpgsign=false", "merge", "-q", "--no-edit", "-s", "ours", "side");
  assert.ok((await replacedAfterCut(f)).endsWith("\n" + corrected));
});

test("duplicated or fully qualified SDK release windows select the same copies (#472)", async (t) => {
  const f = await threeReleases(t);
  cutPrior(f);
  const corrected = FIRST + "- Ship the first fix again (first-shipped)\n";
  cutNewest(f, TITLE + THIRD + "\n" + SECOND + "\n" + corrected);
  // HEAD lacks the correction, so only the tag can supply it.
  writeFileSync(f.output, TITLE + THIRD + "\n" + SECOND + "\n" + FIRST);
  const options = await afterCutOptions(f);
  const newest = options.releaseWindows.find(window => window.releaseTag === `v${RELEASE}`)!;
  writeFileSync(f.output, TITLE + THIRD + "\n" + SECOND + "\n" + FIRST);
  const once = writeChangelog({ ...options, mode: "replace" }).markdown;
  assert.ok(once.endsWith("\n" + corrected), once);
  writeFileSync(f.output, TITLE + THIRD + "\n" + SECOND + "\n" + FIRST);
  assert.equal(writeChangelog({ ...options, releaseWindows: [newest, ...options.releaseWindows], mode: "replace" }).markdown, once);
  const qualified = options.releaseWindows.map(window =>
    window.releaseTag ? { ...window, releaseTag: `refs/tags/${window.releaseTag}` } : window);
  writeFileSync(f.output, TITLE + THIRD + "\n" + SECOND + "\n" + FIRST);
  assert.equal(writeChangelog({ ...options, releaseWindows: qualified, mode: "replace" }).markdown, once);
});

test("a later copy is read through its tag even when a branch shares the tag's name (#472)", async (t) => {
  const f = await threeReleases(t);
  const { output, git } = f;
  cutPrior(f);
  cutNewest(f, TITLE + THIRD + "\n" + SECOND + "\n" + FIRST);
  // A release tag named like a branch: an unqualified read would find refs/heads/main first.
  git("tag", "--no-sign", "heads/main");
  const edited = TITLE + THIRD + "\n" + SECOND + "\n" + FIRST.replace("first fix", "first fix, edited later");
  writeFileSync(output, edited);
  const options = await afterCutOptions(f);
  const releaseWindows = options.releaseWindows.map(window =>
    window.releaseTag === `v${RELEASE}` ? { ...window, releaseTag: "heads/main" } : window);
  writeFileSync(output, edited);
  assert.ok(writeChangelog({ ...options, releaseWindows, mode: "replace" }).markdown.endsWith("\n" + SECOND + "\n" + FIRST));
});

test("an entry a later release moved between sections survives a merged maintenance release (#472)", async (t) => {
  for (const after of ["merge", "later release"] as const) {
    const f = await threeReleases(t);
    const { output, git, commit } = f;
    cutPrior(f);
    // The newest release moves the prior release's entry into the oldest section.
    const moved = FIRST + "- Ship the second fix (second-shipped)\n";
    cutNewest(f, TITLE + THIRD + "\n" + PRIOR_HEADING + "\n\n" + moved);
    // A maintenance release branches from the oldest one, keeps its original copy, and is merged last.
    git("checkout", "-q", "-b", "maintenance", `v${OLDEST_RELEASE}`);
    writeFileSync(output, TITLE + "## 2026.11.17-1 - 2026-11-19\n\n- Ship the maintenance fix (maintenance-shipped)\n\n" + FIRST);
    commit("2026-11-19T18:00:00Z", true);
    git("tag", "--no-sign", "v2026.11.17-1");
    git("checkout", "-q", "main");
    git("-c", "commit.gpgsign=false", "merge", "-q", "--no-edit", "-s", "ours", "maintenance");
    if (after === "later release") {
      // A release after the merge whose changelog keeps only its own section.
      writeFileSync(output, TITLE + "## 2026.11.20 - 2026-11-20\n\n- Ship the fourth fix (fourth-shipped)\n");
      commit("2026-11-20T06:00:00Z", true);
      git("tag", "--no-sign", "v2026.11.20");
    }
    const markdown = await replacedAfterCut(f);
    assert.equal(markdown.match(/\(second-shipped\)/gu)?.length, 1, `${after}: ${markdown}`);
    assert.ok(markdown.endsWith("\n" + moved), after);
  }
});

test("an entry a later release moved into a squash-merged maintenance release survives (#472)", async (t) => {
  const f = await threeReleases(t);
  const { output, git, commit } = f;
  // A maintenance release is tagged on its branch, then squash-merged, so main never contains the tag.
  const maintenance = "## 2026.11.17-1 - 2026-11-17\n\n- Ship the maintenance fix (maintenance-shipped)\n";
  git("checkout", "-q", "-b", "maintenance");
  writeFileSync(output, TITLE + maintenance + "\n" + FIRST);
  commit("2026-11-17T18:00:00Z", true);
  git("tag", "--no-sign", "v2026.11.17-1");
  git("checkout", "-q", "main");
  writeFileSync(output, TITLE + maintenance + "\n" + FIRST);
  commit("2026-11-17T20:00:00Z", true);
  cutPrior(f);
  // The newest release moves the prior release's entry into the maintenance section.
  const moved = maintenance + "- Ship the second fix (second-shipped)\n";
  const published = TITLE + THIRD + "\n" + PRIOR_HEADING + "\n\n" + moved + "\n" + FIRST;
  cutNewest(f, published);
  const options = await afterCutOptions(f);
  const releaseWindows = resolveReleaseTagWindows({ cwd: f.cwd, includeOrphaned: true });
  assert.ok(releaseWindows.some(window => window.releaseTag === "v2026.11.17-1"));
  writeFileSync(output, TITLE + THIRD + "\n" + SECOND + "\n" + maintenance + "\n" + FIRST);
  const { markdown } = writeChangelog({ ...options, releaseWindows, mode: "replace" });
  assert.equal(markdown.match(/\(second-shipped\)/gu)?.length, 1, markdown);
});

test("a later copy of the oldest release that ends its file inside an open fence is kept (#472)", async (t) => {
  const f = await threeReleases(t);
  cutPrior(f);
  const fenced = FIRST + "\n~~~sh\nexample\n";
  cutNewest(f, TITLE + THIRD + "\n" + SECOND + "\n" + fenced);
  assert.ok((await replacedAfterCut(f)).endsWith("\n" + fenced));
});

test("a tag that never published its own release section supplies no correction (#472)", async (t) => {
  const f = await threeReleases(t);
  const { output, git, commit } = f;
  // A validation tag matches the default release names but marks a branch edit.
  writeFileSync(output, TITLE + FIRST.replace("first fix", "first fix, edited on a branch"));
  commit("2026-11-18T12:00:00Z", true);
  git("tag", "--no-sign", "validation-ci");
  cutNewest(f, TITLE + THIRD);
  assert.ok((await replacedAfterCut(f)).endsWith("\n" + FIRST));
});

test("an own-tag copy that ends inside an open fence is still restored as the last section (#472)", async (t) => {
  const f = await threeReleases(t);
  const { output, git, commit } = f;
  const fenced = OLDEST_HEADING + "\n\n- Ship the first fix (first-shipped)\n\n~~~\nexample\n";
  writeFileSync(output, TITLE + fenced);
  git("tag", "-d", `v${OLDEST_RELEASE}`);
  commit("2026-11-17T12:30:00Z", true);
  git("tag", "--no-sign", `v${OLDEST_RELEASE}`);
  cutNewest(f, TITLE + THIRD);
  assert.ok((await replacedAfterCut(f)).endsWith("\n" + fenced));
});

test("a later tag that emptied a released section is kept as published (#472)", async (t) => {
  for (const emptied of [OLDEST_HEADING + "\n", OLDEST_HEADING + "\n\nNo changes.\n"]) {
    const f = await threeReleases(t);
    const { output } = f;
    cutPrior(f);
    // A later release moved the entries out and published the section empty.
    const published = TITLE + THIRD + "\n" + SECOND + "\n" + emptied;
    cutNewest(f, published);
    const options = await afterCutOptions(f);
    for (const mode of ["replace", "prepend"] as const) {
      writeFileSync(output, TITLE + THIRD + "\n" + SECOND + "\n" + FIRST);
      assert.equal(writeChangelog({ ...options, mode }).markdown, published, `${JSON.stringify(emptied)}, ${mode}`);
      assert.equal(writeChangelog({ ...options, mode, checkPending: true }).changed, false, `${JSON.stringify(emptied)}, ${mode} converges`);
    }
  }
});

test("a release tag that Git cannot list keeps the inherited section instead of failing (#472)", async (t) => {
  const f = await threeReleases(t);
  const { output } = f;
  cutPrior(f);
  const options = await afterCutOptions(f);
  // An SDK caller can name a tag that does not exist; its listing fails and names no other tag.
  const releaseWindows = options.releaseWindows.map(window =>
    window.releaseTag === `v${OLDEST_RELEASE}` ? { ...window, releaseTag: "v0.0.0-missing" } : window);
  writeFileSync(output, TITLE + SECOND + "\n" + FIRST);
  const { markdown } = writeChangelog({ ...options, releaseWindows });
  assert.ok(markdown.endsWith("\n" + SECOND + "\n" + FIRST), markdown);
  // With no window tag on HEAD's first-parent chain, every section keeps its inherited copy.
  const missing = options.releaseWindows.map(window => window.releaseTag ? { ...window, releaseTag: `${window.releaseTag}-missing` } : window);
  writeFileSync(output, TITLE + SECOND + "\n" + FIRST);
  assert.ok(writeChangelog({ ...options, releaseWindows: missing }).markdown.endsWith("\n" + SECOND + "\n" + FIRST));
});

const SOURCE_TAG = `v${PRIOR_RELEASE}`;
const RESTORED = FIRST.replace("- Ship", "- [Published correction](https://example.org/pull/42)  \n  More context.\n- Ship").replaceAll("\n", "\r\n");
const OWN_HEADING_TAG = `v${OLDEST_RELEASE}`;
const OWN_HEADING_SOURCE = { tag: SOURCE_TAG, headingTag: OWN_HEADING_TAG };
const SHORTENED = TITLE + THIRD + "\n" + SECOND + "\n" + FIRST;
const COMPLETE = SHORTENED.replace(FIRST, RESTORED);

/** Write the repository setting separately from the release documents it selects. */
function declareSources(cwd: string, publishedSectionOverrides: unknown): void {
  writeFileSync(join(cwd, "package.json"), JSON.stringify({ pmChangelog: { publishedSectionOverrides } }));
}

/** Publish a correction, lose it on the next release, then edit the branch again. */
async function shortenedHistory(t: TestContext, corrected = RESTORED) {
  const f = await threeReleases(t);
  writeFileSync(f.output, TITLE + SECOND + "\n" + corrected);
  f.commit("2026-11-18T12:00:00Z", true);
  f.git("tag", "--no-sign", SOURCE_TAG);
  cutNewest(f, SHORTENED);
  writeFileSync(f.output, SHORTENED.replace("first fix", "unpublished change"));
  const options = await afterCutOptions(f);
  declareSources(f.cwd, { [OLDEST_RELEASE]: SOURCE_TAG });
  return { ...f, options };
}

/** Publish two releases, with the second publication shortening the first. */
async function overrideEdgeHistory(t: TestContext, first: string, second: string) {
  const f = await fixture(t);
  await close(f.pmRoot, "first-shipped", "Ship the first fix", "2026-11-17T08:00:00Z", { release: OLDEST_RELEASE });
  await close(f.pmRoot, "second-shipped", "Ship the second fix", "2026-11-18T08:00:00Z", { release: PRIOR_RELEASE });
  writeFileSync(f.output, TITLE + first);
  f.commit("2026-11-17T12:00:00Z", true);
  const tag = `v${OLDEST_RELEASE}`;
  f.git("tag", "--no-sign", tag);
  writeFileSync(f.output, TITLE + second + "\n" + FIRST);
  f.commit("2026-11-18T12:00:00Z", true);
  f.git("tag", "--no-sign", SOURCE_TAG);
  declareSources(f.cwd, { [OLDEST_RELEASE]: tag });
  const options = await afterCutOptions(f);
  return { ...f, options, receipt: [{ version: OLDEST_RELEASE, tag, redundant: false }] };
}

/** Run the built generator through the real host in the selected output format. */
function runOverrideHost(f: Awaited<ReturnType<typeof overrideEdgeHistory>>, json: boolean, ...args: string[]) {
  return runNodeFixture([resolve("node_modules/@unbrained/pm-cli/dist/cli.js"),
    "--path", f.pmRoot, ...(json ? ["--json"] : []), "changelog", "generate", "--all-release-tags",
    "--no-dependency-updates", "--mode=replace", ...args], f.cwd, fixtureEnvironment());
}

/** Use different heading dates and make the later body distinguishable byte for byte. */
async function headingTagHistory(t: TestContext, own = OLDEST_HEADING, later = own.replace("2026-11-17", "2026-11-18")) {
  const f = await overrideEdgeHistory(t, FIRST.replace(OLDEST_HEADING, own), SECOND);
  const body = RESTORED.replace(OLDEST_HEADING, later)
    + "\r\n### Additional notes\r\n\r\n- Read [the guide][guide].\r\n\r\n[guide]: /original\r\n";
  const original = TITLE + SECOND + "\n" + body;
  writeFileSync(f.output, original);
  f.commit("2026-11-18T12:00:00Z", true);
  f.git("tag", "--no-sign", "--force", SOURCE_TAG);
  const options = await afterCutOptions(f);
  declareSources(f.cwd, { [OLDEST_RELEASE]: OWN_HEADING_SOURCE });
  return { ...f, options, original, body, corrected: body.replace(later, own) };
}

test("#536 preserves every body byte and reports both sources through writes, checks and exports", async t => {
  const own = `## [${OLDEST_RELEASE}](/release) - 2026-11-17 ###`;
  const f = await headingTagHistory(t, own);
  const expected = f.original.replace(f.body, f.corrected);
  const receipt = [{ version: OLDEST_RELEASE, ...OWN_HEADING_SOURCE, redundant: false }];
  for (const mode of ["prepend", "replace"] as const) {
    writeFileSync(f.output, f.original);
    const preview = writeChangelog({ ...f.options, mode, check: true });
    assert.equal(preview.markdown, expected);
    assert.deepEqual(preview.publishedSectionOverrides, receipt);
    assert.equal(readFileSync(f.output, "utf8"), f.original);
    assert.equal(writeChangelog({ ...f.options, mode }).markdown, preview.markdown);
    assert.equal(writeChangelog({ ...f.options, mode, checkPending: true }).changed, false);
  }
  assert.equal(createChangelogExport(f.options).markdown, expected);
  const document = buildChangelogDocument(f.options);
  assert.equal(document.releases.find(release => release.version === OLDEST_RELEASE)?.heading, `[${OLDEST_RELEASE}](/release) - 2026-11-17`);
  assert.deepEqual(document.published_section_overrides, [{ ...receipt[0], markdown: f.corrected }]);
  const plain = f.run("--stdout");
  assert.equal(plain.status, 0, plain.stderr);
  assert.equal(plain.stdout, expected);
  assert.match(plain.stderr, /body from v2026\.11\.18, heading from v2026\.11\.17/u);
  const json = f.run("--output=CHANGELOG.md", "--check-preview", "--json");
  assert.equal(json.status, 0, json.stderr);
  assert.deepEqual(JSON.parse(json.stdout).published_section_overrides, receipt);
  const standaloneDocument = f.run("--changelog-json");
  assert.equal(standaloneDocument.status, 0, standaloneDocument.stderr);
  assert.deepEqual(JSON.parse(standaloneDocument.stdout).published_section_overrides, document.published_section_overrides);
  installBuiltExtension(f.pmRoot, true);
  for (const json of [true, false]) {
    const report = runOverrideHost({ ...f, receipt }, json, "--output=CHANGELOG.md", "--check-preview", "--no-verify-remote-release-tags");
    assert.equal(report.status, 0, report.stderr);
    const result = decodeReport(report.stdout, json) as { changelog: string; published_section_overrides: unknown };
    assert.equal(result.changelog, expected);
    assert.deepEqual(result.published_section_overrides, receipt);
  }
});

for (const split of [true, false]) {
  test(`#563 projects the ${split ? "own-tag" : "whole-section"} published heading into both JSON outputs`, async t => {
    const own = OLDEST_HEADING.replace("2026-11-17", "2026-11-16");
    const f = await headingTagHistory(t, own, OLDEST_HEADING);
    /** Run and decode both native structured projections of the same tracker. */
    const projections = () => {
      const summary = f.run("--summary", "--format", "json");
      const document = f.run("--changelog-json");
      assert.equal(summary.status, 0, summary.stderr);
      assert.equal(document.status, 0, document.stderr);
      return {
        summary: JSON.parse(summary.stdout) as { entries: ChangelogSummaryEntry[] },
        document: JSON.parse(document.stdout) as ChangelogDocument,
      };
    };

    declareSources(f.cwd, {});
    const tracker = projections();
    const archived = split ? f.corrected : FIRST.replace(OLDEST_HEADING, own);
    declareSources(f.cwd, { [OLDEST_RELEASE]: split ? OWN_HEADING_SOURCE : OWN_HEADING_TAG });
    const markdown = f.run("--stdout");
    assert.equal(markdown.status, 0, markdown.stderr);
    assert.equal(markdown.stdout, f.original.replace(f.body, archived));

    const actual = projections();
    const { published_section_overrides: receipts, published_section_omitted_items: omitted, ...document } = actual.document;
    assert.equal(receipts?.[0]?.markdown, archived);
    // The hand-written published bullets use bare labels such as "(first-shipped)", which the item reference
    // matcher cannot see, so the receipt mirrors the closed_item_omitted warnings the write path already prints.
    assert.deepEqual(omitted, [{ version: "2026.11.18", ids: ["released-second-shipped"] },
      { version: "2026.11.17", ids: ["released-first-shipped"] }]);
    const heading = own.slice(3);
    const previous = OLDEST_HEADING.slice(3);
    for (const rows of [tracker.summary.entries, tracker.document.releases]) {
      const selected = rows.filter(row => row.version === OLDEST_RELEASE);
      assert.ok(selected.length > 0);
      for (const row of selected) {
        assert.equal(row.heading, previous);
        row.heading = heading;
      }
    }
    // Ordinary tag preservation now reports the same advisory without override rows.
    const { published_section_omitted_items: trackerOmitted, ...trackerDocument } = tracker.document;
    assert.deepEqual(trackerOmitted, omitted);
    assert.deepEqual({ summary: actual.summary, document }, { ...tracker, document: trackerDocument });
  });
}

test("#563 plain-text summaries keep the tracker path when an override source tag is missing", async t => {
  const f = await headingTagHistory(t);
  declareSources(f.cwd, {});
  const tracker = f.run("--summary");
  assert.equal(tracker.status, 0, tracker.stderr);
  assert.ok(tracker.stdout.includes(`[${OLDEST_RELEASE}]`));

  declareSources(f.cwd, { [OLDEST_RELEASE]: { tag: "v9999.1.1" } });
  const plain = f.run("--summary");
  assert.equal(plain.status, 0, plain.stderr);
  assert.equal(plain.stdout, tracker.stdout);

  const json = f.run("--summary", "--format", "json");
  const document = f.run("--changelog-json");
  assert.notEqual(document.status, 0);
  assert.equal(json.status, document.status, json.stderr);
});

test("#536 randomized scoped check previews agree with the writer and keep excluded releases intact", async t => {
  const f = await headingTagHistory(t);
  const options = { ...f.options, mode: "prepend" as const };
  for (let trial = 0; trial < 8; trial++) {
    const limit = 1 + trial % 2;
    const initial = randomInt(2) ? f.original : f.original.replace(f.body, f.corrected);
    writeFileSync(f.output, initial);
    const preview = writeChangelog({ ...options, limit, check: true });
    assert.equal(readFileSync(f.output, "utf8"), initial);
    const expected = limit === 1 && initial === f.original ? f.body : f.corrected;
    assert.ok(preview.markdown.endsWith(expected));
    assert.equal(writeChangelog({ ...options, limit }).markdown, preview.markdown);
  }
});

test("#536 recognizes the combined section as redundant after it ships", async t => {
  const f = await headingTagHistory(t);
  const corrected = f.original.replace(f.body, f.corrected);
  cutNewest(f, TITLE + THIRD + "\n" + corrected.slice(TITLE.length));
  declareSources(f.cwd, { [OLDEST_RELEASE]: { ...OWN_HEADING_SOURCE, relocateDisplacedEntries: {} } });
  const options = await afterCutOptions(f);
  const result = createChangelogExport(options);
  assert.equal(result.publishedSectionOverrides?.[0]?.redundant, true);
  assert.deepEqual(result.publishedSectionOverrides?.[0]?.displacedEntries, []);
  const messages: string[] = [];
  captureConsoleErrors(t, messages);
  publishedSectionReceipt(result.publishedSectionOverrides);
  assert.match(messages.join("\n"), /Remove the redundant entry/u);
  declareSources(f.cwd, { [OLDEST_RELEASE]: SOURCE_TAG });
  const legacy = createChangelogExport(options);
  assert.equal(legacy.markdown, result.markdown.replace(f.corrected, f.body));
  assert.equal(legacy.publishedSectionOverrides?.[0]?.headingTag, undefined);
});

test("#536 refuses aliases, other tags, malformed values and additive overrides with a heading tag", async t => {
  const f = await headingTagHistory(t);
  f.git("tag", "--no-sign", "heading-alias", `refs/tags/${OWN_HEADING_TAG}`);
  for (const headingTag of [SOURCE_TAG, "heading-alias", `refs/tags/${OWN_HEADING_TAG}`, ` ${OWN_HEADING_TAG}`, null, 17]) {
    declareSources(f.cwd, { [OLDEST_RELEASE]: { ...OWN_HEADING_SOURCE, headingTag } });
    assert.throws(() => writeChangelog(f.options), { code: "INVALID_PUBLISHED_SECTION_OVERRIDE", remedy: /heading|fetch release tags/u, message: /requires headingTag/u });
  }
  assert.equal(readFileSync(f.output, "utf8"), f.original);
  const additive = await overrideEdgeHistory(t, FIRST, SECOND);
  const source = { restoreMissingEntriesFrom: SOURCE_TAG };
  declareSources(additive.cwd, { [OLDEST_RELEASE]: source });
  assert.doesNotThrow(() => createChangelogExport(additive.options));
  declareSources(additive.cwd, { [OLDEST_RELEASE]: { ...source, headingTag: OWN_HEADING_TAG } });
  assert.throws(() => createChangelogExport(additive.options), { code: "INVALID_PUBLISHED_SECTION_OVERRIDE", message: /with a body tag/u });
});

test("#536 refuses an own tag reached only through a merged side branch", async t => {
  const f = await headingTagHistory(t);
  f.git("checkout", "-b", "heading-side", `refs/tags/${OWN_HEADING_TAG}`);
  f.commit("2026-11-17T14:00:00Z", true);
  f.git("tag", "--no-sign", "--force", OWN_HEADING_TAG);
  f.git("checkout", "main");
  f.git("-c", "commit.gpgsign=false", "merge", "--no-ff", "-s", "ours", "-m", "Merge heading-side", "heading-side");
  assert.throws(() => writeChangelog(f.options), { code: "INVALID_PUBLISHED_SECTION_OVERRIDE", message: /first-parent/u });
  assert.equal(readFileSync(f.output, "utf8"), f.original);
});

test("#536 refuses a wrong-version heading at the literal own tag, even for an excluded release", async t => {
  const f = await headingTagHistory(t, OLDEST_HEADING.replace(OLDEST_RELEASE, "2026.11.15"), OLDEST_HEADING);
  const options = { ...f.options, limit: 1 };
  assert.throws(() => buildChangelogDocument(options), { code: "INVALID_PUBLISHED_SECTION_OVERRIDE", message: /usable release heading for 2026\.11\.17/u });
  assert.throws(() => writeChangelog(options), { code: "INVALID_PUBLISHED_SECTION_OVERRIDE" });
  assert.equal(readFileSync(f.output, "utf8"), f.original);
});

for (const [label, own, later] of [
  ["body is undated", OLDEST_HEADING, `## ${OLDEST_RELEASE}`],
  ["own heading is undated", `## ${OLDEST_RELEASE}`, OLDEST_HEADING],
  ["link target changes", `## [${OLDEST_RELEASE}](/elsewhere) - 2026-11-17`, `## [${OLDEST_RELEASE}](/original) - 2026-11-18`],
  ["closing markers change", OLDEST_HEADING + " ###", OLDEST_HEADING + " ##"],
  ["body date is invalid", OLDEST_HEADING, OLDEST_HEADING.replace("11-17", "11-31")],
  ["own date is invalid", OLDEST_HEADING.replace("11-17", "11-31"), OLDEST_HEADING],
] as const) {
  test(`#536 refuses when ${label}`, async t => {
    const f = await headingTagHistory(t, own, later);
    assert.throws(() => createChangelogExport(f.options), { code: "INVALID_PUBLISHED_SECTION_OVERRIDE", message: /may differ only in the date/u });
    assert.throws(() => writeChangelog(f.options), { code: "INVALID_PUBLISHED_SECTION_OVERRIDE" });
    assert.equal(readFileSync(f.output, "utf8"), f.original);
  });
}

test("#536 refuses a published reference conflict before writing or emitting a receipt", async t => {
  const f = await headingTagHistory(t);
  const conflicting = TITLE + THIRD + "\n" + SECOND + "\n[guide]: /conflict\n\n" + FIRST;
  cutNewest(f, conflicting);
  const options = await afterCutOptions(f);
  const expected = { code: "INVALID_PUBLISHED_SECTION_OVERRIDE", message: /Conflicting destinations.*guide/u };
  assert.throws(() => writeChangelog(options), expected);
  assert.throws(() => buildChangelogDocument(options), expected);
  assert.equal(readFileSync(f.output, "utf8"), conflicting);
});

test("#486 limit applies after empty Unreleased is omitted in writes and checks", async t => {
  const f = await overrideEdgeHistory(t, RESTORED, SECOND);
  const options = { ...f.options, limit: 2, respectItemRelease: true };
  assert.deepEqual(options.releaseWindows.map(window => window.releaseTag), [undefined, SOURCE_TAG, `v${OLDEST_RELEASE}`]);
  const written = writeChangelog(options);
  assert.deepEqual(written.publishedSectionOverrides, f.receipt);
  assert.equal(written.markdown, TITLE + SECOND + "\n" + RESTORED);
  const checked = writeChangelog({ ...options, checkPending: true });
  assert.equal(checked.changed, false);
  assert.deepEqual(checked.publishedSectionOverrides, f.receipt);
  const recovery = createChangelogExport({ ...options, items: [] });
  assert.equal(recovery.markdown, TITLE + SECOND + "\n");
  assert.equal(recovery.publishedSectionOverrides, undefined);
  await close(f.pmRoot, "pending-fix", "Ship a pending fix", "2026-11-19T08:00:00Z");
  const { items } = await listAllComplete({ includeBody: true }, { pmRoot: f.pmRoot });
  const withUnreleased = createChangelogExport({ ...options, items });
  assert.match(withUnreleased.markdown, /## Unreleased[^]*Ship a pending fix/u);
  assert.doesNotMatch(withUnreleased.markdown, /2026\.11\.17/u);
  assert.equal(withUnreleased.publishedSectionOverrides, undefined);
  declareSources(f.cwd, { [OLDEST_RELEASE]: "no-such-tag" });
  assert.throws(() => createChangelogExport({ ...options, limit: 1 }), { code: "INVALID_PUBLISHED_SECTION_OVERRIDE" });
});

test("#486 limit retains the override in Markdown and structured JSON", async t => {
  const f = await overrideEdgeHistory(t, RESTORED, SECOND);
  const before = readFileSync(f.output, "utf8");
  const markdown = f.run("--limit=2", "--stdout");
  assert.equal(markdown.status, 0, markdown.stderr);
  assert.equal(markdown.stdout, TITLE + SECOND + "\n" + RESTORED);
  const preview = f.run("--limit=2", "--output=CHANGELOG.md", "--stdout", "--json");
  assert.equal(preview.status, 0, preview.stderr);
  assert.deepEqual(JSON.parse(preview.stdout).published_section_overrides, f.receipt);
  assert.equal(JSON.parse(preview.stdout).markdown, TITLE + SECOND + "\n" + RESTORED);
  const document = f.run("--limit=2", "--changelog-json");
  assert.equal(document.status, 0, document.stderr);
  assert.deepEqual(JSON.parse(document.stdout).published_section_overrides, [{ ...f.receipt[0], markdown: RESTORED }]);
  assert.equal(readFileSync(f.output, "utf8"), before);
});

test("#486 limit retains the override in installed JSON and TOON receipts", async t => {
  const f = await overrideEdgeHistory(t, RESTORED, SECOND);
  installBuiltExtension(f.pmRoot, true);
  for (const json of [true, false]) {
    const result = runOverrideHost(f, json, "--limit=2", "--stdout");
    assert.equal(result.status, 0, result.stderr);
    const receipt = decodeReport(result.stdout, json) as { changelog: string; published_section_overrides: unknown };
    assert.deepEqual(receipt.published_section_overrides, f.receipt);
    assert.equal(receipt.changelog, TITLE + SECOND + "\n" + RESTORED);
  }
});

for (const mode of ["prepend", "replace"] as const) {
  test(`#486 conflicting release reference destinations refuse ${mode} writes and checks`, async t => {
    const restored = FIRST + "\n- Read [guide].\n\n[guide]: /right\n";
    const second = SECOND + "\n[GUIDE]: /wrong\n";
    const f = await overrideEdgeHistory(t, restored, second);
    const before = readFileSync(f.output, "utf8");
    const expected = { code: "INVALID_PUBLISHED_SECTION_OVERRIDE", message: /guide.*2026\.11\.18.*2026\.11\.17/iu };
    for (const flags of [{}, { check: true }, { checkPending: true }]) {
      assert.throws(() => writeChangelog({ ...f.options, mode, ...flags }), expected);
      assert.equal(readFileSync(f.output, "utf8"), before);
    }
    // Identical destinations are safe, even when both release blocks define the label.
    const control = await overrideEdgeHistory(t, restored, second.replace("/wrong", "/right"));
    assert.equal(writeChangelog({ ...control.options, mode }).markdown, TITLE + second.replace("/wrong", "/right") + "\n" + restored);
    assert.equal(writeChangelog({ ...control.options, mode, checkPending: true }).changed, false);
  });
}

test("#486 conflicting release reference destinations refuse Markdown and structured exports", async t => {
  const f = await overrideEdgeHistory(t, FIRST + "\n- Read ![guide][shared].\n\n[shared]: /right\n",
    SECOND + "\n[shared]: /wrong\n");
  const before = readFileSync(f.output, "utf8");
  assert.throws(() => createChangelogExport(f.options), { code: "INVALID_PUBLISHED_SECTION_OVERRIDE" });
  for (const flags of [["--stdout"], ["--stdout", "--json"], ["--changelog-json"]]) {
    const result = f.run(...flags);
    assert.equal(result.status, 1, result.stdout);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /INVALID_PUBLISHED_SECTION_OVERRIDE.*shared/u);
  }
  assert.equal(readFileSync(f.output, "utf8"), before);
});

test("#486 conflicting release reference destinations refuse installed JSON and TOON output", async t => {
  const restored = FIRST + "\n- Read [guide].\n\n[guide]: /right\n";
  const second = SECOND + "\n[guide]: /wrong\n";
  const f = await overrideEdgeHistory(t, restored, second);
  installBuiltExtension(f.pmRoot, true);
  // The requested bytes are already present, but the Markdown still resolves
  // the restored reference to the newer release's destination.
  const before = TITLE + second + "\n" + restored;
  writeFileSync(f.output, before);
  for (const json of [true, false]) {
    const result = runOverrideHost(f, json, "--output", f.output, "--check-pending");
    assert.equal(result.status, 1, result.stdout);
    const diagnostic = result.stderr + result.stdout;
    assert.match(diagnostic, /Conflicting destinations for Markdown reference.*guide/iu);
    if (json) assert.match(diagnostic, /INVALID_PUBLISHED_SECTION_OVERRIDE/u);
  }
  assert.equal(readFileSync(f.output, "utf8"), before);
});

test("restored reference collision detection uses the first definition within each release", () => {
  const preamble = "\uFEFF# Changelog\n\n[guide]: /preamble\n\n";
  const newer = "## Newer\n\n[Guide]: /same\n\n[guide]: /ignored\n\n[guıde]: /distinct\n\n";
  const older = "## Older\n\n[guide]: /same\n\n```md\n[guide]: /code\n```\n\n";
  const appendix = "# Appendix\n\n[guide]: /appendix\n";
  const sections = [
    { index: preamble.length, end: preamble.length + newer.length, heading: "Newer", overridden: false },
    { index: preamble.length + newer.length, end: preamble.length + newer.length + older.length, heading: "Older", overridden: true },
  ];
  assert.equal(conflictingRestoredReference(preamble + newer + older + appendix, sections), undefined);
  const conflicting = preamble + newer + older.replace("/same", "/diff") + appendix;
  assert.deepEqual(conflictingRestoredReference(conflicting, sections), { label: "guide", headings: ["Newer", "Older"] });
  assert.equal(conflictingRestoredReference(conflicting, sections.map(section => ({ ...section, overridden: false }))), undefined);
  const occupied = Array.from({ length: 0x1900 }, (_, index) => String.fromCharCode(0xE000 + index)).join("");
  assert.equal(conflictingRestoredReference(conflicting + occupied, sections), undefined);
});

test("#471 counts a declared override restoration and still warns for an absent close", async t => {
  const restored = FIRST + "- Restored **[item][restored]**.\n\n"
    + "[restored]: https://example.com/issues/released-restored.toon\n";
  const f = await shortenedHistory(t, restored);
  const pinned = { release: `v${OLDEST_RELEASE}` };
  await close(f.pmRoot, "released-restored", "Restore the published fix", "2026-11-20T08:00:00Z", pinned);
  await close(f.pmRoot, "released-unlisted", "Unlisted fix", "2026-11-20T08:00:00Z", pinned);
  const { items } = await listAllComplete({ includeBody: true }, { pmRoot: f.pmRoot });
  const wanted = new Set(["released-restored", "released-unlisted"]);
  const options = { ...f.options, items: items.filter(item => wanted.has(item.id)) };
  writeFileSync(f.output, SHORTENED);
  declareSources(f.cwd, {});
  const withoutOverride = writeChangelog({ ...options, check: true });
  assert.equal(withoutOverride.markdown, SHORTENED);
  assert.deepEqual(withoutOverride.warnings?.map(w => w.split('"')[1]).sort(), ["released-restored", "released-unlisted"]);

  declareSources(f.cwd, { [OLDEST_RELEASE]: SOURCE_TAG });
  const receipt = [{ version: OLDEST_RELEASE, tag: SOURCE_TAG, redundant: false }];
  const expected = SHORTENED.replace(FIRST, restored);
  for (const result of [writeChangelog({ ...options, check: true }), createChangelogExport(options)]) {
    assert.equal(result.markdown, expected);
    assert.deepEqual(result.publishedSectionOverrides, receipt);
    assert.deepEqual(result.warnings?.map(w => w.split('"')[1]), ["released-unlisted"]);
  }
  const preview = f.run("--stdout", "--json", "--mode=prepend");
  assert.equal(preview.status, 0, preview.stderr);
  const output = JSON.parse(preview.stdout);
  assert.equal(output.markdown, expected);
  assert.deepEqual(output.published_section_overrides, receipt);
  assert.deepEqual((output.warnings as string[]).map(w => w.split('"')[1]).filter(id => id && wanted.has(id)), ["released-unlisted"]);
  assert.equal(readFileSync(f.output, "utf8"), SHORTENED);
});

test("#476 restore the exact tag-two copy after tag three shortened it, including projected and staged output", async t => {
  const f = await shortenedHistory(t);
  const { options, output } = f;
  // This fixture predates publication overrides, which the retained 2026.12.13-2 profile now keeps applying.
  const legacyProfile = "2026.12.13-1";
  const legacy = writeChangelog({ ...options, check: true }, legacyProfile);
  assert.equal(legacy.markdown, SHORTENED);
  assert.equal(legacy.publishedSectionOverrides, undefined);
  const receipt = [{ version: OLDEST_RELEASE, tag: SOURCE_TAG, redundant: false }];
  for (const mode of ["prepend", "replace"] as const) {
    writeFileSync(output, SHORTENED);
    const preview = writeChangelog({ ...options, mode, check: true });
    assert.equal(preview.changed, true);
    assert.deepEqual(preview.publishedSectionOverrides, receipt);
    assert.equal(readFileSync(output, "utf8"), SHORTENED);
    assert.equal(preview.markdown, COMPLETE);
    const written = writeChangelog({ ...options, mode });
    assert.equal(written.markdown, preview.markdown);
    assert.equal(writeChangelog({ ...options, mode, checkPending: true }).changed, false);
    assert.equal(writeChangelog({ ...options, mode }).changed, false);
  }
  assert.equal(createChangelogExport(options).markdown, COMPLETE);
  writeFileSync(output, COMPLETE.replaceAll("\r\n", "\n") + "\n");
  assert.equal(writeChangelog(options).markdown, COMPLETE, "even an equivalent local edit must use the tag bytes");
  const staged = writeChangelog({ ...options, output: join(f.cwd, "stage.md"), changelogPath: output });
  assert.equal(staged.markdown, COMPLETE);
  const drift = describeCheckDrift(SHORTENED, COMPLETE, options, {}, ["pm-changelog"]);
  assert.equal(drift.details.compared_rendering_version, legacyProfile);
  const single = createChangelogExport({ ...options, releaseWindows: undefined, version: OLDEST_RELEASE,
    dependencyUntilRef: `v${OLDEST_RELEASE}`, respectItemRelease: true });
  assert.equal(single.markdown, TITLE + RESTORED);
  const projected = f.run("--stdout", "--json");
  assert.equal(projected.status, 0, projected.stderr);
  assert.equal(JSON.parse(projected.stdout).markdown, COMPLETE);
  assert.deepEqual(JSON.parse(projected.stdout).published_section_overrides, receipt);
  const document = f.run("--changelog-json");
  assert.equal(document.status, 0, document.stderr);
  assert.deepEqual(JSON.parse(document.stdout).published_section_overrides, [{ ...receipt[0], markdown: RESTORED }]);
});

test("#476 review keeps selected overrides when JSON drift diagnostics compact", async t => {
  const f = await shortenedHistory(t);
  installBuiltExtension(f.pmRoot, true);
  writeFileSync(f.output, SHORTENED);
  const options = { "all-release-tags": true, "no-dependency-updates": true, "no-verify-remote-release-tags": true,
    output: f.output, "check-pending": true, "exclude-tag": "x".repeat(2200) };
  const flags = Object.entries(options).map(([key, value]) => value === true ? `--${key}` : `--${key}=${value}`);
  const argv = [resolve("node_modules/@unbrained/pm-cli/dist/cli.js"),
    "--json", "--path", f.pmRoot, "changelog", "generate", ...flags];
  const run = runNodeFixture(argv, f.cwd, fixtureEnvironment());
  assert.equal(run.status, 1, run.stderr);
  const error = JSON.parse(run.stdout || run.stderr);
  assert.ok(error.verification_errors.includes("regeneration_replay=rerun_original"));
  assert.deepEqual(error.details.published_section_overrides, [{ version: OLDEST_RELEASE, tag: SOURCE_TAG, redundant: false }]);
  assert.equal(error.details.closed_item_omitted_count, 3);
  assert.deepEqual((error.details.warnings as string[]).map(w => w.split('"')[1]).sort(),
    ["released-first-shipped", "released-second-shipped", "released-third-shipped"]);
  assert.ok(Array.isArray(error.details.published_section_omitted_items));
  assert.equal(error.details.regeneration_argv, undefined);
  const { commands } = await activateChangelog();
  /** Check that the source handler preserves the same bounded diagnostic. */
  const assertSource = (count: number, includesWarnings: boolean) => assert.rejects(() => runRegisteredCommandForTest(commands, {
    command: "changelog generate", pmRoot: f.pmRoot, options,
  }), (failure: unknown) => {
    assert.ok(failure instanceof PmCliError);
    assert.equal(failure.context.details?.closed_item_omitted_count, count);
    assert.equal(Array.isArray(failure.context.details?.warnings), includesWarnings);
    assert.equal(Array.isArray(failure.context.details?.published_section_omitted_items), includesWarnings);
    assert.deepEqual(failure.context.details?.published_section_overrides, error.details.published_section_overrides);
    return true;
  });
  await assertSource(3, true);
  for (let index = 0; index < 36; index++) {
    await close(f.pmRoot, `released-overflow-${index}`, `Unlisted close ${index}`, "2026-11-20T08:00:00Z", { release: OLDEST_RELEASE });
  }
  const bounded = runNodeFixture(argv, f.cwd, fixtureEnvironment());
  assert.equal(bounded.status, 1, bounded.stderr);
  const compact = JSON.parse(bounded.stdout || bounded.stderr);
  assert.equal(compact.details.closed_item_omitted_count, 39);
  assert.equal(compact.details.warnings, undefined);
  assert.equal(compact.details.published_section_omitted_items, undefined);
  assert.equal(compact.details.hints, undefined);
  assert.deepEqual(compact.details.published_section_overrides, error.details.published_section_overrides);
  await assertSource(39, false);
  const strict = runNodeFixture([...argv, "--fail-on-omitted"], f.cwd, fixtureEnvironment());
  assert.equal(strict.status, 1, strict.stdout || strict.stderr);
  const refusal = JSON.parse(strict.stdout);
  assert.equal(refusal.code, "closed_item_omitted");
  assert.equal(refusal.warnings.length, 39);
  assert.match(refusal.warnings.join("\n"), /released-overflow-35.*2026\.11\.17/u);
  assert.equal(readFileSync(f.output, "utf8"), SHORTENED);
});

test("#476 review accepts an exact same-commit release alias removed from the windows", async t => {
  const f = await shortenedHistory(t);
  f.git("tag", "--no-sign", PRIOR_RELEASE, "refs/tags/" + SOURCE_TAG);
  f.git("tag", "--no-sign", OLDEST_RELEASE, "refs/tags/v" + OLDEST_RELEASE);
  const releaseWindows = resolveReleaseTagWindows({ cwd: f.cwd });
  assert.ok(releaseWindows.some(window => window.releaseTag === PRIOR_RELEASE));
  assert.ok(releaseWindows.every(window => window.releaseTag !== SOURCE_TAG));
  assert.equal(writeChangelog({ ...f.options, releaseWindows }).markdown, COMPLETE);
  const single = createChangelogExport({ ...f.options, releaseWindows: undefined, version: OLDEST_RELEASE,
    dependencyUntilRef: OLDEST_RELEASE, respectItemRelease: true });
  assert.equal(single.markdown, TITLE + RESTORED);
  declareSources(f.cwd, { [OLDEST_RELEASE]: "v" + OLDEST_RELEASE });
  assert.equal(writeChangelog({ ...f.options, releaseWindows }).markdown, SHORTENED);
  // An ambiguous spelling at a different commit cannot masquerade as the ranked release.
  f.git("tag", "--no-sign", "V" + PRIOR_RELEASE, "refs/tags/v" + RELEASE);
  declareSources(f.cwd, { [OLDEST_RELEASE]: "V" + PRIOR_RELEASE });
  assert.throws(() => writeChangelog({ ...f.options, releaseWindows }), /eligible release tag/u);
  f.git("tag", "--no-sign", "-f", "V" + PRIOR_RELEASE, "refs/tags/v" + OLDEST_RELEASE);
  assert.throws(() => writeChangelog({ ...f.options, releaseWindows }), /eligible release tag/u);
});

test("#476 review a removed trailing block cannot add a separator to the override", async t => {
  const f = await shortenedHistory(t);
  for (const dropped of [FIRST, "## Unreleased\n\nNo changes.\n"]) {
    writeFileSync(f.output, SHORTENED + "\n" + dropped);
    const written = writeChangelog({ ...f.options, mode: "prepend" });
    assert.equal(written.markdown, COMPLETE);
    assert.equal(writeChangelog({ ...f.options, mode: "prepend", checkPending: true }).changed, false);
  }
});

test("#476 review a prepended override reports its shadowed reference on the same operation", async t => {
  const f = await shortenedHistory(t, FIRST + "\n- Read [guide].\n\n[guide]: /published\n");
  for (const shortened of [SHORTENED, SHORTENED.slice(0, -FIRST.length)]) {
    const before = shortened.replace(TITLE, TITLE + "[guide]: /shadow\n\n");
    writeFileSync(f.output, before);
    const options = { ...f.options, mode: "prepend" as const };
    const checked = writeChangelog({ ...options, check: true });
    assert.deepEqual(checked.referenceDrift, [OLDEST_HEADING.slice(3)]);
    assert.equal(readFileSync(f.output, "utf8"), before);
    assert.deepEqual(writeChangelog(options).referenceDrift, checked.referenceDrift);
    assert.deepEqual(writeChangelog({ ...options, checkPending: true }).referenceDrift, checked.referenceDrift);
  }
  writeFileSync(f.output, SHORTENED.replace(TITLE, TITLE + "[guide]: /published\n\n"));
  assert.equal(writeChangelog({ ...f.options, mode: "prepend", check: true }).referenceDrift, undefined);
});

test("#476 prepend preview preserves the tagged final bytes in the pm extension", async t => {
  const f = await shortenedHistory(t, RESTORED + "\r\n");
  const before = readFileSync(f.output, "utf8");
  const { commands } = await activateChangelog();
  const preview = await runRegisteredCommandForTest(commands, {
    command: "changelog generate", pmRoot: f.pmRoot,
    options: { "all-release-tags": true, "no-dependency-updates": true, mode: "prepend", stdout: true },
  });
  assert.equal(readFileSync(f.output, "utf8"), before);
  assert.equal((preview.result as { changelog: string }).changelog, COMPLETE + "\r\n");
});

test("#476 prepend preview preserves the tagged final bytes without a local file", async t => {
  const f = await shortenedHistory(t, RESTORED + "\r\n");
  unlinkSync(f.output);
  const preview = f.run("--stdout", "--mode=prepend");
  assert.equal(preview.status, 0, preview.stderr);
  assert.equal(existsSync(f.output), false);
  assert.equal(preview.stdout, COMPLETE + "\r\n");
});

test("#476 a declared copy must be published and self-contained, never inherited or read from a branch", async t => {
  const f = await shortenedHistory(t, "");
  const before = readFileSync(f.output, "utf8");
  for (const setting of [null, [], 42, { "": SOURCE_TAG }, { Unreleased: SOURCE_TAG }, { [OLDEST_RELEASE]: false }, { [OLDEST_RELEASE]: " " },
    { [OLDEST_RELEASE]: SOURCE_TAG, [`v${OLDEST_RELEASE}`]: SOURCE_TAG }, { "9.9.9": SOURCE_TAG },
    ...[SOURCE_TAG, "main", "HEAD", "v4.0.0", "refs/heads/main", SOURCE_TAG + "^"].map(tag => ({ [OLDEST_RELEASE]: tag }))]) {
    declareSources(f.cwd, setting);
    for (const check of [true, false]) {
      assert.throws(() => writeChangelog({ ...f.options, check }), { code: "INVALID_PUBLISHED_SECTION_OVERRIDE" });
      assert.equal(readFileSync(f.output, "utf8"), before);
    }
  }
  declareSources(f.cwd, { [OLDEST_RELEASE]: SOURCE_TAG });
  assert.throws(() => writeChangelog({ ...f.options, limit: 1 }), /does not publish a usable section/u);
  const refused = f.run("--output=CHANGELOG.md");
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /INVALID_PUBLISHED_SECTION_OVERRIDE.*does not publish a usable section/u);
  assert.equal(readFileSync(f.output, "utf8"), before);
  const external = await shortenedHistory(t, FIRST + "\n- Read [guide].\n");
  // A block without a definition is literal text. Publish an outside definition at a new tag.
  const newer = "2026.11.21";
  writeFileSync(external.output, TITLE + "[guide]: /outside\n\n## " + newer + "\n\n" + FIRST + "\n- Read [guide].\n");
  external.commit("2026-11-21T12:00:00Z", true);
  external.git("tag", "--no-sign", "v" + newer);
  declareSources(external.cwd, { [OLDEST_RELEASE]: "v" + newer });
  assert.throws(() => writeChangelog({ ...external.options, releaseWindows: resolveReleaseTagWindows({ cwd: external.cwd }) }),
    /does not publish a usable section/u);
});

test("#476 reject a non-ancestor tag even if its own section exists and orphan recovery lists it", async t => {
  const f = await shortenedHistory(t);
  f.git("checkout", "--detach", SOURCE_TAG);
  writeFileSync(f.output, TITLE + "## 2026.11.21\n\n- Diverged\n\n" + RESTORED);
  f.commit("2026-11-21T12:00:00Z", true);
  f.git("tag", "--no-sign", "v2026.11.21");
  f.git("checkout", "main");
  const releaseWindows = resolveReleaseTagWindows({ cwd: f.cwd, includeOrphaned: true });
  const before = readFileSync(f.output, "utf8");
  for (const version of [OLDEST_RELEASE, "2026.11.21"]) {
    declareSources(f.cwd, { [version]: "v2026.11.21" });
    assert.throws(() => writeChangelog({ ...f.options, releaseWindows }), /eligible release tag at or before HEAD/u);
    assert.equal(readFileSync(f.output, "utf8"), before);
  }
});

test("#476 report redundant overrides only after the newest publication matches, including installed JSON and TOON", async t => {
  const f = await shortenedHistory(t);
  const written = f.run("--output=CHANGELOG.md", "--json");
  assert.equal(written.status, 0, written.stderr);
  assert.equal(readFileSync(f.output, "utf8"), COMPLETE);
  const before = f.run("--check", "--json");
  assert.equal(before.status, 0, before.stderr);
  assert.equal(JSON.parse(before.stdout).published_section_overrides[0].redundant, false);
  const next = COMPLETE.replace(TITLE, TITLE + "## 2026.11.21\n\n- Published again\n\n");
  writeFileSync(f.output, next);
  f.commit("2026-11-21T12:00:00Z", true);
  f.git("tag", "--no-sign", "v2026.11.21");
  const expected = [{ version: OLDEST_RELEASE, tag: SOURCE_TAG, redundant: true }];
  const check = f.run("--check", "--json");
  assert.equal(check.status, 0, check.stderr);
  assert.deepEqual(JSON.parse(check.stdout).published_section_overrides, expected);
  assert.match(check.stderr, /Redundant published section override.*2026\.11\.17.*v2026\.11\.18/u);
  installBuiltExtension(f.pmRoot, true);
  const host = (json: boolean, ...args: string[]) => runNodeFixture([resolve("node_modules/@unbrained/pm-cli/dist/cli.js"),
    "--path", f.pmRoot, ...(json ? ["--json"] : []), "changelog", "generate", "--all-release-tags",
    "--no-dependency-updates", "--output", f.output, ...args], f.cwd, fixtureEnvironment());
  for (const json of [true, false]) {
    const run = host(json, "--check");
    assert.equal(run.status, 0, run.stderr);
    const result = decodeReport(run.stdout, json) as { published_section_overrides: unknown };
    assert.deepEqual(result.published_section_overrides, expected);
    assert.match(run.stderr, /Redundant published section override/u);
  }
  declareSources(f.cwd, { [OLDEST_RELEASE]: "main" });
  const refused = host(true);
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr + refused.stdout, /INVALID_PUBLISHED_SECTION_OVERRIDE/u);
  assert.equal(readFileSync(f.output, "utf8"), next);
  declareSources(f.cwd, {});
  assert.equal(writeChangelog({ ...f.options, releaseWindows: resolveReleaseTagWindows({ cwd: f.cwd }) }).markdown, next);
});

test("#476 a separator before newly recovered older history does not prevent removing an override", async t => {
  const f = await shortenedHistory(t);
  const next = COMPLETE.replace(TITLE, TITLE + "## 2026.11.22\n\n- Republished\n\n")
    + "\n## 2026.11.16\n\n- Earlier history\n";
  writeFileSync(f.output, next);
  f.commit("2026-11-22T12:00:00Z", true);
  f.git("tag", "--no-sign", "v2026.11.22");
  const options = { ...f.options, releaseWindows: resolveReleaseTagWindows({ cwd: f.cwd }), check: true };
  const check = writeChangelog(options);
  assert.equal(check.publishedSectionOverrides?.[0]?.redundant, true);
  declareSources(f.cwd, {});
  assert.equal(writeChangelog(options).markdown, check.markdown);
});

test("#476 a seeded sample of edited files has identical preview and apply plans for normalized version keys", async t => {
  const f = await shortenedHistory(t);
  declareSources(f.cwd, { " v2026.011.017 ": "refs/tags/" + SOURCE_TAG });
  let seed = 476;
  for (let i = 0; i < 12; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const baseline = [SHORTENED, COMPLETE, TITLE, SHORTENED.replace(FIRST, FIRST + "- Edits " + seed + "\n")][seed % 4]!;
    writeFileSync(f.output, baseline);
    const options = { ...f.options, mode: seed & 4 ? "prepend" as const : "replace" as const };
    const plan = writeChangelog({ ...options, checkPending: true });
    assert.equal(readFileSync(f.output, "utf8"), baseline);
    const applied = writeChangelog(options);
    assert.equal(plan.markdown, COMPLETE);
    assert.equal(applied.changed, plan.changed);
    assert.equal(readFileSync(f.output, "utf8"), plan.markdown);
  }
  writeFileSync(f.output, SHORTENED);
  const preview = f.run("--stdout", "--mode=prepend");
  assert.equal(preview.status, 0, preview.stderr);
  assert.equal(preview.stdout, COMPLETE);
  assert.equal(readFileSync(f.output, "utf8"), SHORTENED);
  const single = { ...f.options, version: RELEASE, dependencyUntilRef: "v" + RELEASE, releaseWindows: undefined };
  assert.equal(createChangelogExport(single).publishedSectionOverrides, undefined);
  declareSources(f.cwd, { "1.2.3": SOURCE_TAG });
  assert.throws(() => createChangelogExport({ ...single, version: "1.2.3" }), /No release tag for overridden version/u);
});

test("#476 release overrides reject branch lookalikes and ignore a same-named branch when a qualified tag exists", async t => {
  const f = await shortenedHistory(t);
  const name = "heads/main";
  f.git("tag", "--no-sign", name, "refs/tags/" + SOURCE_TAG);
  const releaseWindows = f.options.releaseWindows.map(window => window.releaseTag === SOURCE_TAG ? { ...window, releaseTag: name } : window);
  declareSources(f.cwd, { [OLDEST_RELEASE]: name });
  assert.equal(writeChangelog({ ...f.options, releaseWindows }).markdown, COMPLETE);
  declareSources(f.cwd, { [OLDEST_RELEASE]: "v" + OLDEST_RELEASE });
  assert.equal(writeChangelog(f.options).markdown, SHORTENED);
  declareSources(f.cwd, { [OLDEST_RELEASE]: SOURCE_TAG });
  assert.equal(writeChangelog({ ...f.options, limit: 1, check: true }).publishedSectionOverrides, undefined);
});

test("#476 plain trackers still render without Git and explicit tag restoration refuses before touching output", async t => {
  const { cwd, root } = await trackerFixture(t, "pm-restore-no-git-", "restore");
  const output = join(cwd, "CHANGELOG.md");
  declareSources(cwd, { [OLDEST_RELEASE]: SOURCE_TAG });
  const args = [resolve("dist/cli.js"), "--pm-root", root, "--pm-bin", resolve("node_modules/.bin/pm"), "--output", output];
  const plain = runNodeFixture(args, cwd, fixtureEnvironment());
  assert.equal(plain.status, 0, plain.stderr);
  const before = readFileSync(output, "utf8");
  const windows = [{ heading: OLDEST_RELEASE, releaseTag: "v" + OLDEST_RELEASE }];
  assert.throws(() => writeChangelog({ output, gitCwd: cwd, releaseWindows: windows, items: [] }), /needs a git repository/u);
  const tagged = runNodeFixture([...args, "--all-release-tags"], cwd, fixtureEnvironment());
  assert.notEqual(tagged.status, 0);
  assert.match(tagged.stderr, /needs a git repository/u);
  assert.equal(readFileSync(output, "utf8"), before);
  initGitFixture(cwd);
  for (const cli of ["src/cli.ts", "dist/cli.js"]) {
    const empty = runNodeFixture([resolve(cli), ...args.slice(1), "--all-release-tags"], cwd, fixtureEnvironment());
    assert.equal(empty.status, 1, empty.stderr);
    assert.match(empty.stderr, /INVALID_PUBLISHED_SECTION_OVERRIDE/u);
  }
  const { commands } = await activateChangelog();
  await assert.rejects(() => runRegisteredCommandForTest(commands, {
    command: "changelog generate", options: { "all-release-tags": true, output }, pmRoot: root,
  }), /Published section overrides require release tags/u);
  assert.equal(readFileSync(output, "utf8"), before);
});

test("#476 an ancestor on a merged maintenance branch stays outside the ordinary publication candidates", async t => {
  const f = await shortenedHistory(t);
  f.git("checkout", "-b", "maintenance", SOURCE_TAG);
  writeFileSync(f.output, TITLE + "## 2026.11.21\n\n- Side release\n\n" + RESTORED);
  f.commit("2026-11-21T12:00:00Z", true);
  f.git("tag", "--no-sign", "v2026.11.21");
  f.git("checkout", "main");
  f.git("merge", "--no-ff", "-s", "ours", "-m", "Merge maintenance", "maintenance");
  f.git("merge-base", "--is-ancestor", "refs/tags/v2026.11.21", "HEAD");
  declareSources(f.cwd, { [OLDEST_RELEASE]: "v2026.11.21" });
  const releaseWindows = resolveReleaseTagWindows({ cwd: f.cwd });
  assert.throws(() => writeChangelog({ ...f.options, releaseWindows }), /eligible release tag/u);
});

const DISPLACED_ENTRY = "- Keep the original *wording* [and link][moved].  \n  Follow-up text.";
const MOVED_DEFINITION = "[moved]: https://example.org/issues/513 \"Original title\"";
const INLINE_DISPLACED = DISPLACED_ENTRY.replace("[and link][moved]", "[and link](https://example.org/issues/513)");
const SHIFTED_FIRST = FIRST.replace("2026-11-17", "2026-11-19");

/** Publish the candidate history in the fixture and resolve its current windows. */
function publishWidenedHistory(f: Awaited<ReturnType<typeof overrideEdgeHistory>>, markdown: string,
  cut = "2026-11-21T12:00:00Z") {
  writeFileSync(f.output, markdown);
  f.commit(cut, true);
  f.git("tag", "--no-sign", "-f", `v${RELEASE}`);
  return { ...f.options, releaseWindows: resolveReleaseTagWindows({ cwd: f.cwd }) };
}

/** Publish a widened version of the first section with one already shipped entry. */
async function displacedHistory(t: TestContext, target: "missing-entry" | "has-entry" | "unpublished" | "draft-entry" = "missing-entry") {
  const entry = target === "has-entry" ? INLINE_DISPLACED : DISPLACED_ENTRY;
  const taggedTarget = target === "has-entry" ? SECOND + "\n" + entry + "\n"
    : target === "unpublished" || target === "draft-entry" ? "" : SECOND;
  const f = await overrideEdgeHistory(t, FIRST, taggedTarget);
  const displaced = SHIFTED_FIRST + "\n" + entry + "\n" + (target === "has-entry" ? "" : "\n" + MOVED_DEFINITION + "\n");
  const draft = target === "draft-entry" ? SECOND + "\n" + DISPLACED_ENTRY + "\n\n" + MOVED_DEFINITION + "\n" : taggedTarget;
  const options = publishWidenedHistory(f, TITLE + THIRD + "\n" + draft + "\n" + displaced);
  return { ...f, options, displaced };
}

/** Declare the reviewed destination using the original list item's Markdown. */
function declareRelocation(cwd: string, target: string, entry = DISPLACED_ENTRY): void {
  declareSources(cwd, { [OLDEST_RELEASE]: { tag: `v${OLDEST_RELEASE}`, relocateDisplacedEntries: { [entry]: target } } });
}

for (const state of ["missing-entry", "has-entry"] as const) {
  test(`#513 restores the heading and reconciles a published target with ${state}`, async t => {
    const f = await displacedHistory(t, state);
    const entry = state === "has-entry" ? INLINE_DISPLACED : DISPLACED_ENTRY;
    declareRelocation(f.cwd, SOURCE_TAG, entry);
    const before = readFileSync(f.output, "utf8");
    const preview = createChangelogExport(f.options);
    const expected = { markdown: entry, targetVersion: PRIOR_RELEASE, targetTag: SOURCE_TAG,
      targetHeading: PRIOR_HEADING.slice(3), action: state === "has-entry" ? "already_present" : "relocated" };
    const report = preview.publishedSectionOverrides?.[0];
    assert.deepEqual(report?.restoredHeading, { previous: SHIFTED_FIRST.split("\n")[0]!.slice(3), restored: FIRST.split("\n")[0]!.slice(3) });
    assert.deepEqual(report?.displacedEntries, [expected]);
    assert.match(preview.markdown, /## 2026\.11\.18[^]*Keep the original[^]*## 2026\.11\.17 - 2026-11-17/u);
    if (state === "missing-entry") assert.ok(preview.markdown.includes(MOVED_DEFINITION));
    assert.equal(preview.markdown.split(entry).length - 1, 1);
    assert.equal(readFileSync(f.output, "utf8"), before);
    const cli = f.run("--stdout", "--json");
    assert.equal(cli.status, 0, cli.stderr);
    assert.deepEqual(JSON.parse(cli.stdout).published_section_overrides, [report]);
    assert.deepEqual(JSON.parse(cli.stdout).markdown, preview.markdown);
    const json = f.run("--changelog-json");
    assert.equal(json.status, 0, json.stderr);
    assert.deepEqual(JSON.parse(json.stdout).published_section_overrides[0].displacedEntries, [expected]);
    for (const mode of ["replace", "prepend"] as const) {
      writeFileSync(f.output, before);
      const written = writeChangelog({ ...f.options, mode });
      assert.deepEqual(written.publishedSectionOverrides, [report]);
      assert.equal(written.markdown, preview.markdown);
      assert.equal(writeChangelog({ ...f.options, mode, check: true }).changed, false);
    }
    const limited = createChangelogExport({ ...f.options, sinceVersion: PRIOR_RELEASE });
    assert.doesNotMatch(limited.markdown, /^## 2026\.11\.17/mu);
    assert.ok(limited.markdown.includes(entry));
    const document = buildChangelogDocument({ ...f.options, sinceVersion: PRIOR_RELEASE });
    assert.deepEqual(document.published_section_overrides, [{ ...report, markdown: FIRST }]);
  });
}

for (const state of ["unpublished", "draft-entry", "absent", "unmapped", "source", "absent-alias"] as const) {
  test(`#513 refuses a displaced entry for target state ${state} before writing`, async t => {
    const f = await displacedHistory(t, state === "unpublished" || state === "draft-entry" ? state : "missing-entry");
    const targets = { absent: "v2026.11.99", source: `v${OLDEST_RELEASE}`, "absent-alias": PRIOR_RELEASE };
    const target = state in targets ? targets[state as keyof typeof targets] : SOURCE_TAG;
    if (state === "unmapped") {
      declareSources(f.cwd, { [OLDEST_RELEASE]: { tag: `v${OLDEST_RELEASE}`, relocateDisplacedEntries: {} } });
    } else {
      declareRelocation(f.cwd, target);
    }
    const before = readFileSync(f.output, "utf8");
    assert.throws(() => writeChangelog(f.options), { code: "PUBLISHED_SECTION_RELOCATION_NO_TARGET" });
    assert.throws(() => createChangelogExport(f.options), { code: "PUBLISHED_SECTION_RELOCATION_NO_TARGET" });
    const cli = f.run("--stdout", "--json");
    assert.equal(cli.status, 1, cli.stderr);
    assert.equal(JSON.parse(cli.stderr.trim().split("\n").at(-1)!).error.code, "PUBLISHED_SECTION_RELOCATION_NO_TARGET");
    assert.equal(readFileSync(f.output, "utf8"), before);
  });
}

test("#513 leaves string overrides on the existing write path", async t => {
  const f = await displacedHistory(t);
  declareSources(f.cwd, {});
  const withoutOverride = createChangelogExport(f.options);
  assert.match(withoutOverride.markdown, /2026\.11\.17 - 2026-11-19/u);
  declareSources(f.cwd, { [OLDEST_RELEASE]: `v${OLDEST_RELEASE}` });
  const legacy = createChangelogExport(f.options);
  assert.doesNotMatch(legacy.markdown, /Keep the original/u);
  assert.equal(legacy.publishedSectionOverrides?.[0]?.displacedEntries, undefined);
});

test("#513 refuses a published target from a merged side branch", async t => {
  const f = await displacedHistory(t);
  const sideTag = "v2026.11.18-1";
  f.git("checkout", "-b", "maintenance", `refs/tags/v${OLDEST_RELEASE}`);
  writeFileSync(f.output, TITLE + SECOND.replace(PRIOR_RELEASE, "2026.11.18-1"));
  f.commit("2026-11-18T13:00:00Z", true);
  f.git("tag", "--no-sign", sideTag);
  f.git("checkout", "main");
  f.git("-c", "commit.gpgsign=false", "merge", "--no-ff", "-s", "ours", "-m", "Record maintenance merge", "maintenance");
  declareRelocation(f.cwd, sideTag);
  const options = { ...f.options, releaseWindows: resolveReleaseTagWindows({ cwd: f.cwd, includeOrphaned: true }) };
  assert.ok(options.releaseWindows.some(window => window.releaseTag === sideTag));
  assert.throws(() => writeChangelog(options), { code: "PUBLISHED_SECTION_RELOCATION_NO_TARGET" });
  assertPublicationRefusalParity(options, "PUBLISHED_SECTION_RELOCATION_NO_TARGET");
});

test("#513 published corrections survive a later release and make the override redundant", async t => {
  const f = await displacedHistory(t);
  declareRelocation(f.cwd, SOURCE_TAG);
  const initial = writeChangelog(f.options);
  writeFileSync(f.output, initial.markdown.replace(TITLE, TITLE + THIRD.replace(RELEASE, "2026.11.22") + "\n"));
  f.commit("2026-11-22T12:00:00Z", true);
  f.git("tag", "--no-sign", "v2026.11.22");
  const released = createChangelogExport({ ...f.options, releaseWindows: resolveReleaseTagWindows({ cwd: f.cwd }) });
  assert.equal(released.publishedSectionOverrides?.[0]?.redundant, true);
  assert.equal(released.publishedSectionOverrides?.[0]?.displacedEntries?.[0]?.action, "already_present");
  assert.equal(released.markdown.split(DISPLACED_ENTRY).length - 1, 1);
  declareSources(f.cwd, {});
  assert.equal(createChangelogExport({ ...f.options, releaseWindows: resolveReleaseTagWindows({ cwd: f.cwd }) }).markdown, released.markdown);
});

test("#536 a republished own-tag heading keeps reconciled entries at their destinations", async t => {
  const f = await headingTagHistory(t);
  const extra = INLINE_DISPLACED.replaceAll("\n", "\r\n");
  const choices = { ...OWN_HEADING_SOURCE, relocateDisplacedEntries: { [INLINE_DISPLACED]: SOURCE_TAG } };
  declareSources(f.cwd, { [OLDEST_RELEASE]: choices });
  const options = publishWidenedHistory(f, TITLE + THIRD + "\n" + f.original.slice(TITLE.length) + `\r\n${extra}\r\n`);
  const written = writeChangelog(options);
  assert.equal(written.publishedSectionOverrides?.[0]?.displacedEntries?.[0]?.action, "relocated");

  writeFileSync(f.output, written.markdown.replace(TITLE, TITLE + THIRD.replace(RELEASE, "2026.11.22") + "\n"));
  f.commit("2026-11-22T12:00:00Z", true);
  f.git("tag", "--no-sign", "v2026.11.22");
  const released = createChangelogExport({ ...options, releaseWindows: resolveReleaseTagWindows({ cwd: f.cwd }) });
  const receipt = released.publishedSectionOverrides?.[0];
  assert.deepEqual([receipt?.redundant, receipt?.headingTag, receipt?.displacedEntries?.[0]?.action],
    [true, OWN_HEADING_TAG, "already_present"]);
  assert.equal(released.markdown.replaceAll("\r\n", "\n").split(INLINE_DISPLACED).length, 2);
});

test("#513 emits the same report in hosted JSON, TOON and a tagged export", async t => {
  const f = await displacedHistory(t);
  declareRelocation(f.cwd, SOURCE_TAG);
  installBuiltExtension(f.pmRoot, true);
  const args = ["--output=CHANGELOG.md", "--check-preview", "--no-verify-remote-release-tags"];
  const expected = createChangelogExport(f.options).publishedSectionOverrides;
  for (const json of [true, false]) {
    const result = runOverrideHost(f, json, ...args);
    assert.equal(result.status, 0, result.stderr);
    const report = decodeReport(result.stdout, json) as { published_section_overrides: unknown };
    assert.deepEqual(report.published_section_overrides, expected);
  }
  const exportResult = runNodeFixture([resolve("node_modules/@unbrained/pm-cli/dist/cli.js"),
    "--path", f.pmRoot, "changelog", "export", "--format", "json", "--release-version", PRIOR_RELEASE, "--until-release-tag",
    "--include-empty", "--no-dependency-updates"], f.cwd, fixtureEnvironment());
  assert.equal(exportResult.status, 0, exportResult.stderr);
  assert.match(exportResult.stdout, /Keep the original/u);

  const before = readFileSync(f.output, "utf8");
  declareRelocation(f.cwd, "v2026.11.99");
  const refused = runOverrideHost(f, true, "--output=CHANGELOG.md", "--no-verify-remote-release-tags");
  assert.notEqual(refused.status, 0);
  assert.match(refused.stdout + refused.stderr, /PUBLISHED_SECTION_RELOCATION_NO_TARGET/u);
  assert.equal(readFileSync(f.output, "utf8"), before);
});

test("#513 refuses a target correction whose link would be shadowed in the final file", async t => {
  const f = await displacedHistory(t);
  declareRelocation(f.cwd, SOURCE_TAG);
  const existing = readFileSync(f.output, "utf8").replace(TITLE, TITLE + "[moved]: /unrelated\n\n");
  writeFileSync(f.output, existing);
  assert.throws(() => writeChangelog({ ...f.options, mode: "prepend" }), {
    code: "PUBLISHED_SECTION_RELOCATION_CONFLICT",
    message: /would hide the entry or change its links/u,
  });
  assert.equal(readFileSync(f.output, "utf8"), existing);
});

test("#513 validates malformed maps and stale or ambiguous entry selections", async t => {
  const f = await displacedHistory(t);
  for (const map of [null, [], { " ": SOURCE_TAG }, { [DISPLACED_ENTRY]: "" }, { [DISPLACED_ENTRY]: false },
    { [DISPLACED_ENTRY]: SOURCE_TAG, [DISPLACED_ENTRY.replaceAll("\n", "\r\n")]: SOURCE_TAG }]) {
    declareSources(f.cwd, { [OLDEST_RELEASE]: { tag: `v${OLDEST_RELEASE}`, relocateDisplacedEntries: map } });
    assert.throws(() => createChangelogExport(f.options), { code: "INVALID_PUBLISHED_SECTION_OVERRIDE" });
  }
  declareSources(f.cwd, { [OLDEST_RELEASE]: { tag: `v${OLDEST_RELEASE}`,
    relocateDisplacedEntries: { [DISPLACED_ENTRY]: SOURCE_TAG, "- Stale entry": SOURCE_TAG } } });
  assert.throws(() => createChangelogExport(f.options), { code: "PUBLISHED_SECTION_RELOCATION_CONFLICT" });
  const options = publishWidenedHistory(f, TITLE + THIRD + "\n" + SECOND + "\n" + f.displaced + "\n" + DISPLACED_ENTRY + "\n",
    "2026-11-22T12:00:00Z");
  declareRelocation(f.cwd, SOURCE_TAG);
  assert.throws(() => createChangelogExport(options), { code: "PUBLISHED_SECTION_RELOCATION_CONFLICT", message: /Indistinguishable/u });
});

test("#513 leaves a non-Git tracker operational", async t => {
  const { root: pmRoot } = await trackerFixture(t, "pm-relocation-no-git-", "relocation");
  await close(pmRoot, "local-close", "Record a local completion", "2026-11-18T08:00:00Z");
  const { items } = await listAllComplete({ includeBody: true }, { pmRoot });
  const result = createChangelogExport({ items, gitCwd: pmRoot });
  assert.match(result.markdown, /Record a local completion/u);
  assert.equal(result.publishedSectionOverrides, undefined);
});

test("#513 preview and apply agree across sampled entry maps and file layouts", async t => {
  const f = await displacedHistory(t);
  const old = `v${OLDEST_RELEASE}`;
  for (let trial = 0; trial < 8; trial++) {
    const sampled = randomInt(100_000);
    const entries = Array.from({ length: 1 + (sampled % 4) }, (_, index) =>
      `- Published entry ${sampled}-${index} ([change](https://example.org/pull/${sampled + index + 1}))`);
    const present = entries.filter((_, index) => (sampled >> index) & 1);
    const previous = TITLE + THIRD + "\n" + SECOND + present.join("\n") + "\n\n"
      + SHIFTED_FIRST + entries.join("\n") + "\n";
    const lineEnding = trial % 2 ? "\r\n" : "\n";
    const tagged = publishWidenedHistory(f, previous.replaceAll("\n", lineEnding), `2026-11-22T12:00:0${trial}Z`);
    const moves = new Map(entries.map(entry => [entry, SOURCE_TAG]));
    const shouldRefuse = trial % 3 === 0;
    if (shouldRefuse) moves.delete(entries[0]!);
    declareSources(f.cwd, { [OLDEST_RELEASE]: { tag: old, relocateDisplacedEntries: Object.fromEntries(moves) } });
    const options = { ...tagged, mode: trial % 2 ? "prepend" as const : "replace" as const };
    if (shouldRefuse) {
      for (const check of [true, false]) {
        assert.throws(() => writeChangelog({ ...options, check }), { code: "PUBLISHED_SECTION_RELOCATION_NO_TARGET" });
      }
      assert.equal(readFileSync(f.output, "utf8"), previous.replaceAll("\n", lineEnding));
      continue;
    }
    const preview = writeChangelog({ ...options, check: true });
    const written = writeChangelog(options);
    assert.deepEqual(written, preview);
    assert.deepEqual(written.publishedSectionOverrides?.[0]?.displacedEntries?.map(entry => entry.action),
      entries.map(entry => present.includes(entry) ? "already_present" : "relocated"));
    assert.equal(readFileSync(f.output, "utf8"), preview.markdown);
  }
});

test("#513 copies only the definitions that the relocated entry uses", async t => {
  const f = await displacedHistory(t);
  const entry = "- Preserve [a link][used], ![an image][used], and a footnote[^detail].";
  const definitions = "[used]: /retained \"original title\"\n[used]: /shadowed\n[unused]: /unrelated\n\n"
    + "[^detail]: See the [nested reference][nested].\n\n[nested]: /nested-destination\n";
  const options = publishWidenedHistory(f, TITLE + THIRD + "\n" + SECOND + "\n" + SHIFTED_FIRST + "\n" + entry + "\n\n" + definitions);
  declareRelocation(f.cwd, SOURCE_TAG, entry);
  const result = createChangelogExport(options);
  assert.match(result.markdown, /\[used\]: \/retained "original title"[^]*\[\^detail\]: See the \[nested reference\]\[nested\][^]*\[nested\]: \/nested-destination/u);
  assert.doesNotMatch(result.markdown, /\/shadowed|\/unrelated/u);
});

test("#513 restores a heading with an empty map when no entry was displaced", async t => {
  const f = await overrideEdgeHistory(t, FIRST, SECOND);
  const options = publishWidenedHistory(f, TITLE + THIRD + "\n" + SECOND + "\n" + SHIFTED_FIRST);
  declareSources(f.cwd, { [OLDEST_RELEASE]: { tag: `v${OLDEST_RELEASE}`, relocateDisplacedEntries: {} } });
  const result = createChangelogExport(options);
  assert.match(result.markdown, /2026\.11\.17 - 2026-11-17/u);
  assert.deepEqual(result.publishedSectionOverrides?.[0]?.displacedEntries, []);
});

test("#513 refuses a relocated definition that would shadow another entry's link", async t => {
  const f = await displacedHistory(t);
  declareRelocation(f.cwd, SOURCE_TAG);
  const existing = readFileSync(f.output, "utf8") + "\n# Appendix\n\n[Other notes][moved]\n\n[moved]: /unrelated\n";
  writeFileSync(f.output, existing);
  assert.throws(() => writeChangelog({ ...f.options, mode: "prepend" }), {
    code: "PUBLISHED_SECTION_RELOCATION_CONFLICT",
    message: /shadow a different definition/u,
  });
  assert.equal(readFileSync(f.output, "utf8"), existing);
  writeFileSync(f.output, existing.replace("[moved]: /unrelated", MOVED_DEFINITION));
  assert.doesNotThrow(() => writeChangelog({ ...f.options, mode: "prepend", check: true }));
});

test("#513 reports both sides of a scoped release export without adding an out-of-scope heading", async t => {
  const f = await displacedHistory(t);
  declareRelocation(f.cwd, `refs/tags/${SOURCE_TAG}`);
  const result = createChangelogExport({ ...f.options, releaseWindows: undefined, version: OLDEST_RELEASE,
    dependencyUntilRef: `v${OLDEST_RELEASE}`, respectItemRelease: true });
  assert.match(result.markdown, /^## 2026\.11\.17 - 2026-11-17$/mu);
  assert.doesNotMatch(result.markdown, /^## 2026\.11\.18/mu);
  assert.deepEqual(result.publishedSectionOverrides?.[0]?.displacedEntries?.map(entry => entry.targetTag), [SOURCE_TAG]);

  const target = createChangelogExport({ ...f.options, releaseWindows: undefined, version: PRIOR_RELEASE,
    dependencyUntilRef: SOURCE_TAG, respectItemRelease: true });
  assert.match(target.markdown, /^## 2026\.11\.18 - 2026-11-18$/mu);
  assert.doesNotMatch(target.markdown, /^## 2026\.11\.17/mu);
  assert.ok(target.markdown.includes(DISPLACED_ENTRY));
  assert.deepEqual(target.publishedSectionOverrides?.[0]?.displacedEntries, result.publishedSectionOverrides?.[0]?.displacedEntries);

  const unrelated = createChangelogExport({ ...f.options, sinceVersion: RELEASE });
  assert.equal(unrelated.publishedSectionOverrides, undefined);
  const singleOther = { ...f.options, releaseWindows: undefined, version: RELEASE, dependencyUntilRef: `v${RELEASE}` };
  assert.equal(createChangelog(singleOther).publishedSectionOverrides, undefined);
  assert.equal(buildChangelogDocument(singleOther).published_section_overrides, undefined);
});

test("#513 accepts an exact same-commit release-tag alias", async t => {
  const f = await displacedHistory(t);
  f.git("tag", "--no-sign", PRIOR_RELEASE, `refs/tags/${SOURCE_TAG}`);
  const releaseWindows = resolveReleaseTagWindows({ cwd: f.cwd });
  const retainedName = releaseWindows.find(window => window.releaseTag === SOURCE_TAG || window.releaseTag === PRIOR_RELEASE)!.releaseTag;
  const alias = retainedName === SOURCE_TAG ? PRIOR_RELEASE : SOURCE_TAG;
  declareRelocation(f.cwd, alias);
  const result = createChangelogExport({ ...f.options, releaseWindows });
  assert.equal(result.publishedSectionOverrides?.[0]?.displacedEntries?.[0]?.targetTag, alias);
  assert.match(result.markdown, /### Published corrections/u);
});

for (const state of ["unused-identical-definition", "different-definition"] as const) {
  test(`#513 reconciles a target with an ${state}`, async t => {
    const target = state === "unused-identical-definition" ? SECOND + "\n" + MOVED_DEFINITION + "\n"
      : SECOND + "\n" + DISPLACED_ENTRY + "\n\n" + MOVED_DEFINITION.replace("/issues/513", "/issues/512") + "\n";
    const f = await overrideEdgeHistory(t, FIRST, target);
    const options = publishWidenedHistory(f, TITLE + THIRD + "\n" + SHIFTED_FIRST + DISPLACED_ENTRY + "\n\n" + MOVED_DEFINITION + "\n");
    declareRelocation(f.cwd, SOURCE_TAG);
    if (state === "different-definition") {
      assert.throws(() => createChangelogExport(options), {
        code: "PUBLISHED_SECTION_RELOCATION_CONFLICT",
        message: /existing entry resolves to different Markdown definitions/u,
      });
    } else {
      const result = createChangelogExport(options);
      assert.equal(result.markdown.split(MOVED_DEFINITION).length - 1, 1);
      assert.ok(result.markdown.includes(DISPLACED_ENTRY));
    }
  });
}

test("#513 refuses a tag whose own published section cannot precede another heading", async t => {
  const f = await overrideEdgeHistory(t, FIRST, SECOND + "\n```text\nUnterminated example\n");
  const options = publishWidenedHistory(f, TITLE + THIRD + "\n" + SECOND + "\n" + SHIFTED_FIRST + DISPLACED_ENTRY + "\n\n" + MOVED_DEFINITION + "\n");
  declareRelocation(f.cwd, SOURCE_TAG);
  assert.throws(() => createChangelogExport(options), { code: "PUBLISHED_SECTION_RELOCATION_NO_TARGET" });
  assertPublicationRefusalParity(options, "PUBLISHED_SECTION_RELOCATION_NO_TARGET");
});

/** Require projection limits and output formats to preserve a publication refusal verbatim. */
function assertPublicationRefusalParity(options: ReturnType<typeof publishWidenedHistory>, code: string) {
  let message = "";
  assert.throws(() => createChangelogExport(options), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.equal((error as Error & { code?: string }).code, code);
    message = error.message;
    return true;
  });
  const full = { code, message };
  for (const scope of [{ limit: 1 }, { sinceVersion: RELEASE }, ...[OLDEST_RELEASE, PRIOR_RELEASE, RELEASE].map(version => ({
    releaseWindows: undefined, version, dependencyUntilRef: `v${version}`, respectItemRelease: true,
  }))]) {
    const scoped = { ...options, ...scope };
    assert.throws(() => createChangelogExport(scoped), full, JSON.stringify(scope));
    assert.throws(() => createChangelog(scoped), full, JSON.stringify(scope));
    assert.throws(() => buildChangelogDocument(scoped), full, JSON.stringify(scope));
    assert.throws(() => writeChangelog({ ...scoped, check: true }), full, JSON.stringify(scope));
  }
}

test("#513 review refuses a conflicting destination in full and scoped publication plans", async t => {
  const f = await overrideEdgeHistory(t, FIRST, SECOND + "\n[moved]: /different\n");
  const options = publishWidenedHistory(f, TITLE + THIRD + "\n" + SHIFTED_FIRST + DISPLACED_ENTRY + "\n\n" + MOVED_DEFINITION + "\n");
  declareRelocation(f.cwd, SOURCE_TAG);
  assertPublicationRefusalParity(options, "PUBLISHED_SECTION_RELOCATION_CONFLICT");
});

test("#513 review refuses a hidden Markdown reference conflict in every export scope", async t => {
  const f = await overrideEdgeHistory(t, FIRST + "\n- Read [guide][shared].\n\n[shared]: /original\n",
    SECOND + "\n[shared]: /different\n");
  const options = publishWidenedHistory(f, TITLE + THIRD + "\n" + SECOND + "\n[shared]: /different\n\n" + FIRST);
  assertPublicationRefusalParity(options, "INVALID_PUBLISHED_SECTION_OVERRIDE");
});

test("#513 review includes inherited sections in cross-release reference validation", async t => {
  const f = await overrideEdgeHistory(t, FIRST + "\n[shared]: /original\n", "");
  const options = publishWidenedHistory(f, TITLE + THIRD + "\n" + FIRST);
  writeFileSync(f.output, TITLE + THIRD + "\n" + SECOND + "\n[shared]: /different\n\n" + FIRST);
  f.commit("2026-11-22T12:00:00Z", true);
  assertPublicationRefusalParity(options, "INVALID_PUBLISHED_SECTION_OVERRIDE");
});

/** Prepare a named release whose old draft shares a reference label with a restored release. */
async function preparedOverrideHistory(t: TestContext, second: string, withReplacement = true) {
  const restored = FIRST + "\n- Read [guide][shared].\n\n[shared]: /original\n";
  const f = await overrideEdgeHistory(t, restored, second);
  const stale = TITLE + HEADING + "\n\n- Obsolete draft.\n\n[shared]: /old\n\n" + second + "\n" + FIRST;
  writeFileSync(f.output, stale);
  if (withReplacement) {
    await close(f.pmRoot, "prepared-fix", "Replace the old draft", "2026-11-19T08:00:00Z", { release: RELEASE });
  }
  const { items } = await listAllComplete({ includeBody: true }, { pmRoot: f.pmRoot });
  const releaseWindows = resolveReleaseTagWindows({ cwd: f.cwd, pendingVersion: RELEASE, pendingTimestamp: CUT });
  return { ...f, stale, options: { ...f.options, items, releaseWindows, respectItemRelease: true } };
}

for (const mode of ["replace", "prepend"] as const) {
  test(`#513 review validates the replacement notes instead of the stale named draft in ${mode} mode`, async t => {
    const f = await preparedOverrideHistory(t, SECOND);
    const options = { ...f.options, mode };
    for (const scope of [{}, { limit: 1 }, { sinceVersion: RELEASE }]) {
      const preview = writeChangelog({ ...options, ...scope, check: true });
      assert.match(preview.markdown, /## 2026\.11\.19 - 2026-11-19[^]*Replace the old draft/u);
      assert.doesNotMatch(preview.markdown, /Obsolete draft|\[shared\]: \/old/u);
      assert.equal(readFileSync(f.output, "utf8"), f.stale);
    }
    const preview = writeChangelog({ ...options, check: true });
    assert.match(preview.markdown, /\[shared\]: \/original/u);
    assert.equal(writeChangelog(options).markdown, preview.markdown);
    assert.equal(readFileSync(f.output, "utf8"), preview.markdown);
    assert.equal(writeChangelog({ ...options, checkPending: true }).changed, false);
  });
}

test("#513 review validates an empty replacement that removes the stale named draft", async t => {
  const f = await preparedOverrideHistory(t, SECOND, false);
  const preview = writeChangelog({ ...f.options, check: true });
  assert.doesNotMatch(preview.markdown, /## 2026\.11\.19|Obsolete draft|\[shared\]: \/old/u);
  assert.match(preview.markdown, /\[shared\]: \/original/u);
  assert.equal(readFileSync(f.output, "utf8"), f.stale);
  assert.equal(writeChangelog(f.options).markdown, preview.markdown);
});

test("#513 review refuses references that survive named draft replacement in any scope", async t => {
  const f = await preparedOverrideHistory(t, SECOND + "\n[shared]: /different\n");
  const expected = { code: "INVALID_PUBLISHED_SECTION_OVERRIDE",
    message: `Conflicting destinations for Markdown reference "shared" in release sections ${PRIOR_HEADING.slice(3)}, ${OLDEST_HEADING.slice(3)}.` };
  for (const scope of [{}, { limit: 1 }, { sinceVersion: RELEASE }]) {
    assert.throws(() => writeChangelog({ ...f.options, ...scope, check: true }), expected);
    assert.throws(() => writeChangelog({ ...f.options, ...scope }), expected);
    assert.equal(readFileSync(f.output, "utf8"), f.stale);
  }
});

test("#513 review refuses an ineligible hidden source or destination in every export scope", async t => {
  const f = await displacedHistory(t);
  declareRelocation(f.cwd, "v2026.11.99");
  assertPublicationRefusalParity(f.options, "PUBLISHED_SECTION_RELOCATION_NO_TARGET");
  declareSources(f.cwd, { [OLDEST_RELEASE]: { tag: `v${OLDEST_RELEASE}`, relocateDisplacedEntries: {} } });
  assertPublicationRefusalParity(f.options, "PUBLISHED_SECTION_RELOCATION_NO_TARGET");
  declareSources(f.cwd, { [OLDEST_RELEASE]: "v2026.11.99" });
  assertPublicationRefusalParity(f.options, "INVALID_PUBLISHED_SECTION_OVERRIDE");
});

test("#513 review reports an invalid override for a scoped export with no discovered tags", async t => {
  const f = await fixture(t);
  f.commit("2026-11-17T12:00:00Z", false);
  const tag = `v${OLDEST_RELEASE}`;
  declareSources(f.cwd, { [OLDEST_RELEASE]: tag });
  assert.throws(() => createChangelogExport({ gitCwd: f.cwd, items: [], version: OLDEST_RELEASE, dependencyUntilRef: tag }),
    { code: "INVALID_PUBLISHED_SECTION_OVERRIDE", message: `No release tag for overridden version ${OLDEST_RELEASE}.` });
});

test("#513 review relocates to a published heading without a trailing newline", async t => {
  const f = await overrideEdgeHistory(t, FIRST, SECOND);
  writeFileSync(f.output, TITLE + PRIOR_HEADING);
  f.commit("2026-11-20T10:00:00Z", true);
  f.git("tag", "--no-sign", "-f", SOURCE_TAG);
  const options = publishWidenedHistory(f, TITLE + THIRD + "\n" + SHIFTED_FIRST + INLINE_DISPLACED + "\n");
  declareRelocation(f.cwd, SOURCE_TAG, INLINE_DISPLACED);
  const result = createChangelogExport({ ...options, dependencyUpdates: true });
  assert.ok(result.markdown.includes(PRIOR_HEADING + "\n\n### Published corrections\n\n" + INLINE_DISPLACED));
});

test("#513 review a scoped file preview validates a hidden target against the retained preamble", async t => {
  const f = await displacedHistory(t);
  declareRelocation(f.cwd, SOURCE_TAG);
  const existing = TITLE + "[moved]: /unrelated\n\n" + FIRST;
  writeFileSync(f.output, existing);
  const guard = { code: "PUBLISHED_SECTION_RELOCATION_CONFLICT", message: /would hide the entry or change its links/u };
  assert.throws(() => writeChangelog({ ...f.options, mode: "prepend", check: true }), guard);
  assert.throws(() => writeChangelog({ ...f.options, mode: "prepend", check: true, limit: 1 }), guard);
  assert.equal(readFileSync(f.output, "utf8"), existing);
});

for (const version of [OLDEST_RELEASE, PRIOR_RELEASE]) {
  test(`#513 review a valid scoped file preview keeps the other release in the file for ${version}`, async t => {
    const f = await displacedHistory(t);
    declareRelocation(f.cwd, SOURCE_TAG);
    const before = readFileSync(f.output, "utf8");
    const full = writeChangelog({ ...f.options, mode: "prepend", check: true });
    const scoped = writeChangelog({ ...f.options, releaseWindows: undefined, version,
      dependencyUntilRef: `v${version}`, respectItemRelease: true, mode: "prepend", check: true });
    assert.deepEqual(scoped.publishedSectionOverrides, full.publishedSectionOverrides);
    assert.ok(scoped.markdown.includes(version === OLDEST_RELEASE ? SECOND : f.displaced));
    assert.equal(readFileSync(f.output, "utf8"), before);
  });
}

test("#513 review a scoped write cannot remove the only copy of a displaced entry", async t => {
  const f = await displacedHistory(t);
  declareRelocation(f.cwd, SOURCE_TAG);
  const existing = TITLE + THIRD + "\n" + f.displaced;
  writeFileSync(f.output, existing);
  const options = { ...f.options, releaseWindows: undefined, version: OLDEST_RELEASE,
    dependencyUntilRef: `v${OLDEST_RELEASE}`, respectItemRelease: true, mode: "prepend" as const };
  const preview = writeChangelog({ ...options, check: true });
  assert.equal(regenerationClearsCheck(existing, preview.markdown, options), false);
  assert.throws(() => writeChangelog(options), { code: "PUBLISHED_SECTION_RELOCATION_CONFLICT" });
  assert.equal(readFileSync(f.output, "utf8"), existing);

  declareSources(f.cwd, { [OLDEST_RELEASE]: "v2026.11.99" });
  assert.throws(() => regenerationClearsCheck(existing, preview.markdown, options), { code: "INVALID_PUBLISHED_SECTION_OVERRIDE" });
});

/** Restore the oldest release while checking that its destination supplies the sole copy. */
function restoreWithRetainedDestination(options: Parameters<typeof writeChangelog>[0], entry: string) {
  const result = writeChangelog({ ...options, releaseWindows: undefined, version: OLDEST_RELEASE,
    dependencyUntilRef: `v${OLDEST_RELEASE}`, respectItemRelease: true, mode: "prepend" });
  assert.equal(result.publishedSectionOverrides?.[0]?.displacedEntries?.[0]?.action, "already_present");
  assert.equal(result.markdown.split(entry).length - 1, 1);
  return result;
}

test("#513 review a scoped write can retain a destination with the original entry", async t => {
  const f = await displacedHistory(t, "has-entry");
  declareSources(f.cwd, {
    [OLDEST_RELEASE]: { tag: `v${OLDEST_RELEASE}`, relocateDisplacedEntries: { [INLINE_DISPLACED]: SOURCE_TAG } },
    [PRIOR_RELEASE]: SOURCE_TAG,
  });
  restoreWithRetainedDestination(f.options, INLINE_DISPLACED);

  const destination = writeChangelog({ ...f.options, releaseWindows: undefined, version: PRIOR_RELEASE,
    dependencyUntilRef: SOURCE_TAG, respectItemRelease: true, mode: "prepend" });
  assert.equal(destination.markdown.split(INLINE_DISPLACED).length - 1, 1);
  const full = writeChangelog({ ...f.options, mode: "prepend" });
  assert.equal(full.markdown, destination.markdown);
});

/** Publish an older copy with missing entries and a newer copy with a later addition. */
async function additiveHistory(t: TestContext, body: string, latest: string) {
  const f = await threeReleases(t);
  writeFileSync(f.output, TITLE + SECOND + "\n" + OLDEST_HEADING + "\n\n" + body);
  f.commit("2026-11-18T12:00:00Z", true);
  f.git("tag", "--no-sign", SOURCE_TAG);
  const current = TITLE + THIRD + "\n" + SECOND + "\n" + latest;
  cutNewest(f, current);
  const options = await afterCutOptions(f);
  return { ...f, options, current };
}

const ADDITIVE_SOURCE = { restoreMissingEntriesFrom: SOURCE_TAG };

test("#568 restores before and between published neighbours in a tight list", async t => {
  const subsection = "### Added\n\n";
  const opening = "- Restore \\(first\\)\\!\n";
  const kept = "- Keep (second)!\n";
  const escapedKept = "- Keep \\(second\\)\\!\n";
  const middle = "- Restore \\[third\\]  \n  Continued.\n";
  const last = "- Keep fourth\n";
  const f = await additiveHistory(t, subsection + opening + kept + middle + last,
    OLDEST_HEADING + "\n\n" + subsection + escapedKept + last);
  declareSources(f.cwd, { [OLDEST_RELEASE]: ADDITIVE_SOURCE });

  const planned = writeChangelog({ ...f.options, check: true });
  const expected = f.current.replace(escapedKept + last, opening + escapedKept + middle + last);
  assert.equal(planned.markdown, expected);
  const added = planned.markdown.slice(planned.markdown.indexOf(subsection));
  const list = fromMarkdown(added).children.at(-1);
  assert.ok(list?.type === "list");
  assert.equal(list.spread, false);
  assert.equal(list.children.some(item => item.spread), false);
  assert.equal(list.children.length, 4);
  assert.equal(added.replace(/\\([()[\]!])/gu, "$1"),
    subsection + "- Restore (first)!\n" + kept + "- Restore [third]  \n  Continued.\n" + last);
  assert.equal(readFileSync(f.output, "utf8"), f.current);
  assert.equal(writeChangelog(f.options).markdown, expected);
  assert.equal(writeChangelog(f.options).changed, false);
});

/** Compare a tagged restore with the complete expected changelog bytes. */
async function assertRestoreLayout(t: TestContext, source: string, current: string, additions: string) {
  const subsection = "### Fixed\n\n";
  const f = await additiveHistory(t, subsection + source, OLDEST_HEADING + "\n\n" + subsection + current);
  declareSources(f.cwd, { [OLDEST_RELEASE]: ADDITIVE_SOURCE });
  assert.equal(writeChangelog(f.options).markdown, f.current + additions);
}

test("#568 fallback keeps an indented retained bullet top-level", async t => {
  await assertRestoreLayout(t, "- Restore\n\nSome prose.\n\n  - Keep\n", "  - Keep\n", "\n- Restore\n\n");
});

test("#568 fallback preserves a retained ordered list's numbering", async t => {
  await assertRestoreLayout(t, "7. Restore\n\nA note.\n\n3. Keep\n", "3. Keep\n\nClosing note.\n",
    "\n7. Restore\n\n");
});

test("#568 fallback preserves the relative source order of restored bullets", async t => {
  await assertRestoreLayout(t, "- A\n- X\n- B\n- Y\n", "- B\n- A\n", "\n- X\n\n- Y\n\n");
});

test("#568 fallback preserves main spacing when a restore needs separation", async t => {
  await assertRestoreLayout(t, "- Opening\n- A\n- B\n\nSome prose.\n\n  - Indented\n", "- A\n- B\n",
    "\n- Opening\n\n<!-- -->\n\n  - Indented\n\n");
});

test("#568 fallback appends after indented closing prose", async t => {
  await assertRestoreLayout(t, "100. Keep\n\n- Restore\n", "100. Keep\n\n  Closing note.\n", "\n- Restore\n\n");
});

test("#568 a proposed join with more than one list uses the append layout", () => {
  const section = OLDEST_HEADING + "\n\n";
  const current = section + "* Keep\n";
  const source = section + "+ Restore\n* Keep\n";
  assert.equal(restorePublishedEntries(OLDEST_RELEASE, current, source).markdown, current + "\n+ Restore\n\n");
});

test("#568 final validation falls back only where a definition changes the splice", () => {
  const heading = OLDEST_HEADING + "\n\n";
  const safe = "### Safe\n\n";
  const ref = "### Ref\n\n- Wide keep\n";
  const added = "### Added\n\n- Retained\n";
  const current = heading + safe + "- Keep\n\n" + ref + "\n" + added;
  const source = heading + safe + "- First\n- Keep\n\n"
    + "### Ref\n\n-   Restore [ref]\n\n  [ref]: /ref\n\n"
    + "### Added\n\n-   Restore in Added\n- Retained\n";
  const expected = heading + safe + "- First\n- Keep\n\n"
    + ref + "\n-   Restore [ref]\n\n" + added + "\n-   Restore in Added\n\n  [ref]: /ref\n\n";
  assert.equal(restorePublishedEntries(OLDEST_RELEASE, current, source).markdown, expected);
});

test("#568 nested lists, intervening prose and loose joins use the append layout", () => {
  const section = OLDEST_HEADING + "\n\n### Added\n\n";
  const current = section + "- Keep\n";
  for (const [restore, trailing] of [
    ["- Restore\n  - Child", "\n"],
    ["- Restore", "\n\nSome prose.\n\n"],
    ["- Restore\n\n  A second paragraph.", "\n"],
  ]) {
    const source = section + restore + trailing + "- Keep\n";
    assert.equal(restorePublishedEntries(OLDEST_RELEASE, current, source).markdown, current + "\n" + restore + "\n\n");
  }
  const loose = section + "- First\n\n- Keep\n";
  const source = section + "- Restore\n- First\n- Keep\n";
  assert.equal(restorePublishedEntries(OLDEST_RELEASE, loose, source).markdown, loose + "\n- Restore\n\n");
});

/** Keep the Presets bullet text and linked item identity in the release fixture. */
function presetsBullet(text: string, id: string, folder = "tasks"): string {
  return `- ${text} ([${id}](https://github.com/unbraind/pm-presets/blob/main/.agents/pm/${folder}/${id}.toon))\n`;
}

/** Preview an additive override through the installed host in both machine formats. */
function additiveHostPreviews(f: Awaited<ReturnType<typeof additiveHistory>>) {
  installBuiltExtension(f.pmRoot, true);
  return [true, false].map(json => [json, runOverrideHost({ ...f, receipt: [] }, json, "--output=CHANGELOG.md",
    "--check-preview", "--no-verify-remote-release-tags")] as const);
}

test("#562 restores exactly pm-14it for the Presets 2026.6.3 case and none for 2026.6.1", async t => {
  const dropped = presetsBullet("Add unified presets list/apply + kanban preset + registerItemTypes", "pm-14it", "features");
  const shared = [
    ["Implement presets validate", "all bundled presets parse/load", "pm-e2qb"],
    [String.raw`Implement presets diff <name\>`, "workspace vs preset, --json", "pm-xa8m"],
    [String.raw`Implement presets show <name\>`, "full definition, --json, exit 3", "pm-0r28"],
  ];
  const older = PRIOR_HEADING + "\n\n### Fixed\n\n" +
    presetsBullet("Preset handlers threw plain Error (no exitCode) → runtime double-invocation", "pm-xp9p", "issues");
  const newer = older.replace("(no exitCode)", String.raw`\(no exitCode\)`);
  const laterAddition = "- Keep a later addition\n";
  const changed = OLDEST_HEADING + "\n\n### Added\n\n" + laterAddition + "\n### Other\n\n" +
    shared.map(([title, detail, id]) => presetsBullet(`${title} \\(${detail}\\)`, id!)).join("");
  const source = OLDEST_HEADING + "\n\n### Added\n\n" + dropped + "\n### Other\n\n" +
    shared.map(([title, detail, id]) => presetsBullet(`${title} (${detail})`, id!)).join("");
  const f = await threeReleases(t);
  writeFileSync(f.output, TITLE + older + "\n" + source);
  f.commit("2026-11-18T12:00:00Z", true);
  f.git("tag", "--no-sign", SOURCE_TAG);
  const current = TITLE + THIRD + "\n" + newer + "\n" + changed;
  cutNewest(f, current);
  const options = await afterCutOptions(f);
  const expected = current.replace(laterAddition, laterAddition + dropped);
  declareSources(f.cwd, { [PRIOR_RELEASE]: ADDITIVE_SOURCE, [OLDEST_RELEASE]: ADDITIVE_SOURCE });

  const planned = writeChangelog({ ...options, check: true });
  assert.equal(planned.markdown, expected);
  assert.equal(readFileSync(f.output, "utf8"), current);
  const counts = new Map(planned.publishedSectionOverrides?.map(receipt =>
    [receipt.version, [receipt.restoredEntryCount, receipt.redundant]]));
  assert.deepEqual(counts, new Map([[PRIOR_RELEASE, [0, true]], [OLDEST_RELEASE, [1, false]]]));
  assert.equal(createChangelogExport(options).markdown, expected);
  const document = buildChangelogDocument(options);
  assert.equal(document.published_section_overrides?.find(entry => entry.version === OLDEST_RELEASE)?.markdown,
    expected.slice(expected.indexOf(OLDEST_HEADING)));
  assert.equal(writeChangelog(options).markdown, expected);
  assert.equal(writeChangelog({ ...options, checkPending: true }).changed, false);
  assert.equal(writeChangelog(options).changed, false);

  for (const [json, report] of additiveHostPreviews({ ...f, options, current })) {
    assert.equal(report.status, 0, report.stderr);
    assert.deepEqual((decodeReport(report.stdout, json) as { published_section_overrides: unknown }).published_section_overrides,
      planned.publishedSectionOverrides);
  }
  const cli = f.run("--no-verify-remote-release-tags", "--output=CHANGELOG.md", "--check", "--json");
  assert.equal(cli.status, 0, cli.stderr);
  assert.deepEqual(JSON.parse(cli.stdout).published_section_overrides, planned.publishedSectionOverrides);
});

/** A redundant restore leaves every original byte and the receipt intact. */
async function assertRedundantAdditive(t: TestContext, source: string, current: string) {
  const f = await additiveHistory(t, source, current);
  declareSources(f.cwd, { [OLDEST_RELEASE]: ADDITIVE_SOURCE });
  const result = writeChangelog({ ...f.options, check: true });
  assert.equal(result.markdown, f.current);
  assert.deepEqual(result.publishedSectionOverrides,
    [{ version: OLDEST_RELEASE, tag: SOURCE_TAG, redundant: true, restoredEntryCount: 0 }]);
}

test("#562 checks eligibility using the same escape-aware matches as insertion", async t => {
  const current = FIRST + String.raw`- Keep <kbd>Enter</kbd> \(already published\)\! @tag` + "\n";
  const source = "- Keep <kbd>Enter</kbd> (already published)! \\@tag\n";
  await assertRedundantAdditive(t, source, current);
});

test("#562 preserves distinct CommonMark syntax, code, non-ASCII and non-punctuation backslashes", () => {
  const section = OLDEST_HEADING + "\n\n";
  const current = section + "- Read *text* and `a.b` and café in a path\n";
  const source = section + "- Read \\*text\\* and `a\\.b` and caf\\é in a \\path\n";
  assert.equal(restorePublishedEntries(OLDEST_RELEASE, current, source).markdown,
    current + source.slice(section.length));
  for (const [left, right] of [
    ["Read *text*", "Read \\*text\\*"],
    ["Read `a.b`", "Read `a\\.b`"],
    ["Read café in a path", "Read caf\\é in a \\path"],
  ]) {
    assert.equal(restorePublishedEntries(OLDEST_RELEASE, section + `- ${left}\n`, section + `- ${right}\n`).missing.length, 1);
  }
});

test("#562 adds only missing occurrences and copies their escape spelling byte for byte", () => {
  const section = OLDEST_HEADING + "\n\n";
  const current = section + String.raw`- Keep \(same\)!` + "\n";
  const source = section + "- Keep (same)!\n" + String.raw`- Keep (same)\!` + "\n";
  const restored = restorePublishedEntries(OLDEST_RELEASE, current, source);
  assert.deepEqual(restored.missing.map(entry => entry.markdown), [String.raw`- Keep (same)\!`]);
  assert.equal(restored.markdown, current + String.raw`- Keep (same)\!` + "\n");
  assert.deepEqual(restorePublishedEntries(OLDEST_RELEASE, restored.markdown, source),
    { markdown: restored.markdown, missing: [] });
});

test("#562 an additive source without bullets leaves current bytes and a zero receipt", async t => {
  await assertRedundantAdditive(t, "No changes.\n", FIRST);
});

test("#562 retains exact linked corrections inherited from the base without certifying working-file duplicates", async t => {
  const older = "### Closed\n\n" + presetsBullet("Closed: Retain the original correction", "pm-70um", "issues")
    + "\n" + presetsBullet("Closed: Retain the second correction", "pm-jau2", "issues");
  const latest = "### Fixed\n\n" + presetsBullet("Retain the original correction", "pm-70um", "issues")
    + presetsBullet("Retain the second correction", "pm-jau2", "issues");
  const f = await additiveHistory(t, older, OLDEST_HEADING + "\n\n" + latest);
  declareSources(f.cwd, { [OLDEST_RELEASE]: ADDITIVE_SOURCE });
  const inherited = f.current + "\n" + older + "\n";
  const refusal = { code: "PUBLISHED_SECTION_RELOCATION_CONFLICT", message: /pm-70um.*second entry/u };

  writeFileSync(f.output, inherited);
  assert.throws(() => writeChangelog({ ...f.options, check: true }), refusal);
  writeFileSync(f.output, inherited.replace(latest, ""));
  f.commit("2026-11-20T10:00:00Z", true);
  assert.throws(() => writeChangelog(f.options), refusal);

  writeFileSync(f.output, inherited);
  f.commit("2026-11-20T11:00:00Z", true);
  const check = writeChangelog({ ...f.options, check: true });
  assert.equal(check.changed, false);
  assert.equal(check.markdown, inherited);
  assert.equal(check.publishedSectionOverrides?.[0]?.restoredEntryCount, 2);
  assert.equal(writeChangelog(f.options).changed, false);
});

test("#562 refuses a second linked entry for an item before writes and machine receipts", async t => {
  const current = OLDEST_HEADING + "\n\n### Fixed\n\n" + presetsBullet("New description", "pm-e2qb");
  const f = await additiveHistory(t, "### Original\n\n" + presetsBullet("Old description", "pm-e2qb"), current);
  declareSources(f.cwd, { [OLDEST_RELEASE]: ADDITIVE_SOURCE });
  const refusal = {
    code: "PUBLISHED_SECTION_RELOCATION_CONFLICT",
    message: /pm-e2qb.*second entry/u,
  };
  assert.throws(() => writeChangelog(f.options), refusal);
  assert.throws(() => writeChangelog({ ...f.options, check: true }), refusal);
  assert.throws(() => createChangelogExport(f.options), refusal);
  assert.throws(() => buildChangelogDocument(f.options), refusal);
  const cli = f.run("--no-verify-remote-release-tags", "--output=CHANGELOG.md", "--check-preview", "--json");
  assert.notEqual(cli.status, 0);
  assert.match(cli.stderr, /PUBLISHED_SECTION_RELOCATION_CONFLICT/u);
  assert.match(cli.stderr, refusal.message);
  assert.equal(cli.stdout, "");
  for (const [, host] of additiveHostPreviews(f)) {
    assert.notEqual(host.status, 0);
    assert.match(host.stdout + host.stderr, refusal.message);
    assert.doesNotMatch(host.stdout + host.stderr, /published_section_overrides/u);
  }
  assert.equal(readFileSync(f.output, "utf8"), f.current);
});

test("#562 refuses duplicate candidates and scopes GitHub identities to the repository", () => {
  const first = "- Existing ([#42](https://github.com/example/project/pull/42))\n";
  const second = "- Older ([#42](https://github.com/Example/Project/issues/42))\n";
  const header = OLDEST_HEADING + "\n\n";
  assert.throws(() => restorePublishedEntries(OLDEST_RELEASE, header, header + first + second), {
    code: "PUBLISHED_SECTION_RELOCATION_CONFLICT", message: /example\/project#42.*second entry/u,
  });
  const distinct = second.replace("Example/Project", "Example/Elsewhere");
  const content = "- Ordinary [guide](/guide) and [*emphasis*](/guide) and [](/guide)\n";
  assert.equal(restorePublishedEntries(OLDEST_RELEASE, header + first, header + first + distinct + content).markdown,
    header + first + distinct + content);
  const priorPair = header + first + second;
  const newItem = "- New ([#43](https://github.com/example/project/pull/43))\n";
  assert.equal(restorePublishedEntries(OLDEST_RELEASE, priorPair, priorPair + newItem).markdown,
    priorPair + newItem);
  const encoded = "- Latest ([pm-é](/issues/pm-%C3%A9.toon))\n";
  const original = "- Earlier ([pm-é](/tasks/pm-é.toon))\n";
  assert.throws(() => restorePublishedEntries(OLDEST_RELEASE, header + encoded, header + original), {
    code: "PUBLISHED_SECTION_RELOCATION_CONFLICT", message: /pm-é.*second entry/u,
  });
});

test("#562 recognizes parentheses encoded by the item-link renderer", () => {
  const section = OLDEST_HEADING + "\n\n";
  const reference = " ([item(qa)](/tasks/item%28qa%29.toon))\n";
  assert.throws(() => restorePublishedEntries(OLDEST_RELEASE, section + "- New" + reference, section + "- Old" + reference), {
    code: "PUBLISHED_SECTION_RELOCATION_CONFLICT", message: /item\(qa\).*second entry/u,
  });
});

test("#562 refuses duplicates created by an additive entry and an incoming relocation", async t => {
  const f = await threeReleases(t);
  const older = presetsBullet("Older wording", "pm-70um", "issues");
  const relocated = presetsBullet("Relocated wording", "pm-70um", "issues").trimEnd();
  writeFileSync(f.output, TITLE + SECOND + older + "\n" + FIRST);
  f.commit("2026-11-18T12:00:00Z", true);
  f.git("tag", "--no-sign", SOURCE_TAG);
  const current = TITLE + THIRD + "\n" + SECOND + "\n" + FIRST + relocated + "\n";
  cutNewest(f, current);
  const options = await afterCutOptions(f);
  declareSources(f.cwd, {
    [OLDEST_RELEASE]: { tag: OWN_HEADING_TAG, relocateDisplacedEntries: { [relocated]: SOURCE_TAG } },
    [PRIOR_RELEASE]: ADDITIVE_SOURCE,
  });
  assert.throws(() => writeChangelog(options), {
    code: "PUBLISHED_SECTION_RELOCATION_CONFLICT", message: /pm-70um.*second entry/u,
  });
  assert.equal(readFileSync(f.output, "utf8"), current);
});

test("#562 excluded dependency notes do not cause duplicate refusals", async t => {
  const dependencies = "### Dependencies\n\n";
  const source = dependencies + "- Earlier ([#42](https://github.com/example/project/pull/42))\n";
  const latest = OLDEST_HEADING + "\n\n" + dependencies + "- Later ([#42](https://github.com/example/project/pull/42))\n";
  const f = await additiveHistory(t, source, latest);
  declareSources(f.cwd, { [OLDEST_RELEASE]: ADDITIVE_SOURCE });
  const result = writeChangelog({ ...f.options, dependencyUpdates: false });
  assert.doesNotMatch(result.markdown, /### Dependencies|Earlier|Later/u);
  const receipt = result.publishedSectionOverrides?.[0];
  assert.equal(receipt?.restoredEntryCount, 1);
  const projected = { ...receipt, markdown: OLDEST_HEADING + "\n\n" };
  assert.deepEqual(buildChangelogDocument({ ...f.options, dependencyUpdates: false }).published_section_overrides, [projected]);
  const cli = f.run("--no-verify-remote-release-tags", "--changelog-json");
  assert.equal(cli.status, 0, cli.stderr);
  assert.deepEqual(JSON.parse(cli.stdout).published_section_overrides, [projected]);
  installBuiltExtension(f.pmRoot, true);
  const host = runOverrideHost({ ...f, receipt: [] }, false, "--changelog-json", "--no-verify-remote-release-tags");
  assert.equal(host.status, 0, host.stderr);
  assert.deepEqual(JSON.parse(host.stdout).document.published_section_overrides, [projected]);
  const preview = runOverrideHost({ ...f, receipt: [] }, false, "--output=CHANGELOG.md", "--check-preview", "--no-verify-remote-release-tags");
  assert.equal(preview.status, 0, preview.stderr);
  assert.deepEqual((decodeReport(preview.stdout, false) as { published_section_overrides: unknown }).published_section_overrides, [receipt]);
  assert.throws(() => writeChangelog({ ...f.options, dependencyUpdates: true }), {
    code: "PUBLISHED_SECTION_RELOCATION_CONFLICT", message: /example\/project#42.*second entry/u,
  });
  assert.equal(readFileSync(f.output, "utf8"), result.markdown);
});

test("#538 restores missing bullets in source order while retaining every current entry and byte of the heading", async t => {
  const heading = `## ${OLDEST_RELEASE}  ###\r\n\r\n`;
  const later = "### Fixed ###\r\n\r\n- Shared bullet\r\n- Added later  \r\n  Continued.\r\n";
  const current = heading + later + "\r\n### Other\r\n\r\n- Retained in Other\r\n";
  const source = "### Other\n\n- Other dropped\n\n### Fixed\n\n- First dropped\n- Shared bullet\n- Second dropped\n";
  const f = await additiveHistory(t, source, current);
  assert.equal(writeChangelog(f.options).markdown, f.current);
  declareSources(f.cwd, { [OLDEST_RELEASE]: SOURCE_TAG });
  const legacy = f.current.replace(current, OLDEST_HEADING + "\n\n" + source);
  assert.equal(writeChangelog(f.options).markdown, legacy);
  declareSources(f.cwd, { [OLDEST_RELEASE]: ADDITIVE_SOURCE });
  const expected = f.current.replace("- Shared bullet\r\n", "- First dropped\r\n- Shared bullet\r\n- Second dropped\r\n")
    + "- Other dropped\r\n";
  const planned = writeChangelog({ ...f.options, check: true });
  assert.equal(planned.changed, true);
  assert.equal(planned.markdown, expected);
  assert.equal(readFileSync(f.output, "utf8"), legacy);
  assert.deepEqual(planned.publishedSectionOverrides, [{ version: OLDEST_RELEASE, tag: SOURCE_TAG, redundant: false, restoredEntryCount: 3 }]);
  assert.equal(writeChangelog(f.options).markdown, expected);
  assert.equal(writeChangelog({ ...f.options, checkPending: true }).changed, false);
  assert.equal(writeChangelog(f.options).changed, false);
  assert.equal(readFileSync(f.output, "utf8"), expected);
});

test("#538 recreates missing subsections, including repeated headings, and preserves inline links", async t => {
  const heading = `## ${OLDEST_RELEASE}\n\n`;
  const current = heading + "### Changed\n\n- Later addition [shared](/shared)\n";
  const f = await additiveHistory(t, "### Notes\n\n#### Documented\n\n- First [shared](/shared) and [new](/new)\n- Second [new](/new)\n\n### Notes\n\n- Third under the repeated heading\n", current);
  declareSources(f.cwd, { [OLDEST_RELEASE]: ADDITIVE_SOURCE });
  const expected = f.current + "\n### Notes\n\n#### Documented\n\n- First [shared](/shared) and [new](/new)\n\n- Second [new](/new)\n\n### Notes\n\n- Third under the repeated heading\n\n";
  const output = writeChangelog(f.options);
  assert.equal(output.markdown, expected);
  assert.equal(writeChangelog({ ...f.options, check: true }).changed, false);
  assert.equal(createChangelogExport(f.options).markdown, expected);
  assert.deepEqual(buildChangelogDocument(f.options).published_section_overrides,
    [{ ...output.publishedSectionOverrides![0], markdown: expected.slice(expected.indexOf(heading)) }]);
  installBuiltExtension(f.pmRoot, true);
  for (const json of [true, false]) {
    const report = runOverrideHost({ ...f, receipt: [] }, json, "--output=CHANGELOG.md", "--check-preview", "--no-verify-remote-release-tags");
    assert.equal(report.status, 0, report.stderr);
    assert.deepEqual((decodeReport(report.stdout, json) as { published_section_overrides: unknown }).published_section_overrides,
      output.publishedSectionOverrides);
  }
  const cli = runNodeFixture([resolve("dist/cli.js"), "--all-release-tags", "--no-verify-remote-release-tags",
    "--mode=replace", "--output=CHANGELOG.md", "--check", "--json", "--pm-root=.agents/pm",
    "--pm-bin", resolve("node_modules/.bin/pm")], f.cwd, fixtureEnvironment());
  assert.equal(cli.status, 0, cli.stderr);
  assert.deepEqual(JSON.parse(cli.stdout).published_section_overrides, output.publishedSectionOverrides);
});

test("#538 matches exact bullet occurrences across subsections, counts repeats and reports an additive override as redundant", async t => {
  const heading = `## ${OLDEST_RELEASE}\n\n`;
  const f = await additiveHistory(t, "### Original\n\n- Published\n- Published\n\n### Fixed\n\n- Shared\n",
    heading + "### Changed\n\n- Published\n- Shared\n");
  declareSources(f.cwd, { [OLDEST_RELEASE]: ADDITIVE_SOURCE });
  const written = writeChangelog(f.options);
  assert.equal(written.markdown, f.current + "\n### Original\n\n- Published\n\n- Published\n\n### Fixed\n\n- Shared\n\n");
  assert.equal(written.publishedSectionOverrides?.[0]?.restoredEntryCount, 3);
  f.commit("2026-11-20T12:00:00Z", true);
  const version = "2026.11.20";
  const published = written.markdown.replace(TITLE, TITLE + `## ${version}\n\n- Newly shipped\n\n`);
  writeFileSync(f.output, published);
  f.commit("2026-11-20T13:00:00Z", true);
  f.git("tag", "--no-sign", `v${version}`);
  const options = { ...f.options, items: [], includeEmpty: true, releaseWindows: resolveReleaseTagWindows({ cwd: f.cwd }) };
  const result = writeChangelog({ ...options, check: true });
  assert.equal(result.changed, false);
  assert.deepEqual(result.publishedSectionOverrides, [{ version: OLDEST_RELEASE, tag: SOURCE_TAG, redundant: true, restoredEntryCount: 0 }]);
  const diagnostics: string[] = [];
  captureConsoleErrors(t, diagnostics);
  assert.deepEqual(publishedSectionReceipt(result.publishedSectionOverrides), {
    published_section_overrides: result.publishedSectionOverrides,
  });
  assert.match(diagnostics.join("\n"), /already contains the entries/u);
});

test("#538 rejects ambiguous forms and invalid source tags before writing", async t => {
  const f = await additiveHistory(t, "- Dropped\n", FIRST);
  for (const value of [
    { ...ADDITIVE_SOURCE, tag: SOURCE_TAG },
    { ...ADDITIVE_SOURCE, relocateDisplacedEntries: {} },
    { restoreMissingEntriesFrom: "missing-release-tag" },
    { restoreMissingEntriesFrom: [] },
  ]) {
    declareSources(f.cwd, { [OLDEST_RELEASE]: value });
    assert.throws(() => writeChangelog(f.options), { code: "INVALID_PUBLISHED_SECTION_OVERRIDE" });
    assert.equal(readFileSync(f.output, "utf8"), f.current);
  }
  const { cwd } = await trackerFixture(t, "pm-additive-no-git-", "restore");
  declareSources(cwd, { [OLDEST_RELEASE]: ADDITIVE_SOURCE });
  const options = { items: [], output: join(cwd, "CHANGELOG.md"), gitCwd: cwd };
  assert.doesNotThrow(() => writeChangelog(options));
  assert.throws(() => writeChangelog({
    ...options, releaseWindows: [{ heading: OLDEST_RELEASE, releaseTag: `v${OLDEST_RELEASE}` }],
  }), /needs a git repository/u);
});

test("#538 respects the explicit dependency notes filter after a restore", async t => {
  const f = await additiveHistory(t, "### Dependencies\n\n- Bump [dependency](/new)\n", OLDEST_HEADING);
  declareSources(f.cwd, { [OLDEST_RELEASE]: ADDITIVE_SOURCE });
  const result = writeChangelog(f.options);
  assert.doesNotMatch(result.markdown, /### Dependencies|Bump \[dependency\]/u);
  assert.equal(result.publishedSectionOverrides?.[0]?.restoredEntryCount, 1);
  assert.equal(writeChangelog({ ...f.options, check: true }).changed, false);
  const withDependencies = writeChangelog({ ...f.options, dependencyUpdates: true });
  assert.match(withDependencies.markdown, /### Dependencies\n\n- Bump \[dependency\]\(\/new\)/u);
  const structured = buildChangelogDocument({ ...f.options, dependencyUpdates: true });
  assert.match(structured.published_section_overrides?.[0]?.markdown ?? "", /### Dependencies/u);
});

test("#538 insertion retains effective source definitions and copies each missing definition once", () => {
  const current = OLDEST_HEADING + "\n\n### Changed\n\n- Later addition [shared]\n\n[shared]: /shared\n";
  const source = OLDEST_HEADING + "\n\n### Notes\n\n#### Documented\n\n- First [shared] and [new]\n- Second [new]\n\n### Notes\n\n- Third under the repeated heading\n\n[shared]: /shared\n[new]: /new\n";
  const expected = current + "\n### Notes\n\n#### Documented\n\n- First [shared] and [new]\n\n- Second [new]\n\n### Notes\n\n- Third under the repeated heading\n\n[new]: /new\n\n";
  assert.equal(restorePublishedEntries(OLDEST_RELEASE, current, source).markdown, expected);
});

test("#541 refuses source definitions even when dependency notes are excluded", async t => {
  const f = await additiveHistory(t, "### Dependencies\n\n- Bump [dependency]\n\n[dependency]: /new\n", OLDEST_HEADING);
  declareSources(f.cwd, { [OLDEST_RELEASE]: ADDITIVE_SOURCE });
  for (const dependencyUpdates of [true, false]) {
    assert.throws(() => writeChangelog({ ...f.options, dependencyUpdates }), {
      code: "INVALID_PUBLISHED_SECTION_OVERRIDE", message: /restored entry contains a reference-style link or image/u,
    });
    assert.equal(readFileSync(f.output, "utf8"), f.current);
  }
});

test("#538 matches duplicate bullets under the same subsection first", async t => {
  const f = await additiveHistory(t, "### Added\n\n- Same\n\n### Fixed\n\n- Same\n",
    OLDEST_HEADING + "\n\n### Fixed\n\n- Same\n");
  declareSources(f.cwd, { [OLDEST_RELEASE]: ADDITIVE_SOURCE });
  const result = writeChangelog(f.options);
  assert.equal(result.markdown, f.current + "\n### Added\n\n- Same\n\n");
  assert.equal(result.publishedSectionOverrides?.[0]?.restoredEntryCount, 1);
});

test("#538 completes an existing subsection before opening a sibling at the same boundary", async t => {
  const f = await additiveHistory(t, "### Notes\n\n#### New\n\n- Under New\n\n#### Existing\n\n- First existing\n- Second existing\n",
    OLDEST_HEADING + "\n\n### Notes\n\n#### Existing\n\n- Kept\n");
  declareSources(f.cwd, { [OLDEST_RELEASE]: ADDITIVE_SOURCE });
  const result = writeChangelog(f.options);
  assert.equal(result.markdown, f.current + "- First existing\n- Second existing\n\n#### New\n\n- Under New\n\n");
});

test("#538 retains an indented source bullet as a top-level entry", async t => {
  const subsection = "### Fixed\n\n";
  const bullet = "  - Missing\n    Continued.\n";
  const current = OLDEST_HEADING + "\n\n" + subsection + "- Kept";
  const suffix = "\n<!-- -->\n\n" + bullet + "\n";
  const f = await additiveHistory(t, subsection + bullet, current + "\n");
  declareSources(f.cwd, { [OLDEST_RELEASE]: ADDITIVE_SOURCE });
  const result = writeChangelog(f.options);
  assert.equal(result.markdown, f.current + suffix);
  const source = OLDEST_HEADING + "\n\n" + subsection + bullet;
  assert.equal(restorePublishedEntries(OLDEST_RELEASE, current, source).markdown, current + "\n" + suffix);
});

test("#538 insertion stays before a terminal unclosed fence without editing its bytes", () => {
  const fence = " ```md\n  - Code sample  \n";
  const source = OLDEST_HEADING + "\n\n### Fixed\n\n- Missing\n";
  const current = OLDEST_HEADING + "\n\n### Fixed\n\n- Kept\n\n" + fence;
  assert.equal(restorePublishedEntries(OLDEST_RELEASE, current, source).markdown,
    current.replace(fence, "- Missing\n\n" + fence));
});

test("#538 insertion refuses to change a retained bullet under its original subsection", () => {
  const source = OLDEST_HEADING + "\n\n### Added\n\n- Restore [shared]\n\n[shared]: /new\n";
  const current = OLDEST_HEADING + "\n\n### Kept\n\n- Keep [shared]\n";
  assert.throws(() => restorePublishedEntries(OLDEST_RELEASE, current, source), {
    code: "PUBLISHED_SECTION_RELOCATION_CONFLICT",
    message: /lose a published occurrence at subsection path \["Kept"\]/u,
  });
});

const RESTORE_REFUSALS = [
  ["terminal unclosed fence", "### Added\n\n- Missing\n",
    OLDEST_HEADING + "\n\n### Fixed\n\n- Kept\n\n```md\nsample\n", /target section contains a code block/u],
  ["indented code in the target", "- Missing\n",
    FIRST + "\n>     sample\n", /target section contains a code block/u],
  ["fenced code that would enter the target inside a restored entry", "- Missing\n\n  ```md\n  sample\n  ```\n",
    FIRST, /restored entry would add a code block to the target section/u],
  ["definitions that re-point a later block's link", "- Missing [id]\n\n[id]: /new\n",
    FIRST + "\n# Appendix\n\nRead [id].\n\n[id]: /old\n", /link reference/u],
  ["footnote reference in a restored entry", "- Missing[^note]\n\n[^note]: Footnote.\n",
    FIRST, /restored entry contains a footnote reference/u],
  ["literal brackets activated by a definition elsewhere", "- Press [Enter]\n",
    FIRST + "\n# Appendix\n\n> [Enter]: /keyboard\n", /changelog contains a link reference definition/u],
  ["raw HTML in a restored entry", "- Missing <kbd>Enter</kbd>\n", FIRST, /restored entry contains raw HTML/u],
  ["reference-style image in a restored entry", "- Missing ![image][picture]\n\n[picture]: /image.png\n",
    FIRST, /restored entry contains a reference-style link or image/u],
  ["unused footnote definition in the source section", "- Missing\n\n[^note]: Footnote.\n",
    FIRST, /source section contains a footnote definition/u],
  ["inherited reference shadowing", "### Added\n\n- See [id]\n\n[id]: /effective\n",
    OLDEST_HEADING + "\n\n### Changed\n\n- See [id]\n\n[id]: /effective\n[id]: /unused\n", /changelog contains a link reference definition/u],
] as const;

for (const [label, source, latest, message] of RESTORE_REFUSALS) {
  test(`#541 refuses ${label} before changing the file`, async t => {
    const f = await additiveHistory(t, source, latest);
    declareSources(f.cwd, { [OLDEST_RELEASE]: ADDITIVE_SOURCE });
    assert.throws(() => writeChangelog(f.options), {
      code: "INVALID_PUBLISHED_SECTION_OVERRIDE",
      message: new RegExp(`Cannot restore missing entries for release ${OLDEST_RELEASE}:.*${message.source}`, "u"),
    });
    assert.equal(readFileSync(f.output, "utf8"), f.current);
  });
}

test("#541 preserves the existing refusal for repeated headings with a missing prose-only occurrence", async t => {
  const f = await additiveHistory(t, "### Notes\n\nProse only.\n\n### Notes\n\n- Missing\n", FIRST);
  declareSources(f.cwd, { [OLDEST_RELEASE]: ADDITIVE_SOURCE });
  assert.throws(() => writeChangelog(f.options), {
    code: "PUBLISHED_SECTION_RELOCATION_CONFLICT",
    message: /lose a published occurrence at subsection path \["Notes"\]/u,
  });
  assert.equal(readFileSync(f.output, "utf8"), f.current);
});

test("#541 refuses before SDK plans and standalone or extension receipts", async t => {
  const f = await additiveHistory(t, "- Restore <kbd>Enter</kbd>\n", FIRST);
  declareSources(f.cwd, { [OLDEST_RELEASE]: ADDITIVE_SOURCE });
  const refusal = {
    code: "INVALID_PUBLISHED_SECTION_OVERRIDE",
    message: /Cannot restore missing entries for release 2026\.11\.17: a restored entry contains raw HTML/u,
  };
  assert.throws(() => writeChangelog({ ...f.options, limit: 1, check: true }), refusal);
  assert.throws(() => writeChangelog({ ...f.options, checkPending: true }), refusal);
  assert.throws(() => createChangelogExport(f.options), refusal);
  assert.throws(() => buildChangelogDocument(f.options), refusal);
  assert.throws(() => assertRequestedRelease({ ...f.options, items: [], version: OLDEST_RELEASE }, true), refusal);

  installBuiltExtension(f.pmRoot, true);
  for (const json of [true, false]) {
    const report = runOverrideHost({ ...f, receipt: [] }, json, "--output=CHANGELOG.md", "--check-preview", "--no-verify-remote-release-tags");
    assert.notEqual(report.status, 0);
    const diagnostic = report.stdout + report.stderr;
    if (json) assert.match(diagnostic, /INVALID_PUBLISHED_SECTION_OVERRIDE/u);
    assert.match(diagnostic, refusal.message);
    assert.doesNotMatch(diagnostic, /published_section_overrides/u);
  }
  for (const mode of ["--check-preview", "--changelog-json", "--stdout"]) {
    const cli = f.run("--no-verify-remote-release-tags", "--output=CHANGELOG.md", mode, "--json");
    assert.notEqual(cli.status, 0);
    assert.match(cli.stderr, /INVALID_PUBLISHED_SECTION_OVERRIDE/u);
    assert.match(cli.stderr, refusal.message);
    assert.equal(cli.stdout, "");
  }
  assert.equal(readFileSync(f.output, "utf8"), f.current);
});

test("#541 refuses definitions in freshly generated and inherited changelog inputs", async t => {
  const f = await additiveHistory(t, "- Press [Enter]\n", FIRST);
  declareSources(f.cwd, { [OLDEST_RELEASE]: ADDITIVE_SOURCE });
  const refusal = {
    code: "INVALID_PUBLISHED_SECTION_OVERRIDE",
    message: /the changelog contains a footnote definition/u,
  };
  assert.throws(() => createChangelogExport({
    ...f.options, title: "Changelog\n\n[^note]: Generated footnote.\n",
  }), refusal);
  const existing = f.current.replace(TITLE, TITLE + "[^note]: Inherited footnote.\n\n");
  writeFileSync(f.output, existing);
  assert.throws(() => writeChangelog({ ...f.options, mode: "prepend", check: true }), refusal);
  assert.throws(() => writeChangelog({ ...f.options, mode: "prepend" }), refusal);
  assert.equal(readFileSync(f.output, "utf8"), existing);
});

test("#541 allows escaped text, inline Markdown, and raw HTML in a retained entry", async t => {
  const markdown = "- Press [Enter] or type <name\\>. See [the guide](/guide) and `[id]: /example`.\n";
  const retained = FIRST + "- Retained <kbd>Tab</kbd>\n";
  const f = await additiveHistory(t, markdown + "- Retained <kbd>Tab</kbd>\n\n```md\n[example]: /ignored\n```\n", retained);
  assert.equal(writeChangelog(f.options).markdown, f.current);
  declareSources(f.cwd, { [OLDEST_RELEASE]: ADDITIVE_SOURCE });
  const result = writeChangelog(f.options);
  assert.equal(result.markdown, f.current + "\n" + markdown + "\n");
  assert.equal(result.publishedSectionOverrides?.[0]?.restoredEntryCount, 1);
  assert.equal(writeChangelog({ ...f.options, check: true }).changed, false);
});

test("#541 sees definitions carried into the publication by a relocation", async t => {
  const f = await displacedHistory(t);
  declareSources(f.cwd, {
    [OLDEST_RELEASE]: { tag: `v${OLDEST_RELEASE}`, relocateDisplacedEntries: { [DISPLACED_ENTRY]: SOURCE_TAG } },
    [PRIOR_RELEASE]: ADDITIVE_SOURCE,
  });
  assert.throws(() => createChangelogExport(f.options), {
    code: "INVALID_PUBLISHED_SECTION_OVERRIDE",
    message: /Cannot restore missing entries for release 2026\.11\.18: the changelog contains a link reference definition/u,
  });
});

test("#541 previews and dry-run writes agree for generated labels and escaped definitions", async t => {
  const f = await additiveHistory(t, "- Restore the missing note\n", FIRST);
  declareSources(f.cwd, { [OLDEST_RELEASE]: ADDITIVE_SOURCE });
  for (const isDefinition of [false, true, false, true]) {
    const label = `guide-${randomInt(1_000_000)}`;
    const line = isDefinition ? `[${label}]: /guide` : `\\[${label}]: /guide`;
    const existing = f.current.replace(TITLE, TITLE + line + "\n\n");
    writeFileSync(f.output, existing);
    const options = { ...f.options, mode: "prepend" as const };
    if (isDefinition) {
      const refusal = { code: "INVALID_PUBLISHED_SECTION_OVERRIDE", message: /changelog contains a link reference definition/u };
      assert.throws(() => writeChangelog({ ...options, check: true }), refusal);
      assert.throws(() => writeChangelog(options), refusal);
    } else {
      const preview = writeChangelog({ ...options, check: true });
      const stopBeforeWrite = new Error("Stop the dry-run apply after validation");
      assert.throws(() => writeChangelog({ ...options, validateMarkdown(markdown) {
        assert.equal(markdown, preview.markdown);
        throw stopBeforeWrite;
      } }), stopBeforeWrite);
    }
    assert.equal(readFileSync(f.output, "utf8"), existing);
  }
});

test("#541 checks a committed fallback section during export", async t => {
  const f = await additiveHistory(t, "- Missing\n", FIRST);
  publishWidenedHistory({ ...f, receipt: [] }, f.current.replace(THIRD, ""));
  writeFileSync(f.output, f.current.replace(THIRD, THIRD + "\n[guide]: /guide\n"));
  f.commit("2026-11-22T12:00:00Z", true);
  declareSources(f.cwd, { [OLDEST_RELEASE]: ADDITIVE_SOURCE });
  assert.throws(() => createChangelogExport({
    ...f.options, releaseWindows: resolveReleaseTagWindows({ cwd: f.cwd }),
  }), {
    code: "INVALID_PUBLISHED_SECTION_OVERRIDE",
    message: /changelog contains a link reference definition/u,
  });
});

test("additive restoration matches marked and unmarked published notes", async t => {
  const subsection = "### Fixed\n\n";
  const nested = "- Keep this list\n  - Keep its child\n";
  const plain = "- Keep (repair)\n- Keep [the inline link](https://example.invalid/repair)\n";
  const marked = plain.replaceAll("\n", " (recorded late, declared release v2021.11.8)\n");
  const addition = "- Restore this missing entry\n";
  const f = await additiveHistory(t, subsection + nested + plain + addition, OLDEST_HEADING + "\n\n" + subsection + nested + marked);
  declareSources(f.cwd, { [OLDEST_RELEASE]: ADDITIVE_SOURCE });

  assert.equal(writeChangelog(f.options).markdown, f.current + "\n" + addition + "\n");
  assert.equal(writeChangelog(f.options).changed, false);
});

test("relocation recognizes a target already published with the late declaration", async t => {
  const entry = INLINE_DISPLACED.split("\n")[0]!.trimEnd();
  const marker = " (recorded late, declared release v2026.11.17)";
  const f = await overrideEdgeHistory(t, FIRST, SECOND + "\n" + entry + marker + "\n");
  const options = publishWidenedHistory(f, TITLE + THIRD + "\n" + SECOND + "\n" + entry + marker
    + "\n\n" + SHIFTED_FIRST + "\n" + entry + "\n");
  declareRelocation(f.cwd, SOURCE_TAG, entry);
  const planned = writeChangelog({ ...options, check: true });
  assert.equal(planned.publishedSectionOverrides?.[0]?.displacedEntries?.[0]?.action, "already_present");
  assert.equal(planned.markdown.split(entry).length - 1, 1);
  assert.match(planned.markdown, /recorded late, declared release v2026\.11\.17/u);
});

test("a marker-shaped suffix inside a trailing code block stays part of the entry identity", () => {
  const marker = " (recorded late, declared release v1.0.0)";
  for (const [plain, marked] of [
    ["- Run a command\n\n  ```sh\n  echo", "- Run a command\n\n  ```sh\n  echo" + marker],
    ["- ```sh\n  echo", "- ```sh\n  echo" + marker],
    ["- Run `echo`", "- Run `echo" + marker + "`"],
    ["- <div>echo", "- <div>echo" + marker],
    ["- [Read\n  more](https://example.invalid)", "- [Read" + marker + "\n  more](https://example.invalid)"],
    ["- *Read\n  more*", "- *Read" + marker + "\n  more*"],
    ["- Retry (retry-id)&#10;soon\n  more", "- Retry (retry-id)&#10;soon" + marker + "\n  more"],
    ["- Read this note\n  with a continuation", "- Read this note\n  with a continuation" + marker],
    ["- Keep reading when ready", "- Keep reading" + marker + " when ready"],
    ["- Keep reading", "- Keep reading (recorded late, declared release v1.0.0&copy;)"],
  ] as const) {
    assert.notEqual(publicationEntryFingerprint(readRelocationEntries(marked)[0]!),
      publicationEntryFingerprint(readRelocationEntries(plain)[0]!), marked);
  }
});

test("relocation and additive matching remove opening-line prose markers in nested blocks", () => {
  const marker = " (recorded late, declared release v1.0.0)";
  for (const [prefix, tail] of [["1. ", ""], ["> ", "\n  > Continue"], ["# ", ""], ["`retry` ", ""], ["", "\r\n  Continue"]]) {
    const opening = "- " + prefix + "Retry the upload";
    const [plain, marked] = [opening + tail, opening + marker + tail].map(markdown => readRelocationEntries(markdown)[0]!);
    for (const fingerprint of [publicationEntryFingerprint, additiveEntryFingerprint]) {
      assert.equal(fingerprint(marked!), fingerprint(plain!), prefix);
    }
  }
});

test("a scoped restoration accepts the unmarked occurrence outside its update range", async t => {
  const entry = "- Keep the original *wording*";
  const marker = " (recorded late, declared release v2026.11.17)";
  const taggedTarget = SECOND + "\n" + entry + marker + "\n";
  const retainedTarget = SECOND + "\n" + entry + "\n";
  const f = await overrideEdgeHistory(t, FIRST, taggedTarget);
  const source = SHIFTED_FIRST + "\n" + entry + "\n";
  const options = publishWidenedHistory(f, TITLE + THIRD + "\n" + taggedTarget + "\n" + source);
  declareRelocation(f.cwd, SOURCE_TAG, entry);
  writeFileSync(f.output, TITLE + THIRD + "\n" + retainedTarget + "\n" + source);
  const result = restoreWithRetainedDestination(options, entry);
  assert.ok(result.markdown.includes(retainedTarget));
  assert.doesNotMatch(result.markdown, /recorded late, declared release/u);
});
