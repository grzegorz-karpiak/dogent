import type { Diagnostic } from "../core/diagnostics.js";
import { sortDiagnostics } from "../core/diagnostics.js";
import type { CommandContext, CommandHandlerResult, CommandRegistration } from "../cli.js";
import { usageDiagnostic } from "../cli/response.js";
import { acquireCliLock, releaseCliLock, type CliLockHandle } from "../io/lock.js";
import { applyTransaction, stageTransaction } from "../io/transaction.js";
import { planLocalPackUninstall, readExistingPackLock, cleanupEmptyPackDirs } from "../io/pack-manager.js";
import { PACK_LOCK_FILE } from "../core/parsers/pack-lock.js";
import { createInterface } from "node:readline/promises";

const COMMAND = "pack uninstall";

export interface PackUninstallData {
  [key: string]: unknown;
  packId: string;
  removedFiles: string[];
  installedSkills: string[];
  lockPath: string;
  dryRun: false;
}

function emptyData(packId = ""): PackUninstallData {
  return { packId, removedFiles: [], installedSkills: [], lockPath: PACK_LOCK_FILE, dryRun: false };
}

function diag(code: string, category: Diagnostic["category"], severity: Diagnostic["severity"], message: string, remediation: string, path: string | null = null): Diagnostic {
  return { code, category, severity, message, remediation, path, line: null };
}

function parseArgs(args: readonly string[]):
  | { ok: true; value: { packId: string; yes: boolean } }
  | { ok: false; diagnostics: Diagnostic[] } {
  let packId: string | null = null;
  let yes = false;
  for (const arg of args) {
    if (arg === "--yes") { yes = true; continue; }
    if (arg.startsWith("-")) return { ok: false, diagnostics: [usageDiagnostic("USAGE_UNKNOWN_FLAG", `Unknown flag '${arg}' for ${COMMAND}.`, "Run dogent --help to list supported flags.")] };
    if (packId === null) { packId = arg; continue; }
    return { ok: false, diagnostics: [usageDiagnostic("USAGE_INVALID_ARGUMENT", `Unexpected extra argument '${arg}' for ${COMMAND}.`, "Pass a single <pack-id>.")] };
  }
  if (packId === null) return { ok: false, diagnostics: [usageDiagnostic("USAGE_INVALID_ARGUMENT", `Missing <pack-id> for ${COMMAND}.`, "Run: dogent pack uninstall <pack-id> [--yes]")] };
  return { ok: true, value: { packId, yes } };
}

async function confirm(message: string): Promise<boolean> {
  if (!process.stdin.isTTY || !process.stderr.isTTY) return false;
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try { return (await rl.question(`${message} [y/N] `)).trim().toLowerCase() === "y"; } finally { rl.close(); }
}

function humanSummary(data: PackUninstallData): string {
  return [`Dōgent pack uninstall`, `Pack: ${data.packId}`, `Removed files: ${data.removedFiles.length}`, `Lock: ${data.lockPath}`].join("\n") + "\n";
}

export async function runPackUninstall(context: CommandContext): Promise<CommandHandlerResult<PackUninstallData>> {
  const parsed = parseArgs(context.args);
  if (!parsed.ok) return { status: "error", data: emptyData(), diagnostics: parsed.diagnostics };
  const { packId, yes } = parsed.value;
  const data = emptyData(packId);
  if (context.project.install === null) return { status: "blocked", data, diagnostics: context.project.diagnostics.length > 0 ? context.project.diagnostics : [diag("INSTALLATION_INVALID", "installation", "error", "No valid Dōgent installation was found.", "Run 'dogent init' in a project first.", null)] };

  const root = context.project.root;
  const lockResult = acquireCliLock(root, { command: COMMAND });
  if (!lockResult.ok) return { status: "error", data, diagnostics: lockResult.diagnostics };
  const lock: CliLockHandle = lockResult.value;
  const release = (): Diagnostic[] => { const r = releaseCliLock(root, lock); return r.ok ? [] : r.diagnostics; };
  const fail = (status: "blocked" | "error", diagnostics: readonly Diagnostic[]): CommandHandlerResult<PackUninstallData> => ({ status, data, diagnostics: sortDiagnostics([...diagnostics, ...release()]) });

  const existingPackLock = readExistingPackLock(root);
  if (!existingPackLock.ok) return fail("blocked", existingPackLock.diagnostics);
  const planned = planLocalPackUninstall(root, packId, existingPackLock.lock);
  if (!planned.ok) return fail("blocked", planned.diagnostics);
  data.removedFiles = planned.value.removedFiles;
  data.installedSkills = planned.value.installedSkills;

  if (!yes) {
    const ok = context.json ? false : await confirm(`Uninstall pack '${packId}'?`);
    if (!ok) return fail("blocked", [diag("PACK_UNINSTALL_CONFIRMATION_REQUIRED", "usage", "error", "Pack uninstall requires confirmation.", "Re-run with --yes after reviewing the pack-owned files to remove.", null)]);
  }

  const staged = stageTransaction(root, { command: COMMAND, targets: planned.value.targets });
  if (!staged.ok) return fail("error", staged.diagnostics);
  const applied = applyTransaction(root, staged.value);
  if (!applied.ok) return fail("error", applied.diagnostics);
  cleanupEmptyPackDirs(root, planned.value.removedFiles, planned.value.removedSkillPaths);
  const releaseDiagnostics = release();
  if (releaseDiagnostics.length > 0) return { status: "error", data, diagnostics: sortDiagnostics(releaseDiagnostics) };
  return { status: "ok", data, diagnostics: [], human: humanSummary(data) };
}

export function createPackUninstallCommand(): CommandRegistration {
  return { name: COMMAND, discovery: "installed", handler: runPackUninstall };
}
