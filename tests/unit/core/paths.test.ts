import assert from "node:assert/strict";
import test from "node:test";
import {
  PATH_DIAGNOSTIC_CODES,
  isPathWithin,
  normalizeProjectPath,
  resolveConfigRelativePath,
  type PathResult,
} from "../../../src/core/paths.js";

function expectOk(result: PathResult): string {
  if (!result.ok) {
    throw new Error(`expected a normalized path, got ${result.diagnostics[0].code}`);
  }
  return result.path;
}

function expectCode(result: PathResult): string {
  if (result.ok) {
    throw new Error(`expected a failure, got '${result.path}'`);
  }
  assert.equal(result.diagnostics.length, 1);
  return result.diagnostics[0].code;
}

test("exposes the closed path diagnostic code list", () => {
  assert.deepEqual(PATH_DIAGNOSTIC_CODES, [
    "PATH_EMPTY",
    "PATH_NUL",
    "PATH_ABSOLUTE",
    "PATH_URL",
    "PATH_TRAVERSAL",
    "PATH_ESCAPE",
  ]);
});

test("normalizes project-relative paths to canonical POSIX form", () => {
  const cases: Array<[string, string]> = [
    ["a/b", "a/b"],
    ["a//b/", "a/b"],
    ["./a/./b", "a/b"],
    ["a\\b\\c", "a/b/c"],
    ["a/./b//c/", "a/b/c"],
    [".", "."],
    ["./", "."],
    ["a b/c d", "a b/c d"],
    ["A/B", "A/B"],
    ["café/żółć", "café/żółć"],
  ];
  for (const [input, expected] of cases) {
    assert.equal(expectOk(normalizeProjectPath(input)), expected, input);
  }
});

test("rejects empty, NUL and absolute project paths", () => {
  assert.equal(expectCode(normalizeProjectPath("")), "PATH_EMPTY");
  assert.equal(expectCode(normalizeProjectPath("a\u0000b")), "PATH_NUL");
  for (const input of [
    "/etc/passwd",
    "\\server\\share",
    "//server/share",
    "C:\\x",
    "C:x",
    "c:/x",
  ]) {
    assert.equal(expectCode(normalizeProjectPath(input)), "PATH_ABSOLUTE", input);
  }
});

test("rejects every '..' segment instead of resolving it", () => {
  for (const input of [
    "..",
    "../a",
    "a/..",
    "a/../b",
    "a/./../b",
    "a/../../b",
    "..\\a",
    "a\\..\\b",
  ]) {
    assert.equal(expectCode(normalizeProjectPath(input)), "PATH_TRAVERSAL", input);
  }
});

test("does not case-fold or Unicode-normalize segments", () => {
  assert.equal(expectOk(normalizeProjectPath("Link/./Target")), "Link/Target");
  assert.equal(expectOk(normalizeProjectPath("cafe\u0301")), "cafe\u0301");
});

test("resolves config-relative values from the config directory", () => {
  assert.equal(
    expectOk(resolveConfigRelativePath("opencode.jsonc", "./.opencode/dogent/plugin")),
    ".opencode/dogent/plugin",
  );
  assert.equal(
    expectOk(resolveConfigRelativePath(".opencode/opencode.jsonc", "./dogent/plugin")),
    ".opencode/dogent/plugin",
  );
  assert.equal(
    expectOk(
      resolveConfigRelativePath("config/opencode.jsonc", "../.opencode/dogent/plugin"),
    ),
    ".opencode/dogent/plugin",
  );
  assert.equal(
    expectOk(
      resolveConfigRelativePath("config/opencode.jsonc", "..\\.opencode\\dogent\\plugin"),
    ),
    ".opencode/dogent/plugin",
  );
  assert.equal(
    expectOk(resolveConfigRelativePath("a/b/c.jsonc", "../../x")),
    "x",
  );
});

test("rejects config-relative values that escape, are absolute or are URLs", () => {
  assert.equal(expectCode(resolveConfigRelativePath("opencode.jsonc", "..")), "PATH_ESCAPE");
  assert.equal(
    expectCode(resolveConfigRelativePath("a/b/c.jsonc", "../../../x")),
    "PATH_ESCAPE",
  );
  assert.equal(
    expectCode(resolveConfigRelativePath("config/opencode.jsonc", "/abs")),
    "PATH_ABSOLUTE",
  );
  assert.equal(
    expectCode(resolveConfigRelativePath("config/opencode.jsonc", "C:\\x")),
    "PATH_ABSOLUTE",
  );
  assert.equal(
    expectCode(resolveConfigRelativePath("config/opencode.jsonc", "https://example.com/x")),
    "PATH_URL",
  );
  assert.equal(expectCode(resolveConfigRelativePath("config/opencode.jsonc", "")), "PATH_EMPTY");
  assert.equal(
    expectCode(resolveConfigRelativePath("config/opencode.jsonc", "a\u0000b")),
    "PATH_NUL",
  );
});

test("rejects an invalid config path before resolving the value", () => {
  assert.equal(
    expectCode(resolveConfigRelativePath("../opencode.jsonc", "x")),
    "PATH_TRAVERSAL",
  );
  assert.equal(
    expectCode(resolveConfigRelativePath("/opencode.jsonc", "x")),
    "PATH_ABSOLUTE",
  );
});

test("returns structured diagnostics with the requested path and category", () => {
  const result = normalizeProjectPath("../x", {
    path: "dogent.config.json",
    category: "configuration",
  });
  if (result.ok) throw new Error("expected a failure");
  const [diagnostic] = result.diagnostics;
  assert.equal(diagnostic.code, "PATH_TRAVERSAL");
  assert.equal(diagnostic.category, "configuration");
  assert.equal(diagnostic.severity, "error");
  assert.equal(diagnostic.path, "dogent.config.json");
  assert.equal(diagnostic.line, null);
  assert.ok(diagnostic.remediation);

  const defaulted = normalizeProjectPath("/x");
  if (defaulted.ok) throw new Error("expected a failure");
  assert.equal(defaulted.diagnostics[0].category, "security");
  assert.equal(defaulted.diagnostics[0].path, null);
});

test("checks segment-prefix containment on normalized paths", () => {
  assert.equal(isPathWithin(".", "a/b"), true);
  assert.equal(isPathWithin("a", "a"), true);
  assert.equal(isPathWithin("a", "a/b"), true);
  assert.equal(isPathWithin("a//b", "a/b/c"), true);
  assert.equal(isPathWithin("a", "ab"), false);
  assert.equal(isPathWithin("a/b", "a"), false);
  assert.equal(isPathWithin("a", "."), false);
  assert.equal(isPathWithin("/abs", "abs/x"), false);
  assert.equal(isPathWithin("a", "../a/b"), false);
});
