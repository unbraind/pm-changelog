import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { runCreate, runInit } from "@unbrained/pm-cli/sdk";
import { createChangelog, writeChangelog, type ChangelogReleaseWindow } from "../src/index.ts";
import { fixtureEnvironment, initGitFixture, removeGitFixture } from "./git-fixture.ts";
import { childEnvironment } from "./support/child-environment.ts";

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
  const git = (...args: string[]) => execFileSync("git", args, { cwd, env: childEnvironment(env), stdio: "pipe" });
  writeFileSync(manifest, JSON.stringify({ version }));
  git("add", ".agents/pm", "package.json");
  const timestamp = "2026-12-04T12:00:00Z";
  execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false",
    "commit", "-m", "Prepare release"], { cwd, env: childEnvironment({ ...env, GIT_AUTHOR_DATE: timestamp, GIT_COMMITTER_DATE: timestamp }), stdio: "pipe" });

  const cli = (flags: string[], dateFromVersion = true, includeEmpty = true) => spawnSync(process.execPath, [resolve("dist/cli.js"),
    "--pm-root", ".agents/pm", "--mode=replace", "--output=CHANGELOG.md", "--all-release-tags",
    "--release-version-from-package", "--respect-item-release", "--dependency-updates",
    "--item-ref-style=toon", "--item-url-base", linkBase, ...(dateFromVersion ? ["--date-from-version"] : []),
    ...(includeEmpty ? ["--include-empty"] : []), ...flags,
  ], { cwd, env: childEnvironment(env), encoding: "utf8" });
  const full = (flags: string[] = []) => {
    const written = cli(flags);
    assert.equal(written.status, 0, written.stderr);
    return readFileSync(output, "utf8");
  };

  const withoutTag = full();
  assert.ok(withoutTag.includes(versionHeading));
  const untilFlag = "--until=2026-12-02";
  rmSync(output);
  assert.match(full([untilFlag]), /^## 2026\.12\.3 - 2026-12-02$/mu,
    "an explicit upper bound replaces the version date in the no-tag render");
  git("-c", "tag.gpgsign=false", "tag", "v" + version);
  rmSync(output);
  const published = full();
  assert.ok(published.includes(tagHeading));
  assert.ok(published.includes(url));
  assert.equal(published.replace(tagHeading, versionHeading), withoutTag);

  writeFileSync(manifest, JSON.stringify({ version: "2026.12.5" }));
  const withPrepared = full();
  writeFileSync(manifest, JSON.stringify({ version }));
  const referenceInput = join(cwd, "reference-input.json");
  const definition = "[release guide]: https://example.invalid/original";
  // A custom label renders a Markdown reference and its definition inside the
  // real tagged section. Change the destination without editing the use.
  writeFileSync(referenceInput, JSON.stringify([{ id: "reference-delivery", title: "Ship the guide", type: "Task",
    status: "closed", release: version, tags: [`Docs\n\n[release guide]\n\n${definition}`] }]));
  const referenceFlags = [`--input=${referenceInput}`, "--section-by=label"];
  rmSync(output);
  const referenceMarkdown = full(referenceFlags);
  assert.ok(referenceMarkdown.includes(`[release guide]\n\n${definition}`), referenceMarkdown);
  const referenceControl = cli([...referenceFlags, "--check-pending"]);
  assert.equal(referenceControl.status, 0, referenceControl.stderr);
  const failure = [1, "tracker_changed"] as const;
  const clean = [0, undefined] as const;
  const pending = [0, "pending_only"] as const;
  const cases = [
    { edit: "heading suffix", markdown: published.replace(tagHeading, tagHeading + " (edited)"), check: failure, strict: failure },
    { edit: "date changed", markdown: published.replace("2026-12-04", "2026-12-01"), check: failure, strict: failure },
    { edit: "date removed", markdown: published.replace(tagHeading, "## " + version), check: failure, strict: failure },
    { edit: "body bullet replaced", markdown: published.replace("Delivered the change", "Edited released bullet"), check: failure, strict: failure },
    { edit: "link definition changed", markdown: referenceMarkdown.replace(definition, definition.replace("/original", "/edited")),
      flags: referenceFlags, check: failure, strict: failure },
    { edit: "version changed", markdown: published.replace(version, "2026.12.2"), check: failure, strict: failure },
    { edit: "Unreleased only", markdown: published.replace(tagHeading, "## Unreleased\n\n- Pending notes\n\n" + tagHeading),
      check: pending, strict: failure },
    { edit: "prepared untagged section", markdown: withPrepared.replace("No changes.", "Stale prepared notes"),
      version: "2026.12.5", check: pending, strict: failure },
    { edit: "tag-date heading", markdown: published, check: clean, strict: clean },
    { edit: "version-date heading", markdown: withoutTag, check: clean, strict: clean },
    { edit: "version-date heading without the fallback option", markdown: withoutTag, dateFromVersion: false, check: failure, strict: failure },
    { edit: "version-date heading with a different explicit no-tag date", markdown: withoutTag, flags: [untilFlag],
      check: failure, strict: failure },
    { edit: "tag now renders no section", markdown: published, flags: ["--status=open"], includeEmpty: false, check: failure, strict: failure },
    { edit: "version-date heading with edited notes", markdown: withoutTag.replace("Delivered the change", "Edited released bullet"),
      check: failure, strict: failure },
  ];
  for (const row of cases) {
    await t.test(row.edit, () => {
      writeFileSync(manifest, JSON.stringify({ version: row.version ?? version }));
      writeFileSync(output, row.markdown);
      for (const [flag, expected] of [["--check", row.check], ["--check-pending", row.strict]] as const) {
        const result = cli([flag, "--json", ...row.flags ?? []], row.dateFromVersion, row.includeEmpty);
        assert.equal(result.status, expected[0], `${flag}\n${result.stderr}`);
        const receipt = JSON.parse(result.stdout);
        assert.equal(receipt.classification, expected[1], flag);
        assert.equal(receipt.changed, expected[0] !== 0, flag);
        assert.equal(readFileSync(output, "utf8"), row.markdown, `${flag} is read-only`);
      }
    });
  }

  await t.test("SDK tag evidence does not depend on window array shape or timestamps", () => {
    const base = { version, date: "2026-12-04", gitCwd: cwd, output, dependencyUpdates: false,
      items: [{ id: "tagged-sdk-delivery", status: "closed", title: "SDK release note", release: version }] };
    const releaseTag = "v" + version;
    const window: ChangelogReleaseWindow = { heading: tagHeading.slice(3), releaseTag };
    for (const options of [
      { ...base, releaseWindows: [], dependencyUntilRef: releaseTag },
      { ...base, releaseWindows: [window] },
      { ...base, releaseWindows: [{ ...window, trackerMilestone: true as const }] },
    ]) {
      const current = createChangelog(options).markdown;
      assert.match(current, /SDK release note/u);
      const edited = current.replace("SDK release note", "Edited SDK release note");
      writeFileSync(output, edited);
      const milestone = options.releaseWindows[0]?.trackerMilestone === true;
      for (const flag of [{ check: true }, { checkPending: true }]) {
        assert.equal(writeChangelog({ ...options, ...flag }).changed, !milestone);
        assert.equal(readFileSync(output, "utf8"), edited);
      }
    }
  });
});
