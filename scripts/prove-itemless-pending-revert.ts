/** Prove stable itemless defaults and the extraction guard reject behavioral reverts in a disposable copy. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { normalizeLineEndings } from "../src/line-endings.ts";
import { isMainInvocation } from "./main-invocation.ts";
import { newProofDirectory, readProofSource, stageProofWorkspace } from "./proof-workspace.ts";

/** The shared seam for mutating committed-heading retention and its rendering profile. */
export const committedHeadingLookup = 'return findMarkdownHeadings(markdown, "##", renderingVersion).some((match) => {';

const itemlessPendingMutations = [
  { name: "default-disabled", file: "generator.ts", from: "if (options.dependencyUpdates !== false && options.gitCwd)", to: "if (options.dependencyUpdates && options.gitCwd)", pattern: "itemless pending default|single pending fallback", failures: 3, tests: 3 },
  { name: "tag-retention-removed", file: "generator.ts", from: committedHeadingLookup, to: 'return findMarkdownHeadings(markdown, "##", renderingVersion).some((match) => { return false;', pattern: "tagged single and all-window|SDK committed|CLI uses custom", failures: 6, tests: 6 },
  { name: "history-rewritten", file: "generator.ts", from: "if (!tag) return false;", to: "return true;", pattern: "tagged itemless history|tagged default rejects", failures: 5, tests: 5 },
  { name: "generic-subjects-restored", file: "generator.ts", from: "const parsed = parseDependencyCommitForRendering(line.trim(), renderingVersion);", to: "const parsed = parseDependencyCommitForRendering(line.trim(), renderingVersion) ?? { subject: line.trim(), description: line.trim(), prNumber: undefined };", pattern: "docs, a Dependabot-shaped merge", failures: 1, tests: 1 },
  { name: "merges-restored", file: "generator.ts", from: '["log", "--format=%s", "--no-merges"]', to: '["log", "--format=%s"]', pattern: "docs, a Dependabot-shaped merge", failures: 1, tests: 1 },
  { name: "empty-subject-hash-restored", file: "generator.ts", from: '["log", "--format=%s", "--no-merges"]', to: '["log", "--format=%h%x00%s", "--no-merges"]', extraFrom: "const parsed = parseDependencyCommitForRendering(line.trim(), renderingVersion);", extraTo: 'const subject = line.slice(line.indexOf("\\0") + 1).trim() || `Commit ${line.slice(0, line.indexOf("\\0"))}`; const parsed = parseDependencyCommitForRendering(subject, renderingVersion) ?? { subject, description: subject, prNumber: undefined };', pattern: "^empty subjects", failures: 1, tests: 1 },
  { name: "generate-output-path-removed", file: "extension.ts", from: '\n          ...releaseOutputOptions(ctx, dependencyUpdates, releaseContext, untilOption),', to: '\n          ...releaseOutputOptions(ctx, dependencyUpdates, releaseContext, untilOption),\n          changelogPath: "CHANGELOG.md",', pattern: "generate and export retain itemless", testFile: "extension.test.ts", failures: 1, tests: 1 },
  { name: "export-output-path-removed", file: "extension.ts", from: '\n        ...releaseOutputOptions(ctx, dependencyUpdates, releaseContext, untilOption),', to: '\n        ...releaseOutputOptions(ctx, dependencyUpdates, releaseContext, untilOption),\n        changelogPath: "CHANGELOG.md",', pattern: "generate and export retain itemless", testFile: "extension.test.ts", failures: 1, tests: 1 },
  { name: "cli-output-path-unresolved", file: "cli.ts", from: 'changelogPath: options.stdout && !options.checkPreview ? "CHANGELOG.md" : resolve(options.output),', to: 'changelogPath: options.stdout && !options.checkPreview ? "CHANGELOG.md" : options.output,', pattern: "even when --pm-cwd", failures: 1, tests: 1 },
  { name: "full-history-refusal-restored", file: "cli.ts", from: "if (!fullFileHistory && !requestedReleaseSuppressed(generationOptions)) assertRequestedRelease(generationOptions);", to: "if (!requestedReleaseSuppressed(generationOptions)) assertRequestedRelease(generationOptions);", pattern: "^full-file history", failures: 2, tests: 2 },
  { name: "extension-full-history-refusal-restored", file: "extension.ts", from: "if (!fullFileHistory && !requestedReleaseSuppressed(generationOptions)) {", to: "if (!requestedReleaseSuppressed(generationOptions)) {", pattern: "generate and export retain itemless", testFile: "extension.test.ts", failures: 1, tests: 1 },
  { name: "preview-skips-projected-release", file: "cli.ts", from: "&& !projectedOutput && options.limit", to: "&& options.limit", pattern: "^check-preview still validates", failures: 1, tests: 1 },
  { name: "extension-preview-skips-projected-release", file: "extension.ts", from: "&& !projectedOutput", to: "", pattern: "generate and export retain itemless", testFile: "extension.test.ts", failures: 1, tests: 1 },
  { name: "requested-release-guard-removed", file: "cli.ts", from: "if (!fullFileHistory && !requestedReleaseSuppressed(generationOptions)) assertRequestedRelease(generationOptions);", to: "if (false) assertRequestedRelease(generationOptions);", pattern: "^no pending commits", failures: 1, tests: 1 },
];

/** Reject stale or ambiguous single replacements before starting behavioral proof runs. */
export function assertItemlessMutationTargets(readSource: (file: string) => string): void {
  for (const mutation of itemlessPendingMutations) {
    const source = normalizeLineEndings(readSource(mutation.file));
    for (const field of ["from", "extraFrom"] as const) {
      const target = mutation[field];
      if (target === undefined) continue;
      const matches = source.split(target).length - 1;
      assert.equal(matches, 1, `${mutation.name} ${field} in src/${mutation.file}: expected exactly one match, found ${matches}`);
    }
  }
}

/** Run fixed, mutated, and restored controls in a disposable workspace. */
function main(): void {
  const scratch = newProofDirectory("pm-itemless-revert-");
  try {
    stageProofWorkspace(scratch, ["src", "package.json", "manifest.json"], ["itemless-pending.test.ts", "extension.test.ts", "git-fixture.ts"]);
    /** Execute real-git regressions without printing scratch paths or inherited environment. */
    const run = (pattern: string, testFile = "itemless-pending.test.ts") => spawnSync(process.execPath, ["--test", `--test-name-pattern=${pattern}`, `test/${testFile}`], {
      cwd: scratch, encoding: "utf8", timeout: 300000, env: { PATH: process.env.PATH, DO_NOT_TRACK: "1", PM_TELEMETRY_DISABLED: "1", PM_SENTRY_DISABLED: "1", TZ: "UTC" },
    });
    assertItemlessMutationTargets((file) => readFileSync(join(scratch, "src", file), "utf8"));
    for (const mutation of itemlessPendingMutations) {
      const file = join(scratch, "src", mutation.file);
      const { original, source } = readProofSource(file);
      const testFile = "testFile" in mutation ? mutation.testFile : undefined;
      const fixed = run(mutation.pattern, testFile);
      assert.equal(fixed.status, 0, fixed.stdout + fixed.stderr);
      assert.match(fixed.stdout, new RegExp(`tests ${mutation.tests}\\b`));
      assert.match(fixed.stdout, new RegExp(`pass ${mutation.tests}\\b`));
      assert.match(fixed.stdout, /skipped 0\b/);
      let changed = source.replace(mutation.from, mutation.to);
      if (mutation.extraFrom !== undefined && mutation.extraTo !== undefined) {
        changed = changed.replace(mutation.extraFrom, mutation.extraTo);
      }
      writeFileSync(file, changed);
      const reverted = run(mutation.pattern, testFile);
      assert.equal(reverted.status, 1, reverted.stdout + reverted.stderr);
      assert.match(reverted.stdout + reverted.stderr, mutation.file === "extension.ts" ? /MISSING_REQUESTED_RELEASE/ : /AssertionError|ERR_ASSERTION/);
      assert.match(reverted.stdout, new RegExp(`fail ${mutation.failures}\\b`));
      assert.match(reverted.stdout, new RegExp(`pass ${mutation.tests - mutation.failures}\\b`));
      assert.match(reverted.stdout, /skipped 0\b/);
      writeFileSync(file, original);
      const restored = run(mutation.pattern, testFile);
      assert.equal(restored.status, 0, restored.stdout + restored.stderr);
      assert.match(restored.stdout, new RegExp(`pass ${mutation.tests}\\b`));
      assert.match(restored.stdout, /skipped 0\b/);
      console.log(JSON.stringify({ mutation: mutation.name, source: mutation.file, fixed_pass: mutation.tests, reverted_fail: mutation.failures, restored_pass: mutation.tests, disposable_copy: true }));
    }
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}

if (isMainInvocation(process.argv, import.meta.url)) main();
