import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs, { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join, resolve, sep } from "node:path";
import test from "node:test";
import { PmCliError } from "@unbrained/pm-cli/sdk";
import { runRegisteredCommandForTest } from "@unbrained/pm-cli/sdk/testing";
import { cliTestSurface } from "../src/cli.ts";
import { createChangelog, writeChangelog } from "../src/generator.ts";
import { childEnvironment } from "./support/child-environment.ts";
import { activateChangelog } from "./support/manifest-activation.ts";
import { installedReportTracker, trackerFixture } from "./support/tracker-fixture.ts";
import { scratchDirectory } from "./support/scratch.ts";

test("the installed host attempts a missing audit receipt once and reports the standalone diagnostic", async (t) => {
  const { cwd, root } = await installedReportTracker(t, "pm-file-audit-", "audit");
  const path = "./proof receipts.json";
  const log = join(cwd, "reads.log");
  const preload = join(cwd, "count.cjs");
  writeFileSync(preload, `
    const fs = require("node:fs");
    const { resolve } = require("node:path");
    const target = resolve(process.env.COUNTED_RECEIPT);
    let reading = false;
    for (const method of ["openSync", "readFileSync"]) {
      const original = fs[method];
      fs[method] = function (path, ...args) {
        if (reading || typeof path !== "string" || resolve(path) !== target) return original(path, ...args);
        fs.appendFileSync(process.env.RECEIPT_READ_COUNT, "read\\n");
        reading = true;
        try { return original(path, ...args); }
        finally { reading = false; }
      };
    }
    require("node:module").syncBuiltinESMExports();
  `);
  const env = childEnvironment({ ...process.env, COUNTED_RECEIPT: path, RECEIPT_READ_COUNT: log, PM_GLOBAL_PATH: join(cwd, "global") });
  const audit = ["--audit-receipts", path, "--check"];
  const host = resolve("node_modules/@unbrained/pm-cli/dist/cli.js");
  const installed = spawnSync(process.execPath, ["--require", preload, host, "--pm-path", root, "--json",
    "changelog", "audit", ...audit], { cwd, env, encoding: "utf8" });
  assert.equal(installed.status, 1, installed.stderr);
  assert.equal(readFileSync(log, "utf8"), "read\n");

  const standalone = spawnSync(process.execPath, [resolve("dist/cli.js"), "audit", "--pm-root", root, ...audit], { cwd, env, encoding: "utf8" });
  assert.equal(standalone.status, 1, standalone.stderr);
  const hosted = JSON.parse(installed.stderr);
  const { error } = JSON.parse(standalone.stderr);
  assert.deepEqual({ code: hosted.code, message: hosted.detail, flag: hosted.flag, value: hosted.value, required: hosted.required }, error);
  assert.equal(error.code, "invalid_receipts");
  assert.equal(error.flag, "--audit-receipts");
  assert.equal(error.value, path);
  assert.match(error.required, /cat > .*proof receipts\.json/);
  assert.match(error.message, /File does not exist/);
});

test("shared file refusals identify the original operand and keep the SDK host's exit code", async (t) => {
  const { cwd, root } = await trackerFixture(t, "pm-file-refusals-", "files");
  const { commands } = await activateChangelog();
  const refused = (option: string, value: string, code: string, exitCode: number, reason: RegExp) => (error: unknown) => {
    assert.ok(error instanceof PmCliError);
    assert.deepEqual([error.code, error.exitCode, error.context.flag, error.context.value], [code, exitCode, option, value]);
    assert.ok(error.context.required);
    assert.match(error.message, reason);
    return true;
  };
  const path = cwd + sep + "." + sep + "input.json";
  const run = (command: string, options: Record<string, unknown>, args?: string[]) =>
    runRegisteredCommandForTest(commands, { command: `changelog ${command}`, pmRoot: root, options, args });
  await assert.rejects(run("audit", { "audit-receipts": cwd }), refused("--audit-receipts", cwd, "invalid_receipts", 1, /Cannot read the file/));
  writeFileSync(path, "{");
  await assert.rejects(run("audit", { "audit-receipts": path }), refused("--audit-receipts", path, "invalid_receipts", 1, /valid JSON/));
  await assert.rejects(cliTestSurface.main(["--input", path, "--stdout"]), refused("--input", path, "invalid_input", 1, /valid UTF-8 JSON/));
  writeFileSync(path, "[null]");
  await assert.rejects(cliTestSurface.main(["--input", path, "--stdout"]), refused("--input", path, "invalid_input", 1, /text title/));
  await assert.rejects(run("audit", { "audit-receipts": path }), refused("--audit-receipts", path, "invalid_receipts", 1, /Each receipt/));
  await assert.rejects(run("corrections", { input: path }, ["append"]), refused("--input", path, "correction_invalid", 2, /Use schema 1/));
  await assert.rejects(run("corrections", { input: path + ".missing" }, ["append"]),
    refused("--input", path + ".missing", "correction_invalid", 2, /File does not exist/));
  await assert.rejects(run("generate", { "history-path": path + ".missing" }),
    refused("--history-path", path + ".missing", "MISSING_CHANGELOG_HISTORY", 1, /File does not exist/));
  await assert.rejects(run("export", { "change-receipts": path }),
    refused("--change-receipts", path, "change_receipts_invalid", 2, /schemaVersion 1/));
  writeFileSync(path, Buffer.alloc(1024 * 1024 + 1));
  await assert.rejects(run("export", { "change-receipts": path }),
    refused("--change-receipts", path, "change_receipts_invalid", 2, /at most 1 MiB/));
  await assert.rejects(run("export", { output: cwd, format: "json" }),
    refused("--output", cwd, "output_file_write", 1, /Cannot write the file/));
  const output = cwd + sep + "absent" + sep + "out.md";
  for (const command of ["generate", "export"]) {
    await assert.rejects(run(command, { output }),
      refused("--output", output, "output_file_write", 1, /Create the parent folder/));
  }
  const manifest = join(cwd, "package.json");
  writeFileSync(manifest, '{"version":42}');
  await assert.rejects(run("generate", { "release-version-from-package": true }),
    refused("--release-version-from-package", manifest, "invalid_package_version", 2, /valid version field/));
  writeFileSync(manifest, "{");
  await assert.rejects(run("generate", { "release-version-from-package": true }),
    refused("--release-version-from-package", manifest, "invalid_package_version", 2, /Expected valid JSON/));
  assert.throws(() => createChangelog({ items: [], gitCwd: cwd, releaseWindows: [{ heading: "1.0.0", releaseTag: "v1.0.0" }] }),
    refused("package.json", manifest, "INVALID_PUBLISHED_SECTION_OVERRIDE", 1, /Expected valid UTF-8 JSON/));
});

test("a read denied by the filesystem reports the receipt operand through the SDK harness", async (t) => {
  const { cwd, root } = await trackerFixture(t, "pm-file-denied-", "denied");
  const { commands } = await activateChangelog();
  const path = join(cwd, "denied.json");
  writeFileSync(path, "[]");
  const nativeOpen = fs.openSync;
  const denied = t.mock.method(fs, "openSync", (...args: Parameters<typeof nativeOpen>) => {
    if (args[0] === path) throw Object.assign(new Error("denied"), { code: "EACCES" });
    return nativeOpen(...args);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(runRegisteredCommandForTest(commands, {
      command: "changelog audit", pmRoot: root, options: { "audit-receipts": path },
    }), { code: "invalid_receipts", exitCode: 1, message: /Cannot read the file/ });
  } finally {
    denied.mock.restore();
    syncBuiltinESMExports();
  }
});

test("a partial changelog write leaves the prior file intact and cleans its staging file", (t) => {
  const cwd = scratchDirectory(t, "pm-file-atomic-");
  const output = join(cwd, "CHANGELOG.md");
  writeFileSync(output, "# Original\n");
  const nativeWrite = fs.writeFileSync;
  const interrupted = t.mock.method(fs, "writeFileSync", (path: fs.PathOrFileDescriptor, data: string | NodeJS.ArrayBufferView) => {
    nativeWrite(path, String(data).slice(0, 5));
    throw new Error("interrupted");
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => writeChangelog({ items: [], output }), { code: "output_file_write", exitCode: 1 });
  } finally {
    interrupted.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(readFileSync(output, "utf8"), "# Original\n");
  assert.deepEqual(readdirSync(cwd), ["CHANGELOG.md"]);
  const result = writeChangelog({ items: [], output });
  assert.equal(readFileSync(output, "utf8"), result.markdown);
  const folder = join(cwd, "folder");
  mkdirSync(folder);
  assert.throws(() => writeChangelog({ items: [], output: folder }), { code: "output_file_write", exitCode: 1 });
});

test("guards existing GitHub step-summary creation and append behavior", (t) => {
  const cwd = scratchDirectory(t, "pm-file-summary-");
  const path = join(cwd, "summary.md");
  const previous = process.env.GITHUB_STEP_SUMMARY;
  t.after(() => {
    if (previous === undefined) delete process.env.GITHUB_STEP_SUMMARY;
    else process.env.GITHUB_STEP_SUMMARY = previous;
  });
  process.env.GITHUB_STEP_SUMMARY = path;
  cliTestSurface.writeGitHubStepSummary("First\n");
  cliTestSurface.writeGitHubStepSummary("Second\n");
  assert.equal(readFileSync(path, "utf8"), "First\nSecond\n");
});
