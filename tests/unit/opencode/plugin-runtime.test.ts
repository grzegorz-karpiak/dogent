import assert from "node:assert/strict";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { computePlanApprovalHash } from "../../../src/core/plan-hash.js";
import { serializeApprovals } from "../../../src/core/serializers/approvals.js";
import { serializeApprovedPlan } from "../../../src/core/serializers/workflow.js";
import plugin from "../../../src/opencode-plugin/index.js";
import {
  handlePermissionEvent,
  type PermissionEvent,
} from "../../../src/opencode-plugin/hook.js";
import { resolveWorkspace } from "../../../src/opencode-plugin/workspace.js";

const TEST_COMMAND =
  "npm run test:unit -- dist-test/tests/unit/opencode/plugin-runtime.test.js";
const APPROVED_AT = "2026-12-21T10:00:00Z";
const HASH = "a".repeat(64);
const NOW = () => new Date("2026-12-21T12:00:00.000Z");

const GITIGNORE_BLOCK = [
  "# dogent:begin",
  "/.dogent/backups/",
  "/.dogent/transactions/",
  "/.dogent/cli.lock",
  "/.dogent/audit.log",
  "# dogent:end",
  "",
].join("\n");

function tempDir(prefix = "dogent-plugin-runtime-"): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

function write(root: string, relativePath: string, content: string): void {
  const absolute = join(root, relativePath);
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, content);
}

function buildConfig(options: {
  gateEnabled?: boolean;
  guardEnabled?: boolean;
  auditLog?: boolean;
} = {}): string {
  return `${JSON.stringify(
    {
      version: 1,
      workflow: {
        mode: "staged",
        gate: { enabled: options.gateEnabled ?? true },
        verificationTimeoutMs: 600000,
      },
      agents: { targets: ["opencode"] },
      opencode: { config: "opencode.jsonc" },
      skills: { preset: "curated" },
      guard: {
        enabled: options.guardEnabled ?? false,
        auditLog: options.auditLog ?? false,
      },
    },
    null,
    2,
  )}\n`;
}

function buildLock(): string {
  return `${JSON.stringify(
    {
      lockfileVersion: 1,
      packageVersion: "0.0.0",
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
          path: ".opencode/agents/dogent-executor.md",
          kind: "agent",
          sha256: HASH,
          source: "assets/agents/dogent-executor.md",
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
  "## M1 — Guard runtime",
  "Status: in-progress",
  "Outcome: Plugin runtime denies unsafe edits.",
  "Exit criteria:",
  "- Runtime unit tests pass.",
  "",
].join("\n");

function buildBacklog(status = " "): string {
  return [
    "# Backlog",
    "",
    "Stage: M1",
    "",
    `- [${status}] [T-001] Runtime task | Files: src/app.ts | Test: ${TEST_COMMAND}`,
    "",
  ].join("\n");
}

function buildDraft(): string {
  return [
    "# Plan",
    "",
    "Task: T-001",
    "Status: draft",
    "",
    "## Context",
    "- Sources: SPEC §12.",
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
    "- In: src/opencode-plugin/hook.ts.",
    "- Out: filesystem writes outside audit logging.",
    "",
    "## Steps",
    "1. Resolve the workspace.",
    "2. Return deny or no override.",
    "",
    "## Verification",
    `Command: ${TEST_COMMAND}`,
    "Expected: exit code 0.",
    "Criterion checks:",
    "- AC-1: unit tests assert the deny-only invariant.",
    "",
    "## Definition of Done",
    "- Runtime unit tests pass.",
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

interface ProjectOptions {
  gateEnabled?: boolean;
  guardEnabled?: boolean;
  auditLog?: boolean;
  planStatus?: "approved" | "draft";
}

function createProject(options: ProjectOptions = {}): string {
  const root = tempDir();
  const draft = buildDraft();
  const hashResult = computePlanApprovalHash(draft);
  assert.equal(hashResult.ok, true);
  const hash = hashResult.ok ? hashResult.hash : HASH;
  const planStatus = options.planStatus ?? "approved";
  const activePlan =
    planStatus === "draft"
      ? draft
      : serializeApprovedPlan(draft, { approvedAt: APPROVED_AT, approvedHash: hash });
  const approvals =
    planStatus === "draft"
      ? '{"version":1,"approvals":{}}\n'
      : serializeApprovals({
          version: 1,
          approvals: [{ taskId: "T-001", planHash: hash, approvedAt: APPROVED_AT }],
        });

  write(
    root,
    "dogent.config.json",
    buildConfig({
      gateEnabled: options.gateEnabled,
      guardEnabled: options.guardEnabled,
      auditLog: options.auditLog,
    }),
  );
  write(root, "dogent.lock.json", buildLock());
  write(root, "docs/ROADMAP.md", ROADMAP);
  write(root, "docs/BACKLOG.md", buildBacklog(" "));
  write(root, "docs/PLAN.md", activePlan);
  write(root, ".dogent/approvals.json", approvals);
  write(root, ".gitignore", GITIGNORE_BLOCK);
  write(root, "opencode.jsonc", '{\n  "plugins": [\n    "./.opencode/dogent/plugin"\n  ]\n}\n');
  write(root, "src/app.ts", "export const value = 1;\n");
  return root;
}

function editEvent(
  resources: string[],
  agent: string | null = "dogent-executor",
  effect: "allow" | "ask" | "deny" = "allow",
): PermissionEvent {
  return {
    action: "edit",
    ...(agent === null ? {} : { agent }),
    resources,
    effect,
  };
}

function shellEvent(
  resources: string[],
  agent: string | undefined = "dogent-executor",
  effect: "allow" | "ask" | "deny" = "ask",
): PermissionEvent {
  return { action: "shell", agent, resources, effect };
}

test("workspace resolution finds the nearest installed root and fails closed", () => {
  const root = createProject();
  const nested = join(root, "packages/app");
  mkdirSync(nested, { recursive: true });

  assert.deepEqual(resolveWorkspace(nested), {
    ok: true,
    root,
    sessionDirectory: nested,
  });

  const incomplete = tempDir();
  write(incomplete, "dogent.config.json", buildConfig());
  assert.equal(resolveWorkspace(incomplete).ok, false);
  const incompleteResult = resolveWorkspace(incomplete);
  assert.ok(!incompleteResult.ok && incompleteResult.code === "WORKSPACE_INCOMPLETE");

  const empty = tempDir();
  const noneResult = resolveWorkspace(empty);
  assert.ok(!noneResult.ok && noneResult.code === "WORKSPACE_NOT_INSTALLED");

  for (const invalid of ["", "relative/path", join(root, "missing"), join(root, "src/app.ts")]) {
    const result = resolveWorkspace(invalid);
    assert.ok(!result.ok && result.code === "WORKSPACE_INVALID");
  }
  const nonString = resolveWorkspace(undefined);
  assert.ok(!nonString.ok && nonString.code === "WORKSPACE_INVALID");

  const linked = join(tempDir(), "session");
  symlinkSync(nested, linked, "dir");
  const linkedResult = resolveWorkspace(linked);
  assert.ok(linkedResult.ok && linkedResult.root === root);
});

test("each worktree with its own config and lock resolves independently", () => {
  const first = createProject();
  const second = createProject();
  const firstResult = resolveWorkspace(first);
  const secondResult = resolveWorkspace(second);
  assert.ok(firstResult.ok && secondResult.ok);
  assert.notEqual(firstResult.root, secondResult.root);
});

test("plugin setup registers the evaluate hook and disposes it", async () => {
  const root = createProject();
  let registeredName = "";
  let callback: ((event: PermissionEvent) => void) | undefined;
  let disposed = false;
  const ctx = {
    location: { directory: root },
    permission: {
      hook: async (name: string, cb: (event: PermissionEvent) => void) => {
        registeredName = name;
        callback = cb;
        return { dispose: async () => { disposed = true; } };
      },
    },
  };
  const cleanup = await plugin.setup(ctx as never);
  assert.equal(registeredName, "evaluate");
  assert.equal(typeof callback, "function");

  const permitted = editEvent(["src/app.ts"]);
  callback?.(permitted);
  assert.equal(permitted.effect, "allow");

  const denied = editEvent(["dogent.config.json"]);
  callback?.(denied);
  assert.equal(denied.effect, "deny");

  assert.equal(typeof cleanup, "function");
  await cleanup?.();
  assert.equal(disposed, true);
});

test("permitted planner and executor edits never override base allow, ask or deny", () => {
  const root = createProject();
  for (const effect of ["allow", "ask", "deny"] as const) {
    const executor = editEvent(["src/app.ts"], "dogent-executor", effect);
    handlePermissionEvent(executor, root);
    assert.equal(executor.effect, effect);
    assert.equal(executor.message, undefined);

    const planner = editEvent(["docs/PLAN.md"], "dogent-planner", effect);
    handlePermissionEvent(planner, root);
    assert.equal(planner.effect, effect);
    assert.equal(planner.message, undefined);
  }
});

test("role, protected-path and plan-gate denials are applied with messages", () => {
  const root = createProject();
  const cases: Array<[PermissionEvent, string]> = [
    [editEvent(["dogent.config.json"]), "GUARD_PROTECTED_PATH"],
    [editEvent(["docs/PLAN.md"], "dogent-executor"), "GUARD_WORKFLOW_DOCUMENT_ROLE"],
    [editEvent(["src/app.ts"], "dogent-planner"), "GUARD_ORDINARY_FILE_ROLE"],
    [editEvent(["src/app.ts"], null), "GUARD_ORDINARY_FILE_ROLE"],
    [editEvent([".opencode"]), "GUARD_PROTECTED_ANCESTOR"],
  ];
  for (const [event, ruleId] of cases) {
    handlePermissionEvent(event, root);
    assert.equal(event.effect, "deny", ruleId);
    assert.ok(event.message?.includes("denied"), ruleId);
  }

  const draftRoot = createProject({ planStatus: "draft" });
  const gated = editEvent(["src/app.ts"]);
  handlePermissionEvent(gated, draftRoot);
  assert.equal(gated.effect, "deny");
  assert.match(gated.message ?? "", /approved or in-progress/);

  const gateOffRoot = createProject({ gateEnabled: false, planStatus: "draft" });
  const ungated = editEvent(["src/app.ts"]);
  handlePermissionEvent(ungated, gateOffRoot);
  assert.equal(ungated.effect, "allow");
  const stillRoleDenied = editEvent(["docs/PLAN.md"]);
  handlePermissionEvent(stillRoleDenied, gateOffRoot);
  assert.equal(stillRoleDenied.effect, "deny");
});

test("missing or broken workspaces deny edits but leave other actions untouched", () => {
  const missing = tempDir();
  const event = editEvent(["src/app.ts"]);
  handlePermissionEvent(event, missing);
  assert.equal(event.effect, "deny");
  assert.match(event.message ?? "", /workspace/i);

  const incomplete = tempDir();
  write(incomplete, "dogent.config.json", buildConfig());
  const incompleteEvent = editEvent(["src/app.ts"]);
  handlePermissionEvent(incompleteEvent, incomplete);
  assert.equal(incompleteEvent.effect, "deny");

  const root = createProject();
  for (const action of ["read", "bash", "external_directory"]) {
    const other: PermissionEvent = { action, agent: "custom", resources: ["anything"], effect: "ask" };
    const before = JSON.stringify(other);
    handlePermissionEvent(other, root);
    assert.equal(JSON.stringify(other), before);
  }
});

test("literal shell action applies only the best-effort human-only classifier", () => {
  const root = createProject();
  const denied = shellEvent(["npx --no-install dogent sync"]);
  handlePermissionEvent(denied, root);
  assert.equal(denied.effect, "deny");
  assert.match(denied.message ?? "", /human-only/);
  assert.equal(denied.resources[0], "npx --no-install dogent sync");

  for (const command of ["npx --no-install dogent check", "ls -la", "echo dogent sync"]) {
    const event = shellEvent([command], "dogent-planner", "allow");
    handlePermissionEvent(event, root);
    assert.equal(event.effect, "allow", command);
    assert.equal(event.message, undefined, command);
  }

  const missingWorkspace = shellEvent(["npx --no-install dogent init"]);
  handlePermissionEvent(missingWorkspace, tempDir());
  assert.equal(missingWorkspace.effect, "deny");
});

test("audit log records sanitized JSONL only when guard.enabled and guard.auditLog are true", () => {
  const root = createProject({ guardEnabled: true, auditLog: true });
  const allowed = editEvent(["src/app.ts"]);
  handlePermissionEvent(allowed, root, { now: NOW });
  const denied = editEvent(["dogent.config.json"]);
  handlePermissionEvent(denied, root, { now: NOW });
  const shell = shellEvent(["npx --no-install dogent recover"]);
  handlePermissionEvent(shell, root, { now: NOW });

  const lines = readFileSync(join(root, ".dogent/audit.log"), "utf8").trim().split("\n");
  assert.equal(lines.length, 3);
  assert.deepEqual(JSON.parse(lines[0]), {
    timestamp: "2026-12-21T12:00:00.000Z",
    action: "edit",
    result: "no-decision",
    ruleId: null,
    category: "no-decision",
  });
  assert.deepEqual(JSON.parse(lines[1]), {
    timestamp: "2026-12-21T12:00:00.000Z",
    action: "edit",
    result: "deny",
    ruleId: "GUARD_PROTECTED_PATH",
    category: "protected-path",
  });
  assert.equal(JSON.parse(lines[2]).ruleId, "GUARD_HUMAN_ONLY_SHELL");
  const log = readFileSync(join(root, ".dogent/audit.log"), "utf8");
  assert.ok(!log.includes("src/app.ts"));
  assert.ok(!log.includes("dogent recover"));

  const other = { action: "read", resources: ["src/app.ts"], effect: "allow" } as PermissionEvent;
  handlePermissionEvent(other, root, { now: NOW });
  assert.equal(
    readFileSync(join(root, ".dogent/audit.log"), "utf8").trim().split("\n").length,
    3,
  );
});

test("audit log stays off when disabled and refuses symlinked destinations", () => {
  const disabled = createProject({ guardEnabled: false, auditLog: false });
  handlePermissionEvent(editEvent(["src/app.ts"]), disabled, { now: NOW });
  assert.equal(existsSync(join(disabled, ".dogent/audit.log")), false);

  const guardOff = createProject({ guardEnabled: false, auditLog: false });
  handlePermissionEvent(editEvent(["dogent.config.json"]), guardOff, { now: NOW });
  assert.equal(existsSync(join(guardOff, ".dogent/audit.log")), false);

  const root = createProject({ guardEnabled: true, auditLog: true });
  const target = join(tempDir(), "outside.log");
  writeFileSync(target, "");
  mkdirSync(join(root, ".dogent"), { recursive: true });
  symlinkSync(target, join(root, ".dogent/audit.log"));
  assert.ok(lstatSync(join(root, ".dogent/audit.log")).isSymbolicLink());

  const denied = editEvent(["dogent.config.json"]);
  handlePermissionEvent(denied, root, { now: NOW });
  assert.equal(denied.effect, "deny");
  assert.equal(readFileSync(target, "utf8"), "");
});

test("shell safety tightens base allow and ask while leaving deny and benign commands unchanged", () => {
  const root = createProject();
  for (const effect of ["allow", "ask"] as const) {
    const disk = shellEvent(["echo ok", "mkfs.ext4 /dev/sdz"], "dogent-executor", effect);
    const resourcesBefore = [...disk.resources];
    handlePermissionEvent(disk, root);
    assert.equal(disk.effect, "deny");
    assert.equal(
      disk.message,
      "dogent: shell command is denied by Shell Command Safety (SHELL_DISK_FORMAT)",
    );
    assert.deepEqual(disk.resources, resourcesBefore);

    const raw = shellEvent(
      ["dd if=/dev/zero of=/dev/sdz bs=1M"],
      "dogent-planner",
      effect,
    );
    handlePermissionEvent(raw, root);
    assert.equal(raw.effect, "deny");
    assert.equal(
      raw.message,
      "dogent: shell command is denied by Shell Command Safety (SHELL_RAW_DEVICE_WRITE)",
    );

    const benign = shellEvent(
      ["git status", "dd if=/dev/zero of=/dev/null", "echo mkfs.ext4 /dev/sdz"],
      "dogent-executor",
      effect,
    );
    handlePermissionEvent(benign, root);
    assert.equal(benign.effect, effect);
    assert.equal(benign.message, undefined);
  }

  const alreadyDenied = shellEvent(["mkfs.ext4 /dev/sdz"], "dogent-executor", "deny");
  const deniedBefore = JSON.stringify(alreadyDenied);
  handlePermissionEvent(alreadyDenied, root);
  assert.equal(JSON.stringify(alreadyDenied), deniedBefore);

  const missingWorkspace = shellEvent(["dd if=image of=/dev/sdz"], "dogent-executor", "ask");
  handlePermissionEvent(missingWorkspace, tempDir());
  assert.equal(missingWorkspace.effect, "deny");

  const bash = { action: "bash", agent: "custom", resources: ["mkfs.ext4 /dev/sdz"], effect: "allow" } as PermissionEvent;
  const bashBefore = JSON.stringify(bash);
  handlePermissionEvent(bash, root);
  assert.equal(JSON.stringify(bash), bashBefore);
});

test("shell safety audit records rule ID and category without command text", () => {
  const root = createProject({ guardEnabled: true, auditLog: true });
  const matched = shellEvent(["mkfs.ext4 /dev/sdz --token super-secret-value"], "dogent-executor", "allow");
  handlePermissionEvent(matched, root, { now: NOW });
  const log = readFileSync(join(root, ".dogent/audit.log"), "utf8");
  const lines = log.trim().split("\n");
  assert.equal(lines.length, 1);
  assert.deepEqual(JSON.parse(lines[0]), {
    timestamp: "2026-12-21T12:00:00.000Z",
    action: "shell",
    result: "deny",
    ruleId: "SHELL_DISK_FORMAT",
    category: "shell-safety",
  });
  assert.ok(!log.includes("mkfs"));
  assert.ok(!log.includes("/dev/sdz"));
  assert.ok(!log.includes("super-secret-value"));

  const disabled = createProject();
  const quiet = shellEvent(["mkfs.ext4 /dev/sdz"], "dogent-executor", "allow");
  handlePermissionEvent(quiet, disabled, { now: NOW });
  assert.equal(quiet.effect, "deny");
  assert.equal(existsSync(join(disabled, ".dogent/audit.log")), false);
});
