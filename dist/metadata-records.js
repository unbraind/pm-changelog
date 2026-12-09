/** Map an array of metadata records, refusing malformed rows at their original position. */
export function mapMetadataRecords(value, refuse, project) {
    if (!Array.isArray(value))
        return refuse();
    return value.map((entry) => {
        if (!entry || typeof entry !== "object" || Array.isArray(entry))
            return refuse();
        return project(entry);
    });
}
//# sourceMappingURL=metadata-records.js.map