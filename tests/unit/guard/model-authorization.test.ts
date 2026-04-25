import assert from "node:assert/strict";
import test from "node:test";
import {
  MODEL_AUTHORIZATION_CATEGORY,
  MODEL_AUTHORIZATION_REASONS,
  MODEL_AUTHORIZATION_RULE_IDS,
  compareModelIdentities,
  evaluateModelAuthorization,
  parseModelOverride,
  resolveExpectedModel,
  type ModelAuthorizationInput,
  type ModelIdentity,
} from "../../../src/guard/model-authorization.js";

const MESSAGES = {
  SUBAGENT_MODEL_DENIED:
    "dogent: subagent model invocation is denied for 'dogent-target' (SUBAGENT_MODEL_DENIED, unauthorized-override)",
  SUBAGENT_MODEL_UNRESOLVABLE:
    "dogent: subagent model invocation is denied for 'dogent-target' (SUBAGENT_MODEL_UNRESOLVABLE, unresolved-override)",
  SUBAGENT_MODEL_EXPECTED_UNRESOLVED:
    "dogent: subagent model invocation is denied for 'dogent-target' (SUBAGENT_MODEL_EXPECTED_UNRESOLVED, unresolved-override)",
} as const;

function input(
  overrides: Partial<ModelAuthorizationInput> = {},
): ModelAuthorizationInput {
  return {
    subagentId: "dogent-target",
    override: { present: false },
    configuredSource: {
      trust: "trusted",
      model: { providerID: "opencode", id: "glm-5.3-flash" },
    },
    parentModel: { providerID: "opencode", id: "parent-model" },
    ...overrides,
  };
}

test("exposes the exact rule IDs, category and reasons", () => {
  assert.deepEqual([...MODEL_AUTHORIZATION_RULE_IDS], [
    "SUBAGENT_MODEL_DENIED",
    "SUBAGENT_MODEL_UNRESOLVABLE",
    "SUBAGENT_MODEL_EXPECTED_UNRESOLVED",
  ]);
  assert.equal(MODEL_AUTHORIZATION_CATEGORY, "model-authorization");
  assert.deepEqual([...MODEL_AUTHORIZATION_REASONS], [
    "unauthorized-override",
    "unresolved-override",
  ]);
});

test("parses runtime-form overrides", () => {
  assert.deepEqual(parseModelOverride("opencode/glm-5.3-flash"), {
    providerID: "opencode",
    id: "glm-5.3-flash",
  });
  assert.deepEqual(parseModelOverride("opencode/glm-5.3-flash#fast"), {
    providerID: "opencode",
    id: "glm-5.3-flash",
    variant: "fast",
  });
  assert.deepEqual(parseModelOverride("openrouter/anthropic/claude-3.5"), {
    providerID: "openrouter",
    id: "anthropic/claude-3.5",
  });
});

test("rejects unresolvable override values", () => {
  for (const raw of [
    undefined,
    null,
    42,
    true,
    [],
    {},
    "",
    "not-a-model",
    "/model",
    "provider/",
    "provider#tag/model",
    "provider/model#",
    "provider/model#a#b",
  ]) {
    assert.equal(parseModelOverride(raw), undefined, String(raw));
  }
});

test("compares exact provider, model and variant identities only", () => {
  const base: ModelIdentity = { providerID: "opencode", id: "glm-5.3-flash" };
  assert.equal(compareModelIdentities(base, { ...base }), true);
  assert.equal(
    compareModelIdentities(base, { ...base, variant: "default" }),
    true,
  );
  assert.equal(
    compareModelIdentities({ ...base, variant: "default" }, base),
    true,
  );
  assert.equal(
    compareModelIdentities(
      { ...base, variant: "fast" },
      { ...base, variant: "fast" },
    ),
    true,
  );
  assert.equal(
    compareModelIdentities(base, { ...base, variant: "fast" }),
    false,
  );
  assert.equal(
    compareModelIdentities(
      { ...base, variant: "fast" },
      { ...base, variant: "slow" },
    ),
    false,
  );
  assert.equal(
    compareModelIdentities(base, { providerID: "other", id: "glm-5.3-flash" }),
    false,
  );
  assert.equal(
    compareModelIdentities(base, { providerID: "opencode", id: "other" }),
    false,
  );
});

test("resolves trusted configured model before parent fallback", () => {
  const configured: ModelIdentity = { providerID: "opencode", id: "target" };
  const parent: ModelIdentity = { providerID: "opencode", id: "parent" };
  assert.deepEqual(
    resolveExpectedModel({
      configuredSource: { trust: "trusted", model: configured },
      parentModel: parent,
    }),
    configured,
  );
  assert.deepEqual(
    resolveExpectedModel({
      configuredSource: { trust: "trusted", model: null },
      parentModel: parent,
    }),
    parent,
  );
});

test("unresolved configured or parent sources resolve to null", () => {
  const parent: ModelIdentity = { providerID: "opencode", id: "parent" };
  for (const configuredSource of [
    { trust: "untrusted" as const },
    { trust: "trusted" as const, model: { providerID: "", id: "x" } },
    { trust: "trusted" as const, model: { providerID: "x", id: "" } },
    {
      trust: "trusted" as const,
      model: { providerID: "x", id: "y", variant: "" },
    },
  ]) {
    assert.equal(
      resolveExpectedModel({
        configuredSource: configuredSource as never,
        parentModel: parent,
      }),
      null,
    );
  }
  assert.equal(
    resolveExpectedModel({
      configuredSource: { trust: "trusted", model: null },
      parentModel: null,
    }),
    null,
  );
  assert.equal(
    resolveExpectedModel({
      configuredSource: { trust: "trusted", model: null },
      parentModel: { providerID: "opencode", id: "" },
    }),
    null,
  );
});

test("no override is authorized in every trust state", () => {
  for (const configuredSource of [
    { trust: "trusted" as const, model: { providerID: "o", id: "m" } },
    { trust: "trusted" as const, model: null },
    { trust: "untrusted" as const },
  ]) {
    assert.equal(
      evaluateModelAuthorization(
        input({
          override: { present: false },
          configuredSource,
          parentModel: null,
        }),
      ),
      undefined,
    );
  }
});

test("matching explicit override is authorized", () => {
  assert.equal(
    evaluateModelAuthorization(
      input({ override: { present: true, value: "opencode/glm-5.3-flash" } }),
    ),
    undefined,
  );
  assert.equal(
    evaluateModelAuthorization(
      input({
        override: { present: true, value: "opencode/glm-5.3-flash#default" },
        configuredSource: {
          trust: "trusted",
          model: { providerID: "opencode", id: "glm-5.3-flash" },
        },
      }),
    ),
    undefined,
  );
  assert.equal(
    evaluateModelAuthorization(
      input({
        override: { present: true, value: "opencode/glm-5.3-flash#fast" },
        configuredSource: {
          trust: "trusted",
          model: {
            providerID: "opencode",
            id: "glm-5.3-flash",
            variant: "fast",
          },
        },
      }),
    ),
    undefined,
  );
});

test("denies different provider, model or variant with sanitized fields", () => {
  for (const value of [
    "other/glm-5.3-flash",
    "opencode/other-model",
    "opencode/glm-5.3-flash#fast",
  ]) {
    const decision = evaluateModelAuthorization(
      input({ override: { present: true, value } }),
    );
    assert.deepEqual(decision, {
      effect: "deny",
      ruleId: "SUBAGENT_MODEL_DENIED",
      category: "model-authorization",
      reason: "unauthorized-override",
      subagentId: "dogent-target",
      requestedModel: value,
      message: MESSAGES.SUBAGENT_MODEL_DENIED,
    });
  }
});

test("trusted target without a model inherits the parent identity", () => {
  const configuredSource = { trust: "trusted" as const, model: null };
  assert.equal(
    evaluateModelAuthorization(
      input({
        override: { present: true, value: "opencode/parent-model" },
        configuredSource,
      }),
    ),
    undefined,
  );
  const denied = evaluateModelAuthorization(
    input({
      override: { present: true, value: "opencode/other" },
      configuredSource,
    }),
  );
  assert.equal(denied?.ruleId, "SUBAGENT_MODEL_DENIED");
  const unresolved = evaluateModelAuthorization(
    input({
      override: { present: true, value: "opencode/other" },
      configuredSource,
      parentModel: null,
    }),
  );
  assert.deepEqual(unresolved, {
    effect: "deny",
    ruleId: "SUBAGENT_MODEL_EXPECTED_UNRESOLVED",
    category: "model-authorization",
    reason: "unresolved-override",
    subagentId: "dogent-target",
    requestedModel: "opencode/other",
    message: MESSAGES.SUBAGENT_MODEL_EXPECTED_UNRESOLVED,
  });
});

test("untrusted configured source denies any explicit override", () => {
  const decision = evaluateModelAuthorization(
    input({
      override: { present: true, value: "opencode/glm-5.3-flash" },
      configuredSource: { trust: "untrusted" },
    }),
  );
  assert.equal(decision?.ruleId, "SUBAGENT_MODEL_EXPECTED_UNRESOLVED");
  assert.equal(decision?.reason, "unresolved-override");
  assert.equal(decision?.requestedModel, "opencode/glm-5.3-flash");
});

test("unresolvable override wins over unresolved expected identity", () => {
  const decision = evaluateModelAuthorization(
    input({
      override: { present: true, value: "raw secret prompt text" },
      configuredSource: { trust: "untrusted" },
      parentModel: null,
    }),
  );
  assert.deepEqual(decision, {
    effect: "deny",
    ruleId: "SUBAGENT_MODEL_UNRESOLVABLE",
    category: "model-authorization",
    reason: "unresolved-override",
    subagentId: "dogent-target",
    message: MESSAGES.SUBAGENT_MODEL_UNRESOLVABLE,
  });
});

test("present non-string, empty and malformed overrides are unresolvable", () => {
  for (const value of [
    undefined,
    null,
    42,
    true,
    [],
    {},
    "",
    "not-a-model",
    "provider/",
    "/model",
    "provider/model#",
    "provider/model#a#b",
  ]) {
    const decision = evaluateModelAuthorization(
      input({ override: { present: true, value } }),
    );
    assert.equal(decision?.ruleId, "SUBAGENT_MODEL_UNRESOLVABLE", String(value));
    assert.equal(decision?.reason, "unresolved-override");
    assert.equal(decision?.requestedModel, undefined);
  }
});

test("sanitizes unsafe requested model and subagent ID values", () => {
  const decision = evaluateModelAuthorization(
    input({
      subagentId: "bad id\nsecret",
      override: {
        present: true,
        value: "opencode/glm-5.3-flash; rm -rf /#bad variant",
      },
    }),
  );
  assert.equal(decision?.ruleId, "SUBAGENT_MODEL_DENIED");
  assert.equal(decision?.subagentId, undefined);
  assert.equal(decision?.requestedModel, undefined);
  assert.ok(!decision?.message.includes("secret"));
  assert.ok(!decision?.message.includes("rm -rf"));
  assert.ok(!decision?.message.includes("bad variant"));
  assert.equal(
    decision?.message,
    "dogent: subagent model invocation is denied for 'unknown' (SUBAGENT_MODEL_DENIED, unauthorized-override)",
  );

  const safe = evaluateModelAuthorization(
    input({ override: { present: true, value: "opencode/glm-5.3-flash#fast" } }),
  );
  assert.equal(safe?.requestedModel, "opencode/glm-5.3-flash#fast");
  assert.ok(!safe?.message.includes("glm-5.3-flash"));
});

test("omits requestedModel when a parsed component fails the audit charset", () => {
  for (const value of [
    "opencode/model with space",
    "opencode/model/with/slash",
    "opencode/model#bad#extra",
    `opencode/${"a".repeat(129)}`,
  ]) {
    const decision = evaluateModelAuthorization(
      input({ override: { present: true, value } }),
    );
    if (decision === undefined) continue;
    assert.equal(decision.requestedModel, undefined, value);
  }
});

test("never mutates inputs and is deterministic", () => {
  const value = {
    subagentId: "dogent-target",
    override: { present: true as const, value: "other/model" },
    configuredSource: {
      trust: "trusted" as const,
      model: { providerID: "opencode", id: "glm-5.3-flash" },
    },
    parentModel: { providerID: "opencode", id: "parent" },
  };
  const before = JSON.stringify(value);
  const first = evaluateModelAuthorization(value);
  const second = evaluateModelAuthorization(value);
  assert.deepEqual(first, second);
  assert.equal(JSON.stringify(value), before);
});
