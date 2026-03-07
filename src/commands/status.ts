import type { Diagnostic, DiagnosticCategory } from "../core/diagnostics.js";
import { sortDiagnostics } from "../core/diagnostics.js";
import type { BacklogTaskStatus } from "../core/parsers/backlog.js";
import type { ActivePlanStatus } from "../core/state-machine.js";
import { validateProject } from "../core/validation.js";
import { loadProjectSnapshot, probeRecovery } from "../io/project-snapshot.js";
import type {
  CommandContext,
  CommandHandlerResult,
  CommandRegistration,
} from "../cli.js";
import { usageDiagnostic } from "../cli/response.js";

export type NextActionKind = "cli-command" | "slash-command" | "instruction";

export interface StatusNextAction {
  kind: NextActionKind;
  value: string;
  purpose: string;
}

export interface StatusData {
  [key: string]: unknown;
  stage: {
    id: string | null;
    title: string | null;
    status: "planned" | "in-progress" | "done" | "complete" | null;
  };
  tasks: { done: number; total: number; blocked: boolean };
  nextTask: { id: string; status: BacklogTaskStatus } | null;
  plan: {
    status: ActivePlanStatus;
    taskId: string | null;
    valid: boolean;
    reason: string | null;
  };
  gate: { enabled: boolean };
  targets: string[];
  archives: { count: number };
  nextAction: StatusNextAction | null;
}

export interface CreateStatusCommandOptions {
  now?: () => number;
}

const CLI = "npx --no-install dogent";

/** Workflow error codes that `plan revise <task-id>` can repair. */
const REVISE_REPAIRABLE_CODES = new Set([
  "WORKFLOW_APPROVAL_MISMATCH",
  "WORKFLOW_APPROVAL_ORPHAN",
  "WORKFLOW_TASK_STATUS",
  "WORKFLOW_VERIFICATION_COMMAND_MISMATCH",
  "WORKFLOW_TASK_NOT_QUEUE_HEAD",
]);

function diagnostic(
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

function emptyData(targets: readonly string[] = []): StatusData {
  return {
    stage: { id: null, title: null, status: null },
    tasks: { done: 0, total: 0, blocked: false },
    nextTask: null,
    plan: { status: "none", taskId: null, valid: true, reason: null },
    gate: { enabled: false },
    targets: [...targets],
    archives: { count: 0 },
    nextAction: null,
  };
}

function humanStatusSummary(data: StatusData): string {
  const lines: string[] = ["Dōgent status"];
  if (data.stage.status === "complete") {
    lines.push("Stage: Project complete");
  } else if (data.stage.id === null) {
    lines.push(`Stage: unavailable (${data.stage.status ?? "invalid"})`);
  } else {
    lines.push(`Stage: ${data.stage.id} — ${data.stage.title} (${data.stage.status})`);
  }
  if (data.stage.status !== "complete") {
    lines.push(
      `Tasks: ${data.tasks.done}/${data.tasks.total} done; queue head: ${
        data.nextTask === null ? "none" : `${data.nextTask.id} (${data.nextTask.status})`
      }${data.tasks.blocked ? " [blocked]" : ""}`,
    );
    lines.push(
      `Plan: ${data.plan.status}${data.plan.taskId === null ? "" : ` for ${data.plan.taskId}`} (${data.plan.valid ? "valid" : `invalid: ${data.plan.reason ?? "unknown"}`})`,
    );
  }
  lines.push(`Targets: ${data.targets.length === 0 ? "none" : data.targets.join(", ")}`);
  lines.push(`Gate: ${data.gate.enabled ? "enabled" : "disabled"}`);
  lines.push(`Archives: ${data.archives.count}`);
  lines.push(
    data.nextAction === null
      ? "Next: none"
      : `Next: ${data.nextAction.value} — ${data.nextAction.purpose}`,
  );
  return `${lines.join("\n")}\n`;
}

function runStatus(
  context: CommandContext,
  options: CreateStatusCommandOptions,
): CommandHandlerResult<StatusData> {
  if (context.args.length > 0) {
    const arg = context.args[0];
    const item = arg.startsWith("-")
      ? usageDiagnostic(
          "USAGE_UNKNOWN_FLAG",
          `Unknown flag '${arg}' for status.`,
          "Run dogent --help to list supported flags.",
        )
      : usageDiagnostic(
          "USAGE_INVALID_ARGUMENT",
          `Unexpected argument '${arg}' for status.`,
          "Run dogent --help to list supported flags.",
        );
    return { status: "error", data: emptyData(), diagnostics: [item] };
  }

  const root = context.project.root;
  if (context.project.boundary.kind !== "installed") {
    const diagnostics =
      context.project.diagnostics.length > 0
        ? context.project.diagnostics
        : [
            diagnostic(
              "INCOMPLETE_OR_INVALID_INSTALLATION",
              "installation",
              "error",
              "No valid Dōgent installation was found.",
              "Run dogent init on a clean project or restore dogent.config.json and dogent.lock.json.",
              null,
            ),
          ];
    const sorted = sortDiagnostics(diagnostics);
    return {
      status: "blocked",
      data: emptyData(),
      diagnostics: sorted,
      human: humanStatusSummary(emptyData()),
    };
  }

  const probe = probeRecovery(root, options.now);
  if (probe.lockState !== "none" || probe.pending || probe.inspectFailed) {
    const data = emptyData();
    data.nextAction = {
      kind: "cli-command",
      value: `${CLI} recover`,
      purpose: "Recover pending transaction or CLI lock state before reading status.",
    };
    const path = probe.lockState !== "none" ? ".dogent/cli.lock" : ".dogent/transactions";
    const diagnostics = sortDiagnostics([
      ...probe.diagnostics,
      diagnostic(
        "STATUS_RECOVERY_REQUIRED",
        "recovery",
        "error",
        probe.lockState !== "none"
          ? `A CLI lock (${probe.lockState}) prevents a reliable status read.`
          : "A pending transaction prevents a reliable status read.",
        "Run npx --no-install dogent recover before retrying status.",
        path,
      ),
    ]);
    return {
      status: "error",
      data,
      diagnostics,
      human: humanStatusSummary(data),
    };
  }

  const snapshot = loadProjectSnapshot(root);
  const validation = validateProject({
    config: snapshot.config,
    lock: snapshot.lock,
    roadmap: snapshot.roadmap,
    backlog: snapshot.backlog,
    activePlan: snapshot.activePlan,
    approvals: snapshot.approvals,
    archives: snapshot.archives,
    managedBlocks: {
      agentsMd: snapshot.agentsMd,
      gitignore: snapshot.gitignore,
    },
    projectSkills: snapshot.projectSkills,
    opencodeConfig:
      snapshot.opencodeConfigPath !== null ? snapshot.opencodeConfig : undefined,
  });

  const diagnostics: Diagnostic[] = [
    ...snapshot.diagnostics,
    ...validation.diagnostics,
  ];
  const config = validation.configuration.config;
  const targets: string[] = validation.targets === null ? [] : [...validation.targets];
  const roadmapStages = validation.roadmap?.stages ?? [];
  const workflow = validation.workflow;
  const backlog = workflow?.backlog ?? null;
  const queueHead = workflow?.queueHead ?? null;
  const archiveCount = workflow?.archives.length ?? 0;
  const gateEnabled = config?.workflow.gate.enabled ?? false;

  const allStagesDone =
    roadmapStages.length > 0 &&
    roadmapStages.every((stage) => stage.status === "done");
  const hasErrors = () => diagnostics.some((item) => item.severity === "error");
  const terminal =
    allStagesDone &&
    backlog !== null &&
    backlog.stage === "complete" &&
    snapshot.activePlan === null &&
    workflow !== null &&
    !hasErrors();

  if (terminal) {
    const data = emptyData(targets);
    data.stage = { id: null, title: null, status: "complete" };
    data.plan = { status: "none", taskId: null, valid: true, reason: null };
    data.gate.enabled = gateEnabled;
    data.archives.count = archiveCount;
    data.nextAction = null;
    const sorted = sortDiagnostics(diagnostics);
    return {
      status: "ok",
      data,
      diagnostics: sorted,
      human: humanStatusSummary(data),
    };
  }

  const activeStages = roadmapStages.filter(
    (stage) => stage.status === "in-progress",
  );
  const activeStage = activeStages.length === 1 ? activeStages[0] : null;
  const planStatus: ActivePlanStatus =
    workflow?.planStatus ?? (snapshot.activePlan === null ? "none" : "invalid");
  const planTaskId = workflow?.plan?.metadata.task ?? null;
  const openQuestionsDraft =
    planStatus === "draft" &&
    (workflow?.plan?.openQuestions.length ?? 0) > 0;

  if (openQuestionsDraft) {
    const planDocDiagnostic = diagnostics.find(
      (item) => item.code === "PLAN_OPEN_QUESTIONS",
    );
    diagnostics.push(
      diagnostic(
        "STATUS_OPEN_QUESTIONS",
        "workflow",
        "warning",
        "The draft PLAN still has unresolved Open questions.",
        "Resolve and remove the Open questions in docs/PLAN.md before requesting approval.",
        "docs/PLAN.md",
        planDocDiagnostic?.line ?? null,
      ),
    );
  }

  const sorted = sortDiagnostics(diagnostics);
  const blockingErrors = sorted.filter((item) => item.severity === "error");

  let planValid = true;
  let planReason: string | null = null;
  if (openQuestionsDraft) {
    planValid = false;
    planReason = "OPEN_QUESTIONS";
  } else if (planStatus !== "none" && blockingErrors.length > 0) {
    planValid = false;
    planReason = blockingErrors[0].code;
  }

  const data = emptyData(targets);
  data.stage =
    activeStage === null
      ? { id: null, title: null, status: null }
      : { id: activeStage.id, title: activeStage.title, status: "in-progress" };
  data.tasks = {
    done:
      backlog === null
        ? 0
        : backlog.tasks.filter((task) => task.status === "done").length,
    total: backlog?.tasks.length ?? 0,
    blocked: queueHead?.status === "blocked",
  };
  data.nextTask =
    queueHead === null
      ? null
      : { id: queueHead.id, status: queueHead.status };
  data.plan = {
    status: planStatus,
    taskId: planTaskId,
    valid: planValid,
    reason: planReason,
  };
  data.gate.enabled = gateEnabled;
  data.archives.count = archiveCount;

  const opencode = targets.includes("opencode");
  const errorCodes = new Set(blockingErrors.map((item) => item.code));
  const repairTaskId = planTaskId ?? queueHead?.id ?? null;

  let nextAction: StatusNextAction | null = null;
  if (blockingErrors.length > 0) {
    if (planStatus === "invalid" || (snapshot.activePlan !== null && workflow?.plan === null)) {
      if (repairTaskId !== null) {
        nextAction = {
          kind: "cli-command",
          value: `${CLI} plan discard ${repairTaskId}`,
          purpose: "Discard the structurally invalid draft PLAN before planning again.",
        };
      } else {
        nextAction = {
          kind: "instruction",
          value: "Repair docs/PLAN.md and the other blocking workflow documents listed in the diagnostics.",
          purpose: "Restore a valid workflow state.",
        };
      }
    } else if (
      repairTaskId !== null &&
      errorCodes.size > 0 &&
      [...errorCodes].every((code) => REVISE_REPAIRABLE_CODES.has(code))
    ) {
      nextAction = {
        kind: "cli-command",
        value: `${CLI} plan revise ${repairTaskId}`,
        purpose: "Repair the PLAN approval state before approving again.",
      };
    } else {
      nextAction = {
        kind: "instruction",
        value: "Resolve the blocking diagnostics in the workflow documents.",
        purpose: "Restore a consistent workflow state.",
      };
    }
  } else if (
    activeStage !== null &&
    backlog !== null &&
    backlog.tasks.length === 0 &&
    planStatus === "none"
  ) {
    nextAction = opencode
      ? {
          kind: "slash-command",
          value: "/dogent-backlog",
          purpose: "Populate the empty active-stage backlog.",
        }
      : {
          kind: "instruction",
          value:
            "Ask your coding agent to populate docs/BACKLOG.md from the active ROADMAP stage.",
          purpose: "Populate the empty active-stage backlog.",
        };
  } else if (queueHead?.status === "blocked") {
    nextAction = {
      kind: "instruction",
      value:
        "Resolve the blocker in docs/BACKLOG.md with a human decision before planning.",
      purpose: "Unblock the BACKLOG queue head.",
    };
  } else if (queueHead !== null && planStatus === "none") {
    nextAction = opencode
      ? {
          kind: "slash-command",
          value: "/dogent-plan",
          purpose: "Plan the queue-head task.",
        }
      : {
          kind: "instruction",
          value:
            "Ask your coding agent to prepare docs/PLAN.md for the queue-head task.",
          purpose: "Plan the queue-head task.",
        };
  } else if (planStatus === "draft") {
    if (openQuestionsDraft) {
      nextAction = {
        kind: "instruction",
        value:
          "Resolve and remove the Open questions in docs/PLAN.md before approval.",
        purpose: "Resolve open questions before requesting approval.",
      };
    } else if (planTaskId !== null) {
      nextAction = {
        kind: "cli-command",
        value: `${CLI} plan approve ${planTaskId}`,
        purpose: "Approve the draft PLAN for the queue-head task.",
      };
    } else {
      nextAction = {
        kind: "instruction",
        value: "Complete the draft docs/PLAN.md metadata before approval.",
        purpose: "Make the draft PLAN approvable.",
      };
    }
  } else if (planStatus === "approved") {
    nextAction = {
      kind: "cli-command",
      value: `${CLI} plan start`,
      purpose: "Start the approved PLAN.",
    };
  } else if (planStatus === "in-progress") {
    nextAction = opencode
      ? {
          kind: "slash-command",
          value: "/dogent-execute",
          purpose: "Execute the in-progress PLAN.",
        }
      : {
          kind: "instruction",
          value:
            "Ask your coding agent to execute the in-progress PLAN and present the completion report.",
          purpose: "Execute the in-progress PLAN.",
        };
  } else if (planStatus === "none" && queueHead === null) {
    if (data.tasks.total > 0 && data.tasks.done === data.tasks.total) {
      nextAction = {
        kind: "instruction",
        value:
          "Review the completed stage in docs/ROADMAP.md and finish it through the stage transition.",
        purpose: "Advance to the next ROADMAP stage.",
      };
    } else {
      nextAction = opencode
        ? {
            kind: "slash-command",
            value: "/dogent-backlog",
            purpose: "Add the next task to the active-stage backlog.",
          }
        : {
            kind: "instruction",
            value: "Ask your coding agent to add the next task to docs/BACKLOG.md.",
            purpose: "Add the next task to the active-stage backlog.",
          };
    }
  }

  data.nextAction = nextAction;
  return {
    status: blockingErrors.length > 0 ? "blocked" : "ok",
    data,
    diagnostics: sorted,
    human: humanStatusSummary(data),
  };
}

export function createStatusCommand(
  options: CreateStatusCommandOptions = {},
): CommandRegistration {
  return {
    name: "status",
    discovery: "installed",
    handler: (context) => runStatus(context, options),
  };
}
