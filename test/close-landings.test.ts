/** One walk over the release branch finds the landing of every close that a search per file finds. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test, { type TestContext } from "node:test";

import type { HistoryEntry } from "@unbrained/pm-cli/sdk";

import { firstParentTags } from "../src/generator.ts";
import { findCloseLanding, findCloseLandings, readGitLines, type LandingSearch } from "../src/release-membership.ts";
import { childEnvironment } from "./support/child-environment.ts";

/** A small deterministic source of choices. */
function choices(seed: number) {
  let state = seed;
  const next = (limit: number): number => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    return Math.floor(state / 65_536) % limit;
  };
  return { next, pick: (values: readonly string[]): string => values[next(values.length)]! };
}

/** A tracker folder inside a repository, with commits at increasing times. */
function repository(t: TestContext, config: Record<string, string> = {}) {
  const root = mkdtempSync(join(tmpdir(), "close-landings-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const pmRoot = join(root, ".agents/pm");
  mkdirSync(join(pmRoot, "history"), { recursive: true });
  let clock = Date.parse("2026-01-01T00:00:00Z") / 1000;
  const git = (...args: string[]): string => {
    const date = `${String(clock)} +0000`;
    return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false",
      "-c", "core.hooksPath=/dev/null", ...args], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env: childEnvironment({ ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date }) });
  };
  git("init", "-q", "-b", "main");
  for (const [name, value] of Object.entries(config)) git("config", name, value);
  const file = (id: string): string => join(pmRoot, "history", `${id}.jsonl`);
  const commit = (message = "change"): void => {
    clock += 60;
    git("add", "-A");
    git("commit", "-q", "--allow-empty", "-m", message);
  };
  return { root, pmRoot, git, file, commit };
}

let events = 0;
/** A close event with its own hash and timestamp, in the two hash forms that histories hold. */
function closeEvent(legacy = false): HistoryEntry {
  events += 1;
  const hash = events.toString(16).padStart(64, "0");
  return { ts: new Date(Date.parse("2025-06-01T00:00:00Z") + events * 1000).toISOString(), op: "close",
    ...(legacy ? { after_hash: hash } : { record_hash: hash, after_hash: `f${hash.slice(1)}` }),
    patch: [{ op: "replace", path: "/metadata/status", value: "closed" }] } as unknown as HistoryEntry;
}

const line = (event: unknown): string => `${JSON.stringify(event)}\n`;

/** Every event under every tag, as a first close and as a reclose. */
function allSearches(pmRoot: string, histories: ReadonlyMap<string, readonly HistoryEntry[]>): LandingSearch[] {
  const tags = firstParentTags(pmRoot).flatMap((names, distance) => names.map(tag => ({ tag, distance })));
  return [...histories].flatMap(([historyPath, entries]) => entries.flatMap(event => tags.flatMap(({ tag, distance }) =>
    [false, true].map(reopened => ({ historyPath, tag, distance, event, reopened })))));
}

/** The walk must answer exactly like one search per file. */
async function assertSameLandings(pmRoot: string, searches: readonly LandingSearch[], label: string): Promise<number> {
  const walked = await findCloseLandings(pmRoot, searches);
  let landed = 0;
  for (const [index, search] of searches.entries()) {
    const single = await findCloseLanding(pmRoot, search);
    assert.deepEqual(walked[index], single, `${label}: ${search.historyPath} ${search.tag} ${search.event.ts} reopened=${String(search.reopened)}`);
    if (single) landed += 1;
  }
  return landed;
}

for (const seed of [1, 2, 3, 4]) {
  test(`seeded histories land where a search per file finds them (${String(seed)})`, async (t) => {
    const { next, pick } = choices(seed * 7919);
    const { pmRoot, git, file, commit } = repository(t);
    const histories = new Map<string, HistoryEntry[]>();
    const lines = (id: string): string[] => existsSync(file(id)) ? readFileSync(file(id), "utf8").split("\n").filter(Boolean) : [];
    const write = (id: string, content: readonly string[]): void => writeFileSync(file(id), content.map(entry => `${entry}\n`).join(""));
    const record = (id: string): void => {
      const event = closeEvent(next(4) === 0);
      histories.set(file(id), [...histories.get(file(id)) ?? [], event]);
      write(id, [...lines(id), JSON.stringify(event)]);
    };
    const ids = ["a-1", "a-2", "b-1"];
    commit("start");
    git("tag", "v0");
    for (let step = 1; step <= 14; step++) {
      const id = pick(ids);
      switch (next(7)) {
        case 0: case 1: record(id); commit(); break;
        case 2: { // A close arrives with a merge, after commits of its own.
          git("switch", "-q", "-c", `side-${String(step)}`);
          record(id); commit(); record(id); commit();
          git("switch", "-q", "main");
          commit("main moved");
          git("merge", "-q", "--no-ff", "--no-edit", `side-${String(step)}`);
          break;
        }
        case 3: write(id, lines(id).slice(1)); commit("cut the beginning"); break;
        case 4: write(id, [...lines(id)].reverse()); commit("change the order"); break;
        case 5: rmSync(file(id), { force: true }); commit("remove"); break;
        default: record(id); record(id); commit("two at once"); break;
      }
      if (next(3) === 0) git("tag", ...(next(2) ? ["-a", "-m", "annotated"] : []), `v${String(step)}`);
    }
    const searches = allSearches(pmRoot, histories);
    const landed = await assertSameLandings(pmRoot, searches, `seed ${String(seed)}`);
    assert.ok(landed > 10 && landed < searches.length, `${String(landed)} of ${String(searches.length)}`);
  });
}

test("a renamed history file, unusual Git settings and a folder of many files change no answer", async (t) => {
  const { pmRoot, git, file, commit } = repository(t, { "diff.renames": "copies", "diff.noprefix": "true", "diff.mnemonicPrefix": "true",
    "color.ui": "always", "diff.algorithm": "histogram", "diff.context": "9", "diff.relative": "true" });
  const histories = new Map<string, HistoryEntry[]>();
  const add = (id: string, event: HistoryEntry): void => {
    histories.set(file(id), [...histories.get(file(id)) ?? [], event]);
    writeFileSync(file(id), line({ ts: "2025-01-01T00:00:00Z", op: "create", record_hash: "0", patch: [] }) + histories.get(file(id))!.map(line).join(""));
  };
  commit("start");
  git("tag", "v1");
  for (let index = 0; index < 40; index++) add(`many-${String(index)}`, closeEvent());
  commit("forty files");
  git("tag", "v2");
  const moved = closeEvent();
  add("old-name", moved);
  commit();
  git("tag", "v3");
  renameSync(file("old-name"), file("new-name"));
  histories.set(file("new-name"), [moved]);
  commit("rename");
  // Text that looks like a diff header must not end the change of a file.
  add("many-1", { ...closeEvent(), message: "diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@" } as HistoryEntry);
  commit();
  assert.ok(await assertSameLandings(pmRoot, allSearches(pmRoot, histories), "settings") > 40);
});

test("an unchanged record between two changes is no landing when Git joins the hunks", async (t) => {
  const { pmRoot, git, file, commit } = repository(t, { "diff.interHunkContext": "20" });
  const [before, close, after] = [closeEvent(), closeEvent(), closeEvent()];
  writeFileSync(file("a-1"), [before, close, after].map(line).join(""));
  commit("start");
  git("tag", "v1");
  writeFileSync(file("a-1"), [{ ...before, op: "edited" }, close, { ...after, op: "edited" }].map(line).join(""));
  commit("change both neighbours");
  const searches = allSearches(pmRoot, new Map([[file("a-1"), [close]]]));
  assert.equal(await assertSameLandings(pmRoot, searches, "joined hunks"), 0);
});

test("the output of a Git command is read line by line, however large it is", async (t) => {
  const { root, git, commit } = repository(t);
  const long = "x".repeat(300_000);
  writeFileSync(join(root, "large"), `first\n${long}\n${"line\n".repeat(100_000)}`);
  commit("start");
  git("tag", "v1");
  const seen: string[] = [];
  assert.equal(await readGitLines(root, ["show", "v1:large"], text => { seen.push(text); }), true);
  assert.equal(seen.length, 100_002);
  assert.deepEqual([seen[0], seen[1] === long, seen.at(-1)], ["first", true, "line"]);
  assert.equal(await readGitLines(root, ["show", "v1:missing"], () => undefined), false);
  assert.equal(await readGitLines(join(root, "missing"), ["version"], () => undefined), false, "Git could not even start");
});

test("a history that Git treats as binary keeps the answers of a search per file", async (t) => {
  const { root, pmRoot, git, file, commit } = repository(t);
  writeFileSync(join(root, ".gitattributes"), "*.jsonl -diff\n");
  commit("start");
  git("tag", "v1");
  const event = closeEvent();
  writeFileSync(file("a-1"), line(event));
  commit();
  const searches = allSearches(pmRoot, new Map([[file("a-1"), [event]]]));
  assert.equal(await assertSameLandings(pmRoot, searches, "binary"), 1, "only the reclose search reads such a file");
});

test("a walk that Git cannot finish falls back to a search per file", async (t) => {
  const { root, pmRoot, git, file, commit } = repository(t);
  commit("start");
  git("tag", "v1");
  const [lost, kept, early] = [closeEvent(), closeEvent(), closeEvent()];
  writeFileSync(file("early"), line(early));
  commit();
  writeFileSync(file("early"), line(early) + line({ op: "comment" }));
  writeFileSync(file("lost"), line(lost));
  commit();
  writeFileSync(file("kept"), line(kept));
  commit();
  for (const name of ["lost", "early"]) {
    const blob = git("rev-parse", `HEAD:.agents/pm/history/${name}.jsonl`).trim();
    const object = join(root, ".git/objects", blob.slice(0, 2), blob.slice(2));
    chmodSync(object, 0o644);
    rmSync(object);
  }
  // The first change of this file can be read, a later one cannot. A search of the file fails, so its landing stays open too.
  const searches = allSearches(pmRoot, new Map([[file("lost"), [lost]], [file("kept"), [kept]], [file("early"), [early]]])).filter(search => !search.reopened);
  const landings = await findCloseLandings(pmRoot, searches);
  assert.equal(landings[0], undefined);
  assert.equal(landings[1]?.commit, git("rev-parse", "HEAD").trim());
  assert.equal(landings[2], undefined);
  for (const [index, search] of searches.entries()) {
    const single = await findCloseLanding(pmRoot, search);
    assert.deepEqual(landings[index], single);
    assert.deepEqual(await findCloseLandings(pmRoot, [search]), [single], "the same without other searches");
  }
  assert.deepEqual(await findCloseLandings(join(root, "missing"), []), []);
  const outside = mkdtempSync(join(tmpdir(), "no-repository-"));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  assert.deepEqual(await findCloseLandings(outside, searches), [undefined, undefined, undefined], "no repository leaves the closes to their clocks");
});

test("the number of Git processes does not grow with the number of closes", { skip: process.platform === "win32" }, async (t) => {
  const { root, pmRoot, git, file, commit } = repository(t);
  const histories = new Map<string, HistoryEntry[]>();
  commit("start");
  git("tag", "v1");
  for (let index = 0; index < 60; index++) {
    const event = closeEvent();
    histories.set(file(`x-${String(index)}`), [event]);
    writeFileSync(file(`x-${String(index)}`), line(event));
    if (index % 20 === 0) commit();
  }
  commit();
  const real = execFileSync("bash", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  const log = join(root, "calls");
  mkdirSync(join(root, "bin"));
  writeFileSync(join(root, "bin/git"), `#!/bin/sh\necho x >>'${log}'\nexec '${real}' "$@"\n`, { mode: 0o755 });
  const path = process.env.PATH;
  const calls = async (searches: readonly (LandingSearch | undefined)[]): Promise<number> => {
    rmSync(log, { force: true });
    process.env.PATH = `${join(root, "bin")}${delimiter}${path ?? ""}`;
    try {
      const landings = await findCloseLandings(pmRoot, searches);
      assert.deepEqual(landings.map(landing => landing !== undefined), searches.map(search => search !== undefined));
    } finally { process.env.PATH = path; }
    return existsSync(log) ? readFileSync(log, "utf8").split("\n").length - 1 : 0;
  };
  const searches = allSearches(pmRoot, histories).filter(search => !search.reopened);
  assert.equal(searches.length, 60);
  assert.equal(await calls([undefined, undefined]), 0, "nothing to find");
  assert.equal(await calls([undefined, searches[0]]), 2);
  assert.equal(await calls(searches), 2);
});
