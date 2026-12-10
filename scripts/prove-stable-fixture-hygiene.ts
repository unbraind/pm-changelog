/** Reject stale packed code and redirected fixture commands using disposable copies. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { scaledBudget } from "./acceptance-process.ts";
import { proofEnvironment, readProofSource, restoreProofSource } from "./proof-workspace.ts";

import { isMainInvocation } from "./main-invocation.ts";
import { applyProofTarget } from "./proof-targets.ts";

/** Literal targets shared by the standalone proof and PR CI. */
export const stableFixtureMutations = [
    { name: "inherited-repository-location", path: "test/git-fixture.ts", from: "Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_(DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|COMMON_DIR|NAMESPACE|PREFIX)$/i.test(key)))", to: "process.env", args: ["--test", "--test-concurrency=2", "test/git-fixture.test.ts"], failure: /ERR_ASSERTION/ },
    { name: "redirected-alias-check", path: "test/git-fixture.ts", from: '{ cwd: directory, env, encoding: "utf8" }', to: '{ cwd: directory, encoding: "utf8" }', args: ["--test", "--test-concurrency=2", "test/git-fixture.test.ts"], failure: /ERR_ASSERTION/ },
    { name: "redirected-alias-write", path: "test/git-fixture.ts", from: '{ cwd: directory, env, stdio: "pipe" }', to: '{ cwd: directory, stdio: "pipe" }', args: ["--test", "--test-concurrency=2", "test/git-fixture.test.ts"], failure: /ERR_ASSERTION/ },
    { name: "stale-packed-dist", path: "scripts/packed-proof-fixture.ts", from: '  run("npm", ["run", "build"], repository);\n', to: "", args: ["scripts/accept-stable-review.ts"], failure: /stale-packed-code/ },
];

/** Run the behavioral reverts only on direct invocation. */
function main(): void {
  const selectedMutation = process.argv[2];
  let tested = false;
  const scratch = mkdtempSync(join(tmpdir(), "pm-stable-hygiene-proof-"));
  try {
    for (const file of ["src", "scripts", "test", "dist", "docs", "README.md", "CHANGELOG.md", "package.json", "manifest.json", "tsconfig.json"]) {
      cpSync(resolve(file), join(scratch, file), { recursive: true });
    }
    symlinkSync(resolve("node_modules"), join(scratch, "node_modules"), "junction");
    const env = proofEnvironment(scratch);
    for (const mutation of stableFixtureMutations) {
      if (selectedMutation !== undefined && selectedMutation !== mutation.name) continue;
      tested = true;
      const file = join(scratch, mutation.path);
      const { original, source } = readProofSource(file);
      assert.ok(source.includes(mutation.from), mutation.name);
      /** Poison only the disposable emitted CLI; rebuilding must remove this failure. */
      const run = () => {
        if (mutation.name === "stale-packed-dist") writeFileSync(join(scratch, "dist/cli.js"), 'throw new Error("stale-packed-code");\n');
        return spawnSync(process.execPath, mutation.name === "stale-packed-dist" ? [...mutation.args, scratch] : mutation.args, { cwd: scratch, env, encoding: "utf8", timeout: scaledBudget(300000), maxBuffer: 8 * 1024 * 1024 });
      };
      const fixed = run();
      assert.equal(fixed.status, 0, fixed.error?.message ?? fixed.stdout + fixed.stderr);
      let restored_sha256: string;
      try {
        writeFileSync(file, applyProofTarget(source, mutation, mutation.name));
        const reverted = run();
        assert.equal(reverted.status, 1, reverted.error?.message ?? reverted.stdout + reverted.stderr);
        assert.match(reverted.stdout + reverted.stderr, mutation.failure);
      } finally { restored_sha256 = restoreProofSource(file, original); }
      const restored = run();
      assert.equal(restored.status, 0, restored.error?.message ?? restored.stdout + restored.stderr);
      console.log(JSON.stringify({ mutation: mutation.name, fixed_pass: true, reverted_fail: true, restored_pass: true, restored_sha256 }));
      if (mutation.name === "stale-packed-dist") console.log(restored.stdout.trim());
    }
    assert.ok(tested, "No fixture hygiene proof matched the selected mutation");
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}

if (isMainInvocation(process.argv, import.meta.url)) main();
