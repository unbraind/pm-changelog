/** Map an array of metadata records, refusing malformed rows at their original position. */
export declare function mapMetadataRecords<T>(value: unknown, refuse: () => never, project: (row: Record<string, unknown>) => T): T[];
//# sourceMappingURL=metadata-records.d.ts.map