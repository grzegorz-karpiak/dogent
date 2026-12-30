import { validateProject } from "../core/validation.js";
import { buildNoArgModel, parseDogentCommand, type DogentCommandParseResult, type DogentDispatchState, resolveDispatchState } from "../core/dogent-dispatch.js";
import { loadProjectSnapshot } from "../io/project-snapshot.js";
import { resolveWorkspace } from "./workspace.js";

interface TuiContextLike {
  location?: { directory?: string };
  ui: {
    dialog: { alert(options: { title: string; message: string }): Promise<void> };
    toast: { show(options: { title?: string; message: string; variant?: "info" | "success" | "warning" | "error" }): void };
  };
}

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

export function buildDogentHelpText(): string {
  return HELP_TEXT;
}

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
  if (state.blockingCodes.length > 0) {
    lines.push(`Blocking: ${state.blockingCodes.join(", ")}`);
  }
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
  if (!resolved.ok) {
    return { ok: false, message: resolved.message };
  }
  const snapshot = loadProjectSnapshot(resolved.root);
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
  return { ok: true, state: resolveDispatchState(validation) };
}

export type DogentTuiActionResult =
  | { kind: "help"; text: string }
  | { kind: "status"; text: string }
  | { kind: "error"; message: string }
  | { kind: "not-wired"; action: string; message: string };

export function planDogentTuiAction(input: string, directory: unknown): DogentTuiActionResult {
  const parsed: DogentCommandParseResult = parseDogentCommand(input);
  if (!parsed.ok) {
    return { kind: "error", message: `${parsed.message}` };
  }
  if (parsed.action === "help") {
    return { kind: "help", text: buildDogentHelpText() };
  }
  if (parsed.action === "none" || parsed.action === "status") {
    const resolved = resolveDogentStateFromDirectory(directory);
    if (!resolved.ok) {
      return { kind: "error", message: `Dōgent: ${resolved.message}` };
    }
    return { kind: "status", text: formatNoArgText(resolved.state) };
  }
  return {
    kind: "not-wired",
    action: parsed.action,
    message: `Dōgent: '/dogent ${parsed.action}' is recognized but not wired in this TUI step yet (no mutation performed).`,
  };
}

async function showText(ctx: TuiContextLike, title: string, text: string): Promise<void> {
  try {
    await ctx.ui.dialog.alert({ title, message: text });
  } catch {
    // Fallback: toast if dialog alert is unavailable.
    ctx.ui.toast.show({ title, message: text, variant: "info" });
  }
}

export async function handleDogentTuiInput(ctx: TuiContextLike, input: string | undefined): Promise<void> {
  const dir = (ctx.location as { directory?: string } | undefined)?.directory;
  const planned = planDogentTuiAction(input ?? "", dir);
  switch (planned.kind) {
    case "help":
      await showText(ctx, "Dōgent help", planned.text);
      return;
    case "status":
      await showText(ctx, "Dōgent", planned.text);
      return;
    case "error":
      ctx.ui.toast.show({ title: "Dōgent", message: planned.message, variant: "error" });
      return;
    case "not-wired":
      ctx.ui.toast.show({ title: "Dōgent", message: planned.message, variant: "warning" });
      return;
  }
}

const dogentTuiPlugin = {
  id: "dogent",
  async setup(ctx: any) {
    ctx.keymap.layer(() => ({
      commands: [
        {
          id: "dogent.command",
          title: "Dōgent",
          description: "Run Dōgent workflow command",
          slash: { name: "dogent", arguments: true },
          run: async (input?: string) => {
            await handleDogentTuiInput(ctx, input);
          },
        },
      ],
    }));
  },
};

export default dogentTuiPlugin;
