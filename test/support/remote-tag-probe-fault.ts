/** Interpose on the probe's termination calls while running a disposable transport. */
import childProcess, { type SpawnOptions } from "node:child_process";
import { appendFileSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { fileURLToPath } from "node:url";

const mode = process.env.REMOTE_PROBE_FAULT;
const trace = process.env.REMOTE_PROBE_TRACE!;
const probe = process.argv.includes("ls-remote");
if (mode && probe) {
  const { spawn, spawnSync } = childProcess;
  const kill = process.kill.bind(process);
  const windows = mode.startsWith("taskkill");
  if (windows) {
    Object.defineProperty(process, "platform", { value: "win32" });
    childProcess.spawnSync = ((command: string, args: string[], options: SpawnOptions) => {
      if (command !== "taskkill") return spawnSync(command, args, options);
      writeFileSync(`${trace}.stop`, "taskkill");
      if (mode === "taskkill-ok") return { status: 0, stderr: "" };
      if (mode === "taskkill-error") return { status: null, error: Object.assign(new Error("private.remote.invalid taskkill detail"), { code: "ETIMEDOUT" }) };
      if (mode === "taskkill-throw") throw Object.assign(new Error("private.remote.invalid taskkill launcher"), { code: "EPERM" });
      if (mode === "taskkill-no-status") return { status: null, stderr: null };
      return { status: 5, stderr: "private.remote.invalid taskkill detail" };
    }) as typeof spawnSync;
  } else {
    process.kill = (pid, signal) => {
      if (pid < 0 && signal === "SIGKILL") {
        appendFileSync(`${trace}.stop`, "group\n");
        if (mode === "group-gone") {
          kill(pid, signal);
          throw Object.assign(new Error("group vanished"), { code: "ESRCH" });
        }
        throw Object.assign(new Error("private.remote.invalid termination detail"), { code: "EPERM" });
      }
      return kill(pid, signal);
    };
  }
  childProcess.spawn = ((command: string, args: string[], options: SpawnOptions) => {
    if (command !== "git" || !args.includes("ls-remote")) return spawn(command, args, options);
    const fixture = fileURLToPath(new URL("./remote-tag-probe-transport.ts", import.meta.url));
    const transport = spawn(process.execPath, [fixture, trace, mode], options);
    writeFileSync(trace, String(transport.pid));
    if (mode === "taskkill" || mode === "taskkill-false") {
      transport.kill = () => {
        if (mode === "taskkill-false") return false;
        throw new Error("private.remote.invalid fallback detail");
      };
    }
    if (mode === "taskkill-fallback") {
      const killRoot = transport.kill.bind(transport);
      transport.kill = (signal) => {
        writeFileSync(`${trace}.fallback`, "root");
        return killRoot(signal);
      };
    }
    if (mode === "taskkill-emit") {
      transport.kill = () => {
        transport.emit("error", Object.assign(new Error("private.remote.invalid fallback event"), { code: "EACCES" }));
        return true;
      };
    }
    if (mode === "stdout-close") {
      transport.prependOnceListener("close", () => {
        transport.stdout!.destroy = () => { throw new Error("private.remote.invalid stdout detail"); };
      });
    }
    return transport;
  }) as typeof spawn;
  syncBuiltinESMExports();
}
