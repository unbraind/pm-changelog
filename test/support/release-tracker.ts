import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fixtureEnvironment, initGitFixture } from "../git-fixture.ts";
import { childEnvironment } from "./child-environment.ts";
import { scratchDirectory } from "./scratch.ts";
import { initTrackerFixture } from "./tracker-fixture.ts";

/** Initialize an owned Git repository before its real release tracker. */
export async function releaseTrackerFixture(t: Parameters<typeof scratchDirectory>[0], prefix: string) {
  const cwd = scratchDirectory(t, prefix);
  initGitFixture(cwd, ["-b", "main"]);
  const pmRoot = join(cwd, ".agents/pm");
  await initTrackerFixture("release", pmRoot);
  return { cwd, pmRoot };
}

/** Write the common fixture manifest for rendering release tests. */
export function writeReleaseManifest(cwd: string): void {
  writeFileSync(join(cwd, "package.json"), JSON.stringify({ name: "fixture", version: "2.0.0" }));
}

/** Commit fixture state with the same explicit identity used by the package. */
export function commitReleaseTracker(cwd: string, date: string, message: string, allowEmpty = false): void {
  const env = { ...fixtureEnvironment(), GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date };
  execFileSync("git", ["add", "package.json", ".agents/pm"], { cwd, env: childEnvironment(env) });
  execFileSync("git", ["-c", "user.name=unbrained", "-c", "user.email=1153461+unbraind@users.noreply.github.com",
    "commit", ...(allowEmpty ? ["--allow-empty"] : []), "-m", message], { cwd, env: childEnvironment(env), stdio: "pipe" });
}
