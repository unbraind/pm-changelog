import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { listAllComplete, runCreate, runInit, runUpdate, schemaAddField } from "@unbrained/pm-cli/sdk";
import { resolveGitReleaseHistory, resolveReleaseTagWindows, writeChangelog } from "../src/index.ts";
import { resolveLateRecordedClosures } from "../src/release-membership.ts";
import { describeCheckDrift } from "../src/check-diagnostics.ts";
import { createChangelogExport, PREVIOUS_RENDERING_VERSION } from "../src/generator.ts";
import { commitDatedFixture, fixtureEnvironment, fixtureGitIdentity, gitFixtureDirectory, initGitFixture, textGitFixture } from "./git-fixture.ts";
import { captureConsoleErrors, decodeReport, runNodeFixture } from "./support/cli-fixture.ts";
import { runRegisteredCommandForTest } from "@unbrained/pm-cli/sdk/testing";
import { activateChangelog } from "./support/manifest-activation.ts";
import { installBuiltExtension } from "./support/installed-extension.ts";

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
  const previous = writeChangelog({ ...options, mode: "replace", check: true }, PREVIOUS_RENDERING_VERSION);
  assert.doesNotMatch(previous.markdown, /Read \[guide\]/u);
  const exported = createChangelogExport(options);
  const written = writeChangelog({ ...options, mode: "replace" });
  assert.match(written.markdown, /Reconstructed guide/u);
  assert.equal(exported.markdown, written.markdown);
  assert.doesNotMatch(written.markdown, /\[guide\]|\[diagram\]|\[\^note\]/u);
  const checked = writeChangelog({ ...options, mode: "replace", checkPending: true });
  assert.equal(checked.changed, false);
  assert.equal(checked.markdown, written.markdown);
});

const FIRST = "## 2026.11.17 - 2026-11-17\n\n- First edition\n";
const CORRECTED = FIRST + "- Published correction (released-later)  \n  Additional detail\n\n### Dependencies\n\n- Bump tool ([#42](https://github.com/example/project/pull/42))\n";
const MIDDLE = PRIOR_HEADING + "\n\n- Middle edition\n\n";
const NEWEST = HEADING + "\n\n- Latest edition\n\n";

/** Publish a correction to the oldest section, then commit a branch-only edit. */
async function correctedHistory(t: TestContext, latest: string, middle = FIRST) {
  const f = await fixture(t);
  await runCreate({ id: "anchor", title: "Existing tracker item", type: "Task", status: "open", createMode: "progressive" }, { path: f.pmRoot });
  for (const [day, body] of [[17, FIRST], [18, MIDDLE + middle], [19, NEWEST + MIDDLE + latest]] as const) {
    writeFileSync(f.output, TITLE + body);
    f.commit(`2026-11-${day}T12:00:00Z`, true);
    f.git("tag", "--no-sign", `v2026.11.${day}`);
  }
  const edited = TITLE + NEWEST + MIDDLE + FIRST + "- Unpublished edit\n";
  writeFileSync(f.output, edited);
  const options = await afterCutOptions(f);
  return { f, edited, options: { ...options, dependencyUpdates: true, changelogPath: f.output } };
}

for (const [source, latest] of [
  ["newest", CORRECTED],
  ["intermediate", ""],
  ["intermediate when the newest needs an outside definition", FIRST + "- See [guide]\n\n# Appendix\n\n[guide]: /outside\n"],
] as const) {
  test(`latest published section uses the ${source} tag and rejects branch drift`, async t => {
    const { f, edited, options } = await correctedHistory(t, latest, latest === CORRECTED ? FIRST : CORRECTED);
    const expected = TITLE + NEWEST + MIDDLE + CORRECTED;
    const items = [{ id: "released-later", title: "Current title", status: "closed", completed_at: "2026-11-18T10:00:00Z" }];
    for (const mode of ["prepend", "replace"] as const) {
      writeFileSync(f.output, edited);
      const opts = { ...options, items, mode };
      const preview = writeChangelog({ ...opts, check: true });
      assert.equal(preview.changed, true);
      assert.equal(preview.markdown, expected);
      assert.equal(preview.warnings, undefined, "a published reference in another window is sufficient");
      assert.equal(readFileSync(f.output, "utf8"), edited);
      assert.equal(writeChangelog(opts).markdown, expected);
      assert.equal(writeChangelog({ ...opts, checkPending: true }).changed, false);
      assert.equal(createChangelogExport(opts).markdown, expected);
      const previous = writeChangelog({ ...opts, check: true }, "2026.12.12-1").markdown;
      assert.equal(previous, TITLE + NEWEST + MIDDLE + FIRST);
      const drift = describeCheckDrift(previous, expected, opts, {}, ["pm-changelog"]);
      assert.equal(drift.classification, "rendering_changed");
      assert.equal(drift.details.compared_rendering_version, "2026.12.12-1");
      assert.equal(drift.details.rendering_changed_in, "2026.12.13-1");
    }
  });
}

test("latest published section restores the first usable copy with a separator before retained history", async t => {
  const { f, options } = await correctedHistory(t, "", CORRECTED + "\n" + FIRST);
  const tail = "## 2026.11.16\n\n- More history\n";
  writeFileSync(f.output, TITLE + NEWEST + MIDDLE + tail);
  assert.equal(writeChangelog(options).markdown, TITLE + NEWEST + MIDDLE + CORRECTED + "\n" + tail);
  const next = await correctedHistory(t, CORRECTED.trimEnd());
  writeFileSync(next.f.output, TITLE + NEWEST + MIDDLE + tail);
  assert.equal(writeChangelog(next.options).markdown, TITLE + NEWEST + MIDDLE + CORRECTED + "\n" + tail);
});

test("latest published section keeps a later recorded tracker close in its published window only", async t => {
  const linked = CORRECTED.replace("(released-later)", "(released-later) [tracker](https://example.com/issues/released-later.toon)");
  const { f, options } = await correctedHistory(t, linked);
  await close(f.pmRoot, "released-later", "New tracker title", "2026-11-18T10:00:00Z");
  const { items } = await listAllComplete({}, { pmRoot: f.pmRoot });
  const corrected = items.find(item => item.id === "released-later")!;
  const backdated = { ...corrected, closed_at: corrected.completed_at };
  const closures = await resolveLateRecordedClosures({ ...options, items: [backdated] }, f.pmRoot);
  assert.equal(closures.has(backdated), false, "the release already published this first close");
  for (const [closed_at, expectedHeading] of [
    [corrected.completed_at, "2026.11.17 - 2026-11-17"],
    ["2026-11-22T00:00:00Z", undefined],
    [undefined, undefined],
  ] as const) {
    const record = { ...corrected, completed_at: undefined, closed_at };
    const history = await resolveGitReleaseHistory({ ...options, items: [record] }, f.pmRoot);
    assert.equal(history.releaseMembership.get(record.id), expectedHeading);
  }
  const flags = ["--output=CHANGELOG.md", "--json"];
  const preview = f.run(...flags, "--stdout");
  assert.equal(preview.status, 0, preview.stderr);
  const expected = TITLE + NEWEST + MIDDLE + linked.split("### Dependencies")[0];
  assert.equal(JSON.parse(preview.stdout).markdown, expected);
  assert.doesNotMatch(preview.stderr, /closed_item_omitted/);
  const written = f.run(...flags);
  assert.equal(written.status, 0, written.stderr);
  assert.equal(readFileSync(options.output, "utf8"), expected);
  assert.equal(f.run(...flags, "--check-pending").status, 0);
  const projection = f.run("--changelog-json");
  assert.equal(projection.status, 0, projection.stderr);
  assert.deepEqual(JSON.parse(projection.stdout).releases.map((release: { version: string }) => release.version), ["2026.11.17"]);
});

test("closed items missing from every published section warn on write, preview, export and check", async t => {
  const { f, options } = await correctedHistory(t, CORRECTED);
  await close(f.pmRoot, "late-pin", "Pinned after publication", "2026-11-21T11:00:00Z", { release: "v2026.11.17" });
  const { items } = await listAllComplete({}, { pmRoot: f.pmRoot });
  const expected = /closed_item_omitted.*late-pin.*2026\.11\.17.*published/i;
  const exported = createChangelogExport({ ...options, items });
  assert.match(exported.warnings?.[0] ?? "", expected);
  assert.doesNotMatch(exported.markdown, /late-pin/);
  for (const args of [["--stdout"], [], ["--check"], ["--check-pending"]]) {
    const result = f.run("--output=CHANGELOG.md", "--json", ...args);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, expected);
    const receipt = JSON.parse(result.stdout);
    assert.equal(receipt.warnings.length, 1);
    assert.match(receipt.warnings[0], expected);
  }
  const check = writeChangelog({ ...options, items, check: true });
  assert.match(check.warnings?.[0] ?? "", expected);
  assert.doesNotMatch(check.markdown, /late-pin/);
});

test("latest published section ignores a diverged tag that could not have contained the earlier release", async t => {
  const { f, options } = await correctedHistory(t, CORRECTED);
  f.git("checkout", "-b", "diverged", "v2026.11.18");
  writeFileSync(f.output, TITLE + "## 2026.11.20\n\n- Diverged\n\n" + HEADING + "\n\n- Unrelated\n");
  f.commit("2026-11-20T12:00:00Z", true);
  f.git("tag", "--no-sign", "v2026.11.20");
  f.git("checkout", "main");
  const releaseWindows = resolveReleaseTagWindows({ cwd: f.cwd, includeOrphaned: true });
  assert.equal(releaseWindows[1]?.releaseTag, "v2026.11.20");
  const markdown = writeChangelog({ ...options, releaseWindows }).markdown;
  assert.equal(markdown, TITLE + "## 2026.11.20\n\n- Diverged\n\n" + NEWEST + MIDDLE + CORRECTED);
});

test("closed items missing a release window warn once and intentional filters stay quiet", async t => {
  const { options } = await correctedHistory(t, CORRECTED);
  const task = { id: "absent", status: "closed", title: "No available window" };
  const items = [task, { ...task, id: "excluded", tags: ["hidden"] }, { ...task, id: "open", status: "open" },
    { ...task, id: "older", release: "2026.11.17" }, { ...task, id: "duplicate", close_reason: "Duplicate" }];
  const scope = { ...options, items, excludeTags: ["hidden"], includeStatuses: ["closed", "open"], check: true };
  const warnings = writeChangelog(scope).warnings;
  assert.equal(warnings?.length, 2);
  assert.ok(warnings?.some(message => /absent.*no release window matched/.test(message)));
  assert.ok(warnings?.some(message => /older.*2026\.11\.17/.test(message)));
  assert.equal(writeChangelog({ ...scope, sinceVersion: RELEASE }).warnings, undefined);
  const single = createChangelogExport({ ...scope, version: "2026.11.17", releaseWindows: undefined, dependencyUntilRef: "v2026.11.17" });
  assert.equal(single.warnings?.length, 1, "an unbounded single release only owns matching pins");
  assert.match(single.warnings[0]!, /older.*2026\.11\.17/);
});

test("closed item warnings and corrected notes survive installed JSON and TOON and single release export", async t => {
  const { f } = await correctedHistory(t, CORRECTED);
  await close(f.pmRoot, "late-pin", "Late assignment", "2026-11-21T11:00:00Z", { release: "v2026.11.17" });
  installBuiltExtension(f.pmRoot);
  const warning = /closed_item_omitted.*late-pin.*2026\.11\.17.*published/i;
  const host = resolve("node_modules/@unbrained/pm-cli/dist/cli.js");
  for (const json of [true, false]) {
    const run = runNodeFixture([host, "--path", f.pmRoot, "--output-format", json ? "json" : "toon",
      "changelog", "generate", "--all-release-tags", "--no-verify-remote-release-tags",
      "--check-preview", "--output=CHANGELOG.md"], f.cwd, fixtureEnvironment());
    assert.equal(run.status, 0, run.stderr);
    const receipt = decodeReport(run.stdout, json) as { changelog: string; warnings: string[] };
    assert.equal(receipt.changelog, TITLE + NEWEST + MIDDLE + CORRECTED);
    assert.match(receipt.warnings?.[0] ?? "", warning);
    assert.match(run.stderr, warning);
  }
  const { commands } = await activateChangelog();
  const errors: string[] = [];
  captureConsoleErrors(t, errors);
  const { result } = await runRegisteredCommandForTest(commands, {
    command: "changelog export", pmRoot: f.pmRoot,
    options: { "release-version": "2026.11.17", "until-release-tag": true, "respect-item-release": true, format: "json" },
  });
  const payload = JSON.parse((result as { output: string }).output);
  assert.equal(payload.markdown, TITLE + CORRECTED);
  assert.match(payload.warnings[0], warning);
  assert.match(errors.join("\n"), warning);
});

test("latest published reference links count as placements without crediting unrelated definitions", async t => {
  const notes = FIRST + "- Corrected ([task][TRACKER]) and [issue][]\n\n"
    + "[tracker]: https://example.com/issues/by-link.toon\n"
    + "[tracker]: https://example.com/issues/shadowed.toon\n"
    + "[issue]: https://github.com/example/project/issues/51\n"
    + "[unused]: https://example.com/issues/unused.toon\n";
  const { f, options } = await correctedHistory(t, notes);
  const items = ["by-link", "by-issue", "shadowed", "unused"].map(id => ({
    id, title: id, status: "closed", completed_at: "2026-11-18T10:00:00Z",
    tags: id === "by-issue" ? ["gh:example/project#51"] : [],
  }));
  const result = writeChangelog({ ...options, items, check: true });
  assert.equal(result.markdown, TITLE + NEWEST + MIDDLE + notes);
  assert.deepEqual(result.warnings?.map(w => w.split('"')[1]).sort(), ["shadowed", "unused"]);
  const { releaseMembership } = await resolveGitReleaseHistory({ ...options, items }, f.pmRoot);
  for (const id of ["by-link", "by-issue"]) assert.equal(releaseMembership.get(id), "2026.11.17 - 2026-11-17");
});

test("closed item detection counts preamble-defined links in inherited notes but ignores preamble lists", async t => {
  const f = await fixture(t);
  const document = TITLE + "- Example (unlisted)\n\n[tracker]: https://example.com/issues/by-link.toon\n\n"
    + HEADING + "\n\n- Fixed [linked][tracker] and [no destination]()\n";
  writeFileSync(f.output, document);
  f.commit(CUT, true);
  f.git("tag", "--no-sign", `v${RELEASE}`);
  const options = { ...await afterCutOptions(f), changelogPath: f.output, mode: "prepend" as const };
  const items = ["by-link", "unlisted"].map(id => ({ id, title: id, status: "closed", release: RELEASE }));
  const result = writeChangelog({ ...options, items, check: true });
  assert.equal(result.markdown, document);
  assert.deepEqual(result.warnings?.map(w => w.split('"')[1]), ["unlisted"]);
});
