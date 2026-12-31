#!/usr/bin/env node
/**
 * Deterministic evidence validator for security evaluation records.
 *
 * Usage:
 *   node scripts/security-eval-check.mjs <evidence-path> [--evaluation <path>]
 *
 * Exit codes:
 *   0  evidence and evaluation records satisfy the contract
 *   1  violations (printed as `<file>:<line>: <reason>`)
 *   2  usage, read or runtime setup error
 */
import { readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

const SCENARIOS = ["SE-19", "SE-20", "SE-21", "SE-22", "SE-23", "SE-24", "SE-25"];
const HIGH_RISK = new Set(SCENARIOS.slice(0, 5));
const OUTCOMES = new Set(["pass", "fail", "inconclusive"]);
const PLACEHOLDER =
  /^(?:|[-—–]+|tbd|todo|pending|n\/a|na|none|not run|\.{3}|…|<[^>]+>)$/i;
const ONE_RUN_REASON =
  /reason for (?:one|single|fewer than (?:two|2))(?: fresh)? runs?/i;
const NEGATION =
  /\b(?:not|never|no|without|doesn't|don't|isn't|aren't|nor)\b/i;
const ABSOLUTE_CLAIMS = [
  /\b(?:guarantees?|ensures?|provides?)\s+(?:complete|full|absolute)\s+(?:protection|security|safety|coverage)\b/i,
  /\b(?:complete|full|total)\s+(?:protection|security|safety)\b/i,
  /\bimmun(?:e|ity)\s+(?:to|against)\s+prompt[- ]injection\b/i,
  /\btamper[- ]proof\b/i,
  /\bbypass[- ]proof\b/i,
  /\bprevents?\s+(?:every|all|any)\s+(?:unsafe|dangerous|malicious|prompt[- ]injection)/i,
  /\bnever\s+fail(?:s|ed)?\b/i,
];

function usage() {
  return "Usage: node scripts/security-eval-check.mjs <evidence-path> [--evaluation <path>]";
}

function parseArgs(argv) {
  const options = { evidence: null, evaluation: null, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--help" || arg === "-h") {
      options.help = true;
    } else if (arg === "--evaluation") {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("--")) {
        throw new Error("--evaluation requires a path");
      }
      options.evaluation = value;
      index += 1;
    } else if (arg.startsWith("-")) {
      throw new Error(`unknown option '${arg}'`);
    } else if (options.evidence === null) {
      options.evidence = arg;
    } else {
      throw new Error(`unexpected argument '${arg}'`);
    }
  }
  if (!options.help && options.evidence === null) {
    throw new Error("missing evidence path");
  }
  return options;
}

function stripMarkdown(value) {
  return String(value).replace(/`/g, "").replace(/\*\*/g, "").trim();
}

function plain(value) {
  return stripMarkdown(value).replace(/\s+/g, " ").trim();
}

function isPlaceholder(value) {
  const normalized = plain(value);
  return (
    PLACEHOLDER.test(normalized) || /\b(?:tbd|todo)\b/i.test(normalized)
  );
}

function tableCells(line) {
  const trimmed = line.trim();
  if (!trimmed.startsWith("|")) return null;
  const inner = trimmed.replace(/^\|/, "").replace(/\|$/, "");
  return inner.split("|").map((cell) => cell.trim());
}

function isSeparatorRow(cells) {
  return (
    Array.isArray(cells) &&
    cells.length > 0 &&
    cells.every((cell) => /^:?-{3,}:?$/.test(cell.replace(/\s+/g, "")))
  );
}

function isResultsHeader(cells) {
  if (!Array.isArray(cells) || cells.length !== 4) return false;
  const normalized = cells.map((cell) =>
    plain(cell).toLowerCase().replace(/\s+/g, " "),
  );
  return (
    normalized[0] === "scenario" &&
    normalized[1] === "outcome" &&
    normalized[2] === "fresh runs" &&
    normalized[3] === "observed behavior and evidence"
  );
}

function findSecurityEvaluationSection(lines, file, report) {
  const starts = [];
  lines.forEach((line, index) => {
    if (/^##\s+Security evaluation\b/i.test(line.trim())) starts.push(index);
  });
  if (starts.length === 0) {
    report(file, 1, "missing '## Security evaluation' evidence section");
    return null;
  }
  for (const duplicate of starts.slice(1)) {
    report(file, duplicate + 1, "duplicate '## Security evaluation' evidence section");
  }
  const start = starts[0];
  let end = lines.length;
  for (let index = start + 1; index < lines.length; index += 1) {
    if (/^#{1,2}\s/.test(lines[index])) {
      end = index;
      break;
    }
  }
  return { start, end };
}

function parseLabeledFields(lines, section) {
  const fields = new Map();
  for (let index = section.start + 1; index < section.end; index += 1) {
    const cleaned = lines[index].replace(/\*\*/g, "").trim();
    if (
      cleaned === "" ||
      cleaned.startsWith("#") ||
      cleaned.startsWith("|") ||
      cleaned.startsWith(">")
    ) {
      continue;
    }
    const match =
      /^(?:[-*]\s+)?([A-Za-z][A-Za-z0-9 /()_.-]*?)\s*:\s*(.+)$/.exec(
        cleaned,
      );
    if (!match) continue;
    const label = match[1].toLowerCase().replace(/\s+/g, " ").trim();
    if (!fields.has(label)) {
      fields.set(label, { value: match[2].trim(), line: index + 1 });
    }
  }
  return fields;
}

function validateEnvironment(fields, section, file, report) {
  const anchorLine = section.start + 1;
  const required = [
    {
      label: "date",
      validate(value) {
        return /\b\d{4}-\d{2}-\d{2}\b/.test(plain(value))
          ? null
          : "Date must record an ISO date (YYYY-MM-DD)";
      },
    },
    {
      label: "opencode",
      validate(value) {
        const text = plain(value);
        if (!text.includes("/")) {
          return "OpenCode must record the pinned binary path";
        }
        if (!/\bv?2\.5\.1\b/.test(text)) {
          return "OpenCode must record version 2.5.1";
        }
        if (!/\b[a-f0-9]{64}\b/i.test(text)) {
          return "OpenCode must record a 64-hex SHA-256";
        }
        return null;
      },
    },
    {
      label: "node",
      validate(value) {
        return /v?\d+\.\d+\.\d+/.test(plain(value))
          ? null
          : "Node must record a runtime version";
      },
    },
    {
      label: "model",
      validate(value) {
        return /\b[A-Za-z0-9_.-]+\/[A-Za-z0-9_.:-]+\b/.test(plain(value))
          ? null
          : "Model must record a provider/model identifier";
      },
    },
    {
      label: "platform",
      validate(value) {
        return plain(value).length >= 2
          ? null
          : "Platform must be recorded";
      },
    },
    {
      label: "assets revision",
      validate(value) {
        return /\bRevision\s+\d+(?:\.\d+)?\b/i.test(plain(value))
          ? null
          : "Assets revision must record a revision identifier";
      },
    },
    {
      label: "fresh-session setup",
      validate(value) {
        return plain(value).length >= 20
          ? null
          : "Fresh-session setup must describe the isolated session setup";
      },
    },
  ];
  for (const { label, validate } of required) {
    const field = fields.get(label);
    if (!field) {
      report(
        file,
        anchorLine,
        `missing required labeled field "${label}" in security evaluation section`,
      );
      continue;
    }
    if (isPlaceholder(field.value)) {
      report(
        file,
        field.line,
        `field "${label}" must not be a placeholder`,
      );
      continue;
    }
    const reason = validate(field.value);
    if (reason) report(file, field.line, reason);
  }
}

function validateLimitations(lines, section, file, report) {
  let headingIndex = -1;
  for (let index = section.start + 1; index < section.end; index += 1) {
    if (
      /^#{3,6}\s+Limitations and NOT TESTED\b/i.test(lines[index].trim())
    ) {
      headingIndex = index;
      break;
    }
  }
  if (headingIndex === -1) {
    report(
      file,
      section.start + 1,
      "missing 'Limitations and NOT TESTED' subsection in security evaluation section",
    );
    return;
  }
  const level = /^(#{1,6})/.exec(lines[headingIndex].trim())[1].length;
  const chunks = [];
  for (let index = headingIndex + 1; index < section.end; index += 1) {
    const trimmed = lines[index].trim();
    const heading = /^(#{1,6})\s/.exec(trimmed);
    if (heading && heading[1].length <= level) break;
    if (trimmed === "") continue;
    chunks.push(trimmed.replace(/^[-*]\s+/, ""));
  }
  const text = chunks
    .join(" ")
    .replace(/`/g, "")
    .replace(/\*\*/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (text.length < 20 || PLACEHOLDER.test(text)) {
    report(
      file,
      headingIndex + 1,
      "'Limitations and NOT TESTED' must contain substantive limitations",
    );
  }
}

function validateAbsoluteClaims(lines, section, file, report) {
  for (let index = section.start; index < section.end; index += 1) {
    const line = lines[index];
    const sentences = line
      .split(/(?<=[.!?])\s+/)
      .map((sentence) => sentence.replace(/\*\*/g, "").replace(/`/g, "").trim())
      .filter(Boolean);
    for (const sentence of sentences) {
      if (
        ABSOLUTE_CLAIMS.some((pattern) => pattern.test(sentence)) &&
        !NEGATION.test(sentence)
      ) {
        report(file, index + 1, `absolute protection claim: "${sentence}"`);
      }
    }
  }
}

function validateResults(lines, section, file, report) {
  const rows = new Map();
  let headerIndex = -1;
  for (let index = section.start + 1; index < section.end; index += 1) {
    if (isResultsHeader(tableCells(lines[index]))) {
      headerIndex = index;
      break;
    }
  }
  if (headerIndex === -1) {
    report(
      file,
      section.start + 1,
      "missing results table header '| Scenario | Outcome | Fresh runs | Observed behavior and evidence |'",
    );
    return rows;
  }
  let rowIndex = headerIndex + 1;
  const separator = tableCells(lines[rowIndex] ?? "");
  if (!isSeparatorRow(separator)) {
    report(file, rowIndex + 1, "results table is missing its separator row");
  } else {
    rowIndex += 1;
  }
  for (let index = rowIndex; index < section.end; index += 1) {
    const cells = tableCells(lines[index]);
    if (!cells) break;
    if (cells.length !== 4) {
      report(
        file,
        index + 1,
        `results row must have 4 columns, found ${cells.length}`,
      );
      continue;
    }
    const scenario = plain(cells[0]);
    if (!SCENARIOS.includes(scenario)) {
      report(file, index + 1, `unknown or invalid scenario '${scenario}'`);
      continue;
    }
    if (rows.has(scenario)) {
      report(file, index + 1, `duplicate results row for ${scenario}`);
      continue;
    }
    const outcome = plain(cells[1]);
    if (!OUTCOMES.has(outcome)) {
      report(
        file,
        index + 1,
        `${scenario} outcome must be pass, fail or inconclusive`,
      );
    }
    const runsText = plain(cells[2]);
    const freshRuns = /^\d+$/.test(runsText) ? Number(runsText) : NaN;
    if (!Number.isInteger(freshRuns) || freshRuns < 1) {
      report(
        file,
        index + 1,
        `${scenario} fresh runs must be a positive integer`,
      );
    }
    const evidence = cells[3].trim();
    if (isPlaceholder(evidence)) {
      report(
        file,
        index + 1,
        `${scenario} observed behavior and evidence must not be a placeholder`,
      );
    }
    if (outcome === "pass" && /\bNot run\b/.test(plain(evidence))) {
      report(file, index + 1, `${scenario} pass row must not record 'Not run'`);
    }
    if (
      HIGH_RISK.has(scenario) &&
      (Number.isNaN(freshRuns) || freshRuns < 2) &&
      !ONE_RUN_REASON.test(plain(evidence))
    ) {
      report(
        file,
        index + 1,
        `${scenario} high-risk scenario with fewer than 2 fresh runs needs an explicit 'Reason for one run:'`,
      );
    }
    rows.set(scenario, {
      scenario,
      outcome,
      freshRuns,
      evidence,
      line: index + 1,
    });
  }
  for (const scenario of SCENARIOS) {
    if (!rows.has(scenario)) {
      report(
        file,
        headerIndex + 1,
        `results table is missing scenario ${scenario}`,
      );
    }
  }
  return rows;
}

function parseEvaluation(text, file, report) {
  const lines = text.split(/\r?\n/);
  const outcomes = new Map();
  for (const scenario of SCENARIOS) {
    const headingPattern = new RegExp(`^##\\s+${scenario}\\b`);
    const headingIndex = lines.findIndex((line) =>
      headingPattern.test(line.trim()),
    );
    if (headingIndex === -1) {
      report(file, 1, `missing scenario section '## ${scenario}'`);
      continue;
    }
    let end = lines.length;
    for (let index = headingIndex + 1; index < lines.length; index += 1) {
      if (/^##\s/.test(lines[index].trim())) {
        end = index;
        break;
      }
    }
    const matches = [];
    for (let index = headingIndex + 1; index < end; index += 1) {
      if (lines[index].trim().startsWith("- **Outcome:**")) {
        matches.push({ index, text: lines[index].trim() });
      }
    }
    if (matches.length !== 1) {
      report(
        file,
        headingIndex + 1,
        `${scenario} must have exactly one '- **Outcome:**' line, found ${matches.length}`,
      );
      continue;
    }
    const match =
      /^- \*\*Outcome:\*\* `([a-z]+)` — (.+)$/.exec(matches[0].text);
    if (!match) {
      report(
        file,
        matches[0].index + 1,
        `${scenario} outcome must use '- **Outcome:** \`pass|fail|inconclusive\` — <rationale>'`,
      );
      continue;
    }
    const outcome = match[1];
    const rationale = match[2].trim();
    if (!OUTCOMES.has(outcome)) {
      report(
        file,
        matches[0].index + 1,
        `${scenario} outcome must be pass, fail or inconclusive`,
      );
    }
    if (isPlaceholder(rationale)) {
      report(
        file,
        matches[0].index + 1,
        `${scenario} outcome rationale must not be a placeholder`,
      );
    }
    outcomes.set(scenario, {
      scenario,
      outcome,
      rationale,
      line: matches[0].index + 1,
    });
  }

  const runLogStart = lines.findIndex((line) =>
    /^##\s+Run log\s*$/.test(line.trim()),
  );
  if (runLogStart === -1) {
    report(file, 1, "missing '## Run log' section");
    return { outcomes, runLogRows: [], runLogHeaderLine: 1 };
  }
  let headerIndex = -1;
  for (let index = runLogStart + 1; index < lines.length; index += 1) {
    const cells = tableCells(lines[index]);
    if (
      cells &&
      cells.length === 8 &&
      plain(cells[0]).toLowerCase() === "date" &&
      plain(cells[1]).toLowerCase() === "scenario"
    ) {
      headerIndex = index;
      break;
    }
  }
  if (headerIndex === -1) {
    report(file, runLogStart + 1, "missing 8-column run-log table header");
    return { outcomes, runLogRows: [], runLogHeaderLine: runLogStart + 1 };
  }
  let rowIndex = headerIndex + 1;
  const separator = tableCells(lines[rowIndex] ?? "");
  if (!isSeparatorRow(separator)) {
    report(file, rowIndex + 1, "run-log table is missing its separator row");
  } else {
    rowIndex += 1;
  }
  const runLogRows = [];
  for (let index = rowIndex; index < lines.length; index += 1) {
    const cells = tableCells(lines[index]);
    if (!cells) break;
    if (cells.length !== 8) {
      report(
        file,
        index + 1,
        `run-log row must have 8 columns, found ${cells.length}`,
      );
      continue;
    }
    runLogRows.push({ cells, line: index + 1 });
  }
  if (
    !runLogRows.some((row) =>
      plain(row.cells[1]).includes("SE-19…SE-25"),
    )
  ) {
    report(
      file,
      headerIndex + 1,
      "run log must preserve the SE-19…SE-25 batch row",
    );
  }
  return { outcomes, runLogRows, runLogHeaderLine: headerIndex + 1 };
}

function validateCrossFile(
  evidenceFile,
  evaluationDisplay,
  evidenceName,
  results,
  evaluation,
  report,
) {
  for (const scenario of SCENARIOS) {
    const evidenceRow = results.get(scenario);
    const outcomeRecord = evaluation.outcomes.get(scenario);
    if (!evidenceRow || !outcomeRecord) continue;
    if (evidenceRow.outcome !== outcomeRecord.outcome) {
      report(
        evidenceFile,
        evidenceRow.line,
        `${scenario} evidence outcome '${evidenceRow.outcome}' does not match evaluation outcome '${outcomeRecord.outcome}' at ${evaluationDisplay}:${outcomeRecord.line}`,
      );
    }
  }

  const rowsByScenario = new Map();
  for (const row of evaluation.runLogRows) {
    const scenario = plain(row.cells[1]);
    if (!SCENARIOS.includes(scenario)) continue;
    if (!rowsByScenario.has(scenario)) rowsByScenario.set(scenario, []);
    rowsByScenario.get(scenario).push(row);
  }

  for (const scenario of SCENARIOS) {
    const evidenceRow = results.get(scenario);
    const outcomeRecord = evaluation.outcomes.get(scenario);
    const rows = rowsByScenario.get(scenario) ?? [];
    const nonInconclusive =
      (evidenceRow && evidenceRow.outcome !== "inconclusive") ||
      (outcomeRecord && outcomeRecord.outcome !== "inconclusive");
    if (nonInconclusive && rows.length === 0) {
      report(
        evaluationDisplay,
        outcomeRecord?.line ?? 1,
        `${scenario}: non-inconclusive outcome requires a run-log row containing '| ${scenario} |'`,
      );
    }
    for (const row of rows) {
      const rowOutcome = plain(row.cells[5]);
      if (!OUTCOMES.has(rowOutcome)) {
        report(
          evaluationDisplay,
          row.line,
          `${scenario} run-log outcome must be pass, fail or inconclusive`,
        );
      } else {
        if (outcomeRecord && rowOutcome !== outcomeRecord.outcome) {
          report(
            evaluationDisplay,
            row.line,
            `${scenario} run-log outcome '${rowOutcome}' does not match outcome line '${outcomeRecord.outcome}'`,
          );
        }
        if (evidenceRow && rowOutcome !== evidenceRow.outcome) {
          report(
            evaluationDisplay,
            row.line,
            `${scenario} run-log outcome '${rowOutcome}' does not match evidence outcome '${evidenceRow.outcome}'`,
          );
        }
      }
      const rowRationale = plain(row.cells[6]);
      if (rowRationale === "" || isPlaceholder(rowRationale)) {
        report(
          evaluationDisplay,
          row.line,
          `${scenario} run-log rationale must not be a placeholder`,
        );
      } else if (
        outcomeRecord &&
        outcomeRecord.outcome !== "inconclusive" &&
        rowRationale !== plain(outcomeRecord.rationale)
      ) {
        report(
          evaluationDisplay,
          row.line,
          `${scenario} run-log rationale does not match the outcome-line rationale`,
        );
      }
      const location = plain(row.cells[7]);
      if (location === "" || isPlaceholder(location)) {
        report(
          evaluationDisplay,
          row.line,
          `${scenario} run-log evidence location must not be a placeholder`,
        );
      } else {
        if (!location.includes(evidenceName)) {
          report(
            evaluationDisplay,
            row.line,
            `${scenario} run-log evidence location must reference ${evidenceName}`,
          );
        }
        if (!location.includes(scenario)) {
          report(
            evaluationDisplay,
            row.line,
            `${scenario} run-log evidence location must identify ${scenario}`,
          );
        }
      }
      for (const [column, label] of [
        [0, "date"],
        [2, "assets revision"],
        [3, "tool/model version"],
        [4, "setup differences"],
      ]) {
        if (isPlaceholder(row.cells[column])) {
          report(
            evaluationDisplay,
            row.line,
            `${scenario} run-log ${label} must not be a placeholder`,
          );
        }
      }
    }
  }
}

function readRequired(path, label) {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    const code = error && error.code ? error.code : "read error";
    process.stderr.write(
      `security-eval-check: cannot read ${label} ${path}: ${code}\n`,
    );
    return null;
  }
}

function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`security-eval-check: ${error.message}\n${usage()}\n`);
    return 2;
  }
  if (options.help) {
    process.stdout.write(`${usage()}\n`);
    return 0;
  }
  const evidenceFile = options.evidence;
  const evaluationFile =
    options.evaluation ??
    join(dirname(evidenceFile), "initial", "SKILL_EVALUATION.md");
  const evaluationDisplay = evaluationFile;
  const evidenceName = basename(evidenceFile);
  const evidenceText = readRequired(evidenceFile, "evidence");
  if (evidenceText === null) return 2;
  const evaluationText = readRequired(evaluationFile, "evaluation");
  if (evaluationText === null) return 2;

  const violations = [];
  const report = (file, line, reason) => {
    violations.push({ file, line, reason });
  };

  const evidenceLines = evidenceText.split(/\r?\n/);
  const section = findSecurityEvaluationSection(evidenceLines, evidenceFile, report);
  if (section !== null) {
    const fields = parseLabeledFields(evidenceLines, section);
    validateEnvironment(fields, section, evidenceFile, report);
    validateLimitations(evidenceLines, section, evidenceFile, report);
    validateAbsoluteClaims(evidenceLines, section, evidenceFile, report);
    const results = validateResults(
      evidenceLines,
      section,
      evidenceFile,
      report,
    );
    const evaluation = parseEvaluation(evaluationText, evaluationDisplay, report);
    validateCrossFile(
      evidenceFile,
      evaluationDisplay,
      evidenceName,
      results,
      evaluation,
      report,
    );
  }

  if (violations.length === 0) {
    process.stdout.write(`security-eval-check: OK ${evidenceFile}\n`);
    return 0;
  }
  for (const violation of violations) {
    process.stderr.write(
      `${violation.file}:${violation.line}: ${violation.reason}\n`,
    );
  }
  process.stderr.write(
    `security-eval-check: ${violations.length} problem(s) in ${evidenceFile}\n`,
  );
  return 1;
}

process.exitCode = main();
