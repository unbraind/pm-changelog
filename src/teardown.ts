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
