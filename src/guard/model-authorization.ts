import {
  AUDIT_REASONS,
  formatSafeRequestedModel,
  isSafeAgentId,
} from "./audit.js";

export const MODEL_AUTHORIZATION_RULE_IDS = [
  "SUBAGENT_MODEL_DENIED",
  "SUBAGENT_MODEL_UNRESOLVABLE",
  "SUBAGENT_MODEL_EXPECTED_UNRESOLVED",
] as const;

export type ModelAuthorizationRuleId =
  (typeof MODEL_AUTHORIZATION_RULE_IDS)[number];

export const MODEL_AUTHORIZATION_CATEGORY = "model-authorization" as const;

export const MODEL_AUTHORIZATION_REASONS = AUDIT_REASONS;

export type ModelAuthorizationReason =
  (typeof MODEL_AUTHORIZATION_REASONS)[number];

export interface ModelIdentity {
  providerID: string;
  id: string;
  variant?: string;
}

export type ConfiguredModelSource =
  | { trust: "trusted"; model: ModelIdentity | null }
  | { trust: "untrusted" };

export type ModelOverrideInput =
  | { present: false }
  | { present: true; value: unknown };

export interface ModelAuthorizationInput {
  subagentId: unknown;
  override: ModelOverrideInput;
  configuredSource: ConfiguredModelSource;
  parentModel: ModelIdentity | null;
}

export interface ModelAuthorizationDenyDecision {
  effect: "deny";
  ruleId: ModelAuthorizationRuleId;
  category: typeof MODEL_AUTHORIZATION_CATEGORY;
  reason: ModelAuthorizationReason;
  subagentId?: string;
  requestedModel?: string;
  message: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isModelIdentity(value: unknown): value is ModelIdentity {
  if (!isRecord(value)) return false;
  if (typeof value.providerID !== "string" || value.providerID.length === 0) {
    return false;
  }
  if (typeof value.id !== "string" || value.id.length === 0) return false;
  if (
    value.variant !== undefined &&
    (typeof value.variant !== "string" || value.variant.length === 0)
  ) {
    return false;
  }
  return true;
}

function ownedIdentity(value: ModelIdentity): ModelIdentity {
  return {
    providerID: value.providerID,
    id: value.id,
    ...(value.variant === undefined ? {} : { variant: value.variant }),
  };
}

/**
 * Parses the runtime-observed override form `providerID/modelID[#variant]`
 * (spec §12.7, SPIKE §K.2). The first `/` separates provider from model; an
 * optional single `#` suffix names a non-empty variant without another `#`.
 */
export function parseModelOverride(value: unknown): ModelIdentity | undefined {
  if (typeof value !== "string") return undefined;
  const providerEnd = value.indexOf("/");
  if (providerEnd <= 0) return undefined;
  const providerID = value.slice(0, providerEnd);
  const variantStart = value.indexOf("#", providerEnd + 1);
  const id = value.slice(
    providerEnd + 1,
    variantStart === -1 ? undefined : variantStart,
  );
  const variant =
    variantStart === -1 ? undefined : value.slice(variantStart + 1);
  if (
    id === "" ||
    providerID.includes("#") ||
    (variant !== undefined && (variant === "" || variant.includes("#")))
  ) {
    return undefined;
  }
  return {
    providerID,
    id,
    ...(variant === undefined ? {} : { variant }),
  };
}

/**
 * Compares exact provider/model identities. Omitted variant and literal
 * `default` are equivalent for comparison only; every other variant must match
 * exactly.
 */
export function compareModelIdentities(
  left: ModelIdentity,
  right: ModelIdentity,
): boolean {
  return (
    left.providerID === right.providerID &&
    left.id === right.id &&
    (left.variant ?? "default") === (right.variant ?? "default")
  );
}

/**
 * Resolves the expected identity from the fixed §12.7 policy: a trusted
 * declared configured model wins; a trusted target without a model inherits
 * the observable parent model; an untrusted or malformed source is unresolved.
 */
export function resolveExpectedModel(input: {
  configuredSource: ConfiguredModelSource;
  parentModel: ModelIdentity | null;
}): ModelIdentity | null {
  if (!isRecord(input.configuredSource)) return null;
  if (input.configuredSource.trust !== "trusted") return null;
  const configured = input.configuredSource.model;
  if (configured !== null && configured !== undefined) {
    return isModelIdentity(configured) ? ownedIdentity(configured) : null;
  }
  return isModelIdentity(input.parentModel) ? ownedIdentity(input.parentModel) : null;
}

function deny(
  ruleId: ModelAuthorizationRuleId,
  reason: ModelAuthorizationReason,
  subagentId: string | undefined,
  requestedModel: string | undefined,
): ModelAuthorizationDenyDecision {
  const target = subagentId ?? "unknown";
  return {
    effect: "deny",
    ruleId,
    category: MODEL_AUTHORIZATION_CATEGORY,
    reason,
    ...(subagentId === undefined ? {} : { subagentId }),
    ...(requestedModel === undefined ? {} : { requestedModel }),
    message: `dogent: subagent model invocation is denied for '${target}' (${ruleId}, ${reason})`,
  };
}

/**
 * Evaluates the fixed Subagent Model Authorization policy (spec §12.7). The
 * component is pure, deny-only and never mutates or rewrites the model: it
 * returns `undefined` when the invocation is authorized and one deny decision
 * otherwise. Unexpected internal failures produce no decision.
 */
export function evaluateModelAuthorization(
  input: ModelAuthorizationInput,
): ModelAuthorizationDenyDecision | undefined {
  try {
    if (!isRecord(input)) return undefined;
    const override = input.override;
    if (!isRecord(override) || override.present !== true) return undefined;

    const subagentId = isSafeAgentId(input.subagentId)
      ? input.subagentId
      : undefined;
    const requested = parseModelOverride(override.value);
    if (requested === undefined) {
      return deny(
        "SUBAGENT_MODEL_UNRESOLVABLE",
        "unresolved-override",
        subagentId,
        undefined,
      );
    }
    const requestedModel = formatSafeRequestedModel(requested);
    const expected = resolveExpectedModel({
      configuredSource: input.configuredSource,
      parentModel: input.parentModel,
    });
    if (expected === null) {
      return deny(
        "SUBAGENT_MODEL_EXPECTED_UNRESOLVED",
        "unresolved-override",
        subagentId,
        requestedModel,
      );
    }
    if (!compareModelIdentities(expected, requested)) {
      return deny(
        "SUBAGENT_MODEL_DENIED",
        "unauthorized-override",
        subagentId,
        requestedModel,
      );
    }
    return undefined;
  } catch {
    return undefined;
  }
}
