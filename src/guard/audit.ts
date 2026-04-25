export const GUARD_AUDIT_CATEGORIES = [
  "protected-path",
  "role-policy",
  "plan-gate",
  "config-validation",
  "human-only-shell",
  "shell-safety",
  "model-authorization",
  "invalid-resource",
  "no-decision",
] as const;

export type GuardCategory = (typeof GUARD_AUDIT_CATEGORIES)[number];

export const GUARD_AUDIT_RESULTS = ["deny", "no-decision"] as const;

export type GuardAuditResult = (typeof GUARD_AUDIT_RESULTS)[number];

export const AUDIT_RECORD_KEYS = [
  "timestamp",
  "action",
  "result",
  "ruleId",
  "category",
] as const;

export const MODEL_AUTHORIZATION_AUDIT_KEYS = [
  "subagentId",
  "reason",
  "requestedModel",
] as const;

export const AUDIT_REASONS = [
  "unauthorized-override",
  "unresolved-override",
] as const;

export type AuditReason = (typeof AUDIT_REASONS)[number];

export interface AuditRecordInput {
  timestamp: Date | string;
  action: string;
  result: GuardAuditResult;
  ruleId: string | null;
  category: GuardCategory;
  subagentId?: string;
  reason?: AuditReason;
  requestedModel?: string;
}

export interface AuditRecord {
  timestamp: string;
  action: string;
  result: GuardAuditResult;
  ruleId: string | null;
  category: GuardCategory;
  subagentId?: string;
  reason?: AuditReason;
  requestedModel?: string;
}

const ACTION_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;
const RULE_ID_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/;
const AGENT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const MODEL_COMPONENT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

function normalizeTimestamp(value: Date | string): string {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new TypeError("Audit timestamp must be a valid date-time.");
  }
  return date.toISOString();
}

function validateAction(value: string): string {
  if (typeof value !== "string" || !ACTION_PATTERN.test(value)) {
    throw new TypeError("Audit action must be a lowercase action identifier.");
  }
  return value;
}

function validateResult(value: GuardAuditResult): GuardAuditResult {
  if (!(GUARD_AUDIT_RESULTS as readonly string[]).includes(value)) {
    throw new TypeError("Audit result must be 'deny' or 'no-decision'.");
  }
  return value;
}

function validateRuleId(value: string | null): string | null {
  if (value === null) return null;
  if (typeof value !== "string" || !RULE_ID_PATTERN.test(value)) {
    throw new TypeError("Audit ruleId must be null or an uppercase rule identifier.");
  }
  return value;
}

function validateCategory(value: GuardCategory): GuardCategory {
  if (!(GUARD_AUDIT_CATEGORIES as readonly string[]).includes(value)) {
    throw new TypeError("Audit category is not a supported guard category.");
  }
  return value;
}

/** Validates a bare agent ID before it may appear in an audit record or message. */
export function isSafeAgentId(value: unknown): value is string {
  return typeof value === "string" && AGENT_ID_PATTERN.test(value);
}

/** Validates one provider/model/variant component for safe audit serialization. */
export function isSafeModelComponent(value: unknown): value is string {
  return typeof value === "string" && MODEL_COMPONENT_PATTERN.test(value);
}

/**
 * Serializes an identity in the runtime-observed `providerID/modelID[#variant]`
 * form only when every component is safe to audit; otherwise returns undefined.
 */
export function formatSafeRequestedModel(identity: {
  providerID: string;
  id: string;
  variant?: string;
}): string | undefined {
  if (
    !isSafeModelComponent(identity.providerID) ||
    !isSafeModelComponent(identity.id) ||
    (identity.variant !== undefined &&
      !isSafeModelComponent(identity.variant))
  ) {
    return undefined;
  }
  return `${identity.providerID}/${identity.id}${
    identity.variant === undefined ? "" : `#${identity.variant}`
  }`;
}

function validateSubagentId(value: unknown): string {
  if (!isSafeAgentId(value)) {
    throw new TypeError("Audit subagentId must be a safe bare agent identifier.");
  }
  return value;
}

function validateReason(value: unknown): AuditReason {
  if (!(AUDIT_REASONS as readonly unknown[]).includes(value)) {
    throw new TypeError("Audit reason is not a supported model-authorization reason.");
  }
  return value as AuditReason;
}

function validateRequestedModel(value: unknown): string {
  if (typeof value !== "string") {
    throw new TypeError(
      "Audit requestedModel must be a safe providerID/modelID[#variant] value.",
    );
  }
  const providerEnd = value.indexOf("/");
  if (providerEnd <= 0) {
    throw new TypeError(
      "Audit requestedModel must be a safe providerID/modelID[#variant] value.",
    );
  }
  const providerID = value.slice(0, providerEnd);
  const variantStart = value.indexOf("#", providerEnd + 1);
  const id = value.slice(
    providerEnd + 1,
    variantStart === -1 ? undefined : variantStart,
  );
  const variant =
    variantStart === -1 ? undefined : value.slice(variantStart + 1);
  if (
    !isSafeModelComponent(providerID) ||
    !isSafeModelComponent(id) ||
    (variant !== undefined && !isSafeModelComponent(variant))
  ) {
    throw new TypeError(
      "Audit requestedModel must be a safe providerID/modelID[#variant] value.",
    );
  }
  return value;
}

/**
 * Creates a sanitized audit record containing only the five base fields plus,
 * for model-authorization decisions only, the three strictly validated optional
 * fields (spec §12.3). Unknown input properties are ignored, so raw prompts,
 * shell commands, file contents, secrets and tool payloads can never be copied.
 */
export function createAuditRecord(input: AuditRecordInput): AuditRecord {
  const category = validateCategory(input.category);
  const record: AuditRecord = {
    timestamp: normalizeTimestamp(input.timestamp),
    action: validateAction(input.action),
    result: validateResult(input.result),
    ruleId: validateRuleId(input.ruleId),
    category,
  };

  const hasOptional =
    input.subagentId !== undefined ||
    input.reason !== undefined ||
    input.requestedModel !== undefined;
  if (hasOptional && category !== "model-authorization") {
    throw new TypeError(
      "Optional audit fields are only allowed for model-authorization records.",
    );
  }
  if (category === "model-authorization") {
    if (input.subagentId !== undefined) {
      record.subagentId = validateSubagentId(input.subagentId);
    }
    if (input.reason !== undefined) {
      record.reason = validateReason(input.reason);
    }
    if (input.requestedModel !== undefined) {
      record.requestedModel = validateRequestedModel(input.requestedModel);
    }
  }
  return record;
}

/** Formats one sanitized audit event as a compact JSONL line with final LF. */
export function formatAuditRecord(input: AuditRecordInput): string {
  return `${JSON.stringify(createAuditRecord(input))}\n`;
}

export interface AuditDecisionLike {
  effect: "deny";
  ruleId: string;
  category: GuardCategory;
  subagentId?: string;
  reason?: AuditReason;
  requestedModel?: string;
}

export interface AuditDecisionInput {
  timestamp: Date | string;
  action: string;
  decision: AuditDecisionLike | null;
}

/** Builds the record for an evaluator result: deny or no-decision. */
export function auditRecordForDecision(input: AuditDecisionInput): AuditRecord {
  if (input.decision === null) {
    return createAuditRecord({
      timestamp: input.timestamp,
      action: input.action,
      result: "no-decision",
      ruleId: null,
      category: "no-decision",
    });
  }
  return createAuditRecord({
    timestamp: input.timestamp,
    action: input.action,
    result: "deny",
    ruleId: input.decision.ruleId,
    category: input.decision.category,
    ...(input.decision.subagentId === undefined
      ? {}
      : { subagentId: input.decision.subagentId }),
    ...(input.decision.reason === undefined
      ? {}
      : { reason: input.decision.reason }),
    ...(input.decision.requestedModel === undefined
      ? {}
      : { requestedModel: input.decision.requestedModel }),
  });
}
