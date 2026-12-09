/** Map an array of metadata records, refusing malformed rows at their original position. */
export function mapMetadataRecords<T>(
  value: unknown, refuse: () => never, project: (row: Record<string, unknown>) => T,
): T[] {
  if (!Array.isArray(value)) return refuse();
  return (value as unknown[]).map((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return refuse();
    return project(entry as Record<string, unknown>);
  });
}
