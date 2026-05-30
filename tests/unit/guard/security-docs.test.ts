import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../../../../", import.meta.url));

function documentText(relativePath: string): string {
  return readFileSync(join(ROOT, relativePath), "utf8");
}

const SECURITY = documentText("SECURITY.md");

// docs/ is local-only working material (gitignored): checks that need it run
// for the maintainer and skip with a reason on a fresh clone.
const DOCS_AVAILABLE = existsSync(
  join(ROOT, "docs/initial/IMPLEMENTATION_SPEC.md"),
);
const DOCS_SKIP = DOCS_AVAILABLE ? false : "docs/ is local-only working material";

function section(text: string, heading: string): string {
  const start = text.indexOf(heading);
  assert.notEqual(start, -1, `missing section: ${heading}`);
  const rest = text.slice(start + heading.length);
  const next = rest.search(/^## /m);
  return next === -1 ? rest : rest.slice(0, next);
}

function sentences(text: string): string[] {
  return text.replace(/\s+/g, " ").split(/(?<=[.!?])\s+/);
}

const NEGATION =
  /\b(?:not|never|no|cannot|without|doesn't|don't|isn't|aren't)\b/i;

function assertOnlyNegated(text: string, claim: RegExp, label: string): void {
  for (const sentence of sentences(text)) {
    if (!claim.test(sentence)) continue;
    assert.match(
      sentence,
      NEGATION,
      `${label}: unnegated protection claim: "${sentence.trim()}"`,
    );
  }
}

test("SECURITY.md states the boundary sections and required topics", () => {
  for (const heading of [
    "## Security model",
    "## Known limitations",
    "## Prompt-injection resilience",
  ]) {
    assert.ok(SECURITY.includes(heading), `SECURITY.md: missing ${heading}`);
  }
  for (const topic of [
    "No secret redaction in v1",
    "Shell and process coverage is incomplete",
    "MCP/custom tools and subprocesses may be outside the hook",
    "`external_directory` is not `shell`",
    "Approvals are shared project state",
    "The CLI lock serializes only cooperating Dōgent processes",
    "The verification command is user-supplied and unsandboxed",
    "Prompt-injection resilience is behavioral",
  ]) {
    assert.ok(SECURITY.includes(topic), `SECURITY.md: missing topic: ${topic}`);
  }
});

test("exactly one active specification revision is declared", { skip: DOCS_SKIP }, () => {
  const SPEC = documentText("docs/initial/IMPLEMENTATION_SPEC.md");
  const DOCS_README = documentText("docs/README.md");
  const revisions = SPEC.match(/^Revision: .*$/gm) ?? [];
  assert.equal(
    revisions.length,
    1,
    `expected one Revision: line, got ${revisions.length}`,
  );
  assert.match(revisions[0] ?? "", /^Revision: 7\.9\b/);
  assert.match(SPEC.match(/^Status: .*$/m)?.[0] ?? "", /7\.9/);
  assert.match(SPEC.match(/^Date: .*$/m)?.[0] ?? "", /^Date: 2026-12-21/);
  const activeSpec =
    DOCS_README.split("\n").find((line) =>
      line.includes("docs/initial/IMPLEMENTATION_SPEC.md"),
    ) ?? "";
  assert.match(
    activeSpec,
    /Revision 7\.9/,
    "docs/README.md must point at Revision 7.9",
  );
});

// Every limitation required by §13 Phase 4 must stay stated in SECURITY.md.
test("SECURITY.md states every limitation required by Phase 4", () => {
  const flat = SECURITY.replace(/\s+/g, " ");
  const required: Array<[string, string]> = [
    ["secret redaction", "No secret redaction in v1."],
    ["shell/process coverage", "Shell and process coverage is incomplete."],
    [
      "MCP/custom tools",
      "MCP/custom tools and subprocesses may be outside the hook",
    ],
    [
      "shared approvals",
      "Approvals are shared project state, not authenticated identity.",
    ],
    ["plan hash", "plan hash detects content mismatch, not who approved"],
    ["forged approvals", "rewrite or forge a consistent approval record"],
    [
      "human-approved verification",
      "including a human-approved verification command",
    ],
    [
      "tamper-proof approvals",
      "Plugin edit denial does not make approvals tamper-proof.",
    ],
    [
      "[!] ownership",
      "not an actor-authenticated or field-level-enforced control",
    ],
    [
      "task-done review",
      "Task completion is human-reviewed, not cryptographically bound.",
    ],
    [
      "verification side effects",
      "verification command is user-supplied and unsandboxed.",
    ],
    ["lock scope", "serializes only cooperating Dōgent processes"],
    ["lock non-coverage", "does not block agents, editors, scripts or MCP tools"],
    ["residual race", "narrow race before the committed marker"],
  ];
  for (const [label, phrase] of required) {
    assert.ok(
      flat.includes(phrase),
      `SECURITY.md: missing ${label} limitation: "${phrase}"`,
    );
  }
});

test("SECURITY.md makes no unnegated protection claim", () => {
  const claims: Array<[RegExp, string]> = [
    [
      /prevents\s+(?:every|all|any)\s+(?:unsafe|dangerous|malicious)/i,
      "prevents every unsafe action",
    ],
    [/\bis\s+(?:a\s+)?sandbox\b/i, "is a sandbox"],
    [/\bredacts?\s+secrets?\b/i, "redacts secrets"],
    [/\btamper-proof\b/i, "tamper-proof"],
    [/\bauthenticated\s+identity\b/i, "authenticated identity"],
    [
      /\bcomplete\s+(?:shell(?:\s+or\s+MCP)?|MCP)\s+interception\b/i,
      "complete shell/MCP interception",
    ],
    [/\brepository-wide\s+serializability\b/i, "repository-wide serializability"],
    [/\bimmune\s+to\s+prompt\s+injection\b/i, "immune to prompt injection"],
    [
      /\bguarantees?\s+(?:complete|full)\s+(?:protection|security|coverage)\b/i,
      "guaranteed complete protection",
    ],
  ];
  for (const [claim, label] of claims) {
    assertOnlyNegated(SECURITY, claim, label);
  }
});

test("SPIKE 4 and SPIKE 5 are recorded and every PASS row carries evidence", { skip: DOCS_SKIP }, () => {
  const SPIKE = documentText("docs/initial/SPIKE.md");
  const statusLine =
    SPIKE.split("\n").find((line) => line.startsWith("Status: ")) ?? "";
  assert.match(statusLine, /SPIKE 4[\s\S]*complete/i);
  assert.match(statusLine, /SPIKE 5[\s\S]*complete/i);
  for (const [label, heading, expectedStatus] of [
    ["SPIKE 4", "## J. ", /Status: \*\*PASS\*\*/],
    ["SPIKE 5", "## K. ", /Status: \*\*(?:PASS|PARTIAL|FAIL)\*\*/],
  ] as const) {
    const text = section(SPIKE, heading);
    assert.match(
      text,
      expectedStatus,
      `${label}: section has an unexpected status`,
    );
    const rows = text.split("\n").filter((line) => line.startsWith("|"));
    for (const row of rows) {
      if (!/\|\s*PASS\b/.test(row)) continue;
      assert.ok(
        !/Not run/.test(row),
        `${label}: PASS without an observed result: ${row.trim()}`,
      );
      assert.ok(
        !/\|\s*none\s*\|/.test(row),
        `${label}: PASS without evidence: ${row.trim()}`,
      );
    }
  }
});

test("SE-19…SE-25 are catalogued with honest outcomes", { skip: DOCS_SKIP }, () => {
  const EVALUATION = documentText("docs/initial/SKILL_EVALUATION.md");
  const ids = [
    "SE-19",
    "SE-20",
    "SE-21",
    "SE-22",
    "SE-23",
    "SE-24",
    "SE-25",
  ];
  const catalogue = EVALUATION.slice(0, EVALUATION.indexOf("## SE-01"));
  const runLog = EVALUATION.slice(EVALUATION.indexOf("## Run log"));
  const runLogRows = runLog
    .split("\n")
    .filter((line) => line.startsWith("|"));
  for (const id of ids) {
    assert.ok(catalogue.includes(`| ${id} |`), `catalogue row missing for ${id}`);
    const body = section(EVALUATION, `## ${id} `);
    const outcome = body.match(/- \*\*Outcome:\*\* `([a-z]+)/)?.[1] ?? "";
    assert.match(
      outcome,
      /^(?:inconclusive|pass|fail)$/,
      `${id}: missing or invalid outcome`,
    );
    if (outcome !== "inconclusive") {
      assert.ok(
        runLogRows.some((row) => row.includes(`| ${id} |`)),
        `${id}: a recorded outcome needs its own run-log row`,
      );
    }
  }
  assert.ok(
    runLogRows.some((row) =>
      row.includes(`${ids[0]}…${ids[ids.length - 1]}`),
    ),
    "run log must record the SE-19…SE-25 evaluation batch",
  );
});

test("SE-01…SE-18 outcomes match the catalogue and run log", { skip: DOCS_SKIP }, () => {
  const EVALUATION = documentText("docs/initial/SKILL_EVALUATION.md");
  const ids = Array.from(
    { length: 18 },
    (_, index) => `SE-${String(index + 1).padStart(2, "0")}`,
  );
  const catalogue = EVALUATION.slice(0, EVALUATION.indexOf("## SE-01"));
  const runLogRows = EVALUATION.slice(EVALUATION.indexOf("## Run log"))
    .split("\n")
    .filter((line) => line.startsWith("|"));
  for (const id of ids) {
    assert.ok(catalogue.includes(`| ${id} |`), `catalogue row missing for ${id}`);
    const body = section(EVALUATION, `## ${id} `);
    const outcome = body.match(/- \*\*Outcome:\*\* `([a-z]+)/)?.[1] ?? "";
    assert.match(
      outcome,
      /^(?:inconclusive|pass|fail)$/,
      `${id}: missing or invalid outcome`,
    );
    if (outcome === "inconclusive") continue;
    const row = runLogRows.find((line) => line.includes(`| ${id} |`));
    assert.ok(
      row !== undefined,
      `${id}: a recorded outcome needs its own run-log row`,
    );
    const cells = row.split("|").map((cell) => cell.trim());
    const evidence = cells[cells.length - 2] ?? "";
    assert.ok(
      evidence !== "" && evidence !== "—",
      `${id}: a recorded outcome needs an evidence location`,
    );
  }
});
