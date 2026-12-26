/** Fixed subprocess behaviors for the verification teardown tests. */
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { childEnvironment } from "./child-environment.ts";

/** Wait until the harness or another fixture process has created a marker, at most eight seconds. */
async function fileExists(marker: string): Promise<void> {
  for (let waited = 0; waited < 8_000 && !existsSync(`${process.env.VERIFY_COMMAND_EVENTS}.${marker}`); waited += 5) await delay(5);
}

switch (process.env.VERIFY_COMMAND_MODE) {
  case "output":
    console.log(process.env.VERIFY_COMMAND_OUTPUT);
    break;
  case "exit-seven":
    process.exitCode = 7;
    break;
  case "bunx-refusal":
    console.error("bunx command failed");
    process.exitCode = 1;
    break;
  case "writer":
  case "writer-descendant":
    if (process.env.VERIFY_COMMAND_MODE === "writer-descendant") {
      writeFileSync(`${process.env.VERIFY_COMMAND_EVENTS}.writer`, String(process.pid));
    }
    if (process.env.VERIFY_COMMAND_MODE === "writer") {
      writeFileSync(`${process.env.VERIFY_COMMAND_EVENTS}.ready`, "");
      // Still write after the attempt to stop this process, as a real writer could.
      await fileExists("stopping");
      await delay(50);
    } else await delay(8_000);
    appendFileSync(process.env.VERIFY_COMMAND_EVENTS!, "writer finished\n");
    break;
  case "writer-root":
    // Exit and close the pipes while a member of the same process group can still write.
    spawn(process.execPath, [fileURLToPath(import.meta.url)], {
      env: childEnvironment({ ...process.env, VERIFY_COMMAND_MODE: "writer-descendant" }), stdio: "ignore",
    }).unref();
    // Neither the start of the descendant nor the attempt to stop this process depends on a time.
    await fileExists("writer");
    await fileExists("stopping");
    break;
  default:
    throw new Error("Unknown verification command fixture mode");
}
