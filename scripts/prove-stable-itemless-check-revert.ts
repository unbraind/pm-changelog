import { newProofDirectory, readProofSource, stageProofWorkspace } from "./proof-workspace.ts";
/** Verify tag-stability regressions reject behavioral reverts in a disposable copy. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { isMainInvocation } from "./main-invocation.ts";
import { applyProofTarget } from "./proof-targets.ts";

/** Literal targets shared by the standalone proof and PR CI. */
export const stableItemlessMutations = [
    { name: "empty-unreleased-restored", path: "src/generator.ts", from: "|| (options.includeEmpty && (RENDERING_PROFILES[renderingVersion].emptyUnreleased || sectionVersionKey(section.heading) !== undefined))", to: "|| options.includeEmpty", failures: 2 },
    { name: "v-only-discovery-restored", path: "src/release-context.ts", from: 'pattern ?? "*"', to: 'pattern ?? "v*"', failures: 1 },
    { name: "duplicate-windows-restored", path: "src/release-context.ts", from: "if (seen.has(key)) return false;", to: "if (seen.has(key)) return true;", failures: 1 },
    { name: "same-instant-counter-order-removed", path: "src/release-context.ts", from: "// Same instant: a same-day successor must precede its base release.\n    return compareSameInstantTagNames(a.name, b.name);", to: "// Same instant: a same-day successor must precede its base release.\n    return compareTagNames(a.name, b.name);", failures: 1 },
    { name: "diagnostics-without-dependencies", path: "src/generator.ts", from: "const sections = buildEnrichedSections(afterItemRelease, options);", to: "const sections = buildSections(afterItemRelease, options);", failures: 1, tests: 1, pattern: "^dependency-only Unreleased" },
    { name: "item-list-without-dependencies", path: "src/generator.ts", from: "return selectChangelogSections(options).visibleSections.flatMap((section) => section.items);", to: "return limitSections(selectCandidateSections(buildSections(filterItems(options), options), options), options).flatMap((section) => section.items);", failures: 1, tests: 1, pattern: "^dependency-only Unreleased" },
];

/** Run the behavioral reverts only on direct invocation. */
function main(): void {
  const scratch = newProofDirectory("pm-stable-revert-");
  try {
    stageProofWorkspace(scratch, ["src", "package.json"], ["stable-itemless-check.test.ts", "git-fixture.ts"]);
    /** Run only the stability property and visibility regressions with isolated Git identity. */
    const run = (pattern = "^property:|^empty Unreleased") => spawnSync(process.execPath, ["--test", "--test-reporter=tap", "--test-concurrency=2", `--test-name-pattern=${pattern}`, "test/stable-itemless-check.test.ts"], {
      cwd: scratch, encoding: "utf8", timeout: 180000,
      env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", DO_NOT_TRACK: "1", PM_TELEMETRY_DISABLED: "1", PM_SENTRY_DISABLED: "1" },
    });
    for (const mutation of stableItemlessMutations) {
      const file = join(scratch, mutation.path);
      const { source: fixed, original } = readProofSource(file);
      const pattern = "pattern" in mutation ? mutation.pattern : undefined;
      const tests = "tests" in mutation ? mutation.tests : 2;
      const control = run(pattern);
      assert.equal(control.status, 0, control.stdout + control.stderr);
      const passes = new RegExp(`# pass ${tests}\\b`);
      assert.match(control.stdout, passes);
      try {
        writeFileSync(file, applyProofTarget(fixed, mutation, mutation.name));
        const reverted = run(pattern);
        assert.equal(reverted.status, 1, reverted.stdout + reverted.stderr);
        assert.match(reverted.stdout, new RegExp(`fail ${mutation.failures}\\b`));
        assert.match(reverted.stdout, /ERR_ASSERTION|AssertionError/);
      } finally { writeFileSync(file, original); }
      const restored = run(pattern);
      assert.equal(restored.status, 0, restored.stdout + restored.stderr);
      assert.match(restored.stdout, passes);
      console.log(JSON.stringify({ mutation: mutation.name, fixed_pass: tests, reverted_fail: mutation.failures, restored_pass: tests }));
    }
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}

if (isMainInvocation(process.argv, import.meta.url)) main();
