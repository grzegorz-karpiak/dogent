import assert from "node:assert/strict";
import test from "node:test";
import {
  CONFIG_DIAGNOSTIC_CODES,
  parseConfig,
  type ConfigParseResult,
} from "../../../../src/core/parsers/config.js";

type JsonObject = Record<string, unknown>;

const PATH = "dogent.config.json";

function bothConfig(): JsonObject {
  return {
    version: 1,
    workflow: {
      mode: "staged",
      gate: { enabled: true },
      verificationTimeoutMs: 600000,
    },
    agents: { targets: ["opencode", "agents-md"] },
    opencode: { config: "opencode.jsonc" },
    skills: { preset: "curated" },
    guard: { enabled: false, auditLog: false },
  };
}

function opencodeOnlyConfig(): JsonObject {
  const config = bothConfig();
  config.agents = { targets: ["opencode"] };
  return config;
}

function agentsMdOnlyConfig(): JsonObject {
  return {
    version: 1,
    workflow: {
      mode: "staged",
      gate: { enabled: false },
      verificationTimeoutMs: 600000,
    },
    agents: { targets: ["agents-md"] },
    opencode: {},
    skills: { preset: "curated" },
    guard: { enabled: false, auditLog: false },
  };
}

function clone(value: JsonObject): JsonObject {
  return JSON.parse(JSON.stringify(value)) as JsonObject;
}

function parse(value: unknown, path: string | null = PATH): ConfigParseResult {
  return parseConfig(`${JSON.stringify(value)}\n`, { path });
}

function codes(result: ConfigParseResult): string[] {
  return result.diagnostics.map((diagnostic) => diagnostic.code);
}

function expectValid(
  value: unknown,
  path: string | null = PATH,
): ConfigParseResult & { config: NonNullable<ConfigParseResult["config"]> } {
  const result = parse(value, path);
  assert.deepEqual(result.diagnostics, []);
  assert.notEqual(result.config, null);
  return result as ConfigParseResult & {
    config: NonNullable<ConfigParseResult["config"]>;
  };
}

function expectError(result: ConfigParseResult, code: string): void {
  assert.equal(
    result.config,
    null,
    `expected null config for ${code}, got ${JSON.stringify(result.config)}`,
  );
  assert.ok(
    codes(result).includes(code),
    `expected ${code}, got ${JSON.stringify(codes(result))}`,
  );
}

test("exposes a closed diagnostic-code list", () => {
  assert.ok(CONFIG_DIAGNOSTIC_CODES.includes("CONFIG_UNKNOWN_KEY"));
  assert.ok(CONFIG_DIAGNOSTIC_CODES.includes("CONFIG_TARGET_DUPLICATE"));
  assert.equal(new Set(CONFIG_DIAGNOSTIC_CODES).size, CONFIG_DIAGNOSTIC_CODES.length);
});

test("accepts the three exact §6 target profiles", () => {
  assert.deepEqual(expectValid(bothConfig()).config, bothConfig());
  assert.deepEqual(expectValid(opencodeOnlyConfig()).config, opencodeOnlyConfig());
  assert.deepEqual(expectValid(agentsMdOnlyConfig()).config, agentsMdOnlyConfig());
});

test("normalizes agents.targets to canonical order", () => {
  const input = bothConfig();
  input.agents = { targets: ["agents-md", "opencode"] };
  const result = expectValid(input);
  assert.deepEqual(result.config.agents.targets, ["opencode", "agents-md"]);
});

test("normalizes opencode.config to a canonical project-relative path", () => {
  const input = bothConfig();
  input.opencode = { config: "./config/../opencode.jsonc" };
  expectError(parse(input), "CONFIG_OPENCODE_CONFIG_INVALID");

  const canonical = bothConfig();
  canonical.opencode = { config: "./opencode.jsonc" };
  const result = expectValid(canonical);
  assert.equal(result.config.opencode.config, "opencode.jsonc");
});

test("propagates strict JSON parse failures as configuration diagnostics", () => {
  const cases: { input: string | Uint8Array; code: string }[] = [
    { input: `\uFEFF${JSON.stringify(bothConfig())}`, code: "STRICT_JSON_BOM" },
    { input: new Uint8Array([0x7b, 0xff, 0x7d]), code: "STRICT_JSON_INVALID_UTF8" },
    { input: '{"version":1,// comment\n}', code: "STRICT_JSON_SYNTAX" },
    { input: '{"version":1,}', code: "STRICT_JSON_SYNTAX" },
    {
      input: '{"version":1,"version":1}',
      code: "STRICT_JSON_DUPLICATE_KEY",
    },
    { input: "[]", code: "STRICT_JSON_ROOT_NOT_OBJECT" },
  ];

  for (const { input, code } of cases) {
    const result = parseConfig(input, { path: PATH });
    expectError(result, code);
    assert.equal(result.diagnostics[0]?.category, "configuration");
    assert.equal(result.diagnostics[0]?.path, PATH);
  }
});

test("rejects a duplicate key nested inside the config", () => {
  const input =
    '{"version":1,"workflow":{"mode":"staged","mode":"staged","gate":{"enabled":true},"verificationTimeoutMs":600000},"agents":{"targets":["opencode"]},"opencode":{"config":"opencode.jsonc"},"skills":{"preset":"curated"},"guard":{"enabled":false,"auditLog":false}}';
  expectError(parseConfig(input, { path: PATH }), "STRICT_JSON_DUPLICATE_KEY");
});

test("rejects unknown keys at every object level", () => {
  const mutations: ((config: JsonObject) => void)[] = [
    (config) => {
      config.extra = true;
    },
    (config) => {
      (config.workflow as JsonObject).extra = true;
    },
    (config) => {
      ((config.workflow as JsonObject).gate as JsonObject).extra = true;
    },
    (config) => {
      (config.agents as JsonObject).extra = true;
    },
    (config) => {
      (config.opencode as JsonObject).extra = true;
    },
    (config) => {
      (config.skills as JsonObject).extra = true;
    },
    (config) => {
      (config.guard as JsonObject).extra = true;
    },
  ];

  for (const mutate of mutations) {
    const input = clone(bothConfig());
    mutate(input);
    expectError(parse(input), "CONFIG_UNKNOWN_KEY");
  }
});

test("rejects missing keys at every required level", () => {
  const mutations: ((config: JsonObject) => void)[] = [
    (config) => delete config.version,
    (config) => delete config.workflow,
    (config) => delete config.agents,
    (config) => delete config.opencode,
    (config) => delete config.skills,
    (config) => delete config.guard,
    (config) => delete (config.workflow as JsonObject).mode,
    (config) => delete (config.workflow as JsonObject).gate,
    (config) => delete (config.workflow as JsonObject).verificationTimeoutMs,
    (config) => delete ((config.workflow as JsonObject).gate as JsonObject).enabled,
    (config) => delete (config.agents as JsonObject).targets,
    (config) => delete (config.skills as JsonObject).preset,
    (config) => delete (config.guard as JsonObject).enabled,
    (config) => delete (config.guard as JsonObject).auditLog,
  ];

  for (const mutate of mutations) {
    const input = clone(bothConfig());
    mutate(input);
    expectError(parse(input), "CONFIG_MISSING_KEY");
  }
});

test("rejects invalid version values", () => {
  for (const version of [0, 2, 1.5, "1", true, null]) {
    const input = clone(bothConfig());
    input.version = version;
    expectError(parse(input), "CONFIG_VERSION_INVALID");
  }
});

test("rejects invalid types and values", () => {
  const typeCases: ((config: JsonObject) => void)[] = [
    (config) => {
      config.workflow = [];
    },
    (config) => {
      (config.workflow as JsonObject).gate = null;
    },
    (config) => {
      ((config.workflow as JsonObject).gate as JsonObject).enabled = "true";
    },
    (config) => {
      (config.workflow as JsonObject).verificationTimeoutMs = "600000";
    },
    (config) => {
      config.agents = { targets: "opencode" };
    },
    (config) => {
      config.opencode = [];
    },
    (config) => {
      (config.opencode as JsonObject).config = 42;
    },
    (config) => {
      (config.skills as JsonObject).preset = 1;
    },
    (config) => {
      (config.guard as JsonObject).enabled = 0;
    },
    (config) => {
      (config.guard as JsonObject).auditLog = "false";
    },
  ];

  for (const mutate of typeCases) {
    const input = clone(bothConfig());
    mutate(input);
    expectError(parse(input), "CONFIG_TYPE_INVALID");
  }

  const valueCases: ((config: JsonObject) => void)[] = [
    (config) => {
      (config.workflow as JsonObject).verificationTimeoutMs = 999;
    },
    (config) => {
      (config.workflow as JsonObject).verificationTimeoutMs = 3600001;
    },
    (config) => {
      (config.workflow as JsonObject).verificationTimeoutMs = 1000.5;
    },
  ];

  for (const mutate of valueCases) {
    const input = clone(bothConfig());
    mutate(input);
    expectError(parse(input), "CONFIG_VALUE_INVALID");
  }
});

test("accepts inclusive verificationTimeoutMs boundaries", () => {
  for (const timeout of [1000, 3600000]) {
    const input = clone(bothConfig());
    (input.workflow as JsonObject).verificationTimeoutMs = timeout;
    const result = expectValid(input);
    assert.equal(result.config.workflow.verificationTimeoutMs, timeout);
  }
});

test("rejects invalid enum values", () => {
  const mode = clone(bothConfig());
  (mode.workflow as JsonObject).mode = "flexible";
  expectError(parse(mode), "CONFIG_ENUM_INVALID");

  const preset = clone(bothConfig());
  (preset.skills as JsonObject).preset = "custom";
  expectError(parse(preset), "CONFIG_ENUM_INVALID");

  const inertPreset = clone(agentsMdOnlyConfig());
  (inertPreset.skills as JsonObject).preset = "custom";
  expectError(parse(inertPreset), "CONFIG_ENUM_INVALID");
});

test("rejects invalid, empty, duplicated and unknown targets", () => {
  const invalidTargets: unknown[] = [[], ["unknown"], [1], ["opencode", 1]];

  for (const targets of invalidTargets) {
    const input = clone(bothConfig());
    input.agents = { targets };
    expectError(parse(input), "CONFIG_TARGET_INVALID");
  }

  const duplicate = clone(bothConfig());
  duplicate.agents = { targets: ["opencode", "opencode"] };
  expectError(parse(duplicate), "CONFIG_TARGET_DUPLICATE");
});

test("enforces opencode target semantics", () => {
  const gateEnabled = clone(agentsMdOnlyConfig());
  ((gateEnabled.workflow as JsonObject).gate as JsonObject).enabled = true;
  expectError(parse(gateEnabled), "CONFIG_GATE_FORBIDDEN_WITHOUT_OPENCODE");

  const guardEnabled = clone(agentsMdOnlyConfig());
  (guardEnabled.guard as JsonObject).enabled = true;
  expectError(parse(guardEnabled), "CONFIG_GUARD_FORBIDDEN_WITHOUT_OPENCODE");

  const strayConfig = clone(agentsMdOnlyConfig());
  strayConfig.opencode = { config: "opencode.jsonc" };
  expectError(parse(strayConfig), "CONFIG_OPENCODE_CONFIG_FORBIDDEN");

  const missingConfig = clone(opencodeOnlyConfig());
  missingConfig.opencode = {};
  expectError(parse(missingConfig), "CONFIG_OPENCODE_CONFIG_REQUIRED");

  const omittedConfig = clone(opencodeOnlyConfig());
  delete (omittedConfig.opencode as JsonObject).config;
  expectError(parse(omittedConfig), "CONFIG_OPENCODE_CONFIG_REQUIRED");

  const gateDisabled = clone(opencodeOnlyConfig());
  ((gateDisabled.workflow as JsonObject).gate as JsonObject).enabled = false;
  expectValid(gateDisabled);
});

test("rejects invalid opencode.config paths", () => {
  for (const configPath of ["", "/abs/opencode.jsonc", "../opencode.jsonc", "a/../b.jsonc", "a\u0000b"]) {
    const input = clone(bothConfig());
    input.opencode = { config: configPath };
    expectError(parse(input), "CONFIG_OPENCODE_CONFIG_INVALID");
  }
});

test("enforces guard and audit-log coupling", () => {
  const auditWithoutGuard = clone(opencodeOnlyConfig());
  auditWithoutGuard.guard = { enabled: false, auditLog: true };
  expectError(parse(auditWithoutGuard), "CONFIG_AUDIT_LOG_WITHOUT_GUARD");

  const guardOn = clone(opencodeOnlyConfig());
  guardOn.guard = { enabled: true, auditLog: false };
  expectValid(guardOn);

  const auditOn = clone(opencodeOnlyConfig());
  auditOn.guard = { enabled: true, auditLog: true };
  expectValid(auditOn);
});

test("returns deterministic diagnostics with all required fields", () => {
  const input = clone(bothConfig());
  input.extra = true;
  delete (input.workflow as JsonObject).mode;
  (input.agents as JsonObject).targets = ["opencode", "opencode"];

  const result = parse(input);
  assert.equal(result.config, null);
  const resultCodes = codes(result);
  assert.deepEqual(resultCodes, [
    "CONFIG_MISSING_KEY",
    "CONFIG_TARGET_DUPLICATE",
    "CONFIG_UNKNOWN_KEY",
  ]);
  assert.deepEqual(resultCodes, [...resultCodes].sort());

  for (const diagnostic of result.diagnostics) {
    assert.equal(diagnostic.category, "configuration");
    assert.equal(diagnostic.severity, "error");
    assert.equal(diagnostic.path, PATH);
    assert.equal(diagnostic.line, null);
    assert.ok(diagnostic.remediation !== null && diagnostic.remediation.length > 0);
    assert.ok(diagnostic.message.length > 0);
  }
});
