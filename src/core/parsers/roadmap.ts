import type { Diagnostic, DiagnosticSeverity } from "../diagnostics.js";
import { scanWorkflowMarkdown } from "../lexical-scanner.js";

export const ROADMAP_STATUSES = ["planned", "in-progress", "done"] as const;

export type RoadmapStatus = (typeof ROADMAP_STATUSES)[number];

export const ROADMAP_DIAGNOSTIC_CODES = [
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
] as const;

export type RoadmapDiagnosticCode = (typeof ROADMAP_DIAGNOSTIC_CODES)[number];

export interface RoadmapStage {
  /** Stage ID from `## <ID> — <Title>`; unique in the document. */
  id: string;
  title: string;
  status: RoadmapStatus;
  outcome: string;
  exitCriteria: readonly string[];
  /** 1-based line of the stage heading. */
  line: number;
}

export interface ParsedRoadmap {
  stages: readonly RoadmapStage[];
}

export interface RoadmapParseOptions {
  /** Project-relative document path attached to every diagnostic. */
  path?: string | null;
}

export interface RoadmapParseResult {
  /** Present only when no error-severity diagnostic was emitted. */
  roadmap: ParsedRoadmap | null;
  /** Deterministic order: source line, then code (spec §7.1/§7.5). */
  diagnostics: Diagnostic[];
}

type Reporter = (
  code: RoadmapDiagnosticCode,
  message: string,
  line: number | null,
  remediation: string,
  severity?: DiagnosticSeverity,
) => void;

interface LineInfo {
  line: number;
  text: string;
  /** Starts inside an opaque lexical region (fence, inline code, HTML comment). */
  opaque: boolean;
  /** First line of an opaque region opened at column zero. */
  opaqueStart: boolean;
  indented: boolean;
}

interface StageBlock {
  heading: LineInfo;
  body: LineInfo[];
}

interface Heading {
  level: number;
  title: string;
}

const STAGE_HEADING = /^## ([A-Za-z][A-Za-z0-9_-]*) — (.+)$/;

const STATUS_LINE = /^Status: (.*)$/;

const OUTCOME_LINE = /^Outcome: (.*)$/;

const EXIT_MARKER = "Exit criteria:";

const KEY_LIKE = /^(Status|Outcome|Exit criteria)\b/;

const STAGE_RANK: Readonly<Record<RoadmapStatus, number>> = {
  done: 0,
  "in-progress": 1,
  planned: 2,
};

function splitPhysicalLines(input: string): string[] {
  const lines = input.split("\n").map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
  if (lines.length > 0 && lines[lines.length - 1] === "" && input.endsWith("\n")) {
    lines.pop();
  }
  return lines;
}

function headingOf(text: string): Heading | null {
  const match = /^(#{1,6})(?: (.*))?$/.exec(text);
  if (match === null) return null;
  return { level: match[1].length, title: match[2] ?? "" };
}

function isRoadmapStatus(value: string): value is RoadmapStatus {
  return (ROADMAP_STATUSES as readonly string[]).includes(value);
}

function isWhitespaceOnly(text: string): boolean {
  return text.length > 0 && text.trim() === "";
}

function compareDocumentDiagnostics(a: Diagnostic, b: Diagnostic): number {
  const aLine = a.line ?? Number.MAX_SAFE_INTEGER;
  const bLine = b.line ?? Number.MAX_SAFE_INTEGER;
  if (aLine !== bLine) return aLine - bLine;
  if (a.code !== b.code) return a.code < b.code ? -1 : 1;
  return 0;
}

/**
 * Parses and structurally validates a `docs/ROADMAP.md` (spec §7.1).
 *
 * The parser is pure and line-oriented: it never reads files or throws on
 * malformed input. The shared four-state lexical scanner decides which lines
 * are opaque (fenced code, inline code, HTML comments), and diagnostics keep
 * source line numbers. Cross-document rules that also involve BACKLOG or PLAN
 * are out of scope here and belong to the shared validation core.
 */
export function parseRoadmap(
  input: string,
  options: RoadmapParseOptions = {},
): RoadmapParseResult {
  const path = options.path ?? null;
  const diagnostics: Diagnostic[] = [];
  const report: Reporter = (code, message, line, remediation, severity = "error") => {
    diagnostics.push({
      code,
      category: "workflow",
      severity,
      message,
      remediation,
      path,
      line,
    });
  };

  if (input.startsWith("\uFEFF")) {
    report(
      "ROADMAP_BOM",
      "document starts with a byte-order mark",
      1,
      "Save the file as UTF-8 without a BOM.",
    );
    return { roadmap: null, diagnostics };
  }

  const scan = scanWorkflowMarkdown(input, { path });
  diagnostics.push(...scan.diagnostics);
  const texts = splitPhysicalLines(input);
  const lines: LineInfo[] = scan.lines.map((scanned, index) => {
    const opaqueAtZero = scanned.spans.some((span) => span.startColumn === 0);
    const opaque = scanned.stateAtStart !== "normal" || opaqueAtZero;
    return {
      line: scanned.line,
      text: texts[index] ?? "",
      opaque,
      opaqueStart: opaque && scanned.stateAtStart === "normal" && opaqueAtZero,
      indented: scanned.indentedCode,
    };
  });

  const first = lines[0];
  if (first === undefined || first.opaque || first.indented || first.text !== "# Roadmap") {
    report(
      "ROADMAP_TITLE",
      "document must begin with exactly one '# Roadmap' title heading",
      1,
      "Put '# Roadmap' on the first line; no other level-one headings are allowed.",
    );
  }

  let firstStageIndex = lines.length;
  for (let index = 0; index < lines.length; index += 1) {
    const info = lines[index];
    if (info.opaque || info.indented) continue;
    const heading = headingOf(info.text);
    if (heading !== null && heading.level === 2) {
      firstStageIndex = index;
      break;
    }
  }

  for (let index = 1; index < firstStageIndex; index += 1) {
    const info = lines[index];
    if (info.opaque) {
      if (info.opaqueStart) {
        report(
          "ROADMAP_PREAMBLE",
          "comments and code blocks are not allowed before the first stage",
          info.line,
          "Keep only empty lines between '# Roadmap' and the first '##' stage.",
        );
      }
      continue;
    }
    if (info.text === "") continue;
    if (isWhitespaceOnly(info.text)) {
      report(
        "ROADMAP_PREAMBLE",
        "whitespace-only line in the preamble",
        info.line,
        "Use an empty line or remove it.",
      );
      continue;
    }
    const heading = headingOf(info.text);
    if (heading !== null && heading.level === 1) {
      report(
        "ROADMAP_TITLE",
        "only one level-one heading ('# Roadmap') is allowed",
        info.line,
        "Remove the extra level-one heading.",
      );
      continue;
    }
    report(
      "ROADMAP_PREAMBLE",
      "unexpected content before the first stage",
      info.line,
      "Keep only empty lines between '# Roadmap' and the first '##' stage.",
    );
  }

  const blocks: StageBlock[] = [];
  for (let index = firstStageIndex; index < lines.length; index += 1) {
    const info = lines[index];
    const heading = info.opaque || info.indented ? null : headingOf(info.text);
    if (heading !== null && heading.level === 1) {
      report(
        "ROADMAP_TITLE",
        "only one level-one heading ('# Roadmap') is allowed",
        info.line,
        "Remove the extra level-one heading.",
      );
      continue;
    }
    if (heading !== null && heading.level === 2) {
      blocks.push({ heading: info, body: [] });
      continue;
    }
    if (blocks.length > 0) {
      blocks[blocks.length - 1].body.push(info);
    }
  }

  if (blocks.length === 0) {
    report(
      "ROADMAP_STAGE_MISSING",
      "a valid ROADMAP must contain at least one stage",
      1,
      "Add a '## <ID> — <Title>' stage with Status, Outcome and Exit criteria.",
    );
  }

  const stages: RoadmapStage[] = [];
  const seenIds = new Set<string>();
  const statusSequence: { status: RoadmapStatus; line: number }[] = [];

  for (const block of blocks) {
    const headingLine = block.heading.line;
    const headingMatch = STAGE_HEADING.exec(block.heading.text);
    if (headingMatch === null) {
      report(
        "ROADMAP_STAGE_HEADING",
        "stage heading must match '## <ID> — <Title>'",
        headingLine,
        "Use an ID starting with a letter ([A-Za-z][A-Za-z0-9_-]*) and a non-empty title after ' — '.",
      );
      continue;
    }
    const [, id, rawTitle] = headingMatch;
    const title = rawTitle.trim();
    if (title === "") {
      report(
        "ROADMAP_STAGE_HEADING",
        "stage title is empty",
        headingLine,
        "Add a title after the em dash.",
      );
      continue;
    }
    if (id.toLowerCase() === "complete") {
      report(
        "ROADMAP_STAGE_HEADING",
        `'${id}' is reserved for the terminal BACKLOG sentinel and is not a stage ID`,
        headingLine,
        "Use a different stage ID.",
      );
      continue;
    }
    if (seenIds.has(id)) {
      report(
        "ROADMAP_STAGE_DUPLICATE",
        `duplicate stage ID '${id}'`,
        headingLine,
        "Keep exactly one stage per ID.",
      );
      continue;
    }
    seenIds.add(id);

    let status: RoadmapStatus | null = null;
    let statusSeen = false;
    let outcome: string | null = null;
    let outcomeSeen = false;
    let markerSeen = false;
    let markerLine: number | null = null;
    const exitCriteria: string[] = [];

    for (const info of block.body) {
      if (info.opaque) {
        if (info.opaqueStart) {
          report(
            "ROADMAP_STAGE_CONTENT",
            "comments and code blocks are not allowed in stage metadata",
            info.line,
            "Use only Status, Outcome and Exit criteria fields.",
          );
        }
        continue;
      }
      if (info.text === "") continue;
      if (isWhitespaceOnly(info.text)) {
        report(
          "ROADMAP_STAGE_CONTENT",
          "whitespace-only line in stage metadata",
          info.line,
          "Use an empty line or remove it.",
        );
        continue;
      }
      if (info.indented) {
        report(
          "ROADMAP_STAGE_CONTENT",
          "indented code is not allowed in stage metadata",
          info.line,
          "Remove the indentation.",
        );
        continue;
      }
      const heading = headingOf(info.text);
      if (heading !== null) {
        if (heading.level === 1) {
          report(
            "ROADMAP_TITLE",
            "only one level-one heading ('# Roadmap') is allowed",
            info.line,
            "Remove the extra level-one heading.",
          );
        } else {
          report(
            "ROADMAP_STAGE_CONTENT",
            "headings are not allowed in stage metadata",
            info.line,
            "Use only Status, Outcome and Exit criteria fields.",
          );
        }
        continue;
      }

      const statusMatch = STATUS_LINE.exec(info.text);
      if (statusMatch !== null) {
        if (statusSeen) {
          report(
            "ROADMAP_METADATA_DUPLICATE",
            "duplicate 'Status:' field",
            info.line,
            "Keep exactly one Status line per stage.",
          );
          continue;
        }
        if (outcomeSeen || markerSeen) {
          report(
            "ROADMAP_METADATA_ORDER",
            "'Status:' must come first in a stage",
            info.line,
            "Order the stage as Status, Outcome, Exit criteria, bullets.",
          );
          continue;
        }
        statusSeen = true;
        const value = statusMatch[1];
        if (!isRoadmapStatus(value)) {
          report(
            "ROADMAP_METADATA_INVALID",
            `'Status:' value '${value}' is not one of planned, in-progress, done`,
            info.line,
            "Use planned, in-progress or done.",
          );
        } else {
          status = value;
          statusSequence.push({ status: value, line: headingLine });
        }
        continue;
      }

      const outcomeMatch = OUTCOME_LINE.exec(info.text);
      if (outcomeMatch !== null) {
        if (outcomeSeen) {
          report(
            "ROADMAP_METADATA_DUPLICATE",
            "duplicate 'Outcome:' field",
            info.line,
            "Keep exactly one Outcome line per stage.",
          );
          continue;
        }
        if (!statusSeen || markerSeen) {
          report(
            "ROADMAP_METADATA_ORDER",
            "'Outcome:' must come after 'Status:' and before 'Exit criteria:'",
            info.line,
            "Order the stage as Status, Outcome, Exit criteria, bullets.",
          );
          continue;
        }
        outcomeSeen = true;
        const value = outcomeMatch[1];
        if (value.trim() === "") {
          report(
            "ROADMAP_METADATA_INVALID",
            "'Outcome:' must describe a non-empty outcome",
            info.line,
            "Describe the concrete user or product outcome.",
          );
        } else {
          outcome = value;
        }
        continue;
      }

      if (info.text === EXIT_MARKER) {
        if (markerSeen) {
          report(
            "ROADMAP_METADATA_DUPLICATE",
            "duplicate 'Exit criteria:' marker",
            info.line,
            "Keep exactly one marker per stage.",
          );
          continue;
        }
        if (!outcomeSeen) {
          report(
            "ROADMAP_METADATA_ORDER",
            "'Exit criteria:' must come after 'Outcome:'",
            info.line,
            "Order the stage as Status, Outcome, Exit criteria, bullets.",
          );
          continue;
        }
        markerSeen = true;
        markerLine = info.line;
        continue;
      }

      if (info.text === "-" || info.text.startsWith("- ")) {
        if (!markerSeen) {
          report(
            "ROADMAP_METADATA_ORDER",
            "exit-criteria bullets must follow the 'Exit criteria:' marker",
            info.line,
            "Add the marker before the bullets.",
          );
          continue;
        }
        const body = info.text === "-" ? "" : info.text.slice(2);
        if (body.trim() === "") {
          report(
            "ROADMAP_EXIT_CRITERIA",
            "empty exit-criteria bullet",
            info.line,
            "Add content after '- '.",
          );
          continue;
        }
        if (body.trim() === "None.") {
          report(
            "ROADMAP_EXIT_CRITERIA",
            "'- None.' is not valid for Exit criteria",
            info.line,
            "Describe an observable result.",
          );
          continue;
        }
        exitCriteria.push(body);
        continue;
      }

      const keyLike = KEY_LIKE.exec(info.text);
      if (keyLike !== null) {
        report(
          "ROADMAP_METADATA_INVALID",
          `'${keyLike[1]}' must be written as '${keyLike[1]}: <value>'`,
          info.line,
          "Use exactly one ASCII space after the colon.",
        );
        continue;
      }

      report(
        "ROADMAP_STAGE_CONTENT",
        "unexpected content in stage metadata",
        info.line,
        "Use only Status, Outcome and Exit criteria fields.",
      );
    }

    if (!statusSeen) {
      report(
        "ROADMAP_METADATA_MISSING",
        "missing required 'Status:' field",
        headingLine,
        "Add one 'Status: planned|in-progress|done' line.",
      );
    }
    if (!outcomeSeen) {
      report(
        "ROADMAP_METADATA_MISSING",
        "missing required 'Outcome:' field",
        headingLine,
        "Add one 'Outcome: <non-empty text>' line.",
      );
    }
    if (!markerSeen) {
      report(
        "ROADMAP_METADATA_MISSING",
        "missing required 'Exit criteria:' marker",
        headingLine,
        "Add 'Exit criteria:' followed by at least one '- ' bullet.",
      );
    } else if (exitCriteria.length === 0) {
      report(
        "ROADMAP_EXIT_CRITERIA",
        "'Exit criteria:' requires at least one non-empty bullet",
        markerLine,
        "Add a '- <observable result>' item.",
      );
    }

    if (status !== null && outcome !== null && markerSeen && exitCriteria.length > 0) {
      stages.push({ id, title, status, outcome, exitCriteria, line: headingLine });
    }
  }

  let lastRank = -1;
  let inProgressCount = 0;
  for (const entry of statusSequence) {
    const rank = STAGE_RANK[entry.status];
    if (entry.status === "in-progress") inProgressCount += 1;
    if (rank < lastRank || inProgressCount > 1) {
      report(
        "ROADMAP_STAGE_ORDER",
        "stage order must be done stages, then at most one in-progress stage, then planned stages",
        entry.line,
        "Reorder the stages; backward activation is not allowed.",
      );
    }
    lastRank = Math.max(lastRank, rank);
  }

  const hasErrors = diagnostics.some((diagnostic) => diagnostic.severity === "error");
  return {
    roadmap: hasErrors ? null : { stages },
    diagnostics: [...diagnostics].sort(compareDocumentDiagnostics),
  };
}
