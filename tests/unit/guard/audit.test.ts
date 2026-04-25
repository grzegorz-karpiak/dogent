import assert from "node:assert/strict";
import test from "node:test";
import {
  AUDIT_RECORD_KEYS,
  GUARD_AUDIT_CATEGORIES,
  auditRecordForDecision,
  createAuditRecord,
  formatAuditRecord,
} from "../../../src/guard/audit.js";

const TIMESTAMP = "2026-12-21T10:15:30.000Z";

test("exposes the closed audit categories and record keys", () => {
  assert.deepEqual(GUARD_AUDIT_CATEGORIES, [
    "protected-path",
    "role-policy",
    "plan-gate",
    "config-validation",
    "human-only-shell",
    "shell-safety",
    "invalid-resource",
    "no-decision",
  ]);
  assert.deepEqual(AUDIT_RECORD_KEYS, [
    "timestamp",
    "action",
    "result",
    "ruleId",
    "category",
  ]);
});

test("creates a sanitized audit record with exactly the allowed fields", () => {
  const record = createAuditRecord({
    timestamp: new Date(TIMESTAMP),
    action: "edit",
    result: "deny",
    ruleId: "GUARD_PROTECTED_PATH",
    category: "protected-path",
  });
  assert.deepEqual(record, {
    timestamp: TIMESTAMP,
    action: "edit",
    result: "deny",
    ruleId: "GUARD_PROTECTED_PATH",
    category: "protected-path",
  });
  assert.deepEqual(Object.keys(record), [...AUDIT_RECORD_KEYS]);
});

test("formatAuditRecord emits one compact JSONL line with final LF", () => {
  const line = formatAuditRecord({
    timestamp: TIMESTAMP,
    action: "shell",
    result: "deny",
    ruleId: "GUARD_HUMAN_ONLY_SHELL",
    category: "human-only-shell",
  });
  assert.equal(
    line,
    `{"timestamp":"${TIMESTAMP}","action":"shell","result":"deny","ruleId":"GUARD_HUMAN_ONLY_SHELL","category":"human-only-shell"}\n`,
  );
  assert.equal(line.split("\n").length, 2);
});

test("normalizes timestamp strings and Date values to ISO UTC", () => {
  const fromString = createAuditRecord({
    timestamp: "2026-12-21T11:15:30+01:00",
    action: "edit",
    result: "no-decision",
    ruleId: null,
    category: "no-decision",
  });
  assert.equal(fromString.timestamp, TIMESTAMP);
  const fromDate = createAuditRecord({
    timestamp: new Date("2026-12-21T10:15:30Z"),
    action: "edit",
    result: "no-decision",
    ruleId: null,
    category: "no-decision",
  });
  assert.equal(fromDate.timestamp, TIMESTAMP);
});

test("ignores extra properties so sensitive payloads never leak", () => {
  const input = {
    timestamp: TIMESTAMP,
    action: "shell",
    result: "deny" as const,
    ruleId: "GUARD_HUMAN_ONLY_SHELL",
    category: "human-only-shell" as const,
    prompt: "TOP SECRET PROMPT",
    command: "npx --no-install dogent sync --token secret",
    fileContent: "SECRET_FILE_BODY",
    toolOutput: "SECRET_TOOL_OUTPUT",
  };
  const record = createAuditRecord(input);
  const text = JSON.stringify(record);
  assert.ok(!text.includes("TOP SECRET"));
  assert.ok(!text.includes("secret"));
  assert.ok(!text.includes("SECRET_"));
  assert.deepEqual(Object.keys(record), [...AUDIT_RECORD_KEYS]);
});

test("records shell-safety denials with only the sanitized five fields", () => {
  const input = {
    timestamp: TIMESTAMP,
    action: "shell",
    result: "deny" as const,
    ruleId: "SHELL_DISK_FORMAT",
    category: "shell-safety" as const,
    resource: "mkfs.ext4 /dev/sdz",
    message: "dogent: shell command is denied by Shell Command Safety (SHELL_DISK_FORMAT)",
  };
  const record = createAuditRecord(input);
  assert.deepEqual(record, {
    timestamp: TIMESTAMP,
    action: "shell",
    result: "deny",
    ruleId: "SHELL_DISK_FORMAT",
    category: "shell-safety",
  });
  assert.deepEqual(Object.keys(record), [...AUDIT_RECORD_KEYS]);
  const line = formatAuditRecord(input);
  assert.ok(!line.includes("mkfs.ext4"));
  assert.ok(!line.includes("/dev/sdz"));
  assert.ok(!line.includes("denied by Shell Command Safety"));
});

test("rejects malformed action, result, ruleId and category values", () => {
  const base = {
    timestamp: TIMESTAMP,
    action: "edit",
    result: "deny" as const,
    ruleId: "GUARD_PROTECTED_PATH",
    category: "protected-path" as const,
  };
  assert.throws(() => createAuditRecord({ ...base, timestamp: "not-a-date" }));
  assert.throws(() => createAuditRecord({ ...base, action: "Edit with spaces" }));
  assert.throws(() =>
    createAuditRecord({ ...base, result: "allow" as "deny" }),
  );
  assert.throws(() => createAuditRecord({ ...base, ruleId: "bad rule" }));
  assert.throws(() =>
    createAuditRecord({ ...base, category: "unknown" as "protected-path" }),
  );
});

test("auditRecordForDecision maps deny and null decisions safely", () => {
  const denied = auditRecordForDecision({
    timestamp: TIMESTAMP,
    action: "edit",
    decision: {
      effect: "deny",
      ruleId: "GUARD_PLAN_GATE_DENIED",
      category: "plan-gate",
    },
  });
  assert.deepEqual(denied, {
    timestamp: TIMESTAMP,
    action: "edit",
    result: "deny",
    ruleId: "GUARD_PLAN_GATE_DENIED",
    category: "plan-gate",
  });

  const allowed = auditRecordForDecision({
    timestamp: TIMESTAMP,
    action: "edit",
    decision: null,
  });
  assert.deepEqual(allowed, {
    timestamp: TIMESTAMP,
    action: "edit",
    result: "no-decision",
    ruleId: null,
    category: "no-decision",
  });
});
