import { execFileSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { childEnvironment } from "./child-environment.ts";
import { scratchDirectory } from "./scratch.ts";

/** Initialize a real isolated tracker for complete-read boundary tests. */
export function fullProjectionFixture(t: Parameters<typeof scratchDirectory>[0], prefix: string, isolateGit = false) {
  const directory = scratchDirectory(t, prefix);
  const pmRoot = join(directory, ".agents", "pm");
  const pm = resolve("node_modules/@unbrained/pm-cli/dist/cli.js");
  const env = {
    ...process.env, PM_PATH: pmRoot, PM_GLOBAL_PATH: join(directory, "global-pm"),
    DO_NOT_TRACK: "1", PM_AUTHOR: "fixture-agent",
    ...(isolateGit ? { GIT_CEILING_DIRECTORIES: dirname(directory) } : {}),
  };
  execFileSync(process.execPath, [pm, "init", "--id-prefix", "fixture", "--no-merge-fence"], { cwd: directory, env: childEnvironment(env) });
  return { directory, pmRoot, pm, env };
}
