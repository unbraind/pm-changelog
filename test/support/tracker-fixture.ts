import { installBuiltExtension } from "./installed-extension.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { listAllComplete, runCreate, runInit, schemaAddStatus } from "@unbrained/pm-cli/sdk";

/** Initialize a real test tracker without changing developer or agent configuration. */
export async function initTrackerFixture(name: string | undefined, root: string): Promise<void> {
  await runInit(name, { path: root }, { defaults: true, agentGuidance: "skip" });
}

/** Create an owned temporary tracker and register its cleanup with the test. */
export async function trackerFixture(t: { after(fn: () => void): void }, prefix: string, name: string | undefined) {
  const cwd = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const root = join(cwd, ".agents/pm");
  await initTrackerFixture(name, root);
  return { cwd, root };
}

/** Write a native fixture item in progressive mode with explicit supplied fields. */
export function createFixtureItem(options: Omit<Parameters<typeof runCreate>[0], "createMode">, context: Parameters<typeof runCreate>[1]) {
  return runCreate({ ...options, createMode: "progressive" }, context);
}

/** Store a declared facet fixture without letting tracker defaults fill context fields. */
export function createFacetFixture(
  root: string, author: string, item: { title: string; id?: string; release?: string; completedAt?: string }, facets: unknown,
  closeReason = "Delivered",
) {
  return createFixtureItem({
    ...item, type: "Feature", status: "closed", closeReason,
    field: [`change_facets=${JSON.stringify(facets)}`],
    unset: ["parent", "goal", "objective", "sprint", "assignee", "reviewer"],
  }, { path: root, author });
}

/** Expose draft and done statuses for fixtures that change the runtime schema. */
export async function declareFixtureStatuses(
  root: string, draft: string, done: string,
): Promise<void> {
  await schemaAddStatus(draft, { role: ["active"] }, { pmRoot: root });
  await schemaAddStatus(done, { role: ["terminal", "terminal_done"] }, { pmRoot: root });
}

/** Store the live counterpart of a legacy published claim for a correction fixture. */
export function createLegacyClaimFixture(root: string, author: string, id: string, title: string) {
  return createFixtureItem({
    id, title, type: "Feature", status: "closed", closeReason: "Delivered",
    unset: ["parent", "goal", "objective", "sprint", "release"],
  }, { path: root, author });
}

/** Prepare an owned plain-directory tracker with the production extension. */
export async function installedReportTracker(t: Parameters<typeof trackerFixture>[0], prefix: string, name: string) {
  const fixture = await trackerFixture(t, prefix, name);
  installBuiltExtension(fixture.root);
  return fixture;
}

/** Preserve every item field when checking that a report did not mutate its tracker. */
export async function trackerRowsWithBodies(pmRoot: string) {
  return (await listAllComplete({ includeBody: true }, { pmRoot })).items;
}

/** Attach the built extension to an already owned fixture directory. */
export async function initializeInstalledReportTracker(cwd: string, name: string): Promise<string> {
  const root = join(cwd, ".agents/pm");
  await initTrackerFixture(name, root);
  installBuiltExtension(root);
  return root;
}
