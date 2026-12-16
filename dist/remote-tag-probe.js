import { spawn } from "node:child_process";
import { collectTeardownFailures, posixWritersExited, signalProcessGroup, taskkill, taskkillError, waitForWriters, } from "./teardown.js";
/** Git's deadline and stdout limit apply before any shutdown grace. */
const DEADLINE_MS = 5_000;
/** Accept at most one mebibyte of tag refs. */
const OUTPUT_BYTES = 1024 * 1024;
/** Distinguish probe-generated diagnostics from an ordinary Git refusal. */
export const REMOTE_TAG_WATCHDOG_STATUS = 2;
/** Resolve the same probe module in a source checkout and an installed package. */
export const REMOTE_TAG_PROBE = `
  import { probeRemoteTags } from ${JSON.stringify(import.meta.url)};
  const { status, output } = await probeRemoteTags(process.argv.slice(1));
  process.stdout.write(output, () => process.exit(status));
`;
/** Admit only the watchdog protocol's fixed vocabulary, numeric values and errno codes. */
const DIAGNOSTIC = /^(?:Git timed out after \d{1,8} ms \(budget 5000 ms\)|Git exceeded the 1 MiB output budget)\.(?: Termination failed \((?:SIGKILL|taskkill|stdout)\): (?:EACCES|EPERM|ENOENT|ESRCH|ETIMEDOUT|unknown error|status -?\d{1,10}|no exit status)\.)*(?: Transport exit could not be confirmed\.)?$/u;
/** Ignore other supervisor output even when it exits with the watchdog status. */
export function remoteTagProbeDiagnostic(stdout) {
    const [detail] = DIAGNOSTIC.exec(stdout) ?? [];
    return detail ? ` ${detail}` : "";
}
/** Use a fixed set of errno names and never include a message, path or command. */
function safeErrno(error) {
    const code = error?.code;
    return ["EACCES", "EPERM", "ENOENT", "ESRCH", "ETIMEDOUT"].find(known => known === code) ?? "unknown error";
}
/** Run Git in a separate runtime so the public release-context API can stay synchronous. */
export function probeRemoteTags(args) {
    return new Promise(resolve => {
        const started = performance.now();
        const windows = process.platform === "win32";
        const git = spawn("git", args, { detached: !windows, stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
        const chunks = [];
        const failures = [];
        let bytes = 0;
        let closed = false;
        let stopping = false;
        const timer = setTimeout(() => {
            void stop(`Git timed out after ${Math.round(performance.now() - started)} ms (budget ${DEADLINE_MS} ms).`);
        }, DEADLINE_MS);
        /** Keep the watchdog outcome first and verify exit even after a refused signal. */
        async function stop(primary) {
            stopping = true;
            clearTimeout(timer);
            const pid = git.pid;
            let exited = true;
            if (pid !== undefined) {
                let treeStopped = false;
                if (windows) {
                    for (const error of collectTeardownFailures([() => {
                            const result = taskkill(pid, 2_000);
                            treeStopped = result.status === 0;
                            if (taskkillError(result)) {
                                const reason = result.error ? safeErrno(result.error) : result.status === null ? "no exit status" : `status ${result.status}`;
                                failures.push(`Termination failed (taskkill): ${reason}.`);
                            }
                        }]))
                        failures.push(`Termination failed (taskkill): ${safeErrno(error)}.`);
                }
                for (const error of collectTeardownFailures([() => {
                        if (!windows)
                            signalProcessGroup(pid, "SIGKILL");
                        else if (!treeStopped && !closed && !git.kill("SIGKILL")) {
                            throw Object.assign(new Error(), { code: "ESRCH" });
                        }
                    }]))
                    failures.push(`Termination failed (SIGKILL): ${safeErrno(error)}.`);
                // A Windows root-only fallback cannot establish whether its descendants stopped.
                exited = await waitForWriters(remaining => closed && (windows ? treeStopped : posixWritersExited(pid, remaining)));
            }
            for (const error of collectTeardownFailures([() => git.stdout.destroy()])) {
                failures.push(`Termination failed (stdout): ${safeErrno(error)}.`);
            }
            if (!exited)
                failures.push("Transport exit could not be confirmed.");
            resolve({ status: REMOTE_TAG_WATCHDOG_STATUS, output: [primary, ...failures].join(" ") });
        }
        git.stdout.on("data", (chunk) => {
            if (stopping)
                return;
            bytes += chunk.length;
            if (bytes > OUTPUT_BYTES)
                void stop("Git exceeded the 1 MiB output budget.");
            else
                chunks.push(chunk);
        });
        // A spawn error is followed by close with a failed status. A fallback kill
        // can also emit an error while the watchdog owns the outcome.
        git.on("error", error => {
            if (stopping)
                failures.push(`Termination failed (SIGKILL): ${safeErrno(error)}.`);
        });
        git.once("close", status => {
            closed = true;
            if (stopping)
                return;
            clearTimeout(timer);
            resolve(status === 0 ? { status: 0, output: Buffer.concat(chunks) } : { status: 1, output: "" });
        });
    });
}
//# sourceMappingURL=remote-tag-probe.js.map