import type { ApprovalsDocument } from "../parsers/approvals.js";

export const CANONICAL_EMPTY_APPROVALS = '{"version":1,"approvals":{}}\n';

function compareStrings(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/**
 * Serializes approvals as canonical compact UTF-8 JSON text: top-level keys
 * `version`, `approvals`; records keyed by task ID in ascending code-point
 * order; record keys `taskId`, `planHash`, `approvedAt`; no whitespace and one
 * final LF (spec §6.4, §9.1).
 */
export function serializeApprovals(document: ApprovalsDocument): string {
  const sorted = [...document.approvals].sort((a, b) =>
    compareStrings(a.taskId, b.taskId),
  );
  const approvals: Record<
    string,
    { taskId: string; planHash: string; approvedAt: string }
  > = Object.create(null);
  for (const record of sorted) {
    approvals[record.taskId] = {
      taskId: record.taskId,
      planHash: record.planHash,
      approvedAt: record.approvedAt,
    };
  }
  return `${JSON.stringify({ version: 1, approvals })}\n`;
}
