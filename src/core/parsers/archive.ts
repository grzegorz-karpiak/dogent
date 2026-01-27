import type { Diagnostic, DiagnosticSeverity } from "../diagnostics.js";
import { sortDiagnostics } from "../diagnostics.js";
import { computePlanApprovalHash } from "../plan-hash.js";
import type { ParsedBacklog } from "./backlog.js";
import {
  type ParsedPlanDocument,
  type PlanParseOptions,
  parsePlanDocument,
} from "./plan.js";

export const ARCHIVE_DIAGNOSTIC_CODES = [
  "ARCHIVE_ENTRY_INVALID",
  "ARCHIVE_FILENAME_INVALID",
  "ARCHIVE_TASK_MISMATCH",
  "ARCHIVE_HASH_MISMATCH",
  "ARCHIVE_DUPLICATE_ID",
  "ARCHIVE_BACKLOG_MISSING",
  "ARCHIVE_BACKLOG_PAIRING",
] as const;

export type ArchiveDiagnosticCode = (typeof ARCHIVE_DIAGNOSTIC_CODES)[number];

export interface ArchivedPlanMetadata {
  task: string;
  status: "done";
  approvedAt: string;
  approvedHash: string;
  completedAt: string;
}

export interface ParsedArchivedPlan {
  metadata: ArchivedPlanMetadata;
  sections: ParsedPlanDocument["sections"];
  criteria: ParsedPlanDocument["criteria"];
  scope: ParsedPlanDocument["scope"];
  steps: ParsedPlanDocument["steps"];
  verification: ParsedPlanDocument["verification"];
  openQuestions: ParsedPlanDocument["openQuestions"];
}

export interface ArchiveParseOptions extends PlanParseOptions {
  /** Archive filename stem that `Task:` must equal, e.g. `T-001`. */
  taskId?: string | null;
}

export interface ArchivedPlanParseResult {
  /** Present only when no error-severity diagnostic was emitted. */
  plan: ParsedArchivedPlan | null;
  /** Deterministic order: source line, then code. */
  diagnostics: Diagnostic[];
}

export type ArchiveEntry =
  | { kind: "file"; name: string; content: string }
  | { kind: "directory"; name: string };

export interface ArchiveDirectoryOptions {
  /** Project-relative archive directory used in diagnostic paths. */
  archiveDir?: string;
}

export interface ArchivedPlanFile {
  /** Task ID derived from the `docs/plans/<task-id>.md` filename. */
  id: string;
  /** Project-relative file path. */
  path: string;
  plan: ParsedArchivedPlan;
}

export interface ArchiveDirectoryResult {
  /** Valid parsed archive files in input order. */
  archives: ArchivedPlanFile[];
  diagnostics: Diagnostic[];
}

export interface ArchiveBacklogValidationOptions {
  /** Project-relative BACKLOG path attached to pairing diagnostics. */
  backlogPath?: string | null;
}

export interface ArchiveBacklogValidationResult {
  diagnostics: Diagnostic[];
}

export interface ArchiveValidationOptions extends ArchiveDirectoryOptions, ArchiveBacklogValidationOptions {}

export interface ArchiveValidationResult {
  archives: ArchivedPlanFile[];
  diagnostics: Diagnostic[];
}

type Reporter = (
  code: ArchiveDiagnosticCode,
  message: string,
  path: string | null,
  line: number | null,
  remediation: string,
) => void;

const ARCHIVE_FILENAME = /^([A-Za-z][A-Za-z0-9_-]*)\.md$/;

function compareDocumentDiagnostics(a: Diagnostic, b: Diagnostic): number {
  const aLine = a.line ?? Number.MAX_SAFE_INTEGER;
  const bLine = b.line ?? Number.MAX_SAFE_INTEGER;
  if (aLine !== bLine) return aLine - bLine;
  if (a.code !== b.code) return a.code < b.code ? -1 : 1;
  return 0;
}

function makeReporter(diagnostics: Diagnostic[], severity: DiagnosticSeverity = "error"): Reporter {
  return (code, message, path, line, remediation) => {
    diagnostics.push({
      code,
      category: "workflow",
      severity,
      message,
      remediation,
      path,
      line,
    });
  };
}

/**
 * Parses and validates a completed archived PLAN (spec §7.3, §7.4).
 *
 * The section grammar is shared with the active PLAN parser; archived plans
 * additionally require `Status: done`, `ApprovedAt`, `ApprovedHash`,
 * `CompletedAt`, no unresolved open questions, a matching filename stem when
 * `taskId` is supplied, and a stored hash equal to the canonical approval hash.
 */
export function parseArchivedPlan(
  input: string,
  options: ArchiveParseOptions = {},
): ArchivedPlanParseResult {
  const path = options.path ?? null;
  const parsed = parsePlanDocument(input, "archived", { path });
  const diagnostics = [...parsed.diagnostics];
  const report = makeReporter(diagnostics);
  const document = parsed.document;

  if (document === null) {
    return { plan: null, diagnostics: [...diagnostics].sort(compareDocumentDiagnostics) };
  }

  if (options.taskId != null && document.metadata.task !== options.taskId) {
    report(
      "ARCHIVE_TASK_MISMATCH",
      `archived PLAN 'Task: ${document.metadata.task}' does not match filename stem '${options.taskId}'`,
      path,
      document.metadataLines.task,
      "Rename the archive file or fix its 'Task:' metadata so they match.",
    );
  }

  const hashResult = computePlanApprovalHash(input, { path });
  if (!hashResult.ok) {
    diagnostics.push(...hashResult.diagnostics);
  } else if (document.metadata.approvedHash !== hashResult.hash) {
    report(
      "ARCHIVE_HASH_MISMATCH",
      "stored 'ApprovedHash:' does not match the canonical approval hash",
      path,
      document.metadataLines.approvedHash,
      "Restore the original archived bytes or recompute approval through the CLI before archiving.",
    );
  }

  const hasErrors = diagnostics.some((diagnostic) => diagnostic.severity === "error");
  if (hasErrors) {
    return { plan: null, diagnostics: [...diagnostics].sort(compareDocumentDiagnostics) };
  }

  const plan: ParsedArchivedPlan = {
    metadata: {
      task: document.metadata.task,
      status: "done",
      approvedAt: document.metadata.approvedAt ?? "",
      approvedHash: document.metadata.approvedHash ?? "",
      completedAt: document.metadata.completedAt ?? "",
    },
    sections: document.sections,
    criteria: document.criteria,
    scope: document.scope,
    steps: document.steps,
    verification: document.verification,
    openQuestions: document.openQuestions,
  };
  return { plan, diagnostics: [...diagnostics].sort(compareDocumentDiagnostics) };
}

/**
 * Validates the flat `docs/plans/` model supplied by a filesystem adapter
 * (spec §7.4). Every direct child must be a `<task-id>.md` file that parses as
 * a completed archived PLAN; subdirectories, other names and duplicates are
 * errors.
 */
export function parseArchiveDirectory(
  entries: readonly ArchiveEntry[],
  options: ArchiveDirectoryOptions = {},
): ArchiveDirectoryResult {
  const archiveDir = options.archiveDir ?? "docs/plans";
  const diagnostics: Diagnostic[] = [];
  const report = makeReporter(diagnostics);
  const archives: ArchivedPlanFile[] = [];
  const seenIds = new Map<string, string>();

  for (const entry of entries) {
    const entryPath = `${archiveDir}/${entry.name}`;

    if (entry.kind === "directory") {
      report(
        "ARCHIVE_ENTRY_INVALID",
        "subdirectories are not allowed in the archive directory",
        entryPath,
        null,
        "Keep docs/plans/ flat with only completed archived PLAN files.",
      );
      continue;
    }

    const match = ARCHIVE_FILENAME.exec(entry.name);
    if (match === null) {
      report(
        "ARCHIVE_FILENAME_INVALID",
        `archive entry '${entry.name}' is not named '<task-id>.md'`,
        entryPath,
        null,
        "Rename the file to '<task-id>.md' or remove it from docs/plans/.",
      );
      continue;
    }

    const id = match[1];
    const previous = seenIds.get(id);
    if (previous !== undefined) {
      report(
        "ARCHIVE_DUPLICATE_ID",
        `duplicate archive for task ID '${id}' (already provided by '${previous}')`,
        entryPath,
        null,
        "Keep exactly one archive per task ID.",
      );
      continue;
    }
    seenIds.set(id, entryPath);

    const parsed = parseArchivedPlan(entry.content, { path: entryPath, taskId: id });
    diagnostics.push(...parsed.diagnostics);
    if (parsed.plan !== null) {
      archives.push({ id, path: entryPath, plan: parsed.plan });
    }
  }

  return { archives, diagnostics: sortDiagnostics(diagnostics) };
}

/**
 * Checks archive/BACKLOG invariants (spec §7.4): every `[x]` task has one
 * archive, and archives may pair only with `[x]` tasks in the active BACKLOG.
 * Archives absent from the active BACKLOG are valid prior-stage history.
 */
export function validateArchiveBacklog(
  archives: readonly ArchivedPlanFile[],
  backlog: ParsedBacklog,
  options: ArchiveBacklogValidationOptions = {},
): ArchiveBacklogValidationResult {
  const backlogPath = options.backlogPath ?? null;
  const diagnostics: Diagnostic[] = [];
  const report = makeReporter(diagnostics);
  const byId = new Map<string, ArchivedPlanFile>();

  for (const archive of archives) {
    if (byId.has(archive.id)) {
      report(
        "ARCHIVE_DUPLICATE_ID",
        `duplicate archive for task ID '${archive.id}'`,
        archive.path,
        null,
        "Keep exactly one archive per task ID.",
      );
      continue;
    }
    byId.set(archive.id, archive);
  }

  for (const task of backlog.tasks) {
    const archive = byId.get(task.id);
    if (task.status === "done") {
      if (archive === undefined) {
        report(
          "ARCHIVE_BACKLOG_MISSING",
          `done task '${task.id}' has no archived PLAN`,
          backlogPath,
          task.line,
          `Add docs/plans/${task.id}.md with the completed PLAN before marking the task done.`,
        );
      }
    } else if (archive !== undefined) {
      report(
        "ARCHIVE_BACKLOG_PAIRING",
        `archived PLAN for '${task.id}' cannot match an active ${task.status} task`,
        backlogPath,
        task.line,
        "Only [x] tasks may have a matching archived PLAN; do not reuse archived task IDs.",
      );
    }
  }

  return { diagnostics: sortDiagnostics(diagnostics) };
}

/** Runs whole-directory archive validation and BACKLOG pairing in one pass. */
export function validateArchives(
  entries: readonly ArchiveEntry[],
  backlog: ParsedBacklog,
  options: ArchiveValidationOptions = {},
): ArchiveValidationResult {
  const directory = parseArchiveDirectory(entries, { archiveDir: options.archiveDir });
  const backlogResult = validateArchiveBacklog(directory.archives, backlog, {
    backlogPath: options.backlogPath,
  });
  return {
    archives: directory.archives,
    diagnostics: sortDiagnostics([...directory.diagnostics, ...backlogResult.diagnostics]),
  };
}
