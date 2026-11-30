import { readFileSync, writeFileSync } from "node:fs";
import { devNull } from "node:os";
import { join } from "node:path";
import { normalizeLineEndings } from "../src/line-endings.ts";

/** Match authored LF seams while keeping the original checkout bytes for restoration. */
export function readProofSource(path: string) {
  const original = readFileSync(path, "utf8");
  return { original, source: normalizeLineEndings(original) };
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
