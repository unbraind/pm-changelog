import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { runCreate, runInit } from "@unbrained/pm-cli/sdk";
import { fixtureEnvironment, initGitFixture, removeGitFixture } from "./git-fixture.ts";

test("tag-based file checks verify released bytes without checking pending notes by default", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "pm-check-tagged-"));
  t.after(() => removeGitFixture(cwd));
  const pmRoot = join(cwd, ".agents/pm");
  const output = join(cwd, "CHANGELOG.md");
  const manifest = join(cwd, "package.json");
  const version = "2026.12.3";
  const versionHeading = "## 2026.12.3 - 2026-12-03";
  const tagHeading = "## 2026.12.3 - 2026-12-04";
  const linkBase = "https://github.com/example/project/blob/main/.agents/pm";
  const url = `${linkBase}/tasks/tagged-delivery.toon`;
  const env = fixtureEnvironment();
  await runInit("tagged", { path: pmRoot }, { defaults: true, agentGuidance: "skip" });
  await runCreate({ id: "tagged-delivery", title: "Delivered the change", type: "Task", status: "closed",
    closeReason: "Shipped the change", completedAt: "2026-12-03T09:00:00Z", createMode: "progressive" }, { path: pmRoot });
  initGitFixture(cwd, ["-b", "main"]);
  const git = (...args: string[]) => execFileSync("git", args, { cwd, env, stdio: "pipe" });
  writeFileSync(manifest, JSON.stringify({ version }));
  git("add", ".agents/pm", "package.json");
  const timestamp = "2026-12-04T12:00:00Z";
  execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false",
    "commit", "-m", "Prepare release"], { cwd, env: { ...env, GIT_AUTHOR_DATE: timestamp, GIT_COMMITTER_DATE: timestamp }, stdio: "pipe" });

  const cli = (flags: string[], dateFromVersion = true) => spawnSync(process.execPath, [resolve("dist/cli.js"),
    "--pm-root", ".agents/pm", "--mode=replace", "--output=CHANGELOG.md", "--all-release-tags",
    "--release-version-from-package", "--respect-item-release", "--include-empty", "--dependency-updates",
    "--item-ref-style=toon", "--item-url-base", linkBase, ...(dateFromVersion ? ["--date-from-version"] : []), ...flags,
  ], { cwd, env, encoding: "utf8" });
  const full = () => {
    const written = cli([]);
    assert.equal(written.status, 0, written.stderr);
    return readFileSync(output, "utf8");
  };

  const withoutTag = full();
  assert.ok(withoutTag.includes(versionHeading));
  git("-c", "tag.gpgsign=false", "tag", "v" + version);
  rmSync(output);
  const published = full();
  assert.ok(published.includes(tagHeading));
  assert.ok(published.includes(url));
  assert.equal(published.replace(tagHeading, versionHeading), withoutTag);

  writeFileSync(manifest, JSON.stringify({ version: "2026.12.5" }));
  const withPrepared = full();
  writeFileSync(manifest, JSON.stringify({ version }));
  const failure = [1, "tracker_changed"] as const;
  const clean = [0, undefined] as const;
  const pending = [0, "pending_only"] as const;
  const cases = [
    { edit: "heading suffix", markdown: published.replace(tagHeading, tagHeading + " (edited)"), check: failure, strict: failure },
    { edit: "date changed", markdown: published.replace("2026-12-04", "2026-12-01"), check: failure, strict: failure },
    { edit: "date removed", markdown: published.replace(tagHeading, "## " + version), check: failure, strict: failure },
    { edit: "body bullet replaced", markdown: published.replace("Delivered the change", "Edited released bullet"), check: failure, strict: failure },
    { edit: "link definition changed", markdown: published.replace(`(${url})`, "[delivery]") + "\n[delivery]: " + url + "-edited\n",
      check: failure, strict: failure },
    { edit: "version changed", markdown: published.replace(version, "2026.12.2"), check: failure, strict: failure },
    { edit: "Unreleased only", markdown: published.replace(tagHeading, "## Unreleased\n\n- Pending notes\n\n" + tagHeading),
      check: pending, strict: failure },
    { edit: "prepared untagged section", markdown: withPrepared.replace("No changes.", "Stale prepared notes"),
      version: "2026.12.5", check: pending, strict: failure },
    { edit: "tag-date heading", markdown: published, check: clean, strict: clean },
    { edit: "version-date heading", markdown: withoutTag, check: clean, strict: clean },
    { edit: "version-date heading without the fallback option", markdown: withoutTag, dateFromVersion: false, check: failure, strict: failure },
    { edit: "version-date heading with edited notes", markdown: withoutTag.replace("Delivered the change", "Edited released bullet"),
      check: failure, strict: failure },
  ];
  for (const row of cases) {
    await t.test(row.edit, () => {
      writeFileSync(manifest, JSON.stringify({ version: row.version ?? version }));
      writeFileSync(output, row.markdown);
      for (const [flag, expected] of [["--check", row.check], ["--check-pending", row.strict]] as const) {
        const result = cli([flag, "--json"], row.dateFromVersion);
        assert.equal(result.status, expected[0], `${flag}\n${result.stderr}`);
        const receipt = JSON.parse(result.stdout);
        assert.equal(receipt.classification, expected[1], flag);
        assert.equal(receipt.changed, expected[0] !== 0, flag);
        assert.equal(readFileSync(output, "utf8"), row.markdown, `${flag} is read-only`);
      }
    });
  }
});
