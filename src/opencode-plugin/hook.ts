import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  writeSync,
} from "node:fs";
import type { CoreValidationResult } from "../core/validation.js";
import {
  auditRecordForDecision,
  formatAuditRecord,
  type GuardCategory,
} from "../guard/audit.js";
import { evaluatePermissionEvent } from "../guard/permission-decision.js";
import { evaluateShellDecision } from "../guard/shell.js";
import { ensureDirectorySafe, resolveContainedPath } from "../io/fs-safe.js";
import { loadTrustedState, PLUGIN_TRUST_RULE_ID, type TrustResult } from "./trust.js";
import { resolveWorkspace, type WorkspaceResolution } from "./workspace.js";

export interface PermissionEvent {
  action: string;
  agent?: string;
  resources: readonly string[];
  effect: "allow" | "ask" | "deny";
  message?: string;
}

export interface PluginDenyDecision {
  effect: "deny";
  ruleId: string;
  category: GuardCategory;
  message: string;
  diagnosticCodes: readonly string[];
}

export interface HookOptions {
  now?: () => Date;
}

const AUDIT_PATH = ".dogent/audit.log";
const AUDIT_DIR = ".dogent";
const AUDIT_ACTION_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;

function errorCode(error: unknown): string | null {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : null;
  }
  return null;
}

function workspaceDeny(failure: Extract<WorkspaceResolution, { ok: false }>): PluginDenyDecision {
  return {
    effect: "deny",
    ruleId: "GUARD_CONFIG_INVALID",
    category: "config-validation",
    message: `dogent: ${failure.message}`,
    diagnosticCodes: [failure.code],
  };
}

function trustDeny(failure: Extract<TrustResult, { ok: false }>): PluginDenyDecision {
  return {
    effect: "deny",
    ruleId: PLUGIN_TRUST_RULE_ID,
    category: "config-validation",
    message: `dogent: WORKFLOW_STATE_UNTRUSTED: ${failure.message}`,
    diagnosticCodes: failure.diagnosticCodes,
  };
}

function internalErrorDeny(): PluginDenyDecision {
  return {
    effect: "deny",
    ruleId: PLUGIN_TRUST_RULE_ID,
    category: "config-validation",
    message:
      "dogent: WORKFLOW_STATE_UNTRUSTED: permission evaluation failed closed.",
    diagnosticCodes: ["WORKFLOW_STATE_UNTRUSTED"],
  };
}

function appendAuditLine(
  rootReal: string,
  action: string,
  decision: PluginDenyDecision | null,
  now: () => Date,
): void {
  if (!AUDIT_ACTION_PATTERN.test(action)) return;
  const record = auditRecordForDecision({
    timestamp: now(),
    action,
    decision,
  });
  const line = formatAuditRecord(record);

  const directory = ensureDirectorySafe(rootReal, AUDIT_DIR);
  if (!directory.ok) return;
  const resolved = resolveContainedPath(rootReal, AUDIT_PATH, { forWrite: true });
  if (!resolved.ok) return;
  try {
    const info = lstatSync(resolved.value);
    if (!info.isFile()) return;
  } catch (error) {
    if (errorCode(error) !== "ENOENT") return;
  }

  const noFollow = constants.O_NOFOLLOW ?? 0;
  let fd = -1;
  try {
    fd = openSync(
      resolved.value,
      constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | noFollow,
      0o600,
    );
    if (!fstatSync(fd).isFile()) return;
    writeSync(fd, line);
  } catch {
    // Audit logging is best-effort and must never alter a permission decision.
  } finally {
    if (fd >= 0) {
      try {
        closeSync(fd);
      } catch {
        // Best-effort close.
      }
    }
  }
}

/**
 * Evaluates one OpenCode permission event and applies only a Dōgent deny
 * decision (spec §12.0–§12.3). It never returns or assigns `allow`/`ask`; when
 * no Dōgent rule matches, the event is left untouched so OpenCode's base
 * permission remains authoritative. `edit` requires a trusted workspace;
 * literal `shell` uses only the best-effort command classifier.
 */
export function handlePermissionEvent(
  event: PermissionEvent,
  locationDirectory: unknown,
  options: HookOptions = {},
): void {
  const action = typeof event.action === "string" ? event.action : "";
  if (action !== "edit" && action !== "shell") return;
  if (event.effect === "deny") return;

  let decision: PluginDenyDecision | null = null;
  let root: string | null = null;
  let validation: CoreValidationResult | null = null;

  if (action === "shell") {
    try {
      const shell = evaluateShellDecision(event);
      if (shell !== undefined) {
        decision = {
          effect: "deny",
          ruleId: shell.ruleId,
          category: shell.category,
          message: shell.message,
          diagnosticCodes: [],
        };
      }
    } catch {
      decision = null;
    }
    try {
      const workspace = resolveWorkspace(locationDirectory);
      if (workspace.ok) {
        const state = loadTrustedState(workspace.root);
        if (state.ok) {
          root = workspace.root;
          validation = state.validation;
        }
      }
    } catch {
      // Shell decisions never depend on workspace or audit availability.
    }
  } else {
    try {
      const workspace = resolveWorkspace(locationDirectory);
      if (!workspace.ok) {
        decision = workspaceDeny(workspace);
      } else {
        const state = loadTrustedState(workspace.root);
        if (!state.ok) {
          decision = trustDeny(state);
        } else {
          root = workspace.root;
          validation = state.validation;
          decision = evaluatePermissionEvent(event, state.input);
        }
      }
    } catch {
      decision = internalErrorDeny();
    }
  }

  if (decision !== null) {
    event.effect = "deny";
    event.message = decision.message;
  }

  try {
    if (root !== null && validation !== null) {
      const config = validation.configuration.config;
      if (config?.guard.enabled && config.guard.auditLog) {
        appendAuditLine(
          root,
          action,
          decision,
          options.now ?? (() => new Date()),
        );
      }
    }
  } catch {
    // Audit logging must never change the permission outcome.
  }
}
