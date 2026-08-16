import { isPathWithin, normalizeProjectPath } from "../core/paths.js";
import type { Lockfile } from "../core/parsers/lock.js";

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
  "AGENTS.md",
  ".gitignore",
] as const;

/** Directories whose full contents are always protected. */
export const STATIC_PROTECTED_DIRECTORIES = [
  ".dogent",
  "docs/plans",
  ".opencode/skills",
] as const;

export const SKILLS_NAMESPACE = ".opencode/skills";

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
  /** The protected path that caused the denial, when one matched. */
  protectedPath: string | null;
  message: string | null;
}

const WILDCARD_PATTERN = /[*?[\]{}]/;

function allowed(): ProtectedPathClassification {
  return { denied: false, ruleId: null, protectedPath: null, message: null };
}

function denied(
  ruleId: ProtectedPathRuleId,
  message: string,
  protectedPath: string | null = null,
): ProtectedPathClassification {
  return { denied: true, ruleId, protectedPath, message };
}

function addNormalized(target: Set<string>, value: string): void {
  const normalized = normalizeProjectPath(value);
  if (normalized.ok) target.add(normalized.path);
}

/**
 * Builds the static plus lock-derived protected-write set shared by every
 * permission-controlled edit (spec §12.1). Pure: no filesystem access.
 */
export function buildProtectedPathSet(lock: Lockfile | null): ProtectedPathSet {
  const files = new Set<string>(STATIC_PROTECTED_FILES);
  const directories = new Set<string>(STATIC_PROTECTED_DIRECTORIES);

  if (lock !== null) {
    for (const artifact of lock.artifacts) addNormalized(files, artifact.path);
    for (const block of lock.managedBlocks) addNormalized(files, block.path);
    for (const entry of lock.managedConfigEntries) addNormalized(files, entry.path);
  }

  return {
    files: [...files].sort(),
    directories: [...directories].sort(),
  };
}

/**
 * Classifies one already project-relative raw resource against the protected
 * path set. Invalid, absolute, traversing or wildcard resources fail closed.
 */
export function classifyProtectedPath(
  resource: unknown,
  set: ProtectedPathSet,
): ProtectedPathClassification {
  if (typeof resource !== "string" || resource.length === 0) {
    return denied(
      "GUARD_INVALID_RESOURCE",
      "Permission edit resource must be a non-empty project-relative path.",
    );
  }
  if (WILDCARD_PATTERN.test(resource)) {
    return denied(
      "GUARD_INVALID_RESOURCE",
      `Permission edit resource '${resource}' contains ambiguous wildcard characters.`,
    );
  }

  const normalized = normalizeProjectPath(resource);
  if (!normalized.ok) {
    const codes = normalized.diagnostics.map((item) => item.code).join(", ");
    return denied(
      "GUARD_INVALID_RESOURCE",
      `Permission edit resource '${resource}' is not a safe project-relative path (${codes}).`,
    );
  }
  const path = normalized.path;

  if (isPathWithin(SKILLS_NAMESPACE, path)) {
    return denied(
      "GUARD_PROTECTED_SKILL_NAMESPACE",
      `Permission edit to '${path}' is denied because all Project Skills are protected.`,
      path,
    );
  }

  for (const directory of set.directories) {
    if (isPathWithin(directory, path)) {
      return denied(
        "GUARD_PROTECTED_PATH",
        `Permission edit to '${path}' is denied because '${directory}' is protected.`,
        path,
      );
    }
  }

  for (const file of set.files) {
    if (path === file) {
      return denied(
        "GUARD_PROTECTED_PATH",
        `Permission edit to '${path}' is denied because it is protected.`,
        path,
      );
    }
  }

  for (const protectedPath of [...set.files, ...set.directories]) {
    if (isPathWithin(path, protectedPath)) {
      return denied(
        "GUARD_PROTECTED_ANCESTOR",
        `Permission edit to '${path}' is denied because it could affect protected path '${protectedPath}'.`,
        protectedPath,
      );
    }
  }

  return allowed();
}
