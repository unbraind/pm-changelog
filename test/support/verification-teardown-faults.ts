/** Child preload for independent verification command and scratch faults. */
import childProcess, { type SpawnOptions } from "node:child_process";
import fs, { appendFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { childEnvironment } from "./child-environment.ts";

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
const commandFixture = fileURLToPath(new URL("./verification-command-fixture.ts", import.meta.url));
const watchdog = fault.startsWith("watchdog-");
const bunWatchdog = watchdog && process.argv[1]?.endsWith("bun-packed-smoke.ts");
const watchdogScale = process.env.PM_TEST_TIME_SCALE;
if (bunWatchdog) delete process.env.PM_TEST_TIME_SCALE;
if (watchdog) {
  process.kill = (pid, signal) => {
    if (pid < 0 && signal === "SIGKILL") {
      // The fixture processes leave only after the command has tried to stop them.
      fs.writeFileSync(`${events}.stopping`, "");
      throw Object.assign(new Error("controlled EPERM"), { code: "EPERM" });
    }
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
  if ((!watchdog && fault !== "success" && name === "pm-bunx-smoke-") || fault === "allocate" || fault === "acceptance" || fault === "proof") throw new Error("scratch removal denied");
  rmSync(path, options);
};
childProcess.spawn = ((command: string, args: string[], options: SpawnOptions) => {
  const action = command === "bun" ? args[0] : command === process.execPath ? "node" : command;
  const label = action.endsWith("cli.js") ? "cli" : action;
  const output = command === "npm" ? '[{"filename":"fixture.tgz","files":[]}]' : "pm-changelog";
  appendFileSync(events, `run ${label}\n`);

  /** Launch a fixed fixture program with the selected behavior and data in its environment. */
  function launch(mode: "output" | "exit-seven" | "bunx-refusal" | "writer" | "writer-root") {
    return spawn(process.execPath, [commandFixture], {
      ...options,
      env: childEnvironment({
        ...(options.env ?? process.env), VERIFY_COMMAND_MODE: mode, VERIFY_COMMAND_EVENTS: events, VERIFY_COMMAND_OUTPUT: output,
      }),
    });
  }
  if (bunWatchdog && label === "npm") {
    const pack = launch("output");
    // Use the short fault budget only for the Bun command, after pack succeeds.
    pack.once("close", () => { if (watchdogScale !== undefined) process.env.PM_TEST_TIME_SCALE = watchdogScale; });
    return pack;
  }
  if (watchdog) {
    const live = fault === "watchdog-live" || fault.startsWith("watchdog-refusal-");
    const writer = launch(live ? "writer-root" : "writer");
    fs.writeFileSync(join(parent, "writer-pid"), String(writer.pid));
    const signal = fault.split("-").at(-1);
    if (signal === "SIGTERM" || signal === "SIGINT") {
      // The writer has three seconds to end after the signal. Send it only once the writer runs, so the start of Node on a
      // busy machine does not use up that time. The writer waits for the attempt to stop it, so it cannot leave earlier.
      const ready = setInterval(() => {
        if (!fs.existsSync(`${events}.${live ? "writer" : "ready"}`)) return;
        clearInterval(ready);
        kill(process.pid, signal);
      }, 5);
    }
    return writer;
  }
  if (fault === "acceptance") return launch("exit-seven");
  return launch(fault === "operation" && label === "x" ? "bunx-refusal" : "output");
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
