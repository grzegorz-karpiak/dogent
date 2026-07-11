import type { Diagnostic } from "../core/diagnostics.js";
import { sortDiagnostics } from "../core/diagnostics.js";
import { parseActivePlan } from "../core/parsers/plan.js";
import { completeTask, type WorkflowSnapshot } from "../core/state-machine.js";
import type {
  CommandContext,
  CommandHandlerResult,
  CommandRegistration,
} from "../cli.js";
import { usageDiagnostic } from "../cli/response.js";
import { acquireCliLock, releaseCliLock, type CliLockHandle } from "../io/lock.js";
import {
  captureIntegritySnapshot,
  compareIntegritySnapshots,
} from "../io/project-snapshot.js";
import {
  runShellCommand,
  type ShellCommandOptions,
  type ShellCommandResult,
} from "../io/shell.js";
import { inspectPendingTransactions } from "../io/transaction.js";
import {
  APPROVALS_PATH,
  BACKLOG_PATH,
  CONFIG_PATH,
  LOCK_PATH,
  PLAN_PATH,
  backlogTextForCore,
  installationFailure,
  openPlanSession,
  planDiagnostic,
  releaseFailure,
  requirePlanConfirmation,
  runPlanTransaction,
  sessionRelease,
  type PlanRuntimeOptions,
} from "./plan-common.js";

const COMMAND = "task done";
export const TASK_DONE_VERIFICATION_ENV = "DOGENT_TASK_DONE_VERIFICATION";
const TASK_ID = /^[A-Za-z][A-Za-z0-9_-]*$/;
const GIT_TIMEOUT_MS = 10_000;
const GIT_MAX_BYTES = 64 * 1024;
const GIT_DISPLAY_LIMIT = 4_000;

export type ShellRunner = (options: ShellCommandOptions) => Promise<ShellCommandResult>;

export interface TaskDoneRuntimeOptions extends PlanRuntimeOptions {
  platform?: NodeJS.Platform;
  shell?: ShellRunner;
  /** Text-mode progress only; JSON mode never installs it. */
  progress?: (text: string) => void;
  progressIntervalMs?: number;
}

export interface TaskDoneVerificationData {
  command: string;
  cwd: string;
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  terminationConfirmed: boolean | null;
  stdout: string;
  stderr: string;
  outputTruncated: boolean;
}

export interface TaskDoneData {
  [key: string]: unknown;
  taskId: string;
  verification: TaskDoneVerificationData;
  snapshot: { unchanged: boolean; changedPaths: string[] };
  closed: boolean;
}

export type CreateTaskDoneCommandOptions = TaskDoneRuntimeOptions;

function emptyVerification(): TaskDoneVerificationData {
  return {
    command: "",
    cwd: "",
    exitCode: null,
    signal: null,
    timedOut: false,
    terminationConfirmed: null,
    stdout: "",
    stderr: "",
    outputTruncated: false,
  };
}

function emptyData(taskId = ""): TaskDoneData {
  return {
    taskId,
    verification: emptyVerification(),
    snapshot: { unchanged: true, changedPaths: [] },
    closed: false,
  };
}

function verificationData(result: ShellCommandResult): TaskDoneVerificationData {
  return {
    command: result.command,
    cwd: result.cwd,
    exitCode: result.exitCode,
    signal: result.signal,
    timedOut: result.timedOut,
    terminationConfirmed: result.terminationConfirmed,
    stdout: result.stdout,
    stderr: result.stderr,
    outputTruncated: result.outputTruncated,
  };
}

function humanSummary(data: TaskDoneData): string {
  const verification = data.verification;
  return [
    "Dōgent task done",
    `Task: ${data.taskId}`,
    `Verification: ${verification.command === "" ? "not run" : verification.command}`,
    `Exit: ${verification.timedOut ? "timeout" : (verification.exitCode ?? verification.signal ?? "n/a")}`,
    `Snapshot: ${data.snapshot.unchanged ? "unchanged" : `changed (${data.snapshot.changedPaths.join(", ")})`}`,
    `Closed: ${data.closed ? "yes" : "no"}`,
  ].join("\n") + "\n";
}

interface TaskDoneArgs {
  taskId: string | null;
  yes: boolean;
}

type TaskDoneArgResult =
  | { ok: true; value: TaskDoneArgs }
  | { ok: false; diagnostics: Diagnostic[] };

function parseTaskDoneArgs(args: readonly string[]): TaskDoneArgResult {
  let taskId: string | null = null;
  let yes = false;
  for (const arg of args) {
    if (arg === "--yes") {
      yes = true;
      continue;
    }
    if (arg.startsWith("-")) {
      return {
        ok: false,
        diagnostics: [
          usageDiagnostic(
            "USAGE_UNKNOWN_FLAG",
            `Unknown flag '${arg}' for ${COMMAND}.`,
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
            `Unexpected extra argument '${arg}' for ${COMMAND}.`,
            "Pass at most one <task-id> argument.",
          ),
        ],
      };
    }
    taskId = arg;
  }
  if (taskId !== null && !TASK_ID.test(taskId)) {
    return {
      ok: false,
      diagnostics: [
        usageDiagnostic(
          "USAGE_INVALID_ARGUMENT",
          `Invalid task ID '${taskId}' for ${COMMAND}.`,
          "Use a task ID matching [A-Za-z][A-Za-z0-9_-]*.",
        ),
      ],
    };
  }
  return { ok: true, value: { taskId, yes } };
}

function truncateForDisplay(text: string): string {
  if (text.length <= GIT_DISPLAY_LIMIT) return text;
  return `${text.slice(0, GIT_DISPLAY_LIMIT)}\n[output truncated]`;
}

async function gitReviewSummary(
  root: string,
  options: TaskDoneRuntimeOptions,
): Promise<string> {
  const shell = options.shell ?? runShellCommand;
  const sections: string[] = [
    "Git review summary (read-only; not a content snapshot):",
  ];
  for (const command of [
    "git status --short",
    "git diff --stat",
    "git diff --cached --stat",
  ]) {
    const result = await shell({
      command,
      cwd: root,
      timeoutMs: GIT_TIMEOUT_MS,
      maxOutputBytes: GIT_MAX_BYTES,
      ...(options.platform === undefined ? {} : { platform: options.platform }),
    });
    if (result.spawnError !== null || result.exitCode !== 0) {
      sections.push(`${command}: unavailable`);
      continue;
    }
    const output = result.stdout.trimEnd();
    sections.push(`${command}:\n${output === "" ? "(no changes)" : truncateForDisplay(output)}`);
  }
  sections.push(
    "Lines starting with '??' are untracked files. Review the current diff before closing.",
  );
  return sections.join("\n");
}

function buildConfirmationMessage(
  root: string,
  taskId: string,
  verificationCommand: string,
  expected: string,
  timeoutMs: number,
  gitSummary: string,
): string {
  return [
    `Task: ${taskId}`,
    `Verification command: ${verificationCommand}`,
    `Working directory: ${root}`,
    `Expected: ${expected}`,
    `Timeout: ${timeoutMs} ms`,
    "",
    gitSummary,
    "",
    "Risk: the verification command runs with your environment and may have side effects;",
    "task done rechecks workflow-control inputs but does not prove the reviewed diff is unchanged.",
    "Close this task?",
  ].join("\n");
}

export async function runTaskDone(
  context: CommandContext,
  options: TaskDoneRuntimeOptions = {},
): Promise<CommandHandlerResult<TaskDoneData>> {
  const parsed = parseTaskDoneArgs(context.args);
  if (!parsed.ok) {
    return { status: "error", data: emptyData(), diagnostics: parsed.diagnostics };
  }
  if (process.env[TASK_DONE_VERIFICATION_ENV] === context.project.root) {
    return {
      status: "blocked",
      data: emptyData(parsed.value.taskId ?? ""),
      diagnostics: [
        planDiagnostic(
          "TASK_DONE_RECURSION",
          "workflow",
          "error",
          "task done cannot run inside its own verification command.",
          "Revise the PLAN so the Verification command does not invoke 'dogent task done'.",
          PLAN_PATH,
        ),
      ],
    };
  }

  const installation = installationFailure(context);
  if (installation !== null) {
    return {
      status: installation.status,
      data: emptyData(),
      diagnostics: installation.diagnostics,
    };
  }
  const install = context.project.install;
  if (install === null) {
    return releaseFailure(emptyData(), [
      planDiagnostic(
        "TASK_INSTALLATION_INVALID",
        "installation",
        "error",
        "No valid Dōgent installation was found.",
        "Restore a valid installation or run dogent doctor for guidance.",
        null,
      ),
    ]);
  }

  const opened = openPlanSession(context.project.root, COMMAND, options);
  if (!opened.ok) {
    return releaseFailure(emptyData(), opened.diagnostics);
  }
  const session = opened.value;
  const { files, root } = session;
  const data = emptyData();

  const fail = (
    status: "blocked" | "error",
    diagnostics: readonly Diagnostic[],
    current: TaskDoneData = data,
  ): CommandHandlerResult<TaskDoneData> => ({
    status,
    data: current,
    diagnostics: sessionRelease(session, diagnostics),
  });

  const readDiagnostics = [
    ...files.plan.readDiagnostics,
    ...files.backlog.readDiagnostics,
    ...files.approvals.readDiagnostics,
  ];
  if (readDiagnostics.length > 0) return fail("error", readDiagnostics);

  if (files.plan.bytes !== null && files.plan.text === null) {
    return fail("blocked", [
      planDiagnostic(
        "WORKFLOW_PLAN_INVALID",
        "workflow",
        "error",
        "docs/PLAN.md is not valid UTF-8 text.",
        "Restore docs/PLAN.md as valid UTF-8.",
        PLAN_PATH,
      ),
    ]);
  }
  if (files.backlog.bytes !== null && files.backlog.text === null) {
    return fail("blocked", [
      planDiagnostic(
        "BACKLOG_INVALID_UTF8",
        "workflow",
        "error",
        "docs/BACKLOG.md is not valid UTF-8 text.",
        "Restore docs/BACKLOG.md as valid UTF-8.",
        BACKLOG_PATH,
      ),
    ]);
  }
  if (files.approvals.bytes !== null && files.approvals.text === null) {
    return fail("blocked", [
      planDiagnostic(
        "APPROVALS_INVALID_UTF8",
        "workflow",
        "error",
        ".dogent/approvals.json is not valid UTF-8 text.",
        "Restore the approvals file as valid UTF-8 JSON.",
        APPROVALS_PATH,
      ),
    ]);
  }

  const planText = files.plan.bytes === null ? null : files.plan.text;
  const backlogText = backlogTextForCore(files.backlog);
  const approvalsText = files.approvals.text;
  const snapshot: WorkflowSnapshot = {
    activePlan: planText,
    backlog: backlogText,
    approvals: approvalsText,
    archives: files.archives,
  };

  const parsedPlan = planText === null
    ? null
    : parseActivePlan(planText, { path: PLAN_PATH }).plan;
  const taskId = parsed.value.taskId ?? parsedPlan?.metadata.task ?? "";
  data.taskId = taskId;

  const completedAt = new Date(options.now?.() ?? Date.now()).toISOString();
  const decision = completeTask(snapshot, taskId, completedAt);
  if (!decision.ok) {
    return fail("blocked", [...decision.diagnostics, ...decision.notes], data);
  }
  const verificationCommand = parsedPlan?.verification?.command ?? "";
  const verificationExpected = parsedPlan?.verification?.expected ?? "";
  if (parsedPlan === null || verificationCommand === "") {
    return fail("blocked", [
      planDiagnostic(
        "WORKFLOW_VERIFICATION_MISSING",
        "workflow",
        "error",
        "The active PLAN has no verification command.",
        "Revise the PLAN with an exact Verification command before closing the task.",
        PLAN_PATH,
      ),
    ]);
  }

  const before = captureIntegritySnapshot(root, install.config, install.lock);
  if (!before.ok) return fail("error", before.diagnostics);

  const gitSummary = await gitReviewSummary(root, options);
  const confirmation = await requirePlanConfirmation(
    context,
    options,
    buildConfirmationMessage(
      root,
      taskId,
      verificationCommand,
      verificationExpected,
      install.config.workflow.verificationTimeoutMs,
      gitSummary,
    ),
    parsed.value.yes,
  );
  if (!confirmation.ok) return fail(confirmation.status, confirmation.diagnostics);

  const released = session.release();
  if (released.length > 0) {
    return { status: "error", data, diagnostics: sortDiagnostics(released) };
  }

  const shell = options.shell ?? runShellCommand;
  const progress = context.json
    ? undefined
    : (options.progress ??
      ((text: string) => {
        process.stderr.write(`${text}\n`);
      }));
  progress?.(`Verification running: ${verificationCommand}`);
  const verification = await shell({
    command: verificationCommand,
    cwd: root,
    timeoutMs: install.config.workflow.verificationTimeoutMs,
    env: { ...process.env, [TASK_DONE_VERIFICATION_ENV]: root },
    ...(options.platform === undefined ? {} : { platform: options.platform }),
    ...(progress === undefined
      ? {}
      : {
          onProgress: (elapsedMs: number) => {
            progress(
              `Verification running: ${verificationCommand} (${Math.floor(elapsedMs / 1000)}s)`,
            );
          },
          ...(options.progressIntervalMs === undefined
            ? {}
            : { progressIntervalMs: options.progressIntervalMs }),
        }),
  });
  data.verification = verificationData(verification);

  // Post-verification: reacquire the lock but never auto-recover. Evidence the
  // verification command left behind must stay for an explicit `recover`.
  const reacquired = acquireCliLock(root, {
    command: `${COMMAND} (post-verification)`,
    ...(options.now === undefined ? {} : { now: options.now }),
  });
  if (!reacquired.ok) {
    return { status: "error", data, diagnostics: reacquired.diagnostics };
  }
  const postLock: CliLockHandle = reacquired.value;
  const releasePost = (): Diagnostic[] => {
    const result = releaseCliLock(root, postLock);
    return result.ok ? [] : result.diagnostics;
  };

  const pending = inspectPendingTransactions(root);
  if (!pending.ok || pending.value.pending) {
    const diagnostics = pending.ok
      ? [
          planDiagnostic(
            "TASK_PENDING_TRANSACTION",
            "recovery",
            "error",
            "A pending transaction or lock appeared during verification; the task was not closed.",
            "Inspect the evidence under .dogent/transactions/ and run dogent recover.",
            ".dogent/transactions",
          ),
        ]
      : pending.diagnostics;
    return {
      status: "error",
      data,
      diagnostics: sortDiagnostics([...diagnostics, ...releasePost()]),
    };
  }

  const after = captureIntegritySnapshot(root, install.config, install.lock);
  if (!after.ok) {
    return {
      status: "error",
      data,
      diagnostics: sortDiagnostics([...after.diagnostics, ...releasePost()]),
    };
  }
  const comparison = compareIntegritySnapshots(before.value, after.value);
  data.snapshot = { unchanged: comparison.unchanged, changedPaths: comparison.changedPaths };

  if (!comparison.unchanged) {
    const diagnostics = comparison.changedPaths.map((path) =>
      planDiagnostic(
        "TASK_SNAPSHOT_CHANGED",
        "workflow",
        "error",
        `Workflow input '${path}' changed while the verification command ran.`,
        "Review the change; the task was not closed and no automatic rollback was performed.",
        path,
      ),
    );
    return {
      status: "blocked",
      data,
      diagnostics: sortDiagnostics([...diagnostics, ...releasePost()]),
    };
  }

  if (verification.spawnError !== null) {
    return {
      status: "error",
      data,
      diagnostics: sortDiagnostics([
        planDiagnostic(
          "TASK_VERIFICATION_SPAWN_FAILED",
          "workflow",
          "error",
          `Verification command could not be started: ${verification.spawnError}`,
          "Fix the command or the environment and retry.",
          null,
        ),
        ...releasePost(),
      ]),
    };
  }

  if (verification.timedOut || verification.exitCode !== 0) {
    return {
      status: "blocked",
      data,
      diagnostics: sortDiagnostics([
        planDiagnostic(
          verification.timedOut ? "TASK_VERIFICATION_TIMEOUT" : "TASK_VERIFICATION_FAILED",
          "workflow",
          "error",
          verification.timedOut
            ? `Verification timed out after ${install.config.workflow.verificationTimeoutMs} ms; termination confirmed: ${String(verification.terminationConfirmed)}.`
            : `Verification exited with ${verification.exitCode ?? verification.signal}; the task was not closed.`,
          "Fix the failing verification command and retry.",
          null,
        ),
        ...releasePost(),
      ]),
    };
  }

  const targets = decision.mutations.map((mutation) => ({
    path: mutation.path,
    content: mutation.content,
  }));
  const targetPaths = new Set(targets.map((target) => target.path));
  const readOnlyPaths = before.value.inputs
    .map((input) => input.path)
    .filter((path) => !targetPaths.has(path));
  const applied = runPlanTransaction(root, COMMAND, targets, readOnlyPaths, options);
  if (!applied.ok) {
    return {
      status: "error",
      data,
      diagnostics: sortDiagnostics([...applied.diagnostics, ...releasePost()]),
    };
  }
  const postRelease = releasePost();
  if (postRelease.length > 0) {
    return { status: "error", data, diagnostics: sortDiagnostics(postRelease) };
  }

  data.closed = true;
  return {
    status: "ok",
    data,
    diagnostics: [],
    human: humanSummary(data),
  };
}

export function createTaskDoneCommand(
  options: CreateTaskDoneCommandOptions = {},
): CommandRegistration {
  return {
    name: COMMAND,
    discovery: "installed",
    handler: (context) => runTaskDone(context, options),
  };
}
