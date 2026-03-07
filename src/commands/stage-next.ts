import type { Diagnostic } from "../core/diagnostics.js";
import { sortDiagnostics } from "../core/diagnostics.js";
import { parseRoadmap } from "../core/parsers/roadmap.js";
import {
  nextStage,
  type StageSnapshot,
  type StageTransitionData,
} from "../core/state-machine.js";
import type {
  CommandContext,
  CommandHandlerResult,
  CommandRegistration,
} from "../cli.js";
import { usageDiagnostic } from "../cli/response.js";
import { inspectCliLock } from "../io/lock.js";
import { loadProjectSnapshot } from "../io/project-snapshot.js";
import { inspectPendingTransactions } from "../io/transaction.js";
import {
  APPROVALS_PATH,
  BACKLOG_PATH,
  CONFIG_PATH,
  LOCK_PATH,
  PLAN_PATH,
  backlogTextForCore,
  installationFailure,
  openPlanSession,
  planDiagnostic,
  readRawProjectFile,
  releaseFailure,
  requirePlanConfirmation,
  runPlanTransaction,
  sessionRelease,
  type PlanRuntimeOptions,
} from "./plan-common.js";

const COMMAND = "stage next";
const ROADMAP_PATH = "docs/ROADMAP.md";
const ARCHIVE_DIR = "docs/plans";

export type StageNextRuntimeOptions = PlanRuntimeOptions;

export interface StageNextData extends StageTransitionData {
  [key: string]: unknown;
  dryRun: boolean;
}

function withDryRun(data: StageTransitionData, dryRun: boolean): StageNextData {
  return { ...data, dryRun };
}

export type CreateStageNextCommandOptions = StageNextRuntimeOptions;

function emptyData(): StageNextData {
  return {
    fromStage: "",
    toStage: null,
    archivedTaskCount: 0,
    projectCompleted: false,
    dryRun: false,
  };
}

function humanSummary(data: StageTransitionData & { dryRun?: boolean }): string {
  return [
    "Dōgent stage next",
    `From: ${data.fromStage}`,
    `To: ${data.toStage ?? "(project complete)"}`,
    `Archived tasks: ${data.archivedTaskCount}`,
    `Dry run: ${data.dryRun ? "yes" : "no"}`,
  ].join("\n") + "\n";
}

interface StageNextArgs {
  stageId: string | null;
  yes: boolean;
  dryRun: boolean;
}

type StageNextArgResult =
  | { ok: true; value: StageNextArgs }
  | { ok: false; diagnostics: Diagnostic[] };

function parseStageNextArgs(args: readonly string[]): StageNextArgResult {
  let stageId: string | null = null;
  let yes = false;
  let dryRun = false;
  for (const arg of args) {
    if (arg === "--yes") {
      yes = true;
      continue;
    }
    if (arg === "--dry-run") {
      dryRun = true;
      continue;
    }
    if (arg.startsWith("-")) {
      return {
        ok: false,
        diagnostics: [
          usageDiagnostic(
            "USAGE_UNKNOWN_FLAG",
            `Unknown flag '${arg}' for ${COMMAND}.`,
            "Run dogent --help to list supported flags.",
          ),
        ],
      };
    }
    if (stageId !== null) {
      return {
        ok: false,
        diagnostics: [
          usageDiagnostic(
            "USAGE_INVALID_ARGUMENT",
            `Unexpected extra argument '${arg}' for ${COMMAND}.`,
            "Pass at most one <stage-id> argument.",
          ),
        ],
      };
    }
    stageId = arg;
  }
  return { ok: true, value: { stageId, yes, dryRun } };
}

function stageReadFailure(
  file: ReturnType<typeof readRawProjectFile>,
  label: string,
): Diagnostic[] {
  if (file.readDiagnostics.length > 0) return file.readDiagnostics;
  if (file.bytes !== null && file.text === null) {
    return [
      planDiagnostic(
        "STAGE_DOCUMENT_INVALID_UTF8",
        "workflow",
        "error",
        `${label} is not valid UTF-8 text.`,
        `Restore ${label} as valid UTF-8.`,
        file.path,
      ),
    ];
  }
  return [];
}

function confirmationMessage(
  roadmapText: string,
  fromStage: string,
  toStage: string | null,
): string {
  const parsed = parseRoadmap(roadmapText, { path: ROADMAP_PATH }).roadmap;
  const stage = parsed?.stages.find((item) => item.id === fromStage) ?? null;
  return [
    `Current stage: ${fromStage}`,
    `Outcome: ${stage?.outcome ?? "(unavailable)"}`,
    "Exit criteria:",
    ...(stage?.exitCriteria.map((criterion) => `- ${criterion}`) ?? ["(unavailable)"]),
    "",
    `Next: ${toStage === null ? "complete the project (final stage)" : toStage}`,
    "Confirm that the outcome and exit criteria were achieved and residual risks were considered.",
    "Dōgent does not infer stage success from checkboxes.",
    "Advance the stage?",
  ].join("\n");
}

export async function runStageNext(
  context: CommandContext,
  options: StageNextRuntimeOptions = {},
): Promise<CommandHandlerResult<StageNextData>> {
  const parsed = parseStageNextArgs(context.args);
  if (!parsed.ok) {
    return { status: "error", data: emptyData(), diagnostics: parsed.diagnostics };
  }
  const installation = installationFailure(context);
  if (installation !== null) {
    return {
      status: installation.status,
      data: emptyData(),
      diagnostics: installation.diagnostics,
    };
  }
  const root = context.project.root;

  if (parsed.value.dryRun) {
    const blocking: Diagnostic[] = [];
    const lock = inspectCliLock(root, options.now === undefined ? {} : { now: options.now });
    if (!lock.ok) {
      return { status: "error", data: emptyData(), diagnostics: lock.diagnostics };
    }
    if (lock.value.state !== "none") {
      blocking.push(
        planDiagnostic(
          "STAGE_CLI_LOCKED",
          "recovery",
          "error",
          `A CLI lock (${lock.value.state}) prevents a trustworthy dry run.`,
          "Inspect .dogent/cli.lock; run dogent recover or remove a verified stale lock.",
          ".dogent/cli.lock",
        ),
      );
    }
    const pending = inspectPendingTransactions(root);
    if (!pending.ok) {
      return { status: "error", data: emptyData(), diagnostics: pending.diagnostics };
    }
    if (pending.value.pending) {
      blocking.push(
        planDiagnostic(
          "STAGE_PENDING_TRANSACTION",
          "recovery",
          "error",
          "A pending transaction blocks the stage transition.",
          "Run dogent recover before advancing the stage.",
          ".dogent/transactions",
        ),
      );
    }
    if (blocking.length > 0) {
      return { status: "blocked", data: { ...emptyData(), dryRun: true }, diagnostics: blocking };
    }

    const roadmap = readRawProjectFile(root, ROADMAP_PATH);
    const snapshotFiles = {
      plan: readRawProjectFile(root, PLAN_PATH),
      backlog: readRawProjectFile(root, BACKLOG_PATH),
    };
    const readDiagnostics = [
      ...stageReadFailure(roadmap, ROADMAP_PATH),
      ...stageReadFailure(snapshotFiles.plan, PLAN_PATH),
      ...stageReadFailure(snapshotFiles.backlog, BACKLOG_PATH),
    ];
    if (readDiagnostics.length > 0) {
      return { status: "error", data: { ...emptyData(), dryRun: true }, diagnostics: readDiagnostics };
    }
    const snapshot: StageSnapshot = {
      roadmap: roadmap.text ?? "",
      backlog: backlogTextForCore(snapshotFiles.backlog),
      activePlan: snapshotFiles.plan.bytes === null ? null : snapshotFiles.plan.text,
      archives: loadProjectSnapshot(root).archives,
    };
    const decision = nextStage(snapshot, {
      targetStageId: parsed.value.stageId,
      roadmapPath: ROADMAP_PATH,
      backlogPath: BACKLOG_PATH,
      planPath: PLAN_PATH,
      archiveDir: ARCHIVE_DIR,
    });
    return {
      status: decision.ok ? "ok" : "blocked",
      data: { ...decision.data, dryRun: true },
      diagnostics: decision.diagnostics,
      ...(decision.ok ? { human: humanSummary({ ...decision.data, dryRun: true }) } : {}),
    };
  }

  const opened = openPlanSession(root, COMMAND, options);
  if (!opened.ok) {
    return releaseFailure(emptyData(), opened.diagnostics);
  }
  const session = opened.value;
  const { files } = session;

  const fail = (
    status: "blocked" | "error",
    diagnostics: readonly Diagnostic[],
    current: StageNextData = emptyData(),
  ): CommandHandlerResult<StageNextData> => ({
    status,
    data: current,
    diagnostics: sessionRelease(session, diagnostics),
  });

  const roadmap = readRawProjectFile(root, ROADMAP_PATH);
  const readDiagnostics = [
    ...roadmap.readDiagnostics,
    ...files.plan.readDiagnostics,
    ...files.backlog.readDiagnostics,
  ];
  if (readDiagnostics.length > 0) return fail("error", readDiagnostics);
  const roadmapDiagnostics = stageReadFailure(roadmap, ROADMAP_PATH);
  if (roadmapDiagnostics.length > 0) return fail("error", roadmapDiagnostics);

  const snapshot: StageSnapshot = {
    roadmap: roadmap.text ?? "",
    backlog: backlogTextForCore(files.backlog),
    activePlan: files.plan.bytes === null ? null : files.plan.text,
    archives: files.archives,
  };
  const decision = nextStage(snapshot, {
    targetStageId: parsed.value.stageId,
    roadmapPath: ROADMAP_PATH,
    backlogPath: BACKLOG_PATH,
    planPath: PLAN_PATH,
    archiveDir: ARCHIVE_DIR,
  });
  if (!decision.ok) {
    return fail(
      "blocked",
      [...decision.diagnostics, ...decision.notes],
      withDryRun(decision.data, false),
    );
  }

  const confirmation = await requirePlanConfirmation(
    context,
    options,
    confirmationMessage(snapshot.roadmap, decision.data.fromStage, decision.data.toStage),
    parsed.value.yes,
  );
  if (!confirmation.ok) {
    return fail(
      confirmation.status,
      confirmation.diagnostics,
      withDryRun(decision.data, false),
    );
  }

  const targets = decision.mutations.map((mutation) => ({
    path: mutation.path,
    content: mutation.content,
  }));
  const targetPaths = new Set(targets.map((target) => target.path));
  const archivePaths = files.archives
    .filter((entry) => entry.kind === "file")
    .map((entry) => `${ARCHIVE_DIR}/${entry.name}`);
  const readOnlyPaths = [
    CONFIG_PATH,
    LOCK_PATH,
    APPROVALS_PATH,
    PLAN_PATH,
    ...archivePaths,
  ].filter((path) => !targetPaths.has(path));

  const applied = runPlanTransaction(root, COMMAND, targets, readOnlyPaths, options);
  if (!applied.ok) {
    return fail("error", applied.diagnostics, withDryRun(decision.data, false));
  }

  const released = session.release();
  if (released.length > 0) {
    return {
      status: "error",
      data: withDryRun(decision.data, false),
      diagnostics: sortDiagnostics(released),
    };
  }
  return {
    status: "ok",
    data: withDryRun(decision.data, false),
    diagnostics: [],
    human: humanSummary(decision.data),
  };
}

export function createStageNextCommand(
  options: CreateStageNextCommandOptions = {},
): CommandRegistration {
  return {
    name: COMMAND,
    discovery: "installed",
    handler: (context) => runStageNext(context, options),
  };
}
