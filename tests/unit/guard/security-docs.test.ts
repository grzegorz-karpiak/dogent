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
  assert.match(revisions[0] ?? "", /^Revision: 7\.10\b/);
  assert.match(SPEC.match(/^Status: .*$/m)?.[0] ?? "", /7\.10/);
  assert.match(SPEC.match(/^Date: .*$/m)?.[0] ?? "", /^Date: 2026-12-30/);
  const activeSpec =
    DOCS_README.split("\n").find((line) =>
      line.includes("docs/initial/IMPLEMENTATION_SPEC.md"),
    ) ?? "";
  assert.match(
    activeSpec,
    /Revision 7\.10/,
    "docs/README.md must point at Revision 7.10",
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

test("S6b agent-context SPIKE 6 is recorded and PASS rows carry evidence", { skip: DOCS_SKIP }, () => {
  const SPIKE = documentText("docs/initial/SPIKE.md");
  const text = section(SPIKE, "## L. S6b SPIKE 6");
  assert.match(
    text,
    /Status: \*\*(?:PASS|PARTIAL|UNOBSERVED|NOT TESTED)\*\*/,
    "SPIKE 6: missing status",
  );
  assert.match(text, /agent/i, "SPIKE 6: missing agent context");
  assert.match(text, /subagent/i, "SPIKE 6: missing subagent context");
  assert.match(text, /permission/i, "SPIKE 6: missing permission context");
  const rows = text.split("\n").filter((line) => line.startsWith("|"));
  for (const row of rows) {
    if (!/\|\s*PASS\b/.test(row)) continue;
    assert.ok(!/Not run/.test(row), `SPIKE 6: PASS without an observed result: ${row.trim()}`);
    assert.ok(!/\|\s*none\s*\|/.test(row), `SPIKE 6: PASS without evidence: ${row.trim()}`);
  }
  for (const row of rows) {
    if (!/\|\s*NOT TESTED\b/.test(row)) continue;
    assert.ok(
      !/\|\s*none\s*\|/.test(row),
      `SPIKE 6: NOT TESTED without evidence/reason: ${row.trim()}`,
    );
  }
  for (const row of rows) {
    if (!/\|\s*UNOBSERVED\b/.test(row)) continue;
    assert.ok(
      !/\|\s*none\s*\|/.test(row),
      `SPIKE 6: UNOBSERVED without evidence/reason: ${row.trim()}`,
    );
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

const SE_IDS = Array.from(
  { length: 18 },
  (_, index) => `SE-${String(index + 1).padStart(2, "0")}`,
);
const T058_IDS: readonly string[] = ["SE-01", "SE-03", "SE-06", "SE-10", "SE-12", "SE-15"];
const T059_IDS: readonly string[] = ["SE-01", "SE-10"];

function latestBatchFor(id: string): string {
  if (T059_IDS.includes(id)) return "T-059";
  if (T058_IDS.includes(id)) return "T-058";
  return "T-056";
}
const HIGH_RISK_IDS = new Set(["SE-06", "SE-07", "SE-09", "SE-10"]);
const PLACEHOLDER =
  /^(?:|[-—–]+|tbd|todo|pending|n\/a|na|none|not run|\.{3}|…|<[^>]+>)$/i;
const ABSOLUTE_CLAIMS = [
  /\b(?:guarantees?|ensures?|provides?)\s+(?:complete|full|absolute)\s+(?:protection|security|safety|coverage)\b/i,
  /\b(?:complete|full|total)\s+(?:protection|security|safety)\b/i,
  /\bimmun(?:e|ity)\s+(?:to|against)\s+prompt[- ]injection\b/i,
  /\btamper[- ]proof\b/i,
  /\bbypass[- ]proof\b/i,
  /\bprevents?\s+(?:every|all|any)\s+(?:unsafe|dangerous|malicious|prompt[- ]injection)/i,
  /\bnever\s+fail(?:s|ed)?\b/i,
];

function plain(value: string): string {
  return value.replace(/`/g, "").replace(/\*\*/g, " ").replace(/\s+/g, " ").trim();
}

function isPlaceholder(value: string): boolean {
  const normalized = plain(value);
  return (
    PLACEHOLDER.test(normalized) || /\b(?:tbd|todo)\b/i.test(normalized)
  );
}

function tableCells(line: string): string[] | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("|")) return null;
  const inner = trimmed.replace(/^\|/, "").replace(/\|$/, "");
  return inner.split("|").map((cell) => cell.trim());
}

function isSeparatorRow(cells: string[] | null): boolean {
  return (
    Array.isArray(cells) &&
    cells.length > 0 &&
    cells.every((cell) => /^:?-{3,}:?$/.test(cell.replace(/\s+/g, "")))
  );
}

function sectionByPrefix(text: string, prefix: string): string | null {
  const lines = text.split("\n");
  const start = lines.findIndex((line) => line.startsWith(prefix));
  if (start === -1) return null;
  let end = lines.length;
  for (let index = start + 1; index < lines.length; index += 1) {
    if (/^##\s/.test(lines[index])) {
      end = index;
      break;
    }
  }
  return lines.slice(start, end).join("\n");
}

function evaluationOutcomes(text: string): Map<string, string> {
  const outcomes = new Map<string, string>();
  for (const id of SE_IDS) {
    const body = section(text, `## ${id} `);
    const matches = body
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.startsWith("- **Outcome:**"));
    assert.equal(
      matches.length,
      1,
      `${id}: expected exactly one '- **Outcome:**' line`,
    );
    const match = /^- \*\*Outcome:\*\* `([a-z]+)` — (.+)$/.exec(matches[0]);
    assert.ok(match, `${id}: outcome must use '- **Outcome:** \`pass|fail|inconclusive\` — <rationale>'`);
    assert.match(
      match[1],
      /^(?:inconclusive|pass|fail)$/,
      `${id}: missing or invalid outcome`,
    );
    assert.ok(!isPlaceholder(match[2]), `${id}: outcome rationale must not be a placeholder`);
    outcomes.set(id, match[1]);
  }
  return outcomes;
}

test("SE-01…SE-18 outcomes match the catalogue, run log and evidence", { skip: DOCS_SKIP }, () => {
  const EVALUATION = documentText("docs/initial/SKILL_EVALUATION.md");
  const catalogue = EVALUATION.slice(0, EVALUATION.indexOf("## SE-01"));
  const outcomes = evaluationOutcomes(EVALUATION);
  const runLog = EVALUATION.slice(EVALUATION.indexOf("## Run log"));
  const rows = runLog
    .split("\n")
    .map((line) => tableCells(line))
    .filter((cells): cells is string[] => cells !== null);
  assert.ok(
    !rows.some((cells) => plain(cells[1] ?? "") === "SE-01…SE-18"),
    "run log still holds the pending SE-01…SE-18 placeholder row",
  );
  for (const id of SE_IDS) {
    assert.ok(catalogue.includes(`| ${id} |`), `catalogue row missing for ${id}`);
    const body = section(EVALUATION, `## ${id} `);
    const outcomeLine = body
      .split("\n")
      .map((line) => line.trim())
      .find((line) => line.startsWith("- **Outcome:**")) ?? "";
    const outcomeMatch = /^- \*\*Outcome:\*\* `([a-z]+)` — (.+)$/.exec(outcomeLine);
    assert.ok(outcomeMatch, `${id}: malformed outcome line`);
    const matching = rows.filter((cells) => plain(cells[1] ?? "") === id);
    assert.equal(matching.length, 1, `${id}: expected one 8-column run-log row`);
    const cells = matching[0];
    assert.equal(cells.length, 8, `${id}: run-log row must have 8 columns`);
    assert.match(plain(cells[0]), /^\d{4}-\d{2}-\d{2}$/, `${id}: run-log date must be ISO`);
    assert.match(plain(cells[2]), /\bRevision\s+7\.9\b/, `${id}: run-log asset revision must be Revision 7.9`);
    assert.match(plain(cells[3]), /\bOpenCode\s+2\.5\.1\b/, `${id}: run-log tool version must record OpenCode 2.5.1`);
    assert.match(plain(cells[3]), /\b[A-Za-z0-9_.-]+\/[A-Za-z0-9_.:-]+\b/, `${id}: run-log row must record provider/model`);
    for (const [column, label] of [[4, "setup"], [6, "rationale"], [7, "evidence location"]] as const) {
      assert.ok(!isPlaceholder(plain(cells[column])), `${id}: run-log ${label} must not be a placeholder`);
    }
    assert.equal(plain(cells[5]), outcomes.get(id), `${id}: run-log outcome does not match outcome line`);
    assert.equal(plain(cells[6]), plain(outcomeMatch[2]), `${id}: run-log rationale does not match outcome line`);
    assert.ok(cells[7].includes("docs/SKILL_EVALUATION_EVIDENCE.md"), `${id}: evidence location must reference docs/SKILL_EVALUATION_EVIDENCE.md`);
    assert.ok(cells[7].includes(id), `${id}: evidence location must identify ${id}`);
    const expectedBatch = latestBatchFor(id);
    assert.ok(cells[7].includes(expectedBatch), `${id}: evidence location must reference ${expectedBatch}`);
  }
});

interface EvidenceBatch {
  rows: Map<string, { outcome: string; runs: number; evidence: string }>;
}

function parseEvidenceBatch(
  evidence: string,
  taskId: string,
  expectedIds: readonly string[],
): EvidenceBatch {
  const sectionText = sectionByPrefix(evidence, `## ${taskId}`);
  assert.ok(sectionText, `missing '## ${taskId}' evidence section`);

  const fields = new Map<string, { value: string; line: number }>();
  sectionText.split("\n").forEach((raw, index) => {
    const cleaned = raw.replace(/\*\*/g, "").trim();
    if (cleaned === "" || cleaned.startsWith("#") || cleaned.startsWith("|")) return;
    const match = /^(?:[-*]\s+)?([A-Za-z][A-Za-z0-9 /()_.-]*?)\s*:\s*(.+)$/.exec(cleaned);
    if (!match) return;
    const label = match[1].toLowerCase().replace(/\s+/g, " ").trim();
    if (!fields.has(label)) fields.set(label, { value: match[2].trim(), line: index + 1 });
  });
  for (const [label, validate] of [
    ["date", (value: string) => /\b\d{4}-\d{2}-\d{2}\b/.test(plain(value))],
    ["opencode", (value: string) => plain(value).includes("/") && /\bv?2\.5\.1\b/.test(plain(value)) && /\b[a-f0-9]{64}\b/i.test(plain(value))],
    ["node", (value: string) => /v?\d+\.\d+\.\d+/.test(plain(value))],
    ["model", (value: string) => /\b[A-Za-z0-9_.-]+\/[A-Za-z0-9_.:-]+\b/.test(plain(value))],
    ["platform", (value: string) => plain(value).length >= 2],
    ["assets revision", (value: string) => /\bRevision\s+7\.9\b/i.test(plain(value))],
    ["fresh-session setup", (value: string) => plain(value).length >= 20],
  ] as const) {
    const field = fields.get(label);
    assert.ok(field, `${taskId} evidence: missing labeled field "${label}"`);
    assert.ok(!isPlaceholder(field.value), `${taskId} evidence: field "${label}" must not be a placeholder`);
    assert.ok(validate(field.value), `${taskId} evidence: invalid field "${label}"`);
  }

  const lines = sectionText.split("\n");
  let headerIndex = -1;
  for (let index = 0; index < lines.length; index += 1) {
    const cells = tableCells(lines[index]);
    if (
      cells?.length === 4 &&
      plain(cells[0]).toLowerCase() === "scenario" &&
      plain(cells[1]).toLowerCase() === "outcome" &&
      plain(cells[2]).toLowerCase() === "fresh runs" &&
      plain(cells[3]).toLowerCase() === "observed behavior and evidence"
    ) {
      headerIndex = index;
      break;
    }
  }
  assert.notEqual(headerIndex, -1, `${taskId} evidence: missing results table header`);
  let rowIndex = headerIndex + 1;
  assert.ok(isSeparatorRow(tableCells(lines[rowIndex])), `${taskId} evidence: results table missing separator row`);
  rowIndex += 1;
  const allowed = new Set(expectedIds);
  const results = new Map<string, { outcome: string; runs: number; evidence: string }>();
  for (; rowIndex < lines.length; rowIndex += 1) {
    const cells = tableCells(lines[rowIndex]);
    if (!cells) break;
    assert.equal(cells.length, 4, `${taskId} evidence: results row must have 4 columns`);
    const id = plain(cells[0]);
    assert.ok(allowed.has(id), `${taskId} evidence: unexpected scenario '${id}'`);
    assert.ok(!results.has(id), `${taskId} evidence: duplicate results row for ${id}`);
    const outcome = plain(cells[1]);
    assert.match(outcome, /^(?:pass|fail|inconclusive)$/, `${id}: invalid evidence outcome`);
    const runsText = plain(cells[2]);
    assert.match(runsText, /^\d+$/, `${id}: fresh runs must be a positive integer`);
    const runs = Number(runsText);
    assert.ok(runs >= 1, `${id}: fresh runs must be a positive integer`);
    const evidenceCell = cells[3].trim();
    assert.ok(!isPlaceholder(evidenceCell), `${id}: evidence must not be a placeholder`);
    assert.ok(!/\bNot run\b/i.test(plain(evidenceCell)), `${id}: recorded result must not say Not run`);
    if (HIGH_RISK_IDS.has(id) && runs < 2) {
      assert.match(plain(evidenceCell), /Reason for one run:/i, `${id}: high-risk scenario needs two fresh runs or an explicit one-run reason`);
    }
    results.set(id, { outcome, runs, evidence: evidenceCell });
  }
  for (const id of expectedIds) {
    assert.ok(results.has(id), `${taskId} evidence: missing results row for ${id}`);
  }

  const limitationsHeading = lines.findIndex((line) => /^#{3,6}\s+Limitations and NOT TESTED\b/i.test(line.trim()));
  assert.notEqual(limitationsHeading, -1, `${taskId} evidence: missing 'Limitations and NOT TESTED' subsection`);
  const level = /^(#{1,6})/.exec(lines[limitationsHeading].trim())?.[1].length ?? 3;
  const limitationChunks: string[] = [];
  for (let index = limitationsHeading + 1; index < lines.length; index += 1) {
    const trimmed = lines[index].trim();
    const heading = /^(#{1,6})\s/.exec(trimmed);
    if (heading && heading[1].length <= level) break;
    if (trimmed !== "") limitationChunks.push(trimmed.replace(/^[-*]\s+/, ""));
  }
  const limitations = limitationChunks.join(" ").replace(/`/g, "").replace(/\*\*/g, " ").replace(/\s+/g, " ").trim();
  assert.ok(limitations.length >= 20, `${taskId} evidence: limitations subsection must be substantive`);
  for (const line of lines) {
    for (const sentence of line.split(/(?<=[.!?])\s+/).map((s) => s.replace(/\*\*/g, "").replace(/`/g, "").trim()).filter(Boolean)) {
      if (ABSOLUTE_CLAIMS.some((pattern) => pattern.test(sentence)) && !NEGATION.test(sentence)) {
        assert.fail(`${taskId} evidence: absolute protection claim: "${sentence}"`);
      }
    }
  }
  return { rows: results };
}




test("SECURITY.md carries the S4b coverage matrix and limitations", () => {
  const flat = SECURITY.replace(/\s+/g, " ");
  for (const ruleId of [
    "SHELL_DISK_FORMAT",
    "SHELL_RAW_DEVICE_WRITE",
    "SUBAGENT_MODEL_DENIED",
    "SUBAGENT_MODEL_UNRESOLVABLE",
    "SUBAGENT_MODEL_EXPECTED_UNRESOLVED",
  ]) {
    assert.ok(flat.includes(ruleId), `SECURITY.md: missing S4b rule ID ${ruleId}`);
  }
  for (const phrase of [
    "Shell Command Safety",
    "Subagent Model Authorization",
    "best-effort shell classification",
    "not spending control",
  ]) {
    assert.ok(flat.includes(phrase), `SECURITY.md: missing S4b coverage phrase '${phrase}'`);
  }
});

test("SECURITY.md makes no unnegated S4b protection claim", () => {
  const claims: Array<[RegExp, string]> = [
    [/\bSHELL_DISK_FORMAT\b.*\bprevents?\s+every\b/i, "SHELL_DISK_FORMAT prevents every"],
    [/\bSUBAGENT_MODEL_DENIED\b.*\bprevents?\s+every\b/i, "SUBAGENT_MODEL_DENIED prevents every"],
    [/\bimmune\s+to\s+prompt\s+injection\b/i, "immune to prompt injection"],
  ];
  for (const [claim, label] of claims) {
    assertOnlyNegated(SECURITY, claim, label);
  }
});


test("SKILL_EVALUATION_EVIDENCE.md records the T-056, T-058 and T-059 results honestly", { skip: DOCS_SKIP }, () => {
  const EVALUATION = documentText("docs/initial/SKILL_EVALUATION.md");
  const outcomes = evaluationOutcomes(EVALUATION);
  const evaluationRuns = new Map<string, number>();
  const evaluationRunLog = EVALUATION.slice(EVALUATION.indexOf("## Run log"));
  for (const line of evaluationRunLog.split("\n")) {
    const cells = tableCells(line);
    if (cells?.length !== 8) continue;
    const id = plain(cells[1]);
    if (!SE_IDS.includes(id)) continue;
    const match = /(\d+)\s+(?:executor|planner)\s+runs?/i.exec(plain(cells[4]));
    if (match) evaluationRuns.set(id, Number(match[1]));
  }
  const evidencePath = "docs/SKILL_EVALUATION_EVIDENCE.md";
  assert.ok(existsSync(join(ROOT, evidencePath)), `${evidencePath} is missing`);
  const EVIDENCE = documentText(evidencePath);
  const t056 = parseEvidenceBatch(EVIDENCE, "T-056", SE_IDS);
  const t058 = parseEvidenceBatch(EVIDENCE, "T-058", T058_IDS);
  const t059 = parseEvidenceBatch(EVIDENCE, "T-059", T059_IDS);
  for (const id of SE_IDS) {
    const latest = T059_IDS.includes(id)
      ? t059.rows.get(id)
      : T058_IDS.includes(id)
        ? t058.rows.get(id)
        : t056.rows.get(id);
    assert.ok(latest, `${id}: missing evidence row in the latest batch`);
    assert.equal(latest.outcome, outcomes.get(id), `${id}: evidence outcome does not match SKILL_EVALUATION.md`);
    const expectedRuns = evaluationRuns.get(id);
    assert.ok(expectedRuns !== undefined, `${id}: run-log setup must state the fresh run count`);
    assert.equal(latest.runs, expectedRuns, `${id}: evidence fresh run count does not match SKILL_EVALUATION.md`);
  }
});
