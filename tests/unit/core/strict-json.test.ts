import assert from "node:assert/strict";
import test from "node:test";
import {
  STRICT_JSON_DIAGNOSTIC_CODES,
  type StrictJsonResult,
  parseStrictJson,
} from "../../../src/core/strict-json.js";

const encoder = new TextEncoder();

function failureCodes(result: StrictJsonResult): string[] {
  return result.ok ? [] : result.diagnostics.map((diagnostic) => diagnostic.code);
}

function expectFailure(result: StrictJsonResult, code: string): void {
  assert.equal(result.ok, false);
  assert.equal(failureCodes(result).includes(code), true, `expected ${code} in ${failureCodes(result)}`);
}

test("exposes the closed strict JSON diagnostic code set", () => {
  assert.deepEqual(STRICT_JSON_DIAGNOSTIC_CODES, [
    "STRICT_JSON_BOM",
    "STRICT_JSON_INVALID_UTF8",
    "STRICT_JSON_SYNTAX",
    "STRICT_JSON_DUPLICATE_KEY",
    "STRICT_JSON_ROOT_NOT_OBJECT",
  ]);
});

test("accepts a canonical object with nested values", () => {
  const text =
    '{"version":1,"approvals":{"T-001":{"taskId":"T-001"}},"list":[1,true,null,"x"]}\n';
  const result = parseStrictJson(text, { path: "dogent.config.json" });

  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.value.version, 1);
    assert.deepEqual(result.value.list, [1, true, null, "x"]);
    const approvals = result.value.approvals as Record<string, { taskId: string }>;
    assert.equal(approvals["T-001"]?.taskId, "T-001");
  }
});

test("accepts an empty object and surrounding whitespace", () => {
  for (const text of ["{}", " \n{ }\t\n"]) {
    const result = parseStrictJson(text);
    assert.equal(result.ok, true);
    if (result.ok) assert.deepEqual(Object.keys(result.value), []);
  }
});

test("accepts valid UTF-8 byte input", () => {
  const result = parseStrictJson(encoder.encode('{"name":"Dōgent — 道"}'));

  assert.equal(result.ok, true);
  if (result.ok) assert.equal(result.value.name, "Dōgent — 道");
});

test("rejects a leading BOM in string input", () => {
  const result = parseStrictJson("\uFEFF{}");

  expectFailure(result, "STRICT_JSON_BOM");
  if (!result.ok) assert.equal(result.diagnostics[0]?.line, 1);
});

test("rejects a leading UTF-8 BOM in byte input", () => {
  const bytes = new Uint8Array([0xef, 0xbb, 0xbf, ...encoder.encode("{}")]);

  expectFailure(parseStrictJson(bytes), "STRICT_JSON_BOM");
});

test("keeps a non-leading U+FEFF as ordinary string content", () => {
  const result = parseStrictJson('{"a":"\uFEFF"}');

  assert.equal(result.ok, true);
});

test("rejects invalid UTF-8 byte input", () => {
  // 0xc3 must be followed by a continuation byte; 0x28 is not one.
  const bytes = new Uint8Array([0x7b, 0x22, 0x61, 0x22, 0x3a, 0x22, 0xc3, 0x28, 0x22, 0x7d]);
  const result = parseStrictJson(bytes, { path: "dogent.lock.json" });

  expectFailure(result, "STRICT_JSON_INVALID_UTF8");
  if (!result.ok) {
    assert.equal(result.diagnostics[0]?.line, null);
    assert.equal(result.diagnostics[0]?.path, "dogent.lock.json");
  }
});

test("rejects comments", () => {
  expectFailure(parseStrictJson('{"a":1} // trailing'), "STRICT_JSON_SYNTAX");
  expectFailure(parseStrictJson('{/* block */"a":1}'), "STRICT_JSON_SYNTAX");
  expectFailure(parseStrictJson('{"a":1,\n// line\n"b":2}'), "STRICT_JSON_SYNTAX");
});

test("rejects trailing commas", () => {
  expectFailure(parseStrictJson('{"a":1,}'), "STRICT_JSON_SYNTAX");
  expectFailure(parseStrictJson('{"a":[1,2,]}'), "STRICT_JSON_SYNTAX");
});

test("rejects non-JSON tokens", () => {
  for (const text of ["{'a':1}", "{a:1}", '{"a":NaN}', '{"a":+1}', '{"a":01}', "{} {}"]) {
    expectFailure(parseStrictJson(text), "STRICT_JSON_SYNTAX");
  }
});

test("rejects empty input", () => {
  for (const text of ["", "   \n"]) {
    const result = parseStrictJson(text);
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.diagnostics.length > 0, true);
      const line = result.diagnostics[0]?.line;
      assert.equal(typeof line, "number");
      assert.equal((line ?? 0) >= 1, true);
    }
  }
});

test("rejects non-object roots", () => {
  for (const text of ["[]", '"text"', "1", "true", "null"]) {
    expectFailure(parseStrictJson(text), "STRICT_JSON_ROOT_NOT_OBJECT");
  }
});

test("rejects duplicate keys at the top level", () => {
  const result = parseStrictJson('{"a":1,"a":2}');

  expectFailure(result, "STRICT_JSON_DUPLICATE_KEY");
  if (!result.ok) {
    assert.equal(result.diagnostics.length, 1);
    assert.match(result.diagnostics[0]?.message ?? "", /"a"/);
    assert.match(result.diagnostics[0]?.message ?? "", /\$\.a/);
    assert.equal(result.diagnostics[0]?.line, 1);
  }
});

test("rejects duplicate keys in nested objects with their source line", () => {
  const text = '{\n  "a": {\n    "b": 1,\n    "b": 2\n  }\n}';
  const result = parseStrictJson(text);

  expectFailure(result, "STRICT_JSON_DUPLICATE_KEY");
  if (!result.ok) {
    assert.equal(result.diagnostics.length, 1);
    assert.match(result.diagnostics[0]?.message ?? "", /\$\.a\.b/);
    assert.equal(result.diagnostics[0]?.line, 4);
  }
});

test("rejects duplicate keys inside array elements", () => {
  const result = parseStrictJson('{"list":[{"x":1,"x":2}]}');

  expectFailure(result, "STRICT_JSON_DUPLICATE_KEY");
  if (!result.ok) assert.match(result.diagnostics[0]?.message ?? "", /\$\.list\[0\]\.x/);
});

test("reports every repeated occurrence of a key", () => {
  const result = parseStrictJson('{"a":1,"a":2,"a":3}');

  expectFailure(result, "STRICT_JSON_DUPLICATE_KEY");
  if (!result.ok) assert.equal(result.diagnostics.length, 2);
});

test("accepts equal keys in distinct objects", () => {
  const result = parseStrictJson('{"a":{"b":1},"c":{"b":2}}');

  assert.equal(result.ok, true);
});

test("emits complete diagnostics with the requested category and path", () => {
  const result = parseStrictJson('{"a":1,"a":2}', {
    path: ".dogent/approvals.json",
    category: "workflow",
  });

  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.deepEqual(Object.keys(result.diagnostics[0] ?? {}).sort(), [
      "category",
      "code",
      "line",
      "message",
      "path",
      "remediation",
      "severity",
    ]);
    const diagnostic = result.diagnostics[0];
    assert.equal(diagnostic?.category, "workflow");
    assert.equal(diagnostic?.path, ".dogent/approvals.json");
    assert.equal(diagnostic?.severity, "error");
    assert.equal(diagnostic?.line, 1);
    assert.equal(typeof diagnostic?.remediation, "string");
    assert.notEqual(diagnostic?.remediation, "");
  }
});

test("defaults the category to configuration and the path to null", () => {
  const result = parseStrictJson("{} {}");

  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.diagnostics[0]?.category, "configuration");
    assert.equal(result.diagnostics[0]?.path, null);
  }
});

test("orders diagnostics deterministically by source line", () => {
  const text = '{\n  "a": 1,\n  "a": 2\n} trailing';
  const result = parseStrictJson(text);

  assert.equal(result.ok, false);
  if (!result.ok) {
    const lines = result.diagnostics.map((diagnostic) => diagnostic.line);
    assert.deepEqual(lines, [...lines].sort((a, b) => (a ?? 0) - (b ?? 0)));
    assert.equal(result.diagnostics[0]?.code, "STRICT_JSON_DUPLICATE_KEY");
  }
});
