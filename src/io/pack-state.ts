import { lstatSync, readdirSync, type Stats } from "node:fs";
import { join } from "node:path";
import type { Diagnostic } from "../core/diagnostics.js";
import { sortDiagnostics } from "../core/diagnostics.js";
import { normalizeProjectPath } from "../core/paths.js";
import {
  PACK_LOCK_FILE,
  parsePackLock,
  type PackLiveFileKind,
  type PackLiveFileState,
  type PackSkillRecord,
  type PackStateDiagnosticCode,
  type PackStateSnapshot,
} from "../core/parsers/pack-lock.js";
import { readFileSafe, resolveContainedPath } from "./fs-safe.js";
import { sha256Hex } from "./manifest.js";

const MAX_PACK_SCAN_ENTRIES = 200;
const MAX_PACK_SCAN_DEPTH = 4;

export interface PackStateLoadResult {
  /** Raw `dogent.pack-lock.json` bytes, or null when absent/unreadable. */
  lock: Uint8Array | null;
  snapshot: PackStateSnapshot;
  /** Sorted, deduplicated project-relative documents the loader inspected. */
  checkedDocuments: string[];
  diagnostics: Diagnostic[];
}

function compareStrings(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function errorCode(error: unknown): string | null {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : null;
  }
  return null;
}

function stateDiagnostic(
  code: PackStateDiagnosticCode,
  message: string,
  remediation: string,
  path: string,
): Diagnostic {
  return {
    code,
    category: "project-skills",
    severity: "error",
    message,
    remediation,
    path,
    line: null,
  };
}

function classifyFailure(code: string | undefined): PackLiveFileKind {
  if (code === "FS_NOT_FOUND") return "missing";
  if (
    code === "FS_SYMLINK" ||
    code === "FS_ESCAPE" ||
    code === "FS_NOT_REGULAR_FILE" ||
    code === "FS_NOT_DIRECTORY"
  ) {
    return "non-regular";
  }
  return "error";
}

function inspectPackFile(
  rootReal: string,
  relativePath: string,
): PackLiveFileState {
  const read = readFileSafe(rootReal, relativePath);
  if (read.ok) {
    return {
      path: relativePath,
      kind: "file",
      sha256: sha256Hex(read.value),
    };
  }
  return {
    path: relativePath,
    kind: classifyFailure(read.diagnostics[0]?.code),
    sha256: null,
  };
}

type DirectoryState = "directory" | "missing" | "non-regular" | "error";

function inspectSkillDirectory(
  rootReal: string,
  relativeDir: string,
): DirectoryState {
  const resolved = resolveContainedPath(rootReal, relativeDir, {
    forWrite: false,
  });
  if (!resolved.ok) {
    const code = resolved.diagnostics[0]?.code;
    if (code === "FS_NOT_FOUND") return "missing";
    if (
      code === "FS_SYMLINK" ||
      code === "FS_ESCAPE" ||
      code === "FS_NOT_REGULAR_FILE" ||
      code === "FS_NOT_DIRECTORY"
    ) {
      return "non-regular";
    }
    return "error";
  }
  try {
    const info = lstatSync(resolved.value);
    if (info.isSymbolicLink()) return "non-regular";
    if (info.isDirectory()) return "directory";
    return "non-regular";
  } catch (error) {
    if (errorCode(error) === "ENOENT") return "missing";
    return "error";
  }
}

function collectUnexpectedEntries(
  rootReal: string,
  skill: PackSkillRecord,
  checked: Set<string>,
  diagnostics: Diagnostic[],
): string[] {
  const resolved = resolveContainedPath(rootReal, skill.path, {
    forWrite: false,
  });
  if (!resolved.ok) return [];
  try {
    const info = lstatSync(resolved.value);
    if (info.isSymbolicLink() || !info.isDirectory()) return [];
  } catch {
    return [];
  }

  const expectedFiles = new Set(skill.files.map((file) => file.path));
  const ancestorDirs = new Set<string>();
  for (const file of skill.files) {
    let current = file.path;
    while (current.length > skill.path.length) {
      const slash = current.lastIndexOf("/");
      if (slash <= 0) break;
      current = current.slice(0, slash);
      if (current === skill.path) break;
      if (current.startsWith(`${skill.path}/`)) ancestorDirs.add(current);
    }
  }

  const unexpected: string[] = [];
  let visited = 0;

  const visit = (
    absoluteDir: string,
    relativeDir: string,
    depth: number,
  ): void => {
    let names: string[];
    try {
      names = readdirSync(absoluteDir).sort(compareStrings);
    } catch {
      diagnostics.push(
        stateDiagnostic(
          "PACK_STATE_FILE_READ_ERROR",
          `Cannot list pack-owned directory '${relativeDir}'.`,
          "Check filesystem permissions and retry.",
          relativeDir,
        ),
      );
      return;
    }
    for (const name of names) {
      if (visited >= MAX_PACK_SCAN_ENTRIES) return;
      visited += 1;
      const relativePath = `${relativeDir}/${name}`;
      const absolutePath = join(absoluteDir, name);
      let childInfo: Stats;
      try {
        childInfo = lstatSync(absolutePath);
      } catch {
        if (
          !expectedFiles.has(relativePath) &&
          !ancestorDirs.has(relativePath)
        ) {
          diagnostics.push(
            stateDiagnostic(
              "PACK_STATE_FILE_READ_ERROR",
              `Cannot inspect pack-owned entry '${relativePath}'.`,
              "Check filesystem permissions and retry.",
              relativePath,
            ),
          );
        }
        continue;
      }
      if (childInfo.isDirectory()) {
        if (!ancestorDirs.has(relativePath)) {
          unexpected.push(relativePath);
          continue;
        }
        if (depth < MAX_PACK_SCAN_DEPTH) {
          visit(absolutePath, relativePath, depth + 1);
        }
        continue;
      }
      checked.add(relativePath);
      if (expectedFiles.has(relativePath)) continue;
      if (childInfo.isSymbolicLink()) {
        unexpected.push(relativePath);
        continue;
      }
      unexpected.push(relativePath);
    }
  };

  visit(resolved.value, skill.path, 0);
  return unexpected;
}

/**
 * Read-only pack-state loader. Reads `dogent.pack-lock.json` without following
 * final symlinks, parses it only to discover owned skill directories, and
 * hashes declared files byte-for-byte without normalization.
 */
export function loadPackState(rootReal: string): PackStateLoadResult {
  const checked = new Set<string>();
  const diagnostics: Diagnostic[] = [];
  let lockBytes: Uint8Array | null = null;

  checked.add(PACK_LOCK_FILE);
  const lockRead = readFileSafe(rootReal, PACK_LOCK_FILE);
  if (!lockRead.ok) {
    const code = lockRead.diagnostics[0]?.code;
    if (code === "FS_NOT_FOUND") {
      checked.delete(PACK_LOCK_FILE);
    } else if (
      code === "FS_SYMLINK" ||
      code === "FS_ESCAPE" ||
      code === "FS_NOT_REGULAR_FILE" ||
      code === "FS_NOT_DIRECTORY"
    ) {
      diagnostics.push(
        stateDiagnostic(
          "PACK_STATE_FILE_NON_REGULAR",
          `Pack lock '${PACK_LOCK_FILE}' is not a regular file.`,
          `Replace the symlink or non-regular entry with a regular ${PACK_LOCK_FILE} file.`,
          PACK_LOCK_FILE,
        ),
      );
    } else {
      diagnostics.push(
        stateDiagnostic(
          "PACK_STATE_FILE_READ_ERROR",
          `Pack lock '${PACK_LOCK_FILE}' cannot be read.`,
          "Check filesystem permissions and retry.",
          PACK_LOCK_FILE,
        ),
      );
    }
  } else {
    lockBytes = lockRead.value;
  }

  const snapshot: PackStateSnapshot = { files: [], unexpectedFiles: [] };
  if (lockBytes !== null) {
    const parsed = parsePackLock(lockBytes, { path: PACK_LOCK_FILE });
    if (parsed.lock !== null) {
      const files: PackLiveFileState[] = [];
      const unexpected: string[] = [];
      for (const pack of parsed.lock.packs) {
        for (const skill of pack.skills) {
          const dirState = inspectSkillDirectory(rootReal, skill.path);
          for (const file of skill.files) {
            checked.add(file.path);
            if (dirState === "directory") {
              files.push(inspectPackFile(rootReal, file.path));
            } else if (dirState === "missing") {
              files.push({ path: file.path, kind: "missing", sha256: null });
            } else if (dirState === "non-regular") {
              files.push({
                path: file.path,
                kind: "non-regular",
                sha256: null,
              });
            } else {
              files.push({ path: file.path, kind: "error", sha256: null });
            }
          }
          if (dirState === "directory") {
            unexpected.push(
              ...collectUnexpectedEntries(
                rootReal,
                skill,
                checked,
                diagnostics,
              ),
            );
          }
        }
      }
      files.sort((a, b) => compareStrings(a.path, b.path));
      snapshot.files = files;
      snapshot.unexpectedFiles = [...new Set(unexpected)].sort(compareStrings);
    }
  }

  const normalizedDocs: string[] = [];
  for (const doc of checked) {
    const normalized = normalizeProjectPath(doc);
    if (normalized.ok) normalizedDocs.push(normalized.path);
  }
  normalizedDocs.sort(compareStrings);

  return {
    lock: lockBytes,
    snapshot,
    checkedDocuments: [...new Set(normalizedDocs)],
    diagnostics: sortDiagnostics(diagnostics),
  };
}
