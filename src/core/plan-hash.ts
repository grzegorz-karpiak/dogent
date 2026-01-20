import { createHash } from "node:crypto";
import type { Diagnostic } from "./diagnostics.js";
import { scanPlanPreambleMetadata } from "./parsers/plan.js";

export const PLAN_HASH_DIAGNOSTIC_CODES = ["PLAN_HASH_INVALID_UTF8"] as const;

export type PlanHashDiagnosticCode = (typeof PLAN_HASH_DIAGNOSTIC_CODES)[number];

export interface PlanHashOptions {
  /** Project-relative document path attached to every diagnostic. */
  path?: string | null;
}

export type PlanHashResult =
  | { ok: true; hash: string; canonicalText: string }
  | { ok: false; diagnostics: Diagnostic[] };

// `ignoreBOM: true` keeps a leading U+FEFF in the text so the shared parser can
// reject it; the default decoder would silently strip it.
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function invalidUtf8Diagnostic(path: string | null): Diagnostic {
  return {
    code: "PLAN_HASH_INVALID_UTF8",
    category: "workflow",
    severity: "error",
    message: "document is not valid UTF-8",
    remediation: "Re-encode the file as UTF-8 without invalid byte sequences.",
    path,
    line: null,
  };
}

/**
 * Computes the normative PLAN approval hash (spec §7.3): SHA-256 over the
 * canonical text with CRLF normalized to LF, CLI-managed preamble metadata
 * removed and trailing LFs stripped.
 *
 * Metadata is recognized by the shared PLAN parser, so occurrences inside
 * sections, fenced code, inline code or HTML comments are never removed.
 */
export function computePlanApprovalHash(
  input: string | Uint8Array,
  options: PlanHashOptions = {},
): PlanHashResult {
  const path = options.path ?? null;

  let text: string;
  if (typeof input === "string") {
    text = input;
  } else {
    try {
      text = UTF8_DECODER.decode(input);
    } catch {
      return { ok: false, diagnostics: [invalidUtf8Diagnostic(path)] };
    }
  }

  const scan = scanPlanPreambleMetadata(text, { path });
  const errors = scan.diagnostics.filter((diagnostic) => diagnostic.severity === "error");
  if (errors.length > 0) {
    return { ok: false, diagnostics: errors };
  }

  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const removed = new Set(scan.managedLines.map((line) => line - 1));
  const kept: string[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    if (!removed.has(index)) {
      kept.push(lines[index]);
    } else if (index === lines.length - 1) {
      // The final metadata line has no terminating LF: remove only its content.
      kept.push("");
    }
  }

  const canonicalText = kept.join("\n").replace(/\n+$/, "");
  const hash = createHash("sha256").update(canonicalText, "utf8").digest("hex");
  return { ok: true, hash, canonicalText };
}
