import { EXIT_CODE, PmCliError } from "@unbrained/pm-cli/sdk";
import { closeSync, constants, fstatSync, openSync, readFileSync, readSync, writeFileSync } from "node:fs";
import { withTeardownSync } from "./teardown.ts";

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
export function fileRefusal(path: string, operand: FileOperand, reason: string): PmCliError {
  const { code, option, displayPath = path, remedy, exitCode = EXIT_CODE.GENERIC_FAILURE } = operand;
  const error = new PmCliError(`${code}: ${option} ${JSON.stringify(displayPath)}: ${reason} ${remedy}`, exitCode,
    { code, flag: option, value: displayPath, required: remedy });
  return operand.createError ? operand.createError(error) : error;
}

/** Read one regular file, optionally bounded and optionally absent, then decode its contents. */
export function readCommandFile<T>(
  path: string, operand: FileOperand & {
    optional?: boolean; maxBytes?: number;
    invalid?: (error: unknown) => { reason: string; code?: string };
  }, decode: (text: string) => T,
): T | undefined {
  const limit = operand.maxBytes;
  let fd: number;
  try {
    fd = openSync(path, limit === undefined ? constants.O_RDONLY : constants.O_RDONLY | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      if (operand.optional) return undefined;
      throw fileRefusal(path, operand, "File does not exist.");
    }
    throw fileRefusal(path, operand, "Cannot read the file.");
  }
  let bytes: Buffer;
  try {
    bytes = withTeardownSync(() => {
      const type = fstatSync(fd);
      if (type.isDirectory()) throw fileRefusal(path, operand, "Cannot read the file because the path is a directory.");
      if (limit !== undefined && !type.isFile()) throw fileRefusal(path, operand, "Cannot read the file as a regular file.");
      if (limit === undefined) return readFileSync(fd);
      const buffer = Buffer.alloc(limit + 1);
      let length = 0;
      while (length < buffer.length) {
        const count = readSync(fd, buffer, length, buffer.length - length, null);
        if (count === 0) break;
        length += count;
      }
      return buffer.subarray(0, length);
    }, () => closeSync(fd));
  } catch (error) {
    if (error instanceof PmCliError) throw error;
    throw fileRefusal(path, operand, "Cannot read the file.");
  }
  if (!operand.invalid) return decode(bytes.toString("utf8"));
  try {
    if (limit !== undefined && bytes.length > limit) {
      throw new Error("File exceeds the size limit.");
    }
    const text = limit === undefined ? bytes.toString("utf8").replace(/^\uFEFF/u, "") : new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return decode(text);
  } catch (error) {
    const { reason, code = operand.code } = operand.invalid(error);
    throw fileRefusal(path, { ...operand, code }, reason);
  }
}

/** Read an existing Markdown destination or baseline. A new destination may be absent. */
export function readChangelogFile(path: string, displayPath: string = path, history = false, optional = true): string | undefined {
  return readCommandFile(path, history
    ? { option: "--history-path", code: "MISSING_CHANGELOG_HISTORY", displayPath, optional,
        remedy: "Pass --history-path with the repository-relative path of a readable changelog." }
    : { ...outputOperand("--output"), displayPath, optional }, text => text);
}

/** Provide one destination diagnostic for both Markdown and structured exports. */
export function outputOperand(option: string) {
  return { option, code: "output_file_write", remedy: `Create the parent folder and make it and the file writable, or choose another path for ${option}.` };
}

/** Write or append one output file, and name the option and the remedy when that fails. */
export function writeCommandFile(path: string, text: string, option: string, options: {
  append?: boolean; remedy?: string; displayPath?: string;
} = {}): void {
  try {
    writeFileSync(path, text, { flag: options.append ? "a" : "w" });
  } catch {
    throw fileRefusal(path, { ...outputOperand(option), ...options }, "Cannot write the file.");
  }
}
