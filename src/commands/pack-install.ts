import { createInterface } from "node:readline/promises";
import type { Diagnostic } from "../core/diagnostics.js";
import { sortDiagnostics } from "../core/diagnostics.js";
import type {
  CommandContext,
  CommandHandlerResult,
  CommandRegistration,
} from "../cli.js";
import { usageDiagnostic } from "../cli/response.js";
import { acquireCliLock, releaseCliLock, type CliLockHandle } from "../io/lock.js";
import { loadProjectSnapshot } from "../io/project-snapshot.js";
import { readFileSafe } from "../io/fs-safe.js";
import { parseLock } from "../core/parsers/lock.js";
import {
  applyTransaction,
  stageTransaction,
} from "../io/transaction.js";
import {
  planLocalPackInstall,
  planGitPackInstall,
  readExistingPackLock,
} from "../io/pack-manager.js";
import { resolveGitPackSource } from "../io/pack-git.js";
import { PACK_LOCK_FILE } from "../core/parsers/pack-lock.js";

const COMMAND = "pack install";

export interface PackInstallData {
  [key: string]: unknown;
  source: string;
  packId: string | null;
  installedSkills: string[];
  lockPath: string;
  dryRun: false;
}

interface ParsedArgs {
  source: string;
  ref: string | null;
  yes: boolean;
}

function emptyData(source = ""): PackInstallData {
  return {
    source,
    packId: null,
    installedSkills: [],
    lockPath: PACK_LOCK_FILE,
    dryRun: false,
  };
}

function diag(
  code: string,
  category: Diagnostic["category"],
  severity: Diagnostic["severity"],
  message: string,
  remediation: string,
  path: string | null = null,
): Diagnostic {
  return { code, category, severity, message, remediation, path, line: null };
}

function parseArgs(args: readonly string[]):
  | { ok: true; value: ParsedArgs }
  | { ok: false; diagnostics: Diagnostic[] } {
  let source: string | null = null;
  let ref: string | null = null;
  let yes = false;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--yes") {
      yes = true;
      continue;
    }
    if (arg === "--ref") {
      const value = args[i + 1];
      if (value === undefined || value.startsWith("-")) {
        return { ok: false, diagnostics: [usageDiagnostic("USAGE_MISSING_VALUE", "Flag '--ref' requires a value.", "Pass --ref <commit-or-tag>.")] };
      }
      ref = value;
      i += 1;
      continue;
    }
    if (arg.startsWith("-")) {
      return { ok: false, diagnostics: [usageDiagnostic("USAGE_UNKNOWN_FLAG", `Unknown flag '${arg}' for ${COMMAND}.`, "Run dogent --help to list supported flags.")] };
    }
    if (source !== null) {
      return { ok: false, diagnostics: [usageDiagnostic("USAGE_INVALID_ARGUMENT", `Unexpected extra argument '${arg}' for ${COMMAND}.`, "Pass a single local source path.")] };
    }
    source = arg;
  }

  if (source === null) {
    return { ok: false, diagnostics: [usageDiagnostic("USAGE_INVALID_ARGUMENT", `Missing <source> for ${COMMAND}.`, "Run: dogent pack install <source> [--yes]")] };
  }
  return { ok: true, value: { source, ref, yes } };
}

async function confirm(message: string): Promise<boolean> {
  if (!process.stdin.isTTY || !process.stderr.isTTY) return false;
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const answer = await rl.question(`${message} [y/N] `);
    return answer.trim().toLowerCase() === "y";
  } finally {
    rl.close();
  }
}

function humanSummary(data: PackInstallData): string {
  const lines = [
    "Dōgent pack install",
    `Source: ${data.source}`,
    `Pack: ${data.packId ?? "(unknown)"}`,
    `Installed skills: ${data.installedSkills.length === 0 ? "none" : data.installedSkills.join(", ")}`,
    `Lock: ${data.lockPath}`,
  ];
  return `${lines.join("\n")}\n`;
}

export async function runPackInstall(
  context: CommandContext,
): Promise<CommandHandlerResult<PackInstallData>> {
  const parsed = parseArgs(context.args);
  if (!parsed.ok) {
    return { status: "error", data: emptyData(), diagnostics: parsed.diagnostics };
  }
  const { source, ref, yes } = parsed.value;
  const data = emptyData(source);

  // --ref means Git source mode (T-081).

  if (context.project.install === null) {
    return {
      status: "blocked",
      data,
      diagnostics: context.project.diagnostics.length > 0
        ? context.project.diagnostics
        : [diag("INSTALLATION_INVALID", "installation", "error", "No valid Dōgent installation was found.", "Run 'dogent init' in a project first.", null)],
    };
  }

  const root = context.project.root;
  const lockResult = acquireCliLock(root, { command: COMMAND });
  if (!lockResult.ok) {
    return { status: "error", data, diagnostics: lockResult.diagnostics };
  }
  const lock: CliLockHandle = lockResult.value;
  const release = (): Diagnostic[] => {
    const released = releaseCliLock(root, lock);
    return released.ok ? [] : released.diagnostics;
  };
  const fail = (
    status: "blocked" | "error",
    diagnostics: readonly Diagnostic[],
  ): CommandHandlerResult<PackInstallData> => ({
    status,
    data,
    diagnostics: sortDiagnostics([...diagnostics, ...release()]),
  });

  const snapshot = loadProjectSnapshot(root);
  const coreLockRead = readFileSafe(root, "dogent.lock.json");
  if (!coreLockRead.ok) {
    return fail("error", coreLockRead.diagnostics);
  }
  const parsedCoreLock = parseLock(coreLockRead.value, { path: "dogent.lock.json" });
  if (parsedCoreLock.lock === null) {
    return fail("blocked", parsedCoreLock.diagnostics);
  }

  const existingPackLock = readExistingPackLock(root);
  if (!existingPackLock.ok) {
    return fail("blocked", existingPackLock.diagnostics);
  }

  let planned: ReturnType<typeof planLocalPackInstall>;
  let cleanupGit: (() => void) | null = null;
  if (ref !== null) {
    const resolved = resolveGitPackSource({ locator: source, ref });
    if (!resolved.ok) return fail("blocked", resolved.diagnostics);
    cleanupGit = resolved.value.cleanup;
    planned = planGitPackInstall(root, resolved.value.sourceDir, { locator: resolved.value.locator, commit: resolved.value.commit }, parsedCoreLock.lock, snapshot.projectSkills, existingPackLock.lock);
  } else {
    planned = planLocalPackInstall(root, source, parsedCoreLock.lock, snapshot.projectSkills, existingPackLock.lock);
  }
  if (!planned.ok) {
    if (cleanupGit) cleanupGit();
    return fail("blocked", planned.diagnostics);
  }

  data.packId = planned.value.pack.id;
  data.installedSkills = planned.value.pack.skills.map((skill) => skill.id);

  if (!yes) {
    const message = `Install pack '${planned.value.pack.id}' (${planned.value.pack.skills.length} skill(s)) from '${source}'?`;
    const ok = context.json ? false : await confirm(message);
    if (!ok) {
      if (cleanupGit) cleanupGit();
      return fail("blocked", [
        diag(
          "PACK_INSTALL_CONFIRMATION_REQUIRED",
          "usage",
          "error",
          "Pack installation requires confirmation.",
          "Re-run with --yes after reviewing the source and target paths.",
          null,
        ),
      ]);
    }
  }

  const staged = stageTransaction(root, {
    command: COMMAND,
    targets: planned.value.targets,
  });
  if (!staged.ok) {
    if (cleanupGit) cleanupGit();
    return fail("error", staged.diagnostics);
  }
  const applied = applyTransaction(root, staged.value);
  if (cleanupGit) cleanupGit();
  if (!applied.ok) {
    return fail("error", applied.diagnostics);
  }

  const releaseDiagnostics = release();
  if (releaseDiagnostics.length > 0) {
    return { status: "error", data, diagnostics: sortDiagnostics(releaseDiagnostics) };
  }

  return {
    status: "ok",
    data,
    diagnostics: [],
    human: humanSummary(data),
  };
}

export function createPackInstallCommand(): CommandRegistration {
  return {
    name: COMMAND,
    discovery: "installed",
    handler: runPackInstall,
  };
}
