import assert from "node:assert/strict";
import { normalizeLineEndings } from "../src/line-endings.ts";

/** One literal edit in a behavioral revert, applied in the declared order. */
export interface ProofEdit { from: string; to: string }

/** Read checkout text by its repository-relative path. */
export type ReadProofTarget = (path: string) => string;

/** One or more edits to an independently restored proof target. */
export interface ProofTarget extends ProofEdit {
  path: string;
  extraFrom?: string;
  extraTo?: string;
}

/** Replace exactly one occurrence, rejecting missing or ambiguous seams. */
export function replaceProofTarget(source: string, { from, to }: ProofEdit, label: string): string {
  assert.ok(from.length > 0, `${label}: empty target`);
  let matches = 0;
  for (let offset = source.indexOf(from); offset !== -1; offset = source.indexOf(from, offset + 1)) matches++;
  assert.equal(matches, 1, `${label}: expected exactly one match, found ${matches}`);
  return source.replace(from, () => to);
}

/** Apply both edits using the same sequential source that the proof will test. */
export function applyProofTarget(source: string, target: ProofTarget, label: string): string {
  const first = replaceProofTarget(source, target, `${label} from in ${target.path}`);
  const { extraFrom, extraTo } = target;
  if (extraFrom === undefined && extraTo === undefined) return first;
  assert.ok(extraFrom !== undefined && extraTo !== undefined, `${label}: secondary edit needs both extraFrom and extraTo`);
  return replaceProofTarget(first, { from: extraFrom, to: extraTo }, `${label} extraFrom in ${target.path}`);
}

/** Validate all literal targets without writing or starting a proof subprocess. */
export function assertProofTargets(readSource: ReadProofTarget, targets: readonly ProofTarget[]): void {
  for (const target of targets) {
    const label = "name" in target ? String(target.name) : "rule" in target ? String(target.rule) : "mutation";
    applyProofTarget(normalizeLineEndings(readSource(target.path)), target, label);
  }
}

/** Select one named TypeScript function for a function-scoped mutation. */
export function proofFunctionText(source: string, name: string): string {
  const matcher = new RegExp(`^(?:export )?(?:async )?function ${name}(?:<[^\\n]*>)?\\(`, "gm");
  const matches = [...source.matchAll(matcher)];
  assert.equal(matches.length, 1, `Expected exactly one function declaration for ${name}`);
  const start = matches[0]!.index;
  const end = source.indexOf("\n}", start);
  assert.ok(end > start, `Missing function end for ${name}`);
  return source.slice(start, end + 2);
}
