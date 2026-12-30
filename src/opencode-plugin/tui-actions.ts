import { readdirSync, lstatSync } from "node:fs";
import { join } from "node:path";
import type { Diagnostic } from "../core/diagnostics.js";
import { sortDiagnostics } from "../core/diagnostics.js";
import { parseApprovals } from "../core/parsers/approvals.js";
import { parseConfig } from "../core/parsers/config.js";
import { parseLock } from "../core/parsers/lock.js";
import { parseActivePlan } from "../core/parsers/plan.js";
import { computePlanApprovalHash } from "../core/plan-hash.js";
import { approvePlan, startPlan, completeTask, type WorkflowSnapshot } from "../core/state-machine.js";
import { resolveContainedPath, readFileSafe } from "../io/fs-safe.js";
import { acquireCliLock, releaseCliLock, type CliLockHandle } from "../io/lock.js";
import { loadProjectSnapshot, captureIntegritySnapshot, compareIntegritySnapshots } from "../io/project-snapshot.js";
import { runShellCommand } from "../io/shell.js";
import { applyTransaction, inspectPendingTransactions, recoverTransactions, stageTransaction, type TransactionTarget } from "../io/transaction.js";
import type { ArchiveEntry } from "../core/parsers/archive.js";

const PLAN_PATH = "docs/PLAN.md";
const BACKLOG_PATH = "docs/BACKLOG.md";
const APPROVALS_PATH = ".dogent/approvals.json";
const CONFIG_PATH = "dogent.config.json";
const LOCK_PATH = "dogent.lock.json";
const ARCHIVE_DIR = "docs/plans";
const TASK_DONE_VERIFICATION_ENV = "DOGENT_TASK_DONE_VERIFICATION";

export interface TuiActionResult {
  ok: boolean;
  message: string;
}

function msg(lines: string[]): string {
  return lines.join("\n");
}

function diagMessage(diagnostics: readonly Diagnostic[]): string {
  return diagnostics.map((d) => `${d.code}: ${d.message}`).join("; ") || "Unknown error.";
}

function readText(root: string, path: string): { ok: true; text: string | null } | { ok: false; diagnostics: Diagnostic[] } {
  const read = readFileSafe(root, path);
  if (!read.ok) {
    if (read.diagnostics[0]?.code === "FS_NOT_FOUND") return { ok: true, text: null };
    return { ok: false, diagnostics: read.diagnostics };
  }
  try {
    return { ok: true, text: new TextDecoder("utf-8", { fatal: true }).decode(read.value) };
  } catch {
    return {
      ok: false,
      diagnostics: [{
        code: "TUI_INVALID_UTF8",
        category: "workflow",
        severity: "error",
        message: `${path} is not valid UTF-8 text.`,
        remediation: `Restore ${path} as valid UTF-8.`,
        path,
        line: null,
      }],
    };
  }
}

function listArchives(root: string): { ok: true; archives: ArchiveEntry[] } | { ok: false; diagnostics: Diagnostic[] } {
  const resolved = resolveContainedPath(root, ARCHIVE_DIR, { forWrite: false });
  if (!resolved.ok) {
    if (resolved.diagnostics[0]?.code === "FS_NOT_FOUND") return { ok: true, archives: [] };
    return { ok: false, diagnostics: resolved.diagnostics };
  }
  let names: string[];
  try {
    const info = lstatSync(resolved.value);
    if (!info.isDirectory()) return { ok: true, archives: [] };
    names = readdirSync(resolved.value).sort();
  } catch {
    return { ok: true, archives: [] };
  }
  const archives: ArchiveEntry[] = [];
  for (const name of names) {
    const rel = `${ARCHIVE_DIR}/${name}`;
    const child = join(resolved.value, name);
    let info: ReturnType<typeof lstatSync>;
    try { info = lstatSync(child); } catch { continue; }
    if (info.isDirectory()) { archives.push({ kind: "directory", name }); continue; }
    if (!info.isFile()) continue;
    const read = readFileSafe(root, rel);
    if (read.ok) archives.push({ kind: "file", name, content: new TextDecoder("utf-8", { fatal: false }).decode(read.value) });
  }
  return { ok: true, archives };
}

function readSnapshotFiles(root: string): { ok: true; snapshot: WorkflowSnapshot; planText: string | null; backlogText: string | null; approvalsText: string | null } | { ok: false; diagnostics: Diagnostic[] } {
  const plan = readText(root, PLAN_PATH);
  if (!plan.ok) return plan;
  const backlog = readText(root, BACKLOG_PATH);
  if (!backlog.ok) return backlog;
  const approvals = readText(root, APPROVALS_PATH);
  if (!approvals.ok) return approvals;
  const archives = listArchives(root);
  if (!archives.ok) return archives;

  let approvalsText: string | null = approvals.text;
  if (approvals.text !== null) {
    const parsed = parseApprovals(Buffer.from(approvals.text, "utf8"), { path: APPROVALS_PATH });
    if (parsed.approvals === null) return { ok: false, diagnostics: parsed.diagnostics };
  }

  const backlogForCore = backlog.text === null ? "" : backlog.text;
  // If backlog exists but is not valid UTF-8 we already failed above; missing is treated as "" by callers in some cases,
  // but state machine will report missing/invalid as needed. Preserve raw text when present.
  const snapshot: WorkflowSnapshot = {
    activePlan: plan.text,
    backlog: backlog.text === null ? "" : backlog.text,
    approvals: approvalsText,
    archives: archives.archives,
  };
  // If backlog file missing, pass empty string is not ideal; but better to detect explicitly.
  if (backlog.text === null) {
    // keep as "" so state machine can emit its own diagnostic; also check file absence via readFileSafe
  }
  return { ok: true, snapshot, planText: plan.text, backlogText: backlog.text, approvalsText };
}

function withLock<T>(root: string, command: string, fn: (lock: CliLockHandle) => Promise<T> | T): Promise<{ ok: true; value: T } | { ok: false; diagnostics: Diagnostic[] }> {
  return (async () => {
    const acquired = acquireCliLock(root, { command });
    if (!acquired.ok) return { ok: false as const, diagnostics: acquired.diagnostics };
    const lock = acquired.value;
    let released = false;
    const release = (): Diagnostic[] => {
      if (released) return [];
      released = true;
      const r = releaseCliLock(root, lock);
      return r.ok ? [] : r.diagnostics;
    };
    try {
      // pending transaction handling (same as openPlanSession)
      const pending = inspectPendingTransactions(root);
      if (!pending.ok) {
        return { ok: false as const, diagnostics: sortDiagnostics([...pending.diagnostics, ...release()]) };
      }
      if (pending.value.pending) {
        const recovered = recoverTransactions(root);
        if (!recovered.ok) return { ok: false as const, diagnostics: sortDiagnostics([...recovered.diagnostics, ...release()]) };
        if (recovered.value.conflicts.length > 0) {
          return {
            ok: false as const,
            diagnostics: sortDiagnostics([
              ...recovered.value.conflicts.map((c) => ({
                code: "TRANSACTION_CONFLICT",
                category: "recovery" as const,
                severity: "error" as const,
                message: `Recovery conflict: ${c}`,
                remediation: "Inspect the journal under .dogent/transactions/ and resolve the conflict manually.",
                path: ".dogent/transactions",
                line: null,
              })),
              ...release(),
            ]),
          };
        }
      }
      const value = await fn(lock);
      const rel = release();
      if (rel.length > 0) return { ok: false as const, diagnostics: rel };
      return { ok: true as const, value };
    } catch (error) {
      const rel = release();
      const message = error instanceof Error ? error.message : String(error);
      return {
        ok: false as const,
        diagnostics: sortDiagnostics([
          { code: "TUI_ACTION_ERROR", category: "usage", severity: "error", message, remediation: "Inspect the error and retry.", path: null, line: null },
          ...rel,
        ]),
      };
    }
  })();
}

function applyMutations(root: string, command: string, mutations: readonly { path: string; content: string | null }[]): { ok: true } | { ok: false; diagnostics: Diagnostic[] } {
  const targets: TransactionTarget[] = mutations.map((m) => ({ path: m.path, content: m.content }));
  const staged = stageTransaction(root, { command, targets, readOnlyPaths: [CONFIG_PATH, LOCK_PATH, BACKLOG_PATH, APPROVALS_PATH].filter((p) => !targets.some((t) => t.path === p)) });
  if (!staged.ok) return staged;
  const applied = applyTransaction(root, staged.value);
  if (!applied.ok) return applied;
  return { ok: true };
}

export async function runTuiPlanApprove(root: string, taskIdArg: string | undefined): Promise<TuiActionResult> {
  const locked = await withLock(root, "plan approve", async () => {
    const files = readSnapshotFiles(root);
    if (!files.ok) return { ok: false as const, message: diagMessage(files.diagnostics) };
    const planText = files.planText;
    const parsedPlan = planText === null ? null : parseActivePlan(planText, { path: PLAN_PATH }).plan;
    const taskId = (taskIdArg ?? parsedPlan?.metadata.task ?? "").trim();
    if (taskId === "") return { ok: false as const, message: "PLAN_TASK_MISSING: no task ID available for approval." };

    // if backlog missing, provide empty string is wrong; but need to be explicit
    if (files.backlogText === null) return { ok: false as const, message: "BACKLOG_MISSING: docs/BACKLOG.md is missing." };

    const snapshot = files.snapshot;
    const nowMs = Date.now();
    const approvedAt = (parsedPlan?.metadata.status === "approved" && parsedPlan.metadata.task === taskId && parsedPlan.metadata.approvedAt)
      ? parsedPlan.metadata.approvedAt
      : new Date(nowMs).toISOString();

    const decision = approvePlan(snapshot, taskId, approvedAt);
    if (!decision.ok) return { ok: false as const, message: diagMessage([...decision.diagnostics, ...decision.notes]) };
    if (decision.mutations.length === 0) {
      return { ok: true as const, message: msg(["Dōgent plan approve", `Task: ${taskId}`, "Status: already approved"]) };
    }
    const applied = applyMutations(root, "plan approve", decision.mutations);
    if (!applied.ok) return { ok: false as const, message: diagMessage(applied.diagnostics) };

    const hash = parsedPlan?.metadata.approvedHash ?? computePlanApprovalHash(planText ?? "", { path: PLAN_PATH }).ok ? (computePlanApprovalHash(planText ?? "", { path: PLAN_PATH }) as {ok:true;hash:string}).hash : "";
    // recompute hash cleanly
    let planHash = parsedPlan?.metadata.approvedHash ?? "";
    if (planHash === "") {
      const hashed = computePlanApprovalHash(planText ?? "", { path: PLAN_PATH });
      planHash = hashed.ok ? hashed.hash : "";
    }
    return { ok: true as const, message: msg(["Dōgent plan approve", `Task: ${taskId}`, "Status: approved", `Plan hash: ${planHash}`, `ApprovedAt: ${approvedAt}`]) };
  });
  if (!locked.ok) return { ok: false, message: diagMessage(locked.diagnostics) };
  return locked.value;
}

export async function runTuiPlanStart(root: string): Promise<TuiActionResult> {
  const locked = await withLock(root, "plan start", async () => {
    const files = readSnapshotFiles(root);
    if (!files.ok) return { ok: false as const, message: diagMessage(files.diagnostics) };
    if (files.backlogText === null) return { ok: false as const, message: "BACKLOG_MISSING: docs/BACKLOG.md is missing." };
    const planText = files.planText;
    const parsedPlan = planText === null ? null : parseActivePlan(planText, { path: PLAN_PATH }).plan;
    const taskId = parsedPlan?.metadata.task ?? "";
    const decision = startPlan(files.snapshot, taskId);
    if (!decision.ok) return { ok: false as const, message: diagMessage([...decision.diagnostics, ...decision.notes]) };
    if (decision.mutations.length === 0) {
      return { ok: true as const, message: msg(["Dōgent plan start", `Task: ${taskId}`, "Status: already in progress"]) };
    }
    const applied = applyMutations(root, "plan start", decision.mutations);
    if (!applied.ok) return { ok: false as const, message: diagMessage(applied.diagnostics) };
    return { ok: true as const, message: msg(["Dōgent plan start", `Task: ${taskId}`, "Status: in progress"]) };
  });
  if (!locked.ok) return { ok: false, message: diagMessage(locked.diagnostics) };
  return locked.value;
}

export async function runTuiTaskDone(root: string, taskIdArg: string | undefined): Promise<TuiActionResult> {
  // task done is special: verify, then reacquire lock for post-verification. We follow the same shape as CLI.
  if (process.env[TASK_DONE_VERIFICATION_ENV] === root) {
    return { ok: false, message: "TASK_DONE_RECURSION: task done cannot run inside its own verification command." };
  }

  // initial lock + decision + snapshot
  const initial = await withLock(root, "task done", async () => {
    const files = readSnapshotFiles(root);
    if (!files.ok) return { ok: false as const, message: diagMessage(files.diagnostics), data: null };
    if (files.backlogText === null) return { ok: false as const, message: "BACKLOG_MISSING: docs/BACKLOG.md is missing.", data: null };
    const planText = files.planText;
    const parsedPlan = planText === null ? null : parseActivePlan(planText, { path: PLAN_PATH }).plan;
    const taskId = (taskIdArg ?? parsedPlan?.metadata.task ?? "").trim();
    const completedAt = new Date().toISOString();
    const decision = completeTask(files.snapshot, taskId, completedAt);
    if (!decision.ok) return { ok: false as const, message: diagMessage([...decision.diagnostics, ...decision.notes]), data: null };
    const verificationCommand = parsedPlan?.verification?.command ?? "";
    if (parsedPlan === null || verificationCommand === "") {
      return { ok: false as const, message: "WORKFLOW_VERIFICATION_MISSING: The active PLAN has no verification command.", data: null };
    }
    const snapshot = loadProjectSnapshot(root);
    return { ok: true as const, message: "", data: { decision, taskId, verificationCommand, snapshot } };
  });
  if (!initial.ok) return { ok: false, message: diagMessage(initial.diagnostics) };
  if (!initial.value.ok) return { ok: false, message: initial.value.message };
  const { decision, taskId, verificationCommand, snapshot } = initial.value.data!;

  // capture integrity snapshot before verification
  const configBytes = snapshot.config;
  const lockBytes = snapshot.lock;
  if (configBytes === null || lockBytes === null) {
    return { ok: false, message: "TASK_INSTALLATION_INVALID: missing config or lock." };
  }
  // parse config/lock for captureIntegritySnapshot
  const parsedConfig = parseConfig(configBytes, { path: CONFIG_PATH });
  const parsedLock = parseLock(lockBytes, { path: LOCK_PATH });
  if (parsedConfig.config === null || parsedLock.lock === null) {
    return { ok: false, message: "TASK_INSTALLATION_INVALID: invalid config or lock." };
  }
  const before = captureIntegritySnapshot(root, parsedConfig.config, parsedLock.lock);
  if (!before.ok) return { ok: false, message: diagMessage(before.diagnostics) };

  const verification = await runShellCommand({
    command: verificationCommand,
    cwd: root,
    timeoutMs: parsedConfig.config.workflow.verificationTimeoutMs,
    env: { ...process.env, [TASK_DONE_VERIFICATION_ENV]: root },
  });

  // post-verification lock
  const reacquired = acquireCliLock(root, { command: "task done (post-verification)" });
  if (!reacquired.ok) return { ok: false, message: diagMessage(reacquired.diagnostics) };
  const postLock = reacquired.value;
  const releasePost = (): Diagnostic[] => {
    const r = releaseCliLock(root, postLock);
    return r.ok ? [] : r.diagnostics;
  };

  const pending = inspectPendingTransactions(root);
  if (!pending.ok || pending.value.pending) {
    const diagnostics = pending.ok
      ? [{ code: "TASK_PENDING_TRANSACTION", category: "recovery" as const, severity: "error" as const, message: "A pending transaction or lock appeared during verification; the task was not closed.", remediation: "Inspect .dogent/transactions/ and run dogent recover.", path: ".dogent/transactions", line: null }]
      : pending.diagnostics;
    return { ok: false, message: diagMessage(sortDiagnostics([...diagnostics, ...releasePost()])) };
  }

  const after = captureIntegritySnapshot(root, parsedConfig.config, parsedLock.lock);
  if (!after.ok) return { ok: false, message: diagMessage(sortDiagnostics([...after.diagnostics, ...releasePost()])) };
  const comparison = compareIntegritySnapshots(before.value, after.value);
  if (!comparison.unchanged) {
    const diagnostics = comparison.changedPaths.map((p) => ({ code: "TASK_SNAPSHOT_CHANGED", category: "workflow" as const, severity: "error" as const, message: `Workflow input '${p}' changed while the verification command ran.`, remediation: "Review the change; the task was not closed.", path: p, line: null }));
    return { ok: false, message: diagMessage(sortDiagnostics([...diagnostics, ...releasePost()])) };
  }

  if (verification.spawnError !== null) {
    return { ok: false, message: diagMessage(sortDiagnostics([{ code: "TASK_VERIFICATION_SPAWN_FAILED", category: "workflow" as const, severity: "error" as const, message: `Verification command could not be started: ${verification.spawnError}`, remediation: "Fix the command or the environment and retry.", path: null, line: null }, ...releasePost()])) };
  }
  if (verification.timedOut || verification.exitCode !== 0) {
    const code = verification.timedOut ? "TASK_VERIFICATION_TIMEOUT" : "TASK_VERIFICATION_FAILED";
    const messageText = verification.timedOut
      ? `Verification timed out after ${parsedConfig.config.workflow.verificationTimeoutMs} ms.`
      : `Verification exited with ${verification.exitCode ?? verification.signal}; the task was not closed.`;
    return { ok: false, message: diagMessage(sortDiagnostics([{ code, category: "workflow" as const, severity: "error" as const, message: messageText, remediation: "Fix the failing verification command and retry.", path: null, line: null }, ...releasePost()])) };
  }

  const targets = decision.mutations.map((m) => ({ path: m.path, content: m.content }));
  const targetPaths = new Set(targets.map((t) => t.path));
  const readOnlyPaths = before.value.inputs.map((i) => i.path).filter((p) => !targetPaths.has(p));
  const staged = stageTransaction(root, { command: "task done", targets, readOnlyPaths });
  if (!staged.ok) return { ok: false, message: diagMessage(sortDiagnostics([...staged.diagnostics, ...releasePost()])) };
  const applied = applyTransaction(root, staged.value);
  if (!applied.ok) return { ok: false, message: diagMessage(sortDiagnostics([...applied.diagnostics, ...releasePost()])) };
  const postRelease = releasePost();
  if (postRelease.length > 0) return { ok: false, message: diagMessage(sortDiagnostics(postRelease)) };

  return { ok: true, message: msg(["Dōgent task done", `Task: ${taskId}`, `Verification: ${verificationCommand}`, `Exit: ${verification.exitCode ?? 0}`, "Closed: yes"]) };
}

export async function runDeterministicTuiAction(
  command: "plan approve" | "plan start" | "task done",
  args: string[],
  cwd: string,
): Promise<TuiActionResult> {
  if (command === "plan approve") return runTuiPlanApprove(cwd, args[0]);
  if (command === "plan start") return runTuiPlanStart(cwd);
  return runTuiTaskDone(cwd, args[0]);
}
