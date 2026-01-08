import assert from "node:assert/strict";
import test from "node:test";
import {
  DIAGNOSTIC_CATEGORY_ORDER,
  DIAGNOSTIC_SEVERITY_ORDER,
  compareDiagnostics,
  sortDiagnostics,
  type Diagnostic,
} from "../../../src/core/diagnostics.js";

function diag(overrides: Partial<Diagnostic> = {}): Diagnostic {
  return {
    code: "TEST_CODE",
    category: "workflow",
    severity: "error",
    message: "test message",
    remediation: null,
    path: null,
    line: null,
    ...overrides,
  };
}

test("exposes the closed category and severity ordering", () => {
  assert.deepEqual(DIAGNOSTIC_CATEGORY_ORDER, [
    "installation",
    "configuration",
    "workflow",
    "managed-assets",
    "project-skills",
    "recovery",
    "security",
    "usage",
  ]);
  assert.deepEqual(DIAGNOSTIC_SEVERITY_ORDER, ["error", "warning", "info"]);
});

test("orders by category before severity", () => {
  const input = [
    diag({ category: "usage", severity: "error", code: "USAGE" }),
    diag({ category: "installation", severity: "info", code: "INSTALL" }),
    diag({ category: "configuration", severity: "warning", code: "CONFIG" }),
  ];

  assert.deepEqual(
    sortDiagnostics(input).map((item) => item.code),
    ["INSTALL", "CONFIG", "USAGE"],
  );
});

test("orders severity error, warning, info within a category", () => {
  const input = [
    diag({ severity: "info", code: "INFO" }),
    diag({ severity: "warning", code: "WARNING" }),
    diag({ severity: "error", code: "ERROR" }),
  ];

  assert.deepEqual(
    sortDiagnostics(input).map((item) => item.code),
    ["ERROR", "WARNING", "INFO"],
  );
});

test("orders paths lexicographically with null last", () => {
  const input = [
    diag({ path: null, code: "NULL" }),
    diag({ path: "src/b.ts", code: "B" }),
    diag({ path: "src/a.ts", code: "A" }),
    diag({ path: "a.ts", code: "ROOT" }),
  ];

  assert.deepEqual(
    sortDiagnostics(input).map((item) => item.code),
    ["ROOT", "A", "B", "NULL"],
  );
});

test("orders lines numerically ascending with null last", () => {
  const input = [
    diag({ path: "file.md", line: null, code: "NULL" }),
    diag({ path: "file.md", line: 10, code: "TEN" }),
    diag({ path: "file.md", line: 2, code: "TWO" }),
  ];

  assert.deepEqual(
    sortDiagnostics(input).map((item) => item.code),
    ["TWO", "TEN", "NULL"],
  );
});

test("uses code and then message as final tie-breakers", () => {
  const input = [
    diag({ code: "B", message: "a" }),
    diag({ code: "A", message: "z" }),
    diag({ code: "A", message: "a" }),
  ];

  assert.deepEqual(
    sortDiagnostics(input).map((item) => `${item.code}:${item.message}`),
    ["A:a", "A:z", "B:a"],
  );
});

test("compares composite diagnostics deterministically", () => {
  const first = diag({
    category: "configuration",
    severity: "warning",
    path: "b.json",
    line: 3,
    code: "B",
    message: "second",
  });
  const second = diag({
    category: "configuration",
    severity: "warning",
    path: "b.json",
    line: 3,
    code: "A",
    message: "first",
  });

  assert.equal(compareDiagnostics(first, second) > 0, true);
  assert.equal(compareDiagnostics(second, first) < 0, true);
  assert.equal(compareDiagnostics(first, first), 0);
});

test("does not mutate the input array", () => {
  const input = Object.freeze([
    diag({ severity: "info", code: "INFO" }),
    diag({ severity: "error", code: "ERROR" }),
  ]);

  const sorted = sortDiagnostics(input);

  assert.notStrictEqual(sorted, input);
  assert.deepEqual(input.map((item) => item.code), ["INFO", "ERROR"]);
  assert.deepEqual(sorted.map((item) => item.code), ["ERROR", "INFO"]);
  assert.deepEqual(sortDiagnostics([]), []);
});
