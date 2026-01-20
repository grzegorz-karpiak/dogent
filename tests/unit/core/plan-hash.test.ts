import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  computePlanApprovalHash,
  PLAN_HASH_DIAGNOSTIC_CODES,
  type PlanHashResult,
} from "../../../src/core/plan-hash.js";

interface ValidVector {
  name: string;
  kind: "valid";
  input: string;
  canonicalText: string;
  sha256: string;
}

interface InvalidVector {
  name: string;
  kind: "invalid";
  input: string;
  codes: string[];
}

interface VectorFixture {
  version: number;
  cases: Array<ValidVector | InvalidVector>;
}

const fixture: VectorFixture = JSON.parse(
  readFileSync(
    new URL("../../../../tests/fixtures/plan-hash-vectors.json", import.meta.url),
    "utf8",
  ),
) as VectorFixture;

function codesOf(result: PlanHashResult): string[] {
  return result.ok ? [] : result.diagnostics.map((diagnostic) => diagnostic.code);
}

function describe(result: PlanHashResult): string {
  return result.ok ? "ok" : codesOf(result).join(", ");
}

test("exposes the closed plan-hash diagnostic code list", () => {
  assert.deepEqual(PLAN_HASH_DIAGNOSTIC_CODES, ["PLAN_HASH_INVALID_UTF8"]);
});

test("the shared vector fixture is versioned and complete", () => {
  assert.equal(fixture.version, 1);
  assert.ok(fixture.cases.length > 0);
  const names = new Set<string>();
  for (const vector of fixture.cases) {
    assert.ok(!names.has(vector.name), `duplicate vector name '${vector.name}'`);
    names.add(vector.name);
    if (vector.kind === "valid") {
      assert.match(vector.sha256, /^[0-9a-f]{64}$/);
      assert.ok(!vector.canonicalText.endsWith("\n"), vector.name);
    }
  }
  for (const required of [
    "normative-lf",
    "crlf-normalized",
    "multiple-terminal-lf",
    "adjacent-blank-lines-preserved",
    "duplicate-metadata",
    "bom",
    "task-id-change",
    "content-whitespace-change",
  ]) {
    assert.ok(names.has(required), `missing required vector '${required}'`);
  }
});

for (const vector of fixture.cases) {
  test(`plan hash vector: ${vector.name}`, () => {
    const result = computePlanApprovalHash(vector.input);
    if (vector.kind === "valid") {
      assert.equal(result.ok, true, `expected success, got ${describe(result)}`);
      if (!result.ok) return;
      assert.equal(result.canonicalText, vector.canonicalText);
      assert.equal(result.hash, vector.sha256);
      return;
    }
    assert.equal(result.ok, false, "expected rejection");
    if (result.ok) return;
    const codes = codesOf(result);
    for (const code of vector.codes) {
      assert.ok(codes.includes(code), `expected ${code}, got ${codes.join(", ")}`);
    }
  });
}

test("decodes valid UTF-8 byte input exactly like string input", () => {
  const vector = fixture.cases.find(
    (candidate): candidate is ValidVector => candidate.name === "normative-lf" && candidate.kind === "valid",
  );
  assert.ok(vector);
  const bytes = new TextEncoder().encode(vector.input);
  const fromBytes = computePlanApprovalHash(bytes);
  const fromString = computePlanApprovalHash(vector.input);
  assert.deepEqual(fromBytes, fromString);
});

test("rejects invalid UTF-8 byte input with the plan-hash code", () => {
  const result = computePlanApprovalHash(new Uint8Array([0x23, 0x20, 0xff]));
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.deepEqual(
    result.diagnostics.map((diagnostic) => diagnostic.code),
    ["PLAN_HASH_INVALID_UTF8"],
  );
});

test("rejects a UTF-8 BOM in byte input", () => {
  const result = computePlanApprovalHash(new Uint8Array([0xef, 0xbb, 0xbf, 0x23, 0x20]));
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.ok(codesOf(result).includes("PLAN_BOM"));
});

test("attaches the document path to rejection diagnostics", () => {
  const result = computePlanApprovalHash(
    "# Plan\nTask: T-001\nStatus: draft\nStatus: approved\n## Goal\nImplement.\n",
    { path: "docs/PLAN.md" },
  );
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.ok(result.diagnostics.length > 0);
  assert.ok(result.diagnostics.every((diagnostic) => diagnostic.path === "docs/PLAN.md"));
});

test("changed Task ID or content whitespace changes the hash", () => {
  const hashOf = (name: string): string => {
    const vector = fixture.cases.find((candidate) => candidate.name === name);
    assert.ok(vector && vector.kind === "valid", name);
    const result = computePlanApprovalHash(vector.input);
    assert.equal(result.ok, true);
    return result.ok ? result.hash : "";
  };
  const normative = hashOf("normative-lf");
  assert.notEqual(hashOf("task-id-change"), normative);
  assert.notEqual(hashOf("content-whitespace-change"), normative);
});
