import assert from "node:assert/strict";
import test from "node:test";
import {
  LOCK_DIAGNOSTIC_CODES,
  parseLock,
  type LockParseResult,
} from "../../../src/core/parsers/lock.js";
import { serializeLock } from "../../../src/core/serializers/lock.js";

type JsonObject = Record<string, unknown>;

const PATH = "dogent.lock.json";

function sha(char: string): string {
  return char.repeat(64);
}

function validLock(): JsonObject {
  return {
    lockfileVersion: 1,
    packageVersion: "1.2.3",
    configVersion: 1,
    targets: ["opencode", "agents-md"],
    artifacts: [
      {
        path: ".opencode/skills/dogent-roadmap/SKILL.md",
        kind: "skill",
        sha256: sha("a"),
        source: "assets/skills/dogent-roadmap/SKILL.md",
      },
      {
        path: ".opencode/agents/dogent-planner.md",
        kind: "agent",
        sha256: sha("b"),
        source: "assets/agents/dogent-planner.md",
      },
      {
        path: ".opencode/commands/dogent-check.md",
        kind: "command",
        sha256: sha("c"),
        source: "assets/commands/dogent-check.md",
      },
      {
        path: ".opencode/dogent/plugin/package.json",
        kind: "plugin-manifest",
        sha256: sha("d"),
        source: "assets/opencode-plugin/package.json",
      },
      {
        path: ".opencode/dogent/plugin/index.js",
        kind: "plugin-bundle",
        sha256: sha("e"),
        source: "assets/opencode-plugin/index.js",
      },
    ],
    managedBlocks: [
      {
        path: "AGENTS.md",
        id: "dogent",
        sha256: sha("f"),
      },
      {
        path: ".gitignore",
        id: "dogent-gitignore",
        sha256: sha("1"),
      },
    ],
    managedConfigEntries: [
      {
        path: "opencode.jsonc",
        kind: "plugin-registration",
        value: "./.opencode/dogent/plugin",
      },
    ],
    orphanedArtifacts: [
      {
        path: ".opencode/agents/dogent-retired.md",
        kind: "agent",
        previousSource: "assets/agents/dogent-retired.md",
        lastKnownHash: sha("2"),
        orphanedInPackageVersion: "1.2.0",
        orphanedAt: "2026-12-19T10:00:00Z",
      },
    ],
  };
}

function clone(value: JsonObject): JsonObject {
  return JSON.parse(JSON.stringify(value)) as JsonObject;
}

function parse(value: unknown, path: string | null = PATH): LockParseResult {
  return parseLock(`${JSON.stringify(value)}\n`, { path });
}

function codes(result: LockParseResult): string[] {
  return result.diagnostics.map((diagnostic) => diagnostic.code);
}

function expectValid(
  value: unknown,
  path: string | null = PATH,
): LockParseResult & { lock: NonNullable<LockParseResult["lock"]> } {
  const result = parse(value, path);
  assert.deepEqual(result.diagnostics, []);
  assert.notEqual(result.lock, null);
  return result as LockParseResult & {
    lock: NonNullable<LockParseResult["lock"]>;
  };
}

function expectError(result: LockParseResult, code: string): void {
  assert.equal(
    result.lock,
    null,
    `expected null lock for ${code}, got ${JSON.stringify(result.lock)}`,
  );
  assert.ok(
    codes(result).includes(code),
    `expected ${code}, got ${JSON.stringify(codes(result))}`,
  );
}

test("exposes a closed diagnostic-code list", () => {
  assert.ok(LOCK_DIAGNOSTIC_CODES.includes("LOCK_MISSING_KEY"));
  assert.ok(LOCK_DIAGNOSTIC_CODES.includes("LOCK_PATH_OVERLAP"));
  assert.equal(new Set(LOCK_DIAGNOSTIC_CODES).size, LOCK_DIAGNOSTIC_CODES.length);
});

test("parses the complete §6.4 lock model", () => {
  const result = expectValid(validLock());
  assert.deepEqual(result.lock.targets, ["opencode", "agents-md"]);
  assert.equal(result.lock.artifacts.length, 5);
  assert.equal(result.lock.managedBlocks.length, 2);
  assert.equal(result.lock.managedConfigEntries.length, 1);
  assert.equal(result.lock.orphanedArtifacts.length, 1);
});

test("accepts config-relative managed config values from a nested config path", () => {
  const input = clone(validLock());
  input.managedConfigEntries = [
    {
      path: "config/opencode.jsonc",
      kind: "plugin-registration",
      value: "../.opencode/dogent/plugin",
    },
  ];
  const result = expectValid(input);
  assert.equal(result.lock.managedConfigEntries[0]?.path, "config/opencode.jsonc");
});

test("accepts the agents-md-only and opencode-only target profiles", () => {
  const agentsMd = clone(validLock());
  agentsMd.targets = ["agents-md"];
  agentsMd.managedBlocks = [
    { path: "AGENTS.md", id: "dogent", sha256: sha("f") },
    { path: ".gitignore", id: "dogent-gitignore", sha256: sha("1") },
  ];
  agentsMd.managedConfigEntries = [];
  expectValid(agentsMd);

  const opencode = clone(validLock());
  opencode.targets = ["opencode"];
  opencode.managedBlocks = [
    { path: ".gitignore", id: "dogent-gitignore", sha256: sha("1") },
  ];
  expectValid(opencode);
});

test("normalizes targets and canonical record order", () => {
  const input = clone(validLock());
  input.targets = ["agents-md", "opencode"];
  (input.artifacts as JsonObject[]).reverse();
  const result = expectValid(input);
  assert.deepEqual(result.lock.targets, ["opencode", "agents-md"]);
  assert.deepEqual(
    result.lock.artifacts.map((artifact) => artifact.path),
    [
      ".opencode/agents/dogent-planner.md",
      ".opencode/commands/dogent-check.md",
      ".opencode/dogent/plugin/index.js",
      ".opencode/dogent/plugin/package.json",
      ".opencode/skills/dogent-roadmap/SKILL.md",
    ],
  );
  const serialized = serializeLock(result.lock);
  assert.equal(
    serialized,
    '{"lockfileVersion":1,"packageVersion":"1.2.3","configVersion":1,"targets":["opencode","agents-md"],"artifacts":[{"path":".opencode/agents/dogent-planner.md","kind":"agent","sha256":"' +
      sha("b") +
      '","source":"assets/agents/dogent-planner.md"},{"path":".opencode/commands/dogent-check.md","kind":"command","sha256":"' +
      sha("c") +
      '","source":"assets/commands/dogent-check.md"},{"path":".opencode/dogent/plugin/index.js","kind":"plugin-bundle","sha256":"' +
      sha("e") +
      '","source":"assets/opencode-plugin/index.js"},{"path":".opencode/dogent/plugin/package.json","kind":"plugin-manifest","sha256":"' +
      sha("d") +
      '","source":"assets/opencode-plugin/package.json"},{"path":".opencode/skills/dogent-roadmap/SKILL.md","kind":"skill","sha256":"' +
      sha("a") +
      '","source":"assets/skills/dogent-roadmap/SKILL.md"}],"managedBlocks":[{"path":".gitignore","id":"dogent-gitignore","sha256":"' +
      sha("1") +
      '"},{"path":"AGENTS.md","id":"dogent","sha256":"' +
      sha("f") +
      '"}],"managedConfigEntries":[{"path":"opencode.jsonc","kind":"plugin-registration","value":"./.opencode/dogent/plugin"}],"orphanedArtifacts":[{"path":".opencode/agents/dogent-retired.md","kind":"agent","previousSource":"assets/agents/dogent-retired.md","lastKnownHash":"' +
      sha("2") +
      '","orphanedInPackageVersion":"1.2.0","orphanedAt":"2026-12-19T10:00:00Z"}]}\n',
  );
});

test("round-trips through the canonical serializer", () => {
  const parsed = expectValid(validLock());
  const reparsed = expectValid(JSON.parse(serializeLock(parsed.lock)));
  assert.deepEqual(reparsed.lock, parsed.lock);
});

test("propagates strict JSON parse failures as managed-assets diagnostics", () => {
  const cases: { input: string | Uint8Array; code: string }[] = [
    { input: `\uFEFF${JSON.stringify(validLock())}`, code: "STRICT_JSON_BOM" },
    { input: new Uint8Array([0x7b, 0xff, 0x7d]), code: "STRICT_JSON_INVALID_UTF8" },
    { input: '{"lockfileVersion":1,// comment\n}', code: "STRICT_JSON_SYNTAX" },
    { input: '{"lockfileVersion":1,}', code: "STRICT_JSON_SYNTAX" },
    {
      input: '{"lockfileVersion":1,"lockfileVersion":1}',
      code: "STRICT_JSON_DUPLICATE_KEY",
    },
    { input: "[]", code: "STRICT_JSON_ROOT_NOT_OBJECT" },
  ];

  for (const { input, code } of cases) {
    const result = parseLock(input, { path: PATH });
    expectError(result, code);
    assert.equal(result.diagnostics[0]?.category, "managed-assets");
    assert.equal(result.diagnostics[0]?.path, PATH);
  }
});

test("rejects a duplicate key nested inside the lock", () => {
  const text = JSON.stringify(validLock()).replace(
    '"kind":"skill"',
    '"kind":"skill","kind":"skill"',
  );
  expectError(parseLock(text, { path: PATH }), "STRICT_JSON_DUPLICATE_KEY");
});

test("rejects missing top-level and record keys", () => {
  const mutations: ((value: JsonObject) => void)[] = [
    (value) => delete value.lockfileVersion,
    (value) => delete value.packageVersion,
    (value) => delete value.configVersion,
    (value) => delete value.targets,
    (value) => delete value.artifacts,
    (value) => delete value.managedBlocks,
    (value) => delete value.managedConfigEntries,
    (value) => delete value.orphanedArtifacts,
    (value) => delete (value.artifacts as JsonObject[])[0]?.source,
    (value) => delete (value.managedBlocks as JsonObject[])[0]?.id,
    (value) => delete (value.managedConfigEntries as JsonObject[])[0]?.value,
    (value) => delete (value.orphanedArtifacts as JsonObject[])[0]?.orphanedAt,
  ];

  for (const mutate of mutations) {
    const input = clone(validLock());
    mutate(input);
    expectError(parse(input), "LOCK_MISSING_KEY");
  }
});

test("rejects unknown keys at top level and in records", () => {
  const mutations: ((value: JsonObject) => void)[] = [
    (value) => {
      value.extra = true;
    },
    (value) => {
      (value.artifacts as JsonObject[])[0].extra = true;
    },
    (value) => {
      (value.managedBlocks as JsonObject[])[0].extra = true;
    },
    (value) => {
      (value.managedConfigEntries as JsonObject[])[0].extra = true;
    },
    (value) => {
      (value.orphanedArtifacts as JsonObject[])[0].extra = true;
    },
  ];

  for (const mutate of mutations) {
    const input = clone(validLock());
    mutate(input);
    expectError(parse(input), "LOCK_UNKNOWN_KEY");
  }
});

test("rejects invalid versions, types and values", () => {
  const cases: { mutate: (value: JsonObject) => void; code: string }[] = [
    {
      mutate: (value) => {
        value.lockfileVersion = 2;
      },
      code: "LOCK_VERSION_INVALID",
    },
    {
      mutate: (value) => {
        value.configVersion = 1.5;
      },
      code: "LOCK_VERSION_INVALID",
    },
    {
      mutate: (value) => {
        value.packageVersion = "";
      },
      code: "LOCK_PACKAGE_VERSION_INVALID",
    },
    {
      mutate: (value) => {
        value.packageVersion = 123;
      },
      code: "LOCK_TYPE_INVALID",
    },
    {
      mutate: (value) => {
        value.artifacts = {};
      },
      code: "LOCK_TYPE_INVALID",
    },
    {
      mutate: (value) => {
        (value.artifacts as JsonObject[])[0].kind = "binary";
      },
      code: "LOCK_ENUM_INVALID",
    },
    {
      mutate: (value) => {
        (value.artifacts as JsonObject[])[0].sha256 = "A".repeat(64);
      },
      code: "LOCK_SHA256_INVALID",
    },
    {
      mutate: (value) => {
        (value.artifacts as JsonObject[])[0].source = "/abs/source.md";
      },
      code: "LOCK_SOURCE_INVALID",
    },
  ];

  for (const { mutate, code } of cases) {
    const input = clone(validLock());
    mutate(input);
    expectError(parse(input), code);
  }
});

test("rejects invalid targets", () => {
  const cases: { targets: unknown; code: string }[] = [
    { targets: [], code: "LOCK_TARGET_INVALID" },
    { targets: ["opencode", "opencode"], code: "LOCK_TARGET_DUPLICATE" },
    { targets: ["unknown"], code: "LOCK_TARGET_INVALID" },
    { targets: "opencode", code: "LOCK_TYPE_INVALID" },
  ];

  for (const { targets, code } of cases) {
    const input = clone(validLock());
    input.targets = targets;
    expectError(parse(input), code);
  }
});

test("enforces artifact kind compatibility with generated path classes", () => {
  const cases: ((value: JsonObject) => void)[] = [
    (value) => {
      (value.artifacts as JsonObject[])[0].path = ".opencode/agents/x.md";
    },
    (value) => {
      (value.artifacts as JsonObject[])[0].path = "/abs/.opencode/skills/x/SKILL.md";
    },
    (value) => {
      (value.artifacts as JsonObject[])[0].path = "../.opencode/skills/x/SKILL.md";
    },
    (value) => {
      (value.artifacts as JsonObject[])[3].path = ".opencode/dogent/plugin/other.json";
    },
  ];

  for (const mutate of cases) {
    const input = clone(validLock());
    mutate(input);
    const result = parse(input);
    assert.equal(result.lock, null);
    assert.ok(
      codes(result).includes("LOCK_KIND_PATH_MISMATCH") ||
        codes(result).includes("LOCK_PATH_INVALID"),
      `unexpected codes ${JSON.stringify(codes(result))}`,
    );
  }
});

test("validates managed block identity/path pairing, uniqueness and target coupling", () => {
  const wrongPairing = clone(validLock());
  (wrongPairing.managedBlocks as JsonObject[])[0] = {
    path: ".gitignore",
    id: "dogent",
    sha256: sha("f"),
  };
  expectError(parse(wrongPairing), "LOCK_MANAGED_BLOCK_INVALID");

  const wrongPath = clone(validLock());
  (wrongPath.managedBlocks as JsonObject[])[0] = {
    path: "docs/AGENTS.md",
    id: "dogent",
    sha256: sha("f"),
  };
  expectError(parse(wrongPath), "LOCK_MANAGED_BLOCK_INVALID");

  const duplicate = clone(validLock());
  (duplicate.managedBlocks as JsonObject[]).push({
    path: "AGENTS.md",
    id: "dogent",
    sha256: sha("3"),
  });
  expectError(parse(duplicate), "LOCK_MANAGED_BLOCK_DUPLICATE");

  const missingGitignore = clone(validLock());
  missingGitignore.managedBlocks = [
    { path: "AGENTS.md", id: "dogent", sha256: sha("f") },
  ];
  expectError(parse(missingGitignore), "LOCK_MANAGED_BLOCK_INVALID");

  const forbiddenAgentsBlock = clone(validLock());
  forbiddenAgentsBlock.targets = ["opencode"];
  expectError(parse(forbiddenAgentsBlock), "LOCK_MANAGED_BLOCK_INVALID");
});

test("validates managed config entries", () => {
  const cases: ((entry: JsonObject) => void)[] = [
    (entry) => {
      entry.kind = "other";
    },
    (entry) => {
      entry.path = "/abs/opencode.jsonc";
    },
    (entry) => {
      entry.value = "./somewhere/else";
    },
    (entry) => {
      entry.value = "https://example.com/plugin";
    },
    (entry) => {
      entry.value = "../../outside";
    },
    (entry) => {
      entry.value = 42;
    },
  ];

  for (const mutate of cases) {
    const input = clone(validLock());
    mutate((input.managedConfigEntries as JsonObject[])[0]);
    const result = parse(input);
    assert.equal(result.lock, null);
    assert.ok(
      codes(result).includes("LOCK_CONFIG_ENTRY_INVALID") ||
        codes(result).includes("LOCK_ENUM_INVALID"),
      `unexpected codes ${JSON.stringify(codes(result))}`,
    );
  }

  const duplicate = clone(validLock());
  (duplicate.managedConfigEntries as JsonObject[]).push({
    path: "opencode.jsonc",
    kind: "plugin-registration",
    value: "./.opencode/dogent/plugin",
  });
  expectError(parse(duplicate), "LOCK_DUPLICATE_PATH");
});

test("validates orphaned artifact schema, hash, path class and timestamp", () => {
  const cases: { mutate: (orphan: JsonObject) => void; code: string }[] = [
    {
      mutate: (orphan) => {
        orphan.kind = "command";
      },
      code: "LOCK_KIND_PATH_MISMATCH",
    },
    {
      mutate: (orphan) => {
        orphan.lastKnownHash = "not-a-hash";
      },
      code: "LOCK_SHA256_INVALID",
    },
    {
      mutate: (orphan) => {
        orphan.orphanedInPackageVersion = "";
      },
      code: "LOCK_VALUE_INVALID",
    },
    {
      mutate: (orphan) => {
        orphan.orphanedAt = "2026-12-19";
      },
      code: "LOCK_ORPHAN_TIMESTAMP_INVALID",
    },
    {
      mutate: (orphan) => {
        orphan.orphanedAt = "2026-02-30T10:00:00Z";
      },
      code: "LOCK_ORPHAN_TIMESTAMP_INVALID",
    },
    {
      mutate: (orphan) => {
        orphan.orphanedAt = "2026-12-19T10:00:00";
      },
      code: "LOCK_ORPHAN_TIMESTAMP_INVALID",
    },
  ];

  for (const { mutate, code } of cases) {
    const input = clone(validLock());
    mutate((input.orphanedArtifacts as JsonObject[])[0]);
    expectError(parse(input), code);
  }
});

test("rejects duplicate and overlapping artifact paths", () => {
  const duplicateArtifact = clone(validLock());
  (duplicateArtifact.artifacts as JsonObject[]).push({
    path: ".opencode/skills/dogent-roadmap/SKILL.md",
    kind: "skill",
    sha256: sha("4"),
    source: "assets/skills/dogent-roadmap/SKILL.md",
  });
  expectError(parse(duplicateArtifact), "LOCK_DUPLICATE_PATH");

  const duplicateOrphan = clone(validLock());
  (duplicateOrphan.orphanedArtifacts as JsonObject[]).push({
    path: ".opencode/agents/dogent-retired.md",
    kind: "agent",
    previousSource: "assets/agents/dogent-retired.md",
    lastKnownHash: sha("5"),
    orphanedInPackageVersion: "1.2.0",
    orphanedAt: "2026-12-19T10:00:00Z",
  });
  expectError(parse(duplicateOrphan), "LOCK_DUPLICATE_PATH");

  const overlap = clone(validLock());
  (overlap.orphanedArtifacts as JsonObject[])[0] = {
    path: ".opencode/skills/dogent-roadmap/SKILL.md",
    kind: "skill",
    previousSource: "assets/skills/dogent-roadmap/SKILL.md",
    lastKnownHash: sha("6"),
    orphanedInPackageVersion: "1.2.0",
    orphanedAt: "2026-12-19T10:00:00Z",
  };
  expectError(parse(overlap), "LOCK_PATH_OVERLAP");
});

test("sorts diagnostics deterministically and fills every diagnostic field", () => {
  const input = clone(validLock());
  input.extra = true;
  delete input.packageVersion;
  (input.artifacts as JsonObject[])[0].sha256 = "bad";
  const result = parse(input);
  assert.equal(result.lock, null);
  assert.ok(result.diagnostics.length >= 3);
  for (let index = 0; index < result.diagnostics.length; index += 1) {
    const diagnostic = result.diagnostics[index];
    assert.ok(diagnostic);
    assert.equal(diagnostic.category, "managed-assets");
    assert.equal(diagnostic.severity, "error");
    assert.equal(diagnostic.path, PATH);
    assert.equal(diagnostic.line, null);
    assert.ok(diagnostic.remediation && diagnostic.remediation.length > 0);
    if (index > 0) {
      const previous = result.diagnostics[index - 1];
      assert.ok(previous);
      assert.ok(previous.code <= diagnostic.code);
    }
  }
});
