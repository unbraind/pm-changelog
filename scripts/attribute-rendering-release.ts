import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { readPublicationState, resolveRenderingReleaseBoundary } from "./rendering-release-boundary.ts";
import type { PmItem } from "../src/types.ts";
import type { PublicationState } from "./rendering-release-boundary.ts";
import { listAllComplete, resolveCompletionTimestamp, readSettings, resolveRuntimeStatusRegistry, runUpdate } from "@unbrained/pm-cli/sdk";
import { getStringField } from "../src/generator.ts";
import { isDoneStatus, isNonChangeClosure, needsNeutralClosure } from "../src/closure-policy.ts";
import { parseContractRelease } from "../src/contract-versions.ts";
import { isMainInvocation } from "./main-invocation.ts";

/** Match both native and legacy rendering declarations against the frozen item. */
export function matchesFrozenRenderingDeclaration(item: PmItem, frozen: PmItem): boolean {
  const live = item.metadata ?? {}, captured = frozen.metadata ?? {};
  const declarations = [item.change_facets, item.contract_change, live.change_facets, live.contract_change];
  const baseline = [frozen.change_facets, frozen.contract_change, captured.change_facets, captured.contract_change];
  if (!isDeepStrictEqual(declarations, baseline)) return false;
  const sourceBacked = [frozen.change_facets, captured.change_facets].some((value) =>
    Array.isArray(value) && value.some((facet: unknown) =>
      typeof facet === "object" && facet !== null && (facet as { source?: unknown }).source === "close_reason"));
  return !sourceBacked || item.close_reason === frozen.close_reason;
}

/** Attribute delivered rendering declarations only once a release version is
 * explicitly selected. The release PR commits the native items and histories. */
export async function attributeRenderingRelease(pmRoot: string, deliveryVersion: string, options: { cwd: string; preparedFrom: string; publication: PublicationState; log?: (item: string, reason: string) => void } = { cwd: process.cwd(), preparedFrom: "", publication: { state: "unknown" } }): Promise<string[]> {
  const release = parseContractRelease(deliveryVersion);
  assert.ok(release, "A selected stable delivery version is required before tracker attribution");
  const items = (await listAllComplete({}, { pmRoot })).items;
  const context = { statusRegistry: resolveRuntimeStatusRegistry((await readSettings(pmRoot)).schema) };
  const eligible = items.filter((item) => item.tags?.includes("rendering-change") && isDoneStatus(item, context) && !isNonChangeClosure(item, context) && !needsNeutralClosure(item, context)
    && getStringField(item, "release") === undefined);
  const changed: string[] = [];
  let boundaryReason = "release_boundary_unavailable";
  const boundary = await resolveRenderingReleaseBoundary(options.cwd, pmRoot, release, options.preparedFrom, options.publication, (reason) => { boundaryReason = reason; });
  const log = options.log ?? ((item: string, reason: string) => console.error(JSON.stringify({ item, reason })));
  if (!boundary) {
    if (eligible.length === 0) return changed;
    for (const item of eligible) log(item.id, boundaryReason);
    throw new Error(`Rendering release attribution refused: ${boundaryReason}`);
  }
  // The boundary is a whole-second commit time, so completions before the end of that recorded second are accepted.
  for (const item of eligible) {
    const frozen = boundary.items.get(item.id);
    const completion = resolveCompletionTimestamp({ completed_at: item.completed_at, closed_at: item.closed_at });
    const original = frozen && resolveCompletionTimestamp({ completed_at: frozen.completed_at, closed_at: frozen.closed_at });
    const time = completion.resolved ? Date.parse(completion.timestamp) : NaN;
    // Each row must prove delivery under its own registry; a status rename does
    // not invalidate that proof or let later role changes rewrite the snapshot.
    if (!frozen || !isDoneStatus(frozen, boundary.context) || isNonChangeClosure(frozen, boundary.context) || needsNeutralClosure(frozen, boundary.context)
      || !frozen.tags?.includes("rendering-change")
      || (getStringField(frozen, "release") !== undefined && getStringField(frozen, "release") !== release)
      || !original?.resolved || !Number.isFinite(time) || time >= boundary.timestamp + 1000 || time !== Date.parse(original.timestamp)
      || !matchesFrozenRenderingDeclaration(item, frozen)) {
      log(item.id, "completion_or_declaration_not_proved_before_release_commit");
      continue;
    }
    await runUpdate(item.id, { release }, { path: pmRoot });
    changed.push(item.id);
  }
  return changed;
}

if (isMainInvocation(process.argv, import.meta.url)) {
  const cwd = process.cwd(), version = process.argv[2] ?? "";
  const name: unknown = JSON.parse(readFileSync(resolve(cwd, "package.json"), "utf8")).name;
  assert.equal(typeof name, "string");
  assert.ok(parseContractRelease(version), "A selected stable delivery version is required before tracker attribution");
  const publication = await readPublicationState(String(name), version);
  console.log(JSON.stringify({ attributed: await attributeRenderingRelease(resolve(cwd, ".agents/pm"), version,
    { cwd, preparedFrom: process.argv[3] ?? "", publication }) }));
}
