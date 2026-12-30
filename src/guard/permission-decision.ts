import { normalizeProjectPath } from "../core/paths.js";
import {
  validateProject,
  type CoreValidationInput,
} from "../core/validation.js";
import { classifyAgentScope, MANAGED_AGENT_IDS } from "./agent-scope.js";
import type { GuardCategory } from "./audit.js";
import {
  buildProtectedPathSet,
  classifyProtectedPath,
} from "./protected-paths.js";
import { evaluateShellDecision } from "./shell.js";

export const GUARD_RULE_IDS = [
  "GUARD_INVALID_RESOURCE",
  "GUARD_PROTECTED_PATH",
  "GUARD_PROTECTED_ANCESTOR",
  "GUARD_PROTECTED_SKILL_NAMESPACE",
  "GUARD_WORKFLOW_DOCUMENT_ROLE",
  "GUARD_ORDINARY_FILE_ROLE",
  "GUARD_PLAN_GATE_DENIED",
  "GUARD_CONFIG_INVALID",
  "GUARD_HUMAN_ONLY_SHELL",
  "SHELL_DISK_FORMAT",
  "SHELL_RAW_DEVICE_WRITE",
] as const;

export type GuardRuleId = (typeof GUARD_RULE_IDS)[number];

export const WORKFLOW_DOCUMENT_PATHS = [
  "docs/ROADMAP.md",
  "docs/BACKLOG.md",
  "docs/PLAN.md",
] as const;

export const GUARD_AGENTS = MANAGED_AGENT_IDS;

export interface GuardDenyDecision {
  effect: "deny";
  ruleId: GuardRuleId;
  category: GuardCategory;
  message: string;
  /** Shared-core diagnostic codes that caused this denial, when any. */
  diagnosticCodes: readonly string[];
  /** Classified human-only command for shell denials only. */
  command?: string;
}

/** `null` means no Dōgent override; the value is never `allow` or `ask`. */
export type GuardDecision = GuardDenyDecision | null;

const WILDCARD_PATTERN = /[*?[\]{}]/;
const WORKFLOW_DOCUMENTS = new Set<string>(WORKFLOW_DOCUMENT_PATHS);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function deny(
  ruleId: GuardRuleId,
  category: GuardCategory,
  message: string,
  diagnosticCodes: readonly string[] = [],
): GuardDenyDecision {
  return { effect: "deny", ruleId, category, message, diagnosticCodes };
}

function normalizedResources(
  resources: unknown,
): { resources: string[]; denial: GuardDenyDecision | null } {
  if (!Array.isArray(resources) || resources.length === 0) {
    return {
      resources: [],
      denial: deny(
        "GUARD_INVALID_RESOURCE",
        "invalid-resource",
        "Permission edit event has no path resources and is denied.",
      ),
    };
  }

  const paths: string[] = [];
  for (const raw of resources) {
    if (typeof raw !== "string" || raw.length === 0) {
      return {
        resources: [],
        denial: deny(
          "GUARD_INVALID_RESOURCE",
          "invalid-resource",
          "Permission edit resource must be a non-empty project-relative path.",
        ),
      };
    }
    if (WILDCARD_PATTERN.test(raw)) {
      return {
        resources: [],
        denial: deny(
          "GUARD_INVALID_RESOURCE",
          "invalid-resource",
          `Permission edit resource '${raw}' is ambiguous (wildcard resource).`,
        ),
      };
    }
    const normalized = normalizeProjectPath(raw);
    if (!normalized.ok) {
      const codes = normalized.diagnostics.map((item) => item.code);
      return {
        resources: [],
        denial: deny(
          "GUARD_INVALID_RESOURCE",
          "invalid-resource",
          `Permission edit resource '${raw}' is not a safe project-relative path (${codes.join(", ")}).`,
          codes,
        ),
      };
    }
    paths.push(normalized.path);
  }
  return { resources: paths, denial: null };
}

/**
 * Pure alternative to the plugin permission hook (spec §12.0–§12.2).
 *
 * The evaluator is deny-only: it returns `null` (no override) or a `deny`
 * decision, never `allow`/`ask`, and never mutates the event. It scopes rules
 * to `edit` resources and the literal OpenCode V2 `shell` action; every other
 * action is a no-op.
 */
export function evaluatePermissionEvent(
  event: unknown,
  snapshot: CoreValidationInput,
): GuardDecision {
  if (!isRecord(event)) return null;

  if (event.action === "shell") {
    const shell = evaluateShellDecision(event);
    if (shell === undefined) return null;
    if (shell.category === "human-only-shell") {
      return {
        effect: "deny",
        ruleId: "GUARD_HUMAN_ONLY_SHELL",
        category: "human-only-shell",
        message: shell.message,
        diagnosticCodes: [],
        command: shell.command,
      };
    }
    return {
      effect: "deny",
      ruleId: shell.ruleId,
      category: shell.category,
      message: shell.message,
      diagnosticCodes: [],
    };
  }

  if (event.action !== "edit") return null;

  const normalized = normalizedResources(event.resources);
  if (normalized.denial !== null) return normalized.denial;

  const validation = validateProject(snapshot);
  const config = validation.configuration.config;
  const lock = validation.configuration.lock;
  const configErrors = validation.diagnostics.filter(
    (item) =>
      item.severity === "error" &&
      (item.category === "installation" || item.category === "configuration"),
  );
  if (config === null || lock === null || configErrors.length > 0) {
    const codes = configErrors.map((item) => item.code);
    return deny(
      "GUARD_CONFIG_INVALID",
      "config-validation",
      "Permission edit is denied because dogent.config.json or dogent.lock.json is missing or invalid.",
      codes,
    );
  }

  const protectedSet = buildProtectedPathSet(lock, validation.packLock);
  for (const resource of normalized.resources) {
    const classification = classifyProtectedPath(resource, protectedSet);
    if (!classification.denied) continue;
    const ruleId =
      classification.ruleId === "GUARD_INVALID_RESOURCE"
        ? "GUARD_INVALID_RESOURCE"
        : classification.ruleId === "GUARD_PROTECTED_SKILL_NAMESPACE"
          ? "GUARD_PROTECTED_SKILL_NAMESPACE"
          : classification.ruleId === "GUARD_PROTECTED_ANCESTOR"
            ? "GUARD_PROTECTED_ANCESTOR"
            : "GUARD_PROTECTED_PATH";
    const category: GuardCategory =
      classification.ruleId === "GUARD_INVALID_RESOURCE"
        ? "invalid-resource"
        : "protected-path";
    return deny(
      ruleId,
      category,
      classification.message ?? `Permission edit to '${resource}' is denied.`,
    );
  }

  const scope = classifyAgentScope(event.agent);
  if (scope === "native") return null;

  let hasOrdinaryFile = false;
  for (const resource of normalized.resources) {
    if (WORKFLOW_DOCUMENTS.has(resource)) {
      if (scope !== "planner") {
        return deny(
          "GUARD_WORKFLOW_DOCUMENT_ROLE",
          "role-policy",
          `Permission edit to workflow document '${resource}' is denied unless the agent is '${GUARD_AGENTS.planner}'.`,
        );
      }
      continue;
    }

    if (scope !== "executor") {
      return deny(
        "GUARD_ORDINARY_FILE_ROLE",
        "role-policy",
        `Permission edit to '${resource}' is denied unless the agent is '${GUARD_AGENTS.executor}'.`,
      );
    }
    hasOrdinaryFile = true;
  }

  if (scope !== "executor" || !config.workflow.gate.enabled || !hasOrdinaryFile) return null;

  const workflow = validation.workflow;
  const approvedStatus =
    workflow !== null &&
    (workflow.planStatus === "approved" || workflow.planStatus === "in-progress");
  if (
    !validation.valid ||
    workflow === null ||
    !workflow.valid ||
    !approvedStatus ||
    workflow.plan === null
  ) {
    const codes = validation.diagnostics
      .filter((item) => item.severity === "error")
      .map((item) => item.code);
    return deny(
      "GUARD_PLAN_GATE_DENIED",
      "plan-gate",
      "Permission edit is denied because the active PLAN is not valid and approved or in-progress.",
      codes,
    );
  }

  return null;
}
