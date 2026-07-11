import assert from "node:assert/strict";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { hostname as osHostname, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { runCli, type CommandRegistration } from "../../src/cli.js";
import { createInitCommand } from "../../src/commands/init.js";
import {
  TASK_DONE_VERIFICATION_ENV,
  createTaskDoneCommand,
  type TaskDoneRuntimeOptions,
  type ShellRunner,
} from "../../src/commands/task-done.js";
import { createStageNextCommand } from "../../src/commands/stage-next.js";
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
import { stageTransaction } from "../../src/io/transaction.js";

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

const NOW_MS = Date.parse("2026-12-20T10:00:00.000Z");
const APPROVED_AT = "2026-12-20T09:00:00Z";
const COMPLETED_AT = "2026-12-20T09:30:00Z";
const OK_COMMAND = `"${process.execPath}" -e "process.exit(0)"`;
const FAIL_COMMAND = `"${process.execPath}" -e "process.exit(1)"`;

function tempDir(prefix: string): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

function write(root: string, relativePath: string, content: string): void {
  const absolute = join(root, relativePath);
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, content);
}

function read(root: string, relativePath: string): string {
  return readFileSync(join(root, relativePath), "utf8");
}

function tree(root: string): Record<string, string> {
  const result: Record<string, string> = {};
  const visit = (relative: string): void => {
    const absolute = relative === "" ? root : join(root, relative);
    for (const entry of readdirSync(absolute, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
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

function packageFixture(prefix: string): string {
  const root = tempDir(prefix);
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
  write(root, "dist/opencode-plugin/index.js", "export default function fixture() {}\n");
  return root;
}

async function initProject(prefix: string): Promise<string> {
  const pkg = packageFixture(`${prefix}-pkg-`);
  const root = tempDir(`${prefix}-`);
  const result = await runCli(["init", "--yes", "--json"], {
    cwd: root,
    registry: [createInitCommand({ packageRoot: pkg })],
    stdout: () => {},
    stderr: () => {},
  });
  assert.equal(result.exitCode, 0, JSON.stringify(result.response));
  return root;
}

interface CliOutcome {
  exitCode: number;
  response: any;
}

async function runRegistration(
  registration: CommandRegistration,
  root: string,
  args: readonly string[],
): Promise<CliOutcome> {
  const tokens = registration.name.split(" ");
  const result = await runCli([...tokens, ...args], {
    cwd: root,
    registry: [registration],
    stdout: () => {},
    stderr: () => {},
  });
  return { exitCode: result.exitCode, response: result.response as any };
}

function diagnosticCodes(response: any): string[] {
  return (response.diagnostics as Array<{ code: string }>).map((item) => item.code);
}

function buildDraft(
  options: { taskId?: string; command?: string } = {},
): string {
  const taskId = options.taskId ?? "T-010";
  const command = options.command ?? OK_COMMAND;
  return [
    "# Plan",
    "",
    `Task: ${taskId}`,
    "Status: draft",
    "",
    "## Context",
    "- Sources: SPEC §9.12.",
    "",
    "## Goal",
    "Close a verified task.",
    "",
    "## Approach",
    "- Selected approach: run the exact verification command.",
    "",
    "## Acceptance Criteria",
    "- [AC-1] The task closes only after verification.",
    "",
    "## Scope",
    "- In: src/commands/task-done.ts.",
    "- Out: unrelated commands.",
    "",
    "## Steps",
    "1. Verify.",
    "2. Close.",
    "",
    "## Verification",
    `Command: ${command}`,
    "Expected: exit code 0.",
    "Criterion checks:",
    "- AC-1: integration test asserts closure.",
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
    "",
  ].join("\n");
}

function hashPlan(text: string): string {
  const result = computePlanApprovalHash(text);
  if (!result.ok) throw new Error("fixture PLAN must be hashable");
  return result.hash;
}

function writeApprovedInProgressPlan(
  root: string,
  draft: string,
  taskId = "T-010",
): void {
  const hash = hashPlan(draft);
  const approved = serializeApprovedPlan(draft, {
    approvedAt: APPROVED_AT,
    approvedHash: hash,
  });
  write(root, "docs/PLAN.md", serializeInProgressPlan(approved));
  write(
    root,
    ".dogent/approvals.json",
    serializeApprovals({
      version: 1,
      approvals: [{ taskId, planHash: hash, approvedAt: APPROVED_AT }],
    }),
  );
}

function writeBacklog(
  root: string,
  stage: string,
  tasks: Array<{ id: string; status: string; test?: string }> = [],
): void {
  const lines = ["# Backlog", "", `Stage: ${stage}`, ""];
  for (const task of tasks) {
    lines.push(
      `- [${task.status}] [${task.id}] Task ${task.id} | Files: src/cli.ts | Test: ${task.test ?? OK_COMMAND}`,
    );
  }
  lines.push("");
  write(root, "docs/BACKLOG.md", lines.join("\n"));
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
  handler: (options: ShellCommandOptions) => Partial<ShellCommandResult> | Promise<Partial<ShellCommandResult>>,
): ShellRunner {
  return async (options) => {
    const base = BASE_RESULT(options);
    if (options.command.startsWith("git ")) return base;
    return { ...base, ...(await handler(options)) };
  };
}

async function runTaskDone(
  root: string,
  args: readonly string[],
  options: TaskDoneRuntimeOptions = {},
): Promise<CliOutcome> {
  return runRegistration(
    createTaskDoneCommand({ now: () => NOW_MS, ...options }),
    root,
    args,
  );
}

async function runStageNext(
  root: string,
  args: readonly string[],
): Promise<CliOutcome> {
  return runRegistration(createStageNextCommand({ now: () => NOW_MS }), root, args);
}

async function taskDoneProject(prefix: string): Promise<string> {
  const root = await initProject(prefix);
  writeBacklog(root, "M1", [{ id: "T-010", status: "~", test: OK_COMMAND }]);
  writeApprovedInProgressPlan(root, buildDraft());
  return root;
}

test("task done closes an in-progress task through a real verification command", async () => {
  const root = await taskDoneProject("task-done-ok-");
  const outcome = await runTaskDone(root, ["--yes", "--json"]);
  assert.equal(outcome.exitCode, 0, JSON.stringify(outcome.response));
  assert.equal(outcome.response.data.taskId, "T-010");
  assert.equal(outcome.response.data.closed, true);
  assert.deepEqual(outcome.response.data.snapshot, { unchanged: true, changedPaths: [] });
  assert.equal(outcome.response.data.verification.command, OK_COMMAND);
  assert.equal(outcome.response.data.verification.exitCode, 0);
  assert.equal(existsSync(join(root, "docs/PLAN.md")), false);
  assert.match(read(root, "docs/plans/T-010.md"), /Status: done/);
  assert.match(read(root, "docs/plans/T-010.md"), /CompletedAt: /);
  assert.match(read(root, "docs/BACKLOG.md"), /- \[x\] \[T-010\]/);
  const approvals = JSON.parse(read(root, ".dogent/approvals.json"));
  assert.equal(approvals.approvals["T-010"], undefined);
});

test("task done marks the verification environment to refuse recursive invocation", async () => {
  const root = await taskDoneProject("task-done-recursion-env-");
  let observed: string | undefined;
  const outcome = await runTaskDone(root, ["--yes", "--json"], {
    shell: fakeShell((options) => {
      observed = options.env?.[TASK_DONE_VERIFICATION_ENV];
      return {};
    }),
  });
  assert.equal(outcome.exitCode, 0, JSON.stringify(outcome.response));
  assert.equal(observed, root);
});

test("task done refuses to run inside its own verification command", async () => {
  const root = await taskDoneProject("task-done-recursion-");
  const before = tree(root);
  const previous = process.env[TASK_DONE_VERIFICATION_ENV];
  process.env[TASK_DONE_VERIFICATION_ENV] = root;
  let outcome: CliOutcome;
  try {
    outcome = await runTaskDone(root, ["--yes", "--json"]);
  } finally {
    if (previous === undefined) delete process.env[TASK_DONE_VERIFICATION_ENV];
    else process.env[TASK_DONE_VERIFICATION_ENV] = previous;
  }
  assert.equal(outcome.exitCode, 1, JSON.stringify(outcome.response));
  assert.ok(diagnosticCodes(outcome.response).includes("TASK_DONE_RECURSION"));
  assert.deepEqual(tree(root), before);
});

test("task done requires --yes or an interactive confirmation", async () => {
  const root = await taskDoneProject("task-done-yes-");
  const before = tree(root);
  const outcome = await runTaskDone(root, ["--json"], { isInteractive: false });
  assert.equal(outcome.exitCode, 2, JSON.stringify(outcome.response));
  assert.deepEqual(tree(root), before);
});

test("task done respects a declined confirmation", async () => {
  const root = await taskDoneProject("task-done-decline-");
  const before = tree(root);
  const outcome = await runTaskDone(root, ["--json"], {
    confirm: () => false,
    isInteractive: true,
  });
  assert.equal(outcome.exitCode, 1, JSON.stringify(outcome.response));
  assert.deepEqual(tree(root), before);
});

test("task done refuses when a workflow input changes during verification", async () => {
  const root = await taskDoneProject("task-done-snapshot-");
  const planBefore = read(root, "docs/PLAN.md");
  const approvalsBefore = read(root, ".dogent/approvals.json");
  const roadmapBefore = read(root, "docs/ROADMAP.md");
  const outcome = await runTaskDone(root, ["--yes", "--json"], {
    shell: fakeShell(() => {
      write(root, "docs/BACKLOG.md", `${read(root, "docs/BACKLOG.md")}extra\n`);
      return {};
    }),
  });
  assert.equal(outcome.exitCode, 1, JSON.stringify(outcome.response));
  assert.equal(outcome.response.data.closed, false);
  assert.equal(outcome.response.data.snapshot.unchanged, false);
  assert.ok(outcome.response.data.snapshot.changedPaths.includes("docs/BACKLOG.md"));
  assert.ok(diagnosticCodes(outcome.response).includes("TASK_SNAPSHOT_CHANGED"));
  assert.equal(read(root, "docs/PLAN.md"), planBefore);
  assert.equal(read(root, ".dogent/approvals.json"), approvalsBefore);
  assert.equal(read(root, "docs/ROADMAP.md"), roadmapBefore);
  assert.equal(existsSync(join(root, "docs/PLAN.md")), true);
  assert.equal(existsSync(join(root, ".dogent/cli.lock")), false);
});

test("task done is refused while another process holds the CLI lock", async () => {
  const root = await taskDoneProject("task-done-locked-");
  // A live owner record: the PID is this process, so the lock is "active" and
  // must never be removed by the refused command.
  write(
    root,
    ".dogent/cli.lock",
    `${JSON.stringify({
      pid: process.pid,
      hostname: osHostname(),
      startedAt: new Date(NOW_MS).toISOString(),
      command: "sync",
    })}\n`,
  );
  const before = tree(root);
  const outcome = await runTaskDone(root, ["--yes", "--json"]);
  assert.equal(outcome.exitCode, 2, JSON.stringify(outcome.response));
  assert.ok(diagnosticCodes(outcome.response).includes("LOCK_ACTIVE"));
  assert.deepEqual(tree(root), before);
  assert.equal(existsSync(join(root, "docs/PLAN.md")), true);
});

test("task done preserves evidence when verification leaves a pending transaction", async () => {
  const root = await taskDoneProject("task-done-pending-");
  const outcome = await runTaskDone(root, ["--yes", "--json"], {
    shell: fakeShell(() => {
      const staged = stageTransaction(root, {
        command: "fixture side effect",
        targets: [{ path: "docs/BACKLOG.md", content: "# Backlog\n\nStage: M1\n" }],
        now: () => NOW_MS,
      });
      assert.equal(staged.ok, true);
      return {};
    }),
  });
  assert.equal(outcome.exitCode, 2, JSON.stringify(outcome.response));
  assert.ok(diagnosticCodes(outcome.response).includes("TASK_PENDING_TRANSACTION"));
  assert.equal(existsSync(join(root, "docs/PLAN.md")), true);
  assert.equal(existsSync(join(root, ".dogent/transactions")), true);
});

test("task done maps verification failures to exit codes", async () => {
  const root = await taskDoneProject("task-done-fail-");
  writeBacklog(root, "M1", [
    { id: "T-010", status: "~", test: FAIL_COMMAND },
  ]);
  writeApprovedInProgressPlan(root, buildDraft({ command: FAIL_COMMAND }));
  const failed = await runTaskDone(root, ["--yes", "--json"]);
  assert.equal(failed.exitCode, 1, JSON.stringify(failed.response));
  assert.equal(failed.response.data.closed, false);
  assert.ok(diagnosticCodes(failed.response).includes("TASK_VERIFICATION_FAILED"));

  const spawnFailure = await runTaskDone(root, ["--yes", "--json"], {
    shell: fakeShell(() => ({ spawnError: "spawn ENOENT", exitCode: null })),
  });
  assert.equal(spawnFailure.exitCode, 2, JSON.stringify(spawnFailure.response));

  const timeout = await runTaskDone(root, ["--yes", "--json"], {
    shell: fakeShell(() => ({
      timedOut: true,
      terminationConfirmed: false,
      exitCode: null,
      signal: "SIGTERM",
    })),
  });
  assert.equal(timeout.exitCode, 1, JSON.stringify(timeout.response));
  assert.equal(timeout.response.data.verification.terminationConfirmed, false);
  assert.ok(diagnosticCodes(timeout.response).includes("TASK_VERIFICATION_TIMEOUT"));
});

test("task done releases the CLI lock while verification runs", async () => {
  const root = await taskDoneProject("task-done-lock-");
  let observedReleased = false;
  const outcome = await runTaskDone(root, ["--yes", "--json"], {
    shell: fakeShell(() => {
      observedReleased = !existsSync(join(root, ".dogent/cli.lock"));
      return {};
    }),
  });
  assert.equal(outcome.exitCode, 0, JSON.stringify(outcome.response));
  assert.equal(observedReleased, true);
});

test("task done refuses an existing archive without writes", async () => {
  const root = await taskDoneProject("task-done-archive-");
  writeArchive(root, "T-010");
  const before = tree(root);
  const outcome = await runTaskDone(root, ["--yes", "--json"]);
  assert.equal(outcome.exitCode, 1, JSON.stringify(outcome.response));
  assert.deepEqual(tree(root), before);
});

async function stageNextProject(
  prefix: string,
  options: {
    stages?: Array<{ id: string; status: "planned" | "in-progress" | "done" }>;
    stage?: string;
    tasks?: Array<{ id: string; status: string }>;
  } = {},
): Promise<string> {
  const root = await initProject(prefix);
  writeRoadmap(
    root,
    options.stages ?? [
      { id: "M1", status: "in-progress" },
      { id: "M2", status: "planned" },
    ],
  );
  writeBacklog(root, options.stage ?? "M1", options.tasks ?? []);
  return root;
}

test("stage next advances to the first planned successor", async () => {
  const root = await stageNextProject("stage-next-ok-");
  const outcome = await runStageNext(root, ["--yes", "--json"]);
  assert.equal(outcome.exitCode, 0, JSON.stringify(outcome.response));
  assert.deepEqual(outcome.response.data, {
    fromStage: "M1",
    toStage: "M2",
    archivedTaskCount: 0,
    projectCompleted: false,
    dryRun: false,
  });
  assert.match(read(root, "docs/ROADMAP.md"), /## M1[\s\S]*Status: done/);
  assert.match(read(root, "docs/ROADMAP.md"), /## M2[\s\S]*Status: in-progress/);
  assert.equal(read(root, "docs/BACKLOG.md"), "# Backlog\n\nStage: M2\n");
});

test("stage next dry-run reports the transition without writes", async () => {
  const root = await stageNextProject("stage-next-dry-");
  const before = tree(root);
  const outcome = await runStageNext(root, ["--dry-run", "--json"]);
  assert.equal(outcome.exitCode, 0, JSON.stringify(outcome.response));
  assert.equal(outcome.response.data.dryRun, true);
  assert.equal(outcome.response.data.toStage, "M2");
  assert.deepEqual(tree(root), before);
});

test("stage next completes the final stage", async () => {
  const root = await stageNextProject("stage-next-final-", {
    stages: [{ id: "M1", status: "in-progress" }],
  });
  const outcome = await runStageNext(root, ["--yes", "--json"]);
  assert.equal(outcome.exitCode, 0, JSON.stringify(outcome.response));
  assert.equal(outcome.response.data.projectCompleted, true);
  assert.equal(outcome.response.data.toStage, null);
  assert.equal(read(root, "docs/BACKLOG.md"), "# Backlog\n\nStage: complete\n");
  assert.match(read(root, "docs/ROADMAP.md"), /Status: done/);
});

test("stage next rejects a stage id on the final stage", async () => {
  const root = await stageNextProject("stage-next-final-id-", {
    stages: [{ id: "M1", status: "in-progress" }],
  });
  const before = tree(root);
  const outcome = await runStageNext(root, ["M1", "--yes", "--json"]);
  assert.equal(outcome.exitCode, 1, JSON.stringify(outcome.response));
  assert.ok(diagnosticCodes(outcome.response).includes("NO_PLANNED_SUCCESSOR"));
  assert.deepEqual(tree(root), before);
});

test("stage next reports an already complete project", async () => {
  const root = await stageNextProject("stage-next-complete-", {
    stages: [{ id: "M1", status: "done" }],
    stage: "complete",
  });
  const before = tree(root);
  const outcome = await runStageNext(root, ["--yes", "--json"]);
  assert.equal(outcome.exitCode, 1, JSON.stringify(outcome.response));
  assert.ok(diagnosticCodes(outcome.response).includes("PROJECT_ALREADY_COMPLETE"));
  assert.deepEqual(tree(root), before);
});

test("stage next rejects a non-successor stage id", async () => {
  const root = await stageNextProject("stage-next-skip-", {
    stages: [
      { id: "M1", status: "in-progress" },
      { id: "M2", status: "planned" },
      { id: "M3", status: "planned" },
    ],
  });
  const before = tree(root);
  const outcome = await runStageNext(root, ["M3", "--yes", "--json"]);
  assert.equal(outcome.exitCode, 1, JSON.stringify(outcome.response));
  assert.ok(diagnosticCodes(outcome.response).includes("STAGE_TARGET_MISMATCH"));
  assert.deepEqual(tree(root), before);
});

test("stage next rejects unfinished tasks and missing archives", async () => {
  const unfinished = await stageNextProject("stage-next-unfinished-", {
    tasks: [{ id: "T-001", status: " " }],
  });
  const unfinishedOutcome = await runStageNext(unfinished, ["--yes", "--json"]);
  assert.equal(unfinishedOutcome.exitCode, 1, JSON.stringify(unfinishedOutcome.response));
  assert.ok(
    diagnosticCodes(unfinishedOutcome.response).includes("STAGE_TASKS_INCOMPLETE"),
  );

  const missingArchive = await stageNextProject("stage-next-no-archive-", {
    tasks: [{ id: "T-001", status: "x" }],
  });
  const archiveOutcome = await runStageNext(missingArchive, ["--yes", "--json"]);
  assert.equal(archiveOutcome.exitCode, 1, JSON.stringify(archiveOutcome.response));
  assert.ok(diagnosticCodes(archiveOutcome.response).length > 0);
});

test("stage next advances when each done task has an archive", async () => {
  const root = await stageNextProject("stage-next-archive-", {
    tasks: [{ id: "T-001", status: "x" }],
  });
  writeArchive(root, "T-001");
  const outcome = await runStageNext(root, ["--yes", "--json"]);
  assert.equal(outcome.exitCode, 0, JSON.stringify(outcome.response));
  assert.equal(outcome.response.data.archivedTaskCount, 1);
  assert.equal(existsSync(join(root, "docs/plans/T-001.md")), true);
});

test("stage next refuses an active PLAN", async () => {
  const root = await stageNextProject("stage-next-plan-");
  write(root, "docs/PLAN.md", buildDraft({ taskId: "T-001" }));
  const before = tree(root);
  const outcome = await runStageNext(root, ["--yes", "--json"]);
  assert.equal(outcome.exitCode, 1, JSON.stringify(outcome.response));
  assert.ok(diagnosticCodes(outcome.response).includes("STAGE_PLAN_ACTIVE"));
  assert.deepEqual(tree(root), before);
});

test("stage next dry-run reports pending transaction and lock", async () => {
  const root = await stageNextProject("stage-next-blocked-");
  const staged = stageTransaction(root, {
    command: "fixture",
    targets: [{ path: "docs/BACKLOG.md", content: "# Backlog\n\nStage: M1\n" }],
    now: () => NOW_MS,
  });
  assert.equal(staged.ok, true);
  const pendingOutcome = await runStageNext(root, ["--dry-run", "--json"]);
  assert.equal(pendingOutcome.exitCode, 1, JSON.stringify(pendingOutcome.response));
  assert.ok(diagnosticCodes(pendingOutcome.response).includes("STAGE_PENDING_TRANSACTION"));

  const clean = await stageNextProject("stage-next-locked-");
  write(
    clean,
    ".dogent/cli.lock",
    `${JSON.stringify({
      pid: process.pid,
      hostname: osHostname(),
      startedAt: new Date(NOW_MS).toISOString(),
      command: "sync",
    })}\n`,
  );
  const before = tree(clean);
  const lockedOutcome = await runStageNext(clean, ["--dry-run", "--json"]);
  assert.equal(lockedOutcome.exitCode, 1, JSON.stringify(lockedOutcome.response));
  assert.ok(diagnosticCodes(lockedOutcome.response).includes("STAGE_CLI_LOCKED"));
  assert.deepEqual(tree(clean), before);
});

test("stage next requires confirmation without --yes and honors a decline", async () => {
  const root = await stageNextProject("stage-next-confirm-");
  const before = tree(root);
  const required = await runStageNext(root, ["--json"]);
  assert.equal(required.exitCode, 2, JSON.stringify(required.response));
  assert.deepEqual(tree(root), before);

  const declined = await runRegistration(
    createStageNextCommand({ now: () => NOW_MS, confirm: () => false, isInteractive: true }),
    root,
    ["--json"],
  );
  assert.equal(declined.exitCode, 1, JSON.stringify(declined.response));
  assert.deepEqual(tree(root), before);
});
