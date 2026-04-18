import { lstatSync } from "node:fs";
import type { CoreValidationInput, CoreValidationResult } from "../core/validation.js";
import { validateProject } from "../core/validation.js";
import { resolveContainedPath } from "../io/fs-safe.js";
import {
  captureIntegritySnapshot,
  compareIntegritySnapshots,
  loadProjectSnapshot,
  type IntegritySnapshot,
  type ProjectSnapshot,
} from "../io/project-snapshot.js";
import { inspectPendingTransactions } from "../io/transaction.js";

export const PLUGIN_TRUST_RULE_ID = "GUARD_WORKFLOW_STATE_UNTRUSTED" as const;

export const TRUST_FAILURE_CODES = [
  "CLI_LOCK_PRESENT",
  "TRANSACTION_PENDING",
  "TRANSACTION_STATE_UNTRUSTED",
  "WORKFLOW_STATE_UNTRUSTED",
] as const;

export type TrustFailureCode = (typeof TRUST_FAILURE_CODES)[number];

export type TrustResult =
  | { ok: true; validation: CoreValidationResult; input: CoreValidationInput }
  | {
      ok: false;
      code: TrustFailureCode;
      message: string;
      diagnosticCodes: readonly string[];
    };

const CLI_LOCK_PATH = ".dogent/cli.lock";

function errorCode(error: unknown): string | null {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : null;
  }
  return null;
}

function failure(
  code: TrustFailureCode,
  message: string,
  diagnosticCodes: readonly string[] = [],
): TrustResult {
  return { ok: false, code, message, diagnosticCodes };
}

function entryPresence(
  rootReal: string,
  relativePath: string,
): "absent" | "present" | "untrusted" {
  const resolved = resolveContainedPath(rootReal, relativePath);
  if (!resolved.ok) return "untrusted";
  try {
    lstatSync(resolved.value);
    return "present";
  } catch (error) {
    if (errorCode(error) === "ENOENT") return "absent";
    return "untrusted";
  }
}

/** Any `.dogent/cli.lock` entry blocks permission-controlled edits (spec §12.0). */
export function checkCliLock(rootReal: string): TrustResult | null {
  const presence = entryPresence(rootReal, CLI_LOCK_PATH);
  if (presence === "absent") return null;
  if (presence === "present") {
    return failure(
      "CLI_LOCK_PRESENT",
      "A Dōgent CLI lock (.dogent/cli.lock) is present; permission-controlled edits are denied until recovery completes.",
      ["CLI_LOCK_PRESENT"],
    );
  }
  return failure(
    "TRANSACTION_STATE_UNTRUSTED",
    "The Dōgent CLI lock path is unreadable, symlinked or ambiguous.",
    ["FS_SYMLINK"],
  );
}

/**
 * A pending, malformed, symlinked or hash-mismatched transaction journal
 * blocks edits. Only a verified terminal `committed` journal with no lock is
 * accepted (spec §12.0).
 */
export function checkTransactions(rootReal: string): TrustResult | null {
  const inspection = inspectPendingTransactions(rootReal);
  if (!inspection.ok) {
    return failure(
      "TRANSACTION_STATE_UNTRUSTED",
      "The Dōgent transaction directory or a journal is unreadable, symlinked or malformed.",
      inspection.diagnostics.map((item) => item.code),
    );
  }
  if (inspection.value.pending) {
    const ids = inspection.value.transactions.map((item) => item.transactionId);
    return failure(
      "TRANSACTION_PENDING",
      `A Dōgent CLI transaction is pending (${ids.join(", ")}); permission-controlled edits are denied until recovery completes.`,
      ids,
    );
  }
  return null;
}

export function checkTrust(rootReal: string): TrustResult | null {
  return checkCliLock(rootReal) ?? checkTransactions(rootReal);
}

export function snapshotToValidationInput(
  snapshot: ProjectSnapshot,
): CoreValidationInput {
  return {
    config: snapshot.config,
    lock: snapshot.lock,
    roadmap: snapshot.roadmap,
    backlog: snapshot.backlog,
    activePlan: snapshot.activePlan,
    approvals: snapshot.approvals,
    archives: snapshot.archives,
    managedBlocks: {
      agentsMd: snapshot.agentsMd,
      gitignore: snapshot.gitignore,
    },
    projectSkills: snapshot.projectSkills,
    opencodeConfig:
      snapshot.opencodeConfigPath !== null ? snapshot.opencodeConfig : undefined,
  };
}

function errorDiagnostics(snapshot: ProjectSnapshot) {
  return snapshot.diagnostics.filter((item) => item.severity === "error");
}

function snapshotFingerprint(snapshot: ProjectSnapshot): string {
  return JSON.stringify(snapshot);
}

/**
 * Establishes a trustworthy point-in-time read state for permission-controlled
 * edits (spec §12.0). It checks the CLI lock and journals before and after
 * loading, validates through the shared core, and denies with
 * `WORKFLOW_STATE_UNTRUSTED` when inputs change during loading or validation.
 * It never runs recovery or writes to `.dogent`.
 */
export function loadTrustedState(rootReal: string): TrustResult {
  const firstCheck = checkTrust(rootReal);
  if (firstCheck !== null) return firstCheck;

  const firstSnapshot = loadProjectSnapshot(rootReal);
  const firstInput = snapshotToValidationInput(firstSnapshot);
  const firstValidation = validateProject(firstInput);
  const firstErrors = errorDiagnostics(firstSnapshot);
  if (firstErrors.length > 0) {
    return failure(
      "WORKFLOW_STATE_UNTRUSTED",
      "A Dōgent workflow input could not be read safely.",
      firstErrors.map((item) => item.code),
    );
  }

  let firstIntegrity: IntegritySnapshot | null = null;
  const firstConfig = firstValidation.configuration.config;
  const firstLock = firstValidation.configuration.lock;
  if (firstConfig !== null && firstLock !== null) {
    const captured = captureIntegritySnapshot(rootReal, firstConfig, firstLock);
    if (!captured.ok) {
      return failure(
        "WORKFLOW_STATE_UNTRUSTED",
        "The Dōgent workflow state could not be captured for stability verification.",
        captured.diagnostics.map((item) => item.code),
      );
    }
    firstIntegrity = captured.value;
  }

  const firstFingerprint = snapshotFingerprint(firstSnapshot);
  const secondCheck = checkTrust(rootReal);
  if (secondCheck !== null) return secondCheck;

  const secondSnapshot = loadProjectSnapshot(rootReal);
  const secondInput = snapshotToValidationInput(secondSnapshot);
  const secondValidation = validateProject(secondInput);
  const secondErrors = errorDiagnostics(secondSnapshot);
  if (secondErrors.length > 0) {
    return failure(
      "WORKFLOW_STATE_UNTRUSTED",
      "A Dōgent workflow input could not be read safely.",
      secondErrors.map((item) => item.code),
    );
  }

  if (snapshotFingerprint(secondSnapshot) !== firstFingerprint) {
    return failure(
      "WORKFLOW_STATE_UNTRUSTED",
      "The Dōgent workflow snapshot changed while it was being loaded and validated.",
      ["WORKFLOW_STATE_UNTRUSTED"],
    );
  }

  if (firstIntegrity !== null) {
    const secondConfig = secondValidation.configuration.config;
    const secondLock = secondValidation.configuration.lock;
    if (secondConfig === null || secondLock === null) {
      return failure(
        "WORKFLOW_STATE_UNTRUSTED",
        "The Dōgent configuration or lock became unavailable during validation.",
        ["WORKFLOW_STATE_UNTRUSTED"],
      );
    }
    const captured = captureIntegritySnapshot(rootReal, secondConfig, secondLock);
    if (!captured.ok) {
      return failure(
        "WORKFLOW_STATE_UNTRUSTED",
        "The Dōgent workflow state could not be captured for stability verification.",
        captured.diagnostics.map((item) => item.code),
      );
    }
    const comparison = compareIntegritySnapshots(firstIntegrity, captured.value);
    if (!comparison.unchanged) {
      return failure(
        "WORKFLOW_STATE_UNTRUSTED",
        `Dōgent workflow inputs changed during validation (${comparison.changedPaths.join(", ")}).`,
        comparison.changedPaths,
      );
    }
  }

  return { ok: true, validation: secondValidation, input: secondInput };
}
