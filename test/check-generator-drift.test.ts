import { captureCliDiagnostics } from "./support/cli-fixture.ts";
import { trackerFixture, initTrackerFixture } from "./support/tracker-fixture.ts";
import { installBuiltExtension } from "./support/installed-extension.ts";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { childEnvironment } from "./support/child-environment.ts";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";
import { listAllComplete, PmClient, PmCliError, redactUrlCredentialsInText, runCreate, runUpdate, schemaAddField } from "@unbrained/pm-cli/sdk";
import { activateExtensionForTest, runRegisteredCommandForTest } from "@unbrained/pm-cli/sdk/testing";
import { buildConsumerUpgrades, readConsumerUpgrades } from "../src/consumer-upgrades.ts";
import { createChangelog, HISTORICAL_RENDERING_VERSIONS, RENDERING_PROFILES, mergeChangelog, PREVIOUS_RENDERING_VERSION, resolveInstalledPmCommand, RENDERING_VERSION, writeChangelog } from "../src/generator.ts";
import { checkDriftTestSurface, diagnoseCheckDrift, classifyCheckDrift as classify, regenerationCommand, regenerationOptionsCarryCredentials, canonicalRegenerationOptions, isEntryReorder } from "../src/check-drift.ts";
import type { RegenerationGuidance } from "../src/check-drift.ts";
import type { GenerateChangelogOptions } from "../src/types.ts";
import { describeCheckDrift, observeCheckDrift } from "../src/check-diagnostics.ts";
import { cliTestSurface } from "../src/cli.ts";
import extension, { extensionTestSurface } from "../src/extension.ts";
import { fixtureEnvironment, initGitFixture } from "./git-fixture.ts";

/** Compare explicitly different declared renderer revisions in shared unit cases. */
const classifyCheckDrift = (committed: string, generated: string, previous: () => string) => classify(committed, generated, previous, { current: RENDERING_VERSION, previous: PREVIOUS_RENDERING_VERSION });

const CLI = resolve("src/cli.ts");
const PM = resolve("node_modules/.bin/pm");
const { extensionRegenerationCommand } = extensionTestSurface;
const powerShellPrefix = "& ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String(";
const quotedTitle = String.raw`Notes "quoted" 'literal' $variable & %PATH% \"tail\" ™`;

/** Recover the host's structured replay regardless of which JSON representation it carries. */
function hostedReceiptArgv(details: Record<string, unknown> | undefined): string[] {
  const argv: unknown = typeof details?.regeneration_argv_json === "string"
    ? JSON.parse(details.regeneration_argv_json) : details?.regeneration_argv;
  assert.ok(Array.isArray(argv));
  assert.ok(argv.every((word): word is string => typeof word === "string"));
  return argv;
}

/** Validate copied guidance using its reported shell, including quoted host words. */
function assertCopiedCommand(command: string, argv: string[], shell: RegenerationGuidance["shell"]): void {
  assert.equal(command, regenerationCommand({}, argv, shell === "powershell" ? "win32" : "linux").command);
}

/** Read the host's required command without assuming a quoting style. */
function requiredCommand(refusal: string): string {
  const required = /^What is required:\r?\n[ \t]+([^\r\n]+)$/mu.exec(refusal);
  assert.ok(required, refusal);
  assert.equal(refusal.match(/^What is required:/gmu)?.length, 1);
  return required[1]!;
}

/** Select the reported interpreter and launch the fixture by filename. */
function copiedCommandInvocation(script: string, shell: RegenerationGuidance["shell"]): [string, string[]] {
  return shell === "powershell"
    ? [process.platform === "win32" ? "powershell.exe" : process.env.PM_TEST_POWERSHELL ?? "pwsh", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script]]
    : ["sh", [script]];
}

/** Execute the copied text as a disposable script using the advertised shell. */
function runCopiedCommand(command: string, shell: RegenerationGuidance["shell"], cwd: string, env = process.env) {
  const scratch = mkdtempSync(join(tmpdir(), "pm-copied-command-"));
  const script = join(scratch, shell === "powershell" ? "copied.ps1" : "copied.sh");
  const [executable, args] = copiedCommandInvocation(script, shell);
  // PowerShell Core on a POSIX host can also exercise 5.1's native argument mode.
  const preamble = process.platform === "win32" ? "" : "$PSNativeCommandArgumentPassing = 'Legacy'\n";
  try {
    writeFileSync(script, shell === "powershell"
      ? `$ErrorActionPreference = 'Stop'\n${preamble}${command}\nexit $LASTEXITCODE\n`
      : command + "\n");
    return spawnSync(executable, args, { cwd, env: childEnvironment(env), encoding: "utf8" });
  } finally { rmSync(scratch, { recursive: true, force: true, maxRetries: 5 }); }
}

/** Build a genuine plain-directory tracker and drive the production CLI. */
async function fixture(t: TestContext, extra: string | readonly string[] = "pm-check-rendering-") {
  const [prefix, itemReferences] = typeof extra === "string" ? [extra, [] as readonly string[]] : ["pm-check-rendering-", extra];
  const cwd = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const pmRoot = join(cwd, ".agents/pm");
  await initTrackerFixture("check", pmRoot);
  const add = async (id: string) => runCreate({ id, title: `Delivered ${id}`, type: "Task", status: "closed",
    closeReason: "Implemented the documented change", completedAt: "2026-11-01T00:00:00.000Z", createMode: "progressive" }, { path: pmRoot });
  await add("check-alpha");
  await add("check-beta");
  const output = join(cwd, "CHANGELOG.md");
  const args = ["--pm-root", pmRoot, "--version", "1.2.0", "--date", "2026-11-01", "--output", "CHANGELOG.md", ...itemReferences];
  const run = (extra: string[] = []) => spawnSync(process.execPath, [CLI, ...args, ...extra], { cwd, encoding: "utf8" });
  assert.equal(run().status, 0);
  return { cwd, pmRoot, output, args, run, add };
}

/** Publish the same dependency-only fixture with an explicit identity. */
function publishDependencyFixture(cwd: string, env: NodeJS.ProcessEnv, output: string): void {
  for (const args of [["add", output], ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test",
    "commit", "-m", "chore(deps): bump fixture from 1.0.0 to 1.1.0 (#1)"], ["tag", "v1.0.0"]]) {
    execFileSync("git", args, { cwd, env: childEnvironment(env), stdio: "pipe" });
  }
}

/** Install old empty-pending rendering over a freshly generated notes file. */
function addLegacyEmptyPending(output: string, run: () => { status: number | null }, title: string): string {
  rmSync(output);
  assert.equal(run().status, 0);
  const current = readFileSync(output, "utf8");
  const heading = `# ${title}\n`;
  assert.ok(current.startsWith(heading));
  writeFileSync(output, current.replace(heading, heading + "\n## Unreleased\n\nNo changes.\n"));
  return current;
}

/** Assert the newest equivalent historical profile, then expose its diagnostics. */
function historicalRenderingReceipt(result: { status: number | null; stdout: string; stderr: string }) {
  assert.equal(result.status, 1, result.stderr);
  const receipt = JSON.parse(result.stdout) as { classification: string; compared_rendering_version: string; message: string };
  assert.equal(receipt.classification, "rendering_changed");
  assert.equal(receipt.compared_rendering_version, "2026.11.7", "newest equivalent historical rendering wins");
  return receipt;
}

/** Require entry blocks to move intact before classifying drift as order-only. */
function assertOnlyWholeEntriesReorder(before: string, wrong: string, correct: string): void {
  assert.equal(isEntryReorder(before, wrong), false);
  assert.equal(classifyCheckDrift(before, wrong, () => "previous"), "tracker_changed");
  assert.equal(classifyCheckDrift(before, correct, () => before), "reorder_only");
}

test("applying each printed check remedy clears the next file check", async (t) => {
  const older = { id: "older", title: "Original delivery", type: "Task", status: "closed", release: "1.0.0" };
  const newer = { ...older, id: "newer", title: "Recent delivery", release: "2.0.0" };
  const late = { ...older, id: "late", title: "Late delivery" };
  const pending = { id: "pending", title: "Pending delivery", type: "Task", status: "closed" };
  const base = { items: [older, newer, pending], groupBy: "release" as const };
  const current = createChangelog(base).markdown;
  const contract = { ...older, type: "Issue", close_reason: "Implemented ordering", contract_change: {
    api: "listAllComplete", before: "Rows were unordered", after: "Rows use ID order", migrate: "Sort explicitly for other orders",
  } };
  const contractual = { ...base, items: [contract, newer] };
  const legacy = createChangelog(contractual, undefined, "2026.11.7").markdown;
  const emptyPending = "## Unreleased\n\nNo changes.\n\n";
  const otherHistory = "\n## 0.1.0\n\nHistorical notes outside generation scope.\n";

  for (const scenario of [
    { name: "late item in a published release", items: [...base.items, late], before: current, classification: "tracker_changed", remedy: "manual", flags: ["--mode=prepend"] },
    { name: "historical published contract formatting", items: contractual.items, before: legacy, classification: "rendering_changed", remedy: "manual", flags: ["--mode=prepend"] },
    { name: "published entry reorder in prepend mode", items: [...base.items, late],
      before: createChangelog({ ...base, items: [...base.items, late] }).markdown.replace(
        /(- [^\n]+\([^)]+\)\n)(- [^\n]+\([^)]+\)\n)$/u, "$2$1") + otherHistory,
      classification: "tracker_changed", remedy: "manual", flags: ["--mode=prepend"], retain: otherHistory, orderOnly: true },
    { name: "missing release", items: base.items, before: createChangelog({ ...base, items: [older, pending] }).markdown,
      classification: "tracker_changed", remedy: "command" },
    { name: "strict pending entry reorder", items: [...base.items, { ...pending, id: "second", title: "Second delivery" }],
      before: current.replace("- Pending delivery (pending)\n", "- Second delivery (second)\n- Pending delivery (pending)\n"),
      classification: "tracker_changed", remedy: "command", flags: ["--check-pending"], orderOnly: true },
    { name: "obsolete empty pending block", items: contractual.items, before: createChangelog(contractual).markdown.replace(
        "# Changelog\n\n", "# Changelog\n\n" + emptyPending),
      classification: "rendering_changed", remedy: "command", flags: ["--mode=prepend", "--check-pending"] },
    { name: "pending advisory", items: base.items, before: current.replace("Pending delivery", "Stale pending delivery"),
      classification: "pending_only", remedy: "none" },
    { name: "published content from stdin", items: [...base.items, late], before: current, classification: "tracker_changed",
      remedy: "pipe", flags: ["--stdin", "--mode=prepend"] },
  ]) {
    await t.test(scenario.name, (subtest) => {
      const cwd = mkdtempSync(join(tmpdir(), "pm-check-remedy-"));
      subtest.after(() => rmSync(cwd, { recursive: true, force: true }));
      const output = join(cwd, "CHANGELOG.md");
      const input = JSON.stringify(scenario.items);
      const usesStdin = scenario.remedy === "pipe";
      writeFileSync(join(cwd, "items.json"), input);
      writeFileSync(output, scenario.before);
      const args = ["--group-by=release", "--no-dependency-updates", "--check", "--no-check-diff",
        ...(usesStdin ? [] : ["--input=items.json"]), ...scenario.flags ?? []];
      const run = (extra: string[] = []) => spawnSync(process.execPath, [CLI, ...args, ...extra], { cwd, input, encoding: "utf8" });
      const failure = run();
      const advisory = scenario.remedy === "none";
      assert.equal(failure.status, advisory ? 0 : 1, failure.stderr);
      assert.match(failure.stderr, new RegExp(`Drift classification: ${scenario.classification}\\b`));
      const receipt = JSON.parse(run(["--json"]).stdout);
      assert.equal(receipt.classification, scenario.classification);
      if (scenario.orderOnly) assert.equal(receipt.drift.order_only, true, failure.stderr);
      assert.match(receipt.remedy, /^Remedy: /u, failure.stderr);
      assert.equal(readFileSync(output, "utf8"), scenario.before, "check is read-only");
      const shell = regenerationCommand({}, []).shell;

      if (advisory) {
        assert.match(receipt.remedy, /No change is required/u);
      } else if (scenario.remedy === "command") {
        assert.ok(receipt.remedy.startsWith(`Remedy: Run ${receipt.regeneration_command}`));
        const printed = /^Remedy: Run (.+?)(?: \(PowerShell\); argv .*)?\. Then rerun the original check\.$/mu.exec(failure.stderr);
        assert.ok(printed, failure.stderr);
        const result = runCopiedCommand(printed[1]!, receipt.regeneration_shell, cwd);
        assert.equal(result.status, 0, result.stderr);
      } else {
        assert.match(receipt.remedy, /Manual repair required.*apply the changes from the preview/u);
        assert.equal(receipt.regeneration_command, undefined);
        assert.equal(receipt.regeneration_argv, undefined);
        assert.ok(failure.stderr.includes(receipt.remedy), failure.stderr);
        const command = /^Preview: (.+)$/mu.exec(failure.stderr);
        const preview = usesStdin
          ? run(["--check-preview"])
          : runCopiedCommand(command?.[1] ?? assert.fail(receipt.remedy), shell, cwd);
        if (usesStdin) assert.match(receipt.remedy, /replay the original pipe with the same input/u);
        assert.equal(preview.status, 0, preview.stderr);
        assert.equal(readFileSync(output, "utf8"), scenario.before, "preview is read-only");
        if (scenario.retain) assert.ok(preview.stdout.endsWith(scenario.retain));
        writeFileSync(output, preview.stdout);
      }

      const checked = run();
      assert.equal(checked.status, 0, checked.stderr);
    });
  }
});

/** Load the packaged extension through the pinned PM host in a disposable tracker. */
function installFixtureExtension(pmRoot: string): void {
  installBuiltExtension(pmRoot);
}

test("real non-git tracker: a current-rendering reorder is tracker_changed and still exits 1", async (t) => {
  const f = await fixture(t);
  const run = (extra: string[] = []) => f.run(["--title", quotedTitle, ...extra]);
  assert.equal(run().status, 0);
  const current = readFileSync(f.output, "utf8");
  const heading = `# ${quotedTitle}\n`;
  assert.ok(current.startsWith(heading));
  const entries = current.split("\n").filter((line) => line.startsWith("- "));
  assert.equal(entries.length, 2);
  const committed = current.replace(entries.join("\n"), [...entries].reverse().join("\n"));
  writeFileSync(f.output, committed);
  const result = run(["--check", "--mode=prepend"]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Drift classification: tracker_changed/);
  assert.match(result.stderr, /completed_at edit or manual reorder/);
  assert.doesNotMatch(result.stderr, /one-time regeneration/);
  assert.doesNotMatch(result.stderr, /^Run /mu);
  const json = run(["--check", "--json", "--mode=prepend"]);
  assert.equal(json.status, 1);
  const receipt = JSON.parse(json.stdout);
  assert.equal(receipt.classification, "tracker_changed");
  assert.equal(receipt.rendering_version, RENDERING_VERSION);
  assert.equal(receipt.previous_rendering_version, PREVIOUS_RENDERING_VERSION);
  assert.equal(receipt.drift.membership_changed, false);
  assert.equal(receipt.drift.order_only, true);
  assert.deepEqual(receipt.drift.affected_sections, ["1.2.0 - 2026-11-01"]);
  assert.deepEqual(receipt.drift.moved_rows.map(({ before, after }: { before: { row: number }; after: { row: number } }) =>
    [before.row, after.row]), [[1, 2], [2, 1]]);
  assert.match(result.stderr, /0 added, 0 removed, sections changed: 1, rows moved: 2 .*Membership changed: false. Order-only: true./);
  assert.deepEqual(receipt.drift.moved_rows.map(({ item }: { item: string | null }) => item), [null, null]);
  assert.match(result.stderr, /Moved: Unidentified row Delivered check-beta \(check-beta\) 1.2.0 - 2026-11-01 #1 → #2/);
  assert.equal(readFileSync(f.output, "utf8"), committed, "check never writes");
  assert.equal(receipt.regeneration_command, undefined);
  assert.equal(receipt.regeneration_argv, undefined);
  const strict = run(["--check-pending", "--mode=prepend", "--json"]);
  assert.equal(strict.status, 1, strict.stderr);
  const strictReceipt = JSON.parse(strict.stdout);
  assert.equal(strictReceipt.drift.order_only, true);
  assert.equal(strictReceipt.regeneration_command, undefined);
  const preserved = run();
  assert.equal(preserved.status, 0, preserved.stderr);
  assert.equal(readFileSync(f.output, "utf8"), committed);
  assert.equal(run(["--check"]).status, 0);
  assert.equal(run(["--check", "--mode=prepend"]).status, 1);
  writeFileSync(f.output, current.replace(heading, heading + "\n## Unreleased\n\nNo changes.\n"));
  const upgrade = run(["--check-pending", "--mode", "prepend", "--json"]);
  assert.equal(upgrade.status, 1);
  const guidance = JSON.parse(upgrade.stdout);
  assert.equal(guidance.classification, "rendering_changed");
  assert.ok(guidance.regeneration_argv.includes("--version=1.2.0"));
  assert.ok(guidance.regeneration_argv.includes(`--title=${quotedTitle}`));
  assert.ok(!guidance.regeneration_argv.includes("--check"));
  assert.ok(!guidance.regeneration_argv.includes("--check-pending"));
  assert.match(guidance.message, /this is a one-time regeneration after a pm-changelog upgrade/);
  assertCopiedCommand(guidance.regeneration_command, guidance.regeneration_argv, guidance.regeneration_shell);
  if (process.platform === "win32") writeFileSync(join(f.cwd, "node.exe"), "invalid working-directory executable");
  const regenerated = runCopiedCommand(guidance.regeneration_command, guidance.regeneration_shell, f.cwd);
  assert.equal(regenerated.status, 0, regenerated.stderr);
  assert.equal(readFileSync(f.output, "utf8"), current);
  assert.equal(run(["--check"]).status, 0);
  // A fresh file proves the copied command supplied the title itself.
  rmSync(f.output);
  const fresh = runCopiedCommand(guidance.regeneration_command, guidance.regeneration_shell, f.cwd);
  assert.equal(fresh.status, 0, fresh.error?.message ?? fresh.stderr);
  assert.equal(readFileSync(f.output, "utf8"), current);
});

test("real non-git tracker: a new item is tracker_changed and still exits 1", async (t) => {
  const f = await fixture(t);
  await f.add("check-new");
  const text = f.run(["--check", "--mode=prepend"]);
  assert.equal(text.status, 1);
  assert.match(text.stderr, /Drift classification: tracker_changed/);
  assert.doesNotMatch(text.stderr, /one-time regeneration/);
  const json = f.run(["--check", "--json", "--mode=prepend"]);
  assert.equal(json.status, 1);
  assert.equal(JSON.parse(json.stdout).classification, "tracker_changed");
  assert.equal(JSON.parse(json.stdout).regeneration_command, undefined);
});

test("same real tracker: exact previous prepend rendering is rendering_changed, even with --no-check-diff", async (t) => {
  const f = await fixture(t);
  const generated = readFileSync(f.output, "utf8");
  writeFileSync(f.output, generated.replace("# Changelog\n", "# Changelog\n\n## Unreleased\n\nNo changes.\n"));
  const text = f.run(["--mode", "prepend", "--check-pending", "--no-check-diff"]);
  assert.equal(text.status, 1);
  assert.match(text.stderr, /Drift classification: rendering_changed/);
  assert.ok(text.stderr.includes("rendering changed in 2026.11.11"));
  assert.match(text.stderr, /--mode=prepend.*--no-check-diff/);
  assert.doesNotMatch(text.stderr, /^@@/m);
  const json = f.run(["--mode", "prepend", "--check-pending", "--json"]);
  assert.equal(json.status, 1);
  assert.equal(JSON.parse(json.stdout).classification, "rendering_changed");
  // The same previous profile must not hide actual tracker changes.
  await f.add("check-new");
  assert.equal(JSON.parse(f.run(["--mode", "prepend", "--check-pending", "--json"]).stdout).classification, "tracker_changed");
});

test("reorder classification preserves section membership, duplicates, prose and code", () => {
  const document = "# Changelog\n\n## 1.0.0\n\n### Changed\n\n- Alpha\n- Beta\n";
  for (const changed of [document.replace("### Changed", "### Fixed"), document.replace("- Beta", "- Alpha"),
    document.replace("- Beta", "- Gamma"), document + "Extra prose\n", document.replace("- Beta", "### Fixed\n\n- Beta")]) {
    assert.equal(classifyCheckDrift(document, changed, () => "previous"), "tracker_changed");
  }
  const code = "```md\n- Alpha\n- Beta\n```\n";
  assert.equal(classifyCheckDrift(code, code.replace("- Alpha\n- Beta", "- Beta\n- Alpha"), () => "previous"), "tracker_changed");
  for (const entries of ["- Alpha\n\n- Beta\n", "- Alpha\n  Details A\n- Beta\n  Details B\n"]) {
    const swapped = entries.startsWith("- Alpha\n\n") ? "- Beta\n\n- Alpha\n" : "- Beta\n  Details B\n- Alpha\n  Details A\n";
    assert.equal(classifyCheckDrift(document.replace("- Alpha\n- Beta\n", entries), document.replace("- Alpha\n- Beta\n", swapped), () => document.replace("- Alpha\n- Beta\n", entries)), "reorder_only");
  }
  assert.equal(classifyCheckDrift("~~~md\n- A\n- B\n~~~\n", "~~~md\n- B\n- A\n~~~\n", () => "previous"), "tracker_changed");
  assert.equal(classifyCheckDrift("- A\n- B\n", "- B\n- A\n", () => "- A\n- B\n"), "reorder_only");
  assert.equal(classifyCheckDrift("- A\n- B", "- B\n- A", () => "- A\n- B"), "reorder_only");
  const nestedFence = "````md\n~~~\n```\n```` trailing text\n- A\n- B\n````\n";
  assert.equal(classifyCheckDrift(nestedFence, nestedFence.replace("- A\n- B", "- B\n- A"), () => "previous"), "tracker_changed");
  assert.equal(classifyCheckDrift("same", "same", () => "previous"), "tracker_changed");
});

test("previous rendering shares merge logic while retaining published whitespace and heading rules", () => {
  const versioned = "## 1.0.0\n\n- Delivered\n";
  const legacy = (existing: string | undefined, generated = versioned) => mergeChangelog(existing, generated, {}, "2026.11.10").markdown;
  assert.equal(legacy(undefined), versioned);
  assert.equal(legacy("# Changelog\n\nIntro  \n"), "# Changelog\n\n" + versioned + "\nIntro\n");
  assert.equal(legacy("# Changelog\n\n"), "# Changelog\n\n" + versioned);
  assert.equal(legacy("# Changelog\n\n## Unreleased\n\n- Pending\n"), "# Changelog\n\n" + versioned);
  assert.equal(legacy("# Changelog\n\n## Unreleased\n\nNo changes.\n", "# Changelog\n"), "# Changelog\n\n## Unreleased\n\nNo changes.\n");
  assert.equal(legacy("Legacy text\n"), "# Changelog\n\n" + versioned + "\nLegacy text\n");
});

test("in-process checks expose all three diagnoses on the same real tracker", async (t) => {
  const f = await fixture(t, ["--item-ref-style", "toon", "--item-url-base", "https://example.test/items/"]);
  const original = readFileSync(f.output, "utf8");
  const entries = original.split("\n").filter((line) => line.startsWith("- "));
  const capture = captureCliDiagnostics();
  try {
    const check = async (extra: string[] = []) => {
      capture.reset();
      await cliTestSurface.main([...f.args, "--output", f.output, "--check", "--json", "--no-check-diff", "--mode=prepend", ...extra]);
      assert.equal(process.exitCode, 1);
      return JSON.parse(capture.text());
    };
    writeFileSync(f.output, original.replace(entries.join("\n"), [...entries].reverse().join("\n")));
    const reorder = await check();
    assert.equal(reorder.classification, "tracker_changed");
    assert.equal(reorder.regeneration_command, undefined);
    assert.equal(reorder.drift.order_only, true);
    writeFileSync(f.output, original.replace("# Changelog\n", "# Changelog\n\n## Unreleased\n\nNo changes.\n"));
    assert.equal((await check(["--check-pending", "--mode", "prepend"])).classification, "rendering_changed");
    await f.add("check-new");
    const membership = await check();
    assert.equal(membership.classification, "tracker_changed");
    assert.equal(membership.drift.membership_changed, true);
    assert.equal(membership.regeneration_command, undefined);
  } finally { capture.restore(); }
});

test("package tracker catalog publishes the 2026.11.7 one-time regeneration obligation", async () => {
  const report = await readConsumerUpgrades(resolve(".agents/pm"), { audience: "operator", from: "2026.11.6", to: "2026.11.7" });
  const action = report.steps.find((step) => step.id === "regenerate-changelog-2026-11-7");
  assert.ok(action);
  assert.equal(action.title, "regenerate CHANGELOG.md once");
  assert.deepEqual(action.attribution, [{ item: "pmc-total-item-order", release: "2026.11.7" }]);
});

/** Build the same input for the argv proof and the native-shell replay. */
function quotedRegenerationModel(args: string[], target: string) {
  const parsed = cliTestSurface.parseArgs([...args, "--output", target, "--title", quotedTitle, "--check", "--pm-arg=--output-budget", "--pm-arg=unbounded"]);
  return cliTestSurface.cliRegenerationOptions(parsed);
}

test("regeneration model ignores host argv, retains canonical values and quoting, and keeps pm-arg pairs", async (t) => {
  const f = await fixture(t);
  const argv = process.argv;
  const target = "release notes' quoted.md";
  try {
    process.argv = [process.execPath, "unrelated-host.js", "pm", "--check", "--wrong"];
    const model = quotedRegenerationModel(f.args, target);
    const guidance = regenerationCommand(model, [process.execPath, CLI]);
    assert.deepEqual(guidance.argv.slice(0, 2), [process.execPath, CLI]);
    assert.ok(!guidance.argv.some((arg) => arg === "--check" || arg === "--wrong" || arg === "unrelated-host.js"));
    assert.ok(guidance.argv.includes("--pm-arg=--output-budget"));
    assert.ok(guidance.argv.includes("--pm-arg=unbounded"));
    assert.ok(guidance.argv.includes(`--output=${target}`));
    assert.equal(guidance.input_required, false);
    assertCopiedCommand(guidance.command!, guidance.argv, guidance.shell);
    if (guidance.shell === "posix") assert.ok(guidance.command!.includes("notes'\\''"));
    const regenerated = cliTestSurface.parseArgs(guidance.argv.slice(2));
    assert.deepEqual(cliTestSurface.cliRegenerationOptions(regenerated), model);
  } finally { process.argv = argv; }
});

test("quoted regeneration runs in its reported shell", async (t) => {
  const f = await fixture(t);
  const target = "release notes' quoted.md";
  const argv = process.argv;
  try {
    process.argv = [process.execPath, "unrelated-host.js", "pm", "--check", "--wrong"];
    const model = quotedRegenerationModel(f.args, target);
    const guidance = regenerationCommand(model, [process.execPath, CLI]);
    const commands = [guidance];
    if (guidance.shell !== "powershell" && process.env.PM_TEST_POWERSHELL) commands.push(regenerationCommand(model, [process.execPath, CLI], "win32"));
    for (const command of commands) {
      const result = runCopiedCommand(command.command!, command.shell, f.cwd);
      assert.equal(result.status, 0, result.error?.message ?? result.stderr);
      const markdown = readFileSync(join(f.cwd, target), "utf8");
      assert.match(markdown, /Notes/);
      assert.equal(markdown.split("\n")[0], `# ${quotedTitle}`);
      rmSync(join(f.cwd, target));
    }
  } finally { process.argv = argv; }
});

test("empty and nonempty status lists round-trip through regeneration guidance", async (t) => {
  const f = await fixture(t);
  for (const statuses of [",", "closed,in_progress"]) {
    const parsed = cliTestSurface.parseArgs([...f.args, `--status=${statuses}`, "--check"]);
    const model = cliTestSurface.cliRegenerationOptions(parsed);
    const guidance = regenerationCommand(model, [process.execPath, CLI]);
    assert.ok(guidance.argv.includes(`--statuses=${statuses}`));
    assert.ok(!guidance.argv.includes("--statuses="));
    assertCopiedCommand(guidance.command!, guidance.argv, guidance.shell);
    const regenerated = cliTestSurface.parseArgs(guidance.argv.slice(2));
    assert.deepEqual(regenerated.statuses, parsed.statuses);
    assert.deepEqual(cliTestSurface.cliRegenerationOptions(regenerated), model);
  }
});

test("win32 regeneration gives PowerShell-safe quotes and lossless argv", () => {
  const guidance = regenerationCommand({ output: "release notes' \"quoted\".md", title: "$literal` and 'quotes'", check: true }, ["C:\\Tools\\node.exe", "D:\\install\\node_modules\\@unbrained\\pm-cli\\dist\\cli.js"], "win32");
  assert.equal(guidance.shell, "powershell");
  assert.ok(guidance.command!.startsWith(powerShellPrefix));
  assert.deepEqual(JSON.parse(Buffer.from(guidance.command!.split(" ").at(-1)!, "base64").toString("utf8")), guidance.argv.slice(1));
  assert.deepEqual(guidance.argv, ["C:\\Tools\\node.exe", "D:\\install\\node_modules\\@unbrained\\pm-cli\\dist\\cli.js", "--output=release notes' \"quoted\".md", "--title=$literal` and 'quotes'"]);
  assert.ok(guidance.message.includes(guidance.argv_json));
  const fact = "regeneration_argv=";
  const reported = redactUrlCredentialsInText(fact + guidance.argv_json);
  assert.deepEqual(JSON.parse(reported.slice(fact.length)), guidance.argv);
  assert.match(guidance.command!, /spawnSync\(process\.execPath, args,/);
  const launcher = guidance.command!.match(/FromBase64String\('([a-z0-9+/=]+)'\)/i)?.[1];
  assert.ok(launcher);
  assert.equal(Buffer.from(launcher, "base64").toString("utf8"), guidance.argv[0]);
  const absent = regenerationCommand({ output: "notes.md" }, [], "win32");
  assert.deepEqual(absent.argv, [process.execPath, "--output=notes.md"]);
  for (const relative of ["node", ".\\node.exe", "\\node.exe", "C:node.exe", "bin/node"]) {
    const pinned = regenerationCommand({}, [relative, guidance.argv[1]], "win32");
    assert.equal(pinned.argv[0], process.execPath);
    assert.ok(pinned.command!.includes(Buffer.from(process.execPath, "utf8").toString("base64")));
  }
});

test("Windows regeneration streams large arguments within the native limit", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "pm-win32-replay-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const capture = join(cwd, "capture arguments.mjs");
  writeFileSync(capture, "import { writeFileSync } from 'node:fs'; writeFileSync('captured.json', JSON.stringify(process.argv.slice(2)))\n");
  const canRunPowerShell = process.platform === "win32" || Boolean(process.env.PM_TEST_POWERSHELL);
  for (const title of ["x".repeat(26_000), `${quotedTitle}\n${"é".repeat(14_000)}`]) {
    const guide = regenerationCommand({ title }, [process.execPath, capture, ""], "win32");
    assert.ok(guide.command);
    assert.equal(guide.input_required, false);
    assert.equal((guide.argv.at(-1) ?? "").length, title.length + "--title=".length);
    const pipeline = /^'([\w+/=]+)' \| (.*)$/.exec(guide.command);
    assert.ok(pipeline, "oversized wrapper payload must travel outside the native command line");
    const [, payload, launch] = pipeline;
    assert.ok(payload.length > 32_767);
    assert.ok(launch.length < 32_767);
    const script = / -e '(.*)'$/.exec(launch)?.[1]?.replaceAll("''", "'");
    assert.ok(script);
    const copied = canRunPowerShell ? runCopiedCommand(guide.command, guide.shell, cwd)
      : spawnSync(process.execPath, ["--input-type=commonjs", "-e", script], { cwd, encoding: "utf8", input: payload + "\r\n" });
    assert.equal(copied.status, 0, copied.error?.message ?? copied.stderr);
    assert.deepEqual(JSON.parse(readFileSync(join(cwd, "captured.json"), "utf8")), ["", `--title=${title}`]);
  }
  for (const title of ["x".repeat(32_767), '😀'.repeat(16_400), '\\"'.repeat(9_000)]) {
    const guide = regenerationCommand({ title }, [process.execPath, capture], "win32");
    assert.equal(guide.command, undefined);
    assert.deepEqual(guide.argv, []);
    assert.equal(guide.input_required, true);
    assert.equal(guide.omission_reason, "windows_command_line_limit");
    assert.match(guide.message, /native command-line limit/);
  }
  const runtime = String.raw`C:\node.exe`;
  const prefix = `${runtime} capture.mjs --title=`;
  const atLimit = "x".repeat(32_766 - prefix.length);
  assert.ok(regenerationCommand({ title: atLimit }, [runtime, "capture.mjs"], "win32").command);
  assert.equal(regenerationCommand({ title: atLimit + "x" }, [runtime, "capture.mjs"], "win32").command, undefined);
  const oversizedLauncher = regenerationCommand({}, ["C:\\" + "a".repeat(32_500) + "\\node.exe"], "win32");
  assert.equal(oversizedLauncher.omission_reason, "windows_command_line_limit");
});

test("regeneration screens credentials before any replay representation", () => {
  const credential = "https://fixture:replay-secret@example.invalid/path";
  for (const platform of ["linux", "win32"] as const) {
    for (const options of [{ "item-url-base": credential }, { "item-url-base": "https:/fixture:replay-secret@example.invalid" },
      { "item-url-base": "https:f\tixture:replay-\tsecret@example.invalid" }, { "pm-arg": ["--path", `--url=${credential}`] },
      { title: `Notes ${credential}` }, { title: "Notes https:/fixture:replay-secret@example.invalid" },
      { "pm-arg": ["--url=https:f\tixture:replay-\tsecret@example.invalid"] }, { title: "https:fixture:replay-secret@example.invalid" },
      { "pm-arg": ["--url=https://fixture:replay-secret%40example.invalid"] }, { stdin: true, "item-url-base": credential },
      ...["'", '"', "<", ">"].map((char) => ({ title: `Notes https://fixture:replay${char}secret@example.invalid/path` })),
      { title: "Notes https://fixture:two words@example.invalid/path" },
      { title: "Notes https:/fixture:two words@example.invalid/path" },
      { title: "Notes https://fixture:multi word secret@example.invalid/path and more prose" },
      { title: "Notes https://fixture: spaced password@example.invalid/path" },
      { title: "Notes <//fixture:two words@example.invalid/path>" },
      { title: "Notes https://fixture:two words%40example.invalid/path" },
      { title: "Notes https://example.invalid/path,https://fixture:replay'secret@other.invalid/path" },
      { title: "Notes <//fixture:replay-secret@example.invalid/path>" },
      { title: "Reference =//fixture:replay-secret@example.invalid/path" },
      { title: "Reference url=s3://fixture:replay-secret@example.invalid/path" },
      { title: "Notes s3://fixture:replay-secret@example.invalid/path" },
      ...[":", ";", "!", ")", "`"].map((separator) => ({ title: `See${separator}s3+test://fixture:replay-secret@example.invalid/path` })),
      ...["\t", "\r", "\n"].map((control) => ({ title: `See:s3://fixture:replay${control}-secret@example.invalid/path` })),
      { title: "Notes s3://fixture:replay-secret%40example.invalid/path" }]) {
      const guidance = regenerationCommand(options, ["node", CLI], platform);
      assert.equal(guidance.command, undefined);
      assert.deepEqual(guidance.argv, []);
      assert.equal(guidance.argv_json, "[]");
      assert.equal(guidance.input_required, true);
      assert.match(guidance.message, /credentials supplied privately/);
    }
    const clean = regenerationCommand({ output: "C:\\fixture\\@scope\\notes.md", "item-url-base": "https://example.invalid/path" }, ["node", CLI], platform);
    assert.ok(clean.command);
    assert.ok(clean.argv.includes("--output=C:\\fixture\\@scope\\notes.md"));
  }
});

test("regeneration screens credentials in URL parameters", () => {
  const marker = "synthetic-credential-marker";
  const urls = [
    `https://example.invalid/path?view=full&access_token=${marker}`,
    `https://example.invalid/path?%41PI-Key=${marker}`,
    `https://example.invalid/path?secret_key=${marker}`,
    `https://example.invalid/path?AWS_Secret_Access_Key=${marker}`,
    `https://example.invalid/path?X-Api-Key=${marker}`,
    `https://example.invalid:bad/path?secret_key=${marker}`,
    `https://example.invalid:bad/path#refresh_token=${marker}`,
    `https://example.invalid:bad/path#note#refresh_token=${marker}`,
    `https://example.invalid/path?password=https:${marker}`,
    `https://example.invalid/path?view=full,https://other.invalid/path?password=https:${marker}`,
    `https://example.invalid/path?token=&token=${marker}`,
    `//example.invalid/path?X-Amz-Signature=${marker}`,
    `https://example.invalid/path#refresh_token=${marker}`,
    `https://example.invalid/path?oauth_token=${marker}`,
    `https://example.invalid/path#Provider-OAuth-Access-Token=${marker}`,
    `s3://example.invalid/path?%4Fauth_Refresh_Token=${marker}`,
    `https://example.invalid/path?oauth2_id_token=${marker}`,
    `https://example.invalid/path?oauth_signature=${marker}`,
    `https://example.invalid/path?oauth_token_secret=${marker}`,
    `https://example.invalid/path?oauth_client_secret=${marker}`,
    `https://example.invalid/path?Provider-OAuth2-Client-Assertion=${marker}`,
    `https://example.invalid/path#oauth_code_verifier=${marker}`,
    `https://example.invalid/path?oauth_code=${marker}`,
    `https://example.invalid/path?client_assertion=${marker}`,
    `https://example.invalid/callback?code=${marker}&state=state`,
    `https://example.invalid/path?%63ODE=${marker}`,
    `https://example.invalid/path#code_verifier=${marker}`,
    `https://example.invalid/path?code-verifier=${marker}`,
    `https://example.invalid:bad/path?%63ode_verifier=${marker}`,
  ];
  for (const platform of ["linux", "win32"] as const) {
    for (const url of urls) {
      for (const options of [{ "item-url-base": url }, { "pm-arg": [`--url=${url}`] }, { title: `Notes ${url}` },
        { title: `Notes ${url.replace(marker, `\t\r\n${marker}`)}` }]) {
        const denied = regenerationCommand(options, [process.execPath, "cli.js"], platform);
        assert.equal(denied.command, undefined);
        assert.deepEqual(denied.argv, []);
        assert.equal(denied.argv_json, "[]");
        assert.ok(denied.input_required);
        assert.ok(!JSON.stringify(denied).includes(marker));
      }
    }
  }
});

test("regeneration screens credentials after spaces in URL parameter values", () => {
  const marker = "synthetic-credential-marker";
  for (const platform of ["linux", "win32"] as const) {
    for (const title of [
      `Notes https://example.invalid/path?access_token= ${marker}`,
      `Notes <s3://example.invalid/path#code_verifier=  ${marker}>`,
      `Notes https://example.invalid:bad/path?%41PI-Key= ${marker}`,
      `Notes https://example.invalid/path?view=https:public&token= ${marker}`,
    ]) {
      const denied = regenerationCommand({ title }, [process.execPath, "cli.js"], platform);
      assert.equal(denied.omission_reason, "credentials");
      assert.deepEqual(denied.argv, []);
      assert.equal(denied.argv_json, "[]");
      assert.equal(denied.command, undefined);
      assert.ok(!JSON.stringify(denied).includes(marker));
    }
    for (const title of [
      "Notes https://example.invalid/path?access_token=",
      "Notes https://example.invalid/path#code_verifier= ",
      "Notes https://example.invalid/path?access_token=&view=full and more",
      "Notes https://example.invalid/path?view= full",
    ]) {
      const guide = regenerationCommand({ title }, [process.execPath, "cli.js"], platform);
      assert.ok(guide.command);
      assert.ok(guide.argv.includes(`--title=${title}`));
    }
  }
});

test("regeneration screens credentials within Markdown autolinks", () => {
  for (const suffix of [">", ">.", "> and more"]) {
    const title = "Notes <https://example.invalid/?access_token=" + suffix;
    const guide = regenerationCommand({ title }, [process.execPath, "cli.js"]);
    assert.ok(guide.command, "an empty parameter ends at the closing angle bracket");
    assert.ok(guide.argv.includes(`--title=${title}`));
  }
  assert.ok(regenerationCommand({ title: "Notes <https://example.invalid>ops@example.invalid" },
    [process.execPath, "cli.js"]).command);
  for (const title of [
    "Notes <https://example.invalid/?access_token=%3E>",
    "Notes <https://example.invalid/?access_token=synthetic-marker>",
    "Notes https://example.invalid/?access_token=>",
  ]) {
    const guide = regenerationCommand({ title }, [process.execPath, "cli.js"]);
    assert.equal(guide.omission_reason, "credentials", title);
  }
});

test("regeneration screens credentials after Unicode URL whitespace", () => {
  const marker = "synthetic-credential-marker";
  const whitespace = ["\v", "\f", "\u00a0", "\u1680", "\u2028", "\u2029", "\u202f", "\u205f", "\u3000", "\ufeff",
    ...Array.from({ length: 11 }, (_, i) => String.fromCharCode(0x2000 + i))];
  for (const platform of ["linux", "win32"] as const) {
    for (const char of whitespace) {
      for (const prefix of ["https://example.invalid/path?access_token=", "s3://example.invalid/path#code_verifier=",
        "https://example.invalid:bad/path?password="]) {
        const denied = regenerationCommand({ title: "Notes " + prefix + char + marker }, [process.execPath, "cli.js"], platform);
        assert.equal(denied.omission_reason, "credentials", "credential after U+" + char.codePointAt(0)?.toString(16));
        assert.deepEqual(denied.argv, []);
        assert.equal(denied.argv_json, "[]");
        assert.equal(denied.command, undefined);
        assert.doesNotMatch(denied.message, /synthetic-credential-marker/);
      }
    }
    const title = "Notes\u00a0 https://example.invalid/path?access_token=&view=full";
    const allowed = regenerationCommand({ title }, [process.execPath, "cli.js"], platform);
    assert.ok(allowed.command);
    assert.deepEqual(JSON.parse(allowed.argv_json), allowed.argv);
    assert.ok(allowed.argv.includes("--title=" + title));
  }
});

test("scoped Windows replay paths distinguish WebDAV UNC syntax from URL credentials", () => {
  const paths = [String.raw`\\server@SSL\DavWWWRoot\release notes.md`, String.raw`\\host.example.invalid@ssl@8443\notes.md`,
    String.raw`\\server@8080\DavWWWRoot\notes.md`, String.raw`\\?\UNC\server@SSL\DavWWWRoot\notes.md`, String.raw`\\server@SSL`];
  for (const platform of ["linux", "win32"] as const) {
    for (const path of paths) {
      const guide = regenerationCommand({ output: path, title: `Notes at ${path}` }, [process.execPath, "cli.js", "--path", path], platform);
      assert.ok(guide.command, "a WebDAV path is a usable replay argument");
      assert.deepEqual(guide.argv.slice(-3), [path, `--output=${path}`, `--title=Notes at ${path}`]);
      assert.deepEqual(JSON.parse(redactUrlCredentialsInText(guide.argv_json)), guide.argv);
    }
    const jsonTitle = JSON.stringify({ path: paths[0] });
    const allowed = regenerationCommand({ title: jsonTitle }, [process.execPath, "cli.js"], platform);
    assert.ok(allowed.command, "JSON-escaped WebDAV remains replayable");
    assert.ok(allowed.argv.includes(`--title=${jsonTitle}`));
    const privatePath = JSON.stringify({ path: String.raw`\\fixture:synthetic-marker@SSL\DavWWWRoot\notes` });
    assert.equal(regenerationCommand({ title: privatePath }, [process.execPath, "cli.js"], platform).omission_reason, "credentials");
    const privateBase = String.raw`{"path":"/docs?access_token\u003dsynthetic-json-base-marker"}`;
    assert.equal(regenerationCommand({ "item-url-base": privateBase }, [process.execPath, "cli.js"], platform).omission_reason, "credentials");
    const privateFlag = JSON.stringify({ option: "--item-url-base=/docs?access_token=synthetic-json-base-marker" });
    assert.equal(regenerationCommand({ title: privateFlag }, [process.execPath, "cli.js"], platform).omission_reason, "credentials");
    for (const title of ["https://fixture@SSL/notes", "//fixture@SSL/notes", String.raw`\\fixture:synthetic-marker@SSL\DavWWWRoot\notes`,
      String.raw`\\server@SSL\DavWWWRoot\notes https://example.invalid/callback?code=synthetic-marker`]) {
      const guide = regenerationCommand({ title }, [process.execPath, "cli.js"], platform);
      assert.equal(guide.command, undefined);
      assert.deepEqual(guide.argv, []);
      assert.match(guide.message, /credentials supplied privately/);
    }
    const ordinary = regenerationCommand({ title: "Build code=public", "item-url-base": "https://example.invalid/path?code=&code_verifier=&code_challenge=public&state=public" }, [process.execPath, "cli.js"], platform);
    assert.ok(ordinary.command);
  }
});

test("scoped Windows replay paths survive PM projection", () => {
  const pmRoot = String.raw`C:\repository-stem\.agents\pm`;
  const base = "https://example.invalid/@team?view=full&access_token=&oauth_token=&oauth_token_count=2&oauth_client_id=fixture&oauth_state=public";
  const prefix = "regeneration_argv=";
  for (const output of [String.raw`C:\repository-stem\@team\notes.md`, String.raw`C:\repository-stem\%40team\notes.md`]) {
    const guide = regenerationCommand({ output, "item-url-base": base }, [process.execPath, "cli.js", "--path", pmRoot], "win32");
    assert.ok(guide.command);
    assert.deepEqual(guide.argv.slice(-2), [`--output=${output}`, `--item-url-base=${base}`]);
    const fact = redactUrlCredentialsInText(prefix + guide.argv_json);
    const argv = JSON.parse(fact.slice(prefix.length));
    assert.deepEqual(argv, guide.argv);
    assert.deepEqual(JSON.parse(Buffer.from(guide.command.split(" ").at(-1)!, "base64").toString("utf8")), argv.slice(1));
  }
});

test("JSON replay only expands values affected by projected redaction", () => {
  const { regenerationArgvJson } = checkDriftTestSurface;
  const title = "--title=" + "Public release notes: Café 😀 & quotes \" ".repeat(25);
  const argv = ["pm", String.raw`C:\repository-stem\@team\cli.js`, "--path", String.raw`C:\repository-stem\.agents\pm`, title];
  const redact = (text: string) => text.replaceAll("repository-stem", "[redacted]");
  const encoded = regenerationArgvJson(argv, true, redact);
  assert.equal(redact(encoded), encoded);
  assert.deepEqual(JSON.parse(encoded), argv);
  assert.ok(encoded.includes(JSON.stringify(title)));
  assert.ok(encoded.length < JSON.stringify(argv).length + 150);
  const redactEscapes = (text: string) => redact(text).replaceAll(String.raw`\u0043:`, "[redacted]");
  const protectedArgv = regenerationArgvJson(argv, true, redactEscapes);
  assert.equal(redactEscapes(protectedArgv), protectedArgv);
  assert.deepEqual(JSON.parse(protectedArgv), argv);
  const wholeVector = (text: string) => text.replace(/"pm",\s*"C:/gu, "[redacted]");
  const fallback = regenerationArgvJson(argv, true, wholeVector);
  assert.equal(wholeVector(fallback), fallback);
  assert.deepEqual(JSON.parse(fallback), argv);
  assert.deepEqual(JSON.parse(regenerationArgvJson(argv, true, null)), argv);
});

test("scoped Windows replay paths stay compact under JSON-aware host projection", () => {
  const { regenerationArgvJson } = checkDriftTestSurface;
  const launcher = String.raw`D:\checkout\pm-changelog\node_modules\@unbrained\pm-cli\dist\cli.js`;
  const pmRoot = String.raw`C:\Temp\pm-drift\.agents\pm`;
  const title = String.raw`--title=C:\work\node_modules\@unbrained\pm-cli\notes.md`;
  const argv = [String.raw`C:\runtime\node.exe`, launcher, "--path", pmRoot, "changelog", "generate", title];
  /** Model hosts that redact drive-qualified scoped words, whatever the installed host does. */
  const projectWord = (word: string): string => redactUrlCredentialsInText(word).replace(/[A-Z]:\\.*@.*/u, "[redacted]");
  /** Model a host decoding JSON string values within a compact token. */
  const project = (text: string): string => text.replace(/\S+/gu, (token) => {
    if (!token.startsWith("[") || !token.endsWith("]")) return projectWord(token);
    const words = JSON.parse(token) as string[];
    const projected = words.map(projectWord);
    return projected.some((word, index) => word !== words[index]) ? JSON.stringify(projected) : token;
  });
  const guide = regenerationCommand({}, argv, "win32");
  const encoded = regenerationArgvJson(argv, true, project);
  assert.ok(encoded.startsWith("[ "), "a changed compact vector needs the spaced form");
  assert.equal(project(encoded), encoded);
  assert.equal(project(`regeneration_argv=${encoded}`), `regeneration_argv=${encoded}`);
  assert.deepEqual(JSON.parse(encoded), argv);
  assert.ok(encoded.length < JSON.stringify(argv).length + 32);
  assert.match(readFileSync("docs/usage.md", "utf8"), /include JSON whitespace and escapes for scoped Windows paths/u);
  const payload = {
    title: "Changelog is out of date.",
    detail: "A historical rendering profile matched.",
    required: guide.command,
    verification_errors: [`regeneration_argv=${encoded}`, "regeneration_shell=powershell"],
    details: { regeneration_argv_json: encoded, regeneration_command: guide.command },
  };
  assert.ok(extensionTestSurface.hostedDriftPayloadFits(payload, true, { text: 768, json: 900 }));
});

test("regeneration screens credentials inside JSON arguments before encoding replay", () => {
  const title = String.raw`C:\work\node_modules\@unbrained\pm-cli\notes.md`;
  const invocation = ["pm", "changelog", "generate", `--title=${title}`];
  const privateValues = [
    String.raw`["https://fixture:synthetic-json-secret\u0040example.invalid/path"]`,
    String.raw`{"value":"https://example.invalid/path?access_token\u003dsynthetic-json-secret"}`,
    String.raw`{"https\u003a//fixture:synthetic-json-secret\u0040example.invalid/path":true}`,
    JSON.stringify([String.raw`["https\u003a//fixture:synthetic-json-secret\u0040example.invalid/path"]`]),
  ];
  for (const value of privateValues) {
    const guide = regenerationCommand({ "exclude-tag": value }, invocation, "linux");
    assert.equal(guide.omission_reason, "credentials");
    assert.equal(guide.command, undefined);
    assert.deepEqual(guide.argv, []);
    assert.equal(guide.argv_json, "[]");
    assert.match(guide.message, /credentials supplied privately/u);
  }
  for (const value of [JSON.stringify({ flag: false, number: 2, empty: null,
    selector: [title, "https://example.invalid/path?access_token="] }), "[ordinary title", String.raw`Notes "legacy \q escape"`]) {
    const guide = regenerationCommand({ "exclude-tag": value }, invocation, "linux");
    assert.ok(guide.command);
    assert.deepEqual(JSON.parse(guide.argv_json), [...invocation, `--exclude-tag=${value}`]);
  }
});

test("regeneration screens credentials in original and decoded replay arguments", async (t) => {
  const marker = "synthetic-duplicate-marker";
  const privateUrl = `https://fixture:${marker}@example.invalid/path`;
  const escapedUrl = String.raw`"https\u003a//fixture:${marker}\u0040example.invalid/path"`;
  const options = [
    ["duplicate credential first", `{"url":"${privateUrl}","url":null}`],
    ["duplicate credential last", `{"url":null,"url":"${privateUrl}"}`],
    ["nested duplicate credential", `{"outer":[{"url":"${privateUrl}","url":null}]}`],
    ["unclosed JSON string with literal credentials", `{"url":"${privateUrl}`],
    ["escaped URL credentials", `{"url":${escapedUrl}}`],
    ["escaped duplicate credential", `{"url":${escapedUrl},"url":null}`],
    ["JSON string inside a JSON string", JSON.stringify(escapedUrl)],
    ["TOON field with an encoded JSON string", `url: ${JSON.stringify(escapedUrl)}`],
  ] as const;
  for (const [label, title] of options) {
    await t.test(label, () => {
      const flags = { title };
      assert.equal(regenerationOptionsCarryCredentials(flags), true);
      for (const platform of ["linux", "win32"] as const) {
        const guide = regenerationCommand(flags, [process.execPath, "cli.js"], platform);
        assert.equal(guide.omission_reason, "credentials");
        assert.deepEqual(guide.argv, []);
        assert.equal(guide.argv_json, "[]");
        assert.equal(guide.command, undefined);
        assert.doesNotMatch(guide.message, new RegExp(marker, "u"));
      }
    });
  }
});

test("regeneration preserves ordinary titles across shells and diagnostics", (t) => {
  const title = "Contact:security_ops@example.invalid — Café\n";
  const output = String.raw`C:\repository-stem\@team\notes.md`;
  for (const platform of ["linux", "win32"] as const) {
    const relative = regenerationCommand({ "item-url-base": "/docs?access_token=synthetic-token" }, [process.execPath, "cli.js"], platform);
    assert.ok(relative.input_required);
    const publicLink = regenerationCommand({ "item-url-base": "https://example.invalid:bad/path?view=https:public" }, [process.execPath, "cli.js"], platform);
    assert.ok(publicLink.command);
    // A public link followed by a prose email stays replayable with or without
    // a path, and so does one with a port: joining those with the later prose
    // email would invent URL userinfo that is not there.
    for (const publicTitle of [
      "Notes https://example.invalid and user@example.invalid today",
      "Notes https://example.invalid/path and user@example.invalid today",
      "Notes https://example.invalid:8080 and user@example.invalid today",
      "Notes https://example.invalid:bad/path and user@example.invalid today",
      "Notes https://example.invalid:bad /path and user@example.invalid today",
    ]) {
      const spaced = regenerationCommand({ title: publicTitle }, [process.execPath, "cli.js"], platform);
      assert.ok(spaced.command, publicTitle);
      assert.ok(spaced.argv.includes(`--title=${publicTitle}`));
    }
    const guide = regenerationCommand({ title, output }, [process.execPath, "cli.js"], platform);
    assert.ok(guide.command);
    assert.ok(guide.argv.includes(`--title=${title}`));
    assert.equal(redactUrlCredentialsInText(guide.command), guide.command);
    assert.deepEqual(JSON.parse(redactUrlCredentialsInText(guide.argv_json)), guide.argv);
  }
  if (process.platform !== "win32") {
    const scratch = mkdtempSync(join(tmpdir(), "pm-replay-literals-"));
    t.after(() => rmSync(scratch, { recursive: true, force: true }));
    const script = join(scratch, "capture.mjs");
    writeFileSync(script, "console.log(JSON.stringify(process.argv.slice(2)))\n");
    const guidance = regenerationCommand({ title, output }, [process.execPath, script, ""], "linux");
    const result = runCopiedCommand(guidance.command!, "posix", scratch);
    assert.equal(result.status, 0, result.error?.message ?? result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), guidance.argv.slice(2));
  }
});

test("documented drift proof isolates the host-argv and Windows quoting mutations", () => {
  const entry = new URL("../scripts/prove-check-generator-drift-revert.ts", import.meta.url).href;
  const script = `import { proveGeneratorDrift } from ${JSON.stringify(entry)};
    await proveGeneratorDrift(/^(host-argv-replay|posix-only-windows-command)$/);`;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    encoding: "utf8", timeout: 240_000,
    env: childEnvironment({ ...process.env }),
  });
  assert.equal(result.status, 0, result.error?.message ?? result.stdout + result.stderr);
  const receipts = result.stdout.trim().split(/\r?\n/).map((line) => JSON.parse(line) as Record<string, unknown>);
  assert.deepEqual(receipts.find((receipt) => receipt.mutation === "host-argv-replay"),
    { mutation: "host-argv-replay", fixed_pass: 1, reverted_fail: 1, restored_pass: 1 });
  assert.deepEqual(receipts.find((receipt) => receipt.mutation === "posix-only-windows-command"),
    { mutation: "posix-only-windows-command", fixed_pass: 1, reverted_fail: 1, restored_pass: 1 });
});

test("regeneration screens credentials in bounded time on long separator runs", () => {
  const entry = new URL("../src/check-drift.ts", import.meta.url).href;
  const script = `import assert from "node:assert/strict";
    import { regenerationCommand } from ${JSON.stringify(entry)};
    for (const title of ["!:" + "=!:".repeat(240_000), "Notes " + "https://example.invalid:bad ".repeat(12_000)]) {
      const guidance = regenerationCommand({ title }, [process.execPath, "cli.js"], "linux");
      assert.equal(guidance.argv[2], "--title=" + title);
      assert.ok(guidance.command);
    }`;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", timeout: 30_000 });
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
});

test("standalone diagnostics withhold links in unidentified samples when the diff is suppressed", async (t) => {
  const f = await fixture(t);
  const current = readFileSync(f.output, "utf8");
  const privateLink = "https://private.invalid/private-sample-a";
  const bareUrl = "https://private.invalid/private-sample-b";
  const privateMarker = /private-sample-[ab]/u;
  const committed = current.replace(/^- /m, `- See [notes](${privateLink})\n- See ${bareUrl}\n- `);
  assert.notEqual(committed, current);
  writeFileSync(f.output, committed);
  const text = f.run(["--check", "--mode=prepend", "--no-check-diff"]);
  assert.equal(text.status, 1, text.stderr);
  assert.match(text.stderr, /Unidentified: committed .* #1 \[text withheld\]/u);
  assert.doesNotMatch(text.stdout + text.stderr, privateMarker);
  const json = f.run(["--check", "--mode=prepend", "--no-check-diff", "--json"]);
  assert.equal(json.status, 1, json.stderr);
  const { drift } = JSON.parse(json.stdout);
  assert.deepEqual(drift.unidentified_rows.slice(0, 2).map(({ row, text }: { row: number; text: string }) => [row, text]),
    [[1, "[text withheld]"], [2, "[text withheld]"]]);
  assert.doesNotMatch(json.stdout + json.stderr, privateMarker);
});

test("standalone diagnostics withhold a credential-bearing regeneration", async (t) => {
  const f = await fixture(t);
  const credentials = [
    "https://fixture:replay-secret@example.invalid/path",
    "https://example.invalid/path?access_token=replay-secret",
    "https://example.invalid/path?oauth_token=replay-secret",
  ];
  for (const credential of credentials) {
    rmSync(f.output, { force: true });
    const args = ["--item-url-base", credential, "--mode", "prepend"];
    assert.equal(f.run(args).status, 0);
    const current = readFileSync(f.output, "utf8");
    writeFileSync(f.output, current.replace("# Changelog\n", "# Changelog\n\n## Unreleased\n\nNo changes.\n"));
    for (const extra of [[], ["--json"]]) {
      const checked = f.run([...args, "--check-pending", ...(credential.includes("?") ? ["--no-check-diff"] : []), ...extra]);
      assert.equal(checked.status, 1, checked.stderr);
      assert.match(checked.stdout + checked.stderr, /credentials supplied privately/);
      assert.doesNotMatch(checked.stdout + checked.stderr, /replay-secret/);
      if (extra.length) {
        const json = JSON.parse(checked.stdout);
        assert.equal(json.regeneration_command, undefined);
        assert.deepEqual(json.regeneration_argv, []);
        assert.equal(json.regeneration_input_required, true);
      }
    }
  }
  for (const query of ["oauth_token=synthetic-title-marker", "code=synthetic-title-marker&state=state"]) {
    const title = `Notes https://example.invalid/callback?${query}`;
    const args = ["--title", title, "--mode", "prepend"];
    rmSync(f.output);
    assert.equal(f.run(args).status, 0);
    const current = readFileSync(f.output, "utf8");
    writeFileSync(f.output, current.replace(`# ${title}\n`, `# ${title}\n\n## Unreleased\n\nNo changes.\n`));
    const checked = f.run([...args, "--check-pending", "--json"]);
    assert.equal(checked.status, 1, checked.stderr);
    assert.match(checked.stderr, /--- committed/);
    const receipt = JSON.parse(checked.stdout);
    assert.equal(receipt.regeneration_command, undefined);
    assert.deepEqual(receipt.regeneration_argv, []);
    assert.equal(receipt.regeneration_input_required, true);
    assert.doesNotMatch(checked.stdout, /synthetic-title-marker/);

    writeFileSync(f.output, current.replace("Delivered check-alpha", "Changed published entry"));
    const manual = f.run([...args, "--check-pending", "--json", "--no-check-diff"]);
    assert.equal(manual.status, 1, manual.stderr);
    const manualReceipt = JSON.parse(manual.stdout);
    assert.match(manualReceipt.remedy, /original options privately with --check-preview/);
    assert.equal(manualReceipt.regeneration_command, undefined);
    assert.doesNotMatch(manual.stdout + manual.stderr, /synthetic-title-marker/);
  }
});

test("copied-command fixtures support reported POSIX and PowerShell shells", () => {
  const host = resolveInstalledPmCommand();
  for (const platform of ["linux", "win32"] as const) {
    const guidance = extensionRegenerationCommand({ output: "notes' quoted.md" }, "project root", false, platform);
    const prefix = platform === "win32" ? [host.bin, ...host.argsPrefix] : ["pm"];
    assert.deepEqual(guidance.argv, [...prefix, "--path", "project root", "changelog", "generate", "--output=notes' quoted.md"]);
    assertCopiedCommand(guidance.command!, guidance.argv, guidance.shell);
    const script = guidance.shell === "powershell" ? "copied.ps1" : "copied.sh";
    const [interpreter, args] = copiedCommandInvocation(script, guidance.shell);
    assert.equal(args.at(-1), script);
    if (guidance.shell === "powershell") {
      assert.ok(["powershell.exe", "pwsh", process.env.PM_TEST_POWERSHELL].includes(interpreter));
      assert.ok(args.includes("-File"));
      assert.ok(guidance.command!.startsWith(powerShellPrefix));
    } else {
      assert.equal(interpreter, "sh");
      assert.deepEqual(args, [script]);
    }
  }
});

test("the refusal exposes the same recovery command with POSIX and PowerShell quoting", () => {
  for (const platform of ["linux", "win32"] as const) {
    const guidance = regenerationCommand({ "release-version": "1.2.0", check: true }, ["pm", "--path", "project root", "changelog", "generate"], platform);
    const refusal = `What is required:\r\n  ${guidance.command}\r\n\r\nWhat happened:\r\n  Changelog drifted\r\n`;
    assertCopiedCommand(requiredCommand(refusal), guidance.argv, guidance.shell);
    assert.ok(!guidance.argv.includes("--check"));
  }
});

test("stdin regeneration requires the original pipe rather than a silently different command", async (t) => {
  const f = await fixture(t);
  const generated = readFileSync(f.output, "utf8");
  writeFileSync(f.output, generated.replace("# Changelog\n", "# Changelog\n\n## Unreleased\n\nNo changes.\n"));
  const input = JSON.stringify({ items: (await listAllComplete({}, { pmRoot: f.pmRoot })).items });
  const args = ["--stdin", "--pm-root", f.pmRoot, "--output", f.output, "--version", "1.2.0", "--date", "2026-11-01", "--mode", "prepend", "--check-pending"];
  for (const extra of [[], ["--json"]]) {
    const result = spawnSync(process.execPath, [CLI, ...args, ...extra], { cwd: f.cwd, input, encoding: "utf8" });
    assert.equal(result.status, 1);
    if (extra.length) {
      const receipt = JSON.parse(result.stdout);
      assert.equal(receipt.regeneration_input_required, true);
      assert.equal(receipt.regeneration_command, undefined);
      assert.ok(receipt.regeneration_argv.includes("--stdin"));
      assert.match(receipt.message, /requires the same stdin input or original pipe/);
    } else assert.match(result.stderr, /requires the same stdin input or original pipe/);
  }
});

test("same-version reorder never becomes an upgrade even when a supplied renderer reproduces it", async (t) => {
  const f = await fixture(t);
  const current = readFileSync(f.output, "utf8");
  const entries = current.split("\n").filter((line) => line.startsWith("- "));
  const reordered = current.replace(entries.join("\n"), [...entries].reverse().join("\n"));
  assert.equal(classify(reordered, current, () => reordered, { current: RENDERING_VERSION, previous: RENDERING_VERSION }), "tracker_changed");
  assert.equal(classify(reordered, current, () => reordered, { current: RENDERING_VERSION, previous: PREVIOUS_RENDERING_VERSION }), "reorder_only");
  assert.equal(classify(reordered, current, () => current, { current: RENDERING_VERSION, previous: PREVIOUS_RENDERING_VERSION }), "tracker_changed");
  await runUpdate("check-beta", { completedAt: "2026-11-02T00:00:00Z" }, { path: f.pmRoot });
  const checked = f.run(["--check", "--json", "--mode=prepend"]);
  assert.equal(checked.status, 1);
  const receipt = JSON.parse(checked.stdout);
  assert.equal(receipt.classification, "tracker_changed");
  assert.match(receipt.message, /completed_at edit or manual reorder/);
  assert.doesNotMatch(receipt.message, /one-time regeneration/);
});

test("blank-separated multiline details remain attached to their entry during reorder classification", async (t) => {
  const f = await fixture(t);
  const markdown = readFileSync(f.output, "utf8");
  const header = markdown.slice(0, markdown.indexOf("\n- ") + 1);
  const before = header + "- Alpha\n\n  Details for Alpha\n- Beta\n\n\n  Details for Beta\n";
  const wrong = header + "- Beta\n\n  Details for Alpha\n- Alpha\n\n\n  Details for Beta\n";
  const correct = header + "- Beta\n\n\n  Details for Beta\n- Alpha\n\n  Details for Alpha\n";
  assertOnlyWholeEntriesReorder(before, wrong, correct);
});

test("lazy paragraph continuations travel with entries rather than their old slots", () => {
  const before = "# Changelog\n\n## 1.0.0\n\n- Alpha\ncontinued for Alpha\n- Beta\ncontinued for Beta\n";
  const wrong = before.replace("- Alpha", "- TEMP").replace("- Beta", "- Alpha").replace("- TEMP", "- Beta");
  const correct = "# Changelog\n\n## 1.0.0\n\n- Beta\ncontinued for Beta\n- Alpha\ncontinued for Alpha\n";
  assertOnlyWholeEntriesReorder(before, wrong, correct);
  assert.equal(classifyCheckDrift("- Alpha\n- Beta\n", "- Beta\n- Alpha\n", () => "- Alpha\n- Beta\n"), "reorder_only");
  for (const boundary of ["### Next", "---", "```", "~~~", "> quoted", "1. numbered", "+ other", "<div>"]) {
    const original = `- Alpha\n${boundary}\n- Beta\n`;
    const moved = `- Beta\n${boundary}\n- Alpha\n`;
    assert.equal(isEntryReorder(original, moved), boundary === "---" || boundary === "> quoted" || boundary === "1. numbered" || boundary === "+ other" || boundary === "<div>", boundary);
  }
});

test("historical dependency profiles reproduce published subject-matcher bytes in both Git window modes", async (t) => {
  const { cwd, root: pmRoot } = await trackerFixture(t, "pm-historical-deps-", "render");
  initGitFixture(cwd);
  const env = { ...fixtureEnvironment(), GIT_AUTHOR_DATE: "2026-11-01T00:00:00Z", GIT_COMMITTER_DATE: "2026-11-01T00:00:00Z" };
  for (const subject of ["CHORE(deps): bump lower fixture (#1)", "chore(deps): Bump upper fixture (#2)", "build(DePs-DeV): bump mixed fixture (#3)"]) {
    writeFileSync(join(cwd, "fixture.txt"), subject);
    execFileSync("git", ["add", "fixture.txt"], { cwd, env: childEnvironment(env) });
    execFileSync("git", ["-c", "user.name=unbrained", "-c", "user.email=1153461+unbraind@users.noreply.github.com", "commit", "-m", subject], { cwd, env: childEnvironment(env), stdio: "pipe" });
  }
  execFileSync("git", ["tag", "v1.0.0"], { cwd, env: childEnvironment(env) });
  const items = (await listAllComplete({}, { pmRoot })).items;
  const published = "# Changelog\n\n## 1.0.0\n\n### Dependencies\n\n- Bump lower fixture (#1)\n";
  const modern = published.replace("- Bump lower fixture", "- Bump mixed fixture (#3)\n- Bump upper fixture (#2)\n- Bump lower fixture");
  for (const extra of [{}, { releaseWindows: [{ heading: "1.0.0", releaseTag: "v1.0.0" }] }]) {
    const options = { items, gitCwd: cwd, version: "1.0.0", dependencyUpdates: true, ...extra };
    for (const profile of HISTORICAL_RENDERING_VERSIONS) assert.equal(createChangelog(options, undefined, profile).markdown, ["2026.12.22", "2026.12.19", "2026.12.18", "2026.12.13-2", "2026.12.13-1", "2026.12.12-1", "2026.12.11-1", "2026.12.4", "2026.11.29-1", "2026.11.29", "2026.11.12"].includes(profile) ? modern : published, profile);
    const current = createChangelog(options).markdown;
    assert.equal(current, modern);
    assert.deepEqual(diagnoseCheckDrift(published, current, RENDERING_VERSION, HISTORICAL_RENDERING_VERSIONS.map((version) => ({ version,
      changedIn: RENDERING_PROFILES[version].changedIn, render: () => createChangelog(options, undefined, version).markdown }))),
    { classification: "rendering_changed", comparedVersion: "2026.11.11", changedIn: "2026.11.12" });
  }
});

test("every rendering-change item has a published or pending consumer upgrade catalog action", async () => {
  const items = (await listAllComplete({}, { pmRoot: resolve(".agents/pm") })).items.filter((item) => item.tags?.includes("rendering-change"));
  assert.ok(items.length >= 4);
  for (const expected of ["pmc-total-item-order", "pmc-contract-changes", "pmc-stable-itemless-check", "pmc-no-empty-unreleased-337"]) assert.ok(items.some((item) => item.id === expected));
  await assert.doesNotReject(async () => {
    for (const item of items) {
      const report = typeof item.release === "string"
        ? await readConsumerUpgrades(resolve(".agents/pm"), { audience: "operator", from: "0.0.0", to: item.release })
        : buildConsumerUpgrades({ items: [{ ...item, release: RENDERING_VERSION }], audience: "operator", from: "0.0.0", to: RENDERING_VERSION });
      // A synthetic publication preview validates pending declarations without
      // inventing a delivery release in the native tracker.
      if (item.id === "pmc-no-empty-unreleased-337" && item.release === undefined) {
        assert.ok(report.steps.some((step) => step.id === "regenerate-changelog-prepend-cleanup-337"));
        const published = await readConsumerUpgrades(resolve(".agents/pm"), { audience: "operator", from: "2026.11.10", to: RENDERING_VERSION });
        assert.ok(!published.steps.some((step) => step.attribution.some((ref) => ref.item === item.id)));
      }
      assert.ok(report.steps.some((step) => step.attribution.some((ref) => ref.item === item.id)), `${item.id} needs an upgrade action`);
    }
  });
});


test("registered generate checks share diagnoses, remedies and nonzero typed receipts on a real tracker", async (t) => {
  const f = await fixture(t, "pm-path-scope-");
  const scopedOutput = join(f.cwd, "@team", "scoped-notes.md");
  mkdirSync(dirname(scopedOutput));
  f.output = scopedOutput;
  installFixtureExtension(f.pmRoot);
  const originalArgv = process.argv;
  process.argv = [process.execPath, "custom-extension-host.js", "pm", "changelog", "generate"];
  t.after(() => { process.argv = originalArgv; });
  const activation = await activateExtensionForTest(extension, { name: "pm-changelog", capabilities: ["commands", "schema", "importers", "renderers"] });
  assert.deepEqual(activation.failed, []);
  const options = { output: f.output, title: quotedTitle, releaseVersion: "1.2.0", date: "2026-11-01", contributors: false, "emoji-prefix": undefined };
  const run = (extra = {}) => runRegisteredCommandForTest(activation.commands, { command: "changelog generate", options: { ...options, mode: "prepend", ...extra }, pmRoot: f.pmRoot });
  await run();
  const current = readFileSync(f.output, "utf8");
  const entries = current.split("\n").filter((line) => line.startsWith("- "));
  writeFileSync(f.output, current.replace(entries.join("\n"), [...entries].reverse().join("\n")));
  await assert.rejects(() => run({ check: true }), (error: unknown) => {
    assert.ok(error instanceof PmCliError);
    assert.equal(error.exitCode, 1);
    assert.equal(error.code, "tracker_changed");
    assert.match(error.message, /completed_at edit or manual reorder/);
    assert.equal(error.context.required, undefined);
    assert.deepEqual(error.context.details?.drift, observeCheckDrift(readFileSync(f.output, "utf8"), current));
    return true;
  });
  // A plain destination exercises the host's own text, JSON and TOON receipts
  // without the scoped path that Windows projection may redact.
  const plainOutput = join(f.cwd, "CHANGELOG.md");
  const hostArgs = ["--path", f.pmRoot, "changelog", "generate", "--release-version=1.2.0", "--date=2026-11-01", "--output=CHANGELOG.md", "--mode=prepend", "--check"];
  const installedHost = resolveInstalledPmCommand();
  const runHost = (args: string[]) => spawnSync(installedHost.bin, [...installedHost.argsPrefix, ...args],
    { cwd: f.cwd, env: childEnvironment({ ...process.env }), encoding: "utf8" });
  assert.equal(runHost(hostArgs.slice(0, -1)).status, 0, "create the plain destination once");
  const plainCurrent = readFileSync(plainOutput, "utf8");
  const plainEntries = plainCurrent.split("\n").filter((line) => line.startsWith("- "));
  writeFileSync(plainOutput, plainCurrent.replace(plainEntries.join("\n"), [...plainEntries].reverse().join("\n")));
  const hostText = runHost(hostArgs);
  assert.equal(hostText.status, 1, hostText.stderr);
  const failureText = hostText.stdout + hostText.stderr;
  assert.match(failureText, /Membership changed: false. Order-only: true./);
  assert.match(failureText, /Moved: /);
  assert.doesNotMatch(failureText, /regeneration_(argv|shell)=/);
  const hostJson = runHost(["--json", ...hostArgs]);
  assert.equal(hostJson.status, 1, hostJson.stderr);
  const payload = JSON.parse(hostJson.stdout || hostJson.stderr);
  assert.deepEqual(payload.details.drift, observeCheckDrift(readFileSync(plainOutput, "utf8"), plainCurrent));
  assert.equal(payload.details.rendering_version, RENDERING_VERSION);
  assert.equal(payload.details.regeneration_argv, undefined);
  assert.equal(payload.details.regeneration_command, undefined);
  const legacyVersions = [
    `rendering_version=${RENDERING_VERSION}`,
    `previous_rendering_version=${PREVIOUS_RENDERING_VERSION}`,
  ];
  assert.deepEqual(payload.verification_errors, legacyVersions);
  const explicitJson = runHost(["--output-format", "json", ...hostArgs]);
  assert.equal(explicitJson.status, 1, explicitJson.stderr);
  assert.deepEqual(JSON.parse(explicitJson.stdout || explicitJson.stderr).verification_errors, legacyVersions);
  const reordered = readFileSync(f.output, "utf8");
  const extraHistory = "\n## 0.1.0\n\nKeep these older release notes.\n";
  writeFileSync(f.output, reordered + extraHistory);
  const { result: directPreview } = await run({ checkPreview: true, mode: "prepend" });
  assert.ok(directPreview && typeof directPreview === "object" && "changelog" in directPreview);
  assert.equal(directPreview.changelog, current + extraHistory);
  const plainReordered = readFileSync(plainOutput, "utf8");
  writeFileSync(plainOutput, plainReordered + extraHistory);
  const strictArgs = [...hostArgs, "--check-pending"];
  const manual = runHost(["--json", ...strictArgs]);
  assert.equal(manual.status, 1, manual.stderr);
  const remedy = JSON.parse(manual.stdout || manual.stderr).details.remedy;
  assert.match(remedy, /Manual repair required.*JSON `changelog` field/u);
  const previewCommand = /^Preview: (.+)$/mu.exec(remedy);
  assert.ok(previewCommand, remedy);
  const preview = runCopiedCommand(previewCommand[1]!, regenerationCommand({}, []).shell, f.cwd,
    { ...process.env, PATH: dirname(PM) + delimiter + process.env.PATH });
  assert.equal(preview.status, 0, preview.stderr);
  const markdown = JSON.parse(preview.stdout).changelog;
  assert.equal(readFileSync(plainOutput, "utf8"), plainReordered + extraHistory);
  assert.equal(markdown, plainCurrent + extraHistory);
  writeFileSync(plainOutput, markdown);
  assert.equal(runHost(strictArgs).status, 0);
  writeFileSync(plainOutput, plainReordered);
  const hostToon = runHost(["--output-format", "toon", ...hostArgs]);
  assert.equal(hostToon.status, 1, hostToon.stderr);
  // The structured TOON details render only where the invocation projection
  // leaves the installed entry path intact; Windows falls back to the plain
  // diagnostic, which the copied-command checks above already cover.
  if (process.platform !== "win32") {
    assert.match(hostToon.stdout + hostToon.stderr, /"order_only": true/);
    assert.doesNotMatch(hostToon.stdout + hostToon.stderr, /^\s*order_only: true$/mu);
  }
  writeFileSync(plainOutput, plainCurrent.replace("# Changelog\n", "# Changelog\n\n## Unreleased\n\nNo changes.\n"));
  const upgradeJson = runHost(["--json", ...hostArgs, "--check-pending"]);
  assert.equal(upgradeJson.status, 1, upgradeJson.stderr);
  const upgrade = JSON.parse(upgradeJson.stdout || upgradeJson.stderr);
  assert.equal(upgrade.error_code ?? upgrade.code, "rendering_changed");
  const upgradeArgvFact = (upgrade.verification_errors as string[]).find((line) => line.startsWith("regeneration_argv="));
  assert.ok(upgradeArgvFact, upgradeJson.stdout || upgradeJson.stderr);
  assert.deepEqual(JSON.parse(upgradeArgvFact.slice("regeneration_argv=".length)), hostedReceiptArgv(upgrade.details));
  assert.deepEqual(upgrade.verification_errors, [
    ...legacyVersions,
    `rendering_changed_in=${upgrade.details.rendering_changed_in}`,
    `compared_rendering_version=${upgrade.details.compared_rendering_version}`,
    upgradeArgvFact,
    `regeneration_shell=${upgrade.details.regeneration_shell}`,
  ]);
  const usage = readFileSync(resolve("docs/usage.md"), "utf8").replace(/\s+/gu, " ");
  assert.ok(usage.includes("A rendering upgrade includes the `regeneration_argv` and `regeneration_shell` facts when the replay fits the diagnostic budget."));
  writeFileSync(plainOutput, plainCurrent.replace("# Changelog\n", "# Former title\n\n## Unreleased\n\n### Fixed\n\n- Stale (pending)\n"));
  for (const flags of [[], ["--check-pending"]]) {
    const result = runHost(["--json", ...hostArgs, "--mode=replace", ...flags]);
    assert.equal(result.status, 1, result.stderr);
    const drift = JSON.parse(result.stdout || result.stderr).details.drift;
    assert.deepEqual(drift.affected_sections, flags.length ? ["Unreleased"] : []);
    assert.deepEqual(drift.unidentified_rows?.map(({ section }: { section: string }) => section), flags.length ? ["Unreleased"] : undefined);
  }
  const heading = `# ${quotedTitle}\n`;
  const legacy = current.replace(heading, heading + "\n## Unreleased\n\nNo changes.\n");
  writeFileSync(f.output, legacy);
  await assert.rejects(() => run({ checkPending: true, mode: "prepend" }), (error: unknown) => {
    assert.ok(error instanceof PmCliError);
    assert.equal(error.code, "rendering_changed");
    assert.match(error.message, /this is a one-time regeneration after a pm-changelog upgrade/);
    assert.ok(error.context.required);
    assert.ok(!error.message.includes(error.context.required));
    assert.ok(!error.context.required.includes("--releaseVersion"));
    assert.ok(!error.context.required!.includes("custom-extension-host.js"));
    const argvFact = error.context.verification_errors!.find((line) => line.startsWith("regeneration_argv="))!;
    const argv = JSON.parse(argvFact.slice("regeneration_argv=".length)) as string[];
    assert.deepEqual(argv, hostedReceiptArgv(error.context.details));
    const shell = regenerationCommand({}, argv).shell;
    assert.ok(error.context.verification_errors?.includes(`regeneration_shell=${shell}`));
    assert.deepEqual(error.context.verification_errors, [
      ...legacyVersions,
      `rendering_changed_in=${error.context.details?.rendering_changed_in}`,
      `compared_rendering_version=${error.context.details?.compared_rendering_version}`,
      argvFact,
      `regeneration_shell=${shell}`,
    ]);
    assertCopiedCommand(error.context.required!, argv, shell);
    const host = resolveInstalledPmCommand();
    const prefix = shell === "powershell" ? [host.bin, ...host.argsPrefix] : ["pm"];
    assert.deepEqual(argv.slice(0, prefix.length + 2), [...prefix, "--path", f.pmRoot]);
    assert.ok(argv.includes("--release-version=1.2.0"));
    assert.ok(!argv.some((argument: string) => argument.startsWith("--releaseVersion")));
    assert.ok(argv.includes(`--title=${quotedTitle}`));
    assert.deepEqual(argv.slice(argv.indexOf("changelog"), argv.indexOf("changelog") + 2), ["changelog", "generate"]);
    assert.equal(argv.filter((arg: string) => arg === "pm").length, shell === "powershell" ? 0 : 1);
    const copied = runCopiedCommand(error.context.required!, shell, f.cwd,
      { ...process.env, PATH: dirname(PM) + delimiter + process.env.PATH, DO_NOT_TRACK: "1", PM_AUTHOR: "codex-changelog339-1111", PM_TELEMETRY_SOURCE_CONTEXT: "automation" });
    assert.equal(copied.status, 0, copied.stdout + copied.stderr);
    assert.equal(readFileSync(f.output, "utf8"), current);
    assert.equal(current.split("\n")[0], `# ${quotedTitle}`);
    return true;
  });
  const childEnv = { ...process.env, PATH: dirname(PM) + delimiter + process.env.PATH, PM_TELEMETRY_DISABLED: "1", PM_SENTRY_DISABLED: "1" };
  const host = resolveInstalledPmCommand();
  const receipts = [{ runtime: host.bin, json: false }, { runtime: host.bin, json: true }];
  if (spawnSync("bun", ["--version"], { env: childEnvironment(childEnv) }).status === 0) receipts.push({ runtime: "bun", json: true });
  for (const { runtime, json } of receipts) {
    writeFileSync(f.output, legacy);
    const model = { "release-version": "1.2.0", date: "2026-11-01", output: f.output, title: quotedTitle, "check-pending": true, mode: "prepend" };
    const check = spawnSync(runtime, [...host.argsPrefix, "--path", f.pmRoot, ...(json ? ["--json"] : []),
      "changelog", "generate", ...Object.entries(model).map(([name, value]) => value === true ? `--${name}` : `--${name}=${value}`)], { cwd: f.cwd, env: childEnvironment(childEnv), encoding: "utf8" });
    assert.equal(check.status, 1, check.error?.message ?? check.stderr);
    const raw = check.stdout.trim() || check.stderr.trim();
    const shell = regenerationCommand({}, []).shell;
    assert.ok(raw.includes("rendering_changed"), raw);
    let command: string;
    if (json) {
      const receipt = JSON.parse(raw) as { code: string; required: string; verification_errors: string[] };
      assert.equal(receipt.code, "rendering_changed");
      assert.ok(receipt.verification_errors.includes(`regeneration_shell=${shell}`));
      const argv = JSON.parse(receipt.verification_errors.find((line) => line.startsWith("regeneration_argv="))!.slice("regeneration_argv=".length)) as string[];
      assert.ok(argv.includes(`--title=${quotedTitle}`));
      assert.ok(argv.includes(`--output=${f.output}`));
      assert.ok(argv.includes(f.pmRoot));
      if (runtime === host.bin) {
        rmSync(f.output);
        const executable = shell === "powershell" ? host.bin : "pm";
        assert.equal(argv[0], executable);
        const replay = spawnSync(executable, argv.slice(1), { cwd: f.cwd, env: childEnvironment(childEnv), encoding: "utf8" });
        assert.equal(replay.status, 0, replay.error?.message ?? replay.stderr);
        assert.equal(readFileSync(f.output, "utf8"), current);
        writeFileSync(f.output, legacy);
      }
      command = receipt.required;
      assertCopiedCommand(command, argv, shell);
    } else {
      // The pinned PM host prints errors as diagnostics in its default TOON mode.
      const prefix = shell === "powershell" ? powerShellPrefix : "pm --path ";
      const line = raw.split(/\r?\n/).map((text) => text.trim()).find((text) => text.startsWith(prefix));
      assert.ok(line, raw);
      // The default text diagnostic stays compact; the structured details render
      // only with an encoding the host budgets for them, or the diagnostic
      // ceiling starts omitting replay facts on hosts with longer commands.
      assert.doesNotMatch(raw, /Details:/);
      const argvFact = /^\s*- regeneration_argv=(.+)$/m.exec(raw);
      assert.ok(argvFact);
      const argv = JSON.parse(argvFact[1]) as string[];
      assert.ok(argv.includes(`--output=${f.output}`));
      assert.match(raw, new RegExp(`regeneration_shell=${shell}\\b`));
      assertCopiedCommand(line, argv, shell);
      command = line;
    }
    assert.equal(readFileSync(f.output, "utf8"), legacy);
    // Prepend can retain an existing preamble. Start from a missing output so
    // the heading must come from the copied arguments in each host format.
    rmSync(f.output);
    const copied = runCopiedCommand(command, shell, f.cwd, childEnv);
    assert.equal(copied.status, 0, copied.error?.message ?? copied.stderr);
    assert.equal(readFileSync(f.output, "utf8"), current);
    if (process.platform !== "win32" && process.env.PM_TEST_POWERSHELL) {
      rmSync(f.output);
      const windows = extensionRegenerationCommand(model, f.pmRoot, json, "win32");
      const copiedWindows = runCopiedCommand(windows.command!, windows.shell, f.cwd, childEnv);
      assert.equal(copiedWindows.status, 0, copiedWindows.error?.message ?? copiedWindows.stderr);
      assert.equal(readFileSync(f.output, "utf8"), current);
    }
  }
  const token = "synthetic-host-query-marker";
  const itemUrlBase = `https://example.invalid/path?access_token=${token}`;
  rmSync(f.output);
  await run({ itemUrlBase });
  const credentialMarkdown = readFileSync(f.output, "utf8");
  writeFileSync(f.output, credentialMarkdown.replace(heading, heading + "\n## Unreleased\n\nNo changes.\n"));
  for (const flags of [[], ["--json"]]) {
    const checked = spawnSync(host.bin, [...host.argsPrefix, "--path", f.pmRoot, ...flags,
      "changelog", "generate", "--release-version=1.2.0", "--date=2026-11-01", `--output=${f.output}`, `--title=${quotedTitle}`,
      `--item-url-base=${itemUrlBase}`, "--check-pending", "--mode=prepend"],
      { cwd: f.cwd, env: childEnvironment(childEnv), encoding: "utf8" });
    assert.equal(checked.status, 1, checked.error?.message ?? checked.stderr);
    const raw = checked.stdout.trim() || checked.stderr.trim();
    assert.match(raw, /credentials supplied privately/);
    assert.ok(!checked.stdout.includes(token) && !checked.stderr.includes(token));
    if (flags.includes("--json")) {
      const receipt = JSON.parse(raw) as {
        required?: string;
        verification_errors: string[];
        recovery: { normalized_args: string[]; suggested_retry?: string };
      };
      assert.ok(!receipt.required || receipt.required === "Adjust command input or tracker state and retry.");
      assert.ok(receipt.verification_errors.includes("regeneration_argv=[]"));
      assert.deepEqual(receipt.recovery.normalized_args, ["changelog", "generate"]);
      // PM can omit the safe hint on Windows when its invocation redactor sees
      // the scoped output path as userinfo. A present hint must be the same.
      if (process.platform !== "win32" || receipt.recovery.suggested_retry !== undefined) {
        assert.equal(receipt.recovery.suggested_retry, "pm changelog generate --help");
      }
    }
  }
  writeFileSync(f.output, credentialMarkdown.replace("# ", "# Manually edited "));
  const trackDrift = spawnSync(host.bin, [...host.argsPrefix, "--path", f.pmRoot, "--json",
    "changelog", "generate", "--release-version=1.2.0", "--date=2026-11-01", `--output=${f.output}`, `--title=${quotedTitle}`,
    `--item-url-base=${itemUrlBase}`, "--check"],
    { cwd: f.cwd, env: childEnvironment(childEnv), encoding: "utf8" });
  assert.equal(trackDrift.status, 1, trackDrift.error?.message ?? trackDrift.stderr);
  assert.ok(!trackDrift.stdout.includes(token) && !trackDrift.stderr.includes(token));
  assert.equal(JSON.parse(trackDrift.stdout.trim() || trackDrift.stderr.trim()).code, "tracker_changed");
  writeFileSync(f.output, legacy);
  await assert.rejects(() => run({ checkPending: true, mode: "prepend" }), (error: unknown) => error instanceof PmCliError && error.code === "rendering_changed" && error.exitCode === 1);
  await f.add("check-new");
  await assert.rejects(() => run({ check: true }), (error: unknown) => error instanceof PmCliError && error.code === "tracker_changed" && error.context.required === undefined && error.exitCode === 1);
  rmSync(f.output);
  await assert.rejects(() => run({ check: true }), (error: unknown) => error instanceof PmCliError && error.code === "tracker_changed" && error.exitCode === 1);
});

test("file-check diagnostics count TOON rows at BOM-free offsets", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "pm-check-bom-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const output = join(cwd, "CHANGELOG.md");
  const itemUrlBase = "https://example.invalid/items";
  const old = { id: "pm-old", title: "Previous delivery", type: "Task", status: "closed" };
  const next = { ...old, id: "pm-next", title: "Current delivery" };
  const options = { items: [old], version: "1.0.0", itemUrlBase, itemRefStyle: "toon" as const };
  const args = [CLI, "--stdin", "--version", "1.0.0", "--item-url-base", itemUrlBase, "--item-ref-style", "toon",
    "--mode=prepend", "--check-pending", "--json"];
  const receipts = ["", "\uFEFF"].map(bom => {
    const before = bom + createChangelog(options).markdown;
    writeFileSync(output, before);
    const check = spawnSync(process.execPath, args, { cwd, input: JSON.stringify([next]), encoding: "utf8" });
    assert.equal(check.status, 1, check.stderr);
    assert.equal(readFileSync(output, "utf8"), before);
    return JSON.parse(check.stdout).drift;
  });
  assert.equal(receipts[0].items_added, 1);
  assert.equal(receipts[0].items_removed, 1);
  assert.deepEqual(receipts[1], receipts[0]);
});

test("file-check preview uses the custom output for itemless tagged dependency notes", async (t) => {
  const { cwd, root: pmRoot } = await trackerFixture(t, "pm-check-preview-output-", "preview");
  initGitFixture(cwd);
  const output = "RELEASE_NOTES.md";
  const published = "# Changelog\n\n## 1.0.0 - 2026-11-01\n\n### Dependencies\n\n- Bump fixture from 1.0.0 to 1.1.0 (#1)\n";
  writeFileSync(join(cwd, output), published);
  const env = { ...fixtureEnvironment(), GIT_AUTHOR_DATE: "2026-11-01T00:00:00Z", GIT_COMMITTER_DATE: "2026-11-01T00:00:00Z" };
  publishDependencyFixture(cwd, env, output);
  const run = (...flags: string[]) => spawnSync(process.execPath,
    [CLI, "--pm-root", pmRoot, "--all-release-tags", ...flags], { cwd, encoding: "utf8" });
  const selectFile = ["--output", output];
  const check = run(...selectFile, "--check");
  assert.equal(check.status, 0, check.stderr);
  for (const flag of ["--check-preview", "--stdout"]) {
    const preview = run(...selectFile, flag);
    assert.equal(preview.status, 0, preview.stderr);
    assert.equal(preview.stdout, published);
    assert.equal(readFileSync(join(cwd, output), "utf8"), published);
  }
  for (const flags of [[], [...selectFile, "--limit=1"]]) {
    const extract = run(...flags, "--stdout");
    assert.equal(extract.status, 0, extract.stderr);
    assert.doesNotMatch(extract.stdout, /Bump fixture/u);
  }
});

test("registered generate checks keep long replay receipts inside the pinned host diagnostic budget", async (t) => {
  const f = await fixture(t, "pm-rendering-scope-");
  installFixtureExtension(f.pmRoot);
  const host = resolveInstalledPmCommand();
  const prefix = ["--path", f.pmRoot, "--json", "changelog", "generate", "--release-version=1.2.0", "--date=2026-11-01", "--mode=prepend"];
  const env = { ...process.env, PATH: dirname(PM) + delimiter + process.env.PATH, PM_TELEMETRY_DISABLED: "1", PM_SENTRY_DISABLED: "1" };
  const shell = regenerationCommand({}, []).shell;
  const cases = [{ scope: "@team", title: "Release notes Café & ".padEnd(800, "x") }];
  // On POSIX a colon also exercises the host's invocation-scoped redaction,
  // including when the title and tracker path share a potential fragment.
  if (process.platform !== "win32") cases.push({ scope: "literal:pm-rendering-scope-@team", title: "Public pm-rendering-scope title" });
  for (const { scope, title } of cases) {
    // Keep the runner's temp prefix out of the replay's output argument.
    const relativeOutput = join(scope, "notes.md");
    const output = join(f.cwd, relativeOutput);
    mkdirSync(dirname(output));
    const flags = [...prefix, `--output=${relativeOutput}`, `--title=${title}`];
    const run = (extra: string[] = []) => spawnSync(host.bin, [...host.argsPrefix, ...flags, ...extra], { cwd: f.cwd, env: childEnvironment(env), encoding: "utf8" });
    assert.equal(run().status, 0);
    const current = readFileSync(output, "utf8");
    const heading = `# ${title}\n`;
    writeFileSync(output, current.replace(heading, heading + "\n## Unreleased\n\nNo changes.\n"));
    const check = run(["--check-pending"]);
    assert.equal(check.status, 1, check.error?.message ?? check.stderr);
    const receipt = JSON.parse(check.stdout.trim() || check.stderr.trim()) as {
      code: string; required: string; verification_errors: string[]; details?: Record<string, unknown>;
    };
    assert.equal(receipt.code, "rendering_changed");
    // Installation paths and the duplicated PowerShell action can push the
    // longer Windows envelope over budget. Require a complete fallback there.
    if (process.platform === "win32" && receipt.verification_errors.includes("regeneration_replay=rerun_original")) {
      assert.match(receipt.required, /^Rerun the original command/);
      assert.ok(receipt.details?.drift);
      assert.equal(receipt.details.regeneration_argv, undefined);
      assert.equal(receipt.details.regeneration_argv_json, undefined);
      continue;
    }
    assert.ok(receipt.verification_errors.includes(`regeneration_shell=${shell}`));
    const argvFact = receipt.verification_errors.find((line) => line.startsWith("regeneration_argv="));
    assert.ok(argvFact);
    const argv = JSON.parse(argvFact.slice("regeneration_argv=".length)) as string[];
    assert.ok(argv.includes(`--title=${title}`));
    assert.ok(argv.includes(`--output=${relativeOutput}`));
    assert.ok(argv.includes(f.pmRoot));
    assert.deepEqual(hostedReceiptArgv(receipt.details), argv);
    assertCopiedCommand(receipt.required, argv, shell);
  }
});

test("registered generate checks preserve scoped Windows words through host redaction", async (t) => {
  const f = await fixture(t, "pm-drift-");
  installFixtureExtension(f.pmRoot);
  const host = resolveInstalledPmCommand();
  const prefix = process.platform === "win32" ? [host.bin, ...host.argsPrefix] : ["pm"];
  const expected = [...prefix, "--path", f.pmRoot, "--json", "changelog", "generate"];
  const activation = await activateExtensionForTest(extension, { name: "pm-changelog", capabilities: ["commands", "schema", "importers", "renderers"] });
  const childEnv = { ...process.env, PATH: dirname(PM) + delimiter + process.env.PATH };
  const bun = spawnSync("bun", ["-e", "process.stdout.write(process.execPath)"], { env: childEnvironment(childEnv), encoding: "utf8" });
  const safeLauncher = process.platform === "win32" ? [String.raw`C:\runtime\node.exe`, "pm-cli.js"] : ["pm"];
  const relative = String.raw`node_modules\@unbrained\pm-cli\dist\cli.js`;
  const absolute = "C:\\work\\" + relative;
  await t.test("per-word projection with a launcher path that survives redaction", () => {
    const guide = regenerationCommand({ title: relative }, safeLauncher);
    const { details } = describeCheckDrift("", "", { items: [] }, {}, expected);
    const olderHostDetails = extensionTestSurface.hostedDriftReceiptDetails(details, guide, null);
    assert.equal(Object.hasOwn(olderHostDetails, "regeneration_argv"), false);
    assert.deepEqual(hostedReceiptArgv(olderHostDetails), guide.argv);
    const currentHostDetails = extensionTestSurface.hostedDriftReceiptDetails(details, guide);
    assert.deepEqual(currentHostDetails.regeneration_argv, guide.argv);
  });
  // Keep runtime replay arguments focused on the scoped title under the host budget.
  const outputFlag = "--output=CHANGELOG.md";
  for (const [label, entry] of [["relative path", relative], ["absolute path", absolute]] as const) {
    // Older hosts projected the drive-qualified word; current hosts preserve it.
    const requiresEscaping = redactUrlCredentialsInText(entry) !== entry;
    const options = { output: f.output, title: entry, "release-version": "1.2.0", date: "2026-11-01", mode: "prepend" };
    const flags = ["--path", f.pmRoot, "changelog", "generate", "--release-version=1.2.0", "--date=2026-11-01",
      "--mode=prepend", outputFlag, `--title=${entry}`];
    const run = (runtime = host.bin, format = ["--json"], check: string[] = []) => spawnSync(runtime, [...host.argsPrefix, ...format, ...flags, ...check],
      { cwd: f.cwd, encoding: "utf8", env: childEnvironment(childEnv) });
    const current = addLegacyEmptyPending(f.output, () => run(), entry);
    const legacy = readFileSync(f.output, "utf8");
    /** Check read-only refusal and replay from a missing file, then reset the drift fixture. */
    const assertReplay = (execute: () => ReturnType<typeof runCopiedCommand>): void => {
      assert.equal(readFileSync(f.output, "utf8"), legacy);
      rmSync(f.output);
      try {
        const replay = execute();
        assert.equal(replay.status, 0, replay.error?.message ?? replay.stderr);
        assert.equal(readFileSync(f.output, "utf8"), current);
      } finally {
        writeFileSync(f.output, legacy);
      }
    };
    // On Windows the real PM launcher path can itself contain a scoped package.
    const handlerEscapes = requiresEscaping || expected.some((word) => redactUrlCredentialsInText(word) !== word);
    await t.test(`${label}, typed handler`, async () => {
      await assert.rejects(() => runRegisteredCommandForTest(activation.commands, { command: "changelog generate", pmRoot: f.pmRoot,
        options: { ...options, checkPending: true } }), (error: unknown) => {
        assert.ok(error instanceof PmCliError);
        assert.equal(error.code, "rendering_changed");
        const argv = hostedReceiptArgv(error.context.details);
        assert.deepEqual(argv.slice(0, expected.length), expected);
        assert.ok(argv.includes(`--title=${entry}`));
        assert.deepEqual(error.context.details?.regeneration_argv, handlerEscapes ? undefined : argv);
        return true;
      });
    });
    for (const [name, runtime, format] of [["npm host", host.bin, ["--json"]], ["explicit JSON", host.bin, ["--output-format", "json"]],
      ...(bun.status === 0 ? [["Bun host", bun.stdout, ["--json"]] as const] : [])] as const) {
      await t.test(`${label}, ${name}`, () => {
        const result = run(runtime, [...format], ["--check-pending"]);
        assert.equal(result.status, 1, result.stderr);
        const receipt = JSON.parse(result.stdout || result.stderr);
        assert.equal(receipt.code, "rendering_changed");
        const argv = hostedReceiptArgv(receipt.details);
        const fact = (receipt.verification_errors as string[]).find((line) => line.startsWith("regeneration_argv="));
        assert.ok(fact);
        assert.deepEqual(argv, JSON.parse(fact.slice("regeneration_argv=".length)));
        const runtimeArgs = process.platform === "win32" ? [runtime, ...expected.slice(1)] : expected;
        const invocation = format[0] === "--json" ? runtimeArgs : runtimeArgs.filter((value) => value !== "--json");
        assert.deepEqual(argv.slice(0, invocation.length), invocation);
        assert.ok(argv.includes(`--title=${entry}`));
        assert.ok(argv.includes(outputFlag));
        assertCopiedCommand(receipt.required, argv, receipt.details.regeneration_shell);
        const cliEscapes = requiresEscaping || invocation.some((word) => redactUrlCredentialsInText(word) !== word);
        assert.deepEqual(receipt.details.regeneration_argv, cliEscapes ? undefined : argv);
        assertReplay(() => spawnSync(argv[0]!, argv.slice(1), { cwd: f.cwd, encoding: "utf8", env: childEnvironment(childEnv) }));
      });
    }
    await t.test(`${label}, explicit TOON`, () => {
      const result = run(host.bin, ["--output-format", "toon"], ["--check-pending"]);
      assert.equal(result.status, 1, result.stderr);
      const raw = result.stdout + result.stderr;
      assert.match(raw, /rendering_changed/u);
      const structured = /^Details:\r?\n((?:[ \t]+.*\r?\n)+)/mu.exec(raw);
      if (!structured && /guidance was omitted to fit the diagnostic token ceiling/u.test(raw)) {
        const json = run(host.bin, ["--output-format", "json"], ["--check-pending"]);
        assert.equal(json.status, 1, json.stderr);
        const { details } = JSON.parse(json.stdout || json.stderr);
        const argv = hostedReceiptArgv(details);
        const command = requiredCommand(raw);
        assertCopiedCommand(command, argv, details.regeneration_shell);
        assertReplay(() => runCopiedCommand(command, details.regeneration_shell, f.cwd, childEnv));
        return;
      }
      if (!structured && (requiresEscaping || process.platform === "win32")) {
        assert.match(raw, /regeneration_replay=rerun_original/u);
        return;
      }
      assert.ok(structured, raw);
      const fact = /^\s*- regeneration_argv=(.+)$/mu.exec(raw);
      assert.ok(fact, raw);
      const argv = JSON.parse(fact[1]!);
      assert.ok(argv.includes(`--title=${entry}`));
      assert.ok(argv.includes(outputFlag));
      const details = JSON.parse(structured[1]!);
      assert.deepEqual(hostedReceiptArgv(details), argv);
      assert.deepEqual(details.regeneration_argv, handlerEscapes ? undefined : argv);
      const command = requiredCommand(raw);
      assertCopiedCommand(command, argv, details.regeneration_shell);
      assertReplay(() => runCopiedCommand(command, details.regeneration_shell, f.cwd, childEnv));
    });
  }
});

test("registered generate checks withhold replay for duplicate JSON credentials", async (t) => {
  const f = await fixture(t);
  installFixtureExtension(f.pmRoot);
  const marker = "synthetic-duplicate-replay-marker";
  const title = String.raw`{"url":"https\u003a//fixture:${marker}\u0040example.invalid/path","url":null}`;
  const host = resolveInstalledPmCommand();
  const flags = ["--path", f.pmRoot, "changelog", "generate", "--release-version=1.2.0", "--date=2026-11-01",
    "--mode=prepend", "--output=CHANGELOG.md", `--title=${title}`];
  const run = (format: string[] = [], extra: string[] = []) => spawnSync(host.bin,
    [...host.argsPrefix, ...format, ...flags, ...extra], { cwd: f.cwd, encoding: "utf8", env: childEnvironment(process.env) });
  addLegacyEmptyPending(f.output, () => run(), title);
  const legacy = readFileSync(f.output, "utf8");
  for (const format of [["--json"], ["--output-format", "json"], ["--output-format", "toon"]]) {
    const checked = run(format, ["--check-pending"]);
    assert.equal(checked.status, 1, checked.error?.message ?? checked.stderr);
    const raw = checked.stdout + checked.stderr;
    assert.ok(!raw.includes(marker), "the refusal must keep the original credential private");
    assert.match(raw, /rendering_changed/u);
    assert.match(raw, /credentials supplied privately/u);
    assert.ok(raw.includes("regeneration_argv=[]"));
    assert.doesNotMatch(raw, /--title=|regeneration_command|regeneration_argv_json|FromBase64String|printf '%b'/u);
    assert.equal(readFileSync(f.output, "utf8"), legacy);
  }
});

test("registered generate checks budget the structured receipt for both JSON flags", async (t) => {
  const f = await fixture(t);
  installFixtureExtension(f.pmRoot);
  const host = resolveInstalledPmCommand();
  const title = "Release notes ".padEnd(1450, "x");
  const flags = ["--path", f.pmRoot, "changelog", "generate", "--release-version=1.2.0", "--date=2026-11-01",
    "--mode=prepend", "--output=CHANGELOG.md", `--title=${title}`];
  const run = (format: string[] = [], check: string[] = []) => spawnSync(host.bin, [...host.argsPrefix, ...format, ...flags, ...check],
    { cwd: f.cwd, encoding: "utf8", env: childEnvironment({ ...process.env }) });
  const current = addLegacyEmptyPending(f.output, run, title);

  const text = run([], ["--check-pending"]);
  assert.equal(text.status, 1, text.stderr);
  assert.match(text.stdout + text.stderr, /regeneration_replay=rerun_original/u);
  for (const format of [["--json"], ["--output-format", "json"]]) {
    const result = run(format, ["--check-pending"]);
    assert.equal(result.status, 1, result.stderr);
    const receipt = JSON.parse(result.stdout || result.stderr);
    assert.equal(receipt.code, "rendering_changed");
    assert.ok(receipt.verification_errors.includes("regeneration_replay=rerun_original"), format.join(" "));
    assert.match(receipt.required, /^Rerun the original command/);
    assert.equal(receipt.details_omitted, undefined);
    assert.ok(receipt.details.drift);
    assert.equal(receipt.details.regeneration_argv, undefined);
    assert.equal(receipt.details.regeneration_argv_json, undefined);
  }

  const longTitle = title.padEnd(5500, "x");
  writeFileSync(f.output, current.replace(title, longTitle).replace("Delivered check-alpha", "Changed published entry"));
  const manual = spawnSync(host.bin, [...host.argsPrefix, "--json", ...flags.slice(0, -1), `--title=${longTitle}`, "--check-pending"],
    { cwd: f.cwd, encoding: "utf8", env: childEnvironment({ ...process.env }) });
  assert.equal(manual.status, 1, manual.stderr);
  const manualReceipt = JSON.parse(manual.stdout || manual.stderr);
  assert.equal(manualReceipt.code, "tracker_changed");
  assert.match(manualReceipt.detail, /Manual repair required\. Review a read-only check preview\./u);
  assert.ok(manualReceipt.details.drift);
  assert.equal(manualReceipt.details.regeneration_argv, undefined);
  assert.doesNotMatch(manual.stdout + manual.stderr, /--title=|regeneration_replay=rerun_original/u);
});

test("hosted replay budgets count UTF-8 bytes and JSON escaping across the whole bundle", () => {
  const { hostedDriftPayloadFits, compactHostedDriftDetail } = extensionTestSurface;
  const payload = { title: "Changelog", detail: "Drift", required: "pm changelog generate", verification_errors: ["regeneration_argv=[]"] };
  const ceilings = { text: 384, json: 512 };
  for (const json of [true, false]) {
    assert.ok(hostedDriftPayloadFits(payload, json, ceilings));
    assert.ok(hostedDriftPayloadFits(payload, json));
    assert.equal(hostedDriftPayloadFits({ ...payload, required: "😀".repeat(300) }, json, ceilings), false);
    assert.equal(hostedDriftPayloadFits({ ...payload, verification_errors: ["x".repeat(950)], required: "y".repeat(100) }, json, ceilings), false);
    const action = { required: "Rerun the original command.", verification_errors: ["regeneration_replay=rerun_original"] };
    const title = "Changelog is out of date: output/release notes.md";
    assert.equal(compactHostedDriftDetail(title, "Drift", action, json), `${title}\nDrift`);
    assert.equal(compactHostedDriftDetail(title + "é".repeat(4000), "Drift", action, json), "Changelog is out of date.\nDrift");
  }
  const quoteHeavy = { ...payload, required: '"'.repeat(600) };
  assert.ok(hostedDriftPayloadFits(quoteHeavy, false, ceilings));
  assert.equal(hostedDriftPayloadFits(quoteHeavy, true, ceilings), false);
  const detailHeavy = { ...payload, details: { sample: "x".repeat(900) } };
  assert.ok(hostedDriftPayloadFits(detailHeavy, false, ceilings));
  assert.equal(hostedDriftPayloadFits(detailHeavy, true, ceilings), false);
  const inadmissible = { ...payload, details: { sample: "x".repeat(4096) } };
  assert.equal(hostedDriftPayloadFits(inadmissible, true, { ...ceilings, json: 4000 }), false);
});

test("#476 review oversized override receipts report how many rows were omitted", async t => {
  const f = await fixture(t);
  initGitFixture(f.cwd);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: f.cwd, env: fixtureEnvironment(), stdio: "pipe" });
  const commit = () => {
    git("add", "CHANGELOG.md");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test",
      "-c", "commit.gpgsign=false", "commit", "-m", "Publish fixture");
  };
  const versions = Array.from({ length: 80 }, (_, i) => `1.0.${i}`);
  const title = "# Changelog\n\n";
  const body = (corrected: boolean) => versions.map(version =>
    `## ${version}\n\n- Shipped ${version}${corrected ? " with its correction" : ""}.\n`).join("\n");
  writeFileSync(f.output, title + body(false));
  commit();
  for (const version of versions) git("tag", "--no-sign", `v${version}`);
  const tag = "v2.0.0";
  const source = title + "## 2.0.0\n\n- Corrected earlier notes.\n\n" + body(true);
  writeFileSync(f.output, source);
  commit();
  git("tag", "--no-sign", tag);
  const shortened = source.replace(title, title + "## 3.0.0\n\n- Follow-up.\n\n").replaceAll(" with its correction", "");
  writeFileSync(f.output, shortened);
  commit();
  git("tag", "--no-sign", "v3.0.0");
  const activation = await activateExtensionForTest(extension, {
    name: "pm-changelog", capabilities: ["commands", "schema", "importers", "renderers"],
  });
  for (const selected of [versions.slice(0, 1), versions]) {
    writeFileSync(join(f.cwd, "package.json"), JSON.stringify({ pmChangelog: {
      publishedSectionOverrides: Object.fromEntries(selected.map(version => [version, tag])),
    } }));
    await assert.rejects(() => runRegisteredCommandForTest(activation.commands, {
      command: "changelog generate", pmRoot: f.pmRoot,
      options: { output: f.output, "all-release-tags": true, "no-verify-remote-release-tags": true,
        "no-dependency-updates": true, "check-pending": true, "exclude-tag": "x".repeat(2200) },
    }), (error: unknown) => {
      assert.ok(error instanceof PmCliError);
      const details = error.context.details;
      assert.ok(details, error.message);
      if (selected.length === 1) {
        assert.deepEqual(details.published_section_overrides, [{ version: selected[0], tag, redundant: false }]);
        assert.equal(details.drift_omitted, undefined);
        assert.equal(details.regeneration_argv, undefined);
      } else {
        assert.equal(details.drift_omitted, true);
        const kept = details.published_section_overrides;
        assert.ok(Array.isArray(kept));
        assert.equal(details.published_section_overrides_omitted_count, selected.length - kept.length);
      }
      return true;
    });
  }
  installFixtureExtension(f.pmRoot);
  const host = resolveInstalledPmCommand();
  const result = spawnSync(host.bin, [...host.argsPrefix, "--json", "--path", f.pmRoot,
    "changelog", "generate", "--all-release-tags", "--no-verify-remote-release-tags",
    "--no-dependency-updates", "--check-pending", "--output=CHANGELOG.md"],
    { cwd: f.cwd, env: fixtureEnvironment(), encoding: "utf8" });
  assert.equal(result.status, 1, result.stderr);
  const error = JSON.parse(result.stdout || result.stderr);
  const details = error.details;
  assert.equal(error.details_omitted, undefined);
  assert.equal(details.drift_omitted, true);
  assert.equal(details.drift, undefined);
  const rows = details.published_section_overrides as { version: string; tag: string; redundant: boolean }[];
  assert.ok(rows.length > 0 && rows.length < versions.length);
  assert.equal(new Set(rows.map(row => row.version)).size, rows.length);
  assert.ok(rows.every(row => versions.includes(row.version) && row.tag === tag && row.redundant === false));
  assert.equal(details.published_section_overrides_omitted_count, versions.length - rows.length);
  assert.equal(readFileSync(f.output, "utf8"), shortened);
});

test("registered generate checks withhold oversized replay atomically in text and JSON", async (t) => {
  const f = await fixture(t, "pm-rendering-budget-");
  installFixtureExtension(f.pmRoot);
  const host = resolveInstalledPmCommand();
  const env = { ...process.env, PM_TELEMETRY_DISABLED: "1", PM_SENTRY_DISABLED: "1" };
  const output = join(f.cwd, "replay.md");
  const action = "Rerun the original command without --check or --check-pending using the same options.";
  const prefix = ["--path", f.pmRoot];
  const cases = ["Contact:ops@example.invalid ".padEnd(1400, "x"), "Release notes Café 'quoted' ".repeat(150)];
  for (const title of cases) {
    rmSync(output, { force: true });
    const flags = ["changelog", "generate", "--release-version=1.2.0", "--date=2026-11-01", "--mode=prepend", `--output=${output}`, `--title=${title}`];
    const run = (json: boolean, extra: string[] = []) => spawnSync(host.bin, [...host.argsPrefix, ...prefix, ...(json ? ["--json"] : []), ...flags, ...extra], { cwd: f.cwd, env: childEnvironment(env), encoding: "utf8" });
    assert.equal(run(false).status, 0);
    const current = readFileSync(output, "utf8");
    const heading = `# ${title}\n`;
    assert.ok(current.startsWith(heading));
    const legacy = current.replace(heading, heading + "\n## Unreleased\n\nNo changes.\n");
    writeFileSync(output, legacy);
    for (const json of [true, false]) {
      const check = run(json, ["--check-pending"]);
      assert.equal(check.status, 1, check.error?.message ?? check.stderr);
      const raw = check.stdout.trim() || check.stderr.trim();
      assert.match(raw, /rendering_changed/);
      if (json) {
        const receipt = JSON.parse(raw) as { required: string; verification_errors: string[]; diagnostic_output?: { truncated: boolean } };
        assert.ok(!receipt.diagnostic_output?.truncated);
        // The PowerShell representation of the shorter title may fit the larger JSON budget.
        if (process.platform === "win32" && title.length === 1400 && receipt.required !== action) {
          const fact = receipt.verification_errors.find((line) => line.startsWith("regeneration_argv="));
          assert.ok(fact);
          const argv = JSON.parse(fact.slice("regeneration_argv=".length)) as string[];
          assert.ok(argv.includes(`--title=${title}`));
          assert.ok(receipt.verification_errors.includes("regeneration_shell=powershell"));
          assertCopiedCommand(receipt.required, argv, "powershell");
          continue;
        }
        assert.equal(receipt.required, action);
        assert.ok(receipt.verification_errors.includes("regeneration_replay=rerun_original"));
      }
      assert.ok(raw.includes(action), `expected a complete fallback action in the ${json ? "JSON" : "text"} diagnostic`);
      assert.ok((json ? JSON.parse(raw).detail : raw).includes(output), "a short destination survives replay omission");
      assert.doesNotMatch(raw, /--title=|regeneration_argv=|regeneration_shell=|FromBase64String|printf '%b'/);
    }
    assert.equal(readFileSync(output, "utf8"), legacy);
  }
});

test("previous dependency selection uses previous heading rules on the same real tracker and Git snapshot", async (t) => {
  const { cwd, root: pmRoot } = await trackerFixture(t, "pm-rendering-tag-", "render");
  initGitFixture(cwd);
  const output = join(cwd, "CHANGELOG.md");
  writeFileSync(output, "# Changelog\n\n```md\n## 1.0.0\n```\n");
  const env = { ...fixtureEnvironment(), GIT_AUTHOR_DATE: "2026-11-01T00:00:00Z", GIT_COMMITTER_DATE: "2026-11-01T00:00:00Z" };
  publishDependencyFixture(cwd, env, "CHANGELOG.md");
  const options = { items: (await listAllComplete({}, { pmRoot })).items, gitCwd: cwd, output, check: true,
    releaseWindows: [{ heading: "1.0.0 - 2026-11-01", releaseTag: "v1.0.0", pending: true as const, until: "2026-11-01T23:59:59Z" }] };
  const current = writeChangelog(options).markdown;
  const previous = writeChangelog(options, "2026.11.10").markdown;
  assert.equal(current, "# Changelog\n");
  assert.match(previous, /### Dependencies\n\n- Bump fixture/);
  writeFileSync(output, previous);
  assert.equal(classifyCheckDrift(previous, current, () => writeChangelog(options, "2026.11.10").markdown), "rendering_changed");
  await runCreate({ id: "render-new", title: "Delivered new item", type: "Task", status: "closed", closeReason: "Implemented new item",
    completedAt: "2026-11-01T00:00:00Z", createMode: "progressive" }, { path: pmRoot });
  const updatedOptions = { ...options, items: (await listAllComplete({}, { pmRoot })).items };
  assert.equal(classifyCheckDrift(previous, writeChangelog(updatedOptions).markdown, () => writeChangelog(updatedOptions, "2026.11.10").markdown), "tracker_changed");
});


test("canonical host option registry accepts aliases, preserves canonical precedence and repeated values", () => {
  const result = canonicalRegenerationOptions({ releaseVersion: "1.0.0", "release-version": "2.0.0", excludeTag: ["a", "b"], explainSelection: true, noDependencyUpdates: true, absent: undefined, constructor: "ignored", output: {}, count: 2 },
    [{ long: "--release-version" }, { long: "--exclude-tag" }, { long: "--explain-selection" }, { long: "--no-dependency-updates" }, { long: "--output" }, { long: "--count" }, {}]);
  assert.deepEqual({ ...result }, { "release-version": "2.0.0", "exclude-tag": ["a", "b"], "explain-selection": true, "no-dependency-updates": true, count: 2 });
  assert.deepEqual({ ...canonicalRegenerationOptions({ "release-version": "2.0.0", releaseVersion: "1.0.0", output: [false] }, [{ long: "--release-version" }, { long: "--output" }]) }, { "release-version": "2.0.0" });
});


test("stdout checks emit output without comparing files; usage scopes the exit guarantee", async (t) => {
  const f = await fixture(t);
  await f.add("check-new");
  const before = readFileSync(f.output, "utf8");
  const result = f.run(["--check", "--stdout"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Delivered check-new/);
  assert.equal(readFileSync(f.output, "utf8"), before);
  const usage = readFileSync(resolve("docs/usage.md"), "utf8");
  assert.match(usage, /File-output checks \(`--check` with `--output`/);
  assert.match(usage, /`--stdout` takes precedence over `--check`\. It exits\s+\*\*0\*\*/);
  assert.doesNotMatch(usage, /`reorder_only`/);
});

test("retained pre-2026.11.7 ordering is rendering_changed with its original upgrade evidence", async (t) => {
  const f = await fixture(t);
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-11-02T00:00:00Z") });
  const client = new PmClient({ pmRoot: f.pmRoot, author: "ordering-test" });
  for (const id of ["check-active-alpha", "check-active-beta"]) {
    t.mock.timers.tick(1000);
    await client.create({ id, title: `Maintain ${id}`, type: "Task", status: "in_progress", tags: "breaking", createMode: "progressive" });
  }
  t.mock.timers.tick(1000);
  await client.comments("check-active-alpha", { add: "Updated progress evidence" });
  const items = (await listAllComplete({}, { pmRoot: f.pmRoot })).items;
  const options = { items, includeStatuses: ["closed", "in_progress"], version: "1.2.0", date: "2026-11-01", output: f.output, mode: "prepend" as const, check: true };
  assert.ok(HISTORICAL_RENDERING_VERSIONS.includes("2026.11.6"));
  assert.equal(RENDERING_PROFILES["2026.11.6"].changedIn, "2026.11.7");
  const old = writeChangelog(options, "2026.11.6").markdown;
  const current = writeChangelog(options).markdown;
  assert.ok(old.indexOf("Maintain check-active-alpha") < old.indexOf("Maintain check-active-beta"));
  assert.ok(current.indexOf("Maintain check-active-beta") < current.indexOf("Maintain check-active-alpha"));
  assert.notEqual(old, writeChangelog(options, PREVIOUS_RENDERING_VERSION).markdown);
  // Compare the same records in a release window and a breaking-entry heading.
  for (const extra of [{ releaseWindows: [{ heading: "1.2.0", date: "2026-11-01" }] }, { breakingChanges: true }]) {
    assert.notEqual(writeChangelog({ ...options, ...extra }, "2026.11.6").markdown, writeChangelog({ ...options, ...extra }).markdown);
  }
  writeFileSync(f.output, old);
  const result = f.run(["--check", "--json", "--status", "closed,in_progress", "--mode=prepend"]);
  assert.equal(result.status, 1, result.stderr);
  const receipt = JSON.parse(result.stdout);
  assert.equal(receipt.classification, "rendering_changed");
  assert.equal(receipt.rendering_changed_in, "2026.11.7");
  assert.equal(receipt.compared_rendering_version, "2026.11.6");
  assert.match(receipt.message, /rendering changed in 2026\.11\.7/);
  assert.equal(receipt.drift.order_only, true);
  const usage = readFileSync(resolve("docs/usage.md"), "utf8").replace(/\s+/gu, " ");
  assert.match(usage, /An order-only drift stays `tracker_changed` unless the reordered entries match a historical rendering profile\. The check then reports `rendering_changed`\./);
  assert.match(usage, /The remedy follows the same writer check for reordered entries\. A historical profile match can still require manual repair\./);
  assert.doesNotMatch(receipt.message, /one-time regeneration/);
  assert.equal(receipt.regeneration_command, undefined);
  assert.equal(readFileSync(f.output, "utf8"), old);
  const activation = await activateExtensionForTest(extension, { name: "pm-changelog", capabilities: ["commands", "schema", "importers", "renderers"] });
  assert.deepEqual(activation.failed, []);
  await assert.rejects(() => runRegisteredCommandForTest(activation.commands, { command: "changelog generate", pmRoot: f.pmRoot,
    options: { output: f.output, "release-version": "1.2.0", date: "2026-11-01", status: "closed,in_progress", mode: "prepend", check: true } }), (error: unknown) => {
    assert.ok(error instanceof PmCliError);
    assert.equal(error.code, "rendering_changed");
    assert.equal(error.exitCode, 1);
    assert.match(error.message, /rendering changed in 2026\.11\.7/);
    assert.equal(error.context.details?.rendering_changed_in, "2026.11.7");
    assert.equal(error.context.details?.compared_rendering_version, "2026.11.6");
    assert.equal(error.context.required, undefined);
    assert.deepEqual(error.context.verification_errors, [
      `rendering_version=${RENDERING_VERSION}`,
      `previous_rendering_version=${PREVIOUS_RENDERING_VERSION}`,
      "rendering_changed_in=2026.11.7",
      "compared_rendering_version=2026.11.6",
    ]);
    assert.match(error.message, /matches rendering profile 2026\.11\.6/);
    assert.match(error.message, /Manual repair required/);
    assert.doesNotMatch(error.message, /committed rendering/);
    return true;
  });
  // Older profiles must not hide genuinely new tracker data.
  await f.add("check-new");
  assert.equal(JSON.parse(f.run(["--check", "--json", "--status", "closed,in_progress", "--mode=prepend"]).stdout).classification, "tracker_changed");
});


test("rendering history survives later version bumps and never upgrades equal or current-profile output", () => {
  const old = "- A\n- B\n", current = "- B\n- A\n";
  const profile = { version: "2026.11.6", changedIn: "2026.11.7", render: () => old };
  assert.deepEqual(diagnoseCheckDrift(old, current, "2026.11.12", [profile]),
    { classification: "rendering_changed", changedIn: "2026.11.7", comparedVersion: "2026.11.6" });
  assert.deepEqual(diagnoseCheckDrift(current, current, "2026.11.12", [profile]), { classification: "tracker_changed" });
  assert.deepEqual(diagnoseCheckDrift(old, current, "2026.11.12", [{ ...profile, version: "2026.11.12" }]), { classification: "tracker_changed" });
  assert.deepEqual(HISTORICAL_RENDERING_VERSIONS, ["2026.12.22", "2026.12.19", "2026.12.18", "2026.12.13-2", "2026.12.13-1", "2026.12.12-1", "2026.12.11-1", "2026.12.4", "2026.11.29-1", "2026.11.29", "2026.11.12", "2026.11.11", "2026.11.10", "2026.11.7", "2026.11.6"]);
  const tried: string[] = [];
  const profiles = HISTORICAL_RENDERING_VERSIONS.map((version) => ({ version, changedIn: RENDERING_PROFILES[version].changedIn,
    render: () => { tried.push(version); return ["2026.12.22", "2026.12.19", "2026.12.18", "2026.12.13-2", "2026.12.13-1", "2026.12.12-1", "2026.12.11-1", "2026.12.4", "2026.11.29-1", "2026.11.29", "2026.11.12", "2026.11.11", "2026.11.10"].includes(version) ? current : old; } }));
  assert.equal(diagnoseCheckDrift(old, current, RENDERING_VERSION, profiles).comparedVersion, "2026.11.7");
  assert.deepEqual(tried, ["2026.12.22", "2026.12.19", "2026.12.18", "2026.12.13-2", "2026.12.13-1", "2026.12.12-1", "2026.12.11-1", "2026.12.4", "2026.11.29-1", "2026.11.29", "2026.11.12", "2026.11.11", "2026.11.10", "2026.11.7"]);
  assert.equal(diagnoseCheckDrift("different", current, RENDERING_VERSION, profiles).classification, "tracker_changed");
});

test("escaped-angle category upgrade reports guidance with or without a terminal newline", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pm-prepend-upgrade-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const output = join(dir, "CHANGELOG.md");
  const input = join(dir, "items.json");
  const options = {
    groupBy: "release" as const,
    items: [
      { id: "pending", type: "Task", status: "closed", title: String.raw`Inspect [guide](<security\>>)` },
      { id: "older", type: "Feature", status: "closed", title: "Deprecated client", release: "1.0.0" },
    ],
  };
  const prior = createChangelog(options, undefined, "2026.11.29-1").markdown;
  writeFileSync(input, JSON.stringify(options.items));
  for (const [mode, committed, classification] of [
    ["prepend", prior + "\n \t\n", "rendering_changed"],
    ["prepend", prior.replaceAll("\n", "\r\n").slice(0, -2), "rendering_changed"],
    ["prepend", prior.replace(/\n$/, "  \n"), "tracker_changed"],
    ["replace", prior.replace(/\n$/, "  \n"), "rendering_changed"],
    ["prepend", prior.replace("Deprecated client", "Stale release entry"), "tracker_changed"],
  ] as const) {
    writeFileSync(output, committed);
    const result = spawnSync(process.execPath, [CLI, "--input", "items.json", "--group-by", "release",
      "--mode", mode, "--no-dependency-updates", "--check-pending", "--json"], { cwd: dir, encoding: "utf8" });
    assert.equal(result.status, 1, result.stderr);
    const receipt = JSON.parse(result.stdout);
    assert.equal(receipt.classification, classification);
    if (classification === "rendering_changed") {
      assert.equal(receipt.compared_rendering_version, "2026.11.29-1");
      assert.equal(receipt.rendering_changed_in, "2026.12.4");
      assert.ok(receipt.regeneration_argv.includes(`--mode=${mode}`));
      assert.ok(!receipt.regeneration_argv.includes("--check-pending"));
    } else {
      assert.equal(receipt.regeneration_argv, undefined);
    }
    assert.equal(readFileSync(output, "utf8"), committed);
  }
});


test("published 2026.11.6 empty-section output matches an older profile with newest-first evidence", async (t) => {
  const { cwd, root: pmRoot } = await trackerFixture(t, "pm-published-empty-", "published");
  const output = join(cwd, "CHANGELOG.md");
  const committed = readFileSync(resolve("test/fixtures/changelog-2026.11.6-empty.md"), "utf8");
  writeFileSync(output, committed);
  const result = spawnSync(process.execPath, [CLI, "--pm-root", pmRoot, "--include-empty", "--output", output, "--check-pending", "--json"], { cwd, encoding: "utf8" });
  const receipt = historicalRenderingReceipt(result);
  assert.match(receipt.message, /matches rendering profile 2026\.11\.7/);
  assert.match(receipt.message, /one-time regeneration/);
  assert.equal(readFileSync(output, "utf8"), committed);
});

test("historical empty release and milestone groups retain published fallback and deliberate suppression", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "pm-empty-group-profile-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const pmRoot = join(cwd, ".agents/pm"), output = join(cwd, "CHANGELOG.md");
  await initTrackerFixture("empty", pmRoot);
  const items = (await listAllComplete({}, { pmRoot })).items;
  assert.deepEqual(items, []);
  const published = readFileSync(resolve("test/fixtures/changelog-2026.11.6-empty.md"), "utf8");
  const capture = captureCliDiagnostics();
  try {
    for (const groupBy of ["release", "milestone"] as const) {
      const options: GenerateChangelogOptions = { items, groupBy, includeEmpty: true };
      for (const profile of ["2026.11.6", "2026.11.7"] as const) {
        const claims: string[] = [];
        assert.equal(createChangelog(options, (claim) => { claims.push(claim.claim); }, profile).markdown, published);
        assert.deepEqual(claims, ["No changes."]);
        assert.equal(createChangelog({ ...options, includeEmpty: false }, undefined, profile).markdown, "# Changelog\n");
        assert.equal(createChangelog({ ...options, releaseWindows: [], suppressedPendingRelease: "v1.2.0" }, undefined, profile).markdown, "# Changelog\n");
        assert.equal(createChangelog({ ...options, version: "1.2.0", date: "2026-11-01" }, undefined, profile).markdown, published.replace("## Unreleased", "## 1.2.0 - 2026-11-01"));
      }
      for (const profile of ["2026.11.10", RENDERING_VERSION] as const) assert.equal(createChangelog(options, undefined, profile).markdown, "# Changelog\n");
      writeFileSync(output, published);
      capture.reset();
      await cliTestSurface.main(["--pm-root", pmRoot, "--group-by", groupBy, "--include-empty", "--output", output, "--check-pending", "--json"]);
      assert.equal(process.exitCode, 1);
      const receipt = JSON.parse(capture.text());
      assert.equal(receipt.classification, "rendering_changed");
      assert.equal(receipt.compared_rendering_version, "2026.11.7");
      assert.match(receipt.message, /rendering changed in 2026\.11\.10/);
      assert.ok(receipt.regeneration_argv.includes(`--group-by=${groupBy}`));
      assert.equal(readFileSync(output, "utf8"), published, "file check never writes");
    }
    rmSync(output);
    capture.reset();
    await cliTestSurface.main(["--pm-root", pmRoot, "--output", output, "--check", "--json"]);
    assert.equal(process.exitCode, 1);
    assert.equal(JSON.parse(capture.text()).classification, "tracker_changed");
  } finally { capture.restore(); }
});


test("local regeneration omits CI reporting flags and succeeds without their environment", async (t) => {
  const f = await fixture(t);
  const before = readFileSync(f.output, "utf8");
  writeFileSync(f.output, before.replace("# Changelog\n", "# Changelog\n\n## Unreleased\n\nNo changes.\n"));
  const parsed = cliTestSurface.parseArgs([...f.args, "--mode", "prepend", "--check-pending", "--set-output", "--github-step-summary"]);
  const model = cliTestSurface.cliRegenerationOptions(parsed);
  assert.equal(model["github-output"], undefined);
  assert.equal(model["github-step-summary"], undefined);
  const guidance = regenerationCommand({ ...model, "github-output": true, "github-step-summary": true }, [process.execPath, CLI]);
  assert.ok(!guidance.argv.some((arg) => arg.startsWith("--github-")));
  const environment = { ...process.env }; delete environment.GITHUB_OUTPUT; delete environment.GITHUB_STEP_SUMMARY;
  assertCopiedCommand(guidance.command!, guidance.argv, guidance.shell);
  const result = runCopiedCommand(guidance.command!, guidance.shell, f.cwd, environment);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(f.output, "utf8"), before);
});


test("package catalog documentation links every rendering action to its package tracker", async () => {
  const usage = readFileSync(resolve("docs/consumer-upgrades.md"), "utf8");
  assert.match(usage, /run this query from its root/);
  const items = (await listAllComplete({}, { pmRoot: resolve(".agents/pm") })).items.filter((item) => item.tags?.includes("rendering-change"));
  for (const item of items) assert.ok(usage.includes(`https://github.com/unbraind/pm-changelog/blob/main/.agents/pm/issues/${item.id}.toon`));
});


test("category precedence upgrade guidance distinguishes filenames from standalone flags", () => {
  const usage = readFileSync(resolve("docs/consumer-upgrades.md"), "utf8");
  const paragraph = usage.split("\n\n").find(text => text.includes("2026.11.29-1")) ?? "";
  assert.match(paragraph, /conflicts with their type or tags/);
  assert.match(paragraph, /dependency-security\.md/);
  assert.match(paragraph, /"security guide\.md"/);
  assert.match(paragraph, /--security.*were\s+already ignored/);
  assert.match(paragraph, /needs no regeneration/);
});

test("package published prepend cleanup obligation carries its 2026.11.11 delivery", async () => {
  const report = await readConsumerUpgrades(resolve(".agents/pm"), { audience: "operator", from: "2026.11.10", to: "2026.11.11" });
  const action = report.steps.find((step) => step.id === "regenerate-changelog-prepend-cleanup-337");
  assert.ok(action);
  assert.deepEqual(action.attribution, [{ item: "pmc-no-empty-unreleased-337", release: "2026.11.11" }]);
});



test("published legacy contract formatting reproduces its own grouping and entry prose", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "pm-legacy-contract-profile-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const pmRoot = join(cwd, ".agents/pm"), output = join(cwd, "CHANGELOG.md");
  await initTrackerFixture("published", pmRoot);
  await schemaAddField("contract_change", { type: "object" }, { pmRoot });
  const declaration = { api: "listAllComplete", before: "Rows were unordered", after: "Rows use ID order", migrate: "Sort explicitly for other orders" };
  await runCreate({ id: "profile-contract", title: "Fix default order", type: "Issue", status: "closed", completedAt: "2026-11-01T00:00:00Z", closeReason: "Fixed behavior; merged PR #12", createMode: "progressive", ...{ contractChange: JSON.stringify(declaration) } }, { path: pmRoot });
  const items = (await listAllComplete({}, { pmRoot })).items;
  const options = { items, version: "1.2.0", date: "2026-11-01", output, check: true };
  for (const profile of ["2026.11.6", "2026.11.7"] as const) {
    for (const [name, entryFrom] of [["title", "title"], ["reason", "close_reason"]] as const) {
      const golden = readFileSync(resolve(`test/fixtures/changelog-2026.11.6-contract-${name}.md`), "utf8");
      assert.equal(writeChangelog({ ...options, entryFrom }, profile).markdown, golden);
    }
    const typed = writeChangelog({ ...options, sectionBy: "type" }, profile).markdown;
    assert.match(typed, /### Issue/);
    assert.doesNotMatch(typed, /SDK contract|Migrate:/);
    const breaking = writeChangelog({ ...options, items: items.map((item) => ({ ...item, breaking: true })), breakingChanges: true }, profile).markdown;
    assert.match(breaking, /### Breaking Changes/);
  }
  assert.match(writeChangelog(options).markdown, /Changed \(SDK contract\)[\s\S]*Migrate:/);
  writeFileSync(output, readFileSync(resolve("test/fixtures/changelog-2026.11.6-contract-title.md"), "utf8"));
  const result = spawnSync(process.execPath, [CLI, "--pm-root", pmRoot, "--version", "1.2.0", "--date", "2026-11-01", "--output", output, "--check", "--json", "--mode=prepend"], { cwd, encoding: "utf8" });
  const receipt = historicalRenderingReceipt(result);
  assert.match(receipt.message, /matches rendering profile 2026\.11\.7/);
  assert.doesNotMatch(receipt.message, /committed rendering/);
});

test("check diagnostics match an anonymous note across a late-declaration change", () => {
  const prior = "# Changelog\n\n## 2021.12.8\n\n- Backfilled fix (work-1)\n";
  const marked = prior.replace("(work-1)", "(work-1) (recorded late, declared release v2021.12.2)");
  const drift = observeCheckDrift(prior, marked);
  assert.equal(drift.sections_changed, 1);
  assert.equal(drift.membership_uncertain, undefined);
  assert.equal(drift.unidentified_rows_count, undefined);
});
