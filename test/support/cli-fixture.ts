import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { TestContext } from "node:test";
import { activateExtensionForTest, decodeToon, runRegisteredCommandForTest } from "@unbrained/pm-cli/sdk/testing";
import { childEnvironment } from "./child-environment.ts";

/** Capture in-process writes without dropping their order or chunk boundaries. */
export function captureStdout(t: TestContext): string[] {
  const writes: string[] = [];
  t.mock.method(process.stdout, "write", (chunk: string | Uint8Array) => {
    writes.push(String(chunk));
    return true;
  });
  return writes;
}

/** Execute the real bundled CLI or host with telemetry disabled. */
export function runNodeFixture(args: string[], cwd: string, env: NodeJS.ProcessEnv, maxBuffer?: number) {
  return spawnSync(process.execPath, args, { cwd, env: childEnvironment(env), encoding: "utf8", maxBuffer });
}

/** Read the requested wire format without transforming the returned report. */
export function decodeReport(output: string, json: boolean): unknown {
  return json ? JSON.parse(output) : decodeToon(output);
}

/** Run both public report entrypoints for the same tracker. */
export function reportEntrypoints(root: string, command: string): string[][] {
  return [
    [resolve("dist/cli.js"), command, "--pm-root", root],
    [resolve("node_modules/@unbrained/pm-cli/dist/cli.js"), "--path", root, "changelog", command],
  ];
}

/** Execute a report and fail with its own diagnostic if it did not complete. */
export function readReportFixture(
  args: string[], cwd: string, env: NodeJS.ProcessEnv, json: boolean, maxBuffer?: number,
): unknown {
  const result = runNodeFixture(args, cwd, env, maxBuffer);
  assert.equal(result.status, 0, result.stderr);
  return decodeReport(result.stdout, json);
}

/** Activate the changelog extension with its normal set of host capabilities. */
export function activateChangelogFixture(extension: Parameters<typeof activateExtensionForTest>[0]) {
  return activateExtensionForTest(extension, { name: "pm-changelog", capabilities: ["commands", "schema", "importers", "renderers"] });
}

/** Invoke a real registered command and decode its output without subprocess transport. */
export async function readRegisteredReport(
  commands: Parameters<typeof runRegisteredCommandForTest>[0],
  request: Parameters<typeof runRegisteredCommandForTest>[1], json: boolean,
): Promise<unknown> {
  const result = await runRegisteredCommandForTest(commands, request);
  return decodeReport((result.result as { output: string }).output, json);
}

/** Keep Git unreachable and global extensions isolated for owned report tests. */
export function noGitEnvironment(cwd: string, inherited: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const bin = join(cwd, "bin");
  mkdirSync(bin);
  return {
    ...inherited,
    PATH: bin,
    DO_NOT_TRACK: "1",
    PM_GLOBAL_PATH: join(cwd, "global"),
    GIT_CEILING_DIRECTORIES: dirname(cwd),
  };
}

/** Temporarily capture JSON output while preserving the original process streams and status. */
export function captureCliDiagnostics() {
  const stdout = process.stdout.write, stderr = process.stderr.write, exitCode = process.exitCode;
  let captured = "";
  process.stdout.write = ((chunk: string | Uint8Array) => { captured += chunk.toString(); return true; }) as typeof process.stdout.write;
  process.stderr.write = (() => true) as typeof process.stderr.write;
  return {
    /** Read output accumulated since the last reset. */
    text: () => captured,
    /** Reset just the current capture. */
    reset: () => { captured = ""; },
    /** Restore process-wide state even when a test fails. */
    restore: () => {
      process.stdout.write = stdout;
      process.stderr.write = stderr;
      process.exitCode = exitCode;
    },
  };
}

/** Decode the live host receipt only after asserting a clean, non-writing check. */
export function unchangedHostReceipt(result: { status: number | null; stdout: string; stderr: string }, json: boolean) {
  assert.equal(result.status, 0, result.stderr);
  const receipt = decodeReport(result.stdout, json) as { changed: boolean; classification?: string };
  assert.equal(receipt.changed, false);
  return receipt;
}

/** Record the console diagnostics used by in-process CLI tests. */
export function captureConsoleErrors(t: TestContext, errors: string[]): void {
  t.mock.method(console, "error", (...values: unknown[]) => {
    errors.push(values.map(String).join(" "));
  });
}

/** Capture text writes while allowing other stream overloads to reach Node. */
export function captureTextStdout(t: TestContext): string[] {
  const writes: string[] = [];
  const original = process.stdout.write.bind(process.stdout);
  t.mock.method(process.stdout, "write", (...args: Parameters<typeof process.stdout.write>) => {
    if (typeof args[0] !== "string") return original(...args);
    writes.push(args[0]);
    return true;
  });
  return writes;
}

/** Initialize the real CLI fixture with the caller's original init flags. */
export function initializeHostFixture(pm: string, cwd: string, env: NodeJS.ProcessEnv, flags: string[]): void {
  const result = runNodeFixture([pm, "init", ...flags], cwd, env);
  assert.equal(result.status, 0, result.stderr);
}

/** Read milestone Markdown through the registered host generator. */
export async function hostedMilestoneMarkdown(
  commands: Parameters<typeof runRegisteredCommandForTest>[0], pmRoot: string, status?: string,
): Promise<unknown> {
  const { result } = await runRegisteredCommandForTest(commands, {
    command: "changelog generate", pmRoot, options: { milestones: true, stdout: true, ...(status ? { status } : {}) },
  });
  assert.ok(result && typeof result === "object" && "changelog" in result);
  return result.changelog;
}
