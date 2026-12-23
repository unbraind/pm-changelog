/** Check the release gate wiring and coverage thresholds in Quick and Deep CI. */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { isScalar, parseDocument } from "yaml";

interface WorkflowStep {
  readonly name?: string;
  readonly if?: string;
  readonly uses?: string;
  readonly run?: string;
  readonly with?: { readonly command?: string; readonly mode?: string };
}

interface WorkflowJob {
  readonly steps?: readonly WorkflowStep[];
}

const workflowDirectory = ".github/workflows";
const action = "unbraind/pm-ops/.github/actions/release-gate";
const pin = `${action}@601ada0ad65556fd0ae4d74d71f5cc43d84f9d35`;
const gates = [
  ["ci.yml", "test", "Quick npm release gate", "npm run release:check",
    "steps.changes.outputs.code == 'true' && matrix.node-version == 26"],
  ["ci-deep.yml", "deep", "Full npm release gate", "npm run release:check",
    "matrix.package-manager == 'npm'"],
  ["ci-deep.yml", "deep", "Full Bun release gate", "bun run release:check",
    "matrix.package-manager == 'bun'"],
] as const;

/** Parse the workflow and reject malformed YAML. */
function readWorkflow(file: string) {
  const document = parseDocument(readFileSync(join(workflowDirectory, file), "utf8"), { uniqueKeys: true });
  assert.deepEqual(document.errors, [], file);
  return document;
}

/** Read the jobs used by the release gate and inventory checks. */
function readJobs(document: ReturnType<typeof readWorkflow>): Record<string, WorkflowJob> {
  return (document.toJS() as { jobs: Record<string, WorkflowJob> }).jobs;
}

for (const [file, job, name, command, condition] of gates) {
  test(`${name} runs its exact command through the pinned action after Node setup`, () => {
    const document = readWorkflow(file);
    const steps = readJobs(document)[job].steps ?? [];
    const index = steps.findIndex(step => step.name === name);
    assert.ok(index >= 0, name);
    assert.deepEqual(steps[index], { name, if: condition, env: { GH_TOKEN: "${{ github.token }}" }, uses: pin, with: { command } });
    const uses = document.getIn(["jobs", job, "steps", index, "uses"], true);
    assert.ok(isScalar(uses));
    assert.equal(uses.comment?.trim(), "pm-ops main #466");
    const nodeSetup = steps.slice(0, index).find(step => step.uses?.startsWith("actions/setup-node@"));
    assert.ok(nodeSetup, "Node must be set up before the action");
    assert.equal(nodeSetup.if, undefined, "Node setup must also cover the Bun jobs");
  });
}

test("all workflow release checks use the three pinned action calls", () => {
  const invocations: string[] = [];
  for (const file of readdirSync(workflowDirectory).filter(file => /\.ya?ml$/u.test(file))) {
    for (const [job, { steps = [] }] of Object.entries(readJobs(readWorkflow(file)))) {
      for (const step of steps) {
        assert.doesNotMatch(step.run ?? "", /\b(?:npm|bun)\s+run\s+release:check\b/u, `${file} ${job}: ${step.name}`);
        if (step.uses?.startsWith(action)) {
          assert.equal(step.uses, pin);
          invocations.push(`${file} ${job}: ${step.name}`);
        }
      }
    }
  }
  assert.deepEqual(invocations.sort(), gates.map(([file, job, name]) => `${file} ${job}: ${name}`).sort());
});

for (const dimension of ["lines", "branches", "functions"] as const) {
  test(`release coverage keeps the 100% ${dimension} threshold`, () => {
    const manifest = JSON.parse(readFileSync("package.json", "utf8")) as {
      coverageGate: { thresholds: Record<string, number> };
    };
    assert.equal(manifest.coverageGate.thresholds[dimension], 100);
  });
}
