import { realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, sep } from "node:path";
import { discoverProjectBoundary } from "../io/project-root.js";

export const WORKSPACE_FAILURE_CODES = [
  "WORKSPACE_INVALID",
  "WORKSPACE_NOT_INSTALLED",
  "WORKSPACE_INCOMPLETE",
  "WORKSPACE_ESCAPE",
] as const;

export type WorkspaceFailureCode = (typeof WORKSPACE_FAILURE_CODES)[number];

export type WorkspaceResolution =
  | { ok: true; root: string; sessionDirectory: string }
  | { ok: false; code: WorkspaceFailureCode; message: string };

function failure(
  code: WorkspaceFailureCode,
  message: string,
): WorkspaceResolution {
  return { ok: false, code, message };
}

function isContained(rootReal: string, candidate: string): boolean {
  const rel = relative(rootReal, candidate);
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

/**
 * Resolves the active Dōgent workspace from `ctx.location.directory` using the
 * shared nearest-boundary algorithm (spec §12.0). It never falls back to the
 * plugin process cwd and fails closed on missing, incomplete, invalid or
 * escaping locations.
 */
export function resolveWorkspace(locationDirectory: unknown): WorkspaceResolution {
  if (
    typeof locationDirectory !== "string" ||
    locationDirectory.length === 0 ||
    locationDirectory.includes("\u0000") ||
    !isAbsolute(locationDirectory)
  ) {
    return failure(
      "WORKSPACE_INVALID",
      "Workspace location directory must be a non-empty absolute path.",
    );
  }

  const boundary = discoverProjectBoundary(locationDirectory);
  if (!boundary.ok) {
    return failure(
      "WORKSPACE_INVALID",
      boundary.diagnostics[0]?.message ??
        "Workspace location directory cannot be resolved.",
    );
  }

  const { kind, root } = boundary.boundary;
  if (kind === "none") {
    return failure(
      "WORKSPACE_NOT_INSTALLED",
      "No Dōgent installation was found for the session workspace.",
    );
  }
  if (kind === "incomplete") {
    return failure(
      "WORKSPACE_INCOMPLETE",
      "The nearest Dōgent workspace boundary is incomplete; both dogent.config.json and dogent.lock.json are required.",
    );
  }

  let sessionDirectory: string;
  try {
    sessionDirectory = realpathSync(locationDirectory);
    if (!statSync(sessionDirectory).isDirectory()) {
      return failure(
        "WORKSPACE_INVALID",
        "Workspace location directory is not a directory.",
      );
    }
  } catch {
    return failure(
      "WORKSPACE_INVALID",
      "Workspace location directory cannot be resolved.",
    );
  }

  if (!isContained(root, sessionDirectory)) {
    return failure(
      "WORKSPACE_ESCAPE",
      "The session directory resolves outside the selected Dōgent workspace root.",
    );
  }

  return { ok: true, root, sessionDirectory };
}
