import { randomBytes } from "node:crypto";
import { lstatSync, readdirSync, type Stats } from "node:fs";
import { createInterface } from "node:readline/promises";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  CommandContext,
  CommandHandlerResult,
  CommandRegistration,
} from "../cli.js";
import { usageDiagnostic } from "../cli/response.js";
import {
  sortDiagnostics,
  type Diagnostic,
  type DiagnosticCategory,
  type DiagnosticSeverity,
} from "../core/diagnostics.js";
import { parseConfig, type ConfigTarget, type ParsedConfig } from "../core/parsers/config.js";
import {
  parseLock,
  type LockArtifact,
  type LockManagedBlock,
  type LockManagedConfigEntry,
  type LockOrphanedArtifact,
  type Lockfile,
} from "../core/parsers/lock.js";
import { parseManagedBlock } from "../core/parsers/managed-block.js";
import {
  classifyOpenCodeConfig,
} from "../core/parsers/opencode-config.js";
import { serializeLock } from "../core/serializers/lock.js";
import {
  allocateBackupPath,
} from "../io/backup.js";
import {
  readFileSafe,
  resolveContainedPath,
} from "../io/fs-safe.js";
import {
  acquireCliLock,
  inspectCliLock,
  releaseCliLock,
  type CliLockHandle,
} from "../io/lock.js";
import {
  buildCurrentPackageManifest,
  canonicalTextHash,
  createSyncAssetProvider,
  packageRootFrom,
  readPackageVersion,
  type CurrentPackageManifest,
  type PackageAssetProvider,
} from "../io/manifest.js";
import {
  applyTransaction,
  inspectPendingTransactions,
  recoverTransactions,
  stageTransaction,
  type TransactionTarget,
} from "../io/transaction.js";
import {
  editOpenCodeConfigPluginRegistration,
} from "../opencode/config-edit.js";
import { DEFAULT_LOCAL_PLUGIN_PATH } from "../opencode/plugin-wiring.js";

const CONFIG_PATH = "dogent.config.json";
const LOCK_PATH = "dogent.lock.json";

export interface SyncData {
  [key: string]: unknown;
  dryRun: boolean;
  updated: string[];
  newAssets: string[];
  restoredMissing: string[];
  alreadyCurrent: string[];
  configEntriesUpdated: string[];
  configEntriesAlreadyCurrent: string[];
  configEntriesForcedRestores: string[];
  removedToOrphans: string[];
  removedUpstreamAndMissing: string[];
  orphaned: string[];
  reintroduced: string[];
  prunedOrphans: string[];
  forcedRestores: string[];
  conflicts: string[];
  backups: string[];
  packageVersion: { previous: string; current: string };
}

export interface CreateSyncCommandOptions {
  packageRoot?: string;
  packageVersion?: string;
  now?: () => number;
  assetProvider?: PackageAssetProvider;
  confirm?: (message: string) => Promise<boolean> | boolean;
  isInteractive?: boolean;
  randomToken?: () => string;
}

interface ParsedSyncArgs {
  dryRun: boolean;
  force: boolean;
  yes: boolean;
}

interface EntryInspection {
  kind: "missing" | "file" | "other" | "error";
  resolved?: string;
  info?: Stats;
  diagnostics?: Diagnostic[];
}

interface PlanState {
  diagnostics: Diagnostic[];
  conflicts: Set<string>;
  updated: Set<string>;
  newAssets: Set<string>;
  restoredMissing: Set<string>;
  alreadyCurrent: Set<string>;
  configEntriesUpdated: Set<string>;
  configEntriesAlreadyCurrent: Set<string>;
  configEntriesForcedRestores: Set<string>;
  removedToOrphans: Set<string>;
  removedUpstreamAndMissing: Set<string>;
  orphaned: Set<string>;
  reintroduced: Set<string>;
  prunedOrphans: Set<string>;
  forcedRestores: Set<string>;
  backups: string[];
  writes: TransactionTarget[];
  nextArtifacts: Map<string, LockArtifact>;
  nextOrphans: Map<string, LockOrphanedArtifact>;
  nextBlocks: Map<string, LockManagedBlock>;
  nextConfigEntries: LockManagedConfigEntry[];
  backupBySource: Map<string, string>;
  reservedBackups: Set<string>;
}

type LoadedInstallation =
  | {
      ok: true;
      config: ParsedConfig;
      lock: Lockfile;
      lockText: string;
    }
  | { ok: false; diagnostics: Diagnostic[] };

function diagnostic(
  code: string,
  category: DiagnosticCategory,
  severity: DiagnosticSeverity,
  message: string,
  remediation: string,
  path: string | null = null,
  line: number | null = null,
): Diagnostic {
  return { code, category, severity, message, remediation, path, line };
}

function sortUnique(paths: Iterable<string>): string[] {
  return [...new Set(paths)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function errorCode(error: unknown): string | null {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : null;
  }
  return null;
}

function emptyData(
  previousVersion: string,
  currentVersion: string,
  dryRun: boolean,
): SyncData {
  return {
    dryRun,
    updated: [],
    newAssets: [],
    restoredMissing: [],
    alreadyCurrent: [],
    configEntriesUpdated: [],
    configEntriesAlreadyCurrent: [],
    configEntriesForcedRestores: [],
    removedToOrphans: [],
    removedUpstreamAndMissing: [],
    orphaned: [],
    reintroduced: [],
    prunedOrphans: [],
    forcedRestores: [],
    conflicts: [],
    backups: [],
    packageVersion: { previous: previousVersion, current: currentVersion },
  };
}

function dataFromState(
  state: PlanState,
  previousVersion: string,
  currentVersion: string,
  dryRun: boolean,
): SyncData {
  return {
    dryRun,
    updated: sortUnique(state.updated),
    newAssets: sortUnique(state.newAssets),
    restoredMissing: sortUnique(state.restoredMissing),
    alreadyCurrent: sortUnique(state.alreadyCurrent),
    configEntriesUpdated: sortUnique(state.configEntriesUpdated),
    configEntriesAlreadyCurrent: sortUnique(state.configEntriesAlreadyCurrent),
    configEntriesForcedRestores: sortUnique(state.configEntriesForcedRestores),
    removedToOrphans: sortUnique(state.removedToOrphans),
    removedUpstreamAndMissing: sortUnique(state.removedUpstreamAndMissing),
    orphaned: sortUnique(state.orphaned),
    reintroduced: sortUnique(state.reintroduced),
    prunedOrphans: sortUnique(state.prunedOrphans),
    forcedRestores: sortUnique(state.forcedRestores),
    conflicts: sortUnique(state.conflicts),
    backups: sortUnique(state.backups),
    packageVersion: { previous: previousVersion, current: currentVersion },
  };
}

function parseFlags(
  args: readonly string[],
): { ok: true; value: ParsedSyncArgs } | { ok: false; diagnostics: Diagnostic[] } {
  const diagnostics: Diagnostic[] = [];
  let dryRun = false;
  let force = false;
  let yes = false;
  const seen = new Set<string>();
  for (const token of args) {
    if (token === "--json") continue;
    if (token === "--dry-run" || token === "--force" || token === "--yes") {
      if (seen.has(token)) {
        diagnostics.push(
          usageDiagnostic(
            "USAGE_INVALID_ARGUMENT",
            `Flag '${token}' may only be supplied once.`,
            "Pass each flag once.",
          ),
        );
        continue;
      }
      seen.add(token);
      if (token === "--dry-run") dryRun = true;
      if (token === "--force") force = true;
      if (token === "--yes") yes = true;
      continue;
    }
    if (token.startsWith("-")) {
      diagnostics.push(
        usageDiagnostic(
          "USAGE_UNKNOWN_FLAG",
          `Unknown flag '${token}'.`,
          "Run dogent --help to list supported flags.",
        ),
      );
    } else {
      diagnostics.push(
        usageDiagnostic(
          "USAGE_INVALID_ARGUMENT",
          `Unexpected positional argument '${token}'.`,
          "Run dogent sync with flags only.",
        ),
      );
    }
  }
  if (diagnostics.length > 0) {
    return { ok: false, diagnostics: sortDiagnostics(diagnostics) };
  }
  return { ok: true, value: { dryRun, force, yes } };
}

function loadInstallation(root: string): LoadedInstallation {
  const diagnostics: Diagnostic[] = [];
  const configRead = readFileSafe(root, CONFIG_PATH);
  const lockRead = readFileSafe(root, LOCK_PATH);
  if (!configRead.ok) {
    diagnostics.push(
      diagnostic(
        "SYNC_INSTALLATION_INVALID",
        "installation",
        "error",
        `Cannot read '${CONFIG_PATH}'.`,
        "Restore a valid Dōgent installation or run dogent init on a clean project.",
        CONFIG_PATH,
      ),
      ...configRead.diagnostics,
    );
  }
  if (!lockRead.ok) {
    diagnostics.push(
      diagnostic(
        "SYNC_INSTALLATION_INVALID",
        "installation",
        "error",
        `Cannot read '${LOCK_PATH}'.`,
        "Restore the committed lockfile; sync never recreates a missing lock.",
        LOCK_PATH,
      ),
      ...lockRead.diagnostics,
    );
  }
  if (!configRead.ok || !lockRead.ok) {
    return { ok: false, diagnostics: sortDiagnostics(diagnostics) };
  }

  const parsedConfig = parseConfig(configRead.value, { path: CONFIG_PATH });
  const parsedLock = parseLock(lockRead.value, { path: LOCK_PATH });
  diagnostics.push(...parsedConfig.diagnostics, ...parsedLock.diagnostics);
  if (diagnostics.some((item) => item.severity === "error")) {
    return { ok: false, diagnostics: sortDiagnostics(diagnostics) };
  }
  const config = parsedConfig.config;
  const lock = parsedLock.lock;
  if (config === null || lock === null) {
    return { ok: false, diagnostics: sortDiagnostics(diagnostics) };
  }
  const targetsMatch =
    config.agents.targets.length === lock.targets.length &&
    config.agents.targets.every((target, index) => target === lock.targets[index]);
  if (!targetsMatch) {
    diagnostics.push(
      diagnostic(
        "TARGET_SET_CHANGED_REINSTALL_REQUIRED",
        "configuration",
        "error",
        `Config targets [${config.agents.targets.join(", ")}] differ from lock targets [${lock.targets.join(", ")}].`,
        "Restore the immutable target set; v1 does not migrate profiles. Reinstall on a clean project.",
        CONFIG_PATH,
      ),
    );
  }
  if (targetsMatch && config.agents.targets.includes("opencode")) {
    const configured = config.opencode.config ?? null;
    const lockConfigPath =
      lock.managedConfigEntries.find(
        (entry) => entry.kind === "plugin-registration",
      )?.path ?? null;
    if (configured !== lockConfigPath) {
      diagnostics.push(
        diagnostic(
          "OPENCODE_CONFIG_PATH_MISMATCH",
          "configuration",
          "error",
          `Config opencode.config '${configured ?? "none"}' does not match lock registration path '${lockConfigPath ?? "none"}'.`,
          "Restore the selected OpenCode config path; v1 does not migrate it.",
          CONFIG_PATH,
        ),
      );
    }
  }
  if (diagnostics.some((item) => item.severity === "error")) {
    return { ok: false, diagnostics: sortDiagnostics(diagnostics) };
  }
  return {
    ok: true,
    config,
    lock,
    lockText: Buffer.from(lockRead.value).toString("utf8"),
  };
}

function inspectEntry(root: string, relativePath: string): EntryInspection {
  const resolved = resolveContainedPath(root, relativePath, { forWrite: true });
  if (!resolved.ok) {
    return { kind: "error", diagnostics: resolved.diagnostics };
  }
  try {
    const info = lstatSync(resolved.value);
    if (info.isFile()) return { kind: "file", resolved: resolved.value, info };
    return { kind: "other", resolved: resolved.value, info };
  } catch (error) {
    if (errorCode(error) === "ENOENT") return { kind: "missing" };
    return {
      kind: "error",
      diagnostics: [
        diagnostic(
          "SYNC_PATH_ERROR",
          "security",
          "error",
          `Cannot inspect '${relativePath}'.`,
          "Check filesystem permissions and retry.",
          relativePath,
        ),
      ],
    };
  }
}

function addConflict(
  state: PlanState,
  path: string,
  item: Diagnostic,
  extra: readonly Diagnostic[] = [],
): void {
  state.conflicts.add(path);
  state.diagnostics.push(item, ...extra);
}

function addInspectionConflict(
  state: PlanState,
  path: string,
  inspection: EntryInspection,
): void {
  if (inspection.kind === "error") {
    state.conflicts.add(path);
    state.diagnostics.push(...(inspection.diagnostics ?? []));
  }
}

function ensureBackup(
  root: string,
  state: PlanState,
  sourcePath: string,
  bytes: Uint8Array,
  options: CreateSyncCommandOptions,
): string | null {
  const existing = state.backupBySource.get(sourcePath);
  if (existing !== undefined) return existing;
  let tokenIndex = 0;
  const randomToken =
    options.randomToken ??
    (() => randomBytes(4).toString("hex"));
  for (let attempt = 0; attempt < 16; attempt += 1) {
    const allocated = allocateBackupPath(root, {
      sourcePath,
      now: options.now,
      randomToken,
    });
    if (!allocated.ok) {
      state.diagnostics.push(...allocated.diagnostics);
      state.conflicts.add(sourcePath);
      return null;
    }
    const relativePath = `${allocated.value.relativePath}${tokenIndex === 0 ? "" : `-${tokenIndex}`}`;
    tokenIndex += 1;
    if (state.reservedBackups.has(relativePath)) continue;
    state.reservedBackups.add(relativePath);
    state.backupBySource.set(sourcePath, relativePath);
    state.backups.push(relativePath);
    state.writes.push({ path: relativePath, content: Buffer.from(bytes) });
    return relativePath;
  }
  state.diagnostics.push(
    diagnostic(
      "SYNC_BACKUP_ERROR",
      "recovery",
      "error",
      `Could not allocate a unique backup path for '${sourcePath}'.`,
      "Retry the command.",
      sourcePath,
    ),
  );
  state.conflicts.add(sourcePath);
  return null;
}

function appendManagedBlock(existing: Uint8Array, block: Uint8Array): Buffer {
  const existingBuffer = Buffer.from(existing);
  if (existingBuffer.length === 0) return Buffer.from(block);
  const endsWithLf = existingBuffer[existingBuffer.length - 1] === 0x0a;
  const separator = endsWithLf ? "\n" : "\n\n";
  return Buffer.concat([existingBuffer, Buffer.from(separator, "utf8"), Buffer.from(block)]);
}

function replaceManagedBlockRange(
  parsed: NonNullable<ReturnType<typeof parseManagedBlock>["block"]>,
  blockText: string,
): Buffer {
  return Buffer.from(`${parsed.prefix}${blockText}${parsed.suffix}`, "utf8");
}

function scanReservedSkillNamespace(
  root: string,
  lock: Lockfile,
  state: PlanState,
): void {
  const inspected = inspectEntry(root, ".opencode/skills");
  if (inspected.kind === "missing") return;
  if (inspected.kind === "error") {
    addInspectionConflict(state, ".opencode/skills", inspected);
    return;
  }
  if (inspected.kind !== "file" && !inspected.info?.isDirectory()) {
    addConflict(
      state,
      ".opencode/skills",
      diagnostic(
        "RESERVED_DOGENT_SKILL_NAMESPACE_COLLISION",
        "project-skills",
        "error",
        "Reserved skill namespace '.opencode/skills' is not a real directory.",
        "Replace the entry with a real directory inside the project root.",
        ".opencode/skills",
      ),
    );
    return;
  }
  if (inspected.kind === "file") {
    addConflict(
      state,
      ".opencode/skills",
      diagnostic(
        "RESERVED_DOGENT_SKILL_NAMESPACE_COLLISION",
        "project-skills",
        "error",
        "'.opencode/skills' is a file, not a directory.",
        "Replace the entry with a real directory inside the project root.",
        ".opencode/skills",
      ),
    );
    return;
  }
  const resolved = resolveContainedPath(root, ".opencode/skills", { forWrite: false });
  if (!resolved.ok) {
    addConflict(
      state,
      ".opencode/skills",
      diagnostic(
        "RESERVED_DOGENT_SKILL_NAMESPACE_COLLISION",
        "project-skills",
        "error",
        "Cannot inspect resource directory '.opencode/skills'.",
        "Replace the entry with a real directory inside the project root.",
        ".opencode/skills",
      ),
      resolved.diagnostics,
    );
    return;
  }
  let names: string[];
  try {
    names = readdirSync(resolved.value).sort();
  } catch {
    addConflict(
      state,
      ".opencode/skills",
      diagnostic(
        "RESERVED_DOGENT_SKILL_NAMESPACE_COLLISION",
        "project-skills",
        "error",
        "Cannot read '.opencode/skills'.",
        "Check filesystem permissions and retry.",
        ".opencode/skills",
      ),
    );
    return;
  }
  const owned = new Set<string>();
  for (const artifact of lock.artifacts) owned.add(artifact.path);
  for (const orphan of lock.orphanedArtifacts) owned.add(orphan.path);
  for (const name of names) {
    if (!name.startsWith("dogent-")) continue;
    const skillPath = `.opencode/skills/${name}/SKILL.md`;
    if (!owned.has(skillPath)) {
      const childPath = `.opencode/skills/${name}`;
      addConflict(
        state,
        childPath,
        diagnostic(
          "RESERVED_DOGENT_SKILL_NAMESPACE_COLLISION",
          "project-skills",
          "error",
          `Reserved Dōgent skill namespace entry '${childPath}' exists without active or orphan lock ownership.`,
          "Preserve the entry and remove or rename it before running sync.",
          childPath,
        ),
      );
    }
  }
}

function planArtifacts(
  root: string,
  lock: Lockfile,
  manifest: CurrentPackageManifest,
  state: PlanState,
  options: CreateSyncCommandOptions,
  force: boolean,
  nowIso: string,
): void {
  const packageByPath = new Map(
    manifest.artifacts.map((artifact) => [artifact.path, artifact]),
  );
  const activeByPath = new Map(lock.artifacts.map((artifact) => [artifact.path, artifact]));
  const orphanByPath = new Map(
    lock.orphanedArtifacts.map((orphan) => [orphan.path, orphan]),
  );
  const paths = sortUnique([
    ...packageByPath.keys(),
    ...activeByPath.keys(),
    ...orphanByPath.keys(),
  ]);
  for (const path of paths) {
    const pkg = packageByPath.get(path);
    const active = activeByPath.get(path);
    const orphan = orphanByPath.get(path);
    const inspected = inspectEntry(root, path);

    if (pkg !== undefined && active !== undefined) {
      if (inspected.kind === "error") {
        addInspectionConflict(state, path, inspected);
        continue;
      }
      if (inspected.kind === "other") {
        addConflict(
          state,
          path,
          diagnostic(
            "SYNC_PATH_CONFLICT",
            "managed-assets",
            "error",
            `Target '${path}' is occupied by a non-regular filesystem entry.`,
            "Preserve or replace the entry with a regular file; sync never replaces non-regular entries.",
            path,
          ),
        );
        continue;
      }
      if (inspected.kind === "missing") {
        state.writes.push({ path, content: pkg.content });
        state.restoredMissing.add(path);
        state.nextArtifacts.set(path, {
          path,
          kind: pkg.kind,
          sha256: pkg.sha256,
          source: pkg.source,
        });
        continue;
      }
      const read = readFileSafe(root, path);
      if (!read.ok) {
        addConflict(
          state,
          path,
          diagnostic(
            "SYNC_PATH_ERROR",
            "managed-assets",
            "error",
            `Cannot read managed artifact '${path}'.`,
            "Check filesystem permissions and retry.",
            path,
          ),
          read.diagnostics,
        );
        continue;
      }
      const liveHash = canonicalTextHash(read.value);
      if (!liveHash.ok) {
        addConflict(
          state,
          path,
          diagnostic(
            "SYNC_INVALID_UTF8",
            "managed-assets",
            "error",
            `Managed artifact '${path}' is not valid UTF-8 text.`,
            "Restore the file from the package or replace it manually; sync will not overwrite invalid bytes.",
            path,
          ),
        );
        continue;
      }
      const B = active.sha256;
      const P = pkg.sha256;
      const L = liveHash.sha256;
      if (L === B && B === P) {
        state.nextArtifacts.set(path, active);
      } else if (L === B && P !== B) {
        if (ensureBackup(root, state, path, read.value, options) !== null) {
          state.writes.push({ path, content: pkg.content });
          state.updated.add(path);
          state.nextArtifacts.set(path, {
            path,
            kind: pkg.kind,
            sha256: P,
            source: pkg.source,
          });
        }
      } else if (L === P && P !== B) {
        state.alreadyCurrent.add(path);
        state.nextArtifacts.set(path, {
          path,
          kind: pkg.kind,
          sha256: P,
          source: pkg.source,
        });
      } else if (L !== B && L !== P) {
        if (force) {
          if (ensureBackup(root, state, path, read.value, options) !== null) {
            state.writes.push({ path, content: pkg.content });
            state.forcedRestores.add(path);
            state.nextArtifacts.set(path, {
              path,
              kind: pkg.kind,
              sha256: P,
              source: pkg.source,
            });
          }
        } else {
          addConflict(
            state,
            path,
            diagnostic(
              "SYNC_LOCAL_DRIFT",
              "managed-assets",
              "error",
              `Managed artifact '${path}' has local changes relative to the last synchronized package.`,
              "Review the local changes and run dogent sync --force --yes (or confirm interactively) to replace them after backup.",
              path,
            ),
          );
        }
      } else {
        state.nextArtifacts.set(path, active);
      }
      continue;
    }

    if (pkg !== undefined && orphan !== undefined) {
      if (inspected.kind === "error") {
        addInspectionConflict(state, path, inspected);
        continue;
      }
      if (inspected.kind === "other") {
        addConflict(
          state,
          path,
          diagnostic(
            "SYNC_PATH_CONFLICT",
            "managed-assets",
            "error",
            `Reintroduced orphan target '${path}' is occupied by a non-regular filesystem entry.`,
            "Preserve or replace the entry with a regular file; sync never replaces non-regular entries.",
            path,
          ),
        );
        continue;
      }
      if (inspected.kind === "missing") {
        state.writes.push({ path, content: pkg.content });
        state.reintroduced.add(path);
        state.nextOrphans.delete(path);
        state.nextArtifacts.set(path, {
          path,
          kind: pkg.kind,
          sha256: pkg.sha256,
          source: pkg.source,
        });
        continue;
      }
      const read = readFileSafe(root, path);
      if (!read.ok) {
        addConflict(
          state,
          path,
          diagnostic(
            "SYNC_PATH_ERROR",
            "managed-assets",
            "error",
            `Cannot read reintroduced orphan '${path}'.`,
            "Check filesystem permissions and retry.",
            path,
          ),
          read.diagnostics,
        );
        continue;
      }
      const liveHash = canonicalTextHash(read.value);
      if (!liveHash.ok) {
        addConflict(
          state,
          path,
          diagnostic(
            "SYNC_INVALID_UTF8",
            "managed-assets",
            "error",
            `Reintroduced orphan '${path}' is not valid UTF-8 text.`,
            "Restore the file manually; sync cannot compare invalid bytes.",
            path,
          ),
        );
        continue;
      }
      const L = liveHash.sha256;
      const B = orphan.lastKnownHash;
      const P = pkg.sha256;
      if (L === P) {
        state.reintroduced.add(path);
        state.nextOrphans.delete(path);
        state.nextArtifacts.set(path, {
          path,
          kind: pkg.kind,
          sha256: P,
          source: pkg.source,
        });
      } else if (L === B && B !== P) {
        if (ensureBackup(root, state, path, read.value, options) !== null) {
          state.writes.push({ path, content: pkg.content });
          state.reintroduced.add(path);
          state.nextOrphans.delete(path);
          state.nextArtifacts.set(path, {
            path,
            kind: pkg.kind,
            sha256: P,
            source: pkg.source,
          });
        }
      } else {
        addConflict(
          state,
          path,
          diagnostic(
            "ORPHAN_REINTRODUCED_LOCAL_DRIFT",
            "managed-assets",
            "error",
            `Reintroduced orphan '${path}' differs from both its last-known hash and the current package asset.`,
            "Review the local file and reconcile it manually; --force cannot overwrite ambiguous reintroduced orphans.",
            path,
          ),
        );
      }
      continue;
    }

    if (pkg !== undefined) {
      if (inspected.kind === "missing") {
        state.writes.push({ path, content: pkg.content });
        state.newAssets.add(path);
        state.nextArtifacts.set(path, {
          path,
          kind: pkg.kind,
          sha256: pkg.sha256,
          source: pkg.source,
        });
      } else if (inspected.kind === "error") {
        addInspectionConflict(state, path, inspected);
      } else {
        addConflict(
          state,
          path,
          diagnostic(
            "UNOWNED_NEW_ASSET_COLLISION",
            "managed-assets",
            "error",
            `New package asset target '${path}' already exists without lock ownership.`,
            "Preserve the existing entry and remove or relocate it before running sync; --force cannot adopt it.",
            path,
          ),
        );
      }
      continue;
    }

    if (active !== undefined) {
      if (inspected.kind === "error") {
        addInspectionConflict(state, path, inspected);
      } else if (inspected.kind === "other") {
        addConflict(
          state,
          path,
          diagnostic(
            "SYNC_PATH_CONFLICT",
            "managed-assets",
            "error",
            `Removed-upstream artifact '${path}' is occupied by a non-regular entry.`,
            "Preserve or replace the entry with a regular file; sync never modifies non-regular entries.",
            path,
          ),
        );
      } else if (inspected.kind === "file") {
        state.nextArtifacts.delete(path);
        state.nextOrphans.set(path, {
          path,
          kind: active.kind,
          previousSource: active.source,
          lastKnownHash: active.sha256,
          orphanedInPackageVersion: manifest.packageVersion,
          orphanedAt: nowIso,
        });
        state.removedToOrphans.add(path);
      } else {
        state.nextArtifacts.delete(path);
        state.removedUpstreamAndMissing.add(path);
      }
      continue;
    }

    if (orphan !== undefined) {
      if (inspected.kind === "error") {
        addInspectionConflict(state, path, inspected);
      } else if (inspected.kind === "other") {
        addConflict(
          state,
          path,
          diagnostic(
            "SYNC_PATH_CONFLICT",
            "managed-assets",
            "error",
            `Orphan target '${path}' is occupied by a non-regular entry.`,
            "Preserve or replace the entry manually; sync never modifies non-regular entries.",
            path,
          ),
        );
      } else if (inspected.kind === "file") {
        const read = readFileSafe(root, path);
        if (!read.ok) {
          addConflict(
            state,
            path,
            diagnostic(
              "SYNC_PATH_ERROR",
              "managed-assets",
              "error",
              `Cannot read orphan '${path}'.`,
              "Check filesystem permissions and retry.",
              path,
            ),
            read.diagnostics,
          );
          continue;
        }
        const liveHash = canonicalTextHash(read.value);
        const modified = !liveHash.ok || liveHash.sha256 !== orphan.lastKnownHash;
        state.orphaned.add(path);
        state.diagnostics.push(
          diagnostic(
            modified ? "SYNC_ORPHAN_MODIFIED" : "SYNC_ORPHAN_UNCHANGED",
            "managed-assets",
            "warning",
            modified
              ? `Orphan '${path}' is no longer shipped and differs from its last-known hash; it was preserved.`
              : `Orphan '${path}' is no longer shipped and was preserved unchanged.`,
            "Keep the file if needed or remove it manually; sync never deletes orphans.",
            path,
          ),
        );
      } else {
        state.nextOrphans.delete(path);
        state.prunedOrphans.add(path);
      }
    }
  }
  state.nextOrphans = new Map(
    [...state.nextOrphans.entries()].filter(([path]) => !state.nextArtifacts.has(path)),
  );
}

function planBlocks(
  root: string,
  lock: Lockfile,
  manifest: CurrentPackageManifest,
  state: PlanState,
  options: CreateSyncCommandOptions,
  force: boolean,
): void {
  const templates = new Map(manifest.blocks.map((block) => [block.id, block]));
  const lockBlocks = new Map(lock.managedBlocks.map((block) => [block.id, block]));
  for (const [id, block] of lockBlocks) {
    if (!templates.has(id)) {
      addConflict(
        state,
        block.path,
        diagnostic(
          "SYNC_MANAGED_BLOCK_UNEXPECTED",
          "managed-assets",
          "error",
          `Lock records managed block '${id}' that is not selected by the current target profile.`,
          "Restore the immutable target set or repair the lock manually.",
          block.path,
        ),
      );
    }
  }
  for (const template of manifest.blocks) {
    const lockBlock = lockBlocks.get(template.id);
    if (lockBlock === undefined || lockBlock.path !== template.path) {
      addConflict(
        state,
        template.path,
        diagnostic(
          "SYNC_MANAGED_BLOCK_UNOWNED",
          "managed-assets",
          "error",
          `Managed block '${template.id}' in '${template.path}' is not proven by the lock.`,
          "Restore the lock entry or initialize a clean project; sync never adopts an untracked block.",
          template.path,
        ),
      );
      continue;
    }
    const inspected = inspectEntry(root, template.path);
    if (inspected.kind === "error") {
      addInspectionConflict(state, template.path, inspected);
      continue;
    }
    if (inspected.kind === "other") {
      addConflict(
        state,
        template.path,
        diagnostic(
          "SYNC_PATH_CONFLICT",
          "managed-assets",
          "error",
          `Managed block path '${template.path}' is not a regular file.`,
          "Replace the entry with a regular file; sync never replaces non-regular entries.",
          template.path,
        ),
      );
      continue;
    }
    if (inspected.kind === "missing") {
      state.writes.push({ path: template.path, content: template.bytes });
      state.restoredMissing.add(template.path);
      state.nextBlocks.set(template.id, {
        path: template.path,
        id: template.id,
        sha256: template.sha256,
      });
      continue;
    }
    const read = readFileSafe(root, template.path);
    if (!read.ok) {
      addConflict(
        state,
        template.path,
        diagnostic(
          "SYNC_PATH_ERROR",
          "managed-assets",
          "error",
          `Cannot read managed block file '${template.path}'.`,
          "Check filesystem permissions and retry.",
          template.path,
        ),
        read.diagnostics,
      );
      continue;
    }
    const parsed = parseManagedBlock(read.value, { id: template.id });
    if (parsed.diagnostics.length > 0) {
      state.conflicts.add(template.path);
      state.diagnostics.push(...parsed.diagnostics);
      continue;
    }
    const B = lockBlock.sha256;
    const P = template.sha256;
    if (parsed.block === null) {
      const combined = appendManagedBlock(read.value, template.bytes);
      if (ensureBackup(root, state, template.path, read.value, options) !== null) {
        state.writes.push({ path: template.path, content: combined });
        state.restoredMissing.add(template.path);
        state.nextBlocks.set(template.id, {
          path: template.path,
          id: template.id,
          sha256: P,
        });
      }
      continue;
    }
    const liveHash = canonicalTextHash(parsed.block.block);
    if (!liveHash.ok) {
      addConflict(
        state,
        template.path,
        diagnostic(
          "SYNC_INVALID_UTF8",
          "managed-assets",
          "error",
          `Managed block '${template.id}' is not valid UTF-8 text.`,
          "Restore the file as valid UTF-8 or repair the markers manually.",
          template.path,
        ),
      );
      continue;
    }
    const L = liveHash.sha256;
    if (L === B && B === P) {
      state.nextBlocks.set(template.id, lockBlock);
    } else if (L === B && P !== B) {
      const replacement = replaceManagedBlockRange(parsed.block, template.text);
      if (ensureBackup(root, state, template.path, read.value, options) !== null) {
        state.writes.push({ path: template.path, content: replacement });
        state.updated.add(template.path);
        state.nextBlocks.set(template.id, {
          path: template.path,
          id: template.id,
          sha256: P,
        });
      }
    } else if (L === P && P !== B) {
      state.alreadyCurrent.add(template.path);
      state.nextBlocks.set(template.id, {
        path: template.path,
        id: template.id,
        sha256: P,
      });
    } else if (L !== B && L !== P) {
      if (force) {
        const replacement = replaceManagedBlockRange(parsed.block, template.text);
        if (ensureBackup(root, state, template.path, read.value, options) !== null) {
          state.writes.push({ path: template.path, content: replacement });
          state.forcedRestores.add(template.path);
          state.nextBlocks.set(template.id, {
            path: template.path,
            id: template.id,
            sha256: P,
          });
        }
      } else {
        addConflict(
          state,
          template.path,
          diagnostic(
            "SYNC_MANAGED_BLOCK_DRIFT",
            "managed-assets",
            "error",
            `Managed block '${template.id}' in '${template.path}' has local changes.`,
            "Review the changes and run dogent sync --force --yes (or confirm interactively) to restore only the managed marker range after backup.",
            template.path,
          ),
        );
      }
    }
  }
}

function planPluginRegistration(
  root: string,
  lock: Lockfile,
  manifest: CurrentPackageManifest,
  state: PlanState,
  options: CreateSyncCommandOptions,
  force: boolean,
): void {
  const registration = manifest.pluginRegistration;
  if (registration === null) return;
  const configPath = registration.path;
  const lockEntry = lock.managedConfigEntries.find(
    (entry) => entry.kind === "plugin-registration" && entry.path === configPath,
  );
  if (lockEntry === undefined) {
    addConflict(
      state,
      configPath,
      diagnostic(
        "SYNC_CONFIG_ENTRY_UNOWNED",
        "configuration",
        "error",
        `OpenCode config '${configPath}' has no lock-proven Dōgent plugin registration.`,
        "Restore the lock entry or reinstall on a clean project; sync never adopts an unowned registration.",
        configPath,
      ),
    );
    return;
  }
  const inspected = inspectEntry(root, configPath);
  if (inspected.kind === "error") {
    addInspectionConflict(state, configPath, inspected);
    return;
  }
  if (inspected.kind !== "file") {
    addConflict(
      state,
      configPath,
      diagnostic(
        "SYNC_OPENCODE_CONFIG_INVALID",
        "configuration",
        "error",
        `Selected OpenCode config '${configPath}' is missing or not a regular file.`,
        "Restore the selected OpenCode config; sync does not recreate a deleted config and --force cannot override this.",
        configPath,
      ),
    );
    return;
  }
  const read = readFileSafe(root, configPath);
  if (!read.ok) {
    addConflict(
      state,
      configPath,
      diagnostic(
        "SYNC_OPENCODE_CONFIG_INVALID",
        "configuration",
        "error",
        `Cannot read OpenCode config '${configPath}'.`,
        "Check filesystem permissions and retry.",
        configPath,
      ),
      read.diagnostics,
    );
    return;
  }
  const classified = classifyOpenCodeConfig(read.value, {
    path: configPath,
    managedConfigEntries: lock.managedConfigEntries,
  });
  if (classified.classification === null) {
    addConflict(
      state,
      configPath,
      diagnostic(
        "SYNC_OPENCODE_CONFIG_INVALID",
        "configuration",
        "error",
        `OpenCode config '${configPath}' is malformed or has an invalid plugins shape.`,
        "Fix the JSONC configuration manually; sync never repairs malformed configs.",
        configPath,
      ),
      classified.diagnostics,
    );
    return;
  }
  const classification = classified.classification;
  const status = classification.registration.status;
  const B = lockEntry.value;
  const P = registration.value;
  const matching = classification.entries.filter((entry) => entry.targetsLocalPlugin);
  const singleString =
    matching.length === 1 && typeof matching[0].value === "string"
      ? matching[0].value
      : null;

  if (status === "managed" && singleString === B) {
    if (B === P) {
      state.nextConfigEntries.push(lockEntry);
      return;
    }
    const edited = editOpenCodeConfigPluginRegistration(read.value, {
      path: configPath,
      managedConfigEntries: lock.managedConfigEntries,
      operation: "update",
    });
    if (edited.text === null || edited.diagnostics.length > 0) {
      addConflict(
        state,
        configPath,
        diagnostic(
          "SYNC_OPENCODE_CONFIG_EDIT_FAILED",
          "configuration",
          "error",
          `Could not update the managed plugin registration in '${configPath}'.`,
          "Fix the JSONC structure or restore the config manually.",
          configPath,
        ),
        edited.diagnostics,
      );
      return;
    }
    if (ensureBackup(root, state, configPath, read.value, options) !== null) {
      state.writes.push({ path: configPath, content: edited.text });
      state.configEntriesUpdated.add(configPath);
      state.nextConfigEntries.push({
        path: lockEntry.path,
        kind: lockEntry.kind,
        value: P,
      });
    }
    return;
  }

  if (status === "managed-drift" && singleString === P && P !== B) {
    state.configEntriesAlreadyCurrent.add(configPath);
    state.nextConfigEntries.push({
      path: lockEntry.path,
      kind: lockEntry.kind,
      value: P,
    });
    return;
  }

  if (force) {
    const restored = editOpenCodeConfigPluginRegistration(read.value, {
      path: configPath,
      managedConfigEntries: lock.managedConfigEntries,
      operation: "restore",
    });
    if (restored.text === null || restored.diagnostics.length > 0) {
      addConflict(
        state,
        configPath,
        diagnostic(
          "SYNC_OPENCODE_CONFIG_EDIT_FAILED",
          "configuration",
          "error",
          `Could not restore the lock-proven plugin registration in '${configPath}'.`,
          "Fix the JSONC structure or restore the config manually.",
          configPath,
        ),
        restored.diagnostics,
      );
      return;
    }
    if (ensureBackup(root, state, configPath, read.value, options) !== null) {
      state.writes.push({ path: configPath, content: restored.text });
      state.configEntriesForcedRestores.add(configPath);
      state.nextConfigEntries.push({
        path: lockEntry.path,
        kind: lockEntry.kind,
        value: B,
      });
    }
    return;
  }

  addConflict(
    state,
    configPath,
    diagnostic(
      status === "managed-missing" || status === "unregistered"
        ? "OPENCODE_CONFIG_PLUGIN_MISSING"
        : "OPENCODE_CONFIG_PLUGIN_DRIFT",
      "configuration",
      "error",
      `OpenCode plugin registration in '${configPath}' is missing, modified, duplicated or conflicting.`,
      "Review the config and run dogent sync --force --yes (or confirm interactively) to restore the lock-proven registration after backup.",
      configPath,
    ),
    classified.diagnostics,
  );
}

interface ReconcileResult {
  state: PlanState;
  lock: Lockfile;
  serializedLock: string;
}

function planReconciliation(
  root: string,
  lock: Lockfile,
  lockText: string,
  manifest: CurrentPackageManifest,
  options: CreateSyncCommandOptions,
  force: boolean,
): ReconcileResult {
  const nowMs = (options.now ?? Date.now)();
  const nowIso = new Date(nowMs).toISOString();
  const state: PlanState = {
    diagnostics: [],
    conflicts: new Set(),
    updated: new Set(),
    newAssets: new Set(),
    restoredMissing: new Set(),
    alreadyCurrent: new Set(),
    configEntriesUpdated: new Set(),
    configEntriesAlreadyCurrent: new Set(),
    configEntriesForcedRestores: new Set(),
    removedToOrphans: new Set(),
    removedUpstreamAndMissing: new Set(),
    orphaned: new Set(),
    reintroduced: new Set(),
    prunedOrphans: new Set(),
    forcedRestores: new Set(),
    backups: [],
    writes: [],
    nextArtifacts: new Map(lock.artifacts.map((artifact) => [artifact.path, artifact])),
    nextOrphans: new Map(
      lock.orphanedArtifacts.map((orphan) => [orphan.path, orphan]),
    ),
    nextBlocks: new Map(
      lock.managedBlocks.map((block) => [block.id, block]),
    ),
    nextConfigEntries: [],
    backupBySource: new Map(),
    reservedBackups: new Set(),
  };

  if (lock.targets.includes("opencode")) {
    scanReservedSkillNamespace(root, lock, state);
  }
  planArtifacts(root, lock, manifest, state, options, force, nowIso);
  planBlocks(root, lock, manifest, state, options, force);
  planPluginRegistration(root, lock, manifest, state, options, force);

  if (state.nextConfigEntries.length === 0 && !lock.targets.includes("opencode")) {
    state.nextConfigEntries = [...lock.managedConfigEntries];
  }
  const nextLock: Lockfile = {
    lockfileVersion: 1,
    packageVersion: manifest.packageVersion,
    configVersion: 1,
    targets: lock.targets,
    artifacts: [...state.nextArtifacts.values()],
    managedBlocks: [...state.nextBlocks.values()],
    managedConfigEntries: state.nextConfigEntries,
    orphanedArtifacts: [...state.nextOrphans.values()],
  };
  const serializedLock = serializeLock(nextLock);
  const hasErrors = state.diagnostics.some((item) => item.severity === "error");
  if (!hasErrors && serializedLock !== lockText) {
    state.writes.push({ path: LOCK_PATH, content: serializedLock });
  }
  return { state, lock: nextLock, serializedLock };
}

function humanSummary(data: SyncData): string {
  const lines: string[] = [];
  lines.push(
    data.dryRun
      ? `Dōgent sync plan at ${data.packageVersion.current} (dry-run).`
      : `Dōgent sync completed for package ${data.packageVersion.current}.`,
  );
  lines.push(
    `Package version: ${data.packageVersion.previous} -> ${data.packageVersion.current}`,
  );
  const sections: Array<[string, string[]]> = [
    ["Updated", data.updated],
    ["New assets", data.newAssets],
    ["Restored missing", data.restoredMissing],
    ["Already current", data.alreadyCurrent],
    ["Config entries updated", data.configEntriesUpdated],
    ["Config entries already current", data.configEntriesAlreadyCurrent],
    ["Config entries force-restored", data.configEntriesForcedRestores],
    ["Moved to orphans", data.removedToOrphans],
    ["Removed upstream and missing", data.removedUpstreamAndMissing],
    ["Retained orphans", data.orphaned],
    ["Reintroduced orphans", data.reintroduced],
    ["Pruned orphans", data.prunedOrphans],
    ["Forced restores", data.forcedRestores],
    ["Backups", data.backups],
    ["Conflicts", data.conflicts],
  ];
  for (const [label, values] of sections) {
    if (values.length > 0) lines.push(`${label}: ${values.join(", ")}`);
  }
  return `${lines.join("\n")}\n`;
}

async function confirmInteractive(
  options: CreateSyncCommandOptions,
  message: string,
): Promise<boolean> {
  if (options.confirm !== undefined) {
    return await options.confirm(message);
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await rl.question(`${message}\nType 'yes' to continue: `);
    return answer.trim().toLowerCase() === "yes";
  } finally {
    rl.close();
  }
}

function dataConflictsFromDiagnostics(
  diagnostics: readonly Diagnostic[],
): string[] {
  return sortUnique(
    diagnostics
      .map((item) => item.path)
      .filter((path): path is string => path !== null),
  );
}

async function runSync(
  context: CommandContext,
  options: CreateSyncCommandOptions,
): Promise<CommandHandlerResult<SyncData>> {
  const parsed = parseFlags(context.args);
  if (!parsed.ok) {
    return {
      status: "error",
      data: emptyData("", "", false),
      diagnostics: parsed.diagnostics,
    };
  }
  const args = parsed.value;
  const root = context.project.root;
  const nowTag = options.now ?? Date.now;

  if (context.project.boundary.kind !== "installed") {
    const diagnostics = context.project.diagnostics.length > 0
      ? context.project.diagnostics
      : [
          diagnostic(
            "SYNC_INSTALLATION_INVALID",
            "installation",
            "error",
            "No valid Dōgent installation was found.",
            "Run dogent init on a clean project or restore dogent.config.json and dogent.lock.json.",
            null,
          ),
        ];
    return {
      status: "blocked",
      data: emptyData("", "", args.dryRun),
      diagnostics: sortDiagnostics(diagnostics),
      human: humanSummary(emptyData("", "", args.dryRun)),
    };
  }

  if (args.dryRun) {
    const lockInspection = inspectCliLock(root, { now: nowTag });
    if (!lockInspection.ok || lockInspection.value.state !== "none") {
      const diagnostics = [
        ...(lockInspection.ok ? [] : lockInspection.diagnostics),
        diagnostic(
          "SYNC_RECOVERY_REQUIRED",
          "recovery",
          "error",
          "A CLI lock prevents a trustworthy sync dry-run; no recovery was attempted.",
          "Run npx --no-install dogent recover (or doctor for guidance) before retrying sync.",
          ".dogent/cli.lock",
        ),
      ];
      return {
        status: "error",
        data: {
          ...emptyData("", "", true),
          conflicts: dataConflictsFromDiagnostics(diagnostics),
        },
        diagnostics: sortDiagnostics(diagnostics),
      };
    }
    const pending = inspectPendingTransactions(root);
    if (!pending.ok || pending.value.pending) {
      const diagnostics = [
        ...(pending.ok ? [] : pending.diagnostics),
        diagnostic(
          "SYNC_RECOVERY_REQUIRED",
          "recovery",
          "error",
          "Pending transaction state prevents a trustworthy sync dry-run; no recovery was attempted.",
          "Run npx --no-install dogent recover before retrying sync.",
          ".dogent/transactions",
        ),
      ];
      return {
        status: "error",
        data: {
          ...emptyData("", "", true),
          conflicts: dataConflictsFromDiagnostics(diagnostics),
        },
        diagnostics: sortDiagnostics(diagnostics),
      };
    }
  }

  let lockHandle: CliLockHandle | null = null;
  if (!args.dryRun) {
    const acquired = acquireCliLock(root, {
      command: "sync",
      now: nowTag,
    });
    if (!acquired.ok) {
      return {
        status: "error",
        data: {
          ...emptyData("", "", false),
          conflicts: dataConflictsFromDiagnostics(acquired.diagnostics),
        },
        diagnostics: acquired.diagnostics,
      };
    }
    lockHandle = acquired.value;
    const pending = inspectPendingTransactions(root);
    if (!pending.ok) {
      releaseCliLock(root, lockHandle);
      return {
        status: "error",
        data: emptyData("", "", false),
        diagnostics: pending.diagnostics,
      };
    }
    if (pending.value.pending) {
      const recovered = recoverTransactions(root);
      if (!recovered.ok || recovered.value.conflicts.length > 0) {
        releaseCliLock(root, lockHandle);
        const diagnostics = [
          ...(recovered.ok ? [] : recovered.diagnostics),
          diagnostic(
            "SYNC_RECOVERY_REQUIRED",
            "recovery",
            "error",
            recovered.ok && recovered.value.conflicts.length > 0
              ? `Recovery could not complete: ${recovered.value.conflicts.join("; ")}`
              : "Recovery of a pending transaction failed.",
            "Inspect the transaction journal and resolve conflicts manually, then run dogent recover.",
            ".dogent/transactions",
          ),
        ];
        return {
          status: "error",
          data: {
            ...emptyData("", "", false),
            conflicts: dataConflictsFromDiagnostics(diagnostics),
          },
          diagnostics: sortDiagnostics(diagnostics),
        };
      }
    }
  }

  const releaseIfHeld = (): Diagnostic[] => {
    if (lockHandle === null) return [];
    const released = releaseCliLock(root, lockHandle);
    lockHandle = null;
    return released.ok ? [] : released.diagnostics;
  };

  const installation = loadInstallation(root);
  if (!installation.ok) {
    const releaseDiagnostics = releaseIfHeld();
    const diagnostics = [...installation.diagnostics, ...releaseDiagnostics];
    return {
      status: "blocked",
      data: {
        ...emptyData("", "", args.dryRun),
        conflicts: dataConflictsFromDiagnostics(diagnostics),
      },
      diagnostics: sortDiagnostics(diagnostics),
      human: humanSummary(emptyData("", "", args.dryRun)),
    };
  }
  const { config, lock } = installation;

  const providerRoot =
    options.packageRoot ??
    packageRootFrom(dirname(fileURLToPath(import.meta.url)));
  if (providerRoot === null) {
    const releaseDiagnostics = releaseIfHeld();
    const diagnostics = [
      diagnostic(
        "SYNC_PACKAGE_ASSET_ERROR",
        "managed-assets",
        "error",
        "Could not locate the Dōgent package root for shipped assets.",
        "Reinstall Dōgent so its package assets are available.",
        null,
      ),
      ...releaseDiagnostics,
    ];
    return {
      status: "error",
      data: {
        ...emptyData(lock.packageVersion, "", args.dryRun),
        conflicts: dataConflictsFromDiagnostics(diagnostics),
      },
      diagnostics: sortDiagnostics(diagnostics),
    };
  }
  const packageVersion = options.packageVersion ?? readPackageVersion(providerRoot);
  if (packageVersion === null) {
    const releaseDiagnostics = releaseIfHeld();
    const diagnostics = [
      diagnostic(
        "SYNC_PACKAGE_ASSET_ERROR",
        "managed-assets",
        "error",
        "Could not read the installed Dōgent package version.",
        "Reinstall Dōgent so package.json is valid.",
        "package.json",
      ),
      ...releaseDiagnostics,
    ];
    return {
      status: "error",
      data: {
        ...emptyData(lock.packageVersion, "", args.dryRun),
        conflicts: dataConflictsFromDiagnostics(diagnostics),
      },
      diagnostics: sortDiagnostics(diagnostics),
    };
  }
  const assetProvider = options.assetProvider ??
    createSyncAssetProvider(providerRoot, packageVersion, {
      code: "SYNC_PACKAGE_ASSET_ERROR",
    });
  const manifest = buildCurrentPackageManifest({
    targets: config.agents.targets as readonly ConfigTarget[],
    opencodeConfigPath: config.opencode.config ?? null,
    packageRoot: providerRoot,
    packageVersion,
    assetProvider,
    localPluginPath: DEFAULT_LOCAL_PLUGIN_PATH,
  });
  if (!manifest.ok) {
    const releaseDiagnostics = releaseIfHeld();
    const diagnostics = [...manifest.diagnostics, ...releaseDiagnostics];
    return {
      status: "error",
      data: {
        ...emptyData(lock.packageVersion, packageVersion, args.dryRun),
        conflicts: dataConflictsFromDiagnostics(diagnostics),
      },
      diagnostics: sortDiagnostics(diagnostics),
    };
  }

  const planned = planReconciliation(
    root,
    lock,
    installation.lockText,
    manifest.value,
    options,
    args.force,
  );
  const hasErrors = planned.state.diagnostics.some(
    (item) => item.severity === "error",
  );
  const data = dataFromState(
    planned.state,
    lock.packageVersion,
    packageVersion,
    args.dryRun,
  );

  if (hasErrors || planned.state.conflicts.size > 0) {
    const releaseDiagnostics = releaseIfHeld();
    const diagnostics = sortDiagnostics([
      ...planned.state.diagnostics,
      ...releaseDiagnostics,
    ]);
    const blockedData: SyncData = args.dryRun
      ? data
      : {
          ...emptyData(lock.packageVersion, packageVersion, false),
          conflicts: data.conflicts,
        };
    return {
      status: "blocked",
      data: blockedData,
      diagnostics,
      human: humanSummary(blockedData),
    };
  }

  if (args.dryRun) {
    return {
      status: "ok",
      data,
      diagnostics: sortDiagnostics(planned.state.diagnostics),
      human: humanSummary(data),
    };
  }

  const destructivePaths = [
    ...data.forcedRestores,
    ...data.configEntriesForcedRestores,
  ];
  if (destructivePaths.length > 0 && !args.yes) {
    const interactive =
      options.isInteractive ??
      (process.stdin.isTTY === true && process.stdout.isTTY === true);
    if (!interactive && options.confirm === undefined) {
      const releaseDiagnostics = releaseIfHeld();
      const diagnostics = [
        diagnostic(
          "SYNC_CONFIRMATION_REQUIRED",
          "usage",
          "error",
          "Forced sync overwrite requires explicit confirmation; non-interactive use requires both --force and --yes.",
          "Re-run with dogent sync --force --yes after reviewing the planned paths.",
          null,
        ),
        ...releaseDiagnostics,
      ];
      return {
        status: "error",
        data,
        diagnostics: sortDiagnostics(diagnostics),
      };
    }
    const message = [
      "The following lock-proven paths will be overwritten after backup:",
      ...destructivePaths.map((path) => `- ${path}`),
      `Backups will be written under .dogent/backups/.`,
    ].join("\n");
    let confirmed = false;
    try {
      confirmed = await confirmInteractive(options, message);
    } catch {
      confirmed = false;
    }
    if (!confirmed) {
      const releaseDiagnostics = releaseIfHeld();
      const diagnostics = [
        diagnostic(
          "SYNC_CONFIRMATION_DECLINED",
          "usage",
          "error",
          "Forced sync was not confirmed; no project files were changed.",
          "Re-run and confirm explicitly, or omit --force.",
          null,
        ),
        ...releaseDiagnostics,
      ];
      return {
        status: "blocked",
        data,
        diagnostics: sortDiagnostics(diagnostics),
      };
    }
  }

  if (planned.state.writes.length > 0) {
    const targetPaths = new Set(planned.state.writes.map((write) => write.path));
    const readOnlyPaths = [CONFIG_PATH, LOCK_PATH].filter(
      (path) => !targetPaths.has(path),
    );
    const staged = stageTransaction(root, {
      command: "sync",
      targets: planned.state.writes,
      readOnlyPaths,
      ...(options.now === undefined ? {} : { now: options.now }),
    });
    if (!staged.ok) {
      const releaseDiagnostics = releaseIfHeld();
      return {
        status: "error",
        data: { ...data, backups: [] },
        diagnostics: sortDiagnostics([...staged.diagnostics, ...releaseDiagnostics]),
      };
    }
    const applied = applyTransaction(root, staged.value);
    if (!applied.ok) {
      const releaseDiagnostics = releaseIfHeld();
      return {
        status: "error",
        data: { ...data, backups: [] },
        diagnostics: sortDiagnostics([...applied.diagnostics, ...releaseDiagnostics]),
      };
    }
  }

  const releaseDiagnostics = releaseIfHeld();
  if (releaseDiagnostics.length > 0) {
    return {
      status: "error",
      data,
      diagnostics: sortDiagnostics(releaseDiagnostics),
    };
  }
  return {
    status: "ok",
    data,
    diagnostics: sortDiagnostics(planned.state.diagnostics),
    human: humanSummary(data),
  };
}

export function createSyncCommand(
  options: CreateSyncCommandOptions = {},
): CommandRegistration {
  return {
    name: "sync",
    discovery: "installed",
    handler: (context: CommandContext) => runSync(context, options),
  };
}

export const syncCommand: CommandRegistration = createSyncCommand();
