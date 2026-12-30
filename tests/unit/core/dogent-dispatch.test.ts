import assert from "node:assert/strict";
import test from "node:test";
import {
  DOGENT_ACTION_RESPONSIBILITY,
  buildNoArgModel,
  parseDogentCommand,
  resolveDispatchState,
  type DogentDispatchState,
} from "../../../src/core/dogent-dispatch.js";
import type { CoreValidationResult } from "../../../src/core/validation.js";

function makeValidation(overrides: Partial<CoreValidationResult> = {}): CoreValidationResult {
  return {
    valid: true,
    diagnostics: [],
    configuration: { config: null, lock: null },
    roadmap: null,
    workflow: null,
    targets: ["opencode", "agents-md"],
    managedBlocks: { agentsMd: null, gitignore: null },
    opencodeConfig: null,
    projectSkills: [],
    packLock: null,
    ...overrides,
  };
}

function makeState(overrides: Partial<DogentDispatchState> = {}): DogentDispatchState {
  return {
    valid: true,
    terminal: false,
    stage: { id: "S7", title: "Guided TUI", status: "in-progress" },
    tasks: { done: 1, total: 3, blocked: false },
    queueHead: { id: "T-092", status: "todo" },
    plan: { status: "none", taskId: null, valid: true, reason: null, hasOpenQuestions: false },
    targets: ["opencode", "agents-md"],
    opencodeTarget: true,
    blockingCodes: [],
    ...overrides,
  };
}

test("parseDogentCommand: empty/whitespace is no-arg", () => {
  assert.deepEqual(parseDogentCommand(""), { ok: true, action: "none", args: "", raw: "" });
  assert.deepEqual(parseDogentCommand("   \t  "), { ok: true, action: "none", args: "", raw: "   \t  " });
});

test("parseDogentCommand: known actions are deterministic and case-normalized", () => {
  const cases = ["help", "status", "roadmap", "backlog", "plan", "clarify", "execute", "approve", "done", "start"] as const;
  for (const action of cases) {
    assert.deepEqual(parseDogentCommand(action), { ok: true, action, args: "", raw: action });
    assert.deepEqual(parseDogentCommand(action.toUpperCase()), { ok: true, action, args: "", raw: action.toUpperCase() });
  }
  assert.deepEqual(parseDogentCommand("plan T-092"), { ok: true, action: "plan", args: "T-092", raw: "plan T-092" });
  assert.deepEqual(parseDogentCommand("approve   T-092  "), { ok: true, action: "approve", args: "T-092", raw: "approve   T-092  " });
});

test("parseDogentCommand: unknown action is explicit invalid result", () => {
  const result = parseDogentCommand("shipit now");
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.action, "unknown");
  assert.equal(result.token, "shipit");
  assert.equal(result.args, "now");
});

test("action responsibility map covers known actions with no third agent role", () => {
  assert.deepEqual(DOGENT_ACTION_RESPONSIBILITY.none, "local");
  assert.deepEqual(DOGENT_ACTION_RESPONSIBILITY.help, "local");
  assert.deepEqual(DOGENT_ACTION_RESPONSIBILITY.status, "deterministic");
  assert.deepEqual(DOGENT_ACTION_RESPONSIBILITY.approve, "deterministic");
  assert.deepEqual(DOGENT_ACTION_RESPONSIBILITY.done, "deterministic");
  assert.deepEqual(DOGENT_ACTION_RESPONSIBILITY.start, "deterministic");
  assert.deepEqual(DOGENT_ACTION_RESPONSIBILITY.roadmap, "planner");
  assert.deepEqual(DOGENT_ACTION_RESPONSIBILITY.backlog, "planner");
  assert.deepEqual(DOGENT_ACTION_RESPONSIBILITY.plan, "planner");
  assert.deepEqual(DOGENT_ACTION_RESPONSIBILITY.clarify, "planner");
  assert.deepEqual(DOGENT_ACTION_RESPONSIBILITY.execute, "executor");
  const roles = new Set(Object.values(DOGENT_ACTION_RESPONSIBILITY));
  assert.deepEqual([...roles].sort(), ["deterministic", "executor", "local", "planner"]);
});

test("resolveDispatchState normalizes validation/workflow domain", () => {
  const state = resolveDispatchState(makeValidation({
    valid: true,
    targets: ["opencode"],
    workflow: {
      planStatus: "approved",
      plan: { metadata: { task: "T-092", status: "approved", approvedAt: "2026-01-01T00:00:00Z", approvedHash: "h" }, openQuestions: [] } as never,
      backlog: { stage: "S7", tasks: [{ id: "T-092", status: "todo", line: 1 }] } as never,
      approvals: { version: 1, approvals: [] } as never,
      archives: [],
      queueHead: { id: "T-092", status: "todo", line: 1 } as never,
      valid: true,
      diagnostics: [],
    },
    roadmap: { path: "docs/ROADMAP.md", stages: [{ id: "S7", title: "Guided TUI", status: "in-progress", outcome: "o", exitCriteria: [], line: 1 }] } as never,
  }));
  assert.equal(state.opencodeTarget, true);
  assert.equal(state.terminal, false);
  assert.equal(state.stage.id, "S7");
  assert.equal(state.queueHead?.id, "T-092");
  assert.equal(state.plan.status, "approved");
  assert.equal(state.plan.taskId, "T-092");
  assert.equal(state.plan.valid, true);
});

test("resolveDispatchState flags terminal/blocked/invalid states", () => {
  const terminal = resolveDispatchState(makeValidation({
    valid: true,
    targets: [],
    workflow: {
      planStatus: "none", plan: null,
      backlog: { stage: "complete", tasks: [] } as never,
      approvals: { version: 1, approvals: [] } as never,
      archives: [], queueHead: null, valid: true, diagnostics: [],
    },
    roadmap: { path: "docs/ROADMAP.md", stages: [{ id: "S1", title: "Done", status: "done", outcome: "o", exitCriteria: [], line: 1 }] } as never,
  }));
  assert.equal(terminal.terminal, true);

  const blocked = resolveDispatchState(makeValidation({
    valid: true,
    workflow: {
      planStatus: "none", plan: null,
      backlog: { stage: "S7", tasks: [{ id: "T-092", status: "blocked", line: 1 }] } as never,
      approvals: { version: 1, approvals: [] } as never,
      archives: [], queueHead: { id: "T-092", status: "blocked", line: 1 } as never,
      valid: true, diagnostics: [],
    },
    roadmap: { path: "docs/ROADMAP.md", stages: [{ id: "S7", title: "S7", status: "in-progress", outcome: "o", exitCriteria: [], line: 1 }] } as never,
  }));
  assert.equal(blocked.tasks.blocked, true);

  const invalid = resolveDispatchState(makeValidation({
    valid: false,
    diagnostics: [{ code: "PLAN_PARSE_ERROR", category: "workflow", severity: "error", message: "bad", remediation: "fix", path: "docs/PLAN.md", line: 1 }],
    workflow: {
      planStatus: "invalid", plan: null,
      backlog: { stage: "S7", tasks: [{ id: "T-092", status: "todo", line: 1 }] } as never,
      approvals: { version: 1, approvals: [] } as never,
      archives: [], queueHead: { id: "T-092", status: "todo", line: 1 } as never,
      valid: false,
      diagnostics: [{ code: "PLAN_PARSE_ERROR", category: "workflow", severity: "error", message: "bad", remediation: "fix", path: "docs/PLAN.md", line: 1 }],
    },
    roadmap: { path: "docs/ROADMAP.md", stages: [{ id: "S7", title: "S7", status: "in-progress", outcome: "o", exitCriteria: [], line: 1 }] } as never,
  }));
  assert.equal(invalid.plan.valid, false);
  assert.ok(invalid.blockingCodes.includes("PLAN_PARSE_ERROR"));
});

test("buildNoArgModel recommends state-aware next actions without mutation", () => {
  const draftQuestions = buildNoArgModel(makeState({
    plan: { status: "draft", taskId: "T-092", valid: false, reason: "OPEN_QUESTIONS", hasOpenQuestions: true },
  }));
  assert.ok(draftQuestions.recommendations.some((r) => r.action === "clarify" || r.action === "plan"));
  assert.ok(draftQuestions.recommendations.every((r) => r.mutating === false));

  const approved = buildNoArgModel(makeState({
    plan: { status: "approved", taskId: "T-092", valid: true, reason: null, hasOpenQuestions: false },
  }));
  assert.deepEqual(approved.recommendations[0]?.action, "start");
  assert.equal(approved.recommendations[0]?.mutating, false);

  const inProgress = buildNoArgModel(makeState({
    plan: { status: "in-progress", taskId: "T-092", valid: true, reason: null, hasOpenQuestions: false },
  }));
  assert.deepEqual(inProgress.recommendations[0]?.action, "execute");

  const needsPlan = buildNoArgModel(makeState({
    plan: { status: "none", taskId: null, valid: true, reason: null, hasOpenQuestions: false },
    queueHead: { id: "T-092", status: "todo" },
  }));
  assert.deepEqual(needsPlan.recommendations[0]?.action, "plan");

  const terminal = buildNoArgModel(makeState({ terminal: true, queueHead: null, plan: { status: "none", taskId: null, valid: true, reason: null, hasOpenQuestions: false } }));
  assert.equal(terminal.recommendations.length, 0);
});
