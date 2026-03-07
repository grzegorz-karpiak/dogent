import type { Diagnostic } from "../core/diagnostics.js";
import { parseApprovals } from "../core/parsers/approvals.js";
import { parseActivePlan } from "../core/parsers/plan.js";
import { startPlan, type WorkflowSnapshot } from "../core/state-machine.js";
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
  openPlanSession,
  parsePlanArgs,
  planDiagnostic,
  releaseFailure,
  runPlanTransaction,
  sessionRelease,
  type PlanRuntimeOptions,
} from "./plan-common.js";

const COMMAND = "plan start";

export interface PlanStartData {
  [key: string]: unknown;
  taskId: string;
  status: "in-progress";
  alreadyStarted: boolean;
}

export type CreatePlanStartCommandOptions = PlanRuntimeOptions;

function emptyData(taskId = ""): PlanStartData {
  return { taskId, status: "in-progress", alreadyStarted: false };
}

function humanSummary(data: PlanStartData): string {
  return [
    "Dōgent plan start",
    `Task: ${data.taskId}`,
    `Status: ${data.alreadyStarted ? "already in progress" : "in progress"}`,
  ].join("\n") + "\n";
}

export function runPlanStart(
  context: CommandContext,
  options: CreatePlanStartCommandOptions = {},
): CommandHandlerResult<PlanStartData> {
  const parsed = parsePlanArgs(context.args, {
    taskId: "forbidden",
    allowForce: false,
    command: COMMAND,
  });
  if (!parsed.ok) {
    return { status: "error", data: emptyData(), diagnostics: parsed.diagnostics };
  }

  const installation = installationFailure(context);
  if (installation !== null) {
    return {
      status: installation.status,
      data: emptyData(),
      diagnostics: installation.diagnostics,
    };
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
    current: PlanStartData = data,
  ): CommandHandlerResult<PlanStartData> => ({
    status,
    data: current,
    diagnostics: sessionRelease(session, diagnostics),
  });

  const readDiagnostics = [
    ...files.plan.readDiagnostics,
    ...files.backlog.readDiagnostics,
    ...files.approvals.readDiagnostics,
  ];
  if (readDiagnostics.length > 0) {
    return fail("error", readDiagnostics);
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
          "Restore docs/PLAN.md as valid UTF-8.",
          PLAN_PATH,
        ),
      ],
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
  const taskId = parsedPlan?.metadata.task ?? "";
  const current = emptyData(taskId);

  const decision = startPlan(snapshot, taskId);
  if (!decision.ok) {
    return fail("blocked", [...decision.diagnostics, ...decision.notes], current);
  }

  if (decision.mutations.length === 0) {
    current.alreadyStarted = true;
    const released = session.release();
    if (released.length > 0) {
      return releaseFailure(current, released);
    }
    return {
      status: "ok",
      data: current,
      diagnostics: [],
      human: humanSummary(current),
    };
  }

  current.alreadyStarted = false;
  const targets = decision.mutations.map((mutation) => ({
    path: mutation.path,
    content: mutation.content,
  }));
  const targetPaths = new Set(targets.map((target) => target.path));
  const readOnlyPaths = [CONFIG_PATH, LOCK_PATH, APPROVALS_PATH].filter(
    (path) => !targetPaths.has(path),
  );

  const applied = runPlanTransaction(root, COMMAND, targets, readOnlyPaths, options);
  if (!applied.ok) {
    return fail("error", applied.diagnostics, current);
  }
  const released = session.release();
  if (released.length > 0) {
    return releaseFailure(current, released);
  }
  return {
    status: "ok",
    data: current,
    diagnostics: [],
    human: humanSummary(current),
  };
}

export function createPlanStartCommand(
  options: CreatePlanStartCommandOptions = {},
): CommandRegistration {
  return {
    name: COMMAND,
    discovery: "installed",
    handler: (context) => runPlanStart(context, options),
  };
}
