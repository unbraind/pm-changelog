import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { delimiter, join, resolve } from "node:path";
import { once } from "node:events";
import { pathToFileURL } from "node:url";
import test, { type TestContext } from "node:test";
import { PmCliError, runCreate, runInit } from "@unbrained/pm-cli/sdk";
import { runRegisteredCommandForTest } from "@unbrained/pm-cli/sdk/testing";
import { decode } from "@toon-format/toon";
import { cliTestSurface, runCliEntry } from "../src/cli.ts";
import { createChangelog, StaleReleaseTagsError } from "../src/index.ts";
import { remoteTagProbeDiagnostic } from "../src/remote-tag-probe.ts";
import extension from "../src/extension.ts";
import { childEnvironment } from "./support/child-environment.ts";
import { activateChangelogFixture, captureConsoleErrors } from "./support/cli-fixture.ts";
import { cloneGitFixture, commitDatedFixture, fixtureEnvironment, fixtureGitIdentity, gitFixtureDirectory, initGitFixture, textGitFixture } from "./git-fixture.ts";

/** Publish two releases, then give the consumer full history and the current package version. */
function releaseFixture(t: TestContext) {
  const root = gitFixtureDirectory(t, "pm-remote-tags-");
  const upstream = join(root, "upstream.git");
  mkdirSync(upstream);
  initGitFixture(upstream, ["--bare", "-b", "main"]);
  const cwd = join(root, "consumer");
  cloneGitFixture(cwd, ["--quiet", upstream]);
  const env = fixtureEnvironment();
  const git = textGitFixture(cwd, { ...env, ...fixtureGitIdentity });
  const tag = "v2026.12.10";
  commitDatedFixture(cwd, { ...env, ...fixtureGitIdentity }, "2026-12-09T12:00:00Z", "Previous release", ["-c", "commit.gpgsign=false"]);
  git("tag", "--no-sign", "v2026.12.9");
  commitDatedFixture(cwd, { ...env, ...fixtureGitIdentity }, "2026-12-10T12:00:00Z", "Newest release", ["-c", "commit.gpgsign=false"]);
  git("tag", "--no-sign", "-a", tag, "-m", "Release");
  git("push", "--tags", "origin", "main");
  // Re-annotating the same commit locally must not count as a moved tag.
  git("tag", "--no-sign", "-f", "-a", tag, "-m", "Different annotation");
  const items = [9, 10].flatMap((day) => [1, 2, 3].map((number) => ({
    id: `release-${day}-${number}`, title: `Deliver item ${day}-${number}`, status: "closed", type: "Task",
    completed_at: `2026-12-${String(day).padStart(2, "0")}T10:00:00Z`, release: `2026.12.${day}`,
  })));
  const input = join(cwd, "items.json");
  const output = join(cwd, "CHANGELOG.md");
  writeFileSync(input, JSON.stringify(items));
  const args = ["--all-release-tags", "--include-empty", "--no-dependency-updates", `--pm-cwd=${cwd}`, `--input=${input}`, `--output=${output}`];
  /** Invoke the standalone generator in-process for coverage and typed errors. */
  const generate = (...extra: string[]) => cliTestSurface.main([...args, ...extra]);
  return { args, generate, git, tag, output, cwd, upstream, env };
}

/** Assert the refusal type, stable code, mismatch name, and recovery command. */
function isStale(tag: string, remote = "origin") {
  return (error: unknown) => {
    assert.ok(error instanceof StaleReleaseTagsError);
    assert.equal(error.code, "release_tags_stale");
    assert.ok(error.message.includes(tag));
    assert.equal(error.remedy, `git fetch --tags --force ${remote}`);
    return true;
  };
}

test("refuses generation and checks with a missing newest release tag", async (t) => {
  const { args, generate, git, tag, output } = releaseFixture(t);
  git("tag", "-d", tag);
  await generate("--no-verify-remote-release-tags");
  await generate("--check", "--no-verify-remote-release-tags");
  const stale = readFileSync(output, "utf8");
  assert.match(stale, /^## Unreleased$/mu);
  assert.doesNotMatch(stale, /^## 2026\.12\.10/mu);
  await assert.rejects(() => generate(), isStale(tag));
  await assert.rejects(() => generate("--check"), isStale(tag));
  assert.equal(readFileSync(output, "utf8"), stale, "refusal must not write");
  assert.equal(git("tag", "--list", tag), "", "verification must not fetch tags");

  const errors: string[] = [];
  captureConsoleErrors(t, errors);
  const exitCode = process.exitCode;
  try {
    await runCliEntry([process.execPath, resolve("src/cli.ts"), ...args]);
    assert.equal(process.exitCode, 1);
    assert.deepEqual(JSON.parse(errors[0]).error, {
      code: "release_tags_stale",
      message: `Local release tags are stale against the configured remote: ${tag} (missing).`,
      remedy: "git fetch --tags --force origin",
    });
  } finally {
    process.exitCode = exitCode;
  }
  git("fetch", "--tags", "--force", "origin");
  await generate();
  await generate("--check");
  assert.match(readFileSync(output, "utf8"), /^## 2026\.12\.10 - 2026-12-10$/mu);
});

const packageHeadFlags = ["--release-version-from-package", "--date-from-version"];

/** Advertise the current checkout's release from a real remote. */
function packageHeadFixture(t: TestContext, version = "2026.12.10", tag = "v2026.12.10") {
  const fixture = releaseFixture(t);
  const { cwd, env, git } = fixture;
  writeFileSync(join(cwd, "package.json"), JSON.stringify({ version }));
  git("add", "package.json");
  commitDatedFixture(cwd, { ...env, ...fixtureGitIdentity }, "2026-12-10T12:30:00Z", "Package release", ["-c", "commit.gpgsign=false"]);
  git("tag", "-d", fixture.tag);
  git("push", "--quiet", "origin", `:refs/tags/${fixture.tag}`);
  git("tag", "--no-sign", "-a", tag, "-m", "Release");
  git("push", "--quiet", "--tags", "origin", "main");
  return { ...fixture, tag };
}

test("#626 a missing HEAD tag still bounds the release at HEAD", async t => {
  const { generate, git, tag, output, cwd } = packageHeadFixture(t);
  const input = join(cwd, "items.json");
  const later = { id: "later-work", title: "Finish later work", status: "closed", type: "Task", completed_at: "2026-12-11T10:00:00Z" };
  writeFileSync(input, JSON.stringify([...JSON.parse(readFileSync(input, "utf8")), later]));
  await generate(...packageHeadFlags);
  const tagged = readFileSync(output, "utf8");
  assert.match(tagged, /## Unreleased\n[\s\S]*Finish later work[\s\S]*## 2026\.12\.10 - 2026-12-10/u);
  git("tag", "-d", tag);
  await generate(...packageHeadFlags);
  assert.equal(readFileSync(output, "utf8"), tagged);
});

test("#626 an uncommitted package version cannot vouch for a tag at HEAD", async t => {
  const { generate, git, tag, cwd } = packageHeadFixture(t, "2026.12.9");
  git("tag", "-d", tag);
  writeFileSync(join(cwd, "package.json"), JSON.stringify({ version: "2026.12.10" }));
  await assert.rejects(() => generate(...packageHeadFlags), isStale(tag));
  git("rm", "--quiet", "--cached", "package.json");
  git("-c", "commit.gpgsign=false", "commit", "--quiet", "--amend", "--no-edit", "--allow-empty");
  git("tag", "--no-sign", tag);
  git("push", "--quiet", "--force", "origin", `refs/tags/${tag}`);
  git("tag", "-d", tag);
  await assert.rejects(() => generate(...packageHeadFlags), isStale(tag));
});

test("#626 a HEAD tag that differs only in case is the package release", async t => {
  const { generate, git, tag, output } = packageHeadFixture(t, "2026.12.10-rc.1", "v2026.12.10-RC.1");
  await generate("--release-version-from-package");
  const tagged = readFileSync(output, "utf8");
  assert.match(tagged, /## 2026\.12\.10-RC\.1 - /u);
  git("tag", "-d", tag);
  await generate("--release-version-from-package");
  assert.equal(readFileSync(output, "utf8"), tagged);
});

test("#626 aliases of the HEAD release yield the heading that local tags yield", async t => {
  const { generate, git, tag, output, upstream } = packageHeadFixture(t, "2026.12.10-rc.1", "v2026.12.10-RC.1");
  // Packed refs let names that differ only in case coexist on every file system.
  const pack = () => { git("pack-refs", "--all"); git("--git-dir", upstream, "pack-refs", "--all"); };
  pack();
  git("tag", "--no-sign", "v2026.12.10-rc.1");
  git("push", "--quiet", "--tags", "origin");
  pack();
  await generate("--release-version-from-package");
  const tagged = readFileSync(output, "utf8");
  // One transaction would lock both names at once, which such a file system refuses.
  for (const name of [tag, "v2026.12.10-rc.1"]) git("tag", "-d", name);
  await generate("--release-version-from-package");
  assert.equal(readFileSync(output, "utf8"), tagged);
});

test("#626 a pending window that names an existing tag reads that tag, not HEAD", t => {
  const { git, tag, cwd, env } = packageHeadFixture(t);
  commitDatedFixture(cwd, { ...env, ...fixtureGitIdentity }, "2026-12-10T13:00:00Z", "chore(deps): bump example from 1.0.0 to 1.0.1 (#7)",
    ["-c", "commit.gpgsign=false"]);
  assert.notEqual(git("rev-parse", "HEAD"), git("rev-parse", `${tag}^{commit}`));
  const { markdown } = createChangelog({ items: [], includeEmpty: true, dependencyUpdates: true, gitCwd: cwd, releaseWindows: [
    { heading: "2026.12.10", releaseTag: tag, pending: true, since: "2026-12-09T12:00:00Z", sinceExclusive: true, until: "2026-12-10T12:30:00Z" },
    { heading: "2026.12.9", releaseTag: "v2026.12.9", until: "2026-12-09T12:00:00Z" },
  ] });
  assert.doesNotMatch(markdown, /example/u);
});

test("#626 a HEAD release older than another tag keeps its place", async t => {
  const { generate, git, tag, output, cwd, env } = packageHeadFixture(t);
  git("checkout", "--quiet", "--detach", "HEAD^");
  commitDatedFixture(cwd, { ...env, ...fixtureGitIdentity }, "2026-12-11T12:00:00Z", "Side release", ["-c", "commit.gpgsign=false"]);
  git("tag", "--no-sign", "v2026.12.11");
  git("push", "--quiet", "--tags", "origin");
  git("checkout", "--quiet", "main");
  await generate(...packageHeadFlags);
  const tagged = readFileSync(output, "utf8");
  git("tag", "-d", tag);
  await generate(...packageHeadFlags);
  assert.equal(readFileSync(output, "utf8"), tagged);
});

test("#626 a remote tag on HEAD leaves the package release byte-identical", async t => {
  const { generate, git, tag, output } = packageHeadFixture(t);
  await generate(...packageHeadFlags);
  const tagged = readFileSync(output);
  git("tag", "-d", tag);
  await generate(...packageHeadFlags);
  await generate(...packageHeadFlags, "--check-pending");
  assert.deepEqual(readFileSync(output), tagged);
  assert.equal(git("tag", "--list", tag), "");
});

for (const aliasAtHead of [true, false]) {
  test(`#626 ${aliasAtHead ? "accepts" : "refuses"} a release alias on ${aliasAtHead ? "HEAD" : "an older commit"}`, async t => {
    const { generate, git, tag, output } = packageHeadFixture(t);
    await generate(...packageHeadFlags);
    const tagged = readFileSync(output);
    git("tag", "--no-sign", "2026.12.10", aliasAtHead ? "HEAD" : "HEAD^");
    git("tag", "-d", tag);
    if (!aliasAtHead) await assert.rejects(() => generate(...packageHeadFlags), isStale(tag));
    else {
      await generate(...packageHeadFlags);
      assert.deepEqual(readFileSync(output), tagged);
    }
  });
}

test("#626 refuses a missing HEAD tag for a different version", async t => {
  const { generate, git, tag } = packageHeadFixture(t, "2026.12.11");
  git("tag", "-d", tag);
  await assert.rejects(() => generate(...packageHeadFlags), isStale(tag));
});

test("#626 refuses a missing HEAD tag when the version is supplied explicitly", async t => {
  const { generate, git, tag } = packageHeadFixture(t);
  git("tag", "-d", tag);
  await assert.rejects(() => generate("--release-version=2026.12.10", ...packageHeadFlags), isStale(tag));
});

test("#626 refuses a missing HEAD tag when the pending package release is suppressed", async t => {
  const { generate, git, tag } = packageHeadFixture(t);
  git("tag", "-d", tag);
  await assert.rejects(() => generate(...packageHeadFlags, "--no-pending-release"), isStale(tag));
});

test("#626 still refuses other missing tags alongside the package release", async t => {
  const { generate, git, tag } = packageHeadFixture(t);
  git("tag", "-d", tag, "v2026.12.9");
  await assert.rejects(() => generate(...packageHeadFlags), (error: unknown) => {
    assert.ok(error instanceof StaleReleaseTagsError);
    assert.match(error.message, /v2026\.12\.9 \(missing\)/u);
    assert.doesNotMatch(error.message, /v2026\.12\.10/u);
    return true;
  });
});

test("#626 still refuses a moved tag even when the remote target is the package release at HEAD", async t => {
  const { generate, git, tag } = packageHeadFixture(t);
  git("tag", "--no-sign", "-f", tag, "HEAD^");
  await assert.rejects(() => generate(...packageHeadFlags), isStale(`${tag} (different target)`));
});

test("refuses generation and checks with a moved release tag", async (t) => {
  const { generate, git, tag } = releaseFixture(t);
  git("tag", "--no-sign", "-f", tag, "HEAD^");
  await assert.rejects(() => generate(), isStale(tag));
  await assert.rejects(() => generate("--check"), isStale(tag));
});

/** Golden bytes captured with the pre-verification generator on a complete checkout. */
const BASELINE = `# Changelog

## 2026.12.10 - 2026-12-10

### Other

- Deliver item 10-1 (release-10-1)
- Deliver item 10-2 (release-10-2)
- Deliver item 10-3 (release-10-3)

## 2026.12.9 - 2026-12-09

### Other

- Deliver item 9-1 (release-9-1)
- Deliver item 9-2 (release-9-2)
- Deliver item 9-3 (release-9-3)
`;

/** The preflight emits one stderr warning per invocation, even with multiple shutdown failures. */
function probeWarning(stderr: string): string {
  const warnings = stderr.split("\n").filter(line => line.startsWith("Warning:"));
  assert.equal(warnings.length, 1, stderr);
  return warnings[0];
}

/** Publish a new commit from a second checkout so the consumer can lack its object. */
function publishLaterTag(cwd: string, upstream: string, tag: string, parent = "HEAD"): string {
  const publisher = join(cwd, "..", `publisher-${tag}`);
  cloneGitFixture(publisher, ["--quiet", upstream]);
  const env = { ...fixtureEnvironment(), ...fixtureGitIdentity };
  const git = textGitFixture(publisher, env);
  git("checkout", "--detach", parent);
  commitDatedFixture(publisher, env, "2026-12-11T12:00:00Z", "Newly published release", ["-c", "commit.gpgsign=false"]);
  commitDatedFixture(publisher, env, "2026-12-11T13:00:00Z", "Tag publication", ["-c", "commit.gpgsign=false"]);
  git("tag", "--no-sign", "-a", tag, "-m", "New release");
  git("push", "origin", tag);
  return git("rev-parse", "HEAD");
}

for (const present of [false, true]) {
  test(`a missing descendant tag is advisory with its target ${present ? "present" : "absent"} locally`, async (t) => {
    const { generate, git, cwd, upstream, output } = releaseFixture(t);
    const later = "v2026.12.11";
    await generate();
    const target = publishLaterTag(cwd, upstream, later);
    if (present) git("fetch", "--no-tags", "origin", target);
    else assert.throws(() => git("cat-file", "-t", target));
    git("config", "--add", "remote.origin.fetch", "+refs/tags/*:refs/tags/*");
    git("config", "fetch.prune", "true");
    git("config", "fetch.pruneTags", "true");
    git("tag", "--no-sign", "local-marker");
    const refs = git("show-ref");
    const fetchHead = join(cwd, ".git", "FETCH_HEAD");
    writeFileSync(fetchHead, "keep the preflight from replacing FETCH_HEAD\n");
    const errors: string[] = [];
    captureConsoleErrors(t, errors);
    await generate("--check");
    await generate();
    assert.deepEqual(errors.filter((line) => line.startsWith("Warning:")),
      Array(2).fill(`Warning: Ignored remote release tags published after this checkout: ${later}.`));
    assert.equal(readFileSync(output, "utf8"), BASELINE);
    assert.equal(git("cat-file", "-t", target), "commit");
    assert.equal(git("show-ref"), refs);
    assert.equal(readFileSync(fetchHead, "utf8"), "keep the preflight from replacing FETCH_HEAD\n");
  });
}

/** Run the standalone JSON command and require the stale-tag refusal exit status. */
function runTagRefusal(args: string[], cwd: string, env: NodeJS.ProcessEnv) {
  const result = spawnSync(process.execPath, [resolve("src/cli.ts"), ...args, "--json"], {
    cwd, env: childEnvironment(env), encoding: "utf8", timeout: 15_000,
  });
  assert.equal(result.status, 1, result.stderr);
  return result;
}

test("a missing orphan tag keeps its refusal and descendant advisory in one JSON error", (t) => {
  const { args, env, git, cwd, upstream, output } = releaseFixture(t);
  const orphan = "v2026.12.11";
  const target = publishLaterTag(cwd, upstream, orphan, "HEAD^");
  const descendant = "v2026.12.12";
  publishLaterTag(cwd, upstream, descendant);
  assert.throws(() => git("cat-file", "-t", target));
  const refs = git("show-ref");
  const result = runTagRefusal(args, cwd, env);
  const { error } = JSON.parse(result.stderr);
  assert.equal(error.code, "release_tags_stale");
  assert.equal(error.remedy, "git fetch --tags --force origin");
  assert.equal(error.message, `Local release tags are stale against the configured remote: ${orphan} (missing). ` +
    `Ignored remote release tags published after this checkout: ${descendant}.`);
  assert.equal(git("cat-file", "-t", target), "commit");
  assert.equal(git("show-ref"), refs);
  assert.throws(() => git("merge-base", "--is-ancestor", "HEAD", target));
  assert.throws(() => git("merge-base", "--is-ancestor", target, "HEAD"));
  assert.equal(existsSync(output), false);
});

test("a tag moved on the remote to a descendant still refuses when its local target affects HEAD", async (t) => {
  const { generate, git, cwd, upstream, output } = releaseFixture(t);
  const later = "v2026.12.11";
  const target = publishLaterTag(cwd, upstream, later);
  git("fetch", "--no-tags", "origin", target);
  git("tag", "--no-sign", later, "HEAD");
  await assert.rejects(() => generate("--check"), isStale(later));
  assert.equal(existsSync(output), false);
});

test("a shallow checkout refuses with full-history recovery for the publication race", async (t) => {
  const { args, cwd, upstream } = releaseFixture(t);
  const shallow = join(cwd, "..", "shallow");
  cloneGitFixture(shallow, ["--quiet", "--depth=1", pathToFileURL(upstream).href]);
  const later = "v2026.12.11";
  const target = publishLaterTag(cwd, upstream, later);
  const git = textGitFixture(shallow, fixtureEnvironment());
  assert.equal(git("rev-parse", "--is-shallow-repository"), "true");
  const output = join(shallow, "CHANGELOG.md");
  await assert.rejects(() => cliTestSurface.main([...args, `--pm-cwd=${shallow}`, `--output=${output}`]),
    /shallow clone.*published after this checkout.*git fetch --tags --unshallow/u);
  assert.throws(() => git("cat-file", "-t", target));
  assert.equal(existsSync(output), false);
});

test("a refused target-object fetch names the publication race and hides transport stderr", (t) => {
  const { args, cwd, env, git, upstream, output } = releaseFixture(t);
  const later = "v2026.12.11";
  const target = publishLaterTag(cwd, upstream, later);
  const marker = join(cwd, "upload-pack-called");
  writeFileSync(join(cwd, "upload-pack.sh"), [
    'if test -f upload-pack-called; then',
    '  echo private.remote.invalid synthetic-secret >&2',
    '  exit 1',
    'fi',
    'touch upload-pack-called',
    'exec git upload-pack "$@"',
  ].join("\n"));
  git("config", "remote.origin.uploadpack", "sh ./upload-pack.sh");
  const result = runTagRefusal(args, cwd, env);
  assert.ok(existsSync(marker), "the remote must advertise the tag before refusing the fetch");
  assert.doesNotMatch(result.stdout + result.stderr, /private\.remote\.invalid|synthetic-secret/u);
  const { error } = JSON.parse(result.stderr);
  assert.equal(error.code, "release_tags_stale");
  assert.match(error.message, /v2026\.12\.11 \(missing; target ancestry could not be verified\)/u);
  assert.equal(error.remedy, "git fetch --tags --force origin");
  assert.match(error.message, /release was published after checkout.*full checkout/u);
  assert.throws(() => git("cat-file", "-t", target));
  assert.equal(existsSync(output), false);
});

test("an available non-commit release target cannot prove descent", async (t) => {
  const { generate, git, upstream } = releaseFixture(t);
  const tag = "v2026.12.11";
  const remoteGit = textGitFixture(upstream, fixtureEnvironment());
  remoteGit("tag", "--no-sign", tag, git("rev-parse", "HEAD^{tree}"));
  await assert.rejects(() => generate(), /v2026\.12\.11 \(missing; target ancestry could not be verified\)/u);
});

test("a repository without HEAD cannot classify an advertised release target", async (t) => {
  const { args, cwd, upstream } = releaseFixture(t);
  const empty = join(cwd, "..", "unborn");
  mkdirSync(empty);
  initGitFixture(empty);
  const git = textGitFixture(empty, fixtureEnvironment());
  git("remote", "add", "origin", upstream);
  const output = join(empty, "CHANGELOG.md");
  await assert.rejects(() => cliTestSurface.main([...args, `--pm-cwd=${empty}`, `--output=${output}`]),
    /missing; target ancestry could not be verified/u);
  assert.equal(existsSync(output), false);
});

test("descendant warnings stay on stderr for JSON checks and TOON audits", (t) => {
  const { args, cwd, env, upstream } = releaseFixture(t);
  const later = "v2026.12.11";
  /** Run an installed CLI command without capturing tracker activity. */
  const run = (...extra: string[]) => spawnSync(process.execPath, [resolve("dist/cli.js"), ...extra], {
    cwd, env: childEnvironment(env), encoding: "utf8", timeout: 15_000,
  });
  assert.equal(run(...args).status, 0);
  const commands = [[...args, "--check", "--json"], ["audit", ...args]];
  const baseline = commands.map(command => run(...command));
  publishLaterTag(cwd, upstream, later);
  for (const [index, command] of commands.entries()) {
    const result = run(...command);
    assert.equal(baseline[index].status, 0, baseline[index].stderr);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, baseline[index].stdout);
    assert.match(probeWarning(result.stderr), /Ignored remote release tags.*v2026\.12\.11/u);
  }
});

test("complete release refs preserve the rendered bytes despite annotation differences and unrelated tags", async (t) => {
  const { generate, git, output } = releaseFixture(t);
  git("tag", "--no-sign", "internal-marker");
  git("push", "origin", "internal-marker");
  git("tag", "-d", "internal-marker");
  const errors: string[] = [];
  captureConsoleErrors(t, errors);
  await generate();
  await generate("--check");
  assert.equal(readFileSync(output, "utf8"), BASELINE);
  assert.ok(errors.every(line => !line.startsWith("Warning:")));
});

test("no configured remote gives one warning and keeps generation and checking usable", async (t) => {
  const { generate, git, output } = releaseFixture(t);
  git("remote", "remove", "origin");
  const errors: string[] = [];
  captureConsoleErrors(t, errors);
  await generate();
  await generate("--check");
  assert.deepEqual(errors.filter((message) => message.startsWith("Warning:")), Array(2).fill("Warning: Release tag set was not verified because the selected remote is not configured."));
  assert.equal(readFileSync(output, "utf8"), BASELINE);
});

test("unreachable and stalled Git remotes warn once and proceed, and opt-out does not read them", async (t) => {
  const { args, generate, git, output, env } = releaseFixture(t);
  const errors: string[] = [];
  captureConsoleErrors(t, errors);
  git("remote", "set-url", "origin", "file://" + join(output, "..", "nonexistent.git"));
  await generate();
  const warning = "Warning: Release tag set was not verified because Git could not read tags from the selected remote.";
  assert.deepEqual(errors.filter((message) => message.startsWith("Warning:")), [warning]);
  assert.equal(readFileSync(output, "utf8"), BASELINE);

  let connections = 0;
  const server = createServer((socket) => { connections++; t.after(() => socket.destroy()); });
  t.after(() => { server.close(); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  git("remote", "set-url", "origin", `git://127.0.0.1:${address.port}/upstream`);
  const trace = join(output, "..", "verify.trace");
  const started = Date.now();
  const result = spawnSync(process.execPath, [resolve("src/cli.ts"), ...args, "--check"], {
    env: childEnvironment({ ...env, GIT_TRACE: trace }), encoding: "utf8", timeout: 12_000,
  });
  assert.equal(result.status, 0, result.stderr);
  const diagnostic = probeWarning(result.stderr);
  assert.ok(diagnostic.startsWith(warning));
  assert.match(diagnostic, /Git timed out after \d+ ms \(budget 5000 ms\)\.$/u);
  assert.ok(Date.now() - started < 12_000, "the stalled Git subprocess must finish within its time budget");
  assert.match(readFileSync(trace, "utf8"), /ls-remote --tags -- origin/);
  const optedOut = spawnSync(process.execPath, [resolve("src/cli.ts"), ...args, "--no-verify-remote-release-tags"], {
    env: childEnvironment({ ...env, GIT_TRACE: trace }), encoding: "utf8", timeout: 8000,
  });
  assert.equal(optedOut.status, 0, optedOut.stderr);
  assert.doesNotMatch(optedOut.stderr, /not verified/);
  assert.equal(readFileSync(trace, "utf8").match(/ls-remote --tags -- origin/g)?.length, 1);
  // The TCP handshake proves Git reached the server and then received no reply.
  await once(server, "connection", { signal: AbortSignal.timeout(2000) });
  assert.equal(connections, 1);
});

test("SSH verification preserves configured SSH arguments and appends BatchMode", async (t) => {
  const { cwd, generate, git } = releaseFixture(t);
  const saved = process.env.GIT_SSH_COMMAND;
  t.after(() => {
    if (saved === undefined) delete process.env.GIT_SSH_COMMAND;
    else process.env.GIT_SSH_COMMAND = saved;
  });
  delete process.env.GIT_SSH_COMMAND;
  writeFileSync(join(cwd, "record-ssh.sh"), 'printf "%s\\n" "$@" > ssh-args\nexit 1\n');
  git("config", "ssh.variant", "ssh");
  git("config", "core.sshCommand", 'sh ./record-ssh.sh -o "User=configured user"');
  git("remote", "set-url", "origin", "ssh://git@fixture.invalid/upstream.git");
  const errors: string[] = [];
  captureConsoleErrors(t, errors);

  await generate();
  const trace = join(cwd, "ssh-args");
  assert.deepEqual(readFileSync(trace, "utf8").split(/\r?\n/).slice(0, 4), ["-o", "User=configured user", "-o", "BatchMode=yes"]);
  assert.equal(process.env.GIT_SSH_COMMAND, undefined);

  const override = 'sh ./record-ssh.sh -o "User=environment user"';
  process.env.GIT_SSH_COMMAND = override;
  await generate("--check");
  assert.deepEqual(readFileSync(trace, "utf8").split(/\r?\n/).slice(0, 4), ["-o", "User=environment user", "-o", "BatchMode=yes"]);
  assert.equal(process.env.GIT_SSH_COMMAND, override);
  assert.equal(errors.filter((message) => message.includes("was not verified")).length, 2);
});

test("SSH verification invokes the selected GIT_SSH wrapper", async (t) => {
  const { cwd, generate, git, tag } = releaseFixture(t);
  const wrapper = join(cwd, "record ssh.sh");
  writeFileSync(wrapper, '#!/bin/sh\nprintf "%s\\n" "${GIT_TERMINAL_PROMPT-}" "$@" > wrapper-args\nexec git upload-pack ../upstream.git\n', { mode: 0o755 });
  // Keep the revert's plain SSH call off the network as well.
  writeFileSync(join(cwd, "ssh"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const globalConfig = join(cwd, "empty-gitconfig");
  writeFileSync(globalConfig, "");
  const overrides = {
    GIT_SSH: wrapper, GIT_SSH_COMMAND: undefined, GIT_SSH_VARIANT: "simple",
    GIT_CONFIG_GLOBAL: globalConfig, GIT_CONFIG_NOSYSTEM: "1",
    PATH: [cwd, process.env.PATH].join(delimiter),
  };
  for (const [key, value] of Object.entries(overrides)) {
    const saved = process.env[key];
    t.after(() => {
      if (saved === undefined) delete process.env[key];
      else process.env[key] = saved;
    });
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  git("remote", "set-url", "origin", "ssh://git@fixture.invalid/upstream.git");
  const errors: string[] = [];
  captureConsoleErrors(t, errors);
  await generate();
  const trace = join(cwd, "wrapper-args");
  assert.ok(existsSync(trace), "Git must invoke the recording GIT_SSH wrapper");
  assert.deepEqual(readFileSync(trace, "utf8").trimEnd().split(/\r?\n/), [
    "0", "git@fixture.invalid", "git-upload-pack '/upstream.git'",
  ]);
  git("tag", "-d", tag);
  await assert.rejects(() => generate("--check"), isStale(tag));
  assert.equal(errors.filter((message) => message.includes("was not verified")).length, 0);
});

test("the timeout stops a GIT_SSH wrapper and its child before warning", (t) => {
  const { args, cwd, env, git, output } = releaseFixture(t);
  const wrapper = join(cwd, "stall-ssh.sh");
  const trace = join(cwd, "transport-pids");
  const globalConfig = join(cwd, "empty-gitconfig");
  writeFileSync(globalConfig, "");
  writeFileSync(wrapper, '#!/bin/sh\nexec "$FIXTURE_NODE" stall-ssh.cjs\n', { mode: 0o755 });
  writeFileSync(join(cwd, "stall-ssh.cjs"), [
    'const { spawn } = require("node:child_process");',
    'const { writeFileSync } = require("node:fs");',
    'const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 20_000)"], { stdio: "ignore" });',
    'writeFileSync("transport-pids", [process.pid, child.pid].join(" "));',
  ].join("\n"));
  git("remote", "set-url", "origin", "ssh://git@fixture.invalid/upstream.git");
  const result = spawnSync(process.execPath, [resolve("src/cli.ts"), ...args], {
    env: childEnvironment({ ...env, GIT_SSH: wrapper, GIT_SSH_COMMAND: undefined, GIT_SSH_VARIANT: "simple",
      GIT_CONFIG_GLOBAL: globalConfig, GIT_CONFIG_NOSYSTEM: "1", FIXTURE_NODE: process.execPath }),
    encoding: "utf8", timeout: 14_000,
  });
  assert.ok(existsSync(trace), "Git must start the disposable SSH transport");
  const pids = readFileSync(trace, "utf8").split(" ").map(Number);
  assert.equal(pids.length, 2);
  assert.ok(pids.every(pid => Number.isSafeInteger(pid) && pid > 0));
  try {
    assert.equal(result.status, 0, result.stderr);
    assert.match(probeWarning(result.stderr), /^Warning: Release tag set was not verified because Git could not read tags from the selected remote\. Git timed out after \d+ ms \(budget 5000 ms\)\.$/u);
    for (const pid of pids) {
      if (process.platform === "win32") {
        assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
      } else {
        const status = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" });
        assert.match(status.stdout.trim(), /^(?:Z.*)?$/u, "the timed-out transport process must have exited");
      }
    }
    assert.equal(readFileSync(output, "utf8"), BASELINE);
  } finally {
    for (const pid of pids) {
      try { process.kill(pid, "SIGKILL"); }
      catch (error) { assert.equal((error as NodeJS.ErrnoException).code, "ESRCH"); }
    }
  }
});

test("usage describes the remote-advertised missing local tag refusal", async (t) => {
  const { generate, git, tag } = releaseFixture(t);
  git("tag", "--no-sign", "v2026.12.8");
  await generate();
  git("tag", "-d", tag);
  await assert.rejects(() => generate("--check"), isStale(tag));
  assert.match(readFileSync("docs/usage.md", "utf8"), /release tag advertised by the remote\s+but missing locally/u);
});

for (const mode of ["deadline", "output", "toon", "group-descendant", "group-slow-observation", "group-gone", "stdout-close", "taskkill", "taskkill-ok",
  "taskkill-fallback", "taskkill-false", "taskkill-error", "taskkill-emit", "taskkill-throw", "taskkill-no-status"]) test(`remote probe retains the watchdog outcome through ${mode}`, {
  skip: !mode.startsWith("taskkill") && process.platform === "win32",
}, (t) => {
  const { args, cwd, env, git, output } = releaseFixture(t);
  git("remote", "set-url", "origin", "https://fixture:synthetic-secret@private.remote.invalid/upstream");
  const trace = join(cwd, "fault-transport");
  const preload = pathToFileURL(resolve("test/support/remote-tag-probe-fault.ts")).href;
  const started = Date.now();
  const command = mode === "toon" ? ["audit", ...args] : [...args, "--json"];
  const result = spawnSync(process.execPath, [resolve("src/cli.ts"), ...command], {
    env: childEnvironment({
      ...env, NODE_OPTIONS: `${env.NODE_OPTIONS ?? ""} --import=${preload}`,
      REMOTE_PROBE_FAULT: mode, REMOTE_PROBE_TRACE: trace,
    }),
    encoding: "utf8", timeout: 12_000,
  });
  assert.ok(existsSync(trace), "the probe must start the fixture transport");
  const pid = Number(readFileSync(trace, "utf8"));
  assert.ok(Number.isSafeInteger(pid) && pid > 0);
  const descendantPath = `${trace}.descendant`;
  const descendant = existsSync(descendantPath) ? Number(readFileSync(descendantPath, "utf8")) : undefined;
  try {
    assert.equal(result.status, 0, result.stderr);
    const windows = mode.startsWith("taskkill");
    assert.equal(readFileSync(`${trace}.stop`, "utf8").trim(), windows ? "taskkill" : "group", "the watchdog attempts tree termination once");
    const warning = probeWarning(result.stderr);
    assert.match(warning, mode === "deadline" ? /timed out after \d+ ms \(budget 5000 ms\)/ : /exceeded the 1 MiB output budget/);
    if (mode === "group-gone" || mode === "taskkill-ok") assert.doesNotMatch(warning, /Termination failed/u);
    else if (!windows) assert.match(warning, /Termination failed \(SIGKILL\): EPERM/u);
    else if (mode === "taskkill-error") assert.match(warning, /Termination failed \(taskkill\): ETIMEDOUT/u);
    else if (mode === "taskkill-throw") assert.match(warning, /Termination failed \(taskkill\): EPERM/u);
    else if (mode === "taskkill-no-status") assert.match(warning, /Termination failed \(taskkill\): no exit status/u);
    else assert.match(warning, /Termination failed \(taskkill\): status 5/u);
    if (mode === "stdout-close") assert.match(warning, /Termination failed \(stdout\): unknown error/u);
    if (mode === "taskkill") assert.match(warning, /Termination failed \(SIGKILL\): unknown error/u);
    if (mode === "taskkill-false") assert.match(warning, /Termination failed \(SIGKILL\): ESRCH/u);
    if (mode === "taskkill-emit") assert.match(warning, /Termination failed \(SIGKILL\): EACCES/u);
    if (mode === "taskkill-fallback") assert.equal(readFileSync(`${trace}.fallback`, "utf8"), "root");
    if (windows && mode !== "taskkill-ok") {
      assert.match(warning, /Transport exit could not be confirmed/);
      assert.ok(Date.now() - started < 6500, "unconfirmed exit must not wait for the fixture's lifetime");
    } else {
      if (mode !== "group-gone") assert.ok(existsSync(`${trace}.finished`), "wait for all transport writers to exit");
      assert.doesNotMatch(warning, /exit could not be confirmed/);
    }
    if (mode === "group-descendant" || mode === "group-slow-observation") {
      assert.ok(descendant, "the group fixture must include a pipe-free writer");
      assert.equal(readFileSync(`${trace}.ready-at-stop`, "utf8"), "true", "the writer is ready before shutdown starts");
      assert.equal(warning, "Warning: Release tag set was not verified because Git could not read tags from the selected remote. Git exceeded the 1 MiB output budget. Termination failed (SIGKILL): EPERM.");
    }
    if (mode === "group-slow-observation") {
      const budgets = readFileSync(`${trace}.observation`, "utf8").trim().split("\n").map(Number);
      assert.ok(budgets.some(budget => budget >= 150), "the slow observation receives enough time to complete");
      assert.ok(budgets.every((budget, index) => budget > 0 && budget <= (budgets[index - 1] ?? 751) - 1),
        "each observation uses only the remaining 750 ms grace");
    }
    assert.doesNotMatch(result.stderr + result.stdout, /private\.remote\.invalid|synthetic-secret|[x]{80}/u);
    if (mode === "toon") {
      const local = spawnSync(process.execPath, [resolve("src/cli.ts"), ...command, "--no-verify-remote-release-tags"], {
        env: childEnvironment(env), encoding: "utf8", timeout: 8000,
      });
      assert.equal(local.status, 0, local.stderr);
      assert.deepEqual(decode(result.stdout), decode(local.stdout));
      assert.equal(existsSync(output), false);
    } else {
      assert.equal(JSON.parse(result.stdout).itemCount, 6);
      assert.equal(readFileSync(output, "utf8"), BASELINE);
    }
  } finally {
    for (const writer of [pid, descendant]) {
      if (writer === undefined) continue;
      assert.ok(Number.isSafeInteger(writer) && writer > 0);
      try { process.kill(writer, "SIGKILL"); }
      catch (error) { assert.equal((error as NodeJS.ErrnoException).code, "ESRCH"); }
    }
  }
});

test("the remote watchdog only relays its bounded diagnostic vocabulary", () => {
  const expected = "Git exceeded the 1 MiB output budget. Termination failed (SIGKILL): EPERM.";
  assert.equal(remoteTagProbeDiagnostic(expected), ` ${expected}`);
  assert.equal(remoteTagProbeDiagnostic(`${expected}\nprivate.remote.invalid`), "");
  assert.equal(remoteTagProbeDiagnostic("Termination failed (taskkill): private.remote.invalid."), "");
});

test("the selected remote and explicit Git tag glob control verification", async (t) => {
  const { generate, git, upstream } = releaseFixture(t);
  git("remote", "rename", "origin", "releases");
  git("remote", "add", "origin", ".");
  git("tag", "--no-sign", "-a", "train-2026.12.10", "-m", "Release train");
  git("push", upstream, "train-2026.12.10");
  git("tag", "-d", "train-2026.12.10");
  const pattern = "--release-tag-pattern=train-*";
  await generate("--remote=releases");
  await generate(pattern);
  await assert.rejects(() => generate("--remote=releases", pattern), isStale("train-2026.12.10", "releases"));
});

/** Set up the registered host command with the same real remote and an isolated tracker. */
async function hostReleaseFixture(t: TestContext) {
  const fixture = releaseFixture(t);
  const pmRoot = join(fixture.cwd, ".agents/pm");
  await runInit("tags", { path: pmRoot }, { defaults: true, agentGuidance: "skip" });
  const { commands } = await activateChangelogFixture(extension);
  /** Generate or check using the actual host command handler. */
  const run = (check: boolean, optOut = false, remote?: string, extra?: Record<string, unknown>) => runRegisteredCommandForTest(commands, {
    command: "changelog generate", pmRoot,
    options: { "all-release-tags": true, "no-verify-remote-release-tags": optOut, remote, check, output: fixture.output, ...extra },
  });
  return { ...fixture, run };
}

test("#626 the host command reads tracker evidence of a release whose tag is only on the remote", async t => {
  const { cwd, output, git, tag, run } = await hostReleaseFixture(t);
  const pmRoot = join(cwd, ".agents/pm");
  const deliver = (id: string, completedAt: string) => runCreate({ id, title: `Deliver ${id}`, type: "Task", status: "closed",
    completedAt, closeReason: "Implemented", createMode: "progressive" }, { path: pmRoot });
  writeFileSync(join(cwd, "package.json"), JSON.stringify({ version: "2026.12.10" }));
  await deliver("shipped", "2026-12-10T10:00:00Z");
  git("add", "package.json", ".agents");
  commitDatedFixture(cwd, { ...fixtureEnvironment(), ...fixtureGitIdentity }, "2026-12-10T12:30:00Z", "chore(deps): bump example from 1.0.0 to 1.0.1 (#7)",
    ["-c", "commit.gpgsign=false"]);
  git("tag", "--no-sign", "-f", tag);
  git("push", "--quiet", "--force", "--tags", "origin", "main");
  await deliver("later", "2026-12-11T10:00:00Z");
  await deliver("late-recorded", "2026-12-10T11:00:00Z");
  const release = { "release-version-from-package": true, "date-from-version": true, "include-empty": true, "dependency-updates": true };
  await run(false, false, undefined, release);
  const tagged = readFileSync(output, "utf8");
  assert.match(tagged, /## Unreleased\n[\s\S]*Deliver later[\s\S]*## 2026\.12\.10 - 2026-12-10\n[\s\S]*Deliver shipped/u);
  git("tag", "-d", tag);
  await run(false, false, undefined, release);
  assert.equal(readFileSync(output, "utf8"), tagged);
});

test("the host extension shares stale refusal, recovery, remote selection and the opt-out", async (t) => {
  const { git, tag, run } = await hostReleaseFixture(t);
  git("remote", "rename", "origin", "releases");
  git("tag", "-d", tag);
  for (const check of [false, true]) {
    await assert.rejects(() => run(check, false, "releases"), (error: unknown) => {
      assert.ok(error instanceof PmCliError);
      assert.equal(error.code, "release_tags_stale");
      assert.match(error.message, /v2026\.12\.10.*git fetch --tags --force releases/);
      return true;
    });
    await run(check, true, "releases");
  }
});

test("the host extension shares descendant-tag handling and preserves its check result", async (t) => {
  const { cwd, upstream, run } = await hostReleaseFixture(t);
  await run(false);
  const baseline = await run(true);
  const later = "v2026.12.11";
  publishLaterTag(cwd, upstream, later);
  const errors: string[] = [];
  captureConsoleErrors(t, errors);
  assert.deepEqual(await run(true), baseline);
  assert.match(probeWarning(errors.join("\n")), /Ignored remote release tags.*v2026\.12\.11/u);
});

test("mismatch diagnostics bound both the number and length of names", async (t) => {
  const { generate, git } = releaseFixture(t);
  const remote = "release's";
  git("remote", "rename", "origin", remote);
  const names = ["v0-" + "a".repeat(150), ...Array.from({ length: 10 }, (_, index) => `v9-${index}`)];
  for (const name of names) git("tag", "--no-sign", name);
  git("push", remote, ...names);
  git("tag", "-d", ...names);
  await assert.rejects(() => generate("--remote", remote), (error: unknown) => {
    assert.ok(error instanceof StaleReleaseTagsError);
    assert.match(error.message, /v0-a+… \(missing\)/);
    assert.match(error.message, /and 1 more/);
    assert.doesNotMatch(error.message, /v9-9/);
    assert.equal(error.remedy, String.raw`git fetch --tags --force -- 'release'\''s'`);
    return true;
  });
});


test("an empty advertised tag set is valid, but a newly published tag missing from an empty local set is stale", async (t) => {
  const { generate, git, tag, upstream } = releaseFixture(t);
  git("push", "origin", "--delete", tag, "v2026.12.9");
  git("tag", "-d", tag, "v2026.12.9");
  const errors: string[] = [];
  captureConsoleErrors(t, errors);
  await generate();
  assert.ok(errors.every((line) => !line.startsWith("Warning:")));
  const remoteGit = textGitFixture(upstream, fixtureEnvironment());
  remoteGit("tag", "--no-sign", tag, "main");
  await assert.rejects(() => generate(), isStale(tag));
});


test("an unreadable or oversized local tag listing cannot be mistaken for missing tags", async (t) => {
  const { cwd, generate, git } = releaseFixture(t);
  const errors: string[] = [];
  captureConsoleErrors(t, errors);
  const badRef = join(cwd, ".git/refs/tags/broken-ref");
  writeFileSync(badRef, "not an object id\n");
  await generate();
  unlinkSync(badRef);

  // The packed refs still go through real Git, but avoid creating thousands of
  // individual fixture files just to exercise the subprocess output limit.
  const oid = git("rev-parse", "HEAD");
  const refs = Array.from({ length: 10_000 }, (_, i) =>
    `${oid} refs/tags/internal-${"marker".repeat(16)}-${String(i).padStart(5, "0")}\n`);
  writeFileSync(join(cwd, ".git/packed-refs"), "# pack-refs with: sorted\n" + refs.join(""));
  await generate();
  assert.deepEqual(errors.filter((line) => line.startsWith("Warning:")),
    Array(2).fill("Warning: Release tag set was not verified because Git could not read local tags."));
});
