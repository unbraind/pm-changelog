/** Inject failures only after the nested proof owns its target and has launched a control. */
import assert from "node:assert/strict";
import childProcess, { type SpawnSyncOptionsWithStringEncoding } from "node:child_process";
import fs, { appendFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename, join } from "node:path";

const parent = process.env.PROOF_FAULT_PARENT!;
const target = process.env.PROOF_FAULT_TARGET!;
const operationFails = process.env.PROOF_OPERATION_FAILS === "1";
const cleanupFails = process.env.PROOF_CLEANUP_FAILS === "1";
/** Record ordering outside the proof workspace so it survives disposal. */
function record(event: string): void {
  appendFileSync(join(parent, "events"), event + "\n");
}
const { mkdtempSync, rmSync, writeFileSync } = fs;
const { spawnSync } = childProcess;
let owned: string | undefined;
let original: Buffer | undefined;
let writes = 0;
let controls = 0;

fs.mkdtempSync = ((prefix: string) => {
  if (!owned) owned = mkdtempSync(join(parent, basename(prefix)));
  else return mkdtempSync(prefix);
  return owned;
}) as typeof fs.mkdtempSync;
fs.writeFileSync = (...args) => {
  if (owned && args[0] === join(owned, target)) {
    writes++;
    record(writes === 1 ? "mutate source" : "restore source");
    if (writes === 1) original = fs.readFileSync(args[0]);
    if (writes === 2 && cleanupFails) throw new Error("source restoration denied");
    writeFileSync(...args);
    if (writes === 1) assert.notDeepEqual(fs.readFileSync(args[0]), original);
    else assert.deepEqual(fs.readFileSync(args[0]), original);
    return;
  }
  writeFileSync(...args);
};
fs.rmSync = (...args) => {
  if (args[0] === owned) record("remove workspace");
  rmSync(...args);
};
childProcess.spawnSync = ((command: string, args: string[], options: SpawnSyncOptionsWithStringEncoding) => {
  if (target === "tracker" && args.includes("update") && args.includes("pmc-total-item-order")) {
    writes++;
    record(writes === 1 ? "mutate tracker" : "restore tracker");
    assert.ok(owned && args.includes(join(owned, ".agents/pm")));
    if (writes === 2 && cleanupFails) throw new Error("tracker restoration denied");
  }
  const result = spawnSync(command, args, options);
  if (options?.cwd === owned && args.includes("--test")) {
    controls++;
    record(controls === 1 ? "fixed control exited" : controls === 2 ? "reverted control exited" : "restored control exited");
    if (controls === 2 && operationFails) throw new Error("reverted control failed");
  }
  return result;
}) as typeof spawnSync;
syncBuiltinESMExports();
