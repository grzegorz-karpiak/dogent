import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import type { Diagnostic } from "../core/diagnostics.js";
import { normalizeProjectPath } from "../core/paths.js";

export const FS_DIAGNOSTIC_CODES = [
  "FS_NOT_FOUND",
  "FS_NOT_DIRECTORY",
  "FS_NOT_REGULAR_FILE",
  "FS_SYMLINK",
  "FS_ESCAPE",
  "FS_IO_ERROR",
] as const;

export type FsDiagnosticCode = (typeof FS_DIAGNOSTIC_CODES)[number];

export type FsResult<T> =
  | { ok: true; value: T }
  | { ok: false; diagnostics: Diagnostic[] };

export interface ResolveContainedOptions {
  /** Reject a symlink as the final component (managed writes). */
  forWrite?: boolean;
}

function failure(
  code: FsDiagnosticCode,
  message: string,
  remediation: string,
  path: string | null = null,
  category: Diagnostic["category"] = "security",
): FsResult<never> {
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

function isWithin(realRoot: string, candidate: string): boolean {
  const rel = relative(realRoot, candidate);
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

/**
 * Resolves an existing directory to its real path.
 *
 * Relative, empty and NUL-containing inputs are rejected as `FS_IO_ERROR`; the
 * caller must supply the already-resolved `--cwd`/start path.
 */
export function resolveRoot(input: string): FsResult<string> {
  if (input.length === 0 || input.includes("\u0000") || !isAbsolute(input)) {
    return failure(
      "FS_IO_ERROR",
      `Root path '${input}' is not an absolute existing directory.`,
      "Pass an absolute directory path.",
    );
  }
  try {
    const resolved = realpathSync(input);
    if (!statSync(resolved).isDirectory()) {
      return failure("FS_NOT_DIRECTORY", `Root '${input}' is not a directory.`, "Pass a directory.");
    }
    return { ok: true, value: resolved };
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT") {
      return failure("FS_NOT_FOUND", `Root '${input}' does not exist.`, "Pass an existing directory.");
    }
    if (code === "ENOTDIR") {
      return failure("FS_NOT_DIRECTORY", `Root '${input}' is not a directory.`, "Pass a directory.");
    }
    return failure("FS_IO_ERROR", `Root '${input}' cannot be resolved.`, "Check filesystem permissions and retry.");
  }
}

/**
 * Validates a project-root-relative path and checks every existing component
 * against the real project root using `lstat`/`realpath`.
 *
 * Traversal and absolute paths are rejected by the pure core helper. Symlink
 * components may stay inside the root, but escaping symlinks are rejected and
 * a symlink as the final component is always rejected for safe reads/writes.
 * Missing components are allowed; callers decide whether a missing target is
 * an error (read) or a creation (write). The returned path keeps the caller's
 * root prefix with canonical POSIX separators.
 */
export function resolveContainedPath(
  rootReal: string,
  relativePath: string,
  options: ResolveContainedOptions = {},
): FsResult<string> {
  const normalized = normalizeProjectPath(relativePath);
  if (!normalized.ok) {
    return { ok: false, diagnostics: normalized.diagnostics };
  }
  const rootResolved = resolveRoot(rootReal);
  if (!rootResolved.ok) return rootResolved;
  const realRoot = rootResolved.value;

  if (normalized.path === ".") {
    return { ok: true, value: rootReal };
  }

  const parts = normalized.path.split("/");
  let current = rootReal;
  for (let index = 0; index < parts.length; index += 1) {
    current = join(current, parts[index]);
    let entry: ReturnType<typeof lstatSync>;
    try {
      entry = lstatSync(current);
    } catch (error) {
      if (errorCode(error) === "ENOENT") break;
      return failure(
        "FS_IO_ERROR",
        `Cannot inspect '${normalized.path}'.`,
        "Check filesystem permissions and retry.",
        normalized.path,
      );
    }

    const isFinal = index === parts.length - 1;
    if (entry.isSymbolicLink()) {
      let target: string;
      try {
        target = realpathSync(current);
      } catch {
        return failure(
          "FS_SYMLINK",
          `Symbolic link '${normalized.path}' cannot be resolved.`,
          "Replace the symbolic link with a real file inside the project root.",
          normalized.path,
        );
      }
      if (!isWithin(realRoot, target)) {
        return failure(
          "FS_ESCAPE",
          `Path '${normalized.path}' resolves outside the project root.`,
          "Use a path inside the project root without escaping symlinks.",
          normalized.path,
        );
      }
      if (isFinal) {
        return failure(
          "FS_SYMLINK",
          `Path '${normalized.path}' is a symbolic link.`,
          options.forWrite
            ? "Replace the symlink with a regular file before writing."
            : "Use the real file inside the project root, not the symlink.",
          normalized.path,
        );
      }
      let targetStat: ReturnType<typeof statSync>;
      try {
        targetStat = statSync(target);
      } catch {
        return failure(
          "FS_SYMLINK",
          `Symbolic link '${normalized.path}' cannot be resolved.`,
          "Replace the symbolic link with a real directory inside the project root.",
          normalized.path,
        );
      }
      if (!targetStat.isDirectory()) {
        return failure(
          "FS_NOT_DIRECTORY",
          `Parent component '${normalized.path}' is not a directory.`,
          "Use a directory path for parent components.",
          normalized.path,
        );
      }
      continue;
    }
    if (!isFinal && !entry.isDirectory()) {
      return failure(
        "FS_NOT_DIRECTORY",
        `Parent component '${parts.slice(0, index + 1).join("/")}' is not a directory.`,
        "Use a directory path for parent components.",
        normalized.path,
      );
    }
    if (isFinal && !entry.isDirectory() && !entry.isFile() && !options.forWrite) {
      return failure(
        "FS_NOT_REGULAR_FILE",
        `Path '${normalized.path}' is not a regular file.`,
        "Use a regular file.",
        normalized.path,
      );
    }
  }

  const value =
    rootReal.endsWith(sep) ? `${rootReal}${normalized.path}` : join(rootReal, normalized.path);
  return { ok: true, value };
}

/** Reads a regular file without following a final symlink. */
export function readFileSafe(rootReal: string, relativePath: string): FsResult<Buffer> {
  const resolved = resolveContainedPath(rootReal, relativePath);
  if (!resolved.ok) return resolved;

  const noFollow = constants.O_NOFOLLOW ?? 0;
  let fd: number;
  try {
    fd = openSync(resolved.value, constants.O_RDONLY | noFollow);
  } catch (error) {
    return readError(error, relativePath);
  }
  try {
    const info = statSync(resolved.value);
    if (!info.isFile()) {
      return failure(
        "FS_NOT_REGULAR_FILE",
        `Path '${relativePath}' is not a regular file.`,
        "Use a regular file.",
        relativePath,
      );
    }
    return { ok: true, value: readFileSync(fd) };
  } catch (error) {
    return readError(error, relativePath);
  } finally {
    closeSync(fd);
  }
}

function readError(error: unknown, relativePath: string): FsResult<never> {
  const code = errorCode(error);
  if (code === "ENOENT") {
    return failure("FS_NOT_FOUND", `File '${relativePath}' does not exist.`, "Check the path or create the file.", relativePath);
  }
  if (code === "ELOOP") {
    return failure("FS_SYMLINK", `Path '${relativePath}' is a symbolic link.`, "Use a regular file, not a symlink.", relativePath);
  }
  if (code === "EISDIR") {
    return failure("FS_NOT_REGULAR_FILE", `Path '${relativePath}' is not a regular file.`, "Use a regular file.", relativePath);
  }
  return failure("FS_IO_ERROR", `Cannot read '${relativePath}'.`, "Check filesystem permissions and retry.", relativePath);
}

/**
 * Creates a directory path inside the root without following symlink escapes.
 * Existing non-directory entries are rejected.
 */
export function ensureDirectorySafe(rootReal: string, relativeDir: string): FsResult<string> {
  const resolved = resolveContainedPath(rootReal, relativeDir, { forWrite: true });
  if (!resolved.ok) return resolved;
  if (relativeDir === ".") return { ok: true, value: rootReal };

  const normalized = normalizeProjectPath(relativeDir);
  if (!normalized.ok) return { ok: false, diagnostics: normalized.diagnostics };
  if (normalized.path === ".") return { ok: true, value: rootReal };

  let current = rootReal;
  for (const part of normalized.path.split("/")) {
    current = join(current, part);
    let entry: ReturnType<typeof lstatSync> | null = null;
    try {
      entry = lstatSync(current);
    } catch (error) {
      if (errorCode(error) !== "ENOENT") {
        return failure(
          "FS_IO_ERROR",
          `Cannot inspect directory '${normalized.path}'.`,
          "Check filesystem permissions and retry.",
          normalized.path,
        );
      }
    }
    if (entry === null) {
      try {
        mkdirSync(current);
        continue;
      } catch (error) {
        if (errorCode(error) !== "EEXIST") {
          return failure(
            "FS_IO_ERROR",
            `Cannot create directory '${normalized.path}'.`,
            "Check filesystem permissions and retry.",
            normalized.path,
          );
        }
        try {
          entry = lstatSync(current);
        } catch {
          return failure(
            "FS_IO_ERROR",
            `Cannot inspect directory '${normalized.path}'.`,
            "Check filesystem permissions and retry.",
            normalized.path,
          );
        }
      }
    }
    if (entry.isSymbolicLink()) {
      return failure(
        "FS_SYMLINK",
        `Directory '${normalized.path}' is a symbolic link.`,
        "Replace the symlink with a real directory inside the project root.",
        normalized.path,
      );
    }
    if (!entry.isDirectory()) {
      return failure(
        "FS_NOT_DIRECTORY",
        `Path '${normalized.path}' is not a directory.`,
        "Remove the conflicting entry or choose another path.",
        normalized.path,
      );
    }
  }
  return { ok: true, value: current };
}

/**
 * Atomically replaces a regular file inside the root: validates containment,
 * stages a same-directory temp file with no-follow flags, fsyncs it, revalidates
 * and renames into place, then fsyncs the parent directory where supported.
 */
export function writeFileAtomicSafe(
  rootReal: string,
  relativePath: string,
  data: string | Uint8Array,
): FsResult<string> {
  const target = resolveContainedPath(rootReal, relativePath, { forWrite: true });
  if (!target.ok) return target;
  const normalized = normalizeProjectPath(relativePath);
  if (!normalized.ok) return { ok: false, diagnostics: normalized.diagnostics };
  if (normalized.path === ".") {
    return failure(
      "FS_NOT_REGULAR_FILE",
      "Cannot write the project root as a file.",
      "Provide a file path inside the project root.",
      relativePath,
    );
  }

  const parentRel = dirname(normalized.path).split(sep).join("/");
  const parent = ensureDirectorySafe(rootReal, parentRel);
  if (!parent.ok) return parent;

  const directory = dirname(target.value);
  const tempPath = join(
    directory,
    `.${normalized.path.split("/").at(-1)}.dogent-tmp-${process.pid}-${randomBytes(6).toString("hex")}`,
  );
  const noFollow = constants.O_NOFOLLOW ?? 0;
  let fd: number | null = null;
  try {
    fd = openSync(
      tempPath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | noFollow,
      0o600,
    );
    const bytes = typeof data === "string" ? Buffer.from(data, "utf8") : data;
    writeSync(fd, bytes);
    fsyncSync(fd);
    closeSync(fd);
    fd = null;

    const recheck = resolveContainedPath(rootReal, relativePath, { forWrite: true });
    if (!recheck.ok) {
      unlinkSync(tempPath);
      return recheck;
    }
    renameSync(tempPath, target.value);
    try {
      const dirFd = openSync(directory, constants.O_RDONLY);
      try {
        fsyncSync(dirFd);
      } finally {
        closeSync(dirFd);
      }
    } catch {
      // Directory fsync is not supported on every platform/filesystem.
    }
    return { ok: true, value: target.value };
  } catch (error) {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Best-effort cleanup of the descriptor.
      }
    }
    try {
      unlinkSync(tempPath);
    } catch {
      // Temp file may not have been created.
    }
    const code = errorCode(error);
    if (code === "ELOOP") {
      return failure("FS_SYMLINK", `Path '${relativePath}' is a symbolic link.`, "Use a regular file.", relativePath);
    }
    return failure(
      "FS_IO_ERROR",
      `Cannot write '${relativePath}'.`,
      "Check filesystem permissions and retry.",
      relativePath,
    );
  }
}
