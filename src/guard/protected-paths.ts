import { isPathWithin, normalizeProjectPath } from "../core/paths.js";
import type { Lockfile } from "../core/parsers/lock.js";
import type { PackLock } from "../core/parsers/pack-lock.js";

export const PROTECTED_PATH_RULE_IDS = [
  "GUARD_INVALID_RESOURCE",
  "GUARD_PROTECTED_PATH",
  "GUARD_PROTECTED_ANCESTOR",
  "GUARD_PROTECTED_SKILL_NAMESPACE",
] as const;

export type ProtectedPathRuleId = (typeof PROTECTED_PATH_RULE_IDS)[number];

/** Files that are always protected from permission-controlled agent edits. */
export const STATIC_PROTECTED_FILES = [
  "dogent.config.json",
  "dogent.lock.json",
  "dogent.pack-lock.json",
] as const;

/** Directories whose full contents are always protected. */
export const STATIC_PROTECTED_DIRECTORIES = [
  ".dogent",
  "docs/plans",
] as const;

/** @deprecated Kept for compatibility; D-39 removed blanket skills-namespace denial. */
export const SKILLS_NAMESPACE = ".opencode/skills";

const USER_OWNED_LOCK_BLOCK_PATHS = new Set(["AGENTS.md", ".gitignore"]);
const WILDCARD_PATTERN = /[*?[\]{}]/;

export interface ProtectedPathSet {
  /** Canonical project-relative protected file paths. */
  files: readonly string[];
  /** Canonical project-relative protected directory roots. */
  directories: readonly string[];
}

export interface ProtectedPathClassification {
  /** True when the resource must be denied. */
  denied: boolean;
  ruleId: ProtectedPathRuleId | null;
  /** The protected path that caused the denial, when applicable. */
  protectedPath: string | null;
  /** Human-readable denial message. */
  message: string | null;
}

function addNormalized(target: Set<string>, value: string): void {
  const normalized = normalizeProjectPath(value);
  if (normalized.ok) target.add(normalized.path);
}

/**
 * Builds the canonical protected-path set from static paths plus lock-derived
 * artifacts, managed blocks, managed config entries and pack-managed skills.
 * User-owned AGENTS.md/.gitignore managed blocks are excluded per D-39.
 */
export function buildProtectedPathSet(
  lock: Lockfile | null,
  packLock: PackLock | null = null,
): ProtectedPathSet {
  const files = new Set<string>(STATIC_PROTECTED_FILES);
  const directories = new Set<string>(STATIC_PROTECTED_DIRECTORIES);

  if (lock !== null) {
    for (const artifact of lock.artifacts) addNormalized(files, artifact.path);
    for (const block of lock.managedBlocks) {
      const normalized = normalizeProjectPath(block.path);
      if (!normalized.ok) continue;
      if (USER_OWNED_LOCK_BLOCK_PATHS.has(normalized.path)) continue;
      files.add(normalized.path);
    }
    for (const entry of lock.managedConfigEntries) addNormalized(files, entry.path);
  }

  if (packLock !== null) {
    for (const pack of packLock.packs) {
      for (const skill of pack.skills) {
        addNormalized(directories, skill.path);
        for (const file of skill.files) addNormalized(files, file.path);
      }
    }
  }

  return {
    files: [...files].sort(),
    directories: [...directories].sort(),
  };
}

function isAncestorOfProtected(normalized: string, protectedSet: ProtectedPathSet): string | null {
  for (const file of protectedSet.files) {
    if (isPathWithin(normalized, file)) return file;
  }
  for (const directory of protectedSet.directories) {
    if (isPathWithin(normalized, directory)) return directory;
  }
  return null;
}

/**
 * Classifies a project-relative resource path against the protected-path set.
 * Invalid or escaped paths fail closed.
 */
export function classifyProtectedPath(
  resource: unknown,
  protectedSet: ProtectedPathSet,
): ProtectedPathClassification {
  if (typeof resource !== "string" || resource.length === 0) {
    return {
      denied: true,
      ruleId: "GUARD_INVALID_RESOURCE",
      protectedPath: null,
      message: "dogent: permission resource is invalid or outside the project root",
    };
  }
  if (WILDCARD_PATTERN.test(resource)) {
    return {
      denied: true,
      ruleId: "GUARD_INVALID_RESOURCE",
      protectedPath: null,
      message: `dogent: permission resource '${resource}' is not a safe project-relative path`,
    };
  }

  const normalized = normalizeProjectPath(resource);
  if (!normalized.ok) {
    return {
      denied: true,
      ruleId: "GUARD_INVALID_RESOURCE",
      protectedPath: null,
      message: "dogent: permission resource is invalid or outside the project root",
    };
  }
  const path = normalized.path;

  for (const directory of protectedSet.directories) {
    if (path === directory || isPathWithin(directory, path)) {
      return {
        denied: true,
        ruleId: "GUARD_PROTECTED_PATH",
        protectedPath: directory,
        message: `dogent: protected Dōgent path is denied for agent edits (${directory})`,
      };
    }
  }

  for (const file of protectedSet.files) {
    if (path === file) {
      return {
        denied: true,
        ruleId: "GUARD_PROTECTED_PATH",
        protectedPath: file,
        message: `dogent: protected Dōgent path is denied for agent edits (${file})`,
      };
    }
  }

  const ancestorOf = isAncestorOfProtected(path, protectedSet);
  if (ancestorOf !== null) {
    return {
      denied: true,
      ruleId: "GUARD_PROTECTED_ANCESTOR",
      protectedPath: ancestorOf,
      message:
        `dogent: project ancestor may affect protected Dōgent paths and is denied (${path})`,
    };
  }

  return { denied: false, ruleId: null, protectedPath: null, message: null };
}
