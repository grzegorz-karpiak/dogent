import assert from "node:assert/strict";
import test from "node:test";
import {
  ROADMAP_DIAGNOSTIC_CODES,
  ROADMAP_STATUSES,
  parseRoadmap,
  type RoadmapParseResult,
} from "../../../../src/core/parsers/roadmap.js";

interface StageOptions {
  id?: string;
  title?: string;
  status?: string | null;
  outcome?: string | null;
  exitCriteria?: string[] | null;
}

function stageLines(stage: StageOptions): string[] {
  const lines = [`## ${stage.id ?? "M1"} — ${stage.title ?? "First milestone"}`];
  if (stage.status !== null) lines.push(`Status: ${stage.status ?? "in-progress"}`);
  if (stage.outcome !== null) lines.push(`Outcome: ${stage.outcome ?? "A concrete outcome."}`);
  if (stage.exitCriteria !== null) {
    lines.push("Exit criteria:");
    for (const item of stage.exitCriteria ?? ["An observable result."]) lines.push(`- ${item}`);
  }
  return lines;
}

function buildRoadmap(stages: StageOptions[], preamble: string[] = []): string {
  const lines = ["# Roadmap", "", ...preamble];
  for (const stage of stages) lines.push(...stageLines(stage), "");
  return lines.join("\n");
}

const VALID_ROADMAP = [
  "# Roadmap",
  "",
  "## M1 — First milestone",
  "Status: in-progress",
  "Outcome: Describe the concrete user or product outcome.",
  "Exit criteria:",
  "- An observable result that demonstrates the outcome.",
].join("\n");

function codes(result: RoadmapParseResult): string[] {
  return result.diagnostics.map((diagnostic) => diagnostic.code);
}

function parseInvalid(input: string, expected: string): void {
  const result = parseRoadmap(input);
  assert.equal(result.roadmap, null, `expected null roadmap for ${expected}, got ${codes(result)}`);
  assert.ok(codes(result).includes(expected), `expected ${expected}, got ${codes(result)}`);
}

test("parses the valid starter with no diagnostics", () => {
  const result = parseRoadmap(VALID_ROADMAP);
  assert.deepEqual(result.diagnostics, []);
  assert.deepEqual(result.roadmap, {
    stages: [
      {
        id: "M1",
        title: "First milestone",
        status: "in-progress",
        outcome: "Describe the concrete user or product outcome.",
        exitCriteria: ["An observable result that demonstrates the outcome."],
        line: 3,
      },
    ],
  });
});

test("keeps stages in document order for the canonical done → in-progress → planned sequence", () => {
  const result = parseRoadmap(
    buildRoadmap([
      { id: "M1", title: "Done", status: "done" },
      { id: "M2", title: "Active", status: "in-progress" },
      { id: "M3", title: "Next", status: "planned" },
    ]),
  );
  assert.deepEqual(result.diagnostics, []);
  assert.deepEqual(
    result.roadmap?.stages.map((stage) => [stage.id, stage.status]),
    [
      ["M1", "done"],
      ["M2", "in-progress"],
      ["M3", "planned"],
    ],
  );
});

test("exposes the closed stage status and diagnostic code lists", () => {
  assert.deepEqual(ROADMAP_STATUSES, ["planned", "in-progress", "done"]);
  assert.deepEqual(ROADMAP_DIAGNOSTIC_CODES, [
    "ROADMAP_BOM",
    "ROADMAP_TITLE",
    "ROADMAP_PREAMBLE",
    "ROADMAP_STAGE_HEADING",
    "ROADMAP_STAGE_DUPLICATE",
    "ROADMAP_STAGE_MISSING",
    "ROADMAP_STAGE_CONTENT",
    "ROADMAP_METADATA_MISSING",
    "ROADMAP_METADATA_DUPLICATE",
    "ROADMAP_METADATA_ORDER",
    "ROADMAP_METADATA_INVALID",
    "ROADMAP_EXIT_CRITERIA",
    "ROADMAP_STAGE_ORDER",
  ]);
});

const INVALID_CASES: { name: string; input: string; code: string }[] = [
  {
    name: "a leading byte-order mark",
    input: `\uFEFF${VALID_ROADMAP}`,
    code: "ROADMAP_BOM",
  },
  {
    name: "a missing title heading",
    input: VALID_ROADMAP.replace("# Roadmap\n\n", ""),
    code: "ROADMAP_TITLE",
  },
  {
    name: "a second level-one heading",
    input: `${VALID_ROADMAP}\n# Extra`,
    code: "ROADMAP_TITLE",
  },
  {
    name: "free text in the preamble",
    input: buildRoadmap([{}], ["Notes about the roadmap."]),
    code: "ROADMAP_PREAMBLE",
  },
  {
    name: "a whitespace-only preamble line",
    input: buildRoadmap([{}], ["   "]),
    code: "ROADMAP_PREAMBLE",
  },
  {
    name: "a title-only document with zero stages",
    input: "# Roadmap\n",
    code: "ROADMAP_STAGE_MISSING",
  },
  {
    name: "a stage heading without the em dash",
    input: VALID_ROADMAP.replace("## M1 — First milestone", "## M1 - First milestone"),
    code: "ROADMAP_STAGE_HEADING",
  },
  {
    name: "a stage ID that does not start with a letter",
    input: VALID_ROADMAP.replace("## M1 — First milestone", "## 1M — First milestone"),
    code: "ROADMAP_STAGE_HEADING",
  },
  {
    name: "the reserved terminal sentinel as a stage ID",
    input: VALID_ROADMAP.replace("## M1 — First milestone", "## Complete — First milestone"),
    code: "ROADMAP_STAGE_HEADING",
  },
  {
    name: "an empty stage title",
    input: VALID_ROADMAP.replace("## M1 — First milestone", "## M1 — "),
    code: "ROADMAP_STAGE_HEADING",
  },
  {
    name: "a duplicate stage ID",
    input: buildRoadmap([{ id: "M1" }, { id: "M1", title: "Second" }]),
    code: "ROADMAP_STAGE_DUPLICATE",
  },
  {
    name: "a missing Status field",
    input: buildRoadmap([{ status: null }]),
    code: "ROADMAP_METADATA_MISSING",
  },
  {
    name: "a duplicate Status field",
    input: VALID_ROADMAP.replace("Status: in-progress", "Status: in-progress\nStatus: planned"),
    code: "ROADMAP_METADATA_DUPLICATE",
  },
  {
    name: "an invalid Status value",
    input: VALID_ROADMAP.replace("Status: in-progress", "Status: active"),
    code: "ROADMAP_METADATA_INVALID",
  },
  {
    name: "a missing Outcome field",
    input: buildRoadmap([{ outcome: null }]),
    code: "ROADMAP_METADATA_MISSING",
  },
  {
    name: "an empty Outcome value",
    input: buildRoadmap([{ outcome: "   " }]),
    code: "ROADMAP_METADATA_INVALID",
  },
  {
    name: "a missing Exit criteria marker",
    input: buildRoadmap([{ exitCriteria: null }]),
    code: "ROADMAP_METADATA_MISSING",
  },
  {
    name: "an Exit criteria marker with no bullets",
    input: buildRoadmap([{ exitCriteria: [] }]),
    code: "ROADMAP_EXIT_CRITERIA",
  },
  {
    name: "the '- None.' exit-criteria placeholder",
    input: buildRoadmap([{ exitCriteria: ["None."] }]),
    code: "ROADMAP_EXIT_CRITERIA",
  },
  {
    name: "an empty exit-criteria bullet",
    input: buildRoadmap([{ exitCriteria: [""] }]),
    code: "ROADMAP_EXIT_CRITERIA",
  },
  {
    name: "prose between the stage heading and Status",
    input: VALID_ROADMAP.replace(
      "## M1 — First milestone\n",
      "## M1 — First milestone\nSome prose.\n",
    ),
    code: "ROADMAP_STAGE_CONTENT",
  },
  {
    name: "an unknown metadata key",
    input: VALID_ROADMAP.replace("Status: in-progress", "Owner: team\nStatus: in-progress"),
    code: "ROADMAP_STAGE_CONTENT",
  },
  {
    name: "a whitespace-only line inside a stage block",
    input: VALID_ROADMAP.replace("Status: in-progress\n", "Status: in-progress\n   \n"),
    code: "ROADMAP_STAGE_CONTENT",
  },
  {
    name: "Outcome before Status",
    input: VALID_ROADMAP.replace(
      "Status: in-progress\nOutcome: Describe the concrete user or product outcome.",
      "Outcome: Describe the concrete user or product outcome.\nStatus: in-progress",
    ),
    code: "ROADMAP_METADATA_ORDER",
  },
  {
    name: "an exit-criteria bullet before the marker",
    input: VALID_ROADMAP.replace("Exit criteria:\n", ""),
    code: "ROADMAP_METADATA_ORDER",
  },
  {
    name: "a planned stage before the in-progress stage",
    input: buildRoadmap([
      { id: "M1", status: "planned" },
      { id: "M2", status: "in-progress" },
    ]),
    code: "ROADMAP_STAGE_ORDER",
  },
  {
    name: "a done stage after a planned stage",
    input: buildRoadmap([
      { id: "M1", status: "planned" },
      { id: "M2", status: "done" },
    ]),
    code: "ROADMAP_STAGE_ORDER",
  },
  {
    name: "two in-progress stages",
    input: buildRoadmap([{ id: "M1" }, { id: "M2" }]),
    code: "ROADMAP_STAGE_ORDER",
  },
];

for (const invalid of INVALID_CASES) {
  test(`rejects ${invalid.name}`, () => {
    parseInvalid(invalid.input, invalid.code);
  });
}

test("never treats a stage heading inside a fenced code block as a stage", () => {
  const result = parseRoadmap(
    buildRoadmap([{}], ["```", "## Z9 — Fake stage", "Status: planned", "```"]),
  );
  assert.ok(codes(result).includes("ROADMAP_PREAMBLE"), `got ${codes(result)}`);
  assert.equal(result.roadmap, null);
});

test("accepts CRLF input and preserves source line numbers", () => {
  const result = parseRoadmap(VALID_ROADMAP.replaceAll("\n", "\r\n"));
  assert.deepEqual(result.diagnostics, []);
  assert.equal(result.roadmap?.stages[0]?.line, 3);
});

test("allows empty lines between fields and bullets, and at EOF", () => {
  const input = [
    "# Roadmap",
    "",
    "## M1 — First milestone",
    "",
    "Status: in-progress",
    "",
    "Outcome: A concrete outcome.",
    "",
    "Exit criteria:",
    "",
    "- First observable result.",
    "",
    "- Second observable result.",
    "",
    "",
  ].join("\n");
  const result = parseRoadmap(input);
  assert.deepEqual(result.diagnostics, []);
  assert.deepEqual(result.roadmap?.stages[0]?.exitCriteria, [
    "First observable result.",
    "Second observable result.",
  ]);
});

test("attaches the document path and sorts diagnostics by line, then code", () => {
  const input = [
    "# Roadmap",
    "",
    "Notes.",
    "",
    "## M1 — First milestone",
    "Status: active",
    "Outcome: A concrete outcome.",
    "Exit criteria:",
    "- An observable result.",
  ].join("\n");
  const result = parseRoadmap(input, { path: "docs/ROADMAP.md" });
  assert.deepEqual(
    result.diagnostics.map((diagnostic) => [diagnostic.path, diagnostic.line, diagnostic.code]),
    [
      ["docs/ROADMAP.md", 3, "ROADMAP_PREAMBLE"],
      ["docs/ROADMAP.md", 6, "ROADMAP_METADATA_INVALID"],
    ],
  );
});
