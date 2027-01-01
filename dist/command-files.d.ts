import { PmCliError } from "@unbrained/pm-cli/sdk";
interface FileOperand {
    option: string;
    code: string;
    remedy: string;
    exitCode?: number;
    createError?: (error: PmCliError) => PmCliError;
    /** Spelling to report when the actual file is resolved against another directory. */
    displayPath?: string;
}
/** Carry the same diagnostic text and recovery fields through both command transports. */
export declare function fileRefusal(path: string, operand: FileOperand, reason: string): PmCliError;
/** Read one regular file, optionally bounded and optionally absent, then decode its contents. */
export declare function readCommandFile<T>(path: string, operand: FileOperand & {
    optional?: boolean;
    maxBytes?: number;
    invalid?: (error: unknown) => {
        reason: string;
        code?: string;
    };
}, decode: (text: string) => T): T | undefined;
/** Read an existing Markdown destination or baseline. A new destination may be absent. */
export declare function readChangelogFile(path: string, displayPath?: string, history?: boolean, optional?: boolean): string | undefined;
/** Stage output beside its destination and publish it with one rename.
 * Workflow files retain OS append semantics so concurrent producers can share them. */
export declare function writeCommandFile(path: string, text: string, option: string, options?: {
    code?: string;
    exitCode?: number;
    append?: boolean;
    remedy?: string;
    createError?: FileOperand["createError"];
    replaceLink?: boolean;
    displayPath?: string;
}): void;
export {};
//# sourceMappingURL=command-files.d.ts.map