import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { writeChangelog } from "../../src/generator.ts";
import type { WriteChangelogOptions } from "../../src/types.ts";

/** Assert preview, write and subsequent check agree on the exact bytes. */
export function assertWriterConverges(options: WriteChangelogOptions & { output: string }, expected: string): void {
  assert.equal(writeChangelog({ ...options, checkPending: true }).markdown, expected);
  assert.equal(writeChangelog(options).markdown, expected);
  assert.equal(readFileSync(options.output, "utf8"), expected);
  assert.equal(writeChangelog({ ...options, check: true }).changed, false);
}

/** Prove the preview is read-only and the writer produces the same result. */
export function assertPreviewMatchesWrite(options: WriteChangelogOptions & { output: string }, before: string, expected: string): void {
  writeFileSync(options.output, before);
  const preview = writeChangelog({ ...options, checkPending: true });
  assert.equal(readFileSync(options.output, "utf8"), before);
  assert.deepEqual(writeChangelog(options), preview);
  assert.equal(readFileSync(options.output, "utf8"), expected);
}
