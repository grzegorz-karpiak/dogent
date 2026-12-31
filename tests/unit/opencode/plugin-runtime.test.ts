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
  buildDogentHelpText,
  formatNoArgText,
  handleDogentTuiInput,
  planDogentTuiAction,
  resolveDogentStateFromDirectory,
} from "../../../src/opencode-plugin/tui.js";
import {
  handleDogentTuiDispatch,
  manualFallbackMessage,
  normalizeActiveAgent,
  resolveRoutingDecision,
  routeAgentAction,
} from "../../../src/opencode-plugin/tui-dispatch.js";
import {
  handleExecuteBeforeEvent,
  handlePermissionEvent,
  type ExecuteBeforeContext,
  type ExecuteBeforeEvent,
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

function modelContext(options: {
  root: string;
  agentModels?: Record<string, unknown>;
  sessionModels?: Record<string, unknown>;
  agentErrors?: string[];
  sessionErrors?: string[];
  calls?: string[];
  wrapData?: boolean;
}): ExecuteBeforeContext {
  const {
    root,
    agentModels = {},
    sessionModels = {},
    agentErrors = [],
    sessionErrors = [],
    calls,
    wrapData = true,
  } = options;
  return {
    locationDirectory: root,
    getAgent: async (agentID) => {
      const id = String(agentID);
      calls?.push(`agent:${id}`);
      if (agentErrors.includes(id)) throw new Error("agent lookup failed");
      const info = Object.prototype.hasOwnProperty.call(agentModels, id)
        ? { model: agentModels[id] }
        : {};
      return wrapData ? { data: info } : info;
    },
    getSession: async (sessionID) => {
      const id = String(sessionID);
      calls?.push(`session:${id}`);
      if (sessionErrors.includes(id)) throw new Error("session lookup failed");
      const info = Object.prototype.hasOwnProperty.call(sessionModels, id)
        ? { model: sessionModels[id] }
        : {};
      return wrapData ? { data: info } : info;
    },
  };
}

function subagentEvent(
  input: Record<string, unknown>,
  options: { sessionID?: string; agent?: string } = {},
): ExecuteBeforeEvent {
  return {
    tool: "subagent",
    sessionID: options.sessionID ?? "parent-session",
    agent: options.agent ?? "dogent-executor",
    input,
  };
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

test("plugin setup registers both hooks and disposes them", async () => {
  const root = createProject();
  let registeredName = "";
  let callback: ((event: PermissionEvent) => void) | undefined;
  let toolRegisteredName = "";
  let toolCallback: ((event: ExecuteBeforeEvent) => Promise<void> | void) | undefined;
  let disposed = false;
  let toolDisposed = false;
  const ctx = {
    location: { directory: root },
    permission: {
      hook: async (name: string, cb: (event: PermissionEvent) => void) => {
        registeredName = name;
        callback = cb;
        return { dispose: async () => { disposed = true; } };
      },
    },
    tool: {
      hook: async (
        name: string,
        cb: (event: ExecuteBeforeEvent) => Promise<void> | void,
      ) => {
        toolRegisteredName = name;
        toolCallback = cb;
        return { dispose: async () => { toolDisposed = true; } };
      },
    },
    agent: {
      get: async () => ({
        data: { model: { providerID: "opencode", id: "glm-5.3-flash" } },
      }),
    },
    session: {
      get: async () => ({
        data: { model: { providerID: "opencode", id: "glm-5.3-flash" } },
      }),
    },
  };
  const cleanup = await plugin.setup(ctx as never);
  assert.equal(registeredName, "evaluate");
  assert.equal(typeof callback, "function");
  assert.equal(toolRegisteredName, "execute.before");
  assert.equal(typeof toolCallback, "function");

  const permitted = editEvent(["src/app.ts"]);
  callback?.(permitted);
  assert.equal(permitted.effect, "allow");

  const denied = editEvent(["dogent.config.json"]);
  callback?.(denied);
  assert.equal(denied.effect, "deny");

  const untouched = {
    tool: "read",
    sessionID: "parent-session",
    agent: "dogent-executor",
    input: { model: "other/model" },
  } as ExecuteBeforeEvent;
  await toolCallback?.(untouched);
  assert.deepEqual(untouched.input, { model: "other/model" });

  const rejected = subagentEvent({ agent: "dogent-executor", model: "other/model" });
  await assert.rejects(
    async () => {
      await toolCallback?.(rejected);
    },
    /SUBAGENT_MODEL_DENIED/,
  );

  assert.equal(typeof cleanup, "function");
  await cleanup?.();
  assert.equal(disposed, true);
  assert.equal(toolDisposed, true);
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


test("native agents pass through on workflow and ordinary files but unresolved identities fail closed", () => {
  const root = createProject();
  for (const resource of ["src/app.ts", "docs/ROADMAP.md", "docs/BACKLOG.md", "docs/PLAN.md"]) {
    for (const agent of ["build", "plan", "custom-agent"]) {
      const event = editEvent([resource], agent, "ask");
      handlePermissionEvent(event, root);
      assert.equal(event.effect, "ask", `${agent} ${resource}`);
      assert.equal(event.message, undefined);
    }
  }

  for (const agent of [null, "", "bad agent"]) {
    for (const resource of ["src/app.ts", "docs/PLAN.md"]) {
      const event = agent === null
        ? { action: "edit", resources: [resource], effect: "allow" } as PermissionEvent
        : editEvent([resource], agent as string, "allow");
      handlePermissionEvent(event, root);
      assert.equal(event.effect, "deny", `${String(agent)} ${resource}`);
      assert.ok((event.message ?? "").includes("denied"));
    }
  }

  const protectedNative = editEvent(["dogent.config.json"], "build", "allow");
  handlePermissionEvent(protectedNative, root);
  assert.equal(protectedNative.effect, "deny");
  assert.match(protectedNative.message ?? "", /protected/i);

  const protectedUnresolved = { action: "edit", resources: [".dogent/approvals.json"], effect: "allow" } as PermissionEvent;
  handlePermissionEvent(protectedUnresolved, root);
  assert.equal(protectedUnresolved.effect, "deny");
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

test("shell safety and human-only denial apply to native and unresolved identities", () => {
  const root = createProject();
  for (const agent of ["build", "custom-agent", undefined, "bad agent"]) {
    const humanOnly = agent === undefined
      ? { action: "shell", resources: ["npx --no-install dogent sync"], effect: "ask" } as PermissionEvent
      : shellEvent(["npx --no-install dogent sync"], agent as string, "ask");
    handlePermissionEvent(humanOnly, root);
    assert.equal(humanOnly.effect, "deny", `human-only ${String(agent)}`);
    assert.match(humanOnly.message ?? "", /human-only/);

    const disk = agent === undefined
      ? { action: "shell", resources: ["mkfs.ext4 /dev/sdz"], effect: "allow" } as PermissionEvent
      : shellEvent(["mkfs.ext4 /dev/sdz"], agent as string, "allow");
    handlePermissionEvent(disk, root);
    assert.equal(disk.effect, "deny", `shell-safety ${String(agent)}`);
    assert.match(disk.message ?? "", /SHELL_DISK_FORMAT/);

    const raw = agent === undefined
      ? { action: "shell", resources: ["dd if=/dev/zero of=/dev/sdz bs=1M"], effect: "ask" } as PermissionEvent
      : shellEvent(["dd if=/dev/zero of=/dev/sdz bs=1M"], agent as string, "ask");
    handlePermissionEvent(raw, root);
    assert.equal(raw.effect, "deny", `raw-write ${String(agent)}`);
    assert.match(raw.message ?? "", /SHELL_RAW_DEVICE_WRITE/);

    const benign = agent === undefined
      ? { action: "shell", resources: ["git status", "dd if=/dev/zero of=/dev/null"], effect: "ask" } as PermissionEvent
      : shellEvent(["git status", "dd if=/dev/zero of=/dev/null"], agent as string, "ask");
    const before = JSON.stringify(benign);
    handlePermissionEvent(benign, root);
    assert.equal(JSON.stringify(benign), before, `benign ${String(agent)}`);
  }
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

test("subagent model guard accepts no override and exact trusted overrides without mutation", async () => {
  const root = createProject();
  const calls: string[] = [];
  const ctx = modelContext({
    root,
    calls,
    agentModels: {
      "dogent-executor": { providerID: "opencode", id: "glm-5.3-flash" },
    },
    sessionModels: {
      "parent-session": { providerID: "opencode", id: "parent-model" },
    },
  });

  const noOverride = subagentEvent({
    agent: "dogent-executor",
    description: "delegate",
    prompt: "secret prompt",
  });
  const noOverrideBefore = JSON.stringify(noOverride);
  await handleExecuteBeforeEvent(noOverride, ctx);
  assert.equal(JSON.stringify(noOverride), noOverrideBefore);
  assert.deepEqual(calls, []);

  const otherTool = {
    tool: "read",
    sessionID: "parent-session",
    agent: "dogent-executor",
    input: { model: "other/model" },
  } as ExecuteBeforeEvent;
  await handleExecuteBeforeEvent(otherTool, ctx);
  assert.deepEqual(otherTool.input, { model: "other/model" });
  assert.deepEqual(calls, []);

  const exact = subagentEvent({
    agent: "dogent-executor",
    model: "opencode/glm-5.3-flash",
  });
  const exactBefore = JSON.stringify(exact);
  await handleExecuteBeforeEvent(exact, ctx);
  assert.equal(JSON.stringify(exact), exactBefore);
  assert.deepEqual(calls, ["agent:dogent-executor"]);

  const withDefault = subagentEvent({
    agent: "dogent-executor",
    model: "opencode/glm-5.3-flash#default",
  });
  await handleExecuteBeforeEvent(withDefault, ctx);
  assert.equal(
    (withDefault.input as Record<string, unknown>).model,
    "opencode/glm-5.3-flash#default",
  );
});

test("trusted fallback and variant comparison deny mismatches without rewriting model", async () => {
  const root = createProject();
  const calls: string[] = [];
  const ctx = modelContext({
    root,
    calls,
    sessionModels: {
      "parent-session": { providerID: "opencode", id: "parent-model", variant: "default" },
    },
  });

  const inherited = subagentEvent({
    agent: "dogent-executor",
    model: "opencode/parent-model",
  });
  const inheritedBefore = JSON.stringify(inherited);
  await handleExecuteBeforeEvent(inherited, ctx);
  assert.equal(JSON.stringify(inherited), inheritedBefore);
  assert.deepEqual(calls, ["agent:dogent-executor", "session:parent-session"]);

  const mismatch = subagentEvent({
    agent: "dogent-executor",
    prompt: "SECRET PROMPT",
    model: "other/parent-model",
  });
  const mismatchBefore = JSON.stringify(mismatch);
  await assert.rejects(
    () => handleExecuteBeforeEvent(mismatch, ctx),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(
        error.message,
        "dogent: subagent model invocation is denied for 'dogent-executor' (SUBAGENT_MODEL_DENIED, unauthorized-override)",
      );
      return true;
    },
  );
  assert.equal(JSON.stringify(mismatch), mismatchBefore);

  const variantCtx = modelContext({
    root,
    agentModels: {
      "dogent-executor": {
        providerID: "opencode",
        id: "glm-5.3-flash",
        variant: "fast",
      },
    },
  });
  await handleExecuteBeforeEvent(
    subagentEvent({ agent: "dogent-executor", model: "opencode/glm-5.3-flash#fast" }),
    variantCtx,
  );
  await assert.rejects(
    () =>
      handleExecuteBeforeEvent(
        subagentEvent({ agent: "dogent-executor", model: "opencode/glm-5.3-flash#slow" }),
        variantCtx,
      ),
    /SUBAGENT_MODEL_DENIED/,
  );
  await assert.rejects(
    () =>
      handleExecuteBeforeEvent(
        subagentEvent({ agent: "dogent-executor", model: "opencode/glm-5.3-flash" }),
        variantCtx,
      ),
    /SUBAGENT_MODEL_DENIED/,
  );
});

test("untrusted or unreadable configured sources deny explicit overrides only", async () => {
  const root = createProject();
  const untrustedCtx = modelContext({
    root,
    agentModels: {
      "custom-agent": { providerID: "opencode", id: "glm-5.3-flash" },
    },
    sessionModels: {
      "parent-session": { providerID: "opencode", id: "glm-5.3-flash" },
    },
  });
  await assert.rejects(
    () =>
      handleExecuteBeforeEvent(
        subagentEvent({ agent: "custom-agent", model: "opencode/glm-5.3-flash" }),
        untrustedCtx,
      ),
    /SUBAGENT_MODEL_EXPECTED_UNRESOLVED.*|SUBAGENT_MODEL_EXPECTED_UNRESOLVED/,
  );
  await handleExecuteBeforeEvent(subagentEvent({ agent: "custom-agent" }), untrustedCtx);

  const failedAgent = modelContext({
    root,
    agentErrors: ["dogent-executor"],
    sessionModels: {
      "parent-session": { providerID: "opencode", id: "parent-model" },
    },
  });
  await assert.rejects(
    () =>
      handleExecuteBeforeEvent(
        subagentEvent({ agent: "dogent-executor", model: "opencode/parent-model" }),
        failedAgent,
      ),
    /SUBAGENT_MODEL_EXPECTED_UNRESOLVED/,
  );

  const malformedAgent = modelContext({
    root,
    agentModels: {
      "dogent-executor": { providerID: "opencode", id: "" },
    },
  });
  await assert.rejects(
    () =>
      handleExecuteBeforeEvent(
        subagentEvent({ agent: "dogent-executor", model: "opencode/glm-5.3-flash" }),
        malformedAgent,
      ),
    /SUBAGENT_MODEL_EXPECTED_UNRESOLVED/,
  );

  const failedSession = modelContext({
    root,
    sessionErrors: ["parent-session"],
  });
  await assert.rejects(
    () =>
      handleExecuteBeforeEvent(
        subagentEvent({ agent: "dogent-executor", model: "opencode/parent-model" }),
        failedSession,
      ),
    /SUBAGENT_MODEL_EXPECTED_UNRESOLVED/,
  );

  const missingWorkspace = modelContext({ root: tempDir() });
  await assert.rejects(
    () =>
      handleExecuteBeforeEvent(
        subagentEvent({ agent: "dogent-executor", model: "opencode/glm-5.3-flash" }),
        missingWorkspace,
      ),
    /SUBAGENT_MODEL_EXPECTED_UNRESOLVED/,
  );
  await handleExecuteBeforeEvent(subagentEvent({ agent: "dogent-executor" }), missingWorkspace);

  const unsafeId = subagentEvent({
    agent: "../evil",
    model: "opencode/glm-5.3-flash",
  });
  await assert.rejects(
    () => handleExecuteBeforeEvent(unsafeId, untrustedCtx),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /'unknown'/);
      assert.ok(!error.message.includes("../evil"));
      return true;
    },
  );
});

test("unresolvable overrides deny with sanitized messages and unchanged input", async () => {
  const root = createProject();
  const ctx = modelContext({
    root,
    agentModels: {
      "dogent-executor": { providerID: "opencode", id: "glm-5.3-flash" },
    },
  });

  const raw = "SECRET-CANARY not a model";
  const event = subagentEvent({ agent: "dogent-executor", model: raw });
  await assert.rejects(
    () => handleExecuteBeforeEvent(event, ctx),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(
        error.message,
        "dogent: subagent model invocation is denied for 'dogent-executor' (SUBAGENT_MODEL_UNRESOLVABLE, unresolved-override)",
      );
      assert.ok(!error.message.includes("SECRET-CANARY"));
      return true;
    },
  );
  assert.equal((event.input as Record<string, unknown>).model, raw);

  const unsafeTarget = subagentEvent({ agent: "bad id", model: "not-a-model" });
  await assert.rejects(
    () => handleExecuteBeforeEvent(unsafeTarget, ctx),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(
        error.message,
        "dogent: subagent model invocation is denied for 'unknown' (SUBAGENT_MODEL_UNRESOLVABLE, unresolved-override)",
      );
      assert.ok(!error.message.includes("bad id"));
      return true;
    },
  );

  for (const value of [42, null, "", "provider/model#a#b", "provider/model#"]) {
    const bad = subagentEvent({ agent: "dogent-executor", model: value });
    await assert.rejects(
      () => handleExecuteBeforeEvent(bad, ctx),
      /SUBAGENT_MODEL_UNRESOLVABLE/,
    );
    assert.ok(Object.prototype.hasOwnProperty.call(bad.input, "model"));
  }

  const presentUndefined = subagentEvent({ agent: "dogent-executor", model: undefined });
  await assert.rejects(
    () => handleExecuteBeforeEvent(presentUndefined, ctx),
    /SUBAGENT_MODEL_UNRESOLVABLE/,
  );
  assert.ok(Object.prototype.hasOwnProperty.call(presentUndefined.input, "model"));
});

test("nested delegation at depth two reaches the same execute.before checks", async () => {
  const root = createProject();
  const calls: string[] = [];
  const ctx = modelContext({
    root,
    calls,
    sessionModels: {
      "root-session": { providerID: "opencode", id: "root-model", variant: "default" },
      "child-session": { providerID: "opencode", id: "child-model", variant: "default" },
    },
  });

  const rootCall = subagentEvent(
    { agent: "dogent-planner", model: "other/root-model" },
    { sessionID: "root-session" },
  );
  await assert.rejects(
    () => handleExecuteBeforeEvent(rootCall, ctx),
    /SUBAGENT_MODEL_DENIED/,
  );

  const childAllowed = subagentEvent(
    { agent: "dogent-planner", model: "opencode/child-model" },
    { sessionID: "child-session", agent: "dogent-planner" },
  );
  const childBefore = JSON.stringify(childAllowed);
  await handleExecuteBeforeEvent(childAllowed, ctx);
  assert.equal(JSON.stringify(childAllowed), childBefore);

  const childDenied = subagentEvent(
    { agent: "dogent-planner", model: "opencode/root-model" },
    { sessionID: "child-session", agent: "dogent-planner" },
  );
  await assert.rejects(
    () => handleExecuteBeforeEvent(childDenied, ctx),
    /SUBAGENT_MODEL_DENIED/,
  );

  assert.deepEqual(calls, [
    "agent:dogent-planner",
    "session:root-session",
    "agent:dogent-planner",
    "session:child-session",
    "agent:dogent-planner",
    "session:child-session",
  ]);
});

test("subagent model authorization logs sanitized records only under audit switches", async () => {
  const root = createProject({ guardEnabled: true, auditLog: true });
  const ctx = modelContext({
    root,
    agentModels: {
      "dogent-executor": { providerID: "opencode", id: "glm-5.3-flash" },
    },
    sessionModels: {
      "parent-session": { providerID: "opencode", id: "parent-secret-model" },
    },
  });

  await assert.rejects(
    () =>
      handleExecuteBeforeEvent(
        subagentEvent({
          agent: "dogent-executor",
          prompt: "TOP SECRET PROMPT",
          description: "SECRET DESCRIPTION",
          model: "spike-alt/model-x",
        }),
        ctx,
        { now: NOW },
      ),
    /SUBAGENT_MODEL_DENIED/,
  );
  await handleExecuteBeforeEvent(
    subagentEvent({ agent: "dogent-executor", model: "opencode/glm-5.3-flash" }),
    ctx,
    { now: NOW },
  );
  await assert.rejects(
    () =>
      handleExecuteBeforeEvent(
        subagentEvent({ agent: "bad id", model: "opencode/secret-canary#bad#bad" }),
        ctx,
        { now: NOW },
      ),
    /SUBAGENT_MODEL_UNRESOLVABLE/,
  );
  await assert.rejects(
    () =>
      handleExecuteBeforeEvent(
        subagentEvent({ agent: "custom-agent", model: "opencode/glm-5.3-flash" }),
        ctx,
        { now: NOW },
      ),
    /SUBAGENT_MODEL_EXPECTED_UNRESOLVED/,
  );

  const log = readFileSync(join(root, ".dogent/audit.log"), "utf8");
  const lines = log.trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(lines.length, 4);
  assert.deepEqual(lines[0], {
    timestamp: "2026-12-21T12:00:00.000Z",
    action: "subagent",
    result: "deny",
    ruleId: "SUBAGENT_MODEL_DENIED",
    category: "model-authorization",
    subagentId: "dogent-executor",
    reason: "unauthorized-override",
    requestedModel: "spike-alt/model-x",
  });
  assert.deepEqual(lines[1], {
    timestamp: "2026-12-21T12:00:00.000Z",
    action: "subagent",
    result: "no-decision",
    ruleId: null,
    category: "no-decision",
  });
  assert.deepEqual(lines[2], {
    timestamp: "2026-12-21T12:00:00.000Z",
    action: "subagent",
    result: "deny",
    ruleId: "SUBAGENT_MODEL_UNRESOLVABLE",
    category: "model-authorization",
    reason: "unresolved-override",
  });
  assert.deepEqual(lines[3], {
    timestamp: "2026-12-21T12:00:00.000Z",
    action: "subagent",
    result: "deny",
    ruleId: "SUBAGENT_MODEL_EXPECTED_UNRESOLVED",
    category: "model-authorization",
    subagentId: "custom-agent",
    reason: "unresolved-override",
    requestedModel: "opencode/glm-5.3-flash",
  });
  assert.ok(!log.includes("TOP SECRET PROMPT"));
  assert.ok(!log.includes("SECRET DESCRIPTION"));
  assert.ok(!log.includes("secret-canary"));
  assert.ok(!log.includes("parent-secret-model"));
  assert.ok(!log.includes("bad id"));

  const quiet = createProject();
  await assert.rejects(
    () =>
      handleExecuteBeforeEvent(
        subagentEvent({ agent: "dogent-executor", model: "other/model" }),
        modelContext({ root: quiet }),
        { now: NOW },
      ),
    /SUBAGENT_MODEL_EXPECTED_UNRESOLVED/,
  );
  assert.equal(existsSync(join(quiet, ".dogent/audit.log")), false);

  const linkedRoot = createProject({ guardEnabled: true, auditLog: true });
  const target = join(tempDir(), "outside.log");
  writeFileSync(target, "");
  mkdirSync(join(linkedRoot, ".dogent"), { recursive: true });
  symlinkSync(target, join(linkedRoot, ".dogent/audit.log"));
  await assert.rejects(
    () =>
      handleExecuteBeforeEvent(
        subagentEvent({ agent: "dogent-executor", model: "other/model" }),
        modelContext({
          root: linkedRoot,
          agentModels: {
            "dogent-executor": { providerID: "opencode", id: "glm-5.3-flash" },
          },
        }),
        { now: NOW },
      ),
    /SUBAGENT_MODEL_DENIED/,
  );
  assert.equal(readFileSync(target, "utf8"), "");
});

test("tui help is deterministic and read-only", () => {
  const help = buildDogentHelpText();
  assert.match(help, /\/dogent/);
  assert.match(help, /help/);
  assert.match(help, /status/);
  assert.match(help, /approve/);
  assert.match(help, /done/);
  assert.match(help, /does not mutate workflow state/i);
});

test("tui no-arg/status resolves real workspace state read-only", () => {
  const root = createProject({ planStatus: "approved" });
  const beforePlan = readFileSync(join(root, "docs/PLAN.md"), "utf8");
  const beforeBacklog = readFileSync(join(root, "docs/BACKLOG.md"), "utf8");
  const result = planDogentTuiAction("", root);
  assert.equal(result.kind, "status");
  if (result.kind !== "status") return;
  assert.match(result.text, /Dōgent status/);
  assert.match(result.text, /Plan: approved/);
  assert.match(result.text, /Recommended next actions/);
  assert.match(result.text, /\/dogent start/);
  assert.equal(readFileSync(join(root, "docs/PLAN.md"), "utf8"), beforePlan);
  assert.equal(readFileSync(join(root, "docs/BACKLOG.md"), "utf8"), beforeBacklog);
});

test("tui status action and unknown action are deterministic", () => {
  const root = createProject({ planStatus: "draft" });
  const status = planDogentTuiAction("status", root);
  assert.equal(status.kind, "status");
  if (status.kind === "status") assert.match(status.text, /Plan: draft/);

  const unknown = planDogentTuiAction("shipit now", root);
  assert.equal(unknown.kind, "error");
  if (unknown.kind === "error") assert.match(unknown.message, /Unknown \/dogent action 'shipit'/);
});

test("tui known non-wired actions are acknowledged without mutation", () => {
  const root = createProject({ planStatus: "approved" });
  const before = readFileSync(join(root, "docs/PLAN.md"), "utf8");
  for (const action of ["plan", "execute", "approve", "done", "start", "backlog", "roadmap", "clarify"]) {
    const result = planDogentTuiAction(action, root);
    assert.equal(result.kind, "not-wired");
    if (result.kind === "not-wired") {
      assert.equal(result.action, action);
      assert.match(result.message, /no mutation performed/i);
    }
  }
  assert.equal(readFileSync(join(root, "docs/PLAN.md"), "utf8"), before);
});

test("tui resolver fails closed for invalid workspace", () => {
  const result = resolveDogentStateFromDirectory("/definitely/missing");
  assert.equal(result.ok, false);
});

test("routing decision matrix is explicit and never guesses identity", () => {
  assert.deepEqual(resolveRoutingDecision({ action: "plan", activeAgent: "dogent-planner" }), { kind: "noop", action: "plan", agent: "dogent-planner" });
  assert.deepEqual(resolveRoutingDecision({ action: "execute", activeAgent: "dogent-executor" }), { kind: "noop", action: "execute", agent: "dogent-executor" });
  assert.deepEqual(resolveRoutingDecision({ action: "plan", activeAgent: "dogent-executor" }), { kind: "route", action: "plan", requiredAgent: "dogent-planner", activeAgent: "dogent-executor" });
  assert.deepEqual(resolveRoutingDecision({ action: "execute", activeAgent: "dogent-planner" }), { kind: "route", action: "execute", requiredAgent: "dogent-executor", activeAgent: "dogent-planner" });
  assert.deepEqual(resolveRoutingDecision({ action: "plan", activeAgent: undefined }), { kind: "fallback", action: "plan", requiredAgent: "dogent-planner", reason: "unknown_identity" });
  assert.deepEqual(resolveRoutingDecision({ action: "execute", activeAgent: "" }), { kind: "fallback", action: "execute", requiredAgent: "dogent-executor", reason: "unknown_identity" });
  assert.deepEqual(resolveRoutingDecision({ action: "backlog", activeAgent: undefined, hasActiveSession: false }), { kind: "new_session", action: "backlog", requiredAgent: "dogent-planner" });
  assert.deepEqual(resolveRoutingDecision({ action: "status", activeAgent: "unknown" }), { kind: "local", action: "status" });
  assert.deepEqual(resolveRoutingDecision({ action: "approve", activeAgent: "unknown" }), { kind: "local", action: "approve" });
});

test("normalizeActiveAgent does not guess", () => {
  assert.equal(normalizeActiveAgent("dogent-planner"), "dogent-planner");
  assert.equal(normalizeActiveAgent("dogent-executor"), "dogent-executor");
  assert.equal(normalizeActiveAgent("planner"), "other");
  assert.equal(normalizeActiveAgent("executor"), "other");
  assert.equal(normalizeActiveAgent(undefined), "unknown");
  assert.equal(normalizeActiveAgent(null), "unknown");
  assert.equal(normalizeActiveAgent(""), "unknown");
});

test("routeAgentAction never calls switchAgent and falls back on unknown identity", async () => {
  let switchCalls = 0;
  let promptCalls = 0;
  const sessionApi = {
    switchAgent: async () => { switchCalls += 1; },
    prompt: async () => { promptCalls += 1; },
    create: async () => ({ id: "ses_new" }),
  };
  const fallback = await routeAgentAction({ action: "plan", args: "" }, { activeAgent: "unknown", sessionID: "ses_1", directory: "/tmp/x", sessionApi: sessionApi as never });
  assert.equal(fallback.kind, "fallback");
  assert.match(fallback.message, /No routing was attempted/);
  assert.equal(switchCalls, 0);
  assert.equal(promptCalls, 0);
});

test("routeAgentAction starts isolated session for required agent when no active session exists", async () => {
  const calls: Array<{ name: string; input: Record<string, unknown> }> = [];
  const navigated: string[] = [];
  const sessionApi = {
    switchAgent: async (input: Record<string, unknown>) => { calls.push({ name: "switchAgent", input }); },
    create: async (input: Record<string, unknown>) => { calls.push({ name: "create", input }); return { id: "ses_new" }; },
    prompt: async (input: Record<string, unknown>) => { calls.push({ name: "prompt", input }); },
  };
  const routed = await routeAgentAction({ action: "backlog", args: "" }, { activeAgent: "unknown", directory: "/tmp/proj", sessionApi: sessionApi as never, navigate: (id) => navigated.push(id) });
  assert.equal(routed.kind, "routed");
  assert.match(routed.message, /new dogent-planner session/);
  assert.ok(!calls.some((c) => c.name === "switchAgent"));
  assert.deepEqual(calls.map((c) => c.name), ["create", "prompt"]);
  assert.equal(calls[0].input.agent, "dogent-planner");
  assert.deepEqual(calls[0].input.location, { directory: "/tmp/proj" });
  assert.equal(calls[1].input.sessionID, "ses_new");
  assert.equal(calls[1].input.text, "/dogent backlog");
  assert.deepEqual(navigated, ["ses_new"]);
});

test("routeAgentAction routes wrong known agent to isolated session without switching", async () => {
  const calls: Array<{ name: string; input: Record<string, unknown> }> = [];
  const sessionApi = {
    switchAgent: async (input: Record<string, unknown>) => { calls.push({ name: "switchAgent", input }); },
    create: async (input: Record<string, unknown>) => { calls.push({ name: "create", input }); return { id: "ses_isolated" }; },
    prompt: async (input: Record<string, unknown>) => { calls.push({ name: "prompt", input }); },
  };
  const routed = await routeAgentAction({ action: "plan", args: "T-094" }, { activeAgent: "dogent-executor", sessionID: "ses_current", directory: "/tmp/proj", sessionApi: sessionApi as never });
  assert.equal(routed.kind, "routed");
  assert.ok(!calls.some((c) => c.name === "switchAgent"));
  assert.deepEqual(calls.map((c) => c.name), ["create", "prompt"]);
  assert.equal(calls[0].input.agent, "dogent-planner");
  assert.equal(calls[1].input.sessionID, "ses_isolated");
});

test("routeAgentAction no-ops on correct active agent and uses current session prompt", async () => {
  const calls: Array<{ name: string; input: Record<string, unknown> }> = [];
  const sessionApi = {
    switchAgent: async (input: Record<string, unknown>) => { calls.push({ name: "switchAgent", input }); },
    prompt: async (input: Record<string, unknown>) => { calls.push({ name: "prompt", input }); },
  };
  const result = await routeAgentAction({ action: "execute", args: "" }, { activeAgent: "dogent-executor", sessionID: "ses_current", directory: "/tmp/proj", sessionApi: sessionApi as never });
  assert.equal(result.kind, "noop");
  assert.ok(!calls.some((c) => c.name === "switchAgent"));
  assert.deepEqual(calls, [{ name: "prompt", input: { sessionID: "ses_current", text: "/dogent execute" } }]);
});

test("tui input adapts active session and agent from the OpenCode TUI context", async () => {
  const root = createProject({ planStatus: "draft" });
  const calls: Array<{ name: string; input: Record<string, unknown> }> = [];
  const ctx = {
    location: { directory: root },
    ui: {
      router: { current: () => ({ type: "session", sessionID: "ses_current" }) },
      tabs: { list: () => [{ sessionID: "ses_current", active: true }] },
      dialog: {
        alert: async () => {},
        confirm: async () => { throw new Error("confirm should not be called"); },
      },
      toast: { show: () => {} },
    },
    data: {
      session: {
        get: (sessionID: string) => (sessionID === "ses_current" ? { id: sessionID, agent: "dogent-planner" } : undefined),
      },
    },
    client: {
      session: {
        create: async (input: Record<string, unknown>) => { calls.push({ name: "create", input }); return { id: "ses_other" }; },
        prompt: async (input: Record<string, unknown>) => { calls.push({ name: "prompt", input }); },
      },
    },
  };
  await handleDogentTuiInput(ctx, "plan T-001");
  assert.deepEqual(calls, [{ name: "prompt", input: { sessionID: "ses_current", text: "/dogent plan T-001" } }]);
});

test("tui input starts isolated required-agent session from home/new session and navigates", async () => {
  const root = createProject({ planStatus: "draft" });
  const calls: Array<{ name: string; input: Record<string, unknown> }> = [];
  const ctx = {
    location: { directory: root },
    ui: {
      router: {
        current: () => ({ type: "home" }),
        navigate: (input: Record<string, unknown>) => { calls.push({ name: "navigate", input }); },
      },
      tabs: { list: () => [{ sessionID: "ses_stale", active: true }] },
      dialog: {
        alert: async () => {},
        confirm: async () => { throw new Error("confirm should not be called"); },
      },
      toast: { show: () => {} },
    },
    data: {
      session: {
        get: (sessionID: string) => (sessionID === "ses_stale" ? { id: sessionID, agent: "dogent-executor" } : undefined),
      },
    },
    client: {
      session: {
        switchAgent: async (input: Record<string, unknown>) => { calls.push({ name: "switchAgent", input }); },
        create: async (input: Record<string, unknown>) => { calls.push({ name: "create", input }); return { id: "ses_new" }; },
        prompt: async (input: Record<string, unknown>) => { calls.push({ name: "prompt", input }); },
      },
    },
  };
  await handleDogentTuiInput(ctx, "backlog");
  assert.ok(!calls.some((c) => c.name === "switchAgent"));
  assert.deepEqual(calls.map((c) => c.name), ["create", "prompt", "navigate"]);
  assert.equal(calls[0].input.agent, "dogent-planner");
  assert.equal(calls[1].input.sessionID, "ses_new");
  assert.equal(calls[1].input.text, "/dogent backlog");
  assert.deepEqual(calls[2].input, { type: "session", sessionID: "ses_new" });
});

test("deterministic approve dispatch requires confirmation and cancels without mutation", async () => {
  const root = createProject({ planStatus: "draft" });
  const before = readFileSync(join(root, "docs/PLAN.md"), "utf8");
  const messages: string[] = [];
  const ctx = {
    location: { directory: root },
    agent: "dogent-planner",
    ui: {
      dialog: {
        alert: async (o: { message: string }) => { messages.push(`alert:${o.message}`); },
        confirm: async () => false,
      },
      toast: { show: (o: { message: string }) => { messages.push(`toast:${o.message}`); } },
    },
  };
  await handleDogentTuiDispatch(ctx as never, "approve T-001");
  assert.equal(readFileSync(join(root, "docs/PLAN.md"), "utf8"), before);
  assert.ok(messages.some((m) => m.includes("cancelled (no mutation performed)")));
});
