import {
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  type Stats,
} from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import type { Diagnostic } from "../core/diagnostics.js";
import { sortDiagnostics } from "../core/diagnostics.js";
import { normalizeProjectPath } from "../core/paths.js";
import type { Lockfile } from "../core/parsers/lock.js";
import {
  PACK_LOCK_FILE,
  PACK_LOCKFILE_VERSION,
  computePackContentSha256,
  parsePackLock,
  validatePackState,
  type PackFileRecord,
  type PackLock,
  type PackRecord,
  type PackSkillRecord,
  type PackSource,
} from "../core/parsers/pack-lock.js";
import {
  SKILL_PACK_MANIFEST_FILE,
  parseSkillPackManifest,
  parseSkillPackSkill,
} from "../core/parsers/skill-pack.js";
import type { ProjectSkillsSnapshot } from "../core/parsers/project-skills.js";
import { readFileSafe, resolveContainedPath, resolveRoot } from "./fs-safe.js";
import { sha256Hex } from "./manifest.js";
import type { TransactionTarget } from "./transaction.js";

const MAX_PACK_SOURCE_ENTRIES = 500;
const MAX_PACK_SOURCE_DEPTH = 8;

export interface PackInstallRequest {
  source: string;
}

export interface PackInstallResult {
  ok: boolean;
  diagnostics: Diagnostic[];
  packId: string | null;
  installedSkills: string[];
  lockPath: string;
}

interface SourceFile {
  relativePath: string; // POSIX relative to skill dir
  absolutePath: string;
  bytes: Buffer;
}

function compareStrings(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function diag(
  code: string,
  message: string,
  remediation: string,
  path: string | null = null,
  severity: Diagnostic["severity"] = "error",
): Diagnostic {
  return {
    code,
    category: "project-skills",
    severity,
    message,
    remediation,
    path,
    line: null,
  };
}

function isWithin(realRoot: string, candidate: string): boolean {
  const rel = relative(realRoot, candidate);
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolutePath(rel));
}

function isAbsolutePath(value: string): boolean {
  return value.startsWith("/") || /^[A-Za-z]:[\\/]/.test(value);
}

function readSourceBytes(
  sourceRootReal: string,
  relativePosix: string,
): { ok: true; bytes: Buffer; realPath: string } | { ok: false; diagnostics: Diagnostic[] } {
  const parts = relativePosix === "." ? [] : relativePosix.split("/");
  let current = sourceRootReal;
  for (let index = 0; index < parts.length; index += 1) {
    current = join(current, parts[index]);
    let info: Stats;
    try {
      info = lstatSync(current);
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      if (code === "ENOENT") {
        return { ok: false, diagnostics: [diag("PACK_SOURCE_NOT_FOUND", `Source path '${relativePosix}' was not found.`, "Check the pack source path and try again.", relativePosix)] };
      }
      return { ok: false, diagnostics: [diag("PACK_SOURCE_READ_ERROR", `Source path '${relativePosix}' cannot be read.`, "Check filesystem permissions and retry.", relativePosix)] };
    }
    if (info.isSymbolicLink()) {
      return { ok: false, diagnostics: [diag("PACK_SOURCE_SYMLINK", `Source path '${relativePosix}' is a symbolic link.`, "Replace symlinks in the pack source with regular files/directories inside the source root.", relativePosix)] };
    }
    const isFinal = index === parts.length - 1;
    if (!isFinal && !info.isDirectory()) {
      return { ok: false, diagnostics: [diag("PACK_SOURCE_NOT_DIRECTORY", `Source parent '${parts.slice(0, index + 1).join("/")}' is not a directory.`, "Use a valid pack directory layout.", relativePosix)] };
    }
    if (isFinal && !info.isFile()) {
      return { ok: false, diagnostics: [diag("PACK_SOURCE_NOT_REGULAR_FILE", `Source path '${relativePosix}' is not a regular file.`, "Pack source files must be regular files.", relativePosix)] };
    }
  }
  try {
    const real = realpathSync(current);
    if (!isWithin(sourceRootReal, real)) {
      return { ok: false, diagnostics: [diag("PACK_SOURCE_ESCAPE", `Source path '${relativePosix}' resolves outside the pack source root.`, "Keep all pack files inside the source directory.", relativePosix)] };
    }
    const bytes = readFileSync(current);
    return { ok: true, bytes, realPath: real };
  } catch {
    return { ok: false, diagnostics: [diag("PACK_SOURCE_READ_ERROR", `Source path '${relativePosix}' cannot be read.`, "Check filesystem permissions and retry.", relativePosix)] };
  }
}

function listSourceSkillFiles(
  sourceRootReal: string,
  skillDirRelative: string,
): { ok: true; files: SourceFile[] } | { ok: false; diagnostics: Diagnostic[] } {
  const rootAbs = join(sourceRootReal, skillDirRelative.split("/").join(sep));
  let rootInfo: Stats;
  try {
    rootInfo = lstatSync(rootAbs);
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    if (code === "ENOENT") {
      return { ok: false, diagnostics: [diag("PACK_SOURCE_NOT_FOUND", `Declared skill directory '${skillDirRelative}' was not found in the pack source.`, "Create the skill directory and SKILL.md declared by the manifest.", skillDirRelative)] };
    }
    return { ok: false, diagnostics: [diag("PACK_SOURCE_READ_ERROR", `Declared skill directory '${skillDirRelative}' cannot be read.`, "Check filesystem permissions and retry.", skillDirRelative)] };
  }
  if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
    return { ok: false, diagnostics: [diag("PACK_SOURCE_NOT_DIRECTORY", `Declared skill directory '${skillDirRelative}' must be a real directory.`, "Replace symlinks or non-directories with a real skill directory.", skillDirRelative)] };
  }

  const files: SourceFile[] = [];
  let visited = 0;
  const visit = (
    absDir: string,
    relDir: string,
    depth: number,
  ): { ok: true } | { ok: false; diagnostics: Diagnostic[] } => {
    let names: string[];
    try {
      names = readdirSync(absDir).sort(compareStrings);
    } catch {
      return { ok: false, diagnostics: [diag("PACK_SOURCE_READ_ERROR", `Cannot list source directory '${relDir}'.`, "Check filesystem permissions and retry.", relDir)] };
    }
    for (const name of names) {
      if (visited >= MAX_PACK_SOURCE_ENTRIES) {
        return { ok: false, diagnostics: [diag("PACK_SOURCE_TOO_LARGE", `Pack source skill '${skillDirRelative}' contains too many entries.`, "Reduce pack skill files or split the pack.", skillDirRelative)] };
      }
      visited += 1;
      const childRel = relDir === "." ? name : `${relDir}/${name}`;
      const childAbs = join(absDir, name);
      let info: Stats;
      try {
        info = lstatSync(childAbs);
      } catch {
        return { ok: false, diagnostics: [diag("PACK_SOURCE_READ_ERROR", `Cannot inspect source entry '${childRel}'.`, "Check filesystem permissions and retry.", childRel)] };
      }
      if (info.isSymbolicLink()) {
        return { ok: false, diagnostics: [diag("PACK_SOURCE_SYMLINK", `Source entry '${childRel}' is a symbolic link.`, "Replace symlinks with regular files inside the pack source.", childRel)] };
      }
      if (info.isDirectory()) {
        if (depth >= MAX_PACK_SOURCE_DEPTH) {
          return { ok: false, diagnostics: [diag("PACK_SOURCE_TOO_DEEP", `Source directory '${childRel}' is too deep.`, "Reduce nested supporting-file depth.", childRel)] };
        }
        const nested = visit(childAbs, childRel, depth + 1);
        if (!nested.ok) return nested;
        continue;
      }
      if (!info.isFile()) {
        return { ok: false, diagnostics: [diag("PACK_SOURCE_NOT_REGULAR_FILE", `Source entry '${childRel}' is not a regular file.`, "Pack skills may contain only regular files and directories.", childRel)] };
      }
      try {
        const real = realpathSync(childAbs);
        if (!isWithin(sourceRootReal, real)) {
          return { ok: false, diagnostics: [diag("PACK_SOURCE_ESCAPE", `Source file '${childRel}' resolves outside the pack source root.`, "Keep all pack files inside the source directory.", childRel)] };
        }
        const bytes = readFileSync(childAbs);
        const relToSkill = childRel.slice(skillDirRelative.length + 1);
        files.push({ relativePath: relToSkill, absolutePath: childAbs, bytes });
      } catch {
        return { ok: false, diagnostics: [diag("PACK_SOURCE_READ_ERROR", `Source file '${childRel}' cannot be read.`, "Check filesystem permissions and retry.", childRel)] };
      }
    }
    return { ok: true };
  };

  const walked = visit(rootAbs, skillDirRelative, 0);
  if (!walked.ok) return walked;
  files.sort((a, b) => compareStrings(a.relativePath, b.relativePath));
  return { ok: true, files };
}

function normalizeSourceLocator(sourceDir: string): string | null {
  // store a canonical-ish locator; absolute POSIX/relative paths accepted by parser rules
  // convert backslashes to slashes, collapse no '.'/'..' by path normalization where safe.
  const raw = sourceDir.replace(/\\/g, "/");
  if (raw.length === 0 || raw.includes("\u0000")) return null;
  // Keep absolute paths as-is except duplicate slashes.
  const isAbs = raw.startsWith("/");
  const parts = raw.split("/").filter((part, index) => !(part === "" && index > 0));
  const normalized: string[] = [];
  for (const part of parts) {
    if (part === "" && normalized.length === 0 && isAbs) {
      normalized.push("");
      continue;
    }
    if (part === "." || part === "") continue;
    if (part === "..") return null;
    normalized.push(part);
  }
  let out = isAbs ? `/${normalized.filter((p) => p !== "").join("/")}` : normalized.join("/");
  if (out === "") out = ".";
  if (out !== "/" && out.endsWith("/")) out = out.slice(0, -1);
  return out;
}

export interface PlannedPackInstall {
  pack: PackRecord;
  targets: TransactionTarget[];
  lockFile: PackLock;
}

function planPackInstallFromSourceDir(
  projectRootReal: string,
  sourceRootReal: string,
  source: PackSource,
  coreLock: Lockfile | null,
  projectSkills: ProjectSkillsSnapshot | undefined,
  existingPackLock: PackLock | null,
  options: { replacePackId?: string; ignoreProjectSkillIds?: readonly string[] } = {},
): { ok: true; value: PlannedPackInstall } | { ok: false; diagnostics: Diagnostic[] } {
  const manifestRead = readSourceBytes(sourceRootReal, SKILL_PACK_MANIFEST_FILE);
  if (!manifestRead.ok) return manifestRead;
  const manifestParsed = parseSkillPackManifest(manifestRead.bytes, { path: SKILL_PACK_MANIFEST_FILE });
  if (manifestParsed.manifest === null) {
    return { ok: false, diagnostics: manifestParsed.diagnostics };
  }
  const manifest = manifestParsed.manifest;

  const replacePackId = options.replacePackId;
  const existing = existingPackLock ?? { lockfileVersion: PACK_LOCKFILE_VERSION, packs: [] as readonly PackRecord[] };
  if (replacePackId !== undefined && manifest.id !== replacePackId) {
    return { ok: false, diagnostics: [diag("PACK_ID_MISMATCH", `Source pack id '${manifest.id}' does not match requested pack '${replacePackId}'.`, "Use a source directory for the installed pack id.", SKILL_PACK_MANIFEST_FILE)] };
  }
  if (existing.packs.some((pack) => pack.id === manifest.id) && manifest.id !== replacePackId) {
    return { ok: false, diagnostics: [diag("PACK_ALREADY_INSTALLED", `Pack '${manifest.id}' is already installed.`, "Use 'dogent pack update' to update an installed pack, or uninstall it first.", PACK_LOCK_FILE)] };
  }

  const diagnostics: Diagnostic[] = [];
  const skillRecords: PackSkillRecord[] = [];
  const targets: TransactionTarget[] = [];
  const allFileRecords: PackFileRecord[] = [];
  const installedSkillIds = new Set<string>();

  for (const declared of manifest.skills) {
    const normalizedManifestPath = normalizeProjectPath(declared.path, { path: SKILL_PACK_MANIFEST_FILE, category: "project-skills" });
    if (!normalizedManifestPath.ok) {
      diagnostics.push(...normalizedManifestPath.diagnostics);
      continue;
    }
    const skillDir = dirname(normalizedManifestPath.path).split("\\").join("/");
    if (skillDir === "." || skillDir === "") {
      diagnostics.push(diag("SKILL_PACK_SKILL_PATH_INVALID", `Skill '${declared.name}' must declare SKILL.md inside a skill directory.`, "Use a path like 'skills/<name>/SKILL.md'.", SKILL_PACK_MANIFEST_FILE));
      continue;
    }

    const listed = listSourceSkillFiles(sourceRootReal, skillDir);
    if (!listed.ok) {
      diagnostics.push(...listed.diagnostics);
      continue;
    }
    const skillMd = listed.files.find((file) => file.relativePath === "SKILL.md");
    if (!skillMd) {
      diagnostics.push(diag("PACK_SOURCE_NOT_FOUND", `Skill '${declared.name}' is missing SKILL.md at '${skillDir}/SKILL.md'.`, "Add a SKILL.md file for the declared skill.", `${skillDir}/SKILL.md`));
      continue;
    }
    // ensure manifest-declared path is actually that SKILL.md
    if (normalizedManifestPath.path !== `${skillDir}/SKILL.md`) {
      diagnostics.push(diag("SKILL_PACK_SKILL_PATH_INVALID", `Skill '${declared.name}' path must point to '${skillDir}/SKILL.md'.`, "Set the manifest path to the skill's SKILL.md.", SKILL_PACK_MANIFEST_FILE));
      continue;
    }

    const supporting = listed.files
      .filter((file) => file.relativePath !== "SKILL.md")
      .map((file) => file.relativePath);
    const parsedSkill = parseSkillPackSkill({
      packId: manifest.id,
      skillName: declared.name,
      content: skillMd.bytes.toString("utf8"),
      path: declared.path,
      supportingFiles: supporting,
    });
    if (parsedSkill.skill === null) {
      diagnostics.push(...parsedSkill.diagnostics);
      continue;
    }

    const installedId = parsedSkill.skill.id;
    if (installedSkillIds.has(installedId)) {
      diagnostics.push(diag("PACK_LOCK_SKILL_ID_DUPLICATE", `Duplicate installed skill ID '${installedId}'.`, "Use unique skill names within the pack.", SKILL_PACK_MANIFEST_FILE));
      continue;
    }
    installedSkillIds.add(installedId);
    const installDir = `.opencode/skills/${installedId}`;

    const fileRecords: PackFileRecord[] = [];
    for (const file of listed.files) {
      const installPath = `${installDir}/${file.relativePath}`;
      const normalizedInstall = normalizeProjectPath(installPath, { path: installPath, category: "project-skills" });
      if (!normalizedInstall.ok) {
        diagnostics.push(...normalizedInstall.diagnostics);
        continue;
      }
      const sha256 = sha256Hex(file.bytes);
      fileRecords.push({ path: normalizedInstall.path, sha256 });
      targets.push({ path: normalizedInstall.path, content: file.bytes });
    }

    fileRecords.sort((a, b) => compareStrings(a.path, b.path));
    const skillRecord: PackSkillRecord = {
      id: installedId,
      path: installDir,
      files: fileRecords,
    };
    skillRecords.push(skillRecord);
    allFileRecords.push(...fileRecords);
  }

  if (diagnostics.length > 0) {
    return { ok: false, diagnostics: sortDiagnostics(diagnostics) };
  }

  skillRecords.sort((a, b) => compareStrings(a.id, b.id));
  allFileRecords.sort((a, b) => compareStrings(a.path, b.path));

  const manifestSha256 = sha256Hex(manifestRead.bytes);
  const contentSha256 = computePackContentSha256(allFileRecords);

  const packRecord: PackRecord = {
    id: manifest.id,
    manifestVersion: 1,
    version: manifest.version,
    source,
    manifestSha256,
    contentSha256,
    skills: skillRecords,
  };

  // validate lock shape by round-tripping through parser
  const basePacks = existing.packs.filter((pack) => pack.id !== replacePackId);
  const nextLock: PackLock = {
    lockfileVersion: PACK_LOCKFILE_VERSION,
    packs: [...basePacks, packRecord].sort((a, b) => compareStrings(a.id, b.id)),
  };
  const serialized = `${JSON.stringify(nextLock, null, 2)}\n`;
  const parsedNext = parsePackLock(serialized, { path: PACK_LOCK_FILE });
  if (parsedNext.lock === null) {
    return { ok: false, diagnostics: parsedNext.diagnostics };
  }

  // collision / state validation against project
  const currentLockRead = readFileSafe(projectRootReal, PACK_LOCK_FILE);
  let currentLock: PackLock | null = existingPackLock;
  if (currentLockRead.ok) {
    const parsedCurrent = parsePackLock(currentLockRead.value, { path: PACK_LOCK_FILE });
    if (parsedCurrent.lock === null) {
      return { ok: false, diagnostics: parsedCurrent.diagnostics };
    }
    currentLock = parsedCurrent.lock;
  } else if (currentLockRead.diagnostics[0]?.code !== "FS_NOT_FOUND") {
    return { ok: false, diagnostics: currentLockRead.diagnostics };
  }

  // refuse if existing lock differs from what caller passed? caller passes parsed existing.
  const effectiveExisting = currentLock ?? { lockfileVersion: PACK_LOCKFILE_VERSION, packs: [] as readonly PackRecord[] };
  if (effectiveExisting.packs.some((pack) => pack.id === manifest.id) && manifest.id !== replacePackId) {
    return { ok: false, diagnostics: [diag("PACK_ALREADY_INSTALLED", `Pack '${manifest.id}' is already installed.`, "Use 'dogent pack update' to update an installed pack, or uninstall it first.", PACK_LOCK_FILE)] };
  }

  // Preflight filesystem collisions for target paths.
  const ownedByReplace = new Set<string>();
  if (replacePackId !== undefined) {
    for (const pack of effectiveExisting.packs) {
      if (pack.id !== replacePackId) continue;
      for (const skill of pack.skills) for (const file of skill.files) ownedByReplace.add(file.path);
    }
  }
  for (const target of targets) {
    const resolved = resolveContainedPath(projectRootReal, target.path, { forWrite: true });
    if (!resolved.ok) {
      return { ok: false, diagnostics: resolved.diagnostics };
    }
    try {
      lstatSync(resolved.value);
      if (ownedByReplace.has(target.path)) continue; // will be replaced atomically
      return { ok: false, diagnostics: [diag("PACK_INSTALL_PATH_CONFLICT", `Install target '${target.path}' already exists.`, "Remove the conflicting path or uninstall the owning pack before installing.", target.path)] };
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      if (code !== "ENOENT") {
        return { ok: false, diagnostics: [diag("PACK_INSTALL_PATH_CONFLICT", `Install target '${target.path}' cannot be inspected.`, "Check filesystem permissions and retry.", target.path)] };
      }
    }
  }

  // Check lock file target
  {
    const lockTarget = resolveContainedPath(projectRootReal, PACK_LOCK_FILE, { forWrite: true });
    if (!lockTarget.ok) {
      const code = lockTarget.diagnostics[0]?.code;
      if (code !== "FS_NOT_FOUND") return { ok: false, diagnostics: lockTarget.diagnostics };
    } else {
      try {
        const info = lstatSync(lockTarget.value);
        if (info.isSymbolicLink() || (!info.isFile() && !info.isDirectory())) {
          return { ok: false, diagnostics: [diag("PACK_LOCK_INVALID", `Pack lock '${PACK_LOCK_FILE}' is not a regular file.`, "Replace it with a regular dogent.pack-lock.json file.", PACK_LOCK_FILE)] };
        }
        if (info.isDirectory()) {
          return { ok: false, diagnostics: [diag("PACK_LOCK_INVALID", `Pack lock '${PACK_LOCK_FILE}' is a directory.`, "Replace it with a regular dogent.pack-lock.json file.", PACK_LOCK_FILE)] };
        }
        // existing regular file is ok (we'll update it)
      } catch (error) {
        const code = (error as { code?: unknown }).code;
        if (code !== "ENOENT") {
          return { ok: false, diagnostics: [diag("PACK_LOCK_INVALID", `Pack lock '${PACK_LOCK_FILE}' cannot be inspected.`, "Check filesystem permissions and retry.", PACK_LOCK_FILE)] };
        }
      }
    }
  }

  // Validate ownership/collisions against core lock and project skills.
  const ignoreIds = new Set(options.ignoreProjectSkillIds ?? []);
  const filteredProjectSkills = projectSkills === undefined || ignoreIds.size === 0
    ? projectSkills
    : { entries: projectSkills.entries.filter((e) => !ignoreIds.has(e.name)) };
  const stateValidation = validatePackState({
    lock: parsedNext.lock,
    coreLock,
    projectSkills: filteredProjectSkills,
  });
  if (stateValidation.diagnostics.length > 0) {
    return { ok: false, diagnostics: sortDiagnostics(stateValidation.diagnostics) };
  }

  // Also ensure no existing project skill dir names conflict with installed IDs.
  for (const skill of parsedNext.lock.packs.flatMap((p) => p.skills)) {
    if (ignoreIds.has(skill.id)) continue;
    const projectEntry = projectSkills?.entries.find((entry) => entry.name === skill.id);
    if (projectEntry) {
      // if it wasn't owned by existing pack lock it's a collision
      const ownedByExisting = (currentLock?.packs ?? []).some((p) => p.skills.some((s) => s.id === skill.id));
      if (!ownedByExisting) {
        return { ok: false, diagnostics: [diag("PACK_COLLISION_PROJECT_SKILL", `Installed skill '${skill.id}' collides with an existing Project Skill.`, "Rename or remove the conflicting Project Skill before installing this pack.", `.opencode/skills/${skill.id}`)] };
      }
    }
  }

  // Add lock file write target last? order doesn't matter much.
  targets.push({ path: PACK_LOCK_FILE, content: serialized });

  // Make sure target paths are unique.
  const seen = new Set<string>();
  for (const t of targets) {
    if (seen.has(t.path)) {
      return { ok: false, diagnostics: [diag("PACK_INSTALL_DUPLICATE_TARGET", `Duplicate install target '${t.path}'.`, "Ensure pack files do not overlap.", t.path)] };
    }
    seen.add(t.path);
  }

  return {
    ok: true,
    value: {
      pack: packRecord,
      targets,
      lockFile: parsedNext.lock,
    },
  };
}

export function planLocalPackInstall(
  projectRootReal: string,
  sourceDirInput: string,
  coreLock: Lockfile | null,
  projectSkills: ProjectSkillsSnapshot | undefined,
  existingPackLock: PackLock | null,
  options: { replacePackId?: string; ignoreProjectSkillIds?: readonly string[] } = {},
): { ok: true; value: PlannedPackInstall } | { ok: false; diagnostics: Diagnostic[] } {
  if (sourceDirInput.trim().length === 0) {
    return { ok: false, diagnostics: [diag("PACK_SOURCE_INVALID", "Pack source path is required.", "Pass a local directory path to 'dogent pack install <source>'.")] };
  }
  let sourceRootReal: string;
  try {
    sourceRootReal = realpathSync(sourceDirInput);
  } catch {
    return { ok: false, diagnostics: [diag("PACK_SOURCE_NOT_FOUND", `Pack source '${sourceDirInput}' was not found.`, "Pass an existing local pack directory.", sourceDirInput)] };
  }
  let sourceInfo: Stats;
  try {
    sourceInfo = lstatSync(sourceRootReal);
  } catch {
    return { ok: false, diagnostics: [diag("PACK_SOURCE_NOT_FOUND", `Pack source '${sourceDirInput}' was not found.`, "Pass an existing local pack directory.", sourceDirInput)] };
  }
  if (sourceInfo.isSymbolicLink() || !sourceInfo.isDirectory()) {
    return { ok: false, diagnostics: [diag("PACK_SOURCE_NOT_DIRECTORY", `Pack source '${sourceDirInput}' must be a real directory.`, "Pass a local pack directory containing dogent-pack.json.", sourceDirInput)] };
  }
  const sourceLocator = normalizeSourceLocator(sourceRootReal) ?? sourceRootReal.replace(/\\/g, "/");
  return planPackInstallFromSourceDir(projectRootReal, sourceRootReal, { kind: "local", locator: sourceLocator }, coreLock, projectSkills, existingPackLock, options);
}

export function planGitPackInstall(
  projectRootReal: string,
  sourceDir: string,
  source: { locator: string; commit: string },
  coreLock: Lockfile | null,
  projectSkills: ProjectSkillsSnapshot | undefined,
  existingPackLock: PackLock | null,
  options: { replacePackId?: string; ignoreProjectSkillIds?: readonly string[] } = {},
): { ok: true; value: PlannedPackInstall } | { ok: false; diagnostics: Diagnostic[] } {
  return planPackInstallFromSourceDir(
    projectRootReal,
    sourceDir,
    { kind: "git", locator: source.locator, commit: source.commit },
    coreLock,
    projectSkills,
    existingPackLock,
    options,
  );
}

export function readExistingPackLock(
  projectRootReal: string,
): { ok: true; lock: PackLock | null } | { ok: false; diagnostics: Diagnostic[] } {
  const read = readFileSafe(projectRootReal, PACK_LOCK_FILE);
  if (!read.ok) {
    if (read.diagnostics[0]?.code === "FS_NOT_FOUND") {
      return { ok: true, lock: null };
    }
    return { ok: false, diagnostics: read.diagnostics };
  }
  const parsed = parsePackLock(read.value, { path: PACK_LOCK_FILE });
  if (parsed.lock === null) return { ok: false, diagnostics: parsed.diagnostics };
  return { ok: true, lock: parsed.lock };
}

export interface PlannedPackMutation {
  packId: string;
  targets: TransactionTarget[];
  lockFile: PackLock;
  removedFiles: string[];
  removedSkillPaths: string[];
  installedSkills: string[];
}

function lockWithoutPack(lock: PackLock, packId: string): PackLock {
  return {
    lockfileVersion: PACK_LOCKFILE_VERSION,
    packs: lock.packs.filter((pack) => pack.id !== packId),
  };
}

function getPack(lock: PackLock | null, packId: string): PackRecord | null {
  return lock?.packs.find((pack) => pack.id === packId) ?? null;
}

function planPackUpdateFromSourceDir(
  projectRootReal: string,
  packId: string,
  sourceDir: string,
  source: PackSource,
  coreLock: Lockfile | null,
  projectSkills: ProjectSkillsSnapshot | undefined,
  existingPackLock: PackLock | null,
): { ok: true; value: PlannedPackMutation } | { ok: false; diagnostics: Diagnostic[] } {
  const existing = existingPackLock ?? { lockfileVersion: PACK_LOCKFILE_VERSION, packs: [] as readonly PackRecord[] };
  const current = getPack(existing, packId);
  if (current === null) {
    return { ok: false, diagnostics: [diag("PACK_NOT_INSTALLED", `Pack '${packId}' is not installed.`, "Install the pack first or choose an installed pack id.", PACK_LOCK_FILE)] };
  }

  const plannedInstall = planPackInstallFromSourceDir(
    projectRootReal,
    sourceDir,
    source,
    coreLock,
    projectSkills,
    existing,
    { replacePackId: packId, ignoreProjectSkillIds: current.skills.map((s) => s.id) },
  );
  if (!plannedInstall.ok) return plannedInstall;
  const nextPack = plannedInstall.value.pack;
  if (nextPack.id !== packId) {
    return { ok: false, diagnostics: [diag("PACK_ID_MISMATCH", `Source pack id '${nextPack.id}' does not match requested pack '${packId}'.`, "Use a source for the installed pack id.", SKILL_PACK_MANIFEST_FILE)] };
  }

  // Pinned/local revision checks: for local source, require manifest/content hash change awareness by refusing identical no-op? No-op is safe.
  const oldFiles = new Map<string, string>();
  for (const skill of current.skills) for (const file of skill.files) oldFiles.set(file.path, file.sha256);
  const newFiles = new Map<string, string>();
  for (const skill of nextPack.skills) for (const file of skill.files) newFiles.set(file.path, file.sha256);

  const removedFiles = [...oldFiles.keys()].filter((path) => !newFiles.has(path)).sort(compareStrings);
  const changedOrAddedTargets = plannedInstall.value.targets.filter((t) => t.path !== PACK_LOCK_FILE);

  // Ensure removed files are currently owned/known and safe to delete.
  for (const path of removedFiles) {
    const resolved = resolveContainedPath(projectRootReal, path, { forWrite: true });
    if (!resolved.ok) return { ok: false, diagnostics: resolved.diagnostics };
    // if missing, allow delete target? transaction delete requires existing in our stageTransaction; handle below.
  }

  // Build next lock (replace existing pack)
  const nextLock: PackLock = {
    lockfileVersion: PACK_LOCKFILE_VERSION,
    packs: [...existing.packs.filter((p) => p.id !== packId), nextPack].sort((a, b) => compareStrings(a.id, b.id)),
  };
  const serialized = `${JSON.stringify(nextLock, null, 2)}\n`;
  const parsedNext = parsePackLock(serialized, { path: PACK_LOCK_FILE });
  if (parsedNext.lock === null) return { ok: false, diagnostics: parsedNext.diagnostics };

  // Collision validation is handled by planLocalPackInstall with replacePackId/ignoreProjectSkillIds.

  // Preserve unrelated project skills: refuse if any path to remove is not owned by this pack (it is by construction).
  const targets: TransactionTarget[] = [];
  // add/update files
  for (const target of changedOrAddedTargets) targets.push(target);
  // delete removed files only if they exist; stageTransaction rejects deleting missing file, so check
  for (const path of removedFiles) {
    const resolved = resolveContainedPath(projectRootReal, path, { forWrite: true });
    if (!resolved.ok) return { ok: false, diagnostics: resolved.diagnostics };
    try {
      const info = lstatSync(resolved.value);
      if (info.isSymbolicLink() || !info.isFile()) {
        return { ok: false, diagnostics: [diag("PACK_OWNED_PATH_NOT_REGULAR", `Pack-owned path '${path}' is not a regular file and cannot be safely removed.`, "Restore the pack-owned file or remove the conflicting entry manually, then retry.", path)] };
      }
      targets.push({ path, content: null });
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      if (code === "ENOENT") {
        // already absent; acceptable if lock says owned
        continue;
      }
      return { ok: false, diagnostics: [diag("PACK_OWNED_PATH_READ_ERROR", `Pack-owned path '${path}' cannot be inspected.`, "Check filesystem permissions and retry.", path)] };
    }
  }
  targets.push({ path: PACK_LOCK_FILE, content: serialized });

  return {
    ok: true,
    value: {
      packId,
      targets,
      lockFile: parsedNext.lock,
      removedFiles,
      removedSkillPaths: current.skills.map((s) => s.path),
      installedSkills: nextPack.skills.map((s) => s.id),
    },
  };
}

export function planLocalPackUpdate(
  projectRootReal: string,
  packId: string,
  sourceDirInput: string,
  coreLock: Lockfile | null,
  projectSkills: ProjectSkillsSnapshot | undefined,
  existingPackLock: PackLock | null,
): { ok: true; value: PlannedPackMutation } | { ok: false; diagnostics: Diagnostic[] } {
  if (sourceDirInput.trim().length === 0) {
    return { ok: false, diagnostics: [diag("PACK_SOURCE_INVALID", "Pack source path is required for local update.", "Pass a local directory path to 'dogent pack update <pack-id> <source>'.")] };
  }
  let sourceRootReal: string;
  try { sourceRootReal = realpathSync(sourceDirInput); } catch {
    return { ok: false, diagnostics: [diag("PACK_SOURCE_NOT_FOUND", `Pack source '${sourceDirInput}' was not found.`, "Pass an existing local pack directory.", sourceDirInput)] };
  }
  let sourceInfo: Stats;
  try { sourceInfo = lstatSync(sourceRootReal); } catch {
    return { ok: false, diagnostics: [diag("PACK_SOURCE_NOT_FOUND", `Pack source '${sourceDirInput}' was not found.`, "Pass an existing local pack directory.", sourceDirInput)] };
  }
  if (sourceInfo.isSymbolicLink() || !sourceInfo.isDirectory()) {
    return { ok: false, diagnostics: [diag("PACK_SOURCE_NOT_DIRECTORY", `Pack source '${sourceDirInput}' must be a real directory.`, "Pass a local pack directory containing dogent-pack.json.", sourceDirInput)] };
  }
  const sourceLocator = normalizeSourceLocator(sourceRootReal) ?? sourceRootReal.replace(/\\/g, "/");
  return planPackUpdateFromSourceDir(projectRootReal, packId, sourceRootReal, { kind: "local", locator: sourceLocator }, coreLock, projectSkills, existingPackLock);
}

export function planGitPackUpdate(
  projectRootReal: string,
  packId: string,
  sourceDir: string,
  source: { locator: string; commit: string },
  coreLock: Lockfile | null,
  projectSkills: ProjectSkillsSnapshot | undefined,
  existingPackLock: PackLock | null,
): { ok: true; value: PlannedPackMutation } | { ok: false; diagnostics: Diagnostic[] } {
  return planPackUpdateFromSourceDir(projectRootReal, packId, sourceDir, { kind: "git", locator: source.locator, commit: source.commit }, coreLock, projectSkills, existingPackLock);
}

export function planLocalPackUninstall(
  projectRootReal: string,
  packId: string,
  existingPackLock: PackLock | null,
): { ok: true; value: PlannedPackMutation } | { ok: false; diagnostics: Diagnostic[] } {
  const existing = existingPackLock ?? { lockfileVersion: PACK_LOCKFILE_VERSION, packs: [] as readonly PackRecord[] };
  const current = getPack(existing, packId);
  if (current === null) {
    return { ok: false, diagnostics: [diag("PACK_NOT_INSTALLED", `Pack '${packId}' is not installed.`, "Choose an installed pack id.", PACK_LOCK_FILE)] };
  }

  const targets: TransactionTarget[] = [];
  const removedFiles: string[] = [];
  for (const skill of current.skills) {
    for (const file of skill.files) {
      const resolved = resolveContainedPath(projectRootReal, file.path, { forWrite: true });
      if (!resolved.ok) return { ok: false, diagnostics: resolved.diagnostics };
      try {
        const info = lstatSync(resolved.value);
        if (info.isSymbolicLink() || !info.isFile()) {
          return { ok: false, diagnostics: [diag("PACK_OWNED_PATH_NOT_REGULAR", `Pack-owned path '${file.path}' is not a regular file and cannot be safely removed.`, "Restore the pack-owned file or remove the conflicting entry manually, then retry.", file.path)] };
        }
        targets.push({ path: file.path, content: null });
        removedFiles.push(file.path);
      } catch (error) {
        const code = (error as { code?: unknown }).code;
        if (code === "ENOENT") {
          // missing is fine; lock cleanup still proceeds
          continue;
        }
        return { ok: false, diagnostics: [diag("PACK_OWNED_PATH_READ_ERROR", `Pack-owned path '${file.path}' cannot be inspected.`, "Check filesystem permissions and retry.", file.path)] };
      }
    }
  }

  const nextLock = lockWithoutPack(existing, packId);
  const serialized = `${JSON.stringify(nextLock, null, 2)}\n`;
  const parsedNext = parsePackLock(serialized, { path: PACK_LOCK_FILE });
  if (parsedNext.lock === null) return { ok: false, diagnostics: parsedNext.diagnostics };
  targets.push({ path: PACK_LOCK_FILE, content: serialized });

  return {
    ok: true,
    value: {
      packId,
      targets,
      lockFile: parsedNext.lock,
      removedFiles: removedFiles.sort(compareStrings),
      removedSkillPaths: current.skills.map((s) => s.path),
      installedSkills: current.skills.map((s) => s.id),
    },
  };
}

export function cleanupEmptyPackDirs(projectRootReal: string, removedFiles: readonly string[], skillPaths: readonly string[]): void {
  const dirs = new Set<string>();
  for (const file of removedFiles) {
    let current = file;
    while (true) {
      const slash = current.lastIndexOf("/");
      if (slash <= 0) break;
      current = current.slice(0, slash);
      // only within any known skill path
      if (skillPaths.some((skillPath) => current === skillPath || current.startsWith(`${skillPath}/`))) {
        dirs.add(current);
      }
    }
  }
  for (const skillPath of skillPaths) dirs.add(skillPath);
  const sorted = [...dirs].sort((a, b) => b.length - a.length || (a < b ? -1 : a > b ? 1 : 0));
  for (const dir of sorted) {
    const resolved = resolveContainedPath(projectRootReal, dir, { forWrite: true });
    if (!resolved.ok) continue;
    try {
      const info = lstatSync(resolved.value);
      if (!info.isDirectory() || info.isSymbolicLink()) continue;
      rmdirSync(resolved.value);
    } catch {
      // ignore non-empty or missing
    }
  }
}
