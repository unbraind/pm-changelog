/** Regression coverage for the npm package links shipped in package.json. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const packageJson = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
) as Record<string, unknown>;

test("npm homepage points to the package catalog", () => {
  assert.equal(packageJson.homepage, "https://pm-cli.unbrained.dev/packages/pm-changelog");
});

test("npm author links to the maintainer about page", () => {
  assert.deepEqual(packageJson.author, {
    name: "unbrained",
    url: "https://unbrained.dev/about",
  });
});

test("npm repository points to the package repository", () => {
  assert.deepEqual(packageJson.repository, {
    "type": "git",
    "url": "git+https://github.com/unbraind/pm-changelog.git"
  });
});

test("npm bugs points to the package issue tracker", () => {
  assert.deepEqual(packageJson.bugs, {
    "url": "https://github.com/unbraind/pm-changelog/issues"
  });
});

test("the release check invokes both canonical quality gates before coverage", () => {
  const scripts = packageJson.scripts as Record<string, string>;
  assert.equal(scripts.lint, "node scripts/lint.ts");
  assert.equal(scripts.duplication, "node scripts/duplication-gate.ts");
  const release = scripts["release:check"].split(" && ");
  const lint = release.indexOf("npm run lint");
  const duplication = release.indexOf("npm run duplication");
  const coverage = release.indexOf("npm run coverage");
  assert.ok(lint >= 0 && duplication === lint + 1 && coverage > duplication);
  assert.deepEqual(packageJson.duplicationGate, { threshold: 0, minTokens: 50 });
});
