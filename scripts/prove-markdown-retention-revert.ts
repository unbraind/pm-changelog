/** Prove each Markdown retention fix rejects its behavioral revert in an owned copy. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { isMainInvocation } from "./main-invocation.ts";
import { readProofSource } from "./proof-workspace.ts";
import { ProofRun } from "./proof-run.ts";
import { applyProofTarget } from "./proof-targets.ts";

/** CommonMark hands its top-level block stream to the retention scanner here. */
const parseBlocksTarget = "return { blocks: fromMarkdown(source, markdownParserOptions(source)).children, shift };";

/** Literal targets shared by the standalone proof and PR CI. */
export const markdownRetentionMutations = [
    { name: "list-before-thematic-break", path: "src/generator.ts", from: parseBlocksTarget, to: "const options = markdownParserOptions(source);\n  options.extensions!.push({ disable: { null: [\"thematicBreak\"] } });\n  return { blocks: fromMarkdown(source, options).children, shift };", performance: false },
    { name: "unbounded-container-nesting", path: "src/generator.ts", from: "if (column > 256 || longLine) {", to: "if (longLine) {", performance: true },
    { name: "rescan-blank-containers", path: "src/generator.ts", from: "if (breaks[0].length > 8192) {", to: "if (false) {", performance: true },
    { name: "rescan-rejected-thematic-suffixes", path: "src/generator.ts", from: "if (column > 256 || longLine) {", to: "if (column > 256) {", performance: true },
    { name: "ignore-block-containers", path: "src/generator.ts", from: parseBlocksTarget, to: "const options = markdownParserOptions(source);\n  options.extensions!.push({ disable: { null: [\"list\", \"blockQuote\"] } });\n  return { blocks: fromMarkdown(source, options).children, shift };" },
    { name: "drop-lazy-container-context", path: "src/generator.ts", from: parseBlocksTarget, to: `const options = markdownParserOptions(source);
  const blocks = fromMarkdown(source, options).children;
  // Force a break at an outdented, lazy line in a nested paragraph.
  const lazy = blocks.flatMap(block => block.type === "list" ? block.children.flatMap(item => item.children) : block.type === "blockquote" ? block.children : [])
    .filter(node => node.type === "paragraph" && node.position!.end.line > node.position!.start.line)
    .flatMap(node => [...source.slice(node.position!.start.offset, node.position!.end.offset).matchAll(/(?:\\r\\n|[\\r\\n])(?=[^ \\t>\\r\\n])/g)].map(match => node.position!.start.offset! + match.index + match[0].length));
  const reparsed = source.split("");
  for (const offset of lazy) reparsed[offset] = "\\n";
  return { blocks: lazy.length ? fromMarkdown(reparsed.join(""), options).children : blocks, shift };` },
    { name: "keep-fence-after-container-exit", path: "src/generator.ts", from: parseBlocksTarget, to: `const blocks = fromMarkdown(source, markdownParserOptions(source)).children;
  // An unclosed fence in a container incorrectly consumes the next top-level block.
  const hidden = blocks.findIndex(block => {
    const children = block.type === "list" ? block.children.flatMap(item => item.children) : block.type === "blockquote" ? block.children : [];
    return children.some(node => {
      if (node.type !== "code") return false;
      const text = source.slice(node.position!.start.offset, node.position!.end.offset);
      const opener = /^(\`{3,}|~{3,})/.exec(text)?.[0];
      if (!opener) return false;
      const lines = text.split(/\\r\\n|[\\r\\n]/);
      return lines.length === 1 || !lines.at(-1)!.replace(/^[\\s>]*/, "").startsWith(opener);
    });
  });
  return { blocks: hidden === -1 ? blocks : blocks.slice(0, hidden + 1), shift };` },
    { name: "ignore-code-fences", path: "src/generator.ts", from: parseBlocksTarget, to: "const options = markdownParserOptions(source);\n  options.extensions!.push({ disable: { null: [\"codeFenced\"] } });\n  return { blocks: fromMarkdown(source, options).children, shift };" },
    { name: "fenced-publication-receipt", path: "src/generator.ts", from: "return findMarkdownHeadings(markdown, \"##\", renderingVersion).some((match) => {", to: "return legacyMarkdownHeadings(markdown, \"##\").some((match) => {" },
    { name: "trim-cleanup-slices", path: "src/generator.ts", from: 'trimMarkdownStart(trimMarkdownEnd(part))', to: 'part.trim()' },
    { name: "trim-title-insertion", path: "src/generator.ts", from: '${trimMarkdownStart(markdown, renderingVersion)}', to: '${markdown.trimStart()}' },
    { name: "trim-after-title", path: "src/generator.ts", from: 'trimMarkdownStart(trimMarkdownEnd(markdown.slice(titleEnd)), renderingVersion)', to: 'markdown.slice(titleEnd).trim()' },
    { name: "trim-retained-boundary", path: "src/generator.ts", from: "const start = match.index;\n  const end = match.end;\n  const before = trimMarkdownEnd(markdown.slice(0, start), renderingVersion);", to: "const start = match.index;\n  const end = match.end;\n  const before = markdown.slice(0, start).trimEnd();" },
    { name: "trim-last-content-line", path: "src/line-endings.ts", from: "return markdown.slice(0, end);", to: "return markdown.slice(0, end).trimEnd();" },
];

/** Run the behavioral reverts only on direct invocation. */
function main(): void {
  const scratch = mkdtempSync(join(tmpdir(), "pm-markdown-revert-"));
  try {
    for (const directory of ["src", "test", "scripts"]) cpSync(resolve(directory), join(scratch, directory), { recursive: true });
    cpSync(resolve("package.json"), join(scratch, "package.json"));
    symlinkSync(resolve("node_modules"), join(scratch, "node_modules"), "junction");
    /** Check the unchanged correctness and hostile-input test selections. */
    const run = (performance = false) => {
      const lowerPriority = performance && process.platform === "linux";
      return spawnSync(lowerPriority ? "nice" : process.execPath, [
        ...(lowerPriority ? ["-n", "19", process.execPath] : []), "--test", "--test-reporter=tap", "--test-concurrency=2",
        ...(performance ? ["--experimental-test-coverage", "--test-coverage-include=src/generator.ts", "--test-name-pattern=hostile", "test/generator-redos.test.ts"] : ["test/markdown-retention.test.ts"]),
      ], {
        cwd: scratch, encoding: "utf8", timeout: performance ? 60_000 : 180_000,
        env: { PATH: process.env.PATH, DO_NOT_TRACK: "1", PM_TELEMETRY_DISABLED: "1", PM_SENTRY_DISABLED: "1" },
      });
    };
    const baseline = run();
    assert.equal(baseline.status, 0, baseline.stdout + baseline.stderr);
    assert.match(baseline.stdout, /# pass 35\b/);
    const performanceBaseline = run(true);
    assert.equal(performanceBaseline.status, 0, performanceBaseline.stdout + performanceBaseline.stderr);
    assert.match(performanceBaseline.stdout, /# pass 5\b/);
    const proof = new ProofRun();
    for (const mutation of markdownRetentionMutations) proof.run(mutation.name, () => {
      const file = join(scratch, mutation.path);
      const { source: fixed, original } = readProofSource(file);
      try {
        writeFileSync(file, applyProofTarget(fixed, mutation, mutation.name));
        const reverted = run(mutation.performance);
        assert.equal(reverted.status, 1, reverted.stdout + reverted.stderr);
        assert.match(reverted.stdout, /ERR_ASSERTION|AssertionError|wall watchdog|CPU; budget/);
        const failures = [...reverted.stdout.matchAll(/^not ok \d+ - (.+)$/gm)].map((match) => match[1]);
        assert.ok(failures.length > 0);
        console.log(JSON.stringify({ mutation: mutation.name, fixed_pass: mutation.performance ? 5 : 35, reverted_fail: failures.length, failed_tests: failures }));
      } finally { writeFileSync(file, original); }
    });
    proof.finish();
    const restored = run();
    assert.equal(restored.status, 0, restored.stdout + restored.stderr);
    assert.match(restored.stdout, /# pass 35\b/);
    const performanceRestored = run(true);
    assert.equal(performanceRestored.status, 0, performanceRestored.stdout + performanceRestored.stderr);
    assert.match(performanceRestored.stdout, /# pass 5\b/);
    console.log(JSON.stringify({ restored_pass: 35, performance_restored_pass: 5 }));
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}

if (isMainInvocation(process.argv, import.meta.url)) main();
