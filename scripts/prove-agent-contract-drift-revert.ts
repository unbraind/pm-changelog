/** Prove the regression detects a behavioral revert in a disposable copy only. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fixedRunFailureSummary } from "./fixed-run-diagnostic.ts";
import { stageProofWorkspace, proofEnvironment, readProofSource, restoreProofSource } from "./proof-workspace.ts";

import { normalizeLineEndings } from "../src/line-endings.ts";
import { isMainInvocation } from "./main-invocation.ts";
import { proofFunctionText, replaceProofTarget, type ReadProofTarget } from "./proof-targets.ts";

/** Each revert is scoped to the named function, with edits applied in order. */
export const agentContractMutations = [
    { file: "agent-contract-drift.ts", name: "formatAgentContractDrift", rule: "producer bounds", match: "^producer closure:",
      edits: [
      { from: "    if (report.complete !== (array(report.omissions, MAX_OMISSIONS).length === 0)) throw new Error();", to: "    if (report.complete !== (array(report.omissions, MAX_ROWS).length === 0)) throw new Error();" },
      { from: "      if (!validRef(row.ref) || !releaseVersion(row.release)) throw new Error();\n      strings(row.items, MAX_ROWS, Number.MAX_SAFE_INTEGER); strings(row.evidence, MAX_AGGREGATE_EVIDENCE, 256);", to: "      if (!validRef(row.ref) || !releaseVersion(row.release)) throw new Error();\n      strings(row.items, MAX_ROWS, 1024); strings(row.evidence, MAX_ROWS, 256);" },
      { from: "      for (const ref of [row.before, row.after]) if (ref !== null && (definitions[Number(ref)] as AgentContractDefinition).id !== row.id) throw new Error();\n      strings(row.items, MAX_ROWS, Number.MAX_SAFE_INTEGER); strings(row.evidence, MAX_AGGREGATE_EVIDENCE, 256);", to: "      for (const ref of [row.before, row.after]) if (ref !== null && (definitions[Number(ref)] as AgentContractDefinition).id !== row.id) throw new Error();\n      strings(row.items, MAX_ROWS, 1024); strings(row.evidence, MAX_ROWS, 256);" },
      { from: "    for (const value of array(report.omissions, MAX_OMISSIONS)) {", to: "    for (const value of array(report.omissions, MAX_ROWS)) {" },
      { from: "      text(row.item, Number.MAX_SAFE_INTEGER);", to: "      text(row.item, 1024);" }
    ] },
    { file: "agent-contract-drift.ts", name: "buildAgentContractDrift", rule: "scope before validation", match: "^release scope:",
      edits: [{ from: '    if (isContractReleaseAfter(release.heading, range.to)) continue;\n', to: "" }, { from: '        if (!version)', to: '        if (version && isContractReleaseAfter(release.heading, range.to)) continue;\n        if (!version)' }] },
    { file: "agent-contract-drift.ts", name: "buildAgentContractDrift", rule: "orphan provenance", match: "^producer closure: orphan",
      edits: [{ from: 'for (const source of entry.sources) omissions.push({ ...source, reason: "orphan_removal" });', to: 'omissions.push({ ...entry.sources[0], item: [...entry.items].sort()[0], reason: "orphan_removal" });' }] },
    { file: "agent-contract-drift.ts", name: "buildAgentContractDrift", rule: "baseline replay validates every removal", match: "^baseline replay:",
      edits: [{ from: '      apply(id, entry);', to: '      if (entry.declaration.removed) active.delete(id); else active.set(id, entry);' }] },
    { file: "agent-contract-drift.ts", name: "buildAgentContractDrift", rule: "interval replay validates every removal", match: "^baseline replay:",
      edits: [{ from: '      if (!apply(id, entry)) continue;', to: '      if (entry.declaration.removed && !previous) continue;\n      apply(id, entry);' }] },
    { file: "audience-contracts.ts", name: "buildAudienceContracts", rule: "bounded facet selection", match: "^release scope:",
      edits: [{ from: '    if (options.untilVersion !== undefined && isContractReleaseAfter(release.heading, options.untilVersion)) continue;\n', to: "" }] },
    { file: "consumer-upgrades.ts", name: "buildConsumerUpgrades", rule: "bounded upgrade selection", match: "^release scope:",
      edits: [{ from: ', untilVersion: to', to: '' }] },
    { file: "contract-versions.ts", name: "isContractReleaseAfter", rule: "heading scope uses generator identity", match: "^release headings:",
      edits: [{ from: 'parseContractReleaseHeading(value)', to: 'parseContractRelease(value)' }] },
    { file: "generator.ts", name: "sectionVersionKey", rule: "lower bounds use heading identity", match: "^release headings:",
      edits: [{ from: 'const version = normalizeReleaseHeadingKey(heading);', to: 'const separatorStart = findReleaseSeparatorStart(heading);\n  const version = heading.slice(0, separatorStart ?? heading.length).trim();' }] },
    { file: "contract-versions.ts", name: "parseContractReleaseHeading", rule: "heading interpretation uses generator identity", match: "^release headings:",
      edits: [{ from: 'parseContractRelease(normalizeReleaseHeadingKey(value))', to: 'parseContractRelease(value)' }] },
    { file: "agent-contract-drift.ts", name: "buildAgentContractDrift", rule: "drift observation uses heading identity", match: "^release headings:",
      edits: [{ from: 'parseContractReleaseHeading(release.heading)', to: 'releaseVersion(release.heading)' }] },
    { file: "consumer-upgrades.ts", name: "buildConsumerUpgrades", rule: "upgrade attribution uses heading identity", match: "^release headings:",
      edits: [{ from: 'version(parseContractReleaseHeading(row.release))', to: 'version(row.release)' }] },
    { file: "generator.ts", name: "normalizeReleaseHeadingKey", rule: "stored releases share generator zero-padding identity", match: "^release padding:",
      edits: [{ from: 'return normalizeReleaseKey(fallback);', to: 'return fallback.trim().replace(/^v/i, "").toLowerCase();' }] },
    { file: "output-unicode.ts", name: "normalizeUnicodeText", rule: "well-formed Unicode at every text boundary", match: "^Unicode boundary:", testFile: "unicode-contract-output.test.ts",
      edits: [{ from: 'return toUSVString(value);', to: 'return value;' }] },
    { file: "output-unicode.ts", name: "normalizeUnicodeOutput", rule: "wire Unicode normalization", match: "^Unicode boundary:", testFile: "unicode-contract-output.test.ts",
      replacement: 'export function normalizeUnicodeOutput<T>(value: T): T {\n  return value;\n}\n' },
    { file: "agent-contract-drift.ts", name: "text", rule: "declaration Unicode producer agreement", match: "^Unicode boundary:", testFile: "unicode-contract-output.test.ts",
      edits: [{ from: 'return normalizeUnicodeText(value);', to: 'return value;' }] },
    { file: "audience-contracts.ts", name: "readFacets", rule: "audience Unicode producer agreement", match: "^Unicode boundary:", testFile: "unicode-contract-output.test.ts",
      edits: [{ from: 'text: normalizeUnicodeText(row.text)', to: 'text: row.text' }] },
    { file: "upgrade-actions.ts", name: "parseUpgradeActions", rule: "upgrade Unicode producer agreement", match: "^Unicode boundary:", testFile: "unicode-contract-output.test.ts",
      edits: [{ from: 'normalizeUnicodeText(row.title)', to: 'row.title' }, { from: 'normalizeUnicodeText(row.body as string)', to: 'row.body as string' }] },
    { file: "claim-audit.ts", name: "formatClaimAudit", rule: "audit TOON escaping", match: "^Unicode boundary:", testFile: "unicode-contract-output.test.ts",
      edits: [{ from: 'encodeUnicodeOutput({ markdown_sha256: report.markdown_sha256 })', to: '`markdown_sha256: ${report.markdown_sha256}`' }, { from: 'typeof value === "string" ? `"${escapeString(value)}"` : JSON.stringify(value)', to: 'JSON.stringify(value)' }] },
    { file: "extension.ts", name: "renderedCommandResult", rule: "host Unicode wire boundary", match: "^Unicode boundary:", testFile: "unicode-contract-output.test.ts",
      edits: [{ from: 'stringifyUnicodeOutput(value, 2)', to: 'JSON.stringify(value, null, 2)' }] },
    { file: "generator.ts", name: "formatBodyPreview", rule: "Unicode-safe preview truncation", match: "^Unicode boundary:", testFile: "unicode-contract-output.test.ts",
      edits: [{ from: 'const characters = Array.from(body);\n  const truncated = characters.length > limit ? `${characters.slice(0, limit).join("")}…` : body;', to: 'const truncated = body.length > limit ? `${body.slice(0, limit)}…` : body;' }] },
    { file: "release-context.ts", name: "formatDate", rule: "Unicode-safe fallback date truncation", match: "^Unicode boundary:", testFile: "unicode-contract-output.test.ts",
      edits: [{ from: 'Array.from(normalizeUnicodeText(timestamp)).slice(0, 10).join("")', to: 'timestamp.slice(0, 10)' }] },
    { file: "generator.ts", name: "encodeItemPathSegment", rule: "Unicode-safe link encoding", match: "^Unicode boundary:", testFile: "unicode-contract-output.test.ts",
      edits: [{ from: 'encodeURIComponent(normalizeUnicodeText(segment))', to: 'encodeURIComponent(segment)' }] },
    { file: "agent-contract-drift.ts", name: "buildAgentContractDrift", rule: "Unicode captured drift status identity", match: "^Unicode boundary:", testFile: "unicode-contract-output.test.ts",
      edits: [{ from: 'normalizeUnicodeOutput(new Map(options.statusSelection))', to: 'new Map(options.statusSelection)' }] },
    { file: "audience-contracts.ts", name: "buildAudienceContracts", rule: "Unicode captured audience status identity", match: "^Unicode boundary:", testFile: "unicode-contract-output.test.ts",
      edits: [{ from: 'normalizeUnicodeOutput(new Map(options.statusSelection))', to: 'new Map(options.statusSelection)' }] },
    { file: "cli.ts", name: "printHelp", rule: "parser help agreement", match: "root .* synopsis", testFile: "help-parser-contract.test.ts",
      edits: [{ from: '  drift --from version --to version [--format toon|json]\n        [--pm-root path] [--json] [-h|--help]\n', to: '  drift --from version --to version [--format toon|json]\n'  }, { from: 'corrections view --release name --item id [--pm-root path] [--format toon|json] [--json] [-h|--help]', to: 'corrections view --release name --item id [--pm-root path] [--format toon|json] [--json]' }] },
];

/** Share the full replay assertion and replacement between the guard and proof. */
const replayPattern = /export function buildAgentContractDrift\(options: AgentContractDriftOptions\): AgentContractDriftReport \{[\s\S]*?\n\}\n\n\/\*\* Certified/g;

/** Assert the regular-expression replay seam is unique. */
function assertReplayTarget(source: string): void {
  assert.equal([...source.matchAll(replayPattern)].length, 1, "complete release replay in src/agent-contract-drift.ts");
}

/** Derive the edited function and check that its containing file has only one copy. */
function applyAgentContractMutation(source: string, mutant: typeof agentContractMutations[number]): string {
  const fixed = proofFunctionText(source, mutant.name);
  let replacement = mutant.replacement ?? fixed;
  for (const [index, edit] of (mutant.edits ?? []).entries()) {
    replacement = replaceProofTarget(replacement, edit, `${mutant.rule} edit ${index + 1} in src/${mutant.file} (${mutant.name})`);
  }
  assert.notEqual(replacement, fixed, `${mutant.rule} must actually restore the old behavior`);
  return replaceProofTarget(source, { from: fixed, to: replacement }, `${mutant.rule} in src/${mutant.file}`);
}

/** Validate every replay and function-scoped target without running the proof. */
export function assertAgentContractMutationTargets(readSource: ReadProofTarget): void {
  assertReplayTarget(normalizeLineEndings(readSource("src/agent-contract-drift.ts")));
  for (const mutant of agentContractMutations) {
    applyAgentContractMutation(normalizeLineEndings(readSource(`src/${mutant.file}`)), mutant);
  }
}

/** Run fixed, mutated, and restored controls in a disposable workspace. */
function main(): void {
  // CI passes no arguments and proves every case. Exact local rule filters save CPU; unknown rules refuse.
  const selectedRules = process.argv.slice(2);
  const testedRules = new Set<string>();
  const scratch = mkdtempSync(join(tmpdir(), "pm-drift-revert-"));
  try {
    stageProofWorkspace(scratch, ["src", "dist", "package.json"], ["agent-contract-drift.test.ts", "contract-report-closure.test.ts", "help-parser-contract.test.ts", "unicode-contract-output.test.ts"]);
    const childEnv = proofEnvironment(scratch);
    const replayRule = "complete release replay";
    if (!selectedRules.length || selectedRules.includes(replayRule)) {
      testedRules.add(replayRule);
      const path = join(scratch, "src/agent-contract-drift.ts");
      const { original, source } = readProofSource(path);
      assertReplayTarget(source);
      /** Capture child output for the redacted failure summary. */
      const run = () => spawnSync(process.execPath, ["--test", "--test-reporter=tap", "--test-concurrency=2", "--test-name-pattern=ten releases", "test/agent-contract-drift.test.ts"], {
        cwd: scratch, encoding: "utf8", env: childEnv, timeout: 120000,
      });
      const fixedRun = run();
      assert.equal(fixedRun.status, 0, fixedRunFailureSummary(fixedRun.stdout + fixedRun.stderr));
      assert.match(fixedRun.stdout, /# pass 1\b/);
      let restored_sha256: string;
      try {
        writeFileSync(path, source.replace(replayPattern, 'export function buildAgentContractDrift(options: AgentContractDriftOptions): AgentContractDriftReport {\n  return { schema_version: 1, from: options.from, to: options.to, complete: true, definitions: [], baseline: [], changes: [], unchanged: [], omissions: [] };\n}\n\n/** Certified'));
        const reverted = run(); assert.notEqual(reverted.status, 0); assert.match(reverted.stdout + reverted.stderr, /AssertionError|ERR_ASSERTION/);
      } finally { restored_sha256 = restoreProofSource(path, original); }
      const restoredRun = run();
      assert.equal(restoredRun.status, 0, fixedRunFailureSummary(restoredRun.stdout + restoredRun.stderr));
      assert.match(restoredRun.stdout, /# pass 1\b/);
      console.log(JSON.stringify({ rule: replayRule, fixed_pass: 1, behavioral_revert_fail: 1, restored_pass: 1, restored_sha256, disposable_copy: true }));
    }
    for (const mutant of agentContractMutations) {
      if (selectedRules.length && !selectedRules.includes(mutant.rule)) continue;
      testedRules.add(mutant.rule);
      const path = join(scratch, "src", mutant.file);
      const { original, source: fixed } = readProofSource(path);
      const revertedSource = applyAgentContractMutation(fixed, mutant);
      const args = ["--test", "--test-concurrency=2", `--test-name-pattern=${mutant.match}`, `test/${mutant.testFile ?? "contract-report-closure.test.ts"}`];
      const options = { cwd: scratch, encoding: "utf8" as const, env: childEnv, timeout: 180000 };
      const fixedResult = spawnSync(process.execPath, args, options);
      assert.equal(fixedResult.status, 0, fixedRunFailureSummary(fixedResult.stdout + fixedResult.stderr));
      assert.match(fixedResult.stdout, /tests [1-9]/);
      let restored_sha256: string;
      try {
        writeFileSync(path, revertedSource);
        const reverted = spawnSync(process.execPath, args, options);
        assert.notEqual(reverted.status, 0, `${mutant.name} must fail on behavioral revert`);
        assert.match(reverted.stdout + reverted.stderr, /AssertionError|ERR_ASSERTION/);
      } finally { restored_sha256 = restoreProofSource(path, original); }
      const restoredResult = spawnSync(process.execPath, args, options);
      assert.equal(restoredResult.status, 0, fixedRunFailureSummary(restoredResult.stdout + restoredResult.stderr));
      assert.match(restoredResult.stdout, /tests [1-9]/);
      console.log(JSON.stringify({ function: mutant.name, rule: mutant.rule, fixed_pass: true, behavioral_revert_fail: true, restored_pass: true, restored_sha256, pure_source_tests: true }));
    }
    assert.ok(selectedRules.every((rule) => testedRules.has(rule)), "Every explicitly selected revert rule must exist and execute");
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}

if (isMainInvocation(process.argv, import.meta.url)) main();
