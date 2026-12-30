import { withTeardown, withTeardownSync } from "../src/teardown.ts";
import { stageDriftProofTracker } from "./proof-workspace.ts";
import { installBuiltExtension } from "../test/support/installed-extension.ts";
/** Prove issue 339 regressions reject behavioral reverts in an owned disposable package. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { normalizeDriftProofInputs, proveDriftMutation } from "./drift-proof.ts";
import { isMainInvocation } from "./main-invocation.ts";
import { committedHeadingLookup } from "./prove-itemless-pending-revert.ts";
import { ProofRun } from "./proof-run.ts";
import { runProofPm } from "./proof-pm-command.ts";
import { readProofBaseline } from "./proof-baseline.ts";
import { normalizeLineEndings } from "../src/line-endings.ts";
import { applyProofTarget, assertProofTargets, proofFunctionText, replaceProofTarget, type ReadProofTarget } from "./proof-targets.ts";
import { listAllComplete } from "@unbrained/pm-cli/sdk";

const call = "omitEmptyUnreleasedSections(existing, renderingVersion, configuredTitleEnd(existing, options.title, renderingVersion), knownKeys);";
const previousProfileFrom = `const initial = !RENDERING_PROFILES[renderingVersion].modernMarkdown ? { markdown: existing, blocks: undefined }
    : ${call}`;

/** Both historical profiles must be reverted, each with its own exact target. */
const olderProfile = "\"2026.11.7\": { metadataFirst: false, linkedDeliveries: false, dependencySubject: LEGACY_DEPENDABOT_SUBJECT, dependencyDedupe: false, contractFormatting: false, modernMarkdown: false, completionOrder: true, emptyUnreleased: true, releasedSections: \"inherited\", inheritedReferences: false, closingPullRequestOnce: false, changedIn: \"2026.11.10\" },";
const oldestProfile = "\"2026.11.6\": { metadataFirst: false, linkedDeliveries: false, dependencySubject: LEGACY_DEPENDABOT_SUBJECT, dependencyDedupe: false, contractFormatting: false, modernMarkdown: false, completionOrder: false, emptyUnreleased: true, releasedSections: \"inherited\", inheritedReferences: false, closingPullRequestOnce: false, changedIn: \"2026.11.7\" },";

/** Prepare two explicit edits instead of replacing every instance of a flag. */
function legacyProfileEdits(from: string, to: string) {
  return {
    from: olderProfile,
    to: replaceProofTarget(olderProfile, { from, to }, "older rendering profile"),
    extraFrom: oldestProfile,
    extraTo: replaceProofTarget(oldestProfile, { from, to }, "oldest rendering profile"),
  };
}

/** The standalone proof and PR CI share the same literal edits. */
export const generatorDriftMutations = [
  { name: "ignore-published-entry-prefixes", path: "src/generator.ts", from: 'entry.text.startsWith(start) && referencedBehindTitle(entry.text.slice(start.length), references, options)', to: 'false',
    pattern: "^repeated IDs in Security", test: "test/release-categories.test.ts" },
  { name: "always-classify-mirror-with-current-rules", path: "src/generator.ts", from: 'classify(mirror, false) : undefined', to: 'classifyItem(mirror, options) : undefined',
    pattern: "^semver uses the historical classifier", test: "test/release-categories.test.ts" },
  { name: "remove-failure-exit", path: "src/cli.ts", from: "process.exitCode = 1;\n      return;", to: "process.exitCode = 0;\n      return;", pattern: "^real non-git tracker:", failures: 2 },
  { name: "remove-previous-rendering-profile", path: "src/generator.ts", from: previousProfileFrom, to: `const initial = ${call}`, pattern: "^same real tracker:", failures: 1 },
  { name: "remove-previous-dependency-selection", path: "src/generator.ts", from: committedHeadingLookup, to: committedHeadingLookup.replace("renderingVersion", "RENDERING_VERSION"), pattern: "^previous dependency selection", failures: 1 },
  { name: "remove-retained-ordering-comparator", path: "src/generator.ts", from: "if (!RENDERING_PROFILES[renderingVersion].completionOrder) {", to: "if (false) {", pattern: "^retained pre-2026", failures: 1 },
  { name: "remove-historical-rendering-match", path: "src/check-drift.ts", from: "sameChangelogText(before, trimEnd(profile.render()))", to: "false", pattern: "^retained pre-2026", failures: 1 },
  { name: "reject-unpublished-upgrade-declarations", path: "src/consumer-upgrades.ts", from: '    if (getStringField(item, "release") === undefined && row.release === "Unreleased") continue;', to: "", pattern: "^blank legacy releases", failures: 1, test: "test/release-rendering-attribution.test.ts" },
  { name: "unqualified-exit-code-documentation", path: "docs/usage.md", from: "File-output checks (`--check` with `--output`, including its default", to: "Every difference exits 1; (including its default", pattern: "^stdout checks", failures: 1 },
  { name: "unconditional-git-baseline", path: "scripts/proof-baseline.ts", from: 'return { source: readFileSync(join(cwd, "src/cli.ts"), "utf8"), kind: "working-tree" };', to: 'throw new Error("A Git base is required");', pattern: "^proof baseline falls back", failures: 1, test: "test/proof-baseline.test.ts" },
    { name: "host-argv-replay", path: "src/check-drift.ts", from: "const argv = [...invocation, ...args];", to: "const argv = [...process.argv.slice(0, 2), ...args];", pattern: "^regeneration model" },
    { name: "stdin-input-loss", path: "src/check-drift.ts", from: "if (options.stdin === true)", to: "if (false)", pattern: "^stdin regeneration" },
    { name: "posix-only-windows-command", path: "src/check-drift.ts", from: 'const shell = platform === "win32" ? "powershell" : "posix";', to: 'const shell = "posix";', pattern: "^win32 regeneration" },
    { name: "unnormalized-host-options", path: "src/check-drift.ts", from: 'const normalized = key.replace(/^--/, "").replace(/[-_]/g, "").toLowerCase();', to: "const normalized = key;", pattern: "^canonical host option registry" },
    { name: "same-version-upgrade-attribution", path: "src/check-drift.ts", from: "revisions.previous !== revisions.current && sameChangelogText(committed, previous())", to: "sameChangelogText(committed, previous())", pattern: "^same-version reorder" },
    { name: "unproved-upgrade-attribution", path: "src/check-drift.ts", from: "revisions.previous !== revisions.current && sameChangelogText(committed, previous())", to: "revisions.previous !== revisions.current", pattern: "^same-version reorder" },
    { name: "detached-lazy-continuations", path: "src/check-drift.ts", from: 'const lazy = next === index + 1 &&', to: 'const lazy = false &&', pattern: "^lazy paragraph continuations" },
    { name: "live-registry-reinterprets-frozen-done", path: "scripts/attribute-rendering-release.ts", from: 'isDoneStatus(frozen, boundary.context)', to: 'isDoneStatus(frozen, context)', pattern: "^frozen registry refuses demote", test: "test/rendering-release-registry.test.ts" },
    { name: "live-registry-reinterprets-frozen-nonchange", path: "scripts/attribute-rendering-release.ts", from: 'isNonChangeClosure(frozen, boundary.context)', to: 'isNonChangeClosure(frozen, context)', pattern: "^frozen registry allows a completed status renamed", test: "test/rendering-release-registry.test.ts" },
    { name: "live-registry-reinterprets-frozen-neutral", path: "scripts/attribute-rendering-release.ts", from: 'needsNeutralClosure(frozen, boundary.context)', to: 'needsNeutralClosure(frozen, context)', pattern: "^frozen registry allows a completed status renamed", test: "test/rendering-release-registry.test.ts" },
    { name: "status-spelling-rejects-captured-delivery", path: "scripts/attribute-rendering-release.ts", from: '|| !frozen.tags?.includes("rendering-change")', to: '|| item.status !== frozen.status || !frozen.tags?.includes("rendering-change")', pattern: "^frozen registry allows a completed status renamed", test: "test/rendering-release-registry.test.ts" },
    { name: "unreadable-snapshot-falls-back-to-live-schema", path: "scripts/rendering-release-boundary.ts", from: 'const snapshot = await readSnapshotContext(cwd, commit, path, scratch);', to: 'const sdk = await import("@unbrained/pm-cli/sdk"); const liveSchema = (await sdk.readSettings(pmRoot)).schema; const snapshot = await readSnapshotContext(cwd, commit, path, scratch) ?? { schema: liveSchema, context: { statusRegistry: sdk.resolveRuntimeStatusRegistry(liveSchema) } };', pattern: "^unreadable frozen settings or schema", test: "test/rendering-release-registry.test.ts" },
    { name: "snapshot-registry-loads-live-schema", path: "scripts/rendering-release-boundary.ts", from: 'const loaded = await readSettingsWithMetadata(root);', to: 'const loaded = await readSettingsWithMetadata(resolve(cwd, trackerPath));', pattern: "^frozen registry refuses demote", test: "test/rendering-release-registry.test.ts" },
    { name: "drop-historical-empty-sections", path: "src/generator.ts", ...legacyProfileEdits("emptyUnreleased: true", "emptyUnreleased: false"), pattern: "^published 2026", test: "test/check-generator-drift.test.ts" },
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
    { name: "skip-missing-release-boundary", path: "scripts/attribute-rendering-release.ts", from: 'throw new Error(`Rendering release attribution refused: ${boundaryReason}`);', to: 'return changed;', pattern: "^unproved release boundary refuses", test: "test/release-rendering-attribution.test.ts" },
    { name: "refuse-without-release-candidates", path: "scripts/attribute-rendering-release.ts", from: 'if (eligible.length === 0) return changed;', to: '', pattern: "^unproved release boundary succeeds", test: "test/release-rendering-attribution.test.ts" },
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
    { name: "edited-source-backed-reason", path: "scripts/attribute-rendering-release.ts", from: 'return !sourceBacked || item.close_reason === frozen.close_reason;', to: 'return true;', pattern: "^a source-backed close reason", test: "test/release-boundary-round9.test.ts" },
    { name: "published-boundary-ignores-main", path: "scripts/rendering-release-boundary.ts", from: 'if (!main || git(cwd, ["merge-base", "--is-ancestor", commit, main]) === undefined)', to: 'if (false)', pattern: "^published objects must match", test: "test/rendering-release-boundary.test.ts" },
    { name: "ignore-frozen-non-change", path: "scripts/attribute-rendering-release.ts", from: ' || isNonChangeClosure(frozen, boundary.context)', to: '', pattern: "^frozen delivery facts", test: "test/release-rendering-attribution.test.ts" },
    { name: "ignore-frozen-completion", path: "scripts/attribute-rendering-release.ts", from: ' || time !== Date.parse(original.timestamp)', to: '', pattern: "^frozen delivery facts", test: "test/release-rendering-attribution.test.ts" },
    { name: "ignore-frozen-facets", path: "scripts/attribute-rendering-release.ts", from: '[item.change_facets, item.contract_change,', to: '[frozen.change_facets, item.contract_change,', pattern: "^frozen delivery facts", test: "test/release-rendering-attribution.test.ts" },
    { name: "revert-published-recovery-boundary", path: "scripts/attribute-rendering-release.ts", from: 'const frozen = boundary.items.get(item.id);', to: 'const frozen = item;', pattern: "^published recovery", test: "test/release-rendering-attribution.test.ts" },
    { name: "posix-only-copied-command-assertion", path: "test/check-generator-drift.test.ts", from: 'assert.equal(command, regenerationCommand({}, argv, shell === "powershell" ? "win32" : "linux").command);', to: 'assert.match(command, /^pm --path /);', pattern: "^copied-command fixtures", test: "test/check-generator-drift.test.ts" },
    { name: "copied-command-uses-default-shell", path: "test/check-generator-drift.test.ts", from: 'return shell === "powershell"', to: 'return false', pattern: "^copied-command fixtures", test: "test/check-generator-drift.test.ts" },
    { name: "document-helper-as-receipt", path: "docs/usage.md", from: 'reports `rendering_changed`.', to: 'reports `reorder_only`.', pattern: "^stdout checks", test: "test/check-generator-drift.test.ts" },
    { name: "drop-release-decision-base", path: "scripts/release-prepare.ts", from: 'version, head.stdout.trim()', to: 'version, "invalid-base"', pattern: "^npm release:prepare passes", test: "test/release-prepare.test.ts" },
    { name: "new-format-in-old-profiles", path: "src/generator.ts", ...legacyProfileEdits("contractFormatting: false", "contractFormatting: true"), pattern: "^published legacy contract", test: "test/check-generator-drift.test.ts" },
    { name: "assert-cli-committed-version", path: "src/check-diagnostics.ts", from: 'matches rendering profile ${comparedVersion}', to: 'committed rendering ${comparedVersion}', pattern: "^published 2026", test: "test/check-generator-drift.test.ts" },
    { name: "assert-extension-committed-version", path: "src/check-diagnostics.ts", from: 'matches rendering profile ${comparedVersion}', to: 'committed rendering ${comparedVersion}', pattern: "^retained pre-2026", test: "test/check-generator-drift.test.ts" },
    { name: "consumer-tracker-instructions", path: "docs/consumer-upgrades.md", from: "run this query from its root", to: "run this query from a consumer root", pattern: "^package catalog documentation", test: "test/check-generator-drift.test.ts" },
];

/** Source-derived seams keep their original, bounded patterns. */
const generatorDriftDerivedMutations = [
  { name: "detached-multiline-details", path: "src/check-drift.ts", pattern: "^blank-separated multiline", test: undefined,
    seam: /    while \(index \+ 1 < lines.length\) \{[\s\S]*?\n    }/g,
    to: '    while (index + 1 < lines.length && /^(?: {2,}|\\t)\\S/.test(lines[index + 1]!)) block.push(lines[++index]!);' },
];

/** Select and apply one unambiguous source-derived seam. */
function applyDriftSeam(source: string, mutation: typeof generatorDriftDerivedMutations[number]): string {
  const matches = [...source.matchAll(mutation.seam)];
  assert.equal(matches.length, 1, `${mutation.name} in ${mutation.path}: expected exactly one matching source seam`);
  return replaceProofTarget(source, { from: matches[0]![0], to: mutation.to }, mutation.name);
}

/** Every legacy formatting mutant removes only the profile condition used in its function. */
const legacyContractMutations = [
  { name: "formatItemTitle", from: "RENDERING_PROFILES[renderingVersion].contractFormatting ? readContractChange(item) : undefined", to: "readContractChange(item)" },
  { name: "resolveEntryTitle", from: "RENDERING_PROFILES[renderingVersion].contractFormatting && ", to: "" },
  { name: "groupByCategory", from: "RENDERING_PROFILES[renderingVersion].contractFormatting && ", to: "" },
  { name: "groupByField", from: "RENDERING_PROFILES[renderingVersion].contractFormatting && ", to: "" },
  { name: "collectBreakingItems", from: "(!RENDERING_PROFILES[renderingVersion].contractFormatting || !readContractChange(item))", to: "!readContractChange(item)" },
];

/** Edit and replace a single named function in the generator. */
function restoreCurrentContract(source: string, mutation: typeof legacyContractMutations[number]): string {
  const from = proofFunctionText(source, mutation.name);
  const to = replaceProofTarget(from, mutation, mutation.name);
  return replaceProofTarget(source, { from, to }, mutation.name);
}

/** Check literal, named-function and source-derived targets without starting proof runs. */
export function assertGeneratorDriftMutationTargets(readSource: ReadProofTarget): void {
  assertProofTargets(readSource, generatorDriftMutations);
  for (const mutation of generatorDriftDerivedMutations) applyDriftSeam(normalizeLineEndings(readSource(mutation.path)), mutation);
  for (const mutation of legacyContractMutations) restoreCurrentContract(normalizeLineEndings(readSource("src/generator.ts")), mutation);
  proofFunctionText(normalizeLineEndings(readSource("src/cli.ts")), "main");
}

/** Run selected cases in an owned package and remove it even when a control fails. */
export async function proveGeneratorDrift(only?: RegExp, controlPattern?: string): Promise<void> {
  const scratch = mkdtempSync(join(tmpdir(), "pm-check-drift-revert-"));
  await withTeardown(() => runCases(scratch, only, controlPattern), () => rmSync(scratch, { recursive: true, force: true }));
}

/** Stage the checked-out sources and run each requested behavioral mutation. */
async function runCases(scratch: string, only?: RegExp, controlPattern?: string): Promise<void> {
  for (const directory of ["src", "dist", "test", "docs", "scripts", ".github"]) cpSync(resolve(directory), join(scratch, directory), { recursive: true });
  for (const file of ["package.json", "manifest.json"]) cpSync(resolve(file), join(scratch, file));
  normalizeDriftProofInputs(scratch);
  symlinkSync(resolve("node_modules"), join(scratch, "node_modules"), "junction");
  const pmRoot = stageDriftProofTracker(scratch);
  installBuiltExtension(pmRoot);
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
  mutationCase("revert-main-diagnostics", "^real non-git tracker:", 2, (check) => {
    withTeardownSync(() => {
      let previousMain = proofFunctionText(original.source, "main");
      const start = previousMain.indexOf("    let driftMessage:");
      if (start !== -1) {
        const end = previousMain.indexOf("    if (options.githubOutput)", start);
        assert.ok(end > start);
        previousMain = previousMain.slice(0, start) + "    let driftMessage: string | undefined;\n\n" + previousMain.slice(end);
      }
      writeFileSync(cli, replaceProofTarget(fixedCli, { from: proofFunctionText(fixedCli, "main"), to: previousMain }, "revert-main-diagnostics"));
      check();
    }, () => writeFileSync(cli, fixedCli));
  });
  const generator = join(scratch, "src/generator.ts"), fixedGenerator = readFileSync(generator, "utf8");
  const facets = (await listAllComplete({}, { pmRoot })).items.find((item) => item.id === "pmc-total-item-order")!.change_facets;
  /** Write catalog mutations with the pinned CLI, retaining append-only history. */
  const setFacets = (value: unknown, id = "pmc-total-item-order"): void => {
    const result = runProofPm(["--path", pmRoot, "update", id, "--field", `change_facets=${JSON.stringify(value)}`], {
      cwd: scratch, encoding: "utf8", env: proofEnv,
    });
    assert.equal(result.status, 0, result.stdout + result.stderr);
  };
  mutationCase("remove-2026-11-7-upgrade-action", "^package tracker catalog", 1, (check) => {
    withTeardownSync(() => {
      setFacets([]);
      check();
    }, () => setFacets(facets));
  });
  const catalog = (await listAllComplete({}, { pmRoot })).items;
  for (const id of ["pmc-contract-changes", "pmc-stable-itemless-check", "pmc-no-empty-unreleased-337"]) {
    const originalFacets = catalog.find((item) => item.id === id)!.change_facets;
    mutationCase(`remove-catalog-action-${id}`, "^every rendering-change item", 1, (check) => {
      withTeardownSync(() => {
        setFacets([], id);
        check();
      }, () => setFacets(originalFacets, id));
    });
  }
  for (const mutation of generatorDriftMutations) {
    mutationCase(mutation.name, mutation.pattern, mutation.failures ?? 1, (check) => {
      const path = join(scratch, mutation.path), fixed = readFileSync(path, "utf8");
      withTeardownSync(() => {
        writeFileSync(path, applyProofTarget(fixed, mutation, mutation.name));
        check();
      }, () => writeFileSync(path, fixed));
    }, mutation.test);
  }
  for (const mutation of generatorDriftDerivedMutations) {
    mutationCase(mutation.name, mutation.pattern, 1, (check) => {
      const path = join(scratch, mutation.path), fixed = readFileSync(path, "utf8");
      withTeardownSync(() => {
        writeFileSync(path, applyDriftSeam(fixed, mutation));
        check();
      }, () => writeFileSync(path, fixed));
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
    withTeardownSync(() => {
      setRelease(undefined);
      check();
    }, () => setRelease(release));
  });
  for (const mutation of legacyContractMutations) {
    mutationCase(`restore-current-contract-${mutation.name}`, "^published legacy contract", 1, (check) => {
      withTeardownSync(() => {
        writeFileSync(generator, restoreCurrentContract(fixedGenerator, mutation));
        check();
      }, () => writeFileSync(generator, fixedGenerator));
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
