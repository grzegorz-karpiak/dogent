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
  isSafeAgentId,
  type AuditReason,
  type GuardCategory,
} from "../guard/audit.js";
import {
  evaluateModelAuthorization,
  type ConfiguredModelSource,
  type ModelIdentity,
} from "../guard/model-authorization.js";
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
  subagentId?: string;
  reason?: AuditReason;
  requestedModel?: string;
}

export interface HookOptions {
  now?: () => Date;
}

export interface ExecuteBeforeEvent {
  tool: string;
  sessionID?: unknown;
  agent?: unknown;
  input?: unknown;
}

export interface ExecuteBeforeContext {
  locationDirectory: unknown;
  getSession: (sessionID: unknown) => Promise<unknown>;
  getAgent: (agentID: unknown) => Promise<unknown>;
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function runtimeInfo(result: unknown): Record<string, unknown> | null {
  if (!isRecord(result)) return null;
  if ("data" in result) return isRecord(result.data) ? result.data : null;
  return result;
}

function toModelIdentity(value: unknown): ModelIdentity | null {
  if (!isRecord(value)) return null;
  if (typeof value.providerID !== "string" || value.providerID.length === 0) {
    return null;
  }
  if (typeof value.id !== "string" || value.id.length === 0) return null;
  if (
    value.variant !== undefined &&
    (typeof value.variant !== "string" || value.variant.length === 0)
  ) {
    return null;
  }
  return {
    providerID: value.providerID,
    id: value.id,
    ...(value.variant === undefined ? {} : { variant: value.variant }),
  };
}

function extractAgentModel(
  result: unknown,
): { ok: true; model: ModelIdentity | null } | { ok: false } {
  const info = runtimeInfo(result);
  if (info === null) return { ok: false };
  if (info.model === undefined || info.model === null) {
    return { ok: true, model: null };
  }
  const model = toModelIdentity(info.model);
  return model === null ? { ok: false } : { ok: true, model };
}

function extractParentModel(result: unknown): ModelIdentity | null {
  const info = runtimeInfo(result);
  if (info === null) return null;
  return toModelIdentity(info.model);
}

function isLockProtectedAgent(
  validation: CoreValidationResult | null,
  subagentId: unknown,
): boolean {
  if (!isSafeAgentId(subagentId) || validation === null) return false;
  const lock = validation.configuration.lock;
  if (lock === null) return false;
  const expectedPath = `.opencode/agents/${subagentId}.md`;
  return lock.artifacts.some(
    (artifact) => artifact.kind === "agent" && artifact.path === expectedPath,
  );
}

function appendModelAudit(
  root: string | null,
  validation: CoreValidationResult | null,
  decision: PluginDenyDecision | null,
  options: HookOptions,
): void {
  try {
    if (root === null || validation === null) return;
    const config = validation.configuration.config;
    if (config?.guard.enabled && config.guard.auditLog) {
      appendAuditLine(
        root,
        "subagent",
        decision,
        options.now ?? (() => new Date()),
      );
    }
  } catch {
    // Audit logging must never change the model-authorization outcome.
  }
}

/**
 * Evaluates a `subagent` tool invocation before child execution (spec §12.7).
 * Only an own explicit `model` override is checked; denials throw before child
 * creation and the input/model field is never rewritten. Configured models are
 * trusted only for lock-protected agent definitions, with parent fallback when
 * the trusted definition declares no model.
 */
export async function handleExecuteBeforeEvent(
  event: ExecuteBeforeEvent,
  context: ExecuteBeforeContext,
  options: HookOptions = {},
): Promise<void> {
  if (!isRecord(event) || event.tool !== "subagent") return;
  const input = event.input;
  if (
    !isRecord(input) ||
    !Object.prototype.hasOwnProperty.call(input, "model")
  ) {
    return;
  }

  let root: string | null = null;
  let validation: CoreValidationResult | null = null;
  try {
    const workspace = resolveWorkspace(context.locationDirectory);
    if (workspace.ok) {
      const state = loadTrustedState(workspace.root);
      if (state.ok) {
        root = workspace.root;
        validation = state.validation;
      }
    }
  } catch {
    root = null;
    validation = null;
  }

  const subagentId = input.agent;
  let configuredSource: ConfiguredModelSource = { trust: "untrusted" };
  let parentModel: ModelIdentity | null = null;
  if (isLockProtectedAgent(validation, subagentId)) {
    try {
      const extracted = extractAgentModel(await context.getAgent(subagentId));
      if (extracted.ok) {
        configuredSource = { trust: "trusted", model: extracted.model };
        if (extracted.model === null) {
          try {
            parentModel = extractParentModel(
              await context.getSession(event.sessionID),
            );
          } catch {
            parentModel = null;
          }
        }
      }
    } catch {
      configuredSource = { trust: "untrusted" };
    }
  }

  const decision = evaluateModelAuthorization({
    subagentId,
    override: { present: true, value: input.model },
    configuredSource,
    parentModel,
  });
  if (decision === undefined) {
    appendModelAudit(root, validation, null, options);
    return;
  }

  const denyDecision: PluginDenyDecision = {
    effect: "deny",
    ruleId: decision.ruleId,
    category: decision.category,
    message: decision.message,
    diagnosticCodes: [],
    ...(decision.subagentId === undefined
      ? {}
      : { subagentId: decision.subagentId }),
    reason: decision.reason,
    ...(decision.requestedModel === undefined
      ? {}
      : { requestedModel: decision.requestedModel }),
  };
  appendModelAudit(root, validation, denyDecision, options);
  throw new Error(decision.message);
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
