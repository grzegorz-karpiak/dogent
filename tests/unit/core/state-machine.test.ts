import assert from "node:assert/strict";
import test from "node:test";
import { sortDiagnostics } from "../../../src/core/diagnostics.js";
import { parseApprovals } from "../../../src/core/parsers/approvals.js";
import { parseArchivedPlan } from "../../../src/core/parsers/archive.js";
import { parseBacklog } from "../../../src/core/parsers/backlog.js";
import { parseActivePlan } from "../../../src/core/parsers/plan.js";
import { computePlanApprovalHash } from "../../../src/core/plan-hash.js";
import {
  CANONICAL_EMPTY_APPROVALS,
  serializeApprovals,
} from "../../../src/core/serializers/approvals.js";
import {
  serializeApprovedPlan,
  serializeArchivedPlan,
  serializeBacklogTaskStatus,
  serializeInProgressPlan,
  serializeRevisedPlan,
  type BacklogTaskStatusName,
} from "../../../src/core/serializers/workflow.js";
import {
  approvePlan,
  completeTask,
  discardPlan,
  evaluateWorkflowState,
  revisePlan,
  startPlan,
  type WorkflowSnapshot,
  type WorkflowTransitionResult,
} from "../../../src/core/state-machine.js";

const APPROVED_AT = "2026-12-19T10:00:00Z";
const COMPLETED_AT = "2026-12-19T11:00:00Z";
const TEST_COMMAND =
  "npm run test:unit -- dist-test/tests/unit/core/state-machine.test.js";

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
    "Model the workflow state machine.",
    "",
    "## Approach",
    "- Selected approach: pure transitions over shared parsers.",
    "",
    "## Acceptance Criteria",
    "- [AC-1] State transitions are deterministic.",
    "",
    "## Scope",
    "- In: src/core/state-machine.ts.",
    "- Out: filesystem writes.",
    "",
    "## Steps",
    "1. Evaluate the state.",
    "2. Apply the transition.",
    "",
    "## Verification",
    `Command: ${command}`,
    "Expected: exit code 0.",
    "Criterion checks:",
    "- AC-1: unit test asserts deterministic transitions.",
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

function backlogWith(
  lines: Array<{ id: string; status: string; test?: string }>,
): string {
  return [
    "# Backlog",
    "",
    "Stage: M1",
    "",
    ...lines.map(
      (item) =>
        `- [${item.status}] [${item.id}] Task ${item.id} | Files: src/core/state-machine.ts | Test: ${item.test ?? TEST_COMMAND}`,
    ),
    "",
  ].join("\n");
}

function oneTaskBacklog(
  status = " ",
  id = "T-001",
  command = TEST_COMMAND,
): string {
  return backlogWith([{ id, status, test: command }]);
}

function approvalDocument(
  records: Array<{ taskId: string; planHash: string; approvedAt?: string }>,
): string {
  return serializeApprovals({
    version: 1,
    approvals: records.map((record) => ({
      taskId: record.taskId,
      planHash: record.planHash,
      approvedAt: record.approvedAt ?? APPROVED_AT,
    })),
  });
}

function hashOfPlan(plan: string): string {
  const result = computePlanApprovalHash(plan);
  assert.equal(result.ok, true);
  if (!result.ok) throw new Error("hash failed");
  return result.hash;
}

function approvedPlan(
  draft: string,
  options: { approvedAt?: string; hash?: string } = {},
): string {
  const hash = options.hash ?? hashOfPlan(draft);
  return serializeApprovedPlan(draft, {
    approvedAt: options.approvedAt ?? APPROVED_AT,
    approvedHash: hash,
  });
}

function inProgressPlan(draft: string): string {
  return serializeInProgressPlan(approvedPlan(draft));
}

function snapshot(
  overrides: Partial<WorkflowSnapshot> = {},
): WorkflowSnapshot {
  return {
    activePlan: null,
    backlog: oneTaskBacklog(),
    approvals: CANONICAL_EMPTY_APPROVALS,
    archives: [],
    ...overrides,
  };
}

function codes(result: { diagnostics: Array<{ code: string }> }): string[] {
  return result.diagnostics.map((diagnostic) => diagnostic.code);
}

function noteCodes(result: { notes: Array<{ code: string }> }): string[] {
  return result.notes.map((note) => note.code);
}

function expectOk(
  result: WorkflowTransitionResult,
): asserts result is WorkflowTransitionResult & { ok: true } {
  assert.equal(
    result.ok,
    true,
    `expected success, got ${JSON.stringify(result.diagnostics)}`,
  );
}

function expectRefused(
  result: WorkflowTransitionResult,
  code: string,
): void {
  assert.equal(result.ok, false, `expected refusal with ${code}`);
  assert.equal(result.mutations.length, 0);
  assert.ok(
    codes(result).includes(code),
    `expected ${code}, got ${codes(result)}`,
  );
}

function mutation(
  result: WorkflowTransitionResult,
  path: string,
): string | null | undefined {
  return result.mutations.find((item) => item.path === path)?.content;
}

test("workflow serializers edit only managed PLAN metadata and keep the hash stable", () => {
  const draft = buildDraft();
  const approved = serializeApprovedPlan(draft, {
    approvedAt: APPROVED_AT,
    approvedHash: hashOfPlan(draft),
  });
  const parsedApproved = parseActivePlan(approved);
  assert.deepEqual(parsedApproved.diagnostics, []);
  assert.equal(parsedApproved.plan?.metadata.status, "approved");
  assert.equal(parsedApproved.plan?.metadata.approvedAt, APPROVED_AT);
  assert.equal(hashOfPlan(approved), hashOfPlan(draft));
  assert.ok(approved.includes("## Approach\n- Selected approach: pure transitions over shared parsers."));

  const started = serializeInProgressPlan(approved);
  assert.deepEqual(parseActivePlan(started).diagnostics, []);
  assert.equal(parseActivePlan(started).plan?.metadata.status, "in-progress");
  assert.equal(hashOfPlan(started), hashOfPlan(draft));
  assert.equal(serializeInProgressPlan(started), started);

  const revised = serializeRevisedPlan(started);
  assert.deepEqual(parseActivePlan(revised).diagnostics, []);
  assert.equal(parseActivePlan(revised).plan?.metadata.status, "draft");
  assert.equal(revised.includes("ApprovedAt:"), false);
  assert.equal(revised.includes("ApprovedHash:"), false);
  assert.equal(serializeRevisedPlan(revised), revised);
  assert.equal(
    revised.slice(revised.indexOf("## Context")),
    draft.slice(draft.indexOf("## Context")),
  );
});

test("workflow serializers create a valid archived PLAN preserving approval metadata", () => {
  const draft = buildDraft();
  const inProgress = inProgressPlan(draft);
  const archived = serializeArchivedPlan(inProgress, {
    completedAt: COMPLETED_AT,
  });
  const parsed = parseArchivedPlan(archived, { taskId: "T-001" });
  assert.deepEqual(parsed.diagnostics, []);
  assert.equal(parsed.plan?.metadata.status, "done");
  assert.equal(parsed.plan?.metadata.approvedAt, APPROVED_AT);
  assert.equal(parsed.plan?.metadata.completedAt, COMPLETED_AT);
  assert.equal(parsed.plan?.metadata.approvedHash, hashOfPlan(draft));
  assert.ok(
    archived.indexOf("CompletedAt:") > archived.indexOf("ApprovedHash:"),
  );
});

test("workflow serializers normalize CRLF to LF without touching body content", () => {
  const draft = buildDraft();
  const crlf = draft.replace(/\n/g, "\r\n");
  const approved = serializeApprovedPlan(crlf, {
    approvedAt: APPROVED_AT,
    approvedHash: hashOfPlan(crlf),
  });
  assert.equal(approved.includes("\r"), false);
  assert.equal(approved.endsWith("\n"), true);
  assert.deepEqual(parseActivePlan(approved).diagnostics, []);
});

test("workflow backlog serializer changes only the targeted task checkbox", () => {
  const backlog = backlogWith([
    { id: "T-001", status: "~" },
    { id: "T-002", status: " " },
  ]);
  const updated = serializeBacklogTaskStatus(backlog, "T-001", "done");
  const parsed = parseBacklog(updated);
  assert.deepEqual(parsed.diagnostics, []);
  assert.deepEqual(
    parsed.backlog?.tasks.map((task) => [task.id, task.status]),
    [
      ["T-001", "done"],
      ["T-002", "todo"],
    ],
  );
  assert.equal(
    updated.replace("- [x] [T-001]", "- [~] [T-001]"),
    backlog,
  );
  assert.equal(
    serializeBacklogTaskStatus(backlog.replace(/\n/g, "\r\n"), "T-002", "done")
      .includes("\r"),
    false,
  );
});

test("evaluateWorkflowState derives a valid draft state and queue head", () => {
  const state = evaluateWorkflowState(snapshot({ activePlan: buildDraft() }));
  assert.equal(state.planStatus, "draft");
  assert.equal(state.queueHead?.id, "T-001");
  assert.equal(state.valid, true);
  assert.deepEqual(
    state.diagnostics,
    sortDiagnostics(state.diagnostics),
  );
});

test("evaluateWorkflowState reports invalid plans and approval mismatches deterministically", () => {
  const invalid = evaluateWorkflowState(
    snapshot({ activePlan: "# Plan\nTask: T-001\nStatus: draft\n" }),
  );
  assert.equal(invalid.planStatus, "invalid");
  assert.equal(invalid.valid, false);
  assert.ok(invalid.diagnostics.length > 0);

  const draft = buildDraft();
  const withRecord = evaluateWorkflowState(
    snapshot({
      activePlan: draft,
      approvals: approvalDocument([
        { taskId: "T-001", planHash: hashOfPlan(draft) },
      ]),
    }),
  );
  assert.equal(withRecord.valid, false);
  assert.ok(codes(withRecord).includes("WORKFLOW_APPROVAL_ORPHAN"));

  const missing = evaluateWorkflowState(
    snapshot({ activePlan: approvedPlan(draft) }),
  );
  assert.ok(codes(missing).includes("WORKFLOW_APPROVAL_MISSING"));

  const mismatch = evaluateWorkflowState(
    snapshot({
      activePlan: approvedPlan(draft),
      approvals: approvalDocument([
        { taskId: "T-001", planHash: "0".repeat(64) },
      ]),
    }),
  );
  assert.ok(codes(mismatch).includes("WORKFLOW_APPROVAL_MISMATCH"));

  const extra = evaluateWorkflowState(
    snapshot({
      activePlan: approvedPlan(draft),
      approvals: approvalDocument([
        { taskId: "T-001", planHash: hashOfPlan(draft) },
        { taskId: "T-002", planHash: "1".repeat(64) },
      ]),
    }),
  );
  assert.ok(codes(extra).includes("WORKFLOW_APPROVAL_ORPHAN"));
  assert.deepEqual(extra.diagnostics, sortDiagnostics(extra.diagnostics));
});

test("evaluateWorkflowState enforces archive pairing and queue-head rules", () => {
  const missingArchive = evaluateWorkflowState(
    snapshot({
      backlog: oneTaskBacklog("x"),
    }),
  );
  assert.ok(codes(missingArchive).includes("ARCHIVE_BACKLOG_MISSING"));

  const laterPlan = evaluateWorkflowState(
    snapshot({
      activePlan: buildDraft({ taskId: "T-002" }),
      backlog: oneTaskBacklog(" ", "T-001"),
    }),
  );
  assert.ok(codes(laterPlan).includes("WORKFLOW_TASK_NOT_QUEUE_HEAD"));

  const blockedPlan = evaluateWorkflowState(
    snapshot({
      activePlan: buildDraft(),
      backlog: oneTaskBacklog("!"),
    }),
  );
  assert.ok(codes(blockedPlan).includes("WORKFLOW_TASK_STATUS"));
});

test("approvePlan writes approved metadata and one matching approval record", () => {
  const draft = buildDraft();
  const result = approvePlan(snapshot({ activePlan: draft }), "T-001", APPROVED_AT);
  expectOk(result);
  const planText = mutation(result, "docs/PLAN.md");
  const approvalsText = mutation(result, ".dogent/approvals.json");
  assert.equal(typeof planText, "string");
  assert.equal(typeof approvalsText, "string");
  assert.deepEqual(parseActivePlan(planText ?? "").diagnostics, []);
  assert.equal(parseActivePlan(planText ?? "").plan?.metadata.status, "approved");
  assert.equal(hashOfPlan(planText ?? ""), hashOfPlan(draft));
  const parsedApprovals = parseApprovals(approvalsText ?? "");
  assert.deepEqual(parsedApprovals.diagnostics, []);
  assert.deepEqual(parsedApprovals.approvals?.approvals, [
    { taskId: "T-001", planHash: hashOfPlan(draft), approvedAt: APPROVED_AT },
  ]);
});

test("approvePlan is idempotent for an identical approved state", () => {
  const draft = buildDraft();
  const plan = approvedPlan(draft);
  const result = approvePlan(
    snapshot({
      activePlan: plan,
      approvals: approvalDocument([
        { taskId: "T-001", planHash: hashOfPlan(draft) },
      ]),
    }),
    "T-001",
    APPROVED_AT,
  );
  expectOk(result);
  assert.equal(result.changed, false);
  assert.deepEqual(result.mutations, []);
});

test("approvePlan refuses open questions, command mismatch, blocked tasks and stale records", () => {
  expectRefused(
    approvePlan(
      snapshot({ activePlan: buildDraft({ openQuestions: "- Which API?" }) }),
      "T-001",
      APPROVED_AT,
    ),
    "WORKFLOW_OPEN_QUESTIONS",
  );
  expectRefused(
    approvePlan(
      snapshot({
        activePlan: buildDraft(),
        backlog: oneTaskBacklog(" ", "T-001", "npm test -- different"),
      }),
      "T-001",
      APPROVED_AT,
    ),
    "WORKFLOW_VERIFICATION_COMMAND_MISMATCH",
  );
  expectRefused(
    approvePlan(
      snapshot({ activePlan: buildDraft(), backlog: oneTaskBacklog("!") }),
      "T-001",
      APPROVED_AT,
    ),
    "WORKFLOW_TASK_STATUS",
  );
  const draft = buildDraft();
  expectRefused(
    approvePlan(
      snapshot({
        activePlan: draft,
        approvals: approvalDocument([
          { taskId: "T-001", planHash: hashOfPlan(draft) },
        ]),
      }),
      "T-001",
      APPROVED_AT,
    ),
    "WORKFLOW_APPROVAL_ORPHAN",
  );
  expectRefused(
    approvePlan(
      snapshot({ activePlan: buildDraft() }),
      "T-001",
      "not-a-timestamp",
    ),
    "WORKFLOW_TIMESTAMP_INVALID",
  );
});

test("startPlan moves approved PLAN and BACKLOG task to in-progress", () => {
  const draft = buildDraft();
  const result = startPlan(
    snapshot({
      activePlan: approvedPlan(draft),
      approvals: approvalDocument([
        { taskId: "T-001", planHash: hashOfPlan(draft) },
      ]),
    }),
    "T-001",
  );
  expectOk(result);
  const planText = mutation(result, "docs/PLAN.md") ?? "";
  const backlogText = mutation(result, "docs/BACKLOG.md") ?? "";
  assert.equal(parseActivePlan(planText).plan?.metadata.status, "in-progress");
  assert.equal(parseBacklog(backlogText).backlog?.tasks[0]?.status, "in-progress");
  assert.equal(mutation(result, ".dogent/approvals.json"), undefined);
});

test("startPlan is idempotent for a matching in-progress state and refuses other states", () => {
  const draft = buildDraft();
  const idempotent = startPlan(
    snapshot({
      activePlan: inProgressPlan(draft),
      backlog: oneTaskBacklog("~"),
      approvals: approvalDocument([
        { taskId: "T-001", planHash: hashOfPlan(draft) },
      ]),
    }),
    "T-001",
  );
  expectOk(idempotent);
  assert.equal(idempotent.changed, false);

  expectRefused(
    startPlan(snapshot({ activePlan: buildDraft() }), "T-001"),
    "WORKFLOW_PLAN_NOT_APPROVED",
  );
  expectRefused(
    startPlan(
      snapshot({
        activePlan: approvedPlan(draft),
        backlog: oneTaskBacklog("!"),
        approvals: approvalDocument([
          { taskId: "T-001", planHash: hashOfPlan(draft) },
        ]),
      }),
      "T-001",
    ),
    "WORKFLOW_TASK_STATUS",
  );
});

test("completeTask creates the archive, marks the task done and removes plan and approval", () => {
  const draft = buildDraft();
  const result = completeTask(
    snapshot({
      activePlan: inProgressPlan(draft),
      backlog: oneTaskBacklog("~"),
      approvals: approvalDocument([
        { taskId: "T-001", planHash: hashOfPlan(draft) },
      ]),
    }),
    "T-001",
    COMPLETED_AT,
  );
  expectOk(result);
  const archive = mutation(result, "docs/plans/T-001.md") ?? "";
  assert.deepEqual(
    parseArchivedPlan(archive, { taskId: "T-001" }).diagnostics,
    [],
  );
  assert.equal(parseArchivedPlan(archive, { taskId: "T-001" }).plan?.metadata.completedAt, COMPLETED_AT);
  assert.equal(mutation(result, "docs/PLAN.md"), null);
  assert.equal(
    parseBacklog(mutation(result, "docs/BACKLOG.md") ?? "").backlog?.tasks[0]
      ?.status,
    "done",
  );
  assert.equal(
    mutation(result, ".dogent/approvals.json"),
    CANONICAL_EMPTY_APPROVALS,
  );
});

test("completeTask refuses an existing archive and non-in-progress state", () => {
  const draft = buildDraft();
  const base = {
    activePlan: inProgressPlan(draft),
    backlog: oneTaskBacklog("~"),
    approvals: approvalDocument([
      { taskId: "T-001", planHash: hashOfPlan(draft) },
    ]),
  };
  expectRefused(
    completeTask(
      snapshot({
        ...base,
        archives: [{ kind: "file", name: "T-001.md", content: archive() }],
      }),
      "T-001",
      COMPLETED_AT,
    ),
    "WORKFLOW_ARCHIVE_EXISTS",
  );
  expectRefused(
    completeTask(
      snapshot({
        activePlan: approvedPlan(draft),
        backlog: oneTaskBacklog(" "),
        approvals: base.approvals,
      }),
      "T-001",
      COMPLETED_AT,
    ),
    "WORKFLOW_PLAN_NOT_IN_PROGRESS",
  );

  function archive(): string {
    return serializeArchivedPlan(inProgressPlan(draft), {
      completedAt: COMPLETED_AT,
    });
  }
});

test("revisePlan resets approved or in-progress state and BACKLOG [~] to [ ]", () => {
  const draft = buildDraft();
  const result = revisePlan(
    snapshot({
      activePlan: inProgressPlan(draft),
      backlog: oneTaskBacklog("~"),
      approvals: approveResultApprovals(draft),
    }),
    "T-001",
  );
  expectOk(result);
  const planText = mutation(result, "docs/PLAN.md") ?? "";
  assert.equal(parseActivePlan(planText).plan?.metadata.status, "draft");
  assert.equal(mutation(result, "docs/BACKLOG.md")?.includes("- [ ] [T-001]"), true);
  assert.equal(result.mutations.some((item) => item.path.endsWith("approvals.json")), true);
  assert.deepEqual(
    parseApprovals(mutation(result, ".dogent/approvals.json") ?? "").approvals,
    { version: 1, approvals: [] },
  );
});

test("revisePlan preserves unrelated approval records and reports them as notes", () => {
  const draft = buildDraft();
  const result = revisePlan(
    snapshot({
      activePlan: approvedPlan(draft),
      backlog: oneTaskBacklog(" "),
      approvals: approvalDocument([
        { taskId: "T-001", planHash: hashOfPlan(draft) },
        { taskId: "T-002", planHash: "2".repeat(64) },
      ]),
    }),
    "T-001",
  );
  expectOk(result);
  assert.ok(noteCodes(result).includes("APPROVAL_RECORD_PRESERVED"));
  const approvalsText = mutation(result, ".dogent/approvals.json") ?? "";
  assert.deepEqual(
    parseApprovals(approvalsText).approvals?.approvals.map((item) => item.taskId),
    ["T-002"],
  );
});

test("revisePlan handles clean drafts, draft orphan records and approval-only repair", () => {
  const draft = buildDraft();
  const clean = revisePlan(
    snapshot({ activePlan: draft }),
    "T-001",
  );
  expectOk(clean);
  assert.equal(clean.changed, false);
  assert.deepEqual(clean.mutations, []);

  const draftOrphan = revisePlan(
    snapshot({
      activePlan: draft,
      approvals: approvalDocument([
        { taskId: "T-001", planHash: hashOfPlan(draft) },
      ]),
    }),
    "T-001",
  );
  expectOk(draftOrphan);
  assert.equal(draftOrphan.mutations.length, 1);
  assert.equal(draftOrphan.mutations[0].path, ".dogent/approvals.json");
  assert.equal(draftOrphan.mutations[0].content, CANONICAL_EMPTY_APPROVALS);

  const orphanOnly = revisePlan(
    snapshot({
      approvals: approvalDocument([
        { taskId: "T-001", planHash: hashOfPlan(draft) },
      ]),
    }),
    "T-001",
  );
  expectOk(orphanOnly);
  assert.equal(orphanOnly.mutations[0]?.path, ".dogent/approvals.json");

  expectRefused(
    revisePlan(snapshot({ activePlan: null }), "T-001"),
    "WORKFLOW_NOT_FOUND",
  );
});

test("revisePlan reports non-blocking BACKLOG context without resetting human-owned states", () => {
  const draft = buildDraft();
  for (const status of ["!", "x"]) {
    const result = revisePlan(
      snapshot({
        activePlan: approvedPlan(draft),
        backlog: oneTaskBacklog(status),
        approvals: approvalDocument([
          { taskId: "T-001", planHash: hashOfPlan(draft) },
        ]),
      }),
      "T-001",
    );
    expectOk(result);
    assert.ok(noteCodes(result).includes("BACKLOG_STATUS_NOT_RESET"));
    assert.equal(result.mutations.some((item) => item.path === "docs/BACKLOG.md"), false);
  }

  const malformed = revisePlan(
    snapshot({
      activePlan: approvedPlan(draft),
      backlog: "# Backlog\nStage: M1\nnot a task\n",
      approvals: approvalDocument([
        { taskId: "T-001", planHash: hashOfPlan(draft) },
      ]),
    }),
    "T-001",
  );
  expectOk(malformed);
  assert.ok(noteCodes(malformed).includes("BACKLOG_UNPARSEABLE"));
  assert.equal(malformed.mutations.some((item) => item.path === "docs/BACKLOG.md"), false);
});

test("revisePlan fails closed when approvals are malformed", () => {
  expectRefused(
    revisePlan(
      snapshot({ activePlan: buildDraft(), approvals: "{bad" }),
      "T-001",
    ),
    "STRICT_JSON_SYNTAX",
  );
});

test("discardPlan normal mode removes a draft and only its matching approval record", () => {
  const draft = buildDraft();
  const result = discardPlan(
    snapshot({
      activePlan: draft,
      backlog: oneTaskBacklog("!", "T-001"),
      approvals: approvalDocument([
        { taskId: "T-001", planHash: hashOfPlan(draft) },
        { taskId: "T-002", planHash: "2".repeat(64) },
      ]),
    }),
    "T-001",
  );
  expectOk(result);
  assert.equal(mutation(result, "docs/PLAN.md"), null);
  assert.equal(result.mutations.some((item) => item.path === "docs/BACKLOG.md"), false);
  assert.ok(noteCodes(result).includes("BACKLOG_STATUS_NOT_RESET"));
  assert.ok(noteCodes(result).includes("APPROVAL_RECORD_PRESERVED"));
  assert.deepEqual(
    parseApprovals(mutation(result, ".dogent/approvals.json") ?? "").approvals
      ?.approvals.map((item) => item.taskId),
    ["T-002"],
  );
});

test("discardPlan normal mode refuses approved plans, malformed approvals and mismatches", () => {
  const draft = buildDraft();
  expectRefused(
    discardPlan(
      snapshot({ activePlan: approvedPlan(draft) }),
      "T-001",
    ),
    "WORKFLOW_PLAN_NOT_DRAFT",
  );
  expectRefused(
    discardPlan(
      snapshot({ activePlan: draft, approvals: "{bad" }),
      "T-001",
    ),
    "STRICT_JSON_SYNTAX",
  );
  expectRefused(
    discardPlan(
      snapshot({ activePlan: buildDraft({ taskId: "T-002" }) }),
      "T-001",
    ),
    "WORKFLOW_PLAN_TASK_MISMATCH",
  );
});

test("discardPlan handles approval-only repair and not-found cases", () => {
  const draft = buildDraft();
  const repaired = discardPlan(
    snapshot({
      approvals: approvalDocument([
        { taskId: "T-001", planHash: hashOfPlan(draft) },
      ]),
    }),
    "T-001",
  );
  expectOk(repaired);
  assert.equal(repaired.mutations.length, 1);
  assert.equal(repaired.mutations[0]?.path, ".dogent/approvals.json");
  assert.equal(repaired.mutations[0]?.content, CANONICAL_EMPTY_APPROVALS);

  expectRefused(
    discardPlan(snapshot({ activePlan: null }), "T-001"),
    "WORKFLOW_NOT_FOUND",
  );
  expectRefused(
    discardPlan(
      snapshot({
        activePlan: null,
        approvals: approvalDocument([
          { taskId: "T-002", planHash: "2".repeat(64) },
        ]),
      }),
      "T-001",
      { force: true },
    ),
    "WORKFLOW_NOT_FOUND",
  );
});

test("discardPlan force mode refuses approved plans but resets damaged state", () => {
  const draft = buildDraft();
  expectRefused(
    discardPlan(
      snapshot({ activePlan: approvedPlan(draft) }),
      "T-001",
      { force: true },
    ),
    "WORKFLOW_PLAN_NOT_DRAFT",
  );
  expectRefused(
    discardPlan(
      snapshot({ activePlan: buildDraft({ taskId: "T-002" }) }),
      "T-001",
      { force: true },
    ),
    "WORKFLOW_PLAN_TASK_MISMATCH",
  );

  const damagedPlan = "# Plan\nbroken\n";
  const resetPlan = discardPlan(
    snapshot({
      activePlan: damagedPlan,
      approvals: approvalDocument([
        { taskId: "T-002", planHash: "2".repeat(64) },
      ]),
    }),
    "T-001",
    { force: true },
  );
  expectOk(resetPlan);
  assert.equal(mutation(resetPlan, "docs/PLAN.md"), null);
  assert.equal(
    mutation(resetPlan, ".dogent/approvals.json"),
    CANONICAL_EMPTY_APPROVALS,
  );
  assert.ok(
    noteCodes(resetPlan).includes("PLAN_STATUS_UNVERIFIABLE") ||
      noteCodes(resetPlan).includes("PLAN_IDENTITY_UNVERIFIABLE"),
  );

  const resetApprovalsOnly = discardPlan(
    snapshot({ approvals: "{bad" }),
    "T-001",
    { force: true },
  );
  expectOk(resetApprovalsOnly);
  assert.equal(resetApprovalsOnly.mutations.length, 1);
  assert.equal(
    resetApprovalsOnly.mutations[0]?.content,
    CANONICAL_EMPTY_APPROVALS,
  );

  expectRefused(
    discardPlan(
      snapshot({ approvals: CANONICAL_EMPTY_APPROVALS }),
      "T-001",
      { force: true },
    ),
    "WORKFLOW_NOT_FOUND",
  );
});

function approveResultApprovals(draft: string): string {
  return approvalDocument([
    { taskId: "T-001", planHash: hashOfPlan(draft) },
  ]);
}

// Keep the status type import exercised without relying on string literals in
// test tables that use the serializer API directly.
const statusNames: BacklogTaskStatusName[] = ["todo", "in-progress", "blocked", "done"];
void statusNames;
