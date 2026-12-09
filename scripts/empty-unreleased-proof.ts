import { writeFileSync } from "node:fs";
import assert from "node:assert/strict";

/** A source-owned mutation and the expected real-tracker assertion failures. */
export interface EmptyUnreleasedMutation { name: string; from: string; to: string; failures: number }

/** Derive the exact seam from the generator being tested; missing/ambiguous
 * source is a proof failure, never an unreported skipped mutation. */
export function emptyUnreleasedMutation(source: string, name: string): EmptyUnreleasedMutation {
  const definitions: Record<string, { seam: RegExp; to: string; failures: number }> = {
    "restore-empty-Unreleased-visibility": { seam: /^ *\|\| \(options\.includeEmpty[^\r\n]+$/gm, to: "    || options.includeEmpty);", failures: 8 },
    "revert-prepend-cleanup": { seam: /^  return trimmed === "" \|\| trimmed === "No changes\.";$/gm, to: "  return false;", failures: 2 },
    "drop-nonempty-Unreleased": { seam: /^ *const candidateSections = selectCandidateSections\(sections, options, renderingVersion\);$/gm, to: '  const candidateSections = selectCandidateSections(sections, options, renderingVersion).filter((section) => normalizeReleaseHeadingKey(section.heading) !== "unreleased");', failures: 2 },
    "drop-dependency-only-sections": { seam: /^ *\|\| \(section\.dependencyCommits\?\.length \?\? 0\) > 0$/gm, to: "    || false", failures: 2 },
  };
  assert.ok(Object.hasOwn(definitions, name), `Unknown proof mutation: ${name}`);
  const definition = definitions[name]!;
  const matches = [...source.matchAll(definition.seam)];
  assert.equal(matches.length, 1, `Missing or ambiguous generator seam for ${name}`);
  return { name, from: matches[0]![0], to: definition.to, failures: definition.failures };
}

/** Apply one empty-section mutation and require the precise regression failure count. */
export function assertEmptySectionRevert(
  file: string, fixed: string, mutation: ReturnType<typeof emptyUnreleasedMutation>,
  run: () => { status: number | null; stdout: string; stderr: string },
  expectedFailures = mutation.failures,
): string {
  writeFileSync(file, fixed.replace(mutation.from, mutation.to));
  const reverted = run();
  assert.equal(reverted.status, 1, reverted.stdout + reverted.stderr);
  assert.match(reverted.stdout, new RegExp(`# fail ${expectedFailures}\\b`));
  return reverted.stdout;
}
