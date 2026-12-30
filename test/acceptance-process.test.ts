import assert from "node:assert/strict";
import childProcess, { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import timers, { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import {
  commandOutput, expectCommandRefusal, reportAcceptanceCancellation, runCommand, selectCommand, taskkillError, scaledBudget, withAcceptanceTeardown, ACCEPTANCE_CHILD_BUDGET_MS, ACCEPTANCE_TOTAL_BUDGET_MS, ACCEPTANCE_CLEANUP_GRACE_MS,
} from "../scripts/acceptance-process.ts";

import { posixWritersExited } from "../src/teardown.ts";

const cwd = resolve(import.meta.dirname, "..");

/** A killed orphan can briefly remain a zombie; it cannot execute or hold pipes open. */
function running(pid: number): boolean {
  try { process.kill(pid, 0); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") return false; throw error; }
  if (process.platform === "linux") {
    try { return !readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1].startsWith("Z"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
  }
  if (process.platform === "darwin") return !spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim().startsWith("Z");
  return true;
}

/** Clean up even when deliberately reverting group termination to prove the regression. */
function cleanup(pid: number): void {
  try { process.kill(pid, "SIGKILL"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
}

test("acceptance watchdog budgets default to one, scale together, and reject invalid factors", () => {
  const original = process.env.PM_TEST_TIME_SCALE;
  delete process.env.PM_TEST_TIME_SCALE;
  try { assert.equal(scaledBudget(ACCEPTANCE_CHILD_BUDGET_MS), ACCEPTANCE_CHILD_BUDGET_MS); }
  finally {
    if (original === undefined) delete process.env.PM_TEST_TIME_SCALE;
    else process.env.PM_TEST_TIME_SCALE = original;
  }
  assert.equal(scaledBudget(ACCEPTANCE_CHILD_BUDGET_MS, "3"), 3 * ACCEPTANCE_CHILD_BUDGET_MS);
  assert.equal(scaledBudget(ACCEPTANCE_TOTAL_BUDGET_MS, "3"), 3 * ACCEPTANCE_TOTAL_BUDGET_MS);
  for (const scale of ["", "0", "-1", "NaN", "Infinity", "10000000"]) {
    assert.throws(() => scaledBudget(ACCEPTANCE_CHILD_BUDGET_MS, scale), /PM_TEST_TIME_SCALE/);
  }
});

test("acceptance runner captures output and status and reports spawn failures", async () => {
  assert.deepEqual(await runCommand(process.execPath, ["-e", "console.log('out'); console.error('err'); process.exit(7)"], {
    cwd, timeoutMs: scaledBudget(10_000),
  }), { status: 7, stdout: "out\n", stderr: "err\n" });
  await assert.rejects(runCommand(join(cwd, "missing-acceptance-executable"), [], {
    cwd, timeoutMs: scaledBudget(10_000),
  }), /ENOENT/);
});

test("an expected refusal requires a completed command with the expected diagnostic", async () => {
  const completed = { status: 7, stdout: "", stderr: "correction_missing" };
  assert.equal(commandOutput({ ...completed, status: 0, stdout: "ok" }), "ok");
  await expectCommandRefusal(async () => commandOutput(completed), /correction_missing/);
  await assert.rejects(expectCommandRefusal(async () => commandOutput(completed), /invalid_drift_options/), { code: "ERR_ASSERTION" });
  await assert.rejects(expectCommandRefusal(async () => commandOutput({ ...completed, status: null }), /correction_missing/), /Packed command failed with status null/);
  const unrelated = Object.assign(new Error("unrelated failure"), { stderr: "correction_missing" });
  await assert.rejects(expectCommandRefusal(async () => { throw unrelated; }, /correction_missing/), error => error === unrelated);
});

for (const nested of [false, true]) test(`acceptance ${nested ? "outer" : "child"} deadline kills a sleeping child and its grandchild`, {
  timeout: scaledBudget(15_000),
}, async () => {
  const root = mkdtempSync(join(tmpdir(), "acceptance-process-tree-"));
  const pidsFile = join(root, "pids.json");
  let pids: number[] = [];
  const budget = scaledBudget(3_000);
  const started = performance.now();
  const args = ["test/fixtures/sleeping-process-tree.ts", ...(nested ? ["supervisor"] : []), pidsFile];
  try {
    await assert.rejects(runCommand(process.execPath, args, {
      cwd, timeoutMs: budget, terminationGraceMs: nested ? ACCEPTANCE_CLEANUP_GRACE_MS : 0,
    }), error => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /sleeping-process-tree\.ts.*timed out after \d+ ms/);
      assert.ok(error.message.includes(`budget ${budget} ms`));
      return true;
    });
    assert.ok(performance.now() - started < budget + scaledBudget(5_000), "deadline must settle promptly, even with inherited pipes");
    pids = JSON.parse(readFileSync(pidsFile, "utf8")) as number[];
    assert.equal(pids.length, 2);
    assert.ok(!running(pids[0]), "stalled child must be dead");
    assert.ok(!running(pids[1]), "sleeping grandchild must be dead");
  } finally {
    if (pids.length === 0) {
      try { pids = JSON.parse(readFileSync(pidsFile, "utf8")) as number[]; } catch { /* Fixture may not have started. */ }
    }
    for (const pid of pids) cleanup(pid);
    rmSync(root, { recursive: true, force: true });
  }
});

test("outer watchdog preserves a nested supervisor's termination refusal", {
  skip: process.platform === "win32", timeout: scaledBudget(10_000),
}, async t => {
  const root = mkdtempSync(join(tmpdir(), "acceptance-nested-refusal-"));
  const pidsFile = join(root, "pids.json");
  t.after(() => {
    if (existsSync(pidsFile)) {
      const pids = JSON.parse(readFileSync(pidsFile, "utf8")) as number[];
      for (const pid of pids) cleanup(pid);
    }
    rmSync(root, { recursive: true, force: true });
  });
  await assert.rejects(runCommand(process.execPath, ["test/fixtures/sleeping-process-tree.ts", "supervisor-refusal", pidsFile], {
    cwd, timeoutMs: scaledBudget(1_500), terminationGraceMs: ACCEPTANCE_CLEANUP_GRACE_MS,
  }), (error: Error) => {
    assert.match(error.message, /^.* timed out after \d+ ms \(budget \d+ ms\)/);
    assert.match(error.message, /Termination failed.*nested writer termination denied/);
    assert.match(error.message, /Writer exit could not be confirmed/);
    return true;
  });
});

test("Windows npm command selection prefers JavaScript entries and preserves direct Linux spawning", () => {
  const execPath = "C:\\Program Files\\nodejs\\node.exe";
  const npmEntry = "C:\\sandbox\\npm\\bin\\npm-cli.js";
  const npxEntry = "C:\\sandbox\\npm\\bin\\npx-cli.js";
  const bundled = "C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js";
  const bundledNpx = bundled.replace("npm-cli.js", "npx-cli.js");
  const entries = new Set([npmEntry, npxEntry, bundled, bundledNpx]);
  const host = { platform: "win32" as const, execPath, npmExecPath: npmEntry, exists: (path: string) => entries.has(path) };
  const args = ["install", "--ignore-scripts", "package@1.0.0"];
  assert.deepEqual(selectCommand("npm.cmd", args, host), { command: execPath, args: [npmEntry, ...args], shell: false });
  assert.deepEqual(selectCommand("npx.cmd", args, host), { command: execPath, args: [npxEntry, ...args], shell: false });
  for (const npmExecPath of [undefined, "missing.js", "C:\\tools\\bun.exe"]) {
    assert.deepEqual(selectCommand("npm.cmd", args, { ...host, npmExecPath }), { command: execPath, args: [bundled, ...args], shell: false });
    assert.deepEqual(selectCommand("npx.cmd", args, { ...host, npmExecPath }), { command: execPath, args: [bundledNpx, ...args], shell: false });
  }
  assert.deepEqual(selectCommand("npm", args, { ...host, platform: "linux" }), { command: "npm", args, shell: false });
  assert.deepEqual(selectCommand("npm.cmd", args, { ...host, platform: "linux" }), { command: "npm.cmd", args, shell: false });
  assert.deepEqual(selectCommand("bun.exe", args, host), { command: "bun.exe", args, shell: false });
});

test("Windows npm shell fallback quotes fixed arguments and refuses shell expansion", () => {
  const host = { platform: "win32" as const, execPath: "C:\\node\\node.exe", exists: () => false };
  assert.deepEqual(selectCommand("npm.cmd", ["pack", "--pack-destination", "C:\\fixture space"], host), {
    command: '"npm.cmd"', args: ['"pack"', '"--pack-destination"', '"C:\\fixture space"'], shell: true,
  });
  for (const unsafe of ['x"y', "%TEMP%", "!value!", "x&echo", "x|echo", "x>file", "x<file", "x^y", "x\nexit"]) {
    assert.throws(() => selectCommand("npm.cmd", [unsafe], host), /Unsafe Windows npm shell fallback/);
  }
});

test("taskkill outcome classification preserves root-exited timeouts and surfaces cleanup failures", () => {
  assert.equal(taskkillError({ status: 0, stderr: "" }), undefined);
  const spawnError = new Error("could not start taskkill");
  assert.equal(taskkillError({ error: spawnError, status: null, stderr: null }), spawnError);
  assert.equal(taskkillError({ status: 128, stderr: 'ERROR: The process "123" not found.' }), undefined);
  assert.equal(taskkillError({ status: 128, stderr: 'ERROR: No running instance of the task.' }), undefined);
  for (const status of [1, 5, 128, null]) {
    const error = taskkillError({ status, stderr: "ERROR: Access is denied." });
    assert.ok(error instanceof Error);
    assert.ok(error.message.includes(`status ${String(status)}`));
    assert.match(error.message, /Access is denied/);
  }
  assert.match(taskkillError({ status: 1, stderr: "process not found" })?.message ?? "", /status 1/);
});

// Cross-process POSIX signal delivery is not exposed by Node on Windows.
for (const signal of ["SIGTERM", "SIGINT"] as const) test(`external ${signal} cancels a nested runner and both fixture descendants`, {
  skip: process.platform === "win32", timeout: scaledBudget(15_000),
}, async () => {
  const root = mkdtempSync(join(tmpdir(), "acceptance-cancellation-"));
  const pidsFile = join(root, "pids.json");
  const outer = spawn(process.execPath, ["test/fixtures/sleeping-process-tree.ts", "outer", pidsFile], {
    cwd, detached: true, stdio: "ignore",
  });
  const closed = new Promise<number | null>((resolve, reject) => {
    outer.once("error", reject);
    outer.once("close", code => resolve(code));
  });
  let pids: number[] = [];
  try {
    for (let attempt = 0; attempt < scaledBudget(5_000) / 25 && !existsSync(pidsFile); attempt++) await delay(25);
    pids = JSON.parse(readFileSync(pidsFile, "utf8")) as number[];
    assert.equal(pids.length, 2, "nested child and grandchild must start before cancellation");
    assert.ok(outer.kill(signal));
    const code = await Promise.race([closed, delay(scaledBudget(10_000), undefined, { ref: false }).then(() => {
      throw new Error("outer cancellation did not finish within its bounded cleanup");
    })]);
    assert.equal(code, signal === "SIGTERM" ? 143 : 130);
    assert.ok(!running(pids[0]), "cancelled nested child must be dead");
    assert.ok(!running(pids[1]), "cancelled sleeping grandchild must be dead");
  } finally {
    if (existsSync(pidsFile)) pids = JSON.parse(readFileSync(pidsFile, "utf8")) as number[];
    const supervisor = `${pidsFile}.supervisor`;
    if (existsSync(supervisor)) pids.push(Number(readFileSync(supervisor, "utf8")));
    if (outer.pid !== undefined) pids.push(outer.pid);
    for (const pid of pids) cleanup(pid);
    await closed;
    rmSync(root, { recursive: true, force: true });
  }
});

for (const failCleanup of [false, true]) test(`output overflow settles and releases listeners (cleanup error=${failCleanup})`, {
  skip: failCleanup && process.platform === 'win32', timeout: scaledBudget(20_000),
}, async t => {
  const term = process.listenerCount('SIGTERM'), interrupt = process.listenerCount('SIGINT');
  const realKill = process.kill.bind(process);
  let pid: number | undefined;
  let requestedGrace = false;
  if (failCleanup) t.mock.method(process, 'kill', (target: number, signal: NodeJS.Signals) => {
    if (target < 0 && signal === 'SIGTERM') {
      requestedGrace = true;
      return true;
    }
    if (target < 0 && signal === 'SIGKILL') {
      pid = -target;
      throw Object.assign(new Error('Controlled cleanup failure'), { code: 'EPERM' });
    }
    return realKill(target, signal);
  });
  /** Clean up the deliberately orphaned process without suppressing a real kill error. */
  function cleanUpGroup(group: number): void {
    try { realKill(-group, 'SIGKILL'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
  }
  try {
    await assert.rejects(runCommand(process.execPath, ['-e', "process.stdout.write(Buffer.alloc(65 * 1024 * 1024)); setInterval(() => {}, 1000)"], {
      cwd, timeoutMs: scaledBudget(15_000), terminationGraceMs: failCleanup ? 50 : undefined,
    }), (error: Error) => {
      assert.match(error.message, /^.* exceeded the 64 MiB acceptance output budget/);
      if (failCleanup) assert.match(error.message, /Termination failed.*Controlled cleanup failure/);
      return true;
    });
    assert.equal(requestedGrace, failCleanup);
    assert.equal(process.listenerCount('SIGTERM'), term);
    assert.equal(process.listenerCount('SIGINT'), interrupt);
  } finally {
    if (pid !== undefined) cleanUpGroup(pid);
  }
});

test('invalid explicit deadlines refuse before starting the command', async () => {
  for (const timeoutMs of [0, -1, NaN, Infinity, 2_147_483_648]) {
    await assert.rejects(runCommand('missing-executable', [], { cwd, timeoutMs }), /PM_TEST_TIME_SCALE/);
  }
});

for (const nested of [false, true]) test(`watchdog deadline remains primary after ${nested ? "both group signals fail" : "group termination fails"}`, {
  skip: process.platform === "win32", timeout: 5_000,
}, async t => {
  const realKill = process.kill.bind(process);
  const signals: NodeJS.Signals[] = [];
  let group: number | undefined;
  t.mock.method(process, "kill", (target: number, signal: NodeJS.Signals | number) => {
    if (target < 0 && (signal === "SIGKILL" || signal === "SIGTERM")) {
      group = target;
      signals.push(signal);
      throw Object.assign(new Error(`controlled ${signal} failure`), { code: "EPERM" });
    }
    return realKill(target, signal);
  });
  try {
    await assert.rejects(runCommand(process.execPath, ["-e", "setTimeout(() => {}, 400)"], {
      cwd, timeoutMs: 120, terminationGraceMs: nested ? 50 : undefined,
    }), (error: Error) => {
      assert.match(error.message, /^.* timed out after \d+ ms \(budget 120 ms\)/);
      assert.match(error.message, /Termination failed.*controlled SIGKILL failure/);
      if (nested) assert.match(error.message, /Termination failed.*controlled SIGTERM failure/);
      return true;
    });
    assert.deepEqual(signals, nested ? ["SIGTERM", "SIGKILL"] : ["SIGKILL"]);
    assert.ok(group !== undefined && !running(-group), "the runner must await natural exit after a refused signal");
  } finally {
    t.mock.restoreAll();
    if (group !== undefined) cleanup(group);
  }
});

for (const [scenario, expectedBudgets] of [
  ["confirmation", [725]],
  ["preliminary", [375]],
  ["surviving writers", [375, 575, 400, 225, 50]],
  ["slow pre-kill probe followed by successful kill", [375, 350]],
] as const) {
  test(`acceptance POSIX observation budget covers ${scenario}`, {
    skip: process.platform === "win32", timeout: 5_000,
  }, async t => {
    const nested = scenario !== "confirmation";
    const live = scenario === "surviving writers";
    const killSucceeds = scenario === "slow pre-kill probe followed by successful kill";
    const nestedFailure = "Termination failed (SIGKILL): controlled nested refusal";
    const program = nested
      ? `process.send(${JSON.stringify({
        kind: "acceptance-writer-exit", writersExited: true, terminationFailures: [nestedFailure],
      })}, () => process.disconnect())`
      : "";
    const args = ["-e", program];
    const command = process.execPath;
    const signals: NodeJS.Signals[] = [];
    const snapshots: number[] = [];
    let now = 0;
    let killed = false;
    const realSpawn = childProcess.spawn;
    const realSpawnSync = childProcess.spawnSync;
    const realKill = process.kill.bind(process);
    let pid: number | undefined;
    let released = false;

    t.mock.method(performance, "now", () => now);
    t.mock.method(timers, "setTimeout", async (milliseconds = 1) => { now += milliseconds; });
    t.mock.method(childProcess, "spawn", (file: string, argv: string[], options: Parameters<typeof spawn>[2]) => {
      const child = realSpawn(file, argv, options);
      pid = child.pid;
      // Start cancellation before the watchdog's own close listener runs.
      child.prependOnceListener("close", () => process.emit("SIGTERM", "SIGTERM"));
      return child;
    });
    t.mock.method(process, "kill", (target: number, signal: NodeJS.Signals | number) => {
      if (pid === undefined || target !== -pid) return realKill(target, signal);
      // Make ps inspect an observable group even if the OS has already reaped it.
      if (signal === 0) return true;
      if (signal === "SIGTERM" || signal === "SIGKILL") signals.push(signal);
      if (signal === "SIGKILL") {
        if (!killSucceeds) throw Object.assign(new Error("controlled group refusal"), { code: "EPERM" });
        killed = true;
      }
      return true;
    });
    t.mock.method(childProcess, "spawnSync", (file: string, argv: string[], options: Parameters<typeof spawnSync>[2]) => {
      if (file !== "ps") return realSpawnSync(file, argv, options);
      const timeout = options?.timeout ?? 0;
      snapshots.push(timeout);
      // Model the scan and its timeout on the same clock that drives the watchdog.
      const duration = killSucceeds && !killed ? 900 : 150;
      now += Math.min(duration, timeout);
      const status = timeout >= duration ? 0 : null;
      return { status, stdout: `${pid} ${live ? "S" : "Z"}\n` };
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(withAcceptanceTeardown(
        () => runCommand(command, args, { cwd, timeoutMs: 4_000, terminationGraceMs: nested ? 25 : undefined }),
        () => { released = true; },
      ), (error: Error) => {
        const diagnostics = [`${command} cancelled by SIGTERM`];
        if (scenario !== "preliminary" && !killSucceeds) diagnostics.push("Termination failed (SIGKILL): controlled group refusal");
        if (nested) diagnostics.push(nestedFailure);
        if (live) diagnostics.push("Writer exit could not be confirmed. Consumer scratch may still be in use.");
        assert.equal(error.message, diagnostics.join("\n"));
        assert.equal("writersExited" in error && error.writersExited, !live);
        return true;
      });
      assert.equal(released, !live);
      const expectedSignals = nested ? ["SIGTERM"] : [];
      if (scenario !== "preliminary") expectedSignals.push("SIGKILL");
      assert.deepEqual(signals, expectedSignals);
      assert.deepEqual(snapshots, expectedBudgets, "observations use the original deadline and positive timeouts");
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
      if (pid !== undefined && running(pid)) cleanup(pid);
    }
  });
}

for (const [state, code, exited] of [["gone", "ESRCH", true], ["still present", "EPERM", false]] as const) {
  test(`a timed-out POSIX snapshot rechecks a group that is ${state}`, t => {
    let checks = 0;
    let snapshots = 0;
    t.mock.method(process, "kill", (target: number, signal: number) => {
      assert.equal(target, -123);
      assert.equal(signal, 0);
      if (++checks > 1) throw Object.assign(new Error("group observation"), { code });
      return true;
    });
    t.mock.method(childProcess, "spawnSync", () => {
      snapshots++;
      return { status: null, stdout: "", error: Object.assign(new Error("snapshot timed out"), { code: "ETIMEDOUT" }) };
    });
    syncBuiltinESMExports();
    try {
      assert.equal(posixWritersExited(123, 350), exited);
      assert.equal(checks, 2);
      assert.equal(snapshots, 1);
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
  });
}

test("Windows taskkill denial retains the timeout and leaves writer exit unconfirmed", { timeout: 5_000 }, async t => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...platform, value: "win32" });
  const originalSpawnSync = childProcess.spawnSync;
  let pid: number | undefined;
  t.mock.method(childProcess, "spawnSync", (command: string, args: string[], options: Parameters<typeof originalSpawnSync>[2]) => {
    if (command !== "taskkill") return originalSpawnSync(command, args, options);
    assert.deepEqual(args.slice(0, 3), ["/T", "/F", "/PID"]);
    pid = Number(args[3]);
    assert.ok(Number.isInteger(pid) && pid > 0);
    return { status: 5, stderr: "Access is denied." };
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(runCommand(process.execPath, ["-e", "setTimeout(() => {}, 250)"], { cwd, timeoutMs: 100 }), (error: Error) => {
      assert.match(error.message, /^.* timed out after \d+ ms \(budget 100 ms\)/);
      assert.match(error.message, /Termination failed.*taskkill failed with status 5: Access is denied/);
      assert.match(error.message, /Writer exit could not be confirmed/);
      return true;
    });
  } finally {
    Object.defineProperty(process, "platform", platform);
    t.mock.restoreAll();
    syncBuiltinESMExports();
    if (pid !== undefined && running(pid)) cleanup(pid);
  }
});

test("the acceptance watchdog settles with the deadline even when releasing its handles fails", {
  skip: process.platform === "win32", timeout: 5_000,
}, async t => {
  const attempted: string[] = [];
  let repeatedSignal = false;
  const realKill = process.kill.bind(process);
  const realSpawn = spawn;
  let pid: number | undefined;
  t.mock.method(process, "kill", (target: number, signal: NodeJS.Signals | number) => {
    if (pid !== undefined && target === -pid && typeof signal === "string") {
      if (!repeatedSignal) {
        repeatedSignal = true;
        process.emit("SIGTERM", "SIGTERM");
      }
      throw "signal refused";
    }
    return realKill(target, signal);
  });
  t.mock.method(childProcess, "spawn", (command: string, args: string[], options: Parameters<typeof spawn>[2]) => {
    const child = realSpawn(command, args, options);
    pid = child.pid;
    for (const [label, stream] of [["stdout", child.stdout!], ["stderr", child.stderr!]] as const) {
      const destroy = stream.destroy.bind(stream);
      stream.destroy = (error?: Error) => {
        stream.destroy = destroy;
        destroy(error);
        attempted.push(label);
        throw new Error(`${label} release failed`);
      };
    }
    const disconnect = child.disconnect.bind(child);
    child.disconnect = () => {
      child.disconnect = disconnect;
      disconnect();
      attempted.push("IPC");
      throw new Error("IPC release failed");
    };
    return child;
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(runCommand(process.execPath, ["-e", "setTimeout(() => {}, 4000)"], {
      cwd, timeoutMs: 120, terminationGraceMs: 25,
    }), (error: Error) => {
      assert.match(error.message, /timed out after \d+ ms \(budget 120 ms\)/);
      assert.match(error.message, /signal refused/);
      assert.match(error.message, /stdout release failed[\s\S]*stderr release failed[\s\S]*IPC release failed/u);
      assert.match(error.message, /Writer exit could not be confirmed/);
      return true;
    });
    assert.deepEqual(attempted, ["stdout", "stderr", "IPC"]);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    if (pid !== undefined) cleanup(pid);
  }
});

test("handle release failures retain a completed refusal and fail an otherwise successful command", async (t) => {
  const realSpawn = spawn;
  t.mock.method(childProcess, "spawn", (command: string, args: string[], options: Parameters<typeof spawn>[2]) => {
    const child = realSpawn(command, args, options);
    child.prependOnceListener("close", () => {
      child.stdout!.destroy = () => { throw new Error("pipe release failed"); };
    });
    return child;
  });
  syncBuiltinESMExports();
  try {
    const refusal = await runCommand(process.execPath, ["-e", "console.error('safe refusal'); process.exitCode = 7;"], { cwd, timeoutMs: 5000 });
    assert.deepEqual(refusal, { status: 7, stdout: "", stderr: "safe refusal\n" });
    await assert.rejects(runCommand(process.execPath, ["-e", ""], { cwd, timeoutMs: 5000 }), /pipe release failed/);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

for (const synchronous of [true, false]) test(`a ${synchronous ? "synchronous" : "callback"} failure sending the nested writer receipt preserves the watchdog error`, async (t) => {
  const error = await runCommand(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], {
    cwd, timeoutMs: 100,
  }).catch((failure: unknown) => failure);
  assert.ok(error instanceof Error);
  assert.match(error.message, /timed out after \d+ ms \(budget 100 ms\)/);
  const connected = Object.getOwnPropertyDescriptor(process, "connected");
  const send = Object.getOwnPropertyDescriptor(process, "send");
  Object.defineProperty(process, "connected", { configurable: true, value: true });
  Object.defineProperty(process, "send", { configurable: true, value: (_message: unknown, callback: (error: Error) => void) => {
    const failure = new Error("writer receipt failed");
    if (synchronous) throw failure;
    queueMicrotask(() => callback(failure));
    return true;
  } });
  t.after(() => {
    if (connected) Object.defineProperty(process, "connected", connected);
    else Reflect.deleteProperty(process, "connected");
    if (send) Object.defineProperty(process, "send", send);
    else Reflect.deleteProperty(process, "send");
  });
  await assert.rejects(reportAcceptanceCancellation(error), (failure: Error) => {
    assert.match(failure.message, /timed out after \d+ ms \(budget 100 ms\)[\s\S]*writer receipt failed/u);
    return true;
  });
});
