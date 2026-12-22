/** The tracker-health filter each CI tier applies to `pm health --json`, run through the real jq program. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test, type TestContext } from 'node:test';

const PROVENANCE = 'provenance_value_domain_invalid:claude-code:role:single_digit:32';
const COMPLETE_SAMPLE = {
  scope: 'history_prefix',
  byte_limit: 8_388_608,
  event_limit: 10_000,
  bytes_read: 8_374_226,
  events_read: 5_314,
  unreadable_sources: 0,
  malformed_events: 0,
  truncated: false,
  complete: true,
};
const LEGACY_VALUES = [{ harness: 'claude-code', dimension: 'role', kind: 'single_digit', count: 32 }];
const TRUNCATED_SAMPLE = {
  ...COMPLETE_SAMPLE,
  bytes_read: COMPLETE_SAMPLE.byte_limit,
  events_read: 5_316,
  truncated: true,
  complete: false,
};

const UNBOUNDED_SAMPLE = { ...COMPLETE_SAMPLE, byte_limit: 'unbounded', event_limit: 'unbounded', bytes_read: 9_462_021, events_read: 5_996 };

/** Extract the actual Bash program for the tracker health step in a workflow file. */
function healthStep(workflow: string): string {
  const source = readFileSync(new URL(`../.github/workflows/${workflow}`, import.meta.url), 'utf8');
  const match = /- name: Verify tracked pm project health\n[\s\S]*?run: \|\n([\s\S]*?)\n\n/u.exec(source);
  assert.ok(match, `${workflow} must implement the health step`);
  return match[1];
}

/** Extract the jq program that receives the health report. */
function healthFilter(workflow: string): string {
  const match = /\$health_json" \| jq -c?e '\n([\s\S]*?)\n\s*'\n/u.exec(healthStep(workflow));
  assert.ok(match, `${workflow} must pipe the health report through one jq exit-status filter`);
  return match[1];
}

/** Skip outside CI when jq is unavailable, while requiring it in the Linux CI jobs. */
function jqAvailable(t: TestContext): boolean {
  const jq = spawnSync('jq', ['--version'], { encoding: 'utf8', timeout: 30000 });
  if ((jq.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT' && !process.env.CI) {
    t.skip('jq is unavailable on PATH');
    return false;
  }
  assert.equal(jq.error, undefined, 'jq is required in CI');
  assert.equal(jq.status, 0, jq.stderr);
  return true;
}

/** Build the fields used from a full health report, with the receipt under its owning check. */
function healthReport(warnings: readonly string[], sample: unknown = COMPLETE_SAMPLE, invalidValues?: unknown) {
  return {
    ok: true,
    warnings,
    warnings_truncated: false,
    findings: warnings.map(warning => ({ warning, severity: 'advisory' })),
    failed_because: [],
    checks: [{ name: 'settings', details: {} }, { name: 'storage', details: { provenance_sample: sample, provenance_invalid_values: invalidValues } }],
  };
}

/** Run the workflow filter, retaining its diagnostic output as well as the exit status. */
function runFilter(filter: string, report: unknown) {
  const result = spawnSync('jq', ['-ce', filter], { input: JSON.stringify(report), encoding: 'utf8' });
  assert.equal(result.error, undefined, 'jq must be available');
  assert.ok([0, 1].includes(result.status ?? -1), `jq failed to evaluate the filter: ${result.stderr}`);
  return { accepted: result.status === 0, stdout: result.stdout };
}

for (const workflow of ['ci.yml', 'ci-deep.yml']) {
  test(`${workflow} health filter accepts only the declared advisories on complete scans`, t => {
    const filter = healthFilter(workflow);
    if (!jqAvailable(t)) return;

    for (const warnings of [
      [PROVENANCE],
      [PROVENANCE, 'in_progress_unowned:1', 'in_progress_idle:12'],
      [PROVENANCE, 'stale_in_progress_items:2', 'telemetry_flush_pending:3'],
      [PROVENANCE, 'history_stream_over_compact_threshold:pmc-x:900', 'provenance_resolver_zero_success:3'],
    ]) assert.equal(runFilter(filter, healthReport(warnings)).accepted, true, JSON.stringify(warnings));

    for (const [reason, warnings] of [
      ['a zero count', [PROVENANCE, 'in_progress_idle:0']],
      ['a non-numeric count', [PROVENANCE, 'in_progress_unowned:many']],
      ['a count with a suffix', [PROVENANCE, 'in_progress_idle:3:extra']],
      ['a look-alike prefix', [PROVENANCE, 'in_progress_blocked:1']],
      ['an unknown warning', [PROVENANCE, 'history_drift:pmc-x']],
      ['a changed frozen provenance value', ['provenance_value_domain_invalid:claude-code:role:single_digit:33']],
      ['a second provenance warning', [PROVENANCE, 'provenance_value_domain_invalid:codex:role:single_digit:1']],
      ['a missing frozen provenance warning', ['in_progress_idle:1']],
    ] as const) assert.equal(runFilter(filter, healthReport(warnings)).accepted, false, reason);
  });

  test(`${workflow} accepts a healthy truncated scan without the legacy warning and logs both receipts`, t => {
    const filter = healthFilter(workflow);
    if (!jqAvailable(t)) return;

    for (const [sample, warnings] of [
      [TRUNCATED_SAMPLE, ['in_progress_idle:1']],
      [COMPLETE_SAMPLE, [PROVENANCE]],
      [{ ...TRUNCATED_SAMPLE, bytes_read: 8_000_000, events_read: TRUNCATED_SAMPLE.event_limit }, []],
    ] as const) {
      const result = runFilter(filter, healthReport(warnings, sample));
      assert.equal(result.accepted, true, JSON.stringify(sample));
      const [diagnostic, verdict] = result.stdout.trimEnd().split('\n');
      assert.equal(verdict, 'true', result.stdout);
      assert.deepEqual(JSON.parse(diagnostic), {
        ok: true,
        warnings,
        failed_because: [],
        provenance_sample: { bytes_read: sample.bytes_read, events_read: sample.events_read, complete: sample.complete },
      });
    }
  });

  test(`${workflow} checks sampled invalid provenance when aggregate warnings are suppressed`, t => {
    const filter = healthFilter(workflow);
    if (!jqAvailable(t)) return;

    const [legacy] = LEGACY_VALUES;
    for (const sampled of [[], LEGACY_VALUES, [{ ...legacy, count: 31 }]]) {
      assert.equal(runFilter(filter, healthReport([], TRUNCATED_SAMPLE, sampled)).accepted, true, JSON.stringify(sampled));
    }
    for (const sampled of [
      [{ ...legacy, count: 33 }],
      [{ ...legacy, harness: 'codex' }],
      [legacy, legacy],
      [{ ...legacy, count: '32' }],
      null,
    ]) assert.equal(runFilter(filter, healthReport([], TRUNCATED_SAMPLE, sampled)).accepted, false, JSON.stringify(sampled));
  });

  test(`${workflow} accepts an unbounded scan only when it is complete and carries the frozen warning`, t => {
    const filter = healthFilter(workflow);
    if (!jqAvailable(t)) return;

    assert.equal(runFilter(filter, healthReport([PROVENANCE], UNBOUNDED_SAMPLE, LEGACY_VALUES)).accepted, true);
    for (const [reason, report] of [
      ['missing frozen warning', healthReport([], UNBOUNDED_SAMPLE)],
      ['changed frozen warning', healthReport([PROVENANCE.replace(/32$/u, '33')], UNBOUNDED_SAMPLE)],
      ['truncated unbounded scan', healthReport([], { ...UNBOUNDED_SAMPLE, truncated: true, complete: false })],
      ['unknown limit word', healthReport([PROVENANCE], { ...UNBOUNDED_SAMPLE, byte_limit: 'unlimited' })],
      ['missing limit', healthReport([PROVENANCE], { ...UNBOUNDED_SAMPLE, event_limit: undefined })],
      ['invalid bytes', healthReport([PROVENANCE], { ...UNBOUNDED_SAMPLE, bytes_read: -1 })],
      ['non-numeric events', healthReport([PROVENANCE], { ...UNBOUNDED_SAMPLE, events_read: '5996' })],
      ['bytes beyond a numeric limit', healthReport([PROVENANCE], { ...UNBOUNDED_SAMPLE, byte_limit: 9_000_000 })],
      ['malformed events', healthReport([PROVENANCE], { ...UNBOUNDED_SAMPLE, malformed_events: 1 })],
    ] as const) assert.equal(runFilter(filter, report).accepted, false, reason);
  });

  test(`${workflow} rejects warnings, blocking findings, and invalid receipts on truncated scans`, t => {
    const filter = healthFilter(workflow);
    if (!jqAvailable(t)) return;

    const healthy = healthReport([], TRUNCATED_SAMPLE);
    for (const [reason, report] of [
      ['unknown warning', healthReport(['unexpected_advisory'], TRUNCATED_SAMPLE)],
      ['changed frozen provenance value', healthReport(['provenance_value_domain_invalid:claude-code:role:single_digit:33'], TRUNCATED_SAMPLE)],
      ['blocking finding', { ...healthy, findings: [{ warning: 'history_drift:pmc-x', severity: 'gate_failing' }] }],
      ['failed verdict', { ...healthy, ok: false }],
      ['blocking reason', { ...healthy, failed_because: ['history_drift:pmc-x'] }],
      ['truncated warning list', { ...healthy, warnings_truncated: true }],
      ['missing receipt', { ...healthy, checks: [{ name: 'storage', details: {} }] }],
      ['ambiguous receipt', { ...healthy, checks: [...healthy.checks, ...healthy.checks] }],
      ['invalid receipt object', healthReport([], null)],
      ['string completeness flag', healthReport([], { ...TRUNCATED_SAMPLE, complete: 'false' })],
      ['invalid bytes', healthReport([], { ...TRUNCATED_SAMPLE, bytes_read: -1 })],
      ['invalid events', healthReport([], { ...TRUNCATED_SAMPLE, events_read: 5_316.5 })],
      ['inconsistent limit', healthReport([], { ...TRUNCATED_SAMPLE, byte_limit: 8_000_000 })],
      ['no limit reached', healthReport([], { ...TRUNCATED_SAMPLE, bytes_read: 8_000_000 })],
      ['malformed events', healthReport([], { ...TRUNCATED_SAMPLE, malformed_events: 1 })],
      ['unreadable sources', healthReport([], { ...TRUNCATED_SAMPLE, unreadable_sources: 1 })],
    ] as const) assert.equal(runFilter(filter, report).accepted, false, reason);
  });
}

test('both CI tiers run the same health gate and request full receipts', () => {
  const quick = healthStep('ci.yml');
  assert.equal(quick, healthStep('ci-deep.yml'));
  assert.match(quick, /npx --no-install pm health --strict-exit --json --require-merge-drivers --full\b/u);
});
