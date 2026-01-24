import type { Diagnostic, DiagnosticSeverity } from "../diagnostics.js";
import { scanWorkflowMarkdown } from "../lexical-scanner.js";
import { normalizeProjectPath } from "../paths.js";

export const BACKLOG_TASK_STATUSES = [
  "todo",
  "in-progress",
  "blocked",
  "done",
] as const;

export type BacklogTaskStatus = (typeof BACKLOG_TASK_STATUSES)[number];

export const BACKLOG_DIAGNOSTIC_CODES = [
  "BACKLOG_BOM",
  "BACKLOG_TITLE",
  "BACKLOG_PREAMBLE",
  "BACKLOG_CONTENT",
  "BACKLOG_STAGE_MISSING",
  "BACKLOG_STAGE_DUPLICATE",
  "BACKLOG_STAGE_ORDER",
  "BACKLOG_STAGE_INVALID",
  "BACKLOG_TASK_SYNTAX",
  "BACKLOG_TASK_STATUS",
  "BACKLOG_TASK_ID",
  "BACKLOG_TASK_DUPLICATE_ID",
  "BACKLOG_TASK_DESCRIPTION",
  "BACKLOG_FIELD_MISSING",
  "BACKLOG_FIELD_DUPLICATE",
  "BACKLOG_FIELD_UNKNOWN",
  "BACKLOG_FIELD_ORDER",
  "BACKLOG_FILES_EMPTY",
  "BACKLOG_TEST_EMPTY",
  "BACKLOG_TASK_ORDER",
] as const;

export type BacklogDiagnosticCode = (typeof BACKLOG_DIAGNOSTIC_CODES)[number];

export interface BacklogTask {
  /** Task ID from `[<ID>]`; unique within the active BACKLOG. */
  id: string;
  status: BacklogTaskStatus;
  description: string;
  /** Normalized project-relative paths from `Files:`. */
  files: readonly string[];
  /** The full remainder of the line after `Test:`, trimmed. */
  test: string;
  /** 1-based line of the task line. */
  line: number;
}

export interface ParsedBacklog {
  /** Stage ID from `Stage:` or the terminal sentinel `complete`. */
  stage: string;
  tasks: readonly BacklogTask[];
}

export interface BacklogParseOptions {
  /** Project-relative document path attached to every diagnostic. */
  path?: string | null;
}

export interface BacklogParseResult {
  /** Present only when no error-severity diagnostic was emitted. */
  backlog: ParsedBacklog | null;
  /** Deterministic order: source line, then code (spec §7.2/§7.5). */
  diagnostics: Diagnostic[];
}

type Reporter = (
  code: BacklogDiagnosticCode,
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
}

interface TaskParse {
  task: BacklogTask | null;
  /** Recognized status token, even when the rest of the line is invalid. */
  status: BacklogTaskStatus | null;
}

interface Heading {
  level: number;
  title: string;
}

const STAGE_LINE = /^Stage: (.*)$/;

const STAGE_ID = /^[A-Za-z][A-Za-z0-9_-]*$/;

const TASK_ATTEMPT = /^ {0,3}-(?: |$)/;

const TASK_PREFIX = /^( {0,3})- \[([^\]]*)\] (.*)$/;

const TASK_ID_PREFIX = /^\[([^\]]*)\] (.*)$/;

const TASK_ID = /^[A-Za-z][A-Za-z0-9_-]*$/;

const LEADING_WHITESPACE = /^[ \t]*/;

const FIELD_LIKE = / \| ([A-Za-z][A-Za-z0-9_-]*):/g;

const FILES_MARKER = " | Files:";

const TEST_MARKER = " | Test:";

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

function isWhitespaceOnly(text: string): boolean {
  return text.length > 0 && text.trim() === "";
}

/**
 * A line is an indented code example when its leading indentation contains a
 * tab or at least four spaces (spec §7.2). Such lines are ignored by workflow
 * parsing, so a task-like line inside an example is never treated as a task.
 */
function isIgnoredIndent(text: string): boolean {
  const leading = LEADING_WHITESPACE.exec(text)?.[0] ?? "";
  if (leading.includes("\t")) return true;
  return leading.length >= 4;
}

function statusFromToken(token: string): BacklogTaskStatus | null {
  switch (token) {
    case " ":
      return "todo";
    case "~":
      return "in-progress";
    case "!":
      return "blocked";
    case "x":
      return "done";
    default:
      return null;
  }
}

function compareDocumentDiagnostics(a: Diagnostic, b: Diagnostic): number {
  const aLine = a.line ?? Number.MAX_SAFE_INTEGER;
  const bLine = b.line ?? Number.MAX_SAFE_INTEGER;
  if (aLine !== bLine) return aLine - bLine;
  if (a.code !== b.code) return a.code < b.code ? -1 : 1;
  return 0;
}

/**
 * Parses and structurally validates a `docs/BACKLOG.md` (spec §7.2).
 *
 * The parser is pure and line-oriented: it never reads files or throws on
 * malformed input. The shared four-state lexical scanner decides which lines
 * are opaque (fenced code, inline code, HTML comments), and diagnostics keep
 * source line numbers.
 *
 * `Files:` paths are checked lexically through `normalizeProjectPath`
 * (absolute paths, `..` traversal, NUL characters). Filesystem-dependent rules
 * from §7.2 - existing directories and symlinks escaping the project root -
 * belong to the shared validation entry point with an injected filesystem
 * adapter, and cross-document rules (Stage ↔ ROADMAP, archived PLAN pairing,
 * archived ID reservation) belong to the same later layer.
 */
export function parseBacklog(
  input: string,
  options: BacklogParseOptions = {},
): BacklogParseResult {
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
      "BACKLOG_BOM",
      "document starts with a byte-order mark",
      1,
      "Save the file as UTF-8 without a BOM.",
    );
    return { backlog: null, diagnostics };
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
    };
  });

  const first = lines[0];
  if (
    first === undefined ||
    first.opaque ||
    isIgnoredIndent(first.text) ||
    first.text !== "# Backlog"
  ) {
    report(
      "BACKLOG_TITLE",
      "document must begin with exactly one '# Backlog' title heading",
      1,
      "Put '# Backlog' on the first line; no other level-one headings are allowed.",
    );
  }

  let stage: string | null = null;
  let stageSeen = false;
  let firstTaskSeen = false;
  const tasks: BacklogTask[] = [];
  const seenIds = new Set<string>();
  const statusSequence: { status: BacklogTaskStatus; line: number }[] = [];

  function parseTask(info: LineInfo): TaskParse {
    const match = TASK_PREFIX.exec(info.text);
    if (match === null) {
      report(
        "BACKLOG_TASK_SYNTAX",
        "task line must match '- [<status>] [<ID>] <description> | Files: <paths> | Test: <command>'",
        info.line,
        "Fix the task line syntax.",
      );
      return { task: null, status: null };
    }

    const token = match[2];
    const status = statusFromToken(token);
    if (status === null) {
      report(
        "BACKLOG_TASK_STATUS",
        `'[${token}]' is not a task status`,
        info.line,
        "Use [ ], [~], [!] or [x].",
      );
    }

    const rest = match[3];
    const idMatch = TASK_ID_PREFIX.exec(rest);
    if (idMatch === null) {
      if (rest.startsWith("[")) {
        report(
          "BACKLOG_TASK_ID",
          "malformed task ID",
          info.line,
          "Use [<ID>] with [A-Za-z][A-Za-z0-9_-]*.",
        );
      } else {
        report(
          "BACKLOG_TASK_SYNTAX",
          "task line is missing the '[<ID>]' field",
          info.line,
          "Add the task ID after the status.",
        );
      }
      return { task: null, status };
    }

    const id = idMatch[1];
    const afterId = idMatch[2];
    const idValid = TASK_ID.test(id);
    if (!idValid) {
      report(
        "BACKLOG_TASK_ID",
        `'${id}' is not a valid task ID`,
        info.line,
        "Use [A-Za-z][A-Za-z0-9_-]*.",
      );
    } else if (seenIds.has(id)) {
      report(
        "BACKLOG_TASK_DUPLICATE_ID",
        `duplicate task ID '${id}'`,
        info.line,
        "Keep each task ID unique.",
      );
    } else {
      seenIds.add(id);
    }

    // The delimiter sequences are fixed by the spec; the parser uses the first
    // " | Files:" and the first following " | Test:". Values are trimmed.
    const filesIndex = afterId.indexOf(FILES_MARKER);
    const testIndex =
      filesIndex >= 0 ? afterId.indexOf(TEST_MARKER, filesIndex + FILES_MARKER.length) : -1;
    const descriptionRaw = filesIndex >= 0 ? afterId.slice(0, filesIndex) : afterId;
    const description = descriptionRaw.trim();
    if (description === "") {
      report(
        "BACKLOG_TASK_DESCRIPTION",
        "task description is empty",
        info.line,
        "Add a description before ' | Files:'.",
      );
    }
    if (descriptionRaw.includes(TEST_MARKER)) {
      report(
        "BACKLOG_FIELD_ORDER",
        "'Test:' must come after 'Files:'",
        info.line,
        "Order the task as description | Files: ... | Test: ...",
      );
    }
    if (filesIndex < 0) {
      report(
        "BACKLOG_FIELD_MISSING",
        "missing 'Files:' field",
        info.line,
        "Add ' | Files: <comma-separated paths>'.",
      );
    }
    if (testIndex < 0) {
      report(
        "BACKLOG_FIELD_MISSING",
        "missing 'Test:' field",
        info.line,
        "Add ' | Test: <command>' after Files.",
      );
    }

    const files: string[] = [];
    if (filesIndex >= 0) {
      const filesRaw = afterId.slice(
        filesIndex + FILES_MARKER.length,
        testIndex >= 0 ? testIndex : afterId.length,
      );
      for (const field of filesRaw.matchAll(FIELD_LIKE)) {
        const name = field[1];
        if (name === "Files") {
          report(
            "BACKLOG_FIELD_DUPLICATE",
            "duplicate 'Files:' field",
            info.line,
            "Keep exactly one Files field.",
          );
        } else {
          report(
            "BACKLOG_FIELD_UNKNOWN",
            `unknown task field '${name}:'`,
            info.line,
            "Remove the field; only Files and Test are supported.",
          );
        }
      }
      for (const rawEntry of filesRaw.split(",")) {
        const entry = rawEntry.trim();
        if (entry === "") {
          report(
            "BACKLOG_FILES_EMPTY",
            "empty Files entry",
            info.line,
            "Provide one or more comma-separated paths.",
          );
          continue;
        }
        const normalized = normalizeProjectPath(entry, { path, category: "workflow" });
        if (!normalized.ok) {
          for (const diagnostic of normalized.diagnostics) {
            diagnostics.push({ ...diagnostic, line: info.line });
          }
          continue;
        }
        files.push(normalized.path);
      }
    }

    let command: string | null = null;
    if (testIndex >= 0) {
      command = afterId.slice(testIndex + TEST_MARKER.length).trim();
      if (command === "") {
        report(
          "BACKLOG_TEST_EMPTY",
          "'Test:' must contain a non-empty command",
          info.line,
          "Add the verification command.",
        );
      }
    }

    if (
      status === null ||
      !idValid ||
      description === "" ||
      files.length === 0 ||
      command === null ||
      command === ""
    ) {
      return { task: null, status };
    }
    return {
      task: { id, status, description, files, test: command, line: info.line },
      status,
    };
  }

  for (let index = 1; index < lines.length; index += 1) {
    const info = lines[index];
    if (info.opaque) {
      if (info.opaqueStart) {
        report(
          stageSeen ? "BACKLOG_CONTENT" : "BACKLOG_PREAMBLE",
          "comments and code blocks are not allowed",
          info.line,
          "Remove the comment or code block.",
        );
      }
      continue;
    }
    if (info.text === "") continue;
    if (isWhitespaceOnly(info.text)) {
      report(
        stageSeen ? "BACKLOG_CONTENT" : "BACKLOG_PREAMBLE",
        "whitespace-only line",
        info.line,
        "Use an empty line or remove it.",
      );
      continue;
    }
    if (isIgnoredIndent(info.text)) continue;

    const heading = headingOf(info.text);
    if (heading !== null) {
      if (heading.level === 1) {
        report(
          "BACKLOG_TITLE",
          "only one level-one heading ('# Backlog') is allowed",
          info.line,
          "Remove the extra level-one heading.",
        );
      } else {
        report(
          stageSeen ? "BACKLOG_CONTENT" : "BACKLOG_PREAMBLE",
          "headings are not allowed here",
          info.line,
          "Remove the heading.",
        );
      }
      continue;
    }

    const stageMatch = STAGE_LINE.exec(info.text);
    if (stageMatch !== null) {
      if (stageSeen) {
        report(
          "BACKLOG_STAGE_DUPLICATE",
          "duplicate 'Stage:' line",
          info.line,
          "Keep exactly one Stage line before the first task.",
        );
        continue;
      }
      stageSeen = true;
      if (firstTaskSeen) {
        report(
          "BACKLOG_STAGE_ORDER",
          "'Stage:' must appear before the first task",
          info.line,
          "Move Stage: above the task list.",
        );
      }
      const value = stageMatch[1];
      if (value === "complete" || (STAGE_ID.test(value) && value.toLowerCase() !== "complete")) {
        stage = value;
      } else {
        report(
          "BACKLOG_STAGE_INVALID",
          `'Stage:' value '${value}' must be a stage ID or 'complete'`,
          info.line,
          "Use Stage: <ID> or Stage: complete.",
        );
      }
      continue;
    }

    if (!TASK_ATTEMPT.test(info.text)) {
      report(
        stageSeen ? "BACKLOG_CONTENT" : "BACKLOG_PREAMBLE",
        "unexpected content; only task lines are allowed after 'Stage:'",
        info.line,
        "Remove the text or turn it into a task line.",
      );
      continue;
    }

    firstTaskSeen = true;
    const parsed = parseTask(info);
    if (parsed.status !== null) {
      statusSequence.push({ status: parsed.status, line: info.line });
    }
    if (parsed.task !== null) {
      tasks.push(parsed.task);
    }
  }

  if (!stageSeen) {
    report(
      "BACKLOG_STAGE_MISSING",
      "missing required 'Stage:' line",
      1,
      "Add 'Stage: <ID>' before the task list.",
    );
  }

  let seenNonDone = false;
  for (const entry of statusSequence) {
    if (entry.status === "done") {
      if (seenNonDone) {
        report(
          "BACKLOG_TASK_ORDER",
          "completed tasks must form one contiguous prefix",
          entry.line,
          "Move [x] tasks above pending ones.",
        );
      }
      continue;
    }
    if (!seenNonDone) {
      seenNonDone = true;
      continue;
    }
    if (entry.status !== "todo") {
      report(
        "BACKLOG_TASK_ORDER",
        "only the queue head may be [~] or [!]",
        entry.line,
        "Keep later tasks as [ ].",
      );
    }
  }

  const hasErrors = diagnostics.some((diagnostic) => diagnostic.severity === "error");
  return {
    backlog: hasErrors || stage === null ? null : { stage, tasks },
    diagnostics: [...diagnostics].sort(compareDocumentDiagnostics),
  };
}
