import { lstatSync, readdirSync, realpathSync, type Stats } from "node:fs";
import { join, relative, sep } from "node:path";
import type { Diagnostic } from "../core/diagnostics.js";
import { sortDiagnostics } from "../core/diagnostics.js";
import type { ArchiveEntry } from "../core/parsers/archive.js";
import { parseConfig } from "../core/parsers/config.js";
import type { ConfigTarget, ParsedConfig } from "../core/parsers/config.js";
import type { ProjectSkillDirectoryEntry, ProjectSkillSupportingFile, ProjectSkillsSnapshot } from "../core/parsers/project-skills.js";
import { normalizeProjectPath } from "../core/paths.js";
import { canonicalTextHash, sha256Hex } from "./manifest.js";
import type { Lockfile } from "../core/parsers/lock.js";
import { resolveContainedPath, readFileSafe, type FsResult } from "./fs-safe.js";
import { inspectCliLock, type LockState } from "./lock.js";
import { inspectPendingTransactions } from "./transaction.js";

const CONFIG_PATH = "dogent.config.json";
const LOCK_PATH = "dogent.lock.json";
const ROADMAP_PATH = "docs/ROADMAP.md";
const BACKLOG_PATH = "docs/BACKLOG.md";
const PLAN_PATH = "docs/PLAN.md";
const APPROVALS_PATH = ".dogent/approvals.json";
const ARCHIVE_DIR = "docs/plans";
const AGENTS_PATH = "AGENTS.md";
const GITIGNORE_PATH = ".gitignore";
const SKILLS_DIR = ".opencode/skills";

const MAX_SKILL_SUPPORTING_FILES = 200;
const MAX_SKILL_SUPPORTING_DEPTH = 4;

export interface ProjectSnapshot {
  root: string;
  config: Uint8Array | null;
  lock: Uint8Array | null;
  roadmap: string | null;
  backlog: string | null;
  activePlan: string | null;
  approvals: string | null;
  archives: ArchiveEntry[];
  agentsMd: string | null;
  gitignore: string | null;
  opencodeConfigPath: string | null;
  opencodeConfig: Uint8Array | null;
  projectSkills: ProjectSkillsSnapshot | undefined;
  /** Sorted, deduplicated project-relative documents the loader inspected. */
  checkedDocuments: string[];
  diagnostics: Diagnostic[];
}

export type LiveArtifactKind =
  | "missing"
  | "valid"
  | "modified"
  | "non-regular"
  | "error";

export interface LiveArtifactState {
  path: string;
  kind: LiveArtifactKind;
  sha256: string | null;
  diagnostics: Diagnostic[];
}

export interface RecoveryProbe {
  lockState: LockState;
  pending: boolean;
  inspectFailed: boolean;
  diagnostics: Diagnostic[];
}

function errorCode(error: unknown): string | null {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : null;
  }
  return null;
}

function readDiagnostic(
  path: string,
  message: string,
  remediation: string,
): Diagnostic {
  return {
    code: "SNAPSHOT_READ_ERROR",
    category: "security",
    severity: "error",
    message,
    remediation,
    path,
    line: null,
  };
}

function readOptionalBytes(
  root: string,
  relativePath: string,
  checked: Set<string>,
): FsResult<Uint8Array | null> {
  checked.add(relativePath);
  const read = readFileSafe(root, relativePath);
  if (read.ok) return { ok: true, value: read.value };
  if (read.diagnostics[0]?.code === "FS_NOT_FOUND") {
    return { ok: true, value: null };
  }
  return { ok: false, diagnostics: read.diagnostics };
}

function readOptionalText(
  root: string,
  relativePath: string,
  checked: Set<string>,
): FsResult<string | null> {
  const bytes = readOptionalBytes(root, relativePath, checked);
  if (!bytes.ok) return bytes;
  if (bytes.value === null) return { ok: true, value: null };
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes.value);
    return { ok: true, value: text };
  } catch {
    return {
      ok: false,
      diagnostics: [
        readDiagnostic(
          relativePath,
          `File '${relativePath}' is not valid UTF-8.`,
          "Restore the document as valid UTF-8 text.",
        ),
      ],
    };
  }
}

function inspectDirectory(
  root: string,
  relativeDir: string,
): { ok: true; directory: string | null; diagnostics: Diagnostic[] } {
  const resolved = resolveContainedPath(root, relativeDir, { forWrite: false });
  if (!resolved.ok) {
    if (resolved.diagnostics[0]?.code === "FS_NOT_FOUND") {
      return { ok: true, directory: null, diagnostics: [] };
    }
    return { ok: true, directory: null, diagnostics: resolved.diagnostics };
  }
  try {
    const info = lstatSync(resolved.value);
    if (info.isDirectory()) {
      return { ok: true, directory: resolved.value, diagnostics: [] };
    }
    if (info.isSymbolicLink()) {
      return {
        ok: true,
        directory: null,
        diagnostics: [
          readDiagnostic(
            relativeDir,
            `Directory '${relativeDir}' is a symbolic link.`,
            "Use a real directory inside the project root.",
          ),
        ],
      };
    }
    return {
      ok: true,
      directory: null,
      diagnostics: [
        readDiagnostic(
          relativeDir,
          `Path '${relativeDir}' is not a directory.`,
          "Replace the entry with a real directory.",
        ),
      ],
    };
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      return { ok: true, directory: null, diagnostics: [] };
    }
    return {
      ok: true,
      directory: null,
      diagnostics: [
        readDiagnostic(
          relativeDir,
          `Cannot inspect '${relativeDir}'.`,
          "Check filesystem permissions and retry.",
        ),
      ],
    };
  }
}

function loadArchives(
  root: string,
  checked: Set<string>,
  diagnostics: Diagnostic[],
): ArchiveEntry[] {
  const inspected = inspectDirectory(root, ARCHIVE_DIR);
  diagnostics.push(...inspected.diagnostics);
  if (inspected.directory === null) return [];
  let names: string[];
  try {
    names = readdirSync(inspected.directory).sort((a, b) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
  } catch {
    diagnostics.push(
      readDiagnostic(
        ARCHIVE_DIR,
        `Cannot list '${ARCHIVE_DIR}'.`,
        "Check filesystem permissions and retry.",
      ),
    );
    return [];
  }
  const entries: ArchiveEntry[] = [];
  for (const name of names) {
    const childPath = `${ARCHIVE_DIR}/${name}`;
    let info: Stats;
    try {
      info = lstatSync(join(inspected.directory, name));
    } catch {
      diagnostics.push(
        readDiagnostic(
          childPath,
          `Cannot inspect '${childPath}'.`,
          "Check filesystem permissions and retry.",
        ),
      );
      continue;
    }
    if (info.isDirectory()) {
      entries.push({ kind: "directory", name });
      continue;
    }
    if (!info.isFile()) {
      diagnostics.push(
        readDiagnostic(
          childPath,
          `Archive entry '${childPath}' is not a regular file.`,
          "Keep docs/plans flat with only completed archived PLAN files.",
        ),
      );
      continue;
    }
    checked.add(childPath);
    const read = readFileSafe(root, childPath);
    if (read.ok) {
      entries.push({
        kind: "file",
        name,
        content: read.value.toString("utf8"),
      });
    } else if (read.diagnostics[0]?.code !== "FS_NOT_FOUND") {
      diagnostics.push(...read.diagnostics);
    }
  }
  return entries;
}

function projectRelativeResolved(
  root: string,
  absolutePath: string,
): string {
  const rel = relative(root, absolutePath);
  if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || rel.startsWith(sep)) {
    return "../outside-root";
  }
  return rel.split(sep).join("/");
}

function collectSupportingFiles(
  skillDirRelative: string,
  currentAbsolute: string,
  relativeToSkill: string,
  files: ProjectSkillSupportingFile[],
  state: { visited: number; root: string },
): void {
  let names: string[];
  try {
    names = readdirSync(currentAbsolute).sort((a, b) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
  } catch {
    return;
  }
  for (const name of names) {
    if (state.visited >= MAX_SKILL_SUPPORTING_FILES) return;
    const absolute = join(currentAbsolute, name);
    const relativePath = relativeToSkill === "" ? name : `${relativeToSkill}/${name}`;
    if (relativePath === "SKILL.md") continue;
    let info: Stats;
    try {
      info = lstatSync(absolute);
    } catch {
      continue;
    }
    state.visited += 1;
    if (info.isSymbolicLink()) {
      let target: string;
      try {
        target = realpathSync(absolute);
      } catch {
        files.push({ path: relativePath, resolvedPath: "../outside-root" });
        continue;
      }
      const resolved = projectRelativeResolved(state.root, target);
      if (resolved === "../outside-root") {
        files.push({ path: relativePath, resolvedPath: resolved });
        continue;
      }
      let targetInfo: Stats;
      try {
        targetInfo = lstatSync(target);
      } catch {
        continue;
      }
      if (targetInfo.isDirectory()) {
        if (relativePath.split("/").length < MAX_SKILL_SUPPORTING_DEPTH) {
          collectSupportingFiles(
            skillDirRelative,
            target,
            relativePath,
            files,
            state,
          );
        }
      } else if (targetInfo.isFile()) {
        files.push({ path: relativePath, resolvedPath: resolved });
      }
      continue;
    }
    if (info.isDirectory()) {
      if (relativePath.split("/").length < MAX_SKILL_SUPPORTING_DEPTH) {
        collectSupportingFiles(
          skillDirRelative,
          absolute,
          relativePath,
          files,
          state,
        );
      }
    } else if (info.isFile()) {
      files.push({
        path: relativePath,
        resolvedPath: `${skillDirRelative}/${relativePath}`,
      });
    }
  }
}

function buildProjectSkillsSnapshot(
  root: string,
  diagnostics: Diagnostic[],
): ProjectSkillsSnapshot {
  const inspected = inspectDirectory(root, SKILLS_DIR);
  diagnostics.push(...inspected.diagnostics);
  if (inspected.directory === null) return { entries: [] };
  let names: string[];
  try {
    names = readdirSync(inspected.directory).sort((a, b) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
  } catch {
    diagnostics.push(
      readDiagnostic(
        SKILLS_DIR,
        `Cannot list '${SKILLS_DIR}'.`,
        "Check filesystem permissions and retry.",
      ),
    );
    return { entries: [] };
  }
  const entries: ProjectSkillDirectoryEntry[] = [];
  for (const name of names) {
    const absolute = join(inspected.directory, name);
    const relativeDir = `${SKILLS_DIR}/${name}`;
    let info: Stats;
    try {
      info = lstatSync(absolute);
    } catch {
      entries.push({ name, kind: "other" });
      continue;
    }
    if (info.isSymbolicLink()) {
      let target: string;
      let kind: ProjectSkillDirectoryEntry["kind"] = "symlink";
      let resolvedPath: string;
      try {
        target = realpathSync(absolute);
        resolvedPath = projectRelativeResolved(root, target);
        const targetInfo = lstatSync(target);
        if (resolvedPath !== "../outside-root") {
          if (targetInfo.isDirectory()) kind = "directory";
          else if (targetInfo.isFile()) kind = "file";
        }
      } catch {
        resolvedPath = "../outside-root";
      }
      if (resolvedPath === "../outside-root") {
        entries.push({ name, kind: "symlink", resolvedPath });
        continue;
      }
      if (kind === "directory") {
        const skillMdRelative = `${relativeDir}/SKILL.md`;
        const read = readFileSafe(root, skillMdRelative);
        if (read.ok) {
          entries.push({
            name,
            kind,
            resolvedPath,
            skillMd: read.value.toString("utf8"),
            skillMdResolvedPath: skillMdRelative,
          });
        } else {
          if (read.diagnostics[0]?.code !== "FS_NOT_FOUND") {
            diagnostics.push(...read.diagnostics);
          }
          entries.push({ name, kind, resolvedPath, skillMd: null });
        }
        continue;
      }
      entries.push({ name, kind });
      continue;
    }
    if (info.isDirectory()) {
      const skillMdRelative = `${relativeDir}/SKILL.md`;
      const read = readFileSafe(root, skillMdRelative);
      const supportingFiles: ProjectSkillSupportingFile[] = [];
      collectSupportingFiles(
        relativeDir,
        absolute,
        "",
        supportingFiles,
        { visited: 0, root },
      );
      const entry: ProjectSkillDirectoryEntry = {
        name,
        kind: "directory",
        resolvedPath: relativeDir,
        supportingFiles,
      };
      if (read.ok) {
        entry.skillMd = read.value.toString("utf8");
        entry.skillMdResolvedPath = skillMdRelative;
      } else {
        entry.skillMd = null;
        if (read.diagnostics[0]?.code !== "FS_NOT_FOUND") {
          diagnostics.push(...read.diagnostics);
        }
      }
      entries.push(entry);
      continue;
    }
    entries.push({
      name,
      kind: info.isFile() ? "file" : "other",
      resolvedPath: relativeDir,
    });
  }
  return { entries };
}

/**
 * Loads every read-only project document needed by `check`, `doctor` and
 * `status`. The loader only reads, lists and stats paths (no writes, no
 * recovery) and never follows escaping or final symlinks.
 */
export function loadProjectSnapshot(rootReal: string): ProjectSnapshot {
  const root = rootReal;
  const checked = new Set<string>();
  const diagnostics: Diagnostic[] = [];

  const collect = <T>(result: FsResult<T>, fallback: T): T => {
    if (result.ok) return result.value;
    diagnostics.push(...result.diagnostics);
    return fallback;
  };

  const config = collect(readOptionalBytes(root, CONFIG_PATH, checked), null);
  const lock = collect(readOptionalBytes(root, LOCK_PATH, checked), null);
  const roadmap = collect(readOptionalText(root, ROADMAP_PATH, checked), null);
  const backlog = collect(readOptionalText(root, BACKLOG_PATH, checked), null);
  const activePlan = collect(readOptionalText(root, PLAN_PATH, checked), null);
  const approvals = collect(readOptionalText(root, APPROVALS_PATH, checked), null);
  const archives = loadArchives(root, checked, diagnostics);

  let configModel: ParsedConfig | null = null;
  if (config !== null) {
    configModel = parseConfig(config, { path: CONFIG_PATH }).config;
  }
  const targets: readonly ConfigTarget[] = configModel?.agents.targets ?? [];

  let agentsMd: string | null = null;
  if (targets.includes("agents-md")) {
    agentsMd = collect(readOptionalText(root, AGENTS_PATH, checked), null);
  }
  const gitignore = collect(readOptionalText(root, GITIGNORE_PATH, checked), null);

  let opencodeConfigPath: string | null = null;
  let opencodeConfig: Uint8Array | null = null;
  let projectSkills: ProjectSkillsSnapshot | undefined;

  if (targets.includes("opencode")) {
    projectSkills = buildProjectSkillsSnapshot(root, diagnostics);
    const configured = configModel?.opencode.config ?? null;
    if (configured !== null && configured.length > 0) {
      opencodeConfigPath = configured;
      opencodeConfig = collect(
        readOptionalBytes(root, configured, checked),
        null,
      );
    }
  }

  if (activePlan === null) checked.delete(PLAN_PATH);
  if (agentsMd === null) checked.delete(AGENTS_PATH);

  const normalizedDocs: string[] = [];
  for (const doc of checked) {
    const normalized = normalizeProjectPath(doc);
    if (normalized.ok) normalizedDocs.push(normalized.path);
  }
  normalizedDocs.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  return {
    root,
    config,
    lock,
    roadmap,
    backlog,
    activePlan,
    approvals,
    archives,
    agentsMd,
    gitignore,
    opencodeConfigPath,
    opencodeConfig,
    projectSkills,
    checkedDocuments: [...new Set(normalizedDocs)],
    diagnostics: sortDiagnostics(diagnostics),
  };
}

/**
 * Reads one lock-managed regular file without following symlinks and compares
 * its normalized text hash with the lock hash when supplied.
 */
export function inspectLiveArtifact(
  rootReal: string,
  relativePath: string,
  expectedHash?: string,
): LiveArtifactState {
  const resolved = resolveContainedPath(rootReal, relativePath, {
    forWrite: false,
  });
  if (!resolved.ok) {
    const code = resolved.diagnostics[0]?.code;
    if (code === "FS_SYMLINK" || code === "FS_ESCAPE" || code === "FS_NOT_REGULAR_FILE") {
      return {
        path: relativePath,
        kind: "non-regular",
        sha256: null,
        diagnostics: resolved.diagnostics,
      };
    }
    return {
      path: relativePath,
      kind: "error",
      sha256: null,
      diagnostics: resolved.diagnostics,
    };
  }
  let info: Stats;
  try {
    info = lstatSync(resolved.value);
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      return { path: relativePath, kind: "missing", sha256: null, diagnostics: [] };
    }
    return {
      path: relativePath,
      kind: "error",
      sha256: null,
      diagnostics: [
        readDiagnostic(
          relativePath,
          `Cannot inspect '${relativePath}'.`,
          "Check filesystem permissions and retry.",
        ),
      ],
    };
  }
  if (info.isSymbolicLink() || !info.isFile()) {
    return {
      path: relativePath,
      kind: "non-regular",
      sha256: null,
      diagnostics: [
        readDiagnostic(
          relativePath,
          `Managed path '${relativePath}' is not a regular file.`,
          "Replace the entry with a regular file inside the project root.",
        ),
      ],
    };
  }
  const read = readFileSafe(rootReal, relativePath);
  if (!read.ok) {
    if (read.diagnostics[0]?.code === "FS_NOT_FOUND") {
      return { path: relativePath, kind: "missing", sha256: null, diagnostics: [] };
    }
    return {
      path: relativePath,
      kind: "error",
      sha256: null,
      diagnostics: read.diagnostics,
    };
  }
  const hashed = canonicalTextHash(read.value);
  if (!hashed.ok) {
    return {
      path: relativePath,
      kind: "modified",
      sha256: null,
      diagnostics: [
        readDiagnostic(
          relativePath,
          `Managed file '${relativePath}' is not valid UTF-8 text.`,
          "Restore the managed file with dogent sync.",
        ),
      ],
    };
  }
  if (expectedHash !== undefined && hashed.sha256 !== expectedHash) {
    return {
      path: relativePath,
      kind: "modified",
      sha256: hashed.sha256,
      diagnostics: [],
    };
  }
  return {
    path: relativePath,
    kind: "valid",
    sha256: hashed.sha256,
    diagnostics: [],
  };
}

/**
 * Read-only recovery probe shared by `check`, `doctor` and `status`.
 */
export function probeRecovery(
  rootReal: string,
  now?: () => number,
): RecoveryProbe {
  const diagnostics: Diagnostic[] = [];
  let lockState: LockState = "none";
  let inspectFailed = false;
  const lockInspection = inspectCliLock(
    rootReal,
    now === undefined ? {} : { now },
  );
  if (lockInspection.ok) {
    lockState = lockInspection.value.state;
  } else {
    inspectFailed = true;
    diagnostics.push(...lockInspection.diagnostics);
  }
  let pending = false;
  const pendingInspection = inspectPendingTransactions(rootReal);
  if (pendingInspection.ok) {
    pending = pendingInspection.value.pending;
  } else {
    inspectFailed = true;
    diagnostics.push(...pendingInspection.diagnostics);
  }
  return {
    lockState,
    pending,
    inspectFailed,
    diagnostics: sortDiagnostics(diagnostics),
  };
}

/** One integrity input: path, existence and content hash (spec §9.12). */
export interface IntegrityInput {
  path: string;
  exists: boolean;
  sha256: string | null;
}

export interface IntegritySnapshot {
  inputs: IntegrityInput[];
}

export interface IntegrityComparison {
  unchanged: boolean;
  changedPaths: string[];
}

function hashIntegrityFile(
  root: string,
  relativePath: string,
  inputs: Map<string, IntegrityInput>,
): Diagnostic[] {
  if (inputs.has(relativePath)) return [];
  const read = readFileSafe(root, relativePath);
  if (!read.ok) {
    const code = read.diagnostics[0]?.code;
    if (code === "FS_NOT_FOUND") {
      inputs.set(relativePath, { path: relativePath, exists: false, sha256: null });
      return [];
    }
    if (code === "FS_NOT_REGULAR_FILE") {
      inputs.set(relativePath, { path: relativePath, exists: true, sha256: null });
      return read.diagnostics;
    }
    return read.diagnostics;
  }
  inputs.set(relativePath, {
    path: relativePath,
    exists: true,
    sha256: sha256Hex(read.value),
  });
  return [];
}

function hashArchiveInputs(
  root: string,
  inputs: Map<string, IntegrityInput>,
): Diagnostic[] {
  const resolved = resolveContainedPath(root, ARCHIVE_DIR, { forWrite: false });
  if (!resolved.ok) {
    if (resolved.diagnostics[0]?.code === "FS_NOT_FOUND") return [];
    return resolved.diagnostics;
  }
  let names: string[];
  try {
    names = readdirSync(resolved.value).sort();
  } catch (error) {
    if (errorCode(error) === "ENOENT") return [];
    return [
      readDiagnostic(
        ARCHIVE_DIR,
        `Cannot read '${ARCHIVE_DIR}'.`,
        "Check filesystem permissions and retry.",
      ),
    ];
  }
  const diagnostics: Diagnostic[] = [];
  for (const name of names) {
    if (!name.endsWith(".md")) continue;
    diagnostics.push(
      ...hashIntegrityFile(root, `${ARCHIVE_DIR}/${name}`, inputs),
    );
  }
  return diagnostics;
}

/**
 * Captures exactly the workflow-control integrity inputs listed in spec §9.12:
 * config; ROADMAP/BACKLOG/PLAN; approvals; full lock; `AGENTS.md` only when the
 * `agents-md` target is selected; `.gitignore`; the selected OpenCode config;
 * direct archive file names and hashes; and every lock-managed path.
 *
 * This is a workflow-control check, not a Git working-tree snapshot.
 */
export function captureIntegritySnapshot(
  rootReal: string,
  config: ParsedConfig,
  lock: Lockfile,
): FsResult<IntegritySnapshot> {
  const inputs = new Map<string, IntegrityInput>();
  const diagnostics: Diagnostic[] = [];
  const targets = new Set(config.agents.targets);

  for (const path of [
    CONFIG_PATH,
    LOCK_PATH,
    ROADMAP_PATH,
    BACKLOG_PATH,
    PLAN_PATH,
    APPROVALS_PATH,
    GITIGNORE_PATH,
  ]) {
    diagnostics.push(...hashIntegrityFile(rootReal, path, inputs));
  }
  if (targets.has("agents-md")) {
    diagnostics.push(...hashIntegrityFile(rootReal, AGENTS_PATH, inputs));
  }
  if (targets.has("opencode")) {
    const configured = config.opencode.config;
    if (configured !== undefined && configured.length > 0) {
      diagnostics.push(...hashIntegrityFile(rootReal, configured, inputs));
    }
  }
  diagnostics.push(...hashArchiveInputs(rootReal, inputs));

  const managed = new Set<string>();
  for (const artifact of lock.artifacts) managed.add(artifact.path);
  for (const block of lock.managedBlocks) managed.add(block.path);
  for (const entry of lock.managedConfigEntries) managed.add(entry.path);
  for (const path of [...managed].sort()) {
    if (path === AGENTS_PATH && !targets.has("agents-md")) continue;
    diagnostics.push(...hashIntegrityFile(rootReal, path, inputs));
  }

  if (diagnostics.length > 0) {
    return { ok: false, diagnostics: sortDiagnostics(diagnostics) };
  }
  return {
    ok: true,
    value: {
      inputs: [...inputs.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)),
    },
  };
}

/** Compares path set, existence and content hashes of two integrity snapshots. */
export function compareIntegritySnapshots(
  before: IntegritySnapshot,
  after: IntegritySnapshot,
): IntegrityComparison {
  const previous = new Map(before.inputs.map((input) => [input.path, input]));
  const current = new Map(after.inputs.map((input) => [input.path, input]));
  const changed = new Set<string>();
  for (const [path, input] of previous) {
    const next = current.get(path);
    if (next === undefined || next.exists !== input.exists || next.sha256 !== input.sha256) {
      changed.add(path);
    }
  }
  for (const path of current.keys()) {
    if (!previous.has(path)) changed.add(path);
  }
  const changedPaths = [...changed].sort();
  return { unchanged: changedPaths.length === 0, changedPaths };
}
