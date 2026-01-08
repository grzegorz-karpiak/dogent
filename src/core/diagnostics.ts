export const DIAGNOSTIC_CATEGORY_ORDER = [
  "installation",
  "configuration",
  "workflow",
  "managed-assets",
  "project-skills",
  "recovery",
  "security",
  "usage",
] as const;

export type DiagnosticCategory = (typeof DIAGNOSTIC_CATEGORY_ORDER)[number];

export const DIAGNOSTIC_SEVERITY_ORDER = ["error", "warning", "info"] as const;

export type DiagnosticSeverity = (typeof DIAGNOSTIC_SEVERITY_ORDER)[number];

export interface Diagnostic {
  code: string;
  category: DiagnosticCategory;
  severity: DiagnosticSeverity;
  message: string;
  remediation: string | null;
  path: string | null;
  line: number | null;
}

const CATEGORY_RANK: Readonly<Record<DiagnosticCategory, number>> = {
  installation: 0,
  configuration: 1,
  workflow: 2,
  "managed-assets": 3,
  "project-skills": 4,
  recovery: 5,
  security: 6,
  usage: 7,
};

const SEVERITY_RANK: Readonly<Record<DiagnosticSeverity, number>> = {
  error: 0,
  warning: 1,
  info: 2,
};

function compareStrings(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function compareNullableStrings(a: string | null, b: string | null): number {
  if (a === null) return b === null ? 0 : 1;
  if (b === null) return -1;
  return compareStrings(a, b);
}

function compareNullableNumbers(a: number | null, b: number | null): number {
  if (a === null) return b === null ? 0 : 1;
  if (b === null) return -1;
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

export function compareDiagnostics(a: Diagnostic, b: Diagnostic): number {
  return (
    CATEGORY_RANK[a.category] - CATEGORY_RANK[b.category] ||
    SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] ||
    compareNullableStrings(a.path, b.path) ||
    compareNullableNumbers(a.line, b.line) ||
    compareStrings(a.code, b.code) ||
    compareStrings(a.message, b.message)
  );
}

export function sortDiagnostics(
  diagnostics: readonly Diagnostic[],
): Diagnostic[] {
  return [...diagnostics].sort(compareDiagnostics);
}
