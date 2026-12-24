# Release and CI

## Local Release Gate

Run the full local release gate before tagging or publishing:

```bash
npm run release:check
```

The gate:

- Type-checks the TypeScript source.
- Builds and runs the TypeScript-authored test suite.
- Audits production dependencies.
- Verifies the packed file allowlist with `npm run pack:dry-run`.
- Packs and scans every archived file with `npm run pack:scan`, rejecting local
  machine paths and credential patterns in both names and contents. Diagnostics
  name only the file and rule, never the matched value: sensitive path segments
  become stable `[redacted:<rule>#<hash>]` placeholders, while clean names stay
  readable. Returned diagnostics (including JSON serialization), console output,
  and thrown errors share one redaction function. Child command failures report
  only the command category; raw child output and error properties are withheld
  because they can contain truncated or escaped credential values.
  Archives are created in a disposable directory. Allowlist mode (`--dry-run`)
  also inspects actual archive names, because npm's JSON metadata can mask some
  sensitive names; it skips scanning file contents. Tar's escaped listing is
  decoded before checking names, so credential matches spanning tabs or newlines
  are refused too, while clean escaped and Unicode names remain intact.
- Ships the built runtime, manifest, README, CHANGELOG, and the explicitly listed
  user guides and examples in `package.json`. Certification, audit validation,
  and other internal records remain repository-only; links to them use GitHub.
- Runs `verify:release-changelog-date` through the shared pm-ops verifier. It
  checks tracked release hooks and probes the built `dist/cli.js` with untagged
  versions.
- Runs `changelog:check`, which verifies published sections and accepts
  `pending_only` drift in Unreleased or the body of an untagged prepared release.

Publishing from a checkout runs `prepublishOnly`. After `release:check` passes,
it runs `npm run changelog:check:release` to validate links and require fresh
notes in all sections, including an untagged prepared release. Both checks are
read-only. If the strict check fails because the notes are stale, refresh them
with `npm run changelog:full` and review the diff before retrying.

The changelog check derives its release window from git tags, so release
validation requires a checkout with full tag history. Both repository
workflows use `actions/checkout` with `fetch-depth: 0`.

Setting `fetch-tags: true` alone does not make a shallow checkout complete.
If a release is published after CI checks out, a missing tag proven to point
strictly after HEAD only produces a warning. A bounded object-ID fetch supplies
missing ancestry for that proof while preserving refs and `FETCH_HEAD`.
Missing tags whose targets could affect HEAD, moved tags, and missing targets
whose ancestry is unknown still refuse. For a full checkout, run
`git fetch --tags --force origin` and retry. For intentionally offline packaging,
use `--no-verify-remote-release-tags` with complete local tag history.
If the remote is not configured or Git cannot complete the probe within five
seconds and 1 MiB of tag output, the command emits one warning on stderr and
proceeds with local history. When a deadline or output limit stops the probe,
the warning also records any transport termination failure or unconfirmed exit.

Remote verification disables Git terminal prompts and applies a five-second
timeout. It appends `-o BatchMode=yes` to `GIT_SSH_COMMAND`, `core.sshCommand`,
or the default SSH command. When Git selects a `GIT_SSH` wrapper, the wrapper
controls its SSH options. If the wrapper waits for input during listing,
verification warns and uses local history. A timeout fetching a listed target leaves its ancestry unknown
and blocks the check.

When `--since-previous-tag`, `--until-release-tag`, or `--all-release-tags`
run in a shallow clone — or in a full clone made with `git clone --no-tags`
(detected via `remote.<name>.tagOpt`, regardless of how many tags were later
fetched individually) — the CLI fails
fast with a structured `E_MISSING_TAG_HISTORY` diagnostic (naming the flags,
the offending checkout state, and the recovery commands) instead of silently
deriving an incomplete window and misreporting a correct `CHANGELOG.md` as
stale. A full clone that genuinely has no release tags yet keeps the
intentional first-release fallbacks. Restore the tag refs and re-run the gate:

```bash
# Shallow clone (git rev-parse --is-shallow-repository prints true):
git fetch --tags --unshallow

# Full clone that is only missing tag refs:
git fetch --tags

# Clone made with --no-tags (git config remote.origin.tagOpt = --no-tags):
git config --unset remote.origin.tagOpt && git fetch --tags

# Shallow clone that is ALSO --no-tags (unset the tag-excluding config first,
# or the unshallowed clone still trips the --no-tags diagnostic on the next run):
git config --unset remote.origin.tagOpt && git fetch --tags --unshallow
```

For an incomplete Git checkout, the diagnostic names its tag-history recovery;
the list above enumerates those checkout cases. Each entry in `recoveryCommands`
is independently executable and listed in run order. Outside a Git repository,
or when Git is unavailable, `recoveryCommands` is empty: fetching tags cannot
restore that prerequisite. The message names tracker-only generation and
`--milestones` as alternative workflows, without presenting them as recovery
commands for the requested tag history.

A sandbox that intentionally omits tags cannot reconstruct the previous-tag to
release-tag window and is not a valid changelog release-gate environment.

## Release-note closure evidence

Release notes use the same [section rules](../README.md#section-rules) as full
changelogs. Closed issues appear under Fixed only with recorded repair evidence:
linked files/tests, an affirmative repair statement in `resolution`/`close_reason`,
or delivered/merged PR/commit evidence in those fields, `actual_result` or `links`.
Factual “Closed on GitHub as completed on …” records appear under Closed with
“Closed: <title>”, even with `--entry-from close_reason`. Explicit not-planned,
duplicate, invalid, won't-fix, superseded and cannot-reproduce closures are omitted; JSON reports
`excluded_non_change_count` across input before release filtering.
Neutral closures remain visible but do not recommend a version bump or appear
in the optional Breaking Changes group.

These rules need only tracker data, so stdin and plain tracker directories work
without Git. Tag-derived windows and the commit source for dependency notes
require Git. A [dependency change receipt](usage.md#dependency-change-receipts)
carries dependency notes into a build without Git. Export one version or
Unreleased from the checkout with Git. The export can run without a tracker
and refuses history selection and check flags. On import, explicit date
bounds still apply and `--no-dependency-updates` is incompatible with
receipt input.
Generation does not mutate tracker evidence or existing tags. Prepend mode retains
older release sections; full regeneration deliberately reclassifies historical rows.

A release write or check fails with `unreleased_item_omitted` if an eligible
closed entry disappears from both the prepared section and Unreleased.
The diagnostic lists its tracker ID. See
[late-recorded closures](usage.md#late-recorded-closures) for how Git records
a close that arrives after its release tag.

## Automated Release

`.github/workflows/release.yml` runs daily and by manual dispatch. It uses free GitHub Actions features only.

The workflow skips publishing when there are no commits after the latest release tag. When changes exist, it:

- Computes the next date-based tag in the configured release timezone, currently `Europe/Vienna`.
- Updates `package.json`, `package-lock.json`, `manifest.json`, and `src/extension.ts`.
- Rebuilds `dist/`.
- Generates or refreshes the current `CHANGELOG.md` release section with `pm-changelog` itself while preserving older release sections.
- Runs release checks.
- Commits release files.
- Pushes the release commit to a deterministic `release/<version>` branch and creates or reuses a pull request.
- Merges that pull request through normal `main` branch protection, then checks out and fully revalidates the exact merged commit.
- Publishes to npm with provenance.
- Tags the verified merged commit and removes the temporary release branch.
- Creates the public GitHub release.

Manual same-day corrections use numeric `-N` counters. npm treats these versions
as prereleases, so the publisher explicitly selects the `latest` dist-tag.
Install `pm-changelog@latest` or the exact version to receive such a correction;
stable SemVer ranges exclude suffixed versions and advance on the next dated
stable release. The publisher keeps the prepared version when retrying an
interrupted cut instead of moving a tag or inventing another release date.

The workflow never pushes a release commit directly to `main`, and it never
publishes npm before the matching version metadata and changelog are present on
protected `main`. If publication fails after the release PR merges, the next run
recognizes that the release metadata is already on `main` and retries the same
version, including after the local calendar date changes. It also skips an npm
version that the registry already contains, which lets an interrupted run
converge without duplicating publication. If npm and the tag exist but GitHub
release creation was interrupted, a no-change run verifies the registry package
and reconstructs the missing GitHub release from the tagged changelog window.
Provenance is mandatory: after three failed attested publish attempts, the run
fails and relies on the same-version recovery path instead of silently
downgrading the package's supply-chain evidence.

Required repository secret:

```text
NPM_TOKEN
```

Required `release` job permissions (scoped to that job, not the workflow):

- `contents: write` for release commits, tags, and GitHub releases.
- `id-token: write` for npm provenance.
- `pull-requests: write` for the protected release-metadata PR transaction.

The repository must also enable **Settings → Actions → General → Workflow
permissions → Allow GitHub Actions to create and approve pull requests**. Keep
the repository's default `GITHUB_TOKEN` permission read-only; the release
workflow's `release` job declares only the three write capabilities above. GitHub documents
this repository setting in [Managing GitHub Actions settings for a
repository](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/enabling-features-for-your-repository/managing-github-actions-settings-for-a-repository#preventing-github-actions-from-creating-or-approving-pull-requests).

The release merge uses GitHub's pull-request merge endpoint with the prepared
release commit as the required head `sha`. A changed head is rejected instead
of being merged accidentally; see [Merge a pull
request](https://docs.github.com/en/rest/pulls/pulls#merge-a-pull-request).

## Versioning

Release tags follow the pm CLI date-based convention:

```text
vYYYY.MM.DD
vYYYY.MM.DD-N
```

npm package versions use the SemVer-compatible equivalent without the leading `v` or zero-padded numeric components:

```text
2026.5.23
2026.5.23-1
```

The automated workflow uses `RELEASE_TIMEZONE=Europe/Vienna` when computing date-based tags. This avoids UTC rollover surprises for manual dispatches near local midnight.

## GitHub Checks

Use `gh` for release readiness checks:

```bash
gh repo view --json nameWithOwner,visibility,defaultBranchRef,hasIssuesEnabled,hasProjectsEnabled,hasWikiEnabled,latestRelease
gh issue list --limit 50
gh pr list --limit 50
gh run list --limit 20
gh secret list
gh api repos/unbraind/pm-changelog/dependabot/alerts
```

## npm Checks

Use npm registry and dependency checks:

```bash
npm outdated --json
npm audit --omit=dev
npm view pm-changelog version dist-tags time --json
```

## Public Release Verification

After publishing, verify:

```bash
npm view pm-changelog version dist-tags --json
gh release view "$(git describe --tags --abbrev=0)"
```

Then install from a clean temporary pm project:

```bash
tmp="$(mktemp -d)"
cd "$tmp"
pm init --json
pm install npm:pm-changelog --project --json
pm package doctor --project --json --detail deep
```


Explicit tag options now refuse outside Git, including source archives and
container contexts that omit repository metadata. This is a compatibility change
from the former single-section fallback; the generated changelog carries a notice.
Git's dubious-ownership refusal is reported separately. Verify ownership and trust
before using its exact-directory `safe.directory` recovery command.


## Rendering-action release attribution

After the daily release selects its explicit delivery version, it runs
`node scripts/attribute-rendering-release.ts "$NPM_VERSION" "$RELEASE_BASE_SHA"`. Only delivered,
non-neutral items tagged `rendering-change` with no normalized release receive
that version. Existing releases and active items are preserved. Before a
version is selected, pending actions stay unattributed. The release metadata PR
commits `.agents/pm` items and their native append-only history together with
package files and the regenerated changelog. Retries are idempotent.


Attribution is bounded by the immutable commit actually published, not the first
commit carrying a version or the recovery checkout's HEAD. The job passes its
decision base SHA. For a published version, the reader uses npm's `gitHead`, or
the version tag only when `gitHead` is absent, and proves reachability from
fetched `origin/main` (local `main` when no remote main ref exists). An invalid or
unavailable supplied `gitHead` never falls back to the tag. Only a proven
unpublished version receives a new base window. When eligible items exist,
unknown publication or missing Git evidence logs the reason for each candidate
and then fails the release step before any write. With no eligible items, the
release continues.
Each candidate must prove a delivered change in the frozen snapshot: a done
status, no neutral or non-change closure disposition, unchanged rendering facets, the
same explicit completion timestamp before the end of the boundary commit's
recorded second, and delivery under both the live and captured status registries.
Frozen checks load the release commit's tracker settings and schema documents;
later role edits or status renames cannot reinterpret that snapshot. Unreadable
captured settings or schema refuse attribution as `release_snapshot_unavailable`
before any write when eligible items exist. The reader attempts to remove its
scratch directory after the materialization and reads finish. The snapshot
refusal takes precedence if removal also fails. A removal failure after a
successful read fails the release step before attribution writes. Later,
backdated-new, changed, or unproved items are logged and left unattributed for
a subsequent release or Unreleased.
