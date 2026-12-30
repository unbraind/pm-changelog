import { releaseTrackerFixture, writeReleaseManifest } from "./support/release-tracker.ts";
import assert from "node:assert/strict";
import childProcess, { execFileSync } from "node:child_process";
import { childEnvironment } from "./support/child-environment.ts";
import fs, { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename, join } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";
import { listAllComplete, runCreate } from "@unbrained/pm-cli/sdk";
import { attributeRenderingRelease } from "../scripts/attribute-rendering-release.ts";
import { resolveRenderingReleaseBoundary } from "../scripts/rendering-release-boundary.ts";
import type { PublicationState } from "../scripts/rendering-release-boundary.ts";
import { commitDatedFixture, fixtureEnvironment, fixtureGitIdentity, initGitFixture } from "./git-fixture.ts";
import { scratchDirectory } from "./support/scratch.ts";
import { trackerFixture } from "./support/tracker-fixture.ts";

/** Require the gate to measure the real snapshot reader. */
function requireBoundaryCoverage(): void {
  const { coverageGate } = JSON.parse(readFileSync("package.json", "utf8")) as { coverageGate: { sources: string[] } };
  assert.ok(coverageGate.sources.includes("scripts/rendering-release-boundary.ts"), "coverage gate must measure the release boundary");
}

/** Make first-version F, actual publication P, and later recovery R real Git snapshots. */
async function publicationFixture(t: TestContext) {
  const { cwd, pmRoot } = await releaseTrackerFixture(t, "pm-publication-boundary-");
  writeReleaseManifest(cwd);
  /** Execute only owned fixture Git operations with explicit identity and date. */
  const git = (args: string[], date = "2026-11-05T00:00:00Z"): string => execFileSync("git", ["-c", "user.name=unbrained", "-c", "user.email=1153461+unbraind@users.noreply.github.com", ...args],
    { cwd, env: childEnvironment({ ...fixtureEnvironment(), GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date }), encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }).trim();
  /** Persist complete native fixture rows and retain the immutable commit ID. */
  const commit = (date: string): string => { git(["add", "package.json", ".agents/pm"]); git(["commit", "--allow-empty", "-m", "Publication boundary fixture"], date); return git(["rev-parse", "HEAD"]); };
  const first = commit("2026-11-01T00:00:00Z");
  await runCreate({ id: "release-between", title: "Delivered between version and publication", type: "Task", status: "closed", tags: "rendering-change", completedAt: "2026-11-02T00:00:00Z", closeReason: "Implemented", createMode: "progressive" }, { path: pmRoot });
  const published = commit("2026-11-03T00:00:00Z");
  await runCreate({ id: "release-after", title: "Delivered after publication", type: "Task", status: "closed", tags: "rendering-change", completedAt: "2026-11-04T00:00:00Z", closeReason: "Implemented", createMode: "progressive" }, { path: pmRoot });
  const recovery = commit("2026-11-05T00:00:00Z");
  return { cwd, pmRoot, git, commit, first, published, recovery };
}

test("publication gitHead after the first version commit includes intervening delivered items", async (t) => {
  const f = await publicationFixture(t);
  // A stale tag cannot override the registry's proved publication object.
  f.git(["tag", "v2.0.0", f.first]);
  const publication = { state: "published" as const, gitHead: f.published };
  const boundary = await resolveRenderingReleaseBoundary(f.cwd, f.pmRoot, "2.0.0", f.recovery, publication);
  assert.equal(boundary?.commit, f.published);
  assert.ok(boundary.items.has("release-between"));
  assert.ok(!boundary.items.has("release-after"));
  const skipped: string[] = [];
  assert.deepEqual(await attributeRenderingRelease(f.pmRoot, "2.0.0", { cwd: f.cwd, preparedFrom: f.recovery, publication, log: (id) => { skipped.push(id); } }), ["release-between"]);
  const rows = (await listAllComplete({}, { pmRoot: f.pmRoot })).items;
  assert.equal(rows.find((row) => row.id === "release-between")!.release, "2.0.0");
  assert.equal(rows.find((row) => row.id === "release-after")!.release, undefined);
  assert.deepEqual(skipped, ["release-after"]);
});

test("published recovery never advances the publication snapshot to its decision base", async (t) => {
  const f = await publicationFixture(t);
  const boundary = await resolveRenderingReleaseBoundary(f.cwd, f.pmRoot, "2.0.0", f.recovery, { state: "published", gitHead: f.published });
  assert.equal(boundary?.commit, f.published);
  assert.notEqual(boundary.commit, f.recovery);
  assert.ok(!boundary.items.has("release-after"));
});

test("published boundary uses the version tag only when npm gitHead is absent", async (t) => {
  const f = await publicationFixture(t);
  f.git(["tag", "v2.0.0", f.published]);
  const boundary = await resolveRenderingReleaseBoundary(f.cwd, f.pmRoot, "2.0.0", f.recovery, { state: "published" });
  assert.equal(boundary?.commit, f.published);
  for (const gitHead of ["a".repeat(40), "HEAD", ""]) {
    const reasons: string[] = [];
    assert.equal(await resolveRenderingReleaseBoundary(f.cwd, f.pmRoot, "2.0.0", f.recovery, { state: "published", gitHead }, (reason) => { reasons.push(reason); }), undefined);
    assert.equal(reasons.length, 1, "Unproved gitHead must not borrow the valid tag");
  }
});

test("an annotated version tag resolves to the published commit, not the tag object", async (t) => {
  const f = await publicationFixture(t);
  f.git(["tag", "-a", "v2.0.0", "-m", "Release 2.0.0", f.published]);
  const tagObject = f.git(["rev-parse", "refs/tags/v2.0.0"]);
  assert.notEqual(tagObject, f.published, "the fixture tag must be an annotated tag object");
  const boundary = await resolveRenderingReleaseBoundary(f.cwd, f.pmRoot, "2.0.0", f.recovery, { state: "published" });
  assert.equal(boundary?.commit, f.published);
  assert.ok(boundary.items.has("release-between"));
  // Must refuse: an annotated tag that peels to a tree names no published commit.
  f.git(["tag", "-d", "v2.0.0"]);
  f.git(["tag", "-a", "v2.0.0", "-m", "Release 2.0.0", `${f.published}^{tree}`]);
  const reasons: string[] = [];
  assert.equal(await resolveRenderingReleaseBoundary(f.cwd, f.pmRoot, "2.0.0", f.recovery, { state: "published" }, (reason) => { reasons.push(reason); }), undefined);
  assert.equal(reasons.length, 1);
});

test("unproved publication cannot borrow the first version commit or recovery HEAD", async (t) => {
  const f = await publicationFixture(t);
  for (const publication of [{ state: "published" }, { state: "unknown" }] satisfies PublicationState[]) {
    const skipped: { id: string; reason: string }[] = [];
    const reason = publication.state === "unknown" ? "publication_state_unknown" : "published_commit_unavailable";
    await assert.rejects(() => attributeRenderingRelease(f.pmRoot, "2.0.0", { cwd: f.cwd, preparedFrom: f.recovery, publication, log: (id, reason) => { skipped.push({ id, reason }); } }), new RegExp(`Rendering release attribution refused: ${reason}`));
    assert.equal(skipped.length, 2);
    assert.ok(skipped.every((entry) => entry.reason === reason));
  }
  assert.ok((await listAllComplete({}, { pmRoot: f.pmRoot })).items.every((row) => row.release === undefined));
});

test("published objects must match the version and be reachable from canonical main", async (t) => {
  const f = await publicationFixture(t);
  f.git(["checkout", "-b", "unmerged"]);
  const unmerged = f.commit("2026-11-06T00:00:00Z");
  f.git(["checkout", "main"]);
  writeFileSync(join(f.cwd, "package.json"), JSON.stringify({ name: "fixture", version: "3.0.0" }));
  const wrongVersion = f.commit("2026-11-07T00:00:00Z");
  for (const [gitHead, reason] of [[unmerged, "published_commit_not_reachable_from_main"], [wrongVersion, "published_commit_version_mismatch"]]) {
    const reasons: string[] = [];
    assert.equal(await resolveRenderingReleaseBoundary(f.cwd, f.pmRoot, "2.0.0", wrongVersion, { state: "published", gitHead }, (value) => { reasons.push(value); }), undefined);
    assert.deepEqual(reasons, [reason]);
  }
  f.git(["update-ref", "refs/remotes/origin/main", f.first]);
  assert.equal(await resolveRenderingReleaseBoundary(f.cwd, f.pmRoot, "2.0.0", wrongVersion, { state: "published", gitHead: f.published }), undefined, "Recovery/local main cannot bypass fetched main ancestry");
});

test("published snapshot with no main ref is unproved rather than inferred from HEAD", async (t) => {
  const f = await publicationFixture(t);
  f.git(["branch", "-m", "main", "recovery"]);
  const reasons: string[] = [];
  assert.equal(await resolveRenderingReleaseBoundary(f.cwd, f.pmRoot, "2.0.0", f.recovery, { state: "published", gitHead: f.published }, (reason) => { reasons.push(reason); }), undefined);
  assert.deepEqual(reasons, ["published_commit_not_reachable_from_main"]);
});

test("the release boundary refuses a tracker at or below the repository's parent", async (t) => {
  const f = await publicationFixture(t);
  const parent = join(f.cwd, "..");
  for (const outside of [parent, join(parent, "outside-release-tracker")]) {
    const reasons: string[] = [];
    assert.equal(await resolveRenderingReleaseBoundary(f.cwd, outside, "2.0.0", f.recovery, { state: "unpublished" }, (reason) => { reasons.push(reason); }), undefined);
    assert.deepEqual(reasons, ["tracker_outside_release_repository"]);
  }
});

test("the measured release boundary rejects malformed captured manifests and settings without consulting live files", async (t) => {
  requireBoundaryCoverage();
  const f = await publicationFixture(t);
  const manifest = join(f.cwd, "package.json");
  const settings = join(f.pmRoot, "settings.json");
  const goodManifest = readFileSync(manifest, "utf8");
  const goodSettings = JSON.parse(readFileSync(settings, "utf8")) as Record<string, unknown>;
  /** Resolve the frozen publication and check the returned refusal reason. */
  const refused = async (commit: string, reason: string): Promise<void> => {
    const reasons: string[] = [];
    assert.equal(await resolveRenderingReleaseBoundary(f.cwd, f.pmRoot, "2.0.0", "HEAD", {
      state: "published", gitHead: commit,
    }, (value) => { reasons.push(value); }), undefined);
    assert.deepEqual(reasons, [reason]);
  };
  for (const content of [undefined, "{"]) {
    if (content === undefined) rmSync(manifest);
    else writeFileSync(manifest, content);
    const invalid = f.commit("2026-11-06T00:00:00Z");
    writeFileSync(manifest, goodManifest);
    await refused(invalid, "published_commit_version_mismatch");
  }
  for (const schema of [null, [], { files: null }, { files: [] }, { files: { statuses: 42 } }, { files: { statuses: "../../../outside" } }]) {
    writeFileSync(settings, JSON.stringify({ ...goodSettings, schema }));
    const invalid = f.commit("2026-11-07T00:00:00Z");
    writeFileSync(settings, JSON.stringify(goodSettings));
    await refused(invalid, "release_snapshot_unavailable");
  }
  delete goodSettings.schema;
  writeFileSync(settings, JSON.stringify(goodSettings));
  writeFileSync(join(f.pmRoot, "tasks", "unreadable.md"), "malformed native item");
  const defaults = f.commit("2026-11-08T00:00:00Z");
  const accepted = await resolveRenderingReleaseBoundary(f.cwd, f.pmRoot, "2.0.0", "HEAD", { state: "published", gitHead: defaults });
  assert.ok(accepted);
  assert.ok(accepted.items.has("release-between"));
  assert.equal(accepted.items.has("unreadable"), false);
});

test("the release boundary reads a native tracker at the repository root and checks Git read failures", async (t) => {
  requireBoundaryCoverage();
  const cwd = scratchDirectory(t, "pm-root-release-tracker-");
  const { root } = await trackerFixture(t, "pm-root-release-source-", "release");
  initGitFixture(cwd, ["-b", "main"]);
  await runCreate({
    id: "release-root", title: "Native top-level tracker", type: "Task", status: "closed",
    closeReason: "Implemented", completedAt: "2026-11-01T00:00:00Z", createMode: "progressive",
  }, { path: root });
  for (const entry of ["settings.json", "schema", "tasks"]) cpSync(join(root, entry), join(cwd, entry), { recursive: true });
  const env = { ...fixtureEnvironment(), ...fixtureGitIdentity };
  execFileSync("git", ["add", "settings.json", "schema", "tasks"], { cwd, env: childEnvironment(env) });
  commitDatedFixture(cwd, env, "2026-11-02T00:00:00Z", "Top-level tracker fixture");
  const execute = childProcess.spawnSync;
  const reasons: string[] = [];
  /** Read the actual committed fixture and collect its refusal diagnostics. */
  const boundary = () => resolveRenderingReleaseBoundary(cwd, cwd, "2.0.0", "HEAD", { state: "unpublished" }, (reason) => { reasons.push(reason); });
  assert.ok((await boundary())?.items.has("release-root"));
  let fault = "timestamp";
  t.mock.method(childProcess, "spawnSync", (command: string, args: string[], options: { cwd?: string }) => {
    if (command === "git" && options.cwd === cwd) {
      if (fault === "timestamp" && args[0] === "show" && args[1] === "-s") return { status: 1 };
      if (fault === "tree" && args[0] === "ls-tree") return { status: 1 };
      if (fault === "blob" && args[0] === "show" && args[1]?.endsWith(":tasks/release-root.toon")) return { status: 1 };
    }
    return execute(command, args, options);
  });
  syncBuiltinESMExports();
  try {
    assert.equal(await boundary(), undefined);
    fault = "tree";
    assert.equal(await boundary(), undefined);
    assert.deepEqual(reasons, ["release_snapshot_unavailable", "release_snapshot_unavailable"]);
    fault = "blob";
    const snapshot = await boundary();
    assert.ok(snapshot);
    assert.equal(snapshot.items.size, 0);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

for (const [operationFails, cleanupFails] of [[true, true], [true, false], [false, true], [false, false]] as const) {
  test(`release snapshot teardown with materialization failure ${operationFails} and removal failure ${cleanupFails}`, async (t) => {
    const f = await publicationFixture(t);
    const sibling = join(f.cwd, "sibling");
    writeFileSync(sibling, "retain sibling bytes");
    const cleanupError = Object.assign(new Error("snapshot removal denied"), { code: "EACCES" });
    const events: string[] = [];
    let owned: string | undefined;
    const allocate = mkdtempSync, write = writeFileSync, remove = rmSync;
    t.mock.method(fs, "mkdtempSync", (prefix: string) => {
      if (basename(prefix) !== "pm-release-snapshot-") return allocate(prefix);
      owned = allocate(join(f.cwd, "pm-release-snapshot-"));
      return owned;
    });
    t.mock.method(fs, "writeFileSync", (...args: Parameters<typeof writeFileSync>) => {
      if (owned && typeof args[0] === "string" && args[0].startsWith(owned)) {
        const name = basename(args[0]);
        events.push(name);
        if (operationFails && name === "settings.json") throw new Error("snapshot materialization denied");
      }
      write(...args);
    });
    t.mock.method(fs, "rmSync", (...args: Parameters<typeof rmSync>) => {
      assert.equal(args[0], owned);
      events.push("remove");
      if (cleanupFails) throw cleanupError;
      remove(...args);
    });
    syncBuiltinESMExports();
    const reasons: string[] = [];
    try {
      const result = resolveRenderingReleaseBoundary(f.cwd, f.pmRoot, "2.0.0", f.recovery, { state: "published", gitHead: f.published }, (reason) => { reasons.push(reason); });
      if (operationFails) {
        assert.equal(await result, undefined);
        assert.deepEqual(reasons, ["release_snapshot_unavailable"]);
        assert.deepEqual(events, ["settings.json", "remove"]);
      } else {
        if (cleanupFails) await assert.rejects(result, (error) => error === cleanupError);
        else assert.ok((await result)?.items.has("release-between"));
        assert.deepEqual(reasons, []);
        assert.equal(events.at(0), "settings.json");
        assert.deepEqual(events.slice(-2), ["snapshot.toon", "remove"]);
      }
      assert.equal(readFileSync(sibling, "utf8"), "retain sibling bytes");
      assert.ok(owned);
      assert.equal(fs.existsSync(owned), cleanupFails);
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
  });
}
