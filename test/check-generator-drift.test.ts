import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";
import { listAllComplete, PmClient, PmCliError, runCreate, runInit, runUpdate, schemaAddField } from "@unbrained/pm-cli/sdk";
import { activateExtensionForTest, runRegisteredCommandForTest } from "@unbrained/pm-cli/sdk/testing";
import { buildConsumerUpgrades, readConsumerUpgrades } from "../src/consumer-upgrades.ts";
import { createChangelog, HISTORICAL_RENDERING_VERSIONS, RENDERING_PROFILES, mergeChangelog, PREVIOUS_RENDERING_VERSION, RENDERING_VERSION, writeChangelog } from "../src/generator.ts";
import { diagnoseCheckDrift, classifyCheckDrift as classify, regenerationCommand, canonicalRegenerationOptions, isEntryReorder } from "../src/check-drift.ts";
import type { RegenerationGuidance } from "../src/check-drift.ts";
import type { GenerateChangelogOptions } from "../src/types.ts";
import { observeCheckDrift } from "../src/check-diagnostics.ts";
import { cliTestSurface } from "../src/cli.ts";
import extension from "../src/extension.ts";
import { fixtureEnvironment, initGitFixture } from "./git-fixture.ts";

/** Compare explicitly different declared renderer revisions in shared unit cases. */
const classifyCheckDrift = (committed: string, generated: string, previous: () => string) => classify(committed, generated, previous, { current: RENDERING_VERSION, previous: PREVIOUS_RENDERING_VERSION });

const CLI = resolve("src/cli.ts");
const PM = resolve("node_modules/.bin/pm");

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

/** Select the actual command interpreter rather than Node's default cmd.exe on Windows. */
function copiedCommandInvocation(command: string, shell: RegenerationGuidance["shell"]): [string, string[]] {
  return shell === "powershell"
    ? [process.platform === "win32" ? "powershell.exe" : "pwsh", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", command]]
    : ["sh", ["-c", command]];
}

/** Execute the advertised command in the interpreter the receipt actually reports. */
function runCopiedCommand(command: string, shell: RegenerationGuidance["shell"], cwd: string, env = process.env) {
  const [executable, args] = copiedCommandInvocation(command, shell);
  return spawnSync(executable, args, { cwd, env, encoding: "utf8" });
}

/** Build a genuine plain-directory tracker and drive the production CLI. */
async function fixture(t: TestContext, itemReferences: string[] = []) {
  const cwd = mkdtempSync(join(tmpdir(), "pm-check-rendering-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const pmRoot = join(cwd, ".agents/pm");
  await runInit("check", { path: pmRoot }, { defaults: true, agentGuidance: "skip" });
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

test("real non-git tracker: a current-rendering reorder is tracker_changed and still exits 1", async (t) => {
  const f = await fixture(t);
  const current = readFileSync(f.output, "utf8");
  const entries = current.split("\n").filter((line) => line.startsWith("- "));
  assert.equal(entries.length, 2);
  const committed = current.replace(entries.join("\n"), [...entries].reverse().join("\n"));
  writeFileSync(f.output, committed);
  const result = f.run(["--check", "--mode=prepend"]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Drift classification: tracker_changed/);
  assert.match(result.stderr, /completed_at edit or manual reorder/);
  assert.doesNotMatch(result.stderr, /one-time regeneration/);
  assert.doesNotMatch(result.stderr, /^Run /mu);
  const json = f.run(["--check", "--json", "--mode=prepend"]);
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
  const strict = f.run(["--check-pending", "--mode=prepend", "--json"]);
  assert.equal(strict.status, 1, strict.stderr);
  const strictReceipt = JSON.parse(strict.stdout);
  assert.equal(strictReceipt.drift.order_only, true);
  assert.equal(strictReceipt.regeneration_command, undefined);
  const preserved = f.run();
  assert.equal(preserved.status, 0, preserved.stderr);
  assert.equal(readFileSync(f.output, "utf8"), committed);
  assert.equal(f.run(["--check"]).status, 0);
  assert.equal(f.run(["--check", "--mode=prepend"]).status, 1);
  writeFileSync(f.output, current.replace("# Changelog\n", "# Changelog\n\n## Unreleased\n\nNo changes.\n"));
  const upgrade = f.run(["--check-pending", "--mode", "prepend", "--json"]);
  assert.equal(upgrade.status, 1);
  const guidance = JSON.parse(upgrade.stdout);
  assert.equal(guidance.classification, "rendering_changed");
  assert.ok(guidance.regeneration_argv.includes("--version=1.2.0"));
  assert.ok(!guidance.regeneration_argv.includes("--check"));
  assert.ok(!guidance.regeneration_argv.includes("--check-pending"));
  assert.match(guidance.message, /this is a one-time regeneration after a pm-changelog upgrade/);
  assertCopiedCommand(guidance.regeneration_command, guidance.regeneration_argv, guidance.regeneration_shell);
  const regenerated = runCopiedCommand(guidance.regeneration_command, guidance.regeneration_shell, f.cwd);
  assert.equal(regenerated.status, 0, regenerated.stderr);
  assert.equal(readFileSync(f.output, "utf8"), current);
  assert.equal(f.run(["--check"]).status, 0);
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
  const stdout = process.stdout.write, stderr = process.stderr.write, exitCode = process.exitCode;
  let captured = "";
  process.stdout.write = ((chunk: string | Uint8Array) => { captured += chunk.toString(); return true; }) as typeof process.stdout.write;
  process.stderr.write = (() => true) as typeof process.stderr.write;
  try {
    const check = async (extra: string[] = []) => {
      captured = "";
      await cliTestSurface.main([...f.args, "--output", f.output, "--check", "--json", "--no-check-diff", "--mode=prepend", ...extra]);
      assert.equal(process.exitCode, 1);
      return JSON.parse(captured);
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
  } finally {
    process.stdout.write = stdout; process.stderr.write = stderr; process.exitCode = exitCode;
  }
});

test("package tracker catalog publishes the 2026.11.7 one-time regeneration obligation", async () => {
  const report = await readConsumerUpgrades(resolve(".agents/pm"), { audience: "operator", from: "2026.11.6", to: "2026.11.7" });
  const action = report.steps.find((step) => step.id === "regenerate-changelog-2026-11-7");
  assert.ok(action);
  assert.equal(action.title, "regenerate CHANGELOG.md once");
  assert.deepEqual(action.attribution, [{ item: "pmc-total-item-order", release: "2026.11.7" }]);
});

test("regeneration model ignores host argv, retains canonical values and quoting, and keeps pm-arg pairs", async (t) => {
  const f = await fixture(t);
  const argv = process.argv;
  const target = "release notes' quoted.md";
  try {
    process.argv = [process.execPath, "unrelated-host.js", "pm", "--check", "--wrong"];
    const parsed = cliTestSurface.parseArgs([...f.args, "--output", target, "--title", "Notes' \"quoted\" $literal", "--check", "--pm-arg=--output-budget", "--pm-arg=unbounded"]);
    const model = cliTestSurface.cliRegenerationOptions(parsed);
    const guidance = regenerationCommand(model, [process.execPath, CLI]);
    assert.deepEqual(guidance.argv.slice(0, 2), [process.execPath, CLI]);
    assert.ok(!guidance.argv.some((arg) => arg === "--check" || arg === "--wrong" || arg === "unrelated-host.js"));
    assert.ok(guidance.argv.includes("--pm-arg=--output-budget"));
    assert.ok(guidance.argv.includes("--pm-arg=unbounded"));
    assert.ok(guidance.argv.includes(`--output=${target}`));
    assert.equal(guidance.input_required, false);
    assertCopiedCommand(guidance.command!, guidance.argv, guidance.shell);
    assert.ok(guidance.command!.includes(guidance.shell === "powershell" ? "notes''" : "notes'\\''"));
    const result = runCopiedCommand(guidance.command!, guidance.shell, f.cwd);
    assert.equal(result.status, 0, result.stderr);
    assert.match(readFileSync(join(f.cwd, target), "utf8"), /Notes/);
    const regenerated = cliTestSurface.parseArgs(guidance.argv.slice(2));
    assert.deepEqual(cliTestSurface.cliRegenerationOptions(regenerated), model);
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
  const guidance = regenerationCommand({ output: "release notes' \"quoted\".md", title: "$literal` and 'quotes'", check: true }, ["node", "C:\\Program Files\\pm\\cli.js"], "win32");
  assert.equal(guidance.shell, "powershell");
  assert.equal(guidance.command, "& 'node' 'C:\\Program Files\\pm\\cli.js' '--output=release notes'' \"quoted\".md' '--title=$literal` and ''quotes'''" );
  assert.deepEqual(guidance.argv, ["node", "C:\\Program Files\\pm\\cli.js", "--output=release notes' \"quoted\".md", "--title=$literal` and 'quotes'"]);
  assert.ok(guidance.message.includes(JSON.stringify(guidance.argv)));
});

test("copied-command fixtures support reported POSIX and PowerShell shells", () => {
  for (const platform of ["linux", "win32"] as const) {
    const guidance = regenerationCommand({ output: "notes' quoted.md" }, ["pm", "--path", "project root", "changelog", "generate"], platform);
    assertCopiedCommand(guidance.command!, guidance.argv, guidance.shell);
    const [interpreter, args] = copiedCommandInvocation(guidance.command!, guidance.shell);
    assert.equal(args.at(-1), guidance.command);
    if (guidance.shell === "powershell") {
      assert.ok(["powershell.exe", "pwsh"].includes(interpreter));
      assert.ok(args.includes("-Command"));
      assert.match(guidance.command!, /^& 'pm' '--path' /);
    } else {
      assert.equal(interpreter, "sh");
      assert.deepEqual(args.slice(0, 1), ["-c"]);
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
  assert.equal(isEntryReorder(before, wrong), false);
  assert.equal(classifyCheckDrift(before, wrong, () => "previous"), "tracker_changed");
  assert.equal(classifyCheckDrift(before, correct, () => before), "reorder_only");
});

test("lazy paragraph continuations travel with entries rather than their old slots", () => {
  const before = "# Changelog\n\n## 1.0.0\n\n- Alpha\ncontinued for Alpha\n- Beta\ncontinued for Beta\n";
  const wrong = before.replace("- Alpha", "- TEMP").replace("- Beta", "- Alpha").replace("- TEMP", "- Beta");
  const correct = "# Changelog\n\n## 1.0.0\n\n- Beta\ncontinued for Beta\n- Alpha\ncontinued for Alpha\n";
  assert.equal(isEntryReorder(before, wrong), false);
  assert.equal(classifyCheckDrift(before, wrong, () => "previous"), "tracker_changed");
  assert.equal(classifyCheckDrift(before, correct, () => before), "reorder_only");
  assert.equal(classifyCheckDrift("- Alpha\n- Beta\n", "- Beta\n- Alpha\n", () => "- Alpha\n- Beta\n"), "reorder_only");
  for (const boundary of ["### Next", "---", "```", "~~~", "> quoted", "1. numbered", "+ other", "<div>"]) {
    const original = `- Alpha\n${boundary}\n- Beta\n`;
    const moved = `- Beta\n${boundary}\n- Alpha\n`;
    assert.equal(isEntryReorder(original, moved), boundary === "---" || boundary === "> quoted" || boundary === "1. numbered" || boundary === "+ other" || boundary === "<div>", boundary);
  }
});

test("historical dependency profiles reproduce published subject-matcher bytes in both Git window modes", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "pm-historical-deps-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const pmRoot = join(cwd, ".agents/pm");
  await runInit("render", { path: pmRoot }, { defaults: true, agentGuidance: "skip" });
  initGitFixture(cwd);
  const env = { ...fixtureEnvironment(), GIT_AUTHOR_DATE: "2026-11-01T00:00:00Z", GIT_COMMITTER_DATE: "2026-11-01T00:00:00Z" };
  for (const subject of ["CHORE(deps): bump lower fixture (#1)", "chore(deps): Bump upper fixture (#2)", "build(DePs-DeV): bump mixed fixture (#3)"]) {
    writeFileSync(join(cwd, "fixture.txt"), subject);
    execFileSync("git", ["add", "fixture.txt"], { cwd, env });
    execFileSync("git", ["-c", "user.name=unbrained", "-c", "user.email=1153461+unbraind@users.noreply.github.com", "commit", "-m", subject], { cwd, env, stdio: "pipe" });
  }
  execFileSync("git", ["tag", "v1.0.0"], { cwd, env });
  const items = (await listAllComplete({}, { pmRoot })).items;
  const published = "# Changelog\n\n## 1.0.0\n\n### Dependencies\n\n- Bump lower fixture (#1)\n";
  const modern = published.replace("- Bump lower fixture", "- Bump mixed fixture (#3)\n- Bump upper fixture (#2)\n- Bump lower fixture");
  for (const extra of [{}, { releaseWindows: [{ heading: "1.0.0", releaseTag: "v1.0.0" }] }]) {
    const options = { items, gitCwd: cwd, version: "1.0.0", dependencyUpdates: true, ...extra };
    for (const profile of HISTORICAL_RENDERING_VERSIONS) assert.equal(createChangelog(options, undefined, profile).markdown, ["2026.11.29", "2026.11.12"].includes(profile) ? modern : published, profile);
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
  const f = await fixture(t);
  const installed = join(f.pmRoot, "extensions/pm-changelog");
  mkdirSync(installed, { recursive: true });
  cpSync(resolve("dist"), join(installed, "dist"), { recursive: true });
  cpSync(resolve("manifest.json"), join(installed, "manifest.json"));
  writeFileSync(join(installed, "package.json"), JSON.stringify({ type: "module" }));
  symlinkSync(resolve("node_modules"), join(installed, "node_modules"), "junction");
  const originalArgv = process.argv;
  process.argv = [process.execPath, "custom-extension-host.js", "pm", "changelog", "generate"];
  t.after(() => { process.argv = originalArgv; });
  const activation = await activateExtensionForTest(extension, { name: "pm-changelog", capabilities: ["commands", "schema", "importers", "renderers"] });
  assert.deepEqual(activation.failed, []);
  const options = { output: f.output, releaseVersion: "1.2.0", date: "2026-11-01", contributors: false, "emoji-prefix": undefined };
  const run = (extra = {}) => runRegisteredCommandForTest(activation.commands, {
    command: "changelog generate", options: { ...options, mode: "prepend", ...extra }, pmRoot: f.pmRoot,
  });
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
  const hostArgs = ["--path", f.pmRoot, "changelog", "generate", "--release-version=1.2.0", "--date=2026-11-01", "--output=CHANGELOG.md", "--check", "--mode=prepend"];
  const host = (args: string[]) => spawnSync(process.execPath, [PM, ...args], { cwd: f.cwd, encoding: "utf8" });
  const hostText = host(hostArgs);
  assert.equal(hostText.status, 1, hostText.stderr);
  const failureText = hostText.stdout + hostText.stderr;
  assert.match(failureText, /Membership changed: false. Order-only: true./);
  assert.match(failureText, /Moved: /);
  assert.doesNotMatch(failureText, /Verification errors:|Details:/);
  assert.doesNotMatch(requiredCommand(failureText), /\bchangelog generate\b/u);
  const hostJson = host(["--json", ...hostArgs]);
  assert.equal(hostJson.status, 1, hostJson.stderr);
  const payload = JSON.parse(hostJson.stdout || hostJson.stderr);
  assert.deepEqual(payload.details.drift, observeCheckDrift(readFileSync(f.output, "utf8"), current));
  assert.equal(payload.details.rendering_version, RENDERING_VERSION);
  assert.equal(payload.details.regeneration_argv, undefined);
  assert.equal(payload.details.regeneration_command, undefined);
  const legacyVersions = [
    `rendering_version=${RENDERING_VERSION}`,
    `previous_rendering_version=${PREVIOUS_RENDERING_VERSION}`,
  ];
  assert.deepEqual(payload.verification_errors, legacyVersions);
  const explicitJson = host(["--output-format", "json", ...hostArgs]);
  assert.equal(explicitJson.status, 1, explicitJson.stderr);
  assert.deepEqual(JSON.parse(explicitJson.stdout || explicitJson.stderr).verification_errors, legacyVersions);
  const reordered = readFileSync(f.output, "utf8");
  const extraHistory = "\n## 0.1.0\n\nKeep these older release notes.\n";
  writeFileSync(f.output, reordered + extraHistory);
  const { result: directPreview } = await run({ checkPreview: true, mode: "prepend" });
  assert.ok(directPreview && typeof directPreview === "object" && "changelog" in directPreview);
  assert.equal(directPreview.changelog, current + extraHistory);
  const strictArgs = [...hostArgs, "--check-pending"];
  const manual = host(["--json", ...strictArgs]);
  assert.equal(manual.status, 1, manual.stderr);
  const remedy = JSON.parse(manual.stdout || manual.stderr).details.remedy;
  assert.match(remedy, /Manual repair required.*JSON `changelog` field/u);
  const previewCommand = /^Preview: (.+)$/mu.exec(remedy);
  assert.ok(previewCommand, remedy);
  const preview = runCopiedCommand(previewCommand[1]!, regenerationCommand({}, []).shell, f.cwd,
    { ...process.env, PATH: dirname(PM) + delimiter + process.env.PATH });
  assert.equal(preview.status, 0, preview.stderr);
  const markdown = JSON.parse(preview.stdout).changelog;
  assert.equal(readFileSync(f.output, "utf8"), reordered + extraHistory);
  assert.equal(markdown, current + extraHistory);
  writeFileSync(f.output, markdown);
  assert.equal(host(strictArgs).status, 0);
  writeFileSync(f.output, reordered);
  const hostToon = host(["--output-format", "toon", ...hostArgs]);
  assert.equal(hostToon.status, 1, hostToon.stderr);
  assert.match(hostToon.stdout + hostToon.stderr, /Order-only: true\./);
  assert.doesNotMatch(hostToon.stdout + hostToon.stderr, /^\s*order_only: true$/mu);
  writeFileSync(f.output, current.replace("# Changelog\n", "# Changelog\n\n## Unreleased\n\nNo changes.\n"));
  const upgradeJson = host(["--json", ...strictArgs]);
  assert.equal(upgradeJson.status, 1, upgradeJson.stderr);
  const upgrade = JSON.parse(upgradeJson.stdout || upgradeJson.stderr);
  assert.equal(upgrade.error_code ?? upgrade.code, "rendering_changed");
  assert.deepEqual(upgrade.verification_errors, [
    ...legacyVersions,
    `rendering_changed_in=${upgrade.details.rendering_changed_in}`,
    `compared_rendering_version=${upgrade.details.compared_rendering_version}`,
    `regeneration_argv=${JSON.stringify(upgrade.details.regeneration_argv)}`,
  ]);
  await assert.rejects(() => run({ checkPending: true, mode: "prepend" }), (error: unknown) => {
    assert.ok(error instanceof PmCliError);
    assert.equal(error.code, "rendering_changed");
    assert.match(error.message, /this is a one-time regeneration after a pm-changelog upgrade/);
    assert.ok(error.context.required!.includes("--release-version=1.2.0"));
    assert.ok(!error.context.required!.includes("--releaseVersion"));
    assert.ok(!error.context.required!.includes("custom-extension-host.js"));
    const argv = error.context.details?.regeneration_argv as string[];
    assert.deepEqual(error.context.verification_errors, [
      ...legacyVersions,
      `rendering_changed_in=${error.context.details?.rendering_changed_in}`,
      `compared_rendering_version=${error.context.details?.compared_rendering_version}`,
      `regeneration_argv=${JSON.stringify(argv)}`,
    ]);
    const shell = regenerationCommand({}, argv).shell;
    assertCopiedCommand(error.context.required!, argv, shell);
    assert.deepEqual(argv.slice(0, 3), ["pm", "--path", f.pmRoot]);
    assert.deepEqual(argv.slice(argv.indexOf("changelog"), argv.indexOf("changelog") + 2), ["changelog", "generate"]);
    assert.equal(argv.filter((arg: string) => arg === "pm").length, 1);
    const copied = runCopiedCommand(error.context.required!, shell, f.cwd,
      { ...process.env, PATH: dirname(PM) + delimiter + process.env.PATH, DO_NOT_TRACK: "1", PM_AUTHOR: "codex-changelog339-1111", PM_TELEMETRY_SOURCE_CONTEXT: "automation" });
    assert.equal(copied.status, 0, copied.stdout + copied.stderr);
    assert.equal(readFileSync(f.output, "utf8"), current);
    return true;
  });
  writeFileSync(f.output, current.replace("# Changelog\n", "# Former title\n\n## Unreleased\n\n### Fixed\n\n- Stale (pending)\n"));
  for (const flags of [[], ["--check-pending"]]) {
    const result = host(["--json", ...hostArgs, "--mode=replace", ...flags]);
    assert.equal(result.status, 1, result.stderr);
    const drift = JSON.parse(result.stdout || result.stderr).details.drift;
    assert.deepEqual(drift.affected_sections, flags.length ? ["Unreleased"] : []);
    assert.deepEqual(drift.unidentified_rows?.map(({ section }: { section: string }) => section), flags.length ? ["Unreleased"] : undefined);
  }
  writeFileSync(f.output, current.replace("# Changelog\n", "# Changelog\n\n## Unreleased\n\nNo changes.\n"));
  await assert.rejects(() => run({ checkPending: true, mode: "prepend" }), (error: unknown) => error instanceof PmCliError && error.code === "rendering_changed" && error.exitCode === 1);
  await f.add("check-new");
  await assert.rejects(() => run({ check: true }), (error: unknown) => error instanceof PmCliError && error.code === "tracker_changed" && error.context.required === undefined && error.exitCode === 1);
  rmSync(f.output);
  await assert.rejects(() => run({ check: true }), (error: unknown) => error instanceof PmCliError && error.code === "tracker_changed" && error.exitCode === 1);
});

test("file-check preview uses the custom output for itemless tagged dependency notes", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "pm-check-preview-output-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const pmRoot = join(cwd, ".agents/pm");
  await runInit("preview", { path: pmRoot }, { defaults: true, agentGuidance: "skip" });
  initGitFixture(cwd);
  const output = "RELEASE_NOTES.md";
  const published = "# Changelog\n\n## 1.0.0 - 2026-11-01\n\n### Dependencies\n\n- Bump fixture from 1.0.0 to 1.1.0 (#1)\n";
  writeFileSync(join(cwd, output), published);
  const env = { ...fixtureEnvironment(), GIT_AUTHOR_DATE: "2026-11-01T00:00:00Z", GIT_COMMITTER_DATE: "2026-11-01T00:00:00Z" };
  for (const args of [["add", output], ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-m", "chore(deps): bump fixture from 1.0.0 to 1.1.0 (#1)"], ["tag", "v1.0.0"]]) {
    execFileSync("git", args, { cwd, env, stdio: "pipe" });
  }
  const run = (flag: string) => spawnSync(process.execPath,
    [CLI, "--pm-root", pmRoot, "--all-release-tags", "--output", output, flag], { cwd, encoding: "utf8" });
  const check = run("--check");
  assert.equal(check.status, 0, check.stderr);
  const preview = run("--check-preview");
  assert.equal(preview.status, 0, preview.stderr);
  assert.equal(preview.stdout, published);
  assert.equal(readFileSync(join(cwd, output), "utf8"), published);
  const extract = run("--stdout");
  assert.equal(extract.status, 0, extract.stderr);
  assert.doesNotMatch(extract.stdout, /Bump fixture/u);
});

test("previous dependency selection uses previous heading rules on the same real tracker and Git snapshot", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "pm-rendering-tag-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const pmRoot = join(cwd, ".agents/pm");
  await runInit("render", { path: pmRoot }, { defaults: true, agentGuidance: "skip" });
  initGitFixture(cwd);
  const output = join(cwd, "CHANGELOG.md");
  writeFileSync(output, "# Changelog\n\n```md\n## 1.0.0\n```\n");
  const env = { ...fixtureEnvironment(), GIT_AUTHOR_DATE: "2026-11-01T00:00:00Z", GIT_COMMITTER_DATE: "2026-11-01T00:00:00Z" };
  for (const args of [["add", "CHANGELOG.md"], ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-m", "chore(deps): bump fixture from 1.0.0 to 1.1.0 (#1)"], ["tag", "v1.0.0"]]) {
    execFileSync("git", args, { cwd, env, stdio: "pipe" });
  }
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
  options.items = (await listAllComplete({}, { pmRoot })).items;
  assert.equal(classifyCheckDrift(previous, writeChangelog(options).markdown, () => writeChangelog(options, "2026.11.10").markdown), "tracker_changed");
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
  assert.match(usage, /`--stdout` takes precedence:[\s\S]*exits \*\*0\*\*/);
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
  assert.deepEqual(HISTORICAL_RENDERING_VERSIONS, ["2026.11.29", "2026.11.12", "2026.11.11", "2026.11.10", "2026.11.7", "2026.11.6"]);
  const tried: string[] = [];
  const profiles = HISTORICAL_RENDERING_VERSIONS.map((version) => ({ version, changedIn: RENDERING_PROFILES[version].changedIn,
    render: () => { tried.push(version); return ["2026.11.29", "2026.11.12", "2026.11.11", "2026.11.10"].includes(version) ? current : old; } }));
  assert.equal(diagnoseCheckDrift(old, current, RENDERING_VERSION, profiles).comparedVersion, "2026.11.7");
  assert.deepEqual(tried, ["2026.11.29", "2026.11.12", "2026.11.11", "2026.11.10", "2026.11.7"]);
  assert.equal(diagnoseCheckDrift("different", current, RENDERING_VERSION, profiles).classification, "tracker_changed");
});

test("prepend category upgrade reports guidance with or without a terminal newline", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pm-prepend-upgrade-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const output = join(dir, "CHANGELOG.md");
  const input = join(dir, "items.json");
  const options = {
    groupBy: "release" as const,
    items: [
      { id: "pending", type: "Feature", status: "closed", title: "Parser fix fails on restart" },
      { id: "older", type: "Feature", status: "closed", title: "Deprecated client", release: "1.0.0" },
    ],
  };
  const prior = createChangelog(options, undefined, PREVIOUS_RENDERING_VERSION).markdown;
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
      assert.equal(receipt.compared_rendering_version, PREVIOUS_RENDERING_VERSION);
      assert.equal(receipt.rendering_changed_in, RENDERING_VERSION);
      assert.ok(receipt.regeneration_argv.includes(`--mode=${mode}`));
      assert.ok(!receipt.regeneration_argv.includes("--check-pending"));
    } else {
      assert.equal(receipt.regeneration_argv, undefined);
    }
    assert.equal(readFileSync(output, "utf8"), committed);
  }
});


test("published 2026.11.6 empty-section output matches an older profile with newest-first evidence", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "pm-published-empty-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const pmRoot = join(cwd, ".agents/pm");
  await runInit("published", { path: pmRoot }, { defaults: true, agentGuidance: "skip" });
  const output = join(cwd, "CHANGELOG.md");
  const committed = readFileSync(resolve("test/fixtures/changelog-2026.11.6-empty.md"), "utf8");
  writeFileSync(output, committed);
  const result = spawnSync(process.execPath, [CLI, "--pm-root", pmRoot, "--include-empty", "--output", output, "--check-pending", "--json"], { cwd, encoding: "utf8" });
  assert.equal(result.status, 1, result.stderr);
  const receipt = JSON.parse(result.stdout);
  assert.equal(receipt.classification, "rendering_changed");
  assert.equal(receipt.compared_rendering_version, "2026.11.7", "newest equivalent historical rendering wins");
  assert.match(receipt.message, /matches rendering profile 2026\.11\.7/);
  assert.match(receipt.message, /one-time regeneration/);
  assert.equal(readFileSync(output, "utf8"), committed);
});

test("historical empty release and milestone groups retain published fallback and deliberate suppression", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "pm-empty-group-profile-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const pmRoot = join(cwd, ".agents/pm"), output = join(cwd, "CHANGELOG.md");
  await runInit("empty", { path: pmRoot }, { defaults: true, agentGuidance: "skip" });
  const items = (await listAllComplete({}, { pmRoot })).items;
  assert.deepEqual(items, []);
  const published = readFileSync(resolve("test/fixtures/changelog-2026.11.6-empty.md"), "utf8");
  const stdout = process.stdout.write, stderr = process.stderr.write, exitCode = process.exitCode;
  let captured = "";
  process.stdout.write = ((chunk: string | Uint8Array) => { captured += chunk.toString(); return true; }) as typeof process.stdout.write;
  process.stderr.write = (() => true) as typeof process.stderr.write;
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
      captured = "";
      await cliTestSurface.main(["--pm-root", pmRoot, "--group-by", groupBy, "--include-empty", "--output", output, "--check-pending", "--json"]);
      assert.equal(process.exitCode, 1);
      const receipt = JSON.parse(captured);
      assert.equal(receipt.classification, "rendering_changed");
      assert.equal(receipt.compared_rendering_version, "2026.11.7");
      assert.match(receipt.message, /rendering changed in 2026\.11\.10/);
      assert.ok(receipt.regeneration_argv.includes(`--group-by=${groupBy}`));
      assert.equal(readFileSync(output, "utf8"), published, "file check never writes");
    }
    rmSync(output);
    captured = "";
    await cliTestSurface.main(["--pm-root", pmRoot, "--output", output, "--check", "--json"]);
    assert.equal(process.exitCode, 1);
    assert.equal(JSON.parse(captured).classification, "tracker_changed");
  } finally { process.stdout.write = stdout; process.stderr.write = stderr; process.exitCode = exitCode; }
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
  await runInit("published", { path: pmRoot }, { defaults: true, agentGuidance: "skip" });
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
  assert.equal(result.status, 1, result.stderr);
  const receipt = JSON.parse(result.stdout);
  assert.equal(receipt.classification, "rendering_changed");
  assert.equal(receipt.compared_rendering_version, "2026.11.7");
  assert.match(receipt.message, /matches rendering profile 2026\.11\.7/);
  assert.doesNotMatch(receipt.message, /committed rendering/);
});
