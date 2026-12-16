/** A finite transport and optional pipe-free descendant for probe fault tests. */
import { spawn } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const [trace, mode] = process.argv.slice(2);
const limit = setTimeout(() => process.exit(1), 8500);

if (mode === "group-descendant") {
  const writer = spawn(process.execPath, [fileURLToPath(import.meta.url), trace, "writer"], { stdio: "ignore" });
  writeFileSync(`${trace}.descendant`, String(writer.pid));
  writer.unref();
}
/** Trigger shutdown only when the pipe-free writer is ready to observe it. */
function writeOutput(): void {
  process.stderr.write("private.remote.invalid synthetic-secret\n");
  if (mode !== "deadline") process.stdout.write(Buffer.alloc(mode === "output" ? 2 * 1024 * 1024 : 1024 * 1024 + 1, 120));
}

if (mode === "writer") writeFileSync(`${trace}.ready`, "ready");
else if (mode !== "group-descendant") writeOutput();

let sentOutput = false;
const check = setInterval(() => {
  if (mode === "group-descendant" && !sentOutput && existsSync(`${trace}.ready`)) {
    sentOutput = true;
    writeOutput();
  }
  if (!existsSync(`${trace}.stop`)) return;
  // Keep the writer alive through the first group check after the leader closes.
  if (mode === "writer" && !existsSync(`${trace}.observed`)) return;
  clearInterval(check);
  if (mode === "taskkill" || mode === "taskkill-false" || mode === "taskkill-emit") return;
  if (mode === "group-descendant") process.exit(1);
  /** Record completion before the disposable writer exits. */
  function finish(): void {
    writeFileSync(`${trace}.finished`, "finished");
    clearTimeout(limit);
    process.exitCode = 1;
  }
  if (mode === "writer") finish();
  else setTimeout(finish, 200);
}, 20);
