import { buildDogentHelpText, formatDispatchStateSummary, formatNoArgText, handleDogentTuiDispatch, resolveDogentStateFromDirectory } from "./tui-dispatch.js";
import { parseDogentCommand, type DogentCommandParseResult } from "../core/dogent-dispatch.js";

export { buildDogentHelpText, formatDispatchStateSummary, formatNoArgText, resolveDogentStateFromDirectory };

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

function activeTuiSessionID(ctx: any): string | undefined {
  const route = ctx.ui?.router?.current?.();
  if (route?.type === "home") return undefined;
  if (route?.type === "session" && typeof route.sessionID === "string") return route.sessionID;
  const tabs = ctx.ui?.tabs?.list?.();
  if (Array.isArray(tabs)) {
    const active = tabs.find((tab) => tab?.active === true);
    if (active && typeof active.sessionID === "string") return active.sessionID;
  }
  return undefined;
}

export function adaptTuiDispatchContext(ctx: any): any {
  const sessionID = activeTuiSessionID(ctx);
  const agent = sessionID ? ctx.data?.session?.get?.(sessionID)?.agent : undefined;
  const location = ctx.location ?? ctx.data?.location?.default?.();
  return {
    location,
    sessionID,
    agent,
    client: ctx.client,
    ui: ctx.ui,
  };
}

export async function handleDogentTuiInput(ctx: any, input: string | undefined): Promise<void> {
  await handleDogentTuiDispatch(adaptTuiDispatchContext(ctx), input);
}

const dogentTuiPlugin = {
  id: "dogent",
  async setup(ctx: any) {
    ctx.keymap.layer(() => ({
      mode: "global",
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
