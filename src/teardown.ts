import { spawnSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";

/** Run teardown after an asynchronous operation, preserving its original failure. */
export async function withTeardown<T>(operation: () => Promise<T>, teardown: () => void | Promise<void>): Promise<T> {
  let result: T;
  try { result = await operation(); }
  catch (error) {
    try { await teardown(); }
    catch { /* The original failure takes precedence. */ }
    throw error;
  }
  await teardown();
  return result;
}

/** Run teardown after a synchronous operation, preserving its original failure. */
export function withTeardownSync<T>(operation: () => T, teardown: () => void): T {
  let result: T;
  try { result = operation(); }
  catch (error) {
    try { teardown(); }
    catch { /* The original failure takes precedence. */ }
    throw error;
  }
  teardown();
  return result;
}

/** Attempt each independent release and return its failures in order. */
export function collectTeardownFailures(steps: readonly (() => void)[]): unknown[] {
  const failures: unknown[] = [];
  for (const step of steps) {
    try { step(); }
    catch (error) { failures.push(error); }
  }
  return failures;
}

/** Signal a POSIX group, allowing the last writer to exit before the signal arrives. */
export function signalProcessGroup(pid: number, signal: NodeJS.Signals): void {
  try { process.kill(-pid, signal); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
}

/** A POSIX group with only zombies left has no process which can still write. */
export function posixWritersExited(pid: number): boolean {
  try { process.kill(-pid, 0); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") return true; }
  const { status, stdout } = spawnSync("ps", ["-ax", "-o", "pgid=", "-o", "stat="], {
    encoding: "utf8", timeout: 100, killSignal: "SIGKILL",
  });
  return status === 0 && !stdout.split("\n").some(row => {
    const [group, state] = row.trim().split(/\s+/);
    return group === String(pid) && !state?.startsWith("Z");
  });
}

/** Attempt a bounded Windows process-tree kill and retain evidence of its result. */
export function taskkill(pid: number, timeout: number) {
  return spawnSync("taskkill", ["/T", "/F", "/PID", String(pid)], {
    encoding: "utf8", timeout, killSignal: "SIGKILL", windowsHide: true,
  });
}

/** Classify Windows termination failures, including the benign missing-root race. */
export function taskkillError(result: { readonly error?: Error; readonly status: number | null; readonly stderr: string | null }): Error | undefined {
  if (result.error) return result.error;
  if (result.status === 0) return undefined;
  const stderr = (result.stderr ?? "").trim();
  if (result.status === 128 && /not found|not exist|no running instance/i.test(stderr)) return undefined;
  return new Error(`taskkill failed with status ${String(result.status)}: ${stderr}`);
}

/** Poll for writer exit under the same bounded grace period used by both watchdogs. */
export async function waitForWriters(exited: () => boolean): Promise<boolean> {
  const limit = performance.now() + 750;
  do {
    if (exited()) return true;
    await delay(25);
  } while (performance.now() < limit);
  return false;
}
