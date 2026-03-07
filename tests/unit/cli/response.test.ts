import assert from "node:assert/strict";
import test from "node:test";
import type { Diagnostic } from "../../../src/core/diagnostics.js";
import {
  RESPONSE_SCHEMA_VERSION,
  STATUS_EXIT_CODES,
  createBlockedResponse,
  createErrorResponse,
  createOkResponse,
  createResponse,
  exitCodeForStatus,
  serializeResponse,
  usageDiagnostic,
} from "../../../src/cli/response.js";

function diagnostic(overrides: Partial<Diagnostic>): Diagnostic {
  return {
    code: "TEST_CODE",
    category: "workflow",
    severity: "error",
    message: "Something failed.",
    remediation: "Fix it.",
    path: null,
    line: null,
    ...overrides,
  };
}

test("maps command status to the exact spec exit codes", () => {
  assert.equal(RESPONSE_SCHEMA_VERSION, 1);
  assert.deepEqual(STATUS_EXIT_CODES, { ok: 0, blocked: 1, error: 2 });
  assert.equal(exitCodeForStatus("ok"), 0);
  assert.equal(exitCodeForStatus("blocked"), 1);
  assert.equal(exitCodeForStatus("error"), 2);
});

test("creates common responses with every field present", () => {
  const response = createOkResponse("check", { valid: true }, []);
  assert.deepEqual(Object.keys(response), [
    "schemaVersion",
    "command",
    "status",
    "exitCode",
    "data",
    "diagnostics",
  ]);
  assert.equal(response.schemaVersion, 1);
  assert.equal(response.command, "check");
  assert.equal(response.status, "ok");
  assert.equal(response.exitCode, 0);
  assert.deepEqual(response.data, { valid: true });
  assert.deepEqual(response.diagnostics, []);
});

test("maps blocked and error builders to exit codes 1 and 2", () => {
  const diagnostics = [diagnostic({ code: "CONFLICT" })];
  const blocked = createBlockedResponse("sync", { conflicts: ["a"] }, diagnostics);
  assert.equal(blocked.status, "blocked");
  assert.equal(blocked.exitCode, 1);
  assert.equal(blocked.diagnostics[0].code, "CONFLICT");

  const error = createErrorResponse("cli", diagnostics);
  assert.equal(error.status, "error");
  assert.equal(error.exitCode, 2);
  assert.deepEqual(error.data, {});
  assert.equal(createResponse("status", "blocked", { ok: false }, []).exitCode, 1);
});

test("sorts diagnostics canonically and keeps all fields including null", () => {
  const unsorted: Diagnostic[] = [
    diagnostic({
      code: "Z_USAGE",
      category: "usage",
      severity: "info",
      remediation: null,
      path: "b.md",
      line: 2,
    }),
    diagnostic({
      code: "B_PATH_NULL",
      category: "installation",
      severity: "error",
      path: null,
      line: 3,
    }),
    diagnostic({
      code: "A_PATH",
      category: "installation",
      severity: "error",
      path: "a.json",
      line: 10,
    }),
    diagnostic({
      code: "B_PATH",
      category: "installation",
      severity: "error",
      path: "a.json",
      line: 2,
    }),
    diagnostic({
      code: "WARN",
      category: "installation",
      severity: "warning",
      path: "a.json",
      line: 1,
    }),
  ];
  const response = createOkResponse("check", {}, unsorted);
  assert.deepEqual(
    response.diagnostics.map((item) => item.code),
    ["B_PATH", "A_PATH", "B_PATH_NULL", "WARN", "Z_USAGE"],
  );
  assert.deepEqual(Object.keys(response.diagnostics[2]), [
    "code",
    "category",
    "severity",
    "message",
    "remediation",
    "path",
    "line",
  ]);
  assert.equal(response.diagnostics[2].path, null);
  assert.equal(response.diagnostics[2].line, 3);
  assert.equal(response.diagnostics[4].remediation, null);
});

test("serializes exactly one JSON document with a single final LF", () => {
  const response = createOkResponse("status", { nextAction: null }, []);
  const text = serializeResponse(response);
  assert.ok(text.endsWith("\n"));
  assert.equal(text.endsWith("\n\n"), false);
  assert.equal(text.trimEnd().includes("\n"), false);
  assert.deepEqual(JSON.parse(text), response);
  const raw = text.trimEnd();
  assert.ok(raw.startsWith('{"schemaVersion":1,"command":"status","status":"ok","exitCode":0,'));
});

test("builds stable usage diagnostics with actionable remediation", () => {
  const withLocation = usageDiagnostic(
    "USAGE_UNKNOWN_FLAG",
    "Unknown flag '--bogus'.",
    "Run dogent --help to list supported flags.",
  );
  assert.deepEqual(withLocation, {
    code: "USAGE_UNKNOWN_FLAG",
    category: "usage",
    severity: "error",
    message: "Unknown flag '--bogus'.",
    remediation: "Run dogent --help to list supported flags.",
    path: null,
    line: null,
  });

  const located = usageDiagnostic(
    "USAGE_INVALID_ARGUMENT",
    "Bad value.",
    "Use a valid value.",
    "a.txt",
    4,
  );
  assert.equal(located.path, "a.txt");
  assert.equal(located.line, 4);
  assert.equal(located.category, "usage");
});
