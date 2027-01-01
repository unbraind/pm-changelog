import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs, { lstatSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { devNull } from "node:os";
import { join, resolve, sep } from "node:path";
import test from "node:test";
import { PmCliError } from "@unbrained/pm-cli/sdk";
import { runRegisteredCommandForTest } from "@unbrained/pm-cli/sdk/testing";
import { cliTestSurface } from "../src/cli.ts";
import { readChangeReceipts, writeChangeReceipts } from "../src/change-receipts.ts";
import { readAuditReceipts } from "../src/claim-audit.ts";
import { fileRefusal, readCommandFile, writeCommandFile } from "../src/command-files.ts";
import { ReleaseCorrectionError } from "../src/release-corrections.ts";
import { createChangelog, readPmItems, writeChangelog } from "../src/generator.ts";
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
  const env = { ...process.env, COUNTED_RECEIPT: path, RECEIPT_READ_COUNT: log, PM_GLOBAL_PATH: join(cwd, "global") };
  const audit = ["--audit-receipts", path, "--check"];
  const host = resolve("node_modules/@unbrained/pm-cli/dist/cli.js");
  const installed = spawnSync(process.execPath, ["--require", preload, host, "--pm-path", root, "--json",
    "changelog", "audit", ...audit], { cwd, env: childEnvironment(env), encoding: "utf8" });
  assert.equal(installed.status, 1, installed.stderr);
  assert.equal(readFileSync(log, "utf8"), "read\n");

  const standalone = spawnSync(process.execPath, [resolve("dist/cli.js"), "audit", "--pm-root", root, ...audit], { cwd, env: childEnvironment(env), encoding: "utf8" });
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
  writeFileSync(path, "\uFEFF[]");
  const audit = await run("audit", { "audit-receipts": path, format: "json" });
  assert.equal(JSON.parse((audit.result as { output: string }).output).ready, true);
  writeFileSync(path, "{");
  await assert.rejects(run("audit", { "audit-receipts": path }), refused("--audit-receipts", path, "invalid_receipts", 1, /valid JSON/));
  await assert.rejects(cliTestSurface.main(["--input", path, "--stdout"]), refused("--input", path, "invalid_input", 1, /valid UTF-8 JSON/));
  writeFileSync(path, "[null]");
  await assert.rejects(cliTestSurface.main(["--input", path, "--stdout"]), refused("--input", path, "invalid_input", 1, /Every item must be an object/));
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
  writeFileSync(manifest, Buffer.concat([Buffer.from('{"version":"1.0.0","description":"'), Buffer.from([0xe9]), Buffer.from('"}')]));
  const legacyVersion = await run("generate", { "release-version-from-package": true, "include-empty": true, stdout: true });
  assert.match((legacyVersion.result as { changelog: string }).changelog, /## 1.0.0/);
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
    denied.mock.restore();
    const nativeRead = fs.readFileSync;
    const failed = t.mock.method(fs, "readFileSync", (fdOrPath: fs.PathOrFileDescriptor, options: Parameters<typeof nativeRead>[1]) => {
      if (typeof fdOrPath === "number") throw new Error("Cannot read open descriptor.");
      return nativeRead(fdOrPath, options);
    });
    syncBuiltinESMExports();
    try {
      assert.throws(() => readCommandFile(path, { option: "--audit-receipts", code: "invalid_receipts", remedy: "Use a readable receipt." }, JSON.parse),
        { code: "invalid_receipts", message: /Cannot read the file/ });
    } finally { failed.mock.restore(); }
  } finally {
    denied.mock.restore();
    syncBuiltinESMExports();
  }
});

test("a changelog output that is a folder or has no parent folder names the option and the remedy", (t) => {
  const cwd = scratchDirectory(t, "pm-file-output-");
  for (const output of [cwd, join(cwd, "absent", "CHANGELOG.md")]) {
    assert.throws(() => writeChangelog({ items: [], output }),
      { code: "output_file_write", exitCode: 1, message: /--output .*Create the parent folder/ });
  }
});

test("guards an export path that leaves a folder that does not exist", async (t) => {
  const { cwd, root } = await trackerFixture(t, "pm-file-export-", "export");
  const activation = await activateChangelog();
  const output = [cwd, "absent", "..", "export.json"].join(sep);
  const result = await runRegisteredCommandForTest(activation.commands, { command: "changelog export", pmRoot: root, options: { output, format: "json" } });
  assert.equal(result.errorMessage, undefined);
  assert.equal(JSON.parse(readFileSync(join(cwd, "export.json"), "utf8")).version, "Unreleased");
});

test("a refused file becomes one structured error of the standalone command", (t) => {
  const cwd = scratchDirectory(t, "pm-file-message-");
  const path = join(cwd, "receipts.json");
  for (const [content, reason] of [["{", /Supply valid JSON/], ["[{}]", /Each receipt needs/]] as const) {
    writeFileSync(path, content);
    assert.throws(() => readAuditReceipts(path), (error: unknown) => {
      const { error: shown } = JSON.parse(cliTestSurface.errorMessage(error)) as { error: Record<string, string> };
      assert.deepEqual([shown.code, shown.flag, shown.value, "remedy" in shown], ["invalid_receipts", "--audit-receipts", path, false]);
      assert.match(shown.message, reason);
      return true;
    });
  }
  assert.deepEqual(readAuditReceipts(undefined), []);

  const unreadable = fileRefusal(path, { option: "--file", code: "correction_invalid", remedy: "Pass a readable file." }, "File does not exist.");
  const correction = new ReleaseCorrectionError("correction_invalid", "Pass a readable file.", unreadable);
  assert.deepEqual(JSON.parse(cliTestSurface.errorMessage(correction)).error, {
    code: "correction_invalid", message: unreadable.message, flag: "--file", value: path, required: "Pass a readable file.", remedy: "Pass a readable file.",
  });
});

test("an input file is refused when a row is not an item", async (t) => {
  const path = join(scratchDirectory(t, "pm-file-rows-"), "items.json");
  const load = (rows: unknown) => {
    writeFileSync(path, JSON.stringify(rows));
    return cliTestSurface.loadItems(cliTestSurface.parseArgs(["--input", path]));
  };
  for (const row of [null, "text", ["list"]]) await assert.rejects(load([row]), { code: "invalid_input", message: /Every item must be an object/ });
  await assert.rejects(load([{ id: "a", title: 1 }]), { code: "invalid_input", message: /Every title must be text/ });
  assert.equal((await load([{ id: "a", title: null }, { id: "b" }, { id: "c", title: "Kept" }])).length, 3);

  const plain = (context: { flag?: string; value?: string }) => cliTestSurface.errorMessage(new PmCliError("plain", 1, { code: "demo", ...context }));
  assert.deepEqual([plain({}), plain({ flag: "--pm-bin", value: "x" }), plain({ flag: "--output" })], ["plain", "plain", "plain"]);
  assert.equal((JSON.parse(plain({ flag: "--output", value: "x" })) as { error: { flag: string } }).error.flag, "--output");
});

test("a check against a changelog that does not exist reports it as out of date", async (t) => {
  const { cwd, root } = await trackerFixture(t, "pm-file-absent-", "absent");
  const output = join(cwd, "CHANGELOG.md");
  const errors = t.mock.method(console, "error", () => {});
  const previous = process.exitCode;
  await cliTestSurface.main(["--pm-root", root, "--output", output, "--check", "--include-empty"]);
  process.exitCode = previous;
  assert.match(errors.mock.calls.map(call => String(call.arguments[0])).join("\n"), /Changelog is out of date: .*CHANGELOG\.md/);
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

test("guards output symlinks, receipt replacement and device sinks", async (t) => {
  const cwd = scratchDirectory(t, "pm-file-links-");
  const target = join(cwd, "target.md");
  const link = join(cwd, "link.md");
  if (process.platform !== "win32") {
    symlinkSync("target.md", link);
    const result = writeChangelog({ items: [], output: link });
    assert.equal(readFileSync(target, "utf8"), result.markdown);
    assert.ok(lstatSync(link).isSymbolicLink());

    const receipt = join(cwd, "receipts.json");
    symlinkSync(target, receipt);
    writeChangeReceipts(receipt, { schemaVersion: 1, changes: [] });
    assert.ok(lstatSync(receipt).isFile());
    assert.equal(readFileSync(target, "utf8"), result.markdown);

    const circular = join(cwd, "circular.md");
    symlinkSync("circular.md", circular);
    assert.throws(() => writeCommandFile(circular, "Changelog", "--output"),
      { code: "output_file_write" });
    writeChangelog({ items: [], output: devNull });
    assert.throws(() => readChangeReceipts(devNull), { code: "change_receipts_invalid" });
  }
});

test("guards normalized CLI paths and legacy item rows while labeling unusable implicit destinations", async (t) => {
  const { cwd, root } = await trackerFixture(t, "pm-file-legacy-", "legacy");
  const path = join(cwd, "items.json");
  writeFileSync(path, JSON.stringify([{ id: "valid", title: "Keep this change", status: "closed" }, { title: null }, {}]));
  const alias = cwd + sep + "absent" + sep + ".." + sep + "items.json";
  const cli = resolve("dist/cli.js");
  const run = (...args: string[]) => spawnSync(process.execPath, [cli, "--pm-cwd", cwd, ...args], { cwd, env: childEnvironment(), encoding: "utf8" });
  const legacy = run("--input", alias, "--stdout");
  assert.equal(legacy.status, 0, legacy.stderr);
  assert.match(legacy.stdout, /Keep this change/);
  const numeric = join(cwd, "numeric.json");
  writeFileSync(numeric, JSON.stringify([{ id: "numeric", title: 123, status: "closed" }]));
  const invalidTitle = run("--input", numeric, "--stdout");
  assert.equal(invalidTitle.status, 1);
  assert.match(JSON.parse(invalidTitle.stderr).error.message, /^invalid_input: --input .*Every title must be text\./);
  const linkBase = "https://example.invalid/items";
  writeFileSync(join(cwd, "linked.md"), `# Changelog\n\n## 1.0.0\n\n- [Missing](${linkBase}/issues/missing.toon)\n`);
  const linked = cwd + sep + "absent" + sep + ".." + sep + "linked.md";
  const invalidLink = run("--input", path, "--pm-root", root, "--summary", "--mode", "prepend",
    "--check-links", "--item-url-base", linkBase, "--output", linked);
  assert.equal(invalidLink.status, 1, invalidLink.stderr);
  assert.match(invalidLink.stderr, /Changelog item link has no tracker file/);
  const output = cwd + sep + "." + sep + "CHANGELOG.md";
  mkdirSync(output);
  const refused = run("--pm-root", root, "--output", output);
  assert.equal(refused.status, 1, refused.stderr);
  assert.equal(JSON.parse(refused.stderr).error.value, output);
  assert.equal(JSON.parse(refused.stderr).error.flag, "--output");
  assert.throws(() => readPmItems({ pmRoot: root, cwd, maxBuffer: 1, env: childEnvironment() }),
    { code: "pm_output_too_large" });
});

test("guards receipt audits that read a pipe on POSIX", async (t) => {
  if (process.platform === "win32") return;
  const { cwd, root } = await trackerFixture(t, "pm-file-pipe-", "stream");
  const pipe = join(cwd, "receipts.pipe");
  assert.equal(spawnSync("mkfifo", [pipe]).status, 0);
  // The writer waits until the audit opens the pipe.
  const writer = spawn(process.execPath, ["-e", 'require("node:fs").writeFileSync(process.argv[1], "[]")', pipe], { stdio: "ignore" });
  t.after(() => writer.kill());
  const result = spawnSync(process.execPath, [resolve("dist/cli.js"), "audit", "--pm-root", root, "--audit-receipts", pipe, "--format", "json"],
    { cwd, env: childEnvironment(), encoding: "utf8", timeout: 30_000 });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).ready, true);
});
