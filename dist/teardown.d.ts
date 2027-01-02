/** Run teardown after an asynchronous operation, preserving its original failure. */
export declare function withTeardown<T>(operation: () => Promise<T>, teardown: () => void | Promise<void>): Promise<T>;
/** Run teardown after a synchronous operation, preserving its original failure. */
export declare function withTeardownSync<T>(operation: () => T, teardown: () => void): T;
/** Attempt each independent release and return its failures in order. */
export declare function collectTeardownFailures(steps: readonly (() => void)[]): unknown[];
/** Signal a POSIX group, allowing the last writer to exit before the signal arrives. */
export declare function signalProcessGroup(pid: number, signal: NodeJS.Signals): void;
/** A missing or zombie-only POSIX group has no process which can still write. */
export declare function posixWritersExited(pid: number, timeout?: number): boolean;
/** Attempt a bounded Windows process-tree kill and retain evidence of its result. */
export declare function taskkill(pid: number, timeout: number): import("node:child_process").SpawnSyncReturns<string>;
/** Classify Windows termination failures, including the benign missing-root race. */
export declare function taskkillError(result: {
    readonly error?: Error;
    readonly status: number | null;
    readonly stderr: string | null;
}): Error | undefined;
/** Poll for writer exit and pass each observation the remaining shutdown grace in milliseconds. It ends with the first exit that it sees. */
export declare function waitForWriters(exited: (remaining: number) => boolean, grace?: number): Promise<boolean>;
//# sourceMappingURL=teardown.d.ts.map