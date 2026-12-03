import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fromMarkdown } from "mdast-util-from-markdown";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildChangelogDocument, createChangelog, createChangelogSummary, mergeChangelog, resolveReleaseTagWindows, writeChangelog } from "../src/index.ts";
import { fixtureEnvironment, initGitFixture, removeGitFixture } from "./git-fixture.ts";

const generated = "# Changelog\n\n## 2.0.0\n\nNew delivery.\n";
const history = "## 1.0.0\n\nRetained delivery.\n";
const empty = "## Unreleased\n\nNo changes.\n\n";

/** CommonMark line endings. Unicode separators remain ordinary source text. */
const commonMarkLineEndings = ["\n", "\r\n", "\r"];

test("property: CommonMark heading shapes preserve published bytes across write, check and rewrite", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pm-commonmark-headings-"));
  t.after(() => removeGitFixture(dir));
  const output = join(dir, "CHANGELOG.md");
  const header = "# Changelog\n\n";
  const prose = "Published with a hard break  \n\n";
  const backfill = "## 1.0.0\n\nNo changes.\n";
  const retained = "## 2.0.0\n\n" + prose;
  for (const [label, published, appendix, closer] of [
    ...["## 2.0.0", " ## 2.0.0", "  ## 2.0.0", "   ## 2.0.0", "   ##\t2.0.0 ### \t",
      "## [2.0.0] ##", "2.0.0\n--------", "  2.0.0  \n  -------- "]
      .map(heading => [heading, heading + "\n\n" + prose, "", ""] as const),
    ...["    ## 9.9.9", "\t  ## 9.9.9", "##\u00a09.9.9", "## ###", "   ```md\n# Appendix\n## 9.9.9\n   ```",
      "~~~md\n# Appendix\n## 9.9.9\n~~~", "<!--\n# Appendix\n## 9.9.9\n-->", "<pre>\n# Appendix\n## 9.9.9\n</pre>",
      "> # Appendix\n> ## 9.9.9\n> 8.8.8\n> -------", "- example\n  # Appendix\n  ## 9.9.9\n  8.8.8\n  -------",
      "- example\n  ```md\n  # Appendix", "> ```md\n> # Appendix"]
      .map(block => [block, retained + block + "\n\n", "# Appendix ##\n\n## 1.0.0\n\nExample only.  \n", ""] as const),
    ["setext appendix", retained, "Appendix\n========\n\n## 1.0.0\n\nExample only.  \n", ""],
    ["open backticks", retained + "   ````md\n# Appendix  \n", "", "````\n\n"],
    ["open tildes", retained + " ~~~~~md\n## 9.9.9  \n", "", "~~~~~\n\n"],
  ] as const) {
    await t.test(label.replaceAll("\n", " / "), () => {
      for (const mode of ["prepend", "replace"] as const) {
        for (const eol of commonMarkLineEndings) {
          const file = (text: string): string => text.replaceAll("\n", eol);
          const options = { output, mode, version: "1.0.0", includeEmpty: true, items: [] };
          const before = file(header + published + appendix);
          const expected = file(header + published + closer + backfill + (appendix ? "\n" + appendix : ""));
          writeFileSync(output, before);
          const preview = writeChangelog({ ...options, checkPending: true });
          assert.equal(readFileSync(output, "utf8"), before);
          assert.deepEqual(writeChangelog(options), preview);
          assert.equal(preview.markdown, expected);
          assert.ok(fromMarkdown(preview.markdown).children.some(node => node.type === "heading" && node.depth === 2
            && node.position?.start.offset === expected.indexOf(file(backfill))));
          assert.equal(writeChangelog({ ...options, check: true }).changed, false);
          assert.equal(writeChangelog({ ...options, checkPending: true }).changed, false);
          assert.equal(writeChangelog(options).changed, false);
          assert.deepEqual(readFileSync(output), Buffer.from(expected));
        }
      }
    });
  }
});


test("property: fenced headings are opaque in cleanup, extraction, replacement, insertion and promotion", () => {
  let cases = 0;
  for (const marker of ["`", "~"]) for (const size of [3, 4, 9]) {
    for (const indent of ["", " ", "   "]) for (const eol of commonMarkLineEndings) {
      const fence = marker.repeat(size);
      // Short, mismatched and suffixed fences cannot close the example.
      const example = [indent + fence + "markdown", "# Example title", "## Unreleased", "", "No changes.",
        "", "## 1.0.0", marker.repeat(size - 1), (marker === "`" ? "~" : "`").repeat(size),
        fence + " trailing prose", "## 9.0.0", indent + fence + marker + " \t"].join(eol);
      const prefix = `# Changelog\n\n${example}\n\n`;
      const clean = prefix + history;
      assert.equal(mergeChangelog(prefix + empty + history, "# Changelog\n").markdown, clean, "cleanup");
      assert.equal(mergeChangelog(clean, "# Changelog\n").markdown, clean, "no-op");
      assert.equal(mergeChangelog(clean, generated).markdown, prefix + generated.slice(13) + "\n" + history, "insertion");
      assert.equal(mergeChangelog(prefix + "## 2.0.0\n\nOld delivery.\n\n" + history, generated).markdown,
        prefix + generated.slice(13) + "\n" + history, "replacement");
      assert.equal(mergeChangelog(prefix + "## Unreleased\n\nPending delivery.\n\n" + history, generated).markdown,
        prefix + generated.slice(13) + "\n" + history, "promotion");
      const sectionWithExample = `# Changelog\n\n## 2.0.0\n\n${example}\n`;
      assert.equal(mergeChangelog("# Changelog\n", sectionWithExample).markdown, sectionWithExample, "generated extraction");
      const untitled = example + "\n\n" + history;
      assert.equal(mergeChangelog(untitled, generated).markdown,
        prefix + generated.slice(13) + "\n" + history, "title detection");
      cases++;
    }
  }
  assert.equal(cases, 54);
});

test("property: container fences never consume subsequent releases in any Markdown splice", () => {
  let cases = 0;
  for (const [open, continuation] of [
    ["- ", "  "], ["+ ", "  "], ["* ", "  "], ["1. ", "   "], ["123456789) ", "           "],
    ["> ", "> "], ["> > ", "> > "], ["> - ", ">   "], ["- > ", "  > "],
    ["- - ", "    "], ["1. 2) ", "      "], ["  - ", "    "], ["-\t", "\t"],
    ["-     ", "      "],
  ]) for (const fence of ["```", "~~~~", "`````````"]) {
    for (const eol of commonMarkLineEndings) {
      const example = [open + fence + "text", continuation + "sample", continuation + "## Unreleased",
        continuation + "No changes.", continuation + "# Example title", continuation + "## 9.0.0",
        continuation + fence].join(eol);
      const prefix = `# Changelog\n\n${example}\n\n`;
      const clean = prefix + history;
      const expected = prefix + generated.slice(13) + "\n" + history;
      assert.equal(mergeChangelog(prefix + empty + history, "# Changelog\n").markdown, clean, "cleanup");
      assert.equal(mergeChangelog(clean, generated).markdown, expected, "insertion");
      assert.equal(mergeChangelog(prefix + "## 2.0.0\n\nOld delivery.\n\n" + history, generated).markdown, expected, "replacement");
      assert.equal(mergeChangelog(prefix + "## Unreleased\n\nPending delivery.\n\n" + history, generated).markdown, expected, "promotion");
      // The reported failure replaces the release CONTAINING the list example.
      assert.equal(mergeChangelog(`# Changelog\n\n## 2.0.0\n\n${example}\n\n${history}`, generated).markdown,
        generated + "\n" + history, "history after containing release");
      const extracted = `# Changelog\n\n## 2.0.0\n\n${example}\n\n${history}`;
      assert.equal(mergeChangelog("# Changelog\n", extracted).markdown, extracted, "generated extraction");
      assert.equal(mergeChangelog(example + "\n\n" + history, generated).markdown, expected, "title detection");
      cases++;
    }
  }
  assert.equal(cases, 126);
});

test("container exits, continuation fences, sibling lists and quoted literals preserve history", () => {
  for (const example of [
    "- paragraph\n-*_*_\n\n  ```text\n  sample", "- paragraph\n  ===\n  ```text\n  sample",
    "- paragraph\n  ___\n  ```text\n  sample", "- paragraph\n  ---\n  ```text\n  sample",
    "- paragraph\ncontinued\n\n  ```text\n  sample", "- paragraph\ncontinued\n  ```text\n  sample\n  ```",
    "1. paragraph\ncontinued\n\n   ~~~text\n   sample", "- outer\n  - paragraph\ncontinued\n\n    ```\n    sample",
    "-\n  ```text\n  sample", "1.\n   ~~~\n   sample", "- ```text\n  sample", "> ```text\n> sample", "- > ~~~\n  > sample",
    "- outer\n  - ```\n    sample\n  sibling", "- outer\n\n  ```text\n  sample\n  ```",
    "> quote\n> ~~~\n> sample\n> ~~~", "- ```\n  > literal quote\n  - literal list\n  ```",
    "- ```\n\n  sample\n  ```", "- ```\n  sample\n- ```\n  sibling\n  ```",
    "1. outer\n   > ```\n   > sample\n   > ```", "-\t```\n\tsample\n\t```",
    ">\t```\n>\tsample\n>\t```", "-     ```\n      code\n      ```",
    "> ```\n> \n> sample\n> ```", "> ```\n>     ```\n> ```",
  ]) {
    const existing = `# Changelog\n\n## 2.0.0\n\n${example}\n\n${history}`;
    assert.equal(mergeChangelog(existing, generated).markdown, generated + "\n" + history, example);
    assert.equal(mergeChangelog(existing, "# Changelog\n").markdown, existing, "no-op");
  }
  for (const prefix of ["- paragraph\n\nOutside.\n\n", "> paragraph\ncontinued\n\n"]) {
    const existing = `# Changelog\n\n${prefix}  \`\`\`text\n${empty}${history}`;
    assert.equal(mergeChangelog(existing, "# Changelog\n").markdown, existing, "paragraph outside a container");
  }
});

test("property: thematic breaks never create list containers or expose fenced headings", () => {
  let cases = 0;
  for (const marker of ["-", "*", "_"]) for (const separator of [marker.repeat(3), `${marker} ${marker} ${marker}`, `${marker}\t${marker}\t${marker}`, `${marker}  ${marker} ${marker} ${marker} \t`]) {
    for (const indent of ["", " ", "  ", "   "]) for (const blank of ["", "\n"]) {
      for (const fence of ["```", "~~~~"]) for (const eol of commonMarkLineEndings) {
        for (const [open, continuation] of [["", ""], ["+ ", "  "], ["> ", "> "], ["> + ", ">   "]]) {
          const continued = open.endsWith("+ ") ? continuation + indent : continuation;
          const example = [open + indent + separator, ...(blank ? [""] : []), continued + "  " + fence + "markdown",
            continued + "# Example title", continued + "## Unreleased", continued, continued + "No changes.",
            continued, continued + "## 9.0.0", continued + fence].join(eol);
          const prefix = `# Changelog\n\n${example}\n\n`;
          const clean = prefix + history;
          const expected = prefix + generated.slice(13) + "\n" + history;
          assert.equal(mergeChangelog(prefix + empty + history, "# Changelog\n").markdown, clean, "cleanup");
          assert.equal(mergeChangelog(clean, "# Changelog\n").markdown, clean, "no-op");
          assert.equal(mergeChangelog(clean, generated).markdown, expected, "insertion");
          assert.equal(mergeChangelog(prefix + "## 2.0.0\n\nOld.\n\n" + history, generated).markdown, expected, "replacement");
          assert.equal(mergeChangelog(prefix + "## Unreleased\n\nPending.\n\n" + history, generated).markdown, expected, "promotion");
          const extracted = `# Changelog\n\n## 2.0.0\n\n${example}\n\n${history}`;
          assert.equal(mergeChangelog("# Changelog\n", extracted).markdown, extracted, "generated extraction");
          assert.equal(mergeChangelog(extracted, generated).markdown, generated + "\n" + history, "history after containing release");
          assert.equal(mergeChangelog(example + "\n\n" + history, generated).markdown, expected, "title detection");
          cases++;
        }
      }
    }
  }
  assert.equal(cases, 2304);
});

test("unclosed fences hide all remaining headings, while invalid openers do not hide releases", () => {
  for (const opening of ["```", "~~~", "   ````markdown", " ~~~~~text"]) {
    const existing = `# Changelog\n\n${opening}\n## Unreleased\n\nNo changes.\n\n## 1.0.0\n`;
    assert.equal(mergeChangelog(existing, "# Changelog\n").markdown, existing);
    assert.equal(mergeChangelog("# Changelog\n", existing).markdown, "# Changelog\n");
  }
  for (const opening of ["``", "~~", "    ```", "```bad`info"]) {
    const existing = `# Changelog\n\n${opening}\n\n${empty}${history}`;
    assert.equal(mergeChangelog(existing, "# Changelog\n").markdown, `# Changelog\n\n${opening}\n\n${history}`);
  }
});

test("bounded list, quote and mixed nesting keeps later release boundaries intact", () => {
  for (const depth of [31, 32, 33, 64]) for (const [open, continuation] of [["- ", "  "], ["> ", "> "], ["> - ", ">   "]]) {
    const retainedDepth = Math.min(depth, open === "> - " ? 16 : 32);
    const continued = continuation.repeat(retainedDepth);
    const example = [open.repeat(depth) + "text", continued + "```markdown", continued + "## Unreleased",
      continued + "No changes.", continued + "```"].join("\n");
    const prefix = `# Changelog\n\n${example}\n\n`;
    assert.equal(mergeChangelog(prefix + empty + history, "# Changelog\n").markdown, prefix + history);
    assert.equal(mergeChangelog(prefix + history, generated).markdown, prefix + generated.slice(13) + "\n" + history);
    const containing = `# Changelog\n\n## 2.0.0\n\n${example}\n\n${history}`;
    assert.equal(mergeChangelog(containing, generated).markdown, generated + "\n" + history);
  }
});

test("property: retained indentation and hard-break spaces survive every Markdown splice", () => {
  for (const indent of ["    ", "\t", " \t  "]) for (const eol of ["\n", "\r\n", "\r", "\u2028", "\u2029"]) {
    const code = `${indent}retained code  ${eol}${indent}second line  `;
    const prefix = code + "\n\n";
    assert.equal(mergeChangelog(prefix + empty + history, "# Changelog\n").markdown, prefix + history);
    assert.equal(mergeChangelog(prefix + empty, "# Changelog\n").markdown, code + "\n");
    const titled = `# Changelog\n\n${code}\n`;
    assert.equal(mergeChangelog(titled, generated).markdown, generated + "\n" + code + "\n", "after title");
    const untitled = code + "\n\n" + history;
    assert.equal(mergeChangelog(untitled, generated).markdown,
      `# Changelog\n\n${code}\n\n` + generated.slice(13) + "\n" + history, "ensure title");
    const before = `# Changelog\n\n${code}\n\n`;
    assert.equal(mergeChangelog(before + "## 2.0.0\n\nOld.\n\n" + history, generated).markdown,
      before + generated.slice(13) + "\n" + history, "before replacement");
    assert.equal(mergeChangelog(titled, "# Changelog\n").markdown, titled, "trailing hard break");
  }
});

test("committed fenced examples cannot authorize dependency-only releases in any projection", (t) => {
  const env = { ...fixtureEnvironment(), GIT_AUTHOR_DATE: "2026-11-10T10:00:00Z", GIT_COMMITTER_DATE: "2026-11-10T10:00:00Z" };
  for (const [index, [open, continuation, marker]] of [
    ["", "", "```"], ["", "", "~~~~"], ["- ", "  ", "```"], ["> ", "> ", "~~~~"],
    ["- > ", "  > ", "```"], ["> - ", ">   ", "~~~~"], ["1. ", "   ", "```"],
    ["* * *\n  ", "", "```"], ["- - -\n\n  ", "", "~~~~"], ["_\t_\t_\n  ", "", "```"],
    ["- * * *\n    ", "  ", "```"], ["> * * *\n>   ", "> ", "~~~~"],
  ].entries()) {
    const dir = mkdtempSync(join(tmpdir(), "pm-fenced-publication-"));
    t.after(() => removeGitFixture(dir));
    initGitFixture(dir);
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, env, stdio: "pipe" });
    const version = `1.0.${index}`;
    writeFileSync(join(dir, "CHANGELOG.md"), `# Changelog\n\n${open}${marker}markdown\n${continuation}## ${version}\n${continuation}No changes.\n${continuation}${marker}\n`);
    git("add", "CHANGELOG.md");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "-m", "chore(deps): bump example from 1 to 2 (#5)");
    git("tag", `v${version}`);
    const options = { items: [], gitCwd: dir, releaseWindows: resolveReleaseTagWindows({ cwd: dir }), includeEmpty: false };
    assert.equal(createChangelog(options).markdown, "# Changelog\n");
    assert.deepEqual(buildChangelogDocument(options).releases, []);
    assert.deepEqual(createChangelogSummary(options), []);
    const explicit = createChangelog({ ...options, dependencyUpdates: true }).markdown;
    assert.match(explicit, /### Dependencies/);
    // A real receipt after the example must still authorize the release.
    const receipt = `# Changelog\n\n${open}${marker}text\n${continuation}sample\n${continuation}${marker}\n\n## ${version}\n\nPublished.\n`;
    writeFileSync(join(dir, "CHANGELOG.md"), receipt);
    git("add", "CHANGELOG.md");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "-m", "chore(deps): bump example from 2 to 3 (#6)");
    git("tag", "-f", `v${version}`);
    const published = { ...options, releaseWindows: resolveReleaseTagWindows({ cwd: dir }) };
    assert.match(createChangelog(published).markdown, /### Dependencies/);
    assert.ok(buildChangelogDocument(published).releases.length > 0);
    assert.ok(createChangelogSummary(published).length > 0);
  }
});
