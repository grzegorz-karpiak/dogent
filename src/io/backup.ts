import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  fsyncSync,
  lstatSync,
  openSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { Diagnostic } from "../core/diagnostics.js";
import { normalizeProjectPath } from "../core/paths.js";
import {
  ensureDirectorySafe,
  resolveContainedPath,
  resolveRoot,
  type FsResult,
} from "./fs-safe.js";

export const BACKUP_DIR = ".dogent/backups";

export const BACKUP_DIAGNOSTIC_CODES = ["BACKUP_CONFLICT", "BACKUP_IO_ERROR"] as const;

export type BackupDiagnosticCode = (typeof BACKUP_DIAGNOSTIC_CODES)[number];

export interface AllocateBackupOptions {
  sourcePath: string;
  transactionId?: string;
  now?: () => number;
  randomToken?: () => string;
}

export interface BackupFile {
  path: string;
  sha256: string;
}

function failure<T>(
  code: BackupDiagnosticCode,
  message: string,
  remediation: string,
  path: string | null = null,
): FsResult<T> {
  return {
    ok: false,
    diagnostics: [
      {
        code,
        category: "recovery",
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

function sanitizeBasename(sourcePath: string): string {
  const base = sourcePath.split("/").at(-1) ?? "file";
  const cleaned = base.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 80);
  return cleaned.length === 0 ? "file" : cleaned;
}

function exists(rootReal: string, relativePath: string): boolean {
  try {
    lstatSync(join(rootReal, relativePath));
    return true;
  } catch (error) {
    return errorCode(error) !== "ENOENT";
  }
}

/**
 * Allocates a fresh, unique project-relative destination under `.dogent/backups/`.
 * The returned path is not created; callers stage it as a create target in a
 * transaction or pass it to `createBackupFile`.
 */
export function allocateBackupPath(
  rootReal: string,
  options: AllocateBackupOptions,
): FsResult<{ relativePath: string }> {
  const root = resolveRoot(rootReal);
  if (!root.ok) return root;
  const normalized = normalizeProjectPath(options.sourcePath);
  if (!normalized.ok) return { ok: false, diagnostics: normalized.diagnostics };

  const now = (options.now ?? Date.now)();
  const stamp = new Date(now).toISOString().replace(/[:.]/g, "-");
  const base = sanitizeBasename(normalized.path);
  const transactionPrefix =
    options.transactionId === undefined
      ? ""
      : `${options.transactionId.replace(/[^A-Za-z0-9._-]/g, "_")}-`;

  for (let attempt = 0; attempt < 16; attempt += 1) {
    const token = (options.randomToken ?? (() => randomBytes(4).toString("hex")))();
    const safeToken = token.replace(/[^A-Za-z0-9_-]/g, "_");
    const relativePath = `${BACKUP_DIR}/${transactionPrefix}${base}-${stamp}-${safeToken}`;
    if (!exists(root.value, relativePath)) {
      return { ok: true, value: { relativePath } };
    }
  }
  return failure(
    "BACKUP_CONFLICT",
    "Could not allocate a unique backup path.",
    "Retry the operation.",
    BACKUP_DIR,
  );
}

/** Creates a backup file exclusively; an existing path is never overwritten. */
export function createBackupFile(
  rootReal: string,
  relativePath: string,
  data: string | Uint8Array,
): FsResult<BackupFile> {
  const root = resolveRoot(rootReal);
  if (!root.ok) return root;
  const normalized = normalizeProjectPath(relativePath);
  if (!normalized.ok) return { ok: false, diagnostics: normalized.diagnostics };
  if (!normalized.path.startsWith(`${BACKUP_DIR}/`)) {
    return failure(
      "BACKUP_IO_ERROR",
      `Backup path '${normalized.path}' is outside '${BACKUP_DIR}/'.`,
      `Write backups only under '${BACKUP_DIR}/'.`,
      normalized.path,
    );
  }

  const parentRel = dirname(normalized.path).split("\\").join("/");
  const parent = ensureDirectorySafe(root.value, parentRel);
  if (!parent.ok) return parent;
  const target = resolveContainedPath(root.value, normalized.path, { forWrite: true });
  if (!target.ok) return target;

  const bytes = typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data);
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
    if (code === "EEXIST" || code === "ELOOP") {
      return failure(
        "BACKUP_CONFLICT",
        `Backup path '${normalized.path}' already exists.`,
        "Allocate a new unique backup path; never overwrite an existing backup.",
        normalized.path,
      );
    }
    return failure(
      "BACKUP_IO_ERROR",
      `Cannot create backup '${normalized.path}'.`,
      "Check filesystem permissions and retry.",
      normalized.path,
    );
  }

  try {
    writeSync(fd, bytes);
    fsyncSync(fd);
    closeSync(fd);
    fd = -1;
    fsyncDirectory(dirname(target.value));
    return { ok: true, value: { path: normalized.path, sha256: sha256Hex(bytes) } };
  } catch {
    if (fd >= 0) {
      try {
        closeSync(fd);
      } catch {
        // Best-effort close.
      }
    }
    const diagnostic: Diagnostic = {
      code: "BACKUP_IO_ERROR",
      category: "recovery",
      severity: "error",
      message: `Cannot write backup '${normalized.path}'.`,
      remediation: "Check filesystem permissions and retry.",
      path: normalized.path,
      line: null,
    };
    return { ok: false, diagnostics: [diagnostic] };
  }
}
