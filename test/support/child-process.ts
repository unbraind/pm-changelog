import {
  execFileSync as nodeExecFileSync, spawn as nodeSpawn, spawnSync as nodeSpawnSync,
  type ExecFileSyncOptions, type SpawnOptions, type SpawnSyncOptions,
} from "node:child_process";

/** Preserve the fixture's choice of inherited variables and disable both reporters. */
export function childEnvironment(environment: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = { ...environment };
  // Windows treats differently cased spellings as the same environment key.
  for (const key of Object.keys(env)) {
    const upper = key.toUpperCase();
    if (upper === "PM_TELEMETRY_DISABLED" || upper === "PM_SENTRY_DISABLED") delete env[key];
  }
  env.PM_TELEMETRY_DISABLED = "1";
  env.PM_SENTRY_DISABLED = "1";
  return env;
}

/** Run a fixture executable with telemetry disabled. */
export const execFileSync = ((file: string, args: string[] | ExecFileSyncOptions = [], options?: ExecFileSyncOptions) => {
  const settings = Array.isArray(args) ? options : args;
  return nodeExecFileSync(file, Array.isArray(args) ? args : [], { ...settings, env: childEnvironment(settings?.env) });
}) as typeof nodeExecFileSync;

/** Start a fixture child with telemetry disabled. */
export const spawn = ((command: string, args: string[] | SpawnOptions = [], options?: SpawnOptions) => {
  const settings = Array.isArray(args) ? options : args;
  return nodeSpawn(command, Array.isArray(args) ? args : [], { ...settings, env: childEnvironment(settings?.env) });
}) as typeof nodeSpawn;

/** Run a fixture command with telemetry disabled. */
export const spawnSync = ((command: string, args: string[] | SpawnSyncOptions = [], options?: SpawnSyncOptions) => {
  const settings = Array.isArray(args) ? options : args;
  return nodeSpawnSync(command, Array.isArray(args) ? args : [], { ...settings, env: childEnvironment(settings?.env) });
}) as typeof nodeSpawnSync;
