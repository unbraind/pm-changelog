import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { win32 } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  collectTeardownFailures, posixWritersExited, signalProcessGroup, taskkill, taskkillError, waitForWriters, withTeardown,
} from "../src/teardown.ts";

export { taskkillError };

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

/** Keep the primary watchdog diagnostic first and record whether scratch can be released. */
class WatchdogError extends Error {
  readonly primary: string;
  readonly writersExited: boolean;
  readonly terminationFailures: readonly string[];
  readonly signal?: "SIGTERM" | "SIGINT";

  constructor(primary: string, failures: readonly string[], writersExited: boolean, signal?: "SIGTERM" | "SIGINT") {
    super([primary, ...failures, ...(writersExited ? [] : ["Writer exit could not be confirmed. Consumer scratch may still be in use."])].join("\n"));
    this.primary = primary;
    this.writersExited = writersExited;
    this.terminationFailures = failures;
    this.signal = signal;
  }

  /** Attach another shutdown failure without changing the prior exit evidence. */
  withTerminationFailures(failures: readonly string[]): WatchdogError {
    return new WatchdogError(this.primary, [...this.terminationFailures, ...failures], this.writersExited, this.signal);
  }
}

/** Format acceptance teardown errors using the runner's existing diagnostic detail. */
function terminationFailure(action: string, error: unknown): string {
  return `Termination failed (${action}): ${error instanceof Error ? error.message : String(error)}`;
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
  let outcome = error;
  const send = process.connected ? process.send?.bind(process) : undefined;
  if (send) {
    const receipt: WriterExitReceipt = {
      kind: "acceptance-writer-exit", writersExited: error.writersExited, terminationFailures: error.terminationFailures,
    };
    try {
      await new Promise<void>((resolve, reject) => {
        send(receipt, failure => { if (failure) reject(failure); else resolve(); });
      });
    } catch (failure) {
      outcome = error.withTerminationFailures([terminationFailure("IPC receipt", failure)]);
    }
  }
  if (!outcome.signal) throw outcome;
  console.error(outcome.message);
  process.exitCode = outcome.signal === "SIGTERM" ? 143 : 130;
}

/** Accept only the nested acceptance supervisor's writer exit fields. */
function isWriterExitReceipt(message: unknown): message is WriterExitReceipt {
  return typeof message === "object" && message !== null && "kind" in message && message.kind === "acceptance-writer-exit" &&
    "writersExited" in message && typeof message.writersExited === "boolean" &&
    "terminationFailures" in message && Array.isArray(message.terminationFailures) &&
    message.terminationFailures.every(failure => typeof failure === "string");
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
      try { signalProcessGroup(pid, signal); }
      catch (error) { failures.push(terminationFailure(signal, error)); }
    }

    /** Settle once and release listeners and handles, including on an unconfirmed exit. */
    function finish(error?: Error, status: number | null = null, unref = false): void {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      process.removeListener("SIGTERM", terminate);
      process.removeListener("SIGINT", interrupt);
      const failures = collectTeardownFailures([
        () => { if (unref) child.unref(); },
        () => childStdout.destroy(),
        () => childStderr.destroy(),
        () => { if (child.connected) child.disconnect(); },
      ]);
      if (error instanceof WatchdogError && failures.length) {
        reject(error.withTerminationFailures(failures.map(failure => terminationFailure("process handles", failure))));
      } else if (error) reject(error);
      else if (status === 0 && failures.length) reject(failures[0]);
      else resolve({ status, stdout: Buffer.concat(stdout).toString("utf8"), stderr: Buffer.concat(stderr).toString("utf8") });
    }

    /** Own the first failure through grace, hard termination, and a bounded exit check. */
    async function stop(primary: string, signal?: "SIGTERM" | "SIGINT"): Promise<void> {
      if (stopping || settled) return;
      stopping = true;
      clearTimeout(deadline);
      const failures: string[] = [];
      let writersExited = true;
      let childExited = true;
      if (child.pid !== undefined) {
        const pid = child.pid;
        let treeStopped = false;
        if (windows) {
          try {
            const result = taskkill(pid, 10_000);
            // A missing root is benign for the diagnostic, but says nothing about descendants.
            treeStopped = result.status === 0;
            const error = taskkillError(result);
            if (error) throw error;
          } catch (error) { failures.push(terminationFailure("taskkill", error)); }
        } else if (grace) {
          signalGroup(pid, "SIGTERM", failures);
          await delay(grace);
        }
        let hardStopPending = !windows;
        childExited = await waitForWriters(remaining => {
          if (windows) return closed && treeStopped;
          // Reserve half of the grace for confirmation if the first observation leads to a hard kill.
          const timeout = hardStopPending ? Math.max(1, Math.floor(remaining / 2)) : remaining;
          const exited = closed && posixWritersExited(pid, timeout);
          if (hardStopPending && !exited) signalGroup(pid, "SIGKILL", failures);
          hardStopPending = false;
          return exited;
          // On a busy host the end of a killed process, and the look at it, can take more than a second.
        }, 3_000);
        // The supervisor's own group can be gone while its detached operation still writes.
        writersExited = childExited && (!grace || nestedReceipt?.writersExited === true);
        if (nestedReceipt) failures.push(...nestedReceipt.terminationFailures);
      }
      finish(new WatchdogError(primary, failures, writersExited, signal), null, !childExited);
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
