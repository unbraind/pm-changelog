import assert from "node:assert/strict";
import childProcess, { execFileSync } from "node:child_process";
import fs, { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { devNull } from "node:os";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { marked } from "marked";
import { runInit } from "@unbrained/pm-cli/sdk";
import { decodeToon, runRegisteredCommandForTest } from "@unbrained/pm-cli/sdk/testing";
import { selectCommand } from "../scripts/acceptance-process.ts";
import { cliTestSurface, runCliEntry } from "../src/cli.ts";
import { buildChangelogDocument, createChangelog, exportChangeReceipts, readChangeReceipts, writeChangelog } from "../src/index.ts";
import type { ChangeReceipt, ChangeReceiptDocument, GenerateChangelogOptions } from "../src/index.ts";
import { commitDatedFixture, fixtureEnvironment, fixtureGitIdentity, gitFixtureDirectory, initGitFixture } from "./git-fixture.ts";
import { captureConsoleErrors, captureTextStdout, noGitEnvironment, runNodeFixture } from "./support/cli-fixture.ts";
import { writeChangeReceipts } from "../src/change-receipts.ts";
import { normalizeReleaseKey } from "../src/generator.ts";
import { childEnvironment } from "./support/child-environment.ts";
import { activateChangelog } from "./support/manifest-activation.ts";

const title = "Bump action from 1 to 2";
const date = "2026-03-03";
const mergedAt = `${date}T09:00:00Z`;
const version = "1.2.0";
const repo = "https://github.com/example/widgets";
const row: ChangeReceipt = { title, mergedAt, release: version, prNumber: 12, url: `${repo}/pull/12` };
const versionOptions = { items: [], version, date };
const dependencyBullet = `- ${title} ([#12](${repo}/pull/12))`;

function document(...changes: ChangeReceipt[]): ChangeReceiptDocument {
  return { schemaVersion: 1, changes };
}

function gitFixture(t: TestContext): { cwd: string; tag(name: string): void; commit(subject: string, time?: string): void } {
  const cwd = gitFixtureDirectory(t, "pm-receipts-git-");
  initGitFixture(cwd, ["-b", "main"]);
  const env = { ...fixtureEnvironment(), ...fixtureGitIdentity };
  const git = (...args: string[]) => execFileSync("git", args, { cwd, env: childEnvironment(env), maxBuffer: 1024 * 1024, stdio: "pipe" });
  return {
    cwd,
    tag: (name) => { git("tag", name); },
    commit: (subject, time = mergedAt) => {
      writeFileSync(join(cwd, "pin"), subject);
      git("add", "pin");
      commitDatedFixture(cwd, env, time, subject);
    },
  };
}

test("Git, an exported receipt and their union render identical Markdown in Git order", (t) => {
  const { cwd, commit, tag } = gitFixture(t);
  commit("chore: base", "2026-03-01T10:00:00Z");
  tag("v1.1.0");
  const file = join(cwd, "receipts.json");
  assert.deepEqual(exportChangeReceipts(file, { ...versionOptions, gitCwd: cwd }), { changes: 0 });
  commit("chore(deps): bump lib from 1 to 2", "2026-03-02T10:00:00Z");
  commit("chore(deps-dev): bump action from 1 to 2 (#12)");
  commit("fix: an ordinary commit", "2026-03-03T10:00:00Z");
  tag("v1.2.0");
  commit("chore(deps): bump later dependency from 1 to 2 (#99)", "2026-03-04T10:00:00Z");
  const bounds = { ...versionOptions, since: "2026-03-01T10:00:00Z", until: "2026-03-03T10:00:00Z" };
  const git = { ...bounds, gitCwd: cwd, dependencySinceRef: "v1.1.0", dependencyUntilRef: "v1.2.0", dependencyUpdates: true };
  assert.match(createChangelog(git, undefined, "2026.12.18").markdown, /Bump lib/);
  for (const itemUrlBase of [undefined, `${repo}/blob/main/.agents/pm`]) {
    const source = { ...git, itemUrlBase };
    assert.deepEqual(exportChangeReceipts(file, source), { changes: 2 });
    const data = readChangeReceipts(file);
    assert.deepEqual(data.changes.map(change => change.title), [title, "Bump lib from 1 to 2"]);
    assert.match(data.changes[1]!.id!, /^git:[0-9a-f]{40,64}$/);
    const expected = createChangelog(source).markdown;
    assert.equal(createChangelog({ ...bounds, changeReceipts: data }).markdown, expected);
    assert.equal(createChangelog({ ...source, changeReceipts: data }).markdown, expected);
    for (const change of data.changes) change.commit = "123abcd";
    assert.equal(createChangelog({ ...source, changeReceipts: data }).markdown, expected);
    assert.match(expected, /### Dependencies\n\n- Bump action/);
    assert.doesNotMatch(expected, /later dependency|ordinary commit/);
    assert.throws(() => createChangelog({
      ...source, changeReceipts: document({ ...data.changes[0]!, title: "Conflicting dependency title" }),
    }), { code: "change_receipts_conflict" });
    const combined = createChangelog({
      ...source, changeReceipts: document(...data.changes, { ...row, url: undefined, prNumber: 50, title: "Bump external dependency" }),
    }).markdown;
    assert.equal(combined, expected + "- Bump external dependency (#50)\n");
  }
});

test("validates malformed, oversized, duplicate and unsafe receipts before generation", (t) => {
  const cwd = gitFixtureDirectory(t, "pm-receipts-input-");
  const file = join(cwd, "changes.json");
  const checkFile = (input: string | Buffer, code = "change_receipts_invalid") => {
    writeFileSync(file, input);
    assert.throws(() => readChangeReceipts(file), { code });
  };
  assert.throws(() => readChangeReceipts(file), { code: "change_receipts_invalid" });
  assert.throws(() => readChangeReceipts(cwd), { code: "change_receipts_invalid" });
  checkFile("{");
  checkFile(Buffer.from([0xff]));
  checkFile(JSON.stringify(document(row)).padEnd(1024 * 1024 + 1, " "));
  for (const invalid of [null, [], {}, { schemaVersion: 2, changes: [] }, { schemaVersion: 1, changes: 1 },
    { ...document(row), extra: true }, { ...document(row), changes: Array(2001).fill(row) }]) {
    checkFile(JSON.stringify(invalid));
  }
  for (const invalid of [null, { ...row, extra: true }, { ...row, title: undefined }, { ...row, title: " " },
    { ...row, title: "x".repeat(1025) }, ...["<img src=x onerror=alert(1)>", "</p>", "<!-- hidden", "<?php", "Line\n# Hidden", "Bell\x07", "Bidi\u202e",
      "Split\u2028", "Split\u2029", "Surrogate\ud800"].map(title => ({ ...row, title })),
    { ...row, release: "2026/03" }, { ...row, release: 1 },
    ...[1, "2026-03-03", "2026-02-31T09:00:00Z", "2026-03-03T99:00:00Z"].map(mergedAt => ({ ...row, mergedAt })),
    { ...row, commit: "wrong" }, { ...row, selection: "wrong" }, { ...row, id: "external:12" }, { ...row, id: " " },
    { ...row, prNumber: "12" }, { ...row, prNumber: 0 }, { ...row, url: 12 },
    ...["not a URL", "javascript:alert(1)", "data:text/html,test", "https://example.test/(", "https://example.test/?q=1",
      "https://example.test/#secret", "https://user:pass@example.test/", "https://example.test",
      "https://example.test/" + "a".repeat(1030)].map(url => ({ ...row, url })),
  ]) checkFile(JSON.stringify({ schemaVersion: 1, changes: [invalid] }));
  checkFile(JSON.stringify(document(row, row)), "change_receipts_duplicate");
  checkFile(JSON.stringify(document(row, { ...row, title: "Other title" })), "change_receipts_conflict");
  assert.throws(() => createChangelog({ ...versionOptions, changeReceipts: document(row, row) }), { code: "change_receipts_duplicate" });
  const many = Array.from({ length: 1_100 }, (_, index) => ({ ...row, url: undefined, prNumber: index + 1, title: "X".repeat(1024) }));
  assert.throws(() => writeChangeReceipts(file, document(...many)), { code: "change_receipts_invalid" });
});

test("CRLF JSON parses and shared Markdown escaping keeps titles and links literal", (t) => {
  const file = join(gitFixtureDirectory(t, "pm-receipts-crlf-"), "changes.json");
  const changes = document({ ...row, url: "https://forge.example.test/pull/widget)12", title: "Bump *thing* [open](https://elsewhere.test) `pin`" },
    { title: "Refresh transport pin", id: "review:36", mergedAt, release: "v01.02.0", commit: "123abcd" });
  writeFileSync(file, JSON.stringify(changes, null, 2).replaceAll("\n", "\r\n") + "\r\n");
  assert.deepEqual(readChangeReceipts(file), changes);
  const markdown = createChangelog({ ...versionOptions, changeReceipts: readChangeReceipts(file) }).markdown;
  const html = marked.parse(markdown, { async: false, gfm: false });
  assert.match(html, /Bump \*thing\* \[open\]\(https:\/\/elsewhere\.test\) <code>pin<\/code>/);
  assert.match(html, /href="https:\/\/forge\.example\.test\/pull\/widget%2912"/);
  assert.doesNotMatch(html, /href="https:\/\/elsewhere\.test|<em>|123abcd/);
});

test("matches inclusive bounds and withholds late historical receipts", (t) => {
  const old = { heading: "1.2.0 - 2026-03-03", releaseTag: "v1.2.0", since: "2026-03-02T00:00:00Z", sinceExclusive: true, until: mergedAt };
  const pending = { heading: "1.3.0 - 2026-03-04", releaseTag: "v1.3.0", pending: true as const, since: mergedAt, sinceExclusive: true };
  const options = { items: [], includeEmpty: true, releaseWindows: [pending, old] };
  const next = { ...row, prNumber: 13, url: undefined, release: "1.3.0", mergedAt: "2026-03-03T09:00:01Z", title: "Bump next" };
  const input = document({ ...row, mergedAt: "2026-03-03T09:00:00.999Z" }, next);
  assert.equal(createChangelog({ ...options, changeReceipts: document(input.changes[0]!) }).markdown, createChangelog(options).markdown);
  assert.match(createChangelog({ ...options, changeReceipts: input }).markdown, /### Dependencies\n\n- Bump next \(#13\)/);
  assert.doesNotMatch(createChangelog({ ...options, changeReceipts: input, version, receiptVersionExplicit: false }).markdown, /Bump action/);
  assert.match(createChangelog({ ...options, changeReceipts: input, version }).markdown, /Bump action/);
  for (const bad of [{ ...row, release: "1.4.0" }, { ...row, mergedAt: "2026-03-01T23:59:59Z" },
    { ...row, mergedAt: "2026-03-03T09:00:01Z" }]) {
    assert.throws(() => createChangelog({ ...options, changeReceipts: document(bad) }), { code: "change_receipts_window" });
  }
  assert.throws(() => createChangelog({ ...options, groupBy: "release", changeReceipts: input }), { code: "change_receipts_window" });
  const { cwd, commit, tag } = gitFixture(t);
  const output = join(cwd, "CHANGELOG.md");
  writeFileSync(output, "# Changelog\n\n## 1.2.0 - 2026-03-03\n\n### Dependencies\n\n- Published dependency\n");
  execFileSync("git", ["add", "CHANGELOG.md"], { cwd, env: fixtureEnvironment(), maxBuffer: 1024 * 1024 });
  commit("chore(deps): bump published package from 1 to 2 (#41)");
  tag("v1.2.0");
  const write = { ...options, releaseWindows: [{ ...old, since: undefined }], output, gitCwd: cwd };
  const baseline = createChangelog(write).markdown;
  assert.match(baseline, /Bump published package/);
  assert.equal(createChangelog({ ...write, changeReceipts: document(row) }).markdown, baseline);
  assert.equal(writeChangelog({ ...write, changeReceipts: document(row), check: true }).markdown, readFileSync(output, "utf8"));
});

test("a receipt in another valid window has an independent identity", (t) => {
  const { cwd, commit, tag } = gitFixture(t);
  commit("chore(deps): bump action from 1 to 2 (#12)");
  tag("v1.2.0");
  const options: GenerateChangelogOptions = { items: [], gitCwd: cwd, dependencyUpdates: true, itemUrlBase: repo,
    releaseWindows: [{ heading: "Unreleased" }, { heading: version, releaseTag: "v1.2.0" }],
    changeReceipts: document({ ...row, release: "Unreleased" }) };
  assert.equal(createChangelog(options).markdown.split(dependencyBullet).length, 3);
});

test("a failed staged write leaves the previous export intact and allows a retry", (t) => {
  const { cwd, commit } = gitFixture(t);
  commit("chore(deps): bump action from 1 to 2 (#12)");
  const file = join(cwd, "changes.json");
  writeFileSync(file, JSON.stringify(document()));
  const original = readFileSync(file);
  const nativeWrite = fs.writeFileSync;
  const mock = t.mock.method(fs, "writeFileSync", (path: fs.PathOrFileDescriptor, data: string | NodeJS.ArrayBufferView) => {
    nativeWrite(path, String(data).slice(0, 8));
    throw Object.assign(new Error("interrupted"), { code: "EINTR" });
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => exportChangeReceipts(file, { ...versionOptions, gitCwd: cwd }), { code: "change_receipts_write" });
  } finally { mock.mock.restore(); syncBuiltinESMExports(); }
  assert.deepEqual(readFileSync(file), original);
  assert.ok(readdirSync(cwd).every(name => !name.startsWith(".change-receipts-")));
  assert.deepEqual(exportChangeReceipts(file, { ...versionOptions, gitCwd: cwd }), { changes: 1 });
  assert.equal(readChangeReceipts(file).changes[0]!.title, title);
  assert.throws(() => exportChangeReceipts(file, { ...versionOptions, gitCwd: cwd, changeReceipts: document() }), { code: "change_receipts_invalid" });
  for (const gitCwd of [undefined, join(cwd, "missing")]) {
    assert.throws(() => exportChangeReceipts(file, { ...versionOptions, gitCwd }), { code: "change_receipts_git" });
  }
  assert.throws(() => exportChangeReceipts(join(cwd, "missing", "export.json"), { ...versionOptions, gitCwd: cwd }), { code: "change_receipts_write" });
});

test("a version range in a Git title survives export and import", (t) => {
  const { cwd, commit } = gitFixture(t);
  commit("chore(deps): bump setuptools requirement from <70 to <71 (#12)");
  const file = join(cwd, "changes.json");
  assert.deepEqual(exportChangeReceipts(file, { ...versionOptions, gitCwd: cwd }), { changes: 1 });
  const fromGit = createChangelog({ ...versionOptions, gitCwd: cwd, dependencyUpdates: true }).markdown;
  assert.match(fromGit, /from <70 to <71/);
  assert.equal(createChangelog({ ...versionOptions, changeReceipts: readChangeReceipts(file) }).markdown, fromGit);
});

test("a failed Git log refuses export before replacing the receipt", (t) => {
  const { cwd, commit } = gitFixture(t);
  commit("chore(deps): bump action from 1 to 2 (#12)");
  const file = join(cwd, "changes.json");
  const original = JSON.stringify(document(row));
  writeFileSync(file, original);
  const nativeSpawn = childProcess.spawnSync;
  const mock = t.mock.method(childProcess, "spawnSync", (bin: string, args: string[], options: childProcess.SpawnSyncOptions) =>
    args[0] === "log" ? { status: 1 } : nativeSpawn(bin, args, options));
  syncBuiltinESMExports();
  try {
    assert.throws(() => exportChangeReceipts(file, { ...versionOptions, gitCwd: cwd }), { code: "change_receipts_git" });
    const markdown = createChangelog({ ...versionOptions, gitCwd: cwd, pendingRelease: true, changeReceipts: document(row) }).markdown;
    assert.ok(markdown.includes(dependencyBullet));
  } finally { mock.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(readFileSync(file, "utf8"), original);
  const missingGit = { ...versionOptions, gitCwd: join(cwd, "missing"), dependencyUpdates: true };
  assert.doesNotMatch(createChangelog(missingGit).markdown, /### Dependencies/);
});

test("the standalone CLI emits receipt notes and typed refusals in process", async (t) => {
  const { cwd, commit } = gitFixture(t);
  commit("chore(deps): bump action from 1 to 2 (#12)");
  const file = join(cwd, "changes.json");
  const input = join(cwd, "items.json");
  writeFileSync(input, JSON.stringify({ items: [] }));
  const cli = ["--input", input, "--pm-cwd", cwd, "--version", version, "--date", date];
  const writes = captureTextStdout(t);
  const errors: string[] = [];
  captureConsoleErrors(t, errors);
  cliTestSurface.printHelp();
  assert.match(writes.pop()!, /--export-change-receipts/);
  await cliTestSurface.main([...cli, "--stdout", "--include-empty"]);
  assert.doesNotMatch(writes.pop()!, /### Dependencies/);
  await cliTestSurface.main([...cli, "--item-url-base", repo, `--export-change-receipts=${file}`]);
  assert.deepEqual(JSON.parse(writes.pop()!), { changes: 1 });
  await cliTestSurface.main([...cli, `--change-receipts=${file}`, "--changelog-json"]);
  const expected = buildChangelogDocument({ ...versionOptions, changeReceipts: readChangeReceipts(file) });
  assert.deepEqual(JSON.parse(writes.pop()!), JSON.parse(JSON.stringify(expected)));
  assert.equal(expected.releases[0]!.dependencies?.[0]?.pr_url, row.url);

  writeFileSync(file, JSON.stringify(document({ ...row, release: "9.0.0" })));
  const launcher = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
  const status = process.exitCode;
  try {
    await runCliEntry([process.execPath, launcher, ...cli, "--change-receipts", file, "--stdout"]);
    assert.equal(process.exitCode, 1);
    assert.equal(JSON.parse(errors.at(-1)!).error.code, "change_receipts_window");
    process.exitCode = status;
    await runCliEntry([process.execPath, launcher, ...cli, "--change-receipts", file, "--export-change-receipts", file]);
    assert.equal(process.exitCode, 1);
    assert.equal(JSON.parse(errors.at(-1)!).error.code, "change_receipts_invalid");
    process.exitCode = status;
    await runCliEntry([process.execPath, launcher, "--unknown-receipt-option"]);
    assert.match(errors.at(-1)!, /Unknown option/);
  } finally { process.exitCode = status; }
  await cliTestSurface.main(["--input", input, "--change-receipts", file, "--version", "9.0.0", "--date", date, "--stdout"]);
  assert.match(writes.pop()!, /Bump action/);
  await assert.rejects(cliTestSurface.main([
    ...cli, "--change-receipts", file, "--group-by", "release", "--dependency-updates", "--stdout",
  ]), { code: "change_receipts_window" });
  await assert.rejects(cliTestSurface.main([
    ...cli, "--export-change-receipts", file, "--group-by", "release", "--dependency-updates",
  ]), { code: "change_receipts_window" });
  writeFileSync(file, JSON.stringify(document({ ...row, release: "Unreleased" })));
  await cliTestSurface.main(["--input", input, "--change-receipts", file, "--stdout"]);
  assert.match(writes.pop()!, /## Unreleased\n\n### Dependencies/);
  await assert.rejects(cliTestSurface.main(["--milestones", "--change-receipts", file]), { code: "milestone_options" });
  assert.throws(() => cliTestSurface.parseArgs(["--group-by", "release", "--dependency-updates"]), /reads git release windows/);
  t.mock.restoreAll();
});

test("hosted generation and export support the same receipt flags", async (t) => {
  const { cwd, commit } = gitFixture(t);
  commit("chore(deps): bump action from 1 to 2 (#12)");
  const file = join(cwd, "changes.json");
  const root = join(cwd, ".agents", "pm");
  await runInit("receipts", { path: root }, { defaults: true, agentGuidance: "skip" });
  const { commands } = await activateChangelog();
  for (const mode of ["generate", "export"]) {
    const run = (options: Record<string, unknown>, json = false) => runRegisteredCommandForTest(commands, {
      command: `changelog ${mode}`, pmRoot: root, global: { json }, options: { "release-version": version, date, ...options },
    });
    writeFileSync(file, JSON.stringify(document(row)));
    const text = await run({ "change-receipts": file, ...(mode === "generate" && { stdout: true }) });
    assert.ok((text.result as { changelog: string }).changelog.includes(dependencyBullet));
    const structured = await run({ "change-receipts": file, format: "json" }, true);
    assert.match((structured.result as { output: string }).output, mode === "export" ? /### Dependencies/ : /"pr_url"/);
    const hosted = join(cwd, `${mode}.json`);
    assert.deepEqual((await run({ "export-change-receipts": hosted, "item-url-base": repo })).result, { changes: 1 });
    assert.equal(readChangeReceipts(hosted).changes[0]!.url, row.url);
    writeFileSync(file, JSON.stringify(document({ ...row, release: "9.0.0" })));
    await assert.rejects(run({ "change-receipts": file }), { code: "change_receipts_window" });
    await assert.rejects(run({
      "change-receipts": file, "group-by": "release", "dependency-updates": true,
    }), { code: "change_receipts_window" });
    await assert.rejects(run({
      "export-change-receipts": hosted, "group-by": "release", "dependency-updates": true,
    }), { code: "change_receipts_window" });
  }
  writeFileSync(file, JSON.stringify(document({ ...row, release: "Unreleased" })));
  await assert.rejects(runRegisteredCommandForTest(commands, {
    command: "changelog generate", pmRoot: root, options: { milestones: true, "change-receipts": file },
  }), { code: "milestone_options" });
  const { result } = await runRegisteredCommandForTest(commands, {
    command: "changelog generate", pmRoot: root, options: { stdout: true, "change-receipts": file },
  });
  assert.match((result as { changelog: string }).changelog, /## Unreleased\n\n### Dependencies/);
});

test("the packed package writes and checks itemless release notes without Git on PATH", async (t) => {
  const dir = gitFixtureDirectory(t, "pm-receipts-packed-");
  const workspace = join(dir, "plain");
  mkdirSync(workspace);
  const root = join(dir, "tracker");
  await runInit("receipts", { path: root }, { defaults: true, agentGuidance: "skip" });
  const env = { ...fixtureEnvironment(), NPM_CONFIG_USERCONFIG: devNull, npm_config_userconfig: devNull };
  const npm = selectCommand("npm", ["pack", "--offline", "--ignore-scripts", "--json", "--pack-destination", dir], {
    platform: process.platform, execPath: process.execPath, npmExecPath: process.env.npm_execpath, exists: existsSync,
  });
  const pack = execFileSync(npm.command, npm.args, {
    env: childEnvironment(env), shell: npm.shell, encoding: "utf8", maxBuffer: 1024 * 1024,
  });
  const [{ filename }] = JSON.parse(pack) as { filename: string }[];
  execFileSync("tar", ["-xzf", join(dir, filename!), "-C", dir], { env: childEnvironment(env), maxBuffer: 1024 * 1024 });
  const pkg = join(dir, "package");
  symlinkSync(resolve("node_modules"), join(pkg, "node_modules"), "junction");
  assert.equal(existsSync(join(workspace, ".git")), false);
  const file = join(workspace, "changes.json");
  const output = join(workspace, "CHANGELOG.md");
  writeFileSync(file, JSON.stringify(document(row)));
  const args = [join(pkg, "dist", "cli.js"), "--pm-root", root, "--change-receipts", file, "--version", version, "--date", date, "--output", output];
  const plainEnv = noGitEnvironment(workspace, env);
  for (const flags of [[], ["--check", "--json"]]) {
    const result = runNodeFixture([...args, ...flags], workspace, plainEnv, 1024 * 1024);
    assert.equal(result.status, 0, result.stderr);
    assert.match(readFileSync(output, "utf8"), /## 1\.2\.0 - 2026-03-03\n\n### Dependencies\n\n- Bump action/);
  }
  assert.match(readFileSync(output, "utf8"), /\[#12\]\(https:\/\/github\.com\/example\/widgets\/pull\/12\)/);
  const extension = join(root, "extensions", "pm-changelog");
  cpSync(pkg, extension, { recursive: true, verbatimSymlinks: true });
  const host = [resolve("node_modules/@unbrained/pm-cli/dist/cli.js"), "--pm-path", root];
  const generate = ["changelog", "generate", "--change-receipts", file, "--release-version", version, "--date", date];
  const toon = runNodeFixture([...host, ...generate, "--summary"], workspace, plainEnv, 1024 * 1024);
  assert.equal(toon.status, 0, toon.stderr);
  assert.match((decodeToon(toon.stdout) as { summary: string }).summary, /Bump action/);
  const json = runNodeFixture([...host, "--json", ...generate, "--format", "json"], workspace, plainEnv, 1024 * 1024);
  assert.equal(json.status, 0, json.stderr);
  assert.equal(JSON.parse(json.stdout).document.releases[0].dependencies[0].pr_url, row.url);
  writeFileSync(file, "{");
  const refused = runNodeFixture([...host, "--json", ...generate, "--format", "json"], workspace, plainEnv, 1024 * 1024);
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr + refused.stdout, /change_receipts_invalid/);
});

test("review ONj: export refuses all check modes before writing", async (t) => {
  const { cwd, commit } = gitFixture(t);
  commit("chore(deps): bump action from 1 to 2 (#12)");
  const file = join(cwd, "receipts.json");
  const root = join(cwd, ".agents", "pm");
  captureTextStdout(t);
  await cliTestSurface.main(["--pm-cwd", cwd, "--export-change-receipts", file]);
  assert.equal(readChangeReceipts(file).changes[0]?.release, "Unreleased");
  await runInit("receipts", { path: root }, { defaults: true, agentGuidance: "skip" });
  const { commands } = await activateChangelog();
  for (const [flag, sdkFlag] of [["check", "check"], ["check-preview", "checkPreview"], ["check-pending", "checkPending"]] as const) {
    writeFileSync(file, "previous");
    const refusal = { code: "change_receipts_invalid" };
    await assert.rejects(cliTestSurface.main(["--pm-cwd", cwd, "--export-change-receipts", file, `--${flag}`]), refusal);
    assert.throws(() => exportChangeReceipts(file, { ...versionOptions, gitCwd: cwd, [sdkFlag]: true }), refusal);
    await assert.rejects(runRegisteredCommandForTest(commands, {
      command: "changelog generate", pmRoot: root, options: { "export-change-receipts": file, [flag]: true },
    }), refusal);
    assert.equal(readFileSync(file, "utf8"), "previous");
  }
});

test("review ONn: exact Git range round-trips skewed times and retains the explicit cutoff", (t) => {
  const { cwd, commit, tag } = gitFixture(t);
  commit("chore: base", "2026-03-02T00:00:00Z");
  tag("v1.1.0");
  commit("chore(deps): bump action from 1 to 2 (#12)", "2026-03-01T10:00:00Z");
  commit("chore(deps): bump later dependency from 1 to 2 (#99)", "2026-03-04T10:00:00Z");
  tag("v1.2.0");
  const bounds = { ...versionOptions, since: "2026-03-02T00:00:00Z", until: mergedAt, dependencyCutoff: mergedAt };
  const git = { ...bounds, gitCwd: cwd, dependencySinceRef: "v1.1.0", dependencyUntilRef: "v1.2.0", dependencyUpdates: true };
  const expected = createChangelog(git).markdown;
  const file = join(cwd, "receipts.json");
  assert.match(expected, /Bump action/);
  assert.doesNotMatch(expected, /Bump later/);
  exportChangeReceipts(file, git);
  const receipts = readChangeReceipts(file);
  assert.equal(receipts.changes[0]?.mergedAt, "2026-03-01T10:00:00.000Z");
  assert.equal(createChangelog({ ...bounds, dependencySinceRef: "v1.1.0", changeReceipts: receipts }).markdown, expected);
  assert.throws(() => createChangelog({ ...git, receiptSince: bounds.since, changeReceipts: receipts }),
    { code: "change_receipts_window" });
  const releaseWindows = [
    { heading: version, releaseTag: "v1.2.0", since: bounds.since, sinceExclusive: true, until: mergedAt },
    { heading: "1.1.0", releaseTag: "v1.1.0", until: bounds.since },
  ];
  assert.match(createChangelog({ ...versionOptions, releaseWindows, changeReceipts: receipts }).markdown, /Bump action/);
  assert.throws(() => createChangelog({ ...bounds, changeReceipts: document({ ...row, mergedAt: receipts.changes[0]!.mergedAt }) }),
    { code: "change_receipts_window" });
  assert.throws(() => createChangelog({ ...bounds, dependencyCutoff: "2026-02-28T00:00:00Z", changeReceipts: receipts }),
    { code: "change_receipts_window" });
});

function backportFixture(t: TestContext, olderPr = 12): GenerateChangelogOptions & { gitCwd: string } {
  const { cwd, commit, tag } = gitFixture(t);
  commit(`chore(deps): bump older action from 1 to 2 (#${olderPr})`, "2026-03-01T10:00:00Z");
  tag("v1.1.0");
  commit("chore(deps): bump action from 1 to 2 (#12)");
  tag("v1.2.0");
  return { ...versionOptions, gitCwd: cwd, dependencyUpdates: true, itemUrlBase: repo,
    releaseWindows: [{ heading: version, releaseTag: "v1.2.0" }, { heading: "1.1.0", releaseTag: "v1.1.0" }] };
}

test("review ONx: one PR can appear in both backport windows", (t) => {
  const options = backportFixture(t);
  const expected = createChangelog(options).markdown;
  const file = join(options.gitCwd, "receipts.json");
  assert.equal(createChangelog({ ...options, changeReceipts: document(row) }).markdown, expected);
  const single = { ...options, releaseWindows: undefined };
  assert.deepEqual(exportChangeReceipts(file, { ...single, dependencySinceRef: "v1.1.0", dependencyUntilRef: "v1.2.0" }), { changes: 1 });
  const newer = readChangeReceipts(file).changes;
  assert.deepEqual(exportChangeReceipts(file, { ...single, version: "1.1.0", dependencyUntilRef: "v1.1.0" }), { changes: 1 });
  const changes = [...newer, ...readChangeReceipts(file).changes];
  assert.deepEqual(changes.map(change => change.release), [version, "1.1.0"]);
  assert.equal(createChangelog({ ...options, changeReceipts: document(...changes) }).markdown, expected);
  assert.throws(() => createChangelog({ ...options, changeReceipts: document(row, { ...row, release: "v01.02.0" }) }),
    { code: "change_receipts_duplicate" });
});

test("review ONz: an empty receipt preserves the historical rendering profile", (t) => {
  const { cwd, commit } = gitFixture(t);
  commit("chore(deps): bump action from 1 to 2 (#12)");
  commit("chore(deps): bump extra copy from 1 to 2 (#12)");
  const git = { ...versionOptions, gitCwd: cwd, dependencyUpdates: true };
  const expected = createChangelog(git, undefined, "2026.12.18").markdown;
  assert.match(expected, /Bump extra copy/);
  assert.match(expected, /Bump action/);
  assert.equal(createChangelog({ ...git, changeReceipts: document() }, undefined, "2026.12.18").markdown, expected);
  assert.equal(createChangelog({ ...git, changeReceipts: document({ ...row, url: undefined }) }, undefined, "2026.12.18").markdown, expected);
});

test("review ON2: links reject even empty query and fragment delimiters", (t) => {
  const file = join(gitFixtureDirectory(t, "pm-receipts-url-"), "changes.json");
  for (const suffix of ["?", "#"]) {
    writeFileSync(file, JSON.stringify(document(row, { ...row, url: row.url + suffix })));
    assert.throws(() => readChangeReceipts(file), { code: "change_receipts_invalid" });
  }
});

test("review ON4: imported rows obey the explicit dependency cutoff", () => {
  for (const until of [undefined, "2026-03-04T00:00:00Z"]) {
    assert.throws(() => createChangelog({ ...versionOptions, until, dependencyCutoff: "2026-03-03T08:00:00Z", changeReceipts: document(row) }),
      { code: "change_receipts_window" });
  }
});

test("review ON5: combined JSON keeps the matched receipt PR URL", (t) => {
  const { cwd, commit } = gitFixture(t);
  commit("chore(deps): bump action from 1 to 2 (#12)");
  const options = { ...versionOptions, gitCwd: cwd, dependencyUpdates: true, itemUrlBase: repo, changeReceipts: document(row) };
  assert.equal(buildChangelogDocument(options).releases[0]?.dependencies?.[0]?.pr_url, row.url);
});

test("review ON8: flag conflicts take precedence over invalid receipt data", async (t) => {
  const { cwd, commit } = gitFixture(t);
  commit("chore(deps): bump action from 1 to 2 (#12)");
  const file = join(cwd, "duplicate.json");
  writeFileSync(file, JSON.stringify(document(row, row)));
  const root = join(cwd, ".agents", "pm");
  await runInit("receipts", { path: root }, { defaults: true, agentGuidance: "skip" });
  const { commands } = await activateChangelog();
  const output = join(cwd, "should-not-write.json");
  const expected = { code: "change_receipts_invalid", message: /Choose either receipt input or receipt export/ };
  await assert.rejects(cliTestSurface.main(["--pm-cwd", cwd, "--change-receipts", file, "--export-change-receipts", output]), expected);
  assert.throws(() => exportChangeReceipts(output, { ...versionOptions, gitCwd: cwd, changeReceipts: document(row, row) }), expected);
  for (const mode of ["generate", "export"]) {
    await assert.rejects(runRegisteredCommandForTest(commands, {
      command: `changelog ${mode}`, pmRoot: root, options: { "change-receipts": file, "export-change-receipts": output },
    }), expected);
  }
  assert.equal(existsSync(output), false);
});

test("review Git timestamp fallback is inclusive and unknown release keys stay invalid", (t) => {
  const { cwd, commit } = gitFixture(t);
  commit("chore(deps): bump action from 1 to 2 (#12)");
  const file = join(cwd, "receipts.json");
  const releaseWindows = [{ heading: version, since: mergedAt, sinceExclusive: true }];
  exportChangeReceipts(file, { ...versionOptions, gitCwd: cwd, releaseWindows, itemUrlBase: repo });
  const receipts = readChangeReceipts(file);
  assert.equal(receipts.changes[0]?.selection, undefined);
  assert.match(createChangelog({ ...versionOptions, releaseWindows, changeReceipts: receipts }).markdown, /Bump action/);
  assert.match(createChangelog({ ...versionOptions, releaseWindows, changeReceipts: document(row) }).markdown, /Bump action/);
  assert.equal(normalizeReleaseKey(""), "");
});

test("round 2 NF: Git-range receipts still respect explicit starts", async (t) => {
  const changeReceipts = document({ ...row, selection: "git-range" });
  for (const options of [{ since: "2026-03-04T00:00:00Z" }, {
    releaseWindows: [{ heading: version, since: "2026-03-04T00:00:00Z", sinceExclusive: true }],
  }]) {
    assert.throws(() => createChangelog({ ...versionOptions, ...options, changeReceipts }), { code: "change_receipts_window" });
  }
  const input = join(gitFixtureDirectory(t, "pm-receipts-start-"), "changes.json");
  writeFileSync(input, JSON.stringify(changeReceipts));
  writeFileSync(input + ".items", JSON.stringify({ items: [] }));
  await assert.rejects(cliTestSurface.main([
    "--version", version, "--since", "2026-03-04T00:00:00Z", "--input", input + ".items",
    "--change-receipts", input, "--stdout",
  ]), { code: "change_receipts_window" });
});

test("round 2 NM: both upper bounds apply to every receipt", () => {
  const until = mergedAt;
  const dependencyCutoff = "2026-03-05T00:00:00Z";
  for (const selection of [undefined, "git-range"] as const) {
    const changeReceipts = document({ ...row, mergedAt: "2026-03-04T00:00:00Z", selection });
    assert.throws(() => createChangelog({ ...versionOptions, until, dependencyCutoff, changeReceipts }), { code: "change_receipts_window" });
  }
});

test("round 2 NR and Na: disabling Git notes refuses receipt input before reading", async (t) => {
  const { cwd } = gitFixture(t);
  const input = join(cwd, "bad-receipt.json");
  writeFileSync(input, "{");
  const items = join(cwd, "items.json");
  writeFileSync(items, JSON.stringify({ items: [] }));
  const root = join(cwd, ".agents", "pm");
  await runInit("receipts", { path: root }, { defaults: true, agentGuidance: "skip" });
  const expected = { code: "change_receipts_invalid", message: /no-dependency-updates/ };
  assert.throws(() => writeChangelog({ ...versionOptions, output: join(cwd, "CHANGELOG.md"), dependencyUpdates: false, changeReceipts: document(row) }), expected);
  assert.throws(() => createChangelog({ ...versionOptions, dependencyUpdates: false, changeReceipts: document() }), expected);
  await assert.rejects(cliTestSurface.main([
    "--input", items, "--change-receipts", input, "--no-dependency-updates", "--stdout",
  ]), expected);
  const { commands } = await activateChangelog();
  for (const mode of ["generate", "export"]) {
    await assert.rejects(runRegisteredCommandForTest(commands, {
      command: `changelog ${mode}`, pmRoot: root, options: { "change-receipts": input, "no-dependency-updates": true },
    }), expected);
  }
});

test("round 2 NV: receipt export refuses history and range selectors before writing", async (t) => {
  const options = backportFixture(t, 11);
  const output = join(options.gitCwd, "receipt.json");
  writeFileSync(output, "previous");
  const expected = { code: "change_receipts_window" };
  assert.throws(() => exportChangeReceipts(output, options), expected);
  for (const flags of [["--all-release-tags"], ["--limit", "1"], ["--since-version", version]]) {
    await assert.rejects(cliTestSurface.main([
      "--pm-cwd", options.gitCwd, "--version", "1.1.0", "--no-verify-remote-release-tags", "--export-change-receipts", output, ...flags,
    ]), expected);
  }
  const { commands } = await activateChangelog();
  for (const flags of [{ "all-release-tags": true }, { limit: "1" }, { "since-version": version }]) {
    await assert.rejects(runRegisteredCommandForTest(commands, {
      command: "changelog generate", pmRoot: options.gitCwd, options: { "export-change-receipts": output, ...flags },
    }), expected);
  }
  assert.equal(readFileSync(output, "utf8"), "previous");
});

test("round 3: explicit dates bind every row and tag dates only bind rows not selected by Git", async (t) => {
  const { cwd, commit, tag } = gitFixture(t);
  commit("chore: base", "2026-03-01T00:00:00Z");
  tag("v1.1.0");
  commit("chore(deps): bump early action from 1 to 2 (#12)", "2026-03-02T00:00:00Z");
  commit("chore(deps): bump late action from 1 to 2 (#13)", "2026-03-09T00:00:00Z");
  commit("chore: release", mergedAt);
  tag("v1.2.0");
  const file = join(cwd, "receipts.json");
  captureTextStdout(t);
  const { commands } = await activateChangelog();
  const flags = ["--version", version, "--since-previous-tag", "--until-release-tag"];
  const cli = (...extra: string[]) => cliTestSurface.main(["--pm-cwd", cwd, "--no-verify-remote-release-tags", ...flags, "--export-change-receipts", file, ...extra]);
  const hosted = (mode: string, extra: Record<string, unknown>) => runRegisteredCommandForTest(commands, {
    command: `changelog ${mode}`, pmRoot: cwd,
    options: { "release-version": version, "since-previous-tag": true, "until-release-tag": true, "export-change-receipts": file, ...extra },
  });
  for (const run of [cli, () => hosted("generate", {}), () => hosted("export", {})]) {
    await run();
    assert.deepEqual(readChangeReceipts(file).changes.map(change => change.prNumber), [13, 12], "a commit dated after its tag stays");
  }
  const git = { ...versionOptions, gitCwd: cwd, dependencyUpdates: true, dependencySinceRef: "v1.1.0", dependencyUntilRef: "v1.2.0", since: "2026-03-01T00:00:00Z", until: mergedAt };
  const all = readChangeReceipts(file);
  assert.equal(createChangelog({ ...git, changeReceipts: all }).markdown, createChangelog(git).markdown);
  const start = "2026-03-03T00:00:00Z";
  for (const run of [() => cli("--since", start), () => hosted("generate", { since: start }), () => hosted("export", { since: start })]) {
    await run();
    assert.deepEqual(readChangeReceipts(file).changes.map(change => change.prNumber), [13], "an explicit start excludes the earlier commit");
  }
  const releaseWindows = [
    { heading: version, releaseTag: "v1.2.0", since: "2026-03-01T00:00:00Z", sinceExclusive: true, until: mergedAt },
    { heading: "1.1.0", releaseTag: "v1.1.0", until: "2026-03-01T00:00:00Z" },
  ];
  const older = document({ ...row, release: "1.1.0", mergedAt: "2026-02-20T00:00:00Z" });
  const history = { ...versionOptions, includeEmpty: true, releaseWindows, since: "2026-03-01T00:00:00Z" };
  assert.doesNotMatch(createChangelog({ ...history, changeReceipts: older }).markdown, /Bump action/, "a published release withholds the row instead of failing");
  assert.throws(() => createChangelog({ ...history, receiptSince: start, changeReceipts: older }), { code: "change_receipts_window" });
  const late = document({ ...row, mergedAt: "2026-03-09T00:00:00Z", selection: "git-range" });
  const early = document({ ...row, mergedAt: "2026-02-20T00:00:00Z", selection: "git-range" });
  const [current, previous] = releaseWindows as [typeof releaseWindows[0], typeof releaseWindows[1]];
  assert.match(createChangelog({ ...versionOptions, releaseWindows, changeReceipts: late }).markdown, /Bump action/);
  assert.match(createChangelog({ ...versionOptions, releaseWindows, changeReceipts: early }).markdown, /Bump action/);
  const respelled = [{ ...current, since: "2026-03-01T01:00:00.000+01:00" }, previous];
  assert.match(createChangelog({ ...versionOptions, releaseWindows: respelled, changeReceipts: early }).markdown, /Bump action/, "one instant may be spelled two ways");
  const edges: [NonNullable<GenerateChangelogOptions["releaseWindows"]>, ChangeReceiptDocument][] = [
    [[{ ...current, since: "2026-03-02T00:00:00Z" }, previous], early],
    [[current, { ...previous, trackerMilestone: true }], early],
    [[{ ...current, trackerMilestone: true }, previous], late],
    [[{ ...current, pending: true }, previous], late],
  ];
  for (const [windows, changeReceipts] of edges) {
    assert.throws(() => createChangelog({ ...versionOptions, releaseWindows: windows, changeReceipts }),
      { code: "change_receipts_window" }, "an edge no Git tag defines binds every row");
  }
  const items = join(cwd, "items.json");
  writeFileSync(items, JSON.stringify({ items: [] }));
  writeFileSync(file, JSON.stringify(document({ ...row, release: "Unreleased", mergedAt: "2026-03-09T00:00:00Z" })));
  const unreleased = (...extra: string[]) => cliTestSurface.main(["--pm-cwd", cwd, "--no-verify-remote-release-tags", "--all-release-tags", "--input", items, "--change-receipts", file, "--stdout", ...extra]);
  await unreleased();
  await assert.rejects(unreleased("--until", "2026-03-05T00:00:00Z"), { code: "change_receipts_window" });
  writeFileSync(file, "previous");
  assert.throws(() => exportChangeReceipts(file, { ...versionOptions, gitCwd: cwd, releaseWindows: [], suppressedPendingRelease: version }), { code: "change_receipts_window" });
  assert.equal(readFileSync(file, "utf8"), "previous");
});

test("round 2 Ng: single-release export never loads item sources", async (t) => {
  const { cwd, commit } = gitFixture(t);
  commit("chore(deps): bump action from 1 to 2 (#12)");
  const file = join(cwd, "receipts.json");
  captureTextStdout(t);
  await cliTestSurface.main([
    "--pm-cwd", cwd, "--version", version, "--export-change-receipts", file,
    "--input", join(cwd, "missing-items"), "--pm-bin", join(cwd, "missing-bin"),
    "--pm-arg=--pm-path", `--pm-arg=${join(cwd, "missing-tracker")}`,
  ]);
  assert.equal(readChangeReceipts(file).changes[0]?.release, version);
  const { commands } = await activateChangelog();
  for (const mode of ["generate", "export"]) {
    const result = await runRegisteredCommandForTest(commands, {
      command: `changelog ${mode}`, pmRoot: cwd, options: { "export-change-receipts": file, "release-version": version },
    });
    assert.deepEqual(result.result, { changes: 1 });
  }
});
