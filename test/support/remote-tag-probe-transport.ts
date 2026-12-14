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
if (mode !== "writer") {
  process.stderr.write("private.remote.invalid synthetic-secret\n");
  if (mode !== "deadline") process.stdout.write(Buffer.alloc(mode === "output" ? 2 * 1024 * 1024 : 1024 * 1024 + 1, 120));
}

const check = setInterval(() => {
  if (!existsSync(`${trace}.stop`)) return;
  clearInterval(check);
  if (mode === "taskkill" || mode === "taskkill-false" || mode === "taskkill-emit") return;
  if (mode === "group-descendant") process.exit(1);
  setTimeout(() => {
    writeFileSync(`${trace}.finished`, "finished");
    clearTimeout(limit);
    process.exitCode = 1;
  }, mode === "writer" ? 300 : 200);
}, 20);
