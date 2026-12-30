import type { Diagnostic } from "./diagnostics.js";
import type { BacklogTaskStatus } from "./parsers/backlog.js";
import type { ActivePlanStatus } from "./state-machine.js";
import type { CoreValidationResult } from "./validation.js";

export const DOGENT_ACTIONS = [
  "none",
  "help",
  "status",
  "roadmap",
  "backlog",
  "plan",
  "clarify",
  "execute",
  "approve",
  "done",
  "start",
] as const;

export type DogentAction = (typeof DOGENT_ACTIONS)[number];

export type DogentResponsibility = "planner" | "executor" | "deterministic" | "local";

export const DOGENT_ACTION_RESPONSIBILITY: Record<DogentAction, DogentResponsibility> = {
  none: "local",
  help: "local",
  status: "deterministic",
  roadmap: "planner",
  backlog: "planner",
  plan: "planner",
  clarify: "planner",
  execute: "executor",
  approve: "deterministic",
  done: "deterministic",
  start: "deterministic",
};

const KNOWN_ACTIONS = new Set<string>(DOGENT_ACTIONS.filter((action) => action !== "none"));

export interface DogentCommandParseOk {
  ok: true;
  action: DogentAction;
  /** Raw argument string after the action token (trimmed of outer whitespace). */
  args: string;
  /** Original input. */
  raw: string;
}

export interface DogentCommandParseError {
  ok: false;
  action: "unknown";
  /** The unrecognized first token (lowercased as parsed). */
  token: string;
  args: string;
  raw: string;
  message: string;
}

export type DogentCommandParseResult = DogentCommandParseOk | DogentCommandParseError;

/**
 * Deterministically parses a `/dogent` argument string.
 * No filesystem access, no mutation, no guessing.
 */
export function parseDogentCommand(input: string): DogentCommandParseResult {
  const raw = input;
  const trimmed = raw.trim();
  if (trimmed === "") {
    return { ok: true, action: "none", args: "", raw };
  }
  const match = /^(\S+)(?:\s+([\s\S]*))?$/.exec(trimmed);
  const tokenRaw = match?.[1] ?? trimmed;
  const token = tokenRaw.toLowerCase();
  const args = (match?.[2] ?? "").trim();
  if (!KNOWN_ACTIONS.has(token)) {
    return {
      ok: false,
      action: "unknown",
      token,
      args,
      raw,
      message: `Unknown /dogent action '${tokenRaw}'. Use /dogent help to see supported actions.`,
    };
  }
  return { ok: true, action: token as DogentAction, args, raw };
}

export function responsibilityForAction(action: DogentAction): DogentResponsibility {
  return DOGENT_ACTION_RESPONSIBILITY[action];
}

export interface DogentDispatchState {
  valid: boolean;
  terminal: boolean;
  stage: {
    id: string | null;
    title: string | null;
    status: "planned" | "in-progress" | "done" | "complete" | null;
  };
  tasks: { done: number; total: number; blocked: boolean };
  queueHead: { id: string; status: BacklogTaskStatus } | null;
  plan: {
    status: ActivePlanStatus;
    taskId: string | null;
    valid: boolean;
    reason: string | null;
    hasOpenQuestions: boolean;
  };
  targets: string[];
  opencodeTarget: boolean;
  blockingCodes: string[];
}

function errorCodes(diagnostics: readonly Diagnostic[]): string[] {
  return diagnostics
    .filter((item) => item.severity === "error")
    .map((item) => item.code);
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)];
}

/**
 * Derives a normalized dispatch state from existing validation/workflow domain.
 * Pure: no I/O, no mutation.
 */
export function resolveDispatchState(result: CoreValidationResult): DogentDispatchState {
  const workflow = result.workflow;
  const roadmapStages = result.roadmap?.stages ?? [];
  const backlog = workflow?.backlog ?? null;
  const queueHead = workflow?.queueHead ?? null;
  const plan = workflow?.plan ?? null;
  const planStatus: ActivePlanStatus = workflow?.planStatus ?? "none";

  const blockingCodes = unique(errorCodes(result.diagnostics));
  const hasBlockingErrors = blockingCodes.length > 0;

  const activeStages = roadmapStages.filter((stage) => stage.status === "in-progress");
  const activeStage = activeStages.length === 1 ? activeStages[0] : null;
  const allStagesDone = roadmapStages.length > 0 && roadmapStages.every((stage) => stage.status === "done");

  const terminal =
    allStagesDone &&
    backlog !== null &&
    backlog.stage === "complete" &&
    planStatus === "none" &&
    workflow !== null &&
    !hasBlockingErrors;

  const hasOpenQuestions = planStatus === "draft" && (plan?.openQuestions.length ?? 0) > 0;

  let planValid = true;
  let planReason: string | null = null;
  if (hasOpenQuestions) {
    planValid = false;
    planReason = "OPEN_QUESTIONS";
  } else if (planStatus === "invalid") {
    planValid = false;
    planReason = blockingCodes[0] ?? "INVALID_PLAN";
  } else if (planStatus !== "none" && hasBlockingErrors) {
    planValid = false;
    planReason = blockingCodes[0] ?? "INVALID_STATE";
  }

  const targets = result.targets === null ? [] : [...result.targets];

  return {
    valid: result.valid,
    terminal,
    stage: terminal
      ? { id: null, title: null, status: "complete" }
      : activeStage === null
        ? { id: null, title: null, status: null }
        : { id: activeStage.id, title: activeStage.title, status: "in-progress" },
    tasks: {
      done: backlog === null ? 0 : backlog.tasks.filter((task) => task.status === "done").length,
      total: backlog?.tasks.length ?? 0,
      blocked: queueHead?.status === "blocked",
    },
    queueHead: queueHead === null ? null : { id: queueHead.id, status: queueHead.status },
    plan: {
      status: planStatus,
      taskId: plan?.metadata.task ?? null,
      valid: planValid,
      reason: planReason,
      hasOpenQuestions,
    },
    targets,
    opencodeTarget: targets.includes("opencode"),
    blockingCodes,
  };
}

export interface DogentRecommendation {
  /** `/dogent` action to invoke, or null for a non-command instruction. */
  action: DogentAction | null;
  /** Human-facing label/command hint. */
  label: string;
  purpose: string;
  responsibility: DogentResponsibility | "instruction";
  /** Always false for no-arg model (recommendations never mutate). */
  mutating: false;
  /** True when the action would need explicit confirmation before execution. */
  requiresConfirmation: boolean;
}

export interface DogentNoArgModel {
  state: DogentDispatchState;
  recommendations: DogentRecommendation[];
}

function rec(
  action: DogentAction | null,
  label: string,
  purpose: string,
  requiresConfirmation = false,
): DogentRecommendation {
  const responsibility: DogentRecommendation["responsibility"] =
    action === null ? "instruction" : DOGENT_ACTION_RESPONSIBILITY[action];
  return { action, label, purpose, responsibility, mutating: false, requiresConfirmation };
}

/**
 * Builds a no-mutation, state-aware model for `/dogent` with no arguments.
 * Recommendations are deterministic and never perform side effects.
 */
export function buildNoArgModel(state: DogentDispatchState): DogentNoArgModel {
  if (state.terminal) {
    return { state, recommendations: [] };
  }

  const recommendations: DogentRecommendation[] = [];
  const blocking = state.blockingCodes.length > 0;

  if (blocking) {
    if (state.plan.status === "invalid") {
      recommendations.push(rec(null, "npx --no-install dogent plan discard <task-id>", "Discard the invalid draft PLAN before planning again."));
    } else {
      recommendations.push(rec("status", "/dogent status", "Review blocking diagnostics before taking workflow actions."));
    }
    return { state, recommendations };
  }

  if (state.stage.status === "in-progress" && state.tasks.total === 0 && state.plan.status === "none") {
    recommendations.push(rec("backlog", "/dogent backlog", "Populate the empty active-stage backlog."));
    return { state, recommendations };
  }

  if (state.tasks.blocked) {
    recommendations.push(rec(null, "Resolve blocker in docs/BACKLOG.md", "Unblock the queue-head task before planning."));
    return { state, recommendations };
  }

  if (state.queueHead !== null && state.plan.status === "none") {
    recommendations.push(rec("plan", "/dogent plan", "Plan the queue-head task."));
    return { state, recommendations };
  }

  if (state.plan.status === "draft") {
    if (state.plan.hasOpenQuestions) {
      recommendations.push(rec("clarify", "/dogent clarify", "Resolve open questions before requesting approval."));
    } else {
      recommendations.push(rec("approve", "/dogent approve", "Approve the draft PLAN (deterministic, confirmation required).", true));
    }
    return { state, recommendations };
  }

  if (state.plan.status === "approved") {
    recommendations.push(rec("start", "/dogent start", "Start the approved PLAN (deterministic state transition).", true));
    return { state, recommendations };
  }

  if (state.plan.status === "in-progress") {
    recommendations.push(rec("execute", "/dogent execute", "Execute the in-progress PLAN."));
    return { state, recommendations };
  }

  if (state.queueHead === null && state.tasks.total > 0 && state.tasks.done === state.tasks.total) {
    recommendations.push(rec(null, "Review stage and run stage transition", "Advance to the next ROADMAP stage after human review."));
    return { state, recommendations };
  }

  recommendations.push(rec("status", "/dogent status", "Review project status and choose the next action."));
  return { state, recommendations };
}

export interface DogentDispatchResult {
  input: DogentCommandParseResult;
  responsibility: DogentResponsibility | null;
  /** Present for no-arg input when state is provided. */
  model: DogentNoArgModel | null;
}

/**
 * Convenience pure dispatcher: parse input, map responsibility, and attach
 * no-arg model when action is none and state is provided.
 */
export function dispatchDogentCommand(
  input: string,
  state?: DogentDispatchState,
): DogentDispatchResult {
  const parsed = parseDogentCommand(input);
  if (!parsed.ok) {
    return { input: parsed, responsibility: null, model: null };
  }
  const responsibility = responsibilityForAction(parsed.action);
  const model = parsed.action === "none" && state !== undefined ? buildNoArgModel(state) : null;
  return { input: parsed, responsibility, model };
}
