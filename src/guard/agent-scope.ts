import { isSafeAgentId } from "./audit.js";

export const MANAGED_AGENT_IDS = {
  planner: "dogent-planner",
  executor: "dogent-executor",
} as const;

export const AGENT_SCOPES = ["planner", "executor", "native", "unresolved"] as const;

export type AgentScope = (typeof AGENT_SCOPES)[number];

/**
 * Classifies a permission-event agent identity for Dōgent guard decisions.
 *
 * Pure and deny-safe: only exact managed IDs resolve to managed scopes, other
 * safe runtime IDs resolve to native, and any missing/malformed/unsafe value
 * resolves to unresolved (fail closed by callers).
 */
export function classifyAgentScope(agent: unknown): AgentScope {
  if (agent === MANAGED_AGENT_IDS.planner) return "planner";
  if (agent === MANAGED_AGENT_IDS.executor) return "executor";
  if (isSafeAgentId(agent)) return "native";
  return "unresolved";
}
