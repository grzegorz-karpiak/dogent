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

export async function handleDogentTuiInput(ctx: any, input: string | undefined): Promise<void> {
  await handleDogentTuiDispatch(ctx, input);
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
