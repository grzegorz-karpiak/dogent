import assert from "node:assert/strict";
import test from "node:test";
import {
  sortDiagnostics,
  type Diagnostic,
} from "../../../../src/core/diagnostics.js";
import {
  SKILL_PACK_DIAGNOSTIC_CODES,
  SKILL_PACK_MANIFEST_FILE,
  SKILL_PACK_MANIFEST_VERSION,
  SKILL_PACK_RESERVED_IDS,
  isReservedInstalledSkillId,
  isReservedSkillPackId,
  isValidInstalledSkillId,
  isValidSkillPackId,
  isValidSkillPackSkillName,
  isValidSkillPackSkillPath,
  isValidSkillPackVersion,
  parseSkillPackManifest,
  parseSkillPackSkill,
  skillPackInstalledSkillId,
  type SkillPackManifestResult,
  type SkillPackSkillResult,
} from "../../../../src/core/parsers/skill-pack.js";

function validManifest(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    manifestVersion: 1,
    id: "backend",
    version: "0.1.0",
    skills: [{ name: "api-design", path: "skills/api-design/SKILL.md" }],
    ...overrides,
  });
}

function skillMarkdown(
  name: string,
  description = "Designs backend APIs.",
  extra = "",
): string {
  return (
    "---\n" +
    `name: ${name}\n` +
    `description: ${description}\n` +
    extra +
    "---\n\n" +
    "## When to use\nUse for API design.\n"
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
    assert.ok(
      diagnostic.remediation !== null && diagnostic.remediation.length > 0,
    );
  }
}

function assertManifestRejected(
  result: SkillPackManifestResult,
  expectedCode: string,
): Diagnostic[] {
  assert.equal(result.manifest, null);
  assert.ok(
    codesOf(result.diagnostics).includes(expectedCode),
    `expected ${expectedCode}, got ${codesOf(result.diagnostics).join(", ")}`,
  );
  assertCanonical(result.diagnostics);
  return result.diagnostics;
}

function assertSkillRejected(
  result: SkillPackSkillResult,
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

test("skill pack constants, diagnostic codes and identifier helpers are closed", () => {
  assert.equal(SKILL_PACK_MANIFEST_FILE, "dogent-pack.json");
  assert.equal(SKILL_PACK_MANIFEST_VERSION, 1);
  assert.deepEqual([...SKILL_PACK_RESERVED_IDS], ["dogent", "core"]);
  assert.deepEqual([...SKILL_PACK_DIAGNOSTIC_CODES], [
    "SKILL_PACK_MANIFEST_KEY_MISSING",
    "SKILL_PACK_MANIFEST_KEY_UNKNOWN",
    "SKILL_PACK_MANIFEST_VERSION_INVALID",
    "SKILL_PACK_ID_INVALID",
    "SKILL_PACK_ID_RESERVED",
    "SKILL_PACK_VERSION_INVALID",
    "SKILL_PACK_SKILLS_INVALID",
    "SKILL_PACK_SKILL_DECLARATION_INVALID",
    "SKILL_PACK_SKILL_NAME_INVALID",
    "SKILL_PACK_SKILL_NAME_DUPLICATE",
    "SKILL_PACK_SKILL_PATH_INVALID",
    "SKILL_PACK_SKILL_PATH_DUPLICATE",
    "SKILL_PACK_INSTALLED_ID_INVALID",
    "SKILL_PACK_INSTALLED_ID_RESERVED",
    "SKILL_PACK_FRONTMATTER_INVALID",
    "SKILL_PACK_NAME_MISMATCH",
    "SKILL_PACK_PATH_ESCAPE",
  ]);

  const validIds = ["a", "backend", "a1-b2", "a".repeat(64)];
  const invalidIds = [
    "",
    "Backend",
    "1backend",
    "backend_skill",
    "backend--skill",
    "-backend",
    "backend-",
    "backend/skill",
    "é",
  ];
  for (const id of validIds) assert.equal(isValidSkillPackId(id), true, id);
  for (const id of invalidIds) assert.equal(isValidSkillPackId(id), false, id);
  for (const name of validIds) {
    assert.equal(isValidSkillPackSkillName(name), true, name);
  }
  for (const name of invalidIds) {
    assert.equal(isValidSkillPackSkillName(name), false, name);
  }

  assert.equal(isReservedSkillPackId("dogent"), true);
  assert.equal(isReservedSkillPackId("core"), true);
  assert.equal(isReservedSkillPackId("dogent-helper"), false);
  assert.equal(isReservedInstalledSkillId("dogent-roadmap"), true);
  assert.equal(isReservedInstalledSkillId("core-api"), false);
  assert.equal(skillPackInstalledSkillId("backend", "api-design"), "backend-api-design");

  const validInstalled = ["a", "1a", "backend-api-design", "a".repeat(64)];
  const invalidInstalled = [
    "",
    "Backend",
    "backend_api",
    "backend--api",
    "-backend",
    "backend-",
    "a".repeat(65),
  ];
  for (const id of validInstalled) {
    assert.equal(isValidInstalledSkillId(id), true, id);
  }
  for (const id of invalidInstalled) {
    assert.equal(isValidInstalledSkillId(id), false, id);
  }
});

test("accepts SemVer 2.0.0 versions and rejects invalid forms", () => {
  const valid = [
    "0.0.0",
    "0.1.0",
    "1.2.3",
    "1.2.3-alpha",
    "1.2.3-alpha.1",
    "1.2.3-0.3.7",
    "1.2.3-x.7.z.92",
    "1.2.3+build.1",
    "1.2.3-beta+exp.sha.5114f85",
  ];
  const invalid = [
    "",
    "1",
    "1.2",
    "01.2.3",
    "1.02.3",
    "1.2.03",
    "1.2.3.4",
    "v1.2.3",
    " 1.2.3",
    "1.2.3-",
    "1.2.3+",
    "1.2.3-01",
    "1.2.3-alpha..1",
  ];
  for (const version of valid) {
    assert.equal(isValidSkillPackVersion(version), true, version);
  }
  for (const version of invalid) {
    assert.equal(isValidSkillPackVersion(version), false, version);
  }
});

test("validates canonical pack-relative SKILL.md paths", () => {
  const valid = [
    "skills/api-design/SKILL.md",
    "a/SKILL.md",
    "skills/team/api-design/SKILL.md",
    "skills/api-design.v2/SKILL.md",
  ];
  const invalid = [
    "",
    "SKILL.md",
    "/skills/api-design/SKILL.md",
    "./skills/api-design/SKILL.md",
    "skills//api-design/SKILL.md",
    "skills/../api-design/SKILL.md",
    "skills/./api-design/SKILL.md",
    "skills\\api-design\\SKILL.md",
    "skills/api-design/../other/SKILL.md",
    "skills/api-design/README.md",
    "skills/api-design/SKILL.md/",
    "skills/api-design/SKILL.md\u0000",
    "C:/skills/api-design/SKILL.md",
  ];
  for (const path of valid) {
    assert.equal(isValidSkillPackSkillPath(path), true, path);
  }
  for (const path of invalid) {
    assert.equal(isValidSkillPackSkillPath(path), false, path);
  }
});

test("parses a valid strict manifest and accepts UTF-8 bytes", () => {
  const source = validManifest({
    version: "1.2.3-beta.1+build.5",
    skills: [
      { name: "api-design", path: "skills/api-design/SKILL.md" },
      { name: "db", path: "skills/db/SKILL.md" },
    ],
  });
  const expected = {
    manifestVersion: 1,
    id: "backend",
    version: "1.2.3-beta.1+build.5",
    skills: [
      { name: "api-design", path: "skills/api-design/SKILL.md" },
      { name: "db", path: "skills/db/SKILL.md" },
    ],
  };

  const fromString = parseSkillPackManifest(source);
  assert.deepEqual(fromString, { manifest: expected, diagnostics: [] });

  const fromBytes = parseSkillPackManifest(new TextEncoder().encode(source));
  assert.deepEqual(fromBytes, { manifest: expected, diagnostics: [] });

  const customPath = parseSkillPackManifest(source, {
    path: "packs/backend/dogent-pack.json",
  });
  assert.deepEqual(customPath, { manifest: expected, diagnostics: [] });
});

test("delegates strict JSON errors with the pack manifest path and category", () => {
  const duplicateTopLevel =
    '{"manifestVersion":1,"manifestVersion":1,"id":"backend","version":"0.1.0","skills":[{"name":"api-design","path":"skills/api-design/SKILL.md"}]}';
  const duplicateSkillKey =
    '{"manifestVersion":1,"id":"backend","version":"0.1.0","skills":[{"name":"api-design","name":"api-design","path":"skills/api-design/SKILL.md"}]}';
  const cases: readonly {
    input: string | Uint8Array;
    code: string;
  }[] = [
    { input: `\uFEFF${validManifest()}`, code: "STRICT_JSON_BOM" },
    { input: Uint8Array.from([0x7b, 0xff, 0x7d]), code: "STRICT_JSON_INVALID_UTF8" },
    { input: '{"manifestVersion":1,}', code: "STRICT_JSON_SYNTAX" },
    {
      input:
        '{"manifestVersion":1,"id":"backend","version":"0.1.0","skills":[]} // comment',
      code: "STRICT_JSON_SYNTAX",
    },
    { input: duplicateTopLevel, code: "STRICT_JSON_DUPLICATE_KEY" },
    { input: duplicateSkillKey, code: "STRICT_JSON_DUPLICATE_KEY" },
    { input: "[]", code: "STRICT_JSON_ROOT_NOT_OBJECT" },
  ];

  for (const entry of cases) {
    const result = parseSkillPackManifest(entry.input);
    assert.equal(result.manifest, null);
    assert.ok(
      codesOf(result.diagnostics).includes(entry.code),
      `expected ${entry.code}, got ${codesOf(result.diagnostics).join(", ")}`,
    );
    assertCanonical(result.diagnostics);
    for (const diagnostic of result.diagnostics) {
      assert.equal(diagnostic.path, "dogent-pack.json");
    }
  }
});

test("reports every missing or unknown manifest key", () => {
  const empty = parseSkillPackManifest("{}");
  assert.equal(empty.manifest, null);
  assertCanonical(empty.diagnostics);
  assert.equal(empty.diagnostics.length, 4);
  for (const key of ["manifestVersion", "id", "version", "skills"]) {
    const diagnostic = empty.diagnostics.find((item) =>
      item.message.includes(`'${key}'`),
    );
    assert.ok(diagnostic !== undefined, key);
    assert.equal(diagnostic.code, "SKILL_PACK_MANIFEST_KEY_MISSING");
  }

  const unknown = parseSkillPackManifest(
    validManifest({ hooks: [], scripts: {} }),
  );
  const diagnostics = assertManifestRejected(
    unknown,
    "SKILL_PACK_MANIFEST_KEY_UNKNOWN",
  );
  assert.equal(diagnostics.length, 2);
  assert.ok(diagnostics.some((item) => item.message.includes("'hooks'")));
  assert.ok(diagnostics.some((item) => item.message.includes("'scripts'")));
  for (const diagnostic of diagnostics) {
    assert.equal(diagnostic.code, "SKILL_PACK_MANIFEST_KEY_UNKNOWN");
  }
});

test("rejects invalid manifestVersion values", () => {
  for (const version of [0, 2, -1, 1.5, "1", true, null]) {
    const result = parseSkillPackManifest(
      validManifest({ manifestVersion: version }),
    );
    assertManifestRejected(result, "SKILL_PACK_MANIFEST_VERSION_INVALID");
  }
});

test("rejects invalid pack IDs and reserved pack IDs", () => {
  for (const id of ["", "Backend", "1backend", "backend_skill", "backend--skill", 123]) {
    const result = parseSkillPackManifest(validManifest({ id }));
    assertManifestRejected(result, "SKILL_PACK_ID_INVALID");
  }

  for (const id of ["dogent", "core"]) {
    const result = parseSkillPackManifest(validManifest({ id }));
    const diagnostics = assertManifestRejected(result, "SKILL_PACK_ID_RESERVED");
    assert.equal(diagnostics.length, 1);
  }
});

test("rejects invalid SemVer versions", () => {
  for (const version of ["", "1.2", "v1.0.0", "01.0.0", "1.0.0-", 1, null]) {
    const result = parseSkillPackManifest(validManifest({ version }));
    assertManifestRejected(result, "SKILL_PACK_VERSION_INVALID");
  }
});

test("requires a non-empty skills array and strict skill declarations", () => {
  for (const skills of [[], {}, "api-design", null, 1]) {
    const result = parseSkillPackManifest(validManifest({ skills }));
    const diagnostics = assertManifestRejected(
      result,
      "SKILL_PACK_SKILLS_INVALID",
    );
    assert.equal(diagnostics.length, 1);
  }

  for (const entry of ["api-design", null, [], 1]) {
    const result = parseSkillPackManifest(validManifest({ skills: [entry] }));
    assertManifestRejected(result, "SKILL_PACK_SKILL_DECLARATION_INVALID");
  }

  const missingPath = parseSkillPackManifest(
    validManifest({ skills: [{ name: "api-design" }] }),
  );
  const missingPathDiagnostics = assertManifestRejected(
    missingPath,
    "SKILL_PACK_SKILL_DECLARATION_INVALID",
  );
  assert.ok(missingPathDiagnostics[0]?.message.includes("'path'"));

  const missingBoth = parseSkillPackManifest(
    validManifest({ skills: [{}] }),
  );
  assert.equal(
    missingBoth.diagnostics.filter(
      (item) => item.code === "SKILL_PACK_SKILL_DECLARATION_INVALID",
    ).length,
    2,
  );

  const unknownKey = parseSkillPackManifest(
    validManifest({
      skills: [
        {
          name: "api-design",
          path: "skills/api-design/SKILL.md",
          permissions: ["read"],
        },
      ],
    }),
  );
  const unknownKeyDiagnostics = assertManifestRejected(
    unknownKey,
    "SKILL_PACK_SKILL_DECLARATION_INVALID",
  );
  assert.ok(unknownKeyDiagnostics.some((item) => item.message.includes("'permissions'")));
});

test("validates skill names and rejects duplicates of names and paths", () => {
  for (const name of ["", "Api", "1api", "api--design", "api_design", "api/design", 1]) {
    const result = parseSkillPackManifest(
      validManifest({
        skills: [{ name, path: "skills/api-design/SKILL.md" }],
      }),
    );
    assertManifestRejected(result, "SKILL_PACK_SKILL_NAME_INVALID");
  }

  const duplicateNames = parseSkillPackManifest(
    validManifest({
      skills: [
        { name: "api-design", path: "skills/a/SKILL.md" },
        { name: "api-design", path: "skills/b/SKILL.md" },
      ],
    }),
  );
  const nameDiagnostics = assertManifestRejected(
    duplicateNames,
    "SKILL_PACK_SKILL_NAME_DUPLICATE",
  );
  assert.equal(nameDiagnostics.length, 1);

  const duplicatePaths = parseSkillPackManifest(
    validManifest({
      skills: [
        { name: "api-design", path: "skills/a/SKILL.md" },
        { name: "database", path: "skills/a/SKILL.md" },
      ],
    }),
  );
  const pathDiagnostics = assertManifestRejected(
    duplicatePaths,
    "SKILL_PACK_SKILL_PATH_DUPLICATE",
  );
  assert.equal(pathDiagnostics.length, 1);

  const duplicateBoth = parseSkillPackManifest(
    validManifest({
      skills: [
        { name: "api-design", path: "skills/a/SKILL.md" },
        { name: "api-design", path: "skills/a/SKILL.md" },
      ],
    }),
  );
  const bothDiagnostics = assertManifestRejected(
    duplicateBoth,
    "SKILL_PACK_SKILL_NAME_DUPLICATE",
  );
  assert.ok(codesOf(bothDiagnostics).includes("SKILL_PACK_SKILL_PATH_DUPLICATE"));
});

test("rejects non-canonical, escaping and non-SKILL.md declaration paths", () => {
  const invalidPaths = [
    "",
    "SKILL.md",
    "/skills/api-design/SKILL.md",
    "./skills/api-design/SKILL.md",
    "skills//api-design/SKILL.md",
    "skills/../api-design/SKILL.md",
    "skills/./api-design/SKILL.md",
    "skills\\api-design\\SKILL.md",
    "skills/api-design/../other/SKILL.md",
    "skills/api-design/README.md",
    "skills/api-design/SKILL.md/",
    "skills/api-design/SKILL.md\u0000",
    "C:/skills/api-design/SKILL.md",
    1,
  ];
  for (const path of invalidPaths) {
    const result = parseSkillPackManifest(
      validManifest({ skills: [{ name: "api-design", path }] }),
    );
    assertManifestRejected(result, "SKILL_PACK_SKILL_PATH_INVALID");
  }
});

test("rejects reserved installed namespace and installed IDs over 64 characters", () => {
  const reserved = parseSkillPackManifest(
    validManifest({ id: "dogent-helper" }),
  );
  assertManifestRejected(reserved, "SKILL_PACK_INSTALLED_ID_RESERVED");

  const tooLong = parseSkillPackManifest(
    JSON.stringify({
      manifestVersion: 1,
      id: "a".repeat(30),
      version: "0.1.0",
      skills: [{ name: "b".repeat(34), path: "skills/api-design/SKILL.md" }],
    }),
  );
  assertManifestRejected(tooLong, "SKILL_PACK_INSTALLED_ID_INVALID");

  const boundarySkill = "b".repeat(33);
  const boundary = parseSkillPackManifest(
    JSON.stringify({
      manifestVersion: 1,
      id: "a".repeat(30),
      version: "0.1.0",
      skills: [{ name: boundarySkill, path: "skills/api-design/SKILL.md" }],
    }),
  );
  assert.deepEqual(boundary.diagnostics, []);
  assert.ok(boundary.manifest !== null);
  const declared = boundary.manifest.skills[0];
  assert.equal(declared?.name, boundarySkill);
  assert.equal(
    skillPackInstalledSkillId(boundary.manifest.id, declared?.name ?? "").length,
    64,
  );
});

test("returns deterministic canonical manifest diagnostics with a custom path", () => {
  const source = JSON.stringify({
    manifestVersion: 2,
    id: "core",
    version: "bad",
    extra: true,
    skills: [
      { name: "Api", path: "../outside/SKILL.md" },
      {
        name: "api-design",
        path: "skills/a/SKILL.md",
        hooks: ["postinstall"],
      },
      { name: "api-design", path: "skills/a/SKILL.md" },
    ],
  });
  const first = parseSkillPackManifest(source, {
    path: "packs/backend/dogent-pack.json",
  });
  const second = parseSkillPackManifest(source, {
    path: "packs/backend/dogent-pack.json",
  });
  assert.deepEqual(first, second);
  assert.equal(first.manifest, null);
  assertCanonical(first.diagnostics);
  assert.ok(first.diagnostics.length >= 5);
  for (const diagnostic of first.diagnostics) {
    assert.equal(diagnostic.path, "packs/backend/dogent-pack.json");
    assert.equal(diagnostic.line, null);
  }
  const codes = codesOf(first.diagnostics);
  assert.ok(codes.includes("SKILL_PACK_MANIFEST_VERSION_INVALID"));
  assert.ok(codes.includes("SKILL_PACK_ID_RESERVED"));
  assert.ok(codes.includes("SKILL_PACK_VERSION_INVALID"));
  assert.ok(codes.includes("SKILL_PACK_MANIFEST_KEY_UNKNOWN"));
  assert.ok(codes.includes("SKILL_PACK_SKILL_NAME_INVALID"));
  assert.ok(codes.includes("SKILL_PACK_SKILL_PATH_INVALID"));
  assert.ok(codes.includes("SKILL_PACK_SKILL_DECLARATION_INVALID"));
  assert.ok(codes.includes("SKILL_PACK_SKILL_NAME_DUPLICATE"));
  assert.ok(codes.includes("SKILL_PACK_SKILL_PATH_DUPLICATE"));
});

test("parses a valid pack skill and preserves source bytes, CRLF and extra frontmatter", () => {
  const source =
    "---\r\n" +
    "name: backend-api-design\r\n" +
    "description: Designs backend APIs.\r\n" +
    "license: MIT\r\n" +
    "metadata:\r\n" +
    "  owner: backend-team\r\n" +
    "---\r\n" +
    "\r\n" +
    "## When to use\r\n" +
    "Use for API design.\r\n";
  const result = parseSkillPackSkill({
    packId: "backend",
    skillName: "api-design",
    content: source,
    path: "skills/api-design/SKILL.md",
    supportingFiles: [
      "references/notes.md",
      {
        path: "references/schema.json",
        resolvedPath: "skills/api-design/references/schema.json",
      },
      { path: "templates/example.md", resolvedPath: null },
      { path: "templates/other.md" },
    ],
  });

  assert.deepEqual(result.diagnostics, []);
  assert.ok(result.skill !== null);
  if (result.skill === null) return;
  assert.equal(result.skill.id, "backend-api-design");
  assert.equal(result.skill.packId, "backend");
  assert.equal(result.skill.skillName, "api-design");
  assert.equal(result.skill.path, "skills/api-design/SKILL.md");
  assert.equal(result.skill.name, "backend-api-design");
  assert.equal(result.skill.description, "Designs backend APIs.");
  assert.equal(result.skill.source, source);
  assert.equal(result.skill.frontmatter.license, "MIT");
  const metadata = result.skill.frontmatter.metadata as Record<string, unknown>;
  assert.equal(metadata.owner, "backend-team");
  assert.deepEqual(result.skill.supportingFiles, [
    "references/notes.md",
    "references/schema.json",
    "templates/example.md",
    "templates/other.md",
  ]);
});

test("pack skill path defaults to the installed path and accepts EOF delimiter", () => {
  const content =
    "---\nname: backend-api-design\ndescription: Designs backend APIs.\n---";
  const result = parseSkillPackSkill({
    packId: "backend",
    skillName: "api-design",
    content,
  });
  assert.deepEqual(result.diagnostics, []);
  assert.ok(result.skill !== null);
  if (result.skill === null) return;
  assert.equal(result.skill.path, ".opencode/skills/backend-api-design/SKILL.md");
  assert.deepEqual(result.skill.supportingFiles, []);
});

test("validates pack skill identifiers and installed namespace boundaries", () => {
  for (const packId of ["", "Backend", "1backend", "backend_skill", "bad--pack"]) {
    const result = parseSkillPackSkill({
      packId,
      skillName: "api-design",
      content: skillMarkdown("backend-api-design"),
    });
    assertSkillRejected(result, "SKILL_PACK_ID_INVALID");
  }

  for (const packId of ["dogent", "core"]) {
    const result = parseSkillPackSkill({
      packId,
      skillName: "api-design",
      content: skillMarkdown("x"),
    });
    assertSkillRejected(result, "SKILL_PACK_ID_RESERVED");
  }

  const reservedNamespace = parseSkillPackSkill({
    packId: "dogent-helper",
    skillName: "api-design",
    content: skillMarkdown("x"),
  });
  assertSkillRejected(reservedNamespace, "SKILL_PACK_INSTALLED_ID_RESERVED");

  for (const skillName of ["", "Api", "1api", "api_design", "api--design"]) {
    const result = parseSkillPackSkill({
      packId: "backend",
      skillName,
      content: skillMarkdown("x"),
    });
    assertSkillRejected(result, "SKILL_PACK_SKILL_NAME_INVALID");
  }

  const bothInvalid = parseSkillPackSkill({
    packId: "Bad",
    skillName: "AlsoBad",
    content: skillMarkdown("x"),
  });
  assert.equal(bothInvalid.skill, null);
  assertCanonical(bothInvalid.diagnostics);
  assert.ok(codesOf(bothInvalid.diagnostics).includes("SKILL_PACK_ID_INVALID"));
  assert.ok(codesOf(bothInvalid.diagnostics).includes("SKILL_PACK_SKILL_NAME_INVALID"));

  const tooLong = parseSkillPackSkill({
    packId: "a".repeat(40),
    skillName: "b".repeat(30),
    content: skillMarkdown("x"),
  });
  assertSkillRejected(tooLong, "SKILL_PACK_INSTALLED_ID_INVALID");

  const boundaryPack = "a".repeat(30);
  const boundarySkill = "b".repeat(33);
  const boundaryInstalled = `${boundaryPack}-${boundarySkill}`;
  const boundary = parseSkillPackSkill({
    packId: boundaryPack,
    skillName: boundarySkill,
    content: skillMarkdown(boundaryInstalled),
  });
  assert.deepEqual(boundary.diagnostics, []);
  assert.ok(boundary.skill !== null);
  assert.equal(boundary.skill?.id.length, 64);
});

test("rejects invalid explicit pack skill paths", () => {
  const invalidPaths = [
    "",
    "SKILL.md",
    "/skills/api-design/SKILL.md",
    "./skills/api-design/SKILL.md",
    "skills//api-design/SKILL.md",
    "skills/../api-design/SKILL.md",
    "skills\\api-design\\SKILL.md",
    "skills/api-design/README.md",
    "skills/api-design/SKILL.md/",
    "skills/api-design/SKILL.md\u0000",
  ];
  for (const path of invalidPaths) {
    const result = parseSkillPackSkill({
      packId: "backend",
      skillName: "api-design",
      content: skillMarkdown("backend-api-design"),
      path,
    });
    const diagnostics = assertSkillRejected(
      result,
      "SKILL_PACK_SKILL_PATH_INVALID",
    );
    assert.equal(diagnostics.length, 1);
    assert.equal(diagnostics[0]?.path, null);
  }
});

test("rejects missing or malformed SKILL.md frontmatter delimiters", () => {
  const cases = [
    "# No frontmatter\n",
    "\uFEFF---\nname: backend-api-design\ndescription: d\n---\n",
    " ---\nname: backend-api-design\ndescription: d\n---\n",
    "---\nname: backend-api-design\ndescription: d\n",
    "---\nname: backend-api-design\ndescription: d\n--- trailing\n",
  ];
  for (const content of cases) {
    const result = parseSkillPackSkill({
      packId: "backend",
      skillName: "api-design",
      content,
      path: "skills/api-design/SKILL.md",
    });
    const diagnostics = assertSkillRejected(
      result,
      "SKILL_PACK_FRONTMATTER_INVALID",
    );
    assert.equal(diagnostics[0]?.path, "skills/api-design/SKILL.md");
  }
});

test("delegates strict YAML frontmatter checks and line numbers for pack skills", () => {
  const cases: readonly {
    content: string;
    code: string;
    line: number | null;
  }[] = [
    {
      content: "---\nname: backend-api-design\nname: other\ndescription: d\n---\n",
      code: "YAML_FRONTMATTER_PARSE_ERROR",
      line: 3,
    },
    {
      content: "---\nname: &x backend-api-design\ndescription: *x\n---\n",
      code: "YAML_FRONTMATTER_ALIAS",
      line: 3,
    },
    {
      content: "---\nname: !!str backend-api-design\ndescription: d\n---\n",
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
    const result = parseSkillPackSkill({
      packId: "backend",
      skillName: "api-design",
      content: entry.content,
      path: "skills/api-design/SKILL.md",
    });
    const diagnostics = assertSkillRejected(result, entry.code);
    const diagnostic = diagnostics.find((item) => item.code === entry.code);
    assert.ok(diagnostic !== undefined);
    assert.equal(diagnostic.line, entry.line);
    assert.equal(diagnostic.path, "skills/api-design/SKILL.md");
  }
});

test("requires package frontmatter name and non-empty description strings", () => {
  const cases: readonly { content: string; code: string }[] = [
    { content: "---\ndescription: d\n---\n", code: "YAML_FRONTMATTER_FIELD_INVALID" },
    {
      content: "---\nname: backend-api-design\ndescription: \"\"\n---\n",
      code: "YAML_FRONTMATTER_FIELD_INVALID",
    },
    {
      content: "---\nname:\n  nested: value\ndescription: d\n---\n",
      code: "YAML_FRONTMATTER_FIELD_INVALID",
    },
    {
      content: "---\nname: api-design\ndescription: d\n---\n",
      code: "SKILL_PACK_NAME_MISMATCH",
    },
  ];
  for (const entry of cases) {
    const result = parseSkillPackSkill({
      packId: "backend",
      skillName: "api-design",
      content: entry.content,
      path: "skills/api-design/SKILL.md",
    });
    assertSkillRejected(result, entry.code);
  }
});

test("reports a pack skill name mismatch against the installed skill ID", () => {
  const result = parseSkillPackSkill({
    packId: "backend",
    skillName: "api-design",
    content: skillMarkdown("api-design"),
    path: "skills/api-design/SKILL.md",
  });
  const diagnostics = assertSkillRejected(result, "SKILL_PACK_NAME_MISMATCH");
  const diagnostic = diagnostics[0];
  assert.ok(diagnostic !== undefined);
  assert.equal(diagnostic.path, "skills/api-design/SKILL.md");
  assert.equal(diagnostic.line, 2);
  assert.match(
    diagnostic.message,
    /frontmatter name must equal the installed pack skill ID 'backend-api-design'\./,
  );
  assert.equal(
    diagnostic.remediation,
    "Set frontmatter 'name' to 'backend-api-design'.",
  );
});

test("rejects supporting-file traversal, absolute paths, NUL and resolved-path escapes", () => {
  const cases = [
    { path: "../outside.md" },
    { path: "/absolute.md" },
    { path: "references/../../outside.md" },
    { path: "references\\..\\outside.md" },
    { path: "references/\u0000bad.md" },
    { path: "." },
    { path: "./" },
    { path: "references/ok.md", resolvedPath: "../outside.md" },
    { path: "references/ok.md", resolvedPath: "/outside/SKILL.md" },
  ];
  for (const file of cases) {
    const result = parseSkillPackSkill({
      packId: "backend",
      skillName: "api-design",
      content: skillMarkdown("backend-api-design"),
      path: "skills/api-design/SKILL.md",
      supportingFiles: ["references/valid.md", file],
    });
    const diagnostics = assertSkillRejected(result, "SKILL_PACK_PATH_ESCAPE");
    assert.equal(diagnostics.length, 1);
    assert.equal(diagnostics[0]?.path?.startsWith("skills/api-design/"), true);
    assert.equal(diagnostics[0]?.category, "project-skills");
  }

  const rootEscape = parseSkillPackSkill({
    packId: "backend",
    skillName: "api-design",
    content: skillMarkdown("backend-api-design"),
    path: "skills/api-design/SKILL.md",
    supportingFiles: [
      { path: "references/ok.md", resolvedPath: "../outside.md" },
    ],
  });
  const [rootDiagnostic] = assertSkillRejected(
    rootEscape,
    "SKILL_PACK_PATH_ESCAPE",
  );
  assert.match(rootDiagnostic.message, /outside the pack root/);
});

test("uses the default installed path for supporting-file containment diagnostics", () => {
  const result = parseSkillPackSkill({
    packId: "backend",
    skillName: "api-design",
    content: skillMarkdown("backend-api-design"),
    supportingFiles: ["../outside.md"],
  });
  const diagnostics = assertSkillRejected(result, "SKILL_PACK_PATH_ESCAPE");
  assert.equal(
    diagnostics[0]?.path,
    ".opencode/skills/backend-api-design/../outside.md",
  );
});

test("combines supporting-file and frontmatter diagnostics in canonical order", () => {
  const first = parseSkillPackSkill({
    packId: "backend",
    skillName: "api-design",
    content: skillMarkdown("wrong-name"),
    path: "skills/api-design/SKILL.md",
    supportingFiles: ["references/ok.md", "../outside.md"],
  });
  assert.equal(first.skill, null);
  assertCanonical(first.diagnostics);
  const codes = codesOf(first.diagnostics);
  assert.ok(codes.includes("SKILL_PACK_PATH_ESCAPE"));
  assert.ok(codes.includes("SKILL_PACK_NAME_MISMATCH"));
  assert.equal(first.diagnostics.length, 2);

  const missingFrontmatter = parseSkillPackSkill({
    packId: "backend",
    skillName: "api-design",
    content: "# No frontmatter\n",
    path: "skills/api-design/SKILL.md",
    supportingFiles: ["../outside.md"],
  });
  assert.equal(missingFrontmatter.skill, null);
  assertCanonical(missingFrontmatter.diagnostics);
  const missingCodes = codesOf(missingFrontmatter.diagnostics);
  assert.ok(missingCodes.includes("SKILL_PACK_PATH_ESCAPE"));
  assert.ok(missingCodes.includes("SKILL_PACK_FRONTMATTER_INVALID"));
  assert.equal(missingFrontmatter.diagnostics.length, 2);

  const second = parseSkillPackSkill({
    packId: "backend",
    skillName: "api-design",
    content: skillMarkdown("wrong-name"),
    path: "skills/api-design/SKILL.md",
    supportingFiles: ["references/ok.md", "../outside.md"],
  });
  assert.deepEqual(first, second);
});
