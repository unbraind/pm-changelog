import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { listAllComplete, runCreate, runInit, runUpdate, schemaAddField } from "@unbrained/pm-cli/sdk";
import { resolveReleaseTagWindows, writeChangelog } from "../src/index.ts";
import { PREVIOUS_RENDERING_VERSION } from "../src/generator.ts";
import { commitDatedFixture, fixtureEnvironment, fixtureGitIdentity, gitFixtureDirectory, initGitFixture, textGitFixture } from "./git-fixture.ts";
import { runNodeFixture } from "./support/cli-fixture.ts";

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
  }, PREVIOUS_RENDERING_VERSION);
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

test("restoring a tagged block restores its reference definitions and clears the next check", async (t) => {
  const { cwd, pmRoot, output, git, commit } = await fixture(t);
  await close(pmRoot, "published-guide", "Ship a guide", "2026-11-19T10:00:00Z", { release: RELEASE });
  const title = "# Changelog\n\n";
  const block = `${HEADING}\n\n### Fixed\n\n- Read [guide] and see ![diagram].\n`;
  const guide = '[guide]: /shipped "Published guide"';
  const diagram = "[diagram]: /diagram.svg";
  writeFileSync(output, `${title}${guide}\n${diagram}\n[unused]: /unused\n\n${block}`);
  commit(CUT, true);
  git("tag", "--no-sign", `v${RELEASE}`);

  const inherited = `${title}${diagram}\n\n${block.replace("[guide]", "the guide")}`;
  writeFileSync(output, inherited);
  commit("2026-11-20T09:00:00Z", true);
  const { items } = await listAllComplete({ includeBody: true }, { pmRoot });
  const options = { items, output, gitCwd: cwd, releaseWindows: resolveReleaseTagWindows({ cwd }), dependencyUpdates: false };
  for (const mode of ["replace", "prepend"] as const) {
    for (const [label, before] of [["edited block", inherited], ["titleless with missing definitions", block], ["missing block", title]] as const) {
      writeFileSync(output, before);
      const written = writeChangelog({ ...options, mode });
      const checked = writeChangelog({ ...options, mode, checkPending: true });
      assert.equal(checked.changed, false, `${mode} must converge after restoring reference links to a ${label}`);
      assert.equal(checked.referenceDrift, undefined);
      assert.equal(checked.markdown, written.markdown);
      assert.equal(written.markdown.slice(written.markdown.indexOf(HEADING)), block);
      assert.ok(written.markdown.includes(guide));
      assert.equal(written.markdown.split(diagram).length, 2, "Keep exactly one diagram definition");
      assert.doesNotMatch(written.markdown, /\[unused\]:/u);
    }
  }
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
