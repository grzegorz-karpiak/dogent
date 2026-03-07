import { sortDiagnostics, type Diagnostic } from "../core/diagnostics.js";
import { parseApprovals } from "../core/parsers/approvals.js";
import { parseBacklog } from "../core/parsers/backlog.js";
import { parseActivePlan, type ParsedPlan } from "../core/parsers/plan.js";
import { computePlanApprovalHash } from "../core/plan-hash.js";
import { approvePlan, type WorkflowSnapshot } from "../core/state-machine.js";
import type {
  CommandContext,
  CommandHandlerResult,
  CommandRegistration,
} from "../cli.js";
import {
  APPROVALS_PATH,
  BACKLOG_PATH,
  CONFIG_PATH,
  LOCK_PATH,
  PLAN_PATH,
  backlogTextForCore,
  extractSectionText,
  installationFailure,
  openPlanSession,
  parsePlanArgs,
  planDiagnostic,
  releaseFailure,
  requirePlanConfirmation,
  runPlanTransaction,
  sessionRelease,
  type PlanRuntimeOptions,
} from "./plan-common.js";

const COMMAND = "plan approve";

export interface PlanApproveSummary {
  goal: string;
  acceptanceCriteriaCount: number;
  verificationCommand: string;
  expected: string;
  openQuestions: 0;
}

export interface PlanApproveData {
  [key: string]: unknown;
  taskId: string;
  planHash: string;
  approvedAt: string;
  alreadyApproved: boolean;
  summary: PlanApproveSummary;
}

export type CreatePlanApproveCommandOptions = PlanRuntimeOptions;

function emptySummary(): PlanApproveSummary {
  return {
    goal: "",
    acceptanceCriteriaCount: 0,
    verificationCommand: "",
    expected: "",
    openQuestions: 0,
  };
}

function emptyData(taskId: string): PlanApproveData {
  return {
    taskId,
    planHash: "",
    approvedAt: "",
    alreadyApproved: false,
    summary: emptySummary(),
  };
}

function summaryFor(
  plan: ParsedPlan | null,
  planSource: string | null,
): PlanApproveSummary {
  if (plan === null) return emptySummary();
  return {
    goal: planSource === null ? "" : extractSectionText(planSource, "Goal"),
    acceptanceCriteriaCount: plan.criteria.length,
    verificationCommand: plan.verification?.command ?? "",
    expected: plan.verification?.expected ?? "",
    openQuestions: 0,
  };
}

function taskDescription(backlogSource: string, taskId: string): string {
  const parsed = parseBacklog(backlogSource, { path: BACKLOG_PATH });
  const task = parsed.backlog?.tasks.find((item) => item.id === taskId);
  return task?.description ?? "";
}

function approvalMessage(
  context: CommandContext,
  data: PlanApproveData,
  description: string,
  timeoutMs: number | null,
): string {
  const lines = [
    "Dōgent plan approve",
    `Task: ${data.taskId}${description === "" ? "" : ` — ${description}`}`,
    `CWD: ${context.cwd}`,
    `Project root: ${context.project.root}`,
    `Goal: ${data.summary.goal}`,
    `Acceptance criteria: ${data.summary.acceptanceCriteriaCount}`,
    `Verification command: ${data.summary.verificationCommand}`,
    `Expected: ${data.summary.expected}`,
    `Timeout (ms): ${timeoutMs === null ? "unavailable" : String(timeoutMs)}`,
    "Open questions: none",
    `Plan hash: ${data.planHash}`,
    `ApprovedAt: ${data.approvedAt}`,
  ];
  return lines.join("\n");
}

function humanSummary(data: PlanApproveData): string {
  const lines = [
    "Dōgent plan approve",
    `Task: ${data.taskId}`,
    `Status: ${data.alreadyApproved ? "already approved" : "approved"}`,
    `Plan hash: ${data.planHash}`,
    `ApprovedAt: ${data.approvedAt}`,
    `Goal: ${data.summary.goal}`,
    `Acceptance criteria: ${data.summary.acceptanceCriteriaCount}`,
    `Verification command: ${data.summary.verificationCommand}`,
    `Expected: ${data.summary.expected}`,
    "Open questions: none",
  ];
  return `${lines.join("\n")}\n`;
}

export async function runPlanApprove(
  context: CommandContext,
  options: CreatePlanApproveCommandOptions = {},
): Promise<CommandHandlerResult<PlanApproveData>> {
  const parsed = parsePlanArgs(context.args, {
    taskId: "required",
    allowForce: false,
    command: COMMAND,
  });
  if (!parsed.ok) {
    return { status: "error", data: emptyData(""), diagnostics: parsed.diagnostics };
  }
  const taskId = parsed.value.taskId as string;
  const data = emptyData(taskId);

  const installation = installationFailure(context);
  if (installation !== null) {
    return { status: installation.status, data, diagnostics: installation.diagnostics };
  }

  const opened = openPlanSession(context.project.root, COMMAND, options);
  if (!opened.ok) {
    return releaseFailure(data, opened.diagnostics);
  }
  const session = opened.value;
  const fail = (
    status: "blocked" | "error",
    diagnostics: readonly Diagnostic[],
    current: PlanApproveData,
  ): CommandHandlerResult<PlanApproveData> => ({
    status,
    data: current,
    diagnostics: sessionRelease(session, diagnostics),
  });

  const { files, root } = session;
  const readDiagnostics = [
    ...files.plan.readDiagnostics,
    ...files.backlog.readDiagnostics,
    ...files.approvals.readDiagnostics,
  ];
  if (readDiagnostics.length > 0) {
    return fail("error", readDiagnostics, data);
  }

  if (files.plan.bytes !== null && files.plan.text === null) {
    return fail(
      "blocked",
      [
        planDiagnostic(
          "WORKFLOW_PLAN_INVALID",
          "workflow",
          "error",
          "docs/PLAN.md is not valid UTF-8 text.",
          "Restore docs/PLAN.md as valid UTF-8 or discard the damaged draft.",
          PLAN_PATH,
        ),
      ],
      data,
    );
  }
  if (files.backlog.bytes !== null && files.backlog.text === null) {
    return fail(
      "blocked",
      [
        planDiagnostic(
          "BACKLOG_INVALID_UTF8",
          "workflow",
          "error",
          "docs/BACKLOG.md is not valid UTF-8 text.",
          "Restore docs/BACKLOG.md as valid UTF-8.",
          BACKLOG_PATH,
        ),
      ],
      data,
    );
  }

  let approvalsText: string | null = null;
  if (files.approvals.bytes !== null) {
    const parsedApprovals = parseApprovals(files.approvals.bytes, {
      path: APPROVALS_PATH,
    });
    if (parsedApprovals.approvals === null) {
      return fail("blocked", parsedApprovals.diagnostics, data);
    }
    approvalsText = files.approvals.text;
  }

  const planText = files.plan.bytes === null ? null : files.plan.text;
  const backlogText = backlogTextForCore(files.backlog);
  const snapshot: WorkflowSnapshot = {
    activePlan: planText,
    backlog: backlogText,
    approvals: approvalsText,
    archives: files.archives,
  };

  const parsedPlan = planText === null
    ? null
    : parseActivePlan(planText, { path: PLAN_PATH }).plan;
  const alreadyApprovedCandidate =
    parsedPlan !== null &&
    parsedPlan.metadata.status === "approved" &&
    parsedPlan.metadata.task === taskId &&
    parsedPlan.metadata.approvedAt !== null;
  const nowMs = (options.now ?? Date.now)();
  const approvedAt = alreadyApprovedCandidate && parsedPlan.metadata.approvedAt !== null
    ? parsedPlan.metadata.approvedAt
    : new Date(nowMs).toISOString();

  data.summary = summaryFor(parsedPlan, planText);
  data.approvedAt = approvedAt;

  const decision = approvePlan(snapshot, taskId, approvedAt);
  if (!decision.ok) {
    return fail(
      "blocked",
      [...decision.diagnostics, ...decision.notes],
      data,
    );
  }

  let planHash = parsedPlan?.metadata.approvedHash ?? "";
  if (planHash === "") {
    const hashed = computePlanApprovalHash(planText ?? "", { path: PLAN_PATH });
    if (!hashed.ok) {
      return fail("blocked", hashed.diagnostics, data);
    }
    planHash = hashed.hash;
  }
  data.planHash = planHash;

  if (decision.mutations.length === 0) {
    data.alreadyApproved = true;
    const released = session.release();
    if (released.length > 0) {
      return releaseFailure(data, released);
    }
    return {
      status: "ok",
      data,
      diagnostics: [],
      human: humanSummary(data),
    };
  }

  data.alreadyApproved = false;
  const timeoutMs =
    context.project.install?.config.workflow.verificationTimeoutMs ?? null;
  const description = taskDescription(backlogText, taskId);
  const confirmation = await requirePlanConfirmation(
    context,
    options,
    approvalMessage(context, data, description, timeoutMs),
    parsed.value.yes,
  );
  if (!confirmation.ok) {
    return fail(confirmation.status, confirmation.diagnostics, data);
  }

  const targets = decision.mutations.map((mutation) => ({
    path: mutation.path,
    content: mutation.content,
  }));
  const targetPaths = new Set(targets.map((target) => target.path));
  const readOnlyPaths = [CONFIG_PATH, LOCK_PATH, BACKLOG_PATH].filter(
    (path) => !targetPaths.has(path),
  );

  const applied = runPlanTransaction(
    root,
    COMMAND,
    targets,
    readOnlyPaths,
    options,
  );
  if (!applied.ok) {
    return fail("error", applied.diagnostics, data);
  }
  const released = session.release();
  if (released.length > 0) {
    return releaseFailure(data, released);
  }
  return {
    status: "ok",
    data,
    diagnostics: [],
    human: humanSummary(data),
  };
}

export function createPlanApproveCommand(
  options: CreatePlanApproveCommandOptions = {},
): CommandRegistration {
  return {
    name: COMMAND,
    discovery: "installed",
    handler: (context) => runPlanApprove(context, options),
  };
}
