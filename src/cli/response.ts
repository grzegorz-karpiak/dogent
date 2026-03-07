import {
  sortDiagnostics,
  type Diagnostic,
  type DiagnosticCategory,
  type DiagnosticSeverity,
} from "../core/diagnostics.js";

export const RESPONSE_SCHEMA_VERSION = 1 as const;

export type CommandStatus = "ok" | "blocked" | "error";
export type ExitCode = 0 | 1 | 2;

export const STATUS_EXIT_CODES: Readonly<Record<CommandStatus, ExitCode>> = {
  ok: 0,
  blocked: 1,
  error: 2,
};

export interface CommonResponse<T = Record<string, unknown>> {
  schemaVersion: typeof RESPONSE_SCHEMA_VERSION;
  command: string;
  status: CommandStatus;
  exitCode: ExitCode;
  data: T;
  diagnostics: Diagnostic[];
}

export const USAGE_DIAGNOSTIC_CODES = [
  "USAGE_UNKNOWN_COMMAND",
  "USAGE_UNKNOWN_FLAG",
  "USAGE_MISSING_COMMAND",
  "USAGE_MISSING_VALUE",
  "USAGE_INVALID_ARGUMENT",
] as const;

export type UsageDiagnosticCode = (typeof USAGE_DIAGNOSTIC_CODES)[number];

export function exitCodeForStatus(status: CommandStatus): ExitCode {
  return STATUS_EXIT_CODES[status];
}

function cloneDiagnostic(diagnostic: Diagnostic): Diagnostic {
  return {
    code: diagnostic.code,
    category: diagnostic.category,
    severity: diagnostic.severity,
    message: diagnostic.message,
    remediation: diagnostic.remediation,
    path: diagnostic.path,
    line: diagnostic.line,
  };
}

function canonicalDiagnostics(
  diagnostics: readonly Diagnostic[],
): Diagnostic[] {
  return sortDiagnostics(diagnostics.map(cloneDiagnostic));
}

export function createResponse<T>(
  command: string,
  status: CommandStatus,
  data: T,
  diagnostics: readonly Diagnostic[] = [],
): CommonResponse<T> {
  return {
    schemaVersion: RESPONSE_SCHEMA_VERSION,
    command,
    status,
    exitCode: exitCodeForStatus(status),
    data,
    diagnostics: canonicalDiagnostics(diagnostics),
  };
}

export function createOkResponse<T>(
  command: string,
  data: T,
  diagnostics: readonly Diagnostic[] = [],
): CommonResponse<T> {
  return createResponse(command, "ok", data, diagnostics);
}

export function createBlockedResponse<T>(
  command: string,
  data: T,
  diagnostics: readonly Diagnostic[] = [],
): CommonResponse<T> {
  return createResponse(command, "blocked", data, diagnostics);
}

export function createErrorResponse<T = Record<string, unknown>>(
  command: string,
  diagnostics: readonly Diagnostic[] = [],
  data: T = {} as T,
): CommonResponse<T> {
  return createResponse(command, "error", data, diagnostics);
}

/** Serializes one common response as a single compact JSON document plus LF. */
export function serializeResponse<T>(response: CommonResponse<T>): string {
  return `${JSON.stringify(response)}\n`;
}

export function usageDiagnostic(
  code: UsageDiagnosticCode,
  message: string,
  remediation: string,
  path: string | null = null,
  line: number | null = null,
): Diagnostic {
  return {
    code,
    category: "usage" satisfies DiagnosticCategory,
    severity: "error" satisfies DiagnosticSeverity,
    message,
    remediation,
    path,
    line,
  };
}
