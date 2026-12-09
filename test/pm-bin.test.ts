import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { readPmItems } from "../src/generator.ts";
import { removeGitFixture } from "./git-fixture.ts";
import { childEnvironment } from "./support/child-environment.ts";

const changelog = resolve("dist/cli.js");
const pm = resolve("node_modules/@unbrained/pm-cli/dist/cli.js");

/** Allocate an isolated launcher cwd with separate PM global state and no Git metadata. */
function fixture(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), "pm launcher & workspace-"));
  t.after(() => removeGitFixture(cwd));
  const pmRoot = join(cwd, ".agents", "pm");
  const env = childEnvironment({ ...process.env, PM_AUTHOR: "fixture", PM_PATH: pmRoot, PM_GLOBAL_PATH: join(cwd, "global") });
  return {
    cwd,
    /** Run the pinned PM against the disposable non-Git tracker. */
    runPm(args: string[]) {
      return execFileSync(process.execPath, [pm, ...args], { cwd, env: childEnvironment(env), stdio: "pipe" });
    },
    /** Exercise the source reader measured by the release coverage gate. */
    read(bin: string) {
      return readPmItems({ pmBin: bin, cwd, env: childEnvironment(env) });
    },
    /** Invoke the built standalone CLI from outside the launcher's working directory. */
    run(bin: string, args: string[] = []) {
      return spawnSync(process.execPath, [changelog, "--pm-cwd", cwd, "--pm-bin", bin, "--stdout", ...args], {
        env: childEnvironment(env), encoding: "utf8", timeout: 30_000,
      });
    },
  };
}

/** Assert a launch refusal names the exact supplied entry. */
function refusalForEntry(f: ReturnType<typeof fixture>, entry: string) {
  const result = f.run(entry);
  assert.equal(result.status, 1, result.stderr);
  assert.ok(result.stderr.includes(JSON.stringify(entry)), result.stderr);
  return result;
}

test("explicit --pm-bin keeps native execution and launches non-executable .js, .mjs, and .cjs entries", (t) => {
  const f = fixture(t);
  f.runPm(["init", "--yes", "--agent-guidance", "skip"]);
  f.runPm(["create", "--id", "pm-launch", "--type", "Task", "--title", "Explicit PM launch", "--status", "closed", "--close-reason", "Fixture delivered", "--create-mode", "progressive"]);
  const native = f.run(process.execPath, ["--pm-arg", pm]);
  assert.equal(native.status, 0, native.stderr);
  assert.match(native.stdout, /Explicit PM launch \(pm-launch\)/);

  const installed = f.run(pm);
  assert.equal(installed.status, 0, installed.stderr);
  assert.equal(installed.stdout, native.stdout);

  for (const extension of ["js", "mjs", "cjs"]) {
    const entry = `pm wrapper & args.${extension}`;
    writeFileSync(join(f.cwd, entry), `
const { spawnSync } = process.getBuiltinModule("node:child_process");
const result = spawnSync(process.execPath, [${JSON.stringify(pm)}, ...process.argv.slice(2)], { stdio: "inherit" });
process.exit(result.status ?? 1);
`, { mode: 0o600 });
    const result = f.run(entry);
    assert.equal(result.status, 0, `${entry}: ${result.stderr}`);
    assert.equal(result.stdout, native.stdout);
  }
});

test("explicit --pm-bin refuses Windows .cmd and .bat shims with an actionable diagnostic", (t) => {
  const f = fixture(t);
  for (const extension of ["cmd", "BAT"]) {
    const entry = `pm wrapper.${extension}`;
    const marker = join(f.cwd, "shim-ran");
    writeFileSync(join(f.cwd, entry), "@echo off\r\necho ran>shim-ran\r\nexit /b 0\r\n");
    const result = refusalForEntry(f, entry);
    assert.match(result.stderr, /Windows \.cmd and \.bat shims are not supported/);
    assert.match(result.stderr, /native executable or a \.js, \.mjs, or \.cjs entry.*@unbrained\/pm-cli\/dist\/cli\.js/);
    assert.throws(() => f.read(entry), { message: result.stderr.trim() });
    assert.equal(existsSync(marker), false);
  }
});

test("explicit --pm-bin diagnoses missing and unsupported paths by name", (t) => {
  const f = fixture(t);
  mkdirSync(join(f.cwd, "directory.mjs"));
  writeFileSync(join(f.cwd, "not executable.txt"), "not a PM program\n", { mode: 0o600 });
  for (const entry of ["missing.exe", "missing.js", "directory.mjs", "./not executable.txt"]) {
    const result = refusalForEntry(f, entry);
    assert.match(result.stderr, /Use a native executable or a \.js, \.mjs, or \.cjs entry/);
    assert.throws(() => f.read(entry), { message: result.stderr.trim() });
  }
});
