/**
 * Offline acceptance test for the two real histories in #476. Run after
 * changelog:full in this package or a disposable copy of Glossary main with
 * the reviewed sources installed. Pass the checkout directory as argument.
 * No repository is modified and no network access is required.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { normalizeReleaseHeadingKey } from "../src/generator.ts";

const cwd = resolve(process.argv[2] ?? ".");
const { name } = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8")) as { name: string };
assert.ok(name === "pm-glossary" || name === "pm-changelog");
const glossary = name === "pm-glossary";
const before = glossary ? "dff0dd7a43461370a7ce4cdb27d3c13703bc529c" : "04c7dc3e6566c3aacc96a14436fbdcd46fc3e62b";
const source = glossary ? "v2026.12.12" : "v2026.12.11";
const shortened = glossary ? "v2026.12.13" : "v2026.12.12";

/** Read a fixed pre-merge or publication snapshot from the fixture's Git history. */
function snapshot(ref: string): string {
  return execFileSync("git", ["show", ref + ":CHANGELOG.md"], { cwd, encoding: "utf8" });
}

/** These two snapshots use flat ATX release headings and inline GitHub links. */
function releases(markdown: string): Map<string, string> {
  const blocks = new Map<string, string>();
  for (const block of markdown.split(/(?=^## )/mu).slice(1)) {
    const key = normalizeReleaseHeadingKey(block.slice(3, block.indexOf("\n")));
    if (key === "unreleased") continue;
    assert.ok(!blocks.has(key), "duplicate release " + key);
    blocks.set(key, block);
  }
  return blocks;
}

/** Preserve repeated occurrences, including the same URL under different headings. */
function links(markdown: string): string[] {
  return (markdown.match(/https:\/\/github\.com\/unbraind\/pm-(?:glossary|changelog)\/(?:pull\/\d+|blob\/main\/\.agents\/pm\/[^)\s]+)/gu) ?? []).sort();
}

/** Subtract one matching occurrence at a time from the actual output. */
function missing(expected: string[], actual: string[]): string[] {
  return expected.filter(url => {
    const index = actual.indexOf(url);
    if (index < 0) return true;
    actual.splice(index, 1);
    return false;
  });
}

const baseline = snapshot(before);
const original = releases(snapshot("refs/tags/" + source));
const published = releases(snapshot("refs/tags/" + shortened));
const markdown = readFileSync(join(cwd, "CHANGELOG.md"), "utf8");
const restored = releases(markdown);
const expected = links(baseline);
assert.equal(expected.length, glossary ? 42 : 310);
assert.equal(new Set(expected).size, expected.length, "distinct pre-merge references");
assert.deepEqual(missing(expected, links(markdown)), [], "missing pre-merge references");
assert.deepEqual([...restored.keys()].filter(key => published.has(key)), [...published.keys()], "historical release order and membership");
assert.deepEqual(original, releases(baseline), "pre-merge release bytes equal the source publication");
let changed = 0;
for (const [version, latest] of published) {
  const prior = original.get(version);
  const lost = prior && missing(links(prior), links(latest)).length;
  // The November 19 block used to end the file. It now precedes November 5.
  const separator = glossary && version === "2026.11.19" ? "\n" : "";
  const block = lost ? prior + separator : latest;
  if (lost) changed++;
  assert.deepEqual(links(restored.get(version)!), links(block), "URL occurrences in " + version);
  assert.equal(restored.get(version), block, "published bytes in " + version);
}
assert.equal(changed, glossary ? 3 : 41);

// Keep the fixed baseline proof, and validate the headings of subsequent
// reachable releases separately against tag files. A temporary branch edit
// or an untagged version cannot satisfy the publication check.
const tags = execFileSync("git", ["tag", "--list", "--no-column", "--merged", "HEAD",
  "--contains", "refs/tags/" + shortened, "--format=%(refname:lstrip=2)"], { cwd, encoding: "utf8" }).trim().split("\n");
const newer = new Map(tags.filter(tag => tag && tag !== shortened).flatMap(tag => {
  const key = normalizeReleaseHeadingKey(tag);
  if (published.has(key)) return [];
  const blocks = releases(snapshot("refs/tags/" + tag));
  return blocks.has(key) ? [[key, blocks] as const] : [];
}));
const extra = [...restored.keys()].filter(key => !published.has(key));
assert.deepEqual(new Set(extra), new Set(newer.keys()), "newer published release membership");
for (const key of extra) {
  assert.ok([...newer.values()].some(blocks => blocks.get(key) === restored.get(key)), "published bytes in " + key);
}
console.log(`${name} recovered ${expected.length} references across ${restored.size} releases (${changed} restored, ${published.size - changed} unchanged, ${extra.length} newer).`);
