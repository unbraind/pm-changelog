import { RelationshipGraph, isExternalDependencySourceKind, resolveCanonicalRelationshipKind, type Dependency } from "@unbrained/pm-cli/sdk";
import { isDoneStatus } from "./closure-policy.ts";
import { readContractChange } from "./contract-changes.ts";
import type { ChangelogEntryReferences, ChangelogSection, ChangelogStatusContext, PmItem } from "./types.ts";

/** Only the release projection can attach a mirror to a delivery. Input JSON cannot supply this key. */
export const linkedMirror = Symbol("linked GitHub issue");
/** Internal rendering row with the source evidence for a paired entry. */
export interface DeliveryEntry extends PmItem, ChangelogEntryReferences {
  [linkedMirror]?: PmItem;
}

const ISSUE_URL = /^https?:\/\/(?:www\.)?github\.com\/([\w.-]+\/[\w.-]+)\/(?:issues|pull)\/([1-9]\d*)\/?(?:[?#].*)?$/i;
const ISSUE_TAG = /^gh:([\w.-]+\/[\w.-]+)#([1-9]\d*)$/i;

/** Normalize a complete web locator or tag to the same public issue URL, without query or fragment. */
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

/** Keep only the canonical public locator for a citation or a fully attributed importer mirror. */
export function releaseIssueUrl(item: PmItem): string | undefined {
  const url = issueUrl(item.github_url, ISSUE_URL);
  if (url && importerCreated(item)) {
    if (item.github_link_only !== undefined && item.github_link_only !== false) return undefined;
    if (item.github_number !== undefined && String(item.github_number) !== url.split("/").at(-1)) return undefined;
  }
  return url;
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

/** Fold a unique native citation only when both source occurrences survived assignment to this release. */
export function projectLinkedDeliveries(sections: ChangelogSection[], items: readonly PmItem[], context: ChangelogStatusContext): ChangelogSection[] {
  const { candidates, owners, mirrors, edges, references } = candidatePairs(items);
  if (!candidates.size) return sections;
  return sections.map(section => {
    const byId = new Map<string | undefined, PmItem | null>();
    for (const item of section.items) byId.set(item.id, byId.has(item.id) ? null : item);
    const replacements = new Map<PmItem, DeliveryEntry>();
    const omitted = new Set<PmItem>();
    for (const mirror of section.items) {
      const id = candidates.get(mirror);
      if (!id || owners.get(id)!.size !== 1 || byId.get(mirror.id) !== mirror) continue;
      const delivery = byId.get(id);
      if (!delivery || !isDoneStatus(mirror, context) || !isDoneStatus(delivery, context)) continue;
      // Reopened records can occur more than once in history. Use the edge and citation on these occurrences.
      const url = mirrors.get(mirror)!;
      if (!references.get(delivery)?.has(url)
        || !(edges.get(mirror)!.some(edge => edge.id === id) || edges.get(delivery)!.some(edge => edge.id === mirror.id))) continue;
      const inheritedContract = readContractChange(delivery) === undefined ? readContractChange(mirror) : undefined;
      const entry: DeliveryEntry = { ...delivery, [linkedMirror]: mirror, linked_issue: { mirror_id: mirror.id!, url } };
      if (inheritedContract) entry.contract_change = inheritedContract;
      replacements.set(delivery, entry);
      omitted.add(mirror);
    }
    return { ...section, items: section.items.filter(item => !omitted.has(item)).map(item => replacements.get(item) ?? item) };
  });
}

/** Add native mirror identity and canonical upstream URL only to paired structured entries. */
export function linkedIssueFields(item: DeliveryEntry) {
  return item[linkedMirror] ? { linked_issue: item.linked_issue! } : {};
}
