import { createInterface } from "node:readline/promises";
import type { Diagnostic, DiagnosticCategory } from "../core/diagnostics.js";
import { sortDiagnostics } from "../core/diagnostics.js";
import type { ArchiveEntry } from "../core/parsers/archive.js";
import type { ParsedBacklog } from "../core/parsers/backlog.js";
import { parseBacklog } from "../core/parsers/backlog.js";
import { parseActivePlan } from "../core/parsers/plan.js";
import type { WorkflowSnapshot } from "../core/state-machine.js";
import { loadProjectSnapshot } from "../io/project-snapshot.js";
import { allocateBackupPath } from "../io/backup.js";
import { readFileSafe, type FsResult } from "../io/fs-safe.js";
import {
  acquireCliLock,
  releaseCliLock,
  type CliLockHandle,
} from "../io/lock.js";
import {
  applyTransaction,
  inspectPendingTransactions,
  recoverTransactions,
  stageTransaction,
  type ApplyHooks,
  type ApplyResult,
  type TransactionTarget,
} from "../io/transaction.js";
import type {
  CommandContext,
  CommandHandlerResult,
  CommandRegistration,
} from "../cli.js";
import { usageDiagnostic } from "../cli/response.js";

export const PLAN_PATH = "docs/PLAN.md";
export const BACKLOG_PATH = "docs/BACKLOG.md";
export const APPROVALS_PATH = ".dogent/approvals.json";
export const CONFIG_PATH = "dogent.config.json";
export const LOCK_PATH = "dogent.lock.json";

const TASK_ID = /^[A-Za-z][A-Za-z0-9_-]*$/;

export interface PlanRuntimeOptions {
  now?: () => number;
  confirm?: (message: string) => Promise<boolean> | boolean;
  isInteractive?: boolean;
  applyHooks?: ApplyHooks;
}

export interface RawProjectFile {
  path: string;
  missing: boolean;
  bytes: Buffer | null;
  /** Strict UTF-8 text, or null when absent or not valid UTF-8. */
  text: string | null;
  readDiagnostics: Diagnostic[];
}

export interface PlanSnapshotFiles {
  plan: RawProjectFile;
  backlog: RawProjectFile;
  approvals: RawProjectFile;
  archives: ArchiveEntry[];
}

export interface PlanSession {
  root: string;
  files: PlanSnapshotFiles;
  /** Releases the CLI lock only once and returns any release diagnostics. */
  release: () => Diagnostic[];
}

export type PlanSessionResult =
  | { ok: true; value: PlanSession }
  | { ok: false; diagnostics: Diagnostic[] };

export interface PlanArgValues {
  taskId: string | null;
  yes: boolean;
  force: boolean;
}

export type PlanArgResult =
  | { ok: true; value: PlanArgValues }
  | { ok: false; diagnostics: Diagnostic[] };

export interface ConfirmOutcome {
  ok: boolean;
  status: "error" | "blocked";
  diagnostics: Diagnostic[];
}

export function planDiagnostic(
  code: string,
  category: DiagnosticCategory,
  severity: Diagnostic["severity"],
  message: string,
  remediation: string,
  path: string | null,
  line: number | null = null,
): Diagnostic {
  return { code, category, severity, message, remediation, path, line };
}

export function usageFailure(message: string, remediation: string): Diagnostic[] {
  return [usageDiagnostic("USAGE_INVALID_ARGUMENT", message, remediation)];
}

export function decodeStrict(bytes: Buffer): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

export function decodeLossy(bytes: Buffer): string {
  return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
}

/** Reads a regular project file without following a final symlink. */
export function readRawProjectFile(root: string, path: string): RawProjectFile {
  const read = readFileSafe(root, path);
  if (!read.ok) {
    if (read.diagnostics[0]?.code === "FS_NOT_FOUND") {
      return {
        path,
        missing: true,
        bytes: null,
        text: null,
        readDiagnostics: [],
      };
    }
    return {
      path,
      missing: false,
      bytes: null,
      text: null,
      readDiagnostics: read.diagnostics,
    };
  }
  return {
    path,
    missing: false,
    bytes: read.value,
    text: decodeStrict(read.value),
    readDiagnostics: [],
  };
}

export function readPlanSnapshotFiles(root: string): PlanSnapshotFiles {
  const archives = loadProjectSnapshot(root).archives;
  return {
    plan: readRawProjectFile(root, PLAN_PATH),
    backlog: readRawProjectFile(root, BACKLOG_PATH),
    approvals: readRawProjectFile(root, APPROVALS_PATH),
    archives,
  };
}

export function installationFailure(
  context: CommandContext,
): { status: "error"; diagnostics: Diagnostic[] } | null {
  if (
    context.project.boundary.kind !== "installed" ||
    context.project.install === null
  ) {
    const diagnostics = context.project.diagnostics.length > 0
      ? context.project.diagnostics
      : [
          planDiagnostic(
            "PLAN_INSTALLATION_INVALID",
            "installation",
            "error",
            "No valid Dōgent installation was found.",
            "Restore a valid installation or run dogent doctor for guidance.",
            null,
          ),
        ];
    return { status: "error", diagnostics: sortDiagnostics(diagnostics) };
  }
  return null;
}

function recoveryFailure(diagnostics: readonly Diagnostic[]): Diagnostic[] {
  const hasRecoveryError = diagnostics.some(
    (item) => item.category === "recovery" && item.severity === "error",
  );
  if (hasRecoveryError) return sortDiagnostics(diagnostics);
  return sortDiagnostics([
    ...diagnostics,
    planDiagnostic(
      "PLAN_RECOVERY_REQUIRED",
      "recovery",
      "error",
      "Pending transaction recovery could not complete.",
      "Inspect the journal under .dogent/transactions/ and run dogent recover.",
      ".dogent/transactions",
    ),
  ]);
}

/**
 * Acquires the CLI mutation lock, recovers pending transactions, and loads raw
 * workflow files under the lock (spec §9.14 steps 2–4).
 */
export function openPlanSession(
  root: string,
  command: string,
  options: PlanRuntimeOptions,
): PlanSessionResult {
  const acquired = acquireCliLock(root, {
    command,
    ...(options.now === undefined ? {} : { now: options.now }),
  });
  if (!acquired.ok) {
    return { ok: false, diagnostics: acquired.diagnostics };
  }
  const lockHandle: CliLockHandle = acquired.value;
  let released = false;
  const release = (): Diagnostic[] => {
    if (released) return [];
    released = true;
    const result = releaseCliLock(root, lockHandle);
    return result.ok ? [] : result.diagnostics;
  };

  const pending = inspectPendingTransactions(root);
  if (!pending.ok) {
    const releaseDiagnostics = release();
    return {
      ok: false,
      diagnostics: sortDiagnostics([...pending.diagnostics, ...releaseDiagnostics]),
    };
  }
  if (pending.value.pending) {
    const recovered = recoverTransactions(root);
    if (!recovered.ok) {
      const releaseDiagnostics = release();
      return {
        ok: false,
        diagnostics: sortDiagnostics([
          ...recovered.diagnostics,
          ...releaseDiagnostics,
        ]),
      };
    }
    if (recovered.value.conflicts.length > 0) {
      const releaseDiagnostics = release();
      const diagnostics = recoveryFailure(
        recovered.value.conflicts.map((conflict) =>
          planDiagnostic(
            "TRANSACTION_CONFLICT",
            "recovery",
            "error",
            `Recovery conflict: ${conflict}`,
            "Inspect the journal under .dogent/transactions/ and resolve the conflict manually.",
            ".dogent/transactions",
          ),
        ),
      );
      return {
        ok: false,
        diagnostics: sortDiagnostics([...diagnostics, ...releaseDiagnostics]),
      };
    }
  }

  return {
    ok: true,
    value: {
      root,
      files: readPlanSnapshotFiles(root),
      release,
    },
  };
}

export function parsePlanArgs(
  args: readonly string[],
  spec: { taskId: "required" | "forbidden"; allowForce: boolean; command: string },
): PlanArgResult {
  let taskId: string | null = null;
  let yes = false;
  let force = false;
  for (const arg of args) {
    if (arg === "--yes") {
      yes = true;
      continue;
    }
    if (arg === "--force") {
      if (!spec.allowForce) {
        return {
          ok: false,
          diagnostics: [
            usageDiagnostic(
              "USAGE_UNKNOWN_FLAG",
              `Unknown flag '--force' for ${spec.command}.`,
              "Run dogent --help to list supported flags.",
            ),
          ],
        };
      }
      force = true;
      continue;
    }
    if (arg.startsWith("-")) {
      return {
        ok: false,
        diagnostics: [
          usageDiagnostic(
            "USAGE_UNKNOWN_FLAG",
            `Unknown flag '${arg}' for ${spec.command}.`,
            "Run dogent --help to list supported flags.",
          ),
        ],
      };
    }
    if (spec.taskId === "forbidden") {
      return {
        ok: false,
        diagnostics: [
          usageDiagnostic(
            "USAGE_INVALID_ARGUMENT",
            `Unexpected argument '${arg}' for ${spec.command}.`,
            "Run dogent --help to list supported flags.",
          ),
        ],
      };
    }
    if (taskId !== null) {
      return {
        ok: false,
        diagnostics: [
          usageDiagnostic(
            "USAGE_INVALID_ARGUMENT",
            `Unexpected extra argument '${arg}' for ${spec.command}.`,
            "Pass exactly one <task-id> argument.",
          ),
        ],
      };
    }
    taskId = arg;
  }

  if (spec.taskId === "required") {
    if (taskId === null) {
      return {
        ok: false,
        diagnostics: [
          usageDiagnostic(
            "USAGE_INVALID_ARGUMENT",
            `Missing required <task-id> argument for ${spec.command}.`,
            `Run dogent ${spec.command} <task-id>.`,
          ),
        ],
      };
    }
    if (!TASK_ID.test(taskId)) {
      return {
        ok: false,
        diagnostics: [
          usageDiagnostic(
            "USAGE_INVALID_ARGUMENT",
            `Invalid task ID '${taskId}' for ${spec.command}.`,
            "Use a task ID matching [A-Za-z][A-Za-z0-9_-]*.",
          ),
        ],
      };
    }
  }

  return { ok: true, value: { taskId, yes, force } };
}

export async function requirePlanConfirmation(
  context: CommandContext,
  options: PlanRuntimeOptions,
  message: string,
  alreadyConfirmed: boolean,
): Promise<ConfirmOutcome> {
  if (alreadyConfirmed) return { ok: true, status: "error", diagnostics: [] };

  const interactive =
    options.confirm !== undefined ||
    (options.isInteractive ??
      (context.json === false &&
        process.stdin.isTTY === true &&
        process.stdout.isTTY === true));

  if (!interactive) {
    return {
      ok: false,
      status: "error",
      diagnostics: [
        planDiagnostic(
          "PLAN_CONFIRMATION_REQUIRED",
          "usage",
          "error",
          "This operation requires explicit confirmation; non-interactive use requires --yes.",
          "Re-run with --yes after reviewing the displayed effects.",
          null,
        ),
      ],
    };
  }

  let confirmed = false;
  try {
    if (options.confirm !== undefined) {
      confirmed = await options.confirm(message);
    } else {
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      try {
        const answer = await rl.question(`${message}\nType 'yes' to continue: `);
        confirmed = answer.trim().toLowerCase() === "yes";
      } finally {
        rl.close();
      }
    }
  } catch {
    confirmed = false;
  }

  if (!confirmed) {
    return {
      ok: false,
      status: "blocked",
      diagnostics: [
        planDiagnostic(
          "PLAN_CONFIRMATION_DECLINED",
          "usage",
          "error",
          "The operation was not confirmed; no project files were changed.",
          "Re-run and confirm explicitly.",
          null,
        ),
      ],
    };
  }
  return { ok: true, status: "error", diagnostics: [] };
}

export function runPlanTransaction(
  root: string,
  command: string,
  targets: TransactionTarget[],
  readOnlyPaths: readonly string[],
  options: PlanRuntimeOptions,
): FsResult<ApplyResult> {
  const staged = stageTransaction(root, {
    command,
    targets,
    readOnlyPaths: [...readOnlyPaths],
    ...(options.now === undefined ? {} : { now: options.now }),
  });
  if (!staged.ok) return staged;
  return applyTransaction(root, staged.value, {
    hooks: options.applyHooks,
  });
}

export function noteCodes(diagnostics: readonly Diagnostic[]): string[] {
  return [...new Set(diagnostics.map((item) => item.code))].sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
}

export function extractSectionText(source: string, name: string): string {
  const lines = source.replace(/\r\n/g, "\n").split("\n");
  const heading = `## ${name}`;
  const start = lines.findIndex((line) => line.trim() === heading);
  if (start === -1) return "";
  const body: string[] = [];
  for (let index = start + 1; index < lines.length; index += 1) {
    if (lines[index].startsWith("## ")) break;
    body.push(lines[index]);
  }
  return body.join("\n").trim();
}

export interface BacklogContext {
  backlogStatus: "todo" | "in-progress" | "blocked" | "done" | null;
  backlogPosition:
    | "queue-head"
    | "later"
    | "completed"
    | "absent"
    | "no-queue-head"
    | "unavailable";
}

export function backlogContext(
  source: string,
  taskId: string,
): { context: BacklogContext; parsed: ParsedBacklog | null } {
  const parsed = parseBacklog(source, { path: BACKLOG_PATH });
  if (parsed.backlog === null) {
    return {
      context: { backlogStatus: null, backlogPosition: "unavailable" },
      parsed: null,
    };
  }
  const task = parsed.backlog.tasks.find((item) => item.id === taskId);
  if (task === undefined) {
    return {
      context: { backlogStatus: null, backlogPosition: "absent" },
      parsed: parsed.backlog,
    };
  }
  let position: BacklogContext["backlogPosition"];
  if (task.status === "done") {
    position = "completed";
  } else {
    const head = parsed.backlog.tasks.find((item) => item.status !== "done") ?? null;
    if (head === null) position = "no-queue-head";
    else if (head.id === taskId) position = "queue-head";
    else position = "later";
  }
  return {
    context: { backlogStatus: task.status, backlogPosition: position },
    parsed: parsed.backlog,
  };
}

export function backlogTextForCore(file: RawProjectFile): string {
  if (file.bytes === null) return "";
  return file.text ?? "";
}

export function planParseable(file: RawProjectFile): boolean {
  if (file.bytes === null || file.text === null) return false;
  return parseActivePlan(file.text, { path: PLAN_PATH }).plan !== null;
}

export function unparseablePlanForCore(file: RawProjectFile): string | null {
  if (file.bytes === null) return null;
  if (file.text !== null) return file.text;
  const lossy = decodeLossy(file.bytes);
  const lines = lossy.split(/\r?\n/);
  const sectionIndex = lines.findIndex((line) => line.startsWith("## "));
  const prelude = sectionIndex === -1 ? lines : lines.slice(0, sectionIndex);
  const taskLine = prelude.find((line) => line.startsWith("Task: "));
  if (taskLine === undefined) return "";
  const value = taskLine.slice("Task: ".length).trim();
  return value.length === 0 ? "" : `Task: ${value}\n`;
}

export function allocatePlanBackupPath(
  root: string,
  sourcePath: string,
  options: PlanRuntimeOptions,
): FsResult<string> {
  const allocated = allocateBackupPath(root, {
    sourcePath,
    ...(options.now === undefined ? {} : { now: options.now }),
  });
  if (!allocated.ok) return allocated;
  return { ok: true, value: allocated.value.relativePath };
}

export type PlanCommandResult<T> = CommandHandlerResult<T>;

export function releaseFailure<T>(
  data: T,
  diagnostics: readonly Diagnostic[],
): CommandHandlerResult<T> {
  return {
    status: "error",
    data,
    diagnostics: sortDiagnostics(diagnostics),
  };
}

export function sessionRelease(
  session: PlanSession,
  diagnostics: readonly Diagnostic[],
): Diagnostic[] {
  return sortDiagnostics([...diagnostics, ...session.release()]);
}

export type PlanRegistration = CommandRegistration;
