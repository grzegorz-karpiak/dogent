import { lstatSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import type { Diagnostic } from "../core/diagnostics.js";

export const PERMANENT_MARKERS = ["dogent.config.json", "dogent.lock.json"] as const;
export const RECOVERY_MARKERS = [".dogent/transactions", ".dogent/cli.lock"] as const;

export const PROJECT_ROOT_DIAGNOSTIC_CODES = [
  "PROJECT_ROOT_INVALID",
  "PROJECT_ROOT_NOT_FOUND",
  "PROJECT_ROOT_NOT_DIRECTORY",
  "PROJECT_ROOT_IO_ERROR",
] as const;

export type ProjectRootDiagnosticCode =
  (typeof PROJECT_ROOT_DIAGNOSTIC_CODES)[number];

export type ProjectBoundaryKind = "none" | "installed" | "incomplete" | "recovery-only";

export interface ProjectBoundaryMarkers {
  config: boolean;
  lock: boolean;
  transactions: boolean;
  cliLock: boolean;
}

export interface ProjectBoundary {
  kind: ProjectBoundaryKind;
  /** Real path of the selected boundary or selected start directory. */
  root: string;
  markers: ProjectBoundaryMarkers;
}

export type ProjectBoundaryResult =
  | { ok: true; boundary: ProjectBoundary }
  | { ok: false; diagnostics: Diagnostic[] };

export interface DiscoverProjectBoundaryOptions {
  /** Also stop at `.dogent/transactions` or `.dogent/cli.lock` (recover/doctor). */
  includeRecoveryMarkers?: boolean;
}

function failure(
  code: ProjectRootDiagnosticCode,
  message: string,
  remediation: string,
): ProjectBoundaryResult {
  return {
    ok: false,
    diagnostics: [
      {
        code,
        category: "installation",
        severity: "error",
        message,
        remediation,
        path: null,
        line: null,
      },
    ],
  };
}

function errorCode(error: unknown): string | null {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : null;
  }
  return null;
}

function exists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Shared nearest-boundary root discovery for CLI and plugin (spec §9.1/§12.0).
 *
 * Walks upward one real directory at a time and stops at the first directory
 * containing either permanent marker (or, when enabled, a recovery marker).
 * A nearer incomplete or recovery-only boundary is never skipped in favor of
 * an outer installation. Schema validation of the markers belongs to the core
 * validators and the command/discovery layer.
 */
export function discoverProjectBoundary(
  startDir: string,
  options: DiscoverProjectBoundaryOptions = {},
): ProjectBoundaryResult {
  if (startDir.length === 0 || !isAbsolute(startDir) || startDir.includes("\u0000")) {
    return failure(
      "PROJECT_ROOT_INVALID",
      `Start directory '${startDir}' must be a non-empty absolute path.`,
      "Pass an absolute existing directory.",
    );
  }

  let startReal: string;
  try {
    startReal = realpathSync(startDir);
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT") {
      return failure(
        "PROJECT_ROOT_NOT_FOUND",
        `Start directory '${startDir}' does not exist.`,
        "Pass an existing directory.",
      );
    }
    if (code === "ENOTDIR") {
      return failure(
        "PROJECT_ROOT_NOT_DIRECTORY",
        `Start directory '${startDir}' is not a directory.`,
        "Pass a directory.",
      );
    }
    return failure(
      "PROJECT_ROOT_IO_ERROR",
      `Start directory '${startDir}' cannot be resolved.`,
      "Check filesystem permissions and retry.",
    );
  }

  try {
    if (!statSync(startReal).isDirectory()) {
      return failure(
        "PROJECT_ROOT_NOT_DIRECTORY",
        `Start directory '${startDir}' is not a directory.`,
        "Pass a directory.",
      );
    }
  } catch {
    return failure(
      "PROJECT_ROOT_IO_ERROR",
      `Start directory '${startDir}' cannot be inspected.`,
      "Check filesystem permissions and retry.",
    );
  }

  const includeRecovery = options.includeRecoveryMarkers === true;
  let current = startReal;
  for (;;) {
    const markers: ProjectBoundaryMarkers = {
      config: exists(join(current, PERMANENT_MARKERS[0])),
      lock: exists(join(current, PERMANENT_MARKERS[1])),
      transactions: exists(join(current, RECOVERY_MARKERS[0])),
      cliLock: exists(join(current, RECOVERY_MARKERS[1])),
    };
    const hasPermanent = markers.config || markers.lock;
    if (hasPermanent) {
      return {
        ok: true,
        boundary: {
          kind: markers.config && markers.lock ? "installed" : "incomplete",
          root: current,
          markers,
        },
      };
    }
    if (includeRecovery && (markers.transactions || markers.cliLock)) {
      return { ok: true, boundary: { kind: "recovery-only", root: current, markers } };
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }

  return {
    ok: true,
    boundary: {
      kind: "none",
      root: startReal,
      markers: { config: false, lock: false, transactions: false, cliLock: false },
    },
  };
}
