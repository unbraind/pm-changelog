import { normalizeLineEndings, sameChangelogText, trimMarkdownBlankLinesAtEnd } from "./line-endings.ts";
import { fromMarkdown } from "mdast-util-from-markdown";
import type { Definition } from "mdast";
import type { ChangelogOutputMode, ChangelogReleaseWindow } from "./types.ts";

/** Failure categories describe observable output, never a successful check. */
export type CheckDriftClassification = "reorder_only" | "rendering_changed" | "tracker_changed";

/** The original advisory for file checks with only Unreleased drift. */
export const PENDING_ONLY_MESSAGE = "Drift classification: pending_only. Only Unreleased differs.";

/** Ordinary checks already succeed when all drift is confined to pending notes. */
export const PENDING_ONLY_REMEDY = "Remedy: No change is required. The check already passes.";

/** Read the prepared heading from the tag resolver's synthetic window. */
export function preparedReleaseHeading(windows?: readonly ChangelogReleaseWindow[]): string | undefined {
  return windows?.find(({ pending }) => pending)?.heading;
}

/** Retained Markdown bytes and the link definitions that affect those bytes. */
export interface PendingDriftProjection {
  markdown: string;
  linkedDefinitions: () => string | undefined;
  preparedBodies: string[];
}

/** Compare retained bytes first, then the effective document-scoped definitions.
 * A missing file must still be created, even for an empty release history. */
export function comparePendingDrift(committed: string | undefined, generated: string, withoutPending: (markdown: string) => PendingDriftProjection): { preparedChanged: boolean } | undefined {
  if (committed === undefined) return undefined;
  const existing = withoutPending(normalizeLineEndings(committed));
  const candidate = withoutPending(normalizeLineEndings(generated));
  if (existing.markdown !== candidate.markdown) return undefined;
  const definitions = existing.linkedDefinitions();
  if (definitions === undefined || definitions !== candidate.linkedDefinitions()) return undefined;
  return { preparedChanged: JSON.stringify(existing.preparedBodies) !== JSON.stringify(candidate.preparedBodies) };
}

/** Choose an unused, one-code-unit marker so micromark's upper/lower folding
 * cannot turn dotless i into ASCII i. Reserve literal characters and numeric
 * references alike so restoring the parsed link values cannot alter input. */
function dotlessIMarker(markdown: string): string | undefined {
  const literal = new Set(markdown);
  const encoded = new Set([...markdown.matchAll(/&#(x[\da-f]{1,6}|\d{1,7});/gi)]
    .map(([, digits]) => Number(/^x/i.test(digits) ? "0" + digits : digits)));
  for (let codePoint = 0xE000; codePoint <= 0xF8FF; codePoint++) {
    const marker = String.fromCharCode(codePoint);
    if (!literal.has(marker) && !encoded.has(codePoint)) return marker;
  }
  return undefined;
}

/** Find the first definition of each retained link or image reference.
 * Parse the whole input so definitions in pending, nested, or later blocks can
 * still resolve retained text. Walk in source order so the skip cursor only
 * advances. */
function referenceDefinitionsInUse(markdown: string, skipped: readonly (readonly [number, number])[]) {
  const marker = markdown.includes("ı") ? dotlessIMarker(markdown) : "";
  if (marker === undefined) return undefined;
  const source = marker ? markdown.replaceAll("ı", marker) : markdown;
  const sourceLabels = new WeakMap<Definition, string>();
  const children = fromMarkdown(source, { mdastExtensions: [{ exit: {
    /** Capture the source spelling without blockquote or list prefixes. */
    definitionLabel(token) {
      const node = this.stack.at(-1);
      if (node?.type === "definition") sourceLabels.set(node, this.sliceSerialize(token));
    },
  } }] }).children;
  const topLevel = new Set(children);
  const nodes = children.reverse();
  const firstDefinitions = new Map<string, Definition>();
  const retainedLabels = new Set<string>();
  let skipIndex = 0;
  for (let node = nodes.pop(); node; node = nodes.pop()) {
    if (node.type === "definition" && !firstDefinitions.has(node.identifier)) {
      firstDefinitions.set(node.identifier, node);
    }
    if (node.type === "linkReference" || node.type === "imageReference") {
      const offset = node.position!.start.offset!;
      while (skipped[skipIndex] && skipped[skipIndex][1] <= offset) skipIndex++;
      if (!skipped[skipIndex] || offset < skipped[skipIndex][0]) retainedLabels.add(node.identifier);
    }
    if ("children" in node) {
      for (let index = node.children.length - 1; index >= 0; index--) nodes.push(node.children[index]!);
    }
  }
  /** Undo the case-folding protection in parsed values. */
  const restore = (value: string): string => marker ? value.replaceAll(marker, "ı") : value;
  return { definitions: [...retainedLabels].map(label => firstDefinitions.get(label)!), restore, topLevel, sourceLabels, firstDefinitions };
}

/** Compare the effective definitions independently of layout or shadowed definitions. */
export function retainedReferenceDefinitions(markdown: string, pending: readonly (readonly [number, number])[]): string | undefined {
  if (!markdown.includes("]:")) return "[]";
  const references = referenceDefinitionsInUse(markdown, pending);
  return references && JSON.stringify(references.definitions.map(({ identifier, url, title }) =>
    [references.restore(identifier), references.restore(url), title == null ? null : references.restore(title)]));
}

/** Keep the parsed value of a definition when moving it out of a Markdown container. */
function escapeDefinitionValue(value: string): string {
  return value.replace(/[&<>"\\\t\r\n]/gu, character => `&#${character.charCodeAt(0)};`);
}

/** Copy original winners when a replace would remove or shadow a definition
 * used by retained Markdown. Install these ahead of new definitions. */
export function copyDisplacedReferenceDefinitions(
  markdown: string, skipped: readonly (readonly [number, number])[], candidate: string,
): string[] | undefined {
  if (markdown === candidate || !markdown.includes("]:")) return [];
  const references = referenceDefinitionsInUse(markdown, skipped);
  if (!references || !references.definitions.length) return references && [];
  const next = referenceDefinitionsInUse(candidate, []);
  if (!next) return undefined;
  const { definitions, restore, topLevel, sourceLabels } = references;
  const candidates = new Map([...next.firstDefinitions].map(([label, node]) => [next.restore(label), node]));
  return definitions
    .filter(node => {
      const other = candidates.get(restore(node.identifier));
      return other === undefined || next.restore(other.url) !== restore(node.url)
        || (other.title == null ? null : next.restore(other.title)) !== (node.title == null ? null : restore(node.title));
    })
    .sort((left, right) => left.position!.start.offset! - right.position!.start.offset!)
    .map(node => {
      if (topLevel.has(node)) return markdown.slice(node.position!.start.offset!, node.position!.end.offset!);
      const label = restore(sourceLabels.get(node)!).replace(/[ \t]*[\r\n]+[ \t\r\n]*/gu, " ");
      const title = node.title == null ? "" : ` "${escapeDefinitionValue(restore(node.title))}"`;
      return `${label}: <${escapeDefinitionValue(restore(node.url))}>${title}`;
    });
}

/** Canonicalize complete entry blocks within each heading-delimited section.
 * Keep section order, prose, spacing, duplicate entries and fenced code exact. */
function canonicalEntryOrder(markdown: string): string {
  const lines = markdown.split("\n");
  const result: string[] = [];
  let entries: string[] = [];
  let slots: (string | null)[] = [];
  let fenced: string | undefined;
  /** Fill only entry slots; no entry can move across a section boundary. */
  const flush = (): void => {
    entries.sort();
    let index = 0;
    result.push(...slots.map((slot) => slot === null ? entries[index++]! : slot));
    slots = [];
    entries = [];
  };
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    const fence = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      if (!fenced) fenced = fence;
      else if (fence[0] === fenced[0] && fence.length >= fenced.length && /^ {0,3}(`+|~+)\s*$/.test(line)) fenced = undefined;
      slots.push(line);
      continue;
    }
    if (!fenced && /^#{1,6}\s/.test(line)) flush();
    if (fenced || !line.startsWith("- ")) {
      slots.push(line);
      continue;
    }
    const block = [line];
    while (index + 1 < lines.length) {
      let next = index + 1;
      while (next < lines.length && lines[next]!.trim() === "") next++;
      if (next === lines.length) break;
      const continuation = lines[next]!;
      const indented = /^(?: {2,}|\t)\S/.test(continuation);
      // Lazy paragraph continuation cannot cross a blank line or interrupting block.
      const lazy = next === index + 1 && !/^ {0,3}(?:[-+*]\s|1[.)]\s|#{1,6}(?:\s|$)|>|`{3,}|~{3,}|(?:[-*_]\s*){3,}$|<(?:!|\?|\/?(?:address|article|aside|blockquote|div|dl|fieldset|footer|form|h[1-6]|header|hr|main|nav|ol|p|pre|script|section|style|table|ul)\b))/i.test(continuation);
      if (!indented && !lazy) break;
      block.push(...lines.slice(index + 1, next + 1));
      index = next;
    }
    entries.push(block.join("\n"));
    slots.push(null);
  }
  flush();
  return result.join("\n");
}

/** Rendering revisions belonging to the two renderings being compared. */
export interface RenderingRevisions { current: string; previous: string }

/** Compare entry units without losing section boundaries or continuation prose. */
export function isEntryReorder(committed: string, generated: string): boolean {
  const before = normalizeLineEndings(committed);
  const after = normalizeLineEndings(generated);
  return before !== after && canonicalEntryOrder(before) === canonicalEntryOrder(after);
}

/** An upgrade needs different revisions AND an exact previous-renderer match.
 * A current-version/manual/timestamp reorder supplies neither proof on its own. */
export function classifyCheckDrift(committed: string, generated: string, previous: () => string, revisions: RenderingRevisions): CheckDriftClassification {
  const upgrade = revisions.previous !== revisions.current && sameChangelogText(committed, previous());
  if (isEntryReorder(committed, generated)) return upgrade ? "reorder_only" : "tracker_changed";
  return upgrade && !sameChangelogText(committed, generated) ? "rendering_changed" : "tracker_changed";
}

/** One retained comparison profile with the upgrade that changed its output. */
export interface HistoricalRenderingComparison { version: string; changedIn: string; render: () => string }
/** Compare historical renders with the check mode's end-of-file rules.
 * Prepend ignores final blank lines and keeps hard-break spaces significant. */
export function diagnoseCheckDrift(committed: string, generated: string, current: string, comparisons: readonly HistoricalRenderingComparison[], mode: ChangelogOutputMode = "replace"): { classification: CheckDriftClassification; changedIn?: string; comparedVersion?: string } {
  const trimEnd = mode === "prepend" ? trimMarkdownBlankLinesAtEnd : (markdown: string) => markdown.trimEnd();
  const before = trimEnd(committed);
  if (!sameChangelogText(before, trimEnd(generated))) {
    for (const profile of comparisons) {
      if (profile.version !== current && sameChangelogText(before, trimEnd(profile.render()))) {
        return { classification: "rendering_changed", changedIn: profile.changedIn, comparedVersion: profile.version };
      }
    }
  }
  return { classification: "tracker_changed" };
}

/** Canonical parsed flags only; arrays retain repeated option/value pairs. */
export type RegenerationOptions = Readonly<Record<string, string | number | boolean | readonly string[] | undefined>>;
/** A ready command or an explicit requirement to restore the original input. */
export interface RegenerationGuidance {
  argv: string[];
  command?: string;
  input_required: boolean;
  shell: "posix" | "powershell";
  message: string;
}

/** Option spellings the native readers accept beyond a registered flag name, keyed by normalized form (excludeTagsOption). */
const OPTION_ALIASES: Readonly<Record<string, string>> = Object.freeze({ excludetags: "excludetag" });

/** Resolve host camel/kebab spellings through the command's actual flag registry.
 * Unknown host internals are not command flags. Canonical supplied keys win. */
export function canonicalRegenerationOptions(options: Readonly<Record<string, unknown>>, flags: readonly { long?: string }[]): RegenerationOptions {
  const names = new Map(flags.filter((flag) => flag.long).map((flag) => {
    const name = flag.long!.replace(/^--/, "");
    return [name.replace(/[-_]/g, "").toLowerCase(), name];
  }));
  const result = Object.create(null) as Record<string, string | number | boolean | string[]>;
  // Precedence matches the native readers: the registered spelling, then its camelCase form, then accepted aliases.
  const candidates = Object.entries(options).flatMap(([key, value]) => {
    const normalized = key.replace(/^--/, "").replace(/[-_]/g, "").toLowerCase();
    const alias = OPTION_ALIASES[normalized];
    const name = names.get(alias ?? normalized);
    return name && value !== undefined ? [{ name, value, rank: key === name ? 0 : alias ? 2 : 1 }] : [];
  }).sort((left, right) => left.rank - right.rank);
  for (const { name, value } of candidates) {
    if (Object.hasOwn(result, name)) continue;
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") result[name] = value;
    else if (Array.isArray(value) && value.every((entry: unknown) => typeof entry === "string")) result[name] = value.map(String);
  }
  return result;
}

/** Build from parsed flags, never process.argv or an inferred host entrypoint.
 * Equals syntax keeps leading-dash option values intact, notably --pm-arg pairs.
 * Receipts always include argv, and Windows text explicitly targets PowerShell. */
export function regenerationCommand(options: RegenerationOptions, invocation: readonly string[], platform: NodeJS.Platform = process.platform): RegenerationGuidance {
  const args: string[] = [];
  for (const [name, value] of Object.entries(options)) {
    if (name === "check" || name === "check-pending" || name === "github-output" || name === "github-step-summary" || value === undefined || value === false) continue;
    if (value === true) args.push(`--${name}`);
    else for (const entry of Array.isArray(value) ? value : [value]) args.push(`--${name}=${entry}`);
  }
  const argv = [...invocation, ...args];
  const shell = platform === "win32" ? "powershell" : "posix";
  if (options.stdin === true) return { argv, input_required: true, shell,
    message: `Regeneration requires the same stdin input or original pipe. Rerun the original pipe without --check or --check-pending; regeneration argv ${JSON.stringify(argv)}.` };
  const command = shell === "powershell"
    ? "& " + argv.map((arg) => "'" + arg.replace(/'/g, "''") + "'").join(" ")
    : argv.map((arg) => /^[a-zA-Z0-9_./:=@,+-]+$/.test(arg) ? arg : "'" + arg.replace(/'/g, "'\\''") + "'").join(" ");
  return { argv, command, input_required: false, shell,
    message: `Run ${command}${shell === "powershell" ? ` (PowerShell); argv ${JSON.stringify(argv)}` : ""}.` };
}
