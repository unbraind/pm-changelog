import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { devNull } from "node:os";
import { join } from "node:path";
import { normalizeLineEndings } from "../src/line-endings.ts";

/** Match authored LF seams while keeping the original checkout bytes for restoration. */
export function readProofSource(path: string) {
  const original = readFileSync(path);
  return { original, source: normalizeLineEndings(original.toString("utf8")) };
}

/** Restore and verify the bytes in the actual mutation workspace before cleanup. */
export function restoreProofSource(path: string, original: Buffer): string {
  writeFileSync(path, original);
  const restored = readFileSync(path);
  assert.ok(restored.equals(original), "Proof restoration changed the original file bytes");
  return createHash("sha256").update(restored).digest("hex");
}

/** Treat an absent optional Bun executable as a Node-only proof environment. */
export function proofHasBun(env: NodeJS.ProcessEnv): boolean {
  const result = spawnSync("bun", ["--version"], { env, encoding: "utf8", timeout: 10_000 });
  if ((result.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
    assert.notEqual(env.PM_TEST_REQUIRE_BUN, "1", "This proof environment requires Bun");
    return false;
  }
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  return true;
}

/** Keep OS launcher variables and isolate proof children from credentials and telemetry. */
export function proofEnvironment(home: string): NodeJS.ProcessEnv {
  // Git for Windows requires a regular file when GIT_CONFIG_GLOBAL is set.
  const gitConfig = join(home, "empty-gitconfig");
  writeFileSync(gitConfig, "");
  return {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    ComSpec: process.env.ComSpec,
    PATHEXT: process.env.PATHEXT,
    NODE_OPTIONS: process.env.NODE_OPTIONS,
    PM_TEST_TIME_SCALE: process.env.PM_TEST_TIME_SCALE,
    PM_TEST_REQUIRE_BUN: process.env.PM_TEST_REQUIRE_BUN,
    npm_execpath: process.env.npm_execpath,
    TEMP: process.env.TEMP,
    TMP: process.env.TMP,
    HOME: home,
    USERPROFILE: home,
    APPDATA: home,
    LOCALAPPDATA: home,
    NPM_CONFIG_USERCONFIG: devNull,
    GIT_CONFIG_GLOBAL: gitConfig,
    GIT_CONFIG_NOSYSTEM: "1",
    DO_NOT_TRACK: "1",
    PM_TELEMETRY_DISABLED: "1",
    PM_SENTRY_DISABLED: "1",
  };
}
