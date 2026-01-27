import type { Diagnostic, DiagnosticSeverity } from "../diagnostics.js";
import { scanWorkflowMarkdown } from "../lexical-scanner.js";

export const PLAN_STATUSES = ["draft", "approved", "in-progress"] as const;

export type PlanStatus = (typeof PLAN_STATUSES)[number];

export type PlanDocumentVariant = "active" | "archived";

export type PlanDocumentStatus = PlanStatus | "done";

export const PLAN_DIAGNOSTIC_CODES = [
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
] as const;

export type PlanDiagnosticCode = (typeof PLAN_DIAGNOSTIC_CODES)[number];

export const PLAN_SECTION_NAMES = [
  "Context",
  "Goal",
  "Approach",
  "Alternatives Considered",
  "Acceptance Criteria",
  "Scope",
  "Steps",
  "Verification",
  "Definition of Done",
  "Assumptions",
  "Risks",
  "Open questions",
] as const;

export type PlanSectionName = (typeof PLAN_SECTION_NAMES)[number];

export interface PlanMetadata {
  /** Exact source text of the `Task:` value, e.g. `T-008`. */
  task: string;
  status: PlanStatus;
  /** Exact source text; only present for `approved`/`in-progress`. */
  approvedAt: string | null;
  /** Exactly 64 lowercase hexadecimal characters. */
  approvedHash: string | null;
}

export interface PlanCriterion {
  /** Criterion ID such as `AC-1`. */
  id: string;
  text: string;
  line: number;
}

export interface PlanVerification {
  command: string;
  expected: string;
  criterionChecks: ReadonlyMap<string, string>;
}

export interface ParsedPlan {
  metadata: PlanMetadata;
  sections: readonly { name: PlanSectionName; line: number }[];
  criteria: readonly PlanCriterion[];
  scope: { in: string; out: string } | null;
  steps: readonly string[];
  verification: PlanVerification | null;
  openQuestions: readonly string[];
}

export interface PlanDocumentMetadata {
  task: string;
  status: PlanDocumentStatus;
  approvedAt: string | null;
  approvedHash: string | null;
  completedAt: string | null;
}

export interface PlanMetadataLines {
  task: number | null;
  approvedAt: number | null;
  approvedHash: number | null;
  completedAt: number | null;
}

export interface ParsedPlanDocument {
  metadata: PlanDocumentMetadata;
  metadataLines: PlanMetadataLines;
  sections: readonly { name: PlanSectionName; line: number }[];
  criteria: readonly PlanCriterion[];
  scope: { in: string; out: string } | null;
  steps: readonly string[];
  verification: PlanVerification | null;
  openQuestions: readonly string[];
}

export interface PlanParseOptions {
  /** Project-relative document path attached to every diagnostic. */
  path?: string | null;
}

export interface PlanParseResult {
  /** Present only when no error-severity diagnostic was emitted. */
  plan: ParsedPlan | null;
  /** Deterministic order: source line, then code (spec §7.3/§7.5). */
  diagnostics: Diagnostic[];
}

export interface PlanDocumentParseResult {
  /** Present only when no error-severity diagnostic was emitted. */
  document: ParsedPlanDocument | null;
  diagnostics: Diagnostic[];
}

type Reporter = (
  code: PlanDiagnosticCode,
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

interface SectionBlock {
  name: string;
  line: number;
  body: LineInfo[];
}

interface Heading {
  level: number;
  title: string;
}

const METADATA_KEYS = ["Task", "Status", "ApprovedAt", "ApprovedHash", "CompletedAt"] as const;

const METADATA_LINE = /^(Task|Status|ApprovedAt|ApprovedHash|CompletedAt): (.*)$/;

const KEY_LIKE = /^([A-Za-z][A-Za-z0-9]*):/;

const TASK_ID = /^[A-Za-z][A-Za-z0-9_-]*$/;

const APPROVAL_HASH = /^[0-9a-f]{64}$/;

const TIMESTAMP =
  /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:[Zz]|([+-])(\d{2}):(\d{2}))$/;

const SECTION_ORDER = new Map<PlanSectionName, number>(
  PLAN_SECTION_NAMES.map((name, index) => [name, index]),
);

const REQUIRED_SECTIONS: readonly PlanSectionName[] = PLAN_SECTION_NAMES.filter(
  (name) => name !== "Alternatives Considered",
);

const PLACEHOLDERS = new Set([
  "tbd",
  "todo",
  "fixme",
  "<...>",
  "<tbd>",
  "[todo]",
  "[tbd]",
  "{{placeholder}}",
]);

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

function isPlanStatus(value: string): value is PlanStatus {
  return (PLAN_STATUSES as readonly string[]).includes(value);
}

function isPlanSectionName(value: string): value is PlanSectionName {
  return (PLAN_SECTION_NAMES as readonly string[]).includes(value);
}

function isWhitespaceOnly(text: string): boolean {
  return text.length > 0 && text.trim() === "";
}

function isPlaceholder(value: string): boolean {
  const trimmed = value.trim();
  if (PLACEHOLDERS.has(trimmed.toLowerCase())) return true;
  return /^<[A-Z][A-Z0-9 _-]*>$/.test(trimmed);
}

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function daysInMonth(year: number, month: number): number {
  const lengths = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (month === 2 && isLeapYear(year)) return 29;
  return lengths[month - 1];
}

function isValidTimestamp(value: string): boolean {
  const match = TIMESTAMP.exec(value);
  if (match === null) return false;
  const [, year, month, day, hour, minute, second, , offsetHour, offsetMinute] = match;
  const monthNumber = Number(month);
  if (monthNumber < 1 || monthNumber > 12) return false;
  if (Number(day) < 1 || Number(day) > daysInMonth(Number(year), monthNumber)) return false;
  if (Number(hour) > 23 || Number(minute) > 59 || Number(second) > 59) return false;
  if (offsetHour !== undefined && (Number(offsetHour) > 23 || Number(offsetMinute) > 59)) {
    return false;
  }
  return true;
}

function compareDocumentDiagnostics(a: Diagnostic, b: Diagnostic): number {
  const aLine = a.line ?? Number.MAX_SAFE_INTEGER;
  const bLine = b.line ?? Number.MAX_SAFE_INTEGER;
  if (aLine !== bLine) return aLine - bLine;
  if (a.code !== b.code) return a.code < b.code ? -1 : 1;
  return 0;
}

export const PLAN_MANAGED_METADATA_KEYS = [
  "Status",
  "ApprovedAt",
  "ApprovedHash",
  "CompletedAt",
] as const;

export interface PlanPreambleMetadataScan {
  /**
   * 1-based source lines of the CLI-managed metadata that the approval hash
   * removes: `Status`, `ApprovedAt`, `ApprovedHash` and `CompletedAt`.
   */
  managedLines: readonly number[];
  /** Preamble diagnostics: BOM, malformed/duplicate/unknown metadata or stray content. */
  diagnostics: Diagnostic[];
}

interface PreambleScan {
  lines: LineInfo[];
  firstSectionIndex: number;
  metadata: Map<string, { value: string; line: number }>;
  diagnostics: Diagnostic[];
}

function scanPreamble(input: string, path: string | null): PreambleScan {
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
      "PLAN_BOM",
      "document starts with a byte-order mark",
      1,
      "Save the file as UTF-8 without a BOM.",
    );
    return { lines: [], firstSectionIndex: 0, metadata: new Map(), diagnostics };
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

  let firstSectionIndex = lines.length;
  for (let index = 0; index < lines.length; index += 1) {
    const info = lines[index];
    if (info.opaque || info.indented) continue;
    const heading = headingOf(info.text);
    if (heading !== null && heading.level === 2) {
      firstSectionIndex = index;
      break;
    }
  }

  const metadata = new Map<string, { value: string; line: number }>();
  for (let index = 1; index < firstSectionIndex; index += 1) {
    const info = lines[index];
    if (info.opaque) {
      if (info.opaqueStart) {
        report(
          "PLAN_PREAMBLE",
          "comments and code blocks are not allowed before the first section",
          info.line,
          "Keep only empty lines and metadata between '# Plan' and the first '##' section.",
        );
      }
      continue;
    }
    if (info.text === "") continue;
    if (isWhitespaceOnly(info.text)) {
      report(
        "PLAN_PREAMBLE",
        "whitespace-only line in the preamble",
        info.line,
        "Use an empty line or remove it.",
      );
      continue;
    }
    const heading = headingOf(info.text);
    if (heading !== null && heading.level === 1) {
      report(
        "PLAN_TITLE",
        "only one level-one heading ('# Plan') is allowed",
        info.line,
        "Remove the extra level-one heading.",
      );
      continue;
    }
    const metadataMatch = METADATA_LINE.exec(info.text);
    if (metadataMatch !== null) {
      const key = metadataMatch[1];
      const value = metadataMatch[2];
      if (metadata.has(key)) {
        report(
          "PLAN_METADATA_DUPLICATE",
          `duplicate metadata key '${key}'`,
          info.line,
          `Keep exactly one '${key}:' line.`,
        );
      } else {
        metadata.set(key, { value, line: info.line });
      }
      continue;
    }
    const keyLike = KEY_LIKE.exec(info.text);
    if (keyLike !== null) {
      const key = keyLike[1];
      if ((METADATA_KEYS as readonly string[]).includes(key)) {
        report(
          "PLAN_METADATA_INVALID",
          `metadata line '${key}' must be written '${key}: <value>'`,
          info.line,
          "Use exactly one ASCII space after the colon.",
        );
      } else {
        report(
          "PLAN_METADATA_UNKNOWN",
          `unknown metadata key '${key}'`,
          info.line,
          "Remove the key or use Task, Status, ApprovedAt, ApprovedHash or CompletedAt.",
        );
      }
      continue;
    }
    report(
      "PLAN_PREAMBLE",
      "unexpected content before the first section",
      info.line,
      "Keep only empty lines and metadata between '# Plan' and the first '##' section.",
    );
  }

  return { lines, firstSectionIndex, metadata, diagnostics };
}

/**
 * Scans the top-level preamble of a PLAN document the same way the PLAN parser
 * does and returns the CLI-managed metadata lines an approval hash must remove.
 * Metadata inside fenced code, inline code, HTML comments or after the first
 * level-two section is never reported.
 */
export function scanPlanPreambleMetadata(
  input: string,
  options: PlanParseOptions = {},
): PlanPreambleMetadataScan {
  const preamble = scanPreamble(input, options.path ?? null);
  const managedLines = [...preamble.metadata.entries()]
    .filter(([key]) => (PLAN_MANAGED_METADATA_KEYS as readonly string[]).includes(key))
    .map(([, entry]) => entry.line)
    .sort((a, b) => a - b);
  return {
    managedLines,
    diagnostics: [...preamble.diagnostics].sort(compareDocumentDiagnostics),
  };
}

/**
 * Shared PLAN grammar engine for active and archived documents (spec §7.3).
 *
 * The parser is pure and line-oriented: it never reads files or throws on
 * malformed input. The shared four-state lexical scanner decides which lines
 * are opaque (fenced code, inline code, HTML comments), and diagnostics keep
 * source line numbers. One-document diagnostics are ordered by line, then code.
 */
export function parsePlanDocument(
  input: string,
  variant: PlanDocumentVariant,
  options: PlanParseOptions = {},
): PlanDocumentParseResult {
  const path = options.path ?? null;
  const preamble = scanPreamble(input, path);
  const diagnostics = preamble.diagnostics;
  if (diagnostics.some((diagnostic) => diagnostic.code === "PLAN_BOM")) {
    return { document: null, diagnostics };
  }
  const { lines, firstSectionIndex, metadata } = preamble;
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

  const first = lines[0];
  if (
    first === undefined ||
    first.opaque ||
    first.indented ||
    first.text !== "# Plan"
  ) {
    report(
      "PLAN_TITLE",
      "document must begin with exactly one '# Plan' title heading",
      1,
      "Put '# Plan' on the first line; no other level-one headings are allowed.",
    );
  }

  const taskEntry = metadata.get("Task");
  const statusEntry = metadata.get("Status");
  const approvedAtEntry = metadata.get("ApprovedAt");
  const approvedHashEntry = metadata.get("ApprovedHash");
  const completedAtEntry = metadata.get("CompletedAt");

  if (taskEntry === undefined) {
    report("PLAN_METADATA_MISSING", "missing required 'Task: <ID>' metadata", 1, "Add one 'Task:' line.");
  } else if (isPlaceholder(taskEntry.value)) {
    report("PLAN_PLACEHOLDER", "'Task:' is still a placeholder", taskEntry.line, "Use the real task ID.");
  } else if (!TASK_ID.test(taskEntry.value)) {
    report(
      "PLAN_METADATA_INVALID",
      `'Task:' value '${taskEntry.value}' is not a valid task ID`,
      taskEntry.line,
      "Use a value like 'T-001'.",
    );
  }

  if (statusEntry === undefined) {
    report("PLAN_METADATA_MISSING", "missing required 'Status:' metadata", 1, "Add one 'Status:' line.");
  } else if (isPlaceholder(statusEntry.value)) {
    report(
      "PLAN_PLACEHOLDER",
      "'Status:' is still a placeholder",
      statusEntry.line,
      variant === "archived" ? "Use done." : "Use draft, approved or in-progress.",
    );
  } else if (variant === "archived") {
    if (statusEntry.value !== "done") {
      report(
        "PLAN_METADATA_INVALID",
        `'Status:' value '${statusEntry.value}' is not 'done'`,
        statusEntry.line,
        "Use 'Status: done' for an archived PLAN.",
      );
    }
  } else if (!isPlanStatus(statusEntry.value)) {
    report(
      "PLAN_METADATA_INVALID",
      `'Status:' value '${statusEntry.value}' is not one of draft, approved, in-progress`,
      statusEntry.line,
      "Use draft, approved or in-progress for an active PLAN.",
    );
  }

  if (variant === "active") {
    if (completedAtEntry !== undefined) {
      report(
        "PLAN_METADATA_STATE",
        "'CompletedAt:' is forbidden in an active PLAN",
        completedAtEntry.line,
        "Remove it; it belongs to an archived PLAN only.",
      );
    }
  } else if (completedAtEntry !== undefined) {
    if (isPlaceholder(completedAtEntry.value)) {
      report(
        "PLAN_PLACEHOLDER",
        "'CompletedAt:' is still a placeholder",
        completedAtEntry.line,
        "Use the real archive timestamp.",
      );
    } else if (!isValidTimestamp(completedAtEntry.value)) {
      report(
        "PLAN_METADATA_INVALID",
        `'CompletedAt:' value '${completedAtEntry.value}' is not an RFC 3339 date-time with timezone`,
        completedAtEntry.line,
        "Use a value like '2026-12-18T10:00:00Z'.",
      );
    }
  }

  if (approvedAtEntry !== undefined) {
    if (isPlaceholder(approvedAtEntry.value)) {
      report("PLAN_PLACEHOLDER", "'ApprovedAt:' is still a placeholder", approvedAtEntry.line, "Use the real timestamp.");
    } else if (!isValidTimestamp(approvedAtEntry.value)) {
      report(
        "PLAN_METADATA_INVALID",
        `'ApprovedAt:' value '${approvedAtEntry.value}' is not an RFC 3339 date-time with timezone`,
        approvedAtEntry.line,
        "Use a value like '2026-12-18T10:00:00Z'.",
      );
    }
  }

  if (approvedHashEntry !== undefined) {
    if (isPlaceholder(approvedHashEntry.value)) {
      report("PLAN_PLACEHOLDER", "'ApprovedHash:' is still a placeholder", approvedHashEntry.line, "Use the real hash.");
    } else if (!APPROVAL_HASH.test(approvedHashEntry.value)) {
      report(
        "PLAN_METADATA_INVALID",
        "'ApprovedHash:' must be exactly 64 lowercase hexadecimal characters",
        approvedHashEntry.line,
        "Copy the hash produced by plan approval.",
      );
    }
  }

  const status: PlanDocumentStatus | null =
    variant === "archived"
      ? statusEntry?.value === "done"
        ? "done"
        : null
      : statusEntry !== undefined && isPlanStatus(statusEntry.value)
        ? statusEntry.value
        : null;
  if (variant === "archived") {
    for (const [key, entry] of [
      ["ApprovedAt", approvedAtEntry],
      ["ApprovedHash", approvedHashEntry],
      ["CompletedAt", completedAtEntry],
    ] as const) {
      if (entry === undefined) {
        report(
          "PLAN_METADATA_STATE",
          `'${key}:' is required for an archived PLAN`,
          1,
          "Restore the completed archived PLAN metadata.",
        );
      }
    }
  } else if (status === "draft") {
    for (const [key, entry] of [
      ["ApprovedAt", approvedAtEntry],
      ["ApprovedHash", approvedHashEntry],
    ] as const) {
      if (entry !== undefined) {
        report(
          "PLAN_METADATA_STATE",
          `'${key}:' is forbidden while 'Status: draft'`,
          entry.line,
          "Remove it, or approve the plan through the CLI.",
        );
      }
    }
  } else if (status === "approved" || status === "in-progress") {
    if (approvedAtEntry === undefined) {
      report("PLAN_METADATA_STATE", `'ApprovedAt:' is required for 'Status: ${status}'`, 1, "Approve the plan through the CLI.");
    }
    if (approvedHashEntry === undefined) {
      report("PLAN_METADATA_STATE", `'ApprovedHash:' is required for 'Status: ${status}'`, 1, "Approve the plan through the CLI.");
    }
  }

  const blocks: SectionBlock[] = [];
  for (let index = firstSectionIndex; index < lines.length; index += 1) {
    const info = lines[index];
    const heading = info.opaque || info.indented ? null : headingOf(info.text);
    if (heading !== null && heading.level === 1) {
      report(
        "PLAN_TITLE",
        "only one level-one heading ('# Plan') is allowed",
        info.line,
        "Remove the extra level-one heading.",
      );
      continue;
    }
    if (heading !== null && heading.level === 2) {
      blocks.push({ name: heading.title, line: info.line, body: [] });
      continue;
    }
    if (blocks.length > 0) {
      blocks[blocks.length - 1].body.push(info);
    }
  }

  const seen = new Map<PlanSectionName, SectionBlock>();
  const ordered: SectionBlock[] = [];
  let lastOrder = -1;
  for (const block of blocks) {
    if (!isPlanSectionName(block.name)) {
      report(
        "PLAN_SECTION_UNKNOWN",
        `unknown section '## ${block.name}'`,
        block.line,
        "Use only the sections defined by the PLAN grammar.",
      );
      continue;
    }
    if (seen.has(block.name)) {
      report(
        "PLAN_SECTION_DUPLICATE",
        `duplicate section '## ${block.name}'`,
        block.line,
        "Keep exactly one occurrence of each section.",
      );
      continue;
    }
    const order = SECTION_ORDER.get(block.name) ?? 0;
    if (order < lastOrder) {
      report(
        "PLAN_SECTION_ORDER",
        `section '## ${block.name}' is out of order`,
        block.line,
        "Use the canonical PLAN section order.",
      );
    }
    lastOrder = Math.max(lastOrder, order);
    seen.set(block.name, block);
    ordered.push(block);
  }

  for (const name of REQUIRED_SECTIONS) {
    if (!seen.has(name)) {
      report(
        "PLAN_SECTION_MISSING",
        `missing required section '## ${name}'`,
        1,
        "Add the section in canonical order.",
      );
    }
  }

  const criteria: PlanCriterion[] = [];
  let scope: ParsedPlan["scope"] = null;
  let steps: string[] = [];
  let verification: PlanVerification | null = null;
  let openQuestions: string[] = [];

  const checkPlaceholder = (value: string, line: number): void => {
    if (isPlaceholder(value)) {
      report("PLAN_PLACEHOLDER", "value is still a placeholder", line, "Replace it with the real value.");
    }
  };

  const eachContentLine = (block: SectionBlock, handler: (text: string, line: number) => void): void => {
    for (const info of block.body) {
      if (info.opaque || info.text === "") continue;
      if (isWhitespaceOnly(info.text)) {
        report(
          "PLAN_SECTION_CONTENT",
          `whitespace-only line in '## ${block.name}'`,
          info.line,
          "Use an empty line or remove it.",
        );
        continue;
      }
      if (headingOf(info.text) !== null) {
        report(
          "PLAN_SECTION_CONTENT",
          `headings are not allowed in '## ${block.name}'`,
          info.line,
          "Remove the heading; only bullet items are allowed here.",
        );
        continue;
      }
      handler(info.text, info.line);
    }
  };

  const validateProse = (
    block: SectionBlock,
    allowBullets: boolean,
    checkPlaceholders: boolean,
  ): void => {
    let hasContent = false;
    for (const info of block.body) {
      if (info.opaque || info.text === "") continue;
      if (isWhitespaceOnly(info.text)) {
        report(
          "PLAN_SECTION_CONTENT",
          `whitespace-only line in '## ${block.name}'`,
          info.line,
          "Use an empty line or remove it.",
        );
        continue;
      }
      const heading = headingOf(info.text);
      if (heading !== null && heading.level >= 3) {
        if (heading.level <= 4 && heading.title.trim() !== "") continue;
        report(
          "PLAN_SECTION_CONTENT",
          `unsupported heading in '## ${block.name}'`,
          info.line,
          "Only non-empty level-three/four headings are allowed in prose sections.",
        );
        continue;
      }
      if (info.text.startsWith("- ")) {
        if (!allowBullets) {
          report(
            "PLAN_SECTION_CONTENT",
            `bullet items are not allowed in '## ${block.name}'`,
            info.line,
            "Write prose instead.",
          );
          continue;
        }
        const body = info.text.slice(2);
        if (body.trim() === "") {
          report("PLAN_SECTION_CONTENT", "empty bullet item", info.line, "Add content after '- '.");
          continue;
        }
        checkPlaceholder(body, info.line);
        hasContent = true;
        continue;
      }
      if (/^\d+\.(?: |$)/.test(info.text)) {
        report(
          "PLAN_SECTION_CONTENT",
          `numbered items are not allowed in '## ${block.name}'`,
          info.line,
          "Use prose or '- ' bullets.",
        );
        continue;
      }
      if (checkPlaceholders) checkPlaceholder(info.text, info.line);
      hasContent = true;
    }
    if (!hasContent) {
      report(
        "PLAN_SECTION_CONTENT",
        `'## ${block.name}' must contain at least one non-empty paragraph or bullet`,
        block.line,
        "Add the required content.",
      );
    }
  };

  const validateBulletList = (block: SectionBlock): void => {
    let count = 0;
    eachContentLine(block, (text, line) => {
      const match = /^- (.*)$/.exec(text);
      if (match === null) {
        report("PLAN_SECTION_CONTENT", "only '- ' bullet items are allowed", line, "Convert the line to a bullet.");
        return;
      }
      if (match[1].trim() === "") {
        report("PLAN_SECTION_CONTENT", "empty bullet item", line, "Add content after '- '.");
        return;
      }
      checkPlaceholder(match[1], line);
      count += 1;
    });
    if (count === 0) {
      report(
        "PLAN_SECTION_CONTENT",
        `'## ${block.name}' requires at least one bullet`,
        block.line,
        "Add a non-empty bullet item.",
      );
    }
  };

  const parseCriteria = (block: SectionBlock): void => {
    const ids = new Set<string>();
    eachContentLine(block, (text, line) => {
      const match = /^- \[AC-([1-9]\d*)\] (.+)$/.exec(text);
      if (match === null) {
        report(
          "PLAN_CRITERION_INVALID",
          "criterion must match '- [AC-<n>] <observable condition>'",
          line,
          "Use a positive integer without leading zeros and a non-empty condition.",
        );
        return;
      }
      const id = `AC-${match[1]}`;
      const body = match[2];
      if (body.trim() === "") {
        report("PLAN_CRITERION_INVALID", "criterion condition is empty", line, "Describe the observable condition.");
        return;
      }
      if (ids.has(id)) {
        report("PLAN_CRITERION_DUPLICATE", `duplicate criterion '${id}'`, line, "Keep one item per criterion ID.");
        return;
      }
      checkPlaceholder(body, line);
      ids.add(id);
      criteria.push({ id, text: body, line });
    });
    if (criteria.length === 0) {
      report(
        "PLAN_CRITERION_INVALID",
        "'## Acceptance Criteria' requires at least one criterion",
        block.line,
        "Add '- [AC-1] <observable condition>'.",
      );
    }
  };

  const parseScope = (block: SectionBlock): void => {
    let scopeIn: string | null = null;
    let scopeOut: string | null = null;
    eachContentLine(block, (text, line) => {
      const match = /^- (In|Out): (.+)$/.exec(text);
      if (match === null) {
        report("PLAN_SCOPE_INVALID", "scope items must match '- In: <text>' or '- Out: <text>'", line, "Fix the item.");
        return;
      }
      const label = match[1];
      const body = match[2];
      if (body.trim() === "") {
        report("PLAN_SCOPE_INVALID", "scope text is empty", line, "Describe what is in or out.");
        return;
      }
      checkPlaceholder(body, line);
      if (label === "In") {
        if (scopeIn !== null) {
          report("PLAN_SCOPE_INVALID", "duplicate '- In:' item", line, "Keep exactly one.");
          return;
        }
        scopeIn = body;
      } else {
        if (scopeOut !== null) {
          report("PLAN_SCOPE_INVALID", "duplicate '- Out:' item", line, "Keep exactly one.");
          return;
        }
        scopeOut = body;
      }
    });
    if (scopeIn === null || scopeOut === null) {
      report(
        "PLAN_SCOPE_INVALID",
        "'## Scope' requires exactly one '- In:' and one '- Out:' item",
        block.line,
        "Add the missing item.",
      );
      scope = null;
      return;
    }
    scope = { in: scopeIn, out: scopeOut };
  };

  const parseSteps = (block: SectionBlock): void => {
    let expected = 1;
    const parsed: string[] = [];
    eachContentLine(block, (text, line) => {
      const match = /^(\d+)\. (.+)$/.exec(text);
      if (match === null) {
        report("PLAN_STEPS_INVALID", "step must match '<n>. <body>'", line, "Use an ordered list starting at '1.'.");
        return;
      }
      const number = Number(match[1]);
      const body = match[2];
      if (number !== expected) {
        report(
          "PLAN_STEPS_INVALID",
          `expected step ${expected}, found ${number}`,
          line,
          "Number the steps 1, 2, 3… without gaps.",
        );
      }
      expected = number + 1;
      if (body.trim() === "") {
        report("PLAN_STEPS_INVALID", "step body is empty", line, "Describe the step.");
        return;
      }
      checkPlaceholder(body, line);
      parsed.push(body);
    });
    if (parsed.length === 0) {
      report(
        "PLAN_STEPS_INVALID",
        "'## Steps' requires at least one numbered step",
        block.line,
        "Add '1. <step>'.",
      );
    }
    steps = parsed;
  };

  const parseVerification = (block: SectionBlock): void => {
    const known = new Set(criteria.map((criterion) => criterion.id));
    const checks = new Map<string, string>();
    let command: string | null = null;
    let expected: string | null = null;
    let markerSeen = false;

    eachContentLine(block, (text, line) => {
      if (!markerSeen) {
        if (command === null) {
          const match = /^Command: (.+)$/.exec(text);
          if (match !== null && match[1].trim() !== "") {
            checkPlaceholder(match[1], line);
            command = match[1];
            return;
          }
          report("PLAN_VERIFICATION_INVALID", "expected 'Command: <command>' first", line, "Add the Command line.");
          return;
        }
        if (expected === null) {
          const match = /^Expected: (.+)$/.exec(text);
          if (match !== null && match[1].trim() !== "") {
            checkPlaceholder(match[1], line);
            expected = match[1];
            return;
          }
          report("PLAN_VERIFICATION_INVALID", "expected 'Expected: <result>' second", line, "Add the Expected line.");
          return;
        }
        if (text === "Criterion checks:") {
          markerSeen = true;
          return;
        }
        report(
          "PLAN_VERIFICATION_INVALID",
          "expected 'Criterion checks:' after 'Expected:'",
          line,
          "Keep Command, Expected and Criterion checks in this order.",
        );
        return;
      }

      const match = /^- (AC-[1-9]\d*): (.+)$/.exec(text);
      if (match === null) {
        report(
          "PLAN_VERIFICATION_INVALID",
          "expected a '- AC-<n>: <evidence>' mapping bullet",
          line,
          "Map every criterion exactly once.",
        );
        return;
      }
      const id = match[1];
      const evidence = match[2];
      if (evidence.trim() === "") {
        report("PLAN_VERIFICATION_INVALID", "evidence text is empty", line, "Describe the evidence.");
        return;
      }
      if (!known.has(id)) {
        report(
          "PLAN_VERIFICATION_CRITERION_UNKNOWN",
          `'${id}' is not declared in '## Acceptance Criteria'`,
          line,
          "Map only declared criteria.",
        );
        return;
      }
      if (checks.has(id)) {
        report(
          "PLAN_VERIFICATION_CRITERION_DUPLICATE",
          `duplicate evidence mapping for '${id}'`,
          line,
          "Keep exactly one mapping per criterion.",
        );
        return;
      }
      checkPlaceholder(evidence, line);
      checks.set(id, evidence);
    });

    if (command === null || expected === null || !markerSeen) {
      report(
        "PLAN_VERIFICATION_INVALID",
        "'Command:', 'Expected:' and 'Criterion checks:' are required in this order",
        block.line,
        "Complete the Verification section.",
      );
    }
    for (const criterion of criteria) {
      if (!checks.has(criterion.id)) {
        report(
          "PLAN_VERIFICATION_CRITERION_MISSING",
          `no evidence mapping for '${criterion.id}'`,
          block.line,
          "Add '- AC-<n>: <evidence>' for every criterion.",
        );
      }
    }
    verification = command !== null && expected !== null ? { command, expected, criterionChecks: checks } : null;
  };

  const parseNoneable = (block: SectionBlock, allowEmpty: boolean): string[] => {
    const items: string[] = [];
    let none = false;
    eachContentLine(block, (text, line) => {
      const match = /^- (.*)$/.exec(text);
      if (match === null) {
        report("PLAN_SECTION_CONTENT", "only '- ' bullet items are allowed", line, "Convert the line to a bullet.");
        return;
      }
      const body = match[1];
      if (body.trim() === "") {
        report("PLAN_SECTION_CONTENT", "empty bullet item", line, "Add content after '- '.");
        return;
      }
      if (body === "None.") {
        none = true;
        return;
      }
      checkPlaceholder(body, line);
      items.push(body);
    });
    if (none && items.length > 0) {
      report(
        "PLAN_SECTION_CONTENT",
        "'- None.' cannot be combined with other bullets",
        block.line,
        "Keep '- None.' alone or remove it.",
      );
    }
    if (!allowEmpty && !none && items.length === 0) {
      report(
        "PLAN_SECTION_CONTENT",
        `'## ${block.name}' requires at least one bullet or '- None.'`,
        block.line,
        "Add a bullet item.",
      );
    }
    return items;
  };

  const parseOpenQuestions = (block: SectionBlock): void => {
    const questions = parseNoneable(block, true);
    if (questions.length > 0) {
      const blocking = variant === "archived" || status === "approved" || status === "in-progress";
      report(
        "PLAN_OPEN_QUESTIONS",
        "open questions must be resolved before approval",
        block.line,
        "Resolve each question and record the answer in the appropriate section.",
        blocking ? "error" : "warning",
      );
    }
    openQuestions = questions;
  };

  for (const block of ordered) {
    switch (block.name) {
      case "Context":
      case "Approach":
        validateProse(block, true, false);
        break;
      case "Goal":
        validateProse(block, false, true);
        break;
      case "Alternatives Considered":
      case "Definition of Done":
        validateBulletList(block);
        break;
      case "Acceptance Criteria":
        parseCriteria(block);
        break;
      case "Scope":
        parseScope(block);
        break;
      case "Steps":
        parseSteps(block);
        break;
      case "Verification":
        parseVerification(block);
        break;
      case "Assumptions":
      case "Risks":
        parseNoneable(block, false);
        break;
      case "Open questions":
        parseOpenQuestions(block);
        break;
    }
  }

  const document: ParsedPlanDocument = {
    metadata: {
      task: taskEntry?.value ?? "",
      status: status ?? (variant === "archived" ? "done" : "draft"),
      approvedAt: approvedAtEntry?.value ?? null,
      approvedHash: approvedHashEntry?.value ?? null,
      completedAt: completedAtEntry?.value ?? null,
    },
    metadataLines: {
      task: taskEntry?.line ?? null,
      approvedAt: approvedAtEntry?.line ?? null,
      approvedHash: approvedHashEntry?.line ?? null,
      completedAt: completedAtEntry?.line ?? null,
    },
    sections: ordered.map((block) => ({ name: block.name as PlanSectionName, line: block.line })),
    criteria,
    scope,
    steps,
    verification,
    openQuestions,
  };

  const hasErrors = diagnostics.some((diagnostic) => diagnostic.severity === "error");
  return {
    document: hasErrors ? null : document,
    diagnostics: [...diagnostics].sort(compareDocumentDiagnostics),
  };
}

/**
 * Parses and structurally validates an active `docs/PLAN.md` (spec §7.3).
 */
export function parseActivePlan(input: string, options: PlanParseOptions = {}): PlanParseResult {
  const result = parsePlanDocument(input, "active", options);
  const document = result.document;
  if (document === null) {
    return { plan: null, diagnostics: result.diagnostics };
  }
  const plan: ParsedPlan = {
    metadata: {
      task: document.metadata.task,
      status: document.metadata.status as PlanStatus,
      approvedAt: document.metadata.approvedAt,
      approvedHash: document.metadata.approvedHash,
    },
    sections: document.sections,
    criteria: document.criteria,
    scope: document.scope,
    steps: document.steps,
    verification: document.verification,
    openQuestions: document.openQuestions,
  };
  return { plan, diagnostics: result.diagnostics };
}
