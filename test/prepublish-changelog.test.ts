import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { devNull } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { runCreate } from "@unbrained/pm-cli/sdk";
import { commitDatedFixture, fixtureGitIdentity, gitFixtureDirectory, initGitFixture, textGitFixture } from "./git-fixture.ts";
import { childEnvironment } from "./support/child-environment.ts";
import { initTrackerFixture } from "./support/tracker-fixture.ts";

const original = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
  scripts: Record<string, string>;
};

for (const renderer of ["checkout", "built"] as const) {
  test(`prepublishOnly with the ${renderer} renderer refuses stale prepared notes without writing`, async (t) => {
    const cwd = gitFixtureDirectory(t, "pm-changelog-prepublish-");
    const pmRoot = join(cwd, ".agents/pm");
    const output = join(cwd, "CHANGELOG.md");
    const env = {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      HOME: cwd,
      npm_config_loglevel: "silent",
      npm_config_userconfig: devNull,
      PM_GLOBAL_PATH: join(cwd, "global"),
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      ...fixtureGitIdentity,
    };
    const git = textGitFixture(cwd, env);
    const version = "2026.11.30";
    await initTrackerFixture("publication", pmRoot);
    initGitFixture(cwd);
    commitDatedFixture(cwd, env, "2026-11-29T12:00:00Z", "Previous release");
    git("tag", "v2026.11.29");
    await runCreate({
      title: "Current prepared notes", type: "Task", status: "closed", release: version,
      closeReason: "Implemented the delivery", completedAt: "2026-11-30T09:00:00Z", createMode: "progressive",
    }, { path: pmRoot, author: "publication-test" });
    git("add", ".agents/pm");
    commitDatedFixture(cwd, env, "2026-11-30T10:00:00Z", "Record the prepared delivery");

    // Keep the real lifecycle chain and change only the unrelated quality gates in the fixture.
    const releaseCheck = original.scripts["release:check"].split(" && ").find((step) => step === "npm run changelog:check");
    assert.ok(releaseCheck, "release:check must retain the ordinary changelog gate");
    writeFileSync(join(cwd, "package.json"), JSON.stringify({
      name: "publication-fixture", type: "module", version,
      scripts: { ...original.scripts, "release:check": releaseCheck },
    }));
    symlinkSync(resolve("node_modules"), join(cwd, "node_modules"), "junction");
    if (renderer === "checkout") {
      symlinkSync(resolve("scripts"), join(cwd, "scripts"), "junction");
    } else {
      mkdirSync(join(cwd, "scripts"));
      symlinkSync(resolve("dist"), join(cwd, "dist"), "junction");
      const wrapper = readFileSync("scripts/project-changelog.ts", "utf8");
      writeFileSync(join(cwd, "scripts/project-changelog.ts"), wrapper.replace("../src/cli.ts", "../dist/cli.js"));
    }

    const manager = process.env.npm_config_user_agent?.startsWith("bun/") ? "bun" : "npm";
    const executable = manager === "npm" && process.platform === "win32" ? "npm.cmd" : manager;
    /** Run the fixture manifest through the selected package manager. */
    const run = (script: string, ...args: string[]) => spawnSync(executable, ["run", script, ...args], {
      cwd, env: childEnvironment(env), encoding: "utf8", shell: executable === "npm.cmd",
    });
    const generated = run("changelog:full");
    assert.equal(generated.status, 0, generated.stdout + generated.stderr);
    const refreshed = readFileSync(output);
    assert.match(refreshed.toString(), /^## 2026\.11\.30 - 2026-11-30\s+### Other\s+- Current prepared notes/m);
    assert.equal(git("tag", "--list"), "v2026.11.29");
    const stale = refreshed.toString().replace("Current prepared notes", "Stale prepared notes");
    writeFileSync(output, stale);
    const advisory = run("changelog:check");
    assert.equal(advisory.status, 0, advisory.stderr);
    assert.match(advisory.stderr, /pending_only.*untagged version 2026\.11\.30/);
    assert.equal(readFileSync(output, "utf8"), stale);

    const refused = run("prepublishOnly");
    assert.equal(readFileSync(output, "utf8"), stale);
    assert.equal(refused.status, 1, refused.stdout + refused.stderr);
    assert.match(refused.stderr, /pending_only[\s\S]*Changelog is out of date/);

    // Bun forwards script arguments directly, while npm consumes its own delimiter.
    const args = manager === "npm" ? ["--", "--json"] : ["--json"];
    const strict = run("changelog:check:release", ...args);
    assert.equal(strict.status, 1, strict.stderr);
    const receipt = JSON.parse(strict.stdout) as { changed: boolean; classification: string };
    assert.equal(receipt.changed, true);
    assert.notEqual(receipt.classification, "pending_only");
    assert.equal(readFileSync(output, "utf8"), stale);

    assert.equal(run("changelog:full").status, 0);
    assert.deepEqual(readFileSync(output), refreshed);
    const accepted = run("prepublishOnly");
    assert.equal(accepted.status, 0, accepted.stdout + accepted.stderr);
    assert.match(accepted.stderr, /Changelog is up to date/);
    assert.deepEqual(readFileSync(output), refreshed);
  });
}
