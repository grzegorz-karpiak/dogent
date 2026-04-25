import {
  evaluateShellSafety,
  type ShellSafetyDenyDecision,
} from "./shell-safety.js";

export const HUMAN_ONLY_COMMANDS = [
  "plan approve",
  "plan revise",
  "plan discard",
  "recover",
  "init",
  "sync",
  "stage next",
] as const;

export type HumanOnlyCommand = (typeof HUMAN_ONLY_COMMANDS)[number];

export const SHELL_GUARD_RULE_ID = "GUARD_HUMAN_ONLY_SHELL" as const;

export interface ShellDenyDecision {
  effect: "deny";
  ruleId: typeof SHELL_GUARD_RULE_ID;
  category: "human-only-shell";
  command: HumanOnlyCommand;
  message: string;
}

const CLI_PREFIX = /^(?:npx(?:\s+-{1,2}[^\s]+)*\s+)?dogent(?=\s|$)/;
const PLAN_SUBCOMMANDS = new Set(["approve", "revise", "discard"]);
const SINGLE_COMMANDS = new Set(["recover", "init", "sync"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Best-effort classifier for the literal OpenCode V2 `shell` action (spec
 * §12.2, SPIKE 3). It matches only an invocation at the start of a resource
 * and never path-normalizes shell text.
 */
export function classifyHumanOnlyResource(
  resource: unknown,
): HumanOnlyCommand | undefined {
  if (typeof resource !== "string") return undefined;
  const normalized = resource.replace(/\s+/g, " ").trim();
  const match = CLI_PREFIX.exec(normalized);
  if (match === null) return undefined;

  const rest = normalized.slice(match[0].length).trim();
  if (rest.length === 0) return undefined;

  const tokens = rest.split(" ");
  let index = 0;
  while (index < tokens.length && tokens[index].startsWith("-")) index += 1;

  const first = tokens[index];
  const second = tokens[index + 1];
  if (first === "plan" && second !== undefined && PLAN_SUBCOMMANDS.has(second)) {
    return `plan ${second}` as HumanOnlyCommand;
  }
  if (first === "stage" && second === "next") return "stage next";
  if (first !== undefined && SINGLE_COMMANDS.has(first)) {
    return first as HumanOnlyCommand;
  }
  return undefined;
}

/**
 * Evaluates a permission event for the literal `shell` action only. It returns
 * a deny decision for a matched human-only CLI command and `undefined` when
 * OpenCode's base permission remains authoritative. Inputs are never mutated.
 */
export function evaluateShellPermission(
  event: unknown,
): ShellDenyDecision | undefined {
  if (!isRecord(event) || event.action !== "shell") return undefined;
  const resources = event.resources;
  if (!Array.isArray(resources)) return undefined;

  for (const resource of resources) {
    const command = classifyHumanOnlyResource(resource);
    if (command !== undefined) {
      return {
        effect: "deny",
        ruleId: SHELL_GUARD_RULE_ID,
        category: "human-only-shell",
        command,
        message: `dogent: human-only CLI command is denied for agent invocation (${command})`,
      };
    }
  }
  return undefined;
}

export type ShellGuardDecision = ShellDenyDecision | ShellSafetyDenyDecision;

/**
 * Evaluates the literal `shell` action across the human-only classifier and
 * Shell Command Safety rules. Human-only takes precedence; any internal error
 * produces no decision so OpenCode's base permission stays authoritative.
 */
export function evaluateShellDecision(
  event: unknown,
): ShellGuardDecision | undefined {
  try {
    return evaluateShellPermission(event) ?? evaluateShellSafety(event);
  } catch {
    return undefined;
  }
}
