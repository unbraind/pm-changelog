/** Launch the shared verifier, which accepts date pins written by Daily Release. */
import { resolve } from "node:path";

import { main } from "pm-ops/release-changelog-date";

import { isMainInvocation } from "./main-invocation.ts";

export * from "pm-ops/release-changelog-date";

/**
 * Verify and report when the launcher is the process entry point.
 *
 * @param argv - The process argv to judge.
 * @param moduleUrl - The launcher's module URL.
 * @param root - Repository root to verify.
 * @param today - Today's UTC date as YYYY-MM-DD.
 * @returns True when the verifier ran.
 */
export function runIfMain(argv: readonly string[], moduleUrl: string, root: string, today: string): boolean {
  if (!isMainInvocation(argv, moduleUrl)) return false;
  main(root, today);
  return true;
}

runIfMain(process.argv, import.meta.url, resolve(import.meta.dirname, ".."), new Date().toISOString().slice(0, 10));
