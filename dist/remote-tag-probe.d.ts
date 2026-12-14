/** Distinguish probe-generated diagnostics from an ordinary Git refusal. */
export declare const REMOTE_TAG_WATCHDOG_STATUS = 2;
/** Resolve the same probe module in a source checkout and an installed package. */
export declare const REMOTE_TAG_PROBE: string;
/** Ignore other supervisor output even when it exits with the watchdog status. */
export declare function remoteTagProbeDiagnostic(stdout: string): string;
/** Run Git in a separate runtime so the public release-context API can stay synchronous. */
export declare function probeRemoteTags(args: string[]): Promise<{
    status: number;
    output: string | Buffer;
}>;
//# sourceMappingURL=remote-tag-probe.d.ts.map