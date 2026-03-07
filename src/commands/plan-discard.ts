import { sortDiagnostics, type Diagnostic } from "../core/diagnostics.js";
import { parseApprovals } from "../core/parsers/approvals.js";
import { parseActivePlan, type ParsedPlan } from "../core/parsers/plan.js";
import {
  discardPlan,
  type WorkflowSnapshot,
} from "../core/state-machine.js";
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
  allocatePlanBackupPath,
  backlogContext,
  backlogTextForCore,
  decodeLossy,
  installationFailure,
  noteCodes,
  openPlanSession,
  parsePlanArgs,
  planDiagnostic,
  planParseable,
  releaseFailure,
  requirePlanConfirmation,
  runPlanTransaction,
  sessionRelease,
  unparseablePlanForCore,
  type PlanRuntimeOptions,
  type RawProjectFile,
} from "./plan-common.js";

const COMMAND = "plan discard";

export interface PlanDiscardData {
  [key: string]: unknown;
  taskId: string;
  discarded: boolean;
  planRemoved: boolean;
  approvalRecordRemoved: boolean;
  approvalRecordsCleared: number;
  approvalsFileCreated: boolean;
  approvalsFileReset: boolean;
  forcedMalformedPlan: boolean;
  backlogStatus: "todo" | "in-progress" | "blocked" | "done" | null;
  backlogPosition:
    | "queue-head"
    | "later"
    | "completed"
    | "absent"
    | "no-queue-head"
    | "unavailable";
  notes: string[];
  backups: string[];
}

export type CreatePlanDiscardCommandOptions = PlanRuntimeOptions;

function emptyData(
  taskId: string,
  backlogStatus: PlanDiscardData["backlogStatus"] = null,
  backlogPosition: PlanDiscardData["backlogPosition"] = "unavailable",
): PlanDiscardData {
  return {
    taskId,
    discarded: false,
    planRemoved: false,
    approvalRecordRemoved: false,
    approvalRecordsCleared: 0,
    approvalsFileCreated: false,
    approvalsFileReset: false,
    forcedMalformedPlan: false,
    backlogStatus,
    backlogPosition,
    notes: [],
    backups: [],
  };
}

function humanSummary(data: PlanDiscardData): string {
  const lines = [
    "Dōgent plan discard",
    `Task: ${data.taskId}`,
    `PLAN removed: ${data.planRemoved ? "yes" : "no"}`,
    `Approval record removed: ${data.approvalRecordRemoved ? "yes" : "no"}`,
    `Approval records cleared: ${data.approvalRecordsCleared}`,
    `Approvals file created: ${data.approvalsFileCreated ? "yes" : "no"}`,
    `Approvals file reset: ${data.approvalsFileReset ? "yes" : "no"}`,
    `Forced malformed PLAN: ${data.forcedMalformedPlan ? "yes" : "no"}`,
    `BACKLOG status: ${data.backlogStatus ?? "unavailable"}`,
    `BACKLOG position: ${data.backlogPosition}`,
  ];
  if (data.notes.length > 0) lines.push(`Notes: ${data.notes.join(", ")}`);
  if (data.backups.length > 0) lines.push(`Backups: ${data.backups.join(", ")}`);
  return `${lines.join("\n")}\n`;
}

function planMetadataForDisplay(
  plan: RawProjectFile,
  parsed: ParsedPlan | null,
): { task: string; status: string } {
  if (parsed !== null) {
    return { task: parsed.metadata.task, status: parsed.metadata.status };
  }
  return { task: "unverifiable", status: "unverifiable" };
}

function discardMessage(
  context: CommandContext,
  args: { force: boolean },
  data: PlanDiscardData,
  planDisplay: { task: string; status: string },
  planRemoved: boolean,
  backups: readonly string[],
): string {
  const lines = [
    "Dōgent plan discard",
    `Task: ${data.taskId}`,
    `CWD: ${context.cwd}`,
    `Project root: ${context.project.root}`,
    `Mode: ${args.force ? "force" : "normal"}`,
    `PLAN removed: ${planRemoved ? "yes" : "no"} (task: ${planDisplay.task}, status: ${planDisplay.status})`,
    `Approval records cleared: ${data.approvalRecordsCleared}`,
    `Approval record removed: ${data.approvalRecordRemoved ? "yes" : "no"}`,
    `Approvals file created: ${data.approvalsFileCreated ? "yes" : "no"}`,
    `Approvals file reset: ${data.approvalsFileReset ? "yes" : "no"}`,
    `Planned backups: ${backups.length === 0 ? "none" : backups.join(", ")}`,
  ];
  if (data.notes.length > 0) lines.push(`Notes: ${data.notes.join(", ")}`);
  return lines.join("\n");
}

export async function runPlanDiscard(
  context: CommandContext,
  options: CreatePlanDiscardCommandOptions = {},
): Promise<CommandHandlerResult<PlanDiscardData>> {
  const parsed = parsePlanArgs(context.args, {
    taskId: "required",
    allowForce: true,
    command: COMMAND,
  });
  if (!parsed.ok) {
    return { status: "error", data: emptyData(""), diagnostics: parsed.diagnostics };
  }
  const taskId = parsed.value.taskId as string;
  const force = parsed.value.force;
  const initial = emptyData(taskId);

  const installation = installationFailure(context);
  if (installation !== null) {
    return {
      status: installation.status,
      data: initial,
      diagnostics: installation.diagnostics,
    };
  }

  const opened = openPlanSession(context.project.root, COMMAND, options);
  if (!opened.ok) {
    return releaseFailure(initial, opened.diagnostics);
  }
  const session = opened.value;
  const { files, root } = session;
  const fail = (
    status: "blocked" | "error",
    diagnostics: readonly Diagnostic[],
    current: PlanDiscardData,
  ): CommandHandlerResult<PlanDiscardData> => ({
    status,
    data: current,
    diagnostics: sessionRelease(session, diagnostics),
  });

  const hardReadDiagnostics = [
    ...files.plan.readDiagnostics,
    ...files.approvals.readDiagnostics,
  ];
  if (hardReadDiagnostics.length > 0) {
    return fail("error", hardReadDiagnostics, initial);
  }

  let planTextForCore: string | null;
  if (files.plan.bytes === null) {
    planTextForCore = null;
  } else if (files.plan.text !== null) {
    planTextForCore = files.plan.text;
  } else if (!force) {
    return fail(
      "blocked",
      [
        planDiagnostic(
          "WORKFLOW_PLAN_INVALID",
          "workflow",
          "error",
          "docs/PLAN.md is not valid UTF-8 text; normal discard fails closed.",
          "Use plan discard --force after reviewing the damaged PLAN, or restore the file.",
          PLAN_PATH,
        ),
      ],
      initial,
    );
  } else {
    planTextForCore = unparseablePlanForCore(files.plan);
  }

  let approvalsTextForCore: string | null = null;
  let approvalsParseable = false;
  let approvalsRecordCount = 0;
  if (files.approvals.bytes !== null) {
    const parsedApprovals = parseApprovals(files.approvals.bytes, {
      path: APPROVALS_PATH,
    });
    if (parsedApprovals.approvals !== null) {
      approvalsParseable = true;
      approvalsRecordCount = parsedApprovals.approvals.approvals.length;
      approvalsTextForCore = files.approvals.text;
    } else if (!force) {
      return fail("blocked", parsedApprovals.diagnostics, initial);
    } else {
      approvalsTextForCore = decodeLossy(files.approvals.bytes);
    }
  }

  const backlogText = backlogTextForCore(files.backlog);
  const backlog = backlogContext(backlogText, taskId);
  const base = emptyData(
    taskId,
    backlog.context.backlogStatus,
    backlog.context.backlogPosition,
  );

  const snapshot: WorkflowSnapshot = {
    activePlan: planTextForCore,
    backlog: backlogText,
    approvals: approvalsTextForCore,
    archives: [],
  };
  const decision = discardPlan(snapshot, taskId, { force });
  base.notes = noteCodes(decision.notes);
  if (!decision.ok) {
    return fail("blocked", decision.diagnostics, base);
  }
  if (decision.mutations.length === 0) {
    const released = session.release();
    if (released.length > 0) {
      return releaseFailure(base, released);
    }
    return { status: "ok", data: base, human: humanSummary(base) };
  }

  const planMutation = decision.mutations.find(
    (mutation) => mutation.path === PLAN_PATH && mutation.content === null,
  );
  const approvalsMutation = decision.mutations.find(
    (mutation) => mutation.path === APPROVALS_PATH && mutation.content !== null,
  );
  const planRemoved = planMutation !== undefined;
  const parsedPlan = files.plan.text === null
    ? null
    : parseActivePlan(files.plan.text, { path: PLAN_PATH }).plan;
  const planWasParseable = planParseable(files.plan);
  const planDisplay = planMetadataForDisplay(files.plan, parsedPlan);

  const wholeMapReset =
    force &&
    approvalsMutation !== undefined &&
    (planRemoved || !approvalsParseable);
  const approvalRecordsCleared =
    wholeMapReset && approvalsParseable ? approvalsRecordCount : 0;
  const approvalRecordRemoved =
    approvalsMutation !== undefined &&
    !(force && planRemoved) &&
    !(force && !planRemoved && !approvalsParseable);
  const approvalsFileCreated =
    approvalsMutation !== undefined && files.approvals.bytes === null;
  const approvalsFileReset =
    wholeMapReset && files.approvals.bytes !== null;
  const forcedMalformedPlan = force && planRemoved && !planWasParseable;

  const proposed: PlanDiscardData = {
    ...base,
    discarded: planRemoved,
    planRemoved,
    approvalRecordRemoved,
    approvalRecordsCleared,
    approvalsFileCreated,
    approvalsFileReset,
    forcedMalformedPlan,
  };

  const backups: Array<{ path: string; bytes: Buffer }> = [];
  const backupPlan = (): Diagnostic[] | null => {
    if (!planRemoved || files.plan.bytes === null) return null;
    const allocated = allocatePlanBackupPath(root, PLAN_PATH, options);
    if (!allocated.ok) return allocated.diagnostics;
    backups.push({ path: allocated.value, bytes: files.plan.bytes });
    return null;
  };
  const planBackupError = backupPlan();
  if (planBackupError !== null) {
    return fail("error", planBackupError, base);
  }
  if (
    force &&
    approvalsMutation !== undefined &&
    files.approvals.bytes !== null &&
    (planRemoved || !approvalsParseable)
  ) {
    const allocated = allocatePlanBackupPath(root, APPROVALS_PATH, options);
    if (!allocated.ok) {
      return fail("error", allocated.diagnostics, base);
    }
    backups.push({ path: allocated.value, bytes: files.approvals.bytes });
  }

  const backupPaths = backups.map((backup) => backup.path).sort();
  const confirmation = await requirePlanConfirmation(
    context,
    options,
    discardMessage(
      context,
      { force },
      proposed,
      planDisplay,
      planRemoved,
      backupPaths,
    ),
    parsed.value.yes,
  );
  if (!confirmation.ok) {
    return fail(confirmation.status, confirmation.diagnostics, base);
  }

  const targets = [
    ...backups.map((backup) => ({
      path: backup.path,
      content: backup.bytes as Uint8Array,
    })),
    ...decision.mutations.map((mutation) => ({
      path: mutation.path,
      content: mutation.content,
    })),
  ];
  const targetPaths = new Set(targets.map((target) => target.path));
  const readOnlyPaths = [
    CONFIG_PATH,
    LOCK_PATH,
    BACKLOG_PATH,
    ...(targetPaths.has(PLAN_PATH) ? [] : [PLAN_PATH]),
    ...(targetPaths.has(APPROVALS_PATH) ? [] : [APPROVALS_PATH]),
  ];

  const applied = runPlanTransaction(root, COMMAND, targets, readOnlyPaths, options);
  if (!applied.ok) {
    return fail("error", applied.diagnostics, base);
  }

  proposed.backups = backupPaths;
  const released = session.release();
  if (released.length > 0) {
    return releaseFailure(proposed, released);
  }
  return {
    status: "ok",
    data: proposed,
    diagnostics: sortDiagnostics([]),
    human: humanSummary(proposed),
  };
}

export function createPlanDiscardCommand(
  options: CreatePlanDiscardCommandOptions = {},
): CommandRegistration {
  return {
    name: COMMAND,
    discovery: "installed",
    handler: (context) => runPlanDiscard(context, options),
  };
}
