import assert from "node:assert/strict";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { hostname as osHostname, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import {
  DEFAULT_COMMAND_REGISTRY,
  runCli,
  type CommandRegistration,
} from "../../src/cli.js";
import { createInitCommand } from "../../src/commands/init.js";
import { createPlanApproveCommand } from "../../src/commands/plan-approve.js";
import type { PlanRuntimeOptions } from "../../src/commands/plan-common.js";
import { createPlanDiscardCommand } from "../../src/commands/plan-discard.js";
import { createPlanReviseCommand } from "../../src/commands/plan-revise.js";
import { createPlanStartCommand } from "../../src/commands/plan-start.js";
import { parseBacklog } from "../../src/core/parsers/backlog.js";
import { parseActivePlan } from "../../src/core/parsers/plan.js";
import { computePlanApprovalHash } from "../../src/core/plan-hash.js";
import {
  CANONICAL_EMPTY_APPROVALS,
  serializeApprovals,
} from "../../src/core/serializers/approvals.js";
import {
  serializeApprovedPlan,
  serializeInProgressPlan,
} from "../../src/core/serializers/workflow.js";
import {
  stageTransaction,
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

const NOW_MS = Date.parse("2026-12-20T10:00:00.000Z");
const TEST_COMMAND =
  "npm run test:integration -- dist-test/tests/integration/plan-commands.test.js";
const APPROVED_AT = "2026-12-20T09:00:00Z";
const ORPHAN_HASH = "b".repeat(64);

function tempDir(prefix: string): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

function write(root: string, relativePath: string, content: string): void {
  const absolute = join(root, relativePath);
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, content);
}

function writeBytes(root: string, relativePath: string, content: Uint8Array): void {
  const absolute = join(root, relativePath);
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, content);
}

function readText(root: string, relativePath: string): string {
  return readFileSync(join(root, relativePath), "utf8");
}

function readBytes(root: string, relativePath: string): Buffer {
  return readFileSync(join(root, relativePath));
}

function snapshot(root: string): Record<string, string> {
  const result: Record<string, string> = {};
  const visit = (relative: string): void => {
    const absolute = relative === "" ? root : join(root, relative);
    const entries = readdirSync(absolute, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const entry of entries) {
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

async function runPlan(
  kind: "approve" | "revise" | "discard" | "start",
  root: string,
  args: readonly string[],
  options: PlanRuntimeOptions = {},
): Promise<CliOutcome> {
  const runtime: PlanRuntimeOptions = { now: () => NOW_MS, ...options };
  const registration =
    kind === "approve"
      ? createPlanApproveCommand(runtime)
      : kind === "revise"
        ? createPlanReviseCommand(runtime)
        : kind === "discard"
          ? createPlanDiscardCommand(runtime)
          : createPlanStartCommand(runtime);
  return runRegistration(registration, root, args);
}

function diagnosticCodes(response: any): string[] {
  return (response.diagnostics as Array<{ code: string }>).map((item) => item.code);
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
    "- Sources: docs/initial/IMPLEMENTATION_SPEC.md §7.3.",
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
  tasks: Array<{ id: string; status: string; test?: string }>,
): void {
  const lines = [
    "# Backlog",
    "",
    "Stage: M1",
    "",
    ...tasks.map(
      (task) =>
        `- [${task.status}] [${task.id}] Task ${task.id} | Files: src/commands/plan-common.ts | Test: ${task.test ?? TEST_COMMAND}`,
    ),
    "",
  ];
  write(root, "docs/BACKLOG.md", lines.join("\n"));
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

function prettyApprovals(records: Array<{ taskId: string; planHash: string; approvedAt: string }>): string {
  const approvals: Record<string, unknown> = {};
  for (const record of records) {
    approvals[record.taskId] = {
      taskId: record.taskId,
      planHash: record.planHash,
      approvedAt: record.approvedAt,
    };
  }
  return `${JSON.stringify({ version: 1, approvals }, null, 2)}\n`;
}

function writeApprovedPlan(
  root: string,
  draft: string,
  status: "approved" | "in-progress" = "approved",
  approvedAt = APPROVED_AT,
  taskId = "T-001",
): string {
  const hash = hashPlan(draft);
  const approved = serializeApprovedPlan(draft, {
    approvedAt,
    approvedHash: hash,
  });
  const planText = status === "in-progress" ? serializeInProgressPlan(approved) : approved;
  write(root, "docs/PLAN.md", planText);
  writeApprovals(root, [approvalRecord(taskId, hash, approvedAt)]);
  return planText;
}

function writeLock(root: string, record: unknown): void {
  write(root, ".dogent/cli.lock", `${JSON.stringify(record)}\n`);
}

function lockRecord(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    pid: 999999,
    hostname: osHostname(),
    startedAt: new Date(NOW_MS - 60_000).toISOString(),
    command: "sync",
    ...overrides,
  };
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

function backupNames(root: string): string[] {
  const dir = join(root, ".dogent/backups");
  return existsSync(dir) ? readdirSync(dir).sort() : [];
}

function transactionNames(root: string): string[] {
  const dir = join(root, ".dogent/transactions");
  return existsSync(dir) ? readdirSync(dir).sort() : [];
}

function assertNoLockOrTransactions(root: string): void {
  assert.equal(existsSync(join(root, ".dogent/cli.lock")), false);
  assert.deepEqual(transactionNames(root), []);
}

test("plan commands are registered with installed discovery and resolve through the default CLI", async () => {
  const planRegistrations = DEFAULT_COMMAND_REGISTRY.filter((entry) =>
    entry.name.startsWith("plan "),
  );
  assert.deepEqual(
    planRegistrations.map((entry) => [entry.name, entry.discovery]),
    [
      ["plan approve", "installed"],
      ["plan revise", "installed"],
      ["plan discard", "installed"],
      ["plan start", "installed"],
    ],
  );

  const root = await initProject("dogent-plan-default-registry-");
  const result = await runCli(["plan", "start", "--json"], {
    cwd: root,
    stdout: () => {},
    stderr: () => {},
  });
  assert.equal(result.exitCode, 1, JSON.stringify(result.response));
  assert.equal(result.response.command, "plan start");
  assert.equal(result.response.status, "blocked");
});

test("plan commands reject invalid arguments and flags with usage diagnostics and no writes", async () => {
  const root = await initProject("dogent-plan-usage-");
  writeBacklog(root, [{ id: "T-001", status: " " }]);
  write(root, "docs/PLAN.md", buildDraft());
  const before = snapshot(root);

  const cases: Array<{
    kind: "approve" | "revise" | "discard" | "start";
    args: string[];
    command: string;
  }> = [
    { kind: "approve", args: ["--json"], command: "plan approve" },
    { kind: "approve", args: ["1bad", "--json"], command: "plan approve" },
    { kind: "approve", args: ["T-001", "T-002", "--json"], command: "plan approve" },
    { kind: "revise", args: ["T-001", "--force", "--json"], command: "plan revise" },
    { kind: "discard", args: ["--json"], command: "plan discard" },
    { kind: "start", args: ["T-001", "--json"], command: "plan start" },
    { kind: "start", args: ["--force", "--json"], command: "plan start" },
  ];

  for (const item of cases) {
    const result = await runPlan(item.kind, root, item.args);
    assert.equal(result.exitCode, 2, `${JSON.stringify(item)}: ${JSON.stringify(result.response)}`);
    assert.equal(result.response.command, item.command);
    assert.equal(result.response.status, "error");
    for (const diagnostic of result.response.diagnostics) {
      assert.equal(diagnostic.category, "usage");
      assert.equal(diagnostic.severity, "error");
      assert.equal(typeof diagnostic.remediation, "string");
    }
    assert.deepEqual(snapshot(root), before);
  }
});

test("plan approve validates open questions, queue-head status, task identity and orphan records before confirmation", async () => {
  // Open questions refuse before any confirmation callback runs.
  {
    const root = await initProject("dogent-plan-approve-open-");
    writeBacklog(root, [{ id: "T-001", status: " " }]);
    write(root, "docs/PLAN.md", buildDraft({ openQuestions: "- Should this be approved?" }));
    const before = snapshot(root);
    let confirmCalls = 0;
    const result = await runPlan("approve", root, ["T-001"], {
      isInteractive: true,
      confirm: async () => {
        confirmCalls += 1;
        return true;
      },
    });
    assert.equal(result.exitCode, 1, JSON.stringify(result.response));
    assert.equal(result.response.status, "blocked");
    assert.ok(diagnosticCodes(result.response).includes("WORKFLOW_OPEN_QUESTIONS"));
    assert.equal(confirmCalls, 0);
    assert.deepEqual(snapshot(root), before);
  }

  for (const status of ["~", "!"]) {
    const root = await initProject("dogent-plan-approve-status-");
    writeBacklog(root, [{ id: "T-001", status }]);
    write(root, "docs/PLAN.md", buildDraft());
    const before = snapshot(root);
    const result = await runPlan("approve", root, ["T-001", "--yes", "--json"]);
    assert.equal(result.exitCode, 1, JSON.stringify(result.response));
    assert.equal(result.response.status, "blocked");
    assert.ok(
      diagnosticCodes(result.response).includes("WORKFLOW_TASK_STATUS"),
      `status ${status}: ${JSON.stringify(result.response.diagnostics)}`,
    );
    assert.deepEqual(snapshot(root), before);
  }

  // Completed task followed by a later queue head: the draft task is not queue head.
  {
    const root = await initProject("dogent-plan-approve-done-");
    writeBacklog(root, [
      { id: "T-001", status: "x" },
      { id: "T-002", status: " " },
    ]);
    write(root, "docs/PLAN.md", buildDraft());
    const before = snapshot(root);
    const result = await runPlan("approve", root, ["T-001", "--yes", "--json"]);
    assert.equal(result.exitCode, 1, JSON.stringify(result.response));
    assert.ok(diagnosticCodes(result.response).includes("WORKFLOW_TASK_NOT_QUEUE_HEAD"));
    assert.deepEqual(snapshot(root), before);
  }

  // Requested task ID does not match the active PLAN.
  {
    const root = await initProject("dogent-plan-approve-mismatch-");
    writeBacklog(root, [{ id: "T-001", status: " " }]);
    write(root, "docs/PLAN.md", buildDraft());
    const before = snapshot(root);
    const result = await runPlan("approve", root, ["T-002", "--yes", "--json"]);
    assert.equal(result.exitCode, 1, JSON.stringify(result.response));
    assert.ok(diagnosticCodes(result.response).includes("WORKFLOW_PLAN_TASK_MISMATCH"));
    assert.deepEqual(snapshot(root), before);
  }

  // Any orphan approval record blocks approval, including stale records for this task.
  for (const records of [
    [approvalRecord("T-002", ORPHAN_HASH)],
    [approvalRecord("T-001", ORPHAN_HASH)],
  ]) {
    const root = await initProject("dogent-plan-approve-orphan-");
    writeBacklog(root, [{ id: "T-001", status: " " }]);
    write(root, "docs/PLAN.md", buildDraft());
    writeApprovals(root, records);
    const before = snapshot(root);
    const result = await runPlan("approve", root, ["T-001", "--yes", "--json"]);
    assert.equal(result.exitCode, 1, JSON.stringify(result.response));
    assert.equal(result.response.status, "blocked");
    assert.ok(diagnosticCodes(result.response).includes("WORKFLOW_APPROVAL_ORPHAN"));
    assert.deepEqual(snapshot(root), before);
  }
});

test("plan approve requires confirmation, writes canonical approval state and is idempotent", async () => {
  const root = await initProject("dogent-plan-approve-ok-");
  writeBacklog(root, [{ id: "T-001", status: " " }]);
  const draft = buildDraft();
  write(root, "docs/PLAN.md", draft);
  const expectedHash = hashPlan(draft);
  const expectedApprovedAt = new Date(NOW_MS).toISOString();
  const after = snapshot(root);

  // Non-interactive JSON without --yes is a usage error.
  const noConfirm = await runPlan("approve", root, ["T-001", "--json"]);
  assert.equal(noConfirm.exitCode, 2, JSON.stringify(noConfirm.response));
  assert.equal(noConfirm.response.status, "error");
  assert.deepEqual(diagnosticCodes(noConfirm.response), ["PLAN_CONFIRMATION_REQUIRED"]);
  assert.deepEqual(snapshot(root), after);

  // Interactive decline is blocked and shows the approval summary first.
  let message = "";
  const declined = await runPlan("approve", root, ["T-001"], {
    isInteractive: true,
    confirm: async (text) => {
      message = text;
      return false;
    },
  });
  assert.equal(declined.exitCode, 1, JSON.stringify(declined.response));
  assert.equal(declined.response.status, "blocked");
  assert.deepEqual(diagnosticCodes(declined.response), ["PLAN_CONFIRMATION_DECLINED"]);
  assert.match(message, /Task: T-001 — Task T-001/);
  assert.match(message, new RegExp(`CWD: ${root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
  assert.match(message, new RegExp(`Project root: ${root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
  assert.match(message, /Goal: Model workflow inspection and recovery commands\./);
  assert.match(message, /Acceptance criteria: 1/);
  assert.match(message, new RegExp(`Verification command: ${TEST_COMMAND.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
  assert.match(message, /Expected: exit code 0\./);
  assert.match(message, /Timeout \(ms\): 600000/);
  assert.match(message, /Open questions: none/);
  assert.ok(message.includes(expectedHash));
  assert.ok(message.includes(expectedApprovedAt));
  assert.deepEqual(snapshot(root), after);

  const approved = await runPlan("approve", root, ["T-001", "--yes", "--json"]);
  assert.equal(approved.exitCode, 0, JSON.stringify(approved.response));
  assert.equal(approved.response.status, "ok");
  assert.deepEqual(approved.response.diagnostics, []);
  assert.deepEqual(approved.response.data, {
    taskId: "T-001",
    planHash: expectedHash,
    approvedAt: expectedApprovedAt,
    alreadyApproved: false,
    summary: {
      goal: "Model workflow inspection and recovery commands.",
      acceptanceCriteriaCount: 1,
      verificationCommand: TEST_COMMAND,
      expected: "exit code 0.",
      openQuestions: 0,
    },
  });
  const parsedPlan = parseActivePlan(readText(root, "docs/PLAN.md"), {
    path: "docs/PLAN.md",
  }).plan;
  assert.ok(parsedPlan !== null);
  assert.equal(parsedPlan.metadata.status, "approved");
  assert.equal(parsedPlan.metadata.task, "T-001");
  assert.equal(parsedPlan.metadata.approvedAt, expectedApprovedAt);
  assert.equal(parsedPlan.metadata.approvedHash, expectedHash);
  assert.equal(
    readText(root, ".dogent/approvals.json"),
    serializeApprovals({
      version: 1,
      approvals: [approvalRecord("T-001", expectedHash, expectedApprovedAt)],
    }),
  );
  assertNoLockOrTransactions(root);

  // Second call needs no confirmation, reuses ApprovedAt and writes nothing.
  const stable = snapshot(root);
  const idempotent = await runPlan("approve", root, ["T-001", "--json"], {
    now: () => NOW_MS + 60_000,
  });
  assert.equal(idempotent.exitCode, 0, JSON.stringify(idempotent.response));
  assert.equal(idempotent.response.status, "ok");
  assert.deepEqual(idempotent.response.diagnostics, []);
  assert.equal(idempotent.response.data.alreadyApproved, true);
  assert.equal(idempotent.response.data.approvedAt, expectedApprovedAt);
  assert.equal(idempotent.response.data.planHash, expectedHash);
  assert.deepEqual(snapshot(root), stable);
});

test("plan commands block on an active lock and recover pending transactions before validation", async () => {
  {
    const root = await initProject("dogent-plan-lock-");
    writeBacklog(root, [{ id: "T-001", status: " " }]);
    write(root, "docs/PLAN.md", buildDraft());
    writeLock(
      root,
      lockRecord({ pid: process.pid, startedAt: new Date(NOW_MS).toISOString() }),
    );
    const before = snapshot(root);
    const result = await runPlan("approve", root, ["T-001", "--yes", "--json"]);
    assert.equal(result.exitCode, 2, JSON.stringify(result.response));
    assert.equal(result.response.status, "error");
    assert.ok(diagnosticCodes(result.response).includes("LOCK_ACTIVE"));
    assert.deepEqual(snapshot(root), before);
  }

  {
    const root = await initProject("dogent-plan-recover-");
    writeBacklog(root, [{ id: "T-001", status: " " }]);
    write(root, "docs/PLAN.md", buildDraft());
    stageFixtureTransaction(root, "tx-pending-plan", [
      { path: "work/pending.txt", content: "pending\n" },
    ]);
    const result = await runPlan("approve", root, ["T-001", "--yes", "--json"]);
    assert.equal(result.exitCode, 0, JSON.stringify(result.response));
    assert.equal(existsSync(join(root, "work/pending.txt")), false);
    assert.deepEqual(transactionNames(root), []);
    assert.equal(
      parseActivePlan(readText(root, "docs/PLAN.md"), { path: "docs/PLAN.md" }).plan
        ?.metadata.status,
      "approved",
    );
  }

  {
    const root = await initProject("dogent-plan-recovery-conflict-");
    writeBacklog(root, [{ id: "T-001", status: " " }]);
    write(root, "docs/PLAN.md", buildDraft());
    write(root, ".dogent/transactions/bad/journal.json", "not-json\n");
    const before = snapshot(root);
    const result = await runPlan("discard", root, ["T-001", "--yes", "--json"]);
    assert.equal(result.exitCode, 2, JSON.stringify(result.response));
    assert.equal(result.response.status, "error");
    assert.ok(diagnosticCodes(result.response).includes("TRANSACTION_CONFLICT"));
    assert.deepEqual(snapshot(root), before);
  }
});

test("plan start moves an approved queue-head task to in-progress and is idempotent without confirmation", async () => {
  const root = await initProject("dogent-plan-start-ok-");
  const draft = buildDraft();
  writeBacklog(root, [{ id: "T-001", status: " " }]);
  writeApprovedPlan(root, draft, "approved");
  const approvalsBefore = readBytes(root, ".dogent/approvals.json");

  const started = await runPlan("start", root, ["--json"]);
  assert.equal(started.exitCode, 0, JSON.stringify(started.response));
  assert.equal(started.response.status, "ok");
  assert.deepEqual(started.response.diagnostics, []);
  assert.deepEqual(started.response.data, {
    taskId: "T-001",
    status: "in-progress",
    alreadyStarted: false,
  });
  assert.equal(
    parseActivePlan(readText(root, "docs/PLAN.md"), { path: "docs/PLAN.md" }).plan
      ?.metadata.status,
    "in-progress",
  );
  assert.equal(
    parseBacklog(readText(root, "docs/BACKLOG.md"), { path: "docs/BACKLOG.md" }).backlog
      ?.tasks[0]?.status,
    "in-progress",
  );
  assert.deepEqual(readBytes(root, ".dogent/approvals.json"), approvalsBefore);
  assertNoLockOrTransactions(root);

  const stable = snapshot(root);
  const again = await runPlan("start", root, ["--json"]);
  assert.equal(again.exitCode, 0, JSON.stringify(again.response));
  assert.equal(again.response.status, "ok");
  assert.deepEqual(again.response.diagnostics, []);
  assert.deepEqual(again.response.data, {
    taskId: "T-001",
    status: "in-progress",
    alreadyStarted: true,
  });
  assert.deepEqual(snapshot(root), stable);
});

test("plan start revalidates read-only workflow inputs during the transaction", async () => {
  const root = await initProject("dogent-plan-start-input-guard-");
  const draft = buildDraft();
  writeBacklog(root, [{ id: "T-001", status: " " }]);
  writeApprovedPlan(root, draft, "approved");
  const planBefore = readBytes(root, "docs/PLAN.md");
  const backlogBefore = readBytes(root, "docs/BACKLOG.md");

  const result = await runPlan("start", root, ["--json"], {
    applyHooks: {
      afterReplace: (index) => {
        if (index === 0) {
          write(root, ".dogent/approvals.json", "external-change\n");
        }
      },
    },
  });
  assert.equal(result.exitCode, 2, JSON.stringify(result.response));
  assert.equal(result.response.status, "error");
  assert.ok(
    diagnosticCodes(result.response).includes("WORKFLOW_INPUT_CHANGED_DURING_OPERATION"),
  );
  assert.deepEqual(readBytes(root, "docs/PLAN.md"), planBefore);
  assert.deepEqual(readBytes(root, "docs/BACKLOG.md"), backlogBefore);
  assert.equal(readText(root, ".dogent/approvals.json"), "external-change\n");
  assertNoLockOrTransactions(root);
});

test("plan start refuses missing, draft, blocked, later and mismatched-approval states with zero writes", async () => {
  {
    const root = await initProject("dogent-plan-start-missing-");
    writeBacklog(root, [{ id: "T-001", status: " " }]);
    const before = snapshot(root);
    const result = await runPlan("start", root, ["--json"]);
    assert.equal(result.exitCode, 1, JSON.stringify(result.response));
    assert.equal(result.response.status, "blocked");
    assert.ok(diagnosticCodes(result.response).includes("WORKFLOW_PLAN_MISSING"));
    assert.deepEqual(snapshot(root), before);
  }

  {
    const root = await initProject("dogent-plan-start-draft-");
    writeBacklog(root, [{ id: "T-001", status: " " }]);
    write(root, "docs/PLAN.md", buildDraft());
    const before = snapshot(root);
    const result = await runPlan("start", root, ["--json"]);
    assert.equal(result.exitCode, 1, JSON.stringify(result.response));
    assert.ok(diagnosticCodes(result.response).includes("WORKFLOW_PLAN_NOT_APPROVED"));
    assert.deepEqual(snapshot(root), before);
  }

  {
    const root = await initProject("dogent-plan-start-blocked-");
    const draft = buildDraft();
    writeBacklog(root, [{ id: "T-001", status: "!" }]);
    writeApprovedPlan(root, draft, "approved");
    const before = snapshot(root);
    const result = await runPlan("start", root, ["--json"]);
    assert.equal(result.exitCode, 1, JSON.stringify(result.response));
    assert.ok(diagnosticCodes(result.response).includes("WORKFLOW_TASK_STATUS"));
    assert.deepEqual(snapshot(root), before);
  }

  {
    const root = await initProject("dogent-plan-start-later-");
    const draft = buildDraft();
    writeBacklog(root, [
      { id: "T-000", status: " " },
      { id: "T-001", status: " " },
    ]);
    writeApprovedPlan(root, draft, "approved");
    const before = snapshot(root);
    const result = await runPlan("start", root, ["--json"]);
    assert.equal(result.exitCode, 1, JSON.stringify(result.response));
    assert.ok(diagnosticCodes(result.response).includes("WORKFLOW_TASK_NOT_QUEUE_HEAD"));
    assert.deepEqual(snapshot(root), before);
  }

  {
    const root = await initProject("dogent-plan-start-mismatch-");
    const draft = buildDraft();
    writeBacklog(root, [{ id: "T-001", status: " " }]);
    writeApprovedPlan(root, draft, "approved");
    write(
      root,
      "docs/PLAN.md",
      readText(root, "docs/PLAN.md").replace(
        "Model workflow inspection and recovery commands.",
        "Changed goal after approval.",
      ),
    );
    const before = snapshot(root);
    const result = await runPlan("start", root, ["--json"]);
    assert.equal(result.exitCode, 1, JSON.stringify(result.response));
    assert.ok(diagnosticCodes(result.response).includes("WORKFLOW_APPROVAL_MISMATCH"));
    assert.deepEqual(snapshot(root), before);
  }
});

test("plan revise invalidates approved and in-progress plans with confirmation and resets BACKLOG [~]", async () => {
  {
    const root = await initProject("dogent-plan-revise-approved-");
    const draft = buildDraft();
    writeBacklog(root, [{ id: "T-001", status: " " }]);
    writeApprovedPlan(root, draft, "approved");
    const backlogBefore = readBytes(root, "docs/BACKLOG.md");
    const before = snapshot(root);

    const noConfirm = await runPlan("revise", root, ["T-001", "--json"]);
    assert.equal(noConfirm.exitCode, 2, JSON.stringify(noConfirm.response));
    assert.deepEqual(diagnosticCodes(noConfirm.response), ["PLAN_CONFIRMATION_REQUIRED"]);
    assert.deepEqual(snapshot(root), before);

    let message = "";
    const declined = await runPlan("revise", root, ["T-001"], {
      isInteractive: true,
      confirm: async (text) => {
        message = text;
        return false;
      },
    });
    assert.equal(declined.exitCode, 1, JSON.stringify(declined.response));
    assert.deepEqual(diagnosticCodes(declined.response), ["PLAN_CONFIRMATION_DECLINED"]);
    assert.match(message, /PLAN: docs\/PLAN\.md approved -> draft/);
    assert.match(message, /Approvals: \.dogent\/approvals\.json matching record removed: yes/);
    assert.match(message, /BACKLOG: docs\/BACKLOG\.md reset \[~\] -> \[ \]: no/);
    assert.deepEqual(snapshot(root), before);

    const revised = await runPlan("revise", root, ["T-001", "--yes", "--json"]);
    assert.equal(revised.exitCode, 0, JSON.stringify(revised.response));
    assert.equal(revised.response.status, "ok");
    assert.deepEqual(revised.response.diagnostics, []);
    assert.deepEqual(revised.response.data, {
      taskId: "T-001",
      previousStatus: "approved",
      newStatus: "draft",
      approvalRecordRemoved: true,
      backlogReset: false,
      notes: [],
    });
    const parsed = parseActivePlan(readText(root, "docs/PLAN.md"), {
      path: "docs/PLAN.md",
    }).plan;
    assert.ok(parsed !== null);
    assert.equal(parsed.metadata.status, "draft");
    assert.equal(parsed.metadata.approvedAt, null);
    assert.equal(parsed.metadata.approvedHash, null);
    assert.ok(readText(root, "docs/PLAN.md").includes("Model workflow inspection and recovery commands."));
    assert.equal(readText(root, ".dogent/approvals.json"), CANONICAL_EMPTY_APPROVALS);
    assert.deepEqual(readBytes(root, "docs/BACKLOG.md"), backlogBefore);
    assertNoLockOrTransactions(root);
  }

  {
    const root = await initProject("dogent-plan-revise-in-progress-");
    const draft = buildDraft();
    writeBacklog(root, [{ id: "T-001", status: "~" }]);
    writeApprovedPlan(root, draft, "in-progress");
    const revised = await runPlan("revise", root, ["T-001", "--yes", "--json"]);
    assert.equal(revised.exitCode, 0, JSON.stringify(revised.response));
    assert.equal(revised.response.status, "ok");
    assert.deepEqual(revised.response.diagnostics, []);
    assert.deepEqual(revised.response.data, {
      taskId: "T-001",
      previousStatus: "in-progress",
      newStatus: "draft",
      approvalRecordRemoved: true,
      backlogReset: true,
      notes: [],
    });
    assert.equal(
      parseBacklog(readText(root, "docs/BACKLOG.md"), { path: "docs/BACKLOG.md" })
        .backlog?.tasks[0]?.status,
      "todo",
    );
    assert.equal(
      parseActivePlan(readText(root, "docs/PLAN.md"), { path: "docs/PLAN.md" }).plan
        ?.metadata.status,
      "draft",
    );
    assert.equal(readText(root, ".dogent/approvals.json"), CANONICAL_EMPTY_APPROVALS);
  }
});

test("plan revise preserves blocked and completed BACKLOG statuses and reports notes", async () => {
  for (const status of ["!", "x"]) {
    const root = await initProject("dogent-plan-revise-status-");
    const draft = buildDraft();
    writeBacklog(root, [{ id: "T-001", status }]);
    writeApprovedPlan(root, draft, "approved");
    const backlogBefore = readBytes(root, "docs/BACKLOG.md");
    const result = await runPlan("revise", root, ["T-001", "--yes", "--json"]);
    assert.equal(result.exitCode, 0, JSON.stringify(result.response));
    assert.equal(result.response.status, "ok");
    assert.deepEqual(result.response.diagnostics, []);
    assert.deepEqual(result.response.data, {
      taskId: "T-001",
      previousStatus: "approved",
      newStatus: "draft",
      approvalRecordRemoved: true,
      backlogReset: false,
      notes: ["BACKLOG_STATUS_NOT_RESET"],
    });
    assert.deepEqual(readBytes(root, "docs/BACKLOG.md"), backlogBefore);
    assert.equal(readText(root, ".dogent/approvals.json"), CANONICAL_EMPTY_APPROVALS);
  }
});

test("plan revise reports missing/unparseable BACKLOG and preserves unrelated approval records", async () => {
  // Missing task.
  {
    const root = await initProject("dogent-plan-revise-absent-");
    const draft = buildDraft();
    writeBacklog(root, [{ id: "T-002", status: " " }]);
    writeApprovedPlan(root, draft, "approved");
    const result = await runPlan("revise", root, ["T-001", "--yes", "--json"]);
    assert.equal(result.exitCode, 0, JSON.stringify(result.response));
    assert.equal(result.response.status, "ok");
    assert.deepEqual(result.response.data, {
      taskId: "T-001",
      previousStatus: "approved",
      newStatus: "draft",
      approvalRecordRemoved: true,
      backlogReset: false,
      notes: ["BACKLOG_TASK_NOT_FOUND"],
    });
    assert.equal(readText(root, ".dogent/approvals.json"), CANONICAL_EMPTY_APPROVALS);
  }

  // Unparseable BACKLOG is non-blocking and left byte-identical.
  {
    const root = await initProject("dogent-plan-revise-backlog-invalid-");
    const draft = buildDraft();
    write(root, "docs/BACKLOG.md", "This is not a valid BACKLOG.\n");
    writeApprovedPlan(root, draft, "approved");
    const backlogBefore = readBytes(root, "docs/BACKLOG.md");
    const result = await runPlan("revise", root, ["T-001", "--yes", "--json"]);
    assert.equal(result.exitCode, 0, JSON.stringify(result.response));
    assert.equal(result.response.status, "ok");
    assert.deepEqual(result.response.data, {
      taskId: "T-001",
      previousStatus: "approved",
      newStatus: "draft",
      approvalRecordRemoved: true,
      backlogReset: false,
      notes: ["BACKLOG_UNPARSEABLE"],
    });
    assert.deepEqual(readBytes(root, "docs/BACKLOG.md"), backlogBefore);
    assert.equal(
      parseActivePlan(readText(root, "docs/PLAN.md"), { path: "docs/PLAN.md" }).plan
        ?.metadata.status,
      "draft",
    );
    assert.equal(readText(root, ".dogent/approvals.json"), CANONICAL_EMPTY_APPROVALS);
  }

  // Unrelated approval record is preserved and reported in notes.
  {
    const root = await initProject("dogent-plan-revise-preserve-");
    const draft = buildDraft();
    writeBacklog(root, [{ id: "T-001", status: " " }]);
    const hash = hashPlan(draft);
    const approvedPlan = serializeApprovedPlan(draft, {
      approvedAt: APPROVED_AT,
      approvedHash: hash,
    });
    write(root, "docs/PLAN.md", approvedPlan);
    writeApprovals(root, [
      approvalRecord("T-001", hash),
      approvalRecord("T-002", ORPHAN_HASH),
    ]);
    const result = await runPlan("revise", root, ["T-001", "--yes", "--json"]);
    assert.equal(result.exitCode, 0, JSON.stringify(result.response));
    assert.equal(result.response.status, "ok");
    assert.deepEqual(result.response.diagnostics, []);
    assert.deepEqual(result.response.data, {
      taskId: "T-001",
      previousStatus: "approved",
      newStatus: "draft",
      approvalRecordRemoved: true,
      backlogReset: false,
      notes: ["APPROVAL_RECORD_PRESERVED"],
    });
    assert.equal(
      readText(root, ".dogent/approvals.json"),
      serializeApprovals({
        version: 1,
        approvals: [approvalRecord("T-002", ORPHAN_HASH)],
      }),
    );
  }
});

test("plan revise handles clean drafts, draft orphans and approval-only repair without confirmation", async () => {
  // Clean draft no-op.
  {
    const root = await initProject("dogent-plan-revise-clean-");
    writeBacklog(root, [{ id: "T-001", status: " " }]);
    write(root, "docs/PLAN.md", buildDraft());
    const before = snapshot(root);
    const result = await runPlan("revise", root, ["T-001", "--json"]);
    assert.equal(result.exitCode, 0, JSON.stringify(result.response));
    assert.equal(result.response.status, "ok");
    assert.deepEqual(result.response.diagnostics, []);
    assert.deepEqual(result.response.data, {
      taskId: "T-001",
      previousStatus: "draft",
      newStatus: null,
      approvalRecordRemoved: false,
      backlogReset: false,
      notes: [],
    });
    assert.deepEqual(snapshot(root), before);
  }

  // Draft with matching orphan record: remove record without rewriting PLAN or asking confirmation.
  {
    const root = await initProject("dogent-plan-revise-draft-orphan-");
    writeBacklog(root, [{ id: "T-001", status: " " }]);
    const draft = buildDraft();
    write(root, "docs/PLAN.md", draft);
    writeApprovals(root, [
      approvalRecord("T-001", ORPHAN_HASH),
      approvalRecord("T-002", ORPHAN_HASH),
    ]);
    const planBefore = readBytes(root, "docs/PLAN.md");
    const result = await runPlan("revise", root, ["T-001", "--json"]);
    assert.equal(result.exitCode, 0, JSON.stringify(result.response));
    assert.equal(result.response.status, "ok");
    assert.deepEqual(result.response.diagnostics, []);
    assert.deepEqual(result.response.data, {
      taskId: "T-001",
      previousStatus: "draft",
      newStatus: null,
      approvalRecordRemoved: true,
      backlogReset: false,
      notes: ["APPROVAL_RECORD_PRESERVED"],
    });
    assert.deepEqual(readBytes(root, "docs/PLAN.md"), planBefore);
    assert.equal(
      readText(root, ".dogent/approvals.json"),
      serializeApprovals({
        version: 1,
        approvals: [approvalRecord("T-002", ORPHAN_HASH)],
      }),
    );
  }

  // No PLAN with matching orphan record.
  {
    const root = await initProject("dogent-plan-revise-no-plan-");
    writeBacklog(root, [{ id: "T-002", status: " " }]);
    writeApprovals(root, [
      approvalRecord("T-001", ORPHAN_HASH),
      approvalRecord("T-002", ORPHAN_HASH),
    ]);
    const result = await runPlan("revise", root, ["T-001", "--json"]);
    assert.equal(result.exitCode, 0, JSON.stringify(result.response));
    assert.equal(result.response.status, "ok");
    assert.deepEqual(result.response.diagnostics, []);
    assert.deepEqual(result.response.data, {
      taskId: "T-001",
      previousStatus: null,
      newStatus: null,
      approvalRecordRemoved: true,
      backlogReset: false,
      notes: ["APPROVAL_RECORD_PRESERVED"],
    });
    assert.equal(
      readText(root, ".dogent/approvals.json"),
      serializeApprovals({
        version: 1,
        approvals: [approvalRecord("T-002", ORPHAN_HASH)],
      }),
    );
  }
});

test("plan revise refuses not-found, malformed or missing approvals, invalid PLAN and task mismatch with zero writes", async () => {
  // Not found: no PLAN and no matching record.
  {
    const root = await initProject("dogent-plan-revise-not-found-");
    writeBacklog(root, [{ id: "T-001", status: " " }]);
    const before = snapshot(root);
    const result = await runPlan("revise", root, ["T-001", "--yes", "--json"]);
    assert.equal(result.exitCode, 1, JSON.stringify(result.response));
    assert.equal(result.response.status, "blocked");
    assert.ok(diagnosticCodes(result.response).includes("WORKFLOW_NOT_FOUND"));
    assert.deepEqual(snapshot(root), before);
  }

  // Malformed approvals fail closed.
  {
    const root = await initProject("dogent-plan-revise-approvals-bad-");
    writeBacklog(root, [{ id: "T-001", status: " " }]);
    write(root, "docs/PLAN.md", buildDraft());
    write(root, ".dogent/approvals.json", "{not-json\n");
    const before = snapshot(root);
    const result = await runPlan("revise", root, ["T-001", "--yes", "--json"]);
    assert.equal(result.exitCode, 1, JSON.stringify(result.response));
    assert.equal(result.response.status, "blocked");
    assert.ok(result.response.diagnostics.length > 0);
    assert.deepEqual(snapshot(root), before);
  }

  // Missing approvals fail closed.
  {
    const root = await initProject("dogent-plan-revise-approvals-missing-");
    writeBacklog(root, [{ id: "T-001", status: " " }]);
    write(root, "docs/PLAN.md", buildDraft());
    unlinkSync(join(root, ".dogent/approvals.json"));
    const before = snapshot(root);
    const result = await runPlan("revise", root, ["T-001", "--yes", "--json"]);
    assert.equal(result.exitCode, 1, JSON.stringify(result.response));
    assert.ok(diagnosticCodes(result.response).includes("WORKFLOW_APPROVALS_MISSING"));
    assert.deepEqual(snapshot(root), before);
  }

  // Invalid UTF-8 PLAN is blocked.
  {
    const root = await initProject("dogent-plan-revise-plan-invalid-");
    writeBacklog(root, [{ id: "T-001", status: " " }]);
    writeBytes(root, "docs/PLAN.md", Uint8Array.from([0xff, 0xfe, 0x0a]));
    const before = snapshot(root);
    const result = await runPlan("revise", root, ["T-001", "--yes", "--json"]);
    assert.equal(result.exitCode, 1, JSON.stringify(result.response));
    assert.ok(diagnosticCodes(result.response).includes("WORKFLOW_PLAN_INVALID"));
    assert.deepEqual(snapshot(root), before);
  }

  // Task mismatch.
  {
    const root = await initProject("dogent-plan-revise-mismatch-");
    writeBacklog(root, [{ id: "T-001", status: " " }]);
    write(root, "docs/PLAN.md", buildDraft());
    const before = snapshot(root);
    const result = await runPlan("revise", root, ["T-002", "--yes", "--json"]);
    assert.equal(result.exitCode, 1, JSON.stringify(result.response));
    assert.ok(diagnosticCodes(result.response).includes("WORKFLOW_PLAN_TASK_MISMATCH"));
    assert.deepEqual(snapshot(root), before);
  }
});

test("plan discard normal mode backs up exact PLAN bytes and removes only the matching approval record", async () => {
  const root = await initProject("dogent-plan-discard-normal-");
  const draft = buildDraft();
  const hash = hashPlan(draft);
  writeBacklog(root, [{ id: "T-001", status: " " }]);
  write(root, "docs/PLAN.md", draft);
  writeApprovals(root, [
    approvalRecord("T-001", hash),
    approvalRecord("T-002", ORPHAN_HASH),
  ]);
  const planBefore = readBytes(root, "docs/PLAN.md");
  const backingBefore = snapshot(root);

  const noConfirm = await runPlan("discard", root, ["T-001", "--json"]);
  assert.equal(noConfirm.exitCode, 2, JSON.stringify(noConfirm.response));
  assert.deepEqual(diagnosticCodes(noConfirm.response), ["PLAN_CONFIRMATION_REQUIRED"]);
  assert.deepEqual(snapshot(root), backingBefore);

  let message = "";
  const declined = await runPlan("discard", root, ["T-001"], {
    isInteractive: true,
    confirm: async (text) => {
      message = text;
      return false;
    },
  });
  assert.equal(declined.exitCode, 1, JSON.stringify(declined.response));
  assert.deepEqual(diagnosticCodes(declined.response), ["PLAN_CONFIRMATION_DECLINED"]);
  assert.match(message, /Mode: normal/);
  assert.match(message, /PLAN removed: yes \(task: T-001, status: draft\)/);
  assert.match(message, /Approval records cleared: 0/);
  assert.match(message, /Approval record removed: yes/);
  assert.match(message, /Planned backups: \.dogent\/backups\/PLAN\.md-/);
  assert.deepEqual(snapshot(root), backingBefore);

  const discarded = await runPlan("discard", root, ["T-001", "--yes", "--json"]);
  assert.equal(discarded.exitCode, 0, JSON.stringify(discarded.response));
  assert.equal(discarded.response.status, "ok");
  assert.deepEqual(discarded.response.diagnostics, []);
  assert.equal(discarded.response.data.taskId, "T-001");
  assert.equal(discarded.response.data.discarded, true);
  assert.equal(discarded.response.data.planRemoved, true);
  assert.equal(discarded.response.data.approvalRecordRemoved, true);
  assert.equal(discarded.response.data.approvalRecordsCleared, 0);
  assert.equal(discarded.response.data.approvalsFileCreated, false);
  assert.equal(discarded.response.data.approvalsFileReset, false);
  assert.equal(discarded.response.data.forcedMalformedPlan, false);
  assert.equal(discarded.response.data.backlogStatus, "todo");
  assert.equal(discarded.response.data.backlogPosition, "queue-head");
  assert.deepEqual(discarded.response.data.notes, ["APPROVAL_RECORD_PRESERVED"]);
  assert.equal(discarded.response.data.backups.length, 1);
  const backupPath = discarded.response.data.backups[0] as string;
  assert.match(backupPath, /^\.dogent\/backups\/PLAN\.md-/);
  assert.deepEqual(readBytes(root, backupPath), planBefore);
  assert.equal(existsSync(join(root, "docs/PLAN.md")), false);
  assert.equal(
    readText(root, ".dogent/approvals.json"),
    serializeApprovals({
      version: 1,
      approvals: [approvalRecord("T-002", ORPHAN_HASH)],
    }),
  );
  assert.deepEqual(backupNames(root), [backupPath.slice(".dogent/backups/".length)]);
  assertNoLockOrTransactions(root);
});

test("plan discard normal mode leaves non-matching approvals untouched and refuses missing or malformed approvals", async () => {
  // Draft plus only an unrelated approval record: PLAN removed, approvals bytes preserved.
  {
    const root = await initProject("dogent-plan-discard-preserve-");
    const draft = buildDraft();
    writeBacklog(root, [{ id: "T-001", status: " " }]);
    write(root, "docs/PLAN.md", draft);
    const approvalsText = prettyApprovals([approvalRecord("T-002", ORPHAN_HASH)]);
    write(root, ".dogent/approvals.json", approvalsText);
    const planBefore = readBytes(root, "docs/PLAN.md");
    const result = await runPlan("discard", root, ["T-001", "--yes", "--json"]);
    assert.equal(result.exitCode, 0, JSON.stringify(result.response));
    assert.equal(result.response.status, "ok");
    assert.deepEqual(result.response.diagnostics, []);
    assert.deepEqual(result.response.data, {
      taskId: "T-001",
      discarded: true,
      planRemoved: true,
      approvalRecordRemoved: false,
      approvalRecordsCleared: 0,
      approvalsFileCreated: false,
      approvalsFileReset: false,
      forcedMalformedPlan: false,
      backlogStatus: "todo",
      backlogPosition: "queue-head",
      notes: ["APPROVAL_RECORD_PRESERVED"],
      backups: result.response.data.backups,
    });
    assert.equal(result.response.data.backups.length, 1);
    assert.deepEqual(readBytes(root, result.response.data.backups[0]), planBefore);
    assert.equal(readText(root, ".dogent/approvals.json"), approvalsText);
  }

  // No PLAN, only unrelated approval records: not-found and zero writes.
  {
    const root = await initProject("dogent-plan-discard-not-found-");
    writeBacklog(root, [{ id: "T-002", status: " " }]);
    const approvalsText = prettyApprovals([approvalRecord("T-002", ORPHAN_HASH)]);
    write(root, ".dogent/approvals.json", approvalsText);
    const before = snapshot(root);
    const result = await runPlan("discard", root, ["T-001", "--yes", "--json"]);
    assert.equal(result.exitCode, 1, JSON.stringify(result.response));
    assert.equal(result.response.status, "blocked");
    assert.ok(diagnosticCodes(result.response).includes("WORKFLOW_NOT_FOUND"));
    assert.equal(result.response.data.discarded, false);
    assert.equal(result.response.data.planRemoved, false);
    assert.equal(result.response.data.approvalRecordRemoved, false);
    assert.equal(result.response.data.approvalsFileCreated, false);
    assert.equal(result.response.data.approvalsFileReset, false);
    assert.equal(result.response.data.approvalRecordsCleared, 0);
    assert.deepEqual(result.response.data.backups, []);
    assert.deepEqual(snapshot(root), before);
  }

  // Missing approvals block normal discard without writes.
  {
    const root = await initProject("dogent-plan-discard-missing-");
    writeBacklog(root, [{ id: "T-001", status: " " }]);
    write(root, "docs/PLAN.md", buildDraft());
    unlinkSync(join(root, ".dogent/approvals.json"));
    const before = snapshot(root);
    const result = await runPlan("discard", root, ["T-001", "--yes", "--json"]);
    assert.equal(result.exitCode, 1, JSON.stringify(result.response));
    assert.ok(diagnosticCodes(result.response).includes("WORKFLOW_APPROVALS_MISSING"));
    assert.deepEqual(result.response.data.backups, []);
    assert.deepEqual(snapshot(root), before);
  }

  // Malformed approvals block normal discard without writes even when PLAN is valid.
  {
    const root = await initProject("dogent-plan-discard-malformed-approvals-");
    writeBacklog(root, [{ id: "T-001", status: " " }]);
    write(root, "docs/PLAN.md", buildDraft());
    write(root, ".dogent/approvals.json", "{broken\n");
    const before = snapshot(root);
    const result = await runPlan("discard", root, ["T-001", "--yes", "--json"]);
    assert.equal(result.exitCode, 1, JSON.stringify(result.response));
    assert.equal(result.response.status, "blocked");
    assert.ok(result.response.diagnostics.length > 0);
    assert.deepEqual(result.response.data.backups, []);
    assert.deepEqual(snapshot(root), before);
  }
});

test("plan discard approval-only repair removes only the matching record with or without --force", async () => {
  for (const force of [false, true]) {
    const root = await initProject("dogent-plan-discard-approval-only-");
    writeBacklog(root, [{ id: "T-001", status: " " }]);
    writeApprovals(root, [
      approvalRecord("T-001", ORPHAN_HASH),
      approvalRecord("T-002", ORPHAN_HASH),
    ]);
    const args = ["T-001", "--yes", "--json"];
    if (force) args.push("--force");
    const result = await runPlan("discard", root, args);
    assert.equal(result.exitCode, 0, JSON.stringify(result.response));
    assert.equal(result.response.status, "ok");
    assert.deepEqual(result.response.diagnostics, []);
    assert.deepEqual(result.response.data, {
      taskId: "T-001",
      discarded: false,
      planRemoved: false,
      approvalRecordRemoved: true,
      approvalRecordsCleared: 0,
      approvalsFileCreated: false,
      approvalsFileReset: false,
      forcedMalformedPlan: false,
      backlogStatus: "todo",
      backlogPosition: "queue-head",
      notes: ["APPROVAL_RECORD_PRESERVED"],
      backups: [],
    });
    assert.equal(existsSync(join(root, "docs/PLAN.md")), false);
    assert.equal(
      readText(root, ".dogent/approvals.json"),
      serializeApprovals({
        version: 1,
        approvals: [approvalRecord("T-002", ORPHAN_HASH)],
      }),
    );
    assert.deepEqual(backupNames(root), []);
  }
});

test("plan discard --force backs up raw PLAN and approvals, then resets approvals to canonical bytes", async () => {
  const root = await initProject("dogent-plan-discard-force-");
  const draft = buildDraft();
  const hash = hashPlan(draft);
  writeBacklog(root, [{ id: "T-001", status: " " }]);
  write(root, "docs/PLAN.md", draft);
  writeApprovals(root, [
    approvalRecord("T-001", hash),
    approvalRecord("T-002", ORPHAN_HASH),
  ]);
  const planBefore = readBytes(root, "docs/PLAN.md");
  const approvalsBefore = readBytes(root, ".dogent/approvals.json");
  const backlogBefore = readBytes(root, "docs/BACKLOG.md");

  const noYes = await runPlan("discard", root, ["T-001", "--force", "--json"]);
  assert.equal(noYes.exitCode, 2, JSON.stringify(noYes.response));
  assert.deepEqual(diagnosticCodes(noYes.response), ["PLAN_CONFIRMATION_REQUIRED"]);
  assert.deepEqual(backupNames(root), []);

  const discarded = await runPlan("discard", root, ["T-001", "--force", "--yes", "--json"]);
  assert.equal(discarded.exitCode, 0, JSON.stringify(discarded.response));
  assert.equal(discarded.response.status, "ok");
  assert.deepEqual(discarded.response.diagnostics, []);
  assert.equal(discarded.response.data.discarded, true);
  assert.equal(discarded.response.data.planRemoved, true);
  assert.equal(discarded.response.data.approvalRecordRemoved, false);
  assert.equal(discarded.response.data.approvalRecordsCleared, 2);
  assert.equal(discarded.response.data.approvalsFileCreated, false);
  assert.equal(discarded.response.data.approvalsFileReset, true);
  assert.equal(discarded.response.data.forcedMalformedPlan, false);
  assert.equal(discarded.response.data.backlogStatus, "todo");
  assert.equal(discarded.response.data.backlogPosition, "queue-head");
  assert.deepEqual(discarded.response.data.notes, ["APPROVALS_RESET"]);
  const backups = discarded.response.data.backups as string[];
  assert.equal(backups.length, 2);
  assert.deepEqual(backups, [...backups].sort());
  const planBackup = backups.find((path) => path.includes("/PLAN.md-"));
  const approvalsBackup = backups.find((path) => path.includes("/approvals.json-"));
  assert.ok(planBackup !== undefined);
  assert.ok(approvalsBackup !== undefined);
  assert.deepEqual(readBytes(root, planBackup), planBefore);
  assert.deepEqual(readBytes(root, approvalsBackup), approvalsBefore);
  assert.equal(existsSync(join(root, "docs/PLAN.md")), false);
  assert.equal(readText(root, ".dogent/approvals.json"), CANONICAL_EMPTY_APPROVALS);
  assert.deepEqual(readBytes(root, "docs/BACKLOG.md"), backlogBefore);
  assertNoLockOrTransactions(root);
});

test("plan discard --force handles malformed UTF-8 PLAN and unverifiable identity with raw backups", async () => {
  // Malformed UTF-8 PLAN with matching Task line and parseable approvals.
  {
    const root = await initProject("dogent-plan-discard-force-malformed-");
    writeBacklog(root, [{ id: "T-001", status: " " }]);
    const planBytes = Buffer.concat([
      Buffer.from("Task: T-001\nStatus: draft\n"),
      Buffer.from([0xff, 0xfe, 0x0a]),
    ]);
    writeBytes(root, "docs/PLAN.md", planBytes);
    writeApprovals(root, [
      approvalRecord("T-001", ORPHAN_HASH),
      approvalRecord("T-002", ORPHAN_HASH),
    ]);
    const approvalsBefore = readBytes(root, ".dogent/approvals.json");
    const before = snapshot(root);

    let message = "";
    const declined = await runPlan("discard", root, ["T-001", "--force"], {
      isInteractive: true,
      confirm: async (text) => {
        message = text;
        return false;
      },
    });
    assert.equal(declined.exitCode, 1, JSON.stringify(declined.response));
    assert.deepEqual(diagnosticCodes(declined.response), ["PLAN_CONFIRMATION_DECLINED"]);
    assert.match(message, /Mode: force/);
    assert.match(message, /status: unverifiable/);
    assert.match(message, /Approval records cleared: 2/);
    assert.match(message, /Approval record removed: no/);
    assert.match(message, /Planned backups: .*\.dogent\/backups\/PLAN\.md-/);
    assert.match(message, /\.dogent\/backups\/approvals\.json-/);
    assert.deepEqual(snapshot(root), before);
    assert.deepEqual(backupNames(root), []);

    const discarded = await runPlan("discard", root, ["T-001", "--force", "--yes", "--json"]);
    assert.equal(discarded.exitCode, 0, JSON.stringify(discarded.response));
    assert.equal(discarded.response.status, "ok");
    assert.deepEqual(discarded.response.diagnostics, []);
    assert.equal(discarded.response.data.discarded, true);
    assert.equal(discarded.response.data.planRemoved, true);
    assert.equal(discarded.response.data.approvalRecordRemoved, false);
    assert.equal(discarded.response.data.approvalRecordsCleared, 2);
    assert.equal(discarded.response.data.approvalsFileCreated, false);
    assert.equal(discarded.response.data.approvalsFileReset, true);
    assert.equal(discarded.response.data.forcedMalformedPlan, true);
    assert.equal(discarded.response.data.backlogStatus, "todo");
    assert.equal(discarded.response.data.backlogPosition, "queue-head");
    assert.deepEqual(discarded.response.data.notes, [
      "APPROVALS_RESET",
      "PLAN_STATUS_UNVERIFIABLE",
    ]);
    const backups = discarded.response.data.backups as string[];
    assert.equal(backups.length, 2);
    const planBackup = backups.find((path) => path.includes("/PLAN.md-"));
    const approvalsBackup = backups.find((path) => path.includes("/approvals.json-"));
    assert.ok(planBackup !== undefined);
    assert.ok(approvalsBackup !== undefined);
    assert.deepEqual(readBytes(root, planBackup), planBytes);
    assert.deepEqual(readBytes(root, approvalsBackup), approvalsBefore);
    assert.equal(existsSync(join(root, "docs/PLAN.md")), false);
    assert.equal(readText(root, ".dogent/approvals.json"), CANONICAL_EMPTY_APPROVALS);
  }

  // Unverifiable identity plus absent approvals and unparseable BACKLOG.
  {
    const root = await initProject("dogent-plan-discard-force-identity-");
    write(root, "docs/BACKLOG.md", "not a backlog\n");
    writeBytes(root, "docs/PLAN.md", Uint8Array.from([0xff, 0x23, 0x0a]));
    unlinkSync(join(root, ".dogent/approvals.json"));
    const planBefore = readBytes(root, "docs/PLAN.md");
    const result = await runPlan("discard", root, ["T-001", "--force", "--yes", "--json"]);
    assert.equal(result.exitCode, 0, JSON.stringify(result.response));
    assert.equal(result.response.status, "ok");
    assert.deepEqual(result.response.diagnostics, []);
    assert.equal(result.response.data.discarded, true);
    assert.equal(result.response.data.planRemoved, true);
    assert.equal(result.response.data.approvalRecordRemoved, false);
    assert.equal(result.response.data.approvalRecordsCleared, 0);
    assert.equal(result.response.data.approvalsFileCreated, true);
    assert.equal(result.response.data.approvalsFileReset, false);
    assert.equal(result.response.data.forcedMalformedPlan, true);
    assert.equal(result.response.data.backlogStatus, null);
    assert.equal(result.response.data.backlogPosition, "unavailable");
    assert.deepEqual(result.response.data.notes, [
      "APPROVALS_FILE_MISSING",
      "BACKLOG_UNPARSEABLE",
      "PLAN_IDENTITY_UNVERIFIABLE",
      "PLAN_STATUS_UNVERIFIABLE",
    ]);
    const backups = result.response.data.backups as string[];
    assert.equal(backups.length, 1);
    assert.deepEqual(readBytes(root, backups[0]), planBefore);
    assert.equal(existsSync(join(root, "docs/PLAN.md")), false);
    assert.equal(readText(root, ".dogent/approvals.json"), CANONICAL_EMPTY_APPROVALS);
  }
});

test("plan discard --force leaves canonical-empty approvals untouched and handles missing approvals", async () => {
  // Already canonical-empty approvals with a draft PLAN: only PLAN is backed up and removed.
  {
    const root = await initProject("dogent-plan-discard-canonical-");
    writeBacklog(root, [{ id: "T-001", status: " " }]);
    write(root, "docs/PLAN.md", buildDraft());
    write(root, ".dogent/approvals.json", CANONICAL_EMPTY_APPROVALS);
    const planBefore = readBytes(root, "docs/PLAN.md");
    const result = await runPlan("discard", root, ["T-001", "--force", "--yes", "--json"]);
    assert.equal(result.exitCode, 0, JSON.stringify(result.response));
    assert.equal(result.response.status, "ok");
    assert.deepEqual(result.response.diagnostics, []);
    assert.equal(result.response.data.planRemoved, true);
    assert.equal(result.response.data.approvalRecordRemoved, false);
    assert.equal(result.response.data.approvalRecordsCleared, 0);
    assert.equal(result.response.data.approvalsFileCreated, false);
    assert.equal(result.response.data.approvalsFileReset, false);
    assert.equal(result.response.data.forcedMalformedPlan, false);
    assert.deepEqual(result.response.data.notes, []);
    assert.equal(result.response.data.backups.length, 1);
    assert.deepEqual(readBytes(root, result.response.data.backups[0]), planBefore);
    assert.equal(existsSync(join(root, "docs/PLAN.md")), false);
    assert.equal(readText(root, ".dogent/approvals.json"), CANONICAL_EMPTY_APPROVALS);
    assert.deepEqual(backupNames(root), [
      (result.response.data.backups[0] as string).slice(".dogent/backups/".length),
    ]);
  }

  // No PLAN and no approvals: force creates canonical empty approvals without a backup.
  {
    const root = await initProject("dogent-plan-discard-absent-approvals-");
    writeBacklog(root, [{ id: "T-001", status: " " }]);
    unlinkSync(join(root, ".dogent/approvals.json"));
    const result = await runPlan("discard", root, ["T-001", "--force", "--yes", "--json"]);
    assert.equal(result.exitCode, 0, JSON.stringify(result.response));
    assert.equal(result.response.status, "ok");
    assert.deepEqual(result.response.diagnostics, []);
    assert.deepEqual(result.response.data, {
      taskId: "T-001",
      discarded: false,
      planRemoved: false,
      approvalRecordRemoved: false,
      approvalRecordsCleared: 0,
      approvalsFileCreated: true,
      approvalsFileReset: false,
      forcedMalformedPlan: false,
      backlogStatus: "todo",
      backlogPosition: "queue-head",
      notes: ["APPROVALS_FILE_MISSING"],
      backups: [],
    });
    assert.equal(readText(root, ".dogent/approvals.json"), CANONICAL_EMPTY_APPROVALS);
    assert.deepEqual(backupNames(root), []);

    // Re-running against the canonical empty file is a zero-write not-found.
    const stable = snapshot(root);
    const again = await runPlan("discard", root, ["T-001", "--force", "--yes", "--json"]);
    assert.equal(again.exitCode, 1, JSON.stringify(again.response));
    assert.equal(again.response.status, "blocked");
    assert.ok(diagnosticCodes(again.response).includes("WORKFLOW_NOT_FOUND"));
    assert.deepEqual(again.response.data.backups, []);
    assert.deepEqual(snapshot(root), stable);
  }
});

test("plan discard --force repairs malformed or missing approvals without a PLAN", async () => {
  // Parse-invalid but byte-readable approvals are backed up raw before reset.
  {
    const root = await initProject("dogent-plan-discard-force-approvals-");
    write(root, ".dogent/approvals.json", "not-json\n");
    write(root, "docs/BACKLOG.md", "broken backlog\n");
    const approvalsBefore = readBytes(root, ".dogent/approvals.json");
    const before = snapshot(root);

    const normal = await runPlan("discard", root, ["T-001", "--yes", "--json"]);
    assert.equal(normal.exitCode, 1, JSON.stringify(normal.response));
    assert.equal(normal.response.status, "blocked");
    assert.deepEqual(normal.response.data.backups, []);
    assert.deepEqual(snapshot(root), before);

    const repaired = await runPlan("discard", root, ["T-001", "--force", "--yes", "--json"]);
    assert.equal(repaired.exitCode, 0, JSON.stringify(repaired.response));
    assert.equal(repaired.response.status, "ok");
    assert.deepEqual(repaired.response.diagnostics, []);
    assert.deepEqual(repaired.response.data, {
      taskId: "T-001",
      discarded: false,
      planRemoved: false,
      approvalRecordRemoved: false,
      approvalRecordsCleared: 0,
      approvalsFileCreated: false,
      approvalsFileReset: true,
      forcedMalformedPlan: false,
      backlogStatus: null,
      backlogPosition: "unavailable",
      notes: ["APPROVALS_RESET", "BACKLOG_UNPARSEABLE"],
      backups: repaired.response.data.backups,
    });
    assert.equal(repaired.response.data.backups.length, 1);
    const backupPath = repaired.response.data.backups[0] as string;
    assert.match(backupPath, /^\.dogent\/backups\/approvals\.json-/);
    assert.deepEqual(readBytes(root, backupPath), approvalsBefore);
    assert.equal(readText(root, ".dogent/approvals.json"), CANONICAL_EMPTY_APPROVALS);
    assert.deepEqual(backupNames(root), [backupPath.slice(".dogent/backups/".length)]);
  }
});

test("plan discard --force refuses approved, mismatched-task and non-regular targets with zero backups and writes", async () => {
  // Approved PLAN is never force-discarded.
  {
    const root = await initProject("dogent-plan-discard-force-approved-");
    const draft = buildDraft();
    writeBacklog(root, [{ id: "T-001", status: " " }]);
    writeApprovedPlan(root, draft, "approved");
    const before = snapshot(root);
    const result = await runPlan("discard", root, ["T-001", "--force", "--yes", "--json"]);
    assert.equal(result.exitCode, 1, JSON.stringify(result.response));
    assert.equal(result.response.status, "blocked");
    assert.ok(diagnosticCodes(result.response).includes("WORKFLOW_PLAN_NOT_DRAFT"));
    assert.deepEqual(result.response.data.backups, []);
    assert.deepEqual(snapshot(root), before);
    assert.deepEqual(backupNames(root), []);
  }

  // Unambiguous mismatched Task ID in a malformed PLAN is refused.
  {
    const root = await initProject("dogent-plan-discard-force-mismatch-");
    writeBacklog(root, [{ id: "T-001", status: " " }]);
    writeBytes(
      root,
      "docs/PLAN.md",
      Buffer.concat([Buffer.from("Task: T-002\n"), Buffer.from([0xff, 0x0a])]),
    );
    const before = snapshot(root);
    const result = await runPlan("discard", root, ["T-001", "--force", "--yes", "--json"]);
    assert.equal(result.exitCode, 1, JSON.stringify(result.response));
    assert.equal(result.response.status, "blocked");
    assert.ok(diagnosticCodes(result.response).includes("WORKFLOW_PLAN_TASK_MISMATCH"));
    assert.deepEqual(result.response.data.backups, []);
    assert.deepEqual(snapshot(root), before);
    assert.deepEqual(backupNames(root), []);
  }

  // Symlinked PLAN is a hard refusal even with --force.
  {
    const root = await initProject("dogent-plan-discard-force-symlink-");
    writeBacklog(root, [{ id: "T-001", status: " " }]);
    write(root, "docs/plan-target.md", buildDraft());
    symlinkSync(join(root, "docs/plan-target.md"), join(root, "docs/PLAN.md"));
    const targetBefore = readBytes(root, "docs/plan-target.md");
    const before = snapshot(root);
    const result = await runPlan("discard", root, ["T-001", "--force", "--yes", "--json"]);
    assert.equal(result.exitCode, 2, JSON.stringify(result.response));
    assert.equal(result.response.status, "error");
    assert.ok(result.response.diagnostics.length > 0);
    assert.deepEqual(result.response.data.backups, []);
    assert.deepEqual(snapshot(root), before);
    assert.deepEqual(readBytes(root, "docs/plan-target.md"), targetBefore);
    assert.deepEqual(backupNames(root), []);
  }
});

test("plan discard reports BACKLOG status and position with non-blocking context notes", async () => {
  // Later task.
  {
    const root = await initProject("dogent-plan-discard-later-");
    writeBacklog(root, [
      { id: "T-001", status: " " },
      { id: "T-002", status: " " },
    ]);
    write(root, "docs/PLAN.md", buildDraft({ taskId: "T-002" }));
    const result = await runPlan("discard", root, ["T-002", "--yes", "--json"]);
    assert.equal(result.exitCode, 0, JSON.stringify(result.response));
    assert.equal(result.response.status, "ok");
    assert.equal(result.response.data.planRemoved, true);
    assert.equal(result.response.data.backlogStatus, "todo");
    assert.equal(result.response.data.backlogPosition, "later");
    assert.deepEqual(result.response.data.notes, ["BACKLOG_TASK_NOT_QUEUE_HEAD"]);
  }

  // Task absent from BACKLOG.
  {
    const root = await initProject("dogent-plan-discard-absent-");
    writeBacklog(root, [{ id: "T-002", status: " " }]);
    write(root, "docs/PLAN.md", buildDraft());
    const result = await runPlan("discard", root, ["T-001", "--yes", "--json"]);
    assert.equal(result.exitCode, 0, JSON.stringify(result.response));
    assert.equal(result.response.status, "ok");
    assert.equal(result.response.data.planRemoved, true);
    assert.equal(result.response.data.backlogStatus, null);
    assert.equal(result.response.data.backlogPosition, "absent");
    assert.deepEqual(result.response.data.notes, ["BACKLOG_TASK_NOT_FOUND"]);
  }

  // Completed task with no queue head.
  {
    const root = await initProject("dogent-plan-discard-completed-");
    writeBacklog(root, [
      { id: "T-001", status: "x" },
      { id: "T-002", status: "x" },
    ]);
    write(root, "docs/PLAN.md", buildDraft({ taskId: "T-002" }));
    const result = await runPlan("discard", root, ["T-002", "--yes", "--json"]);
    assert.equal(result.exitCode, 0, JSON.stringify(result.response));
    assert.equal(result.response.status, "ok");
    assert.equal(result.response.data.planRemoved, true);
    assert.equal(result.response.data.backlogStatus, "done");
    assert.equal(result.response.data.backlogPosition, "completed");
    assert.deepEqual(result.response.data.notes, [
      "BACKLOG_STATUS_NOT_RESET",
      "BACKLOG_TASK_COMPLETED",
    ]);
  }
});

test("plan discard rolls back target changes and removes newly created backups when the transaction aborts", async () => {
  const root = await initProject("dogent-plan-discard-rollback-");
  const draft = buildDraft();
  const hash = hashPlan(draft);
  writeBacklog(root, [{ id: "T-001", status: " " }]);
  write(root, "docs/PLAN.md", draft);
  writeApprovals(root, [
    approvalRecord("T-001", hash),
    approvalRecord("T-002", ORPHAN_HASH),
  ]);
  const planBefore = readBytes(root, "docs/PLAN.md");
  const approvalsBefore = readBytes(root, ".dogent/approvals.json");

  const failed = await runPlan("discard", root, ["T-001", "--force", "--yes", "--json"], {
    applyHooks: {
      beforeCommit: () => {
        throw new Error("simulated transaction failure");
      },
    },
  });
  assert.equal(failed.exitCode, 2, JSON.stringify(failed.response));
  assert.equal(failed.response.status, "error");
  assert.ok(diagnosticCodes(failed.response).includes("TRANSACTION_IO_ERROR"));
  assert.deepEqual(failed.response.data.backups, []);
  assert.equal(failed.response.data.planRemoved, false);
  assert.deepEqual(readBytes(root, "docs/PLAN.md"), planBefore);
  assert.deepEqual(readBytes(root, ".dogent/approvals.json"), approvalsBefore);
  assert.deepEqual(backupNames(root), []);
  assert.deepEqual(transactionNames(root), []);
  assert.equal(existsSync(join(root, ".dogent/cli.lock")), false);
});
