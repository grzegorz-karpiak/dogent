import {
  closeSync,
  constants,
  fsyncSync,
  openSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { hostname as osHostname } from "node:os";
import { dirname } from "node:path";
import type { Diagnostic } from "../core/diagnostics.js";
import {
  ensureDirectorySafe,
  readFileSafe,
  resolveContainedPath,
  resolveRoot,
  type FsResult,
} from "./fs-safe.js";

export const LOCK_PATH = ".dogent/cli.lock";
export const LOCK_STALE_AFTER_MS = 30_000;

export const LOCK_DIAGNOSTIC_CODES = [
  "LOCK_ACTIVE",
  "LOCK_STALE",
  "LOCK_FOREIGN",
  "LOCK_UNKNOWN",
  "LOCK_OWNERSHIP",
  "LOCK_IO_ERROR",
] as const;

export type LockDiagnosticCode = (typeof LOCK_DIAGNOSTIC_CODES)[number];
export type LockState = "none" | "active" | "stale" | "foreign" | "unknown";

export interface CliLockRecord {
  pid: number;
  hostname: string;
  startedAt: string;
  command: string;
  transactionId?: string;
}

export interface CliLockInspection {
  state: LockState;
  path: typeof LOCK_PATH;
  record: CliLockRecord | null;
}

export interface CliLockHandle extends CliLockRecord {
  relativePath: typeof LOCK_PATH;
  absolutePath: string;
  acquiredAtMs: number;
}

export interface CliLockOptions {
  now?: () => number;
  hostname?: string;
  isPidAlive?: (pid: number) => boolean;
}

export interface AcquireCliLockOptions extends CliLockOptions {
  command: string;
  transactionId?: string;
  pid?: number;
}

function failure<T>(
  code: LockDiagnosticCode,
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

function defaultPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // Only a confirmed ESRCH means the process is absent; EPERM and any
    // uncertain result count as active.
    return errorCode(error) !== "ESRCH";
  }
}

function parseRecord(value: unknown): CliLockRecord | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const allowed = new Set(["pid", "hostname", "startedAt", "command", "transactionId"]);
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) return null;
  }
  if (typeof record.pid !== "number" || !Number.isInteger(record.pid) || record.pid <= 0) {
    return null;
  }
  if (typeof record.hostname !== "string" || record.hostname.length === 0) return null;
  if (typeof record.startedAt !== "string" || !Number.isFinite(Date.parse(record.startedAt))) {
    return null;
  }
  if (typeof record.command !== "string" || record.command.length === 0) return null;
  if (
    record.transactionId !== undefined &&
    (typeof record.transactionId !== "string" || record.transactionId.length === 0)
  ) {
    return null;
  }
  return {
    pid: record.pid,
    hostname: record.hostname,
    startedAt: record.startedAt,
    command: record.command,
    ...(record.transactionId === undefined ? {} : { transactionId: record.transactionId }),
  };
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

/**
 * Inspects `.dogent/cli.lock` without following symlinks.
 *
 * A missing lock is `none`. An unreadable, malformed or symlinked lock is
 * `unknown` so every caller fails closed.
 */
export function inspectCliLock(
  rootReal: string,
  options: CliLockOptions = {},
): FsResult<CliLockInspection> {
  const root = resolveRoot(rootReal);
  if (!root.ok) return root;

  const raw = readFileSafe(root.value, LOCK_PATH);
  if (!raw.ok) {
    if (raw.diagnostics[0]?.code === "FS_NOT_FOUND") {
      return { ok: true, value: { state: "none", path: LOCK_PATH, record: null } };
    }
    return { ok: true, value: { state: "unknown", path: LOCK_PATH, record: null } };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.value.toString("utf8"));
  } catch {
    return { ok: true, value: { state: "unknown", path: LOCK_PATH, record: null } };
  }
  const record = parseRecord(parsed);
  if (record === null) {
    return { ok: true, value: { state: "unknown", path: LOCK_PATH, record: null } };
  }

  const localHost = options.hostname ?? osHostname();
  if (record.hostname !== localHost) {
    return { ok: true, value: { state: "foreign", path: LOCK_PATH, record } };
  }

  const alive = options.isPidAlive ?? defaultPidAlive;
  if (alive(record.pid)) {
    return { ok: true, value: { state: "active", path: LOCK_PATH, record } };
  }

  const now = (options.now ?? Date.now)();
  const age = now - Date.parse(record.startedAt);
  const state: LockState = age >= LOCK_STALE_AFTER_MS ? "stale" : "active";
  return { ok: true, value: { state, path: LOCK_PATH, record } };
}

function stateFailure<T>(state: LockState, rootReal: string): FsResult<T> {
  switch (state) {
    case "active":
      return failure(
        "LOCK_ACTIVE",
        "Another Dōgent CLI process holds the mutation lock.",
        "Wait for that process to finish; do not remove the lock while its PID is alive.",
        LOCK_PATH,
      );
    case "stale":
      return failure(
        "LOCK_STALE",
        "A stale CLI mutation lock exists for an absent process.",
        "Confirm the process is absent and run `dogent recover --force`.",
        LOCK_PATH,
      );
    case "foreign":
      return failure(
        "LOCK_FOREIGN",
        "The CLI mutation lock belongs to another host.",
        "Verify the owner host and process independently, then remove only the lock file manually.",
        LOCK_PATH,
      );
    case "none":
      return failure(
        "LOCK_IO_ERROR",
        `The CLI mutation lock disappeared while inspecting '${rootReal}'.`,
        "Retry the command.",
        LOCK_PATH,
      );
    case "unknown":
      return failure(
        "LOCK_UNKNOWN",
        "The CLI mutation lock is unreadable, malformed or a symlink.",
        "Inspect the lock file without following symlinks and remove it only after verifying no process is active.",
        LOCK_PATH,
      );
  }
}

/** Acquires `.dogent/cli.lock` with exclusive create; never removes an existing lock. */
export function acquireCliLock(
  rootReal: string,
  options: AcquireCliLockOptions,
): FsResult<CliLockHandle> {
  const root = resolveRoot(rootReal);
  if (!root.ok) return root;

  const directory = ensureDirectorySafe(root.value, ".dogent");
  if (!directory.ok) return directory;
  const target = resolveContainedPath(root.value, LOCK_PATH, { forWrite: true });
  if (!target.ok) return target;

  const nowMs = (options.now ?? Date.now)();
  const record: CliLockRecord = {
    pid: options.pid ?? process.pid,
    hostname: options.hostname ?? osHostname(),
    startedAt: new Date(nowMs).toISOString(),
    command: options.command,
    ...(options.transactionId === undefined ? {} : { transactionId: options.transactionId }),
  };

  const noFollow = constants.O_NOFOLLOW ?? 0;
  let fd: number;
  try {
    fd = openSync(
      target.value,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | noFollow,
      0o600,
    );
  } catch (error) {
    const code = errorCode(error);
    if (code === "EEXIST") {
      const inspection = inspectCliLock(root.value, options);
      if (!inspection.ok) return inspection;
      return stateFailure(inspection.value.state, root.value);
    }
    if (code === "ELOOP") {
      return failure(
        "LOCK_UNKNOWN",
        "The CLI mutation lock path is a symbolic link.",
        "Remove the symlink and retry.",
        LOCK_PATH,
      );
    }
    return failure(
      "LOCK_IO_ERROR",
      "Cannot create the CLI mutation lock.",
      "Check filesystem permissions and retry.",
      LOCK_PATH,
    );
  }

  try {
    writeSync(fd, `${JSON.stringify(record)}\n`, null, "utf8");
    fsyncSync(fd);
    closeSync(fd);
    fd = -1;
    fsyncDirectory(dirname(target.value));
  } catch {
    if (fd >= 0) {
      try {
        closeSync(fd);
      } catch {
        // Best-effort close.
      }
    }
    try {
      unlinkSync(target.value);
    } catch {
      // The lock may not have been created.
    }
    return failure(
      "LOCK_IO_ERROR",
      "Cannot write and flush the CLI mutation lock.",
      "Check filesystem permissions and retry.",
      LOCK_PATH,
    );
  }

  return {
    ok: true,
    value: {
      ...record,
      relativePath: LOCK_PATH,
      absolutePath: target.value,
      acquiredAtMs: nowMs,
    },
  };
}

function sameRecord(a: CliLockRecord, b: CliLockRecord): boolean {
  return (
    a.pid === b.pid &&
    a.hostname === b.hostname &&
    a.startedAt === b.startedAt &&
    a.command === b.command &&
    a.transactionId === b.transactionId
  );
}

/** Releases only the exact lock record owned by the caller. */
export function releaseCliLock(rootReal: string, handle: CliLockHandle): FsResult<void> {
  const root = resolveRoot(rootReal);
  if (!root.ok) return root;
  const raw = readFileSafe(root.value, LOCK_PATH);
  if (!raw.ok) {
    if (raw.diagnostics[0]?.code === "FS_NOT_FOUND") {
      return { ok: true, value: undefined };
    }
    return failure(
      "LOCK_OWNERSHIP",
      "The CLI mutation lock could not be verified for release.",
      "Inspect `.dogent/cli.lock` without following symlinks.",
      LOCK_PATH,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.value.toString("utf8"));
  } catch {
    return failure(
      "LOCK_OWNERSHIP",
      "The CLI mutation lock is malformed and was not removed.",
      "Inspect `.dogent/cli.lock` and remove it only after verifying no process is active.",
      LOCK_PATH,
    );
  }
  const record = parseRecord(parsed);
  if (record === null || !sameRecord(record, handle)) {
    return failure(
      "LOCK_OWNERSHIP",
      "The CLI mutation lock no longer belongs to this process.",
      "Do not remove a lock owned by another process.",
      LOCK_PATH,
    );
  }
  const target = resolveContainedPath(root.value, LOCK_PATH, { forWrite: true });
  if (!target.ok) return target;
  try {
    unlinkSync(target.value);
    fsyncDirectory(dirname(target.value));
    return { ok: true, value: undefined };
  } catch {
    return failure(
      "LOCK_IO_ERROR",
      "Cannot remove the CLI mutation lock.",
      "Check filesystem permissions and retry.",
      LOCK_PATH,
    );
  }
}

/**
 * Removes a same-host stale lock only with explicit force and a confirmed dead
 * PID aged at least 30 seconds. Foreign and unknown locks are never removed.
 */
export function breakStaleCliLock(
  rootReal: string,
  options: CliLockOptions & { force: boolean },
): FsResult<{ removed: boolean; state: LockState }> {
  const inspection = inspectCliLock(rootReal, options);
  if (!inspection.ok) return inspection;
  const { state } = inspection.value;
  if (state === "none") {
    return { ok: true, value: { removed: false, state } };
  }
  if (state !== "stale") {
    return stateFailure(state, rootReal);
  }
  if (!options.force) {
    return stateFailure("stale", rootReal);
  }
  const root = resolveRoot(rootReal);
  if (!root.ok) return root;
  const target = resolveContainedPath(root.value, LOCK_PATH, { forWrite: true });
  if (!target.ok) return target;
  try {
    unlinkSync(target.value);
    fsyncDirectory(dirname(target.value));
    return { ok: true, value: { removed: true, state } };
  } catch {
    return failure(
      "LOCK_IO_ERROR",
      "Cannot remove the stale CLI mutation lock.",
      "Check filesystem permissions and retry.",
      LOCK_PATH,
    );
  }
}
