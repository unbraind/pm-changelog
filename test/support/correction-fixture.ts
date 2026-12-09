import { activateChangelogFixture, noGitEnvironment, runNodeFixture } from "./cli-fixture.ts";
import assert from "node:assert/strict";
import { decode } from "@toon-format/toon";
import { formatReleaseCorrectionView } from "../../src/index.ts";

/** Assert the published correction view round-trips through both wire formats. */
export function assertCorrectionViewFormats(view: Parameters<typeof formatReleaseCorrectionView>[0]): void {
  for (const format of ["json", "toon"] as const) {
    const text = formatReleaseCorrectionView(view, format);
    assert.deepEqual(format === "json" ? JSON.parse(text) : decode(text), view);
  }
}

/** Request the frozen view through either public correction entrypoint. */
export function viewCorrectionFixture(
  command: string[], cwd: string, env: NodeJS.ProcessEnv, release: string, item: string, format: "json" | "toon",
) {
  return runNodeFixture([...command, "view", "--release", release, "--item", item, "--format", format], cwd, env);
}

/** Prepare an isolated launcher environment for a published correction fixture. */
export function correctionEnvironment(cwd: string, root: string, author: string): NodeJS.ProcessEnv {
  return noGitEnvironment(cwd, { ...process.env, PM_PATH: root, PM_AUTHOR: author });
}

/** Fail early if the real host rejected any changelog registrations. */
export async function activateCorrectionFixture(extension: Parameters<typeof activateChangelogFixture>[0]) {
  const activation = await activateChangelogFixture(extension);
  assert.deepEqual(activation.failed, []);
  return activation;
}
