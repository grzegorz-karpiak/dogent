import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { computePlanApprovalHash } from "../../../src/core/plan-hash.js";
import { serializeApprovals } from "../../../src/core/serializers/approvals.js";
import { serializeApprovedPlan } from "../../../src/core/serializers/workflow.js";
import { stageTransaction } from "../../../src/io/transaction.js";
import {
  handlePermissionEvent,
  type PermissionEvent,
} from "../../../src/opencode-plugin/hook.js";
import { loadTrustedState } from "../../../src/opencode-plugin/trust.js";

const TEST_COMMAND =
  "npm run test:unit -- dist-test/tests/unit/opencode/plugin-trust.test.js";
const APPROVED_AT = "2026-12-21T10:00:00Z";
const HASH = "a".repeat(64);

const GITIGNORE_BLOCK = [
  "# dogent:begin",
  "/.dogent/backups/",
  "/.dogent/transactions/",
  "/.dogent/cli.lock",
  "/.dogent/audit.log",
  "# dogent:end",
  "",
].join("\n");

function tempDir(prefix = "dogent-plugin-trust-"): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

function write(root: string, relativePath: string, content: string): void {
  const absolute = join(root, relativePath);
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, content);
}

function buildConfig(): string {
  return `${JSON.stringify(
    {
      version: 1,
      workflow: {
        mode: "staged",
        gate: { enabled: true },
        verificationTimeoutMs: 600000,
      },
      agents: { targets: ["opencode"] },
      opencode: { config: "opencode.jsonc" },
      skills: { preset: "curated" },
      guard: { enabled: false, auditLog: false },
    },
    null,
    2,
  )}\n`;
}

function buildLock(packageVersion = "0.0.0"): string {
  return `${JSON.stringify(
    {
      lockfileVersion: 1,
      packageVersion,
      configVersion: 1,
      targets: ["opencode"],
      artifacts: [
        {
          path: ".opencode/agents/dogent-planner.md",
          kind: "agent",
          sha256: HASH,
          source: "assets/agents/dogent-planner.md",
        },
        {
          path: ".opencode/dogent/plugin/index.js",
          kind: "plugin-bundle",
          sha256: HASH,
          source: "dist/opencode-plugin/index.js",
        },
      ],
      managedBlocks: [
        { path: ".gitignore", id: "dogent-gitignore", sha256: HASH },
      ],
      managedConfigEntries: [
        {
          path: "opencode.jsonc",
          kind: "plugin-registration",
          value: "./.opencode/dogent/plugin",
        },
      ],
      orphanedArtifacts: [],
    },
    null,
    2,
  )}\n`;
}

const ROADMAP = [
  "# Roadmap",
  "",
  "## M1 — Trust runtime",
  "Status: in-progress",
  "Outcome: Plugin runtime trusts only stable state.",
  "Exit criteria:",
  "- Trust tests pass.",
  "",
].join("\n");

const BACKLOG = [
  "# Backlog",
  "",
  "Stage: M1",
  "",
  `- [ ] [T-001] Trust task | Files: src/app.ts | Test: ${TEST_COMMAND}`,
  "",
].join("\n");

function buildDraft(): string {
  return [
    "# Plan",
    "",
    "Task: T-001",
    "Status: draft",
    "",
    "## Context",
    "- Sources: docs/initial/IMPLEMENTATION_SPEC.md §12.",
    "",
    "## Goal",
    "Evaluate permission edits without overriding base permissions.",
    "",
    "## Approach",
    "- Selected approach: trusted workspace state and deny-only hook.",
    "",
    "## Acceptance Criteria",
    "- [AC-1] Denials are deterministic and deny-only.",
    "",
    "## Scope",
    "- In: src/opencode-plugin/trust.ts.",
    "- Out: filesystem writes.",
    "",
    "## Steps",
    "1. Check locks and journals.",
    "2. Return deny or no override.",
    "",
    "## Verification",
    `Command: ${TEST_COMMAND}`,
    "Expected: exit code 0.",
    "Criterion checks:",
    "- AC-1: unit tests assert the deny-only invariant.",
    "",
    "## Definition of Done",
    "- Trust unit tests pass.",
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

function createProject(): string {
  const root = tempDir();
  const draft = buildDraft();
  const hashResult = computePlanApprovalHash(draft);
  assert.equal(hashResult.ok, true);
  const hash = hashResult.ok ? hashResult.hash : HASH;

  write(root, "dogent.config.json", buildConfig());
  write(root, "dogent.lock.json", buildLock());
  write(root, "docs/ROADMAP.md", ROADMAP);
  write(root, "docs/BACKLOG.md", BACKLOG);
  write(
    root,
    "docs/PLAN.md",
    serializeApprovedPlan(draft, { approvedAt: APPROVED_AT, approvedHash: hash }),
  );
  write(
    root,
    ".dogent/approvals.json",
    serializeApprovals({
      version: 1,
      approvals: [{ taskId: "T-001", planHash: hash, approvedAt: APPROVED_AT }],
    }),
  );
  write(root, ".gitignore", GITIGNORE_BLOCK);
  write(root, "opencode.jsonc", '{\n  "plugins": [\n    "./.opencode/dogent/plugin"\n  ]\n}\n');
  write(root, "src/app.ts", "export const value = 1;\n");
  return root;
}

function editEvent(resource = "src/app.ts"): PermissionEvent {
  return { action: "edit", agent: "dogent-executor", resources: [resource], effect: "allow" };
}

function expectTrustDeny(event: PermissionEvent): void {
  assert.equal(event.effect, "deny");
  assert.match(event.message ?? "", /WORKFLOW_STATE_UNTRUSTED/);
}

function treeSnapshot(root: string, relativeDir: string): Record<string, string> {
  const result: Record<string, string> = {};
  const visit = (relative: string): void => {
    const absolute = join(root, relative);
    for (const entry of readdirSync(absolute, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      const child = `${relative}/${entry.name}`;
      const path = join(root, child);
      if (entry.isDirectory()) {
        result[child] = "dir";
        visit(child);
      } else {
        result[child] = readFileSync(path).toString("base64");
      }
    }
  };
  visit(relativeDir);
  return result;
}

test("any .dogent/cli.lock entry denies edits and is never removed", () => {
  for (const content of [
    '{"pid":1,"hostname":"other","createdAt":"2020-01-01T00:00:00.000Z"}\n',
    "not json\n",
  ]) {
    const root = createProject();
    write(root, ".dogent/cli.lock", content);
    const event = editEvent();
    handlePermissionEvent(event, root);
    expectTrustDeny(event);
    assert.equal(readFileSync(join(root, ".dogent/cli.lock"), "utf8"), content);
  }

  const root = createProject();
  const outside = join(tempDir(), "outside.lock");
  writeFileSync(outside, "keep\n");
  mkdirSync(join(root, ".dogent"), { recursive: true });
  symlinkSync(outside, join(root, ".dogent/cli.lock"));
  const event = editEvent();
  handlePermissionEvent(event, root);
  expectTrustDeny(event);
  assert.equal(readFileSync(outside, "utf8"), "keep\n");
});

test("pending journals deny edits without running recovery or writing files", () => {
  const root = createProject();
  const staged = stageTransaction(root, {
    command: "init",
    transactionId: "tx-pending",
    targets: [{ path: "src/app.ts", content: "changed\n" }],
  });
  assert.equal(staged.ok, true);
  const before = treeSnapshot(root, ".dogent/transactions");

  const event = editEvent();
  handlePermissionEvent(event, root);
  expectTrustDeny(event);

  assert.deepEqual(treeSnapshot(root, ".dogent/transactions"), before);
  assert.equal(readFileSync(join(root, "src/app.ts"), "utf8"), "export const value = 1;\n");
  assert.equal(existsSync(join(root, ".dogent/transactions/tx-pending/journal.json")), true);

  const state = loadTrustedState(root);
  assert.ok(!state.ok && state.code === "TRANSACTION_PENDING");
});

test("applying, malformed and symlinked transaction state denies edits", () => {
  const applyingRoot = createProject();
  const staged = stageTransaction(applyingRoot, {
    command: "init",
    transactionId: "tx-applying",
    targets: [{ path: "src/app.ts", content: "changed\n" }],
  });
  assert.equal(staged.ok, true);
  const journalPath = join(applyingRoot, ".dogent/transactions/tx-applying/journal.json");
  const journal = JSON.parse(readFileSync(journalPath, "utf8")) as Record<string, unknown>;
  journal.state = "applying";
  writeFileSync(journalPath, `${JSON.stringify(journal)}\n`);
  const applyingEvent = editEvent();
  handlePermissionEvent(applyingEvent, applyingRoot);
  expectTrustDeny(applyingEvent);

  const malformedRoot = createProject();
  write(malformedRoot, ".dogent/transactions/bad/journal.json", "not json\n");
  const malformedEvent = editEvent();
  handlePermissionEvent(malformedEvent, malformedRoot);
  expectTrustDeny(malformedEvent);

  const symlinkRoot = createProject();
  const outside = tempDir();
  mkdirSync(join(symlinkRoot, ".dogent"), { recursive: true });
  symlinkSync(outside, join(symlinkRoot, ".dogent/transactions"));
  const symlinkEvent = editEvent();
  handlePermissionEvent(symlinkEvent, symlinkRoot);
  expectTrustDeny(symlinkEvent);
});

test("verified committed journals are accepted; hash mismatches and missing targets deny", () => {
  const root = createProject();
  const staged = stageTransaction(root, {
    command: "init",
    transactionId: "tx-committed",
    targets: [{ path: "src/app.ts", content: "committed\n" }],
  });
  assert.equal(staged.ok, true);
  write(root, "src/app.ts", "committed\n");
  const journalPath = join(root, ".dogent/transactions/tx-committed/journal.json");
  const journal = JSON.parse(readFileSync(journalPath, "utf8")) as Record<string, unknown>;
  journal.state = "committed";
  writeFileSync(journalPath, `${JSON.stringify(journal)}\n`);

  const permitted = editEvent();
  handlePermissionEvent(permitted, root);
  assert.equal(permitted.effect, "allow");

  write(root, "src/app.ts", "drifted\n");
  const mismatch = editEvent();
  handlePermissionEvent(mismatch, root);
  expectTrustDeny(mismatch);

  write(root, "src/app.ts", "committed\n");
  writeFileSync(journalPath, `${JSON.stringify(journal)}\n`);
  unlinkSync(join(root, "src/app.ts"));
  const missingTarget = editEvent();
  handlePermissionEvent(missingTarget, root);
  expectTrustDeny(missingTarget);
});

test("an empty transactions directory and a package version mismatch do not deny", () => {
  const root = createProject();
  mkdirSync(join(root, ".dogent/transactions"), { recursive: true });
  write(root, "dogent.lock.json", buildLock("9.9.9"));
  const event = editEvent();
  handlePermissionEvent(event, root);
  assert.equal(event.effect, "allow");
  assert.equal(event.message, undefined);
});

test("unreadable or symlinked workflow inputs deny with WORKFLOW_STATE_UNTRUSTED", () => {
  const root = createProject();
  const outside = join(tempDir(), "outside-plan.md");
  writeFileSync(outside, "outside\n");
  const planPath = join(root, "docs/PLAN.md");
  unlinkSync(planPath);
  symlinkSync(outside, planPath);

  const event = editEvent();
  handlePermissionEvent(event, root);
  expectTrustDeny(event);

  const brokenConfig = createProject();
  write(brokenConfig, "dogent.lock.json", "{ invalid\n");
  const brokenEvent = editEvent();
  handlePermissionEvent(brokenEvent, brokenConfig);
  assert.equal(brokenEvent.effect, "deny");
  assert.match(brokenEvent.message ?? "", /missing or invalid/);
});
