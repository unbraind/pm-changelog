/** Shared lifecycle for real Git fixtures; subprocesses must stay foreground. */
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { childEnvironment } from "./support/child-environment.ts";

const fixtureConfig = ["gc.auto=0", "maintenance.auto=false", "core.fsmonitor=false"];
const foregroundArgs = fixtureConfig.flatMap((setting) => ["-c", setting]);

/** Keep inherited repository locations from redirecting an owned fixture's commands. */
export function fixtureEnvironment(): NodeJS.ProcessEnv {
  return childEnvironment(Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_(DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|COMMON_DIR|NAMESPACE|PREFIX)$/i.test(key))));
}

/** Persist overrides so Git invoked by the production code also stays idle. */
function configureGitFixture(directory: string): void {
  for (const setting of fixtureConfig) {
    const separator = setting.indexOf("=");
    execFileSync("git", [...foregroundArgs, "config", "--local", setting.slice(0, separator), setting.slice(separator + 1)], { cwd: directory, env: fixtureEnvironment() });
  }
}

/** Initialize a real repository without inheriting background Git work. */
export function initGitFixture(directory: string, args: string[] = []): void {
  execFileSync("git", [...foregroundArgs, "init", ...args], { cwd: directory, env: fixtureEnvironment(), stdio: "pipe" });
  configureGitFixture(directory);
}

/** Clone with persisted overrides already active during the initial fetch. */
export function cloneGitFixture(directory: string, args: string[]): void {
  execFileSync("git", [...foregroundArgs, "clone", ...foregroundArgs, ...args, directory], { env: fixtureEnvironment(), stdio: "pipe" });
}

/** Add an alias only when loose refs can represent it on case-insensitive filesystems. */
export function addGitTagAlias(directory: string, name: string, target: string): boolean {
  const env = fixtureEnvironment();
  const names = execFileSync("git", ["tag", "--list"], { cwd: directory, env, encoding: "utf8" }).trim().split("\n");
  if (names.some((existing) => existing.toLowerCase() === name.toLowerCase())) return false;
  execFileSync("git", ["tag", name, target], { cwd: directory, env, stdio: "pipe" });
  return true;
}

/** Retry transient directory races while removing an owned fixture tree. */
export function removeGitFixture(directory: string): void {
  rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

/** Fixture-only identity so release tests do not depend on global Git configuration. */
export const fixtureGitIdentity = {
  GIT_AUTHOR_NAME: "Fixture",
  GIT_COMMITTER_NAME: "Fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_EMAIL: "fixture@example.invalid",
};

/** Bind a foreground Git command to the fixture and its isolated environment. */
export function textGitFixture(cwd: string, env: NodeJS.ProcessEnv): (...args: string[]) => string {
  return (...args) => execFileSync("git", args, { cwd, env: childEnvironment(env), encoding: "utf8", stdio: "pipe" }).trim();
}

/** Build releases with an explicit date rather than relying on the wall clock. */
export function commitDatedFixture(
  cwd: string, env: NodeJS.ProcessEnv, date: string, subject: string, extra: string[] = [],
): void {
  execFileSync("git", [...extra, "commit", "--allow-empty", "-m", subject], {
    cwd, env: childEnvironment({ ...env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date }), stdio: "pipe",
  });
}

/** Prepare an owned Git fixture with cleanup that tolerates transient Git file races. */
export function gitFixtureDirectory(t: { after(fn: () => void): void }, prefix: string): string {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => removeGitFixture(directory));
  return directory;
}
