export const GUARD_AUDIT_CATEGORIES = [
  "protected-path",
  "role-policy",
  "plan-gate",
  "config-validation",
  "human-only-shell",
  "shell-safety",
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

export interface AuditRecordInput {
  timestamp: Date | string;
  action: string;
  result: GuardAuditResult;
  ruleId: string | null;
  category: GuardCategory;
}

export interface AuditRecord {
  timestamp: string;
  action: string;
  result: GuardAuditResult;
  ruleId: string | null;
  category: GuardCategory;
}

const ACTION_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;
const RULE_ID_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/;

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

/**
 * Creates a sanitized audit record containing only the five allowed fields
 * (spec §12.3). Unknown input properties are ignored, so raw prompts, shell
 * commands, file contents, secrets and tool payloads can never be copied.
 */
export function createAuditRecord(input: AuditRecordInput): AuditRecord {
  return {
    timestamp: normalizeTimestamp(input.timestamp),
    action: validateAction(input.action),
    result: validateResult(input.result),
    ruleId: validateRuleId(input.ruleId),
    category: validateCategory(input.category),
  };
}

/** Formats one sanitized audit event as a compact JSONL line with final LF. */
export function formatAuditRecord(input: AuditRecordInput): string {
  return `${JSON.stringify(createAuditRecord(input))}\n`;
}

export interface AuditDecisionLike {
  effect: "deny";
  ruleId: string;
  category: GuardCategory;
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
  });
}
