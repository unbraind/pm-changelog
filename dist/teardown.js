import { spawnSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
/** Run teardown after an asynchronous operation, preserving its original failure. */
export async function withTeardown(operation, teardown) {
    let result;
    try {
        result = await operation();
    }
    catch (error) {
        try {
            await teardown();
        }
        catch { /* The original failure takes precedence. */ }
        throw error;
    }
    await teardown();
    return result;
}
/** Run teardown after a synchronous operation, preserving its original failure. */
export function withTeardownSync(operation, teardown) {
    let result;
    try {
        result = operation();
    }
    catch (error) {
        try {
            teardown();
        }
        catch { /* The original failure takes precedence. */ }
        throw error;
    }
    teardown();
    return result;
}
/** Attempt each independent release and return its failures in order. */
export function collectTeardownFailures(steps) {
    const failures = [];
    for (const step of steps) {
        try {
            step();
        }
        catch (error) {
            failures.push(error);
        }
    }
    return failures;
}
/** Signal a POSIX group, allowing the last writer to exit before the signal arrives. */
export function signalProcessGroup(pid, signal) {
    try {
        process.kill(-pid, signal);
    }
    catch (error) {
        if (error.code !== "ESRCH")
            throw error;
    }
}
/** Treat only ESRCH as proof that a POSIX group is gone. */
function posixGroupGone(pid) {
    try {
        process.kill(-pid, 0);
        return false;
    }
    catch (error) {
        return error.code === "ESRCH";
    }
}
/** A missing or zombie-only POSIX group has no process which can still write. */
export function posixWritersExited(pid, timeout = 100) {
    if (posixGroupGone(pid))
        return true;
    const { status, stdout } = spawnSync("ps", ["-ax", "-o", "pgid=", "-o", "stat="], {
        encoding: "utf8", timeout, killSignal: "SIGKILL",
    });
    // The group may have disappeared while the snapshot was blocked.
    if (status !== 0)
        return posixGroupGone(pid);
    return !stdout.split("\n").some(row => {
        const [group, state] = row.trim().split(/\s+/);
        return group === String(pid) && !state?.startsWith("Z");
    });
}
/** Attempt a bounded Windows process-tree kill and retain evidence of its result. */
export function taskkill(pid, timeout) {
    return spawnSync("taskkill", ["/T", "/F", "/PID", String(pid)], {
        encoding: "utf8", timeout, killSignal: "SIGKILL", windowsHide: true,
    });
}
/** Classify Windows termination failures, including the benign missing-root race. */
export function taskkillError(result) {
    if (result.error)
        return result.error;
    if (result.status === 0)
        return undefined;
    const stderr = (result.stderr ?? "").trim();
    if (result.status === 128 && /not found|not exist|no running instance/i.test(stderr))
        return undefined;
    return new Error(`taskkill failed with status ${String(result.status)}: ${stderr}`);
}
/** Poll for writer exit and pass each observation the remaining shutdown grace in milliseconds. It ends with the first exit that it sees. */
export async function waitForWriters(exited, grace = 750) {
    let remaining = grace;
    const limit = performance.now() + remaining;
    do {
        if (exited(remaining))
            return true;
        await delay(Math.max(0, Math.min(25, limit - performance.now())));
        remaining = Math.floor(limit - performance.now());
    } while (remaining > 0);
    return false;
}
//# sourceMappingURL=teardown.js.map