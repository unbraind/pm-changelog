import { parseArgs, type ParseArgsConfig } from "node:util";

/** Transport switches common to each read-only standalone report. */
const sharedReportOptions = {
  "pm-root": { type: "string" },
  format: { type: "string" },
  json: { type: "boolean" },
  help: { type: "boolean", short: "h" },
} as const satisfies NonNullable<ParseArgsConfig["options"]>;

/** Parse the shared standalone report switches plus the report's text filters. */
export function parseReportCliOptions(args: string[], filters: readonly string[]): Record<string, unknown> {
  const filterOptions = Object.fromEntries(filters.map((filter) => [filter, { type: "string" as const }]));
  return parseArgs({ args, options: { ...filterOptions, ...sharedReportOptions } }).values;
}
