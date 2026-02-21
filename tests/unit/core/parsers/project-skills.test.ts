import assert from "node:assert/strict";
import test from "node:test";
import { sortDiagnostics, type Diagnostic } from "../../../../src/core/diagnostics.js";
import {
  DOGENT_SKILL_PREFIX,
  PROJECT_SKILLS_DIAGNOSTIC_CODES,
  isValidProjectSkillId,
  parseProjectSkill,
  validateProjectSkills,
  type ProjectSkillsSnapshot,
} from "../../../../src/core/parsers/project-skills.js";

function skillMarkdown(
  id: string,
  description = "Reviews payment-domain changes.",
  extra = "",
): string {
  return (
    "---\n" +
    `name: ${id}\n` +
    `description: ${description}\n` +
    extra +
    "---\n\n" +
    "## When to use\nUse for payments.\n"
  );
}

function codesOf(diagnostics: readonly Diagnostic[]): string[] {
  return diagnostics.map((diagnostic) => diagnostic.code);
}

function assertCanonical(diagnostics: readonly Diagnostic[]): void {
  assert.deepEqual(diagnostics, sortDiagnostics(diagnostics));
  for (const diagnostic of diagnostics) {
    assert.equal(diagnostic.severity, "error");
    assert.equal(diagnostic.category, "project-skills");
    assert.ok(diagnostic.message.length > 0);
    assert.ok(diagnostic.remediation !== null && diagnostic.remediation.length > 0);
  }
}

function assertRejected(
  result: ReturnType<typeof parseProjectSkill>,
  expectedCode: string,
): Diagnostic[] {
  assert.equal(result.skill, null);
  assert.ok(
    codesOf(result.diagnostics).includes(expectedCode),
    `expected ${expectedCode}, got ${codesOf(result.diagnostics).join(", ")}`,
  );
  assertCanonical(result.diagnostics);
  return result.diagnostics;
}

test("diagnostic codes and reserved prefix are closed constants", () => {
  assert.equal(DOGENT_SKILL_PREFIX, "dogent-");
  assert.deepEqual([...PROJECT_SKILLS_DIAGNOSTIC_CODES], [
    "PROJECT_SKILL_ID_INVALID",
    "PROJECT_SKILL_RESERVED_NAMESPACE",
    "PROJECT_SKILL_DUPLICATE_ID",
    "PROJECT_SKILL_MISSING_FILE",
    "PROJECT_SKILL_FRONTMATTER_INVALID",
    "PROJECT_SKILL_NAME_MISMATCH",
    "PROJECT_SKILL_PATH_ESCAPE",
  ]);
});

test("project skill ID grammar accepts only portable kebab-case IDs up to 64 chars", () => {
  const valid = [
    "a",
    "1",
    "payments-domain-review",
    "a1-b2-c3",
    "a".repeat(64),
  ];
  const invalid = [
    "",
    "Payments",
    "payments_domain",
    "payments--domain",
    "-payments",
    "payments-",
    "payments domain",
    "payments/domain",
    "payments.domain",
    "é",
    "a".repeat(65),
  ];
  for (const id of valid) assert.equal(isValidProjectSkillId(id), true, id);
  for (const id of invalid) assert.equal(isValidProjectSkillId(id), false, id);
});

test("accepts a valid project skill and preserves source bytes and extra keys", () => {
  const source =
    "---\r\n" +
    "name: payments-domain-review\r\n" +
    "description: Reviews payment-domain changes.\r\n" +
    "license: MIT\r\n" +
    "metadata:\r\n" +
    "  owner: payments-team\r\n" +
    "---\r\n" +
    "\r\n" +
    "## When to use\r\n" +
    "Use for payments.\r\n";
  const result = parseProjectSkill({
    id: "payments-domain-review",
    content: source,
    supportingFiles: ["references/domain-model.md"],
  });

  assert.deepEqual(result.diagnostics, []);
  assert.ok(result.skill !== null);
  if (result.skill === null) return;
  assert.equal(result.skill.id, "payments-domain-review");
  assert.equal(
    result.skill.path,
    ".opencode/skills/payments-domain-review/SKILL.md",
  );
  assert.equal(result.skill.name, "payments-domain-review");
  assert.equal(result.skill.description, "Reviews payment-domain changes.");
  assert.equal(result.skill.source, source);
  assert.equal(result.skill.frontmatter.license, "MIT");
  assert.deepEqual(result.skill.supportingFiles, ["references/domain-model.md"]);
});

test("rejects invalid IDs and the reserved dogent namespace", () => {
  const invalidId = parseProjectSkill({
    id: "Payments",
    content: skillMarkdown("Payments"),
  });
  const [idDiagnostic] = assertRejected(invalidId, "PROJECT_SKILL_ID_INVALID");
  assert.equal(idDiagnostic.path, ".opencode/skills/Payments/SKILL.md");

  const reserved = parseProjectSkill({
    id: "dogent-roadmap",
    content: skillMarkdown("dogent-roadmap"),
  });
  const [reservedDiagnostic] = assertRejected(
    reserved,
    "PROJECT_SKILL_RESERVED_NAMESPACE",
  );
  assert.equal(
    reservedDiagnostic.path,
    ".opencode/skills/dogent-roadmap/SKILL.md",
  );
});

test("rejects missing or malformed Markdown frontmatter delimiters", () => {
  const cases: readonly { content: string; line?: number }[] = [
    { content: "# No frontmatter\n" },
    { content: "\uFEFF---\nname: a\ndescription: d\n---\n" },
    { content: " ---\nname: a\ndescription: d\n---\n" },
    { content: "---\nname: a\ndescription: d\n" },
    { content: "---\nname: a\ndescription: d\n--- trailing\n" },
  ];
  for (const entry of cases) {
    const result = parseProjectSkill({ id: "a", content: entry.content });
    assertRejected(result, "PROJECT_SKILL_FRONTMATTER_INVALID");
  }
});

test("accepts a closing delimiter at EOF without a final newline", () => {
  const result = parseProjectSkill({
    id: "a",
    content: "---\nname: a\ndescription: d\n---",
  });
  assert.deepEqual(result.diagnostics, []);
  assert.ok(result.skill !== null);
});

test("requires name equal to the path-derived ID and a non-empty description", () => {
  const mismatch = parseProjectSkill({
    id: "payments-domain-review",
    content: skillMarkdown("other-name"),
  });
  const [mismatchDiagnostic] = assertRejected(
    mismatch,
    "PROJECT_SKILL_NAME_MISMATCH",
  );
  assert.equal(mismatchDiagnostic.path, ".opencode/skills/payments-domain-review/SKILL.md");
  assert.equal(mismatchDiagnostic.line, 2);

  const missingName = parseProjectSkill({
    id: "a",
    content: "---\ndescription: d\n---\n",
  });
  assertRejected(missingName, "YAML_FRONTMATTER_FIELD_INVALID");

  const emptyDescription = parseProjectSkill({
    id: "a",
    content: "---\nname: a\ndescription: \"\"\n---\n",
  });
  assertRejected(emptyDescription, "YAML_FRONTMATTER_FIELD_INVALID");

  const objectName = parseProjectSkill({
    id: "a",
    content: "---\nname:\n  nested: value\ndescription: d\n---\n",
  });
  assertRejected(objectName, "YAML_FRONTMATTER_FIELD_INVALID");
});

test("delegates strict YAML checks and reports file-absolute line numbers", () => {
  const cases: readonly { content: string; code: string; line: number | null }[] = [
    {
      content: "---\nname: a\nname: b\ndescription: d\n---\n",
      code: "YAML_FRONTMATTER_PARSE_ERROR",
      line: 3,
    },
    {
      content: "---\nname: &x a\ndescription: *x\n---\n",
      code: "YAML_FRONTMATTER_ALIAS",
      line: 3,
    },
    {
      content: "---\nname: !!str a\ndescription: d\n---\n",
      code: "YAML_FRONTMATTER_TAG",
      line: 2,
    },
    {
      content: "---\n- a\n---\n",
      code: "YAML_FRONTMATTER_ROOT_NOT_MAPPING",
      line: 2,
    },
    {
      content: "---\n---\n",
      code: "YAML_FRONTMATTER_DOCUMENT_COUNT",
      line: null,
    },
  ];
  for (const entry of cases) {
    const result = parseProjectSkill({ id: "a", content: entry.content });
    const diagnostics = result.diagnostics;
    assert.equal(result.skill, null);
    assert.ok(
      codesOf(diagnostics).includes(entry.code),
      `expected ${entry.code}, got ${codesOf(diagnostics).join(", ")}`,
    );
    const diagnostic = diagnostics.find((item) => item.code === entry.code);
    assert.ok(diagnostic !== undefined);
    assert.equal(diagnostic.line, entry.line, entry.code);
    assert.equal(diagnostic.path, ".opencode/skills/a/SKILL.md");
    assertCanonical(diagnostics);
  }
});

test("accepts scalar YAML keys normalized to strings as other metadata", () => {
  const result = parseProjectSkill({
    id: "a",
    content: "---\nname: a\ndescription: d\n1: one\ntrue: yes\n---\n",
  });
  assert.deepEqual(result.diagnostics, []);
  assert.ok(result.skill !== null);
  if (result.skill === null) return;
  assert.equal(result.skill.frontmatter["1"], "one");
  assert.equal(result.skill.frontmatter.true, "yes");
});

test("rejects supporting file paths that escape the skill directory", () => {
  const result = parseProjectSkill({
    id: "a",
    content: skillMarkdown("a"),
    supportingFiles: ["references/ok.md", "../../outside.md"],
  });
  assertRejected(result, "PROJECT_SKILL_PATH_ESCAPE");
});

test("validateProjectSkills scans only direct child directories", () => {
  const snapshot: ProjectSkillsSnapshot = {
    entries: [
      {
        name: "payments-domain-review",
        kind: "directory",
        skillMd: skillMarkdown("payments-domain-review"),
        supportingFiles: [{ path: "references/domain-model.md" }],
      },
      { name: "flat.md", kind: "file" },
      { name: "notes", kind: "other" },
    ],
  };
  const result = validateProjectSkills(snapshot);
  assert.deepEqual(result.diagnostics, []);
  assert.equal(result.skills.length, 1);
  assert.equal(result.skills[0]?.id, "payments-domain-review");
  assert.equal(result.skills[0]?.supportingFiles[0], "references/domain-model.md");
});

test("validateProjectSkills separates owned official assets from unowned dogent-* collisions", () => {
  const snapshot: ProjectSkillsSnapshot = {
    entries: [
      {
        name: "dogent-roadmap",
        kind: "directory",
        skillMd: skillMarkdown("dogent-roadmap"),
      },
      {
        name: "dogent-squatter",
        kind: "directory",
        skillMd: skillMarkdown("dogent-squatter"),
      },
    ],
  };
  const result = validateProjectSkills(snapshot, {
    ownedOfficialIds: ["dogent-roadmap"],
  });
  assert.equal(result.skills.length, 0);
  assert.equal(result.diagnostics.length, 1);
  assert.equal(result.diagnostics[0]?.code, "PROJECT_SKILL_RESERVED_NAMESPACE");
  assert.equal(
    result.diagnostics[0]?.path,
    ".opencode/skills/dogent-squatter",
  );
  assertCanonical(result.diagnostics);
});

test("validateProjectSkills reports missing SKILL.md, invalid content and duplicate IDs", () => {
  const snapshot: ProjectSkillsSnapshot = {
    entries: [
      { name: "missing-file", kind: "directory" },
      {
        name: "bad-name",
        kind: "directory",
        skillMd: skillMarkdown("different-name"),
      },
      {
        name: "duplicate",
        kind: "directory",
        skillMd: skillMarkdown("duplicate"),
      },
      {
        name: "duplicate",
        kind: "directory",
        skillMd: skillMarkdown("duplicate"),
      },
    ],
  };
  const result = validateProjectSkills(snapshot);
  const codes = codesOf(result.diagnostics);
  assert.ok(codes.includes("PROJECT_SKILL_MISSING_FILE"));
  assert.ok(codes.includes("PROJECT_SKILL_NAME_MISMATCH"));
  assert.ok(codes.includes("PROJECT_SKILL_DUPLICATE_ID"));
  assert.deepEqual(
    result.skills.map((skill) => skill.id),
    ["duplicate"],
  );
  const missing = result.diagnostics.find(
    (item) => item.code === "PROJECT_SKILL_MISSING_FILE",
  );
  assert.equal(missing?.path, ".opencode/skills/missing-file/SKILL.md");
  assertCanonical(result.diagnostics);
});

test("validateProjectSkills rejects symlinks and resolved paths escaping the root", () => {
  const snapshot: ProjectSkillsSnapshot = {
    entries: [
      {
        name: "escaping-dir",
        kind: "symlink",
        resolvedPath: "../outside/escaping-dir",
        skillMd: skillMarkdown("escaping-dir"),
      },
      {
        name: "escaping-file",
        kind: "directory",
        skillMd: skillMarkdown("escaping-file"),
        skillMdResolvedPath: "/outside/SKILL.md",
      },
      {
        name: "escaping-support",
        kind: "directory",
        skillMd: skillMarkdown("escaping-support"),
        supportingFiles: [
          {
            path: "references/secret.md",
            resolvedPath: "../outside/secret.md",
          },
        ],
      },
      {
        name: "internal-link",
        kind: "symlink",
        resolvedPath: ".opencode/skills/shared/internal-link",
        skillMd: skillMarkdown("internal-link"),
      },
    ],
  };
  const result = validateProjectSkills(snapshot);
  const escapes = result.diagnostics.filter(
    (item) => item.code === "PROJECT_SKILL_PATH_ESCAPE",
  );
  assert.equal(escapes.length, 3);
  const paths = escapes.map((item) => item.path);
  assert.ok(paths.includes(".opencode/skills/escaping-dir"));
  assert.ok(paths.includes(".opencode/skills/escaping-file/SKILL.md"));
  assert.ok(
    paths.includes(
      ".opencode/skills/escaping-support/references/secret.md",
    ),
  );
  assert.deepEqual(
    result.skills.map((skill) => skill.id),
    ["internal-link"],
  );
  assertCanonical(result.diagnostics);
});

test("validateProjectSkills returns deterministic canonical diagnostics and sorted stable output", () => {
  const snapshot: ProjectSkillsSnapshot = {
    entries: [
      { name: "z-skill", kind: "directory" },
      { name: "a-skill", kind: "directory" },
    ],
  };
  const first = validateProjectSkills(snapshot);
  const second = validateProjectSkills(snapshot);
  assert.deepEqual(first, second);
  assert.deepEqual(
    codesOf(first.diagnostics),
    ["PROJECT_SKILL_MISSING_FILE", "PROJECT_SKILL_MISSING_FILE"],
  );
  assert.deepEqual(
    first.diagnostics.map((item) => item.path),
    [
      ".opencode/skills/a-skill/SKILL.md",
      ".opencode/skills/z-skill/SKILL.md",
    ],
  );
  assertCanonical(first.diagnostics);
});
