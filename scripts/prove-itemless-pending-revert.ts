/** Prove stable itemless defaults and the extraction guard reject behavioral reverts in a disposable copy. */
import assert from "node:assert/strict";
import { withTeardownSync } from "../src/teardown.ts";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { applyProofTarget, assertProofTargets, type ReadProofTarget } from "./proof-targets.ts";
import { isMainInvocation } from "./main-invocation.ts";
import { readProofSource, stageProofWorkspace, withProofDirectory } from "./proof-workspace.ts";

/** The shared seam for mutating committed-heading retention and its rendering profile. */
export const committedHeadingLookup = 'return findMarkdownHeadings(markdown, "##", renderingVersion).some((match) => {';

/** Literal targets shared by the standalone proof and PR CI. */
export const itemlessPendingMutations = [
  { name: "default-disabled", path: "src/generator.ts", from: "if (options.dependencyUpdates !== false && options.gitCwd)", to: "if (options.dependencyUpdates && options.gitCwd)", pattern: "itemless pending default|single pending fallback", failures: 3, tests: 3 },
  { name: "tag-retention-removed", path: "src/generator.ts", from: committedHeadingLookup, to: 'return findMarkdownHeadings(markdown, "##", renderingVersion).some((match) => { return false;', pattern: "tagged single and all-window|SDK committed|CLI uses custom", failures: 6, tests: 6 },
  { name: "history-rewritten", path: "src/generator.ts", from: "if (!tag) return false;", to: "return true;", pattern: "tagged itemless history|tagged default rejects", failures: 5, tests: 5 },
  { name: "generic-subjects-restored", path: "src/generator.ts", from: "const parsed = parseDependencyCommitForRendering(subject, renderingVersion);", to: "const parsed = parseDependencyCommitForRendering(subject, renderingVersion) ?? { subject, description: subject, prNumber: undefined };", pattern: "docs, a Dependabot-shaped merge", failures: 1, tests: 1 },
  { name: "merges-restored", path: "src/generator.ts", from: '"%s"}`, "--no-merges"];', to: '"%s"}`];', pattern: "docs, a Dependabot-shaped merge", failures: 1, tests: 1 },
  { name: "empty-subject-hash-restored", path: "src/generator.ts", from: '`--format=${dedupe ? `%T${DEPENDENCY_FIELD}%P${DEPENDENCY_FIELD}%s` : "%s"}`', to: '`--format=${dedupe ? `%T${DEPENDENCY_FIELD}%P${DEPENDENCY_FIELD}%h%x00%s` : "%h%x00%s"}`', extraFrom: "const parsed = parseDependencyCommitForRendering(subject, renderingVersion);", extraTo: 'const hashed = subject.slice(subject.indexOf("\\0") + 1).trim() || `Commit ${subject.slice(0, subject.indexOf("\\0"))}`; const parsed = parseDependencyCommitForRendering(hashed, renderingVersion) ?? { subject: hashed, description: hashed, prNumber: undefined };', pattern: "^empty subjects", failures: 1, tests: 1 },
  { name: "generate-output-path-removed", path: "src/extension.ts", from: "withChangelogHistory(generationOptions, ctx.options, explicitOutput);", to: "withChangelogHistory(generationOptions, ctx.options, undefined);", pattern: "generate and export retain itemless", testFile: "extension.test.ts", failures: 1, tests: 1 },
  { name: "export-output-path-removed", path: "src/extension.ts", from: "withChangelogHistory(generationOptions, ctx.options, outputPath);", to: "withChangelogHistory(generationOptions, ctx.options, undefined);", pattern: "generate and export retain itemless", testFile: "extension.test.ts", failures: 1, tests: 1 },
  { name: "cli-output-path-unresolved", path: "src/cli.ts", from: "options.explicitOutput && (!options.stdout || filePreview || projectedOutput) ? outputPath : undefined;", to: "options.explicitOutput && (!options.stdout || filePreview || projectedOutput) ? options.output : undefined;", pattern: "even when --pm-cwd", failures: 1, tests: 1 },
  { name: "full-history-refusal-restored", path: "src/cli.ts", from: "if (!fullFileHistory && !requestedReleaseSuppressed(generationOptions)) assertRequestedRelease(generationOptions, !projectedOutput && (!options.stdout || filePreview));", to: "if (!requestedReleaseSuppressed(generationOptions)) assertRequestedRelease(generationOptions, !projectedOutput && (!options.stdout || filePreview));", pattern: "^full-file history", failures: 2, tests: 2 },
  { name: "extension-full-history-refusal-restored", path: "src/extension.ts", from: "if (!fullFileHistory && !requestedReleaseSuppressed(generationOptions)) {", to: "if (!requestedReleaseSuppressed(generationOptions)) {", pattern: "generate and export retain itemless", testFile: "extension.test.ts", failures: 1, tests: 1 },
  { name: "preview-skips-projected-release", path: "src/cli.ts", from: "options.allReleaseTags && !projectedOutput", to: "options.allReleaseTags", pattern: "^check-preview still validates", failures: 1, tests: 1 },
  { name: "extension-preview-skips-projected-release", path: "src/extension.ts", from: "&& !projectedOutput", to: "", pattern: "generate and export retain itemless", testFile: "extension.test.ts", failures: 1, tests: 1 },
  { name: "requested-release-guard-removed", path: "src/cli.ts", from: "if (!fullFileHistory && !requestedReleaseSuppressed(generationOptions)) assertRequestedRelease(generationOptions, !projectedOutput && (!options.stdout || filePreview));", to: "if (false) assertRequestedRelease(generationOptions, !projectedOutput && (!options.stdout || filePreview));", pattern: "^no pending commits", failures: 1, tests: 1 },
];

/** Reject stale or ambiguous single replacements before starting behavioral proof runs. */
export function assertItemlessMutationTargets(readSource: ReadProofTarget): void {
  assertProofTargets(readSource, itemlessPendingMutations);
}

/** Run fixed, mutated, and restored controls in a disposable workspace. */
function main(): void {
  withProofDirectory("pm-itemless-revert-", (scratch) => {
    stageProofWorkspace(scratch, ["src", "package.json", "manifest.json"], ["itemless-pending.test.ts", "extension.test.ts", "git-fixture.ts"]);
    /** Execute real-git regressions without printing scratch paths or inherited environment. */
    const run = (pattern: string, testFile = "itemless-pending.test.ts") => spawnSync(process.execPath, ["--test", `--test-name-pattern=${pattern}`, `test/${testFile}`], {
      cwd: scratch, encoding: "utf8", timeout: 300000, env: { PATH: process.env.PATH, DO_NOT_TRACK: "1", PM_TELEMETRY_DISABLED: "1", PM_SENTRY_DISABLED: "1", TZ: "UTC" },
    });
    assertItemlessMutationTargets((file) => readFileSync(join(scratch, file), "utf8"));
    for (const mutation of itemlessPendingMutations) {
      const file = join(scratch, mutation.path);
      const { original, source } = readProofSource(file);
      const testFile = "testFile" in mutation ? mutation.testFile : undefined;
      const fixed = run(mutation.pattern, testFile);
      assert.equal(fixed.status, 0, fixed.stdout + fixed.stderr);
      assert.match(fixed.stdout, new RegExp(`tests ${mutation.tests}\\b`));
      assert.match(fixed.stdout, new RegExp(`pass ${mutation.tests}\\b`));
      assert.match(fixed.stdout, /skipped 0\b/);
      withTeardownSync(() => {
        writeFileSync(file, applyProofTarget(source, mutation, mutation.name));
        const reverted = run(mutation.pattern, testFile);
        assert.equal(reverted.status, 1, reverted.stdout + reverted.stderr);
        assert.match(reverted.stdout + reverted.stderr, mutation.path === "src/extension.ts" ? /MISSING_REQUESTED_RELEASE/ : /AssertionError|ERR_ASSERTION/);
        assert.match(reverted.stdout, new RegExp(`fail ${mutation.failures}\\b`));
        assert.match(reverted.stdout, new RegExp(`pass ${mutation.tests - mutation.failures}\\b`));
        assert.match(reverted.stdout, /skipped 0\b/);
      }, () => writeFileSync(file, original));
      const restored = run(mutation.pattern, testFile);
      assert.equal(restored.status, 0, restored.stdout + restored.stderr);
      assert.match(restored.stdout, new RegExp(`pass ${mutation.tests}\\b`));
      assert.match(restored.stdout, /skipped 0\b/);
      console.log(JSON.stringify({ mutation: mutation.name, source: mutation.path.slice(4), fixed_pass: mutation.tests, reverted_fail: mutation.failures, restored_pass: mutation.tests, disposable_copy: true }));
    }
  });
}

if (isMainInvocation(process.argv, import.meta.url)) main();
