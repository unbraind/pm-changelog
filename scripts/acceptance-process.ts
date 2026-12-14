import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { win32 } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { withTeardown } from "../src/teardown.ts";

/** One stalled install/CLI operation gets five minutes; a whole acceptance run gets six such budgets. */
export const ACCEPTANCE_CHILD_BUDGET_MS = 5 * 60_000;
/** Bound the entire finite scenario matrix as well as each individual operation. */
export const ACCEPTANCE_TOTAL_BUDGET_MS = 6 * ACCEPTANCE_CHILD_BUDGET_MS;
/** Let a timed-out acceptance parent forward termination to its detached active operation. */
export const ACCEPTANCE_CLEANUP_GRACE_MS = 1_000;

/** Scale watchdog budgets for slower hardware; invalid values fail instead of disabling deadlines. */
export function scaledBudget(milliseconds: number, scale = process.env.PM_TEST_TIME_SCALE): number {
  const factor = scale === undefined ? 1 : Number(scale);
  const budget = Math.ceil(milliseconds * factor);
  if (!Number.isFinite(factor) || factor <= 0 || !Number.isSafeInteger(budget) || budget < 1 || budget > 2_147_483_647) {
    throw new Error("PM_TEST_TIME_SCALE must produce a positive finite timer budget (at most 2147483647 ms)");
  }
  return budget;
}

/** Captured command outcome; callers retain their own expected-exit-status assertions. */
export interface CommandResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

/** An explicit command deadline and optional grace period for a nested acceptance supervisor. */
interface CommandOptions {
  readonly cwd: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly timeoutMs: number;
  readonly terminationGraceMs?: number;
}

/** Platform facts are injected so launcher selection can be tested without Windows. */
interface CommandHost {
  readonly platform: NodeJS.Platform;
  readonly execPath: string;
  readonly npmExecPath?: string;
  readonly exists: (path: string) => boolean;
}

/** Exact spawn arguments; the shell fallback is restricted to quoted, non-interpolating values. */
interface CommandSelection {
  readonly command: string;
  readonly args: string[];
  readonly shell: boolean;
}

/** Prefer npm/npx JavaScript entries on Windows; preserve direct spawning on other platforms. */
export function selectCommand(command: string, args: string[], host: CommandHost): CommandSelection {
  const name = win32.basename(command).match(/^(npm|npx)(?:\.cmd|\.bat)?$/i)?.[1].toLowerCase();
  if (host.platform !== "win32" || name === undefined) return { command, args, shell: false };
  const entries = [
    ...(host.npmExecPath && /\.[cm]?js$/i.test(host.npmExecPath)
      ? [name === "npm" ? host.npmExecPath : win32.join(win32.dirname(host.npmExecPath), "npx-cli.js")] : []),
    win32.join(win32.dirname(host.execPath), "node_modules", "npm", "bin", `${name}-cli.js`),
  ];
  const entry = entries.find(host.exists);
  if (entry !== undefined) return { command: host.execPath, args: [entry, ...args], shell: false };

  // Only our fixed npm/npx invocation may use cmd.exe. Reject expansion/control
  // characters instead of attempting to make arbitrary input safe for a shell.
  const quoted = [command, ...args].map(value => {
    if (/["%!^&|<>\r\n]/.test(value)) throw new Error("Unsafe Windows npm shell fallback argument");
    return `"${value.replace(/(\\+)$/g, "$1$1")}"`;
  });
  return { command: quoted[0], args: quoted.slice(1), shell: true };
}

/** Classify taskkill failures without hiding real cleanup errors behind a timeout. */
export function taskkillError(result: { readonly error?: Error; readonly status: number | null; readonly stderr: string | null }): Error | undefined {
  if (result.error) return result.error;
  if (result.status === 0) return undefined;
  const stderr = (result.stderr ?? "").trim();
  // A root that exited between the deadline and taskkill needs no second kill;
  // retain the original timeout. Other statuses/messages must expose failed cleanup.
  if (result.status === 128 && /not found|not exist|no running instance/i.test(stderr)) return undefined;
  return new Error(`taskkill failed with status ${String(result.status)}: ${stderr}`);
}

/** Capture diagnostics from a command that closed with an unsuccessful status. */
class CommandExitError extends Error implements CommandResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;

  constructor(result: CommandResult) {
    super(`Packed command failed with status ${result.status}`);
    this.status = result.status;
    this.stdout = result.stdout;
    this.stderr = result.stderr;
  }
}

/** Return successful output or tag the completed command's exit diagnostics. */
export function commandOutput(result: CommandResult): string {
  if (result.status !== 0) throw new CommandExitError(result);
  return result.stdout;
}

/** Check a completed command's refusal while propagating watchdog and launch failures unchanged. */
export async function expectCommandRefusal(operation: () => Promise<unknown>, diagnostic: RegExp): Promise<void> {
  await assert.rejects(operation, (error: unknown) => {
    if (!(error instanceof CommandExitError) || error.status === null) throw error;
    assert.match(error.stderr, diagnostic);
    return true;
  });
}

/** Bound the wait for writer exit even after a termination request fails. */
const WRITER_EXIT_BUDGET_MS = 750;

/** Keep the primary watchdog diagnostic first and record whether scratch can be released. */
class WatchdogError extends Error {
  readonly writersExited: boolean;
  readonly terminationFailures: readonly string[];
  readonly signal?: "SIGTERM" | "SIGINT";

  constructor(primary: string, failures: string[], writersExited: boolean, signal?: "SIGTERM" | "SIGINT") {
    super([primary, ...failures, ...(writersExited ? [] : ["Writer exit could not be confirmed. Consumer scratch may still be in use."])].join("\n"));
    this.writersExited = writersExited;
    this.terminationFailures = failures;
    this.signal = signal;
  }
}

/** Remove owned scratch once the operation settles and its writer lifetime is known. */
export async function withAcceptanceTeardown<T>(operation: () => Promise<T>, teardown: () => void): Promise<T> {
  let canRelease = true;
  return withTeardown(async () => {
    try { return await operation(); }
    catch (error) {
      if (error instanceof WatchdogError) canRelease = error.writersExited;
      throw error;
    }
  }, () => { if (canRelease) teardown(); });
}

/** Forward writer exit evidence to the outer watchdog without mixing it with stdout or stderr. */
interface WriterExitReceipt {
  readonly kind: "acceptance-writer-exit";
  readonly writersExited: boolean;
  readonly terminationFailures: readonly string[];
}

/** Report cancellation after the consumer has unwound its scratch scopes. */
export async function reportAcceptanceCancellation(error: unknown): Promise<void> {
  if (!(error instanceof WatchdogError)) throw error;
  const send = process.connected ? process.send?.bind(process) : undefined;
  if (send) {
    const receipt: WriterExitReceipt = {
      kind: "acceptance-writer-exit", writersExited: error.writersExited, terminationFailures: error.terminationFailures,
    };
    await new Promise<void>(resolve => { send(receipt, () => resolve()); });
  }
  if (!error.signal) throw error;
  console.error(error.message);
  process.exitCode = error.signal === "SIGTERM" ? 143 : 130;
}

/** Accept only the nested acceptance supervisor's writer exit fields. */
function isWriterExitReceipt(message: unknown): message is WriterExitReceipt {
  return typeof message === "object" && message !== null && "kind" in message && message.kind === "acceptance-writer-exit" &&
    "writersExited" in message && typeof message.writersExited === "boolean" &&
    "terminationFailures" in message && Array.isArray(message.terminationFailures) &&
    message.terminationFailures.every(failure => typeof failure === "string");
}

/** A POSIX group with only zombies left has no process which can still write. */
function posixWritersExited(pid: number): boolean {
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

/**
 * Capture a command with a bounded output buffer and a deadline that kills its process tree.
 * POSIX children own a process group, including npm/Bun grandchildren. Windows uses taskkill /T.
 * A nested supervisor may get SIGTERM first so it can stop its own detached operation.
 */
export function runCommand(command: string, args: string[], options: CommandOptions): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    scaledBudget(options.timeoutMs, "1");
    const started = performance.now();
    const windows = process.platform === "win32";
    const grace = windows ? 0 : options.terminationGraceMs;
    const selected = selectCommand(command, args, {
      platform: process.platform, execPath: process.execPath,
      npmExecPath: (options.env ?? process.env).npm_execpath, exists: existsSync,
    });
    const child = spawn(selected.command, selected.args, {
      cwd: options.cwd, env: options.env, detached: !windows,
      stdio: ["ignore", "pipe", "pipe", grace ? "ipc" : "ignore"], windowsHide: true, shell: selected.shell,
    });
    const childStdout = child.stdout!, childStderr = child.stderr!;
    const stdout: Buffer[] = [], stderr: Buffer[] = [];
    let nestedReceipt: WriterExitReceipt | undefined;
    if (grace) child.on("message", message => { if (isWriterExitReceipt(message)) nestedReceipt = message; });
    let bytes = 0;
    let closed = false;
    let stopping = false;
    let settled = false;
    const deadline = setTimeout(() => {
      void stop(`${command} ${args.join(" ")} timed out after ${Math.round(performance.now() - started)} ms (budget ${options.timeoutMs} ms)`);
    }, options.timeoutMs);

    /** Attempt a group signal and keep a refusal alongside the primary failure. */
    function signalGroup(pid: number, signal: "SIGTERM" | "SIGKILL", failures: string[]): void {
      try { process.kill(-pid, signal); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
          failures.push(`Termination failed (${signal}): ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }

    /** Wait for pipe closure and for the process group or Windows tree to stop writing. */
    async function waitForWriters(pid: number, treeStopped: boolean): Promise<boolean> {
      const limit = performance.now() + WRITER_EXIT_BUDGET_MS;
      do {
        if (closed && (windows ? treeStopped : posixWritersExited(pid))) return true;
        await delay(25);
      } while (performance.now() < limit);
      return false;
    }

    /** Settle once and release listeners and handles, including on an unconfirmed exit. */
    function finish(error?: Error, status: number | null = null): void {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      process.removeListener("SIGTERM", terminate);
      process.removeListener("SIGINT", interrupt);
      childStdout.destroy();
      childStderr.destroy();
      if (child.connected) child.disconnect();
      if (error) reject(error);
      else resolve({ status, stdout: Buffer.concat(stdout).toString("utf8"), stderr: Buffer.concat(stderr).toString("utf8") });
    }

    /** Own the first failure through grace, hard termination, and a bounded exit check. */
    async function stop(primary: string, signal?: "SIGTERM" | "SIGINT"): Promise<void> {
      if (stopping || settled) return;
      stopping = true;
      clearTimeout(deadline);
      const failures: string[] = [];
      let writersExited = true;
      if (child.pid !== undefined) {
        const pid = child.pid;
        let treeStopped = false;
        if (windows) {
          const result = spawnSync("taskkill", ["/T", "/F", "/PID", String(pid)], { windowsHide: true, timeout: 10_000, killSignal: "SIGKILL", encoding: "utf8" });
          const error = taskkillError(result);
          if (error) failures.push(`Termination failed (taskkill): ${error.message}`);
          // A missing root is benign for the diagnostic, but says nothing about descendants.
          treeStopped = result.status === 0;
        } else {
          if (grace) {
            signalGroup(pid, "SIGTERM", failures);
            await delay(grace);
          }
          if (!closed || !posixWritersExited(pid)) signalGroup(pid, "SIGKILL", failures);
        }
        const childExited = await waitForWriters(pid, treeStopped);
        // The supervisor's own group can be gone while its detached operation still writes.
        writersExited = childExited && (!grace || nestedReceipt?.writersExited === true);
        if (nestedReceipt) failures.push(...nestedReceipt.terminationFailures);
        if (!childExited) child.unref();
      }
      finish(new WatchdogError(primary, failures, writersExited, signal));
    }

    /** Preserve conventional signal exits through the same cleanup used by deadlines. */
    function terminate(): void { void stop(`${command} cancelled by SIGTERM`, "SIGTERM"); }
    /** Interactive cancellation shares the watchdog's settlement and scratch rules. */
    function interrupt(): void { void stop(`${command} cancelled by SIGINT`, "SIGINT"); }
    process.on("SIGTERM", terminate);
    process.on("SIGINT", interrupt);

    /** Drain after failure without retaining more data or replacing the first diagnostic. */
    function capture(chunk: Buffer, target: Buffer[]): void {
      if (stopping) return;
      bytes += chunk.length;
      if (bytes > 64 * 1024 * 1024) void stop(`${command} exceeded the 64 MiB acceptance output budget`);
      else target.push(chunk);
    }
    childStdout.on("data", (chunk: Buffer) => capture(chunk, stdout));
    childStderr.on("data", (chunk: Buffer) => capture(chunk, stderr));
    child.once("error", error => { if (!stopping) finish(error); });
    child.once("close", status => {
      closed = true;
      if (!stopping) finish(undefined, status);
    });
  });
}
