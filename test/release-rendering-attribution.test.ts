import { releaseTrackerFixture, writeReleaseManifest, commitReleaseTracker } from "./support/release-tracker.ts";
import { trackerFixture, initTrackerFixture } from "./support/tracker-fixture.ts";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readPublicationState } from "../scripts/rendering-release-boundary.ts";
import { execFileSync } from "node:child_process";
import { childEnvironment } from "./support/child-environment.ts";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { listAllComplete, runCreate, runUpdate, schemaAddField } from "@unbrained/pm-cli/sdk";
import { attributeRenderingRelease, matchesFrozenRenderingDeclaration } from "../scripts/attribute-rendering-release.ts";
import type { PmItem } from "../src/types.ts";
import { createChangelog } from "../src/generator.ts";
import { fixtureEnvironment, initGitFixture } from "./git-fixture.ts";
import { buildConsumerUpgrades } from "../src/consumer-upgrades.ts";
import { runCommand, scaledBudget } from "../scripts/acceptance-process.ts";

test("the measured release attribution entry point proves a release before writing native history", async (t) => {
  const { coverageGate } = JSON.parse(readFileSync("package.json", "utf8")) as { coverageGate: { sources: string[] } };
  assert.ok(coverageGate.sources.includes("scripts/attribute-rendering-release.ts"), "coverage gate must measure release attribution");
  const { cwd, pmRoot } = await releaseTrackerFixture(t, "pm-release-attribution-cli-");
  writeReleaseManifest(cwd);
  await runCreate({
    id: "release-cli", title: "Delivered rendering change", type: "Task", status: "closed",
    tags: "rendering-change", completedAt: "2026-11-01T00:00:00Z", closeReason: "Implemented", createMode: "progressive",
  }, { path: pmRoot });
  commitReleaseTracker(cwd, "2026-11-02T00:00:00Z", "Release attribution fixture");
  const server = createServer((request, response) => {
    if (request.url === "/fixture") {
      response.end(JSON.stringify({ name: "fixture", time: {}, versions: {} }));
    } else {
      response.writeHead(404).end();
    }
  });
  t.after(() => { server.closeAllConnections(); server.close(); });
  await new Promise<void>((ready) => { server.listen(0, "127.0.0.1", ready); });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const preload = join(cwd, "registry.mjs");
  writeFileSync(preload, `
const fetchRegistry = globalThis.fetch;
globalThis.fetch = (input, options) => {
  const url = new URL(input);
  if (url.origin !== "https://registry.npmjs.org") throw new Error("Unexpected fixture request");
  return fetchRegistry(${JSON.stringify(`http://127.0.0.1:${address.port}`)} + url.pathname, options);
};
`);
  /** Launch the package script with a loopback registry and the native test tracker. */
  const run = (...args: string[]) => runCommand(process.execPath, [
    "--import", pathToFileURL(preload).href, resolve("scripts/attribute-rendering-release.ts"), ...args,
  ], { cwd, env: fixtureEnvironment(), timeoutMs: scaledBudget(20_000) });
  const history = join(pmRoot, "history/release-cli.jsonl");
  const before = readFileSync(history);
  const noVersion = await run();
  assert.equal(noVersion.status, 1, noVersion.stderr);
  assert.match(noVersion.stderr, /selected stable delivery version/);
  const noCommit = await run("2.0.0");
  assert.equal(noCommit.status, 1, noCommit.stderr);
  assert.match(noCommit.stderr, /release_decision_base_missing/);
  assert.deepEqual(readFileSync(history), before);
  const delivered = await run("2.0.0", "HEAD");
  assert.equal(delivered.status, 0, delivered.stderr);
  assert.deepEqual(JSON.parse(delivered.stdout), { attributed: ["release-cli"] });
  assert.deepEqual(readFileSync(history).subarray(0, before.length), before);
  assert.equal((await listAllComplete({}, { pmRoot })).items[0].release, "2.0.0");
});

test("frozen attribution compares legacy metadata and refuses changed source-backed wording", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "pm-legacy-rendering-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const location = join(cwd, "frozen.json");
  writeFileSync(location, JSON.stringify({
    id: "legacy", title: "Native legacy fixture", status: "closed", close_reason: "Implemented",
    metadata: { change_facets: [null, { source: "close_reason" }], contract_change: { api: "original" } },
  }));
  const frozen = JSON.parse(readFileSync(location, "utf8")) as PmItem;
  assert.equal(matchesFrozenRenderingDeclaration(frozen, frozen), true);
  assert.equal(matchesFrozenRenderingDeclaration({ ...frozen, close_reason: "Changed" }, frozen), false);
  assert.equal(matchesFrozenRenderingDeclaration({ ...frozen, metadata: { ...frozen.metadata, contract_change: { api: "changed" } } }, frozen), false);
  assert.equal(matchesFrozenRenderingDeclaration({ ...frozen, metadata: undefined }, frozen), false);
});

test("frozen attribution requires live completion and a matching frozen release and tag", async (t) => {
  const { cwd, pmRoot } = await releaseTrackerFixture(t, "pm-rendering-qualified-");
  writeReleaseManifest(cwd);
  for (const [id, tags, release] of [
    ["release-match", "rendering-change", "2.0.0"], ["release-mismatch", "rendering-change", "1.0.0"],
    ["release-no-tag", "", undefined], ["release-no-time", "rendering-change", undefined],
  ] as const) {
    await runCreate({
      id, title: `Delivered ${id}`, type: "Task", status: "closed", createMode: "progressive",
      completedAt: "2026-11-01T00:00:00Z", closeReason: "Implemented", tags, release,
    }, { path: pmRoot });
  }
  commitReleaseTracker(cwd, "2026-11-02T00:00:00Z", "Frozen qualification fixture");
  for (const id of ["release-match", "release-mismatch"]) await runUpdate(id, { unset: ["release"] }, { path: pmRoot });
  await runUpdate("release-no-tag", { addTags: ["rendering-change"] }, { path: pmRoot });
  const untimed = join(pmRoot, "tasks", "release-no-time.toon");
  const original = readFileSync(untimed, "utf8");
  const withoutTime = original.replace(/^(?:completed_at|closed_at):[^\r\n]*\r?\n/gm, "");
  assert.notEqual(withoutTime, original);
  writeFileSync(untimed, withoutTime);
  const skipped: string[] = [];
  assert.deepEqual(await attributeRenderingRelease(pmRoot, "2.0.0", {
    cwd, preparedFrom: "HEAD", publication: { state: "unpublished" }, log: (id) => { skipped.push(id); },
  }), ["release-match"]);
  assert.deepEqual(skipped.sort(), ["release-mismatch", "release-no-tag", "release-no-time"]);
});

test("selected release attributes only delivered pending rendering actions with native history", async (t) => {
  const { cwd, root: pmRoot } = await trackerFixture(t, "pm-rendering-release-", "release");
  await schemaAddField("change_facets", { type: "array" }, { pmRoot });
  initGitFixture(cwd);
  writeReleaseManifest(cwd);
  // The earlier draft contains readable tracker configuration but no delivered items.
  execFileSync("git", ["add", "package.json", ".agents/pm"], { cwd, env: fixtureEnvironment() });
  execFileSync("git", ["-c", "user.name=unbrained", "-c", "user.email=1153461+unbraind@users.noreply.github.com", "commit", "-m", "Unpublished draft version"], { cwd, env: fixtureEnvironment(), stdio: "pipe" });
  for (const [id, status, release, tags] of [["release-pending", "closed", undefined, "rendering-change"], ["release-active", "in_progress", undefined, "rendering-change"], ["release-existing", "closed", "1.0.0", "rendering-change"], ["release-untagged", "closed", undefined, ""]]) {
    await runCreate({ id, status, release, tags, title: `Delivered ${id}`, type: "Task", createMode: "progressive", ...{ changeFacets: JSON.stringify([{ audience: "operator", text: "Regenerate once", breaking: true, upgrade_actions: [{ id: "regenerate-once", title: "Regenerate once", requires: [] }] }]) }, completedAt: status === "closed" ? "2026-11-01T00:00:00Z" : undefined, closeReason: status === "closed" ? "Implemented the change" : undefined }, { path: pmRoot });
  }
  execFileSync("git", ["add", "package.json", ".agents/pm"], { cwd, env: fixtureEnvironment() });
  execFileSync("git", ["-c", "user.name=unbrained", "-c", "user.email=1153461+unbraind@users.noreply.github.com", "commit", "-m", "Prepare pending window"], { cwd, env: fixtureEnvironment(), stdio: "pipe" });
  const preparedFrom = execFileSync("git", ["rev-parse", "HEAD"], { cwd, env: fixtureEnvironment(), encoding: "utf8" }).trim();
  const options = { cwd, preparedFrom, publication: { state: "unpublished" as const } };
  const history = join(pmRoot, "history/release-pending.jsonl");
  const before = readFileSync(history);
  await assert.rejects(() => attributeRenderingRelease(pmRoot, ""), /selected stable delivery version/);
  assert.deepEqual(await attributeRenderingRelease(pmRoot, "2.0.0", options), ["release-pending"]);
  const after = readFileSync(history);
  assert.ok(after.subarray(0, before.length).equals(before));
  assert.ok(after.length > before.length);
  assert.deepEqual(await attributeRenderingRelease(pmRoot, "2.0.0", options), []);
  assert.deepEqual(readFileSync(history), after);
  const rows = (await listAllComplete({}, { pmRoot })).items;
  assert.equal(rows.find((item) => item.id === "release-pending")!.release, "2.0.0");
  assert.ok(Array.isArray(rows.find((item) => item.id === "release-pending")!.change_facets));
  assert.equal(rows.find((item) => item.id === "release-active")!.release, undefined);
  const workflow = readFileSync(resolve('.github/workflows/release.yml'), 'utf8');
  assert.match(workflow, /prepare-script: release:prepare/u);
  assert.ok(workflow.includes('release-files: .agents/pm'));
});

test("blank legacy releases remain unpublished in real tracker projections with metadata fallback", async (t) => {
  const { cwd, root: pmRoot } = await trackerFixture(t, "pm-blank-release-", "release");
  await runCreate({ id: "release-item", title: "Delivered release change", type: "Task", status: "closed", closeReason: "Implemented change", createMode: "progressive" }, { path: pmRoot });
  const item = (await listAllComplete({}, { pmRoot })).items[0]!;
  const change_facets = [{ audience: "operator" as const, text: "Regenerate once", breaking: true as const, upgrade_actions: [{ id: "regenerate", title: "Regenerate once", requires: [] }] }];
  for (const release of [undefined, "", " ", "\t\r\n", "\u2003"]) {
    assert.doesNotThrow(() => {
      const report = buildConsumerUpgrades({ audience: "operator", from: "1.0.0", to: "2.0.0", items: [{ ...item, release, change_facets }] });
      assert.equal(report.action_count, 0);
    });
    const fallback = buildConsumerUpgrades({ audience: "operator", from: "1.0.0", to: "2.0.0", items: [{ ...item, release, metadata: { release: " 2.0.0 " }, change_facets }] });
    assert.equal(fallback.action_count, 1);
  }
});


test("published recovery freezes the prepared item set and published section after later closures", async (t) => {
  const { cwd, pmRoot } = await releaseTrackerFixture(t, "pm-published-recovery-");
  await runCreate({ id: "release-original", title: "Delivered original change", type: "Task", status: "closed", release: "2.0.0", tags: "rendering-change", completedAt: "2026-11-01T00:00:00Z", closeReason: "Implemented original", createMode: "progressive" }, { path: pmRoot });
  writeReleaseManifest(cwd);
  /** Commit native fixture state with explicit release preparation dates. */
  const commit = (date: string): string => {
    const env = { ...fixtureEnvironment(), GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date };
  commitReleaseTracker(cwd, date, "Release fixture state");
    return execFileSync("git", ["rev-parse", "HEAD"], { cwd, env: childEnvironment(env), encoding: "utf8" }).trim();
  };
  const prepared = commit("2026-11-02T00:00:00Z");
  const before = createChangelog({ items: (await listAllComplete({}, { pmRoot })).items, groupBy: "release" }).markdown;
  for (const [id, completedAt] of [["release-later", "2026-11-03T00:00:00Z"], ["release-backdated", "2026-11-01T00:00:00Z"]]) {
    await runCreate({ id, title: `Delivered ${id}`, type: "Task", status: "closed", tags: "rendering-change", completedAt, closeReason: "Implemented later change", createMode: "progressive" }, { path: pmRoot });
  }
  const recovery = commit("2026-11-04T00:00:00Z"), skipped: string[] = [];
  assert.deepEqual(await attributeRenderingRelease(pmRoot, "2.0.0", { cwd, preparedFrom: recovery, publication: { state: "published", gitHead: prepared }, log: (id) => { skipped.push(id); } }), []);
  const rows = (await listAllComplete({}, { pmRoot })).items;
  for (const id of ["release-later", "release-backdated"]) {
    assert.equal(rows.find((item) => item.id === id)!.release, undefined);
    assert.ok(skipped.includes(id));
  }
  const after = createChangelog({ items: rows, groupBy: "release" }).markdown;
  assert.equal(after.slice(after.indexOf("## 2.0.0")), before.slice(before.indexOf("## 2.0.0")));
  assert.match(after, /## Unreleased/);
});

test("frozen delivery facts reject relabelled non-changes and later edits while allowing implemented items", async (t) => {
  const { cwd, pmRoot } = await releaseTrackerFixture(t, "pm-frozen-delivery-");
  await schemaAddField("change_facets", { type: "array" }, { pmRoot });
  await schemaAddField("contract_change", { type: "object" }, { pmRoot });
  const ids = ["release-frozen-implemented", "release-frozen-duplicate", "release-frozen-resolution", "release-frozen-active", "release-frozen-canceled", "release-frozen-completion", "release-frozen-facets", "release-frozen-contract"];
  for (const id of ids) {
    const status = id === "release-frozen-active" ? "in_progress" : id === "release-frozen-canceled" ? "canceled" : "closed";
    await runCreate({ id, title: `Delivered ${id}`, type: "Task", status, tags: "rendering-change", createMode: "progressive",
      completedAt: status === "closed" ? "2026-11-01T00:00:00Z" : undefined,
      closeReason: id === "release-frozen-duplicate" ? "Duplicate" : status === "closed" ? "Implemented" : undefined,
      resolution: id === "release-frozen-resolution" ? "Not planned" : undefined,
      changeFacets: JSON.stringify([{ audience: "operator", text: "Original action", breaking: true, upgrade_actions: [{ id: "original", title: "Original", requires: [] }] }]),
      contractChange: JSON.stringify({ before: "Before", after: "After", migrate: "Original migration" }) }, { path: pmRoot });
  }
  writeReleaseManifest(cwd);
  const env = { ...fixtureEnvironment(), GIT_AUTHOR_DATE: "2026-11-03T00:00:00Z", GIT_COMMITTER_DATE: "2026-11-03T00:00:00Z" };
  commitReleaseTracker(cwd, "2026-11-03T00:00:00Z", "Frozen delivery fixture");
  const published = execFileSync("git", ["rev-parse", "HEAD"], { cwd, env: childEnvironment(env), encoding: "utf8" }).trim();
  await runUpdate("release-frozen-duplicate", { closeReason: "Implemented" }, { path: pmRoot });
  await runUpdate("release-frozen-resolution", { resolution: "Implemented" }, { path: pmRoot });
  for (const id of ["release-frozen-active", "release-frozen-canceled"]) await runUpdate(id, { status: "closed", force: id === "release-frozen-canceled", closeReason: "Implemented", completedAt: "2026-11-01T00:00:00Z" }, { path: pmRoot });
  await runUpdate("release-frozen-completion", { completedAt: "2026-11-02T00:00:00Z" }, { path: pmRoot });
  await runUpdate("release-frozen-facets", { changeFacets: JSON.stringify([{ audience: "operator", text: "Later action", breaking: true, upgrade_actions: [{ id: "later", title: "Later", requires: [] }] }]) }, { path: pmRoot });
  await runUpdate("release-frozen-contract", { contractChange: JSON.stringify({ before: "Before", after: "After", migrate: "Later migration" }) }, { path: pmRoot });
  const skipped: string[] = [];
  assert.deepEqual(await attributeRenderingRelease(pmRoot, "2.0.0", { cwd, preparedFrom: published, publication: { state: "published", gitHead: published }, log: (id) => { skipped.push(id); } }), ["release-frozen-implemented"]);
  const rows = (await listAllComplete({}, { pmRoot })).items;
  for (const id of ids) {
    assert.equal(rows.find((row) => row.id === id)!.release, id === "release-frozen-implemented" ? "2.0.0" : undefined, id);
    if (id !== "release-frozen-implemented") assert.ok(skipped.includes(id), `${id} must be logged`);
  }
});


test("neutral issue closures cannot publish live or frozen upgrade obligations; repaired issues still attribute", async (t) => {
  const { cwd, pmRoot } = await releaseTrackerFixture(t, "pm-neutral-rendering-");
  await schemaAddField("change_facets", { type: "array" }, { pmRoot });
  const neutral = "Closed on GitHub as completed on 2026-11-01";
  const repaired = "Fixed the generator output";
  const ids = ["release-neutral-unchanged", "release-neutral-live", "release-neutral-frozen", "release-neutral-implemented"];
  for (const id of ids) await runCreate({ id, title: `Rendering ${id}`, type: "Issue", status: "closed", tags: "rendering-change",
    closeReason: id === "release-neutral-live" || id === "release-neutral-implemented" ? repaired : neutral,
    completedAt: "2026-11-01T00:00:00Z", createMode: "progressive",
    changeFacets: JSON.stringify([{ audience: "operator", text: "Regenerate once", breaking: true, upgrade_actions: [{ id: `regenerate-${id}`, title: "Regenerate once", requires: [] }] }]) }, { path: pmRoot });
  writeReleaseManifest(cwd);
  const env = { ...fixtureEnvironment(), GIT_AUTHOR_DATE: "2026-11-03T00:00:00Z", GIT_COMMITTER_DATE: "2026-11-03T00:00:00Z" };
  commitReleaseTracker(cwd, "2026-11-03T00:00:00Z", "Frozen neutral and repaired issues");
  const published = execFileSync("git", ["rev-parse", "HEAD"], { cwd, env: childEnvironment(env), encoding: "utf8" }).trim();
  await runUpdate("release-neutral-live", { closeReason: neutral }, { path: pmRoot });
  await runUpdate("release-neutral-frozen", { closeReason: repaired }, { path: pmRoot });
  const before = (await listAllComplete({}, { pmRoot })).items;
  assert.match(createChangelog({ items: before, groupBy: "release" }).markdown, /### Closed/);
  const histories = ids.slice(0, 3).map((id) => readFileSync(join(pmRoot, `history/${id}.jsonl`)));
  assert.deepEqual(await attributeRenderingRelease(pmRoot, "2.0.0", { cwd, preparedFrom: published, publication: { state: "published", gitHead: published }, log: () => {} }), ["release-neutral-implemented"]);
  const rows = (await listAllComplete({}, { pmRoot })).items;
  for (const [index, id] of ids.entries()) {
    assert.equal(rows.find((row) => row.id === id)!.release, id === "release-neutral-implemented" ? "2.0.0" : undefined, id);
    if (index < 3) assert.deepEqual(readFileSync(join(pmRoot, `history/${id}.jsonl`)), histories[index]);
  }
  const report = buildConsumerUpgrades({ items: rows, audience: "operator", from: "1.0.0", to: "2.0.0" });
  assert.deepEqual(report.steps.map((step) => step.id), ["regenerate-release-neutral-implemented"]);
});

test("unproved release boundary refuses eligible candidates before any writes", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "pm-unproved-window-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const pmRoot = join(cwd, ".agents/pm"), skipped: string[] = [];
  await initTrackerFixture("release", pmRoot);
  await runCreate({ id: "release-unknown", title: "Delivered unknown change", type: "Task", status: "closed", tags: "rendering-change", completedAt: "2026-11-01T00:00:00Z", closeReason: "Implemented", createMode: "progressive" }, { path: pmRoot });
  await assert.rejects(() => attributeRenderingRelease(pmRoot, "2.0.0", { cwd, preparedFrom: "HEAD", publication: { state: "unknown" }, log: (id) => { skipped.push(id); } }), /Rendering release attribution refused: release_decision_base_unavailable/);
  assert.deepEqual(skipped, ["release-unknown"]);
  assert.equal((await listAllComplete({}, { pmRoot })).items[0].release, undefined);
  initGitFixture(cwd);
  writeFileSync(join(cwd, "package.json"), JSON.stringify({ name: "fixture", version: "1.0.0" }));
  execFileSync("git", ["add", "package.json", ".agents/pm"], { cwd, env: fixtureEnvironment() });
  execFileSync("git", ["-c", "user.name=unbrained", "-c", "user.email=1153461+unbraind@users.noreply.github.com", "commit", "-m", "Unknown publication fixture"], { cwd, env: fixtureEnvironment(), stdio: "pipe" });
  skipped.splice(0);
  const history = readFileSync(join(pmRoot, "history/release-unknown.jsonl"));
  for (const [preparedFrom, reason] of [["HEAD", "publication_state_unknown"], ["", "release_decision_base_missing"], ["missing-ref", "release_decision_base_unavailable"]]) {
    skipped.splice(0);
    await assert.rejects(() => attributeRenderingRelease(pmRoot, "2.0.0", { cwd, preparedFrom, publication: { state: "unknown" }, log: (id, loggedReason) => {
      skipped.push(id);
      assert.equal(loggedReason, reason);
    } }), new RegExp(`Rendering release attribution refused: ${reason}`));
    assert.deepEqual(skipped, ["release-unknown"]);
    assert.deepEqual(readFileSync(join(pmRoot, "history/release-unknown.jsonl")), history);
  }
  assert.deepEqual(skipped, ["release-unknown"]);
  assert.equal((await listAllComplete({}, { pmRoot })).items[0].release, undefined);

});



test("unproved release boundary succeeds without eligible delivered actions", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "pm-no-release-candidates-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const pmRoot = join(cwd, ".agents/pm"), logged: string[] = [];
  await initTrackerFixture("release", pmRoot);
  for (const [id, status, tags, release, closeReason] of [
    ["release-active", "in_progress", "rendering-change", undefined, undefined],
    ["release-untagged", "closed", "", undefined, "Implemented"],
    ["release-assigned", "closed", "rendering-change", "1.0.0", "Implemented"],
    ["release-nonchange", "closed", "rendering-change", undefined, "Duplicate of release-assigned"],
  ]) {
    await runCreate({ id, title: "No pending delivery", type: "Task", status, tags, release, closeReason, createMode: "progressive" }, { path: pmRoot });
  }
  await assert.doesNotReject(async () => {
    assert.deepEqual(await attributeRenderingRelease(pmRoot, "2.0.0", { cwd, preparedFrom: "HEAD", publication: { state: "unknown" }, log: (id) => { logged.push(id); } }), []);
  });
  assert.deepEqual(logged, []);
});

test("registry publication proof canonicalizes versions and never treats server errors as absence", async (t) => {
  const { coverageGate } = JSON.parse(readFileSync("package.json", "utf8")) as { coverageGate: { sources: string[] } };
  assert.ok(coverageGate.sources.includes("scripts/rendering-release-boundary.ts"), "coverage gate must measure the registry proof");
  let packument: { status: number; body: string } = { status: 200, body: JSON.stringify({ name: "fixture", time: {}, versions: {} }) };
  const accepts: (string | undefined)[] = [];
  const server = createServer((request, response) => {
    if (request.url === "/fixture") {
      accepts.push(request.headers.accept);
      response.writeHead(packument.status, { "content-type": "application/json" }); response.end(packument.body);
    }
    else if (request.url === "/fixture/2.0.0") { response.writeHead(200, { "content-type": "application/json" }); response.end(JSON.stringify({ version: "2.0.0", gitHead: "a".repeat(40) })); }
    else if (request.url === "/fixture/3.0.0") { response.writeHead(404); response.end(); }
    else if (request.url === "/fixture/5.0.0") { response.writeHead(200); response.end(JSON.stringify({ version: "5.0.0", gitHead: "HEAD" })); }
    else if (request.url === "/fixture/6.0.0") { response.writeHead(200); response.end(JSON.stringify({ version: "6.0.0" })); }
    else if (request.url === "/fixture/7.0.0") { response.writeHead(200); response.end("null"); }
    else { response.writeHead(503); response.end(); }
  });
  await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const registry = `http://127.0.0.1:${address.port}`;
  assert.deepEqual(await readPublicationState("fixture", "v2.0.0", registry), { state: "published", gitHead: "a".repeat(40) });
  assert.deepEqual(await readPublicationState("fixture", "3.0.0", registry), { state: "unpublished" });
  for (const fixture of [
    { status: 404, body: "{}" }, { status: 503, body: "{}" }, { status: 201, body: '{"time":{},"versions":{}}' },
    { status: 200, body: "{" }, { status: 200, body: "null" }, { status: 200, body: "[]" }, { status: 200, body: "{}" },
    // Named packuments, so the time and versions guards are what refuse these maps.
    { status: 200, body: '{"name":"fixture","time":[],"versions":{}}' }, { status: 200, body: '{"name":"fixture","time":{},"versions":null}' },
    { status: 200, body: JSON.stringify({ name: "fixture", time: { "3.0.0": "2026-11-01T00:00:00Z" }, versions: {} }) },
    { status: 200, body: JSON.stringify({ name: "fixture", time: {}, versions: { "3.0.0": { version: "3.0.0" } } }) },
    // Absence must come from the requested package's own packument.
    { status: 200, body: JSON.stringify({ time: {}, versions: {} }) },
    { status: 200, body: JSON.stringify({ name: "other-package", time: {}, versions: {} }) },
  ]) {
    packument = fixture;
    assert.deepEqual(await readPublicationState("fixture", "3.0.0", registry), { state: "unknown" }, fixture.body);
  }
  packument = { status: 200, body: JSON.stringify({ name: "fixture", time: { "2.0.0": "2026-11-01T00:00:00Z" }, versions: { "2.0.0": { version: "2.0.0" } } }) };
  assert.deepEqual(await readPublicationState("fixture", "3.0.0", registry), { state: "unpublished" });
  assert.ok(accepts.length > 0);
  assert.ok(accepts.every((accept) => accept === "application/json"), "full packument media type must retain publication times");
  assert.deepEqual(await readPublicationState("fixture", "4.0.0", registry), { state: "unknown" });
  assert.deepEqual(await readPublicationState("fixture", "invalid", registry), { state: "unknown" });
  assert.deepEqual(await readPublicationState("fixture", "5.0.0", registry), { state: "unknown" });
  assert.deepEqual(await readPublicationState("fixture", "6.0.0", registry), { state: "published", gitHead: undefined });
  assert.deepEqual(await readPublicationState("fixture", "7.0.0", registry), { state: "unknown" });
});
