# Consumer upgrade obligations

Audience contracts own publishing prose and attribution. Core Plan owns step
shape and lifecycle; core relationship analytics owns ordering. This package
projects explicit release declarations into pending Plan step data. It adds no
workflow engine, persisted Plan, executor, import, sync, retry journal or shared
mutable state. Existing changelog export remains a read-only publication path.

The package's own catalog records the 2026.11.7 ordering change on
[`pmc-total-item-order`](https://github.com/unbraind/pm-changelog/blob/main/.agents/pm/issues/pmc-total-item-order.toon): section entries use completion timestamps and no longer
shuffle after metadata writes. Its operator action is **regenerate CHANGELOG.md
once**. Obtain a checkout of [the package repository](https://github.com/unbraind/pm-changelog)
and run this query from its root (the published npm package does not ship its tracker).
A consumer checkout has its own `.agents/pm`, which cannot supply this catalog.
Query the package tracker with `pm-changelog upgrades --pm-root .agents/pm --audience
operator --from 2026.11.6 --to 2026.11.7`. The declaration lives in the native
tracker's `change_facets`, alongside its release and delivery evidence.

The 2026.11.10 release also declares distinct regeneration actions for contract
rendering ([`pmc-contract-changes`](https://github.com/unbraind/pm-changelog/blob/main/.agents/pm/issues/pmc-contract-changes.toon)) and empty pending-window selection
([`pmc-stable-itemless-check`](https://github.com/unbraind/pm-changelog/blob/main/.agents/pm/issues/pmc-stable-itemless-check.toon)). Items tagged `rendering-change` must each have a
published or pending operator action; the catalog regression verifies that invariant.
The 2026.11.11 prepend cleanup ([`pmc-no-empty-unreleased-337`](https://github.com/unbraind/pm-changelog/blob/main/.agents/pm/issues/pmc-no-empty-unreleased-337.toon)) declares its distinct
one-time regeneration action to remove legacy empty Unreleased sections. Its action is attributed to 2026.11.11, verified against the published npm artifact. Future pending actions receive attribution when the release job selects their delivery version.

After upgrading to rendering revision `2026.11.29-1`, regenerate Unreleased
entries whose titles mention a category that conflicts with their type or tags, or name
a document such as `dependency-security.md` or the quoted filename
`"security guide.md"`. Standalone command flags such as `--security` were
already ignored by earlier rendering profiles. A title that only mentions one
of these flags needs no regeneration for this change. Released sections keep their
published grouping. The package tracks this
one-time action on [issue 340's tracker item](https://github.com/unbraind/pm-changelog/blob/main/.agents/pm/issues/pmc-github-7ddbccc1c082-340.toon).

Rendering revision `2026.12.4` keeps escaped angle-bracket destinations out
of Unreleased category matching. Regenerate once if a category keyword inside
a destination such as `[guide](<security\>>)` supplied the entry's grouping.
The package tracks this action on
[issue 413's tracker item](https://github.com/unbraind/pm-changelog/blob/main/.agents/pm/issues/pmc-changelog-writer-413.toon).

Rendering revision `2026.12.13-1` restores corrections published by later tags.
Fetch the release tags, regenerate the full changelog once, and review any
`closed_item_omitted` warnings. Checks can identify files that still match
the `2026.12.12-1` rule of using each section's original tag.
[Issue 472's tracker item](https://github.com/unbraind/pm-changelog/blob/main/.agents/pm/issues/pmc-github-7ddbccc1c082-472.toon)
records the upgrade action.

Every output-affecting generator change must declare an operator upgrade action
in this catalog, bump `RENDERING_VERSION`, and retain the preceding rendering
rules in the shared pipeline. Record the item delivery release when it ships.

```ts
import { buildConsumerUpgrades, formatConsumerUpgrades } from "pm-changelog";
import type { ChangeFacet, PmItem, UpgradeAction } from "pm-changelog";

const prepare: UpgradeAction = {
  id: "prepare", title: "Prepare configuration", requires: [],
};
const actions: UpgradeAction[][] = [
  [prepare],
  [prepare, { id: "migrate", title: "Migrate configuration", requires: ["prepare"] }],
  [{ id: "restart", title: "Restart service", requires: ["migrate"] }],
];
const items: PmItem[] = actions.map((upgrade_actions, index) => {
  const facet: ChangeFacet = {
    audience: "operator", text: "The configuration contract changed.",
    breaking: true, upgrade_actions,
  };
  return {
    id: `example-${index}`, title: "Delivered configuration change",
    type: "Feature", status: "closed", release: `${index + 2}.0.0`,
    change_facets: [facet],
  };
});
const report = buildConsumerUpgrades({
  items, audience: "operator", from: "1.0.0", to: "4.0.0",
});
console.log(formatConsumerUpgrades(report, "json"));
// action_count: 3; steps: prepare, migrate, restart, each once.
// Every step has order: 1..3 and status: "pending" (core Plan semantics).
```

Persist facets through the active extension's native SDK `runCreate`/`runUpdate`
`field: ["change_facets=" + JSON.stringify(facets)]`, or CLI `--field` with that
same JSON value. Audience contract output stays compatible: it publishes only
the explicit text/source and shared attribution ledger, without action prose.

`UpgradeAction` reuses core Plan `id`, `title` and optional `body`; `requires`
contains audience-wide action IDs. There is no command field. Title/body retain
exact authored whitespace, including CRLF, and remain inert even when they look
like shell commands. Unknown fields and malformed declarations refuse. A facet
may use `source: "close_reason"` instead of `text`; actions still require explicit
authorship. A breaking facet without actions produces a `missing_actions`
omission when its release is in range. Ordinary facets create no obligations.

The interval is `(from,to]`. Specify stable numeric release triplets, optionally
prefixed with `v` or suffixed with a numeric daily disambiguator, for example
`2026.10.24-1`. Comparison reuses the package's release comparator. Unsupported
prereleases/build metadata, explicitly invalid releases, ambiguous attribution
and reversed/empty intervals refuse. Pending declarations without a `release`
in `Unreleased` are excluded while published obligations are returned.
Timestamps and milestone names do not infer a published version.
Only closed change items selected by existing closure/audience policy contribute.

Repeated IDs must have identical title, body and prerequisite sets; their earliest
publication determines applicability. Order and duplicates within `requires` do
not change the definition. The step retains all distinct source item/release
attributions through the target version, in canonical item-ID order.
Dependencies introduced at/before `from` are reported in
`satisfied_prerequisites`, treating the installed version as the baseline; their
earlier dependency closure is not re-executed. Every other prerequisite must be
declared for the selected audience and published by `to`. No foreign audience
prose or native item relationship becomes an action or prerequisite.

Core `RelationshipGraph` and `analyzeRelationshipExecution` determine dependency
order. Independent steps use core's deterministic ordering. Selected self-edges
and cycles refuse; no partial plan is returned. Conflicting audience-wide IDs
refuse even outside the selected interval, so authors cannot silently redefine
an obligation between releases.

Catch `ConsumerUpgradeError` for stable codes `invalid_upgrade_options`,
`invalid_upgrade_actions`, `ambiguous_upgrade_action`, `missing_prerequisite`,
and `upgrade_cycle`, with `remedy` and a nonzero expected-error exit code.
Existing `AudienceContractError` handles invalid audiences/facets/item identity.
The standalone CLI emits `{error:{code,message,remedy}}`; the host retains core's
expected-error presentation and next steps.

There is no execution or recovery state, revision-bound idempotency key, claim,
lease, outbox or checkpoint in this projection. Recompile against current SDK
reads when source declarations change. A caller that later creates or executes
a Plan must use core's revision and lifecycle controls; this report is neither
an execution receipt nor proof that a consumer completed an upgrade.

Both transports work in a plain tracker directory with no git executable.
No network or subprocess is needed for compilation. The public-tracker check
is read-only and includes a before/after file-hash manifest. The seeded model
test reads persisted fields and relationships back through the SDK after each
operation and checks JSON/TOON round trips without handwritten normalization.

Unicode text uses explicit U+FFFD replacement for each lone UTF-16 surrogate.
Valid pairs (including emoji), combining sequences, whitespace and CRLF remain
unchanged. Obligation assumptions, command/evidence strings, audience notes and
upgrade title/body fields use this policy at their shared producer boundary.
Native item IDs and release/section attribution use the same policy in reports;
IDs that collide after replacement refuse rather than merge unrelated items.
JSON and TOON output apply the same replacement to every remaining string leaf
and dynamic key, including legacy native metadata. Ambiguous keys refuse with
`UnicodeOutputError` (`invalid_unicode_output`, field `object key`) and a remedy.
The policy affects projections only: tracker data, historical snapshots, digest
inputs and signed correction records are not rewritten. Signed corrections keep
their existing strict validation and typed refusals for malformed new values.
