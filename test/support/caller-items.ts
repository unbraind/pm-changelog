/** Shared builders for caller-supplied item records in the piped JSON shape. */

/**
 * Build one closed item record exactly as a consumer pipes it to `--stdin`
 * or `--input`, with its completion clocked before the release tag.
 * @param createdTime - Fixture creation timestamp written into the record.
 */
export function callerItemRecord(
  createdTime: string, id: string, title: string, completedAt: string, release?: string,
): Record<string, unknown> {
  return {
    id, title, status: "closed", type: "Task", priority: "2",
    created_at: createdTime, updated_at: completedAt, completed_at: completedAt,
    closed_at: completedAt, close_reason: "Implemented", ...(release && { release }),
  };
}
