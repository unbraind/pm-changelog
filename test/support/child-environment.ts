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
