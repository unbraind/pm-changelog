/** Prove contract review regressions fail under isolated behavioral reverts. */
import assert from "node:assert/strict";
import { withTeardownSync } from "../src/teardown.ts";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { proofEnvironment, readProofSource, restoreProofSource, withProofDirectory } from "./proof-workspace.ts";

import { isMainInvocation } from "./main-invocation.ts";
import { applyProofTarget } from "./proof-targets.ts";

/** Literal targets shared by the standalone proof and PR CI. */
export const contractChangeMutations = [
    { rule: "active-extension update registration", path: "src/extension.ts", pattern: "^active extension runUpdate", rebuild: true,
      from: ', { name: "contract_change", type: "object", optional: true }', to: "" },
    { rule: "category grouping publish policy", path: "src/generator.ts", pattern: "^declared issues without repair", rebuild: false,
      from: 'const category = RENDERING_PROFILES[renderingVersion].contractFormatting && readContractChange(item) ? "Changed (SDK contract)" : classifyItem(item, context, renderingVersion);', to: 'const category = needsNeutralClosure(item, context) ? "Closed" : (readContractChange(item) ? "Changed (SDK contract)" : classifyItem(item, context, renderingVersion));' },
    { rule: "field grouping publish policy", path: "src/generator.ts", pattern: "^declared issues without repair", rebuild: false,
      from: "if (RENDERING_PROFILES[renderingVersion].contractFormatting && readContractChange(item)) {", to: "if (!needsNeutralClosure(item, context) && RENDERING_PROFILES[renderingVersion].contractFormatting && readContractChange(item)) {" },
    { rule: "markdown bullet publish policy", path: "src/generator.ts", pattern: "^declared issues without repair", rebuild: false,
      from: "function formatItem(item: PmItem & ChangelogEntryReferences, options: GenerateChangelogOptions, renderingVersion: RenderingVersion = RENDERING_VERSION): string {\n  const contract = RENDERING_PROFILES[renderingVersion].contractFormatting ? readContractChange(item) : undefined;", to: "function formatItem(item: PmItem & ChangelogEntryReferences, options: GenerateChangelogOptions, renderingVersion: RenderingVersion = RENDERING_VERSION): string {\n  const contract = needsNeutralClosure(item, options) || !RENDERING_PROFILES[renderingVersion].contractFormatting ? undefined : readContractChange(item);" },
    { rule: "JSON projection publish policy", path: "src/generator.ts", pattern: "^declared issues without repair", rebuild: false,
      from: "function toDocumentItem(item: PmItem & ChangelogEntryReferences, options: GenerateChangelogOptions): ChangelogDocumentItem {\n  const contract = readContractChange(item);", to: "function toDocumentItem(item: PmItem & ChangelogEntryReferences, options: GenerateChangelogOptions): ChangelogDocumentItem {\n  const contract = needsNeutralClosure(item, options) ? undefined : readContractChange(item);" },
    { rule: "entry-title publish precedence", path: "src/generator.ts", pattern: "^declared issues without repair", rebuild: false,
      from: "  if (RENDERING_PROFILES[renderingVersion].contractFormatting && readContractChange(item)) return toSingleLine(item.title);\n  if (needsNeutralClosure(item, options)) return `Closed: ${toSingleLine(item.title)}`;", to: "  if (needsNeutralClosure(item, options)) return `Closed: ${toSingleLine(item.title)}`;\n  if (RENDERING_PROFILES[renderingVersion].contractFormatting && readContractChange(item)) return toSingleLine(item.title);" },
    { rule: "audit publish policy", path: "src/claim-audit.ts", pattern: "^declared issues without repair", rebuild: false,
      from: "const contract = readContractChange(item);", to: "const contract = needsNeutralClosure(item, options) ? undefined : readContractChange(item);" },
    { rule: "contract field isolation", path: "src/generator.ts", pattern: "^contract Markdown isolates", rebuild: false,
      from: "    : escapeItemTitleMarkdown(resolveEntryTitle(item, options, renderingVersion));", to: '    : escapeItemTitleMarkdown(resolveEntryTitle(item, options, renderingVersion));\n  const merged = contract ? escapeItemTitleMarkdown(toSingleLine(`${item.title}: ${contract.before || "[missing before]"} → ${contract.after || "[missing after]"}. Migrate: ${contract.migrate || "[missing migration]"}`)) : title;',
      extraFrom: "return `${title}${id}${metadata}${link}${preview}${marker}`;", extraTo: "return `${merged}${id}${metadata}${link}${preview}${marker}`;" },
    { rule: "complete equal backtick runs", path: "src/generator.ts", pattern: "^contract Markdown isolates", rebuild: false,
      from: "return escapeItemTitleMarkdown(toSingleLine(value), true);", to: "return escapeItemTitleMarkdown(toSingleLine(value));" },
    { rule: "unmatched opening run recovery", path: "src/generator.ts", pattern: "^contract Markdown isolates", rebuild: false,
      from: "if (matchFullFences) {\n        result += escapeItemTitleText(fence);", to: "if (false) {\n        result += escapeItemTitleText(fence);" },
    { rule: "nullish metadata precedence", path: "src/contract-changes.ts", pattern: "^contract projection: nullish", testFile: "contract-projections.test.ts", rebuild: false,
      from: "const value = (direct === undefined || direct === null) && nested !== undefined ? nested : direct;", to: "const value = direct !== undefined ? direct : nested;" },
    { rule: "document title projection", path: "src/generator.ts", pattern: "^contract projection: every presentation", testFile: "contract-projections.test.ts", rebuild: false,
      from: "...(contract ? { contract_change: contract } : {}),\n    id: item.id,\n    title: resolveEntryTitle(item, options),", to: "...(contract ? { contract_change: contract } : {}),\n    id: item.id,\n    title: contract ? item.title : resolveEntryTitle(item, options)," },
    { rule: "shared entry-source policy", path: "src/generator.ts", pattern: "^contract projection: every presentation", testFile: "contract-projections.test.ts", rebuild: false,
      from: "  if (RENDERING_PROFILES[renderingVersion].contractFormatting && readContractChange(item)) return toSingleLine(item.title);\n", to: "" },
    { rule: "contract summary field boundary", path: "src/generator.ts", pattern: "^contract projection: summary projection", testFile: "contract-projections.test.ts", rebuild: false,
      from: "if (readContractChange(item) !== undefined) {", to: "if (false) {" },
    { rule: "legacy summary formatter compatibility", path: "src/generator.ts", pattern: "^contract projection: undeclared summary formatter", testFile: "contract-projections.test.ts", rebuild: false,
      from: "return `[${versionLabel}] ${entry.category}: ${entry.title}${idSuffix}${references}`;", to: "return toSingleLine(`[${versionLabel}] ${entry.category}: ${entry.title}${idSuffix}${references}`);" },
    { rule: "Node-only contributor runtime", path: "test/contract-projections.test.ts", pattern: "^packed contract projections run without Bun installed", testFile: "contract-projections.test.ts", rebuild: false,
      from: 'const runtimes = bunAvailable ? [process.execPath, "bun"] : [process.execPath];', to: 'const runtimes = [process.execPath, "bun"];' },
    { rule: "audit shared source precedence", path: "src/claim-audit.ts", pattern: "^contract audit: only published", testFile: "contract-audit-eligibility.test.ts", rebuild: false,
      from: "const contract = readContractChange(item);", to: "const contract = item.contract_change ?? item.metadata?.contract_change ?? item.contract_change;" },
];

/** Run the behavioral reverts only on direct invocation. */
function main(): void {
  const selectedRule = process.argv[2];
  let tested = false;
  withProofDirectory("pm-contract-revert-", (scratch) => {
    for (const path of ["src", "dist", "package.json", "manifest.json", "tsconfig.json"]) {
      cpSync(resolve(path), join(scratch, path), { recursive: true });
    }
    mkdirSync(join(scratch, "test"));
    mkdirSync(join(scratch, "home"));
    for (const file of ["contract-changes.test.ts", "contract-projections.test.ts", "contract-audit-eligibility.test.ts"]) cpSync(resolve("test", file), join(scratch, "test", file));
    cpSync(resolve("test/support"), join(scratch, "test/support"), { recursive: true });
    mkdirSync(join(scratch, "test/fixtures"));
    cpSync(resolve("test/fixtures/contract-projection-consumer.ts"), join(scratch, "test/fixtures/contract-projection-consumer.ts"));
    symlinkSync(resolve("node_modules"), join(scratch, "node_modules"), "junction");
    mkdirSync(join(scratch, "scripts"));
    for (const file of ["acceptance-process.ts", "proof-workspace.ts"]) cpSync(resolve("scripts", file), join(scratch, "scripts", file));
    const childEnv = proofEnvironment(join(scratch, "home"));
    /** Execute only the matching regression with no inherited credentials or tracker. */
    const run = (pattern: string, testFile: string) => spawnSync(process.execPath, ["--test", "--test-reporter=tap", "--test-concurrency=2", `--test-name-pattern=${pattern}`, `test/${testFile}`], {
      cwd: scratch, encoding: "utf8", env: childEnv, timeout: 120000,
    });
    /** Rebuild the copied extension so activation tests exercise the mutated artifact. */
    const build = () => {
      const result = spawnSync(process.execPath, [resolve("node_modules/typescript/bin/tsc")], { cwd: scratch, encoding: "utf8", env: childEnv, timeout: 120000 });
      assert.equal(result.status, 0, result.stdout + result.stderr);
    };
    for (const proof of contractChangeMutations) {
      if (selectedRule !== undefined && selectedRule !== proof.rule) continue;
      tested = true;
      const testFile = ("testFile" in proof ? proof.testFile : undefined) ?? "contract-changes.test.ts";
      const path = join(scratch, proof.path);
      const { original, source: fixed } = readProofSource(path);
      const control = run(proof.pattern, testFile);
      assert.equal(control.status, 0, `fixed: ${proof.rule}\n${control.stdout}${control.stderr}`);
      assert.match(control.stdout, /^# pass [1-9]\d*$/m);
      assert.ok(fixed.includes(proof.from), proof.rule);
      let reverted = applyProofTarget(fixed, proof, proof.rule);
      // A reverted function may need the raw reader or closure gate that its shared import replaced.
      if (proof.path !== "src/contract-changes.ts" && reverted.includes("readContractChange(") && !reverted.includes("import { readContractChange }")) {
        reverted = 'import { readContractChange } from "./contract-changes.ts";\n' + reverted;
      }
      if (proof.path !== "src/closure-policy.ts" && /^import[^\n]*needsNeutralClosure/m.test(reverted) === false && /needsNeutralClosure\(/.test(reverted)) {
        reverted = 'import { needsNeutralClosure } from "./closure-policy.ts";\n' + reverted;
      }
      let restored_sha256!: string;
      withTeardownSync(() => {
        writeFileSync(path, reverted);
        if (proof.rebuild) build();
        const result = run(proof.pattern, testFile);
        assert.notEqual(result.status, 0, `revert must fail: ${proof.rule}`);
        assert.equal(result.signal, null, `revert must fail normally: ${proof.rule}`);
        assert.match(result.stdout + result.stderr, /ERR_ASSERTION|AssertionError|extension_item_field_unknown/, `behavioral failure: ${proof.rule}`);
      }, () => {
        restored_sha256 = restoreProofSource(path, original);
        if (proof.rebuild) build();
      });
      const restored = run(proof.pattern, testFile);
      assert.equal(restored.status, 0, `restored: ${proof.rule}\n${restored.stdout}${restored.stderr}`);
      assert.match(restored.stdout, /^# pass [1-9]\d*$/m);
      console.log(JSON.stringify({ rule: proof.rule, fixed_pass: 1, behavioral_revert_fail: 1, restored_pass: 1, restored_sha256 }));
    }
    assert.ok(tested, "No contract-change proof matched the selected rule");
  });
}

if (isMainInvocation(process.argv, import.meta.url)) main();
