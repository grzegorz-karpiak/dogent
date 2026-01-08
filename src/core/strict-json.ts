import {
  getNodeValue,
  type Node,
  type ParseError,
  parseTree,
  printParseErrorCode,
} from "jsonc-parser";
import { type Diagnostic, type DiagnosticCategory, sortDiagnostics } from "./diagnostics.js";

export const STRICT_JSON_DIAGNOSTIC_CODES = [
  "STRICT_JSON_BOM",
  "STRICT_JSON_INVALID_UTF8",
  "STRICT_JSON_SYNTAX",
  "STRICT_JSON_DUPLICATE_KEY",
  "STRICT_JSON_ROOT_NOT_OBJECT",
] as const;

export type StrictJsonDiagnosticCode = (typeof STRICT_JSON_DIAGNOSTIC_CODES)[number];

export interface StrictJsonOptions {
  /** Project-relative document path attached to every diagnostic. */
  path?: string | null;
  /** Diagnostic category for parse failures; defaults to `configuration`. */
  category?: DiagnosticCategory;
}

export type StrictJsonResult =
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; diagnostics: Diagnostic[] };

const PARSE_OPTIONS = { disallowComments: true, allowTrailingComma: false } as const;

const UTF8_BOM = [0xef, 0xbb, 0xbf] as const;

function lineAt(text: string, offset: number): number {
  let line = 1;
  const limit = Math.min(offset, text.length);
  for (let index = 0; index < limit; index += 1) {
    if (text.charCodeAt(index) === 0x0a) line += 1;
  }
  return line;
}

function hasByteBom(input: Uint8Array): boolean {
  return (
    input.length >= UTF8_BOM.length &&
    UTF8_BOM.every((byte, index) => input[index] === byte)
  );
}

/**
 * Parses a strict JSON document: no BOM, no comments, no trailing commas, no
 * duplicate member names at any depth and an object root. Invalid UTF-8 is only
 * detectable for byte input; a string is assumed to be decoded already.
 *
 * Object values in the result have a null prototype (jsonc-parser's AST
 * conversion), so untrusted member names only ever become own properties.
 */
export function parseStrictJson(
  input: string | Uint8Array,
  options: StrictJsonOptions = {},
): StrictJsonResult {
  const path = options.path ?? null;
  const category = options.category ?? "configuration";
  const diagnostics: Diagnostic[] = [];

  const report = (
    code: StrictJsonDiagnosticCode,
    message: string,
    line: number | null,
    remediation: string,
  ): void => {
    diagnostics.push({
      code,
      category,
      severity: "error",
      message,
      remediation,
      path,
      line,
    });
  };

  let text: string;
  if (typeof input === "string") {
    if (input.startsWith("\uFEFF")) {
      report(
        "STRICT_JSON_BOM",
        "document starts with a byte-order mark",
        1,
        "Remove the BOM; a strict JSON document must start with '{'.",
      );
      return { ok: false, diagnostics };
    }
    text = input;
  } else {
    if (hasByteBom(input)) {
      report(
        "STRICT_JSON_BOM",
        "document starts with a UTF-8 byte-order mark",
        1,
        "Remove the BOM; a strict JSON document must start with '{'.",
      );
      return { ok: false, diagnostics };
    }
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(input);
    } catch {
      report(
        "STRICT_JSON_INVALID_UTF8",
        "document is not valid UTF-8",
        null,
        "Re-encode the file as UTF-8 without invalid byte sequences.",
      );
      return { ok: false, diagnostics };
    }
  }

  const parseErrors: ParseError[] = [];
  const root = parseTree(text, parseErrors, PARSE_OPTIONS);

  for (const error of parseErrors) {
    report(
      "STRICT_JSON_SYNTAX",
      `invalid JSON: ${printParseErrorCode(error.error)}`,
      lineAt(text, error.offset),
      "Fix the JSON syntax; comments, trailing commas and non-JSON tokens are not allowed.",
    );
  }

  if (root === undefined) {
    return { ok: false, diagnostics: sortDiagnostics(diagnostics) };
  }

  if (root.type !== "object") {
    report(
      "STRICT_JSON_ROOT_NOT_OBJECT",
      `document root must be a JSON object, found ${root.type}`,
      lineAt(text, root.offset),
      "Wrap the document in a JSON object.",
    );
  }

  collectDuplicateKeys(root, text, "$", (keyPath, key, line) => {
    report(
      "STRICT_JSON_DUPLICATE_KEY",
      `duplicate object member name "${key}" at ${keyPath}`,
      line,
      "Remove or rename the duplicate member; the last value would silently win.",
    );
  });

  if (diagnostics.length > 0) {
    return { ok: false, diagnostics: sortDiagnostics(diagnostics) };
  }

  return { ok: true, value: getNodeValue(root) as Record<string, unknown> };
}

function collectDuplicateKeys(
  node: Node,
  text: string,
  keyPath: string,
  onDuplicate: (keyPath: string, key: string, line: number) => void,
): void {
  if (node.type === "object") {
    const seen = new Set<string>();
    for (const property of node.children ?? []) {
      const key = property.children?.[0]?.value ?? "";
      const childPath = `${keyPath}.${key}`;
      if (seen.has(key)) {
        onDuplicate(childPath, key, lineAt(text, property.offset));
      } else {
        seen.add(key);
      }
      const value = property.children?.[1];
      if (value !== undefined) collectDuplicateKeys(value, text, childPath, onDuplicate);
    }
    return;
  }

  if (node.type === "array") {
    (node.children ?? []).forEach((child, index) => {
      collectDuplicateKeys(child, text, `${keyPath}[${index}]`, onDuplicate);
    });
  }
}
