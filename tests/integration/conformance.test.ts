import assert from "node:assert/strict";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { hostname as osHostname, tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";
import test from "node:test";
import {
  runCli,
  type CommandRegistration,
} from "../../src/cli.js";
import { createCheckCommand } from "../../src/commands/check.js";
import { createDoctorCommand } from "../../src/commands/doctor.js";
import { createInitCommand } from "../../src/commands/init.js";
import { createPlanApproveCommand } from "../../src/commands/plan-approve.js";
import type { PlanRuntimeOptions } from "../../src/commands/plan-common.js";
import { createPlanDiscardCommand } from "../../src/commands/plan-discard.js";
import { createPlanReviseCommand } from "../../src/commands/plan-revise.js";
import { createPlanStartCommand } from "../../src/commands/plan-start.js";
import { createRecoverCommand } from "../../src/commands/recover.js";
import { createStageNextCommand } from "../../src/commands/stage-next.js";
import { createStatusCommand } from "../../src/commands/status.js";
import { createSyncCommand } from "../../src/commands/sync.js";
import {
  createTaskDoneCommand,
  type ShellRunner,
} from "../../src/commands/task-done.js";
import {
  DIAGNOSTIC_CATEGORY_ORDER,
  DIAGNOSTIC_SEVERITY_ORDER,
  type Diagnostic,
} from "../../src/core/diagnostics.js";
import { computePlanApprovalHash } from "../../src/core/plan-hash.js";
import { serializeApprovals } from "../../src/core/serializers/approvals.js";
import {
  serializeApprovedPlan,
  serializeArchivedPlan,
  serializeInProgressPlan,
} from "../../src/core/serializers/workflow.js";
import type {
  ShellCommandOptions,
  ShellCommandResult,
} from "../../src/io/shell.js";
import {
  stageTransaction,
  type ApplyHooks,
  type TransactionJournal,
  type TransactionTarget,
} from "../../src/io/transaction.js";

const AGENTS_BLOCK = [
  "<!-- dogent:begin -->",
  "## Dōgent",
  "",
  "- Fixture rule.",
  "<!-- dogent:end -->",
  "",
].join("\n");

const GITIGNORE_BLOCK = [
  "# dogent:begin",
  "/.dogent/backups/",
  "/.dogent/transactions/",
  "/.dogent/cli.lock",
  "/.dogent/audit.log",
  "# dogent:end",
  "",
].join("\n");

const SKILL_IDS = [
  "dogent-roadmap",
  "dogent-backlog",
  "dogent-plan-task",
  "dogent-execute-plan",
  "dogent-clarify",
  "dogent-skill-authoring",
  "dogent-technical-docs",
  "dogent-mcp-server-dev",
  "dogent-browser-testing",
  "dogent-test-first",
  "dogent-debug-root-cause",
];
const AGENT_IDS = ["dogent-planner", "dogent-executor"];
const COMMAND_IDS = [
  "dogent-roadmap",
  "dogent-backlog",
  "dogent-plan",
  "dogent-execute",
  "dogent-clarify",
];

const NOW_MS = Date.parse("2026-12-21T10:00:00.000Z");
const APPROVED_AT = "2026-12-21T09:00:00Z";
const COMPLETED_AT = "2026-12-21T09:30:00Z";
const TEST_COMMAND =
  "npm run test:integration -- dist-test/tests/integration/conformance.test.js";
const OK_COMMAND = `"${process.execPath}" -e "process.exit(0)"`;
const FAIL_COMMAND = `"${process.execPath}" -e "process.exit(1)"`;
const ORPHAN_HASH = "b".repeat(64);

const INIT_KEYS = [
  "projectRoot",
  "targets",
  "opencodeConfigPath",
  "dryRun",
  "created",
  "preserved",
  "conflicts",
  "nextActions",
];
const SYNC_KEYS = [
  "dryRun",
  "updated",
  "newAssets",
  "restoredMissing",
  "alreadyCurrent",
  "configEntriesUpdated",
  "configEntriesAlreadyCurrent",
  "configEntriesForcedRestores",
  "removedToOrphans",
  "removedUpstreamAndMissing",
  "orphaned",
  "reintroduced",
  "prunedOrphans",
  "forcedRestores",
  "conflicts",
  "backups",
  "packageVersion",
];
const CHECK_KEYS = [
  "checkedDocuments",
  "managedArtifacts",
  "packageVersion",
  "frozen",
];
const DOCTOR_KEYS = ["node", "git", "opencode", "workflow", "recovery"];
const STATUS_KEYS = [
  "stage",
  "tasks",
  "nextTask",
  "plan",
  "gate",
  "targets",
  "archives",
  "nextAction",
];
const RECOVER_KEYS = [
  "dryRun",
  "transactionsRolledBack",
  "transactionsCleaned",
  "lock",
  "conflicts",
];
const APPROVE_KEYS = [
  "taskId",
  "planHash",
  "approvedAt",
  "alreadyApproved",
  "summary",
];
const REVISE_KEYS = [
  "taskId",
  "previousStatus",
  "newStatus",
  "approvalRecordRemoved",
  "backlogReset",
  "notes",
];
const DISCARD_KEYS = [
  "taskId",
  "discarded",
  "planRemoved",
  "approvalRecordRemoved",
  "approvalRecordsCleared",
  "approvalsFileCreated",
  "approvalsFileReset",
  "forcedMalformedPlan",
  "backlogStatus",
  "backlogPosition",
  "notes",
  "backups",
];
const START_KEYS = ["taskId", "status", "alreadyStarted"];
const TASK_DONE_KEYS = ["taskId", "verification", "snapshot", "closed"];
const STAGE_NEXT_KEYS = [
  "fromStage",
  "toStage",
  "archivedTaskCount",
  "projectCompleted",
  "dryRun",
];

function tempDir(prefix: string): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

function write(root: string, relativePath: string, content: string): void {
  const absolute = join(root, relativePath);
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, content);
}

function readText(root: string, relativePath: string): string {
  return readFileSync(join(root, relativePath), "utf8");
}

function tree(root: string): Record<string, string> {
  const result: Record<string, string> = {};
  const visit = (relative: string): void => {
    const absolute = relative === "" ? root : join(root, relative);
    for (const entry of readdirSync(absolute, { withFileTypes: true }).sort(
      (a, b) => a.name.localeCompare(b.name),
    )) {
      const child = relative === "" ? entry.name : `${relative}/${entry.name}`;
      const path = join(root, child);
      const info = lstatSync(path);
      if (info.isSymbolicLink()) {
        result[child] = "symlink";
      } else if (info.isDirectory()) {
        result[child] = "dir";
        visit(child);
      } else {
        result[child] = `file:${readFileSync(path).toString("base64")}`;
      }
    }
  };
  visit("");
  return result;
}

function copyTrackedTree(
  source: string,
  target: string,
  relative = "",
): void {
  mkdirSync(target, { recursive: true });
  const transient = new Set([
    ".dogent/transactions",
    ".dogent/backups",
    ".dogent/cli.lock",
    ".dogent/audit.log",
  ]);
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    const child = relative === "" ? entry.name : `${relative}/${entry.name}`;
    if (transient.has(child)) continue;
    const from = join(source, entry.name);
    const to = join(target, entry.name);
    const info = lstatSync(from);
    if (info.isSymbolicLink()) {
      symlinkSync(readlinkSync(from), to);
    } else if (info.isDirectory()) {
      copyTrackedTree(from, to, child);
    } else {
      copyFileSync(from, to);
    }
  }
}

let cachedPackageRoot: string | null = null;

function packageRoot(): string {
  if (cachedPackageRoot !== null) return cachedPackageRoot;
  const root = tempDir("dogent-conf-pkg-");
  write(
    root,
    "package.json",
    `${JSON.stringify({ name: "dogent", version: "1.0.0", type: "module" })}\n`,
  );
  write(root, "assets/templates/agents-md-block.md", AGENTS_BLOCK);
  write(root, "assets/templates/gitignore-block.txt", GITIGNORE_BLOCK);
  for (const id of SKILL_IDS) {
    write(
      root,
      `assets/skills/${id}/SKILL.md`,
      `---\nname: ${id}\ndescription: Fixture skill ${id}.\n---\nFixture body.\n`,
    );
  }
  for (const id of AGENT_IDS) {
    write(
      root,
      `assets/agents/${id}.md`,
      `---\ndescription: "Fixture ${id}."\nmode: primary\n---\nFixture body.\n`,
    );
  }
  for (const id of COMMAND_IDS) {
    write(
      root,
      `assets/commands/${id}.md`,
      `---\ndescription: "Fixture ${id}."\n---\nRequest: $ARGUMENTS\n`,
    );
  }
  write(
    root,
    "assets/opencode-plugin/package.json",
    `${JSON.stringify({
      name: "dogent-opencode-plugin",
      version: "1.0.0",
      type: "module",
      exports: { ".": "./index.js" },
    })}\n`,
  );
  write(
    root,
    "dist/opencode-plugin/index.js",
    "export default function fixture() {}\n",
  );
  cachedPackageRoot = root;
  return root;
}

function buildDraft(
  options: { taskId?: string; command?: string; openQuestions?: string } = {},
): string {
  const taskId = options.taskId ?? "T-001";
  const command = options.command ?? TEST_COMMAND;
  const openQuestions = options.openQuestions ?? "";
  return [
    "# Plan",
    "",
    `Task: ${taskId}`,
    "Status: draft",
    "",
    "## Context",
    "- Sources: docs/initial/IMPLEMENTATION_SPEC.md §9.",
    "",
    "## Goal",
    "Model workflow inspection and recovery commands.",
    "",
    "## Approach",
    "- Selected approach: read-only snapshot and shared validators.",
    "",
    "## Acceptance Criteria",
    "- [AC-1] Command output is deterministic.",
    "",
    "## Scope",
    "- In: src/commands/plan-common.ts.",
    "- Out: filesystem writes outside transactions.",
    "",
    "## Steps",
    "1. Inspect state.",
    "2. Report diagnostics.",
    "",
    "## Verification",
    `Command: ${command}`,
    "Expected: exit code 0.",
    "Criterion checks:",
    "- AC-1: integration test asserts deterministic output.",
    "",
    "## Definition of Done",
    "- Tests pass.",
    "",
    "## Assumptions",
    "- None.",
    "",
    "## Risks",
    "- None.",
    "",
    "## Open questions",
    ...(openQuestions === "" ? [] : [openQuestions]),
    "",
  ].join("\n");
}

function writeBacklog(
  root: string,
  stage: string,
  tasks: Array<{ id: string; status: string; test?: string }> = [],
): void {
  const lines = ["# Backlog", "", `Stage: ${stage}`, ""];
  for (const task of tasks) {
    lines.push(
      `- [${task.status}] [${task.id}] Task ${task.id} | Files: src/commands/plan-common.ts | Test: ${task.test ?? TEST_COMMAND}`,
    );
  }
  lines.push("");
  write(root, "docs/BACKLOG.md", lines.join("\n"));
}

function writeRoadmap(
  root: string,
  stages: Array<{ id: string; status: "planned" | "in-progress" | "done" }>,
): void {
  const lines = ["# Roadmap", ""];
  for (const stage of stages) {
    lines.push(`## ${stage.id} — Stage ${stage.id}`);
    lines.push(`Status: ${stage.status}`);
    lines.push(`Outcome: Deliver ${stage.id}.`);
    lines.push("Exit criteria:");
    lines.push(`- ${stage.id} is verified.`);
    lines.push("");
  }
  write(root, "docs/ROADMAP.md", lines.join("\n"));
}

function hashPlan(text: string): string {
  const result = computePlanApprovalHash(text);
  if (!result.ok) throw new Error("fixture PLAN must be hashable");
  return result.hash;
}

function approvalRecord(
  taskId: string,
  planHash: string,
  approvedAt = APPROVED_AT,
): { taskId: string; planHash: string; approvedAt: string } {
  return { taskId, planHash, approvedAt };
}

function writeApprovals(
  root: string,
  records: Array<{ taskId: string; planHash: string; approvedAt: string }>,
): void {
  write(
    root,
    ".dogent/approvals.json",
    serializeApprovals({ version: 1, approvals: records }),
  );
}

function writeApprovedPlan(
  root: string,
  draft: string,
  status: "approved" | "in-progress" = "approved",
  taskId = "T-001",
): string {
  const hash = hashPlan(draft);
  const approved = serializeApprovedPlan(draft, {
    approvedAt: APPROVED_AT,
    approvedHash: hash,
  });
  const planText =
    status === "in-progress" ? serializeInProgressPlan(approved) : approved;
  write(root, "docs/PLAN.md", planText);
  writeApprovals(root, [approvalRecord(taskId, hash)]);
  return planText;
}

function writeArchive(root: string, taskId: string): void {
  const draft = buildDraft({ taskId });
  const hash = hashPlan(draft);
  const approved = serializeApprovedPlan(draft, {
    approvedAt: APPROVED_AT,
    approvedHash: hash,
  });
  write(
    root,
    `docs/plans/${taskId}.md`,
    serializeArchivedPlan(approved, { completedAt: COMPLETED_AT }),
  );
}

function writeLock(root: string, record: unknown): void {
  write(root, ".dogent/cli.lock", `${JSON.stringify(record)}\n`);
}

function lockRecord(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    pid: 999999,
    hostname: osHostname(),
    startedAt: new Date(NOW_MS - 60_000).toISOString(),
    command: "sync",
    ...overrides,
  };
}

function activeLock(root: string): void {
  writeLock(
    root,
    lockRecord({
      pid: process.pid,
      startedAt: new Date(NOW_MS).toISOString(),
    }),
  );
}

function readJournal(root: string, transactionId: string): TransactionJournal {
  return JSON.parse(
    readFileSync(
      join(root, `.dogent/transactions/${transactionId}/journal.json`),
      "utf8",
    ),
  ) as TransactionJournal;
}

function writeJournal(
  root: string,
  transactionId: string,
  journal: TransactionJournal,
): void {
  write(
    root,
    `.dogent/transactions/${transactionId}/journal.json`,
    `${JSON.stringify(journal)}\n`,
  );
}

function stageFixtureTransaction(
  root: string,
  transactionId: string,
  targets: TransactionTarget[],
): void {
  const result = stageTransaction(root, {
    command: "sync",
    targets,
    transactionId,
    now: () => NOW_MS,
  });
  if (!result.ok) {
    throw new Error(
      `failed to stage fixture transaction: ${result.diagnostics.map((item) => item.code).join(",")}`,
    );
  }
}

const BASE_RESULT = (options: ShellCommandOptions): ShellCommandResult => ({
  command: options.command,
  cwd: options.cwd,
  exitCode: 0,
  signal: null,
  timedOut: false,
  terminationConfirmed: null,
  stdout: "",
  stderr: "",
  outputTruncated: false,
  spawnError: null,
});

function fakeShell(
  handler: (
    options: ShellCommandOptions,
  ) => Partial<ShellCommandResult> | Promise<Partial<ShellCommandResult>>,
): ShellRunner {
  return async (options) => {
    const base = BASE_RESULT(options);
    if (options.command.startsWith("git ")) return base;
    return { ...base, ...(await handler(options)) };
  };
}

interface ScenarioRuntime {
  confirm?: (message: string) => Promise<boolean> | boolean;
  isInteractive?: boolean;
  applyHooks?: ApplyHooks;
  shell?: ShellRunner;
  nodeVersion?: string;
  probeCommand?: (command: string) => boolean;
  packageVersion?: string;
}

interface Scenario {
  root: string;
  runtime?: ScenarioRuntime;
}

async function installedProject(
  prefix: string,
  targets?: readonly string[],
): Promise<string> {
  const root = tempDir(`dogent-conf-${prefix}-`);
  const args = ["init", "--yes", "--json"];
  if (targets !== undefined) {
    args.push("--targets", targets.join(","));
  }
  const result = await runCli(args, {
    cwd: root,
    registry: [
      createInitCommand({
        packageRoot: packageRoot(),
        packageVersion: "1.0.0",
        now: () => NOW_MS,
      }),
    ],
    stdout: () => {},
    stderr: () => {},
  });
  assert.equal(result.exitCode, 0, JSON.stringify(result.response));
  return root;
}

function buildRegistry(scenario: Scenario): CommandRegistration[] {
  const pkg = packageRoot();
  const runtimeOptions = scenario.runtime ?? {};
  const packageVersion = runtimeOptions.packageVersion ?? "1.0.0";
  const runtime: PlanRuntimeOptions = {
    now: () => NOW_MS,
    ...(runtimeOptions.confirm === undefined
      ? {}
      : { confirm: runtimeOptions.confirm }),
    ...(runtimeOptions.isInteractive === undefined
      ? {}
      : { isInteractive: runtimeOptions.isInteractive }),
    ...(runtimeOptions.applyHooks === undefined
      ? {}
      : { applyHooks: runtimeOptions.applyHooks }),
  };
  return [
    createInitCommand({
      packageRoot: pkg,
      packageVersion,
      now: () => NOW_MS,
    }),
    createSyncCommand({
      packageRoot: pkg,
      packageVersion,
      now: () => NOW_MS,
      ...(runtimeOptions.confirm === undefined
        ? {}
        : { confirm: runtimeOptions.confirm }),
      ...(runtimeOptions.isInteractive === undefined
        ? {}
        : { isInteractive: runtimeOptions.isInteractive }),
    }),
    createCheckCommand({
      packageRoot: pkg,
      packageVersion,
      now: () => NOW_MS,
    }),
    createDoctorCommand({
      packageRoot: pkg,
      packageVersion,
      now: () => NOW_MS,
      nodeVersion: runtimeOptions.nodeVersion ?? "v22.15.0",
      probeCommand:
        runtimeOptions.probeCommand ??
        ((command) => command === "git" || command === "opencode"),
    }),
    createStatusCommand({ now: () => NOW_MS }),
    createRecoverCommand({ now: () => NOW_MS }),
    createPlanApproveCommand(runtime),
    createPlanReviseCommand(runtime),
    createPlanDiscardCommand(runtime),
    createPlanStartCommand(runtime),
    createTaskDoneCommand({
      ...runtime,
      ...(runtimeOptions.shell === undefined
        ? {}
        : { shell: runtimeOptions.shell }),
    }),
    createStageNextCommand(runtime),
  ];
}

async function draftPlanProject(prefix: string): Promise<string> {
  const root = await installedProject(prefix);
  writeBacklog(root, "M1", [{ id: "T-001", status: " " }]);
  write(root, "docs/PLAN.md", buildDraft());
  return root;
}

async function roadmapProject(
  prefix: string,
  stages: Array<{ id: string; status: "planned" | "in-progress" | "done" }>,
  stage: string,
  tasks: Array<{ id: string; status: string; test?: string }> = [],
): Promise<string> {
  const root = await installedProject(prefix);
  writeRoadmap(root, stages);
  writeBacklog(root, stage, tasks);
  return root;
}

async function taskDoneScenario(
  prefix: string,
  command: string,
  shell?: ShellRunner,
): Promise<Scenario> {
  const root = await installedProject(prefix);
  writeBacklog(root, "M1", [
    { id: "T-001", status: "~", test: command },
  ]);
  writeApprovedPlan(root, buildDraft({ command }), "in-progress");
  return {
    root,
    runtime: shell === undefined ? {} : { shell },
  };
}

const SCENARIOS: Record<string, () => Scenario | Promise<Scenario>> = {
  clean: () => ({ root: tempDir("dogent-conf-clean-") }),
  installed: async () => ({ root: await installedProject("installed") }),
  "installed-agents-md": async () => ({
    root: await installedProject("agents-md", ["agents-md"]),
  }),
  "package-mismatch": async () => ({
    root: await installedProject("pkg-mismatch"),
    runtime: { packageVersion: "1.1.0" },
  }),
  "init-collision": () => {
    const root = tempDir("dogent-conf-init-collision-");
    write(root, ".opencode/skills/dogent-roadmap/SKILL.md", "existing\n");
    return { root };
  },
  "init-invalid-config": () => {
    const root = tempDir("dogent-conf-init-config-");
    write(root, "opencode.jsonc", "{ invalid\n");
    return { root };
  },
  "init-partial": async () => {
    const root = await installedProject("init-partial");
    unlinkSync(join(root, "dogent.lock.json"));
    return { root };
  },
  "sync-drift": async () => {
    const root = await installedProject("sync-drift");
    write(
      root,
      ".opencode/skills/dogent-backlog/SKILL.md",
      "locally modified\n",
    );
    return { root };
  },
  "lock-active": async () => {
    const root = await installedProject("lock-active");
    activeLock(root);
    return { root };
  },
  "lock-stale": async () => {
    const root = await installedProject("lock-stale");
    writeLock(root, lockRecord());
    return { root };
  },
  "pending-tx": async () => {
    const root = await installedProject("pending-tx");
    stageFixtureTransaction(root, "tx-pending", [
      { path: "work/new.txt", content: "staged\n" },
    ]);
    return { root };
  },
  "recover-rollback": async () => {
    const root = await installedProject("recover-rollback");
    write(root, "work/a.txt", "old A\n");
    write(root, "work/b.txt", "old B\n");
    stageFixtureTransaction(root, "tx-rollback", [
      { path: "work/a.txt", content: "new A\n" },
      { path: "work/new.txt", content: "created\n" },
    ]);
    const rollbackJournal = readJournal(root, "tx-rollback");
    rollbackJournal.state = "applying";
    writeJournal(root, "tx-rollback", rollbackJournal);
    write(root, "work/a.txt", "new A\n");
    write(root, "work/new.txt", "created\n");
    stageFixtureTransaction(root, "tx-committed", [
      { path: "work/c.txt", content: "new C\n" },
    ]);
    const committedJournal = readJournal(root, "tx-committed");
    committedJournal.state = "committed";
    writeJournal(root, "tx-committed", committedJournal);
    write(root, "work/c.txt", "new C\n");
    return { root };
  },
  "recover-conflict": async () => {
    const root = await installedProject("recover-conflict");
    write(root, "work/a.txt", "old A\n");
    write(root, "work/b.txt", "old B\n");
    stageFixtureTransaction(root, "tx-conflict", [
      { path: "work/a.txt", content: "new A\n" },
      { path: "work/b.txt", content: "new B\n" },
    ]);
    const journal = readJournal(root, "tx-conflict");
    journal.state = "applying";
    writeJournal(root, "tx-conflict", journal);
    write(root, "work/a.txt", "new A\n");
    write(root, "work/b.txt", "manual B\n");
    return { root };
  },
  "recovery-only": () => {
    const root = tempDir("dogent-conf-recovery-only-");
    stageFixtureTransaction(root, "tx-only", [
      { path: "work/new.txt", content: "created\n" },
    ]);
    const journal = readJournal(root, "tx-only");
    journal.state = "applying";
    writeJournal(root, "tx-only", journal);
    write(root, "work/new.txt", "created\n");
    return { root };
  },
  "malformed-plugin": async () => {
    const root = await installedProject("malformed-plugin");
    write(root, ".opencode/dogent/plugin/package.json", "{broken");
    return { root };
  },
  "draft-plan": async () => ({ root: await draftPlanProject("draft-plan") }),
  "draft-plan-open-questions": async () => {
    const root = await installedProject("draft-open-questions");
    writeBacklog(root, "M1", [{ id: "T-001", status: " " }]);
    write(
      root,
      "docs/PLAN.md",
      buildDraft({ openQuestions: "- Which API should we use?" }),
    );
    return { root };
  },
  "draft-plan-orphan": async () => {
    const root = await draftPlanProject("draft-orphan");
    writeApprovals(root, [approvalRecord("T-001", ORPHAN_HASH)]);
    return { root };
  },
  "draft-plan-with-approvals": async () => {
    const root = await installedProject("draft-approvals");
    writeBacklog(root, "M1", [{ id: "T-001", status: " " }]);
    const draft = buildDraft();
    write(root, "docs/PLAN.md", draft);
    writeApprovals(root, [
      approvalRecord("T-001", hashPlan(draft)),
      approvalRecord("T-002", ORPHAN_HASH),
    ]);
    return { root };
  },
  "draft-plan-declined": async () => {
    const root = await draftPlanProject("draft-declined");
    return { root, runtime: { isInteractive: true, confirm: () => false } };
  },
  "draft-plan-active-lock": async () => {
    const root = await draftPlanProject("draft-active-lock");
    activeLock(root);
    return { root };
  },
  "draft-plan-pending-tx": async () => {
    const root = await draftPlanProject("draft-pending-tx");
    stageFixtureTransaction(root, "tx-pending-plan", [
      { path: "work/pending.txt", content: "pending\n" },
    ]);
    return { root };
  },
  "draft-plan-recovery-conflict": async () => {
    const root = await draftPlanProject("draft-recovery-conflict");
    write(root, ".dogent/transactions/bad/journal.json", "not-json\n");
    return { root };
  },
  "approved-plan": async () => {
    const root = await installedProject("approved-plan");
    writeBacklog(root, "M1", [{ id: "T-001", status: " " }]);
    writeApprovedPlan(root, buildDraft(), "approved");
    return { root };
  },
  "in-progress-plan": async () => {
    const root = await installedProject("in-progress-plan");
    writeBacklog(root, "M1", [{ id: "T-001", status: "~" }]);
    writeApprovedPlan(root, buildDraft(), "in-progress");
    return { root };
  },
  "approved-plan-mismatch": async () => {
    const root = await installedProject("approved-mismatch");
    writeBacklog(root, "M1", [{ id: "T-001", status: " " }]);
    const plan = writeApprovedPlan(root, buildDraft(), "approved");
    write(
      root,
      "docs/PLAN.md",
      plan.replace(
        "Model workflow inspection and recovery commands.",
        "Changed goal after approval.",
      ),
    );
    return { root };
  },
  "approved-plan-apply-hook": async () => {
    const root = await installedProject("approved-apply-hook");
    writeBacklog(root, "M1", [{ id: "T-001", status: " " }]);
    writeApprovedPlan(root, buildDraft(), "approved");
    return {
      root,
      runtime: {
        applyHooks: {
          afterReplace: (index) => {
            if (index === 0) {
              write(root, ".dogent/approvals.json", "external-change\n");
            }
          },
        },
      },
    };
  },
  "plan-missing": async () => {
    const root = await installedProject("plan-missing");
    writeBacklog(root, "M1", [{ id: "T-001", status: " " }]);
    return { root };
  },
  "task-done-ready": async () =>
    taskDoneScenario("task-done-ready", OK_COMMAND),
  "task-done-declined": async () => {
    const scenario = await taskDoneScenario("task-done-declined", OK_COMMAND);
    return {
      root: scenario.root,
      runtime: { isInteractive: true, confirm: () => false },
    };
  },
  "task-done-failing": async () =>
    taskDoneScenario("task-done-failing", FAIL_COMMAND),
  "task-done-timeout": async () =>
    taskDoneScenario("task-done-timeout", OK_COMMAND, fakeShell(() => ({
      timedOut: true,
      terminationConfirmed: false,
      exitCode: null,
      signal: "SIGTERM",
    }))),
  "task-done-spawn-failure": async () =>
    taskDoneScenario("task-done-spawn-failure", OK_COMMAND, fakeShell(() => ({
      spawnError: "spawn ENOENT",
      exitCode: null,
    }))),
  "task-done-snapshot": async () => {
    const scenario = await taskDoneScenario("task-done-snapshot", OK_COMMAND);
    const root = scenario.root;
    return {
      root,
      runtime: {
        shell: fakeShell(() => {
          write(root, "docs/BACKLOG.md", `${readText(root, "docs/BACKLOG.md")}extra\n`);
          return {};
        }),
      },
    };
  },
  "task-done-pending": async () => {
    const scenario = await taskDoneScenario("task-done-pending", OK_COMMAND);
    const root = scenario.root;
    return {
      root,
      runtime: {
        shell: fakeShell(() => {
          const staged = stageTransaction(root, {
            command: "fixture side effect",
            targets: [
              {
                path: "docs/BACKLOG.md",
                content: "# Backlog\n\nStage: M1\n",
              },
            ],
            now: () => NOW_MS,
          });
          assert.equal(staged.ok, true);
          return {};
        }),
      },
    };
  },
  "roadmap-m1-m2": async () => ({
    root: await roadmapProject(
      "roadmap-m1-m2",
      [
        { id: "M1", status: "in-progress" },
        { id: "M2", status: "planned" },
      ],
      "M1",
    ),
  }),
  "roadmap-m1-m2-locked": async () => {
    const root = await roadmapProject(
      "roadmap-locked",
      [
        { id: "M1", status: "in-progress" },
        { id: "M2", status: "planned" },
      ],
      "M1",
    );
    activeLock(root);
    return { root };
  },
  "roadmap-m1-m2-pending": async () => {
    const root = await roadmapProject(
      "roadmap-pending",
      [
        { id: "M1", status: "in-progress" },
        { id: "M2", status: "planned" },
      ],
      "M1",
    );
    stageFixtureTransaction(root, "tx-pending-stage", [
      { path: "work/new.txt", content: "staged\n" },
    ]);
    return { root };
  },
  "roadmap-final": async () => ({
    root: await roadmapProject(
      "roadmap-final",
      [{ id: "M1", status: "in-progress" }],
      "M1",
    ),
  }),
  "roadmap-complete": async () => ({
    root: await roadmapProject(
      "roadmap-complete",
      [{ id: "M1", status: "done" }],
      "complete",
    ),
  }),
  "roadmap-three-stages": async () => ({
    root: await roadmapProject(
      "roadmap-three",
      [
        { id: "M1", status: "in-progress" },
        { id: "M2", status: "planned" },
        { id: "M3", status: "planned" },
      ],
      "M1",
    ),
  }),
  "roadmap-unfinished": async () => ({
    root: await roadmapProject(
      "roadmap-unfinished",
      [
        { id: "M1", status: "in-progress" },
        { id: "M2", status: "planned" },
      ],
      "M1",
      [{ id: "T-001", status: " " }],
    ),
  }),
  "roadmap-done-archive": async () => {
    const root = await roadmapProject(
      "roadmap-archive",
      [
        { id: "M1", status: "in-progress" },
        { id: "M2", status: "planned" },
      ],
      "M1",
      [{ id: "T-001", status: "x" }],
    );
    writeArchive(root, "T-001");
    return { root };
  },
  "roadmap-active-plan": async () => {
    const root = await roadmapProject(
      "roadmap-active-plan",
      [
        { id: "M1", status: "in-progress" },
        { id: "M2", status: "planned" },
      ],
      "M1",
    );
    write(root, "docs/PLAN.md", buildDraft());
    return { root };
  },
  "stage-next-declined": async () => {
    const root = await roadmapProject(
      "stage-next-declined",
      [
        { id: "M1", status: "in-progress" },
        { id: "M2", status: "planned" },
      ],
      "M1",
    );
    return { root, runtime: { isInteractive: true, confirm: () => false } };
  },
};

interface CaseExpect {
  command: string;
  status: "ok" | "blocked" | "error";
  exitCode: 0 | 1 | 2;
  diagnosticCodes: string[];
  exactDiagnostics?: boolean;
  dataKeys: string[];
  dataEquals?: Record<string, unknown>;
  unchanged?: boolean;
}

interface JsonCase {
  id: string;
  group: string;
  scenario: string;
  argv: string[];
  expect: CaseExpect;
}

const fixture = JSON.parse(
  readFileSync(
    new URL(
      "../../../tests/fixtures/stage2/json-cases.json",
      import.meta.url,
    ),
    "utf8",
  ),
) as { version: number; description: string; cases: JsonCase[] };

const RESPONSE_KEYS = [
  "command",
  "data",
  "diagnostics",
  "exitCode",
  "schemaVersion",
  "status",
].sort();
const DIAGNOSTIC_KEYS = [
  "category",
  "code",
  "line",
  "message",
  "path",
  "remediation",
  "severity",
].sort();

const CATEGORY_RANK = new Map<string, number>(
  DIAGNOSTIC_CATEGORY_ORDER.map((value, index) => [value, index]),
);
const SEVERITY_RANK = new Map<string, number>(
  DIAGNOSTIC_SEVERITY_ORDER.map((value, index) => [value, index]),
);

function compareDiagnostics(a: Diagnostic, b: Diagnostic): number {
  const category =
    (CATEGORY_RANK.get(a.category) ?? 99) - (CATEGORY_RANK.get(b.category) ?? 99);
  if (category !== 0) return category;
  const severity =
    (SEVERITY_RANK.get(a.severity) ?? 99) - (SEVERITY_RANK.get(b.severity) ?? 99);
  if (severity !== 0) return severity;
  if (a.path !== b.path) {
    if (a.path === null) return 1;
    if (b.path === null) return -1;
    return a.path < b.path ? -1 : 1;
  }
  if (a.line !== b.line) {
    if (a.line === null) return 1;
    if (b.line === null) return -1;
    return a.line - b.line;
  }
  if (a.code !== b.code) return a.code < b.code ? -1 : 1;
  if (a.message !== b.message) return a.message < b.message ? -1 : 1;
  return 0;
}

function diagnosticCodes(response: unknown): string[] {
  return ((response as { diagnostics: Diagnostic[] }).diagnostics ?? []).map(
    (item) => item.code,
  );
}

function assertRelativePath(path: string, label: string): void {
  assert.equal(path.startsWith("/"), false, `${label}: absolute path ${path}`);
  assert.equal(path.includes("\\"), false, `${label}: backslash path ${path}`);
  assert.equal(path === posix.normalize(path), true, `${label}: non-normalized path ${path}`);
  assert.equal(path.startsWith("../"), false, `${label}: escaping path ${path}`);
}

function assertResponseContract(stdout: string, response: unknown): void {
  assert.equal(typeof response, "object");
  assert.ok(response !== null && !Array.isArray(response));
  const body = response as Record<string, unknown>;
  assert.deepEqual(Object.keys(body).sort(), RESPONSE_KEYS);
  assert.equal(body.schemaVersion, 1);
  assert.equal(typeof body.command, "string");
  assert.ok((body.command as string).length > 0);
  assert.ok(["ok", "blocked", "error"].includes(body.status as string));
  assert.ok([0, 1, 2].includes(body.exitCode as number));
  assert.equal(
    body.exitCode,
    { ok: 0, blocked: 1, error: 2 }[body.status as "ok" | "blocked" | "error"],
  );

  const data = body.data;
  assert.equal(typeof data, "object");
  assert.ok(data !== null && !Array.isArray(data));
  assert.equal(Object.getPrototypeOf(data), Object.prototype);

  assert.ok(Array.isArray(body.diagnostics));
  for (const item of body.diagnostics as unknown[]) {
    assert.equal(typeof item, "object");
    assert.ok(item !== null && !Array.isArray(item));
    const diagnostic = item as Record<string, unknown>;
    assert.deepEqual(Object.keys(diagnostic).sort(), DIAGNOSTIC_KEYS);
    assert.equal(typeof diagnostic.code, "string");
    assert.ok((diagnostic.code as string).length > 0);
    assert.ok(CATEGORY_RANK.has(diagnostic.category as string));
    assert.ok(SEVERITY_RANK.has(diagnostic.severity as string));
    assert.equal(typeof diagnostic.message, "string");
    assert.ok((diagnostic.message as string).length > 0);
    if (diagnostic.severity === "info") {
      assert.ok(
        diagnostic.remediation === null ||
          (typeof diagnostic.remediation === "string" &&
            diagnostic.remediation.length > 0),
      );
    } else {
      assert.equal(typeof diagnostic.remediation, "string");
      assert.ok((diagnostic.remediation as string).length > 0);
    }
    if (diagnostic.path !== null) {
      assert.equal(typeof diagnostic.path, "string");
      assert.ok((diagnostic.path as string).length > 0);
      assertRelativePath(diagnostic.path as string, String(diagnostic.code));
    }
    if (diagnostic.line !== null) {
      assert.equal(Number.isInteger(diagnostic.line), true);
      assert.ok((diagnostic.line as number) > 0);
    }
  }
  const sorted = [...(body.diagnostics as Diagnostic[])].sort(
    compareDiagnostics,
  );
  assert.deepEqual(body.diagnostics, sorted);

  assert.equal(stdout.endsWith("\n"), true);
  assert.equal(stdout.indexOf("\n"), stdout.length - 1);
  assert.equal(stdout, `${JSON.stringify(body)}\n`);
  assert.deepEqual(JSON.parse(stdout), body);
}

async function runScenarioCli(
  scenario: Scenario,
  argv: readonly string[],
): Promise<{ exitCode: number; response: any; stdout: string; stderr: string }> {
  const tokens = argv.includes("--json") ? [...argv] : [...argv, "--json"];
  let stdout = "";
  let stderr = "";
  const result = await runCli(tokens, {
    cwd: scenario.root,
    registry: buildRegistry(scenario),
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
  });
  return {
    exitCode: result.exitCode,
    response: result.response as any,
    stdout,
    stderr,
  };
}

async function executeCase(entry: JsonCase): Promise<void> {
  const builder = SCENARIOS[entry.scenario];
  assert.ok(builder !== undefined, `unknown scenario '${entry.scenario}'`);
  const scenario = await builder();
  const before = tree(scenario.root);
  const outcome = await runScenarioCli(scenario, entry.argv);
  assert.equal(outcome.stderr, "", `${entry.id}: stderr must be empty`);
  assertResponseContract(outcome.stdout, outcome.response);
  assert.equal(outcome.exitCode, entry.expect.exitCode, entry.id);
  assert.equal(outcome.response.exitCode, entry.expect.exitCode, entry.id);
  assert.equal(outcome.response.command, entry.expect.command, entry.id);
  assert.equal(outcome.response.status, entry.expect.status, entry.id);

  const actualCodes = diagnosticCodes(outcome.response);
  if (entry.expect.exactDiagnostics === true) {
    assert.deepEqual(
      [...new Set(actualCodes)].sort(),
      [...new Set(entry.expect.diagnosticCodes)].sort(),
      `${entry.id}: exact diagnostic codes`,
    );
  } else {
    for (const code of entry.expect.diagnosticCodes) {
      assert.ok(
        actualCodes.includes(code),
        `${entry.id}: expected diagnostic ${code} in ${JSON.stringify(actualCodes)}`,
      );
    }
  }

  const data = outcome.response.data as Record<string, unknown>;
  for (const key of entry.expect.dataKeys) {
    assert.equal(
      Object.prototype.hasOwnProperty.call(data, key),
      true,
      `${entry.id}: data.${key} must be present`,
    );
  }
  if (entry.expect.dataEquals !== undefined) {
    for (const [key, value] of Object.entries(entry.expect.dataEquals)) {
      assert.deepEqual(data[key], value, `${entry.id}: data.${key}`);
    }
  }
  if (entry.expect.unchanged === true) {
    assert.deepEqual(tree(scenario.root), before, `${entry.id}: tree changed`);
  }
}

assert.equal(fixture.version, 1);
assert.ok(fixture.cases.length > 0);
assert.equal(
  new Set(fixture.cases.map((entry) => entry.id)).size,
  fixture.cases.length,
);

for (const entry of fixture.cases) {
  test(`conformance ${entry.group}: ${entry.id}`, async () => {
    await executeCase(entry);
  });
}

test("cross-clone shared approvals are honored, invalidated by PLAN changes and excluded from managed .gitignore", async () => {
  const rootA = await installedProject("clone-source");
  writeBacklog(rootA, "M1", [{ id: "T-001", status: " " }]);
  writeApprovedPlan(rootA, buildDraft(), "approved");
  assert.equal(existsSync(join(rootA, ".dogent/cli.lock")), false);

  const gitignore = readText(rootA, ".gitignore");
  for (const entry of [
    "/.dogent/backups/",
    "/.dogent/transactions/",
    "/.dogent/cli.lock",
    "/.dogent/audit.log",
  ]) {
    assert.ok(gitignore.includes(entry), `managed block entry ${entry}`);
  }
  assert.equal(gitignore.includes("approvals.json"), false);

  const rootB = tempDir("dogent-conf-clone-b-");
  copyTrackedTree(rootA, rootB);
  assert.equal(readText(rootB, ".gitignore"), gitignore);
  assert.equal(readText(rootB, ".dogent/approvals.json"), readText(rootA, ".dogent/approvals.json"));

  const cloneB = await runScenarioCli({ root: rootB }, [
    "plan",
    "start",
    "--json",
  ]);
  assert.equal(cloneB.stderr, "");
  assertResponseContract(cloneB.stdout, cloneB.response);
  assert.equal(cloneB.exitCode, 0, JSON.stringify(cloneB.response));
  assert.equal(cloneB.response.status, "ok");
  assert.equal(cloneB.response.command, "plan start");
  assert.equal(cloneB.response.data.taskId, "T-001");
  assert.equal(cloneB.response.data.alreadyStarted, false);
  assert.match(readText(rootB, "docs/PLAN.md"), /Status: in-progress/);
  assert.match(readText(rootB, "docs/BACKLOG.md"), /- \[~\] \[T-001\]/);

  const rootC = tempDir("dogent-conf-clone-c-");
  copyTrackedTree(rootA, rootC);
  const sharedPlan = readText(rootC, "docs/PLAN.md");
  write(
    rootC,
    "docs/PLAN.md",
    sharedPlan.replace(
      "Model workflow inspection and recovery commands.",
      "Changed goal after sharing.",
    ),
  );
  const beforeC = tree(rootC);
  const cloneC = await runScenarioCli({ root: rootC }, [
    "plan",
    "start",
    "--json",
  ]);
  assert.equal(cloneC.stderr, "");
  assertResponseContract(cloneC.stdout, cloneC.response);
  assert.equal(cloneC.exitCode, 1, JSON.stringify(cloneC.response));
  assert.equal(cloneC.response.status, "blocked");
  assert.ok(diagnosticCodes(cloneC.response).includes("WORKFLOW_APPROVAL_MISMATCH"));
  assert.deepEqual(tree(rootC), beforeC);
});

test("approval map writes and rewrites use canonical compact key-ordered LF bytes", async () => {
  const root = await installedProject("canonical-approvals");
  writeBacklog(root, "M1", [{ id: "T-001", status: " " }]);
  const draft = buildDraft();
  write(root, "docs/PLAN.md", draft);
  const expectedHash = hashPlan(draft);

  const approved = await runScenarioCli({ root }, [
    "plan",
    "approve",
    "T-001",
    "--yes",
    "--json",
  ]);
  assert.equal(approved.exitCode, 0, JSON.stringify(approved.response));
  const approvedAt = new Date(NOW_MS).toISOString();
  const expectedApproved = serializeApprovals({
    version: 1,
    approvals: [approvalRecord("T-001", expectedHash, approvedAt)],
  });
  assert.equal(readText(root, ".dogent/approvals.json"), expectedApproved);
  assert.ok(expectedApproved.startsWith('{"version":1,"approvals":{"T-001":{"taskId":"T-001","planHash":"'));
  assert.equal(expectedApproved.endsWith("}}\n"), true);
  assert.equal(expectedApproved.split("\n").length, 2);
  assert.equal(expectedApproved.includes(" "), false);
  assert.equal(expectedApproved.includes("\r"), false);

  const rewriteRoot = await installedProject("canonical-rewrite");
  writeBacklog(rewriteRoot, "M1", [{ id: "T-001", status: " " }]);
  write(rewriteRoot, "docs/PLAN.md", draft);
  writeApprovals(rewriteRoot, [
    approvalRecord("T-001", expectedHash),
    approvalRecord("T-003", "c".repeat(64)),
    approvalRecord("T-002", "b".repeat(64)),
  ]);
  const discarded = await runScenarioCli({ root: rewriteRoot }, [
    "plan",
    "discard",
    "T-001",
    "--yes",
    "--json",
  ]);
  assert.equal(discarded.exitCode, 0, JSON.stringify(discarded.response));
  const remaining = serializeApprovals({
    version: 1,
    approvals: [
      approvalRecord("T-002", "b".repeat(64)),
      approvalRecord("T-003", "c".repeat(64)),
    ],
  });
  assert.equal(readText(rewriteRoot, ".dogent/approvals.json"), remaining);
  assert.ok(remaining.indexOf('"T-002"') < remaining.indexOf('"T-003"'));
  assert.equal(remaining.includes(" "), false);
  assert.equal(remaining.endsWith("}}\n"), true);
  assert.equal(remaining.split("\n").length, 2);
});
