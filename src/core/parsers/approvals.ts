import type { Diagnostic } from "../diagnostics.js";
import { sortDiagnostics } from "../diagnostics.js";
import { parseStrictJson } from "../strict-json.js";

export const APPROVALS_DIAGNOSTIC_CODES = [
  "APPROVALS_VERSION_INVALID",
  "APPROVALS_MISSING_KEY",
  "APPROVALS_UNKNOWN_KEY",
  "APPROVALS_TYPE_INVALID",
  "APPROVALS_TASK_ID_INVALID",
  "APPROVALS_KEY_MISMATCH",
  "APPROVALS_PLAN_HASH_INVALID",
  "APPROVALS_TIMESTAMP_INVALID",
] as const;

export type ApprovalsDiagnosticCode =
  (typeof APPROVALS_DIAGNOSTIC_CODES)[number];

export interface ApprovalRecord {
  taskId: string;
  planHash: string;
  approvedAt: string;
}

export interface ApprovalsDocument {
  version: 1;
  approvals: readonly ApprovalRecord[];
}

export interface ApprovalsParseOptions {
  /** Project-relative document path attached to every diagnostic. */
  path?: string | null;
}

export interface ApprovalsParseResult {
  /** Present only when no error-severity diagnostic was emitted. */
  approvals: ApprovalsDocument | null;
  /** Deterministic canonical order (spec §9.1). */
  diagnostics: Diagnostic[];
}

type Reporter = (
  code: ApprovalsDiagnosticCode,
  message: string,
  remediation: string,
) => void;

const TOP_LEVEL_KEYS = ["version", "approvals"] as const;
const RECORD_KEYS = ["taskId", "planHash", "approvedAt"] as const;

const TASK_ID = /^[A-Za-z][A-Za-z0-9_-]*$/;
const PLAN_HASH = /^[0-9a-f]{64}$/;
const TIMESTAMP =
  /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:[Zz]|([+-])(\d{2}):(\d{2}))$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasOwn(record: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function compareStrings(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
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
  const [, year, month, day, hour, minute, second, , offsetHour, offsetMinute] =
    match;
  const monthNumber = Number(month);
  if (monthNumber < 1 || monthNumber > 12) return false;
  if (
    Number(day) < 1 ||
    Number(day) > daysInMonth(Number(year), monthNumber)
  ) {
    return false;
  }
  if (Number(hour) > 23 || Number(minute) > 59 || Number(second) > 59) {
    return false;
  }
  if (
    offsetHour !== undefined &&
    (Number(offsetHour) > 23 || Number(offsetMinute) > 59)
  ) {
    return false;
  }
  return true;
}

function validateKeys(
  record: Record<string, unknown>,
  allowed: readonly string[],
  required: readonly string[],
  context: string,
  report: Reporter,
): void {
  for (const key of required) {
    if (!hasOwn(record, key)) {
      report(
        "APPROVALS_MISSING_KEY",
        `Missing required key '${key}' in ${context}.`,
        `Add '${key}' to ${context} with a valid v1 value.`,
      );
    }
  }
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) {
      report(
        "APPROVALS_UNKNOWN_KEY",
        `Unknown key '${key}' in ${context}.`,
        `Remove '${key}' from ${context}; v1 rejects unknown keys.`,
      );
    }
  }
}

/**
 * Parses and validates `.dogent/approvals.json` as strict UTF-8 JSON.
 *
 * Schema errors are aggregated and sorted canonically instead of throwing;
 * cross-document matching against the active PLAN belongs to the state machine.
 */
export function parseApprovals(
  input: string | Uint8Array,
  options: ApprovalsParseOptions = {},
): ApprovalsParseResult {
  const path = options.path ?? null;
  const json = parseStrictJson(input, { path, category: "workflow" });
  if (!json.ok) {
    return { approvals: null, diagnostics: json.diagnostics };
  }

  const diagnostics: Diagnostic[] = [];
  const report: Reporter = (code, message, remediation) => {
    diagnostics.push({
      code,
      category: "workflow",
      severity: "error",
      message,
      remediation,
      path,
      line: null,
    });
  };

  const root = json.value;
  validateKeys(root, TOP_LEVEL_KEYS, TOP_LEVEL_KEYS, "the approvals root", report);

  if (hasOwn(root, "version") && root.version !== 1) {
    report(
      "APPROVALS_VERSION_INVALID",
      "'version' must be the integer 1.",
      "Set 'version' to 1; v1 has no other supported approvals version.",
    );
  }

  const records: ApprovalRecord[] = [];
  if (hasOwn(root, "approvals")) {
    const rawApprovals = root.approvals;
    if (!isRecord(rawApprovals)) {
      report(
        "APPROVALS_TYPE_INVALID",
        "'approvals' must be an object keyed by task ID.",
        "Set 'approvals' to an object of approval records keyed by task ID.",
      );
    } else {
      for (const [key, item] of Object.entries(rawApprovals)) {
        const keyValid = TASK_ID.test(key);
        if (!keyValid) {
          report(
            "APPROVALS_TASK_ID_INVALID",
            `Approval map key '${key}' is not a valid task ID.`,
            "Use a task ID matching [A-Za-z][A-Za-z0-9_-]* as the map key.",
          );
        }
        const context = `approvals['${key}']`;
        if (!isRecord(item)) {
          report(
            "APPROVALS_TYPE_INVALID",
            `'${context}' must be an object.`,
            `Set '${context}' to an approval record.`,
          );
          continue;
        }
        validateKeys(item, RECORD_KEYS, RECORD_KEYS, `'${context}'`, report);

        let taskId: string | null = null;
        if (hasOwn(item, "taskId")) {
          if (typeof item.taskId !== "string") {
            report(
              "APPROVALS_TYPE_INVALID",
              `'${context}.taskId' must be a string.`,
              `Set '${context}.taskId' to the task ID for this record.`,
            );
          } else if (!TASK_ID.test(item.taskId)) {
            report(
              "APPROVALS_TASK_ID_INVALID",
              `'${context}.taskId' value '${item.taskId}' is not a valid task ID.`,
              "Use a task ID matching [A-Za-z][A-Za-z0-9_-]*.",
            );
          } else {
            taskId = item.taskId;
          }
        }

        if (keyValid && taskId !== null && key !== taskId) {
          report(
            "APPROVALS_KEY_MISMATCH",
            `Approval map key '${key}' does not match record taskId '${taskId}'.`,
            "Key each approval record by its own taskId.",
          );
        }

        let planHash: string | null = null;
        if (hasOwn(item, "planHash")) {
          if (typeof item.planHash !== "string") {
            report(
              "APPROVALS_TYPE_INVALID",
              `'${context}.planHash' must be a string.`,
              `Set '${context}.planHash' to a 64-character lowercase hexadecimal SHA-256 hash.`,
            );
          } else if (!PLAN_HASH.test(item.planHash)) {
            report(
              "APPROVALS_PLAN_HASH_INVALID",
              `'${context}.planHash' must be 64 lowercase hexadecimal characters.`,
              "Use the canonical plan approval hash from src/core/plan-hash.ts.",
            );
          } else {
            planHash = item.planHash;
          }
        }

        let approvedAt: string | null = null;
        if (hasOwn(item, "approvedAt")) {
          if (typeof item.approvedAt !== "string") {
            report(
              "APPROVALS_TYPE_INVALID",
              `'${context}.approvedAt' must be a string.`,
              `Set '${context}.approvedAt' to an ISO-8601 date-time with timezone.`,
            );
          } else if (!isValidTimestamp(item.approvedAt)) {
            report(
              "APPROVALS_TIMESTAMP_INVALID",
              `'${context}.approvedAt' must be an RFC 3339 date-time with timezone.`,
              "Set 'approvedAt' to a valid RFC 3339 date-time including 'Z' or a numeric offset.",
            );
          } else {
            approvedAt = item.approvedAt;
          }
        }

        if (taskId !== null && planHash !== null && approvedAt !== null) {
          records.push({ taskId, planHash, approvedAt });
        }
      }

      records.sort((a, b) => compareStrings(a.taskId, b.taskId));
    }
  }

  if (diagnostics.length > 0) {
    return { approvals: null, diagnostics: sortDiagnostics(diagnostics) };
  }

  return {
    approvals: { version: 1, approvals: records },
    diagnostics: [],
  };
}
