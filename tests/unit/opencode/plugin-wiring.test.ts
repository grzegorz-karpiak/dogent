import assert from "node:assert/strict";
import test from "node:test";
import { sortDiagnostics, type Diagnostic } from "../../../src/core/diagnostics.js";
import { resolveConfigRelativePath } from "../../../src/core/paths.js";
import {
  DEFAULT_LOCAL_PLUGIN_PATH,
  PLUGIN_WIRING_DIAGNOSTIC_CODES,
  computePluginRegistrationValue,
  isLocalPluginRegistrationValue,
  type PluginWiringResult,
} from "../../../src/opencode/plugin-wiring.js";

function expectValue(result: PluginWiringResult): string {
  if (!result.ok) {
    throw new Error(`expected a value, got ${result.diagnostics[0].code}`);
  }
  return result.value;
}

function expectFailure(result: PluginWiringResult): Diagnostic[] {
  if (result.ok) {
    throw new Error(`expected a failure, got '${result.value}'`);
  }
  assert.ok(result.diagnostics.length > 0);
  assert.deepEqual(result.diagnostics, sortDiagnostics(result.diagnostics));
  for (const diagnostic of result.diagnostics) {
    assert.equal(diagnostic.category, "configuration");
    assert.equal(diagnostic.severity, "error");
    assert.ok(diagnostic.message.length > 0);
    assert.ok(diagnostic.remediation !== null && diagnostic.remediation.length > 0);
  }
  return result.diagnostics;
}

test("exposes a closed plugin-wiring diagnostic code list", () => {
  assert.equal(
    new Set(PLUGIN_WIRING_DIAGNOSTIC_CODES).size,
    PLUGIN_WIRING_DIAGNOSTIC_CODES.length,
  );
  assert.equal(DEFAULT_LOCAL_PLUGIN_PATH, ".opencode/dogent/plugin");
});

test("computes config-relative plugin registration values", () => {
  const cases: Array<[string, string]> = [
    ["opencode.jsonc", "./.opencode/dogent/plugin"],
    ["opencode.json", "./.opencode/dogent/plugin"],
    ["./opencode.jsonc", "./.opencode/dogent/plugin"],
    [".opencode/opencode.jsonc", "./dogent/plugin"],
    [".opencode/opencode.json", "./dogent/plugin"],
    ["config/opencode.jsonc", "../.opencode/dogent/plugin"],
    ["a/b/c/opencode.json", "../../../.opencode/dogent/plugin"],
    ["config\\opencode.jsonc", "../.opencode/dogent/plugin"],
  ];
  for (const [configPath, expected] of cases) {
    assert.equal(
      expectValue(computePluginRegistrationValue(configPath)),
      expected,
      configPath,
    );
  }
});

test("computed values resolve back to the local plugin path", () => {
  for (const configPath of [
    "opencode.jsonc",
    ".opencode/opencode.jsonc",
    "config/opencode.jsonc",
    "a/b/c/opencode.json",
  ]) {
    const value = expectValue(computePluginRegistrationValue(configPath));
    const resolved = resolveConfigRelativePath(configPath, value);
    assert.equal(resolved.ok, true, configPath);
    if (resolved.ok) {
      assert.equal(resolved.path, DEFAULT_LOCAL_PLUGIN_PATH, configPath);
    }
    assert.equal(
      isLocalPluginRegistrationValue(configPath, value),
      true,
      configPath,
    );
  }
});

test("supports a custom in-root local plugin path", () => {
  const value = expectValue(
    computePluginRegistrationValue("config/opencode.jsonc", {
      localPluginPath: ".opencode/custom/plugin",
    }),
  );
  assert.equal(value, "../.opencode/custom/plugin");
  assert.equal(
    isLocalPluginRegistrationValue("config/opencode.jsonc", value, {
      localPluginPath: ".opencode/custom/plugin",
    }),
    true,
  );
  assert.equal(
    isLocalPluginRegistrationValue("config/opencode.jsonc", value),
    false,
  );
});

test("rejects invalid config and local plugin paths deterministically", () => {
  const configCases: Array<[string, string]> = [
    ["", "PATH_EMPTY"],
    ["/opencode.jsonc", "PATH_ABSOLUTE"],
    ["../opencode.jsonc", "PATH_TRAVERSAL"],
    ["a/../opencode.jsonc", "PATH_TRAVERSAL"],
    ["bad\u0000.jsonc", "PATH_NUL"],
  ];
  for (const [configPath, code] of configCases) {
    const diagnostics = expectFailure(
      computePluginRegistrationValue(configPath),
    );
    assert.ok(
      diagnostics.some((diagnostic) => diagnostic.code === code),
      `${configPath}: expected ${code}, got ${JSON.stringify(diagnostics.map((d) => d.code))}`,
    );
  }

  for (const [localPluginPath, code] of [
    ["/abs/plugin", "PATH_ABSOLUTE"],
    ["../plugin", "PATH_TRAVERSAL"],
    ["", "PATH_EMPTY"],
  ] as const) {
    const diagnostics = expectFailure(
      computePluginRegistrationValue("opencode.jsonc", { localPluginPath }),
    );
    assert.ok(
      diagnostics.some((diagnostic) => diagnostic.code === code),
      `${localPluginPath}: expected ${code}`,
    );
  }
});

test("recognizes only values resolving to the local plugin path", () => {
  assert.equal(
    isLocalPluginRegistrationValue(
      "opencode.jsonc",
      "./.opencode/dogent/plugin",
    ),
    true,
  );
  assert.equal(
    isLocalPluginRegistrationValue("opencode.jsonc", ".opencode/dogent/plugin"),
    true,
  );
  assert.equal(
    isLocalPluginRegistrationValue(
      ".opencode/opencode.jsonc",
      "./dogent/plugin",
    ),
    true,
  );
  for (const value of [
    "dogent",
    "@dogent/plugin",
    "./other/plugin",
    "../.opencode/dogent/plugin",
    "/tmp/.opencode/dogent/plugin",
    "https://example.test/plugin",
    "",
  ]) {
    assert.equal(
      isLocalPluginRegistrationValue("opencode.jsonc", value),
      false,
      value,
    );
  }
  assert.equal(
    isLocalPluginRegistrationValue("", "./.opencode/dogent/plugin"),
    false,
  );
  assert.equal(
    isLocalPluginRegistrationValue("opencode.jsonc", "./.opencode/dogent/plugin", {
      localPluginPath: "../outside",
    }),
    false,
  );
});
