# Usage

## pm Extension

Install from npm:

```bash
pm install npm:pm-changelog --project
```

Other supported pm install sources:

```bash
pm install github.com/unbraind/pm-changelog --project
pm install ./pm-changelog --project
```

Generate a changelog from the current pm project:

```bash
pm changelog generate
```

Common extension commands:

```bash
pm changelog generate --release-version 1.2.0 --output CHANGELOG.md
pm changelog generate --stdout --group-by milestone
pm changelog generate --stdout --group-by release
pm changelog generate --release-version-from-package --since-previous-tag --until-release-tag
pm changelog generate --all-release-tags --mode replace
pm changelog generate --mode prepend --release-version "$GITHUB_REF_NAME"
pm changelog generate --check --mode prepend --release-version "$GITHUB_REF_NAME"
```

The extension command uses `--release-version` because `pm --version` is a global CLI flag. The same applies to `--explain`: `pm --explain` expands root help, so the extension exposes selection diagnostics as `--explain-selection`. The standalone CLI keeps `--explain`.

## Standalone CLI

Install:

```bash
npm install --save-dev pm-changelog @unbrained/pm-cli
```

Generate from the current pm project:

```bash
npx pm-changelog
```

Generate release notes in CI:

```bash
npx pm-changelog --pm-root . --version "$GITHUB_REF_NAME" --since 2026-05-01
```

Agent/automation-friendly value parsing (both forms are valid):

```bash
npx pm-changelog --version "$GITHUB_REF_NAME" --date 2026-05-28 --stdout
npx pm-changelog --release-version="$GITHUB_REF_NAME" --date=2026-05-28 --stdout
```

Create or update `CHANGELOG.md` while preserving older entries:

```bash
npx pm-changelog --mode prepend --version "$GITHUB_REF_NAME" --output CHANGELOG.md
```

Emit runner-readable metadata:

```bash
npx pm-changelog --mode prepend --version "$GITHUB_REF_NAME" --json
```

Fail CI if the committed changelog is stale:

```bash
npx pm-changelog --mode prepend --version "$GITHUB_REF_NAME" --check
```

`--check` and `--check-pending` compare CRLF and LF as the same line ending.
A CRLF-only checkout passes without rewriting the file or reporting drift. If
content changes, the unified diff shows the changed lines with LF line endings.

File-output checks classify differences in both the message and the `--json`
receipt. The default treats a missing or stale `## Unreleased` section as pending.
Bracketed labels such as `## [Unreleased]` and `## \[Unreleased\]` identify the same section.
With `--all-release-tags`, notes under the generated prepared release heading
are also pending until the version matches a release tag. The check uses the
generator's tag selection, including `--release-tag-pattern` and supported version
tag spellings. The prepared heading itself must match. The advisory names the
untagged version when its notes differ. Reference links and images in retained
Markdown still check their resolved destinations and titles, including definitions
placed in pending notes. Both check modes compare the full selected tagged
heading and notes with tag-based generation. With `--date-from-version`, the
exact pre-tag calendar heading also passes when the notes match. With
`--all-release-tags --until`, the bound must render that same calendar date
before tagging. An arbitrary date or extra heading text is still drift.
Both the standalone JSON receipt and pm host JSON/TOON receipt report
`classification: pending_only` and `changed: false`. The SDK returns the same
fields from `writeChangelog({ check: true, ...options })`. Its `markdown` and
`action` still describe full regeneration. When the SDK selects an older rendering
profile, the check uses that profile's section boundaries and whitespace rules.

| Classification | Exit | Difference |
| --- | --- | --- |
| `pending_only` | 0 | Confined to Unreleased or notes under the prepared untagged release heading. |
| `rendering_changed` | 1 | Committed output exactly matches an older rendering profile. The receipt names the matched profile. Profiles are tried newest first. |
| `tracker_changed` | 1 | Other drift, including a changed tagged section or an entry reorder without evidence of a rendering change. |

The counts show confirmed item additions and removals, affected releases, and
moved rows. A matching TOON link label and filename establish a tracker ID.
Plain parentheticals, GitHub citations and Git notes have unidentified tracker
identity. A changed unidentified row includes its section, one-based bullet
position, and bounded Markdown text. The receipt sets `membership_uncertain`
when unidentified rows could affect the membership verdict. The structured
`unidentified_rows_count` covers unmatched occurrences. `unidentified_rows`
contains a bounded sample.

A row's coordinates are its release name and one-based bullet position.
Moving an item to another release increments `rows_reassigned` even when
membership stays the same. A paired bullet that moves together counts as one
move and includes both explicit IDs in `items`. A split reports the ID that moved.
Identical unidentified rows can show a physical move with `item: null` and
`text`. `order_only: true` describes an exact permutation within release groups.
Blank lines and indented details stay with their entry.

Default text shows up to three section names, three moves, and one unidentified
row after the counts. The standalone `--json` receipt includes `drift` at the
top level. The pm host includes it under `details.drift` in JSON and explicit
TOON errors. Host JSON retains the legacy `verification_errors` entries for
rendering versions and upgrade regeneration arguments. Each structured sample
contains up to five entries, with reassigned moves first. A preamble-only edit
can have zero affected release sections. Ordinary failure receipts omit
Unreleased rows and, with `--all-release-tags`, rows in the prepared untagged
section. `--check-pending` includes them.

File-output checks (`--check` with `--output`, including its default
`CHANGELOG.md`) exit **1** for a missing file or required changes to the file.
Both modes use the writer's release matching and planned output. When the tag
supplies a release block, the check compares its stored heading and body,
including the date prepared for release even if the tag landed later. A
preamble definition that changes the effective link destination in a selected
tagged or inherited section also fails the check and names the release. Markdown uses the first definition
for each label.
Use `--check-pending` (SDK `checkPending: true`) to include pending notes in the
same read-only check. `--stdout` takes precedence over `--check`. It exits
**0** when generation succeeds and leaves the file untouched. With standalone
`--all-release-tags --mode replace --output <file> --stdout` and full Markdown
history, stdout previews the same file a write would generate.

To stage a full tagged render before replacing the published file, choose the
output destination independently of the committed history source.

```bash
stage_dir=$(mktemp -d)
pm changelog generate --all-release-tags --mode replace --output "$stage_dir/CHANGELOG.md" &&
  cp "$stage_dir/CHANGELOG.md" CHANGELOG.md
```

History defaults to `CHANGELOG.md` at the Git root. Pass `--history-path
notes/RELEASES.md` to `generate`, `export`, or standalone `pm-changelog` for a
different source. Repositories using a committed custom in-place output can
keep using it when the canonical source is absent. A tagged staged render or
an explicit history path must resolve to a file at the inherited base or one
of the selected tags. A missing source fails with `MISSING_CHANGELOG_HISTORY`
before any output file is written. The first in-place render to the canonical
path can still bootstrap a changelog in a repository that has tags. Bounded
staged renders with `--limit` or `--since-version` apply the selection before
publishing to the destination.

Markdown writes and file previews recover published blocks from their tags.
Use `--no-dependency-updates` to omit Git dependency subsections, including in
published release blocks. Link, image, and footnote definitions remain available to retained text.
Markdown and JSON exports use the same tagged blocks for the exported release.
The structured `--changelog-json` document uses the same history source for
dependency notes and represents tracker entries and dependency commits.

The remedy is based on whether the writer can clear the check. When it can,
the receipt includes a regeneration invocation built from parsed options with
canonical flag names. When it preserves bytes that still fail the check, the
receipt asks the maintainer to repair the file. For preamble link drift, correct
the winning definition by hand. For byte drift, the receipt gives a read-only
`--check-preview` command. In the pm extension the preview is the JSON
`changelog` field. Recheck the file after applying the remedy. `--check`, `--check-pending`, `--github-output` and
`--github-step-summary` are omitted so local regeneration needs no CI output files. Repeated `--pm-arg` values use
`--pm-arg=value` spelling so leading dashes remain values. The tool never infers
an executable from an embedding host's argv. The JSON receipt includes
`regeneration_argv`, `regeneration_shell` and `regeneration_input_required`.
On Windows, copy the command into Windows PowerShell 5.1 or PowerShell 7.
The command uses the absolute path of the runtime that produced the diagnostic
and preserves embedded quotes across the Windows argument parser. The pm
extension includes the command in its default diagnostic. A rendering upgrade
includes the `regeneration_argv` and `regeneration_shell` facts when the replay
fits the diagnostic budget. An order-only drift stays `tracker_changed` unless
the reordered entries match a historical rendering profile. The check then
reports `rendering_changed`.

The remedy follows the same writer check for reordered entries. A historical
profile match can still require manual repair.
Large PowerShell replay payloads travel through standard input to the launcher.
If the native process still cannot accept the complete arguments, the diagnostic
asks you to rerun the original command without the check flags.
If the exact replay exceeds PM's diagnostic budget, the extension asks you
to rerun the original command with the same options and without `--check`
or `--check-pending`. The receipt includes `regeneration_replay=rerun_original`
in place of the replay command and argv facts.
URL userinfo and nonempty authentication or signing parameters, including OAuth
codes and PKCE verifiers, require a private rerun with the original options.
Their argument vector and copied command are
omitted. In the hosted diagnostic, parse the JSON array following
`regeneration_argv=`. JSON escapes preserve literal characters in paths and
titles, including `@`, when the diagnostic passes through PM. Structured
hosted receipts carry the array in `details.regeneration_argv` when the host
preserves each word. If the host would rewrite a word, the receipt carries
`details.regeneration_argv_json`. Parse that string as JSON to recover the
original array. Both the verification fact and the structured string can
include JSON whitespace and escapes for scoped Windows paths. JSON decoding
preserves the original argv in either case. Credential screening checks the
original spelling of each argument and each decoded quoted value before the
receipt includes a replay. Duplicate JSON members are screened individually.
On POSIX, copy the command into a POSIX shell. For stdin, rerun the
original input pipe without `--check` or `--check-pending`, supplying the
same input to the emitted argv. The default stderr diff displays the changed
Markdown. Use `--no-check-diff` to suppress the diff and withhold link-bearing
row text from drift samples. The check still reports drift, including release
headings, row positions and samples of other text.

The structured receipt includes `rendering_version` and `previous_rendering_version`.
Review item additions, removals, and reassignments as tracker changes before regenerating.
`RENDERING_VERSION` in `src/generator.ts` identifies the output contract,
independently of dependency-only package releases. Every output-affecting change
must bump it and preserve the immediately preceding rules in the shared
generator. The initial revisions identify 2026.11.11's Markdown retention and
empty pending-section cleanup, and the preceding published 2026.11.10 rules.
Checks try every older rendering profile in the version table, newest first;
exact matches report `rendering_changed` and name the matched version. The table
retains the pre-2026.11.7 comparator and its empty-section selection after later
revisions land. Output that only that profile reproduces reports `rendering_changed`
with `compared_rendering_version` 2026.11.6 (the matched profile) and
`rendering_changed_in` 2026.11.7 (the release that changed its rendering). Output
that several profiles reproduce names the newest of them.
Upgrade attribution needs a reproduced previous rendering; matching line sets
alone cannot prove an upgrade. A profile match identifies compatible rendering
rules; it does not establish which generator version produced the committed file.

Expose summary values to later GitHub Actions steps:

```bash
npx pm-changelog --mode prepend --version "$GITHUB_REF_NAME" --json --github-output
```

Append generated markdown to the GitHub Actions job summary:

```bash
npx pm-changelog --mode prepend --version "$GITHUB_REF_NAME" --github-step-summary
```

Print markdown instead of writing a file:

```bash
npx pm-changelog --stdout --version 1.2.0
```

Read JSON from a previous step:

```bash
pm --output-budget unbounded --output-limit unbounded list --all --full --strict-read --no-truncate --json | npx pm-changelog --stdin --stdout
```

Both `--stdin` and `--input items.json` share the exported `parsePmItemsJson`
policy. A PM envelope's supplied read metadata is inspected with the public
SDK's `inspectCompleteListResult`. Pagination/continuation, mismatched counts,
unreadable sources, omitted fields/results, reduced projections, compacted
strings/rows, and session suppression cause a nonzero refusal before generation
or file writes. The diagnostic includes SDK findings and supplied count/total
values; an existing full `CHANGELOG.md` stays intact. There is no flag to bypass
an explicit partial receipt. Complete envelopes and legacy complete receipts
are accepted; status/date filters and changelog selection options do not count
as incomplete retrieval.

The SDK's whole-workspace certificate requires all statuses and full modern
proof fields. Caller-selected input uses its public inspector instead: absent
legacy receipt fields get intact-delivery defaults for inspection, and upstream
scope filters are excluded from whole-workspace checks. This adaptation does
not certify the input as the complete tracker or add such a claim to the output.
Explicit receipt fields override the defaults, including malformed values.

Live whole-tracker reads use `inspectCompleteListResult` and
`certifyCompleteListResult`, with `--strict-read --no-truncate` requested from
the host. SDK certification also rejects filtered corpora, missing strict-read
proof, bounded pages, partial projections, malformed or contradictory omission
receipts, duplicate or blank item IDs, and cross-call session suppression.
Errors retain `IncompleteListAllError` and its count/total fields; its `signals`
and message details now use SDK finding codes instead of local flag strings.
Explicit legacy `read_output` receipts must prove all three dimensions
(`include`, `amount`, `cost`). A canonical host may still omit that receipt
when nothing was compacted; only that absent receipt receives a compatibility
default. Explicit malformed receipts are never replaced. These stricter checks
apply to live whole-tracker reads; caller-selected scope keeps the policy above.
Completeness certification proves delivery, not history hash-chain integrity.
This path introduces no history index and replaces no verified history read.
Consumers making decisions from history must freshly read it and use
`verifyHistoryEntries` before acting.

For an intentional caller-selected subset, supply a bare array (or a legacy
receipt-free `{ "items": [...] }` document):

```bash
npx pm-changelog --input selected-items.json --stdout --version 1.2.0
```

The caller owns that subset's scope. A bare array cannot prove whole-tracker
completeness, so when replacing a full changelog, supply all intended history.
To recover from a refused PM envelope, re-read the chosen scope without paging,
omissions, or output compaction rather than discarding its receipts.

Use `--pm-bin` to select a pinned or wrapped pm command. It accepts a directly
executable program (including POSIX executable wrappers), or a `.js`, `.mjs`
or `.cjs` entry file. JavaScript entries run through the same Node runtime as
pm-changelog and do not need execute permission. Relative entry paths resolve
against `--pm-cwd` when supplied, or the current directory otherwise.
Windows `.cmd` and `.bat` shims are not supported. Point at the underlying
JavaScript entry instead, for example:

```bash
npx pm-changelog --pm-bin ./node_modules/@unbrained/pm-cli/dist/cli.js --mode prepend --version 1.2.0
```

Pass runner-specific arguments and a working directory:

```bash
npx pm-changelog --pm-bin ./pm-wrapper --pm-arg --profile --pm-arg ci --pm-cwd "$GITHUB_WORKSPACE" --mode prepend
```

Generate one section per `release` metadata value:

```bash
npx pm-changelog --group-by release --mode prepend --output CHANGELOG.md
```

Make pm item IDs clickable links to their `.toon` files on GitHub:

```bash
npx pm-changelog --group-by release --mode replace \
  --item-url-base https://github.com/owner/repo/blob/main/.agents/pm
```

Rebuild the full changelog from actual git release tags:

```bash
npx pm-changelog --all-release-tags --mode replace --output CHANGELOG.md \
  --item-url-base https://github.com/owner/repo/blob/main/.agents/pm
```

`--all-release-tags` creates a newest-first Unreleased section for pending
closed items, then one section per matching Git tag. Section dates come from
the tag commit timestamp. A `release` field that matches a known tag, such as
`v2026.05.24-7`, takes precedence over timestamps. An unpublished late-recorded
close moves to the pending section. For items without a matching declaration,
placement uses `completed_at`, then falls back to `closed_at`, `updated_at`
and `created_at`. Versioned sections with no entries require `--include-empty`.
Unreleased appears when it has entries.

Before building any windows, full-history generation, checks, previews, and
audits verify local release refs against the configured `--remote` (default
`origin`). A release tag advertised by the remote
but missing locally is advisory only when its target is a strict descendant of
the checked-out HEAD. This covers CI that checked out before a later release.
When no mismatch blocks the check, the warning goes to stderr, leaving Markdown,
JSON, and TOON output intact. A refusal includes the advisory in its error
message so the entire stderr payload remains valid JSON.
A moved same-name tag still refuses because its local target can affect the
output. Missing tags at HEAD, in its history, or on diverged history also
refuse with `release_tags_stale`. Local-only tags are accepted.

A check has one exception. With `--release-version-from-package`, a missing tag
at HEAD that names the package version is accepted, because a release can push
its tag while the check runs. Generation still needs the tag.

If a missing tag's target object is unavailable locally, verification requests
the missing object ID with its ancestry from the selected remote. One fetch
has a five-second transport deadline and leaves refs and `FETCH_HEAD` intact.
A failed fetch or unclassifiable target refuses with an error message that
names the possible CI race. The remedy is the executable refresh command,
`git fetch --tags --force origin` (or use the selected remote). Shallow
checkouts still refuse and must fetch full history and tags before retrying.

If the remote is missing, exceeds the five-second listing deadline, or returns
more than 1 MiB of tag data, the command warns once on stderr and uses local
tags. The listing warning includes the deadline or output limit and any
transport shutdown failure or unconfirmed exit. Git stderr and remote
configuration stay private. An unreadable local listing also warns instead
of claiming a mismatch. A reachable remote with no release tags is valid.

Use `--no-verify-remote-release-tags` for an intentional local-only run, such as
an isolated packaging checkout with complete local tag history. The flag skips
the remote read, not the existing Git-history requirement. A source tarball
without a Git repository must omit `--all-release-tags` and use tracker-only
generation or `--milestones`.

Full file writes, checks, and previews use the same release selection. A
released section comes first from the latest release tag that contains the
section's own tag and whose committed changelog holds a usable copy, then from
the section's own tag. A later tag records the latest published copy of every
older section, so a correction that a later release shipped is kept, while an
edit made on the branch after the newest tag is replaced.

- Every later copy comes from one line of history: the releases on HEAD's
  first-parent chain. Copies from a merged maintenance branch are never mixed
  in, even when a later release follows the merge, so an entry that a release
  moved between sections cannot vanish. For a release that no release on the
  line contains, such as a squash-merged maintenance release, the line's
  releases that come before it in window order count as later releases.
- Only a tag whose changelog publishes its own release section is a source,
  so a validation or build tag that matches the release names is not.
- Within that line, ancestry decides, not commit time: the choice is the first
  usable copy in window order that no other usable copy descends from. Tags
  that share a commit time are ranked correctly, and a tag without a usable
  copy never changes the choice.
- A later copy that a release published empty is kept, because a later
  release can move a section's entries elsewhere.
- A later copy is skipped when it ends inside an open code fence, HTML block or
  comment that would hide the next release heading. The exception is the
  oldest release's copy at the end of its file, which nothing follows.
- Copies are read through their tag refs, and `refs/tags/<tag>` and `<tag>`
  select the same copy. The own tag's copy is used as its release published it.

A block from a release tag is eligible only when its
reference-style links, images, and footnotes resolve to definitions inside that
block. The inherited committed section is the next source. Replace mode and standalone exports require that
section to be self-contained too. Prepend mode keeps the file's preamble and
checks inherited link destinations against the committed file. When neither committed
source supplies a usable section, regeneration reconstructs it from the tracker.

#### Restore a correction lost in a later publication

When a newer release has already published a shortened section, identify the
last tag with the correct text. Review the diff for that section and commit a
version-to-tag map in the **Git root's `package.json`**. For example, to take
the 2026.11.26 section from the release that shipped on December 12, use

```json
{
  "pmChangelog": {
    "publishedSectionOverrides": {
      "2026.11.26": "v2026.12.12"
    }
  }
}
```

Fetch the release tags and run the project's full `--all-release-tags`
generation, then repeat with `--check`. Review the original section's links
and their positions. The override replaces the entire published block. A
later release may also have credited some of the same entries under a new
heading. Other sections keep their normal sources.

Keys use release identity, so `v2026.01.02` and `2026.1.2` name the same
section. Declare each version once. Values are exact Git tag names, optionally
prefixed by `refs/tags/`. A source must be the release's own tag or one of
the eligible later tags described above, reachable from HEAD, with its own
release heading and a self-contained, usable copy of the selected section.
An invalid selection fails with `INVALID_PUBLISHED_SECTION_OVERRIDE` before
writing. Branches, revision expressions and untagged edits cannot supply it.
The history file selected by `--history-path` also applies to overrides.

Writes, checks, Markdown previews and tagged exports share that selection.
Empty Unreleased windows are skipped before applying `--limit` unless they
are included in the output. Overrides for excluded releases are still
validated. An override whose Markdown reference label points to a different
destination in another emitted release fails with
`INVALID_PUBLISHED_SECTION_OVERRIDE` before writing or exporting.
The SDK reports `publishedSectionOverrides` on the result. CLI `--json` and
pm JSON and TOON receipts use `published_section_overrides`, with `version`,
`tag` and `redundant` for each selected override. If a check error exceeds the
host's diagnostic budget after replay guidance is removed, it reports how
many rows were omitted in `published_section_overrides_omitted_count`.
When the error drops structured drift samples to make room for the selection,
`drift_omitted` marks their omission and the error text summarizes the drift.
The `--changelog-json`
document includes the source block's `markdown` alongside that metadata.
Its item records, summaries and claim audits still describe tracker data.
Tracker-only and milestone generation need no Git history.

After the next release, fetch tags and check again. When the newest eligible
published block matches the selected bytes, the command prints a removal
notice and reports `redundant: true`. Remove that entry in a reviewed change
and verify that regeneration leaves the file unchanged.

#### Keep the date from the release's own tag

When a later tag carries the right body but a different release date, add
`headingTag` to a body-tag override.

```json
{
  "pmChangelog": {
    "publishedSectionOverrides": {
      "2026.11.29": {
        "tag": "v2026.12.14",
        "headingTag": "v2026.11.29"
      }
    }
  }
}
```

Use the literal `v` followed by the normalized section version for
`headingTag`. That tag must be on HEAD's first-parent history and publish
the same release heading as the body source, with a valid `YYYY-MM-DD` date
in each heading. Only the date may differ. The body source still supplies
the line endings, subsections, bullets and reference definitions. Invalid
selections produce `INVALID_PUBLISHED_SECTION_OVERRIDE` with a remedy.

Writes, checks and previews apply the same date selection. JSON and TOON
receipts keep the body source in `tag` and include the separate `headingTag`.
The structured changelog document uses the selected heading in the release
row and in the published Markdown. A later publication makes the override
redundant once it matches the combined heading and body.

`headingTag` requires a replacement `tag` and can accompany
`relocateDisplacedEntries`. An additive `restoreMissingEntriesFrom` override
continues to retain its current heading.

#### Restore missing bullets alongside later additions

Use `restoreMissingEntriesFrom` when you need the earlier bullets and the
newest published section's current heading and entries.

```json
{
  "pmChangelog": {
    "publishedSectionOverrides": {
      "2026.11.26": { "restoreMissingEntriesFrom": "v2026.12.12" }
    }
  }
}
```

The same tag eligibility rules apply. This form preserves the current
published block. When a subsection in both copies consists of unindented
top-level unordered bullets with no nested lists, the generator can place
missing bullets next to retained published neighbours. It uses that splice
only if it produces one tight list, keeps the restored bullets in source
order, and preserves every occurrence and its Markdown. Otherwise it
appends missing bullets in source order using the existing block separators.
A missing subsection is created from its source heading. Matching uses the
heading chain and the full bullet Markdown.
Line endings and CommonMark backslash escapes of ASCII punctuation are
normalized for comparison when the Markdown parses the same way. The
published text retains its original spelling. An escape-only match adds zero
to `restoredEntryCount` in JSON and TOON receipts.

If an insertion would add a second entry for the same linked item or GitHub
issue or PR, the restore fails with `PUBLISHED_SECTION_RELOCATION_CONFLICT`
and names the item. The check considers other subsections, incoming
relocations, and the dependency notes selected for publication. Regeneration
can keep a pair of existing entries when the committed base already contains
both with the same text and subsection placement. Entries without an
identifiable link still match by bullet text and original subsection.

The Markdown parser checks eligibility before planning an additive restore.
The changelog inputs and the source tag's selected section must be free of
link reference definitions and footnote definitions, including unused or
already-shadowed definitions. A definition elsewhere in the changelog makes
even a literal bracketed entry such as `[Enter]` ineligible. Restored entries
may contain inline links and escaped text such as `<name\>`. Raw HTML,
reference-style links and images, and footnote references in a restored entry
cause a refusal. Fenced and indented code blocks anywhere in the target
published section cause a refusal, including an unclosed fence at the end.
A restored entry that would introduce a code block in the target section
also causes a refusal, so a later publication can still pass this check.
The eligibility error identifies the release and the reason.

The subsection check still requires every bullet at its original heading
chain. If repeated headings in the source have an earlier empty or prose-only
occurrence missing from the target, restoring a bullet that depends on that
occurrence is refused.

Run full-history generation and `changelog:check` with the usual project
options. Markdown previews, checks and exports use the same insertion plan.
The override receipt includes `restoredEntryCount`, and the structured
changelog document includes the resulting block's `markdown` with the same
dependency-note selection. When the newest published copy already contains
every source bullet, the receipt reports zero and marks the override redundant. Configure this form by itself
for a version. The `tag` and `relocateDisplacedEntries` fields belong to the
replacement form.

#### Relocate entries displaced by a restoration

Use the object form of a published section override to reconcile the entries
removed by restoring that section. The `relocateDisplacedEntries` map pairs
each displaced top-level Markdown list item with the exact Git tag of the
release that actually shipped it. Copy the full list item, including its
marker, continued lines and links. Review the release tags to identify the
destination. One tracker ID can appear in more than one historical completion.

```json
{
  "pmChangelog": {
    "publishedSectionOverrides": {
      "2026.11.29": {
        "tag": "v2026.11.29",
        "relocateDisplacedEntries": {
          "- Closed: Resolve the import error ([#42](https://github.com/example/project/issues/42))": "v2026.12.03"
        }
      }
    }
  }
}
```

Generation compares the restored block with the newest eligible published
copy. It appends each displaced entry, preserving its Markdown and reference
definitions, under **Published corrections** in the reviewed destination. An
identical entry already in that section is kept once. The destination must be
a later first-parent release with its own usable published section. A missing
mapping, missing tag, draft or merged side-branch target fails with
`PUBLISHED_SECTION_RELOCATION_NO_TARGET`. Ambiguous or stale entry text, or
conflicting Markdown definitions, fail with
`PUBLISHED_SECTION_RELOCATION_CONFLICT`. These errors leave the file unchanged.

For a read-only report, run the usual full-history generator with
`--check-preview --json`. In the hosted command, use `pm --json changelog generate
--all-release-tags --check-preview` with the project's usual options. The SDK
returns the same plan from `writeChangelog({ ...options, check: true })` or
`createChangelog({ ...options })` with Git release windows. The
`published_section_overrides` wire field (`publishedSectionOverrides` in the
SDK) adds `restoredHeading` and `displacedEntries` to each object-form override.
Each entry records its original Markdown, target version, tag, heading and
whether it was relocated or already present. Scoped exports validate the full
published correction plan before selecting headings. They report the same
refusals as a full export, including conflicts in hidden sections. Use full-history
writes to apply both sides together. A scoped file write that restores a source
requires its hidden destination to already contain the entry. Once a later release
publishes the fully corrected changelog, a redundant override can be removed.

On the next regeneration, callers' committed changelogs drop any legacy empty
`Unreleased` / `No changes.` block. Prepend mode also removes a pending heading
whose body is blank or exactly `No changes.`, even if its release already exists
or no new release sections are generated. Meaningful pending bodies are kept.
List and quote containers (including nested and unterminated fences) end at their
block boundaries, preserving later release history.
Thematic breaks such as `* * *` take precedence over list markers. The boundary
scanner tracks at most 32 nested list/quote containers; deeper markers remain
ordinary content so malformed changelogs cannot grow unbounded parser state.

Headings inside backtick or tilde fenced examples do not define release sections
or count as committed release headings for dependency-only notes. Retained
Markdown keeps its indentation and hard-break spaces during prepend merging.

Within each section, entries with `completed_at` or `closed_at` come first,
newest completion first (ties use title, then ID). Entries without a completion
timestamp follow, ordered by `created_at` newest first, then ID ascending;
missing or invalid creation dates sort last. This includes legacy closed items
without completion fields. Comments, linked files, tests and claims do not
change this order. Entries without completion fields compare ID/title ties by
UTF-16 code units, independent of the machine's locale. Completed entries retain
their existing title/ID tie comparisons. A nonempty but invalid completion timestamp retains the
SDK's completion precedence (`completed_at` before `closed_at`): it sorts after
valid completions and before entries without completion fields, by title then ID,
when declared or verified release membership includes it. Timestamp placement
continues to exclude invalid completion dates.
Markdown, release notes, `--check`, JSON and summaries share
the same ordering, including entries placed by declared release, verified
membership or timestamps within the same release window. Release-window
placement still uses the timestamp rules
above, so a metadata write can still change placement when a window relies on
the legacy `updated_at` fallback.

Contributor lists use case-insensitive lexical handle order. Case-only aliases
are deduplicated using the lexically smallest original spelling; `assignee`
still takes precedence over `author`. Breaking Changes lists explicitly use the
completion-first, then creation/ID order above in both Markdown and JSON.
Type, status and label groups retain first appearance in that canonical entry
order, and summaries retain their section's entry order. Release-placement
diagnostic samples keep their placement-time chronology.

For live tracker reads, the CLI and extension also verify undeclared items against
the item state stored in each tag. Work completed on a branch before an unrelated
release stays `Unreleased` until the first tag contains its selected status. A
pending release being prepared can include that work before its tag exists.
Release declarations take precedence over timestamp placement. A close that
missed its nominal tag uses the late-recording rule below. Tags with no tracker
documents retain historical timestamp placement. Membership reads use Git blobs
and the public pm SDK parser, and malformed evidence fails generation.
This behavior is tracked in [pmc-3jq8](https://github.com/unbraind/pm-changelog/blob/main/.agents/pm/issues/pmc-3jq8.toon).
Tagged items use their tag's settings and schema files, so later schema changes
do not invalidate historical metadata. Repository-root and symlinked tracker
paths are supported; schema references outside the tagged repository cannot
provide versioned evidence and fail generation. These compatibility guarantees
are tracked in [pmc-j6cb](https://github.com/unbraind/pm-changelog/blob/main/.agents/pm/issues/pmc-j6cb.toon).

Reopening a canonical item also preserves its earlier shipped completions. The
original title, category, body and type folder come from the first tag containing
that completion; unchanged later tags do not repeat it. A new completion stays
pending until a tag contains that completion, even when an older tag already
contains the same item in a closed state. Only `completed_at` or `closed_at`
establishes a distinct occurrence; administrative `updated_at` changes do not. Dated current completions require a
matching dated tag record; an undated closed snapshot cannot prove that occurrence.
Current release declarations follow the same late-recording rule.
Tracked in [pmc-reopened-history](https://github.com/unbraind/pm-changelog/blob/main/.agents/pm/issues/pmc-reopened-history.toon).

API callers needing both occurrence preservation and membership verification can
use `createChangelog({ ...options, ...await resolveGitReleaseHistory(options, pmRoot) })`.
Import `resolveGitReleaseHistory` from `pm-changelog`; it returns a new item array
plus placement corrections without mutating the tracker or caller input. Pass
`gitCwd` and `changelogPath` with the release windows to account for closes
that reached the release branch after their nominal tag.

Tagged schema verification removes its temporary directory on either outcome.
If verification and removal both fail, the SDK and commands report the original
verification error. A permanent removal failure after successful verification
also fails the call, before Markdown, JSON, or TOON output is produced.

Pure API inputs and standalone `--input`/`--stdin` documents retain timestamp
placement because they need not describe the local tracker. SDK callers can opt
into the same verification by passing
`releaseMembership: await resolveGitReleaseMembership(options, pmRoot)` alongside
their existing `options` to `createChangelog` or `writeChangelog`. Import
`resolveGitReleaseMembership` from `pm-changelog`. Selection diagnostics report
corrected visible entries under `attribution_provenance.release_membership`.
Pass the exported `readTrackerDocumentIds(pmRoot)` set as the resolver's third
argument to restrict membership to ids the current tracker documents.

When `--all-release-tags` meets `--stdin` or `--input` while an explicit
`--pm-root` names a tracker that holds `settings.json` inside a Git work tree,
the supplied items that the current tracker documents borrow that tag-tree
membership too. An item not done in a tag's tracker tree moves to the next
window whose tag shows it done, or to the pending/Unreleased window; with no
later window it appears in no section and the existing `closed_item_omitted`
"no release window matched" warning reports it. Supplied ids without a current
tracker document keep timestamp placement, preserved published sections stay
verbatim, and runs without `--pm-root`, non-Git roots, and runs without
`--all-release-tags` behave exactly as before.

Pair `--all-release-tags` with `--release-version-from-package` (or `--version v<x>`) to insert a section for the pending release before the tag is created — for example during CI when bumping `package.json` ahead of `git tag`.

The pending-release section is only correct when a release is actually being cut. In a package whose `package.json` version has never been released or tagged, that version is a placeholder, not a release — the generator would otherwise emit a heading that asserts a release that never happened. Pass `--no-pending-release` to say "nothing is being released right now": the pending window is suppressed and the leading `Unreleased` window is kept instead.

Each item entry becomes a link: `- Fix something ([pmc-abc](https://github.com/owner/repo/blob/main/.agents/pm/issues/pmc-abc.toon))`. The type subdirectory (`issues/`, `tasks/`, `chores/`, `features/`, `epics/`) is resolved automatically from the item's type.

## Opt-in enhancements

All of the following flags are strictly additive: omitting them produces byte-for-byte identical output to earlier versions, so they are safe to adopt incrementally in CI.

Group items inside each release by type, status, or tag instead of the default keep-a-changelog categories:

```bash
npx pm-changelog --stdout --section-by type
npx pm-changelog --stdout --section-by label
```

Render Conventional-Commits headings (`Features`, `Bug Fixes`, `Documentation`, ...) while keeping the default category bucketing:

```bash
npx pm-changelog --stdout --conventional
```

Append a per-release contributor list (from `assignee`, falling back to `author`):

```bash
npx pm-changelog --stdout --contributors
```

Trim large histories to the most recent releases or to releases at/after a version:

```bash
npx pm-changelog --all-release-tags --stdout --limit 10
npx pm-changelog --all-release-tags --stdout --since-version 2.0.0
```

Emit a structured changelog document (releases -> sections -> items) for downstream tooling:

```bash
npx pm-changelog --all-release-tags --changelog-json > changelog.json
```

A document item can include the optional string `late_declared_release` when
its note qualifies for the [late-recorded closure marker](#late-recorded-closures).
The field is also available on SDK section items and structured summary entries.
Use `pm --output-format toon changelog generate --changelog-json` for the
same document in TOON.

Surface breaking changes in a dedicated section. An eligible item can signal a
breaking change with a truthy `breaking` flag on the item or in its metadata,
an explicit `breaking` or `breaking-change` tag, or the standalone word
`breaking` in its type or title. Phrases such as `non-breaking`, `not breaking`,
and `no breaking` are ignored when matching the word. Ordinary breaking items
also appear in their normal category. Linked deliveries and SDK contract
declarations each render once.

```bash
npx pm-changelog --stdout --breaking-changes
```

Get a suggested semver bump from the in-scope items (breaking -> major, feature -> minor, fix -> patch). Printed as JSON to stdout; never writes the changelog and never alters default markdown. It is also embedded in `--changelog-json` output when combined. The suggestion is computed from the **same items that actually render**, so combining it with visibility flags (`--limit`, `--since-version`) bases the bump only on the visible release sections — never on releases hidden from the output:

```bash
npx pm-changelog --suggest-semver
npx pm-changelog --changelog-json --suggest-semver
npx pm-changelog --all-release-tags --limit 1 --suggest-semver   # bump for just the newest release
```

Append a short preview of each item body to its entry (first N characters, single-lined; truncated with an ellipsis when longer). When sourcing items from `pm` directly, the CLI requests bodies through its canonical unbounded whole-tracker list with `--include-body`; the extension loads them on demand. The preview falls back to the item `description` when the body is empty, so it always has content against real pm items:

```bash
npx pm-changelog --stdout --body-preview 80
```

Prefix section headings with conventional emoji (`Added 🎉`, `Fixed 🐛`, ...; unknown custom headings pass through unchanged):

```bash
npx pm-changelog --stdout --emoji-prefix
```

Append compact per-item metadata when release notes need enough context to
stand alone outside pm:

```bash
npx pm-changelog --stdout --include-metadata
```

Emit an item-selection diagnostics report so agents can explain why expected
items were excluded (status, time windows, release windows, or visibility
limits). With `--json` / `--changelog-json`, the report is returned as
`selection_report`; with plain markdown output it is printed to stderr. The
report includes `attribution_provenance` — how many visible items were placed
in their release window from the authoritative `completed_at` versus an
inferred fallback (`closed_at`/`updated_at`/`created_at`), which fallback
fields were used, and a bounded sample of the inferred item ids — so a
maintainer can spot a shipped-but-late-closed item that dated into the wrong
release:

```bash
npx pm-changelog --stdout --json --explain
npx pm-changelog --stdout --explain
```

The same flags are available on the pm extension command:

```bash
pm changelog generate --stdout --section-by status
pm changelog generate --stdout --conventional --contributors
pm changelog generate --changelog-json
pm changelog generate --stdout --explain-selection
```

Attribute work to the release that actually shipped it, instead of to whenever the tracker was closed:

```bash
pm update <id> --release 2026.6.1
npx pm-changelog --stdout --release-version 2026.7.24 --respect-item-release
```

In multi-agent workflows a fix often ships in one release while its tracker is closed during a later
one. Because item placement otherwise derives from the authoritative `completed_at` (then the inferred
`closed_at`, `updated_at`, and `created_at` for legacy records), closing such a tracker can inject months-old work into the current release — the reason
shipped-but-unclosed items accumulate. `--respect-item-release` pins any item that declares a
`release`: it is kept when the release matches the generated version (no matter what its timestamps
say) and dropped otherwise, including from an unversioned `Unreleased` window. `--all-release-tags`
already honors this field, so the flag is what makes `changelog:check` and release notes agree
with the rebuilt history. Items without a declared release keep the plain time-window behavior.

### Late-recorded closures

A close that missed its release belongs in Unreleased and then in the next
release being prepared, even if an importer declared the old release. This
covers an item completed before its declared tag and closed after the
latest published boundary, as well as a close recorded earlier on a branch
that reached first-parent history after the tag. Placement uses the close transition or the commit that brought
it into that history. An explicit `--since` still limits notes by that time.
A reopened item can have a new close while its first entry stays published.
A later tag that copies the original bullet in the same section preserves the
bullet's original publication time.

A new note for a late-recorded close ends with a marker when its declared
release matches a known published tag and differs from the note's section.

```markdown
- Restore saved-file loading (project-42) (recorded late, declared release v2026.12.07)
```

The suffix reports the tracker's declaration. The release tag alone does not
establish where the fix shipped. Missing declarations, unknown tags and
declarations that match the section leave the note plain. Published Markdown
keeps its text and order, including any marker already present. With
`--all-release-tags`, ordinary `--check` treats changes confined to pending
notes as advisory. For a single untagged release, only late-marker differences
are advisory in the prepared section. Use `--check-pending` to require the
pending notes to match.

When a release is being prepared, generation and file checks fail with
`unreleased_item_omitted` if an eligible closed item would disappear from
both the prepared section and Unreleased. The diagnostic names the missing items.
The check uses Unreleased from the working changelog, HEAD, and the branch's
recorded base. It can detect the omission even after a draft has been committed.

Prepend writes and standalone Markdown previews use the same release merge.
Release sections outside the selected range still provide publication evidence
when they survive in the output. If a committed note for a first close already
stands in the merge baseline, it keeps its release even if the tracker names a
different release or lacks a completion time. For other placements, a matching
release pin takes precedence, followed by history for the occurrence and normal
Git or tracker placement. A history note establishes publication
when a tag or the committed base contains it and its release cut includes the
completion. A tag cut includes its whole boundary second. A late close without
stronger evidence can keep the destination's release assignment, but a draft
note cannot override a pin to the next prepared release. An existing
note in an unlisted release can stay there without another note in the selected
range. The writer settles placement before filtering empty sections and applying
the release range. The final merged text must keep the closed items in the
selected render and eligible closed items already listed in the destination
or staged history. The check uses the merge's release headings and accepts a
rendered reference from either record when they share an item ID. A frozen
published block supplies the notes for its release. Tracker entries absent
from that block use the advisory below. If a required note
is missing, prepend refuses with `released_item_omitted` and exit code 1.
To retain the note, narrow the release range with `--limit` or
`--since-version`, select a published section containing it, or pin the item to
the next prepared release.

When a selected closed item names an already-published release and appears
nowhere in the resulting changelog, `closed_item_omitted` identifies the item,
the release and the reason. Full, unbounded tag history also warns if a
selected close matches no window. The diagnostic applies to file generation,
checks, file previews and `pm changelog export`. The CLI writes it to stderr.
Standalone `--json`, hosted JSON and TOON receipts, and the SDK writer
also expose it in the optional `warnings` array. A failed hosted check
includes the warnings, and `published_section_omitted_items` when a preserved
section dropped those ids, in its structured error details when they fit.
It reports `closed_item_omitted_count` and drops that grouped list if the
details need to be compacted. `--explain-selection` adds the same remedy hint
to those details only while the warning list itself fits.
By default the warning leaves the changelog and the check's exit status unchanged.
Add `--fail-on-omitted` to make that advisory fail a publication check.
When multiple selected records share an id, a reference to any of them anywhere
in the resulting changelog clears both the warning and its
`published_section_omitted_items` receipt entries.

A preserved published section can also drop an item that its release window
attributes to it. This happens, for example, when the tracker closure was
recorded before the tag but merged after it. Receipts then group those ids by
release in `published_section_omitted_items` (`[{ version, ids }]`). These are
the standalone `--json` receipt, hosted JSON and TOON receipts, `pm changelog
export`, the `--changelog-json` document and the SDK result's
`publishedSectionOmittedItems`. `--explain` and `--explain-selection` add one
hint per release that names up to three ids and the remedy: pin `release:` to
the version the next release will publish, which takes effect once that version
is prepared (a pending window or tag matches it). The key is absent when nothing
is omitted. Like the warning, it never changes the written changelog or an exit
status.

```sh
pm-changelog --all-release-tags --check --fail-on-omitted
pm changelog generate --all-release-tags --check --fail-on-omitted
```

The flag works with `--check`, `--check-pending`, and `--check-preview`.
A failure reports `code: closed_item_omitted`, `exit_code: 1`, the
original `warnings`, and `published_section_omitted_items` when a preserved
section dropped those ids. The standalone
CLI writes the failure receipt to stderr. The installed `pm` command
renders it in the selected output format, including JSON and TOON. Checks
leave the changelog file untouched.

Use `{ check: true, failOnOmitted: true }` or
`{ checkPending: true, failOnOmitted: true }` with SDK `writeChangelog`
or `createChangelog`. Both throw `ChangelogOmissionError` with the same
receipt. `createChangelog` and its Markdown wrapper `generateChangelog`
check the projected publication without a file comparison. Using the option
without a check, on an ordinary stdout projection, or on a report such as
`--summary` fails with
`fail_on_omitted_requires_check`.

`completed_at` is the **authoritative** completion time (recorded by pm-cli ≥ 2026.7.29 separately
from tracker close time); `closed_at`, `updated_at`, and `created_at` are **inferred fallbacks** used
only when `completed_at` is absent. `--explain` reports this provenance as `attribution_provenance`:
how many visible items were placed authoritatively versus from an inferred fallback, which fallback
fields supplied the inferred timestamps, and a bounded sample of the inferred item ids. An item in
the inferred sample is the candidate for a shipped-but-late-closed tracker that dated into the wrong
release — inspect it, set `completed_at` (or pin it with `--release`), and regenerate.

Keep tracked-but-not-user-facing items out of the changelog entirely:

```bash
pm update <id> --add-tags changelog:ignore
npx pm-changelog --stdout --exclude-tag changelog:ignore
npx pm-changelog --stdout --exclude-tag changelog:ignore,upstream-tracker
```

Upstream issue mirrors, internal chores and superseded work are legitimate pm items but are not
changes to the package. `--exclude-tag` drops them from every generation path while leaving the item
and its history untouched in the tracker. Both flags are reported by `--explain`
(`excluded_counts.item_release` / `excluded_counts.excluded_tag` with sample ids and hints).

## Options

| Option | Default | Description |
|---|---:|---|
| `--output <file>` | `CHANGELOG.md` | Output destination |
| `--history-path <file>` | `CHANGELOG.md` at the Git root | Repository-relative source of published release blocks |
| `--stdout` | false | Print markdown instead of writing a file |
| `--input <file>` | - | Read pm JSON from a file |
| `--stdin` | false | Read pm JSON from stdin |
| `--pm-root <dir>` | - | Run an unbounded `pm --pm-path <dir> --output-budget unbounded --output-limit unbounded list --all --json` read |
| `--pm-bin <file>` | installed pm | Native executable or JavaScript entry (.js, .mjs, .cjs) |
| `--pm-arg <arg>` | - | Extra global argument passed before the canonical list command; repeat for multiple args. Forwarded SDK `--path` / `--pm-path` selectors also select status roles, link checks and git release history. |
| `--pm-cwd <dir>` | - | Working directory for running pm |
| `--version <version>` | `Unreleased` | Version heading for the standalone CLI |
| `--release-version <version>` | - | Compatibility alias for `--version` (matches extension syntax) |
| `--release-version-from-package` | false | Read the version heading from the nearest `package.json` |
| `--date <date>` | resolved tag date when available, otherwise current UTC date | Release heading date text; `YYYY-MM-DD` is recommended, and an explicit value is rendered verbatim and overrides the default |
| `--since <date>` | - | Include items changed on or after date |
| `--since-previous-tag` | false | Derive `--since` from the previous git tag. If the current release tag exists, the previous tag before it is used; otherwise the latest tag before `HEAD` is used. Fails with an `E_MISSING_TAG_HISTORY` diagnostic when tag history is incomplete — a shallow clone, or a `--no-tags` clone regardless of local tag count — naming the exact recovery for the detected state (e.g. `git fetch --tags --unshallow`, or `git config --unset remote.origin.tagOpt && git fetch --tags` for `--no-tags`). |
| `--until <date>` | - | Include items changed on or before date |
| `--until-release-tag` | false | Derive `--until` from the current release tag when it exists (`v<version>` or `<version>`). Useful after a release tag has been created so post-release tracker changes do not move the published section. Fails with an `E_MISSING_TAG_HISTORY` diagnostic when tag history is incomplete — a shallow clone, or a `--no-tags` clone regardless of local tag count — naming the exact recovery for the detected state (e.g. `git fetch --tags --unshallow`, or `git config --unset remote.origin.tagOpt && git fetch --tags` for `--no-tags`). |
| `--all-release-tags` | false | Rebuild full changelog history from git release tag windows, including an `Unreleased` section for post-latest-tag closed items. Fails with an `E_MISSING_TAG_HISTORY` diagnostic when tag history is incomplete — a shallow clone, or a `--no-tags` clone regardless of local tag count — naming the exact recovery for the detected state (e.g. `git fetch --tags --unshallow`, or `git config --unset remote.origin.tagOpt && git fetch --tags` for `--no-tags`). |
| `--remote <name>` | `origin` | Configured Git remote to verify before generating or checking `--all-release-tags` output. |
| `--no-verify-remote-release-tags` | false | Intentionally trust local tags and skip the remote read. Local Git history is still required. |
| `--release-tag-pattern <glob>` | version tags, with or without `v` | Optional Git tag glob used by `--all-release-tags`; equivalent calendar padding aliases share one window. |
| `--no-pending-release` | false | Suppress the pending-release window `--all-release-tags` derives from an untagged `--version` / `--release-version-from-package`. Pass it when nothing is being released right now — a `package.json` version that has never been released or tagged is a placeholder, not a release — so the leading `Unreleased` window is kept instead of a heading that asserts a release that never happened. No-op when the version is already tagged, so release runs and healthy repos are unaffected |
| `--status <list>` | `closed` | Comma-separated statuses |
| `--group-by <mode>` | `version` | `version`, `release`, or `milestone` (controls how release sections are bucketed) |
| `--section-by <mode>` | `category` | Within-release grouping: `category` (default, keep-a-changelog), `type`, `status`, or `label` |
| `--conventional` | false | With the default `category` grouping, render Conventional-Commits headings (`Features`, `Bug Fixes`, ...) instead of `Added`/`Fixed`/... |
| `--contributors` | false | Append a `Contributors` list per release derived from item `assignee` (falling back to `author`) |
| `--limit <n>` | - | Keep only the most recent N release sections (only affects `--all-release-tags`/`--group-by` history output) |
| `--since-version <v>` | - | Keep only releases at or newer than version `<v>` (`Unreleased` is always kept; history output only) |
| `--changelog-json` | false | Print the full structured changelog document (releases -> sections -> items) as JSON to stdout. Distinct from `--json` (CI summary) |
| `--explain` | false | Emit item-selection diagnostics (`selection_report`) showing stage counts, exclusion reasons, sample items, completion-timestamp attribution provenance (`attribution_provenance`: authoritative `completed_at` vs inferred fallback counts and sample ids), and actionable hints |
| `--breaking-changes` | false | Show eligible breaking changes in a dedicated section per release. A linked delivery can qualify through either source record and appears once. SDK contract declarations keep their migration entry. |
| `--dependency-updates` | false | Add a `### Dependencies` section (listed last) to each release, with one bullet per Dependabot commit (`<type>(deps\|deps-dev): bump …`) between the previous and current release tags; a pending release reads to `HEAD`, and a history-rewritten previous tag falls back to the window's time bounds. A release with no closed items but such commits still gets its version heading. Multiple commits for one squash-merged PR (an extra, empty, commit) render a single entry: generated bullets deduplicate by PR number within the section, keeping the commit that carries the change, while published preserved sections keep their committed bytes. Also emitted in `--changelog-json` and `--summary`, and accepted by `pm changelog export`. PR numbers link to GitHub only when `--item-url-base` is a `https://github.com/<owner>/<repo>/…` URL. Not combinable with `--group-by release` or `milestone` |
| `--change-receipts <file>` | — | Read asserted dependency changes for the selected version windows. Git keeps its itemless default. Add `--dependency-updates` to include Git notes in every window. Incompatible with `--no-dependency-updates`. |
| `--export-change-receipts <file>` | — | Export dependency changes for one version or Unreleased. Requires Git and can run without a tracker. |
| `--suggest-semver` | false | Print a suggested semver bump (`major`/`minor`/`patch`/`none`) as JSON to stdout; never writes the changelog. Computed from the same visible release sections as the output (respects `--limit`/`--since-version`). Also embedded in `--changelog-json` output |
| `--body-preview <n>` | - | Append the first N characters of each item's body to its entry (single-lined, truncated with an ellipsis when longer). Loads bodies via `--include-body`; falls back to the item `description` when the body is empty |
| `--emoji-prefix` | false | Prefix section headings with conventional emoji (`Added 🎉`, `Fixed 🐛`, ...); unknown headings pass through unchanged |
| `--include-metadata` | false | Append compact item metadata (`type`, `status`, `priority`, `release`, `milestone`) to each entry |
| `--mode <mode>` | `replace` | `replace` or `prepend` existing changelog |
| `--json` | false | Print JSON summary for automation |
| `--check` | false | Check the file without writing. Unreleased-only drift is advisory. On failure, also prints a unified diff (`--- committed` vs `+++ generated`) to **stderr** so the cause is visible without rerunning the generator — the common case (a PR branch behind `main`, so the CI merge ref sees a release the branch lacks) shows up as a missing release section in seconds. Capped at ~200 diff lines with an explicit truncation notice |
| `--check-pending` | false | Strict read-only check including Unreleased and prepared release notes. Implies `--check`. |
| `--no-check-diff` | false | With `--check`, suppress the drift diff; the exit code is unchanged. For callers that only want the pass/fail signal |
| `--github-output` | false | Write summary fields to `$GITHUB_OUTPUT` |
| `--github-step-summary` | false | Append generated markdown to `$GITHUB_STEP_SUMMARY` |
| `--include-empty` | false | Keep empty versioned release sections as `No changes.` (the requested `--version` or tag windows with `--all-release-tags`). Empty `Unreleased` sections are always omitted. Without this flag, empty release sections are omitted. |
| `--include-links` | false | Include item `url` values in generated entries |
| `--item-url-base <url>` | - | Make item IDs clickable links to their `.toon` files; point to `.agents/pm` in the repo (e.g. `https://github.com/owner/repo/blob/main/.agents/pm`). The type subdirectory (`issues/`, `tasks/`, `chores/`, etc.) is derived automatically from each item's type. |
| `--item-ref-style <style>` | `auto` | How item IDs render as references: `auto` (blob link when `--item-url-base` is set, else a neutral label), `label` (always a neutral `(id)` — public-registry safe), `toon` (force the blob link), `github` (public issue/PR link from the item's `gh:owner/repo#N` provenance tag, falling back to a label) |
| `--exclude-tag <list>` | - | Omit items carrying any of these tags from every generation path (repeatable; comma-separated accepted). Case-insensitive, whitespace-trimmed. An ignore convention for tracked-but-not-user-facing items |
| `--respect-item-release` | false | Treat an item's `release` field (or `metadata.release`) as the authority for which single version window it belongs to: kept when it matches the generated version regardless of timestamps, dropped otherwise. `--all-release-tags` already honors the field; this makes the single-window path agree. Items without a declared release are unaffected |

## Dependency change receipts

A receipt is one UTF-8 JSON document with `schemaVersion: 1` and an ordered
`changes` array. Files can be up to 1 MiB and contain up to 2,000 rows. Extra
fields are refused. Each row has:

| Field | Value |
| --- | --- |
| `title` | Display title, up to 1,024 UTF-16 code units. HTML and autolink openers (`<` before a letter, `!`, `/` or `?`), control characters, line separators and bidi controls are refused. The existing dependency renderer escapes Markdown. |
| `mergedAt` | UTC timestamp, such as `2026-03-03T09:00:00Z`. Milliseconds are optional. |
| `release` | Version key of up to 128 characters, or `Unreleased`. Tag aliases normalize the same way as item release keys. |
| `prNumber` and `url` | A positive safe integer and an optional canonical HTTP(S) URL of up to 1,024 characters. No credentials, query or fragment delimiters (including empty ones), or unencoded opening parenthesis. The URL identifies a linked PR. An unlinked PR is identified by its number within the project. |
| `id` | Instead of `prNumber` and `url`, use a stable identifier of up to 192 characters made of ASCII letters, digits, dots, underscores, colons, slashes or hyphens, beginning with a letter or digit. |
| `commit` | Optional hexadecimal commit reference, 7 to 64 characters. This field is informational. |
| `selection` | Optional `git-range` assertion that Git selected the commit by tag reachability. Omit for time-based receipts. |

Use the version and date options you would use for a normal release.
`--date` labels the heading. `--since` and `--until` bound merge time
using the existing release-window rules. SDK callers can supply
`releaseWindows` for several releases. A receipt must name a selected
window. Receipt rows for historical tagged or milestone windows are
withheld unless the caller names that version explicitly. Existing
published section preservation still applies to file writes and exports.

The file is the author's assertion that the changes merged. The generator
validates the schema, release attribution and identities. It cannot verify
a merge. The Git exporter uses the selected commit's committer timestamp as
the asserted merge time and retains the dependency notes' display order.
Dates passed with `--since` and `--until` apply to every row, inclusively.
A `git-range` row may lie outside a window edge that a Git tag defines in the
current run, because Git selected it by tag and commit dates can be skewed.
SDK callers pass explicit dates as `receiptSince` and `dependencyCutoff`, and
tag-derived dates as `since` and `until` or in `releaseWindows`. The file
cannot authenticate a selection assertion.

Export covers one named release or Unreleased and does not load tracker items.
It refuses `--all-release-tags`, `--limit`, `--since-version`, and SDK
`releaseWindows` arrays with more than one window.

```bash
pm-changelog --version 1.2.0 --since-previous-tag --until-release-tag \
  --item-url-base https://github.com/example/widgets/blob/main/.agents/pm \
  --export-change-receipts changes.json
pm-changelog --version 1.2.0 --date 2026-03-03 \
  --change-receipts changes.json --stdout
```

The export atomically replaces the requested JSON file. It refuses receipt
input and read-only flags (`--check`, `--check-preview`, and `--check-pending`).
When importing, the existing itemless Git default still applies.
Use `--dependency-updates` to include Git notes in every window. Receipt
input is incompatible with `--no-dependency-updates`. Matching identities
and titles appear once within each release. The same PR may appear in several releases, such
as when it is backported. Git note order comes first, followed by
rows found only in the file in their file order. Reuse the same
`--item-url-base` for linked Git PR identities in a combined run. The file
contains the URL needed to render links on its own. Combined structured JSON also carries the matched receipt’s `pr_url`.

```ts
import { createChangelog, readChangeReceipts } from "pm-changelog";

const notes = createChangelog({
  items: [],
  version: "1.2.0",
  date: "2026-03-03",
  changeReceipts: readChangeReceipts("changes.json"),
});
```

The SDK also exports `exportChangeReceipts(path, options)` and
`ChangeReceiptError`. The latter exposes the same `code` as the CLI and
extension. `change_receipts_invalid` covers invalid files and schemas,
`change_receipts_duplicate` covers repeated identities with matching
titles, and `change_receipts_conflict` covers different titles for the same
identity. `change_receipts_window` reports a release mismatch.
`change_receipts_git` reports a missing or unreadable Git source, and
`change_receipts_write` reports a failed atomic export.

## TypeScript API

```ts
import { readPmItems, writeChangelog } from "pm-changelog";

const items = readPmItems({
  pmRoot: process.cwd(),
  pmBin: "./node_modules/.bin/pm",
});

const result = writeChangelog({
  items,
  output: "CHANGELOG.md",
  mode: "prepend",
  groupBy: "release",
  since: process.env.CHANGELOG_SINCE,
  includeLinks: false,
  itemUrlBase: "https://github.com/owner/repo/blob/main/.agents/pm",
});

console.log({
  action: result.action,
  changed: result.changed,
  items: result.itemCount,
  output: result.output,
});
```

Use `version` when a runner is generating one release section from the current job context. Use `groupBy: "release"` or `--group-by release` when pm items already carry release metadata and a runner should rebuild multiple sections in one pass.

Use `--all-release-tags` for a full project `CHANGELOG.md` that should reflect actual git/npm release history. Use the single-release `--release-version-from-package --since-previous-tag --until-release-tag` path for release note jobs that only publish the current tag section.

All tag-derived flags require complete git tag history. In a shallow clone (for example a `--depth 1` CI or sandbox checkout) they stop with a structured `E_MISSING_TAG_HISTORY` error naming the missing tag history and the recovery commands — `git fetch --tags --unshallow` for shallow clones, `git fetch --tags` for full clones that merely lack tag refs, `git config --unset remote.origin.tagOpt && git fetch --tags` for clones made with `--no-tags`, and the composed `git config --unset remote.origin.tagOpt && git fetch --tags --unshallow` for a shallow clone that is also `--no-tags` — instead of silently falling back to an incomplete window and misreporting a correct `CHANGELOG.md` as stale. Each entry in the diagnostic's `recoveryCommands` is independently executable and listed in run order. Outside a Git repository, or when Git is unavailable, the list is empty; tracker-only generation and `--milestones` are alternatives described in the message. A full clone with no release tags yet is unaffected: the first-release fallbacks (unbounded `--since`, pending-version windows) still apply.

For date-based release projects, prefer the package-owned release context flags instead of wrapper scripts:

```bash
pm changelog generate --release-version-from-package --since-previous-tag --until-release-tag --output CHANGELOG.md
```

Item links are omitted by default so public CI jobs do not accidentally publish private tracker URLs. Pass `--include-links` or `includeLinks: true` only when item URLs are safe to expose. When links are included, credentials, query strings, and fragments are stripped before markdown is emitted.

Pass `--item-url-base` or `itemUrlBase` to make item IDs themselves clickable links pointing directly to the `.toon` files in the repository. The tool derives the correct type subdirectory (`issues/`, `tasks/`, `chores/`, `features/`, `epics/`) from each item's type automatically — no configuration per type is needed.

### Changelog drift for wrapper checks

```ts
describeChangelogDrift(committed: string, generated: string, options?: ChangelogDriftOptions): ChangelogDriftResult
formatChangelogDrift(committed: string, generated: string, options?: ChangelogDriftOptions): string
```

Pass the same Markdown strings your wrapper compares. The functions do not
read files, regenerate content, or decide the check's exit status. By default
they ignore `Unreleased` bodies, like ordinary `--check`. Set
`pendingReleaseHeading` to the exact heading text (without `## `) to apply the
same scope to a prepared release. Use `checkPending: true` to include pending
notes, or `hideRowLinks: true` to withhold anonymous excerpts containing links
as in `--no-check-diff`.

```ts
import { describeChangelogDrift, formatChangelogDrift } from "pm-changelog";

if (committed !== generated) {
  const drift = describeChangelogDrift(committed, generated);
  console.error(formatChangelogDrift(committed, generated));
  if (drift.membership_changed) console.error("Review the item selection.");
}
```

The result is plain JSON. For a swap of two linked bullets it can look like this.

```json
{
  "verdict": "order_only",
  "membership_changed": false,
  "changed_releases": ["1.2.0"],
  "rows": [
    { "item": "pm-beta", "before": { "section": "1.2.0", "row": 1 }, "after": { "section": "1.2.0", "row": 2 } },
    { "item": "pm-alpha", "before": { "section": "1.2.0", "row": 2 }, "after": { "section": "1.2.0", "row": 1 } }
  ]
}
```

- `membership_changed` is true for a confirmed addition or removal, even when
  the two inputs have the same number of bullets. The verdict is
  `membership_changed` if confirmed, `membership_uncertain` if unmatched rows
  do not establish identity, `order_only` for a pure row reorder, and `other`
  otherwise. `other` includes identical inputs or differences outside the check scope.
- `changed_releases` and `rows` are bounded samples of up to five entries each.
  Rows describe moves, not unmatched additions or removals. Row positions
  are one-based within a release. A move without an explicit ID has
  `item: null` and a bounded `text` excerpt. A move identified by multiple IDs
  also has an `items` array.
- The formatter returns the exact `Drift:` diagnostic block from the built-in
  check for the same Markdown and scope, with no trailing newline. File
  status, classification, recovery advice, unified diffs, and checks that
  require tag-writer metadata are outside this Markdown-only API.

The package-root functions, options, and JSON shape are public API. Consume
the JSON fields in programs and use the formatter for humans. Display wording
can evolve with the built-in check. Internal check helpers are not public API.

## Declared SDK and CLI contract changes

An item can explicitly declare an observable caller contract change in its
`contract_change` metadata field:

```json
{
  "api": "listAllComplete",
  "before": "Rows were unordered",
  "after": "Rows use ID order",
  "migrate": "Sort explicitly for other orders"
}
```

With this extension active, author it using
`pm update <id> --field 'contract_change={"before":"Allowed","after":"Refused","migrate":"Handle the refusal"}'`.
Projects that independently register the same object field through `pm schema
add-field` use their declared `--contract-change` flag instead (SDK option
`contractChange`). Caller-supplied `PmItem` objects may also put the declaration
under `metadata.contract_change`; a non-null direct field takes precedence.
A null or absent direct field falls back to metadata; standalone null values
remain readable as incomplete declarations with audit gaps. `api` is
optional. Text is trimmed; JSON retains embedded newlines, while Markdown escapes
and flattens them like item titles.

Declared items appear once under `### Changed (SDK contract)`, including items
otherwise classified as Fixed, Security or neutral Closed. A closed issue-like
item without repair evidence publishes its declared entry there too, so callers
always see the migration line; the neutral `Closed:` wording applies only to
closures without a declaration. Every declaration on a rendered item publishes,
so audit remedies only ever describe assertions the changelog actually claims:

```markdown
- Repair default order: Rows were unordered → Rows use ID order. Migrate: Sort explicitly for other orders (example-id)
```

This dedicated group also applies with `--section-by`, `--conventional` and
`--breaking-changes`; declared items are not repeated in the Breaking Changes
list. Existing evidence checks still apply independently
of this presentation heading. Undeclared closures without repair evidence retain
the neutral Closed heading and wording, including in JSON and summaries. Unproven
closures never contribute to breaking or semver classification, even when a
declaration or breaking flag is present. The declaration
uses the single-line item title even with `--entry-from close_reason`,
including in JSON and compact summaries. Existing status,
non-change and release filters still apply. Undeclared items retain their existing
rendering. Tracker milestones freeze declarations with the rendered item.
Contract summary fields are normalized while projecting declared items; the
exported `formatSummaryLine` retains its existing formatting of caller-supplied
entries, including whitespace and line separators on undeclared entries.

For each published declaration, `--changelog-json` includes the same normalized
`contract_change` record on the item, alongside its `id` and `title`.
`pm changelog audit` maps the exact rendered line to the source item and reports a `migration` gap when `migrate` is absent,
blank or not text. Missing or malformed `before`/`after` values produce a
`contract_change` gap. Historical incomplete declarations remain readable;
Markdown shows explicit missing-field placeholders and JSON uses empty strings.
Contract-specific gaps apply only when the claim publishes a contract declaration,
including incomplete declarations on neutral Closed items, whose remedies describe
the placeholders the changelog actually renders.
Ordinary evidence checks (resolution, tests, receipts, delivery) still apply to
every item.
No contract change is inferred from a title, type, audience facet or breaking flag.

## Resolution summaries

Use `--entry-from close_reason` to publish fix prose while preserving a defect-shaped
tracker title. The field is recorded by `pm close` and can be corrected with
`pm update <id> --close-reason "Describe the fix"`.

```bash
npx pm-changelog --entry-from close_reason --mode replace
npx pm-changelog --entry-from close_reason --mode replace --check
pm changelog generate --entry-from close_reason
pm changelog export --entry-from close_reason
```

Persist the flag in generation, check, and release-notes scripts together. With
`--entry-from close_reason`, absent, empty, whitespace-only, or non-string
resolutions fall back to the item title.
The choice affects prose across all entry formats, while category, ordering, selection,
and semver continue to use tracker metadata and the original title. Explicit choices are
recorded as `entry_from` in standalone JSON receipts and structured documents; SDK callers
set `entryFrom`. A check warning on stderr identifies visible closed Fixed entries with a
recognized English defect title and no resolution, and prints the update command above.
Warnings are advisory and keep the drift exit status unchanged. See the
[full source and warning contract](../README.md#resolution-prose-for-release-notes).

With the flag omitted, Unreleased and newly prepared release notes for a done,
GitHub-imported bug report under **Fixed** use the closing PR title from
`github_close_reason` first, or from the same
`Closed on GitHub as …; closing PR <url> ("<title>")` receipt in `close_reason`
when an older importer wrote it there. The next source is the quoted title in a
`close_reason` that starts with
`Delivered by #<number> "<title>" (merged as <7–40 hex digits>)`.
The item title is the fallback. Automatic rendering uses only these sources.
pm has no changelog summary field, so no summary is used.
An explicit `--entry-from title` selects the item title.
Tagged release-note output uses the automatic wording when the published Fixed
section records an entry with that wording and the item's reference. Other
presentation flags, such as linked ids, metadata, links and body previews, do not
decide the match. Markdown, JSON and `--summary` compare against the copy of the
section that the publication selects, including a newer tag's correction or a
`pmChangelog.publishedSectionOverrides` source. Issues that the same pull request
closed share one Markdown entry with all their references. They stay separate when
an item link or body preview adds text of their own, and in a published section
that lists them separately. JSON and `--summary` keep one row per issue. The
selection retains the
original item title for sorting and classification. Published sections keep
their original wording.

### Registered item folders and link checks

Tracker reads resolve custom item folders through the same pm host's `schema list`
metadata, including extension registrations. The extension uses the active SDK
`resolveItemTypeRegistry().type_to_folder` map. Built-in folders retain their
existing names. No custom folder is inferred from its type name.

For caller-supplied items, pass the tracker's registry map as `itemTypeFolders`
to `createChangelog`, or retain the `itemFolder` metadata from `readPmItems`.
Unknown custom types without folder metadata fail with a diagnostic instead of
emitting a guessed link. JSON input can carry `itemFolder` on each custom row.

Use `--check-links` together with `--item-url-base` to verify every emitted
tracker link points to an existing file inside the pm root. File writes, checks,
and previews include the links in retained release sections. Validation rejects
paths and symlinks outside the root and runs before output. The package's `changelog:check` runs this check.
Public GitHub issue references and neutral labels have no tracker links to check.
The exported `checkItemLinks(markdown, pmRoot, itemUrlBase)` performs the same
validation for programmatic consumers.

## Linked GitHub deliveries

If a closed delivery cites an imported issue by its `gh:owner/repo#N` tag or
`github_url`, a native `related` dependency in either direction connects the two.
When exactly one mirror and one delivery match and both qualify for the same release
section, the delivery supplies the wording, category and position. For example,
`--item-ref-style label` produces:

```text
- Preserve release dates (demo-delivery) (demo-mirror)
```

The default and `toon` styles link both tracker IDs when a tracker URL base is set.
The `github` style keeps both IDs as labels. Structured changelog and summary
rows keep the delivery's `id` and add `linked_issue: { mirror_id }`. A claim
audit attributes the entry to both IDs. Importer citations are used for matching.
Label grouping uses the delivery’s first non-citation label.

An SDK caller can set `includeLinks: true` and provide `publicGithubRepositories`
as a set of lowercase `owner/repo` keys after verifying their current public
visibility. Matched public issues then have a `linked_issue.url` and a Markdown
issue link. Label style and `--no-links` omit that URL. The CLI and extension
expose the tracker IDs for paired sources because their importer records do not
attest to repository visibility.

A pair contributes the strongest eligible semver signal from either source and
counts as one change. With
`--breaking-changes`, the paired entry appears once under Breaking Changes in Markdown,
in the structured release’s `breaking_changes` array, and in the summary. SDK contract
declarations keep their migration entry. Each source follows the usual breaking rules,
including the evidence requirement for factual issue closures.

A paired entry uses the delivery’s authored SDK contract declaration when present
and otherwise takes the mirror’s declaration, including legacy metadata. The
delivery still supplies the title. The audit checks migration guidance for the
published declaration and retains both items’ closure and test evidence.

The mirror must have importer creation provenance and a matching source issue URL.
Shared citations alone, other dependency kinds, unrelated links, and one-to-many
matches keep their individual entries. Each record retains its own attribution when
the release windows differ. A frozen milestone uses the relationship evidence
from its capture, including captured competitors that were still open. Later
additions, edits, and deletions do not change that decision.
When upgrading, regenerate a checked-in changelog
containing eligible pairs once. Older rendering profiles can reproduce the two original entries.
