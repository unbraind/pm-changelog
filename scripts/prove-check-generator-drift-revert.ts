/** Prove issue 339 regressions reject behavioral reverts in an owned disposable package. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { normalizeDriftProofInputs, proveDriftMutation } from "./drift-proof.ts";
import { isMainInvocation } from "./main-invocation.ts";
import { ProofRun } from "./proof-run.ts";
import { runProofPm } from "./proof-pm-command.ts";
import { readProofBaseline } from "./proof-baseline.ts";
import { listAllComplete } from "@unbrained/pm-cli/sdk";

/** Run selected cases in an owned package and remove it even when a control fails. */
export async function proveGeneratorDrift(only?: RegExp, controlPattern?: string): Promise<void> {
  const scratch = mkdtempSync(join(tmpdir(), "pm-check-drift-revert-"));
  try { await runCases(scratch, only, controlPattern); }
  finally { rmSync(scratch, { recursive: true, force: true }); }
}

/** Stage the checked-out sources and run each requested behavioral mutation. */
async function runCases(scratch: string, only?: RegExp, controlPattern?: string): Promise<void> {
  for (const directory of ["src", "dist", "test", "docs", "scripts", ".github"]) cpSync(resolve(directory), join(scratch, directory), { recursive: true });
  for (const file of ["package.json", "manifest.json"]) cpSync(resolve(file), join(scratch, file));
  normalizeDriftProofInputs(scratch);
  symlinkSync(resolve("node_modules"), join(scratch, "node_modules"), "junction");
  const pmRoot = join(scratch, ".agents/pm");
  mkdirSync(join(pmRoot, "issues"), { recursive: true });
  mkdirSync(join(pmRoot, "history"));
  cpSync(resolve(".agents/pm/settings.json"), join(pmRoot, "settings.json"));
  for (const id of ["pmc-total-item-order", "pmc-contract-changes", "pmc-stable-itemless-check", "pmc-no-empty-unreleased-337"]) {
    for (const file of [`issues/${id}.toon`, `history/${id}.jsonl`]) cpSync(resolve(".agents/pm", file), join(pmRoot, file));
  }
  const extension = join(pmRoot, "extensions/pm-changelog");
  mkdirSync(extension, { recursive: true });
  cpSync(resolve("dist"), join(extension, "dist"), { recursive: true });
  cpSync(resolve("manifest.json"), join(extension, "manifest.json"));
  writeFileSync(join(extension, "package.json"), JSON.stringify({ type: "module" }));
  symlinkSync(resolve("node_modules"), join(extension, "node_modules"), "junction");
  const proofEnv = {
    PATH: process.env.PATH, HOME: scratch, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: "1",
    PM_AUTHOR: "codex-changelog339-1111", PM_TELEMETRY_SOURCE_CONTEXT: "automation", DO_NOT_TRACK: "1",
    PM_TELEMETRY_DISABLED: "1", PM_SENTRY_DISABLED: "1",
  };
  /** Run only the selected real-tracker assertions, preserving the production package. */
  const run = (pattern = ".*", testFile = "test/check-generator-drift.test.ts") => spawnSync(process.execPath, ["--test", "--test-concurrency=2", "--test-reporter=tap",
    `--test-name-pattern=${pattern}`, testFile], {
    cwd: scratch, encoding: "utf8", timeout: 1200000,
    env: proofEnv,
  });
  const proof = new ProofRun(only);
  /** Give each mutation fixed and restored controls for its own test selection. */
  function mutationCase(name: string, pattern: string, count: number, withMutation: (check: () => void) => void, testFile?: string): void {
    proof.run(name, () => {
      const counts = proveDriftMutation(() => run(pattern, testFile), count, withMutation);
      console.log(JSON.stringify({ mutation: name, ...counts }));
    });
  }
  let passCount = 0;
  proof.run("fixed-controls", () => {
    const baseline = run(controlPattern);
    assert.equal(baseline.status, 0, baseline.stdout + baseline.stderr);
    passCount = Number(/# pass (\d+)/.exec(baseline.stdout)?.[1] ?? 0);
    assert.ok(passCount > 0);
  });
  const cli = join(scratch, "src/cli.ts"), fixedCli = readFileSync(cli, "utf8");
  const original = readProofBaseline(scratch);
  console.log(JSON.stringify({ baseline: original.kind }));
  /** Select only main, so every other fixed function remains in place. */
  const main = (source: string): string => {
    const start = source.indexOf("async function main(");
    assert.ok(start >= 0);
    return source.slice(start, source.indexOf("\n}", start) + 2);
  };
  mutationCase("revert-main-diagnostics", "^real non-git tracker:", 2, (check) => {
    try {
      let previousMain = main(original.source);
      const start = previousMain.indexOf("    let driftMessage:");
      if (start !== -1) {
        const end = previousMain.indexOf("    if (options.githubOutput)", start);
        assert.ok(end > start);
        previousMain = previousMain.slice(0, start) + "    let driftMessage: string | undefined;\n\n" + previousMain.slice(end);
      }
      writeFileSync(cli, fixedCli.replace(main(fixedCli), previousMain));
      check();
    } finally { writeFileSync(cli, fixedCli); }
  });
  mutationCase("remove-failure-exit", "^real non-git tracker:", 2, (check) => {
    try {
      const from = "process.exitCode = 1;\n      return;";
      assert.ok(fixedCli.includes(from));
      writeFileSync(cli, fixedCli.replace(from, "process.exitCode = 0;\n      return;"));
      check();
    } finally { writeFileSync(cli, fixedCli); }
  });
  const generator = join(scratch, "src/generator.ts"), fixedGenerator = readFileSync(generator, "utf8");
  mutationCase("remove-previous-rendering-profile", "^same real tracker:", 1, (check) => {
    try {
      const call = "omitEmptyUnreleasedSections(existing, renderingVersion, configuredTitleEnd(existing, options.title, renderingVersion), knownKeys);";
      const from = `let next = !RENDERING_PROFILES[renderingVersion].modernMarkdown ? existing
    : ${call}`;
      assert.ok(fixedGenerator.includes(from));
      writeFileSync(generator, fixedGenerator.replace(from, `let next = ${call}`));
      check();
    } finally { writeFileSync(generator, fixedGenerator); }
  });
  mutationCase("remove-previous-dependency-selection", "^previous dependency selection", 1, (check) => {
    try {
      const from = 'findMarkdownHeadings(result.stdout, "##", renderingVersion)';
      const to = 'findMarkdownHeadings(result.stdout, "##", RENDERING_VERSION)';
      assert.ok(fixedGenerator.includes(from));
      writeFileSync(generator, fixedGenerator.replace(from, to));
      check();
    } finally { writeFileSync(generator, fixedGenerator); }
  });
  const driftFile = join(scratch, "src/check-drift.ts"), fixedDrift = readFileSync(driftFile, "utf8");
  const continuationLoop = /    while \(index \+ 1 < lines.length\) \{[\s\S]*?\n    }/.exec(fixedDrift)?.[0];
  assert.ok(continuationLoop, "Missing entry continuation loop in generator-drift proof");
  for (const mutation of [
    { name: "host-argv-replay", from: "const argv = [...invocation, ...args];", to: "const argv = [...process.argv.slice(0, 2), ...args];", pattern: "^regeneration model" },
    { name: "stdin-input-loss", from: "if (options.stdin === true)", to: "if (false)", pattern: "^stdin regeneration" },
    { name: "posix-only-windows-command", from: 'const shell = platform === "win32" ? "powershell" : "posix";', to: 'const shell = "posix";', pattern: "^win32 regeneration" },
    { name: "unnormalized-host-options", from: 'const normalized = key.replace(/^--/, "").replace(/[-_]/g, "").toLowerCase();', to: "const normalized = key;", pattern: "^canonical host option registry" },
    { name: "same-version-upgrade-attribution", from: "revisions.previous !== revisions.current && sameChangelogText(committed, previous())", to: "sameChangelogText(committed, previous())", pattern: "^same-version reorder" },
    { name: "unproved-upgrade-attribution", from: "revisions.previous !== revisions.current && sameChangelogText(committed, previous())", to: "revisions.previous !== revisions.current", pattern: "^same-version reorder" },
    { name: "detached-multiline-details", from: continuationLoop, to: '    while (index + 1 < lines.length && /^(?: {2,}|\\t)\\S/.test(lines[index + 1]!)) block.push(lines[++index]!);', pattern: "^blank-separated multiline" },
    { name: "detached-lazy-continuations", from: 'const lazy = next === index + 1 &&', to: 'const lazy = false &&', pattern: "^lazy paragraph continuations" },
  ]) {
    mutationCase(mutation.name, mutation.pattern, 1, (check) => {
      try {
        assert.ok(fixedDrift.includes(mutation.from), mutation.name);
        writeFileSync(driftFile, fixedDrift.replace(mutation.from, mutation.to));
        check();
      } finally { writeFileSync(driftFile, fixedDrift); }
    });
  }
  const facets = (await listAllComplete({}, { pmRoot })).items.find((item) => item.id === "pmc-total-item-order")!.change_facets;
  /** Write catalog mutations with the pinned CLI, retaining append-only history. */
  const setFacets = (value: unknown, id = "pmc-total-item-order"): void => {
    const result = runProofPm(["--path", pmRoot, "update", id, "--field", `change_facets=${JSON.stringify(value)}`], {
      cwd: scratch, encoding: "utf8", env: proofEnv,
    });
    assert.equal(result.status, 0, result.stdout + result.stderr);
  };
  mutationCase("remove-2026-11-7-upgrade-action", "^package tracker catalog", 1, (check) => {
    try {
      setFacets([]);
      check();
    } finally { setFacets(facets); }
  });
  const catalog = (await listAllComplete({}, { pmRoot })).items;
  for (const id of ["pmc-contract-changes", "pmc-stable-itemless-check", "pmc-no-empty-unreleased-337"]) {
    const originalFacets = catalog.find((item) => item.id === id)!.change_facets;
    mutationCase(`remove-catalog-action-${id}`, "^every rendering-change item", 1, (check) => {
      try {
        setFacets([], id);
        check();
      } finally { setFacets(originalFacets, id); }
    });
  }
  mutationCase("remove-retained-ordering-comparator", "^retained pre-2026", 1, (check) => {
    try {
      const from = "if (!RENDERING_PROFILES[renderingVersion].completionOrder) {";
      assert.ok(fixedGenerator.includes(from));
      writeFileSync(generator, fixedGenerator.replace(from, "if (false) {"));
      check();
    } finally { writeFileSync(generator, fixedGenerator); }
  });
  mutationCase("remove-historical-rendering-match", "^retained pre-2026", 1, (check) => {
    try {
      const from = "sameChangelogText(committed, profile.render())";
      assert.ok(fixedDrift.includes(from));
      writeFileSync(driftFile, fixedDrift.replace(from, "false"));
      check();
    } finally { writeFileSync(driftFile, fixedDrift); }
  });
  const upgrades = join(scratch, "src/consumer-upgrades.ts"), fixedUpgrades = readFileSync(upgrades, "utf8");
  mutationCase("reject-unpublished-upgrade-declarations", "^blank legacy releases", 1, (check) => {
    try {
      const from = '    if (getStringField(item, "release") === undefined && row.release === "Unreleased") continue;';
      assert.ok(fixedUpgrades.includes(from));
      writeFileSync(upgrades, fixedUpgrades.replace(from, ""));
      check();
    } finally { writeFileSync(upgrades, fixedUpgrades); }
  }, "test/release-rendering-attribution.test.ts");
  const usage = join(scratch, "docs/usage.md"), fixedUsage = readFileSync(usage, "utf8");
  mutationCase("unqualified-exit-code-documentation", "^stdout checks", 1, (check) => {
    try {
      const from = "File-output checks (`--check` with `--output`, including its default";
      assert.ok(fixedUsage.includes(from));
      writeFileSync(usage, fixedUsage.replace(from, "Every difference exits 1; (including its default"));
      check();
    } finally { writeFileSync(usage, fixedUsage); }
  });
  const baselineFile = join(scratch, "scripts/proof-baseline.ts");
  const fixedBaseline = readFileSync(baselineFile, "utf8");
  mutationCase("unconditional-git-baseline", "^proof baseline falls back", 1, (check) => {
    try {
      const from = 'return { source: readFileSync(join(cwd, "src/cli.ts"), "utf8"), kind: "working-tree" };';
      assert.ok(fixedBaseline.includes(from));
      writeFileSync(baselineFile, fixedBaseline.replace(from, 'throw new Error("A Git base is required");'));
      check();
    } finally { writeFileSync(baselineFile, fixedBaseline); }
  }, "test/proof-baseline.test.ts");
  for (const mutation of [
    { name: "live-registry-reinterprets-frozen-done", path: "scripts/attribute-rendering-release.ts", from: 'isDoneStatus(frozen, boundary.context)', to: 'isDoneStatus(frozen, context)', pattern: "^frozen registry refuses demote", test: "test/rendering-release-registry.test.ts" },
    { name: "live-registry-reinterprets-frozen-nonchange", path: "scripts/attribute-rendering-release.ts", from: 'isNonChangeClosure(frozen, boundary.context)', to: 'isNonChangeClosure(frozen, context)', pattern: "^frozen registry allows a completed status renamed", test: "test/rendering-release-registry.test.ts" },
    { name: "live-registry-reinterprets-frozen-neutral", path: "scripts/attribute-rendering-release.ts", from: 'needsNeutralClosure(frozen, boundary.context)', to: 'needsNeutralClosure(frozen, context)', pattern: "^frozen registry allows a completed status renamed", test: "test/rendering-release-registry.test.ts" },
    { name: "status-spelling-rejects-captured-delivery", path: "scripts/attribute-rendering-release.ts", from: '|| !frozen.tags?.includes("rendering-change")', to: '|| item.status !== frozen.status || !frozen.tags?.includes("rendering-change")', pattern: "^frozen registry allows a completed status renamed", test: "test/rendering-release-registry.test.ts" },
    { name: "unreadable-snapshot-falls-back-to-live-schema", path: "scripts/rendering-release-boundary.ts", from: 'const snapshot = await readSnapshotContext(cwd, commit, path, scratch);', to: 'const sdk = await import("@unbrained/pm-cli/sdk"); const liveSchema = (await sdk.readSettings(pmRoot)).schema; const snapshot = await readSnapshotContext(cwd, commit, path, scratch) ?? { schema: liveSchema, context: { statusRegistry: sdk.resolveRuntimeStatusRegistry(liveSchema) } };', pattern: "^unreadable frozen settings or schema", test: "test/rendering-release-registry.test.ts" },
    { name: "snapshot-registry-loads-live-schema", path: "scripts/rendering-release-boundary.ts", from: 'const loaded = await readSettingsWithMetadata(root);', to: 'const loaded = await readSettingsWithMetadata(resolve(cwd, trackerPath));', pattern: "^frozen registry refuses demote", test: "test/rendering-release-registry.test.ts" },
    { name: "drop-historical-empty-sections", path: "src/generator.ts", from: "emptyUnreleased: true", to: "emptyUnreleased: false", all: true, pattern: "^published 2026", test: "test/check-generator-drift.test.ts" },
    { name: "oldest-rendering-first", path: "src/generator.ts", from: ".sort((a, b) => compareVersionStrings(b, a));", to: ".sort((a, b) => compareVersionStrings(a, b));", pattern: "^rendering history", test: "test/check-generator-drift.test.ts" },
    { name: "restore-ci-option-model", path: "src/cli.ts", from: '["explain", "explain"],', to: '["explain", "explain"], ["githubOutput", "github-output"], ["githubStepSummary", "github-step-summary"],', pattern: "^local regeneration omits CI", test: "test/check-generator-drift.test.ts" },
    { name: "restore-ci-guidance-flags", path: "src/check-drift.ts", from: ' || name === "github-output" || name === "github-step-summary"', to: "", pattern: "^local regeneration omits CI", test: "test/check-generator-drift.test.ts" },
    { name: "reject-blank-release", path: "src/consumer-upgrades.ts", from: 'getStringField(item, "release") === undefined', to: "item.release === undefined", pattern: "^blank legacy releases", test: "test/release-rendering-attribution.test.ts" },
    { name: "stop-proof-at-first-failure", path: "scripts/proof-run.ts", from: 'catch (error) { result =', to: 'catch (error) { throw error; result =', pattern: "^proof reports every", test: "test/proof-run.test.ts" },
    { name: "missing-source-derived-seam", path: "scripts/empty-unreleased-proof.ts", from: 'const matches = [...source.matchAll(definition.seam)];', to: 'const matches: RegExpMatchArray[] = [];', pattern: "^proof reports every", test: "test/proof-run.test.ts" },
    { name: "attribute-live-neutral-closure", path: "scripts/attribute-rendering-release.ts", from: ' && !needsNeutralClosure(item, context)', to: '', pattern: "^neutral issue closures", test: "test/release-rendering-attribution.test.ts" },
    { name: "attribute-frozen-neutral-closure", path: "scripts/attribute-rendering-release.ts", from: ' || needsNeutralClosure(frozen, boundary.context)', to: '', pattern: "^neutral issue closures", test: "test/release-rendering-attribution.test.ts" },
    { name: "modern-matcher-in-historical-profiles", path: "src/generator.ts", from: 'RENDERING_PROFILES[renderingVersion].dependencySubject.test(subject)', to: 'DEPENDABOT_SUBJECT.test(subject)', pattern: "^historical dependency profiles", test: "test/check-generator-drift.test.ts" },
    { name: "proof-entrypoint-without-node", path: "scripts/proof-pm-command.ts", from: 'spawnSync(process.execPath, [...argsPrefix, ...args], options)', to: 'spawnSync(argsPrefix[0]!, args, options)', pattern: "^proof PM mutations", test: "test/proof-pm-command.test.ts" },
    { name: "misstate-recorded-second-boundary", path: "docs/release.md", from: "before the end of the boundary commit's\nrecorded second", to: "strictly before the boundary commit", pattern: "^release attribution docs", test: "test/release-boundary-round9.test.ts" },
    { name: "drop-release-attribution", path: "scripts/attribute-rendering-release.ts", from: 'await runUpdate(item.id, { release }, { path: pmRoot });', to: 'void release;', pattern: "^selected release attributes", test: "test/release-rendering-attribution.test.ts" },
    { name: "omit-release-tracker-staging", path: ".github/workflows/release.yml", from: "release-files: .agents/pm", to: "release-files: dist", pattern: "^selected release attributes", test: "test/release-rendering-attribution.test.ts" },
    { name: "skip-missing-release-boundary", path: "scripts/attribute-rendering-release.ts", from: 'if (eligible.length > 0 && !boundary)', to: 'if (false)', pattern: "^unproved release boundary refuses", test: "test/release-rendering-attribution.test.ts" },
    { name: "refuse-without-release-candidates", path: "scripts/attribute-rendering-release.ts", from: 'if (eligible.length > 0 && !boundary)', to: 'if (!boundary)', pattern: "^unproved release boundary succeeds", test: "test/release-rendering-attribution.test.ts" },
    { name: "trust-exact-version-404", path: "scripts/rendering-release-boundary.ts", from: 'if (response.status === 404) {', to: 'if (response.status === 404) return { state: "unpublished" };\n    if (false) {', pattern: "^registry publication proof", test: "test/release-rendering-attribution.test.ts" },
    { name: "accept-packument-without-time", path: "scripts/rendering-release-boundary.ts", from: 'headers: { Accept: "application/json" }', to: 'headers: { Accept: "application/vnd.npm.install-v1+json" }', pattern: "^registry publication proof", test: "test/release-rendering-attribution.test.ts" },
    { name: "empty-status-guidance", path: "src/cli.ts", from: 'options.statuses.length ? options.statuses.join(",") : ","', to: 'options.statuses.join(",")', pattern: "^empty and nonempty status lists", test: "test/check-generator-drift.test.ts" },
    { name: "noncanonical-publication-lookup", path: "scripts/rendering-release-boundary.ts", from: "encodeURIComponent(release)", to: "encodeURIComponent(version)", pattern: "^registry publication proof", test: "test/release-rendering-attribution.test.ts" },
    { name: "freeze-unpublished-draft-window", path: "scripts/rendering-release-boundary.ts", from: 'if (publication.state === "unpublished") commit = base;', to: 'if (publication.state === "unpublished") commit = commitId(cwd, `${base}~1`);', pattern: "^selected release attributes", test: "test/release-rendering-attribution.test.ts" },
    { name: "authorize-unknown-publication", path: "scripts/rendering-release-boundary.ts", from: 'if (publication.state === "unknown") return refuse("publication_state_unknown");', to: 'if (publication.state === "unknown") publication = { state: "unpublished" };', pattern: "^unproved release boundary", test: "test/release-rendering-attribution.test.ts" },
    { name: "first-version-instead-of-publication", path: "scripts/rendering-release-boundary.ts", from: 'if (!commit) return refuse("published_commit_unavailable");', to: 'commit = git(cwd, ["rev-list", "--first-parent", "--reverse", base, "--", "package.json"])?.trim().split("\\n").find((candidate) => packageVersion(cwd, candidate) === version);\n    if (!commit) return refuse("published_commit_unavailable");', pattern: "^publication gitHead after", test: "test/rendering-release-boundary.test.ts" },
    { name: "published-recovery-uses-current-base", path: "scripts/rendering-release-boundary.ts", from: 'if (!commit) return refuse("published_commit_unavailable");', to: 'commit = base;\n    if (!commit) return refuse("published_commit_unavailable");', pattern: "^published recovery never advances", test: "test/rendering-release-boundary.test.ts" },
    { name: "tag-overrides-supplied-githead", path: "scripts/rendering-release-boundary.ts", from: 'if (publication.gitHead !== undefined) commit = commitId(cwd, publication.gitHead);', to: 'if (false) commit = commitId(cwd, publication.gitHead);', pattern: "^publication gitHead after", test: "test/rendering-release-boundary.test.ts" },
    { name: "plural-exclude-tag-alias-dropped", path: "src/check-drift.ts", from: 'Object.freeze({ excludetags: "excludetag" })', to: 'Object.freeze({})', pattern: "^regeneration options keep the plural", test: "test/release-boundary-round9.test.ts" },
    { name: "unprefixed-tag-ignored", path: "scripts/rendering-release-boundary.ts", from: 'commit = prefixed ?? plain;', to: 'commit = prefixed;', pattern: "^without gitHead an unprefixed", test: "test/release-boundary-round9.test.ts" },
    { name: "disagreeing-tags-accepted", path: "scripts/rendering-release-boundary.ts", from: 'if (prefixed && plain && prefixed !== plain) return refuse("published_tag_ambiguous");', to: '', pattern: "^without gitHead an unprefixed", test: "test/release-boundary-round9.test.ts" },
    { name: "sub-second-release-boundary", path: "scripts/attribute-rendering-release.ts", from: 'time >= boundary.timestamp + 1000', to: 'time >= boundary.timestamp', pattern: "^a completion inside the release commit", test: "test/release-boundary-round9.test.ts" },
    { name: "edited-source-backed-reason", path: "scripts/attribute-rendering-release.ts", from: ' || (sourcesCloseReason(frozen) && item.close_reason !== frozen.close_reason)', to: '', pattern: "^a source-backed close reason", test: "test/release-boundary-round9.test.ts" },
    { name: "published-boundary-ignores-main", path: "scripts/rendering-release-boundary.ts", from: 'if (!main || git(cwd, ["merge-base", "--is-ancestor", commit, main]) === undefined)', to: 'if (false)', pattern: "^published objects must match", test: "test/rendering-release-boundary.test.ts" },
    { name: "ignore-frozen-non-change", path: "scripts/attribute-rendering-release.ts", from: ' || isNonChangeClosure(frozen, boundary.context)', to: '', pattern: "^frozen delivery facts", test: "test/release-rendering-attribution.test.ts" },
    { name: "ignore-frozen-completion", path: "scripts/attribute-rendering-release.ts", from: ' || time !== Date.parse(original.timestamp)', to: '', pattern: "^frozen delivery facts", test: "test/release-rendering-attribution.test.ts" },
    { name: "ignore-frozen-facets", path: "scripts/attribute-rendering-release.ts", from: '|| !isDeepStrictEqual(item.change_facets, frozen.change_facets)', to: '', pattern: "^frozen delivery facts", test: "test/release-rendering-attribution.test.ts" },
    { name: "posix-only-copied-command-assertion", path: "test/check-generator-drift.test.ts", from: 'assert.equal(command, regenerationCommand({}, argv, shell === "powershell" ? "win32" : "linux").command);', to: 'assert.match(command, /^pm --path /);', pattern: "^copied-command fixtures", test: "test/check-generator-drift.test.ts" },
    { name: "copied-command-uses-default-shell", path: "test/check-generator-drift.test.ts", from: 'return shell === "powershell"', to: 'return false', pattern: "^copied-command fixtures", test: "test/check-generator-drift.test.ts" },
    { name: "document-helper-as-receipt", path: "docs/usage.md", from: 'including entry-only reorders without that evidence, are `tracker_changed`.', to: 'The file receipt can report `reorder_only`.', pattern: "^stdout checks", test: "test/check-generator-drift.test.ts" },
    { name: "drop-release-decision-base", path: "package.json", from: '$(git rev-parse HEAD)', to: 'invalid-base', pattern: "^selected release attributes", test: "test/release-rendering-attribution.test.ts" },
    { name: "new-format-in-old-profiles", path: "src/generator.ts", from: 'contractFormatting: false', to: 'contractFormatting: true', all: true, pattern: "^published legacy contract", test: "test/check-generator-drift.test.ts" },
    { name: "assert-cli-committed-version", path: "src/cli.ts", from: 'matches rendering profile ${diagnosis.comparedVersion}', to: 'committed rendering ${diagnosis.comparedVersion}', pattern: "^published 2026", test: "test/check-generator-drift.test.ts" },
    { name: "assert-extension-committed-version", path: "src/extension.ts", from: 'matches rendering profile ${drift.comparedVersion}', to: 'committed rendering ${drift.comparedVersion}', pattern: "^retained pre-2026", test: "test/check-generator-drift.test.ts" },
    { name: "consumer-tracker-instructions", path: "docs/consumer-upgrades.md", from: "run this query from its root", to: "run this query from a consumer root", pattern: "^package catalog documentation", test: "test/check-generator-drift.test.ts" },
  ]) {
    mutationCase(mutation.name, mutation.pattern, 1, (check) => {
      const path = join(scratch, mutation.path), fixed = readFileSync(path, "utf8");
      assert.ok(fixed.includes(mutation.from), mutation.name);
      try {
        writeFileSync(path, mutation.all ? fixed.replaceAll(mutation.from, mutation.to) : fixed.replace(mutation.from, mutation.to));
        check();
      } finally { writeFileSync(path, fixed); }
    }, mutation.test);
  }
  mutationCase("remove-published-prepend-delivery", "^package published prepend cleanup", 1, (check) => {
    const id = "pmc-no-empty-unreleased-337";
    const release = String(catalog.find((item) => item.id === id)!.release);
    /** Keep publication metadata mutations in native append-only history. */
    function setRelease(value: string | undefined): void {
      const result = runProofPm(["--path", pmRoot, "update", id, ...(value ? ["--release", value] : ["--unset", "release"])], {
        cwd: scratch, encoding: "utf8", env: proofEnv,
      });
      assert.equal(result.status, 0, result.stdout + result.stderr);
    }
    try {
      setRelease(undefined);
      check();
    } finally { setRelease(release); }
  });
  mutationCase("revert-published-recovery-boundary", "^published recovery", 1, (check) => {
    const path = join(scratch, "scripts/attribute-rendering-release.ts"), fixed = readFileSync(path, "utf8");
    const seam = /    if \(!boundary[\s\S]*?\n    }\n/.exec(fixed)?.[0];
    assert.ok(seam, "Missing attribution boundary guard");
    try {
      writeFileSync(path, fixed.replace(seam, ""));
      check();
    } finally { writeFileSync(path, fixed); }
  }, "test/release-rendering-attribution.test.ts");
  for (const name of ["formatItem", "resolveEntryTitle", "groupByCategory", "groupByField", "collectBreakingItems"]) {
    mutationCase(`restore-current-contract-${name}`, "^published legacy contract", 1, (check) => {
      const start = fixedGenerator.indexOf(`function ${name}(`);
      assert.ok(start >= 0, name);
      const end = fixedGenerator.indexOf("\n}", start) + 2;
      const fixed = fixedGenerator.slice(start, end);
      const reverted = fixed.replace("RENDERING_PROFILES[renderingVersion].contractFormatting && ", "")
        .replace("RENDERING_PROFILES[renderingVersion].contractFormatting ? readContractChange(item) : undefined", "readContractChange(item)")
        .replace("(!RENDERING_PROFILES[renderingVersion].contractFormatting || !readContractChange(item))", "!readContractChange(item)");
      assert.notEqual(reverted, fixed, name);
      try {
        writeFileSync(generator, fixedGenerator.replace(fixed, reverted));
        check();
      } finally { writeFileSync(generator, fixedGenerator); }
    });
  }
  proof.run("restored-controls", () => {
    const restored = run(controlPattern);
    assert.equal(restored.status, 0, restored.stdout + restored.stderr);
    assert.match(restored.stdout, new RegExp(`# pass ${passCount}\\b`));
    console.log(JSON.stringify({ fixed_pass: passCount, restored_pass: passCount }));
  });
  assert.ok(proof.results.length, "No drift proof cases matched");
  proof.finish();
}

if (isMainInvocation(process.argv, import.meta.url)) {
  if (process.argv.includes("--baseline-only")) {
    // The full file already runs in CI. Exercise both real-tracker check
    // controls in each portable package without repeating unrelated fixtures.
    await proveGeneratorDrift(/^(fixed|restored)-controls$/, "^real non-git tracker:");
  } else {
    await proveGeneratorDrift();
  }
}
