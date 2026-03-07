import { sortDiagnostics, type Diagnostic } from "../core/diagnostics.js";
import { parseApprovals } from "../core/parsers/approvals.js";
import { parseActivePlan } from "../core/parsers/plan.js";
import { revisePlan, type WorkflowSnapshot } from "../core/state-machine.js";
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
  installationFailure,
  noteCodes,
  openPlanSession,
  parsePlanArgs,
  planDiagnostic,
  releaseFailure,
  requirePlanConfirmation,
  runPlanTransaction,
  sessionRelease,
  type PlanRuntimeOptions,
} from "./plan-common.js";

const COMMAND = "plan revise";

export interface PlanReviseData {
  [key: string]: unknown;
  taskId: string;
  previousStatus: "draft" | "approved" | "in-progress" | null;
  newStatus: "draft" | null;
  approvalRecordRemoved: boolean;
  backlogReset: boolean;
  notes: string[];
}

export type CreatePlanReviseCommandOptions = PlanRuntimeOptions;

function emptyData(taskId: string): PlanReviseData {
  return {
    taskId,
    previousStatus: null,
    newStatus: null,
    approvalRecordRemoved: false,
    backlogReset: false,
    notes: [],
  };
}

function humanSummary(data: PlanReviseData): string {
  const lines = [
    "Dōgent plan revise",
    `Task: ${data.taskId}`,
    `Previous status: ${data.previousStatus ?? "none"}`,
    `New status: ${data.newStatus ?? "unchanged"}`,
    `Approval record removed: ${data.approvalRecordRemoved ? "yes" : "no"}`,
    `BACKLOG reset: ${data.backlogReset ? "yes" : "no"}`,
  ];
  if (data.notes.length > 0) lines.push(`Notes: ${data.notes.join(", ")}`);
  return `${lines.join("\n")}\n`;
}

function reviseMessage(
  context: CommandContext,
  data: PlanReviseData,
): string {
  const lines = [
    "Dōgent plan revise",
    `Task: ${data.taskId}`,
    `CWD: ${context.cwd}`,
    `Project root: ${context.project.root}`,
    `PLAN: ${PLAN_PATH} ${data.previousStatus ?? "none"} -> draft`,
    `Approvals: ${APPROVALS_PATH} matching record removed: ${
      data.approvalRecordRemoved ? "yes" : "no"
    }`,
    `BACKLOG: ${BACKLOG_PATH} reset [~] -> [ ]: ${data.backlogReset ? "yes" : "no"}`,
  ];
  if (data.notes.length > 0) lines.push(`Notes: ${data.notes.join(", ")}`);
  return lines.join("\n");
}

export async function runPlanRevise(
  context: CommandContext,
  options: CreatePlanReviseCommandOptions = {},
): Promise<CommandHandlerResult<PlanReviseData>> {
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
  const { files, root } = session;
  const fail = (
    status: "blocked" | "error",
    diagnostics: readonly Diagnostic[],
    current: PlanReviseData = data,
  ): CommandHandlerResult<PlanReviseData> => ({
    status,
    data: current,
    diagnostics: sessionRelease(session, diagnostics),
  });

  const hardReadDiagnostics = [
    ...files.plan.readDiagnostics,
    ...files.approvals.readDiagnostics,
  ];
  if (hardReadDiagnostics.length > 0) {
    return fail("error", hardReadDiagnostics);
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
    );
  }

  let approvalsText: string | null = null;
  if (files.approvals.bytes !== null) {
    const parsedApprovals = parseApprovals(files.approvals.bytes, {
      path: APPROVALS_PATH,
    });
    if (parsedApprovals.approvals === null) {
      return fail("blocked", parsedApprovals.diagnostics);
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
  data.previousStatus =
    parsedPlan !== null &&
    (parsedPlan.metadata.status === "draft" ||
      parsedPlan.metadata.status === "approved" ||
      parsedPlan.metadata.status === "in-progress")
      ? parsedPlan.metadata.status
      : null;

  const decision = revisePlan(snapshot, taskId);
  const notes = noteCodes(decision.notes);
  data.notes = notes;
  if (!decision.ok) {
    return fail("blocked", decision.diagnostics);
  }

  if (decision.mutations.length === 0) {
    data.newStatus = null;
    const released = session.release();
    if (released.length > 0) {
      return releaseFailure(data, released);
    }
    return {
      status: "ok",
      data,
      human: humanSummary(data),
    };
  }

  const planRewritten = decision.mutations.some(
    (mutation) => mutation.path === PLAN_PATH && mutation.content !== null,
  );
  const backlogReset = decision.mutations.some(
    (mutation) => mutation.path === BACKLOG_PATH,
  );
  const approvalRecordRemoved = decision.mutations.some(
    (mutation) => mutation.path === APPROVALS_PATH,
  );
  data.newStatus = planRewritten ? "draft" : null;
  data.backlogReset = backlogReset;
  data.approvalRecordRemoved = approvalRecordRemoved;

  const invalidatesApproval =
    planRewritten &&
    (data.previousStatus === "approved" ||
      data.previousStatus === "in-progress");
  if (invalidatesApproval || backlogReset) {
    const confirmation = await requirePlanConfirmation(
      context,
      options,
      reviseMessage(context, data),
      parsed.value.yes,
    );
    if (!confirmation.ok) {
      return fail(confirmation.status, confirmation.diagnostics);
    }
  }

  const targets = decision.mutations.map((mutation) => ({
    path: mutation.path,
    content: mutation.content,
  }));
  const targetPaths = new Set(targets.map((target) => target.path));
  const readOnlyPaths = [
    CONFIG_PATH,
    LOCK_PATH,
    ...(targetPaths.has(PLAN_PATH) ? [] : [PLAN_PATH]),
    ...(targetPaths.has(BACKLOG_PATH) ? [] : [BACKLOG_PATH]),
    ...(targetPaths.has(APPROVALS_PATH) ? [] : [APPROVALS_PATH]),
  ];

  const applied = runPlanTransaction(root, COMMAND, targets, readOnlyPaths, options);
  if (!applied.ok) {
    return fail("error", applied.diagnostics);
  }
  const released = session.release();
  if (released.length > 0) {
    return releaseFailure(data, released);
  }
  return {
    status: "ok",
    data,
    diagnostics: sortDiagnostics([]),
    human: humanSummary(data),
  };
}

export function createPlanReviseCommand(
  options: CreatePlanReviseCommandOptions = {},
): CommandRegistration {
  return {
    name: COMMAND,
    discovery: "installed",
    handler: (context) => runPlanRevise(context, options),
  };
}
