import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { listAllComplete, runCreate, runInit, runUpdate, schemaAddField } from "@unbrained/pm-cli/sdk";
import { runRegisteredCommandForTest } from "@unbrained/pm-cli/sdk/testing";
import { resolveReleaseTagWindows, writeChangelog } from "../src/index.ts";
import { describeCheckDrift } from "../src/check-diagnostics.ts";
import { createChangelogExport, PREVIOUS_RENDERING_VERSION } from "../src/generator.ts";
import { commitDatedFixture, fixtureEnvironment, fixtureGitIdentity, gitFixtureDirectory, initGitFixture, textGitFixture } from "./git-fixture.ts";
import { captureConsoleErrors, decodeReport, runNodeFixture } from "./support/cli-fixture.ts";
import { installBuiltExtension } from "./support/installed-extension.ts";
import { activateChangelog } from "./support/manifest-activation.ts";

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
  const f = await fixture(t);
  const published = TITLE + HEADING + "\n\n- Ship the published fix (released-published-fix)\n";
  await close(f.pmRoot, "released-published-fix", "Ship the published fix", "2026-11-19T09:00:00Z", { release: RELEASE });
  writeFileSync(f.output, published);
  f.commit(CUT, true);
  f.git("tag", "--no-sign", `v${RELEASE}`);
  await close(f.pmRoot, "released-late-pin", "Ship the late fix", "2026-11-20T08:00:00Z", { release: `v${RELEASE}` });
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
  const legacy = writeChangelog({ ...options, mode: "replace" }, PREVIOUS_RENDERING_VERSION).markdown;
  assert.doesNotMatch(legacy, /recorded-late/u);
  assert.match(legacy, /second-shipped/u);
  const checked = writeChangelog({ ...options, mode: "replace", checkPending: true });
  assert.equal(checked.changed, true);
  const drift = describeCheckDrift(legacy, checked.markdown, { ...options, mode: "replace", checkPending: true }, {}, ["pm-changelog"]);
  assert.equal(drift.classification, "rendering_changed", "a file the previous generator wrote is a one-time regeneration");
  assert.equal(drift.details.rendering_changed_in, "2026.12.13-1");
  assert.equal(drift.details.compared_rendering_version, PREVIOUS_RENDERING_VERSION);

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
