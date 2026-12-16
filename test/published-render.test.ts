import assert from "node:assert/strict";
import test from "node:test";
import { readRelocationEntries } from "../src/published-relocations.ts";
import { renderPublishedMarkdown } from "../src/published-render.ts";

test("published rendering keeps footnote bodies and normalizes their document order", () => {
  const section = "## Target\n\n- One.[^note] Again.[^note]\n\n[^note]: Body and [^other].\n\n[^other]: Back to [^note].\n";
  const prefix = "## Earlier\n\nAn earlier note.[^first]\n\n[^first]: Different body.\n\n";
  const original = renderPublishedMarkdown(section).block({ index: 0, end: section.length }, []);
  const moved = renderPublishedMarkdown(prefix + section).block({ index: prefix.length, end: prefix.length + section.length }, []);
  assert.equal(moved, original);
  assert.match(original, /Body and .*Back to /su);
  const changed = section.replace("Different body.", "Unrelated.").replace("Body and", "Changed and");
  assert.notEqual(renderPublishedMarkdown(changed).block({ index: 0, end: changed.length }, []), original);
});

test("published rendering preserves authored HTML and parsed link attributes in nested entries", () => {
  const prefix = "\uFEFF## Release\n\n";
  const bullet = "- Read [guıde] and [guide].\n  - Nested **bold**.\n";
  const appendix = "\n### Skip\n\n<div id=\"authored\">HTML</div>\n\n[guıde]: /dotless-ı 'Title'\n[guide]: /ascii\n";
  const markdown = prefix + bullet + appendix;
  const rendering = renderPublishedMarkdown(markdown);
  const range = { index: 0, end: markdown.length };
  const full = rendering.block(range, []);
  assert.match(full, /<a href="\/dotless-%C4%B1" title="Title">guıde<\/a> and <a href="\/ascii">guide<\/a>/u);
  assert.match(full, /<div id="authored">HTML<\/div>/u);
  const firstMarker = "\uE000\n\n";
  const shifted = renderPublishedMarkdown(firstMarker + markdown.slice(1));
  assert.equal(shifted.block({ index: firstMarker.length, end: firstMarker.length + markdown.length - 1 }, []), full);
  const entry = rendering.part(prefix.length);
  assert.equal(entry.markdown, bullet.trimEnd());
  assert.match(entry.html, /Nested <strong>bold<\/strong>/u);
  assert.deepEqual(rendering.parts(range, [{ index: prefix.length + bullet.length, end: markdown.length }]).map(part => part.markdown),
    ["## Release", bullet.trimEnd()]);
});

test("published rendering and relocation refuse a source with no free label marker", () => {
  const occupied = Array.from({ length: 0x1900 }, (_, index) => String.fromCharCode(0xE000 + index)).join("");
  assert.throws(() => renderPublishedMarkdown("ı" + occupied), /no unused Markdown reference marker/u);
  assert.throws(() => readRelocationEntries("- ı" + occupied), /no unused Markdown reference marker/u);
});
