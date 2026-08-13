import type { Diagnostic } from "../core/diagnostics.js";
import { sortDiagnostics } from "../core/diagnostics.js";
import type { CommandContext, CommandHandlerResult, CommandRegistration } from "../cli.js";
import { usageDiagnostic } from "../cli/response.js";
import { acquireCliLock, releaseCliLock, type CliLockHandle } from "../io/lock.js";
import { loadProjectSnapshot } from "../io/project-snapshot.js";
import { readFileSafe } from "../io/fs-safe.js";
import { parseLock } from "../core/parsers/lock.js";
import { applyTransaction, stageTransaction } from "../io/transaction.js";
import { planLocalPackUpdate, planGitPackUpdate, readExistingPackLock, cleanupEmptyPackDirs } from "../io/pack-manager.js";
import { resolveGitPackSource } from "../io/pack-git.js";
import { PACK_LOCK_FILE } from "../core/parsers/pack-lock.js";
import { createInterface } from "node:readline/promises";

const COMMAND = "pack update";

export interface PackUpdateData {
  [key: string]: unknown;
  packId: string;
  source: string;
  installedSkills: string[];
  removedFiles: string[];
  lockPath: string;
  dryRun: false;
}

function emptyData(packId = "", source = ""): PackUpdateData {
  return { packId, source, installedSkills: [], removedFiles: [], lockPath: PACK_LOCK_FILE, dryRun: false };
}

function diag(code: string, category: Diagnostic["category"], severity: Diagnostic["severity"], message: string, remediation: string, path: string | null = null): Diagnostic {
  return { code, category, severity, message, remediation, path, line: null };
}

function parseArgs(args: readonly string[]):
  | { ok: true; value: { packId: string; source: string; ref: string | null; yes: boolean } }
  | { ok: false; diagnostics: Diagnostic[] } {
  let packId: string | null = null;
  let source: string | null = null;
  let ref: string | null = null;
  let yes = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--yes") { yes = true; continue; }
    if (arg === "--ref") {
      const value = args[i + 1];
      if (value === undefined || value.startsWith("-")) return { ok: false, diagnostics: [usageDiagnostic("USAGE_MISSING_VALUE", "Flag '--ref' requires a value.", "Pass --ref <commit-or-tag>.")] };
      ref = value; i += 1; continue;
    }
    if (arg.startsWith("-")) return { ok: false, diagnostics: [usageDiagnostic("USAGE_UNKNOWN_FLAG", `Unknown flag '${arg}' for ${COMMAND}.`, "Run dogent --help to list supported flags.")] };
    if (packId === null) { packId = arg; continue; }
    if (source === null) { source = arg; continue; }
    return { ok: false, diagnostics: [usageDiagnostic("USAGE_INVALID_ARGUMENT", `Unexpected extra argument '${arg}' for ${COMMAND}.`, "Pass <pack-id> <source>.")] };
  }
  if (packId === null || source === null) {
    return { ok: false, diagnostics: [usageDiagnostic("USAGE_INVALID_ARGUMENT", `Missing arguments for ${COMMAND}.`, "Run: dogent pack update <pack-id> <source> [--yes]")] };
  }
  return { ok: true, value: { packId, source, ref, yes } };
}

async function confirm(message: string): Promise<boolean> {
  if (!process.stdin.isTTY || !process.stderr.isTTY) return false;
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try { return (await rl.question(`${message} [y/N] `)).trim().toLowerCase() === "y"; } finally { rl.close(); }
}

function humanSummary(data: PackUpdateData): string {
  return `${[`Dōgent pack update`, `Pack: ${data.packId}`, `Source: ${data.source}`, `Installed skills: ${data.installedSkills.join(", ") || "none"}`, `Removed files: ${data.removedFiles.length}`, `Lock: ${data.lockPath}`].join("\n")}\n`;
}

export async function runPackUpdate(context: CommandContext): Promise<CommandHandlerResult<PackUpdateData>> {
  const parsed = parseArgs(context.args);
  if (!parsed.ok) return { status: "error", data: emptyData(), diagnostics: parsed.diagnostics };
  const { packId, source, ref, yes } = parsed.value;
  const data = emptyData(packId, source);
  // --ref means Git source mode (T-081).
  if (context.project.install === null) return { status: "blocked", data, diagnostics: context.project.diagnostics.length > 0 ? context.project.diagnostics : [diag("INSTALLATION_INVALID", "installation", "error", "No valid Dōgent installation was found.", "Run 'dogent init' in a project first.", null)] };

  const root = context.project.root;
  const lockResult = acquireCliLock(root, { command: COMMAND });
  if (!lockResult.ok) return { status: "error", data, diagnostics: lockResult.diagnostics };
  const lock: CliLockHandle = lockResult.value;
  const release = (): Diagnostic[] => { const r = releaseCliLock(root, lock); return r.ok ? [] : r.diagnostics; };
  const fail = (status: "blocked" | "error", diagnostics: readonly Diagnostic[]): CommandHandlerResult<PackUpdateData> => ({ status, data, diagnostics: sortDiagnostics([...diagnostics, ...release()]) });

  const snapshot = loadProjectSnapshot(root);
  const coreLockRead = readFileSafe(root, "dogent.lock.json");
  if (!coreLockRead.ok) return fail("error", coreLockRead.diagnostics);
  const parsedCoreLock = parseLock(coreLockRead.value, { path: "dogent.lock.json" });
  if (parsedCoreLock.lock === null) return fail("blocked", parsedCoreLock.diagnostics);
  const existingPackLock = readExistingPackLock(root);
  if (!existingPackLock.ok) return fail("blocked", existingPackLock.diagnostics);

  let planned: ReturnType<typeof planLocalPackUpdate>;
  let cleanupGit: (() => void) | null = null;
  if (ref !== null) {
    const resolved = resolveGitPackSource({ locator: source, ref });
    if (!resolved.ok) return fail("blocked", resolved.diagnostics);
    cleanupGit = resolved.value.cleanup;
    planned = planGitPackUpdate(root, packId, resolved.value.sourceDir, { locator: resolved.value.locator, commit: resolved.value.commit }, parsedCoreLock.lock, snapshot.projectSkills, existingPackLock.lock);
  } else {
    planned = planLocalPackUpdate(root, packId, source, parsedCoreLock.lock, snapshot.projectSkills, existingPackLock.lock);
  }
  if (!planned.ok) { if (cleanupGit) cleanupGit(); return fail("blocked", planned.diagnostics); }
  data.installedSkills = planned.value.installedSkills;
  data.removedFiles = planned.value.removedFiles;

  if (!yes) {
    const ok = context.json ? false : await confirm(`Update pack '${packId}' from '${source}'?`);
    if (!ok) { if (cleanupGit) cleanupGit(); return fail("blocked", [diag("PACK_UPDATE_CONFIRMATION_REQUIRED", "usage", "error", "Pack update requires confirmation.", "Re-run with --yes after reviewing the source and target paths.", null)]); }
  }

  const staged = stageTransaction(root, { command: COMMAND, targets: planned.value.targets });
  if (!staged.ok) { if (cleanupGit) cleanupGit(); return fail("error", staged.diagnostics); }
  const applied = applyTransaction(root, staged.value);
  if (cleanupGit) cleanupGit();
  if (!applied.ok) return fail("error", applied.diagnostics);
  cleanupEmptyPackDirs(root, planned.value.removedFiles, planned.value.removedSkillPaths);
  const releaseDiagnostics = release();
  if (releaseDiagnostics.length > 0) return { status: "error", data, diagnostics: sortDiagnostics(releaseDiagnostics) };
  return { status: "ok", data, diagnostics: [], human: humanSummary(data) };
}

export function createPackUpdateCommand(): CommandRegistration {
  return { name: COMMAND, discovery: "installed", handler: runPackUpdate };
}
