import assert from "node:assert/strict";
import test from "node:test";
import { sortDiagnostics, type Diagnostic } from "../../../src/core/diagnostics.js";
import { classifyOpenCodeConfig } from "../../../src/core/parsers/opencode-config.js";
import type { LockManagedConfigEntry } from "../../../src/core/parsers/lock.js";
import {
  OPENCODE_CONFIG_CANDIDATES,
  OPENCODE_CONFIG_DISCOVERY_DIAGNOSTIC_CODES,
  OPENCODE_CONFIG_EDIT_DIAGNOSTIC_CODES,
  discoverOpenCodeConfig,
  editOpenCodeConfigPluginRegistration,
  type EditOpenCodeConfigOptions,
  type EditOpenCodeConfigResult,
  type OpenCodeConfigDiscoveryResult,
} from "../../../src/opencode/config-edit.js";

const CONFIG_PATH = "opencode.jsonc";
const EXPECTED_ROOT_VALUE = "./.opencode/dogent/plugin";

function assertCanonicalDiagnostics(diagnostics: readonly Diagnostic[]): void {
  assert.deepEqual(diagnostics, sortDiagnostics(diagnostics));
  for (const diagnostic of diagnostics) {
    assert.equal(diagnostic.category, "configuration");
    assert.equal(diagnostic.severity, "error");
    assert.ok(diagnostic.message.length > 0);
    assert.ok(diagnostic.remediation !== null && diagnostic.remediation.length > 0);
  }
}

function lockRecord(
  value: string,
  path = CONFIG_PATH,
): LockManagedConfigEntry {
  return { path, kind: "plugin-registration", value };
}

function edit(
  source: string | Uint8Array,
  options: Partial<EditOpenCodeConfigOptions> = {},
): EditOpenCodeConfigResult {
  return editOpenCodeConfigPluginRegistration(source, {
    path: CONFIG_PATH,
    ...options,
    operation: options.operation ?? "ensure",
  });
}

function expectEditFailure(
  result: EditOpenCodeConfigResult,
  code: string,
): Diagnostic[] {
  assert.equal(result.changed, false);
  assert.equal(result.text, null);
  assertCanonicalDiagnostics(result.diagnostics);
  const codes = result.diagnostics.map((diagnostic) => diagnostic.code);
  assert.ok(
    codes.includes(code),
    `expected ${code}, got ${JSON.stringify(codes)}`,
  );
  return result.diagnostics;
}

function expectEdited(
  result: EditOpenCodeConfigResult,
  path = CONFIG_PATH,
): { text: string; classification: NonNullable<EditOpenCodeConfigResult["classification"]> } {
  assert.equal(result.changed, true);
  assertCanonicalDiagnostics(result.diagnostics);
  assert.notEqual(result.text, null);
  if (result.text === null) throw new Error("text is null");
  const parsed = classifyOpenCodeConfig(result.text, { path });
  assert.notEqual(parsed.classification, null);
  if (parsed.classification === null) throw new Error("classification is null");
  return { text: result.text, classification: parsed.classification };
}

function existingSet(paths: readonly string[]): (path: string) => boolean {
  const set = new Set(paths);
  return (path) => set.has(path);
}

function discovery(
  result: OpenCodeConfigDiscoveryResult,
  code: string,
): Diagnostic[] {
  assert.equal(result.selection, null);
  assertCanonicalDiagnostics(result.diagnostics);
  const codes = result.diagnostics.map((diagnostic) => diagnostic.code);
  assert.ok(
    codes.includes(code),
    `expected ${code}, got ${JSON.stringify(codes)}`,
  );
  return result.diagnostics;
}

test("exposes closed candidate and diagnostic code lists", () => {
  assert.deepEqual([...OPENCODE_CONFIG_CANDIDATES], [
    "opencode.json",
    "opencode.jsonc",
    ".opencode/opencode.json",
    ".opencode/opencode.jsonc",
  ]);
  for (const codes of [
    OPENCODE_CONFIG_DISCOVERY_DIAGNOSTIC_CODES,
    OPENCODE_CONFIG_EDIT_DIAGNOSTIC_CODES,
  ]) {
    assert.equal(new Set(codes).size, codes.length);
  }
});

test("selects each single existing config candidate without preference", () => {
  for (const candidate of OPENCODE_CONFIG_CANDIDATES) {
    const result = discoverOpenCodeConfig({
      exists: existingSet([candidate]),
    });
    assert.deepEqual(result.diagnostics, []);
    assert.deepEqual(result.selection, {
      configPath: candidate,
      exists: true,
      explicit: false,
    });
  }
});

test("inspects exactly the four supported candidates when no override is given", () => {
  const probed: string[] = [];
  discoverOpenCodeConfig({
    exists: (path) => {
      probed.push(path);
      return false;
    },
  });
  assert.deepEqual(
    [...probed].sort(),
    [...OPENCODE_CONFIG_CANDIDATES].sort(),
  );
  assert.equal(probed.length, OPENCODE_CONFIG_CANDIDATES.length);
});

test("creates root opencode.jsonc when no candidate exists", () => {
  const result = discoverOpenCodeConfig({ exists: existingSet([]) });
  assert.deepEqual(result.diagnostics, []);
  assert.deepEqual(result.selection, {
    configPath: "opencode.jsonc",
    exists: false,
    explicit: false,
  });
});

test("refuses multiple existing candidates without choosing one", () => {
  for (const existing of [
    ["opencode.json", "opencode.jsonc"],
    ["opencode.json", ".opencode/opencode.json"],
    [...OPENCODE_CONFIG_CANDIDATES],
  ]) {
    const result = discoverOpenCodeConfig({ exists: existingSet(existing) });
    const diagnostics = discovery(
      result,
      "OPENCODE_CONFIG_MULTIPLE_CANDIDATES",
    );
    for (const candidate of existing) {
      assert.ok(
        diagnostics[0]?.message.includes(candidate),
        `message should name ${candidate}`,
      );
    }
  }
});

test("honors an explicit path selecting one of the existing candidates", () => {
  const result = discoverOpenCodeConfig({
    exists: existingSet(["opencode.json", ".opencode/opencode.jsonc"]),
    explicitPath: "./.opencode/opencode.jsonc",
  });
  assert.deepEqual(result.diagnostics, []);
  assert.deepEqual(result.selection, {
    configPath: ".opencode/opencode.jsonc",
    exists: true,
    explicit: true,
  });
});

test("refuses an explicit path that does not identify an existing candidate", () => {
  for (const explicitPath of ["config/opencode.jsonc", "opencode.jsonc"]) {
    const result = discoverOpenCodeConfig({
      exists: existingSet(["opencode.json"]),
      explicitPath,
    });
    discovery(result, "OPENCODE_CONFIG_OVERRIDE_NOT_EXISTING");
  }
});

test("selects custom explicit paths only when no candidate exists", () => {
  const missing = discoverOpenCodeConfig({
    exists: existingSet([]),
    explicitPath: "config/opencode.custom.jsonc",
  });
  assert.deepEqual(missing.diagnostics, []);
  assert.deepEqual(missing.selection, {
    configPath: "config/opencode.custom.jsonc",
    exists: false,
    explicit: true,
  });

  const existing = discoverOpenCodeConfig({
    exists: existingSet(["config/opencode.custom.jsonc"]),
    explicitPath: "config/opencode.custom.jsonc",
  });
  assert.deepEqual(existing.diagnostics, []);
  assert.deepEqual(existing.selection, {
    configPath: "config/opencode.custom.jsonc",
    exists: true,
    explicit: true,
  });
});

test("rejects invalid explicit config paths", () => {
  for (const [explicitPath, code] of [
    ["/opencode.jsonc", "PATH_ABSOLUTE"],
    ["../opencode.jsonc", "PATH_TRAVERSAL"],
    ["config/../opencode.jsonc", "PATH_TRAVERSAL"],
    ["", "PATH_EMPTY"],
  ] as const) {
    const result = discoverOpenCodeConfig({
      exists: existingSet([]),
      explicitPath,
    });
    discovery(result, code);
  }
});

test("ensure adds plugins and preserves comments and unrelated settings", () => {
  const source = [
    "{",
    "  // user settings",
    '  "theme": "dark",',
    '  "model": "test/model",',
    "}",
    "",
  ].join("\n");
  const result = edit(source);
  const { text, classification } = expectEdited(result);
  assert.ok(text.includes("// user settings"));
  assert.ok(text.includes('"theme": "dark"'));
  assert.ok(text.includes('"model": "test/model"'));
  assert.equal(classification.pluginsPresent, true);
  assert.deepEqual(
    classification.entries.map((entry) => entry.value),
    [EXPECTED_ROOT_VALUE],
  );
});

test("ensure appends to an existing plugins array preserving entries and comments", () => {
  const source = [
    "{",
    "  // top comment",
    '  "plugins": [',
    '    "./user-plugin", // keep this',
    '    { "package": "@scope/plugin", "options": { "enabled": true } },',
    "  ],",
    "}",
    "",
  ].join("\n");
  const result = edit(source);
  const { text, classification } = expectEdited(result);
  assert.ok(text.includes("// top comment"));
  assert.ok(text.includes("// keep this"));
  assert.ok(text.includes("@scope/plugin"));
  assert.deepEqual(
    classification.entries.map((entry) =>
      typeof entry.value === "string" ? entry.value : entry.value.package,
    ),
    ["./user-plugin", "@scope/plugin", EXPECTED_ROOT_VALUE],
  );
});

test("ensure computes the relative value for nested config paths", () => {
  for (const [path, expected] of [
    [".opencode/opencode.jsonc", "./dogent/plugin"],
    ["config/opencode.jsonc", "../.opencode/dogent/plugin"],
  ] as const) {
    const result = edit("{}\n", { path });
    const { text, classification } = expectEdited(result, path);
    assert.equal(classification.entries[0]?.value, expected, path);
    assert.ok(text.includes(JSON.stringify(expected)), path);
  }
});

test("ensure is a byte-identical no-op for the exact managed entry", () => {
  const source = `{\n  "plugins": [\n    ${JSON.stringify(EXPECTED_ROOT_VALUE)}\n  ]\n}\n`;
  const result = edit(source, {
    managedConfigEntries: [lockRecord(EXPECTED_ROOT_VALUE)],
  });
  assert.equal(result.changed, false);
  assert.equal(result.text, source);
  assert.deepEqual(result.diagnostics, []);
  assert.equal(result.classification?.registration.status, "managed");

  const second = edit(result.text, {
    managedConfigEntries: [lockRecord(EXPECTED_ROOT_VALUE)],
  });
  assert.equal(second.changed, false);
  assert.equal(second.text, source);
});

test("ensure refuses an identical untracked entry without adopting it", () => {
  const source = `{\n  "plugins": [${JSON.stringify(EXPECTED_ROOT_VALUE)}]\n}\n`;
  const result = edit(source);
  expectEditFailure(result, "OPENCODE_CONFIG_PLUGIN_UNOWNED_CONFLICT");
  assert.equal(result.classification?.registration.status, "user-owned-conflict");
});

test("ensure refuses object and duplicate entries targeting the local plugin", () => {
  const objectResult = edit(
    `{\n  "plugins": [{ "package": ${JSON.stringify(EXPECTED_ROOT_VALUE)} }]\n}\n`,
  );
  expectEditFailure(objectResult, "OPENCODE_CONFIG_PLUGIN_OBJECT_CONFLICT");

  const duplicateResult = edit(
    `{\n  "plugins": [${JSON.stringify(EXPECTED_ROOT_VALUE)}, ${JSON.stringify(EXPECTED_ROOT_VALUE)}]\n}\n`,
  );
  expectEditFailure(duplicateResult, "OPENCODE_CONFIG_PLUGIN_DUPLICATE");
});

test("ensure treats same-name npm plugins as unrelated entries", () => {
  const result = edit(
    `{\n  "plugins": ["dogent", "@dogent/plugin"]\n}\n`,
  );
  const { classification } = expectEdited(result);
  assert.deepEqual(
    classification.entries.map((entry) => entry.value),
    ["dogent", "@dogent/plugin", EXPECTED_ROOT_VALUE],
  );
});

test("ensure refuses managed drift and managed entries differing from expected value", () => {
  const drift = edit(
    `{\n  "plugins": [".opencode/dogent/plugin"]\n}\n`,
    { managedConfigEntries: [lockRecord(EXPECTED_ROOT_VALUE)] },
  );
  expectEditFailure(drift, "OPENCODE_CONFIG_EDIT_MANAGED_DRIFT");
  assert.equal(drift.classification?.registration.status, "managed-drift");

  const mismatch = edit(
    `{\n  "plugins": [".opencode/dogent/plugin"]\n}\n`,
    { managedConfigEntries: [lockRecord(".opencode/dogent/plugin")] },
  );
  expectEditFailure(mismatch, "OPENCODE_CONFIG_EDIT_MANAGED_VALUE_MISMATCH");
  assert.equal(mismatch.classification?.registration.status, "managed");
});

test("ensure and update refuse a missing lock-owned registration", () => {
  for (const operation of ["ensure", "update"] as const) {
    const result = edit("{}\n", {
      operation,
      managedConfigEntries: [lockRecord(EXPECTED_ROOT_VALUE)],
    });
    expectEditFailure(result, "OPENCODE_CONFIG_EDIT_MANAGED_MISSING");
    assert.equal(result.classification?.registration.status, "managed-missing");
  }
});

test("update replaces the exact lock-owned entry when the expected value changes", () => {
  const source = [
    "{",
    "  // keep me",
    '  "plugins": [".opencode/dogent/plugin"], // trailing',
    "}",
    "",
  ].join("\n");
  const result = edit(source, {
    operation: "update",
    managedConfigEntries: [lockRecord(".opencode/dogent/plugin")],
  });
  const { text, classification } = expectEdited(result);
  assert.ok(text.includes("// keep me"));
  assert.ok(text.includes("// trailing"));
  assert.equal(classification.entries.length, 1);
  assert.equal(classification.entries[0]?.value, EXPECTED_ROOT_VALUE);

  const noop = edit(text, {
    operation: "update",
    managedConfigEntries: [lockRecord(EXPECTED_ROOT_VALUE)],
  });
  assert.equal(noop.changed, false);
  assert.equal(noop.text, text);
  assert.deepEqual(noop.diagnostics, []);
});

test("update is a byte-identical no-op when live already equals expected", () => {
  const source = `{\n  "plugins": [${JSON.stringify(EXPECTED_ROOT_VALUE)}]\n}\n`;
  const result = edit(source, {
    operation: "update",
    managedConfigEntries: [lockRecord(EXPECTED_ROOT_VALUE)],
  });
  assert.equal(result.changed, false);
  assert.equal(result.text, source);
  assert.deepEqual(result.diagnostics, []);
});

test("update refuses unregistered and drifted registrations", () => {
  const unregistered = edit("{}\n", {
    operation: "update",
    managedConfigEntries: [],
  });
  expectEditFailure(unregistered, "OPENCODE_CONFIG_EDIT_NOT_OWNED");

  const drift = edit(
    `{\n  "plugins": [".opencode/dogent/plugin"]\n}\n`,
    {
      operation: "update",
      managedConfigEntries: [lockRecord(EXPECTED_ROOT_VALUE)],
    },
  );
  expectEditFailure(drift, "OPENCODE_CONFIG_EDIT_MANAGED_DRIFT");
});

test("refuses malformed JSONC, invalid plugins shapes and invalid entries", () => {
  const cases: Array<[string | Uint8Array, string]> = [
    ["{ \"plugins\": [", "OPENCODE_CONFIG_INVALID_JSONC"],
    ["{ \"plugins\": {} }", "OPENCODE_CONFIG_PLUGINS_NOT_ARRAY"],
    ["{ \"plugins\": [42] }", "OPENCODE_CONFIG_PLUGIN_ENTRY_INVALID"],
    [new Uint8Array([0x7b, 0xff, 0x7d]), "OPENCODE_CONFIG_INVALID_UTF8"],
  ];
  for (const [source, code] of cases) {
    expectEditFailure(edit(source), code);
  }
});

test("preserves CRLF line endings when inserting into a config", () => {
  const source = '{\r\n  // keep\r\n  "theme": "dark"\r\n}\r\n';
  const result = edit(source);
  const { text } = expectEdited(result);
  assert.ok(text.includes("// keep"));
  assert.equal(text.replace(/\r\n/g, "").includes("\n"), false);
  assert.equal(text.replace(/\r\n/g, "").includes("\r"), false);
});

test("edited output is valid JSONC for the classifier", () => {
  const result = edit('{\n  "theme": "dark",\n}\n');
  const { text } = expectEdited(result);
  const classification = classifyOpenCodeConfig(text, {
    path: CONFIG_PATH,
  });
  assert.notEqual(classification.classification, null);
  assert.equal(classification.classification?.entries.length, 1);
});
