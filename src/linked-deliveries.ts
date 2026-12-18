import { RelationshipGraph, isExternalDependencySourceKind, resolveCanonicalRelationshipKind, type Dependency } from "@unbrained/pm-cli/sdk";
import { isDoneStatus } from "./closure-policy.ts";
import { readContractChange } from "./contract-changes.ts";
import type { ChangelogEntryReferences, ChangelogSection, GenerateChangelogOptions, PmItem } from "./types.ts";

/** Only the release projection can attach a mirror to a delivery. Input JSON cannot supply this key. */
export const linkedMirror = Symbol("linked GitHub issue");
/** Replay rows point to the complete capture used for their ambiguity decision. */
export const frozenPairingSource = Symbol("frozen linked-delivery source");
/** Internal provenance for a copied milestone row. */
export interface PairingItem extends PmItem {
  [frozenPairingSource]?: { rows: readonly PmItem[]; original: PmItem };
}
/** Internal rendering row with the source evidence for a paired entry. */
export interface DeliveryEntry extends PairingItem, ChangelogEntryReferences {
  [linkedMirror]?: PmItem;
}

const ISSUE_URL = /^https?:\/\/(?:www\.)?github\.com\/([\w.-]+\/[\w.-]+)\/(?:issues|pull)\/([1-9]\d*)\/?(?:[?#].*)?$/i;
const ISSUE_TAG = /^gh:([\w.-]+\/[\w.-]+)#([1-9]\d*)$/i;

/** Normalize a complete web locator or tag to the same canonical issue URL, without query or fragment. */
function issueUrl(value: unknown, pattern: RegExp): string | undefined {
  const match = typeof value === "string" && pattern.exec(value.trim());
  if (!match || !Number.isSafeInteger(Number(match[2])) || match[1].split("/").some(part => part === "." || part === "..")) return undefined;
  return `https://github.com/${match[1].toLowerCase()}/issues/${match[2]}`;
}

/** Read only local related dependencies. Unknown fields and malformed older input are inert. */
export function relatedDependencies(item: PmItem): Dependency[] {
  if (!Array.isArray(item.dependencies)) return [];
  return item.dependencies.filter((edge): edge is Dependency => Boolean(edge && typeof edge.id === "string"
    && edge.id.trim() && edge.id.trim() !== item.id && resolveCanonicalRelationshipKind(edge.kind) === "related"
    && (edge.source_kind === undefined || (typeof edge.source_kind === "string" && !isExternalDependencySourceKind(edge.source_kind)))))
    .map(edge => ({ id: edge.id.trim(), kind: "related" }));
}

/** Match the durable creation markers written by the GitHub importer. */
function importerCreated(item: PmItem): boolean {
  return item.author === "pm-github" || item.github_import === true;
}

/** Keep only the canonical locator for a citation or a fully attributed importer mirror. */
export function releaseIssueUrl(item: PmItem): string | undefined {
  const url = issueUrl(item.github_url, ISSUE_URL);
  if (url && importerCreated(item)) {
    if (item.github_link_only !== undefined && item.github_link_only !== false) return undefined;
    const number = item.github_number;
    const expected = url.split("/").at(-1);
    if (number !== undefined && number !== expected && number !== Number(expected)) return undefined;
  }
  return url;
}

/** Require importer ownership of an issue, excluding link-only rows and imported PRs. */
export function isImportedIssue(item: PmItem): boolean {
  return importerCreated(item) && typeof item.github_url === "string"
    && /\/issues\/[1-9]\d*\/?$/i.test(item.github_url.trim().split(/[?#]/, 1)[0]!)
    && releaseIssueUrl(item) !== undefined;
}

/** A local item may cite several issues, by tag or by its explicit web locator. */
function citedIssues(item: PmItem): Set<string> {
  const urls = new Set<string>();
  const url = releaseIssueUrl(item);
  if (url) urls.add(url);
  for (const tag of Array.isArray(item.tags) ? item.tags : []) {
    const cited = issueUrl(tag, ISSUE_TAG);
    if (cited) urls.add(cited);
  }
  return urls;
}

/** Match native related edges in either direction across all input rows. Both endpoints must have
 * a unique matching peer before release selection, even if a status or date filter hides a sibling. */
function candidatePairs(items: readonly PmItem[]) {
  const mirrors = new Map<PmItem, string>();
  const citations = new Map<string, Set<string>>();
  const references = new Map<PmItem, Set<string>>();
  const edges = new Map<PmItem, Dependency[]>();
  for (const item of items) {
    if (!item.id) continue;
    edges.set(item, relatedDependencies(item));
    if (importerCreated(item)) {
      const url = releaseIssueUrl(item);
      if (url) mirrors.set(item, url);
    } else {
      const cited = citedIssues(item);
      references.set(item, cited);
      const all = citations.get(item.id) ?? new Set<string>();
      for (const url of cited) all.add(url);
      citations.set(item.id, all);
    }
  }
  const candidates = new Map<PmItem, string>();
  const owners = new Map<string, Set<string>>();
  if (mirrors.size) {
    const graph = RelationshipGraph.fromItems([...edges].map(([item, dependencies]) => ({ id: item.id!, dependencies })));
    for (const [mirror, url] of mirrors) {
      const peers = graph.adjacency(mirror.id!, { kinds: ["related"], direction: "both" }).value.filter(id => citations.get(id)?.has(url));
      for (const id of peers) {
        const ids = owners.get(id) ?? new Set<string>();
        ids.add(mirror.id!);
        owners.set(id, ids);
      }
      if (peers.length === 1) candidates.set(mirror, peers[0]!);
    }
  }
  return { candidates, owners, mirrors, edges, references };
}

/** Publish a paired locator only when links are requested and the caller verified the repository. */
function publishedIssueUrl(url: string, options: GenerateChangelogOptions): string | undefined {
  return options.includeLinks && options.itemRefStyle !== "label"
    && options.publicGithubRepositories?.has(url.split("/").slice(3, 5).join("/")) ? url : undefined;
}

/** Recognize an authored GitHub URL even when it points to a repository or a nested issue view. */
function isGithubLocator(value: unknown): boolean {
  if (typeof value !== "string" || !URL.canParse(value)) return false;
  const host = new URL(value).hostname.toLowerCase().replace(/\.$/, "");
  return host === "github.com" || host.endsWith(".github.com");
}

/** Use the curated fields and publish only a verified upstream URL. Citation tags are relationship evidence. */
function pairedEntry(delivery: PmItem, mirror: PmItem, url: string, options: GenerateChangelogOptions): DeliveryEntry {
  const published = publishedIssueUrl(url, options);
  const inheritedContract = readContractChange(delivery) === undefined ? readContractChange(mirror) : undefined;
  const entry: DeliveryEntry = {
    ...delivery,
    [linkedMirror]: mirror,
    linked_issue: { mirror_id: mirror.id!, ...(published ? { url: published } : {}) },
    github_url: undefined,
    tags: Array.isArray(delivery.tags) ? delivery.tags.filter(tag => typeof tag === "string" && !/^gh:/i.test(tag.trim())) : undefined,
    url: isGithubLocator(delivery.url) ? undefined : delivery.url,
  };
  if (inheritedContract) entry.contract_change = inheritedContract;
  return entry;
}

/** Fold unique pairs within each evidence scope. Captures own their complete graph, including unclaimed rows. */
export function projectLinkedDeliveries(sections: ChangelogSection[], items: readonly PairingItem[], options: GenerateChangelogOptions): ChangelogSection[] {
  const live = items.filter(item => !item[frozenPairingSource]);
  const scopes = new Map<readonly PmItem[], ReturnType<typeof candidatePairs>>();
  return sections.map(section => {
    const byId = new Map<string | undefined, PairingItem | null>();
    for (const item of section.items) byId.set(item.id, byId.has(item.id) ? null : item);
    const replacements = new Map<PmItem, DeliveryEntry>();
    const omitted = new Set<PmItem>();
    for (const mirror of section.items as PairingItem[]) {
      const frozen = mirror[frozenPairingSource];
      const rows = frozen?.rows ?? live;
      let scope = scopes.get(rows);
      if (!scope) {
        scope = candidatePairs(rows);
        scopes.set(rows, scope);
      }
      const originalMirror = frozen?.original ?? mirror;
      const id = scope.candidates.get(originalMirror);
      if (!id || scope.owners.get(id)!.size !== 1 || byId.get(mirror.id) !== mirror) continue;
      const delivery = byId.get(id);
      if (!delivery || !isDoneStatus(mirror, options) || !isDoneStatus(delivery, options)) continue;
      const frozenDelivery = delivery[frozenPairingSource];
      if (frozenDelivery?.rows !== frozen?.rows) continue;
      // Reopened records can occur more than once in history. Use the edge and citation on these occurrences.
      const originalDelivery = frozenDelivery?.original ?? delivery;
      const url = scope.mirrors.get(originalMirror)!;
      if (!scope.references.get(originalDelivery)?.has(url)
        || !(scope.edges.get(originalMirror)!.some(edge => edge.id === id) || scope.edges.get(originalDelivery)!.some(edge => edge.id === mirror.id))) continue;
      replacements.set(delivery, pairedEntry(delivery, mirror, url, options));
      omitted.add(mirror);
    }
    return replacements.size ? { ...section, items: section.items.filter(item => !omitted.has(item)).map(item => replacements.get(item) ?? item) } : section;
  });
}

/** Add native mirror identity and any verified upstream URL only to paired structured entries. */
export function linkedIssueFields(item: DeliveryEntry) {
  return item[linkedMirror] ? { linked_issue: item.linked_issue! } : {};
}
