import { EXIT_CODE, PmCliError } from "@unbrained/pm-cli/sdk";
import {
  accessSync, chmodSync, closeSync, constants, fstatSync, mkdtempSync, openSync, readFileSync,
  readSync, realpathSync, renameSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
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
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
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
      if (!fstatSync(fd).isFile()) throw new Error("A regular file is required.");
      if (operand.maxBytes === undefined) return readFileSync(fd);
      const buffer = Buffer.alloc(operand.maxBytes + 1);
      let length = 0;
      while (length < buffer.length) {
        const count = readSync(fd, buffer, length, buffer.length - length, null);
        if (count === 0) break;
        length += count;
      }
      return buffer.subarray(0, length);
    }, () => closeSync(fd));
  } catch {
    throw fileRefusal(path, operand, "Cannot read the file as a regular file.");
  }
  if (!operand.invalid) return decode(bytes.toString("utf8"));
  try {
    if (operand.maxBytes !== undefined && bytes.length > operand.maxBytes) {
      throw new Error("File exceeds the size limit.");
    }
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: operand.maxBytes === undefined }).decode(bytes);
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
function outputOperand(option: string) {
  return { option, code: "output_file_write", remedy: `Create the parent folder and make it and the file writable, or choose another path for ${option}.` };
}

/** Stage output beside its destination and publish it with one rename. */
export function writeCommandFile(path: string, text: string, option: string, options: {
  code?: string; exitCode?: number; append?: boolean; remedy?: string; createError?: FileOperand["createError"];
} = {}): void {
  const operand = { ...outputOperand(option), ...options };
  try {
    let output = resolve(path);
    let mode: number | undefined;
    const existing = statSync(output, { throwIfNoEntry: false });
    if (existing) {
      if (!existing.isFile()) throw new Error("A regular file is required.");
      accessSync(output, constants.W_OK);
      output = realpathSync(output);
      mode = existing.mode & 0o777;
    }
    const scratch = mkdtempSync(join(dirname(output), ".pm-changelog-"));
    withTeardownSync(() => {
      const staged = join(scratch, "output");
      const content = options.append && existing ? Buffer.concat([readFileSync(output), Buffer.from(text)]) : text;
      writeFileSync(staged, content);
      if (mode !== undefined) chmodSync(staged, mode);
      renameSync(staged, output);
    }, () => rmSync(scratch, { recursive: true, force: true }));
  } catch {
    throw fileRefusal(path, operand, "Cannot write the file.");
  }
}
