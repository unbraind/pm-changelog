import { testDepth } from "./support/depth.ts";
import { initGitFixture, removeGitFixture } from "./git-fixture.ts";
/**
 * Direct tests for the release-context helpers whose defensive branches are
 * never exercised by real git output. Git always emits parseable `iso-strict`
 * timestamps with a trailing offset and a leading date, so the fallbacks in
 * `compareReleaseTags`, `parseTagLine`, `formatDate`, `formatLocalTimestampDate`,
 * `canonicalizeUtcOffset`, and `extractOffset` are unreachable through
 * `resolveReleaseTagWindows` alone. Exercising them directly is what keeps the
 * gate honest without an ignore pragma.
 *
 * The git-reachable branches of the public functions are covered through real
 * mkdtemp repositories here as well, so `cwd ?? process.cwd()`, the
 * `--no-tags` config detection, and `readPackageVersion`'s missing/invalid
 * version paths are all hit against actual filesystem state.
 */
import { describe, it } from "node:test";
import { deepEqual, equal, ok, throws } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { childEnvironment } from "./support/child-environment.ts";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import {
  assertReleaseTagHistory,
  canonicalizeUtcOffset,
  compareReleaseTags,
  extractOffset,
  formatDate,
  formatLocalTimestampDate,
  parseTagLine,
  resolveGenerationReleaseWindows,
  resolveReleaseContext,
  resolveReleaseTagWindowResolution,
  resolveReleaseTagWindows,
} from "../src/release-context.ts";
import type { ReleaseTag } from "../src/release-context.ts";

/** Shape of a parsed release tag, mirrored for synthetic comparator inputs. */
const TAG = (name: string, timestamp: string): ReleaseTag => ({ name, timestamp });

/** Create a throwaway git repo with one commit. */
function gitRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "pm-changelog-rc-"));
  initGitFixture(dir, ["--quiet"]);
  gitIn(dir, ["config", "user.email", "test@example.com"]);
  gitIn(dir, ["config", "user.name", "Test"]);
  writeFileSync(join(dir, "file.txt"), "one\n", "utf-8");
  gitIn(dir, ["add", "."]);
  gitIn(dir, ["commit", "--quiet", "-m", "one"]);
  return dir;
}

/** Run git in a fixture repo. */
function gitIn(dir: string, args: string[]): string {
  return execFileSync("git", args, { cwd: dir, encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] }).trim();
}

/** Create a throwaway git repo whose single commit carries a fixed date, so a
 * tag placed on it renders a deterministic heading date. */
function gitRepoAtDate(date: string): string {
  const dir = mkdtempSync(join(tmpdir(), "pm-changelog-rc-date-"));
  initGitFixture(dir, ["--quiet"]);
  gitIn(dir, ["config", "user.email", "test@example.com"]);
  gitIn(dir, ["config", "user.name", "Test"]);
  commitDated(dir, date);
  return dir;
}

/** Commit the working tree with a fixed author/committer date so tags placed
 * on the commit render deterministic heading dates. */
function commitDated(dir: string, date: string): void {
  writeFileSync(join(dir, "file.txt"), `${date}\n`, "utf-8");
  gitIn(dir, ["add", "."]);
  execFileSync("git", ["commit", "--quiet", "-m", "dated"], {
    cwd: dir,
    encoding: "utf-8",
    stdio: ["ignore", "ignore", "ignore"],
    env: childEnvironment({ ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date }),
  });
}

describe("release-context: assertReleaseTagHistory", () => {
  it("passes in a full clone with no tag-excluding config and returns void", () => {
    const dir = gitRepo();
    try {
      // Empty requiredBy exercises the default `subject` and the plural `verb`.
      equal(assertReleaseTagHistory({ cwd: dir, requiredBy: [] }), undefined);
    } finally {
      removeGitFixture(dir);
    }
  });

  it("defaults cwd to process.cwd() when omitted", () => {
    // The package's own checkout is a full clone with no tag-excluding config,
    // so assertReleaseTagHistory resolves cwd to process.cwd() and returns void.
    equal(assertReleaseTagHistory({ requiredBy: ["--x"] }), undefined);
  });

  it("rejects a checkout cloned with --no-tags by config even when not shallow", () => {
    const dir = gitRepo();
    try {
      gitIn(dir, ["config", "remote.origin.tagOpt", "--no-tags"]);
      throws(
        () => assertReleaseTagHistory({ cwd: dir, requiredBy: ["--since-previous-tag"] }),
        /cloned with --no-tags/,
      );
    } finally {
      removeGitFixture(dir);
    }
  });

  it("ignores a tagOpt value that is not --no-tags", () => {
    const dir = gitRepo();
    try {
      gitIn(dir, ["config", "remote.origin.tagOpt", "--tags"]);
      equal(assertReleaseTagHistory({ cwd: dir, requiredBy: ["--x"] }), undefined);
    } finally {
      removeGitFixture(dir);
    }
  });
});

describe("release-context: resolveReleaseContext", () => {
  it("reads the version from package.json when versionFromPackage is set", () => {
    const dir = mkdtempSync(join(tmpdir(), "pm-changelog-rc-pkg-"));
    try {
      writeFileSync(join(dir, "package.json"), `${JSON.stringify({ name: "x", version: "9.8.7" }, null, 2)}\n`, "utf-8");
      const ctx = resolveReleaseContext({ cwd: dir, versionFromPackage: true });
      equal(ctx.version, "9.8.7");
      const nested = join(dir, "nested", "child");
      mkdirSync(nested, { recursive: true });
      equal(resolveReleaseContext({ cwd: nested, versionFromPackage: true }).version, "9.8.7");
    } finally {
      removeGitFixture(dir);
    }
  });

  it("resolves a package version even when no matching git tag exists yet", () => {
    // Regression for the release-time condition: the daily release workflow
    // bumps package.json on disk and runs the test suite BEFORE the matching
    // git tag is pushed, so resolveReleaseContext must return the in-flight
    // package version rather than undefined or the newest existing tag. The
    // fixture carries an older release tag to prove the resolution ignores
    // tags that do not match the bumped version instead of grabbing the
    // newest one -- the exact state that made a frozen-literal assertion fail
    // on release day.
    const dir = gitRepo();
    try {
      gitIn(dir, ["tag", "v2026.8.7"]);
      writeFileSync(join(dir, "package.json"), `${JSON.stringify({ name: "x", version: "2026.8.9" }, null, 2)}\n`, "utf-8");
      const ctx = resolveReleaseContext({ cwd: dir, versionFromPackage: true });
      equal(ctx.version, "2026.8.9");
      equal(ctx.releaseTag, undefined, "an untagged in-flight version resolves no release tag");
    } finally {
      removeGitFixture(dir);
    }
  });

  it("throws when release-version-from-package finds no package.json", () => {
    // The upward search must not depend on host metadata: a shared temporary
    // tree or the filesystem root can hold another workspace's package.json
    // (a real /tmp/package.json broke this fixture's predecessor, and a root
    // package.json breaks any filesystem-root variant). Build a fixture the
    // test owns, plant a decoy package.json directly above the injected
    // search boundary, and require the same missing-package error: finding
    // the decoy would prove the walk ignored the boundary, and reaching the
    // filesystem root would depend on metadata this test does not control.
    // Resolving tmpdir() first keeps the fixture absolute under a relative
    // TMPDIR, where a relative path would anchor the search to process.cwd().
    const fixtureRoot = mkdtempSync(join(resolve(tmpdir()), "pm-changelog-rc-missing-"));
    try {
      writeFileSync(
        join(fixtureRoot, "package.json"),
        `${JSON.stringify({ name: "decoy-above-boundary", version: "0.0.0" }, null, 2)}\n`,
        "utf-8",
      );
      const boundary = join(fixtureRoot, "boundary");
      const leaf = join(boundary, "child", "grandchild");
      mkdirSync(leaf, { recursive: true });
      equal(
        existsSync(join(boundary, "package.json")),
        false,
        "the boundary chain owns every directory between leaf and boundary, none holding package.json",
      );
      throws(
        () => resolveReleaseContext({ cwd: leaf, versionFromPackage: true, packageSearchBoundary: boundary }),
        /requires a package.json in the current directory or an ancestor/,
      );
    } finally {
      removeGitFixture(fixtureRoot);
    }
  });

  it("includes the boundary directory itself in the package search", () => {
    // The boundary is inclusive: a package.json at the boundary directory is
    // the nearest match when the walk starts exactly there, so scoping the
    // search never hides a package.json that sits at its own root.
    const dir = mkdtempSync(join(resolve(tmpdir()), "pm-changelog-rc-boundpkg-"));
    try {
      writeFileSync(join(dir, "package.json"), `${JSON.stringify({ name: "x", version: "3.2.1" }, null, 2)}\n`, "utf-8");
      equal(resolveReleaseContext({ cwd: dir, versionFromPackage: true, packageSearchBoundary: dir }).version, "3.2.1");
    } finally {
      removeGitFixture(dir);
    }
  });

  it("fails closed when the package search boundary is not an ancestor of cwd", () => {
    // A boundary outside the start's ancestor chain can never terminate the
    // upward walk, so it must fail closed immediately rather than silently
    // falling back to a search that reads unrelated ancestor metadata. A
    // descendant path (not an ancestor) reaches the probe guard on every
    // host without touching any file outside the fixture.
    const dir = mkdtempSync(join(resolve(tmpdir()), "pm-changelog-rc-badbound-"));
    try {
      throws(
        () => resolveReleaseContext({ cwd: dir, versionFromPackage: true, packageSearchBoundary: join(dir, "descendant") }),
        /search boundary .* is not an ancestor of /,
      );
    } finally {
      removeGitFixture(dir);
    }
  });

  it("throws when package.json has a non-string version field", () => {
    const dir = mkdtempSync(join(tmpdir(), "pm-changelog-rc-badpkg-"));
    try {
      writeFileSync(join(dir, "package.json"), `${JSON.stringify({ name: "x", version: 5 }, null, 2)}\n`, "utf-8");
      throws(
        () => resolveReleaseContext({ cwd: dir, versionFromPackage: true }),
        /does not contain a valid version field/,
      );
    } finally {
      removeGitFixture(dir);
    }
  });

  it("throws when package.json has a blank version field", () => {
    const dir = mkdtempSync(join(tmpdir(), "pm-changelog-rc-blankpkg-"));
    try {
      writeFileSync(join(dir, "package.json"), `${JSON.stringify({ name: "x", version: "   " }, null, 2)}\n`, "utf-8");
      throws(
        () => resolveReleaseContext({ cwd: dir, versionFromPackage: true }),
        /does not contain a valid version field/,
      );
    } finally {
      removeGitFixture(dir);
    }
  });

  it("resolves an unversioned context when no version or from-package flag is given", () => {
    const dir = gitRepo();
    try {
      const ctx = resolveReleaseContext({ cwd: dir });
      equal(ctx.version, undefined);
      equal(ctx.releaseTag, undefined);
      equal(ctx.date, undefined);
    } finally {
      removeGitFixture(dir);
    }
  });

  it("defaults cwd to process.cwd() when omitted", () => {
    const ctx = resolveReleaseContext({});
    equal(ctx.version, undefined);
  });

  it("resolves a release tag and its timestamp for a tagged version", () => {
    const dir = gitRepo();
    try {
      gitIn(dir, ["tag", "v1.2.3"]);
      const ctx = resolveReleaseContext({ cwd: dir, version: "1.2.3" });
      equal(ctx.releaseTag, "v1.2.3");
      ok(ctx.date !== undefined, "a tagged release resolves a heading date");
    } finally {
      removeGitFixture(dir);
    }
  });
});

describe("release-context: resolveReleaseTagWindows", () => {
  it("returns no windows when the tag pattern matches nothing", () => {
    const dir = gitRepo();
    try {
      const windows = resolveReleaseTagWindows({ cwd: dir, tagPattern: "release/*" });
      // No matching tags and no pending version yields an empty list.
      equal(windows.length, 0);
    } finally {
      removeGitFixture(dir);
    }
  });

  it("keeps a pending tag undated when pendingTimestamp is absent", () => {
    const dir = gitRepo();
    try {
      const windows = resolveReleaseTagWindows({ cwd: dir, pendingVersion: "2026.9.9" });
      equal(windows[0]?.heading, "2026.9.9");
    } finally {
      removeGitFixture(dir);
    }
  });

  it("preserves an unparseable pendingTimestamp verbatim rather than dropping it", () => {
    const dir = gitRepo();
    try {
      // normalizeTimestamp returns the raw value when Date cannot parse it,
      // so a bogus timestamp does not throw or silently become now.
      const windows = resolveReleaseTagWindows({ cwd: dir, pendingVersion: "2026.9.9", pendingTimestamp: "not-a-date" });
      ok(windows.length > 0);
    } finally {
      removeGitFixture(dir);
    }
  });

  it("defaults cwd to process.cwd() when omitted", () => {
    const windows = resolveReleaseTagWindows({});
    ok(Array.isArray(windows));
  });
});

describe("release-context: pending tag spelling", () => {
  it("heads a pending release with the caller's v-prefixed, unpadded version", () => {
    // Asserted through the public window rather than against the internal
    // spelling helper: the property that matters downstream is that the
    // emitted tag preserves the caller's unpadded `YYYY.M.D`, because the
    // pm-cli release pipeline matches on the heading it passed in. A
    // zero-padded `v2026.09.09` would still satisfy a helper-level test and
    // still break that consumer.
    const dir = gitRepo();
    try {
      const windows = resolveReleaseTagWindows({ cwd: dir, pendingVersion: "2026.9.9" });
      ok(windows.length > 0, "a pending version produces a window");
      equal(windows[windows.length - 1]?.releaseTag, "v2026.9.9");
    } finally {
      removeGitFixture(dir);
    }
  });
});

describe("release-context: pendingRelease suppression", () => {
  it("restores the leading Unreleased window for a never-released package version", () => {
    // The pm-vcs/pm-rl shape: zero release tags and a package.json version that
    // has never been released or tagged. The version is a placeholder, not a
    // release being cut, so `pendingRelease: false` must suppress the pending
    // window and keep the leading Unreleased window instead of a heading that
    // asserts a release that never happened (the 2026.8.30 regression).
    const dir = gitRepo();
    try {
      writeFileSync(
        join(dir, "package.json"),
        `${JSON.stringify({ name: "pm-vcs-fixture", version: "2026.7.30" }, null, 2)}\n`,
        "utf-8",
      );
      const version = resolveReleaseContext({ cwd: dir, versionFromPackage: true }).version;
      equal(version, "2026.7.30");
      // Without the flag the pending window leads — the release-run shape that
      // PR #170 established and that must keep holding for real release jobs.
      const cutting = resolveReleaseTagWindows({
        cwd: dir,
        pendingVersion: version,
        pendingTimestamp: "2026-07-30T00:00:00Z",
      });
      equal(cutting.length, 1);
      equal(cutting[0]?.heading, "2026.7.30 - 2026-07-30");
      equal(cutting[0]?.until, undefined, "the pending window stays open through its release commit");
      // With the flag the placeholder version claims nothing: one open-ended
      // Unreleased window owns all work, exactly as before 2026.8.30.
      const suppressed = resolveReleaseTagWindows({
        cwd: dir,
        pendingVersion: version,
        pendingTimestamp: "2026-07-30T00:00:00Z",
        pendingRelease: false,
      });
      equal(suppressed.length, 1);
      equal(suppressed[0]?.heading, "Unreleased");
      equal(suppressed[0]?.since, undefined, "nothing was ever released, so Unreleased is unbounded");
      equal(suppressed[0]?.until, undefined);
      equal(suppressed[0]?.releaseTag, undefined, "no fabricated release tag survives suppression");
    } finally {
      removeGitFixture(dir);
    }
  });

  it("drops a pending window but keeps tagged windows, and is a no-op once the version is tagged", () => {
    const dir = gitRepoAtDate("2026-05-01T12:00:00Z");
    try {
      gitIn(dir, ["tag", "v2026.5.1"]);
      const base = { cwd: dir, pendingVersion: "2026.6.1", pendingTimestamp: "2026-06-01T12:00:00Z" } as const;
      // Without the flag the pending release leads and Unreleased is suppressed
      // (PR #170: the release being cut owns all work after the previous tag).
      const cutting = resolveReleaseTagWindows(base);
      equal(cutting[0]?.heading, "2026.6.1 - 2026-06-01");
      ok(!cutting.some((window) => window.heading === "Unreleased"));
      // With the flag the pending window disappears and the ordinary tagged
      // history returns, Unreleased leading — the pre-pending shape.
      const suppressed = resolveReleaseTagWindows({ ...base, pendingRelease: false });
      equal(suppressed.length, 2);
      equal(suppressed[0]?.heading, "Unreleased");
      equal(suppressed[1]?.heading, "2026.5.1 - 2026-05-01");
      ok(!suppressed.some((window) => window.heading.startsWith("2026.6.1")));

      // Once the version is tagged no pending release exists to suppress, so
      // the flag must be a byte-identical no-op — the healthy-repo guarantee
      // that the 19 released fleet packages see no change from this flag.
      commitDated(dir, "2026-06-01T12:00:00Z");
      gitIn(dir, ["tag", "v2026.6.1"]);
      const released = resolveReleaseTagWindows(base);
      deepEqual(resolveReleaseTagWindows({ ...base, pendingRelease: false }), released);
      equal(released.length, 3);
      equal(released[0]?.heading, "Unreleased");
      equal(released[1]?.heading, "2026.6.1 - 2026-06-01");
      equal(released[2]?.heading, "2026.5.1 - 2026-05-01");
    } finally {
      removeGitFixture(dir);
    }
  });

  it("returns no windows when suppression coincides with includeUnreleased false", () => {
    const dir = gitRepo();
    try {
      // The caller both suppressed the pending release and asked for no
      // Unreleased window: zero tags leave nothing to render, and the empty
      // list is the honest answer rather than a fabricated heading. The
      // resolution still reports WHICH release was suppressed, and the
      // explicitly empty list keeps its meaning through createChangelog (the
      // handover test in test/generator.test.ts) instead of being read as
      // absent history.
      const options = {
        cwd: dir,
        pendingVersion: "2026.7.30",
        pendingTimestamp: "2026-07-30T00:00:00Z",
        pendingRelease: false,
        includeUnreleased: false,
      } as const;
      equal(resolveReleaseTagWindows(options).length, 0);
      const resolution = resolveReleaseTagWindowResolution(options);
      equal(resolution.windows.length, 0);
      equal(resolution.suppressedPendingRelease, "v2026.7.30");
    } finally {
      removeGitFixture(dir);
    }
  });

  it("resolveReleaseTagWindowResolution reports the suppressed pending release tag alongside unchanged windows", () => {
    const dir = gitRepoAtDate("2026-05-01T12:00:00Z");
    try {
      gitIn(dir, ["tag", "v2026.5.1"]);
      commitDated(dir, "2026-06-01T12:00:00Z");
      gitIn(dir, ["tag", "v2026.6.1"]);
      const options = {
        cwd: dir,
        pendingVersion: "2026.7.1",
        pendingTimestamp: "2026-07-01T12:00:00Z",
        pendingRelease: false,
      } as const;
      const resolution = resolveReleaseTagWindowResolution(options);
      // The windows are exactly what the plain resolver returns for the same
      // options — the detailed form adds information, it changes nothing.
      deepEqual(resolution.windows, resolveReleaseTagWindows(options));
      equal(resolution.windows[0]?.heading, "Unreleased");
      // Plus the identity of the suppressed pending release, so callers can
      // forward it and keep declaration routing honest end to end.
      equal(resolution.suppressedPendingRelease, "v2026.7.1");
    } finally {
      removeGitFixture(dir);
    }
  });

  it("resolveReleaseTagWindowResolution reports no suppression when nothing was suppressed", () => {
    const dir = gitRepoAtDate("2026-06-01T12:00:00Z");
    try {
      gitIn(dir, ["tag", "v2026.6.1"]);
      // No flag: the pending release leads, nothing was suppressed.
      const cutting = resolveReleaseTagWindowResolution({
        cwd: dir,
        pendingVersion: "2026.7.1",
        pendingTimestamp: "2026-07-01T12:00:00Z",
      });
      equal(cutting.windows[0]?.heading, "2026.7.1 - 2026-07-01");
      equal(cutting.suppressedPendingRelease, undefined);
      // Flag set, but the version is already tagged: suppression is a no-op,
      // so there is still nothing to report.
      const noop = resolveReleaseTagWindowResolution({
        cwd: dir,
        pendingVersion: "2026.6.1",
        pendingTimestamp: "2026-06-01T12:00:00Z",
        pendingRelease: false,
      });
      equal(noop.suppressedPendingRelease, undefined);
      deepEqual(noop.windows, resolveReleaseTagWindows({ cwd: dir }));
    } finally {
      removeGitFixture(dir);
    }
  });

  it("resolveGenerationReleaseWindows forwards non-empty windows and spells empty ones as absent history", () => {
    // The CLI/extension policy: a repository with no tag history at all keeps
    // the generator's single-version fallback (## Unreleased), while any real
    // window list is forwarded verbatim together with the suppressed pending
    // release.
    deepEqual(resolveGenerationReleaseWindows({ windows: [] }), {});
    // An empty list is the absent-history fallback only when nothing was
    // suppressed. An empty list that exists BECAUSE a pending release was
    // suppressed must carry that identity through, or the generator reads
    // deliberate suppression as absent history and restores the placeholder
    // heading and the items the caller suppressed.
    deepEqual(
      resolveGenerationReleaseWindows({ windows: [], suppressedPendingRelease: "2026.7.30" }),
      { releaseWindows: [], suppressedPendingRelease: "2026.7.30" }
    );
    deepEqual(
      resolveGenerationReleaseWindows({
        windows: [{ heading: "Unreleased" }],
        suppressedPendingRelease: "v2026.7.1",
      }),
      {
        releaseWindows: [{ heading: "Unreleased" }],
        suppressedPendingRelease: "v2026.7.1",
      },
    );
  });
});

describe("release-context: compareReleaseTags", () => {
  it("orders valid timestamps newest first and tie-breaks by name", () => {
    const a = TAG("alpha", "2026-01-01T00:00:00Z");
    const b = TAG("beta", "2026-02-01T00:00:00Z");
    ok(compareReleaseTags(a, b) > 0, "newer (b) sorts before older (a)");
    ok(compareReleaseTags(b, a) < 0, "older sorts after newer");
    const same = TAG("alpha", "2026-01-01T00:00:00Z");
    ok(compareReleaseTags(a, same) === 0, "equal instant and name tie-breaks to 0");
    // Same instant, different names: ascending name tie-break.
    const first = TAG("aaa", "2026-01-01T00:00:00Z");
    const second = TAG("zzz", "2026-01-01T00:00:00Z");
    ok(compareReleaseTags(second, first) > 0, "ascending name tie-break");
    ok(compareReleaseTags(first, second) < 0, "ascending name tie-break both directions");
  });

  it("places a tag with a valid timestamp before one with an unparseable timestamp", () => {
    const valid = TAG("good", "2026-01-01T00:00:00Z");
    const invalid = TAG("bad", "not-a-timestamp");
    ok(compareReleaseTags(valid, invalid) < 0, "valid sorts before invalid");
    ok(compareReleaseTags(invalid, valid) > 0, "invalid sorts after valid");
  });

  it("tie-breaks two unparseable timestamps by name ascending", () => {
    const low = TAG("aaa", "not-a-timestamp");
    const high = TAG("zzz", "garbage");
    ok(compareReleaseTags(high, low) > 0, "both invalid → name ascending");
    ok(compareReleaseTags(low, low) === 0, "same invalid name → 0");
  });
});

describe("release-context: parseTagLine", () => {
  it("parses a tab-delimited annotated tag row", () => {
    const tag = parseTagLine("v1.0.0\t2026-01-01T00:00:00Z\t2026-01-01T00:00:00Z");
    ok(tag !== undefined);
    equal(tag?.name, "v1.0.0");
  });

  it("falls back to the direct committer date for a lightweight tag", () => {
    const tag = parseTagLine("v1.0.0\t\t2026-01-01T00:00:00Z");
    ok(tag !== undefined);
    equal(tag?.timestamp, "2026-01-01T00:00:00.000Z");
  });

  it("drops a row missing a name or any timestamp", () => {
    equal(parseTagLine("\t\t"), undefined);
    equal(parseTagLine("name\t\t"), undefined);
    equal(parseTagLine(""), undefined);
  });
});

describe("release-context: timestamp formatting", () => {
  it("formatDate returns a UTC date and falls back to the prefix for unparseable input", () => {
    equal(formatDate("2026-05-27T12:00:00Z"), "2026-05-27");
    equal(formatDate("not-a-date-but-prefix"), "not-a-date");
  });

  it("formatLocalTimestampDate prefers the leading date and falls back to formatDate", () => {
    equal(formatLocalTimestampDate("2026-05-27T12:00:00+02:00"), "2026-05-27");
    // No leading date prefix → formatDate → NaN → first ten chars.
    equal(formatLocalTimestampDate("garbage-value"), "garbage-va");
  });
});

describe("release-context: canonicalizeUtcOffset and extractOffset", () => {
  it("extractOffset recognises Z and ±HH:MM / ±HHMM offsets", () => {
    equal(extractOffset("2026-01-01T00:00:00Z"), "Z");
    equal(extractOffset("2026-01-01T00:00:00+05:30"), "+05:30");
    equal(extractOffset("2026-01-01T00:00:00+0530"), "+0530");
    equal(extractOffset("2026-01-01"), null);
    equal(extractOffset("2026-01-01T00:00:00"), null);
  });

  it("canonicalizeUtcOffset rewrites UTC-equivalent offsets to Z form", () => {
    equal(canonicalizeUtcOffset("2026-01-01T00:00:00+00:00"), "2026-01-01T00:00:00.000Z");
    equal(canonicalizeUtcOffset("2026-01-01T00:00:00-00:00"), "2026-01-01T00:00:00.000Z");
    equal(canonicalizeUtcOffset("2026-01-01T00:00:00Z"), "2026-01-01T00:00:00.000Z");
  });

  it("canonicalizeUtcOffset preserves a non-UTC offset verbatim", () => {
    // A +05:00 offset denotes a different local date; rewriting it would shift
    // the heading, so it is returned unchanged.
    equal(canonicalizeUtcOffset("2026-01-01T00:00:00+05:00"), "2026-01-01T00:00:00+05:00");
  });

  it("canonicalizeUtcOffset leaves a timestamp without an offset unchanged", () => {
    equal(canonicalizeUtcOffset("2026-01-01"), "2026-01-01");
  });

  it("canonicalizeUtcOffset returns the value verbatim when the offset body is unparseable", () => {
    // An offset is present syntactically but the resulting instant is NaN, so
    // the value is preserved rather than rewritten to an invalid ISO string.
    equal(canonicalizeUtcOffset("garbage+00:00"), "garbage+00:00");
  });
});

describe("release-context: same-instant release counters", () => {
  it("orders same-day counters newest first before falling back to tag spelling", () => {
    const timestamp = "2026-11-07T10:00:00Z";
    ok(compareReleaseTags(TAG("v2026.11.07-2", timestamp), TAG("v2026.11.7", timestamp)) < 0);
    ok(compareReleaseTags(TAG("2026.11.7", timestamp), TAG("v2026.11.07-2", timestamp)) > 0);
    ok(compareReleaseTags(TAG("v2026.11.7-10", timestamp), TAG("2026.11.07-2", timestamp)) < 0);
    equal(compareReleaseTags(TAG("v2026.11.7-2", timestamp), TAG("v2026.11.7-2", timestamp)), 0);
    ok(compareReleaseTags(TAG("v2026.11.7", timestamp), TAG("zebra", timestamp)) < 0);
    ok(compareReleaseTags(TAG("alpha", timestamp), TAG("v2026.11.7", timestamp)) < 0);
    ok(compareReleaseTags(TAG("v2026.11.7", timestamp), TAG("v2026.11.8", timestamp)) < 0);
  });

  it("uses a total alias-invariant order for arbitrary equal-time tag sets", () => {
    let seed = 0x3332026;
    const next = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed; };
    const names = ["alpha", "zebra", "1.2.3", "v1.2.3", "V1.2.3", "vfoo", "foo", "vv2026.11.7"];
    for (const day of [7, 8, 19]) {
      for (const suffix of ["", "-0", "-00", "-2", "-10", "-99999999999999999999999", "-rc.1", "-RC.1"]) {
        names.push(`v2026.11.${day}${suffix}`, `2026.11.${String(day).padStart(2, "0")}${suffix}`);
      }
    }
    for (const timestamp of ["2026-11-07T10:00:00Z", "invalid"]) {
      const compare = (a: string, b: string) => compareReleaseTags(TAG(a, timestamp), TAG(b, timestamp));
      for (const a of names) {
        equal(compare(a, a), 0);
        for (const b of names) equal(Math.sign(compare(a, b)) + Math.sign(compare(b, a)), 0, `${a}, ${b}`);
      }
      // Every triple in the adversarial domain, rather than a few sorted examples.
      for (const a of names) for (const b of names) for (const c of names) {
        if (compare(a, b) <= 0 && compare(b, c) <= 0) ok(compare(a, c) <= 0, `${a} <= ${b} <= ${c}`);
      }
      const canonical = (name: string) => name.replace(/^v/i, "").replace(/^(\d{4})\.(\d+)\.(\d+)/, (_, y: string, m: string, d: string) => `${y}.${Number(m)}.${Number(d)}`).toLowerCase();
      const order = (input: string[]) => [...new Set(input.slice().sort(compare).map(canonical))];
      const expected = order(names);
      for (let trial = 0; trial < testDepth(128); trial++) {
        const shuffled = names.slice();
        for (let index = shuffled.length - 1; index > 0; index--) {
          const other = next() % (index + 1);
          [shuffled[index], shuffled[other]] = [shuffled[other], shuffled[index]];
        }
        deepEqual(order(shuffled), expected, `permutation ${trial}`);
        const withoutAlias = shuffled.filter((name) => !/^V/.test(name) && !/\.07/.test(name));
        deepEqual(order(withoutAlias), expected, `alias publication ${trial}`);
      }
      deepEqual(["2026.11.7-rc.1", "2026.11.7", "v2026.11.7-2"].sort(compare),
        ["v2026.11.7-2", "2026.11.7", "2026.11.7-rc.1"]);
    }
  });
});
