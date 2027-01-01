import { normalizeReleaseKey } from "./release-context.ts";
import { EXIT_CODE, PmCliError, quotePosixCommandArg } from "@unbrained/pm-cli/sdk";
import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileRefusal, outputOperand, readCommandFile } from "./command-files.ts";
import type { GenerateChangelogOptions } from "./types.ts";

const MAX_BYTES = 1024 * 1024;
const MAX_CHANGES = 2000;
const ROW_KEYS = new Set(["title", "id", "prNumber", "url", "mergedAt", "release", "commit", "selection"]);

type ChangeReceiptErrorCode = "change_receipts_invalid" | "change_receipts_duplicate" | "change_receipts_conflict"
  | "change_receipts_window" | "change_receipts_git" | "change_receipts_write";

/** Stable refusal shared by the SDK, standalone CLI and hosted commands. */
export class ChangeReceiptError extends PmCliError {
  /** Matches the refusal code emitted by both command surfaces. */
  declare readonly code: ChangeReceiptErrorCode;

  /** Keep the SDK error type and the command's file context when supplied. */
  constructor(code: ChangeReceiptErrorCode, message: string, file?: PmCliError) {
    super(file?.message ?? `${code}: ${message}`, EXIT_CODE.USAGE, file?.context ?? { code });
  }
}

/** Submit an asserted dependency change under a release key; commit is informational. */
export interface ChangeReceipt {
  title: string;
  mergedAt: string;
  release: string;
  id?: string;
  prNumber?: number;
  url?: string;
  commit?: string;
  /** Assert selection by Git reachability. Omit for a timestamp-selected row. */
  selection?: "git-range";
}

/** Rows are in dependency note display order within each release. */
export interface ChangeReceiptDocument {
  schemaVersion: 1;
  changes: ChangeReceipt[];
}

/** Scope a linked PR, local PR number, or opaque ID to its normalized release. */
export function changeIdentity(change: Pick<ChangeReceipt, "release" | "id" | "prNumber" | "url">): string {
  const identity = change.id === undefined ? change.url ?? `pr:${change.prNumber}` : `id:${change.id}`;
  return `${normalizeReleaseKey(change.release)}\0${identity}`;
}

/** Apply the shared receipt flag rules before reading an input or writing an export. */
export function assertReceiptOptions(input: unknown, output: string | undefined,
  options: Pick<GenerateChangelogOptions, "dependencyUpdates" | "releaseWindows" | "suppressedPendingRelease">
    & { groupBy?: string; check?: boolean; allReleaseTags?: boolean; limit?: unknown; sinceVersion?: unknown }): void {
  if (input !== undefined && options.dependencyUpdates === false) {
    throw new ChangeReceiptError("change_receipts_invalid", "Receipt input cannot be combined with --no-dependency-updates.");
  }
  if (output !== undefined) {
    if (input !== undefined) throw new ChangeReceiptError("change_receipts_invalid", "Choose either receipt input or receipt export.");
    if (options.check) throw new ChangeReceiptError("change_receipts_invalid", "Receipt export cannot be combined with a read-only check.");
    if (options.allReleaseTags || options.limit !== undefined || options.sinceVersion !== undefined
      || (options.releaseWindows?.length ?? 0) > 1 || (options.releaseWindows?.length === 0 && options.suppressedPendingRelease)) {
      throw new ChangeReceiptError("change_receipts_window", "Receipt export requires a single version window.");
    }
  }
  if ((input !== undefined || output !== undefined) && options.groupBy && options.groupBy !== "version") {
    throw new ChangeReceiptError("change_receipts_window", "Change receipts require version grouping.");
  }
}

/** Keep URL text canonical and reusable as both the identity and link target. */
function isReceiptUrl(value: unknown): boolean {
  if (typeof value !== "string" || value.length > 1024 || /[?(#]/u.test(value)) return false;
  const url = URL.parse(value);
  return Boolean(url && (url.protocol === "https:" || url.protocol === "http:")
    && !url.username && !url.password && url.href === value);
}

/** Match a short identifier or a full UTC timestamp without accepting Date normalization. */
function validTimestamp(value: unknown): boolean {
  return typeof value === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(value)
    && Number.isFinite(Date.parse(value))
    && new Date(value).toISOString() === value.replace(/(?<=:\d\d)Z$/, ".000Z");
}

/** Schema fields must be JSON objects, with no inherited fields. */
function record(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype);
}

/** Validate one bounded row before it can enter the dependency renderer. */
function validChange(row: unknown): row is ChangeReceipt {
  if (!record(row) || Object.keys(row).some(key => !ROW_KEYS.has(key))) return false;
  const { title, id, prNumber, url, release, mergedAt, commit, selection } = row;
  if (selection !== undefined && selection !== "git-range") return false;
  if (typeof title !== "string" || title.length > 1024 || !title.trim() || /<[a-z!/?]|[\p{Cc}\p{Bidi_Control}\p{Cs}\p{Zl}\p{Zp}]/iu.test(title)) return false;
  if (typeof release !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9.+-]{0,127}$/.test(release) || !validTimestamp(mergedAt)) return false;
  if (commit !== undefined && (typeof commit !== "string" || !/^[0-9a-f]{7,64}$/i.test(commit))) return false;
  if (id !== undefined) return typeof id === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,191}$/.test(id)
    && prNumber === undefined && url === undefined;
  return typeof prNumber === "number" && Number.isSafeInteger(prNumber) && prNumber > 0 && (url === undefined || isReceiptUrl(url));
}

/** Validate a closed schema and unique identities before any records are selected. */
export function validateChangeReceipts(value: unknown): ChangeReceiptDocument {
  if (!record(value) || Object.keys(value).length !== 2 || value.schemaVersion !== 1
    || !Array.isArray(value.changes) || value.changes.length > MAX_CHANGES) {
    throw new ChangeReceiptError("change_receipts_invalid", "Expected a schemaVersion 1 document with at most 2,000 changes.");
  }
  const seen = new Map<string, string>();
  for (const [index, row] of value.changes.entries()) {
    if (!validChange(row)) throw new ChangeReceiptError("change_receipts_invalid", `Invalid change at row ${index + 1}.`);
    const identity = changeIdentity(row);
    const previous = seen.get(identity);
    if (previous !== undefined) {
      const code = previous === row.title ? "change_receipts_duplicate" : "change_receipts_conflict";
      throw new ChangeReceiptError(code, `Repeated change identity at row ${index + 1}.`);
    }
    seen.set(identity, row.title);
  }
  return value as unknown as ChangeReceiptDocument;
}

/** Attach a file diagnostic without changing the receipt SDK's error type. */
function receiptFileError(error: PmCliError): ChangeReceiptError {
  return new ChangeReceiptError(error.code as ChangeReceiptErrorCode, error.message, error);
}

/** Read at most one byte beyond the limit; reject non-files before reading. */
export function readChangeReceipts(path: string): ChangeReceiptDocument {
  return readCommandFile(path, {
    option: "--change-receipts",
    code: "change_receipts_invalid",
    exitCode: EXIT_CODE.USAGE,
    maxBytes: MAX_BYTES,
    createError: receiptFileError,
    remedy: `From the source Git checkout, run pm changelog generate --export-change-receipts ${quotePosixCommandArg(path)} for the intended release window, then supply that file.`,
    invalid: error => error instanceof ChangeReceiptError
      ? { code: error.code, reason: error.message.slice(error.code.length + 2) }
      : { reason: "Expected a readable UTF-8 JSON file of at most 1 MiB." },
  }, text => validateChangeReceipts(JSON.parse(text)))!;
}

/** Publish a complete document with a same-filesystem atomic replacement. */
export function writeChangeReceipts(path: string, document: ChangeReceiptDocument): void {
  const json = JSON.stringify(validateChangeReceipts(document), null, 2) + "\n";
  if (Buffer.byteLength(json) > MAX_BYTES) throw new ChangeReceiptError("change_receipts_invalid", "The receipt exceeds 1 MiB.");
  try {
    const output = resolve(path);
    const scratch = mkdtempSync(join(dirname(output), ".change-receipts-"));
    try {
      const staged = join(scratch, "receipts.json");
      writeFileSync(staged, json);
      renameSync(staged, output);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  } catch {
    throw fileRefusal(path, {
      ...outputOperand("--export-change-receipts"), code: "change_receipts_write", exitCode: EXIT_CODE.USAGE, createError: receiptFileError,
    }, "Cannot write the file.");
  }
}
