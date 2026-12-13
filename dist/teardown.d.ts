/** Run teardown after an asynchronous operation, preserving its original failure. */
export declare function withTeardown<T>(operation: () => Promise<T>, teardown: () => void | Promise<void>): Promise<T>;
/** Run teardown after a synchronous operation, preserving its original failure. */
export declare function withTeardownSync<T>(operation: () => T, teardown: () => void): T;
//# sourceMappingURL=teardown.d.ts.map