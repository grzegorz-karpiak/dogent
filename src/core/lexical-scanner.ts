import { type Diagnostic, sortDiagnostics } from "./diagnostics.js";

export const LEXICAL_STATES = ["normal", "html-comment", "fenced-code", "inline-code"] as const;

export type LexicalState = (typeof LEXICAL_STATES)[number];

export type OpaqueLexicalState = Exclude<LexicalState, "normal">;

export const LEXICAL_SCANNER_DIAGNOSTIC_CODES = [
  "WORKFLOW_UNCLOSED_FENCE",
  "WORKFLOW_UNCLOSED_INLINE_CODE",
  "WORKFLOW_UNCLOSED_HTML_COMMENT",
] as const;

export type LexicalScannerDiagnosticCode = (typeof LEXICAL_SCANNER_DIAGNOSTIC_CODES)[number];

/**
 * A character range on one physical line that is opaque to workflow parsing
 * (fenced code, HTML comment or inline code). Columns are 0-based UTF-16 code
 * units, the end column is exclusive and `line` is 1-based.
 */
export interface LexicalSpan {
  line: number;
  startColumn: number;
  endColumn: number;
  state: OpaqueLexicalState;
}

export interface ScanLine {
  line: number;
  stateAtStart: LexicalState;
  stateAtEnd: LexicalState;
  spans: LexicalSpan[];
  /** 4+ leading spaces or a leading tab while the line starts in `normal`. */
  indentedCode: boolean;
}

export interface LexicalScanResult {
  lines: ScanLine[];
  diagnostics: Diagnostic[];
}

export interface LexicalScanOptions {
  /** Project-relative document path attached to every diagnostic. */
  path?: string | null;
}

interface OpenState {
  state: LexicalState;
  /** 1-based line where the currently open construct started. */
  openedAtLine: number;
  fenceMarker: "`" | "~";
  fenceLength: number;
  inlineLength: number;
}

interface BacktickRun {
  start: number;
  length: number;
  end: number;
}

const FENCE_OPENER = /^( {0,3})(`{3,}|~{3,})/;
const CLOSING_FENCE = /^( {0,3})(`+|~+)[ \t]*$/;
const INDENTED_CODE = /^(?: {4,}|\t)/;

function splitPhysicalLines(input: string): string[] {
  const lines = input.split("\n").map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
  if (lines.length > 0 && lines[lines.length - 1] === "" && input.endsWith("\n")) {
    lines.pop();
  }
  return lines;
}

function backtickRunAt(text: string, start: number): BacktickRun {
  let end = start;
  while (end < text.length && text.charCodeAt(end) === 0x60) end += 1;
  return { start, length: end - start, end };
}

function nextBacktickRun(text: string, from: number): BacktickRun | null {
  const start = text.indexOf("`", from);
  return start === -1 ? null : backtickRunAt(text, start);
}

function isClosingFence(text: string, marker: "`" | "~", openerLength: number): boolean {
  const match = CLOSING_FENCE.exec(text);
  if (match === null) return false;
  const run = match[2];
  return run[0] === marker && run.length >= openerLength;
}

function unclosedDiagnostic(
  state: OpaqueLexicalState,
  line: number,
  path: string | null,
): Diagnostic {
  switch (state) {
    case "fenced-code":
      return {
        code: "WORKFLOW_UNCLOSED_FENCE",
        category: "workflow",
        severity: "error",
        message: "Unclosed fenced code block",
        remediation:
          "Close the fence with the same marker character and a run at least as long as the opener.",
        path,
        line,
      };
    case "inline-code":
      return {
        code: "WORKFLOW_UNCLOSED_INLINE_CODE",
        category: "workflow",
        severity: "error",
        message: "Unclosed inline code span",
        remediation: "Close the span with a backtick run of exactly the opening length.",
        path,
        line,
      };
    case "html-comment":
      return {
        code: "WORKFLOW_UNCLOSED_HTML_COMMENT",
        category: "workflow",
        severity: "error",
        message: "Unclosed HTML comment",
        remediation: "Close the comment with '-->'.",
        path,
        line,
      };
  }
}

/**
 * Single-pass four-state lexical scanner for workflow Markdown (spec §7.5).
 *
 * Exactly one state is active at a time and it carries across physical lines:
 * `normal` → `html-comment` on `<!--`, `normal` → `fenced-code` on a fence
 * opener at the start of a non-indented line, `normal` → `inline-code` on a
 * backtick run. Inside a state only its own closing delimiter is recognized, so
 * fence-looking lines and backticks inside a comment stay inert and comment
 * delimiters inside a fence or inline span stay inert.
 *
 * The scanner is pure: it only inspects the given string and returns spans plus
 * diagnostics; it never reads files or throws on malformed input.
 */
export function scanWorkflowMarkdown(
  input: string,
  options: LexicalScanOptions = {},
): LexicalScanResult {
  const path = options.path ?? null;
  const physicalLines = splitPhysicalLines(input);
  const scanned: ScanLine[] = [];
  const open: OpenState = {
    state: "normal",
    openedAtLine: 0,
    fenceMarker: "`",
    fenceLength: 0,
    inlineLength: 0,
  };

  for (let index = 0; index < physicalLines.length; index += 1) {
    const line = index + 1;
    const text = physicalLines[index];
    const stateAtStart = open.state;
    // Indented-code handling applies only when the line starts in `normal`; an
    // already active inline/fence state controls the line instead (spec §7.5).
    const indentedCode = stateAtStart === "normal" && INDENTED_CODE.test(text);
    const spans: LexicalSpan[] = [];

    const fenceOpener = open.state === "normal" && !indentedCode ? FENCE_OPENER.exec(text) : null;
    if (open.state === "fenced-code") {
      if (isClosingFence(text, open.fenceMarker, open.fenceLength)) {
        open.state = "normal";
      }
      if (text.length > 0) {
        spans.push({ line, startColumn: 0, endColumn: text.length, state: "fenced-code" });
      }
    } else if (fenceOpener !== null) {
      open.state = "fenced-code";
      open.openedAtLine = line;
      open.fenceMarker = fenceOpener[2][0] as "`" | "~";
      open.fenceLength = fenceOpener[2].length;
      spans.push({ line, startColumn: 0, endColumn: text.length, state: "fenced-code" });
    } else {
      let position = 0;
      let spanStart = 0;
      while (position < text.length) {
        if (open.state === "html-comment") {
          const close = text.indexOf("-->", position);
          if (close === -1) {
            position = text.length;
            break;
          }
          spans.push({
            line,
            startColumn: spanStart,
            endColumn: close + 3,
            state: "html-comment",
          });
          open.state = "normal";
          position = close + 3;
          spanStart = position;
          continue;
        }
        if (open.state === "inline-code") {
          const run = nextBacktickRun(text, position);
          if (run === null) {
            position = text.length;
            break;
          }
          if (run.length !== open.inlineLength) {
            position = run.end;
            continue;
          }
          spans.push({ line, startColumn: spanStart, endColumn: run.end, state: "inline-code" });
          open.state = "normal";
          position = run.end;
          spanStart = position;
          continue;
        }
        if (indentedCode) {
          // On an indented line only comment openers are recognized; fence and
          // inline-code openers are not (spec §7.5).
          const comment = text.indexOf("<!--", position);
          if (comment === -1) {
            position = text.length;
            break;
          }
          open.state = "html-comment";
          open.openedAtLine = line;
          spanStart = comment;
          position = comment + 4;
          continue;
        }
        const comment = text.indexOf("<!--", position);
        const tick = text.indexOf("`", position);
        if (comment !== -1 && (tick === -1 || comment < tick)) {
          open.state = "html-comment";
          open.openedAtLine = line;
          spanStart = comment;
          position = comment + 4;
          continue;
        }
        if (tick !== -1) {
          const run = backtickRunAt(text, tick);
          open.state = "inline-code";
          open.openedAtLine = line;
          open.inlineLength = run.length;
          spanStart = tick;
          position = run.end;
          continue;
        }
        position = text.length;
      }
      if ((open.state === "html-comment" || open.state === "inline-code") && text.length > spanStart) {
        spans.push({
          line,
          startColumn: spanStart,
          endColumn: text.length,
          state: open.state,
        });
      }
    }

    scanned.push({ line, stateAtStart, stateAtEnd: open.state, spans, indentedCode });
  }

  const diagnostics: Diagnostic[] = [];
  if (open.state !== "normal") {
    diagnostics.push(unclosedDiagnostic(open.state, open.openedAtLine, path));
  }
  return { lines: scanned, diagnostics: sortDiagnostics(diagnostics) };
}
