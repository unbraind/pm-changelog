import { withTeardown } from "./teardown.ts";
import { createHash, randomUUID } from "node:crypto";
import { link, mkdir, open, readFile, readdir, rmdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import { EXIT_CODE, PmCliError, listAllComplete, normalizeStatusInput, readSettings, resolveRuntimeStatusRegistry, SETTINGS_DEFAULTS } from "@unbrained/pm-cli/sdk";
import type { RuntimeStatusRegistry } from "@unbrained/pm-cli/sdk";
import type { ChangelogReleaseWindow, PmItem } from "./types.ts";
import { frozenPairingSource, relatedDependencies, releaseIssueUrl, type PairingItem } from "./linked-deliveries.ts";
import { sourceReleaseSections } from "./generator.ts";
import { isNonChangeClosure } from "./closure-policy.ts";

/** Stable refusal identifiers for automation and recovery. */
export type ReleaseMilestoneErrorCode = "milestone_invalid" | "milestone_membership_changed" | "milestone_missing" | "milestone_storage" | "milestone_options";

/** A recoverable release-source failure, shared by CLI and SDK callers. */
export class ReleaseMilestoneError extends PmCliError {
  /** Machine-readable refusal discriminator for retry policy. */
  declare readonly code: ReleaseMilestoneErrorCode;
  /** Recovery action safe to show in compact CLI error output. */
  readonly remedy: string;
  /** Retain a stable code and actionable remedy without exposing backend paths. */
  constructor(code: ReleaseMilestoneErrorCode, message: string, remedy: string) {
    super(message, EXIT_CODE.GENERIC_FAILURE, { code, nextSteps: [remedy] });
    this.remedy = remedy;
  }
}

/** Complete backend read captured at a single logical tracker revision. */
export interface TrackerReleaseSnapshot {
  readonly capturedAt: string;
  readonly items: readonly PmItem[];
  /** SDK-classified done-role IDs at capture time; absent adapters use SDK defaults. */
  readonly doneItemIds?: readonly string[];
}

/** Content-verified, immutable named boundary and its exact tracker membership. */
export interface ReleaseMilestone extends TrackerReleaseSnapshot {
  readonly schema: 1 | 2;
  readonly name: string;
  readonly query: string;
  readonly fingerprint: string;
}

/** Backend adapter: publish atomically refuses replacement and non-monotonic capture times. */
export interface ReleaseMilestoneStore {
  read(name: string): Promise<unknown | undefined>;
  publish(name: string, milestone: ReleaseMilestone): Promise<boolean>;
  names(): Promise<string[]>;
}

/** Reject unsafe names before any backend operation. */
function checkName(name: string): void {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(name) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)) {
    throw new ReleaseMilestoneError("milestone_invalid", "Invalid release milestone name.", "Use 1-80 letters, digits, dots, underscores or hyphens, beginning with a letter or digit; avoid reserved device names.");
  }
}

/** Compare persisted identities by UTF-16 code units, independent of ICU or locale. */
function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Produce a key-order-independent serialization of normalized JSON for content identity. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    return `{${Object.entries(value).sort(([a], [b]) => compareCodeUnits(a, b)).map(([key, entry]) => `${JSON.stringify(key)}:${canonical(entry)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/** Hash the immutable payload, excluding the fingerprint itself. */
function fingerprint(payload: Omit<ReleaseMilestone, "fingerprint">): string {
  return createHash("sha256").update(canonical(payload)).digest("hex");
}

/** Require a calendar-valid RFC3339 instant with an explicit offset. */
function validCaptureTime(value: string): boolean {
  const match = /^(\d{4}-\d{2}-\d{2})[Tt](?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:[Zz]|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(value);
  return !!match && Number.isFinite(Date.parse(value))
    && new Date(`${match[1]}T00:00:00Z`).toISOString().slice(0, 10) === match[1];
}

/** Copy only fields consumed by rendering, classification and entry ordering. */
function renderItem(item: PmItem): PmItem {
  const keys = ["id", "title", "status", "type", "priority", "tags", "itemFolder", "url", "assignee", "author", "created_at", "updated_at", "closed_at", "completed_at", "release", "milestone", "breaking", "close_reason", "resolution", "actual_result", "contract_change"] as const;
  const row = Object.fromEntries(keys.filter((key) => item[key] !== undefined).map((key) => [key, item[key]])) as unknown as PmItem;
  const metadata = Object.fromEntries(["release", "milestone", "breaking", "contract_change"].filter((key) => item.metadata?.[key] !== undefined).map((key) => [key, item.metadata![key]]));
  if (Object.keys(metadata).length) row.metadata = metadata;
  for (const key of ["files", "tests", "links"] as const) {
    if (!Array.isArray(item[key])) continue;
    const fields = key === "files" ? ["path"] : key === "tests" ? ["command", "path"] : ["state", "relation", "url"];
    row[key] = item[key].flatMap<unknown>((entry: unknown) => {
      if (typeof entry === "string" && key === "links") return [entry];
      if (!entry || typeof entry !== "object") return [];
      const record = entry as Record<string, unknown>;
      const rendered = Object.fromEntries(fields.filter((field) => typeof record[field] === "string").map((field) => [field, record[field]]));
      return Object.keys(rendered).length ? [rendered] : [];
    });
  }
  const issue = releaseIssueUrl(item);
  if (issue) row.github_url = issue;
  if (item.github_import === true) row.github_import = true;
  const related = relatedDependencies(item);
  if (related.length) row.dependencies = related;
  return row;
}

/** Validate captured eligibility without accepting sparse, duplicate or foreign IDs. */
function publicationIds(value: unknown, items: readonly PmItem[]): readonly string[] {
  const refuse = (): never => {
    throw new ReleaseMilestoneError("milestone_invalid", "Invalid captured publication eligibility.", "Supply a dense array of at most 100000 unique IDs present in the snapshot; capture done-role eligibility through the SDK before publication.");
  };
  if (!Array.isArray(value) || value.length > 100000 || Reflect.ownKeys(value).length !== value.length + 1) return refuse();
  const ids = new Set(items.map((item) => item?.id));
  const seen = new Set<string>();
  for (let index = 0; index < value.length; index++) {
    const id: unknown = value[index];
    if (!Object.hasOwn(value, index) || typeof id !== "string" || !ids.has(id) || seen.has(id)) return refuse();
    seen.add(id);
  }
  return value as string[];
}

/** Classify captures through SDK roles; legacy replay uses fixed defaults and exact tokens. */
function doneIds(items: readonly PmItem[], registry: RuntimeStatusRegistry, exactLegacyTokens = false): string[] {
  return items.filter((item) => {
    const status = normalizeStatusInput(item.status, registry);
    return status !== undefined && registry.terminal_done_statuses.has(status)
      && (!exactLegacyTokens || String(item.status).toLowerCase() === status);
  }).map((item) => item.id!);
}

/** Validate unknown persisted data before it can affect release attribution. */
export function parseReleaseMilestone(value: unknown): ReleaseMilestone {
  const raw = value as Partial<ReleaseMilestone> | null | undefined;
  // Bound new eligibility before JSON conversion can allocate a sparse or oversized array.
  const capturedIds = raw?.schema === 2 ? [...publicationIds(raw.doneItemIds, Array.isArray(raw.items) ? raw.items : [])] : undefined;
  let record: Partial<ReleaseMilestone> | null;
  try { record = JSON.parse(JSON.stringify(value)) as Partial<ReleaseMilestone> | null; }
  catch { record = null; }
  if (!record || ![1, 2].includes(record.schema!) || typeof record.name !== "string" || typeof record.query !== "string"
    || typeof record.capturedAt !== "string"
    || !Array.isArray(record.items) || typeof record.fingerprint !== "string") {
    throw new ReleaseMilestoneError("milestone_invalid", "Invalid release milestone snapshot.", "Read a complete version-1 or version-2 milestone from its original backend; do not edit snapshots.");
  }
  if (!validCaptureTime(record.capturedAt)) {
    throw new ReleaseMilestoneError("milestone_invalid", "Capture time must be a calendar-valid RFC 3339 instant with an explicit offset.", "Supply a complete timestamp ending in Z or a numeric offset, such as 2026-10-01T12:00:00Z; never edit persisted snapshots.");
  }
  checkName(record.name);
  if (record.schema === 2 && (!capturedIds || Object.keys(record).some((key) => !["schema", "name", "query", "capturedAt", "items", "doneItemIds", "fingerprint"].includes(key)))) {
    throw new ReleaseMilestoneError("milestone_invalid", "Unexpected version-2 milestone fields.", "Use the producer's schema-2 record without extra fields; keep legacy records unchanged.");
  }
  const ids = new Set<string>();
  for (const item of record.items) {
    if (!item || typeof item.id !== "string" || !item.id.trim() || typeof item.title !== "string" || ids.has(item.id)) {
      throw new ReleaseMilestoneError("milestone_invalid", "Milestone items need unique IDs and titles.", "Capture a complete tracker snapshot with one row per item.");
    }
    ids.add(item.id);
  }
  if (record.schema === 2 && capturedIds!.some((id) => !ids.has(id))) {
    throw new ReleaseMilestoneError("milestone_invalid", "Captured publication IDs must survive snapshot normalization.", "Use SDK item IDs unchanged; recapture the source without transforming item identities.");
  }
  const payload = { schema: record.schema!, name: record.name, query: record.query, capturedAt: record.capturedAt, items: record.items,
    ...(record.schema === 2 ? { doneItemIds: capturedIds } : {}) };
  if (fingerprint(payload) !== record.fingerprint) {
    throw new ReleaseMilestoneError("milestone_invalid", "Release milestone fingerprint does not match its content.", "Recover the original immutable snapshot from the backend or a verified backup.");
  }
  return { ...payload, fingerprint: record.fingerprint };
}

/** Select exact membership with AND terms and comma-separated alternatives. */
function selectItems(items: readonly PmItem[], query: string): PmItem[] {
  const terms = query.trim() === "*" ? [] : query.trim().split(/\s+/);
  const predicates = terms.map((term) => {
    const match = /^(id|status|type|tag|release):([^\s]+)$/.exec(term);
    if (!match) throw new ReleaseMilestoneError("milestone_invalid", "Unsupported milestone item query.", "Use * or space-separated id:, status:, type:, tag:, release: terms; commas mean OR within a term.");
    const [, field, values] = match;
    const alternatives = values.split(",");
    return (item: PmItem): boolean => field === "tag"
      ? alternatives.some((value) => item.tags?.includes(value))
      : alternatives.includes(String(item[field as "id" | "status" | "type" | "release"]));
  });
  return items.filter((item) => predicates.every((predicate) => predicate(item))).sort((a, b) => compareCodeUnits(String(a.id), String(b.id)));
}

/** Reject clock skew before a new name can reorder existing releases. */
async function assertCaptureOrder(store: ReleaseMilestoneStore, candidate: ReleaseMilestone): Promise<void> {
  for (const key of await store.names()) {
    if (key === candidate.name) continue;
    if (key.toLowerCase() === candidate.name.toLowerCase()) {
      throw new ReleaseMilestoneError("milestone_invalid", "Milestone name collides with an existing case variant.", "Read the original milestone and choose a different lowercase name for a new release.");
    }
    const previous = parseReleaseMilestone(await store.read(key));
    if (Date.parse(candidate.capturedAt) <= Date.parse(previous.capturedAt)) {
      throw new ReleaseMilestoneError("milestone_invalid", "Milestone capture time must advance beyond every existing release.", "Correct the capture clock or obtain a newer backend snapshot, then retry with the new name.");
    }
  }
}

/** Serialize directory publications without stealing another writer's lock. */
async function lockPublication(directory: string): Promise<string> {
  const lock = join(directory, ".writer-lock");
  for (let attempt = 0; ; attempt++) {
    try { await mkdir(lock); return lock; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST" || attempt === 200) throw error;
      await new Promise<void>((resolve) => { setTimeout(resolve, 10); });
    }
  }
}

/** Freeze a named release, refusing attempts to change its existing membership. */
export async function createReleaseMilestone(store: ReleaseMilestoneStore, name: string, snapshot: TrackerReleaseSnapshot, query = "*"): Promise<ReleaseMilestone> {
  checkName(name);
  if (name !== name.toLowerCase()) throw new ReleaseMilestoneError("milestone_invalid", "New milestone names must be portable across filesystems.", "Use a lowercase milestone name; case variants are not separate releases.");
  const items = JSON.parse(JSON.stringify(selectItems(snapshot.items, query).map(renderItem))) as PmItem[];
  const eligible = new Set(snapshot.doneItemIds === undefined
    ? doneIds(snapshot.items, resolveRuntimeStatusRegistry(SETTINGS_DEFAULTS.schema))
    : publicationIds(snapshot.doneItemIds, snapshot.items));
  const payload = { schema: 2 as const, name, query, capturedAt: snapshot.capturedAt, items, doneItemIds: items.filter((item) => eligible.has(item.id!)).map((item) => item.id!) };
  const candidate = parseReleaseMilestone({ ...payload, fingerprint: fingerprint(payload) });
  const existing = await store.read(name);
  if (existing === undefined) {
    await assertCaptureOrder(store, candidate);
    if (await store.publish(name, candidate)) return candidate;
  }
  const original = parseReleaseMilestone(await store.read(name));
  if (original.name !== name && original.name.toLowerCase() === name.toLowerCase()) {
    throw new ReleaseMilestoneError("milestone_invalid", "Milestone name collides with an existing case variant.", "Read the original milestone and choose a different lowercase name for a new release.");
  }
  if (original.name !== name || canonical(original.items.map((item) => item.id).sort()) !== canonical(candidate.items.map((item) => item.id).sort())) {
    throw new ReleaseMilestoneError("milestone_membership_changed", "Named release milestone membership is immutable.", "Keep the existing release and create a new milestone name for the changed membership.");
  }
  return original;
}

/** Read all named boundaries, verifying identities instead of trusting backend rows. */
export async function readReleaseMilestones(store: ReleaseMilestoneStore): Promise<ReleaseMilestone[]> {
  const names = await store.names();
  if (names.length === 0) throw new ReleaseMilestoneError("milestone_missing", "No tracker release milestones exist.", "Run pm changelog milestone create <name> before generating with --milestones.");
  return Promise.all(names.map(async (name) => {
    checkName(name);
    const milestone = parseReleaseMilestone(await store.read(name));
    if (milestone.name !== name) throw new ReleaseMilestoneError("milestone_invalid", "Milestone name does not match its backend key.", "Recover the original named snapshot from the backend.");
    return milestone;
  }));
}

/** Exact owning boundary and original row of an item's first published claim. */
export interface TrackerReleaseClaim {
  readonly milestone: ReleaseMilestone;
  readonly item: PmItem;
}

/** Verify the entire catalog and select first publication independently of names or input order. */
export function resolveTrackerReleaseLedger(milestones: readonly ReleaseMilestone[], _registry?: RuntimeStatusRegistry): {
  ordered: ReleaseMilestone[]; claims: ReadonlyMap<string, TrackerReleaseClaim>; omittedNonChanges: ReadonlyMap<string, PmItem>;
} {
  const ordered = milestones.map(parseReleaseMilestone).sort((a, b) => Date.parse(a.capturedAt) - Date.parse(b.capturedAt) || compareCodeUnits(a.name, b.name));
  if (new Set(ordered.map((milestone) => milestone.name.toLowerCase())).size !== ordered.length) {
    throw new ReleaseMilestoneError("milestone_invalid", "Duplicate named release boundaries.", "Pass each immutable release milestone once.");
  }
  if (new Set(ordered.map((milestone) => Date.parse(milestone.capturedAt))).size !== ordered.length) {
    throw new ReleaseMilestoneError("milestone_invalid", "Milestone capture order is ambiguous.", "Use verified snapshots with distinct capture instants; do not infer order from milestone names.");
  }
  const claims = new Map<string, TrackerReleaseClaim>();
  const omittedNonChanges = new Map<string, PmItem>();
  for (const milestone of ordered) {
    // Schema 1 was released with SDK-default status meaning; never reinterpret it using current custom roles.
    const eligible = new Set(milestone.schema === 2 ? milestone.doneItemIds : doneIds(milestone.items, resolveRuntimeStatusRegistry(SETTINGS_DEFAULTS.schema), true));
    const context = { statusSelection: new Map(milestone.items.map((item) => [item.id!, eligible.has(item.id!)])) };
    // Rendering is the publication oracle. Merely appearing in a done-role capture owns nothing.
    const published = new Set(sourceReleaseSections({ items: [...milestone.items], ...context }).flatMap(section => section.items.map(item => item.id!)));
    for (const item of milestone.items) {
      if (published.has(item.id!) && !claims.has(item.id!)) claims.set(item.id!, { milestone, item });
      if (eligible.has(item.id!) && isNonChangeClosure(item, context) && !omittedNonChanges.has(item.id!)) omittedNonChanges.set(item.id!, item);
    }
  }
  return { ordered, claims, omittedNonChanges };
}

/** Attribute each item to its first published claim, preserving the frozen row.
 * Omitted, active, blocked and canceled captures never reserve membership. Later edits,
 * reopenings and recaptures cannot rewrite an earlier published claim. */
export function resolveTrackerReleaseHistory(milestones: readonly ReleaseMilestone[], currentItems: readonly PmItem[], registry: RuntimeStatusRegistry = resolveRuntimeStatusRegistry(SETTINGS_DEFAULTS.schema)): {
  items: PmItem[]; releaseWindows: ChangelogReleaseWindow[]; releaseMembership: ReadonlyMap<string, string>; statusSelection: ReadonlyMap<string, boolean>; statusRegistry: RuntimeStatusRegistry; omittedNonChangeIds: ReadonlySet<string>;
} {
  const { ordered, claims, omittedNonChanges } = resolveTrackerReleaseLedger(milestones, registry);
  const membership = new Map<string, string>();
  const items: PmItem[] = [];
  const windows: ChangelogReleaseWindow[] = [];
  const statusSelection = new Map<string, boolean>();
  for (const milestone of ordered) {
    const heading = `${milestone.name} - ${new Date(milestone.capturedAt).toISOString().slice(0, 10)}`;
    windows.unshift({ heading, releaseTag: milestone.name, trackerMilestone: true, until: milestone.capturedAt });
    for (const frozen of milestone.items) {
      if (claims.get(frozen.id!)?.milestone !== milestone) continue;
      const item: PairingItem = { ...frozen, release: undefined, metadata: { ...frozen.metadata, release: undefined },
        [frozenPairingSource]: { rows: milestone.items, original: frozen } };
      items.push(item);
      membership.set(frozen.id!, heading);
      statusSelection.set(frozen.id!, true);
    }
  }
  for (const item of currentItems) {
    if (!item.id || membership.has(item.id)) continue;
    items.push({ ...item, release: undefined, metadata: { ...item.metadata, release: undefined } });
    membership.set(item.id, "Unreleased");
    statusSelection.set(item.id, doneIds([item], registry).length > 0);
  }
  // Keep omitted-only diagnostic rows compatible without granting them membership or hiding live work.
  for (const [id, item] of omittedNonChanges) if (!statusSelection.has(id)) {
    items.push(item);
    statusSelection.set(id, true);
  }
  return { items, releaseWindows: [{ heading: "Unreleased" }, ...windows], releaseMembership: membership, statusSelection, statusRegistry: registry, omittedNonChangeIds: new Set(omittedNonChanges.keys()) };
}

/** Fail closed on options that would replace or reinterpret frozen boundaries. */
export function assertTrackerMilestoneOptions(conflicts: readonly unknown[]): void {
  if (conflicts.some(Boolean)) throw new ReleaseMilestoneError("milestone_options", "Tracker milestones cannot be combined with git, date-window, version, metadata-grouping, body-preview or external pm source options.", "Use --milestones on its own; use a separate invocation for tag-based generation.");
}

/** Capture a certified full tracker read through the pinned public SDK, without git. */
export async function readTrackerReleaseSnapshot(pmRoot: string): Promise<TrackerReleaseSnapshot> {
  const result = await listAllComplete({ includeBody: false }, { pmRoot });
  const registry = resolveRuntimeStatusRegistry((await readSettings(pmRoot)).schema);
  const items = result.items.map(renderItem);
  return { capturedAt: new Date().toISOString(), items, doneItemIds: doneIds(items, registry) };
}

/** Read committed bytes without converting missing records into empty releases. */
async function readMilestoneBytes(directory: string, name: string): Promise<Buffer | undefined> {
  checkName(name);
  try { return await readFile(join(directory, `${name}.json`)); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new ReleaseMilestoneError("milestone_storage", "Cannot read release milestone storage.", "Check storage access and recover valid JSON records before retrying.");
  }
}

/** Parse committed bytes with the same storage diagnostic as an unreadable file. */
function decodeMilestoneBytes(bytes: Buffer): unknown {
  try { return JSON.parse(bytes.toString("utf8")); }
  catch {
    throw new ReleaseMilestoneError("milestone_storage", "Cannot read release milestone storage.", "Check storage access and recover valid JSON records before retrying.");
  }
}

/** Filesystem implementation with atomic no-replace publication for concurrent writers. */
export class DirectoryReleaseMilestoneStore implements ReleaseMilestoneStore {
  /** Tracker-relative release records resolved against the supplied root. */
  readonly directory: string;
  /** Scope release records to a tracker-owned, portable directory. */
  constructor(pmRoot: string) { this.directory = join(pmRoot, "changelog", "milestones"); }
  /** Flush file data before no-replace publication, then flush the directory entry. */
  async publish(name: string, milestone: ReleaseMilestone): Promise<boolean> {
    checkName(name);
    const temporary = join(this.directory, `.${randomUUID()}.tmp`);
    let linked = false;
    try {
      await mkdir(this.directory, { recursive: true });
      const lock = await lockPublication(this.directory);
      return await withTeardown(async () => {
        if (await this.read(name) !== undefined) return false;
        await assertCaptureOrder(this, milestone);
        const handle = await open(temporary, "wx");
        return withTeardown(async () => {
          await withTeardown(async () => {
            await handle.writeFile(JSON.stringify(milestone) + "\n");
            await handle.sync();
          }, () => handle.close());
          try { await link(temporary, join(this.directory, `${name}.json`)); }
          catch (error) {
            if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
            throw error;
          }
          linked = true;
          if (process.platform !== "win32") {
            const directory = await open(this.directory, "r");
            await withTeardown(() => directory.sync(), () => directory.close());
          }
          return true;
        }, () => unlink(temporary));
      }, () => rmdir(lock));
    } catch (error) {
      if (error instanceof ReleaseMilestoneError) throw error;
      if (linked) {
        throw new ReleaseMilestoneError("milestone_storage", "Release milestone was linked, but publication did not finish.",
          "Read the existing milestone before retrying. Wait for active writers and inspect any abandoned .writer-lock.");
      }
      throw new ReleaseMilestoneError("milestone_storage", "Cannot publish release milestone storage.", "Wait for active writers and inspect any abandoned .writer-lock; use writable storage supporting atomic hard links or a transactional SDK store adapter.");
    }
  }

  /** Load one snapshot without converting missing records into empty releases. */
  async read(name: string): Promise<unknown | undefined> {
    const bytes = await readMilestoneBytes(this.directory, name);
    return bytes === undefined ? undefined : decodeMilestoneBytes(bytes);
  }

  /** Enumerate committed JSON records; incomplete temporary files are invisible. */
  async names(): Promise<string[]> {
    try { return (await readdir(this.directory)).filter((name) => name.endsWith(".json")).map((name) => name.slice(0, -5)).sort(); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw new ReleaseMilestoneError("milestone_storage", "Cannot list release milestone storage.", "Check tracker storage access before retrying.");
    }
  }
}

/** Retain only the last directory's verified catalog, never mutable tracker annotations. */
let directoryCorrectionLedger: {
  directory: string;
  rows: { name: string; bytes: Buffer }[];
  catalog: ReturnType<typeof resolveTrackerReleaseLedger>;
} | undefined;

/** Reuse one verified first-claim index only while every named source remains byte-identical. */
export async function readDirectoryCorrectionClaim(pmRoot: string, release: string, id: string): Promise<{ fingerprint: string; title: string } | undefined> {
  const store = new DirectoryReleaseMilestoneStore(pmRoot);
  const { directory } = store;
  const requested = await readMilestoneBytes(directory, release);
  if (requested === undefined) return undefined;
  const names = await store.names();
  const rows = await Promise.all(names.map(async name => {
    const bytes = name === release ? requested : await readMilestoneBytes(directory, name);
    if (bytes === undefined) throw new ReleaseMilestoneError("milestone_invalid", "A named milestone disappeared during the catalog read.", "Read the complete milestone catalog again before correcting a claim.");
    return { name, bytes };
  }));
  const previous = directoryCorrectionLedger;
  const catalog = previous?.directory === directory && rows.length === previous.rows.length
    && rows.every(({ name, bytes }, index) => {
      const old = previous.rows[index];
      return name === old.name && bytes.equals(old.bytes);
    })
    ? previous.catalog
    : resolveTrackerReleaseLedger(rows.map(({ name, bytes }) => {
      const milestone = parseReleaseMilestone(decodeMilestoneBytes(bytes));
      if (milestone.name !== name) throw new ReleaseMilestoneError("milestone_invalid", "Milestone name does not match its backend key.", "Recover the original named snapshot from the backend.");
      return milestone;
    }));
  directoryCorrectionLedger = { directory, rows, catalog };
  const claim = catalog.claims.get(id);
  if (claim?.milestone.name === release) return { fingerprint: claim.milestone.fingerprint, title: claim.item.title };
  return undefined;
}
