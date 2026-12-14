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
const kill = process.kill.bind(process);
const watchdog = fault.startsWith("watchdog-");
const bunWatchdog = watchdog && process.argv[1]?.endsWith("bun-packed-smoke.ts");
const watchdogScale = process.env.PM_TEST_TIME_SCALE;
if (bunWatchdog) delete process.env.PM_TEST_TIME_SCALE;
if (watchdog) {
  process.kill = (pid, signal) => {
    if (pid < 0 && signal === "SIGKILL") throw Object.assign(new Error("controlled EPERM"), { code: "EPERM" });
    return kill(pid, signal);
  };
}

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
  if ((!watchdog && name === "pm-bunx-smoke-") || fault === "allocate" || fault === "acceptance" || fault === "proof") throw new Error("scratch removal denied");
  rmSync(path, options);
};
childProcess.spawn = ((command: string, args: string[], options: SpawnOptions) => {
  const action = command === "bun" ? args[0] : command;
  const label = action.endsWith("cli.js") ? "cli" : action;
  const output = command === "npm" ? '[{"filename":"fixture.tgz","files":[]}]' : "pm-changelog";
  appendFileSync(events, `run ${label}\n`);
  if (bunWatchdog && label === "npm") {
    const pack = spawn(process.execPath, ["-e", `console.log(${JSON.stringify(output)})`], options);
    // Use the short fault budget only for the Bun command, after pack succeeds.
    pack.once("close", () => { if (watchdogScale !== undefined) process.env.PM_TEST_TIME_SCALE = watchdogScale; });
    return pack;
  }
  if (watchdog) {
    const write = `require('node:fs').appendFileSync(${JSON.stringify(events)}, 'writer finished\\n')`;
    // The live case closes the root and all its pipes while a group writer can still reach scratch.
    const descendant = `require('node:child_process').spawn(process.execPath,
      ['-e', ${JSON.stringify(`setTimeout(() => ${write}, 8_000)`)}], { stdio: 'ignore' }).unref();`;
    const script = fault === "watchdog-live" ? descendant + "setTimeout(() => {}, 350)" : `setTimeout(() => ${write}, 350)`;
    const writer = spawn(process.execPath, ["-e", script], options);
    fs.writeFileSync(join(parent, "writer-pid"), String(writer.pid));
    if (fault === "watchdog-SIGTERM" || fault === "watchdog-SIGINT") {
      const signal = fault === "watchdog-SIGTERM" ? "SIGTERM" : "SIGINT";
      writer.once("spawn", () => kill(process.pid, signal));
    }
    return writer;
  }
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
