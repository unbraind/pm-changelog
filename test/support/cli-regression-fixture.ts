import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const deliveredItems = [
    { id: "pm-feat", title: "Add dark mode toggle", status: "closed", type: "Feature", tags: ["feature"], assignee: "alice", updated_at: "2026-05-28T09:00:00Z" },
    { id: "pm-bug", title: "Crash on empty input", status: "closed", type: "Issue", resolution: "Fixed the recorded defect", tags: ["bug"], assignee: "bob", updated_at: "2026-05-28T08:00:00Z" },
    { id: "pm-chore", title: "Update build dependencies", status: "closed", type: "Task", tags: ["chore"], assignee: "alice", updated_at: "2026-05-28T07:00:00Z" },
];

/** Exact baseline for the shared three delivered rows, independent of generator output. */
export const expectedFixtureChangelog = `# Changelog

## 1.2.0 - 2026-05-28

### Added

- Add dark mode toggle (pm-feat)

### Changed

- Update build dependencies (pm-chore)

### Fixed

- Crash on empty input (pm-bug)
`;

/** Create the synthetic CLI input, optionally including still-open work. */
export function writeRegressionFixture(prefix: string, includeOpen = false): string {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  const path = join(directory, "items.json");
  const items: Array<Record<string, unknown>> = [...deliveredItems];
  if (includeOpen) items.push({ id: "pm-open", title: "Future work", status: "open", type: "Task", updated_at: "2026-05-28T06:00:00Z" });
  writeFileSync(path, JSON.stringify({ items }), "utf-8");
  return path;
}

/** Provide a stable status and complete stdout/stderr for CLI assertions. */
export function runCliWithStatus(args: string[]): { status: number; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [join(process.cwd(), "src", "cli.ts"), ...args], { encoding: "utf-8" });
  return { status: result.status ?? -1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

/** Drive the authored CLI when the command is expected to succeed. */
export function runRegressionCli(args: string[]): string {
  return execFileSync(process.execPath, [join(process.cwd(), "src", "cli.ts"), ...args], { encoding: "utf-8" });
}
