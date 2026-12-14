/** Child preload for independent verification command and scratch faults. */
import childProcess, { type SpawnOptions } from "node:child_process";
import fs, { appendFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename, join } from "node:path";

const parent = process.env.VERIFY_FAULT_PARENT!;
const fault = process.env.VERIFY_FAULT_CASE!;
const events = join(parent, "events");
const owned = new Map<string, string>();
const spawn = childProcess.spawn;
const spawnSync = childProcess.spawnSync;
const execFileSync = childProcess.execFileSync;
const mkdtempSync = fs.mkdtempSync;
const rmSync = fs.rmSync;

fs.mkdtempSync = ((prefix: string) => {
  const name = basename(prefix);
  if (name === "pm-bunx-smoke-" && fault === "allocate") throw new Error("ephemeral creation denied");
  const path = mkdtempSync(join(parent, name));
  owned.set(path, name);
  return path;
}) as typeof fs.mkdtempSync;
fs.rmSync = (path, options) => {
  const name = owned.get(String(path));
  appendFileSync(events, `remove ${name}\n`);
  if (name === "pm-bunx-smoke-" || fault === "allocate" || fault === "acceptance" || fault === "proof") throw new Error("scratch removal denied");
  rmSync(path, options);
};
childProcess.spawn = ((command: string, args: string[], options: SpawnOptions) => {
  const action = command === "bun" ? args[0] : command;
  const label = action.endsWith("cli.js") ? "cli" : action;
  const output = command === "npm" ? '[{"filename":"fixture.tgz","files":[]}]' : "pm-changelog";
  appendFileSync(events, `run ${label}\n`);
  if (fault === "acceptance") return spawn(process.execPath, ["-e", "process.exitCode = 7"], options);
  const fail = fault === "operation" && label === "x";
  return spawn(process.execPath, ["-e", fail ? 'console.error("bunx command failed"); process.exitCode = 1' : `console.log(${JSON.stringify(output)})`], options);
}) as typeof spawn;
if (fault === "acceptance") {
  childProcess.spawnSync = ((command: string, args: string[], options: SpawnOptions) => {
    if (command === "bun" && args[0] === "--version") return { status: 0 };
    return spawnSync(command, args, options);
  }) as typeof spawnSync;
  childProcess.execFileSync = ((command: string) => {
    appendFileSync(events, command === "git" ? "run git\n" : "run npm\n");
    throw new Error("verification command failed");
  }) as typeof execFileSync;
}
if (fault === "proof") {
  fs.cpSync = () => {
    appendFileSync(events, "stage inputs\n");
    throw new Error("proof staging denied");
  };
}
syncBuiltinESMExports();
