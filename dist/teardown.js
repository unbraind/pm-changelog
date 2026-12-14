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
//# sourceMappingURL=teardown.js.map