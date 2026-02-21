import assert from "node:assert/strict";
import test from "node:test";
import { sortDiagnostics, type Diagnostic } from "../../../../src/core/diagnostics.js";
import {
  OPENCODE_CONFIG_DIAGNOSTIC_CODES,
  classifyOpenCodeConfig,
  type OpenCodeConfigClassifyOptions,
  type OpenCodeConfigClassifyResult,
} from "../../../../src/core/parsers/opencode-config.js";

const CONFIG_PATH = "opencode.jsonc";
const LOCAL_PLUGIN_PATH = ".opencode/dogent/plugin";

function classify(
  source: string | Uint8Array,
  options: OpenCodeConfigClassifyOptions = {},
): OpenCodeConfigClassifyResult {
  return classifyOpenCodeConfig(source, {
    path: CONFIG_PATH,
    localPluginPath: LOCAL_PLUGIN_PATH,
    ...options,
  });
}

function expectStatus(
  result: OpenCodeConfigClassifyResult,
  status: string,
): NonNullable<OpenCodeConfigClassifyResult["classification"]> {
  const classification = result.classification;
  assert.notEqual(classification, null);
  if (classification === null) throw new Error("classification is null");
  assert.equal(classification.registration.status, status);
  assertCanonicalDiagnostics(result.diagnostics);
  return classification;
}

function assertCanonicalDiagnostics(diagnostics: readonly Diagnostic[]): void {
  assert.deepEqual(diagnostics, sortDiagnostics(diagnostics));
  for (const diagnostic of diagnostics) {
    assert.equal(diagnostic.category, "configuration");
    assert.equal(diagnostic.severity, "error");
    assert.ok(diagnostic.message.length > 0);
    assert.ok(diagnostic.remediation !== null && diagnostic.remediation.length > 0);
  }
}

function expectRejected(
  result: OpenCodeConfigClassifyResult,
  code: string,
): Diagnostic[] {
  assert.equal(result.classification, null);
  const codes = result.diagnostics.map((diagnostic) => diagnostic.code);
  assert.ok(
    codes.includes(code),
    `expected ${code}, got ${JSON.stringify(codes)}`,
  );
  assertCanonicalDiagnostics(result.diagnostics);
  return result.diagnostics;
}

test("exposes a closed diagnostic-code list", () => {
  assert.equal(
    new Set(OPENCODE_CONFIG_DIAGNOSTIC_CODES).size,
    OPENCODE_CONFIG_DIAGNOSTIC_CODES.length,
  );
  for (const code of [
    "OPENCODE_CONFIG_INVALID_JSONC",
    "OPENCODE_CONFIG_ROOT_NOT_OBJECT",
    "OPENCODE_CONFIG_PLUGINS_NOT_ARRAY",
    "OPENCODE_CONFIG_PLUGIN_ENTRY_INVALID",
    "OPENCODE_CONFIG_PLUGIN_DUPLICATE",
    "OPENCODE_CONFIG_PLUGIN_UNOWNED_CONFLICT",
    "OPENCODE_CONFIG_PLUGIN_OBJECT_CONFLICT",
  ]) {
    assert.ok(OPENCODE_CONFIG_DIAGNOSTIC_CODES.includes(code as never));
  }
});

test("classifies an absent plugins property as unregistered", () => {
  const result = classify(`{\n  // user config\n  "$schema": "https://opencode.ai/config.json",\n  "theme": "dark",\n}\n`);
  const classification = expectStatus(result, "unregistered");
  assert.deepEqual(result.diagnostics, []);
  assert.equal(classification.pluginsPresent, false);
  assert.deepEqual(classification.entries, []);
  assert.deepEqual(classification.registration.matchingIndexes, []);
});

test("accepts unrelated string, object and non-path plugin entries", () => {
  const result = classify(
    JSON.stringify({
      plugins: [
        "user-plugin",
        { package: "@scope/plugin", options: { enabled: true } },
        "./user/plugin",
        "github:user/repo",
        "/opt/absolute/plugin",
      ],
    }),
  );
  const classification = expectStatus(result, "unregistered");
  assert.deepEqual(result.diagnostics, []);
  assert.equal(classification.entries.length, 5);
  for (const entry of classification.entries) {
    assert.equal(entry.targetsLocalPlugin, false);
    assert.equal(entry.managed, false);
  }
  const objectValue = classification.entries[1]?.value;
  assert.equal(
    typeof objectValue === "object" ? objectValue.package : null,
    "@scope/plugin",
  );
});

test("supports JSONC comments and trailing commas", () => {
  const result = classify(
    `{\n  // comment\n  "plugins": [\n    "user-plugin", // another\n  ],\n}\n`,
  );
  const classification = expectStatus(result, "unregistered");
  assert.equal(classification.pluginsPresent, true);
  assert.equal(classification.entries.length, 1);
});

test("reports JSONC syntax errors with a source line", () => {
  const result = classify('{\n  "plugins": [\n    "user-plugin"\n    "second"\n  ]\n}\n');
  const diagnostics = expectRejected(result, "OPENCODE_CONFIG_INVALID_JSONC");
  const parseDiagnostic = diagnostics.find(
    (diagnostic) => diagnostic.code === "OPENCODE_CONFIG_INVALID_JSONC",
  );
  assert.equal(parseDiagnostic?.path, CONFIG_PATH);
  assert.equal(parseDiagnostic?.line, 4);
});

test("rejects non-object roots and invalid UTF-8 byte input", () => {
  expectRejected(classify("[]"), "OPENCODE_CONFIG_ROOT_NOT_OBJECT");
  expectRejected(classify("null"), "OPENCODE_CONFIG_ROOT_NOT_OBJECT");
  expectRejected(
    classify(new Uint8Array([0x7b, 0xff, 0x7d])),
    "OPENCODE_CONFIG_INVALID_UTF8",
  );
});

test("rejects a non-array plugins property without coercion", () => {
  for (const plugins of [{}, "local-plugin", null, 7, true]) {
    const result = classify(JSON.stringify({ plugins }));
    expectRejected(result, "OPENCODE_CONFIG_PLUGINS_NOT_ARRAY");
  }
});

test("rejects malformed plugin entries", () => {
  const entries: unknown[] = [
    "",
    "   ",
    null,
    7,
    [],
    {},
    { package: "" },
    { package: 7 },
    { package: "pkg", options: [] },
    { package: "pkg", options: "options" },
    { package: "pkg", options: null },
    { package: "pkg", extra: true },
  ];
  for (const entry of entries) {
    const result = classify(JSON.stringify({ plugins: [entry] }));
    expectRejected(result, "OPENCODE_CONFIG_PLUGIN_ENTRY_INVALID");
  }
});

test("detects the local plugin path for root and nested configs", () => {
  const root = classify(
    JSON.stringify({ plugins: ["./.opencode/dogent/plugin"] }),
  );
  const rootClassification = expectStatus(root, "user-owned-conflict");
  assert.deepEqual(rootClassification.registration.matchingIndexes, [0]);
  assert.equal(rootClassification.entries[0]?.targetsLocalPlugin, true);
  assert.equal(rootClassification.entries[0]?.resolvedPath, LOCAL_PLUGIN_PATH);

  const nested = classify(
    JSON.stringify({ plugins: ["../.opencode/dogent/plugin"] }),
    { path: ".opencode/opencode.jsonc" },
  );
  const nestedClassification = expectStatus(nested, "user-owned-conflict");
  assert.equal(nestedClassification.entries[0]?.targetsLocalPlugin, true);
  assert.equal(
    nestedClassification.entries[0]?.resolvedPath,
    LOCAL_PLUGIN_PATH,
  );
});

test("normalizes equivalent relative path forms and ignores wrong bases", () => {
  const equivalent = classify(
    JSON.stringify({ plugins: ["./user/../.opencode/dogent/plugin"] }),
  );
  expectStatus(equivalent, "user-owned-conflict");

  const wrongBase = classify(
    JSON.stringify({ plugins: ["./.opencode/dogent/plugin"] }),
    { path: ".opencode/opencode.jsonc" },
  );
  expectStatus(wrongBase, "unregistered");
});

test("treats an identical untracked entry as a user-owned conflict", () => {
  const result = classify(
    JSON.stringify({ plugins: ["./.opencode/dogent/plugin"] }),
  );
  const classification = expectStatus(result, "user-owned-conflict");
  assert.equal(classification.registration.matchingIndexes.length, 1);
  assert.equal(classification.entries[0]?.managed, false);
  const diagnostic = result.diagnostics.find(
    (item) => item.code === "OPENCODE_CONFIG_PLUGIN_UNOWNED_CONFLICT",
  );
  assert.ok(diagnostic);
  assert.equal(diagnostic?.path, CONFIG_PATH);
});

test("an object package entry targeting the local plugin is always a conflict", () => {
  for (const managedConfigEntries of [
    [],
    [
      {
        path: CONFIG_PATH,
        kind: "plugin-registration" as const,
        value: "./.opencode/dogent/plugin",
      },
    ],
  ]) {
    const result = classify(
      JSON.stringify({
        plugins: [
          { package: "./.opencode/dogent/plugin", options: { user: true } },
        ],
      }),
      { managedConfigEntries },
    );
    const classification = expectStatus(result, "object-conflict");
    assert.equal(classification.entries[0]?.targetsLocalPlugin, true);
    assert.ok(
      result.diagnostics.some(
        (item) => item.code === "OPENCODE_CONFIG_PLUGIN_OBJECT_CONFLICT",
      ),
    );
  }
});

test("classifies lock-proven registrations as managed regardless of options", () => {
  const result = classify(
    JSON.stringify({
      plugins: ["user-plugin", "./.opencode/dogent/plugin"],
    }),
    {
      managedConfigEntries: [
        {
          path: CONFIG_PATH,
          kind: "plugin-registration",
          value: "./.opencode/dogent/plugin",
        },
      ],
    },
  );
  const classification = expectStatus(result, "managed");
  assert.deepEqual(result.diagnostics, []);
  assert.deepEqual(classification.registration.matchingIndexes, [1]);
  assert.equal(classification.registration.lockValue, "./.opencode/dogent/plugin");
  assert.equal(classification.entries[1]?.managed, true);
  assert.equal(classification.entries[0]?.managed, false);
});

test("ignores lock records for another config path", () => {
  const result = classify(
    JSON.stringify({ plugins: ["./.opencode/dogent/plugin"] }),
    {
      managedConfigEntries: [
        {
          path: "custom/opencode.jsonc",
          kind: "plugin-registration",
          value: "./.opencode/dogent/plugin",
        },
      ],
    },
  );
  const classification = expectStatus(result, "user-owned-conflict");
  assert.equal(classification.registration.lockValue, null);
});

test("classifies managed drift and missing registrations", () => {
  const drift = classify(
    JSON.stringify({ plugins: [".opencode/dogent/plugin"] }),
    {
      path: CONFIG_PATH,
      localPluginPath: ".opencode/dogent/plugin",
      managedConfigEntries: [
        {
          path: CONFIG_PATH,
          kind: "plugin-registration",
          value: "./.opencode/dogent/plugin",
        },
      ],
    },
  );
  const driftClassification = expectStatus(drift, "managed-drift");
  assert.deepEqual(drift.diagnostics, []);
  assert.deepEqual(driftClassification.registration.matchingIndexes, [0]);

  const missing = classify(JSON.stringify({ plugins: ["user-plugin"] }), {
    managedConfigEntries: [
      {
        path: CONFIG_PATH,
        kind: "plugin-registration",
        value: "./.opencode/dogent/plugin",
      },
    ],
  });
  const missingClassification = expectStatus(missing, "managed-missing");
  assert.deepEqual(missing.diagnostics, []);
  assert.equal(missingClassification.registration.lockValue, "./.opencode/dogent/plugin");
});

test("classifies a changed live path that still targets the local plugin as drift", () => {
  const result = classify(
    JSON.stringify({ plugins: [".opencode/dogent/plugin"] }),
    {
      managedConfigEntries: [
        {
          path: CONFIG_PATH,
          kind: "plugin-registration",
          value: "./.opencode/dogent/plugin",
        },
      ],
    },
  );
  const classification = expectStatus(result, "managed-drift");
  assert.deepEqual(classification.registration.matchingIndexes, [0]);
  assert.equal(classification.entries[0]?.managed, false);
});

test("rejects duplicate entries targeting the local plugin path", () => {
  const result = classify(
    JSON.stringify({
      plugins: [
        "./.opencode/dogent/plugin",
        ".opencode/dogent/plugin",
        "./.opencode/dogent/plugin",
      ],
    }),
  );
  const classification = expectStatus(result, "duplicate");
  assert.deepEqual(classification.registration.matchingIndexes, [0, 1, 2]);
  assert.ok(
    result.diagnostics.some(
      (item) => item.code === "OPENCODE_CONFIG_PLUGIN_DUPLICATE",
    ),
  );
});

test("does not equate a same-name npm plugin with the local path", () => {
  const result = classify(JSON.stringify({ plugins: ["dogent"] }));
  const classification = expectStatus(result, "unregistered");
  assert.equal(classification.entries[0]?.targetsLocalPlugin, false);

  const withLock = classify(JSON.stringify({ plugins: ["dogent"] }), {
    managedConfigEntries: [
      {
        path: CONFIG_PATH,
        kind: "plugin-registration",
        value: "./.opencode/dogent/plugin",
      },
    ],
  });
  expectStatus(withLock, "managed-missing");
});

test("rejects invalid classifier path options", () => {
  expectRejected(
    classify("{}", { path: "../opencode.jsonc" }),
    "PATH_TRAVERSAL",
  );
  expectRejected(
    classify("{}", { localPluginPath: "/abs/plugin" }),
    "PATH_ABSOLUTE",
  );
});

test("emits canonically sorted diagnostics and marks entry lines", () => {
  const result = classify(
    `{\n  "plugins": [\n    "",\n    {\n      "package": ""\n    },\n    null\n  ]\n}\n`,
  );
  const diagnostics = expectRejected(
    result,
    "OPENCODE_CONFIG_PLUGIN_ENTRY_INVALID",
  );
  assert.equal(diagnostics.length, 3);
  assert.deepEqual(
    diagnostics.map((item) => item.line),
    [3, 4, 7],
  );
  assertCanonicalDiagnostics(diagnostics);
});
