import { parseArgs } from "node:util";
/** Transport switches common to each read-only standalone report. */
const sharedReportOptions = {
    "pm-root": { type: "string" },
    format: { type: "string" },
    json: { type: "boolean" },
    help: { type: "boolean", short: "h" },
};
/** Parse the shared standalone report switches plus the report's text filters. */
export function parseReportCliOptions(args, filters) {
    const filterOptions = Object.fromEntries(filters.map((filter) => [filter, { type: "string" }]));
    return parseArgs({ args, options: { ...filterOptions, ...sharedReportOptions } }).values;
}
//# sourceMappingURL=report-cli-options.js.map