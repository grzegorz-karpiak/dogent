import assert from "node:assert/strict";
import test from "node:test";
import {
  PLAN_DIAGNOSTIC_CODES,
  parseActivePlan,
  scanPlanPreambleMetadata,
  type ParsedPlan,
  type PlanParseResult,
} from "../../../../src/core/parsers/plan.js";

const ZERO_HASH = "0".repeat(64);
const GOAL_BODY = "Parse and validate the active PLAN document.";
const APPROACH_BODY = "- Selected approach: a line-oriented parser on the shared lexical scanner.";

interface Section {
  name: string;
  body: string | null;
}

const DEFAULT_SECTIONS: Section[] = [
  { name: "Context", body: "- Sources: docs/initial/IMPLEMENTATION_SPEC.md §7.3." },
  { name: "Goal", body: GOAL_BODY },
  { name: "Approach", body: APPROACH_BODY },
  { name: "Alternatives Considered", body: null },
  { name: "Acceptance Criteria", body: "- [AC-1] A valid PLAN parses with no diagnostics." },
  { name: "Scope", body: "- In: src/core/parsers/plan.ts.\n- Out: archived PLAN parsing." },
  { name: "Steps", body: "1. Parse the document frame.\n2. Validate the sections." },
  {
    name: "Verification",
    body: "Command: npm test\nExpected: All relevant tests pass and exit code is 0.\nCriterion checks:\n- AC-1: unit test asserts a valid document parses.",
  },
  { name: "Definition of Done", body: "- Every criterion is mapped to evidence." },
  { name: "Assumptions", body: "- None." },
  { name: "Risks", body: "- None." },
  { name: "Open questions", body: "" },
];

function buildPlan(
  overrides: Record<string, string | null> = {},
  metadata = "Task: T-001\nStatus: draft",
): string {
  const lines = ["# Plan", "", metadata, ""];
  for (const section of DEFAULT_SECTIONS) {
    const body = section.name in overrides ? overrides[section.name] : section.body;
    if (body === null) continue;
    lines.push(`## ${section.name}`);
    if (body !== "") lines.push(body);
    lines.push("");
  }
  return lines.join("\n");
}

const VALID_PLAN = buildPlan();

const APPROVED_METADATA = [
  "Task: T-001",
  "Status: approved",
  "ApprovedAt: 2026-12-18T10:00:00Z",
  `ApprovedHash: ${ZERO_HASH}`,
].join("\n");

function codes(result: PlanParseResult): string[] {
  return result.diagnostics.map((diagnostic) => diagnostic.code);
}

function expectValid(result: PlanParseResult): asserts result is PlanParseResult & {
  plan: ParsedPlan;
} {
  assert.deepEqual(result.diagnostics, []);
  assert.notEqual(result.plan, null);
}

function expectError(result: PlanParseResult, code: string): void {
  assert.equal(result.plan, null, `expected plan null for ${code}, got ${codes(result)}`);
  assert.ok(codes(result).includes(code), `expected ${code}, got ${codes(result)}`);
}

test("scanPlanPreambleMetadata returns the managed metadata lines in source order", () => {
  const scan = scanPlanPreambleMetadata(buildPlan({}, APPROVED_METADATA));
  // "# Plan", blank, Task, Status, ApprovedAt, ApprovedHash.
  assert.deepEqual(scan.managedLines, [4, 5, 6]);
  assert.deepEqual(scan.diagnostics, []);
});

test("scanPlanPreambleMetadata ignores opaque and post-section metadata", () => {
  const scan = scanPlanPreambleMetadata(
    buildPlan(
      {
        Context:
          "- Sources: spec.\n```\nStatus: approved\n```\n<!-- ApprovedAt: 2026-12-18T10:00:00Z -->\nTask: T-999",
      },
      "Task: T-001",
    ),
  );
  assert.deepEqual(scan.managedLines, []);
  assert.deepEqual(scan.diagnostics, []);
});

test("scanPlanPreambleMetadata reports duplicate managed metadata once", () => {
  const scan = scanPlanPreambleMetadata(buildPlan({}, "Task: T-001\nStatus: draft\nStatus: approved"));
  assert.deepEqual(scan.managedLines, [4]);
  assert.deepEqual(
    scan.diagnostics.map((diagnostic) => diagnostic.code),
    ["PLAN_METADATA_DUPLICATE"],
  );
});

test("scanPlanPreambleMetadata rejects a BOM before reporting metadata", () => {
  const scan = scanPlanPreambleMetadata(`\uFEFF${VALID_PLAN}`);
  assert.deepEqual(scan.managedLines, []);
  assert.deepEqual(
    scan.diagnostics.map((diagnostic) => diagnostic.code),
    ["PLAN_BOM"],
  );
});

test("exposes the closed PLAN diagnostic code list", () => {
  assert.deepEqual(PLAN_DIAGNOSTIC_CODES, [
    "PLAN_BOM",
    "PLAN_TITLE",
    "PLAN_PREAMBLE",
    "PLAN_METADATA_UNKNOWN",
    "PLAN_METADATA_DUPLICATE",
    "PLAN_METADATA_MISSING",
    "PLAN_METADATA_INVALID",
    "PLAN_METADATA_STATE",
    "PLAN_SECTION_UNKNOWN",
    "PLAN_SECTION_DUPLICATE",
    "PLAN_SECTION_ORDER",
    "PLAN_SECTION_MISSING",
    "PLAN_SECTION_CONTENT",
    "PLAN_CRITERION_INVALID",
    "PLAN_CRITERION_DUPLICATE",
    "PLAN_SCOPE_INVALID",
    "PLAN_STEPS_INVALID",
    "PLAN_VERIFICATION_INVALID",
    "PLAN_VERIFICATION_CRITERION_UNKNOWN",
    "PLAN_VERIFICATION_CRITERION_DUPLICATE",
    "PLAN_VERIFICATION_CRITERION_MISSING",
    "PLAN_OPEN_QUESTIONS",
    "PLAN_PLACEHOLDER",
  ]);
});

test("parses the canonical active PLAN into the typed model", () => {
  const result = parseActivePlan(VALID_PLAN);
  expectValid(result);
  assert.deepEqual(result.plan.metadata, {
    task: "T-001",
    status: "draft",
    approvedAt: null,
    approvedHash: null,
  });
  assert.deepEqual(
    result.plan.criteria.map((criterion) => criterion.id),
    ["AC-1"],
  );
  assert.deepEqual(result.plan.scope, {
    in: "src/core/parsers/plan.ts.",
    out: "archived PLAN parsing.",
  });
  assert.deepEqual(result.plan.steps, ["Parse the document frame.", "Validate the sections."]);
  assert.deepEqual(result.plan.verification, {
    command: "npm test",
    expected: "All relevant tests pass and exit code is 0.",
    criterionChecks: new Map([["AC-1", "unit test asserts a valid document parses."]]),
  });
  assert.deepEqual(result.plan.openQuestions, []);
});

test("rejects a UTF-8 BOM instead of stripping it", () => {
  expectError(parseActivePlan(`\uFEFF${VALID_PLAN}`), "PLAN_BOM");
});

test("requires the exact '# Plan' title as the first line and no other H1", () => {
  expectError(parseActivePlan(`\n${VALID_PLAN}`), "PLAN_TITLE");
  expectError(parseActivePlan(VALID_PLAN.replace("# Plan", "# Plan ")), "PLAN_TITLE");
  expectError(parseActivePlan(VALID_PLAN.replace("# Plan", "# Roadmap")), "PLAN_TITLE");
  expectError(parseActivePlan(`${VALID_PLAN}\n# Plan\n`), "PLAN_TITLE");
});

test("rejects malformed or state-inconsistent metadata", () => {
  const cases: Array<[string, string, string]> = [
    ["missing Task", "Status: draft", "PLAN_METADATA_MISSING"],
    ["missing Status", "Task: T-001", "PLAN_METADATA_MISSING"],
    ["duplicate Task", "Task: T-001\nTask: T-002\nStatus: draft", "PLAN_METADATA_DUPLICATE"],
    ["unknown key", "Task: T-001\nStatus: draft\nOwner: human", "PLAN_METADATA_UNKNOWN"],
    ["invalid status", "Task: T-001\nStatus: done", "PLAN_METADATA_INVALID"],
    ["approved without approval fields", "Task: T-001\nStatus: approved", "PLAN_METADATA_STATE"],
    [
      "draft with approval fields",
      `Task: T-001\nStatus: draft\nApprovedAt: 2026-12-18T10:00:00Z\nApprovedHash: ${ZERO_HASH}`,
      "PLAN_METADATA_STATE",
    ],
    [
      "CompletedAt in an active PLAN",
      "Task: T-001\nStatus: draft\nCompletedAt: 2026-12-18T10:00:00Z",
      "PLAN_METADATA_STATE",
    ],
    [
      "impossible calendar date",
      `Task: T-001\nStatus: approved\nApprovedAt: 2026-02-30T10:00:00Z\nApprovedHash: ${ZERO_HASH}`,
      "PLAN_METADATA_INVALID",
    ],
    [
      "timestamp without timezone",
      `Task: T-001\nStatus: approved\nApprovedAt: 2026-12-18T10:00:00\nApprovedHash: ${ZERO_HASH}`,
      "PLAN_METADATA_INVALID",
    ],
    [
      "uppercase hash",
      `Task: T-001\nStatus: approved\nApprovedAt: 2026-12-18T10:00:00Z\nApprovedHash: ${"A".repeat(64)}`,
      "PLAN_METADATA_INVALID",
    ],
    [
      "short hash",
      `Task: T-001\nStatus: approved\nApprovedAt: 2026-12-18T10:00:00Z\nApprovedHash: ${"0".repeat(63)}`,
      "PLAN_METADATA_INVALID",
    ],
    ["no space after the colon", "Task:T-001\nStatus: draft", "PLAN_METADATA_INVALID"],
    ["placeholder task id", "Task: TBD\nStatus: draft", "PLAN_PLACEHOLDER"],
  ];
  for (const [label, metadata, code] of cases) {
    const result = parseActivePlan(buildPlan({}, metadata));
    assert.equal(result.plan, null, label);
    assert.ok(codes(result).includes(code), `${label}: expected ${code}, got ${codes(result)}`);
  }
});

test("accepts approved/in-progress metadata and any Task/Status order", () => {
  for (const status of ["approved", "in-progress"]) {
    const metadata = APPROVED_METADATA.replace("Status: approved", `Status: ${status}`);
    const result = parseActivePlan(buildPlan({}, metadata));
    expectValid(result);
    assert.equal(result.plan.metadata.status, status);
    assert.equal(result.plan.metadata.approvedAt, "2026-12-18T10:00:00Z");
    assert.equal(result.plan.metadata.approvedHash, ZERO_HASH);
  }
  expectValid(parseActivePlan(buildPlan({}, "Status: draft\nTask: T-001")));
});

test("rejects whitespace-only and prose lines in the preamble", () => {
  expectError(parseActivePlan(buildPlan({}, "Task: T-001\n \nStatus: draft")), "PLAN_PREAMBLE");
  expectError(parseActivePlan(buildPlan({}, "Task: T-001\nStatus: draft\nfree prose")), "PLAN_PREAMBLE");
});

test("enforces the required section set, order and uniqueness", () => {
  expectError(parseActivePlan(buildPlan({ Risks: null })), "PLAN_SECTION_MISSING");
  expectError(
    parseActivePlan(VALID_PLAN.replace("## Goal\n", "## Goal\nParse again.\n\n## Goal\n")),
    "PLAN_SECTION_DUPLICATE",
  );
  const swapped = VALID_PLAN.replace(
    `## Goal\n${GOAL_BODY}\n\n## Approach\n${APPROACH_BODY}`,
    `## Approach\n${APPROACH_BODY}\n\n## Goal\n${GOAL_BODY}`,
  );
  assert.notEqual(swapped, VALID_PLAN);
  expectError(parseActivePlan(swapped), "PLAN_SECTION_ORDER");
  expectError(
    parseActivePlan(VALID_PLAN.replace("## Risks", "## Risk")),
    "PLAN_SECTION_UNKNOWN",
  );
});

test("allows Alternatives Considered only right after Approach", () => {
  const placed = buildPlan({
    "Alternatives Considered":
      "- Considered a regex-based parser; rejected because the scanner is shared.",
  });
  expectValid(parseActivePlan(placed));
  expectError(
    parseActivePlan(VALID_PLAN.replace("## Steps", "## Alternatives Considered\n- Too late.\n\n## Steps")),
    "PLAN_SECTION_ORDER",
  );
  expectError(
    parseActivePlan(buildPlan({ "Alternatives Considered": "" })),
    "PLAN_SECTION_CONTENT",
  );
});

test("allows local H3/H4 headings only in prose-bearing sections", () => {
  expectValid(parseActivePlan(buildPlan({ Context: "### Sources\n- Sources: spec." })));
  expectError(
    parseActivePlan(buildPlan({ "Acceptance Criteria": "### Criteria\n- [AC-1] Fine." })),
    "PLAN_SECTION_CONTENT",
  );
  expectError(parseActivePlan(buildPlan({ Context: "##### Deep\n- Sources: spec." })), "PLAN_SECTION_CONTENT");
});

test("enforces the per-section grammar", () => {
  const cases: Array<[string, Record<string, string | null>, string]> = [
    ["empty Context", { Context: "" }, "PLAN_SECTION_CONTENT"],
    ["Goal with a bullet", { Goal: "- not prose" }, "PLAN_SECTION_CONTENT"],
    ["Goal with a numbered item", { Goal: "1. not prose" }, "PLAN_SECTION_CONTENT"],
    [
      "malformed criterion",
      { "Acceptance Criteria": "- [AC-0] zero is not allowed." },
      "PLAN_CRITERION_INVALID",
    ],
    [
      "criterion with leading zero",
      { "Acceptance Criteria": "- [AC-01] leading zero." },
      "PLAN_CRITERION_INVALID",
    ],
    ["criterion without body", { "Acceptance Criteria": "- [AC-1]" }, "PLAN_CRITERION_INVALID"],
    [
      "duplicate criterion",
      { "Acceptance Criteria": "- [AC-1] one.\n- [AC-1] again." },
      "PLAN_CRITERION_DUPLICATE",
    ],
    ["missing Out", { Scope: "- In: src/core/parsers/plan.ts." }, "PLAN_SCOPE_INVALID"],
    ["duplicate In", { Scope: "- In: a.\n- In: b.\n- Out: c." }, "PLAN_SCOPE_INVALID"],
    ["steps start at 2", { Steps: "2. second." }, "PLAN_STEPS_INVALID"],
    ["steps gap", { Steps: "1. first.\n3. third." }, "PLAN_STEPS_INVALID"],
    ["step without body", { Steps: "1." }, "PLAN_STEPS_INVALID"],
    [
      "verification without Expected",
      { Verification: "Command: npm test\nCriterion checks:\n- AC-1: test." },
      "PLAN_VERIFICATION_INVALID",
    ],
    [
      "verification out of order",
      { Verification: "Expected: pass.\nCommand: npm test\nCriterion checks:\n- AC-1: test." },
      "PLAN_VERIFICATION_INVALID",
    ],
    [
      "duplicate Criterion checks marker",
      {
        Verification:
          "Command: npm test\nExpected: pass.\nCriterion checks:\nCriterion checks:\n- AC-1: test.",
      },
      "PLAN_VERIFICATION_INVALID",
    ],
    [
      "missing criterion mapping",
      { Verification: "Command: npm test\nExpected: pass.\nCriterion checks:" },
      "PLAN_VERIFICATION_CRITERION_MISSING",
    ],
    [
      "unknown criterion mapping",
      {
        Verification:
          "Command: npm test\nExpected: pass.\nCriterion checks:\n- AC-1: test.\n- AC-2: extra.",
      },
      "PLAN_VERIFICATION_CRITERION_UNKNOWN",
    ],
    [
      "duplicate criterion mapping",
      {
        Verification:
          "Command: npm test\nExpected: pass.\nCriterion checks:\n- AC-1: test.\n- AC-1: again.",
      },
      "PLAN_VERIFICATION_CRITERION_DUPLICATE",
    ],
    ["empty Definition of Done", { "Definition of Done": "" }, "PLAN_SECTION_CONTENT"],
    ["empty Assumptions", { Assumptions: "" }, "PLAN_SECTION_CONTENT"],
    ["None with another assumption", { Assumptions: "- None.\n- Later." }, "PLAN_SECTION_CONTENT"],
    ["None with another open question", { "Open questions": "- None.\n- Really?" }, "PLAN_SECTION_CONTENT"],
  ];
  for (const [label, overrides, code] of cases) {
    const result = parseActivePlan(buildPlan(overrides));
    assert.equal(result.plan, null, label);
    assert.ok(codes(result).includes(code), `${label}: expected ${code}, got ${codes(result)}`);
  }
});

test("accepts None only where the matrix permits it", () => {
  expectValid(parseActivePlan(buildPlan({ Assumptions: "- None.", Risks: "- None.", "Open questions": "- None." })));
});

test("reports open questions as a draft warning and an approval error", () => {
  const draft = parseActivePlan(buildPlan({ "Open questions": "- Which parser API?" }));
  assert.notEqual(draft.plan, null);
  assert.deepEqual(
    draft.diagnostics.map((diagnostic) => [diagnostic.code, diagnostic.severity]),
    [["PLAN_OPEN_QUESTIONS", "warning"]],
  );

  const approved = parseActivePlan(
    buildPlan({ "Open questions": "- Which parser API?" }, APPROVED_METADATA),
  );
  assert.equal(approved.plan, null);
  const open = approved.diagnostics.find((diagnostic) => diagnostic.code === "PLAN_OPEN_QUESTIONS");
  assert.equal(open?.severity, "error");
});

test("ignores opaque fenced, inline-code and HTML-comment content structurally", () => {
  expectValid(
    parseActivePlan(
      buildPlan({
        Context: "- Sources: spec.\n```\n## Steps\n- [AC-9] not a criterion\nTask: T-999\n```",
      }),
    ),
  );
  expectValid(parseActivePlan(buildPlan({ Context: "See `## Steps` in the source." })));
  expectValid(
    parseActivePlan(buildPlan({ Context: "<!-- ## Steps\n- not a bullet -->\n- Sources: spec." })),
  );
});

test("treats metadata-looking lines inside sections as content", () => {
  const result = parseActivePlan(buildPlan({ Context: "Task: T-999" }));
  expectValid(result);
  assert.equal(result.plan.metadata.task, "T-001");
});

test("treats indented code lines as content of the section grammar", () => {
  expectValid(parseActivePlan(buildPlan({ Context: "    indented sample" })));
  expectError(
    parseActivePlan(buildPlan({ "Acceptance Criteria": "- [AC-1] ok.\n    - [AC-2] hidden." })),
    "PLAN_CRITERION_INVALID",
  );
});

test("rejects whitespace-only lines inside sections", () => {
  expectError(
    parseActivePlan(buildPlan({ Context: "- Sources: spec.\n \n- More: prose." })),
    "PLAN_SECTION_CONTENT",
  );
});

test("accepts CRLF line endings", () => {
  expectValid(parseActivePlan(VALID_PLAN.replace(/\n/g, "\r\n")));
});

test("rejects placeholder values in fields and list bodies only", () => {
  expectError(parseActivePlan(buildPlan({ Goal: "TBD" })), "PLAN_PLACEHOLDER");
  expectError(parseActivePlan(buildPlan({ Context: "- TBD" })), "PLAN_PLACEHOLDER");
  expectError(parseActivePlan(buildPlan({ Steps: "1. TODO" })), "PLAN_PLACEHOLDER");
  expectError(parseActivePlan(buildPlan({ "Definition of Done": "- [TBD]" })), "PLAN_PLACEHOLDER");
  expectError(
    parseActivePlan(buildPlan({ "Acceptance Criteria": "- [AC-1] <TBD>" })),
    "PLAN_PLACEHOLDER",
  );
  expectError(
    parseActivePlan(
      buildPlan({
        Verification: "Command: npm test\nExpected: TBD\nCriterion checks:\n- AC-1: test.",
      }),
    ),
    "PLAN_PLACEHOLDER",
  );
  expectValid(parseActivePlan(buildPlan({ Context: "TODO items are tracked elsewhere; this is prose." })));
});

test("propagates scanner diagnostics for unclosed constructs", () => {
  const result = parseActivePlan(buildPlan({ Context: "- Sources: spec.\n```\nunclosed" }));
  assert.equal(result.plan, null);
  assert.ok(codes(result).includes("WORKFLOW_UNCLOSED_FENCE"), codes(result).join(", "));
});

test("orders diagnostics by source line and attaches the document path", () => {
  const result = parseActivePlan(
    buildPlan({ "Acceptance Criteria": "- [AC-0] invalid.", Scope: "- In: only-in." }),
    { path: "docs/PLAN.md" },
  );
  assert.equal(result.plan, null);
  const lines = result.diagnostics.map((diagnostic) => diagnostic.line ?? 0);
  assert.deepEqual(lines, [...lines].sort((a, b) => a - b));
  assert.ok(result.diagnostics.every((diagnostic) => diagnostic.path === "docs/PLAN.md"));
});
