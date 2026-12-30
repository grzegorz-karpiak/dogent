import type { Diagnostic } from "../diagnostics.js";
import { sortDiagnostics } from "../diagnostics.js";
import { normalizeProjectPath, resolveConfigRelativePath } from "../paths.js";
import { parseStrictJson } from "../strict-json.js";

export const LOCK_TARGETS = ["opencode", "agents-md"] as const;

export type LockTarget = (typeof LOCK_TARGETS)[number];

export const LOCK_ARTIFACT_KINDS = [
  "skill",
  "agent",
  "command",
  "plugin-manifest",
  "plugin-bundle",
] as const;

export type LockArtifactKind = (typeof LOCK_ARTIFACT_KINDS)[number];

export const LOCK_MANAGED_BLOCK_IDS = ["dogent", "dogent-gitignore"] as const;

export type LockManagedBlockId = (typeof LOCK_MANAGED_BLOCK_IDS)[number];

export const LOCK_MANAGED_CONFIG_ENTRY_KINDS = ["plugin-registration"] as const;

export type LockManagedConfigEntryKind =
  (typeof LOCK_MANAGED_CONFIG_ENTRY_KINDS)[number];

export const LOCK_DIAGNOSTIC_CODES = [
  "LOCK_VERSION_INVALID",
  "LOCK_PACKAGE_VERSION_INVALID",
  "LOCK_MISSING_KEY",
  "LOCK_UNKNOWN_KEY",
  "LOCK_TYPE_INVALID",
  "LOCK_ENUM_INVALID",
  "LOCK_VALUE_INVALID",
  "LOCK_TARGET_INVALID",
  "LOCK_TARGET_DUPLICATE",
  "LOCK_SHA256_INVALID",
  "LOCK_PATH_INVALID",
  "LOCK_SOURCE_INVALID",
  "LOCK_KIND_PATH_MISMATCH",
  "LOCK_DUPLICATE_PATH",
  "LOCK_PATH_OVERLAP",
  "LOCK_MANAGED_BLOCK_INVALID",
  "LOCK_MANAGED_BLOCK_DUPLICATE",
  "LOCK_CONFIG_ENTRY_INVALID",
  "LOCK_ORPHAN_TIMESTAMP_INVALID",
] as const;

export type LockDiagnosticCode = (typeof LOCK_DIAGNOSTIC_CODES)[number];

export interface LockArtifact {
  path: string;
  kind: LockArtifactKind;
  sha256: string;
  source: string;
}

export interface LockManagedBlock {
  path: string;
  id: LockManagedBlockId;
  sha256: string;
}

export interface LockManagedConfigEntry {
  path: string;
  kind: LockManagedConfigEntryKind;
  value: string;
}

export interface LockOrphanedArtifact {
  path: string;
  kind: LockArtifactKind;
  previousSource: string;
  lastKnownHash: string;
  orphanedInPackageVersion: string;
  orphanedAt: string;
}

export interface Lockfile {
  lockfileVersion: 1;
  packageVersion: string;
  configVersion: 1;
  targets: readonly LockTarget[];
  artifacts: readonly LockArtifact[];
  managedBlocks: readonly LockManagedBlock[];
  managedConfigEntries: readonly LockManagedConfigEntry[];
  orphanedArtifacts: readonly LockOrphanedArtifact[];
}

export interface LockParseOptions {
  /** Project-relative document path attached to every diagnostic. */
  path?: string | null;
}

export interface LockParseResult {
  /** Present only when no error-severity diagnostic was emitted. */
  lock: Lockfile | null;
  /** Deterministic canonical order (spec §9.1). */
  diagnostics: Diagnostic[];
}

type Reporter = (
  code: LockDiagnosticCode,
  message: string,
  remediation: string,
) => void;

const TOP_LEVEL_KEYS = [
  "lockfileVersion",
  "packageVersion",
  "configVersion",
  "targets",
  "artifacts",
  "managedBlocks",
  "managedConfigEntries",
  "orphanedArtifacts",
] as const;
const ARTIFACT_KEYS = ["path", "kind", "sha256", "source"] as const;
const MANAGED_BLOCK_KEYS = ["path", "id", "sha256"] as const;
const MANAGED_CONFIG_ENTRY_KEYS = ["path", "kind", "value"] as const;
const ORPHAN_KEYS = [
  "path",
  "kind",
  "previousSource",
  "lastKnownHash",
  "orphanedInPackageVersion",
  "orphanedAt",
] as const;

const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const PLUGIN_TARGET = ".opencode/dogent/plugin";
const PLUGIN_MANIFEST_PATH = `${PLUGIN_TARGET}/package.json`;
const PLUGIN_BUNDLE_PATHS = new Set([
  `${PLUGIN_TARGET}/index.js`,
  `${PLUGIN_TARGET}/tui.js`,
]);
const ISO_TIMESTAMP_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|([+-])(\d{2}):(\d{2}))$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasOwn(record: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function compareStrings(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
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
        "LOCK_MISSING_KEY",
        `Missing required key '${key}' in ${context}.`,
        `Add '${key}' to ${context} with a valid v1 value.`,
      );
    }
  }
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) {
      report(
        "LOCK_UNKNOWN_KEY",
        `Unknown key '${key}' in ${context}.`,
        `Remove '${key}' from ${context}; v1 rejects unknown keys.`,
      );
    }
  }
}

function isTrackedTarget(value: unknown): value is LockTarget {
  return (
    typeof value === "string" &&
    (LOCK_TARGETS as readonly string[]).includes(value)
  );
}

function isArtifactKind(value: unknown): value is LockArtifactKind {
  return (
    typeof value === "string" &&
    (LOCK_ARTIFACT_KINDS as readonly string[]).includes(value)
  );
}

function isManagedBlockId(value: unknown): value is LockManagedBlockId {
  return (
    typeof value === "string" &&
    (LOCK_MANAGED_BLOCK_IDS as readonly string[]).includes(value)
  );
}

function isManagedConfigEntryKind(
  value: unknown,
): value is LockManagedConfigEntryKind {
  return (
    typeof value === "string" &&
    (LOCK_MANAGED_CONFIG_ENTRY_KINDS as readonly string[]).includes(value)
  );
}

function isEmptyString(value: string): boolean {
  return value.trim().length === 0;
}

function isValidIsoTimestamp(value: string): boolean {
  const match = ISO_TIMESTAMP_PATTERN.exec(value);
  if (match === null) return false;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (month < 1 || month > 12) return false;

  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const monthDays = [
    31,
    leap ? 29 : 28,
    31,
    30,
    31,
    30,
    31,
    31,
    30,
    31,
    30,
    31,
  ];
  const daysInMonth = monthDays[month - 1] ?? 0;
  if (day < 1 || day > daysInMonth) return false;
  if (hour > 23 || minute > 59 || second > 59) return false;

  if (match[8] !== "Z") {
    const offsetHour = Number(match[10]);
    const offsetMinute = Number(match[11]);
    if (offsetHour > 23 || offsetMinute > 59) return false;
  }

  return true;
}

function matchesKindPath(kind: LockArtifactKind, path: string): boolean {
  switch (kind) {
    case "skill":
      return path.startsWith(".opencode/skills/") && path.length > ".opencode/skills/".length;
    case "agent":
      return path.startsWith(".opencode/agents/") && path.length > ".opencode/agents/".length;
    case "command":
      return path.startsWith(".opencode/commands/") && path.length > ".opencode/commands/".length;
    case "plugin-manifest":
      return path === PLUGIN_MANIFEST_PATH;
    case "plugin-bundle":
      return PLUGIN_BUNDLE_PATHS.has(path);
  }
}

/**
 * Parses and validates `dogent.lock.json` as strict UTF-8 JSON.
 *
 * All keys in the §6.4 v1 schema are required; record fields reject unknown
 * keys. Schema and ownership invariants are aggregated and sorted canonically
 * instead of throwing. Filesystem checks belong to adapters.
 */
export function parseLock(
  input: string | Uint8Array,
  options: LockParseOptions = {},
): LockParseResult {
  const path = options.path ?? null;
  const json = parseStrictJson(input, { path, category: "managed-assets" });
  if (!json.ok) {
    return { lock: null, diagnostics: json.diagnostics };
  }

  const diagnostics: Diagnostic[] = [];
  const report: Reporter = (code, message, remediation) => {
    diagnostics.push({
      code,
      category: "managed-assets",
      severity: "error",
      message,
      remediation,
      path,
      line: null,
    });
  };

  const normalizePath = (
    value: string,
    code: LockDiagnosticCode,
    label: string,
    remediation: string,
  ): string | null => {
    const normalized = normalizeProjectPath(value, {
      path,
      category: "managed-assets",
    });
    if (!normalized.ok) {
      report(
        code,
        `${label} is not a valid project-relative path: ${normalized.diagnostics[0]?.message ?? "invalid path"}`,
        remediation,
      );
      return null;
    }
    return normalized.path;
  };

  const validateHash = (
    value: unknown,
    label: string,
  ): string | null => {
    if (typeof value !== "string") {
      report(
        "LOCK_TYPE_INVALID",
        `'${label}' must be a string.`,
        `Set '${label}' to a 64-character lowercase hexadecimal SHA-256 hash.`,
      );
      return null;
    }
    if (!SHA256_PATTERN.test(value)) {
      report(
        "LOCK_SHA256_INVALID",
        `'${label}' must be 64 lowercase hexadecimal characters.`,
        `Use the lowercase SHA-256 hash of the normalized UTF-8 content for '${label}'.`,
      );
      return null;
    }
    return value;
  };

  const root = json.value;
  validateKeys(root, TOP_LEVEL_KEYS, TOP_LEVEL_KEYS, "the lock root", report);

  if (hasOwn(root, "lockfileVersion") && root.lockfileVersion !== 1) {
    report(
      "LOCK_VERSION_INVALID",
      "'lockfileVersion' must be the integer 1.",
      "Set 'lockfileVersion' to 1; v1 has no other supported lock version.",
    );
  }
  if (hasOwn(root, "configVersion") && root.configVersion !== 1) {
    report(
      "LOCK_VERSION_INVALID",
      "'configVersion' must be the integer 1.",
      "Set 'configVersion' to 1; v1 has no other supported config version.",
    );
  }

  let packageVersion: string | null = null;
  if (hasOwn(root, "packageVersion")) {
    const raw = root.packageVersion;
    if (typeof raw !== "string") {
      report(
        "LOCK_TYPE_INVALID",
        "'packageVersion' must be a string.",
        "Set 'packageVersion' to the installed package version.",
      );
    } else if (isEmptyString(raw)) {
      report(
        "LOCK_PACKAGE_VERSION_INVALID",
        "'packageVersion' must not be empty.",
        "Set 'packageVersion' to the installed package version.",
      );
    } else {
      packageVersion = raw;
    }
  }

  let targets: LockTarget[] | null = null;
  if (hasOwn(root, "targets")) {
    const rawTargets = root.targets;
    if (!Array.isArray(rawTargets)) {
      report(
        "LOCK_TYPE_INVALID",
        "'targets' must be an array.",
        "Set 'targets' to a non-empty array of unique target names.",
      );
    } else if (rawTargets.length === 0) {
      report(
        "LOCK_TARGET_INVALID",
        "'targets' must not be empty.",
        'Include "opencode", "agents-md", or both.',
      );
    } else {
      const seen = new Set<LockTarget>();
      let targetsValid = true;
      for (const rawTarget of rawTargets) {
        if (!isTrackedTarget(rawTarget)) {
          targetsValid = false;
          report(
            "LOCK_TARGET_INVALID",
            `Unknown lock target '${String(rawTarget)}'.`,
            'Use only "opencode" and "agents-md".',
          );
          continue;
        }
        if (seen.has(rawTarget)) {
          targetsValid = false;
          report(
            "LOCK_TARGET_DUPLICATE",
            `Duplicate lock target '${rawTarget}'.`,
            "List each selected target at most once.",
          );
          continue;
        }
        seen.add(rawTarget);
      }
      if (targetsValid) {
        targets = LOCK_TARGETS.filter((target) => seen.has(target));
      }
    }
  }

  const artifacts: LockArtifact[] = [];
  if (hasOwn(root, "artifacts")) {
    const rawArtifacts = root.artifacts;
    if (!Array.isArray(rawArtifacts)) {
      report(
        "LOCK_TYPE_INVALID",
        "'artifacts' must be an array.",
        "Set 'artifacts' to an array of managed artifact records.",
      );
    } else {
      for (const [index, item] of rawArtifacts.entries()) {
        const context = `artifacts[${index}]`;
        if (!isRecord(item)) {
          report(
            "LOCK_TYPE_INVALID",
            `'${context}' must be an object.`,
            `Set '${context}' to a managed artifact record.`,
          );
          continue;
        }
        validateKeys(item, ARTIFACT_KEYS, ARTIFACT_KEYS, `'${context}'`, report);

        let artifactPath: string | null = null;
        if (hasOwn(item, "path")) {
          if (typeof item.path !== "string") {
            report(
              "LOCK_TYPE_INVALID",
              `'${context}.path' must be a string.`,
              `Set '${context}.path' to a project-relative managed artifact path.`,
            );
          } else {
            artifactPath = normalizePath(
              item.path,
              "LOCK_PATH_INVALID",
              `'${context}.path'`,
              "Use a normalized project-relative path without absolute roots or '..' segments.",
            );
          }
        }

        let artifactKind: LockArtifactKind | null = null;
        if (hasOwn(item, "kind")) {
          if (typeof item.kind !== "string") {
            report(
              "LOCK_TYPE_INVALID",
              `'${context}.kind' must be a string.`,
              `Set '${context}.kind' to one of the v1 artifact kinds.`,
            );
          } else if (!isArtifactKind(item.kind)) {
            report(
              "LOCK_ENUM_INVALID",
              `Unsupported artifact kind '${item.kind}' in '${context}'.`,
              `Use one of: ${LOCK_ARTIFACT_KINDS.join(", ")}.`,
            );
          } else {
            artifactKind = item.kind;
          }
        }

        if (
          artifactPath !== null &&
          artifactKind !== null &&
          !matchesKindPath(artifactKind, artifactPath)
        ) {
          report(
            "LOCK_KIND_PATH_MISMATCH",
            `Artifact kind '${artifactKind}' does not match path '${artifactPath}' in '${context}'.`,
            "Use the kind that matches the generated path class.",
          );
        }

        const sha256 = hasOwn(item, "sha256")
          ? validateHash(item.sha256, `${context}.sha256`)
          : null;

        let source: string | null = null;
        if (hasOwn(item, "source")) {
          if (typeof item.source !== "string") {
            report(
              "LOCK_TYPE_INVALID",
              `'${context}.source' must be a string.`,
              `Set '${context}.source' to a package-relative source path.`,
            );
          } else {
            source = normalizePath(
              item.source,
              "LOCK_SOURCE_INVALID",
              `'${context}.source'`,
              "Use a normalized package-relative source path without absolute roots or '..' segments.",
            );
          }
        }

        if (
          artifactPath !== null &&
          artifactKind !== null &&
          sha256 !== null &&
          source !== null
        ) {
          artifacts.push({
            path: artifactPath,
            kind: artifactKind,
            sha256,
            source,
          });
        }
      }

      const seenPaths = new Set<string>();
      for (const artifact of artifacts) {
        if (seenPaths.has(artifact.path)) {
          report(
            "LOCK_DUPLICATE_PATH",
            `Duplicate artifact path '${artifact.path}'.`,
            "List each managed artifact path once.",
          );
        } else {
          seenPaths.add(artifact.path);
        }
      }
      artifacts.sort((a, b) => compareStrings(a.path, b.path));
    }
  }

  const managedBlocks: LockManagedBlock[] = [];
  if (hasOwn(root, "managedBlocks")) {
    const rawBlocks = root.managedBlocks;
    if (!Array.isArray(rawBlocks)) {
      report(
        "LOCK_TYPE_INVALID",
        "'managedBlocks' must be an array.",
        "Set 'managedBlocks' to an array of managed block records.",
      );
    } else {
      for (const [index, item] of rawBlocks.entries()) {
        const context = `managedBlocks[${index}]`;
        if (!isRecord(item)) {
          report(
            "LOCK_TYPE_INVALID",
            `'${context}' must be an object.`,
            `Set '${context}' to a managed block record.`,
          );
          continue;
        }
        validateKeys(
          item,
          MANAGED_BLOCK_KEYS,
          MANAGED_BLOCK_KEYS,
          `'${context}'`,
          report,
        );

        let blockPath: string | null = null;
        if (hasOwn(item, "path")) {
          if (typeof item.path !== "string") {
            report(
              "LOCK_TYPE_INVALID",
              `'${context}.path' must be a string.`,
              `Set '${context}.path' to a project-relative managed block path.`,
            );
          } else {
            blockPath = normalizePath(
              item.path,
              "LOCK_PATH_INVALID",
              `'${context}.path'`,
              "Use a normalized project-relative path without absolute roots or '..' segments.",
            );
          }
        }

        let blockId: LockManagedBlockId | null = null;
        if (hasOwn(item, "id")) {
          if (typeof item.id !== "string") {
            report(
              "LOCK_TYPE_INVALID",
              `'${context}.id' must be a string.`,
              `Set '${context}.id' to "dogent" or "dogent-gitignore".`,
            );
          } else if (!isManagedBlockId(item.id)) {
            report(
              "LOCK_ENUM_INVALID",
              `Unsupported managed block id '${item.id}' in '${context}'.`,
              'Use only "dogent" or "dogent-gitignore".',
            );
          } else {
            blockId = item.id;
          }
        }

        if (blockPath !== null && blockId !== null) {
          const expectedPath =
            blockId === "dogent" ? "AGENTS.md" : ".gitignore";
          if (blockPath !== expectedPath) {
            report(
              "LOCK_MANAGED_BLOCK_INVALID",
              `Managed block id '${blockId}' must target '${expectedPath}', not '${blockPath}'.`,
              `Use path '${expectedPath}' for id '${blockId}'.`,
            );
          }
        }

        const sha256 = hasOwn(item, "sha256")
          ? validateHash(item.sha256, `${context}.sha256`)
          : null;

        if (blockPath !== null && blockId !== null && sha256 !== null) {
          managedBlocks.push({ path: blockPath, id: blockId, sha256 });
        }
      }

      const seenBlockKeys = new Set<string>();
      for (const block of managedBlocks) {
        const key = `${block.path}\u0000${block.id}`;
        if (seenBlockKeys.has(key)) {
          report(
            "LOCK_MANAGED_BLOCK_DUPLICATE",
            `Duplicate managed block '${block.path}' / '${block.id}'.`,
            "Record each managed block identity (path, id) once.",
          );
        } else {
          seenBlockKeys.add(key);
        }
      }

      const gitignoreCount = managedBlocks.filter(
        (block) => block.id === "dogent-gitignore",
      ).length;
      if (gitignoreCount !== 1) {
        report(
          "LOCK_MANAGED_BLOCK_INVALID",
          `Expected exactly one 'dogent-gitignore' block for '.gitignore', found ${gitignoreCount}.`,
          "Record exactly one managed '.gitignore' block with id 'dogent-gitignore'.",
        );
      }

      if (targets !== null) {
        const agentsBlockCount = managedBlocks.filter(
          (block) => block.id === "dogent",
        ).length;
        if (
          !targets.includes("agents-md") &&
          agentsBlockCount > 0
        ) {
          report(
            "LOCK_MANAGED_BLOCK_INVALID",
            "Managed 'AGENTS.md' block is forbidden when the 'agents-md' target is omitted.",
            "Remove the 'dogent' managed block or select the 'agents-md' target.",
          );
        }
      }

      managedBlocks.sort(
        (a, b) => compareStrings(a.path, b.path) || compareStrings(a.id, b.id),
      );
    }
  }

  const managedConfigEntries: LockManagedConfigEntry[] = [];
  if (hasOwn(root, "managedConfigEntries")) {
    const rawEntries = root.managedConfigEntries;
    if (!Array.isArray(rawEntries)) {
      report(
        "LOCK_TYPE_INVALID",
        "'managedConfigEntries' must be an array.",
        "Set 'managedConfigEntries' to an array of managed config entry records.",
      );
    } else {
      for (const [index, item] of rawEntries.entries()) {
        const context = `managedConfigEntries[${index}]`;
        if (!isRecord(item)) {
          report(
            "LOCK_TYPE_INVALID",
            `'${context}' must be an object.`,
            `Set '${context}' to a managed config entry record.`,
          );
          continue;
        }
        validateKeys(
          item,
          MANAGED_CONFIG_ENTRY_KEYS,
          MANAGED_CONFIG_ENTRY_KEYS,
          `'${context}'`,
          report,
        );

        let entryPath: string | null = null;
        if (hasOwn(item, "path")) {
          if (typeof item.path !== "string") {
            report(
              "LOCK_TYPE_INVALID",
              `'${context}.path' must be a string.`,
              `Set '${context}.path' to a project-relative config path.`,
            );
          } else {
            entryPath = normalizePath(
              item.path,
              "LOCK_PATH_INVALID",
              `'${context}.path'`,
              "Use a normalized project-relative path without absolute roots or '..' segments.",
            );
          }
        }

        let entryKind: LockManagedConfigEntryKind | null = null;
        if (hasOwn(item, "kind")) {
          if (typeof item.kind !== "string") {
            report(
              "LOCK_TYPE_INVALID",
              `'${context}.kind' must be a string.`,
              `Set '${context}.kind' to "plugin-registration".`,
            );
          } else if (!isManagedConfigEntryKind(item.kind)) {
            report(
              "LOCK_ENUM_INVALID",
              `Unsupported managed config entry kind '${item.kind}' in '${context}'.`,
              'Use only "plugin-registration".',
            );
          } else {
            entryKind = item.kind;
          }
        }

        let entryValue: string | null = null;
        if (hasOwn(item, "value")) {
          if (typeof item.value !== "string") {
            report(
              "LOCK_CONFIG_ENTRY_INVALID",
              `'${context}.value' must be a string.`,
              "Set the exact config-relative plugin path value.",
            );
          } else if (entryPath !== null) {
            const resolved = resolveConfigRelativePath(entryPath, item.value, {
              path,
              category: "managed-assets",
            });
            if (!resolved.ok || resolved.path !== PLUGIN_TARGET) {
              report(
                "LOCK_CONFIG_ENTRY_INVALID",
                `'${context}.value' must resolve from '${entryPath}' to '${PLUGIN_TARGET}'.`,
                `Set '${context}.value' to a config-relative path that resolves to '${PLUGIN_TARGET}'.`,
              );
            } else {
              entryValue = item.value;
            }
          }
        }

        if (entryPath !== null && entryKind !== null && entryValue !== null) {
          managedConfigEntries.push({
            path: entryPath,
            kind: entryKind,
            value: entryValue,
          });
        }
      }

      const seenEntryPaths = new Set<string>();
      for (const entry of managedConfigEntries) {
        if (seenEntryPaths.has(entry.path)) {
          report(
            "LOCK_DUPLICATE_PATH",
            `Duplicate managed config entry path '${entry.path}'.`,
            "Record each managed config entry path once.",
          );
        } else {
          seenEntryPaths.add(entry.path);
        }
      }

      if (targets !== null) {
        const expectsEntry = targets.includes("opencode");
        if (expectsEntry && managedConfigEntries.length !== 1) {
          report(
            "LOCK_CONFIG_ENTRY_INVALID",
            "Expected exactly one managed config entry while the 'opencode' target is selected.",
            "Record exactly one plugin-registration managed config entry.",
          );
        } else if (!expectsEntry && managedConfigEntries.length > 0) {
          report(
            "LOCK_CONFIG_ENTRY_INVALID",
            "Managed config entries are forbidden when the 'opencode' target is omitted.",
            "Remove managed config entries or select the 'opencode' target.",
          );
        }
      }

      managedConfigEntries.sort((a, b) => compareStrings(a.path, b.path));
    }
  }

  const orphanedArtifacts: LockOrphanedArtifact[] = [];
  if (hasOwn(root, "orphanedArtifacts")) {
    const rawOrphans = root.orphanedArtifacts;
    if (!Array.isArray(rawOrphans)) {
      report(
        "LOCK_TYPE_INVALID",
        "'orphanedArtifacts' must be an array.",
        "Set 'orphanedArtifacts' to an array of orphaned artifact records.",
      );
    } else {
      for (const [index, item] of rawOrphans.entries()) {
        const context = `orphanedArtifacts[${index}]`;
        if (!isRecord(item)) {
          report(
            "LOCK_TYPE_INVALID",
            `'${context}' must be an object.`,
            `Set '${context}' to an orphaned artifact record.`,
          );
          continue;
        }
        validateKeys(item, ORPHAN_KEYS, ORPHAN_KEYS, `'${context}'`, report);

        let orphanPath: string | null = null;
        if (hasOwn(item, "path")) {
          if (typeof item.path !== "string") {
            report(
              "LOCK_TYPE_INVALID",
              `'${context}.path' must be a string.`,
              `Set '${context}.path' to a project-relative orphan path.`,
            );
          } else {
            orphanPath = normalizePath(
              item.path,
              "LOCK_PATH_INVALID",
              `'${context}.path'`,
              "Use a normalized project-relative path without absolute roots or '..' segments.",
            );
          }
        }

        let orphanKind: LockArtifactKind | null = null;
        if (hasOwn(item, "kind")) {
          if (typeof item.kind !== "string") {
            report(
              "LOCK_TYPE_INVALID",
              `'${context}.kind' must be a string.`,
              `Set '${context}.kind' to one of the v1 artifact kinds.`,
            );
          } else if (!isArtifactKind(item.kind)) {
            report(
              "LOCK_ENUM_INVALID",
              `Unsupported orphaned artifact kind '${item.kind}' in '${context}'.`,
              `Use one of: ${LOCK_ARTIFACT_KINDS.join(", ")}.`,
            );
          } else {
            orphanKind = item.kind;
          }
        }

        if (
          orphanPath !== null &&
          orphanKind !== null &&
          !matchesKindPath(orphanKind, orphanPath)
        ) {
          report(
            "LOCK_KIND_PATH_MISMATCH",
            `Orphaned artifact kind '${orphanKind}' does not match path '${orphanPath}' in '${context}'.`,
            "Use the kind that matches the generated path class.",
          );
        }

        let previousSource: string | null = null;
        if (hasOwn(item, "previousSource")) {
          if (typeof item.previousSource !== "string") {
            report(
              "LOCK_TYPE_INVALID",
              `'${context}.previousSource' must be a string.`,
              `Set '${context}.previousSource' to a package-relative source path.`,
            );
          } else {
            previousSource = normalizePath(
              item.previousSource,
              "LOCK_SOURCE_INVALID",
              `'${context}.previousSource'`,
              "Use a normalized package-relative source path without absolute roots or '..' segments.",
            );
          }
        }

        const lastKnownHash = hasOwn(item, "lastKnownHash")
          ? validateHash(item.lastKnownHash, `${context}.lastKnownHash`)
          : null;

        let orphanedInPackageVersion: string | null = null;
        if (hasOwn(item, "orphanedInPackageVersion")) {
          if (typeof item.orphanedInPackageVersion !== "string") {
            report(
              "LOCK_TYPE_INVALID",
              `'${context}.orphanedInPackageVersion' must be a string.`,
              `Set '${context}.orphanedInPackageVersion' to a package version.`,
            );
          } else if (isEmptyString(item.orphanedInPackageVersion)) {
            report(
              "LOCK_VALUE_INVALID",
              `'${context}.orphanedInPackageVersion' must not be empty.`,
              `Set '${context}.orphanedInPackageVersion' to the first package version that detected the absence.`,
            );
          } else {
            orphanedInPackageVersion = item.orphanedInPackageVersion;
          }
        }

        let orphanedAt: string | null = null;
        if (hasOwn(item, "orphanedAt")) {
          if (typeof item.orphanedAt !== "string") {
            report(
              "LOCK_TYPE_INVALID",
              `'${context}.orphanedAt' must be a string.`,
              `Set '${context}.orphanedAt' to an ISO-8601 date-time with timezone.`,
            );
          } else if (!isValidIsoTimestamp(item.orphanedAt)) {
            report(
              "LOCK_ORPHAN_TIMESTAMP_INVALID",
              `'${context}.orphanedAt' must be an ISO-8601 date-time with timezone.`,
              `Set '${context}.orphanedAt' to a valid ISO-8601 date-time including 'Z' or an offset.`,
            );
          } else {
            orphanedAt = item.orphanedAt;
          }
        }

        if (
          orphanPath !== null &&
          orphanKind !== null &&
          previousSource !== null &&
          lastKnownHash !== null &&
          orphanedInPackageVersion !== null &&
          orphanedAt !== null
        ) {
          orphanedArtifacts.push({
            path: orphanPath,
            kind: orphanKind,
            previousSource,
            lastKnownHash,
            orphanedInPackageVersion,
            orphanedAt,
          });
        }
      }

      const seenOrphanPaths = new Set<string>();
      for (const orphan of orphanedArtifacts) {
        if (seenOrphanPaths.has(orphan.path)) {
          report(
            "LOCK_DUPLICATE_PATH",
            `Duplicate orphaned artifact path '${orphan.path}'.`,
            "List each orphaned artifact path once.",
          );
        } else {
          seenOrphanPaths.add(orphan.path);
        }
      }

      const artifactPaths = new Set(artifacts.map((artifact) => artifact.path));
      const reportedOverlaps = new Set<string>();
      for (const orphan of orphanedArtifacts) {
        if (artifactPaths.has(orphan.path) && !reportedOverlaps.has(orphan.path)) {
          reportedOverlaps.add(orphan.path);
          report(
            "LOCK_PATH_OVERLAP",
            `Path '${orphan.path}' appears in both artifacts and orphanedArtifacts.`,
            "Keep active artifact and orphaned artifact paths disjoint.",
          );
        }
      }

      orphanedArtifacts.sort((a, b) => compareStrings(a.path, b.path));
    }
  }

  if (diagnostics.length > 0) {
    return { lock: null, diagnostics: sortDiagnostics(diagnostics) };
  }

  return {
    lock: {
      lockfileVersion: 1,
      packageVersion: packageVersion as string,
      configVersion: 1,
      targets: targets as LockTarget[],
      artifacts,
      managedBlocks,
      managedConfigEntries,
      orphanedArtifacts,
    },
    diagnostics: [],
  };
}
