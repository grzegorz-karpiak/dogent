import type { Diagnostic, DiagnosticSeverity } from "./diagnostics.js";
import { sortDiagnostics } from "./diagnostics.js";
import type { ApprovalRecord, ApprovalsDocument } from "./parsers/approvals.js";
import { parseApprovals } from "./parsers/approvals.js";
import {
  parseArchiveDirectory,
  parseArchivedPlan,
  validateArchives,
  type ArchiveEntry,
  type ArchivedPlanFile,
} from "./parsers/archive.js";
import {
  parseBacklog,
  type BacklogTask,
  type BacklogTaskStatus,
  type ParsedBacklog,
} from "./parsers/backlog.js";
import {
  parseActivePlan,
  type ParsedPlan,
} from "./parsers/plan.js";
import { parseRoadmap, type RoadmapStatus } from "./parsers/roadmap.js";
import { computePlanApprovalHash } from "./plan-hash.js";
import {
  CANONICAL_EMPTY_APPROVALS,
  serializeApprovals,
} from "./serializers/approvals.js";
import {
  serializeApprovedPlan,
  serializeArchivedPlan,
  serializeBacklogStageStarter,
  serializeBacklogTaskStatus,
  serializeInProgressPlan,
  serializeRevisedPlan,
  serializeRoadmapStageStatus,
} from "./serializers/workflow.js";

export const DEFAULT_WORKFLOW_PATHS = {
  plan: "docs/PLAN.md",
  backlog: "docs/BACKLOG.md",
  approvals: ".dogent/approvals.json",
  archiveDir: "docs/plans",
} as const;

export interface WorkflowPaths {
  plan?: string;
  backlog?: string;
  approvals?: string;
  archiveDir?: string;
}

export interface WorkflowSnapshot {
  /** Raw active `docs/PLAN.md` bytes, or null when absent. */
  activePlan: string | null;
  /** Raw `docs/BACKLOG.md` bytes. */
  backlog: string;
  /** Raw `.dogent/approvals.json` bytes, or null when absent. */
  approvals: string | null;
  /** Direct entries of the flat `docs/plans/` directory. */
  archives: readonly ArchiveEntry[];
}

export type ActivePlanStatus =
  | "none"
  | "draft"
  | "approved"
  | "in-progress"
  | "invalid";

export interface WorkflowState {
  planStatus: ActivePlanStatus;
  plan: ParsedPlan | null;
  backlog: ParsedBacklog | null;
  approvals: ApprovalsDocument | null;
  archives: ArchivedPlanFile[];
  queueHead: BacklogTask | null;
  /** True when no error-severity diagnostic was produced. */
  valid: boolean;
  diagnostics: Diagnostic[];
}

export interface WorkflowMutation {
  path: string;
  /** New canonical bytes, or null when the file must be removed. */
  content: string | null;
}

export interface WorkflowTransitionResult {
  ok: boolean;
  changed: boolean;
  diagnostics: Diagnostic[];
  notes: Diagnostic[];
  mutations: WorkflowMutation[];
}

export interface DiscardOptions {
  force?: boolean;
  paths?: WorkflowPaths;
}

export const WORKFLOW_STATE_DIAGNOSTIC_CODES = [
  "WORKFLOW_PLAN_MISSING",
  "WORKFLOW_PLAN_INVALID",
  "WORKFLOW_PLAN_TASK_MISMATCH",
  "WORKFLOW_PLAN_NOT_DRAFT",
  "WORKFLOW_PLAN_NOT_APPROVED",
  "WORKFLOW_PLAN_NOT_IN_PROGRESS",
  "WORKFLOW_OPEN_QUESTIONS",
  "WORKFLOW_VERIFICATION_COMMAND_MISMATCH",
  "WORKFLOW_TASK_NOT_QUEUE_HEAD",
  "WORKFLOW_TASK_STATUS",
  "WORKFLOW_APPROVALS_MISSING",
  "WORKFLOW_APPROVAL_MISSING",
  "WORKFLOW_APPROVAL_MISMATCH",
  "WORKFLOW_APPROVAL_ORPHAN",
  "WORKFLOW_ARCHIVE_EXISTS",
  "WORKFLOW_TIMESTAMP_INVALID",
  "WORKFLOW_NOT_FOUND",
] as const;

export type WorkflowStateDiagnosticCode =
  (typeof WORKFLOW_STATE_DIAGNOSTIC_CODES)[number];

const ZERO_HASH = "0".repeat(64);

function resolvePaths(paths: WorkflowPaths = {}) {
  return {
    plan: paths.plan ?? DEFAULT_WORKFLOW_PATHS.plan,
    backlog: paths.backlog ?? DEFAULT_WORKFLOW_PATHS.backlog,
    approvals: paths.approvals ?? DEFAULT_WORKFLOW_PATHS.approvals,
    archiveDir: paths.archiveDir ?? DEFAULT_WORKFLOW_PATHS.archiveDir,
  };
}

function makeDiagnostic(
  code: string,
  message: string,
  remediation: string,
  path: string | null,
  line: number | null = null,
  severity: DiagnosticSeverity = "error",
): Diagnostic {
  return {
    code,
    category: "workflow",
    severity,
    message,
    remediation,
    path,
    line,
  };
}

function errorsOf(diagnostics: readonly Diagnostic[]): Diagnostic[] {
  return diagnostics.filter((item) => item.severity === "error");
}

function warningsOf(diagnostics: readonly Diagnostic[]): Diagnostic[] {
  return diagnostics.filter((item) => item.severity !== "error");
}

function refusal(
  diagnostics: readonly Diagnostic[],
  notes: readonly Diagnostic[] = [],
): WorkflowTransitionResult {
  return {
    ok: false,
    changed: false,
    diagnostics: sortDiagnostics(diagnostics),
    notes: sortDiagnostics(notes),
    mutations: [],
  };
}

function success(
  mutations: readonly WorkflowMutation[],
  notes: readonly Diagnostic[] = [],
): WorkflowTransitionResult {
  return {
    ok: true,
    changed: mutations.length > 0,
    diagnostics: [],
    notes: sortDiagnostics(notes),
    mutations: [...mutations],
  };
}

function approvalMap(document: ApprovalsDocument): Map<string, ApprovalRecord> {
  return new Map(document.approvals.map((record) => [record.taskId, record]));
}

function withoutApproval(
  document: ApprovalsDocument,
  taskId: string,
): { document: ApprovalsDocument; removed: boolean } {
  const approvals = document.approvals.filter(
    (record) => record.taskId !== taskId,
  );
  return {
    document: { version: 1, approvals },
    removed: approvals.length !== document.approvals.length,
  };
}

function timestampDiagnostic(value: string, path: string): Diagnostic | null {
  if (value.trim() !== value || value.length === 0) {
    return makeDiagnostic(
      "WORKFLOW_TIMESTAMP_INVALID",
      `timestamp '${value}' is not a valid RFC 3339 date-time with timezone`,
      "Use a real RFC 3339 timestamp with 'Z' or a numeric offset.",
      path,
    );
  }
  const probe = serializeApprovals({
    version: 1,
    approvals: [{ taskId: "T-1", planHash: ZERO_HASH, approvedAt: value }],
  });
  const parsed = parseApprovals(probe, { path });
  if (parsed.approvals === null) {
    return makeDiagnostic(
      "WORKFLOW_TIMESTAMP_INVALID",
      `timestamp '${value}' is not a valid RFC 3339 date-time with timezone`,
      "Use a real RFC 3339 timestamp with 'Z' or a numeric offset.",
      path,
    );
  }
  return null;
}

function queueHeadOf(backlog: ParsedBacklog): BacklogTask | null {
  return backlog.tasks.find((task) => task.status !== "done") ?? null;
}

/**
 * Evaluates the pure PLAN/BACKLOG/approval/archive state model (spec §6.4,
 * §7.3, §7.4). It consumes raw document text, performs no I/O, and reuses the
 * shared parsers instead of duplicating their grammar.
 */
export function evaluateWorkflowState(
  snapshot: WorkflowSnapshot,
  paths: WorkflowPaths = {},
): WorkflowState {
  const resolved = resolvePaths(paths);
  const diagnostics: Diagnostic[] = [];

  let planStatus: ActivePlanStatus = "none";
  let plan: ParsedPlan | null = null;
  if (snapshot.activePlan !== null) {
    const parsed = parseActivePlan(snapshot.activePlan, { path: resolved.plan });
    diagnostics.push(...parsed.diagnostics);
    if (parsed.plan === null) {
      planStatus = "invalid";
    } else {
      plan = parsed.plan;
      planStatus = parsed.plan.metadata.status;
    }
  }

  const backlogResult = parseBacklog(snapshot.backlog, {
    path: resolved.backlog,
  });
  diagnostics.push(...backlogResult.diagnostics);
  const backlog = backlogResult.backlog;

  let approvals: ApprovalsDocument | null = null;
  if (snapshot.approvals === null) {
    diagnostics.push(
      makeDiagnostic(
        "WORKFLOW_APPROVALS_MISSING",
        "'.dogent/approvals.json' is missing",
        "Run init or recover the committed approvals file before changing workflow state.",
        resolved.approvals,
      ),
    );
  } else {
    const parsed = parseApprovals(snapshot.approvals, {
      path: resolved.approvals,
    });
    diagnostics.push(...parsed.diagnostics);
    approvals = parsed.approvals;
  }

  let archives: ArchivedPlanFile[] = [];
  if (backlog !== null) {
    const archiveResult = validateArchives(snapshot.archives, backlog, {
      archiveDir: resolved.archiveDir,
      backlogPath: resolved.backlog,
    });
    diagnostics.push(...archiveResult.diagnostics);
    archives = archiveResult.archives;
  } else {
    const directory = parseArchiveDirectory(snapshot.archives, {
      archiveDir: resolved.archiveDir,
    });
    diagnostics.push(...directory.diagnostics);
    archives = directory.archives;
  }

  if (plan !== null && approvals !== null && snapshot.activePlan !== null) {
    const approvalByTask = approvalMap(approvals);
    if (plan.metadata.status === "draft") {
      for (const record of approvals.approvals) {
        diagnostics.push(
          makeDiagnostic(
            "WORKFLOW_APPROVAL_ORPHAN",
            `draft PLAN must not have an approval record for '${record.taskId}'`,
            "Run plan revise to remove stale approval state before approving again.",
            resolved.approvals,
          ),
        );
      }
    } else {
      const record = approvalByTask.get(plan.metadata.task);
      if (record === undefined) {
        diagnostics.push(
          makeDiagnostic(
            "WORKFLOW_APPROVAL_MISSING",
            `approved PLAN '${plan.metadata.task}' has no approval record`,
            "Restore the matching approval record or revise the PLAN through the CLI.",
            resolved.approvals,
          ),
        );
      } else {
        const hashResult = computePlanApprovalHash(snapshot.activePlan, {
          path: resolved.plan,
        });
        if (!hashResult.ok) {
          diagnostics.push(...hashResult.diagnostics);
        } else if (
          record.planHash !== hashResult.hash ||
          record.approvedAt !== plan.metadata.approvedAt
        ) {
          diagnostics.push(
            makeDiagnostic(
              "WORKFLOW_APPROVAL_MISMATCH",
              `approval record for '${plan.metadata.task}' does not match the PLAN hash or ApprovedAt`,
              "Run plan revise and approve the PLAN again.",
              resolved.approvals,
            ),
          );
        }
      }
      for (const other of approvals.approvals) {
        if (other.taskId !== plan.metadata.task) {
          diagnostics.push(
            makeDiagnostic(
              "WORKFLOW_APPROVAL_ORPHAN",
              `orphan approval record for '${other.taskId}'`,
              "Remove unrelated stale approval records with the scoped repair commands.",
              resolved.approvals,
            ),
          );
        }
      }
    }
  } else if (plan === null && approvals !== null) {
    for (const record of approvals.approvals) {
      diagnostics.push(
        makeDiagnostic(
          "WORKFLOW_APPROVAL_ORPHAN",
          `approval record '${record.taskId}' has no active PLAN`,
          "Remove the matching orphan record with plan revise or plan discard.",
          resolved.approvals,
        ),
      );
    }
  }

  const queueHead = backlog === null ? null : queueHeadOf(backlog);
  if (plan !== null && backlog !== null) {
    if (queueHead === null || queueHead.id !== plan.metadata.task) {
      diagnostics.push(
        makeDiagnostic(
          "WORKFLOW_TASK_NOT_QUEUE_HEAD",
          `active PLAN task '${plan.metadata.task}' is not the BACKLOG queue head`,
          "Plan and execute only the current BACKLOG queue-head task.",
          resolved.backlog,
          queueHead?.line ?? null,
        ),
      );
    } else {
      const requiredStatus: BacklogTaskStatus =
        plan.metadata.status === "in-progress" ? "in-progress" : "todo";
      if (queueHead.status !== requiredStatus) {
        diagnostics.push(
          makeDiagnostic(
            "WORKFLOW_TASK_STATUS",
            `BACKLOG task '${queueHead.id}' has status '${queueHead.status}' but the PLAN requires '${requiredStatus}'`,
            "Align the BACKLOG checkbox with the active PLAN state through the CLI.",
            resolved.backlog,
            queueHead.line,
          ),
        );
      }
      if (
        plan.verification !== null &&
        plan.verification.command !== queueHead.test
      ) {
        diagnostics.push(
          makeDiagnostic(
            "WORKFLOW_VERIFICATION_COMMAND_MISMATCH",
            "PLAN Verification.Command does not equal the BACKLOG task Test command",
            "Make the verification command byte-identical after trimming outer spaces and tabs.",
            resolved.plan,
          ),
        );
      }
    }
  }

  const sorted = sortDiagnostics(diagnostics);
  return {
    planStatus,
    plan,
    backlog,
    approvals,
    archives,
    queueHead,
    valid: errorsOf(sorted).length === 0,
    diagnostics: sorted,
  };
}

function backlogRevisionNotes(
  snapshot: WorkflowSnapshot,
  taskId: string,
  paths: ReturnType<typeof resolvePaths>,
): { notes: Diagnostic[]; parsed: ParsedBacklog | null } {
  const result = parseBacklog(snapshot.backlog, { path: paths.backlog });
  const notes: Diagnostic[] = [];
  if (result.backlog === null) {
    notes.push(
      makeDiagnostic(
        "BACKLOG_UNPARSEABLE",
        "BACKLOG could not be parsed; BACKLOG was left unchanged",
        "Repair docs/BACKLOG.md and run check after the PLAN repair.",
        paths.backlog,
        null,
        "warning",
      ),
    );
    return { notes, parsed: null };
  }
  const task = result.backlog.tasks.find((item) => item.id === taskId);
  if (task === undefined) {
    notes.push(
      makeDiagnostic(
        "BACKLOG_TASK_NOT_FOUND",
        `task '${taskId}' is not present in the active BACKLOG`,
        "Repair the BACKLOG or discard the draft with the human-only repair command.",
        paths.backlog,
        null,
        "warning",
      ),
    );
  }
  return { notes, parsed: result.backlog };
}

function backlogContextNotes(
  snapshot: WorkflowSnapshot,
  taskId: string,
  paths: ReturnType<typeof resolvePaths>,
): Diagnostic[] {
  const result = parseBacklog(snapshot.backlog, { path: paths.backlog });
  if (result.backlog === null) {
    return [
      makeDiagnostic(
        "BACKLOG_UNPARSEABLE",
        "BACKLOG could not be parsed; BACKLOG was not modified",
        "Repair docs/BACKLOG.md separately; discard does not modify it.",
        paths.backlog,
        null,
        "warning",
      ),
    ];
  }
  const notes: Diagnostic[] = [];
  const task = result.backlog.tasks.find((item) => item.id === taskId);
  if (task === undefined) {
    notes.push(
      makeDiagnostic(
        "BACKLOG_TASK_NOT_FOUND",
        `task '${taskId}' is not present in the active BACKLOG`,
        "No BACKLOG change was needed.",
        paths.backlog,
        null,
        "warning",
      ),
    );
    return notes;
  }
  const head = queueHeadOf(result.backlog);
  if (task.status === "done") {
    notes.push(
      makeDiagnostic(
        "BACKLOG_TASK_COMPLETED",
        `task '${taskId}' is already marked done in the BACKLOG`,
        "Discard removes only the draft PLAN state and never rewrites BACKLOG.",
        paths.backlog,
        task.line,
        "warning",
      ),
    );
  }
  if (task.status !== "todo") {
    notes.push(
      makeDiagnostic(
        "BACKLOG_STATUS_NOT_RESET",
        `task '${taskId}' has status '${task.status}' which is inconsistent with a draft PLAN`,
        "Review the BACKLOG status manually; discard does not modify BACKLOG.",
        paths.backlog,
        task.line,
        "warning",
      ),
    );
  }
  if (head !== null && head.id !== taskId && task.status !== "done") {
    notes.push(
      makeDiagnostic(
        "BACKLOG_TASK_NOT_QUEUE_HEAD",
        `task '${taskId}' is not the BACKLOG queue head`,
        "No BACKLOG change was needed; the human decides whether the task remains queued.",
        paths.backlog,
        task.line,
        "warning",
      ),
    );
  }
  return notes;
}

function preservedApprovalNotes(
  document: ApprovalsDocument,
  removedTaskId: string | null,
  approvalsPath: string,
): Diagnostic[] {
  return document.approvals
    .filter((record) => record.taskId !== removedTaskId)
    .map((record) =>
      makeDiagnostic(
        "APPROVAL_RECORD_PRESERVED",
        `unrelated approval record for '${record.taskId}' was preserved`,
        "Run the scoped repair command for that task ID if the record is stale.",
        approvalsPath,
        null,
        "warning",
      ),
    );
}

function removalMutation(
  document: ApprovalsDocument,
  taskId: string,
  approvalsPath: string,
): WorkflowMutation | null {
  const result = withoutApproval(document, taskId);
  if (!result.removed) return null;
  return {
    path: approvalsPath,
    content: serializeApprovals(result.document),
  };
}

/**
 * Pure `plan approve <task-id>` decision (spec §7.3, §9.8).
 */
export function approvePlan(
  snapshot: WorkflowSnapshot,
  taskId: string,
  approvedAt: string,
  paths: WorkflowPaths = {},
): WorkflowTransitionResult {
  const resolved = resolvePaths(paths);
  const state = evaluateWorkflowState(snapshot, paths);
  const errors = errorsOf(state.diagnostics);
  const notes = warningsOf(state.diagnostics);

  if (state.plan === null) {
    if (snapshot.activePlan === null) {
      errors.push(
        makeDiagnostic(
          "WORKFLOW_PLAN_MISSING",
          "no active PLAN exists to approve",
          "Create docs/PLAN.md for the BACKLOG queue-head task first.",
          resolved.plan,
        ),
      );
    }
    return refusal(errors, notes);
  }
  const plan = state.plan;
  if (plan.metadata.task !== taskId) {
    errors.push(
      makeDiagnostic(
        "WORKFLOW_PLAN_TASK_MISMATCH",
        `active PLAN is for '${plan.metadata.task}', not '${taskId}'`,
        "Approve only the task named in the active PLAN.",
        resolved.plan,
        null,
      ),
    );
  }
  if (plan.metadata.status === "in-progress") {
    errors.push(
      makeDiagnostic(
        "WORKFLOW_PLAN_NOT_DRAFT",
        "an in-progress PLAN cannot be approved again",
        "Run plan revise first if new approval is required.",
        resolved.plan,
      ),
    );
  } else if (plan.metadata.status === "approved") {
    if (plan.metadata.approvedAt !== approvedAt) {
      errors.push(
        makeDiagnostic(
          "WORKFLOW_APPROVAL_MISMATCH",
          "PLAN is already approved with a different ApprovedAt timestamp",
          "Keep the existing approval or run plan revise before approving again.",
          resolved.plan,
        ),
      );
    }
    if (errors.length > 0) return refusal(errors, notes);
    return success([], notes);
  } else {
    if (plan.openQuestions.length > 0) {
      errors.push(
        makeDiagnostic(
          "WORKFLOW_OPEN_QUESTIONS",
          "PLAN still has unresolved open questions",
          "Resolve each question before approving the PLAN.",
          resolved.plan,
        ),
      );
    }
  }

  if (errors.length > 0) return refusal(errors, notes);

  const timestampError = timestampDiagnostic(approvedAt, resolved.approvals);
  if (timestampError !== null) return refusal([...errors, timestampError], notes);

  const hashResult = computePlanApprovalHash(snapshot.activePlan ?? "", {
    path: resolved.plan,
  });
  if (!hashResult.ok) return refusal([...errors, ...hashResult.diagnostics], notes);

  const planText = serializeApprovedPlan(snapshot.activePlan ?? "", {
    approvedAt,
    approvedHash: hashResult.hash,
  });
  const approvalsText = serializeApprovals({
    version: 1,
    approvals: [
      {
        taskId: plan.metadata.task,
        planHash: hashResult.hash,
        approvedAt,
      },
    ],
  });
  return success(
    [
      { path: resolved.plan, content: planText },
      { path: resolved.approvals, content: approvalsText },
    ],
    notes,
  );
}

/**
 * Pure `plan start` decision (spec §7.3, §9.11).
 */
export function startPlan(
  snapshot: WorkflowSnapshot,
  taskId: string,
  paths: WorkflowPaths = {},
): WorkflowTransitionResult {
  const resolved = resolvePaths(paths);
  const state = evaluateWorkflowState(snapshot, paths);
  const errors = errorsOf(state.diagnostics);
  const notes = warningsOf(state.diagnostics);

  if (state.plan === null) {
    if (snapshot.activePlan === null) {
      errors.push(
        makeDiagnostic(
          "WORKFLOW_PLAN_MISSING",
          "no active PLAN exists to start",
          "Approve a draft PLAN for the queue-head task first.",
          resolved.plan,
        ),
      );
    }
    return refusal(errors, notes);
  }
  const plan = state.plan;
  if (plan.metadata.task !== taskId) {
    errors.push(
      makeDiagnostic(
        "WORKFLOW_PLAN_TASK_MISMATCH",
        `active PLAN is for '${plan.metadata.task}', not '${taskId}'`,
        "Start only the task named in the active PLAN.",
        resolved.plan,
      ),
    );
  }
  if (
    plan.metadata.status !== "approved" &&
    plan.metadata.status !== "in-progress"
  ) {
    errors.push(
      makeDiagnostic(
        "WORKFLOW_PLAN_NOT_APPROVED",
        "plan start requires an approved or in-progress PLAN",
        "Approve the draft PLAN before starting execution.",
        resolved.plan,
      ),
    );
  }
  if (errors.length > 0) return refusal(errors, notes);
  if (plan.metadata.status === "in-progress") {
    return success([], notes);
  }

  const planText = serializeInProgressPlan(snapshot.activePlan ?? "");
  const backlogText = serializeBacklogTaskStatus(
    snapshot.backlog,
    taskId,
    "in-progress",
  );
  return success(
    [
      { path: resolved.plan, content: planText },
      { path: resolved.backlog, content: backlogText },
    ],
    notes,
  );
}

/**
 * Pure `task done` close decision (spec §7.3, §7.4, §9.12).
 */
export function completeTask(
  snapshot: WorkflowSnapshot,
  taskId: string,
  completedAt: string,
  paths: WorkflowPaths = {},
): WorkflowTransitionResult {
  const resolved = resolvePaths(paths);
  const state = evaluateWorkflowState(snapshot, paths);
  const errors = errorsOf(state.diagnostics);
  const notes = warningsOf(state.diagnostics);

  if (state.plan === null) {
    if (snapshot.activePlan === null) {
      errors.push(
        makeDiagnostic(
          "WORKFLOW_PLAN_MISSING",
          "no active PLAN exists to complete",
          "Start the approved PLAN before closing the task.",
          resolved.plan,
        ),
      );
    }
    return refusal(errors, notes);
  }
  const plan = state.plan;
  if (plan.metadata.task !== taskId) {
    errors.push(
      makeDiagnostic(
        "WORKFLOW_PLAN_TASK_MISMATCH",
        `active PLAN is for '${plan.metadata.task}', not '${taskId}'`,
        "Close only the task named in the active PLAN.",
        resolved.plan,
      ),
    );
  }
  if (plan.metadata.status !== "in-progress") {
    errors.push(
      makeDiagnostic(
        "WORKFLOW_PLAN_NOT_IN_PROGRESS",
        "task done requires an in-progress PLAN",
        "Start the approved PLAN before closing the task.",
        resolved.plan,
      ),
    );
  }
  const archiveName = `${taskId}.md`;
  if (snapshot.archives.some((entry) => entry.name === archiveName)) {
    errors.push(
      makeDiagnostic(
        "WORKFLOW_ARCHIVE_EXISTS",
        `archive '${archiveName}' already exists`,
        "Archive creation never overwrites an existing file; resolve the duplicate ID first.",
        `${resolved.archiveDir}/${archiveName}`,
      ),
    );
  }
  const timestampError = timestampDiagnostic(completedAt, resolved.plan);
  if (timestampError !== null) errors.push(timestampError);
  if (errors.length > 0) return refusal(errors, notes);

  const archiveText = serializeArchivedPlan(snapshot.activePlan ?? "", {
    completedAt,
  });
  const archivePath = `${resolved.archiveDir}/${archiveName}`;
  const archived = parseArchivedPlan(archiveText, {
    path: archivePath,
    taskId,
  });
  if (archived.plan === null) {
    return refusal([...errors, ...archived.diagnostics], notes);
  }

  const backlogText = serializeBacklogTaskStatus(
    snapshot.backlog,
    taskId,
    "done",
  );
  const approvalsBefore = state.approvals;
  const approvalsMutation =
    approvalsBefore === null
      ? null
      : removalMutation(approvalsBefore, taskId, resolved.approvals);

  const mutations: WorkflowMutation[] = [
    { path: archivePath, content: archiveText },
    { path: resolved.backlog, content: backlogText },
    { path: resolved.plan, content: null },
  ];
  if (approvalsMutation !== null) mutations.push(approvalsMutation);
  return success(mutations, notes);
}

/**
 * Pure `plan revise <task-id>` scoped repair decision (spec §7.3, §9.9).
 */
export function revisePlan(
  snapshot: WorkflowSnapshot,
  taskId: string,
  paths: WorkflowPaths = {},
): WorkflowTransitionResult {
  const resolved = resolvePaths(paths);
  const notes: Diagnostic[] = [];

  let approvals: ApprovalsDocument | null = null;
  if (snapshot.approvals === null) {
    return refusal([
      makeDiagnostic(
        "WORKFLOW_APPROVALS_MISSING",
        "'.dogent/approvals.json' is missing; plan revise fails closed",
        "Restore the approvals file from Git or a backup before revising.",
        resolved.approvals,
      ),
    ]);
  }
  const parsedApprovals = parseApprovals(snapshot.approvals, {
    path: resolved.approvals,
  });
  if (parsedApprovals.approvals === null) {
    return refusal(parsedApprovals.diagnostics);
  }
  approvals = parsedApprovals.approvals;

  let plan: ParsedPlan | null = null;
  if (snapshot.activePlan !== null) {
    const parsedPlan = parseActivePlan(snapshot.activePlan, {
      path: resolved.plan,
    });
    if (parsedPlan.plan === null) {
      return refusal(parsedPlan.diagnostics);
    }
    plan = parsedPlan.plan;
    if (plan.metadata.task !== taskId) {
      return refusal([
        makeDiagnostic(
          "WORKFLOW_PLAN_TASK_MISMATCH",
          `active PLAN is for '${plan.metadata.task}', not '${taskId}'`,
          "Revise the task named in the active PLAN.",
          resolved.plan,
        ),
      ]);
    }
  }

  const hasMatchingRecord = approvalMap(approvals).has(taskId);

  if (plan === null) {
    const mutation = removalMutation(approvals, taskId, resolved.approvals);
    if (mutation === null) {
      return refusal([
        makeDiagnostic(
          "WORKFLOW_NOT_FOUND",
          `no PLAN or orphan approval record exists for '${taskId}'`,
          "Nothing to revise.",
          resolved.plan,
        ),
      ]);
    }
    notes.push(
      ...preservedApprovalNotes(approvals, taskId, resolved.approvals),
    );
    return success([mutation], notes);
  }

  if (plan.metadata.status === "draft") {
    notes.push(...preservedApprovalNotes(approvals, taskId, resolved.approvals));
    if (!hasMatchingRecord) {
      return success([], notes);
    }
    const mutation = removalMutation(approvals, taskId, resolved.approvals);
    return success(mutation === null ? [] : [mutation], notes);
  }

  const mutations: WorkflowMutation[] = [
    {
      path: resolved.plan,
      content: serializeRevisedPlan(snapshot.activePlan ?? ""),
    },
  ];
  const approvalsMutation = removalMutation(
    approvals,
    taskId,
    resolved.approvals,
  );
  if (approvalsMutation !== null) mutations.push(approvalsMutation);
  notes.push(...preservedApprovalNotes(approvals, taskId, resolved.approvals));

  const backlogInspection = backlogRevisionNotes(snapshot, taskId, resolved);
  notes.push(...backlogInspection.notes);
  if (backlogInspection.parsed !== null) {
    const task = backlogInspection.parsed.tasks.find(
      (item) => item.id === taskId,
    );
    if (task !== undefined) {
      if (task.status === "in-progress") {
        mutations.push({
          path: resolved.backlog,
          content: serializeBacklogTaskStatus(
            snapshot.backlog,
            taskId,
            "todo",
          ),
        });
      } else if (task.status === "blocked" || task.status === "done") {
        notes.push(
          makeDiagnostic(
            "BACKLOG_STATUS_NOT_RESET",
            `task '${taskId}' remains '${task.status}'; revise preserves human/completion status`,
            "Repair the BACKLOG manually if a draft PLAN should be valid again.",
            resolved.backlog,
            task.line,
            "warning",
          ),
        );
      }
    }
  }

  return success(mutations, notes);
}

/**
 * Pure `plan discard <task-id>` scoped repair decision (spec §7.3, §9.10).
 * Filesystem backup, confirmation and transaction handling remain in the
 * Stage 2 adapter; this function computes the target state and diagnostics.
 */
export function discardPlan(
  snapshot: WorkflowSnapshot,
  taskId: string,
  options: DiscardOptions = {},
): WorkflowTransitionResult {
  const resolved = resolvePaths(options.paths);
  const force = options.force === true;
  const notes = backlogContextNotes(snapshot, taskId, resolved);

  if (!force) {
    if (snapshot.approvals === null) {
      return refusal(
        [
          makeDiagnostic(
            "WORKFLOW_APPROVALS_MISSING",
            "'.dogent/approvals.json' is missing; normal discard fails closed",
            "Restore approvals from Git or a backup, or use the explicit force recovery path.",
            resolved.approvals,
          ),
        ],
        notes,
      );
    }
    const parsedApprovals = parseApprovals(snapshot.approvals, {
      path: resolved.approvals,
    });
    if (parsedApprovals.approvals === null) {
      return refusal(parsedApprovals.diagnostics, notes);
    }
    const approvals = parsedApprovals.approvals;

    if (snapshot.activePlan !== null) {
      const parsedPlan = parseActivePlan(snapshot.activePlan, {
        path: resolved.plan,
      });
      if (parsedPlan.plan === null) {
        return refusal(parsedPlan.diagnostics, notes);
      }
      const plan = parsedPlan.plan;
      const errors: Diagnostic[] = [];
      if (plan.metadata.task !== taskId) {
        errors.push(
          makeDiagnostic(
            "WORKFLOW_PLAN_TASK_MISMATCH",
            `active PLAN is for '${plan.metadata.task}', not '${taskId}'`,
            "Discard only the task named in the active PLAN.",
            resolved.plan,
          ),
        );
      }
      if (plan.metadata.status !== "draft") {
        errors.push(
          makeDiagnostic(
            "WORKFLOW_PLAN_NOT_DRAFT",
            `plan discard requires a draft PLAN, found '${plan.metadata.status}'`,
            "Run plan revise first to return the PLAN to draft.",
            resolved.plan,
          ),
        );
      }
      if (errors.length > 0) return refusal(errors, notes);

      const mutations: WorkflowMutation[] = [
        { path: resolved.plan, content: null },
      ];
      const approvalsMutation = removalMutation(
        approvals,
        taskId,
        resolved.approvals,
      );
      if (approvalsMutation !== null) mutations.push(approvalsMutation);
      notes.push(
        ...preservedApprovalNotes(approvals, taskId, resolved.approvals),
      );
      return success(mutations, notes);
    }

    const approvalsMutation = removalMutation(
      approvals,
      taskId,
      resolved.approvals,
    );
    if (approvalsMutation === null) {
      return refusal(
        [
          makeDiagnostic(
            "WORKFLOW_NOT_FOUND",
            `no draft PLAN or matching approval record exists for '${taskId}'`,
            "Nothing to discard.",
            resolved.plan,
          ),
        ],
        notes,
      );
    }
    notes.push(...preservedApprovalNotes(approvals, taskId, resolved.approvals));
    return success([approvalsMutation], notes);
  }

  if (snapshot.activePlan !== null) {
    const parsedPlan = parseActivePlan(snapshot.activePlan, {
      path: resolved.plan,
    });
    if (parsedPlan.plan !== null) {
      if (parsedPlan.plan.metadata.task !== taskId) {
        return refusal(
          [
            makeDiagnostic(
              "WORKFLOW_PLAN_TASK_MISMATCH",
              `active PLAN is for '${parsedPlan.plan.metadata.task}', not '${taskId}'`,
              "Force mode refuses an unambiguous mismatch of the PLAN task ID.",
              resolved.plan,
            ),
          ],
          notes,
        );
      }
      if (
        parsedPlan.plan.metadata.status === "approved" ||
        parsedPlan.plan.metadata.status === "in-progress"
      ) {
        return refusal(
          [
            makeDiagnostic(
              "WORKFLOW_PLAN_NOT_DRAFT",
              `an ${parsedPlan.plan.metadata.status} PLAN must be revised before discard`,
              "Run plan revise first; force mode never discards an approved or in-progress PLAN.",
              resolved.plan,
            ),
          ],
          notes,
        );
      }
    } else {
      const preamble = snapshot.activePlan.split(/\r?\n/);
      const sectionIndex = preamble.findIndex((line) => line.startsWith("## "));
      const prelude = sectionIndex === -1 ? preamble : preamble.slice(0, sectionIndex);
      const taskLine = prelude.find((line) => line.startsWith("Task: "));
      if (taskLine !== undefined) {
        const taskValue = taskLine.slice("Task: ".length).trim();
        if (taskValue.length > 0 && taskValue !== taskId) {
          return refusal(
            [
              makeDiagnostic(
                "WORKFLOW_PLAN_TASK_MISMATCH",
                `unparseable PLAN names task '${taskValue}', not '${taskId}'`,
                "Force mode refuses an unambiguous mismatch of the PLAN task ID.",
                resolved.plan,
              ),
            ],
            notes,
          );
        }
      }
      notes.push(
        makeDiagnostic(
          "PLAN_STATUS_UNVERIFIABLE",
          "PLAN status could not be verified; force discard requires explicit confirmation",
          "Confirm that the damaged PLAN should be removed; the adapter backs up raw bytes first.",
          resolved.plan,
          null,
          "warning",
        ),
      );
      if (taskLine === undefined) {
        notes.push(
          makeDiagnostic(
            "PLAN_IDENTITY_UNVERIFIABLE",
            "PLAN task identity could not be verified; force discard requires explicit confirmation",
            "Confirm the task ID before the adapter backs up and removes the PLAN.",
            resolved.plan,
            null,
            "warning",
          ),
        );
      }
    }

    const mutations: WorkflowMutation[] = [
      { path: resolved.plan, content: null },
    ];
    if (snapshot.approvals !== CANONICAL_EMPTY_APPROVALS) {
      mutations.push({
        path: resolved.approvals,
        content: CANONICAL_EMPTY_APPROVALS,
      });
      notes.push(
        makeDiagnostic(
          snapshot.approvals === null
            ? "APPROVALS_FILE_MISSING"
            : "APPROVALS_RESET",
          snapshot.approvals === null
            ? "approvals file was absent and will be created empty"
            : "approvals map is reset to the canonical empty document",
          "The adapter backs up exact existing bytes before replacement.",
          resolved.approvals,
          null,
          "warning",
        ),
      );
    }
    return success(mutations, notes);
  }

  if (snapshot.approvals !== null) {
    const parsedApprovals = parseApprovals(snapshot.approvals, {
      path: resolved.approvals,
    });
    if (parsedApprovals.approvals !== null) {
      const mutation = removalMutation(
        parsedApprovals.approvals,
        taskId,
        resolved.approvals,
      );
      if (mutation === null) {
        return refusal(
          [
            makeDiagnostic(
              "WORKFLOW_NOT_FOUND",
              `no PLAN or matching approval record exists for '${taskId}'`,
              "Nothing to discard; unrelated valid records were preserved.",
              resolved.plan,
            ),
          ],
          notes,
        );
      }
      notes.push(
        ...preservedApprovalNotes(
          parsedApprovals.approvals,
          taskId,
          resolved.approvals,
        ),
      );
      return success([mutation], notes);
    }
  }

  if (snapshot.approvals === CANONICAL_EMPTY_APPROVALS) {
    return refusal(
      [
        makeDiagnostic(
          "WORKFLOW_NOT_FOUND",
          `no PLAN or approval state exists for '${taskId}'`,
          "Nothing to discard.",
          resolved.plan,
        ),
      ],
      notes,
    );
  }

  notes.push(
    makeDiagnostic(
      snapshot.approvals === null
        ? "APPROVALS_FILE_MISSING"
        : "APPROVALS_RESET",
      snapshot.approvals === null
        ? "approvals file was absent and will be created empty"
        : "damaged approvals file will be reset to the canonical empty document",
      "The adapter backs up exact existing bytes before replacement.",
      resolved.approvals,
      null,
      "warning",
    ),
  );
  return success(
    [{ path: resolved.approvals, content: CANONICAL_EMPTY_APPROVALS }],
    notes,
  );
}

export const STAGE_TRANSITION_DIAGNOSTIC_CODES = [
  "PROJECT_ALREADY_COMPLETE",
  "NO_PLANNED_SUCCESSOR",
  "STAGE_TARGET_MISMATCH",
  "STAGE_ROADMAP_INVALID",
  "STAGE_BACKLOG_INVALID",
  "STAGE_PLAN_ACTIVE",
  "STAGE_TASKS_INCOMPLETE",
] as const;

export type StageTransitionDiagnosticCode =
  (typeof STAGE_TRANSITION_DIAGNOSTIC_CODES)[number];

/** Workflow inputs of the pure `stage next` decision (spec §9.13). */
export interface StageSnapshot {
  roadmap: string;
  backlog: string;
  activePlan: string | null;
  archives: readonly ArchiveEntry[];
}

export interface NextStageOptions {
  /** Explicit `<stage-id>`; must equal the first planned successor. */
  targetStageId?: string | null;
  roadmapPath?: string;
  backlogPath?: string;
  planPath?: string;
  archiveDir?: string;
}

export interface StageTransitionData {
  fromStage: string;
  toStage: string | null;
  archivedTaskCount: number;
  projectCompleted: boolean;
  dryRun: boolean;
}

export type StageTransitionResult = WorkflowTransitionResult & {
  data: StageTransitionData;
};

const STAGE_DEFAULTS = {
  roadmap: "docs/ROADMAP.md",
  backlog: "docs/BACKLOG.md",
  plan: "docs/PLAN.md",
  archiveDir: "docs/plans",
} as const;

function stageData(
  values: Partial<StageTransitionData> = {},
): StageTransitionData {
  return {
    fromStage: "",
    toStage: null,
    archivedTaskCount: 0,
    projectCompleted: false,
    dryRun: false,
    ...values,
  };
}

function stageRefusal(
  code: StageTransitionDiagnosticCode,
  message: string,
  remediation: string,
  path: string | null,
  data: StageTransitionData,
  extra: readonly Diagnostic[] = [],
): StageTransitionResult {
  return {
    ...refusal([
      makeDiagnostic(code, message, remediation, path),
      ...errorsOf(extra),
    ]),
    data,
  };
}

/**
 * Pure `stage next` decision (spec §9.13): validates the current stage,
 * selects the first planned successor from ROADMAP document order, or
 * completes the project on the final stage. The adapter owns locking,
 * recovery, confirmation and transaction execution.
 */
export function nextStage(
  snapshot: StageSnapshot,
  options: NextStageOptions = {},
): StageTransitionResult {
  const roadmapPath = options.roadmapPath ?? STAGE_DEFAULTS.roadmap;
  const backlogPath = options.backlogPath ?? STAGE_DEFAULTS.backlog;
  const planPath = options.planPath ?? STAGE_DEFAULTS.plan;
  const archiveDir = options.archiveDir ?? STAGE_DEFAULTS.archiveDir;
  const target = options.targetStageId ?? null;

  const parsedRoadmap = parseRoadmap(snapshot.roadmap, { path: roadmapPath });
  if (parsedRoadmap.roadmap === null) {
    return stageRefusal(
      "STAGE_ROADMAP_INVALID",
      "docs/ROADMAP.md is not structurally valid.",
      "Fix the ROADMAP diagnostics before advancing a stage.",
      roadmapPath,
      stageData(),
      parsedRoadmap.diagnostics,
    );
  }
  const roadmap = parsedRoadmap.roadmap;

  const parsedBacklog = parseBacklog(snapshot.backlog, { path: backlogPath });
  if (parsedBacklog.backlog === null) {
    return stageRefusal(
      "STAGE_BACKLOG_INVALID",
      "docs/BACKLOG.md is not structurally valid.",
      "Fix the BACKLOG diagnostics before advancing a stage.",
      backlogPath,
      stageData(),
      parsedBacklog.diagnostics,
    );
  }
  const backlog = parsedBacklog.backlog;

  const inProgress = roadmap.stages.filter(
    (stage) => stage.status === "in-progress",
  );

  if (backlog.stage === "complete") {
    return stageRefusal(
      "PROJECT_ALREADY_COMPLETE",
      "BACKLOG is already at the terminal 'Stage: complete' sentinel.",
      "Nothing to advance; the project is complete.",
      backlogPath,
      stageData({
        fromStage: inProgress[0]?.id ?? roadmap.stages.at(-1)?.id ?? "",
        projectCompleted: true,
      }),
    );
  }

  if (inProgress.length !== 1) {
    return stageRefusal(
      "STAGE_ROADMAP_INVALID",
      `ROADMAP must have exactly one in-progress stage, found ${inProgress.length}.`,
      "Keep exactly one stage at Status: in-progress.",
      roadmapPath,
      stageData(),
    );
  }
  const current = inProgress[0];

  const data = stageData({
    fromStage: current.id,
    archivedTaskCount: backlog.tasks.length,
  });

  if (backlog.stage !== current.id) {
    return stageRefusal(
      "STAGE_BACKLOG_INVALID",
      `BACKLOG Stage: ${backlog.stage} does not match the in-progress ROADMAP stage ${current.id}.`,
      "Make the BACKLOG Stage line reference the sole in-progress ROADMAP stage.",
      backlogPath,
      data,
    );
  }

  if (snapshot.activePlan !== null) {
    return stageRefusal(
      "STAGE_PLAN_ACTIVE",
      "An active PLAN exists; finish or discard it before advancing a stage.",
      "Run task done or plan discard, then retry stage next.",
      planPath,
      data,
    );
  }

  const incomplete = backlog.tasks.filter((task) => task.status !== "done");
  if (incomplete.length > 0) {
    return stageRefusal(
      "STAGE_TASKS_INCOMPLETE",
      `BACKLOG still has ${incomplete.length} unfinished task(s), starting with ${incomplete[0].id}.`,
      "Complete every task before advancing a stage.",
      backlogPath,
      data,
    );
  }

  const archiveValidation = validateArchives(snapshot.archives, backlog, {
    backlogPath,
    archiveDir,
  });
  const archiveErrors = errorsOf(archiveValidation.diagnostics);
  if (archiveErrors.length > 0) {
    return {
      ...refusal(archiveValidation.diagnostics),
      data,
    };
  }

  const currentIndex = roadmap.stages.findIndex(
    (stage) => stage.id === current.id,
  );
  const successor =
    roadmap.stages
      .slice(currentIndex + 1)
      .find((stage) => stage.status === "planned") ?? null;

  if (successor === null) {
    if (target !== null) {
      return stageRefusal(
        "NO_PLANNED_SUCCESSOR",
        `No planned stage follows ${current.id}; '${target}' cannot be selected.`,
        "Omit <stage-id> to complete the final stage.",
        roadmapPath,
        data,
      );
    }
    const remaining = roadmap.stages.filter(
      (stage) => stage.id !== current.id && stage.status !== "done",
    );
    if (remaining.length > 0) {
      return stageRefusal(
        "STAGE_ROADMAP_INVALID",
        `ROADMAP still has non-done stage(s) after the final transition: ${remaining
          .map((stage) => stage.id)
          .join(", ")}.`,
        "Fix ROADMAP ordering/statuses before completing the project.",
        roadmapPath,
        data,
      );
    }
    const roadmapText = serializeRoadmapStageStatus(
      snapshot.roadmap,
      new Map<string, RoadmapStatus>([[current.id, "done"]]),
    );
    return {
      ...success([{ path: roadmapPath, content: roadmapText }, { path: backlogPath, content: serializeBacklogStageStarter(null) }]),
      data: {
        ...data,
        toStage: null,
        projectCompleted: true,
      },
    };
  }

  if (target !== null && target !== successor.id) {
    return stageRefusal(
      "STAGE_TARGET_MISMATCH",
      `Stage '${target}' is not the first planned successor ('${successor.id}').`,
      "Omit <stage-id> or pass the exact first planned stage; skipping is not allowed.",
      roadmapPath,
      data,
    );
  }

  const roadmapText = serializeRoadmapStageStatus(
    snapshot.roadmap,
    new Map<string, RoadmapStatus>([
      [current.id, "done"],
      [successor.id, "in-progress"],
    ]),
  );
  return {
    ...success([{ path: roadmapPath, content: roadmapText }, { path: backlogPath, content: serializeBacklogStageStarter(successor.id) }]),
    data: {
      ...data,
      toStage: successor.id,
      projectCompleted: false,
    },
  };
}
