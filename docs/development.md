# Development

## Layout

```text
pm-changelog/
  manifest.json          pm extension manifest
  package.json           npm metadata plus pm package catalog metadata
  src/                   TypeScript source
  test/                  TypeScript test source
  dist/                  built CLI, API, and extension runtime
  docs/                  detailed documentation
```

`dist/` is tracked intentionally so GitHub and local pm package installs work without a build step. npm packaging still runs `npm run build` through `prepack`.

## TypeScript Policy

Source and tests are TypeScript. Do not add JavaScript source files.

The pm extension must use the official SDK surface:

```ts
import { defineExtension } from "@unbrained/pm-cli/sdk";
```

Do not import private pm-cli internals or add local SDK shims. If an official SDK feature is missing or broken, open an issue in `unbraind/pm-cli` and document the package-side impact in pm project management.

## Commands

Install dependencies:

```bash
npm ci
```

Build:

```bash
npm run build
```

Type-check:

```bash
npm run check
```

Run the canonical fleet ESLint and duplication checks:

```bash
npm run lint
npm run duplication
```

Both launch the policies shipped by `pm-ops`. The duplication gate scans
authored TypeScript at a 50-token minimum with a zero-duplicate threshold.
`release:check` runs lint before duplication in every existing release-check CI lane.

Run tests:

```bash
npm test
```

`test/help-parser-contract.test.ts` checks root, audit, contracts and upgrades
help against flag spellings discovered from their parser syntax, including
short flags and aliases. It also checks each root subcommand synopsis with its
continuation lines and exercises the flags through the real parsers. When
adding a command or changing parser structure, update this contract test;
keep parser inventory independent of the help text and suggestion lists.

Regenerate changelog:

```bash
npm run changelog:full
```

The project uses replace mode for full generation. `changelog:check` verifies
the preamble and versioned sections. It reports `pending_only` for changes
confined to Unreleased or the body of an untagged prepared release. Run
`npm run changelog:check:release` for the read-only check that also requires
current pending notes.

Both `changelog:full` and `release:notes` pass `--date-from-version`; keep that
flag when editing either script or the release workflow. An untagged calendar
version such as `2026.8.8-2` renders `2026.8.8-2 - 2026-08-08`, independently
of the day generation runs. `test/release-backlog.test.ts` exercises these
script arguments through the built CLI against a disposable real tracker.

`test/include-empty-tracker.test.ts` runs `changelog:full`, commits, tags, and
runs `changelog:check` in native temporary trackers for empty, dependency-only,
and item-bearing windows, with and without `--include-empty`. It checks exact
pre/post-tag bytes, package-version selection, and completion ordering. Outside
Git it generates from releases recorded on native items, with no Git executable.
The rule is stable: empty Unreleased sections are always omitted; empty
versioned sections remain available with `--include-empty`. Run
`node scripts/prove-include-empty-tracker-revert.ts` to verify that reverting
only the generator's empty-section filter fails all three tagged controls with
`--include-empty`, while the fixed and restored implementations pass.

Run `node scripts/prove-check-generator-drift-revert.ts` to check generator
drift mutations. The proof converts CRLF text to LF in its disposable package.
Each case runs its selected test file and name pattern before the mutation,
checks the expected assertion failure count, restores the target, and runs
the same selection again. Use `--baseline-only` for the two whole-suite controls.

PR CI checks the replacement targets shared by the standalone proofs, even for
docs-only changes. When adding a literal revert in a `scripts/prove-*.ts` file,
register its list or target assertion in `test/revert-proof-targets.test.ts`.
Give each replacement enough context to match exactly once. If a case edits a
file twice, declare both replacements in order so the guard checks the second
against the text produced by the first. The guard does not run mutated code.

Package-version lookup fixtures use `resolveReleaseContext`'s optional
`packageSearchBoundary` to own the whole lookup tree. It is an inclusive
ancestor of `cwd`; metadata above it is ignored and an unrelated boundary
throws. The default still searches through filesystem root. Plant a decoy
package above the fixture boundary to prove the missing-package case without
depending on ambient temporary-directory metadata.

See [backlog verification](https://github.com/unbraind/pm-changelog/blob/main/docs/backlog-verification.md) for the shipped fixes and
the remaining statement-coverage, upstream sync, and worker-startup designs.

Verify changelog:

```bash
npm run changelog:check
```

Run the full release gate:

```bash
npm run release:check
```

Package verification, packed consumer acceptance and proof workspaces release only scratch
directories created by that invocation. A failed operation keeps its original
diagnostic if removal also fails. A permanent removal failure after a
successful operation fails the check. The Bun smoke attempts to remove both
of its directories even when one removal fails. Mutation proofs wait for their
child controls before restoring source, generated code, or tracker values.
They attempt restoration after a failed control and keep the original diagnostic.
A restoration failure after a successful control fails the proof.

## pm Project Management

Use pm items for release governance, features, tasks, chores, issues, and verification evidence.

Recommended checks:

```bash
pm health --json
pm validate --json --check-metadata --check-resolution --check-lifecycle --check-command-references --check-history-drift --strict-exit
pm --output-budget unbounded --output-limit unbounded list --all --json
```

Every release-readiness item should record:

- Acceptance criteria.
- Files and docs touched.
- Tests and commands run.
- GitHub/npm/security evidence.
- Final resolution and actual result.

Close items before final changelog generation so `CHANGELOG.md` includes the completed work.

## Temporary Install Test

The node-entrypoint acceptance fixture owns separate project and global PM roots
and explicitly sets `PM_TELEMETRY_DISABLED=1` for its child commands. PM CLI
telemetry flushes run in detached processes, so `execFileSync` completion does
not mean those writers have finished. A syscall trace for issue #226 showed a
flush worker recreating the deleted fixture root and writing telemetry state
after teardown. Cleanup retries alone cannot prevent that recreation.

The regression enables telemetry in fixture settings and opts into test events,
then verifies the CLI launches no detached telemetry worker and creates neither
telemetry runtime artifacts nor an installation identity. A Node preload probe
records actual worker launches and delays their startup. Removing the opt-out
therefore exposes a worker that outlives the foreground command; the regression
cleanup terminates and waits for every observed worker before removing its
roots. Its negative control uses a loopback endpoint. Persistent process or
directory cleanup errors still fail the test.

Run these checks directly after building:

```bash
node --test --test-name-pattern='node-entrypoint fixture suppresses delayed telemetry|^pm extension command works when only node cli entrypoint is available$' test/generator.test.ts
```

Use a clean folder to prove pm package installation:

```bash
npm run build
package_root="$PWD"
tmp="$(mktemp -d)"
cd "$tmp"
pm init --json
pm install "$package_root" --project --json
pm package doctor --project --json --detail deep
pm create --type task --title "Verify pm-changelog install" --description "Smoke test" --status closed --json
pm changelog generate --output CHANGELOG.md --release-version smoke --date 2026-05-24 --json
```

For published package verification, replace the local path with:

```bash
pm install npm:pm-changelog --project --json
```

## Secret Review

Before public release, scan reachable history and filenames for private data. Synthetic test fixtures such as sanitized `token=secret` URLs are acceptable only when documented as false positives.
