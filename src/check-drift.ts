import { normalizeLineEndings, sameChangelogText, trimMarkdownBlankLinesAtEnd } from "./line-endings.ts";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFootnoteFromMarkdown } from "mdast-util-gfm-footnote";
import { gfmFootnote } from "micromark-extension-gfm-footnote";
import * as pmSdk from "@unbrained/pm-cli/sdk";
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

const FOOTNOTE_MARKDOWN = { extensions: [gfmFootnote()], mdastExtensions: [gfmFootnoteFromMarkdown()] };

/** Walk Markdown in source order without treating code, HTML or escaped text as references. */
function* referenceNodes(markdown: string, footnotes: boolean) {
  const nodes = fromMarkdown(markdown, footnotes ? FOOTNOTE_MARKDOWN : undefined).children.reverse();
  for (let node = nodes.pop(); node; node = nodes.pop()) {
    if (node.type === "definition" || node.type === "footnoteDefinition" || node.type === "footnoteReference"
      || node.type === "linkReference" || node.type === "imageReference") yield node;
    if ("children" in node) {
      for (let index = node.children.length - 1; index >= 0; index--) nodes.push(node.children[index]!);
    }
  }
}

/** Recover the original link, image and footnote definitions from a Markdown section. */
export function markdownDefinitionBlocks(markdown: string): string[] {
  if (!markdown.includes("]:")) return [];
  const definitions: string[] = [];
  for (const node of referenceNodes(markdown, true)) {
    if (node.type !== "definition" && node.type !== "footnoteDefinition") continue;
    const { start, end } = node.position!;
    definitions.push(markdown.slice(start.offset!, end.offset!));
  }
  return definitions;
}

/** Protect reference labels from CommonMark's case folding of dotless i. */
function referenceSource(markdown: string) {
  const marker = markdown.includes("ı") ? dotlessIMarker(markdown) : "";
  if (marker === undefined) return undefined;
  return { source: marker ? markdown.replaceAll("ı", marker) : markdown,
    restore: (value: string): string => marker ? value.replaceAll(marker, "ı") : value };
}

/** Find the first definition of each retained link or image reference. */
function referenceDefinitionsInUse(markdown: string, skipped: readonly (readonly [number, number])[],
  recordUse?: (identifier: string, offset: number) => void, footnotes = false,
) {
  const input = referenceSource(markdown);
  if (!input) return undefined;
  const firstDefinitions = new Map<string, Definition>();
  const retainedLabels = new Set<string>();
  let skipIndex = 0;
  for (const node of referenceNodes(input.source, footnotes)) {
    if (node.type === "definition" && !firstDefinitions.has(node.identifier)) firstDefinitions.set(node.identifier, node);
    if (node.type === "linkReference" || node.type === "imageReference") {
      const offset = node.position!.start.offset!;
      while (skipped[skipIndex] && skipped[skipIndex][1] <= offset) skipIndex++;
      if (!skipped[skipIndex] || offset < skipped[skipIndex][0]) retainedLabels.add(node.identifier);
      recordUse?.(node.identifier, offset);
    }
  }
  return { definitions: [...retainedLabels].map(label => firstDefinitions.get(label)!), restore: input.restore, firstDefinitions };
}

/** Identify tagged sections whose effective link, image or footnote definitions lie outside the section. */
export function externallyDefinedReleaseBlocks(markdown: string, sections: readonly { index: number; end: number }[]): ReadonlySet<number> {
  const external = new Set<number>();
  if (!markdown.includes("]:") || !sections.length) return external;
  const shift = Number(markdown.startsWith("\uFEFF"));
  const input = referenceSource(markdown.slice(shift));
  if (!input) return new Set(sections.map(section => section.index));
  const definitions = new Map<string, { start: number; end: number }>();
  const uses: { section: typeof sections[number]; label: string }[] = [];
  let index = 0;
  for (const node of referenceNodes(input.source, true)) {
    const start = node.position!.start.offset! + shift;
    const label = node.type === "footnoteDefinition" || node.type === "footnoteReference" ? "^" + node.identifier : ":" + node.identifier;
    if (node.type === "definition" || node.type === "footnoteDefinition") {
      if (!definitions.has(label)) definitions.set(label, { start, end: node.position!.end.offset! + shift });
      continue;
    }
    while (sections[index] && start >= sections[index]!.end) index++;
    const section = sections[index];
    if (section && start >= section.index) uses.push({ section, label });
  }
  for (const { section, label } of uses) {
    // The parser emits a reference only when a matching definition exists.
    const definition = definitions.get(label)!;
    if (definition.start < section.index || definition.end > section.end) external.add(section.index);
  }
  return external;
}

/** Parsed destination and optional title of a Markdown reference. */
export type ReferenceDestination = { url: string; title: string | null };

/** Read the renderer's link values independently of definition syntax. */
export function referenceDestination(definition: Definition): ReferenceDestination {
  return { url: definition.url, title: typeof definition.title === "string" ? normalizeLineEndings(definition.title) : null };
}

/** Legacy destination index used for preamble drift and released item references. */
export type ReleaseReferenceTargets = ReadonlyMap<string, { url: string; preamble: boolean }>;

/** Parsed reference destinations, titles, and definition placement. */
export type PublishedReferenceTargets = ReadonlyMap<string, ReferenceDestination & { preamble: boolean }>;

/** Index reference destinations using the first definitions in the whole document. */
export function releaseReferenceTargets(markdown: string, sections: readonly { index: number; end: number }[]):
  ReadonlyMap<number, ReleaseReferenceTargets>;

/** Index full reference resolutions, including links inside GFM footnotes. */
export function releaseReferenceTargets(markdown: string, sections: readonly { index: number; end: number }[], footnotes: true):
  ReadonlyMap<number, PublishedReferenceTargets>;

/** Index each section's references using the full document's first definitions. */
export function releaseReferenceTargets(markdown: string, sections: readonly { index: number; end: number }[], footnotes = false):
  ReadonlyMap<number, ReleaseReferenceTargets> {
  const targets = new Map<number, ReleaseReferenceTargets>();
  if (!markdown.includes("]:") || !sections.length) return targets;
  const uses = new Map<number, Set<string>>();
  const preambleEnd = sections[0]!.index;
  const shift = Number(markdown.startsWith("\uFEFF"));
  const source = markdown.slice(shift);
  let index = 0;
  const parsed = referenceDefinitionsInUse(source, [], (label, offset) => {
    const position = offset + shift;
    while (sections[index] && position >= sections[index]!.end) index++;
    const section = sections[index];
    if (!section || position < section.index) return;
    const labels = uses.get(section.index) ?? new Set<string>();
    labels.add(label);
    uses.set(section.index, labels);
  }, footnotes);
  if (!parsed) return targets;
  for (const [section, labels] of uses) {
    targets.set(section, new Map([...labels].map(label => {
      const definition = parsed.firstDefinitions.get(label)!;
      const target = { url: parsed.restore(definition.url), preamble: definition.position!.start.offset! + shift < preambleEnd };
      if (!footnotes) return [parsed.restore(label), target];
      const { title } = referenceDestination(definition);
      return [parsed.restore(label), { ...target, title: restoreDefinitionTitle(title, parsed.restore) }];
    })));
  }
  return targets;
}

/** Only a winning preamble definition can cause preamble-induced drift. */
export function preambleReferenceChanged(actual: ReleaseReferenceTargets = new Map(), expected: ReleaseReferenceTargets = new Map()): boolean {
  for (const label of new Set([...actual.keys(), ...expected.keys()])) {
    const before = actual.get(label);
    const after = expected.get(label);
    if ((before?.preamble || after?.preamble) && before?.url !== after?.url) return true;
  }
  return false;
}

/** Find a Markdown label whose first definitions disagree across release blocks
 * when one of the blocks is an explicitly selected published section. */
export function conflictingRestoredReference(markdown: string,
  sections: readonly { index: number; end: number; heading: string; overridden: boolean }[],
): { label: string; headings: string[] } | undefined {
  const shift = Number(markdown.startsWith("\uFEFF"));
  const input = referenceSource(markdown.slice(shift));
  if (!input) return undefined;
  type Section = typeof sections[number];
  const definitions = new Map<string, Map<Section, string>>();
  let index = 0;
  for (const node of referenceNodes(input.source, false)) {
    if (node.type !== "definition") continue;
    const position = node.position!.start.offset! + shift;
    while (sections[index] && position >= sections[index]!.end) index++;
    const section = sections[index];
    if (!section || position < section.index) continue;
    const sources = definitions.get(node.identifier) ?? new Map<Section, string>();
    if (!sources.has(section)) sources.set(section, node.url);
    definitions.set(node.identifier, sources);
  }
  for (const [label, sources] of definitions) {
    const blocks = [...sources.keys()];
    if (blocks.some(section => section.overridden) && new Set(sources.values()).size > 1) {
      return { label: input.restore(label), headings: blocks.map(section => section.heading) };
    }
  }
  return undefined;
}

/** Compare the effective definitions independently of layout or shadowed definitions. */
export function retainedReferenceDefinitions(markdown: string, pending: readonly (readonly [number, number])[]): string | undefined {
  if (!markdown.includes("]:")) return "[]";
  const references = referenceDefinitionsInUse(markdown, pending);
  return references && JSON.stringify(references.definitions.map(({ identifier, url, title }) =>
    [references.restore(identifier), references.restore(url), restoreDefinitionTitle(title, references.restore)]));
}

/** Restore a parsed definition title without conflating an empty title with absence. */
function restoreDefinitionTitle(title: string | null | undefined, restore: (value: string) => string): string | null {
  return title === null || title === undefined ? null : restore(title);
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
  argv_json: string;
  command?: string;
  input_required: boolean;
  omission_reason?: "credentials" | "windows_command_line_limit";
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

/** Count UTF-16 units including separators, Windows quoting, and the final NUL. */
function windowsCommandLineLength(argv: readonly string[], quoteAll = false): number {
  return argv.reduce((length, arg) => length + (quoteAll || !arg || /[ \t"]/.test(arg)
    ? pmSdk.quoteWindowsCommandArg(arg).length : arg.length), argv.length);
}

/** CreateProcessW maximum length, including the terminating NUL. */
const WINDOWS_COMMAND_LINE_LIMIT = 32_767;

/** Launch with exact argv through Node and stream large wrapper payloads outside the native command line. */
function powerShellRegenerationCommand(argv: readonly string[]): string | undefined {
  if (windowsCommandLineLength(argv) > WINDOWS_COMMAND_LINE_LIMIT) return undefined;
  const [runtime, ...args] = argv;
  const launch = [runtime, "--input-type=commonjs", "-e"];
  const wrapper = (input: string) => [
    `const args = JSON.parse(Buffer.from(${input}, 'base64').toString('utf8'));`,
    "const result = require('node:child_process').spawnSync(process.execPath, args, { stdio: 'inherit' });",
    "if (result.error) throw result.error;",
    "process.exitCode = result.status ?? 1;",
  ].join(" ");
  const quote = (arg: string): string => "'" + arg.replaceAll("'", "''") + "'";
  const executable = Buffer.from(runtime, "utf8").toString("base64");
  const payload = Buffer.from(JSON.stringify(args), "utf8").toString("base64");
  const prefix = `& ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${executable}'))) ${launch.slice(1).join(" ")}`;
  const inline = wrapper("process.argv[1]");
  if (windowsCommandLineLength([...launch, inline, payload], true) <= WINDOWS_COMMAND_LINE_LIMIT) return `${prefix} ${quote(inline)} ${payload}`;
  // Base64 is ASCII; both PowerShell editions can pipe it even with legacy output encoding.
  const streamed = wrapper("require('node:fs').readFileSync(0, 'utf8')");
  if (windowsCommandLineLength([...launch, streamed], true) > WINDOWS_COMMAND_LINE_LIMIT) return undefined;
  return `${quote(payload)} | ${prefix} ${quote(streamed)}`;
}

/** Normalized URL parameter names that can carry authentication or signing secrets. */
const CREDENTIAL_PARAMETERS = new Set([
  "accesstoken", "apikey", "auth", "authorization", "authtoken", "awsaccesskeyid", "clientassertion", "clientsecret", "code", "codeverifier",
  "credential", "idtoken", "key", "passwd", "password", "refreshtoken", "secret", "sig", "signature",
  "sastoken", "securitytoken", "sessiontoken", "subscriptionkey", "token", "xamzcredential",
  "xamzsecuritytoken", "xamzsignature", "xgoogcredential",
  "xgoogsecuritytoken", "xgoogsignature",
]);

/** Credential-specific suffixes also recognize provider-prefixed key names. */
const CREDENTIAL_KEY_SUFFIXES = ["apikey", "apitoken", "privatekey", "secretaccesskey", "secretkey", "signingkey"];

/** These names identify private values when qualified by an OAuth prefix. */
const OAUTH_CREDENTIAL_PARAMETERS = new Set(["consumersecret", "verifier"]);

/** Check names after URL decoding, preserving ordinary selectors and empty parameters. */
function hasCredentialParameter(parameters: URLSearchParams): boolean {
  for (const [name, value] of parameters) {
    const normalized = name.toLowerCase().replace(/[-_]/g, "");
    const oauthStart = normalized.lastIndexOf("oauth");
    const oauthName = oauthStart === -1 ? "" : normalized.slice(oauthStart + "oauth".length)
      .replace(/^[12]/, "").replace(/tokensecret$/, "token");
    if (value && (CREDENTIAL_PARAMETERS.has(normalized) || CREDENTIAL_PARAMETERS.has(oauthName) || OAUTH_CREDENTIAL_PARAMETERS.has(oauthName) ||
      CREDENTIAL_KEY_SUFFIXES.some((suffix) => normalized.endsWith(suffix)))) return true;
  }
  return false;
}

/** Recognize URL-shaped input even when its authority cannot be parsed. */
const NETWORK_URL_PREFIX = /^(?:(?:https?|wss?|ftp):[\\/]*|(?:[a-z][a-z\d+.-]*:)?[\\/]{2})/i;

/** Path, query and fragment separators terminate a URL authority. */
const AUTHORITY_END = /[\\/?#]/;

/** Match literal or encoded userinfo separators, including cmd's escaped percent. */
const USERINFO_SEPARATOR = /@|%\^?40/i;

/** WebDAV uses @SSL and @port in backslash-delimited UNC authorities. */
const WEB_DAV_UNC = /^(?:\\\\\?\\UNC\\|\\\\)[\p{L}\p{N}_.-]+(?:@ssl(?:@\d{1,5})?|@\d{1,5})(?:\\[^<>:"/\\|?*\x00-\x1f]+)*\\?$/iu;

/** Recognize named parameters in URL fragments, including repeated separators. */
function hasFragmentCredential(fragment: string): boolean {
  return hasCredentialParameter(new URLSearchParams(fragment.replace(/[?#]/g, "&")));
}

/** Recognize userinfo and credential parameters in a whole URL or network reference. */
function carriesUrlCredentials(candidate: string, base?: string): boolean {
  if (base === undefined && WEB_DAV_UNC.test(candidate)) return false;
  const relative = candidate.startsWith("//") || candidate.startsWith("\\\\");
  const url = URL.parse(relative ? `https:${candidate}` : candidate, base);
  if (url?.hostname) {
    if (url.username || url.password) return true;
    if (hasCredentialParameter(url.searchParams)) return true;
    if (hasFragmentCredential(url.hash.slice(1))) return true;
  }
  // Encoded userinfo and malformed authorities still resemble network URLs.
  const prefix = NETWORK_URL_PREFIX.exec(candidate);
  if (!prefix) return false;
  const network = candidate.slice(prefix[0].length);
  const [authority] = network.split(AUTHORITY_END, 1);
  if (USERINFO_SEPARATOR.test(authority)) return true;
  if (url?.hostname) return false;
  const hash = network.indexOf("#");
  const path = hash === -1 ? network : network.slice(0, hash);
  const query = path.indexOf("?");
  if (query !== -1 && hasCredentialParameter(new URLSearchParams(path.slice(query + 1)))) return true;
  return hash !== -1 && hasFragmentCredential(network.slice(hash + 1));
}

/** Screen each original spelling before adding decoded JSON or TOON string values. */
function carriesRegenerationCredentials(arg: string): boolean {
  const relativeItemUrl = arg.startsWith("--item-url-base=");
  const pending = [arg];
  while (pending.length > 0) {
    const entry = pending.pop()!;
    const value = entry.replace(/^(?:--[^=\s]+=[ \t]*)+/, "");
    const base = relativeItemUrl || entry.startsWith("--item-url-base=") ? "https://example.invalid" : undefined;
    // Consume an incomplete quoted tail in one match so invalid text does
    // not cause a retry at each quote it contains.
    const literals = Array.from(value.matchAll(/"(?:[^"\\]|\\[\s\S])*(?:"|\\?$)/gu), ([literal]) => literal);
    if (replayRawCarriesCredentials(value, base, literals)) return true;
    // Read each literal so duplicate keys cannot erase any value.
    for (const literal of literals) {
      try {
        pending.push(JSON.parse(literal) as string);
      } catch {
        // Invalid quoted text was already screened as written.
      }
    }
  }
  return false;
}

/** Screen original JSON strings at their lexical boundaries, where quotes delimit URL values. */
function replayRawCarriesCredentials(value: string, base: string | undefined, literals: readonly string[]): boolean {
  if (!/^\s*[[{"]/u.test(value)) return replayTextCarriesCredentials(value, base);
  try {
    // Syntax only. The parsed object would discard earlier duplicate values.
    JSON.parse(value);
  } catch {
    return replayTextCarriesCredentials(value, base);
  }
  return literals.some((literal) => {
    const raw = literal.slice(1, -1);
    // JSON doubles the backslash separators in a whole WebDAV UNC path.
    if (base === undefined && WEB_DAV_UNC.test(raw.replaceAll("\\\\", "\\"))) return false;
    return replayTextCarriesCredentials(raw, base);
  });
}

/** Screen raw and URL-normalized text, including embedded credentials. */
function replayTextCarriesCredentials(value: string, base: string | undefined): boolean {
  if (carriesUrlCredentials(value, base)) return true;
  // The URL parser ignores tab, CR and LF anywhere, including inside userinfo and
  // parameter values. Keep both word scans because a control character can
  // also be the only separator between prose and an embedded URL.
  const stripped = value.replace(/[\t\r\n]/g, "");
  return wordsCarryUrlCredentials(value)
    || (stripped !== value && wordsCarryUrlCredentials(stripped));
}

/** A colon in an unfinished authority may introduce a password containing spaces. */
function startsSpacedPassword(candidate: string): boolean {
  const prefix = NETWORK_URL_PREFIX.exec(candidate);
  if (!prefix) return false;
  const authority = candidate.slice(prefix[0].length);
  if (!authority.includes(":") || AUTHORITY_END.test(authority)) return false;
  const relative = candidate.startsWith("//") || candidate.startsWith("\\\\");
  return authority.endsWith(":") || !URL.canParse(relative ? `https:${candidate}` : candidate);
}

/** Recognize URLs adjacent to prose punctuation as well as whitespace-delimited URLs. */
function wordsCarryUrlCredentials(value: string): boolean {
  // Unicode whitespace can be literal URL data, including at the start of a secret.
  const words = value.split(/[ \t\r\n]+/);
  let continuingPassword = false;
  for (const [index, token] of words.entries()) {
    // A word after a trailing equals sign can continue a URL parameter value.
    // Use a placeholder only for screening so the URL parser sees a nonempty
    // value. An assignment at the end of the input stays genuinely empty.
    const continued = token.endsWith("=") && words[index + 1] ? token + "x" : token;
    // Close the parameter at a Markdown autolink boundary. A separator keeps
    // any following prose punctuation from becoming part of an empty value.
    const word = continued.replace(/(<[a-z][a-z\d+.-]*:[^<>]*)>/gi, "$1#");
    if (continuingPassword) {
      const end = word.search(AUTHORITY_END);
      if (USERINFO_SEPARATOR.test(end === -1 ? word : word.slice(0, end))) return true;
      continuingPassword = end === -1;
    }
    // The full word may contain a credential whose value starts with a scheme.
    if (carriesUrlCredentials(word)) return true;
    const adjacent = word.split(/(?=(?:https?|wss?|ftp):)|[^a-z\d+./\\-](?=(?:[a-z][a-z\d+.-]*:)?[\\/]{2})/i);
    continuingPassword ||= adjacent.some(startsSpacedPassword);
    if (adjacent.length === 1) continue;
    if (adjacent.some((candidate) => carriesUrlCredentials(candidate))) return true;
    // Keep named values intact even when another URL begins inside a parameter.
    if (adjacent.some((candidate) => NETWORK_URL_PREFIX.test(candidate)) &&
        hasFragmentCredential(word)) return true;
  }
  return false;
}

/** Protect JSON strings from PM's text redactor while preserving the original argv on parse. */
function regenerationArgvJson(argv: readonly string[], protect: boolean,
  redact: ((text: string) => string) | null | undefined = Reflect.get(pmSdk, "redactUrlCredentialsInText")): string {
  if (!protect) return JSON.stringify(argv);
  // Earlier supported hosts do not export their redactor. Keep the fully escaped
  // representation there. Newer hosts can identify strings actually affected by
  // invocation-scoped redaction so a long unrelated value stays compact.
  const encode = (arg: string) => '"' + arg.replace(/[\s\S]/g, escapeJsonCharacter) + '"';
  if (!redact) return `[${argv.map(encode).join(",")}]`;
  const escapeMarkers = (word: string) => word.replace(/@|%(?=\^?40)/gi, escapeJsonCharacter);
  const words = argv.map((arg) => {
    const word = escapeMarkers(JSON.stringify(arg));
    if (redact(word) === word) return word;
    // Break the redactor's fragment matches without expanding every code unit.
    const sparse = '"' + arg.replace(/[\s\S]{1,4}/g, (chunk) =>
      escapeJsonCharacter(chunk[0]) + JSON.stringify(chunk.slice(1)).slice(1, -1)) + '"';
    const protectedWord = escapeMarkers(sparse);
    return redact(protectedWord) === protectedWord ? protectedWord : encode(arg);
  });
  const compact = `[${words.join(",")}]`;
  if (redact(compact) === compact) return compact;
  // A host can inspect decoded strings in a compact JSON token. Use JSON
  // whitespace between already screened words before expanding the vector.
  const spaced = `[ ${words.join(", ")} ]`;
  return redact(spaced) === spaced ? spaced : `[${argv.map(encode).join(",")}]`;
}

/** Exposes the replay serializer for testing projections with and without a host redactor. */
export const checkDriftTestSurface = { regenerationArgvJson };

/** Escape one UTF-16 code unit without changing the JSON-decoded value. */
function escapeJsonCharacter(char: string): string {
  return "\\u" + char.charCodeAt(0).toString(16).padStart(4, "0");
}

/** Render a protected POSIX word, preserving the trailing newlines stripped by command substitution. */
function protectedPosixWord(arg: string): string {
  let end = arg.length;
  while (arg[end - 1] === "\n") end--;
  const octal = Array.from(Buffer.from(arg.slice(0, end)), (byte) => "\\0" + byte.toString(8).padStart(3, "0")).join("");
  const tail = end === arg.length ? "" : "'" + arg.slice(end) + "'";
  return `"$(printf '%b' '${octal}')"${tail}`;
}

/** Render accepted options as individual replay arguments. */
function regenerationArguments(options: RegenerationOptions): string[] {
  const args: string[] = [];
  for (const [name, value] of Object.entries(options)) {
    if (name === "check" || name === "check-pending" || name === "fail-on-omitted" || name === "github-output" || name === "github-step-summary" || value === undefined || value === false) continue;
    if (value === true) args.push(`--${name}`);
    else for (const entry of Array.isArray(value) ? value : [value]) args.push(`--${name}=${entry}`);
  }
  return args;
}

/** Check options on hosted failures that do not offer a regeneration command. */
export function regenerationOptionsCarryCredentials(options: RegenerationOptions): boolean {
  return regenerationArguments(options).some(carriesRegenerationCredentials);
}

/** Build from parsed flags, never process.argv or an inferred host entrypoint.
 * Equals syntax keeps leading-dash option values intact, notably --pm-arg pairs.
 * Windows text targets PowerShell. Receipts withhold replay when any word contains credentials. */
export function regenerationCommand(options: RegenerationOptions, invocation: readonly string[], platform: NodeJS.Platform = process.platform): RegenerationGuidance {
  const args = regenerationArguments(options);
  const shell = platform === "win32" ? "powershell" : "posix";
  const argv = [...invocation, ...args];
  const runtime = invocation[0] ?? "";
  const absoluteRuntime = runtime === process.execPath || /^(?:[a-z]:[\\/]|\\\\[^\\])/i.test(runtime);
  if (shell === "powershell" && !absoluteRuntime) argv.splice(0, invocation.length > 0 ? 1 : 0, process.execPath);
  if (argv.some(carriesRegenerationCredentials)) {
    return { argv: [], argv_json: "[]", input_required: true, shell, omission_reason: "credentials",
      message: "Regeneration requires the original options with credentials supplied privately. Rerun without --check or --check-pending." };
  }
  // The host can redact a credential-shaped literal and shared fragments.
  const protect = argv.some((arg) => /@|%\^?40/i.test(arg));
  const argv_json = regenerationArgvJson(argv, protect);
  if (options.stdin === true) return { argv, argv_json, input_required: true, shell,
    message: `Regeneration requires the same stdin input or original pipe. Rerun the original pipe without --check or --check-pending; regeneration argv ${argv_json}.` };
  const command = shell === "powershell"
    ? powerShellRegenerationCommand(argv)
    : argv.map(protect && argv.some((arg) => arg.includes(":") && /@|%\^?40/i.test(arg))
      ? protectedPosixWord
      : (arg) => /^[a-zA-Z0-9_./:=@,+-]+$/.test(arg) ? arg : "'" + arg.replace(/'/g, "'\\''") + "'").join(" ");
  if (command === undefined) return { argv: [], argv_json: "[]", input_required: true, shell, omission_reason: "windows_command_line_limit",
    message: "Regeneration exceeds the Windows native command-line limit. Rerun the original command without --check or --check-pending using the same options." };
  return { argv, argv_json, command, input_required: false, shell,
    message: `Run ${command}${shell === "powershell" ? ` (PowerShell); argv ${argv_json}` : ""}.` };
}
