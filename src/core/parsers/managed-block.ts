import type { Diagnostic } from "../diagnostics.js";
import { sortDiagnostics } from "../diagnostics.js";

export const MANAGED_BLOCK_IDS = ["dogent", "dogent-gitignore"] as const;

export type ManagedBlockId = (typeof MANAGED_BLOCK_IDS)[number];

export type ManagedBlockPath = "AGENTS.md" | ".gitignore";

export interface ManagedBlockDefinition {
  path: ManagedBlockPath;
  begin: string;
  end: string;
}

export const MANAGED_BLOCK_MARKERS: Readonly<
  Record<ManagedBlockId, ManagedBlockDefinition>
> = {
  dogent: {
    path: "AGENTS.md",
    begin: "<!-- dogent:begin -->",
    end: "<!-- dogent:end -->",
  },
  "dogent-gitignore": {
    path: ".gitignore",
    begin: "# dogent:begin",
    end: "# dogent:end",
  },
};

export const MANAGED_BLOCK_DIAGNOSTIC_CODES = [
  "MANAGED_BLOCK_INVALID_UTF8",
  "MANAGED_BLOCK_MISSING",
  "MANAGED_BLOCK_UNBALANCED",
  "MANAGED_BLOCK_DUPLICATED",
  "MANAGED_BLOCK_ORDER_INVALID",
  "MANAGED_BLOCK_MALFORMED_MARKER",
] as const;

export type ManagedBlockDiagnosticCode =
  (typeof MANAGED_BLOCK_DIAGNOSTIC_CODES)[number];

export interface ManagedBlockParseOptions {
  id: ManagedBlockId;
  /** Emit `MANAGED_BLOCK_MISSING` when the document contains no marker lines. */
  required?: boolean;
}

export interface ParsedManagedBlock {
  id: ManagedBlockId;
  path: ManagedBlockPath;
  /** Exact text before the opening marker line. */
  prefix: string;
  /** Exact marker range, including both marker lines and their terminators. */
  block: string;
  /** Exact text after the closing marker line and its terminator. */
  suffix: string;
  /** 1-based line number of the opening marker. */
  startLine: number;
  /** 1-based line number of the closing marker. */
  endLine: number;
}

export interface ManagedBlockParseResult {
  /** Present only for one well-formed, unambiguous marker pair. */
  block: ParsedManagedBlock | null;
  /** Deterministic canonical order (spec §9.1). */
  diagnostics: Diagnostic[];
}

type Reporter = (
  code: ManagedBlockDiagnosticCode,
  message: string,
  remediation: string,
  line: number | null,
) => void;

interface ScannedLine {
  number: number;
  start: number;
  end: number;
  text: string;
}

interface MarkerOccurrence {
  kind: "begin" | "end";
  line: number;
  start: number;
  end: number;
}

const MARKER_TOKENS = ["dogent:begin", "dogent:end"] as const;

function scanLines(text: string): ScannedLine[] {
  const lines: ScannedLine[] = [];
  let start = 0;
  let number = 1;
  while (start < text.length) {
    const lf = text.indexOf("\n", start);
    if (lf === -1) {
      lines.push({
        number,
        start,
        end: text.length,
        text: text.slice(start),
      });
      break;
    }
    const contentEnd =
      lf > start && text.charCodeAt(lf - 1) === 0x0d ? lf - 1 : lf;
    lines.push({
      number,
      start,
      end: lf + 1,
      text: text.slice(start, contentEnd),
    });
    start = lf + 1;
    number += 1;
  }
  return lines;
}

/**
 * Parses the managed-block marker structure of `AGENTS.md` or `.gitignore`
 * without filesystem I/O (spec §10, §10.1).
 *
 * Hidden marker-like lines are reported rather than ignored so callers never
 * append a second block next to a damaged marker. Well-formed marker pairs
 * return the exact inclusive marker range; drift inside the block is a
 * comparison concern for the validation/state layers, not a parser error.
 */
export function parseManagedBlock(
  input: string | Uint8Array,
  options: ManagedBlockParseOptions,
): ManagedBlockParseResult {
  const { id, required = false } = options;
  const definition = MANAGED_BLOCK_MARKERS[id];
  const path = definition.path;

  let text: string;
  if (typeof input === "string") {
    text = input;
  } else {
    try {
      text = new TextDecoder("utf-8", {
        fatal: true,
        ignoreBOM: true,
      }).decode(input);
    } catch {
      return {
        block: null,
        diagnostics: [
          {
            code: "MANAGED_BLOCK_INVALID_UTF8",
            category: "managed-assets",
            severity: "error",
            message: `Managed block file '${path}' is not valid UTF-8.`,
            remediation: `Save '${path}' as valid UTF-8 and retry.`,
            path,
            line: null,
          },
        ],
      };
    }
  }

  const diagnostics: Diagnostic[] = [];
  const report: Reporter = (code, message, remediation, line) => {
    diagnostics.push({
      code,
      category: "managed-assets",
      severity: "error",
      message,
      remediation,
      path,
      line,
    });
  };

  const begins: MarkerOccurrence[] = [];
  const ends: MarkerOccurrence[] = [];
  const malformedLines: number[] = [];

  for (const line of scanLines(text)) {
    if (line.text === definition.begin) {
      begins.push({
        kind: "begin",
        line: line.number,
        start: line.start,
        end: line.end,
      });
    } else if (line.text === definition.end) {
      ends.push({
        kind: "end",
        line: line.number,
        start: line.start,
        end: line.end,
      });
    } else if (MARKER_TOKENS.some((token) => line.text.includes(token))) {
      malformedLines.push(line.number);
    }
  }

  for (const line of malformedLines) {
    report(
      "MANAGED_BLOCK_MALFORMED_MARKER",
      `Line resembles a managed-block marker but is not an exact marker line for '${id}'.`,
      `Restore the exact marker line '${definition.begin}' or '${definition.end}', or remove the malformed marker text.`,
      line,
    );
  }

  if (malformedLines.length > 0) {
    return { block: null, diagnostics: sortDiagnostics(diagnostics) };
  }

  if (begins.length === 0 && ends.length === 0) {
    if (required) {
      report(
        "MANAGED_BLOCK_MISSING",
        `Required managed block '${id}' is missing from '${path}'.`,
        `Append the managed block with marker lines '${definition.begin}' and '${definition.end}'.`,
        null,
      );
    }
    return { block: null, diagnostics: sortDiagnostics(diagnostics) };
  }

  let duplicated = false;
  for (const occurrence of begins.slice(1)) {
    duplicated = true;
    report(
      "MANAGED_BLOCK_DUPLICATED",
      `Managed block '${id}' contains a duplicate opening marker.`,
      `Keep exactly one '${definition.begin}' line and one '${definition.end}' line; repair the markers manually.`,
      occurrence.line,
    );
  }
  for (const occurrence of ends.slice(1)) {
    duplicated = true;
    report(
      "MANAGED_BLOCK_DUPLICATED",
      `Managed block '${id}' contains a duplicate closing marker.`,
      `Keep exactly one '${definition.begin}' line and one '${definition.end}' line; repair the markers manually.`,
      occurrence.line,
    );
  }

  if (duplicated) {
    if (begins.length === 0 || ends.length === 0) {
      const present = begins[0] ?? ends[0];
      report(
        "MANAGED_BLOCK_UNBALANCED",
        `Managed block '${id}' in '${path}' has an unbalanced marker pair.`,
        `Keep exactly one '${definition.begin}' line followed by exactly one '${definition.end}' line.`,
        present === undefined ? null : present.line,
      );
    }
    return { block: null, diagnostics: sortDiagnostics(diagnostics) };
  }

  if (begins.length === 0 || ends.length === 0) {
    const present = begins[0] ?? ends[0];
    report(
      "MANAGED_BLOCK_UNBALANCED",
      `Managed block '${id}' in '${path}' has an unbalanced marker pair.`,
      `Keep exactly one '${definition.begin}' line followed by exactly one '${definition.end}' line.`,
      present === undefined ? null : present.line,
    );
    return { block: null, diagnostics: sortDiagnostics(diagnostics) };
  }

  const begin = begins[0];
  const end = ends[0];
  if (begin === undefined || end === undefined) {
    return { block: null, diagnostics: sortDiagnostics(diagnostics) };
  }

  if (end.line < begin.line) {
    report(
      "MANAGED_BLOCK_ORDER_INVALID",
      `Closing marker for managed block '${id}' appears before its opening marker.`,
      `Place '${definition.begin}' before '${definition.end}' without changing any other bytes.`,
      end.line,
    );
    return { block: null, diagnostics: sortDiagnostics(diagnostics) };
  }

  return {
    block: {
      id,
      path,
      prefix: text.slice(0, begin.start),
      block: text.slice(begin.start, end.end),
      suffix: text.slice(end.end),
      startLine: begin.line,
      endLine: end.line,
    },
    diagnostics: [],
  };
}
