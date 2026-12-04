import assert from "node:assert/strict";
import { once } from "node:events";
import { globSync, readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript5";
import { childEnvironment, execFileSync, spawn, spawnSync } from "./support/child-process.ts";

test("fixture child processes use the shared telemetry opt-outs", () => {
  const rawImports: string[] = [];
  for (const file of globSync("test/**/*.{ts,js,mjs,cjs}")) {
    if (file.replaceAll("\\", "/") === "test/support/child-process.ts") continue;
    const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest);
    for (const node of source.statements) {
      if (!ts.isImportDeclaration(node) || !ts.isStringLiteral(node.moduleSpecifier)
        || !["child_process", "node:child_process"].includes(node.moduleSpecifier.text)) continue;
      if (node.importClause?.isTypeOnly) continue;
      // The packed probe is copied out of the checkout and only forwards the
      // already isolated environment from its launcher.
      if (file.replaceAll("\\", "/") === "test/fixtures/contract-projection-consumer.ts") continue;
      rawImports.push(file);
    }
  }
  assert.deepEqual(rawImports, []);
});

test("each fixture launcher overrides enabled telemetry and preserves a restricted env", async () => {
  const env = {
    PM_TELEMETRY_DISABLED: "0",
    pm_telemetry_disabled: "0",
    PM_SENTRY_DISABLED: "0",
    pm_sentry_disabled: "0",
    FIXTURE_MARKER: "preserved",
  };
  const expected = { PM_TELEMETRY_DISABLED: "1", PM_SENTRY_DISABLED: "1", FIXTURE_MARKER: "preserved" };
  assert.deepEqual(childEnvironment(env), expected);
  const options = { env, encoding: "utf8" } as const;
  const args = ["-e", 'console.log(JSON.stringify(Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(?:PM_TELEMETRY_DISABLED|PM_SENTRY_DISABLED|FIXTURE_MARKER)$/i.test(key)))))'];
  assert.deepEqual(JSON.parse(execFileSync(process.execPath, args, options)), expected);
  const sync = spawnSync(process.execPath, args, options);
  assert.equal(sync.status, 0, sync.stderr);
  assert.deepEqual(JSON.parse(sync.stdout), expected);
  const child = spawn(process.execPath, args, { env });
  let stdout = "";
  child.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
  const [status] = await once(child, "close");
  assert.equal(status, 0);
  assert.deepEqual(JSON.parse(stdout), expected);
  assert.equal(env.PM_TELEMETRY_DISABLED, "0");
  assert.equal(env.PM_SENTRY_DISABLED, "0");
});
