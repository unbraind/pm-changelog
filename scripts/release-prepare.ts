/** Run the package-owned release preparation hook without a platform shell. */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

/** Preserve child exit codes and fail closed on a launch error or signal. */
function exitStatus(result: { status: number | null; error?: Error; signal: string | null }): number {
  if (result.error) console.error(result.error.message);
  if (result.signal) console.error(`Release preparation subprocess terminated by ${result.signal}`);
  return result.status ?? 1;
}

/** Stamp the selected version, then attribute it against the current Git commit. */
function prepareRelease(): number {
  const { version } = JSON.parse(readFileSync("package.json", "utf8")) as { version?: unknown };
  if (typeof version !== "string" || !version.trim()) throw new Error("Release preparation requires a package version");

  const stamp = spawnSync(process.execPath, ["scripts/sync-version.ts", version], { stdio: "inherit" });
  if (stamp.status !== 0) return exitStatus(stamp);

  const head = spawnSync("git", ["rev-parse", "--verify", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
  if (head.status !== 0) return exitStatus(head);

  return exitStatus(spawnSync(process.execPath, ["scripts/attribute-rendering-release.ts", version, head.stdout.trim()], {
    stdio: "inherit",
    env: { ...process.env, PM_AUTHOR: "release-changelog", PM_TELEMETRY_SOURCE_CONTEXT: "automation" },
  }));
}

process.exitCode = prepareRelease();
