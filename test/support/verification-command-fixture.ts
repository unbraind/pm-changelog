/** Fixed subprocess behaviors for the verification teardown tests. */
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { childEnvironment } from "./child-environment.ts";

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
    // The signal cases start the clock here, so the time that Node needs to start does not count.
    if (process.env.VERIFY_COMMAND_MODE === "writer") writeFileSync(`${process.env.VERIFY_COMMAND_EVENTS}.ready`, "");
    await delay(process.env.VERIFY_COMMAND_MODE === "writer" ? 350 : 8_000);
    appendFileSync(process.env.VERIFY_COMMAND_EVENTS!, "writer finished\n");
    break;
  case "writer-root":
    // Exit and close the pipes while a member of the same process group can still write.
    spawn(process.execPath, [fileURLToPath(import.meta.url)], {
      env: childEnvironment({ ...process.env, VERIFY_COMMAND_MODE: "writer-descendant" }), stdio: "ignore",
    }).unref();
    // Leave only after the descendant runs, however long its start takes.
    while (!existsSync(`${process.env.VERIFY_COMMAND_EVENTS}.writer`)) await delay(5);
    await delay(100);
    break;
  default:
    throw new Error("Unknown verification command fixture mode");
}
