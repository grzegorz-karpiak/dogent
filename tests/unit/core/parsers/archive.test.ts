import assert from "node:assert/strict";
import test from "node:test";
import { computePlanApprovalHash } from "../../../../src/core/plan-hash.js";
import {
  ARCHIVE_DIAGNOSTIC_CODES,
  type ArchiveEntry,
  parseArchiveDirectory,
  parseArchivedPlan,
  validateArchiveBacklog,
  validateArchives,
  type ArchivedPlanParseResult,
  type ParsedArchivedPlan,
} from "../../../../src/core/parsers/archive.js";
import { parseBacklog, type ParsedBacklog } from "../../../../src/core/parsers/backlog.js";

const ZERO_HASH = "0".repeat(64);
const GOAL_BODY = "Parse and validate the archived PLAN document.";
const APPROACH_BODY = "- Selected approach: the shared PLAN grammar engine.";

interface Section {
  name: string;
  body: string | null;
}

const DEFAULT_SECTIONS: Section[] = [
  { name: "Context", body: "- Sources: docs/initial/IMPLEMENTATION_SPEC.md §7.3, §7.4." },
  { name: "Goal", body: GOAL_BODY },
  { name: "Approach", body: APPROACH_BODY },
  { name: "Alternatives Considered", body: null },
  { name: "Acceptance Criteria", body: "- [AC-1] A completed PLAN parses with no diagnostics." },
  { name: "Scope", body: "- In: src/core/parsers/archive.ts.\n- Out: live approval records." },
  { name: "Steps", body: "1. Validate the metadata.\n2. Validate the sections." },
  {
    name: "Verification",
    body: "Command: npm test\nExpected: All relevant tests pass and exit code is 0.\nCriterion checks:\n- AC-1: unit test asserts a valid archive parses.",
  },
  { name: "Definition of Done", body: "- Every criterion is mapped to evidence." },
  { name: "Assumptions", body: "- None." },
  { name: "Risks", body: "- None." },
  { name: "Open questions", body: "" },
];

function defaultMetadata(taskId = "T-001"): string[] {
  return [
    `Task: ${taskId}`,
    "Status: done",
    "ApprovedAt: 2026-12-18T10:00:00Z",
    `ApprovedHash: ${ZERO_HASH}`,
    "CompletedAt: 2026-12-18T11:00:00Z",
  ];
}

function buildArchivedPlan(
  overrides: Record<string, string | null> = {},
  metadata: string | string[] = defaultMetadata(),
): string {
  const lines = ["# Plan", "", ...(Array.isArray(metadata) ? metadata : [metadata]), ""];
  for (const section of DEFAULT_SECTIONS) {
    const body = section.name in overrides ? overrides[section.name] : section.body;
    if (body === null) continue;
    lines.push(`## ${section.name}`);
    if (body !== "") lines.push(body);
    lines.push("");
  }
  return lines.join("\n");
}

function signArchivedPlan(input: string): string {
  assert.ok(input.includes(ZERO_HASH), "fixture must contain the zero hash placeholder");
  const hash = computePlanApprovalHash(input);
  assert.equal(hash.ok, true);
  assert.ok(hash.ok);
  return input.replace(ZERO_HASH, hash.hash);
}

function archivedDocument(
  taskId = "T-001",
  overrides: Record<string, string | null> = {},
): string {
  return signArchivedPlan(buildArchivedPlan(overrides, defaultMetadata(taskId)));
}

function archiveFile(
  taskId = "T-001",
  overrides: Record<string, string | null> = {},
): ArchiveEntry {
  return { kind: "file", name: `${taskId}.md`, content: archivedDocument(taskId, overrides) };
}

function codes(result: { diagnostics: { code: string }[] }): string[] {
  return result.diagnostics.map((diagnostic) => diagnostic.code);
}

function expectValid(
  result: ArchivedPlanParseResult,
): asserts result is ArchivedPlanParseResult & { plan: ParsedArchivedPlan } {
  assert.deepEqual(result.diagnostics, []);
  assert.notEqual(result.plan, null);
}

function expectError(result: ArchivedPlanParseResult, code: string): void {
  assert.equal(result.plan, null, `expected plan null for ${code}, got ${codes(result)}`);
  assert.ok(codes(result).includes(code), `expected ${code}, got ${codes(result)}`);
}

function parseTestBacklog(taskLines: string[]): ParsedBacklog {
  const result = parseBacklog(`# Backlog\n\nStage: M1\n${taskLines.join("\n")}\n`);
  assert.deepEqual(result.diagnostics, []);
  assert.ok(result.backlog !== null);
  return result.backlog;
}

function taskLine(status: "x" | " " | "~" | "!", id: string): string {
  return `- [${status}] [${id}] Task ${id} | Files: src/a.ts | Test: npm test`;
}

function archiveDirFiles(entries: ArchiveEntry[]) {
  const result = parseArchiveDirectory(entries);
  assert.deepEqual(result.diagnostics, []);
  return result.archives;
}

test("exposes the closed archive diagnostic code list", () => {
  assert.deepEqual(ARCHIVE_DIAGNOSTIC_CODES, [
    "ARCHIVE_ENTRY_INVALID",
    "ARCHIVE_FILENAME_INVALID",
    "ARCHIVE_TASK_MISMATCH",
    "ARCHIVE_HASH_MISMATCH",
    "ARCHIVE_DUPLICATE_ID",
    "ARCHIVE_BACKLOG_MISSING",
    "ARCHIVE_BACKLOG_PAIRING",
  ]);
});

test("parses a canonical completed archived PLAN into the typed model", () => {
  const input = archivedDocument();
  const result = parseArchivedPlan(input);
  expectValid(result);
  assert.equal(result.plan.metadata.task, "T-001");
  assert.equal(result.plan.metadata.status, "done");
  assert.equal(result.plan.metadata.approvedAt, "2026-12-18T10:00:00Z");
  assert.equal(result.plan.metadata.completedAt, "2026-12-18T11:00:00Z");
  const expectedHash = computePlanApprovalHash(input);
  assert.ok(expectedHash.ok);
  assert.equal(result.plan.metadata.approvedHash, expectedHash.hash);
  assert.deepEqual(
    result.plan.criteria.map((criterion) => criterion.id),
    ["AC-1"],
  );
  assert.deepEqual(result.plan.steps, ["Validate the metadata.", "Validate the sections."]);
  assert.deepEqual(result.plan.scope, {
    in: "src/core/parsers/archive.ts.",
    out: "live approval records.",
  });
  assert.deepEqual(result.plan.openQuestions, []);
});

test("accepts metadata in any allowed order and an optional Alternatives Considered section", () => {
  const metadata = [
    "Status: done",
    "Task: T-001",
    "CompletedAt: 2026-12-18T11:00:00Z",
    `ApprovedHash: ${ZERO_HASH}`,
    "ApprovedAt: 2026-12-18T10:00:00Z",
  ];
  const input = signArchivedPlan(
    buildArchivedPlan({ "Alternatives Considered": "- One credible alternative." }, metadata),
  );
  expectValid(parseArchivedPlan(input));
});

test("rejects a UTF-8 BOM instead of stripping it", () => {
  expectError(parseArchivedPlan(`\uFEFF${archivedDocument()}`), "PLAN_BOM");
});

test("accepts CRLF line endings while validating the canonical hash", () => {
  const crlf = archivedDocument().replace(/\n/g, "\r\n");
  expectValid(parseArchivedPlan(crlf));
});

test("shares the PLAN section grammar with the active parser", () => {
  expectError(
    parseArchivedPlan(archivedDocument("T-001", { Goal: null })),
    "PLAN_SECTION_MISSING",
  );
  expectError(
    parseArchivedPlan(
      archivedDocument("T-001", { "Acceptance Criteria": "- [AC-1] One.\n- [AC-2] Two." }),
    ),
    "PLAN_VERIFICATION_CRITERION_MISSING",
  );
  expectError(
    parseArchivedPlan(archivedDocument("T-001", { Steps: "1. One.\n3. Three." })),
    "PLAN_STEPS_INVALID",
  );
});

test("rejects active statuses and requires Status: done", () => {
  for (const status of ["draft", "approved", "in-progress", "complete"]) {
    const input = buildArchivedPlan({}, defaultMetadata().map((line) =>
      line.startsWith("Status:") ? `Status: ${status}` : line,
    ));
    const result = parseArchivedPlan(input);
    expectError(result, "PLAN_METADATA_INVALID");
  }
});

test("requires ApprovedAt, ApprovedHash and CompletedAt", () => {
  const cases: Array<[string, string[]]> = [
    ["missing ApprovedAt", defaultMetadata().filter((line) => !line.startsWith("ApprovedAt:"))],
    ["missing ApprovedHash", defaultMetadata().filter((line) => !line.startsWith("ApprovedHash:"))],
    ["missing CompletedAt", defaultMetadata().filter((line) => !line.startsWith("CompletedAt:"))],
    ["duplicate CompletedAt", [...defaultMetadata(), "CompletedAt: 2026-12-18T12:00:00Z"]],
  ];
  for (const [label, metadata] of cases) {
    const result = parseArchivedPlan(buildArchivedPlan({}, metadata));
    const expected =
      label.startsWith("duplicate") ? "PLAN_METADATA_DUPLICATE" : "PLAN_METADATA_STATE";
    assert.equal(result.plan, null, label);
    assert.ok(codes(result).includes(expected), `${label}: expected ${expected}, got ${codes(result)}`);
  }
});

test("validates archived metadata values and placeholders", () => {
  const invalidCases: Array<[string, string[], string]> = [
    [
      "invalid ApprovedAt",
      defaultMetadata().map((line) =>
        line.startsWith("ApprovedAt:") ? "ApprovedAt: 2026-02-30T10:00:00Z" : line,
      ),
      "PLAN_METADATA_INVALID",
    ],
    [
      "invalid CompletedAt",
      defaultMetadata().map((line) =>
        line.startsWith("CompletedAt:") ? "CompletedAt: 2026-12-18T10:00:00" : line,
      ),
      "PLAN_METADATA_INVALID",
    ],
    [
      "uppercase ApprovedHash",
      defaultMetadata().map((line) =>
        line.startsWith("ApprovedHash:") ? `ApprovedHash: ${"A".repeat(64)}` : line,
      ),
      "PLAN_METADATA_INVALID",
    ],
    [
      "short ApprovedHash",
      defaultMetadata().map((line) =>
        line.startsWith("ApprovedHash:") ? `ApprovedHash: ${"0".repeat(63)}` : line,
      ),
      "PLAN_METADATA_INVALID",
    ],
    [
      "placeholder CompletedAt",
      defaultMetadata().map((line) =>
        line.startsWith("CompletedAt:") ? "CompletedAt: TBD" : line,
      ),
      "PLAN_PLACEHOLDER",
    ],
  ];
  for (const [label, metadata, expected] of invalidCases) {
    const result = parseArchivedPlan(buildArchivedPlan({}, metadata));
    assert.equal(result.plan, null, label);
    assert.ok(codes(result).includes(expected), `${label}: expected ${expected}, got ${codes(result)}`);
  }
});

test("rejects unresolved Open questions in an archived PLAN", () => {
  const result = parseArchivedPlan(
    archivedDocument("T-001", { "Open questions": "- Is this still unresolved?" }),
  );
  expectError(result, "PLAN_OPEN_QUESTIONS");
  assert.equal(result.diagnostics.find((d) => d.code === "PLAN_OPEN_QUESTIONS")?.severity, "error");
});

test("rejects a stored ApprovedHash that does not match the canonical hash", () => {
  const original = archivedDocument();
  const tampered = original.replace(GOAL_BODY, `${GOAL_BODY} Changed.`);
  const result = parseArchivedPlan(tampered);
  expectError(result, "ARCHIVE_HASH_MISMATCH");
  assert.equal(
    result.diagnostics.find((d) => d.code === "ARCHIVE_HASH_MISMATCH")?.line,
    6,
  );
});

test("managed metadata is excluded from the archive approval hash", () => {
  const original = archivedDocument();
  const changedCompletedAt = original.replace(
    "CompletedAt: 2026-12-18T11:00:00Z",
    "CompletedAt: 2026-12-19T11:00:00Z",
  );
  expectValid(parseArchivedPlan(changedCompletedAt));
});

test("enforces Task equality with the filename stem when taskId is supplied", () => {
  const input = archivedDocument("T-001");
  expectValid(parseArchivedPlan(input, { taskId: "T-001" }));
  const result = parseArchivedPlan(input, { taskId: "T-002", path: "docs/plans/T-002.md" });
  expectError(result, "ARCHIVE_TASK_MISMATCH");
  assert.equal(
    result.diagnostics.find((d) => d.code === "ARCHIVE_TASK_MISMATCH")?.path,
    "docs/plans/T-002.md",
  );
});

test("parses a flat archive directory of completed PLAN files", () => {
  const result = parseArchiveDirectory([archiveFile("T-002"), archiveFile("T-001")]);
  assert.deepEqual(result.diagnostics, []);
  assert.deepEqual(
    result.archives.map((archive) => [archive.id, archive.path]),
    [
      ["T-002", "docs/plans/T-002.md"],
      ["T-001", "docs/plans/T-001.md"],
    ],
  );
});

test("rejects subdirectories, non-PLAN names and malformed archive contents", () => {
  const result = parseArchiveDirectory(
    [
      { kind: "directory", name: "nested" },
      { kind: "file", name: "T-001.txt", content: "x" },
      { kind: "file", name: "T-001.MD", content: "x" },
      { kind: "file", name: "1-T.md", content: "x" },
      {
        kind: "file",
        name: "T-003.md",
        content: archivedDocument("T-999"),
      },
    ],
    { archiveDir: "archive/plans" },
  );
  assert.deepEqual(
    [...new Set(codes(result))].sort(),
    ["ARCHIVE_ENTRY_INVALID", "ARCHIVE_FILENAME_INVALID", "ARCHIVE_TASK_MISMATCH"],
  );
  assert.equal(result.archives.length, 0);
  assert.ok(
    result.diagnostics.filter((d) => d.code === "ARCHIVE_FILENAME_INVALID").every(
      (d) => d.path === "archive/plans/T-001.txt" ||
        d.path === "archive/plans/T-001.MD" ||
        d.path === "archive/plans/1-T.md",
    ),
  );
  assert.ok(
    result.diagnostics.some(
      (d) => d.code === "ARCHIVE_TASK_MISMATCH" && d.path === "archive/plans/T-003.md",
    ),
  );
});

test("rejects duplicate archive IDs", () => {
  const duplicate = archiveFile("T-001");
  const result = parseArchiveDirectory([duplicate, duplicate]);
  assert.deepEqual(codes(result), ["ARCHIVE_DUPLICATE_ID"]);
  assert.equal(result.archives.length, 1);
});

test("orders archive directory diagnostics deterministically across files", () => {
  const result = parseArchiveDirectory([
    { kind: "file", name: "z.txt", content: "x" },
    { kind: "file", name: "T-002.md", content: archivedDocument("T-999") },
    { kind: "directory", name: "sub" },
  ]);
  assert.deepEqual(
    result.diagnostics.map((d) => d.path),
    ["docs/plans/T-002.md", "docs/plans/sub", "docs/plans/z.txt"],
  );
});

test("reports invalid archived document grammar with archive path and line", () => {
  const invalid = signArchivedPlan(
    buildArchivedPlan({ Steps: "1. Only one." }).replace("## Goal", "## Unknown"),
  );
  const result = parseArchiveDirectory([
    { kind: "file", name: "T-001.md", content: invalid },
  ]);
  assert.ok(codes(result).includes("PLAN_SECTION_UNKNOWN"));
  const diagnostic = result.diagnostics.find((d) => d.code === "PLAN_SECTION_UNKNOWN");
  assert.equal(diagnostic?.path, "docs/plans/T-001.md");
  assert.equal(typeof diagnostic?.line, "number");
});

test("requires every [x] task to have a matching archive", () => {
  const backlog = parseTestBacklog([taskLine("x", "T-001")]);
  const missing = validateArchiveBacklog([], backlog, { backlogPath: "docs/BACKLOG.md" });
  assert.deepEqual(codes(missing), ["ARCHIVE_BACKLOG_MISSING"]);
  assert.equal(missing.diagnostics[0].path, "docs/BACKLOG.md");
  assert.equal(missing.diagnostics[0].line, 4);

  const matched = validateArchiveBacklog(
    archiveDirFiles([archiveFile("T-001")]),
    backlog,
  );
  assert.deepEqual(matched.diagnostics, []);
});

test("rejects archives paired with non-done active tasks", () => {
  for (const status of [" ", "~", "!"] as const) {
    const backlog = parseTestBacklog([taskLine(status, "T-001")]);
    const result = validateArchiveBacklog(
      archiveDirFiles([archiveFile("T-001")]),
      backlog,
      { backlogPath: "docs/BACKLOG.md" },
    );
    assert.deepEqual(codes(result), ["ARCHIVE_BACKLOG_PAIRING"], `status token ${status}`);
    assert.equal(result.diagnostics[0].line, 4);
  }
});

test("allows prior-stage archives that are not in the active BACKLOG", () => {
  const backlog = parseTestBacklog([taskLine("x", "T-002")]);
  const archives = archiveDirFiles([archiveFile("T-001"), archiveFile("T-002")]);
  assert.deepEqual(validateArchiveBacklog(archives, backlog).diagnostics, []);
});

test("reports all pairing errors in deterministic order", () => {
  const backlog = parseTestBacklog([taskLine("x", "T-001"), taskLine(" ", "T-002")]);
  const archives = archiveDirFiles([archiveFile("T-002"), archiveFile("T-003")]);
  const result = validateArchiveBacklog(archives, backlog, {
    backlogPath: "docs/BACKLOG.md",
  });
  assert.deepEqual(codes(result), ["ARCHIVE_BACKLOG_MISSING", "ARCHIVE_BACKLOG_PAIRING"]);
  assert.deepEqual(result.diagnostics.map((d) => d.line), [4, 5]);
});

test("validateArchives combines directory and BACKLOG invariants", () => {
  const backlog = parseTestBacklog([taskLine("x", "T-001")]);
  const valid = validateArchives(
    [archiveFile("T-001")],
    backlog,
    { backlogPath: "docs/BACKLOG.md" },
  );
  assert.deepEqual(valid.diagnostics, []);
  assert.equal(valid.archives.length, 1);

  const invalid = validateArchives(
    [{ kind: "file", name: "T-001.txt", content: "x" }],
    backlog,
    { backlogPath: "docs/BACKLOG.md" },
  );
  assert.deepEqual(
    [...invalid.diagnostics.map((d) => d.code)].sort(),
    ["ARCHIVE_BACKLOG_MISSING", "ARCHIVE_FILENAME_INVALID"],
  );
});
