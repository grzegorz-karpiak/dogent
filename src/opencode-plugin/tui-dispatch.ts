import type { DogentAction } from "../core/dogent-dispatch.js";
import { parseDogentCommand, responsibilityForAction } from "../core/dogent-dispatch.js";
import { loadProjectSnapshot } from "../io/project-snapshot.js";
import { resolveWorkspace } from "./workspace.js";
import { validateProject } from "../core/validation.js";
import { buildNoArgModel, type DogentDispatchState, resolveDispatchState } from "../core/dogent-dispatch.js";
import { runDeterministicTuiAction } from "./tui-actions.js";

const HELP_TEXT = [
  "Dōgent (/dogent)",
  "",
  "Usage:",
  "  /dogent            Show state-aware next actions (read-only)",
  "  /dogent help       Show this help",
  "  /dogent status     Show workflow status summary (read-only)",
  "  /dogent plan       Plan queue-head task (Planner, wired in later S7 step)",
  "  /dogent execute    Execute approved plan (Executor, wired in later S7 step)",
  "  /dogent approve    Approve plan (deterministic, confirmation; wired in later S7 step)",
  "  /dogent done       Complete task (deterministic, confirmation; wired in later S7 step)",
  "  /dogent start      Start approved plan (deterministic; wired in later S7 step)",
  "  /dogent backlog    Populate/refine backlog (Planner, wired in later S7 step)",
  "  /dogent roadmap    Refine roadmap (Planner, wired in later S7 step)",
  "  /dogent clarify    Clarify ambiguity (Planner, wired in later S7 step)",
  "",
  "Notes:",
  "- This command does not mutate workflow state.",
  "- Approve/done will require explicit confirmation when wired.",
  "- Unknown actions are rejected.",
].join("\n");

export function buildDogentHelpText(): string { return HELP_TEXT; }

export function formatDispatchStateSummary(state: DogentDispatchState): string {
  const lines: string[] = [];
  lines.push("Dōgent status");
  if (state.terminal) {
    lines.push("Stage: Project complete");
  } else if (state.stage.id === null) {
    lines.push(`Stage: unavailable (${state.stage.status ?? "invalid"})`);
  } else {
    lines.push(`Stage: ${state.stage.id} - ${state.stage.title ?? ""} (${state.stage.status ?? "unknown"})`);
  }
  if (!state.terminal) {
    lines.push(`Tasks: ${state.tasks.done}/${state.tasks.total} done; queue head: ${state.queueHead === null ? "none" : `${state.queueHead.id} (${state.queueHead.status})`}${state.tasks.blocked ? " [blocked]" : ""}`);
    lines.push(`Plan: ${state.plan.status}${state.plan.taskId === null ? "" : ` for ${state.plan.taskId}`} (${state.plan.valid ? "valid" : `invalid: ${state.plan.reason ?? "unknown"}`})`);
  }
  lines.push(`Targets: ${state.targets.length === 0 ? "none" : state.targets.join(", ")}`);
  if (state.blockingCodes.length > 0) lines.push(`Blocking: ${state.blockingCodes.join(", ")}`);
  return lines.join("\n");
}

export function formatNoArgText(state: DogentDispatchState): string {
  const model = buildNoArgModel(state);
  const lines = [formatDispatchStateSummary(state), ""];
  if (model.recommendations.length === 0) {
    lines.push("Next: none");
  } else {
    lines.push("Recommended next actions (no mutation performed):");
    for (const rec of model.recommendations) {
      const confirm = rec.requiresConfirmation ? " [confirmation required when executed]" : "";
      lines.push(`- ${rec.label} — ${rec.purpose}${confirm}`);
    }
  }
  return lines.join("\n");
}

export function resolveDogentStateFromDirectory(directory: unknown): { ok: true; state: DogentDispatchState } | { ok: false; message: string } {
  const resolved = resolveWorkspace(directory);
  if (!resolved.ok) return { ok: false, message: resolved.message };
  const snapshot = loadProjectSnapshot(resolved.root);
  const validation = validateProject({
    config: snapshot.config,
    lock: snapshot.lock,
    roadmap: snapshot.roadmap,
    backlog: snapshot.backlog,
    activePlan: snapshot.activePlan,
    approvals: snapshot.approvals,
    archives: snapshot.archives,
    managedBlocks: { agentsMd: snapshot.agentsMd, gitignore: snapshot.gitignore },
    projectSkills: snapshot.projectSkills,
    opencodeConfig: snapshot.opencodeConfigPath !== null ? snapshot.opencodeConfig : undefined,
  });
  return { ok: true, state: resolveDispatchState(validation) };
}

export type KnownAgent = "dogent-planner" | "dogent-executor";
export type ActiveAgentIdentity = KnownAgent | "unknown";

export type RoutingDecision =
  | { kind: "noop"; action: DogentAction; agent: KnownAgent }
  | { kind: "route"; action: DogentAction; requiredAgent: KnownAgent; activeAgent: KnownAgent | "other" }
  | { kind: "new_session"; action: DogentAction; requiredAgent: KnownAgent }
  | { kind: "fallback"; action: DogentAction; requiredAgent: KnownAgent; reason: "unknown_identity" | "unsupported_runtime" }
  | { kind: "local"; action: DogentAction }
  | { kind: "invalid"; message: string };

const PLANNER_ACTIONS = new Set<DogentAction>(["roadmap", "backlog", "plan", "clarify"]);
const EXECUTOR_ACTIONS = new Set<DogentAction>(["execute"]);

export function requiredAgentForAction(action: DogentAction): KnownAgent | null {
  if (PLANNER_ACTIONS.has(action)) return "dogent-planner";
  if (EXECUTOR_ACTIONS.has(action)) return "dogent-executor";
  return null;
}

export function normalizeActiveAgent(value: unknown): ActiveAgentIdentity | "other" {
  if (value === "dogent-planner" || value === "dogent-executor") return value;
  if (value === "unknown" || value === null || value === undefined || value === "") return "unknown";
  if (typeof value !== "string") return "unknown";
  const normalized = value.trim();
  if (normalized === "dogent-planner" || normalized === "dogent-executor") return normalized;
  if (normalized.length === 0) return "unknown";
  return "other";
}

export function resolveRoutingDecision(input: {
  action: DogentAction;
  activeAgent: unknown;
  hasActiveSession?: boolean;
}): RoutingDecision {
  const { action } = input;
  const responsibility = responsibilityForAction(action);
  if (responsibility === "local" || responsibility === "deterministic") {
    return { kind: "local", action };
  }
  const requiredAgent = requiredAgentForAction(action);
  if (requiredAgent === null) {
    return { kind: "local", action };
  }
  const active = normalizeActiveAgent(input.activeAgent);
  if (active === "unknown") {
    if (input.hasActiveSession === false) {
      return { kind: "new_session", action, requiredAgent };
    }
    return { kind: "fallback", action, requiredAgent, reason: "unknown_identity" };
  }
  if (active === requiredAgent) {
    return { kind: "noop", action, agent: requiredAgent };
  }
  return { kind: "route", action, requiredAgent, activeAgent: active };
}

export function manualFallbackMessage(action: DogentAction, requiredAgent: KnownAgent): string {
  const agentLabel = requiredAgent === "dogent-planner" ? "Planner" : "Executor";
  return `Dōgent: active agent identity is unknown or not the required ${agentLabel} (${requiredAgent}). ` +
    `No routing was attempted (no guess, no agent switch). ` +
    `Run '/dogent ${action}' from a ${requiredAgent} session, or switch manually to ${requiredAgent} and retry.`;
}

function noSessionRouteMessage(action: DogentAction, requiredAgent: KnownAgent): string {
  return `Dōgent: no active session was found and an isolated ${requiredAgent} session could not be created. ` +
    `No agent switch attempted. Run '/dogent ${action}' manually in ${requiredAgent}.`;
}

function currentSessionPromptMessage(action: DogentAction, agent: KnownAgent): string {
  return `Dōgent: active agent is ${agent}, but the current session cannot accept '/dogent ${action}' ` +
    `(session or prompt API unavailable). No agent switch attempted. Run '/dogent ${action}' manually in ${agent}.`;
}

export interface TuiSessionLike {
  create?: (input: Record<string, unknown>) => Promise<{ id?: string; sessionID?: string } | unknown>;
  prompt?: (input: Record<string, unknown>) => Promise<unknown>;
}

export interface TuiRoutingRuntime {
  activeAgent: unknown;
  sessionID?: string;
  directory?: string;
  sessionApi?: TuiSessionLike;
  navigate?: (sessionID: string) => void;
}

export interface RouteActionResult {
  kind: "noop" | "routed" | "fallback" | "error";
  message: string;
}

function actionPromptText(action: DogentAction, args: string): string {
  const suffix = args.trim() === "" ? "" : ` ${args.trim()}`;
  return `/dogent ${action}${suffix}`.trim();
}

export async function routeAgentAction(
  input: { action: DogentAction; args: string },
  runtime: TuiRoutingRuntime,
): Promise<RouteActionResult> {
  const hasActiveSession = typeof runtime.sessionID === "string" && runtime.sessionID.length > 0;
  const decision = resolveRoutingDecision({
    action: input.action,
    activeAgent: runtime.activeAgent,
    hasActiveSession,
  });
  if (decision.kind === "local") {
    return { kind: "error", message: `Dōgent: action '${input.action}' does not require agent routing.` };
  }
  if (decision.kind === "fallback") {
    return { kind: "fallback", message: manualFallbackMessage(input.action, decision.requiredAgent) };
  }

  const promptText = actionPromptText(input.action, input.args);

  // Correct active agent: no-op routing / no switch instruction. Send to current session when available.
  if (decision.kind === "noop") {
    if (runtime.sessionID && runtime.sessionApi?.prompt) {
      await runtime.sessionApi.prompt({ sessionID: runtime.sessionID, text: promptText });
      return { kind: "noop", message: `Dōgent: sent '/dogent ${input.action}' to current ${decision.agent} session.` };
    }
    return { kind: "fallback", message: currentSessionPromptMessage(input.action, decision.agent) };
  }

  // Known wrong agent or no active session: create an isolated session for the required agent. Never switchAgent.
  if (decision.kind !== "route" && decision.kind !== "new_session") {
    return { kind: "error", message: `Dōgent: unsupported routing decision for '${input.action}'.` };
  }
  if (runtime.sessionApi?.create && runtime.sessionApi?.prompt) {
    const created = await runtime.sessionApi.create({
      agent: decision.requiredAgent,
      ...(runtime.directory ? { location: { directory: runtime.directory } } : {}),
      title: `Dōgent ${input.action}`,
    }) as { id?: string; sessionID?: string } | null | undefined;
    const newSessionID = typeof created?.sessionID === "string" ? created.sessionID : (typeof created?.id === "string" ? created.id : undefined);
    if (newSessionID) {
      await runtime.sessionApi.prompt({ sessionID: newSessionID, text: promptText });
      if (decision.kind === "new_session") {
        runtime.navigate?.(newSessionID);
        return { kind: "routed", message: `Dōgent: started '/dogent ${input.action}' in a new ${decision.requiredAgent} session.` };
      }
      return { kind: "routed", message: `Dōgent: routed '/dogent ${input.action}' to isolated ${decision.requiredAgent} session.` };
    }
  }

  if (decision.kind === "new_session") {
    return { kind: "fallback", message: noSessionRouteMessage(input.action, decision.requiredAgent) };
  }
  return {
    kind: "fallback",
    message: `Dōgent: cannot safely route '/dogent ${input.action}' (isolated session unavailable). No agent switch attempted. Run manually in ${decision.requiredAgent}.`,
  };
}

export interface TuiDispatchSelectOption<T = string> {
  title: string;
  value: T;
  description?: string;
  footer?: string;
  category?: string;
  disabled?: boolean;
}

export interface TuiDispatchUi {
  dialog: {
    alert(options: { title: string; message: string }): Promise<void>;
    confirm(options: { title: string; message: string }): Promise<boolean | undefined>;
    select?<T = string>(options: {
      title: string;
      placeholder?: string;
      options: Array<TuiDispatchSelectOption<T>>;
      current?: T;
    }): Promise<T | undefined>;
  };
  toast: { show(options: { title?: string; message: string; variant?: "info" | "success" | "warning" | "error" }): void };
  router?: {
    navigate?: (destination: { type: "session"; sessionID: string }) => void;
  };
}

export interface TuiDispatchContextLike {
  location?: { directory?: string };
  sessionID?: string;
  agent?: unknown;
  client?: { session?: TuiSessionLike };
  ui: TuiDispatchUi;
}

function currentTaskIdFromState(directory: unknown): string | null {
  const resolved = resolveDogentStateFromDirectory(directory);
  if (!resolved.ok) return null;
  return resolved.state.plan.taskId ?? resolved.state.queueHead?.id ?? null;
}

async function runDeterministicCommand(
  command: "plan approve" | "plan start" | "task done",
  args: string[],
  cwd: string,
): Promise<{ ok: boolean; message: string }> {
  return runDeterministicTuiAction(command, args, cwd);
}

function onboardingMessage(reason: string): string {
  return [
    "Dōgent guided onboarding (no mutation performed).",
    "",
    `State unavailable: ${reason}`,
    "",
    "Next steps:",
    "- Run `dogent init` in a terminal in your project directory to initialize Dōgent.",
    "- Or open OpenCode in a directory that already contains an initialized Dōgent project.",
    "- Then run `/dogent` again for state-aware next actions.",
  ].join("\n");
}

async function showUnavailableStateGuidance(ctx: TuiDispatchContextLike, reason: string): Promise<void> {
  const message = onboardingMessage(reason);
  await ctx.ui.dialog.alert({ title: "Dōgent onboarding", message });
}

type SelectOption = TuiDispatchSelectOption<string>;

function buildNoArgSelectOptions(state: DogentDispatchState): SelectOption[] {
  const model = buildNoArgModel(state);
  const options: SelectOption[] = [];
  for (const rec of model.recommendations) {
    if (typeof rec.action !== "string" || rec.action.trim() === "") continue;
    options.push({
      title: rec.label,
      value: rec.action,
      description: `${rec.purpose}${rec.requiresConfirmation ? " (confirmation required when executed)" : ""}`,
    });
  }
  if (!options.some((o) => o.value === "status")) {
    options.push({ title: "Show status", value: "status", description: "Read-only workflow status summary." });
  }
  options.push({ title: "Help", value: "help", description: "Show /dogent usage." });
  options.push({ title: "Close", value: "__close__", description: "Cancel (no decision, no mutation)." });
  return options;
}

async function dispatchSelectedAction(ctx: TuiDispatchContextLike, action: string): Promise<void> {
  // Treat only known actions as selectable; anything else is a safe no-op.
  const known = new Set(["status", "help", "plan", "backlog", "roadmap", "clarify", "execute", "approve", "done", "start"]);
  if (!known.has(action)) return;
  await handleDogentTuiDispatch(ctx, action === "status" ? "status" : action === "help" ? "help" : action);
}

export async function handleDogentTuiDispatch(ctx: TuiDispatchContextLike, input: string | undefined): Promise<void> {
  const dir = (ctx.location as { directory?: string } | undefined)?.directory;
  const parsed = parseDogentCommand(input ?? "");
  if (!parsed.ok) {
    ctx.ui.toast.show({ title: "Dōgent", message: parsed.message, variant: "error" });
    return;
  }

  if (parsed.action === "help") {
    await ctx.ui.dialog.alert({ title: "Dōgent help", message: buildDogentHelpText() });
    return;
  }

  if (parsed.action === "status") {
    const resolved = resolveDogentStateFromDirectory(dir);
    if (!resolved.ok) {
      await showUnavailableStateGuidance(ctx, resolved.message);
      return;
    }
    await ctx.ui.dialog.alert({ title: "Dōgent", message: formatNoArgText(resolved.state) });
    return;
  }

  if (parsed.action === "none") {
    const resolved = resolveDogentStateFromDirectory(dir);
    if (!resolved.ok) {
      await showUnavailableStateGuidance(ctx, resolved.message);
      return;
    }
    if (typeof ctx.ui.dialog.select === "function") {
      const options = buildNoArgSelectOptions(resolved.state);
      const selected = await ctx.ui.dialog.select({
        title: "Dōgent",
        placeholder: "Select next action",
        options,
      });
      if (typeof selected !== "string" || selected.trim() === "" || selected === "__close__") {
        ctx.ui.toast.show({ title: "Dōgent", message: "Dōgent: cancelled (no decision, no mutation); cancelled (no mutation performed).", variant: "info" });
        return;
      }
      await dispatchSelectedAction(ctx, selected);
      return;
    }
    // Fallback when select is unavailable: read-only alert (no mutation).
    await ctx.ui.dialog.alert({ title: "Dōgent", message: formatNoArgText(resolved.state) });
    return;
  }

  // For mutating/routing actions, unresolved workspace/state is a safe stop (no mutation).
  if (parsed.action === "approve" || parsed.action === "done" || parsed.action === "start") {
    const root = typeof dir === "string" ? resolveWorkspace(dir) : null;
    const rootPath = root && root.ok ? root.root : (typeof dir === "string" ? dir : null);
    if (!rootPath) {
      await showUnavailableStateGuidance(ctx, "workspace root could not be resolved");
      return;
    }
    // Also ensure project state is resolvable before deterministic mutation.
    const state = resolveDogentStateFromDirectory(dir);
    if (!state.ok) {
      await showUnavailableStateGuidance(ctx, state.message);
      return;
    }
    const taskId = parsed.args.trim() !== "" ? parsed.args.trim().split(/\s+/)[0] : (state.state.plan.taskId ?? state.state.queueHead?.id ?? null);
    const command = parsed.action === "approve" ? "plan approve" : parsed.action === "done" ? "task done" : "plan start";
    const args = parsed.action === "start" ? [] : (taskId ? [taskId, "--yes"] : ["--yes"]);
    const confirmMessage = parsed.action === "approve"
      ? `Approve plan${taskId ? ` for ${taskId}` : ""}? This records approval (deterministic).`
      : parsed.action === "done"
        ? `Complete task${taskId ? ` ${taskId}` : ""}? This runs the declared verification and closes the task on success (deterministic).`
        : "Start the approved plan? This marks the plan in-progress (deterministic).";
    const confirmed = await ctx.ui.dialog.confirm({ title: "Dōgent confirmation", message: confirmMessage });
    if (confirmed !== true) {
      ctx.ui.toast.show({ title: "Dōgent", message: `Dōgent: ${command} cancelled (no decision, no mutation); cancelled (no mutation performed).`, variant: "info" });
      return;
    }
    const result = await runDeterministicCommand(command, args, rootPath);
    if (result.ok) {
      ctx.ui.toast.show({ title: "Dōgent", message: result.message, variant: "success" });
      await ctx.ui.dialog.alert({ title: "Dōgent", message: result.message });
    } else {
      ctx.ui.toast.show({ title: "Dōgent", message: result.message, variant: "error" });
      await ctx.ui.dialog.alert({ title: "Dōgent", message: result.message });
    }
    return;
  }

  // Agent actions: safe routing, no guessing, no switchAgent.
  const activeAgent = ctx.agent ?? "unknown";
  const routed = await routeAgentAction({ action: parsed.action, args: parsed.args }, {
    activeAgent,
    sessionID: ctx.sessionID,
    directory: typeof dir === "string" ? dir : undefined,
    sessionApi: ctx.client?.session as TuiSessionLike | undefined,
    navigate: ctx.ui.router?.navigate
      ? (sessionID) => ctx.ui.router?.navigate?.({ type: "session", sessionID })
      : undefined,
  });
  const variant = routed.kind === "error" ? "error" : routed.kind === "fallback" ? "warning" : "info";
  ctx.ui.toast.show({ title: "Dōgent", message: routed.message, variant });
  if (routed.kind === "fallback") {
    await ctx.ui.dialog.alert({ title: "Dōgent routing", message: routed.message });
  }
}
