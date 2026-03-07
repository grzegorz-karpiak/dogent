import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  fsyncSync,
  linkSync,
  lstatSync,
  openSync,
  readdirSync,
  rmSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import type { Diagnostic } from "../core/diagnostics.js";
import { normalizeProjectPath } from "../core/paths.js";
import { BACKUP_DIR } from "./backup.js";
import {
  ensureDirectorySafe,
  readFileSafe,
  resolveContainedPath,
  resolveRoot,
  writeFileAtomicSafe,
  type FsResult,
} from "./fs-safe.js";

export const TRANSACTION_STATES = ["prepared", "applying", "committed"] as const;
export type TransactionState = (typeof TRANSACTION_STATES)[number];

export const TRANSACTIONS_DIR = ".dogent/transactions";

export const TRANSACTION_DIAGNOSTIC_CODES = [
  "TRANSACTION_INVALID",
  "TRANSACTION_CONFLICT",
  "TRANSACTION_IO_ERROR",
  "WORKFLOW_INPUT_CHANGED_DURING_OPERATION",
] as const;

export type TransactionDiagnosticCode = (typeof TRANSACTION_DIAGNOSTIC_CODES)[number];

export interface JournalEntry {
  path: string;
  oldExisted: boolean;
  oldHash: string | null;
  stagedPath: string | null;
  stagedHash: string | null;
  backupPath: string | null;
  backupHash: string | null;
}

export interface TransactionJournal {
  schemaVersion: 1;
  transactionId: string;
  command: string;
  createdAt: string;
  state: TransactionState;
  targets: JournalEntry[];
}

export interface TransactionTarget {
  path: string;
  /** UTF-8/string or raw bytes to write; `null` deletes an existing file. */
  content: string | Uint8Array | null;
}

export interface CapturedFileState {
  path: string;
  existed: boolean;
  sha256: string | null;
}

export interface StageTransactionOptions {
  command: string;
  targets: TransactionTarget[];
  readOnlyPaths?: string[];
  transactionId?: string;
  now?: () => number;
}

export interface TransactionHandle {
  rootReal: string;
  transactionId: string;
  transactionDir: string;
  journal: TransactionJournal;
  readOnlyInputs: CapturedFileState[];
}

export interface ApplyHooks {
  afterReplace?: (index: number, relativePath: string) => void;
  beforeCommit?: () => void;
}

export interface ApplyTransactionOptions {
  hooks?: ApplyHooks;
}

export interface ApplyResult {
  transactionId: string;
  committed: true;
}

export interface RecoveryReport {
  dryRun: boolean;
  transactionsRolledBack: string[];
  transactionsCleaned: string[];
  conflicts: string[];
}

export interface TransactionInspection {
  transactionId: string;
  state: TransactionState | "invalid";
  valid: boolean;
  conflicts: string[];
}

export interface PendingInspection {
  pending: boolean;
  transactions: TransactionInspection[];
}

interface FileState {
  exists: boolean;
  hash: string | null;
  bytes: Buffer | null;
}

type RollbackAction =
  | { entry: JournalEntry; mode: "skip" }
  | { entry: JournalEntry; mode: "remove" }
  | { entry: JournalEntry; mode: "restore"; bytes: Buffer };

class AbortError extends Error {
  constructor(
    readonly code: TransactionDiagnosticCode,
    message: string,
    readonly remediation: string,
  ) {
    super(message);
  }
}

const HASH_PATTERN = /^[a-f0-9]{64}$/;
const ID_PATTERN = /^[A-Za-z0-9._-]+$/;

function failure<T>(
  code: TransactionDiagnosticCode,
  message: string,
  remediation: string,
  path: string | null = null,
  category: Diagnostic["category"] = "recovery",
): FsResult<T> {
  return {
    ok: false,
    diagnostics: [
      {
        code,
        category,
        severity: "error",
        message,
        remediation,
        path,
        line: null,
      },
    ],
  };
}

function errorCode(error: unknown): string | null {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : null;
  }
  return null;
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function fsyncDirectory(directory: string): void {
  try {
    const fd = openSync(directory, constants.O_RDONLY);
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch {
    // Directory fsync is not supported on every platform/filesystem.
  }
}

function toBytes(content: string | Uint8Array): Buffer {
  return typeof content === "string" ? Buffer.from(content, "utf8") : Buffer.from(content);
}

function readState(rootReal: string, relativePath: string): FsResult<FileState> {
  const read = readFileSafe(rootReal, relativePath);
  if (read.ok) {
    return {
      ok: true,
      value: { exists: true, hash: sha256Hex(read.value), bytes: read.value },
    };
  }
  if (read.diagnostics[0]?.code === "FS_NOT_FOUND") {
    return { ok: true, value: { exists: false, hash: null, bytes: null } };
  }
  return read;
}

function matchesOld(state: FileState, entry: JournalEntry): boolean {
  if (state.exists !== entry.oldExisted) return false;
  if (!entry.oldExisted) return true;
  return state.hash === entry.oldHash;
}

function matchesNew(state: FileState, entry: JournalEntry): boolean {
  if (entry.stagedHash === null) return !state.exists;
  return state.exists && state.hash === entry.stagedHash;
}

function writeExclusiveFile(
  rootReal: string,
  relativePath: string,
  bytes: Uint8Array,
): FsResult<void> {
  const target = resolveContainedPath(rootReal, relativePath, { forWrite: true });
  if (!target.ok) return target;
  const noFollow = constants.O_NOFOLLOW ?? 0;
  let fd: number;
  try {
    fd = openSync(
      target.value,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | noFollow,
      0o600,
    );
  } catch {
    return failure(
      "TRANSACTION_IO_ERROR",
      `Cannot stage transaction file '${relativePath}'.`,
      "Check filesystem permissions and retry.",
      relativePath,
    );
  }
  try {
    writeSync(fd, bytes);
    fsyncSync(fd);
    closeSync(fd);
    fd = -1;
    fsyncDirectory(dirname(target.value));
    return { ok: true, value: undefined };
  } catch {
    if (fd >= 0) {
      try {
        closeSync(fd);
      } catch {
        // Best-effort close.
      }
    }
    return failure(
      "TRANSACTION_IO_ERROR",
      `Cannot flush transaction file '${relativePath}'.`,
      "Check filesystem permissions and retry.",
      relativePath,
    );
  }
}

function removeTransactionDir(rootReal: string, transactionDir: string): boolean {
  const normalized = normalizeProjectPath(transactionDir);
  if (!normalized.ok) return false;
  if (!normalized.path.startsWith(`${TRANSACTIONS_DIR}/`)) return false;
  const resolved = resolveContainedPath(rootReal, normalized.path, { forWrite: true });
  if (!resolved.ok) return false;
  try {
    rmSync(resolved.value, { recursive: true, force: true });
    fsyncDirectory(dirname(resolved.value));
    return true;
  } catch {
    return false;
  }
}

function writeJournalFile(
  rootReal: string,
  transactionDir: string,
  journal: TransactionJournal,
): FsResult<string> {
  return writeFileAtomicSafe(
    rootReal,
    `${transactionDir}/journal.json`,
    `${JSON.stringify(journal)}\n`,
  );
}

function validateJournal(value: unknown, expectedId?: string): TransactionJournal | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const object = value as Record<string, unknown>;
  const allowed = new Set([
    "schemaVersion",
    "transactionId",
    "command",
    "createdAt",
    "state",
    "targets",
  ]);
  for (const key of Object.keys(object)) {
    if (!allowed.has(key)) return null;
  }
  if (object.schemaVersion !== 1) return null;
  if (typeof object.transactionId !== "string" || !ID_PATTERN.test(object.transactionId)) {
    return null;
  }
  if (object.transactionId === "." || object.transactionId === "..") return null;
  if (expectedId !== undefined && object.transactionId !== expectedId) return null;
  if (typeof object.command !== "string" || object.command.length === 0) return null;
  if (typeof object.createdAt !== "string" || !Number.isFinite(Date.parse(object.createdAt))) {
    return null;
  }
  if (!TRANSACTION_STATES.includes(object.state as TransactionState)) return null;
  if (!Array.isArray(object.targets) || object.targets.length === 0) return null;

  const transactionId = object.transactionId;
  const seen = new Set<string>();
  const targets: JournalEntry[] = [];
  for (const item of object.targets) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) return null;
    const raw = item as Record<string, unknown>;
    const entryKeys = new Set([
      "path",
      "oldExisted",
      "oldHash",
      "stagedPath",
      "stagedHash",
      "backupPath",
      "backupHash",
    ]);
    for (const key of Object.keys(raw)) {
      if (!entryKeys.has(key)) return null;
    }
    if (typeof raw.path !== "string") return null;
    const normalizedPath = normalizeProjectPath(raw.path);
    if (!normalizedPath.ok || normalizedPath.path === ".") return null;
    if (seen.has(normalizedPath.path)) return null;
    seen.add(normalizedPath.path);
    if (typeof raw.oldExisted !== "boolean") return null;

    const isHash = (input: unknown): input is string =>
      typeof input === "string" && HASH_PATTERN.test(input);
    const isNullOrHash = (input: unknown): input is string | null =>
      input === null || isHash(input);
    if (!isNullOrHash(raw.oldHash)) return null;
    if (!isNullOrHash(raw.stagedHash)) return null;
    if (!isNullOrHash(raw.backupHash)) return null;

    if (raw.oldExisted) {
      if (raw.oldHash === null || typeof raw.backupPath !== "string" || raw.backupHash === null) {
        return null;
      }
    } else if (raw.oldHash !== null || raw.backupPath !== null || raw.backupHash !== null) {
      return null;
    }

    if (raw.stagedHash === null) {
      if (raw.stagedPath !== null) return null;
      if (!raw.oldExisted) return null;
    } else if (typeof raw.stagedPath !== "string") {
      return null;
    }

    const txPrefix = `${TRANSACTIONS_DIR}/${transactionId}/`;
    const internalPath = (input: unknown): { ok: boolean; path: string | null } => {
      if (input === null) return { ok: true, path: null };
      if (typeof input !== "string") return { ok: false, path: null };
      const norm = normalizeProjectPath(input);
      if (!norm.ok || !norm.path.startsWith(txPrefix)) return { ok: false, path: null };
      return { ok: true, path: norm.path };
    };
    const staged = internalPath(raw.stagedPath);
    const backup = internalPath(raw.backupPath);
    if (!staged.ok || !backup.ok) return null;
    const stagedPath = staged.path;
    const backupPath = backup.path;

    targets.push({
      path: normalizedPath.path,
      oldExisted: raw.oldExisted,
      oldHash: raw.oldHash,
      stagedPath,
      stagedHash: raw.stagedHash,
      backupPath,
      backupHash: raw.backupHash,
    });
  }

  return {
    schemaVersion: 1,
    transactionId,
    command: object.command,
    createdAt: object.createdAt,
    state: object.state as TransactionState,
    targets,
  };
}

function readJournal(
  rootReal: string,
  transactionDir: string,
  expectedId: string,
): FsResult<TransactionJournal> {
  const journalPath = `${transactionDir}/journal.json`;
  const raw = readFileSafe(rootReal, journalPath);
  if (!raw.ok) {
    return {
      ok: false,
      diagnostics: raw.diagnostics.map((diagnostic) => ({
        ...diagnostic,
        category: "recovery" as const,
      })),
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.value.toString("utf8"));
  } catch {
    return failure(
      "TRANSACTION_INVALID",
      `Transaction journal '${journalPath}' is not valid JSON.`,
      "Preserve the journal for manual inspection; do not edit targets.",
      journalPath,
    );
  }
  const journal = validateJournal(parsed, expectedId);
  if (journal === null) {
    return failure(
      "TRANSACTION_INVALID",
      `Transaction journal '${journalPath}' has an invalid schema.`,
      "Preserve the journal for manual inspection; do not edit targets.",
      journalPath,
    );
  }
  return { ok: true, value: journal };
}

function captureReadOnlyInputs(
  rootReal: string,
  paths: readonly string[] | undefined,
): FsResult<CapturedFileState[]> {
  const captured: CapturedFileState[] = [];
  const seen = new Set<string>();
  for (const inputPath of paths ?? []) {
    const normalized = normalizeProjectPath(inputPath);
    if (!normalized.ok) return { ok: false, diagnostics: normalized.diagnostics };
    if (normalized.path === "." || seen.has(normalized.path)) {
      return failure(
        "TRANSACTION_INVALID",
        `Invalid or duplicate read-only input '${normalized.path}'.`,
        "Pass each existing project-relative input path once.",
        normalized.path,
      );
    }
    seen.add(normalized.path);
    const state = readState(rootReal, normalized.path);
    if (!state.ok) return state;
    captured.push({
      path: normalized.path,
      existed: state.value.exists,
      sha256: state.value.hash,
    });
  }
  return { ok: true, value: captured };
}

function revalidateReadOnlyInputs(
  rootReal: string,
  inputs: readonly CapturedFileState[],
): boolean {
  for (const input of inputs) {
    const state = readState(rootReal, input.path);
    if (!state.ok) return false;
    if (state.value.exists !== input.existed || state.value.hash !== input.sha256) {
      return false;
    }
  }
  return true;
}

function newTransactionId(): string {
  return `${Date.now().toString(36)}-${process.pid.toString(36)}-${randomBytes(4).toString("hex")}`;
}

/** Stages new bytes and old snapshots, writes a prepared journal and touches no targets. */
export function stageTransaction(
  rootReal: string,
  options: StageTransactionOptions,
): FsResult<TransactionHandle> {
  const root = resolveRoot(rootReal);
  if (!root.ok) return root;
  if (options.command.length === 0) {
    return failure("TRANSACTION_INVALID", "Transaction command must not be empty.", "Pass a command name.");
  }
  if (options.targets.length === 0) {
    return failure("TRANSACTION_INVALID", "A transaction needs at least one target.", "Provide target paths.");
  }
  if (options.transactionId !== undefined) {
    if (
      !ID_PATTERN.test(options.transactionId) ||
      options.transactionId === "." ||
      options.transactionId === ".."
    ) {
      return failure(
        "TRANSACTION_INVALID",
        `Invalid transaction id '${options.transactionId}'.`,
        "Use only letters, digits, dot, underscore and hyphen.",
      );
    }
  }

  const readOnly = captureReadOnlyInputs(root.value, options.readOnlyPaths);
  if (!readOnly.ok) return readOnly;

  let transactionId = options.transactionId ?? newTransactionId();
  let transactionDir = `${TRANSACTIONS_DIR}/${transactionId}`;
  if (options.transactionId === undefined) {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const probe = resolveContainedPath(root.value, transactionDir, { forWrite: true });
      if (!probe.ok) return probe;
      try {
        lstatSync(probe.value);
        transactionId = newTransactionId();
        transactionDir = `${TRANSACTIONS_DIR}/${transactionId}`;
      } catch (error) {
        if (errorCode(error) === "ENOENT") break;
        return failure(
          "TRANSACTION_IO_ERROR",
          "Cannot inspect the transactions directory.",
          "Check filesystem permissions and retry.",
          TRANSACTIONS_DIR,
        );
      }
    }
  } else {
    const probe = resolveContainedPath(root.value, transactionDir, { forWrite: true });
    if (!probe.ok) return probe;
    try {
      lstatSync(probe.value);
      return failure(
        "TRANSACTION_INVALID",
        `Transaction '${transactionId}' already exists.`,
        "Use a fresh transaction id.",
        transactionDir,
      );
    } catch (error) {
      if (errorCode(error) !== "ENOENT") {
        return failure(
          "TRANSACTION_IO_ERROR",
          "Cannot inspect the transactions directory.",
          "Check filesystem permissions and retry.",
          TRANSACTIONS_DIR,
        );
      }
    }
  }

  const createdDirs: FsResult<string>[] = [
    ensureDirectorySafe(root.value, `${transactionDir}/staged`),
    ensureDirectorySafe(root.value, `${transactionDir}/snapshots`),
  ];
  for (const created of createdDirs) {
    if (!created.ok) {
      removeTransactionDir(root.value, transactionDir);
      return created;
    }
  }

  const nowMs = (options.now ?? Date.now)();
  const entries: JournalEntry[] = [];
  const seenPaths = new Set<string>();

  const abortStage = <T>(result: FsResult<T>): FsResult<T> => {
    removeTransactionDir(root.value, transactionDir);
    return result;
  };

  for (let index = 0; index < options.targets.length; index += 1) {
    const target = options.targets[index];
    const normalized = normalizeProjectPath(target.path);
    if (!normalized.ok) return abortStage({ ok: false, diagnostics: normalized.diagnostics });
    if (normalized.path === "." || seenPaths.has(normalized.path)) {
      return abortStage(
        failure(
          "TRANSACTION_INVALID",
          `Target '${normalized.path}' is invalid or duplicated.`,
          "Provide each project-relative target path once.",
          normalized.path,
        ),
      );
    }
    seenPaths.add(normalized.path);

    const state = readState(root.value, normalized.path);
    if (!state.ok) return abortStage(state);
    if (!state.value.exists && target.content === null) {
      return abortStage(
        failure(
          "TRANSACTION_INVALID",
          `Cannot delete missing file '${normalized.path}'.`,
          "Remove the delete target or stage against an existing file.",
          normalized.path,
        ),
      );
    }
    if (
      normalized.path.startsWith(`${BACKUP_DIR}/`) &&
      state.value.exists &&
      state.value.bytes !== null
    ) {
      return abortStage(
        failure(
          "TRANSACTION_INVALID",
          `Refusing to overwrite existing backup '${normalized.path}'.`,
          "Allocate a fresh backup path.",
          normalized.path,
        ),
      );
    }

    let backupPath: string | null = null;
    let backupHash: string | null = null;
    let oldHash: string | null = null;
    if (state.value.exists && state.value.bytes !== null) {
      oldHash = sha256Hex(state.value.bytes);
      backupPath = `${transactionDir}/snapshots/${index}`;
      backupHash = oldHash;
      const written = writeExclusiveFile(root.value, backupPath, state.value.bytes);
      if (!written.ok) return abortStage(written);
    }

    let stagedPath: string | null = null;
    let stagedHash: string | null = null;
    if (target.content !== null) {
      const bytes = toBytes(target.content);
      stagedPath = `${transactionDir}/staged/${index}`;
      stagedHash = sha256Hex(bytes);
      const written = writeExclusiveFile(root.value, stagedPath, bytes);
      if (!written.ok) return abortStage(written);
    }

    entries.push({
      path: normalized.path,
      oldExisted: state.value.exists,
      oldHash,
      stagedPath,
      stagedHash,
      backupPath,
      backupHash,
    });
  }

  const journal: TransactionJournal = {
    schemaVersion: 1,
    transactionId,
    command: options.command,
    createdAt: new Date(nowMs).toISOString(),
    state: "prepared",
    targets: entries,
  };
  const written = writeJournalFile(root.value, transactionDir, journal);
  if (!written.ok) return abortStage(written);

  return {
    ok: true,
    value: {
      rootReal: root.value,
      transactionId,
      transactionDir,
      journal,
      readOnlyInputs: readOnly.value,
    },
  };
}

function preflightRollback(
  rootReal: string,
  journal: TransactionJournal,
): { actions: RollbackAction[]; conflicts: string[] } {
  const actions: RollbackAction[] = [];
  const conflicts: string[] = [];
  for (const entry of journal.targets) {
    const state = readState(rootReal, entry.path);
    if (!state.ok) {
      conflicts.push(`${entry.path}: target state is unreadable`);
      continue;
    }
    if (matchesOld(state.value, entry)) {
      actions.push({ entry, mode: "skip" });
      continue;
    }
    if (!matchesNew(state.value, entry)) {
      conflicts.push(`${entry.path}: unexpected target state`);
      continue;
    }
    if (!entry.oldExisted) {
      actions.push({ entry, mode: "remove" });
      continue;
    }
    if (entry.backupPath === null || entry.backupHash === null) {
      conflicts.push(`${entry.path}: rollback snapshot is missing`);
      continue;
    }
    const snapshot = readFileSafe(rootReal, entry.backupPath);
    if (!snapshot.ok) {
      conflicts.push(`${entry.path}: rollback snapshot is unreadable`);
      continue;
    }
    if (sha256Hex(snapshot.value) !== entry.backupHash) {
      conflicts.push(`${entry.path}: rollback snapshot hash mismatch`);
      continue;
    }
    actions.push({ entry, mode: "restore", bytes: snapshot.value });
  }
  return { actions, conflicts };
}

function rollbackAndCleanup(
  rootReal: string,
  transactionDir: string,
  journal: TransactionJournal,
): { conflicts: string[]; rolledBack: boolean } {
  const preflight = preflightRollback(rootReal, journal);
  if (preflight.conflicts.length > 0) {
    return { conflicts: preflight.conflicts, rolledBack: false };
  }
  for (const action of preflight.actions) {
    if (action.mode === "skip") continue;
    if (action.mode === "restore") {
      const restored = writeFileAtomicSafe(rootReal, action.entry.path, action.bytes);
      if (!restored.ok) {
        return { conflicts: [`${action.entry.path}: rollback write failed`], rolledBack: false };
      }
      continue;
    }
    const target = resolveContainedPath(rootReal, action.entry.path, { forWrite: true });
    if (!target.ok) {
      return { conflicts: [`${action.entry.path}: rollback removal failed`], rolledBack: false };
    }
    try {
      unlinkSync(target.value);
      fsyncDirectory(dirname(target.value));
    } catch (error) {
      if (errorCode(error) !== "ENOENT") {
        return { conflicts: [`${action.entry.path}: rollback removal failed`], rolledBack: false };
      }
    }
  }
  for (const entry of journal.targets) {
    const state = readState(rootReal, entry.path);
    if (!state.ok || !matchesOld(state.value, entry)) {
      return { conflicts: [`${entry.path}: rollback verification failed`], rolledBack: false };
    }
  }
  removeTransactionDir(rootReal, transactionDir);
  return { conflicts: [], rolledBack: true };
}

function verifyCommitted(rootReal: string, journal: TransactionJournal): string[] {
  const conflicts: string[] = [];
  for (const entry of journal.targets) {
    const state = readState(rootReal, entry.path);
    if (!state.ok) {
      conflicts.push(`${entry.path}: committed target state is unreadable`);
      continue;
    }
    if (!matchesNew(state.value, entry)) {
      conflicts.push(`${entry.path}: committed target hash mismatch`);
    }
  }
  return conflicts;
}

function readStagedBytes(
  rootReal: string,
  entry: JournalEntry,
): { ok: true; bytes: Buffer | null } | { ok: false } {
  if (entry.stagedHash === null) return { ok: true, bytes: null };
  if (entry.stagedPath === null) return { ok: false };
  const staged = readFileSafe(rootReal, entry.stagedPath);
  if (!staged.ok) return { ok: false };
  if (sha256Hex(staged.value) !== entry.stagedHash) return { ok: false };
  return { ok: true, bytes: staged.value };
}

function createNewFileNoClobber(
  rootReal: string,
  relativePath: string,
  bytes: Uint8Array,
): FsResult<void> {
  const normalized = normalizeProjectPath(relativePath);
  if (!normalized.ok) return { ok: false, diagnostics: normalized.diagnostics };
  const parentRel = dirname(normalized.path).split("\\").join("/");
  const parent = ensureDirectorySafe(rootReal, parentRel);
  if (!parent.ok) return parent;
  const target = resolveContainedPath(rootReal, normalized.path, { forWrite: true });
  if (!target.ok) return target;

  const directory = dirname(target.value);
  const tempPath = join(
    directory,
    `.${basename(target.value)}.dogent-tx-${process.pid}-${randomBytes(4).toString("hex")}`,
  );
  const noFollow = constants.O_NOFOLLOW ?? 0;
  let fd = -1;
  try {
    fd = openSync(
      tempPath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | noFollow,
      0o600,
    );
    writeSync(fd, bytes);
    fsyncSync(fd);
    closeSync(fd);
    fd = -1;
    const recheck = resolveContainedPath(rootReal, normalized.path, { forWrite: true });
    if (!recheck.ok) {
      unlinkSync(tempPath);
      return recheck;
    }
    linkSync(tempPath, target.value);
    unlinkSync(tempPath);
    fsyncDirectory(directory);
    return { ok: true, value: undefined };
  } catch (error) {
    if (fd >= 0) {
      try {
        closeSync(fd);
      } catch {
        // Best-effort close.
      }
    }
    try {
      unlinkSync(tempPath);
    } catch {
      // Temp file may not exist.
    }
    if (errorCode(error) === "EEXIST") {
      return failure(
        "TRANSACTION_CONFLICT",
        `Target '${normalized.path}' appeared before it could be created.`,
        "Retry the command after inspecting the target.",
        normalized.path,
      );
    }
    return failure(
      "TRANSACTION_IO_ERROR",
      `Cannot create '${normalized.path}'.`,
      "Check filesystem permissions and retry.",
      normalized.path,
    );
  }
}

function replaceTarget(
  rootReal: string,
  entry: JournalEntry,
  bytes: Buffer | null,
): FsResult<void> {
  if (bytes === null) {
    if (!entry.oldExisted) {
      return { ok: true, value: undefined };
    }
    const target = resolveContainedPath(rootReal, entry.path, { forWrite: true });
    if (!target.ok) return target;
    try {
      unlinkSync(target.value);
      fsyncDirectory(dirname(target.value));
      return { ok: true, value: undefined };
    } catch (error) {
      if (errorCode(error) === "ENOENT") return { ok: true, value: undefined };
      return failure(
        "TRANSACTION_IO_ERROR",
        `Cannot remove '${entry.path}'.`,
        "Check filesystem permissions and retry.",
        entry.path,
      );
    }
  }
  if (!entry.oldExisted) {
    return createNewFileNoClobber(rootReal, entry.path, bytes);
  }
  const replaced = writeFileAtomicSafe(rootReal, entry.path, bytes);
  if (!replaced.ok) return replaced;
  return { ok: true, value: undefined };
}

function toFailure<T>(error: AbortError, conflicts: string[] = []): FsResult<T> {
  if (error.code === "TRANSACTION_CONFLICT" || conflicts.length > 0) {
    const diagnostics: Diagnostic[] = [
      {
        code: "TRANSACTION_CONFLICT",
        category: "recovery",
        severity: "error",
        message: error.message,
        remediation: error.remediation,
        path: conflicts[0] ?? null,
        line: null,
      },
    ];
    return { ok: false, diagnostics };
  }
  return failure(error.code, error.message, error.remediation);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function applyJournal(
  rootReal: string,
  transactionDir: string,
  journal: TransactionJournal,
  handle: TransactionHandle,
  options: ApplyTransactionOptions,
): FsResult<ApplyResult> {
  if (journal.state !== "prepared") {
    return failure(
      "TRANSACTION_INVALID",
      `Transaction '${journal.transactionId}' is in state '${journal.state}', not 'prepared'.`,
      "Stage a fresh transaction or run recovery.",
      `${transactionDir}/journal.json`,
    );
  }

  if (!revalidateReadOnlyInputs(rootReal, handle.readOnlyInputs)) {
    removeTransactionDir(rootReal, transactionDir);
    return failure(
      "WORKFLOW_INPUT_CHANGED_DURING_OPERATION",
      "A read-only input changed before the transaction was applied.",
      "Re-run the command; no targets were modified.",
    );
  }
  for (const entry of journal.targets) {
    const state = readState(rootReal, entry.path);
    if (!state.ok || !matchesOld(state.value, entry)) {
      removeTransactionDir(rootReal, transactionDir);
      return failure(
        "WORKFLOW_INPUT_CHANGED_DURING_OPERATION",
        `Target '${entry.path}' changed before the transaction was applied.`,
        "Re-run the command; no targets were modified.",
        entry.path,
      );
    }
  }

  journal.state = "applying";
  handle.journal = journal;
  const applying = writeJournalFile(rootReal, transactionDir, journal);
  if (!applying.ok) {
    removeTransactionDir(rootReal, transactionDir);
    return applying;
  }

  try {
    for (let index = 0; index < journal.targets.length; index += 1) {
      const entry = journal.targets[index];
      const staged = readStagedBytes(rootReal, entry);
      if (!staged.ok) {
        throw new AbortError(
          "TRANSACTION_INVALID",
          `Staged bytes for '${entry.path}' are missing or corrupt.`,
          "Preserve the transaction for inspection and run recovery.",
        );
      }
      const current = readState(rootReal, entry.path);
      if (!current.ok || !matchesOld(current.value, entry)) {
        throw new AbortError(
          "WORKFLOW_INPUT_CHANGED_DURING_OPERATION",
          `Target '${entry.path}' changed while the transaction was applying.`,
          "Preserve any manual edits and run recovery.",
        );
      }
      const replaced = replaceTarget(rootReal, entry, staged.bytes);
      if (!replaced.ok) {
        throw new AbortError(
          replaced.diagnostics[0]?.code === "TRANSACTION_CONFLICT"
            ? "TRANSACTION_CONFLICT"
            : "TRANSACTION_IO_ERROR",
          replaced.diagnostics[0]?.message ?? `Cannot apply '${entry.path}'.`,
          replaced.diagnostics[0]?.remediation ?? "Inspect the target and retry.",
        );
      }
      options.hooks?.afterReplace?.(index, entry.path);
    }

    if (!revalidateReadOnlyInputs(rootReal, handle.readOnlyInputs)) {
      throw new AbortError(
        "WORKFLOW_INPUT_CHANGED_DURING_OPERATION",
        "A read-only input changed during the transaction.",
        "Preserve any manual edits and run recovery.",
      );
    }
    for (const entry of journal.targets) {
      const state = readState(rootReal, entry.path);
      if (!state.ok || !matchesNew(state.value, entry)) {
        throw new AbortError(
          "WORKFLOW_INPUT_CHANGED_DURING_OPERATION",
          `Target '${entry.path}' does not match its staged hash before commit.`,
          "Preserve any manual edits and run recovery.",
        );
      }
    }
    options.hooks?.beforeCommit?.();

    journal.state = "committed";
    handle.journal = journal;
    const committed = writeJournalFile(rootReal, transactionDir, journal);
    if (!committed.ok) {
      throw new AbortError(
        "TRANSACTION_IO_ERROR",
        "Cannot write the durable committed marker.",
        "Run recovery after checking filesystem permissions.",
      );
    }
    removeTransactionDir(rootReal, transactionDir);
    return { ok: true, value: { transactionId: journal.transactionId, committed: true } };
  } catch (error) {
    const abort =
      error instanceof AbortError
        ? error
        : new AbortError(
            "TRANSACTION_IO_ERROR",
            `Transaction failed: ${errorMessage(error)}`,
            "Inspect the transaction and rerun the command.",
          );
    const rollback = rollbackAndCleanup(rootReal, transactionDir, journal);
    if (rollback.conflicts.length > 0) {
      return toFailure(
        new AbortError(
          "TRANSACTION_CONFLICT",
          "Rollback would overwrite a manual change; journal and evidence were preserved.",
          "Inspect the reported targets manually and resolve the conflict before running recovery.",
        ),
        rollback.conflicts,
      );
    }
    return toFailure(abort);
  }
}

/** Applies a prepared transaction, revalidating inputs and targets around the commit marker. */
export function applyTransaction(
  rootReal: string,
  handle: TransactionHandle,
  options: ApplyTransactionOptions = {},
): FsResult<ApplyResult> {
  const root = resolveRoot(rootReal);
  if (!root.ok) return root;
  const journal = readJournal(root.value, handle.transactionDir, handle.transactionId);
  if (!journal.ok) return journal;
  if (
    journal.value.transactionId !== handle.journal.transactionId ||
    journal.value.state !== handle.journal.state
  ) {
    return failure(
      "TRANSACTION_INVALID",
      "The staged transaction journal no longer matches the handle.",
      "Stage a fresh transaction.",
      `${handle.transactionDir}/journal.json`,
    );
  }
  return applyJournal(root.value, handle.transactionDir, journal.value, handle, options);
}

function inspectTransactionsDirectory(
  rootReal: string,
): FsResult<Array<{ name: string; dir: string }>> {
  const resolved = resolveContainedPath(rootReal, TRANSACTIONS_DIR, { forWrite: true });
  if (!resolved.ok) return resolved;
  let entries: string[];
  try {
    entries = readdirSync(resolved.value);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return { ok: true, value: [] };
    return failure(
      "TRANSACTION_IO_ERROR",
      "Cannot read the transactions directory.",
      "Check filesystem permissions and retry.",
      TRANSACTIONS_DIR,
    );
  }
  const result: Array<{ name: string; dir: string }> = [];
  for (const name of entries.sort()) {
    const normalized = normalizeProjectPath(`${TRANSACTIONS_DIR}/${name}`);
    if (!normalized.ok) continue;
    result.push({ name, dir: normalized.path });
  }
  return { ok: true, value: result };
}

/**
 * Inspects transaction journals and locks in a read-only way: non-committed,
 * malformed or hash-mismatched committed journals block edits.
 */
export function inspectPendingTransactions(rootReal: string): FsResult<PendingInspection> {
  const root = resolveRoot(rootReal);
  if (!root.ok) return root;
  const directory = inspectTransactionsDirectory(root.value);
  if (!directory.ok) return directory;

  const transactions: TransactionInspection[] = [];
  let pending = false;
  for (const entry of directory.value) {
    const transactionDir = entry.dir;
    const journalPath = `${transactionDir}/journal.json`;
    const journal = readJournal(root.value, transactionDir, entry.name);
    if (!journal.ok) {
      pending = true;
      transactions.push({
        transactionId: entry.name,
        state: "invalid",
        valid: false,
        conflicts: [journalPath],
      });
      continue;
    }
    if (journal.value.state === "committed") {
      const conflicts = verifyCommitted(root.value, journal.value);
      if (conflicts.length > 0) pending = true;
      transactions.push({
        transactionId: journal.value.transactionId,
        state: "committed",
        valid: true,
        conflicts,
      });
      continue;
    }
    pending = true;
    transactions.push({
      transactionId: journal.value.transactionId,
      state: journal.value.state,
      valid: true,
      conflicts: [],
    });
  }
  return { ok: true, value: { pending, transactions } };
}

/** Conflict-safe recovery for all pending journals. Never overwrites manual changes. */
export function recoverTransactions(
  rootReal: string,
  options: { dryRun?: boolean } = {},
): FsResult<RecoveryReport> {
  const root = resolveRoot(rootReal);
  if (!root.ok) return root;
  const directory = inspectTransactionsDirectory(root.value);
  if (!directory.ok) return directory;

  const dryRun = options.dryRun === true;
  const report: RecoveryReport = {
    dryRun,
    transactionsRolledBack: [],
    transactionsCleaned: [],
    conflicts: [],
  };

  for (const entry of directory.value) {
    const transactionDir = entry.dir;
    const journalPath = `${transactionDir}/journal.json`;
    const journal = readJournal(root.value, transactionDir, entry.name);
    if (!journal.ok) {
      report.conflicts.push(`${journalPath}: invalid or unreadable journal`);
      continue;
    }
    if (journal.value.state === "committed") {
      const conflicts = verifyCommitted(root.value, journal.value);
      if (conflicts.length > 0) {
        report.conflicts.push(...conflicts);
        continue;
      }
      if (!dryRun) {
        if (!removeTransactionDir(root.value, transactionDir)) {
          report.conflicts.push(`${transactionDir}: cleanup failed`);
          continue;
        }
      }
      report.transactionsCleaned.push(journal.value.transactionId);
      continue;
    }

    const preflight = preflightRollback(root.value, journal.value);
    if (preflight.conflicts.length > 0) {
      report.conflicts.push(...preflight.conflicts);
      continue;
    }
    if (dryRun) {
      report.transactionsRolledBack.push(journal.value.transactionId);
      continue;
    }
    const rollback = rollbackAndCleanup(root.value, transactionDir, journal.value);
    if (rollback.conflicts.length > 0) {
      report.conflicts.push(...rollback.conflicts);
      continue;
    }
    report.transactionsRolledBack.push(journal.value.transactionId);
  }

  report.transactionsRolledBack.sort();
  report.transactionsCleaned.sort();
  report.conflicts.sort();
  return { ok: true, value: report };
}
