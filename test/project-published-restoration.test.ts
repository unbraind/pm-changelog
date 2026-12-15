import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";

const root = resolve(import.meta.dirname, "..");
const source = "2026.11.24";
const destination = "2026.12.12";
const displacedItem = "pmc-github-7ddbccc1c082-320";

/** Read the tagged changelog using Git's checkout line endings. */
function taggedChangelog(version: string): string {
  return execFileSync("git", ["cat-file", "--filters", `refs/tags/v${version}:CHANGELOG.md`], { cwd: root, encoding: "utf8" });
}

/** Extract a versioned block with its original spacing and line endings. */
function section(markdown: string, version: string): string {
  const headings = [...markdown.matchAll(/^## (\d+\.\d+\.\d+(?:-\d+)?) - /gmu)];
  const index = headings.findIndex((heading) => heading[1] === version);
  assert.notEqual(index, -1, `missing release ${version}`);
  return markdown.slice(headings[index]!.index, headings[index + 1]?.index);
}

test("#514 restores the published 2026.11.24 block byte for byte", () => {
  const current = readFileSync(resolve(root, "CHANGELOG.md"), "utf8");
  assert.equal(section(current, source), section(taggedChangelog(source), source));
});

test("#514 keeps the displaced entry once, in the release that shipped it in its own section", () => {
  const current = readFileSync(resolve(root, "CHANGELOG.md"), "utf8");
  const original = section(taggedChangelog(destination), destination);
  const entries = original.split("\n").filter((line) => line.startsWith("- ") && line.includes(displacedItem));
  assert.equal(entries.length, 1, "the destination tag must supply the original entry");
  assert.ok(section(current, destination).split("\n").includes(entries[0]!));
  assert.equal(current.split(displacedItem + ".toon").length - 1, 1);
});
