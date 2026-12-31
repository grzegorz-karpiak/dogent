import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { computePlanApprovalHash } from "../../src/core/plan-hash.js";
import { serializeApprovals } from "../../src/core/serializers/approvals.js";
import { serializeApprovedPlan } from "../../src/core/serializers/workflow.js";
import { handleDogentTuiDispatch } from "../../src/opencode-plugin/tui-dispatch.js";

const TEST_COMMAND = "npm run test:unit -- dist-test/tests/unit/opencode/plugin-runtime.test.js";
const HASH = "a".repeat(64);

function tempDir(): string { return realpathSync(mkdtempSync(join(tmpdir(), "dogent-tui-dispatch-"))); }
function write(root: string, relativePath: string, content: string): void {
  const absolute = join(root, relativePath);
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, content);
}
function buildConfig(): string {
  return `${JSON.stringify({ version: 1, workflow: { mode: "staged", gate: { enabled: true }, verificationTimeoutMs: 600000 }, agents: { targets: ["opencode"] }, opencode: { config: "opencode.jsonc" }, skills: { preset: "curated" }, guard: { enabled: false, auditLog: false } }, null, 2)}\n`;
}
function buildLock(): string {
  return `${JSON.stringify({ lockfileVersion: 1, packageVersion: "0.0.0", configVersion: 1, targets: ["opencode"], artifacts: [
    { path: ".opencode/agents/dogent-planner.md", kind: "agent", sha256: HASH, source: "assets/agents/dogent-planner.md" },
    { path: ".opencode/agents/dogent-executor.md", kind: "agent", sha256: HASH, source: "assets/agents/dogent-executor.md" },
    { path: ".opencode/dogent/plugin/index.js", kind: "plugin-bundle", sha256: HASH, source: "dist/opencode-plugin/index.js" },
  ], managedBlocks: [{ path: ".gitignore", id: "dogent-gitignore", sha256: HASH }], managedConfigEntries: [{ path: "opencode.jsonc", kind: "plugin-registration", value: "./.opencode/dogent/plugin" }], orphanedArtifacts: [] }, null, 2)}\n`;
}
function draftPlan(): string {
  return [
    "# Plan", "", "Task: T-001", "Status: draft", "", "## Context", "- x", "", "## Goal", "Test dispatch.", "", "## Approach", "- Selected approach: direct.", "", "## Acceptance Criteria", "- [AC-1] Works.", "", "## Scope", "- In: src.", "- Out: none.", "", "## Steps", "1. Do it.", "", "## Verification", `Command: ${TEST_COMMAND}`, "Expected: exit code 0.", "Criterion checks:", "- AC-1: tests pass.", "", "## Definition of Done", "- done", "", "## Assumptions", "- none", "", "## Risks", "- none", "", "## Open questions", "",
  ].join("\n");
}
function createProject(status: "draft" | "approved" = "draft"): string {
  const root = tempDir();
  const draft = draftPlan();
  const hashResult = computePlanApprovalHash(draft);
  assert.equal(hashResult.ok, true);
  const hash = hashResult.ok ? hashResult.hash : HASH;
  const activePlan = status === "draft" ? draft : serializeApprovedPlan(draft, { approvedAt: "2026-12-21T10:00:00Z", approvedHash: hash });
  const approvals = status === "draft" ? '{"version":1,"approvals":{}}\n' : serializeApprovals({ version: 1, approvals: [{ taskId: "T-001", planHash: hash, approvedAt: "2026-12-21T10:00:00Z" }] });
  write(root, "dogent.config.json", buildConfig());
  write(root, "dogent.lock.json", buildLock());
  write(root, "docs/ROADMAP.md", ["# Roadmap", "", "## M1 — Test", "Status: in-progress", "Outcome: test", "Exit criteria:", "- ok", ""].join("\n"));
  write(root, "docs/BACKLOG.md", ["# Backlog", "", "Stage: M1", "", `- [ ] [T-001] Task | Files: src/app.ts | Test: ${TEST_COMMAND}`, ""].join("\n"));
  write(root, "docs/PLAN.md", activePlan);
  write(root, ".dogent/approvals.json", approvals);
  write(root, ".gitignore", "# dogent:begin\n/.dogent/backups/\n/.dogent/transactions/\n/.dogent/cli.lock\n/.dogent/audit.log\n# dogent:end\n");
  write(root, "opencode.jsonc", '{\n  "plugins": [\n    "./.opencode/dogent/plugin"\n  ]\n}\n');
  return root;
}

function createFreshProject(): string {
  const root = tempDir();
  write(root, "dogent.config.json", buildConfig());
  write(root, "dogent.lock.json", buildLock());
  write(root, "docs/ROADMAP.md", ["# Roadmap", "", "## M1 — First milestone", "Status: in-progress", "Outcome: Describe the concrete user or product outcome.", "Exit criteria:", "- An observable result that demonstrates the outcome.", ""].join("\n"));
  write(root, "docs/BACKLOG.md", "# Backlog\n\nStage: M1\n\n");
  write(root, ".dogent/approvals.json", '{"version":1,"approvals":{}}\n');
  write(root, ".gitignore", "# dogent:begin\n/.dogent/backups/\n/.dogent/transactions/\n/.dogent/cli.lock\n/.dogent/audit.log\n# dogent:end\n");
  write(root, "opencode.jsonc", '{\n  "plugins": [\n    "./.opencode/dogent/plugin"\n  ]\n}\n');
  return root;
}

test("fresh initialized no-arg select uses valid dialog options and recommends backlog", async () => {
  const root = createFreshProject();
  const messages: string[] = [];
  let received: { title?: unknown; placeholder?: unknown; message?: unknown; options?: Array<Record<string, unknown>> } | undefined;
  await handleDogentTuiDispatch({
    location: { directory: root },
    agent: "unknown",
    ui: {
      dialog: {
        alert: async (o: { message: string }) => { messages.push(`alert:${o.message}`); },
        confirm: async () => { throw new Error("confirm should not be called"); },
        select: async (o: { title?: unknown; placeholder?: unknown; message?: unknown; options?: Array<Record<string, unknown>> }) => {
          received = o;
          return undefined;
        },
      },
      toast: { show: (o: { message: string }) => { messages.push(`toast:${o.message}`); } },
    },
  } as never, "");
  assert.ok(received);
  assert.equal(typeof received.title, "string");
  assert.equal("message" in received, false);
  assert.ok(Array.isArray(received.options));
  const options = received.options ?? [];
  assert.ok(options.length >= 4);
  for (const option of options) {
    assert.equal(typeof option.title, "string");
    assert.ok(String(option.title).length > 0);
    assert.equal(typeof option.value, "string");
    assert.equal("label" in option, false);
    assert.equal("hint" in option, false);
  }
  const backlog = options.find((option) => option.value === "backlog");
  assert.ok(backlog);
  assert.match(String(backlog?.title), /\/dogent backlog/);
  assert.ok(messages.some((m) => m.includes("cancelled (no decision, no mutation)")));
});

test("no-arg dispatch is read-only and state-aware", async () => {
  const root = createProject("approved");
  const before = readFileSync(join(root, "docs/PLAN.md"), "utf8");
  const messages: string[] = [];
  await handleDogentTuiDispatch({ location: { directory: root }, agent: "unknown", ui: { dialog: { alert: async (o: { message: string }) => { messages.push(o.message); }, confirm: async () => false }, toast: { show: () => {} } } } as never, "");
  assert.equal(readFileSync(join(root, "docs/PLAN.md"), "utf8"), before);
  assert.ok(messages.some((m) => m.includes("Plan: approved")));
});

test("unknown identity yields explicit fallback with no mutation", async () => {
  const root = createProject("draft");
  const before = readFileSync(join(root, "docs/PLAN.md"), "utf8");
  const messages: string[] = [];
  const calls: string[] = [];
  await handleDogentTuiDispatch({ location: { directory: root }, agent: undefined, sessionID: "ses_1", client: { session: { switchAgent: async () => { calls.push("switch"); }, prompt: async () => { calls.push("prompt"); }, create: async () => { calls.push("create"); return { id: "x" }; } } }, ui: { dialog: { alert: async (o: { message: string }) => { messages.push(o.message); }, confirm: async () => false }, toast: { show: (o: { message: string }) => { messages.push(o.message); } } } } as never, "plan");
  assert.equal(readFileSync(join(root, "docs/PLAN.md"), "utf8"), before);
  assert.deepEqual(calls, []);
  assert.ok(messages.some((m) => m.includes("No routing was attempted")));
});

test("approve confirmation runs deterministic adapter and mutates only after confirm", async () => {
  const root = createProject("draft");
  const before = readFileSync(join(root, "docs/PLAN.md"), "utf8");
  // cancel
  await handleDogentTuiDispatch({ location: { directory: root }, agent: "dogent-planner", ui: { dialog: { alert: async () => {}, confirm: async () => false }, toast: { show: () => {} } } } as never, "approve T-001");
  assert.equal(readFileSync(join(root, "docs/PLAN.md"), "utf8"), before);

  // confirm
  const messages: string[] = [];
  await handleDogentTuiDispatch({ location: { directory: root }, agent: "dogent-planner", ui: { dialog: { alert: async (o: { message: string }) => { messages.push(o.message); }, confirm: async () => true }, toast: { show: (o: { message: string }) => { messages.push(o.message); } } } } as never, "approve T-001");
  const after = readFileSync(join(root, "docs/PLAN.md"), "utf8");
  assert.notEqual(after, before);
  assert.match(after, /Status:\s*approved/);
  assert.ok(messages.some((m) => m.toLowerCase().includes("approved") || m.includes("plan approve")));
});

test("unavailable/uninitialized state shows guided onboarding with no mutation", async () => {
  const root = tempDir(); // no dogent project files
  const messages: string[] = [];
  await handleDogentTuiDispatch({
    location: { directory: root },
    agent: "unknown",
    ui: {
      dialog: {
        alert: async (o: { message: string }) => { messages.push(`alert:${o.message}`); },
        confirm: async () => { throw new Error("confirm should not be called"); },
        select: async () => { throw new Error("select should not be called"); },
      },
      toast: { show: (o: { message: string }) => { messages.push(`toast:${o.message}`); } },
    },
  } as never, "");
  assert.ok(messages.some((m) => m.includes("guided onboarding") && m.includes("dogent init")));
  assert.ok(!messages.some((m) => m.includes("toast:")));
});

test("initialized no-arg select cancel is no decision and no mutation", async () => {
  const root = createProject("approved");
  const before = readFileSync(join(root, "docs/PLAN.md"), "utf8");
  const messages: string[] = [];
  const calls: string[] = [];
  await handleDogentTuiDispatch({
    location: { directory: root },
    agent: "unknown",
    sessionID: "ses_1",
    client: { session: { prompt: async () => { calls.push("prompt"); }, create: async () => { calls.push("create"); return { id: "x" }; }, switchAgent: async () => { calls.push("switch"); } } },
    ui: {
      dialog: {
        alert: async (o: { message: string }) => { messages.push(`alert:${o.message}`); },
        confirm: async () => { throw new Error("confirm should not be called"); },
        select: async () => undefined,
      },
      toast: { show: (o: { message: string }) => { messages.push(`toast:${o.message}`); } },
    },
  } as never, "");
  assert.equal(readFileSync(join(root, "docs/PLAN.md"), "utf8"), before);
  assert.deepEqual(calls, []);
  assert.ok(messages.some((m) => m.includes("cancelled (no decision, no mutation)")));
});

test("initialized no-arg select delegates to chosen action (status) read-only", async () => {
  const root = createProject("approved");
  const before = readFileSync(join(root, "docs/PLAN.md"), "utf8");
  const messages: string[] = [];
  await handleDogentTuiDispatch({
    location: { directory: root },
    agent: "unknown",
    ui: {
      dialog: {
        alert: async (o: { message: string }) => { messages.push(`alert:${o.message}`); },
        confirm: async () => { throw new Error("confirm should not be called"); },
        select: async () => "status",
      },
      toast: { show: (o: { message: string }) => { messages.push(`toast:${o.message}`); } },
    },
  } as never, "");
  assert.equal(readFileSync(join(root, "docs/PLAN.md"), "utf8"), before);
  assert.ok(messages.some((m) => m.startsWith("alert:") && m.includes("Plan: approved")));
});

test("initialized no-arg select choosing approve delegates and still requires confirmation", async () => {
  const root = createProject("draft");
  const before = readFileSync(join(root, "docs/PLAN.md"), "utf8");
  const messages: string[] = [];
  let confirms = 0;
  await handleDogentTuiDispatch({
    location: { directory: root },
    agent: "dogent-planner",
    ui: {
      dialog: {
        alert: async (o: { message: string }) => { messages.push(`alert:${o.message}`); },
        confirm: async () => { confirms += 1; return false; },
        select: async () => "approve",
      },
      toast: { show: (o: { message: string }) => { messages.push(`toast:${o.message}`); } },
    },
  } as never, "");
  assert.equal(confirms, 1);
  assert.equal(readFileSync(join(root, "docs/PLAN.md"), "utf8"), before);
  assert.ok(messages.some((m) => m.includes("cancelled (no decision, no mutation)")));
});

test("wrong known agent routes planner action to isolated session without switchAgent", async () => {
  const root = createProject("draft");
  const before = readFileSync(join(root, "docs/PLAN.md"), "utf8");
  const calls: Array<{ name: string; input: any }> = [];
  const messages: string[] = [];
  await handleDogentTuiDispatch({
    location: { directory: root },
    agent: "dogent-executor",
    sessionID: "ses_current",
    client: {
      session: {
        switchAgent: async (input: any) => { calls.push({ name: "switchAgent", input }); },
        prompt: async (input: any) => { calls.push({ name: "prompt", input }); },
        create: async (input: any) => { calls.push({ name: "create", input }); return { id: "ses_isolated" }; },
      },
    },
    ui: {
      dialog: {
        alert: async (o: { message: string }) => { messages.push(`alert:${o.message}`); },
        confirm: async () => { throw new Error("confirm should not be called"); },
      },
      toast: { show: (o: { message: string }) => { messages.push(`toast:${o.message}`); } },
    },
  } as never, "plan");
  assert.equal(readFileSync(join(root, "docs/PLAN.md"), "utf8"), before);
  assert.ok(!calls.some((c) => c.name === "switchAgent"));
  assert.ok(calls.some((c) => c.name === "create" && c.input.agent === "dogent-planner"));
  assert.ok(calls.some((c) => c.name === "prompt" && c.input.sessionID === "ses_isolated"));
  assert.ok(messages.some((m) => m.includes("routed") && m.includes("/dogent plan")));
});

test("correct active agent dispatches to current session prompt without switchAgent", async () => {
  const root = createProject("draft");
  const before = readFileSync(join(root, "docs/PLAN.md"), "utf8");
  const calls: Array<{ name: string; input: any }> = [];
  const messages: string[] = [];
  await handleDogentTuiDispatch({
    location: { directory: root },
    agent: "dogent-planner",
    sessionID: "ses_current",
    client: {
      session: {
        switchAgent: async (input: any) => { calls.push({ name: "switchAgent", input }); },
        prompt: async (input: any) => { calls.push({ name: "prompt", input }); },
        create: async (input: any) => { calls.push({ name: "create", input }); return { id: "ses_other" }; },
      },
    },
    ui: {
      dialog: {
        alert: async (o: { message: string }) => { messages.push(`alert:${o.message}`); },
        confirm: async () => { throw new Error("confirm should not be called"); },
      },
      toast: { show: (o: { message: string }) => { messages.push(`toast:${o.message}`); } },
    },
  } as never, "plan");
  assert.equal(readFileSync(join(root, "docs/PLAN.md"), "utf8"), before);
  assert.ok(!calls.some((c) => c.name === "switchAgent"));
  assert.deepEqual(calls, [{ name: "prompt", input: { sessionID: "ses_current", text: "/dogent plan" } }]);
  assert.ok(messages.some((m) => m.includes("current dogent-planner session")));
});

test("docs present /dogent quickstart and no legacy /dogent-* public commands", async () => {
  const readme = readFileSync(join(process.cwd(), "README.md"), "utf8");
  const technical = readFileSync(join(process.cwd(), "TECHNICAL_REFERENCE.md"), "utf8");
  assert.match(readme, /install\/init -> start OpenCode -> \/dogent/);
  assert.match(technical, /install\/init -> start OpenCode -> \/dogent/);
  assert.doesNotMatch(readme, /\/dogent-(roadmap|backlog|plan|execute|clarify)/);
  assert.doesNotMatch(technical, /\/dogent-(roadmap|backlog|plan|execute|clarify)/);
  // TUI section should direct to /dogent, not to npx as routine in-TUI workflow.
  assert.match(readme, /start OpenCode in the project and use the single `\/dogent` command/);
  assert.doesNotMatch(readme, /routine.*npx dogent/i);
});
