import { packProofArgs, pinnedProofHost, proofPackFiles } from "./packed-proof-fixture.ts";
/** Prove quick Bun project installation and bunx execution of this exact packed build. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { reportAcceptanceCancellation, runCommand, withAcceptanceTeardown, scaledBudget, ACCEPTANCE_CHILD_BUDGET_MS } from "./acceptance-process.ts";

const repository = resolve(import.meta.dirname, "..");
const scratch = mkdtempSync(join(tmpdir(), "pm-bun-smoke-"));
const env = { ...process.env, NPM_CONFIG_USERCONFIG: devNull, npm_config_userconfig: devNull,
  DO_NOT_TRACK: "1", BUN_INSTALL_CACHE_DIR: join(scratch, "cache") };
/** Keep every external command bounded and preserve its exit-status assertion. */
async function run(command: string, args: string[], cwd = scratch): Promise<string> {
  const result = await runCommand(command, args, { cwd, env, timeoutMs: scaledBudget(ACCEPTANCE_CHILD_BUDGET_MS) });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}
await withAcceptanceTeardown(async () => {
  const ephemeral = mkdtempSync(join(tmpdir(), "pm-bunx-smoke-"));
  await withAcceptanceTeardown(async () => {
    const packed = proofPackFiles(await run("npm", packProofArgs(scratch), repository));
    const archive = join(scratch, packed[0].filename);
    writeFileSync(join(scratch, "package.json"), JSON.stringify({ private: true, type: "module" }));
    await run("bun", ["add", "--ignore-scripts", archive, `@unbrained/pm-cli@${pinnedProofHost(repository)}`]);
    assert.match(await run("bun", [join(scratch, "node_modules/pm-changelog/dist/cli.js"), "--help"]), /pm-changelog/);
    assert.match(await run("bun", ["x", "--bun", "--package", archive, "pm-changelog", "--help"], ephemeral), /pm-changelog/);
  }, () => rmSync(ephemeral, { recursive: true, force: true }));
}, () => rmSync(scratch, { recursive: true, force: true })).then(
  () => console.log("Bun packed project install and bunx help passed"), reportAcceptanceCancellation,
);
