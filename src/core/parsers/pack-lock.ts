import { createHash } from "node:crypto";
import type { Diagnostic } from "../diagnostics.js";
import { sortDiagnostics } from "../diagnostics.js";
import { normalizeProjectPath, isPathWithin } from "../paths.js";
import { parseStrictJson } from "../strict-json.js";
import type { Lockfile } from "./lock.js";
import type {
  ProjectSkillDirectoryEntry,
  ProjectSkillsSnapshot,
} from "./project-skills.js";
import {
  SKILL_PACK_MANIFEST_VERSION,
  isValidInstalledSkillId,
  isValidSkillPackId,
  isValidSkillPackSkillName,
  isValidSkillPackVersion,
  isReservedInstalledSkillId,
  isReservedSkillPackId,
} from "./skill-pack.js";

export const PACK_LOCK_FILE = "dogent.pack-lock.json";
export const PACK_LOCKFILE_VERSION = 1;

export const PACK_LOCK_DIAGNOSTIC_CODES = [
  "PACK_LOCK_KEY_MISSING",
  "PACK_LOCK_KEY_UNKNOWN",
  "PACK_LOCK_VERSION_INVALID",
  "PACK_LOCK_PACKS_INVALID",
  "PACK_LOCK_ENTRY_INVALID",
  "PACK_LOCK_ID_INVALID",
  "PACK_LOCK_ID_RESERVED",
  "PACK_LOCK_ID_DUPLICATE",
  "PACK_LOCK_MANIFEST_VERSION_INVALID",
  "PACK_LOCK_VERSION_VALUE_INVALID",
  "PACK_LOCK_SOURCE_INVALID",
  "PACK_LOCK_SOURCE_LOCATOR_INVALID",
  "PACK_LOCK_SOURCE_COMMIT_INVALID",
  "PACK_LOCK_SHA256_INVALID",
  "PACK_LOCK_CONTENT_HASH_MISMATCH",
  "PACK_LOCK_SKILLS_INVALID",
  "PACK_LOCK_SKILL_ENTRY_INVALID",
  "PACK_LOCK_SKILL_ID_INVALID",
  "PACK_LOCK_SKILL_ID_RESERVED",
  "PACK_LOCK_SKILL_ID_DUPLICATE",
  "PACK_LOCK_SKILL_PATH_INVALID",
  "PACK_LOCK_SKILL_PATH_MISMATCH",
  "PACK_LOCK_SKILL_PATH_DUPLICATE",
  "PACK_LOCK_FILES_INVALID",
  "PACK_LOCK_FILE_ENTRY_INVALID",
  "PACK_LOCK_FILE_PATH_INVALID",
  "PACK_LOCK_FILE_PATH_OUTSIDE_SKILL",
  "PACK_LOCK_FILE_PATH_DUPLICATE",
  "PACK_LOCK_FILE_PATH_OVERLAP",
  "PACK_LOCK_SKILL_MD_MISSING",
] as const;

export type PackLockDiagnosticCode =
  (typeof PACK_LOCK_DIAGNOSTIC_CODES)[number];

export const PACK_STATE_DIAGNOSTIC_CODES = [
  "PACK_STATE_FILE_MISSING",
  "PACK_STATE_FILE_MODIFIED",
  "PACK_STATE_FILE_NON_REGULAR",
  "PACK_STATE_FILE_READ_ERROR",
  "PACK_STATE_UNEXPECTED_FILE",
  "PACK_STATE_CONTENT_HASH_MISMATCH",
] as const;

export type PackStateDiagnosticCode =
  (typeof PACK_STATE_DIAGNOSTIC_CODES)[number];

export const PACK_COLLISION_DIAGNOSTIC_CODES = [
  "PACK_COLLISION_CORE_ARTIFACT",
  "PACK_COLLISION_PROJECT_SKILL",
] as const;

export type PackCollisionDiagnosticCode =
  (typeof PACK_COLLISION_DIAGNOSTIC_CODES)[number];

export type PackDiagnosticCode =
  | PackLockDiagnosticCode
  | PackStateDiagnosticCode
  | PackCollisionDiagnosticCode;

export interface PackFileRecord {
  path: string;
  sha256: string;
}

export interface PackSkillRecord {
  id: string;
  path: string;
  files: readonly PackFileRecord[];
}

export type PackSource =
  | { kind: "local"; locator: string }
  | { kind: "git"; locator: string; commit: string };

export interface PackRecord {
  id: string;
  manifestVersion: 1;
  version: string;
  source: PackSource;
  manifestSha256: string;
  contentSha256: string;
  skills: readonly PackSkillRecord[];
}

export interface PackLock {
  lockfileVersion: 1;
  packs: readonly PackRecord[];
}

export type PackLiveFileKind =
  | "file"
  | "missing"
  | "non-regular"
  | "error";

export interface PackLiveFileState {
  path: string;
  kind: PackLiveFileKind;
  sha256: string | null;
}

export interface PackStateSnapshot {
  /** Live state for every pack-owned file path inspected by the adapter. */
  files: readonly PackLiveFileState[];
  /** Project-relative entries under pack-owned skill directories not declared by the lock. */
  unexpectedFiles: readonly string[];
}

export interface PackLockParseOptions {
  /** Project-relative document path attached to every diagnostic. */
  path?: string | null;
}

export interface PackLockParseResult {
  /** Present only when no error-severity diagnostic was emitted. */
  lock: PackLock | null;
  /** Deterministic canonical order (spec §9.1). */
  diagnostics: Diagnostic[];
}

export interface ValidatePackStateInput {
  lock: PackLock | null;
  /** Live filesystem snapshot; when omitted only collision checks run. */
  snapshot?: PackStateSnapshot;
  coreLock?: Lockfile | null;
  projectSkills?: ProjectSkillsSnapshot;
}

export interface ValidatePackStateResult {
  diagnostics: Diagnostic[];
}

type Reporter = (
  code: PackLockDiagnosticCode,
  message: string,
  remediation: string,
) => void;

const ROOT_KEYS = ["lockfileVersion", "packs"] as const;
const PACK_KEYS = [
  "id",
  "manifestVersion",
  "version",
  "source",
  "manifestSha256",
  "contentSha256",
  "skills",
] as const;
const SOURCE_KEYS = ["kind", "locator", "commit"] as const;
const SKILL_KEYS = ["id", "path", "files"] as const;
const FILE_KEYS = ["path", "sha256"] as const;

const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const COMMIT_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const URL_USERINFO_PATTERN =
  /[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/?#\s]*@/;

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function compareStrings(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOwn(record: Record<string, unknown>, key: string): boolean {
  return Object.hasOwn(record, key);
}

function packDiagnostic(
  code: PackDiagnosticCode,
  message: string,
  remediation: string,
  path: string | null,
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

function validateKeys(
  record: Record<string, unknown>,
  allowed: readonly string[],
  required: readonly string[],
  context: string,
  report: Reporter,
): void {
  for (const key of required) {
    if (!hasOwn(record, key)) {
      report(
        "PACK_LOCK_KEY_MISSING",
        `Missing required key '${key}' in ${context}.`,
        `Add '${key}' to ${context} with a valid v1 value.`,
      );
    }
  }
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) {
      report(
        "PACK_LOCK_KEY_UNKNOWN",
        `Unknown key '${key}' in ${context}.`,
        `Remove '${key}' from ${context}; unknown pack lock keys are rejected.`,
      );
    }
  }
}

function isValidLocalLocator(value: string): boolean {
  if (
    value.length === 0 ||
    hasControlCharacter(value) ||
    value.includes("\\") ||
    /^[A-Za-z]:/.test(value) ||
    value === "/"
  ) {
    return false;
  }
  const parts = value.startsWith("/")
    ? value.slice(1).split("/")
    : value.split("/");
  if (parts.length === 0) return false;
  return parts.every((part) => part !== "" && part !== "." && part !== "..");
}

function isValidGitLocator(value: string): boolean {
  if (value.length === 0 || hasControlCharacter(value)) return false;
  return !URL_USERINFO_PATTERN.test(value);
}

function validateSha256(
  value: unknown,
  label: string,
  report: Reporter,
): string | null {
  if (typeof value !== "string") {
    report(
      "PACK_LOCK_SHA256_INVALID",
      `'${label}' must be a 64-character lowercase hexadecimal SHA-256 hash.`,
      `Set '${label}' to the exact-byte SHA-256 hash.`,
    );
    return null;
  }
  if (!SHA256_PATTERN.test(value)) {
    report(
      "PACK_LOCK_SHA256_INVALID",
      `'${label}' must be 64 lowercase hexadecimal characters.`,
      `Set '${label}' to the exact-byte SHA-256 hash.`,
    );
    return null;
  }
  return value;
}

function parseSource(
  value: unknown,
  context: string,
  report: Reporter,
): PackSource | null {
  if (!isPlainRecord(value)) {
    report(
      "PACK_LOCK_SOURCE_INVALID",
      `${context} must be a local or git source object.`,
      "Use { kind: 'local', locator } or { kind: 'git', locator, commit }.",
    );
    return null;
  }
  let valid = true;
  for (const key of ["kind", "locator"]) {
    if (!hasOwn(value, key)) {
      report(
        "PACK_LOCK_KEY_MISSING",
        `Missing required key '${key}' in ${context}.`,
        `Add '${key}' to ${context}.`,
      );
      valid = false;
    }
  }
  for (const key of Object.keys(value)) {
    if (!(SOURCE_KEYS as readonly string[]).includes(key)) {
      report(
        "PACK_LOCK_KEY_UNKNOWN",
        `Unknown key '${key}' in ${context}.`,
        "Use only kind, locator and (for git) commit in a pack source.",
      );
      valid = false;
    }
  }

  let kind: "local" | "git" | null = null;
  if (hasOwn(value, "kind")) {
    if (value.kind === "local" || value.kind === "git") {
      kind = value.kind;
    } else {
      report(
        "PACK_LOCK_SOURCE_INVALID",
        `${context}.kind must be 'local' or 'git'.`,
        "Set the source kind to 'local' or 'git'.",
      );
      valid = false;
    }
  }

  if (kind === "local" && hasOwn(value, "commit")) {
    report(
      "PACK_LOCK_KEY_UNKNOWN",
      `${context} is a local source and must not contain 'commit'.`,
      "Remove 'commit' from local sources.",
    );
    valid = false;
  }

  let locator: string | null = null;
  if (hasOwn(value, "locator")) {
    const rawLocator = value.locator;
    if (typeof rawLocator !== "string" || rawLocator.length === 0) {
      report(
        "PACK_LOCK_SOURCE_LOCATOR_INVALID",
        `${context}.locator must be a non-empty string.`,
        "Record the local directory path or Git repository locator.",
      );
      valid = false;
    } else if (kind === "local" && !isValidLocalLocator(rawLocator)) {
      report(
        "PACK_LOCK_SOURCE_LOCATOR_INVALID",
        `${context}.locator must be a canonical local path without control characters, backslashes or traversal segments.`,
        "Record a canonical POSIX local path without '.', '..' or empty segments.",
      );
      valid = false;
    } else if (kind === "git" && !isValidGitLocator(rawLocator)) {
      report(
        "PACK_LOCK_SOURCE_LOCATOR_INVALID",
        `${context}.locator must not contain control characters or embedded URL userinfo.`,
        "Use a Git URL or path without credentials; delegate authentication to Git.",
      );
      valid = false;
    } else {
      locator = rawLocator;
    }
  }

  if (kind === "local") {
    if (valid && locator !== null) return { kind: "local", locator };
    return null;
  }
  if (kind === "git") {
    let commit: string | null = null;
    if (!hasOwn(value, "commit")) {
      report(
        "PACK_LOCK_KEY_MISSING",
        `Missing required key 'commit' in ${context}.`,
        "Record the pinned 40- or 64-character lowercase Git commit SHA.",
      );
      valid = false;
    } else if (
      typeof value.commit !== "string" ||
      !COMMIT_PATTERN.test(value.commit)
    ) {
      report(
        "PACK_LOCK_SOURCE_COMMIT_INVALID",
        `${context}.commit must be a 40- or 64-character lowercase hexadecimal commit SHA.`,
        "Record the exact resolved Git commit SHA.",
      );
      valid = false;
    } else {
      commit = value.commit;
    }
    if (valid && locator !== null && commit !== null) {
      return { kind: "git", locator, commit };
    }
  }
  return null;
}

function pathsOverlap(left: string, right: string): boolean {
  if (left === right) return false;
  return isPathWithin(left, right) || isPathWithin(right, left);
}

/**
 * Computes the canonical pack content hash from file paths and file hashes.
 *
 * Lines are sorted by file path and encoded as UTF-8 `${path}\0${sha256}\n`.
 * The helper does not normalize line endings or rewrite paths.
 */
export function computePackContentSha256(
  files: readonly Pick<PackFileRecord, "path" | "sha256">[],
): string {
  const sorted = [...files].sort((a, b) => compareStrings(a.path, b.path));
  const hash = createHash("sha256");
  for (const file of sorted) {
    hash.update(`${file.path}\u0000${file.sha256}\n`, "utf8");
  }
  return hash.digest("hex");
}

/**
 * Parses and validates `dogent.pack-lock.json` as strict UTF-8 JSON.
 *
 * Pack ownership is completely separate from `dogent.lock.json`: only pack
 * skills under `.opencode/skills/<installed-skill-id>/` are accepted. Schema,
 * ownership and content hash invariants are aggregated in canonical order.
 */
export function parsePackLock(
  input: string | Uint8Array,
  options: PackLockParseOptions = {},
): PackLockParseResult {
  const path = options.path ?? PACK_LOCK_FILE;
  const json = parseStrictJson(input, { path, category: "project-skills" });
  if (!json.ok) {
    return { lock: null, diagnostics: json.diagnostics };
  }

  const diagnostics: Diagnostic[] = [];
  const report: Reporter = (code, message, remediation) => {
    diagnostics.push(packDiagnostic(code, message, remediation, path));
  };

  const root = json.value;
  validateKeys(root, ROOT_KEYS, ROOT_KEYS, "the pack lock root", report);

  if (hasOwn(root, "lockfileVersion")) {
    const value = root.lockfileVersion;
    if (
      typeof value !== "number" ||
      !Number.isInteger(value) ||
      value !== PACK_LOCKFILE_VERSION
    ) {
      report(
        "PACK_LOCK_VERSION_INVALID",
        "lockfileVersion must be the integer 1.",
        "Set 'lockfileVersion' to 1; v1 has no other supported pack lock version.",
      );
    }
  }

  const packs: PackRecord[] = [];
  if (hasOwn(root, "packs")) {
    const rawPacks = root.packs;
    if (!Array.isArray(rawPacks)) {
      report(
        "PACK_LOCK_PACKS_INVALID",
        "'packs' must be an array of pack records.",
        "Set 'packs' to an array; an empty array is valid when no pack is installed.",
      );
    } else {
      const seenPackIds = new Set<string>();
      const seenSkillIds = new Set<string>();
      const seenSkillPaths = new Set<string>();
      const seenFilePaths = new Set<string>();
      const seenFilePathsList: string[] = [];

      for (const [packIndex, rawPack] of rawPacks.entries()) {
        const context = `packs[${packIndex}]`;
        if (!isPlainRecord(rawPack)) {
          report(
            "PACK_LOCK_ENTRY_INVALID",
            `${context} must be an object.`,
            "Replace the pack entry with a pack lock record.",
          );
          continue;
        }
        const beforePack = diagnostics.length;
        validateKeys(rawPack, PACK_KEYS, PACK_KEYS, `'${context}'`, report);

        let packId: string | null = null;
        if (hasOwn(rawPack, "id")) {
          const rawId = rawPack.id;
          if (typeof rawId !== "string" || !isValidSkillPackId(rawId)) {
            report(
              "PACK_LOCK_ID_INVALID",
              `${context}.id must match the portable pack ID grammar.`,
              "Use lowercase letters/digits separated by single hyphens, starting with a letter.",
            );
          } else if (isReservedSkillPackId(rawId)) {
            report(
              "PACK_LOCK_ID_RESERVED",
              `${context}.id '${rawId}' is reserved.`,
              "Choose a pack ID other than 'dogent' or 'core'.",
            );
          } else if (seenPackIds.has(rawId)) {
            report(
              "PACK_LOCK_ID_DUPLICATE",
              `Duplicate pack ID '${rawId}' at ${context}.`,
              "Record each installed pack ID once.",
            );
          } else {
            seenPackIds.add(rawId);
            packId = rawId;
          }
        }

        if (hasOwn(rawPack, "manifestVersion")) {
          const value = rawPack.manifestVersion;
          if (
            typeof value !== "number" ||
            !Number.isInteger(value) ||
            value !== SKILL_PACK_MANIFEST_VERSION
          ) {
            report(
              "PACK_LOCK_MANIFEST_VERSION_INVALID",
              `${context}.manifestVersion must be the integer 1.`,
              "Set 'manifestVersion' to 1.",
            );
          }
        }

        let version: string | null = null;
        if (hasOwn(rawPack, "version")) {
          const rawVersion = rawPack.version;
          if (
            typeof rawVersion !== "string" ||
            !isValidSkillPackVersion(rawVersion)
          ) {
            report(
              "PACK_LOCK_VERSION_VALUE_INVALID",
              `${context}.version must be a SemVer 2.0.0 string.`,
              "Record the exact pack version in MAJOR.MINOR.PATCH form.",
            );
          } else {
            version = rawVersion;
          }
        }

        const source = hasOwn(rawPack, "source")
          ? parseSource(rawPack.source, `${context}.source`, report)
          : null;

        const manifestSha256 = hasOwn(rawPack, "manifestSha256")
          ? validateSha256(
              rawPack.manifestSha256,
              `${context}.manifestSha256`,
              report,
            )
          : null;
        const contentSha256 = hasOwn(rawPack, "contentSha256")
          ? validateSha256(
              rawPack.contentSha256,
              `${context}.contentSha256`,
              report,
            )
          : null;

        const skills: PackSkillRecord[] = [];
        const contentFiles: PackFileRecord[] = [];
        let contentFilesComputable = true;
        let rawSkillsValid = false;

        if (hasOwn(rawPack, "skills")) {
          const rawSkills = rawPack.skills;
          if (!Array.isArray(rawSkills) || rawSkills.length === 0) {
            report(
              "PACK_LOCK_SKILLS_INVALID",
              `${context}.skills must be a non-empty array of installed skill records.`,
              "Record at least one pack skill with its installed path and files.",
            );
            contentFilesComputable = false;
          } else {
            rawSkillsValid = true;
            for (const [skillIndex, rawSkill] of rawSkills.entries()) {
              const skillContext = `${context}.skills[${skillIndex}]`;
              if (!isPlainRecord(rawSkill)) {
                report(
                  "PACK_LOCK_SKILL_ENTRY_INVALID",
                  `${skillContext} must be an object.`,
                  "Replace the skill entry with an installed skill record.",
                );
                contentFilesComputable = false;
                continue;
              }
              const beforeSkill = diagnostics.length;
              validateKeys(
                rawSkill,
                SKILL_KEYS,
                SKILL_KEYS,
                `'${skillContext}'`,
                report,
              );

              let skillId: string | null = null;
              if (hasOwn(rawSkill, "id")) {
                const rawId = rawSkill.id;
                if (typeof rawId !== "string") {
                  report(
                    "PACK_LOCK_SKILL_ID_INVALID",
                    `${skillContext}.id must be a string.`,
                    "Set the installed skill ID to '<pack-id>-<skill-name>'.",
                  );
                } else if (isReservedInstalledSkillId(rawId)) {
                  report(
                    "PACK_LOCK_SKILL_ID_RESERVED",
                    `${skillContext}.id '${rawId}' uses the reserved 'dogent-*' namespace.`,
                    "Choose a pack ID and skill name whose installed ID does not start with 'dogent-'.",
                  );
                } else if (!isValidInstalledSkillId(rawId)) {
                  report(
                    "PACK_LOCK_SKILL_ID_INVALID",
                    `${skillContext}.id '${rawId}' must be a valid installed skill ID of at most 64 characters.`,
                    "Use '<pack-id>-<skill-name>' in portable kebab-case.",
                  );
                } else {
                  let composed = true;
                  if (packId !== null) {
                    const prefix = `${packId}-`;
                    const suffix = rawId.startsWith(prefix)
                      ? rawId.slice(prefix.length)
                      : "";
                    if (
                      !rawId.startsWith(prefix) ||
                      !isValidSkillPackSkillName(suffix)
                    ) {
                      report(
                        "PACK_LOCK_SKILL_ID_INVALID",
                        `${skillContext}.id '${rawId}' must equal '${packId}-<skill-name>'.`,
                        "Use the installed ID formed from this pack ID and a portable skill name.",
                      );
                      composed = false;
                    }
                  }
                  if (composed) {
                    if (seenSkillIds.has(rawId)) {
                      report(
                        "PACK_LOCK_SKILL_ID_DUPLICATE",
                        `Duplicate installed skill ID '${rawId}' at ${skillContext}.`,
                        "Record each installed pack skill ID once.",
                      );
                    } else {
                      seenSkillIds.add(rawId);
                      skillId = rawId;
                    }
                  }
                }
              }

              let skillPath: string | null = null;
              if (hasOwn(rawSkill, "path")) {
                const rawPath = rawSkill.path;
                if (typeof rawPath !== "string") {
                  report(
                    "PACK_LOCK_SKILL_PATH_INVALID",
                    `${skillContext}.path must be a string.`,
                    "Set the skill path to '.opencode/skills/<installed-skill-id>'.",
                  );
                } else {
                  const normalized = normalizeProjectPath(rawPath, {
                    path,
                    category: "project-skills",
                  });
                  if (!normalized.ok || normalized.path !== rawPath) {
                    report(
                      "PACK_LOCK_SKILL_PATH_INVALID",
                      `${skillContext}.path must be a canonical project-relative POSIX directory path.`,
                      "Use '.opencode/skills/<installed-skill-id>' without '.', '..', backslashes or NUL.",
                    );
                  } else {
                    const expectedId =
                      skillId ??
                      (typeof rawSkill.id === "string"
                        ? rawSkill.id
                        : null);
                    const expectedPath =
                      expectedId === null
                        ? null
                        : `.opencode/skills/${expectedId}`;
                    if (expectedPath !== null && rawPath !== expectedPath) {
                      report(
                        "PACK_LOCK_SKILL_PATH_MISMATCH",
                        `${skillContext}.path must equal '${expectedPath}'.`,
                        "Derive the installed skill directory directly from the installed skill ID.",
                      );
                    } else if (seenSkillPaths.has(rawPath)) {
                      report(
                        "PACK_LOCK_SKILL_PATH_DUPLICATE",
                        `Duplicate pack skill path '${rawPath}' at ${skillContext}.`,
                        "Record each installed pack skill directory once.",
                      );
                    } else {
                      seenSkillPaths.add(rawPath);
                      skillPath = rawPath;
                    }
                  }
                }
              }

              const files: PackFileRecord[] = [];
              let filesArrayValid = false;
              if (hasOwn(rawSkill, "files")) {
                const rawFiles = rawSkill.files;
                if (!Array.isArray(rawFiles)) {
                  report(
                    "PACK_LOCK_FILES_INVALID",
                    `${skillContext}.files must be an array of file records.`,
                    "Record every pack-owned file below the skill directory.",
                  );
                  contentFilesComputable = false;
                } else {
                  filesArrayValid = true;
                  let allEntriesValid = true;
                  for (const [fileIndex, rawFile] of rawFiles.entries()) {
                    const fileContext = `${skillContext}.files[${fileIndex}]`;
                    if (!isPlainRecord(rawFile)) {
                      report(
                        "PACK_LOCK_FILE_ENTRY_INVALID",
                        `${fileContext} must be an object.`,
                        "Replace the file entry with { path, sha256 }.",
                      );
                      allEntriesValid = false;
                      contentFilesComputable = false;
                      continue;
                    }
                    const beforeFile = diagnostics.length;
                    validateKeys(
                      rawFile,
                      FILE_KEYS,
                      FILE_KEYS,
                      `'${fileContext}'`,
                      report,
                    );

                    let filePath: string | null = null;
                    if (hasOwn(rawFile, "path")) {
                      const rawPath = rawFile.path;
                      if (typeof rawPath !== "string") {
                        report(
                          "PACK_LOCK_FILE_PATH_INVALID",
                          `${fileContext}.path must be a string.`,
                          "Use a canonical project-relative POSIX file path below the skill directory.",
                        );
                      } else {
                        const normalized = normalizeProjectPath(rawPath, {
                          path,
                          category: "project-skills",
                        });
                        if (!normalized.ok || normalized.path !== rawPath) {
                          report(
                            "PACK_LOCK_FILE_PATH_INVALID",
                            `${fileContext}.path must be a canonical project-relative POSIX file path.`,
                            "Use normalized relative POSIX paths without '.', '..', backslashes or NUL.",
                          );
                        } else {
                          filePath = rawPath;
                        }
                      }
                    }

                    let fileSha: string | null = null;
                    if (hasOwn(rawFile, "sha256")) {
                      fileSha = validateSha256(
                        rawFile.sha256,
                        `${fileContext}.sha256`,
                        report,
                      );
                    }

                    const entryDiagnostics = diagnostics.length > beforeFile;
                    if (entryDiagnostics) allEntriesValid = false;
                    if (filePath === null || fileSha === null) {
                      allEntriesValid = false;
                      contentFilesComputable = false;
                    } else {
                      if (skillPath !== null) {
                        if (!filePath.startsWith(`${skillPath}/`)) {
                          report(
                            "PACK_LOCK_FILE_PATH_OUTSIDE_SKILL",
                            `${fileContext}.path '${filePath}' is outside skill directory '${skillPath}'.`,
                            "Keep every pack-owned file below its installed skill directory.",
                          );
                          allEntriesValid = false;
                        }
                      }
                      if (seenFilePaths.has(filePath)) {
                        report(
                          "PACK_LOCK_FILE_PATH_DUPLICATE",
                          `Duplicate pack-owned file path '${filePath}' at ${fileContext}.`,
                          "Record each pack-owned file path once across all packs.",
                        );
                        allEntriesValid = false;
                      } else {
                        for (const existing of seenFilePathsList) {
                          if (pathsOverlap(existing, filePath)) {
                            report(
                              "PACK_LOCK_FILE_PATH_OVERLAP",
                              `Pack-owned file path '${filePath}' overlaps '${existing}' at ${fileContext}.`,
                              "Keep every pack-owned file path disjoint from other pack files and directories.",
                            );
                            allEntriesValid = false;
                          }
                        }
                        seenFilePaths.add(filePath);
                        seenFilePathsList.push(filePath);
                      }
                      files.push({ path: filePath, sha256: fileSha });
                      if (!entryDiagnostics) {
                        contentFiles.push({ path: filePath, sha256: fileSha });
                      } else {
                        contentFilesComputable = false;
                      }
                    }
                  }
                  if (!allEntriesValid) contentFilesComputable = false;
                  if (filesArrayValid) {
                    const skillMd =
                      skillPath === null
                        ? null
                        : `${skillPath}/SKILL.md`;
                    if (
                      skillMd !== null &&
                      !files.some((file) => file.path === skillMd)
                    ) {
                      report(
                        "PACK_LOCK_SKILL_MD_MISSING",
                        `${skillContext}.files must include '${skillMd}'.`,
                        "Record the skill's SKILL.md and its exact-byte hash.",
                      );
                    }
                  }
                }
              }
              if (diagnostics.length > beforeSkill || packId === null) {
                contentFilesComputable = false;
              } else if (skillId !== null && skillPath !== null) {
                const sortedFiles = [...files].sort((a, b) =>
                  compareStrings(a.path, b.path),
                );
                skills.push({
                  id: skillId,
                  path: skillPath,
                  files: sortedFiles,
                });
              }
            }
          }
        }

        if (
          rawSkillsValid &&
          contentFilesComputable &&
          contentSha256 !== null
        ) {
          const computed = computePackContentSha256(contentFiles);
          if (computed !== contentSha256) {
            report(
              "PACK_LOCK_CONTENT_HASH_MISMATCH",
              `${context}.contentSha256 does not match the canonical pack file list.`,
              "Recompute contentSha256 from the sorted path and SHA-256 records.",
            );
          }
        }

        if (
          diagnostics.length === beforePack &&
          packId !== null &&
          version !== null &&
          source !== null &&
          manifestSha256 !== null &&
          contentSha256 !== null
        ) {
          skills.sort((a, b) => compareStrings(a.id, b.id));
          packs.push({
            id: packId,
            manifestVersion: SKILL_PACK_MANIFEST_VERSION,
            version,
            source,
            manifestSha256,
            contentSha256,
            skills,
          });
        }
      }
    }
  }

  if (diagnostics.length > 0) {
    return { lock: null, diagnostics: sortDiagnostics(diagnostics) };
  }

  packs.sort((a, b) => compareStrings(a.id, b.id));
  return {
    lock: {
      lockfileVersion: PACK_LOCKFILE_VERSION,
      packs,
    },
    diagnostics: [],
  };
}

function stateDiagnostic(
  code: PackStateDiagnosticCode | PackCollisionDiagnosticCode,
  message: string,
  remediation: string,
  path: string,
): Diagnostic {
  return packDiagnostic(code, message, remediation, path);
}

function normalizeOptionalPath(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const normalized = normalizeProjectPath(value);
  return normalized.ok ? normalized.path : null;
}

function entryMatchesPackSkill(
  entry: ProjectSkillDirectoryEntry,
  skill: PackSkillRecord,
): boolean {
  if (entry.kind !== "directory") return false;
  if (normalizeOptionalPath(entry.resolvedPath) !== skill.path) return false;
  const skillMdPath = `${skill.path}/SKILL.md`;
  if (typeof entry.skillMd !== "string") return false;
  if (normalizeOptionalPath(entry.skillMdResolvedPath) !== skillMdPath) {
    return false;
  }

  const expectedFiles = new Map<string, string>();
  for (const file of skill.files) {
    if (file.path === skillMdPath) continue;
    expectedFiles.set(file.path.slice(skill.path.length + 1), file.path);
  }
  const actualFiles = new Map<string, string>();
  for (const raw of entry.supportingFiles ?? []) {
    const rawPath = typeof raw === "string" ? raw : raw.path;
    const normalizedRel = normalizeOptionalPath(rawPath);
    if (
      normalizedRel === null ||
      normalizedRel === "." ||
      normalizedRel === "SKILL.md" ||
      actualFiles.has(normalizedRel)
    ) {
      return false;
    }
    const expectedPath = `${skill.path}/${normalizedRel}`;
    let resolved: string | null;
    if (typeof raw === "string" || raw.resolvedPath === undefined || raw.resolvedPath === null) {
      resolved = expectedPath;
    } else {
      resolved = normalizeOptionalPath(raw.resolvedPath);
    }
    if (resolved !== expectedPath) return false;
    actualFiles.set(normalizedRel, expectedPath);
  }
  if (actualFiles.size !== expectedFiles.size) return false;
  for (const [relative, expectedPath] of expectedFiles) {
    if (actualFiles.get(relative) !== expectedPath) return false;
  }
  return true;
}

/**
 * Validates live pack files, unexpected entries, content hashes and ownership
 * collisions against Core lock artifacts and Project Skills.
 *
 * This function is pure: filesystem inspection belongs to the I/O adapter.
 */
export function validatePackState(
  input: ValidatePackStateInput,
): ValidatePackStateResult {
  const { lock } = input;
  if (lock === null) return { diagnostics: [] };
  const diagnostics: Diagnostic[] = [];
  const snapshot = input.snapshot;

  if (snapshot !== undefined) {
    const live = new Map<string, PackLiveFileState>();
    for (const state of snapshot.files) live.set(state.path, state);
    const expectedPaths = new Set<string>();

    for (const pack of lock.packs) {
      for (const skill of pack.skills) {
        const actualFiles: PackFileRecord[] = [];
        let allFilesReadable = true;
        for (const file of skill.files) {
          expectedPaths.add(file.path);
          const state = live.get(file.path);
          if (state === undefined || state.kind === "missing") {
            diagnostics.push(
              stateDiagnostic(
                "PACK_STATE_FILE_MISSING",
                `Pack-owned file '${file.path}' is missing.`,
                "Restore the pack file or reinstall/update the pack through the explicit pack workflow.",
                file.path,
              ),
            );
            allFilesReadable = false;
            continue;
          }
          if (state.kind === "non-regular") {
            diagnostics.push(
              stateDiagnostic(
                "PACK_STATE_FILE_NON_REGULAR",
                `Pack-owned file '${file.path}' is occupied by a non-regular entry or symlink.`,
                "Replace the entry with the regular pack file or reinstall the pack.",
                file.path,
              ),
            );
            allFilesReadable = false;
            continue;
          }
          if (state.kind === "error" || state.sha256 === null) {
            diagnostics.push(
              stateDiagnostic(
                "PACK_STATE_FILE_READ_ERROR",
                `Pack-owned file '${file.path}' cannot be read.`,
                "Check filesystem permissions and retry, or restore the pack file.",
                file.path,
              ),
            );
            allFilesReadable = false;
            continue;
          }
          actualFiles.push({ path: file.path, sha256: state.sha256 });
          if (state.sha256 !== file.sha256) {
            diagnostics.push(
              stateDiagnostic(
                "PACK_STATE_FILE_MODIFIED",
                `Pack-owned file '${file.path}' differs from its locked SHA-256 hash.`,
                "Review local changes, then reinstall or update the pack through the explicit pack workflow.",
                file.path,
              ),
            );
          }
        }
        if (allFilesReadable && actualFiles.length === skill.files.length) {
          const contentSha = computePackContentSha256(actualFiles);
          if (contentSha !== pack.contentSha256) {
            diagnostics.push(
              stateDiagnostic(
                "PACK_STATE_CONTENT_HASH_MISMATCH",
                `Pack '${pack.id}' content hash differs from the locked contentSha256.`,
                "Review local changes, then reinstall or update the pack through the explicit pack workflow.",
                skill.path,
              ),
            );
          }
        }
      }
    }

    const unexpected = new Set<string>();
    for (const unexpectedPath of snapshot.unexpectedFiles) {
      if (!expectedPaths.has(unexpectedPath)) unexpected.add(unexpectedPath);
    }
    for (const unexpectedPath of [...unexpected].sort(compareStrings)) {
      diagnostics.push(
        stateDiagnostic(
          "PACK_STATE_UNEXPECTED_FILE",
          `Unexpected entry '${unexpectedPath}' exists inside a pack-owned skill directory.`,
          "Remove the unexpected entry or reinstall the pack so ownership matches the lock.",
          unexpectedPath,
        ),
      );
    }
  }

  const coreLock = input.coreLock ?? null;
  if (coreLock !== null) {
    const artifacts = [...coreLock.artifacts].sort((a, b) =>
      compareStrings(a.path, b.path),
    );
    for (const pack of lock.packs) {
      for (const skill of pack.skills) {
        for (const artifact of artifacts) {
          if (
            !isPathWithin(skill.path, artifact.path) &&
            !isPathWithin(artifact.path, skill.path)
          ) {
            continue;
          }
          diagnostics.push(
            stateDiagnostic(
              "PACK_COLLISION_CORE_ARTIFACT",
              `Pack skill '${skill.id}' at '${skill.path}' overlaps Core lock artifact '${artifact.path}'.`,
              "Resolve the overlap by choosing a non-colliding pack skill ID or removing the conflicting artifact ownership.",
              artifact.path,
            ),
          );
        }
      }
    }
  }

  if (input.projectSkills !== undefined) {
    for (const pack of lock.packs) {
      for (const skill of pack.skills) {
        const entries = input.projectSkills.entries.filter(
          (entry) => entry.name === skill.id,
        );
        for (const entry of entries) {
          if (entryMatchesPackSkill(entry, skill)) continue;
          diagnostics.push(
            stateDiagnostic(
              "PACK_COLLISION_PROJECT_SKILL",
              `Existing Project Skills entry '${entry.name}' at '.opencode/skills/${entry.name}' does not match pack-owned skill '${skill.id}'.`,
              "Move the Project Skill to a different ID or remove it so the pack cannot adopt or overwrite it.",
              `.opencode/skills/${entry.name}`,
            ),
          );
        }
      }
    }
  }

  return { diagnostics: sortDiagnostics(diagnostics) };
}
