import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { childEnvironment } from "./support/child-environment.ts";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { decode } from "@toon-format/toon";
import { runInit } from "@unbrained/pm-cli/sdk";
import { diagnoseCheckDrift, classifyCheckDrift, isEntryReorder } from "../src/check-drift.ts";
import { createUnifiedDiff } from "../src/diff.ts";
import { writeChangelog } from "../src/generator.ts";
import { fixtureEnvironment, initGitFixture, removeGitFixture } from "./git-fixture.ts";

const childEnv = { ...process.env, PM_TELEMETRY_DISABLED: "1", PM_SENTRY_DISABLED: "1" };
const release = { items: [], version: "1.2.0", includeEmpty: true, dependencyUpdates: false };

/** Start in a plain directory so the SDK and installed host also exercise non-Git consumers. */
function fixture(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), "pm-check-eol-"));
  t.after(() => removeGitFixture(cwd));
  return { cwd, output: join(cwd, "CHANGELOG.md") };
}

test("standalone file checks accept a real autocrlf checkout in replace and prepend modes", (t) => {
  const { cwd, output } = fixture(t);
  const lf = writeChangelog({ ...release, output }).markdown;
  initGitFixture(cwd);
  const env = { ...fixtureEnvironment(), GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: "1", GIT_ATTR_NOSYSTEM: "1" };
  const git = (...args: string[]) => execFileSync("git", args, { cwd, env: childEnvironment(env), stdio: "pipe" });
  git("config", "core.autocrlf", "true");
  git("config", "core.attributesFile", devNull);
  git("add", "CHANGELOG.md");
  rmSync(output);
  git("checkout-index", "--force", "--", "CHANGELOG.md");
  const checkout = readFileSync(output, "utf8");
  assert.equal(checkout, lf.replaceAll("\n", "\r\n"));
  for (const mode of ["replace", "prepend"]) for (const check of ["--check", "--check-pending"]) {
    const result = spawnSync(process.execPath, [resolve("dist/cli.js"), "--stdin", "--version", release.version,
      "--include-empty", "--no-dependency-updates", "--mode", mode, check, "--json"], { cwd, env: childEnvironment(childEnv), input: "[]", encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    const receipt = JSON.parse(result.stdout);
    assert.equal(receipt.changed, false);
    assert.equal(receipt.classification, undefined);
    assert.doesNotMatch(result.stderr, /Drift classification|^@@|^--- /m);
    assert.equal(readFileSync(output, "utf8"), checkout);
  }
});

test("a real edit in a CRLF file fails and the CLI diff contains only that edit", (t) => {
  const { cwd, output } = fixture(t);
  const current = writeChangelog({ ...release, output }).markdown;
  const edited = current.replace("# Changelog", "# Former title").replaceAll("\n", "\r\n");
  writeFileSync(output, edited);
  const result = spawnSync(process.execPath, [resolve("dist/cli.js"), "--stdin", "--version", release.version,
    "--include-empty", "--no-dependency-updates", "--check", "--json"], { cwd, env: childEnvironment(childEnv), input: "[]", encoding: "utf8" });
  assert.equal(result.status, 1);
  assert.equal(JSON.parse(result.stdout).classification, "tracker_changed");
  assert.deepEqual(result.stderr.split("\n").filter(line => /^[+-](?![+-])/.test(line)), ["-# Former title", "+# Changelog"]);
  assert.doesNotMatch(result.stderr, /\r/);
  assert.equal(readFileSync(output, "utf8"), edited);
  assert.equal(createUnifiedDiff(current, edited).text, createUnifiedDiff(current, edited.replaceAll("\r\n", "\n")).text);
  assert.equal(createUnifiedDiff(current, current.replaceAll("\n", "\r\n")).text, "");
  assert.notEqual(createUnifiedDiff("a\rb\n", "ab\n").text, "");
});

test("SDK checks compare both sides of mixed endings and retain pending-only drift", (t) => {
  const { output } = fixture(t);
  const title = "Changelog\r\n\r\nRelease notes";
  const options = { ...release, title, output };
  const generated = writeChangelog(options).markdown;
  assert.ok(generated.startsWith("# " + title));
  const canonical = generated.replaceAll("\r\n", "\n");
  // Every possible newline convention in this small file, including mixed input.
  const lines = canonical.trimEnd().split("\n");
  for (let mask = 0; mask < 2 ** lines.length; mask++) {
    const text = lines.map((line, i) => line + (mask & 2 ** i ? "\r\n" : "\n")).join("");
    writeFileSync(output, text);
    const result = writeChangelog({ ...options, checkPending: true });
    assert.equal(result.changed, false);
    assert.equal(result.action, "unchanged");
    assert.equal(readFileSync(output, "utf8"), text);
  }
  const pending = canonical.replace("## 1.2.0", "## Unreleased\n\n- Pending.\n\n## 1.2.0").replaceAll("\n", "\r\n");
  writeFileSync(output, pending);
  assert.equal(writeChangelog({ ...options, check: true }).classification, "pending_only");
  assert.equal(writeChangelog({ ...options, checkPending: true }).changed, true);
  const drift = canonical.replace("Release notes", "Release\r notes");
  writeFileSync(output, drift);
  assert.equal(writeChangelog({ ...options, check: true }).changed, true);
});

test("mutable milestone replacement keeps the checkout line ending through preview, write and check", (t) => {
  const { output } = fixture(t);
  const options = { output, mode: "replace" as const, groupBy: "milestone" as const,
    items: [{ id: "delivery", title: "Current delivery", milestone: "Sprint 1", status: "closed" }] };
  const clean = writeChangelog(options).markdown;
  assert.match(clean, /^## Sprint 1$/m);
  writeFileSync(output, "# Changelog");
  const withoutEnding = writeChangelog(options);
  assert.equal(withoutEnding.action, "replaced");
  assert.equal(withoutEnding.markdown, clean);
  for (const ending of ["\r\n", "\r", "\n"]) {
    const expected = clean.replaceAll("\n", ending);
    const before = expected.replace("Current delivery", "Stale delivery");
    writeFileSync(output, before);
    const preview = writeChangelog({ ...options, checkPending: true });
    assert.equal(preview.changed, true);
    assert.deepEqual(readFileSync(output), Buffer.from(before));
    assert.deepEqual(writeChangelog(options), preview);
    assert.deepEqual(readFileSync(output), Buffer.from(expected));
    for (const check of [{ check: true }, { checkPending: true }]) {
      const result = writeChangelog({ ...options, ...check });
      assert.equal(result.changed, false);
      assert.equal(result.markdown, expected);
    }
  }
});

test("CRLF preserves historical rendering matches and reorder explanations", () => {
  const before = "## 1.2.0\n\n- Alpha\n- Beta\n";
  const after = before.replace("- Alpha\n- Beta", "- Beta\n- Alpha");
  const revisions = { current: "2", previous: "1" };
  for (const [committed, previous] of [[before.replaceAll("\n", "\r\n"), before], [before, before.replaceAll("\n", "\r\n")]]) {
    assert.equal(isEntryReorder(committed, previous), false);
    assert.equal(isEntryReorder(committed, after), true);
    assert.equal(classifyCheckDrift(committed, after, () => previous, revisions), "reorder_only");
    assert.deepEqual(diagnoseCheckDrift(committed, after, "2", [{ version: "1", changedIn: "2", render: () => previous }]),
      { classification: "rendering_changed", comparedVersion: "1", changedIn: "2" });
    diagnoseCheckDrift(committed, previous, "2", [{ version: "1", changedIn: "2",
      render: () => assert.fail("identical content must skip historical comparisons") }]);
  }
});

test("installed pm host accepts CRLF-only file checks in JSON and TOON", async (t) => {
  const { cwd, output } = fixture(t);
  const root = join(cwd, ".agents/pm");
  await runInit("eol", { path: root }, { defaults: true, agentGuidance: "skip" });
  const installed = join(root, "extensions/pm-changelog");
  mkdirSync(installed, { recursive: true });
  for (const file of ["dist", "package.json", "manifest.json"]) cpSync(resolve(file), join(installed, file), { recursive: true });
  symlinkSync(resolve("node_modules"), join(installed, "node_modules"), "junction");
  const checkout = writeChangelog({ ...release, output }).markdown.replaceAll("\n", "\r\n");
  writeFileSync(output, checkout);
  for (const json of [false, true]) {
    const result = spawnSync(process.execPath, [resolve("node_modules/@unbrained/pm-cli/dist/cli.js"), "--pm-path", root,
      ...(json ? ["--json"] : []), "changelog", "generate", "--output", output, "--release-version", release.version,
      "--include-empty", "--no-dependency-updates", "--check"], { cwd, env: childEnvironment(childEnv), encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    const receipt = (json ? JSON.parse(result.stdout) : decode(result.stdout)) as { changed: boolean; classification?: string };
    assert.equal(receipt.changed, false);
    assert.equal(receipt.classification, undefined);
    assert.doesNotMatch(result.stderr, /Drift classification/);
    assert.equal(readFileSync(output, "utf8"), checkout);
  }
});
