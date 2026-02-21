import assert from "node:assert/strict";
import test from "node:test";
import { sortDiagnostics } from "../../../src/core/diagnostics.js";
import {
  APPROVALS_DIAGNOSTIC_CODES,
  parseApprovals,
} from "../../../src/core/parsers/approvals.js";
import {
  CANONICAL_EMPTY_APPROVALS,
  serializeApprovals,
} from "../../../src/core/serializers/approvals.js";

type JsonObject = Record<string, unknown>;

const PATH = ".dogent/approvals.json";
const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);
const HASH_Z = "0123456789abcdef".repeat(4);

function record(
  taskId: string,
  planHash = HASH_A,
  approvedAt = "2026-01-01T00:00:00Z",
): JsonObject {
  return { taskId, planHash, approvedAt };
}

function validDocument(approvals: JsonObject = {}): JsonObject {
  return { version: 1, approvals };
}

function parseObject(value: JsonObject) {
  return parseApprovals(JSON.stringify(value), { path: PATH });
}

function codesOf(result: ReturnType<typeof parseApprovals>): string[] {
  return result.diagnostics.map((diagnostic) => diagnostic.code);
}

function assertRejected(
  result: ReturnType<typeof parseApprovals>,
  expectedCode: string,
): void {
  assert.equal(result.approvals, null);
  assert.ok(result.diagnostics.length > 0);
  assert.ok(
    codesOf(result).includes(expectedCode),
    `expected ${expectedCode}, got ${codesOf(result).join(", ")}`,
  );
  for (const diagnostic of result.diagnostics) {
    assert.equal(diagnostic.severity, "error");
    assert.equal(diagnostic.category, "workflow");
    assert.equal(diagnostic.path, PATH);
  }
}

test("canonical empty approvals bytes are exact", () => {
  assert.equal(CANONICAL_EMPTY_APPROVALS, '{"version":1,"approvals":{}}\n');
  assert.equal(
    serializeApprovals({ version: 1, approvals: [] }),
    CANONICAL_EMPTY_APPROVALS,
  );

  const parsed = parseApprovals(CANONICAL_EMPTY_APPROVALS, { path: PATH });
  assert.deepEqual(parsed, {
    approvals: { version: 1, approvals: [] },
    diagnostics: [],
  });
});

test("valid map preserves record text and sorts records by task ID", () => {
  const input = validDocument({
    "T-002": record("T-002", HASH_B, "2026-01-02T03:04:05+02:00"),
    "T-001": record("T-001", HASH_A, "2026-01-01T00:00:00.500Z"),
  });
  const result = parseObject(input);
  assert.deepEqual(result.diagnostics, []);
  assert.deepEqual(result.approvals, {
    version: 1,
    approvals: [
      {
        taskId: "T-001",
        planHash: HASH_A,
        approvedAt: "2026-01-01T00:00:00.500Z",
      },
      {
        taskId: "T-002",
        planHash: HASH_B,
        approvedAt: "2026-01-02T03:04:05+02:00",
      },
    ],
  });
});

test("serializer emits canonical compact key-ordered JSON with one final LF", () => {
  const document = {
    version: 1 as const,
    approvals: [
      {
        taskId: "T-002",
        planHash: HASH_B,
        approvedAt: "2026-01-02T03:04:05Z",
      },
      {
        taskId: "T-001",
        planHash: HASH_Z,
        approvedAt: "2026-01-01T00:00:00Z",
      },
    ],
  };
  const expected =
    `{"version":1,"approvals":{` +
    `"T-001":{"taskId":"T-001","planHash":"${HASH_Z}","approvedAt":"2026-01-01T00:00:00Z"},` +
    `"T-002":{"taskId":"T-002","planHash":"${HASH_B}","approvedAt":"2026-01-02T03:04:05Z"}` +
    `}}\n`;
  assert.equal(serializeApprovals(document), expected);
});

test("parsed document round-trips through canonical serialization", () => {
  const input = validDocument({
    "Z_9": record("Z_9", HASH_B, "2024-02-29T12:00:00-05:30"),
    "A-1": record("A-1", HASH_A, "2026-02-28T23:59:59Z"),
  });
  const parsed = parseObject(input);
  assert.deepEqual(parsed.diagnostics, []);
  assert.ok(parsed.approvals !== null);
  const serialized = serializeApprovals(parsed.approvals);
  assert.ok(serialized.endsWith("}\n"));
  assert.equal(serialized.endsWith("\n\n"), false);
  assert.deepEqual(parseApprovals(serialized, { path: PATH }), parsed);
});

test("strict JSON failures are reused with the workflow category", () => {
  const cases: Array<{ name: string; input: string | Uint8Array; code: string }> = [
    {
      name: "BOM",
      input: new Uint8Array([
        0xef,
        0xbb,
        0xbf,
        ...new TextEncoder().encode(CANONICAL_EMPTY_APPROVALS),
      ]),
      code: "STRICT_JSON_BOM",
    },
    {
      name: "invalid UTF-8",
      input: new Uint8Array([0x7b, 0xff, 0x7d]),
      code: "STRICT_JSON_INVALID_UTF8",
    },
    {
      name: "comment",
      input: '{"version":1,/*x*/"approvals":{}}',
      code: "STRICT_JSON_SYNTAX",
    },
    {
      name: "trailing comma",
      input: '{"version":1,"approvals":{},}',
      code: "STRICT_JSON_SYNTAX",
    },
    {
      name: "duplicate nested key",
      input: `{"version":1,"approvals":{"T-001":{"taskId":"T-001","taskId":"T-001","planHash":"${HASH_A}","approvedAt":"2026-01-01T00:00:00Z"}}}`,
      code: "STRICT_JSON_DUPLICATE_KEY",
    },
    {
      name: "non-object root",
      input: "[]",
      code: "STRICT_JSON_ROOT_NOT_OBJECT",
    },
  ];

  for (const item of cases) {
    const result = parseApprovals(item.input, { path: PATH });
    assert.equal(result.approvals, null, item.name);
    assert.ok(codesOf(result).includes(item.code), `${item.name}: ${codesOf(result)}`);
    for (const diagnostic of result.diagnostics) {
      assert.equal(diagnostic.category, "workflow", item.name);
    }
  }
});

test("top-level schema validates missing, unknown, version and container types", () => {
  assertRejected(
    parseObject({ version: 1 }),
    "APPROVALS_MISSING_KEY",
  );
  assertRejected(
    parseObject({ version: 1, approvals: {}, extra: true }),
    "APPROVALS_UNKNOWN_KEY",
  );
  assertRejected(
    parseObject({ version: 2, approvals: {} }),
    "APPROVALS_VERSION_INVALID",
  );
  assertRejected(
    parseObject({ version: "1", approvals: {} }),
    "APPROVALS_VERSION_INVALID",
  );
  for (const approvals of [null, [], "x", 1]) {
    assertRejected(
      parseObject({ version: 1, approvals }),
      "APPROVALS_TYPE_INVALID",
    );
  }
});

test("record schema validates shape, keys, types and task ID grammar", () => {
  assertRejected(
    parseObject(validDocument({ "T-001": null })),
    "APPROVALS_TYPE_INVALID",
  );
  assertRejected(
    parseObject(validDocument({ "T-001": [] })),
    "APPROVALS_TYPE_INVALID",
  );
  const missing = record("T-001") as JsonObject;
  delete missing.approvedAt;
  assertRejected(
    parseObject(validDocument({ "T-001": missing })),
    "APPROVALS_MISSING_KEY",
  );

  assertRejected(
    parseObject(
      validDocument({ "T-001": { ...record("T-001"), extra: "x" } }),
    ),
    "APPROVALS_UNKNOWN_KEY",
  );

  assertRejected(
    parseObject(
      validDocument({ "T-001": { ...record("T-001"), planHash: 42 } }),
    ),
    "APPROVALS_TYPE_INVALID",
  );

  assertRejected(
    parseObject(
      validDocument({ "T-001": { ...record("T-001"), approvedAt: 42 } }),
    ),
    "APPROVALS_TYPE_INVALID",
  );

  assertRejected(
    parseObject(validDocument({ "1bad": record("1bad") })),
    "APPROVALS_TASK_ID_INVALID",
  );

  assertRejected(
    parseObject(validDocument({ "T-001": record("T-002") })),
    "APPROVALS_KEY_MISMATCH",
  );
});

test("plan hash must be 64 lowercase hexadecimal characters", () => {
  const invalidHashes = [
    "",
    "a".repeat(63),
    "a".repeat(65),
    "A".repeat(64),
    "g".repeat(64),
  ];
  for (const planHash of invalidHashes) {
    assertRejected(
      parseObject(
        validDocument({ "T-001": record("T-001", planHash, "2026-01-01T00:00:00Z") }),
      ),
      "APPROVALS_PLAN_HASH_INVALID",
    );
  }
});

test("approvedAt accepts only real RFC 3339 date-times with timezone", () => {
  const valid = [
    "2024-02-29T23:59:59Z",
    "2024-02-29t23:59:59z",
    "2026-01-01T00:00:00.123456+00:00",
    "2026-12-31T23:59:59-05:30",
  ];
  for (const approvedAt of valid) {
    const result = parseObject(
      validDocument({ "T-001": record("T-001", HASH_A, approvedAt) }),
    );
    assert.deepEqual(result.diagnostics, [], approvedAt);
    assert.equal(result.approvals?.approvals[0]?.approvedAt, approvedAt);
  }

  const invalid = [
    "",
    "2026-01-01",
    "2026-01-01T00:00:00",
    "2026-02-29T00:00:00Z",
    "2026-13-01T00:00:00Z",
    "2026-01-32T00:00:00Z",
    "2026-01-01T24:00:00Z",
    "2026-01-01T00:60:00Z",
    "2026-01-01T00:00:60Z",
    "2026-01-01T00:00:00+24:00",
    "2026-01-01T00:00:00+01:60",
    "2026-01-01T00:00:00.Z",
    "not-a-timestamp",
  ];
  for (const approvedAt of invalid) {
    assertRejected(
      parseObject(
        validDocument({ "T-001": record("T-001", HASH_A, approvedAt) }),
      ),
      "APPROVALS_TIMESTAMP_INVALID",
    );
  }
});

test("diagnostics are aggregated, sorted canonically and closed-code constrained", () => {
  const result = parseObject({
    version: 2,
    approvals: {
      "T-002": { taskId: "T-001", planHash: "bad", approvedAt: "bad" },
      "T-001": null,
    },
  });
  assert.equal(result.approvals, null);
  assert.ok(result.diagnostics.length >= 4);
  assert.deepEqual(result.diagnostics, sortDiagnostics(result.diagnostics));
  assert.deepEqual(
    codesOf(result),
    codesOf(result).slice().sort(),
  );
  const closed = new Set<string>(APPROVALS_DIAGNOSTIC_CODES);
  for (const code of codesOf(result)) {
    assert.ok(closed.has(code), code);
  }
});
