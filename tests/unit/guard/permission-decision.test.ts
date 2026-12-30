import assert from "node:assert/strict";
import test from "node:test";
import { computePlanApprovalHash } from "../../../src/core/plan-hash.js";
import { serializeApprovals } from "../../../src/core/serializers/approvals.js";
import {
  serializeApprovedPlan,
  serializeInProgressPlan,
} from "../../../src/core/serializers/workflow.js";
import type { CoreValidationInput } from "../../../src/core/validation.js";
import {
  GUARD_AGENTS,
  GUARD_RULE_IDS,
  WORKFLOW_DOCUMENT_PATHS,
  evaluatePermissionEvent,
  type GuardDecision,
} from "../../../src/guard/permission-decision.js";
import {
  STATIC_PROTECTED_FILES,
  buildProtectedPathSet,
  classifyProtectedPath,
} from "../../../src/guard/protected-paths.js";

const TEST_COMMAND =
  "npm run test:unit -- dist-test/tests/unit/guard/permission-decision.test.js";
const APPROVED_AT = "2026-12-21T10:00:00Z";
const HASH = "a".repeat(64);

function buildConfig(gateEnabled = true): string {
  return `${JSON.stringify(
    {
      version: 1,
      workflow: {
        mode: "staged",
        gate: { enabled: gateEnabled },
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
          path: ".opencode/commands/dogent-sync.md",
          kind: "command",
          sha256: HASH,
          source: "assets/commands/dogent-sync.md",
        },
        {
          path: ".opencode/dogent/plugin/index.js",
          kind: "plugin-bundle",
          sha256: HASH,
          source: "dist/opencode-plugin/index.js",
        },
        {
          path: ".opencode/skills/dogent-roadmap/SKILL.md",
          kind: "skill",
          sha256: HASH,
          source: "assets/skills/dogent-roadmap/SKILL.md",
        },
      ],
      managedBlocks: [
        {
          path: ".gitignore",
          id: "dogent-gitignore",
          sha256: HASH,
        },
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
  "## M1 — Guard classifiers",
  "Status: in-progress",
  "Outcome: Pure guard decisions are deterministic.",
  "Exit criteria:",
  "- Unit tests prove every classifier boundary.",
  "",
].join("\n");

function buildBacklog(status = " "): string {
  return [
    "# Backlog",
    "",
    "Stage: M1",
    "",
    `- [${status}] [T-001] Guard task | Files: src/app.ts | Test: ${TEST_COMMAND}`,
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
    "- Selected approach: pure classifiers over the shared validation core.",
    "",
    "## Acceptance Criteria",
    "- [AC-1] Denials are deterministic and deny-only.",
    "",
    "## Scope",
    "- In: src/guard/permission-decision.ts.",
    "- Out: filesystem access.",
    "",
    "## Steps",
    "1. Evaluate the event.",
    "2. Return deny or no override.",
    "",
    "## Verification",
    `Command: ${TEST_COMMAND}`,
    "Expected: exit code 0.",
    "Criterion checks:",
    "- AC-1: unit tests assert the deny-only invariant.",
    "",
    "## Definition of Done",
    "- Guard unit tests pass.",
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

function approvalDocument(planHash: string, approvedAt = APPROVED_AT): string {
  return serializeApprovals({
    version: 1,
    approvals: [{ taskId: "T-001", planHash, approvedAt }],
  });
}

interface FixtureOptions {
  gateEnabled?: boolean;
  planStatus?: "draft" | "approved" | "in-progress";
  backlogStatus?: string;
  approvals?: string | null;
  activePlan?: string | null;
  config?: string | null;
  lock?: string | null;
  roadmap?: string | null;
  backlog?: string | null;
}

function makeSnapshot(options: FixtureOptions = {}): CoreValidationInput {
  const gateEnabled = options.gateEnabled ?? true;
  const draft = buildDraft();
  const hashResult = computePlanApprovalHash(draft);
  assert.equal(hashResult.ok, true);
  const hash = hashResult.ok ? hashResult.hash : HASH;
  const approved = serializeApprovedPlan(draft, {
    approvedAt: APPROVED_AT,
    approvedHash: hash,
  });
  const planStatus = options.planStatus ?? "approved";
  const backlogStatus =
    options.backlogStatus ?? (planStatus === "in-progress" ? "~" : " ");

  let activePlan: string | null;
  if (planStatus === "draft") activePlan = draft;
  else if (planStatus === "in-progress") activePlan = serializeInProgressPlan(approved);
  else activePlan = approved;

  if ("activePlan" in options) activePlan = options.activePlan ?? null;

  let approvals: string | null;
  if ("approvals" in options) approvals = options.approvals ?? null;
  else if (planStatus === "draft") approvals = '{"version":1,"approvals":{}}\n';
  else approvals = approvalDocument(hash);

  return {
    config: "config" in options ? (options.config ?? null) : buildConfig(gateEnabled),
    lock: "lock" in options ? (options.lock ?? null) : buildLock(),
    roadmap: "roadmap" in options ? (options.roadmap ?? null) : ROADMAP,
    backlog:
      "backlog" in options ? (options.backlog ?? null) : buildBacklog(backlogStatus),
    activePlan,
    approvals,
    archives: [],
  };
}

function editEvent(
  resources: unknown,
  agent: unknown = GUARD_AGENTS.executor,
): Record<string, unknown> {
  return {
    action: "edit",
    agent,
    resources,
    effect: "allow",
  };
}

function expectDeny(
  decision: GuardDecision,
  ruleId: string,
): asserts decision is Exclude<GuardDecision, null> {
  if (decision === null) {
    assert.fail(`expected a deny decision for ${ruleId}`);
  }
  assert.equal(decision.effect, "deny");
  assert.equal(decision.ruleId, ruleId);
  assert.ok(decision.message.length > 0);
  assert.ok(!("allow" in decision));
}

test("exposes the closed guard rule list and workflow document paths", () => {
  assert.deepEqual(GUARD_RULE_IDS, [
    "GUARD_INVALID_RESOURCE",
    "GUARD_PROTECTED_PATH",
    "GUARD_PROTECTED_ANCESTOR",
    "GUARD_PROTECTED_SKILL_NAMESPACE",
    "GUARD_WORKFLOW_DOCUMENT_ROLE",
    "GUARD_ORDINARY_FILE_ROLE",
    "GUARD_PLAN_GATE_DENIED",
    "GUARD_CONFIG_INVALID",
    "GUARD_HUMAN_ONLY_SHELL",
    "SHELL_DISK_FORMAT",
    "SHELL_RAW_DEVICE_WRITE",
  ]);
  assert.deepEqual(WORKFLOW_DOCUMENT_PATHS, [
    "docs/ROADMAP.md",
    "docs/BACKLOG.md",
    "docs/PLAN.md",
  ]);
  assert.deepEqual(STATIC_PROTECTED_FILES, [
    "dogent.config.json",
    "dogent.lock.json",
    "dogent.pack-lock.json",
  ]);
});

test("valid approved and in-progress plans allow executor ordinary edits without override", () => {
  for (const planStatus of ["approved", "in-progress"] as const) {
    const snapshot = makeSnapshot({ planStatus });
    const decision = evaluatePermissionEvent(editEvent(["src/app.ts"]), snapshot);
    assert.equal(decision, null, `expected no override for ${planStatus}`);
  }
});

test("planner edits to workflow documents return no override even without a valid plan", () => {
  const snapshot = makeSnapshot({ planStatus: "draft" });
  for (const resource of WORKFLOW_DOCUMENT_PATHS) {
    const decision = evaluatePermissionEvent(
      editEvent([resource], GUARD_AGENTS.planner),
      snapshot,
    );
    assert.equal(decision, null);
  }
});

test("workflow documents deny executor and unresolved agent identities, but allow verified native agents", () => {
  const snapshot = makeSnapshot();
  for (const resource of WORKFLOW_DOCUMENT_PATHS) {
    for (const agent of [GUARD_AGENTS.executor, undefined, "", "bad agent", 42]) {
      const event =
        agent === undefined
          ? { action: "edit", resources: [resource], effect: "allow" }
          : editEvent([resource], agent);
      const decision = evaluatePermissionEvent(event, snapshot);
      expectDeny(decision, "GUARD_WORKFLOW_DOCUMENT_ROLE");
      assert.equal(decision.category, "role-policy");
    }

    for (const agent of ["build", "plan", "custom-agent"]) {
      const decision = evaluatePermissionEvent(editEvent([resource], agent), snapshot);
      assert.equal(decision, null, `native agent ${agent} should not be overridden for ${resource}`);
    }
  }
});

test("ordinary files deny planner and unresolved identities, but allow verified native agents", () => {
  const snapshot = makeSnapshot();
  for (const agent of [GUARD_AGENTS.planner, undefined, "", "bad agent", 42]) {
    const event =
      agent === undefined
        ? { action: "edit", resources: ["src/app.ts"], effect: "allow" }
        : editEvent(["src/app.ts"], agent);
    const decision = evaluatePermissionEvent(event, snapshot);
    expectDeny(decision, "GUARD_ORDINARY_FILE_ROLE");
    assert.equal(decision.category, "role-policy");
  }

  for (const agent of ["build", "plan", "custom-agent"]) {
    const decision = evaluatePermissionEvent(editEvent(["src/app.ts"], agent), snapshot);
    assert.equal(decision, null, `native agent ${agent} should not be overridden`);
  }
});

const PROTECTED_RESOURCES: Array<[string, string]> = [
  [".dogent/approvals.json", "GUARD_PROTECTED_PATH"],
  [".dogent/transactions/journal.json", "GUARD_PROTECTED_PATH"],
  ["dogent.config.json", "GUARD_PROTECTED_PATH"],
  ["dogent.lock.json", "GUARD_PROTECTED_PATH"],
  ["dogent.pack-lock.json", "GUARD_PROTECTED_PATH"],
  ["docs/plans/T-001.md", "GUARD_PROTECTED_PATH"],
  [".opencode/skills/dogent-roadmap/SKILL.md", "GUARD_PROTECTED_PATH"],
  [".opencode/agents/dogent-planner.md", "GUARD_PROTECTED_PATH"],
  [".opencode/commands/dogent-sync.md", "GUARD_PROTECTED_PATH"],
  [".opencode/dogent/plugin/index.js", "GUARD_PROTECTED_PATH"],
  ["opencode.jsonc", "GUARD_PROTECTED_PATH"],
];

for (const [resource, expectedRule] of PROTECTED_RESOURCES) {
  test(`protected resource denies every identity: ${resource}`, () => {
    for (const agent of [GUARD_AGENTS.planner, GUARD_AGENTS.executor, "build", "custom-agent", undefined, "", "bad agent"]) {
      const event = agent === undefined
        ? { action: "edit", resources: [resource], effect: "allow" }
        : editEvent([resource], agent as string);
      const decision = evaluatePermissionEvent(event, makeSnapshot());
      expectDeny(decision, expectedRule);
      assert.equal(decision.category, "protected-path");
    }
  });
}

test("user-owned AGENTS.md, .gitignore and unowned project skills are not universally protected (D-39)", () => {
  const snapshot = makeSnapshot();
  for (const resource of [
    "AGENTS.md",
    ".gitignore",
    ".opencode/skills/user-owned/SKILL.md",
    ".opencode/skills/user-owned/reference.md",
  ]) {
    const decision = evaluatePermissionEvent(editEvent([resource], GUARD_AGENTS.executor), snapshot);
    assert.equal(decision, null, `executor ordinary-file role should allow ${resource}`);
  }

  for (const resource of ["AGENTS.md", ".gitignore", ".opencode/skills/user-owned/SKILL.md"]) {
    expectDeny(
      evaluatePermissionEvent(editEvent([resource], GUARD_AGENTS.planner), snapshot),
      "GUARD_ORDINARY_FILE_ROLE",
    );
    assert.equal(
      evaluatePermissionEvent(editEvent([resource], "build"), snapshot),
      null,
      `native agent should not be overridden for ${resource}`,
    );
    expectDeny(
      evaluatePermissionEvent({ action: "edit", resources: [resource], effect: "allow" }, snapshot),
      "GUARD_ORDINARY_FILE_ROLE",
    );
  }
});

test("pack-managed skills remain protected for every identity", () => {
  const packLock = {
    lockfileVersion: 1 as const,
    packs: [
      {
        id: "acme",
        manifestVersion: 1 as const,
        version: "1.0.0",
        source: { kind: "local" as const, locator: "/tmp/acme" },
        manifestSha256: "b".repeat(64),
        contentSha256: "d".repeat(64),
        skills: [
          {
            name: "review",
            id: "acme.review",
            path: ".opencode/skills/acme.review",
            files: [
              { path: ".opencode/skills/acme.review/SKILL.md", sha256: "c".repeat(64) },
            ],
          },
        ],
      },
    ],
  };
  const set = buildProtectedPathSet(null, packLock);
  for (const resource of [
    ".opencode/skills/acme.review/SKILL.md",
    ".opencode/skills/acme.review/references/api.md",
    ".opencode/skills/acme.review",
  ]) {
    const decision = classifyProtectedPath(resource, set);
    assert.equal(decision.denied, true, resource);
    assert.equal(decision.ruleId, "GUARD_PROTECTED_PATH");
  }

  // Unowned skill next to a pack-managed one is not protected by the pack set alone.
  const unowned = classifyProtectedPath(".opencode/skills/user-owned/SKILL.md", set);
  assert.equal(unowned.denied, false);
});

test("dynamic lock-derived paths are protected", () => {
  const snapshot = makeSnapshot();
  const validatedLock = snapshot.lock;
  assert.equal(typeof validatedLock, "string");
  // The fixture lock contains the command artifact; protected-path set is
  // derived from the validated lock during evaluation.
  const decision = evaluatePermissionEvent(
    editEvent([".opencode/commands/dogent-sync.md"], GUARD_AGENTS.executor),
    snapshot,
  );
  expectDeny(decision, "GUARD_PROTECTED_PATH");
});

test("ancestor resources that could affect protected paths are denied for every identity", () => {
  for (const [resource, expectedRule] of [
    [".", "GUARD_PROTECTED_ANCESTOR"],
    [".opencode", "GUARD_PROTECTED_ANCESTOR"],
    [".opencode/dogent/plugin", "GUARD_PROTECTED_ANCESTOR"],
    ["docs", "GUARD_PROTECTED_ANCESTOR"],
  ] as const) {
    for (const agent of [GUARD_AGENTS.planner, GUARD_AGENTS.executor, "build", undefined, "bad agent"]) {
      const event = agent === undefined
        ? { action: "edit", resources: [resource], effect: "allow" }
        : editEvent([resource], agent as string);
      const decision = evaluatePermissionEvent(event, makeSnapshot());
      expectDeny(decision, expectedRule);
      assert.equal(decision.category, "protected-path");
    }
  }
});

test("non-ancestor directories remain permitted for executor with valid plan", () => {
  for (const resource of ["src", "src/app.ts", "tests/unit/guard/audit.test.ts"]) {
    const decision = evaluatePermissionEvent(
      editEvent([resource], GUARD_AGENTS.executor),
      makeSnapshot(),
    );
    assert.equal(decision, null, `expected no override for ${resource}`);
  }
});

const INVALID_RESOURCES: unknown[] = [
  undefined,
  [],
  [""],
  [null],
  [42],
  ["src/*.ts"],
  ["src/[ab].ts"],
  ["/etc/passwd"],
  ["../AGENTS.md"],
  ["C:\\temp\\file.ts"],
  ["src/\u0000file"],
  ["src/app.ts", "../outside"],
];

for (const [index, resources] of INVALID_RESOURCES.entries()) {
  test(`invalid permission resources fail closed (#${index})`, () => {
    const decision = evaluatePermissionEvent(
      editEvent(resources, GUARD_AGENTS.executor),
      makeSnapshot(),
    );
    expectDeny(decision, "GUARD_INVALID_RESOURCE");
    assert.equal(decision.category, "invalid-resource");
  });
}

test("gate enabled denies draft plans, malformed approvals and orphan records", () => {
  const draft = evaluatePermissionEvent(
    editEvent(["src/app.ts"]),
    makeSnapshot({ planStatus: "draft" }),
  );
  expectDeny(draft, "GUARD_PLAN_GATE_DENIED");
  assert.equal(draft.category, "plan-gate");

  const draftWithOpenQuestion = buildDraft().replace(
    "## Open questions\n",
    "## Open questions\nShould we ship?\n",
  );
  const invalidPlan = makeSnapshot({
    activePlan: draftWithOpenQuestion,
    approvals: '{"version":1,"approvals":{}}\n',
    planStatus: "draft",
  });
  const openQuestionDecision = evaluatePermissionEvent(
    editEvent(["src/app.ts"]),
    invalidPlan,
  );
  expectDeny(openQuestionDecision, "GUARD_PLAN_GATE_DENIED");
  assert.ok(openQuestionDecision.diagnosticCodes.length > 0);

  const wrongHash = makeSnapshot({
    approvals: approvalDocument("b".repeat(64)),
  });
  const mismatch = evaluatePermissionEvent(editEvent(["src/app.ts"]), wrongHash);
  expectDeny(mismatch, "GUARD_PLAN_GATE_DENIED");
  assert.ok(mismatch.diagnosticCodes.includes("WORKFLOW_APPROVAL_MISMATCH"));

  const orphan = makeSnapshot({
    approvals: serializeApprovals({
      version: 1,
      approvals: [
        { taskId: "T-001", planHash: HASH, approvedAt: APPROVED_AT },
        { taskId: "T-999", planHash: HASH, approvedAt: APPROVED_AT },
      ],
    }),
  });
  const orphanDecision = evaluatePermissionEvent(editEvent(["src/app.ts"]), orphan);
  expectDeny(orphanDecision, "GUARD_PLAN_GATE_DENIED");
  assert.ok(orphanDecision.diagnosticCodes.includes("WORKFLOW_APPROVAL_ORPHAN"));
});

test("gate disabled removes only the PLAN gate; role and protected paths remain", () => {
  const draft = makeSnapshot({ gateEnabled: false, planStatus: "draft" });
  assert.equal(evaluatePermissionEvent(editEvent(["src/app.ts"]), draft), null);

  const wrongHash = makeSnapshot({
    gateEnabled: false,
    approvals: approvalDocument("b".repeat(64)),
  });
  assert.equal(evaluatePermissionEvent(editEvent(["src/app.ts"]), wrongHash), null);

  expectDeny(
    evaluatePermissionEvent(editEvent([".dogent/approvals.json"]), draft),
    "GUARD_PROTECTED_PATH",
  );
  expectDeny(
    evaluatePermissionEvent(editEvent(["docs/PLAN.md"], GUARD_AGENTS.executor), draft),
    "GUARD_WORKFLOW_DOCUMENT_ROLE",
  );
  expectDeny(
    evaluatePermissionEvent(editEvent(["src/app.ts"], GUARD_AGENTS.planner), draft),
    "GUARD_ORDINARY_FILE_ROLE",
  );
  assert.equal(
    evaluatePermissionEvent(editEvent(["src/app.ts"], "custom"), draft),
    null,
  );
});

test("missing or invalid config and lock fail closed even with gate disabled", () => {
  const malformedConfig = makeSnapshot({
    gateEnabled: false,
    config: "{ not json\n",
  });
  const configDecision = evaluatePermissionEvent(
    editEvent(["src/app.ts"]),
    malformedConfig,
  );
  expectDeny(configDecision, "GUARD_CONFIG_INVALID");
  assert.equal(configDecision.category, "config-validation");

  const missingLock = makeSnapshot({ gateEnabled: false, lock: null });
  expectDeny(
    evaluatePermissionEvent(editEvent(["src/app.ts"]), missingLock),
    "GUARD_CONFIG_INVALID",
  );

  const mismatchConfig = makeSnapshot({ gateEnabled: false }).config;
  assert.equal(typeof mismatchConfig, "string");
  const mismatchLock = makeSnapshot({ gateEnabled: false }).lock;
  assert.equal(typeof mismatchLock, "string");
  const targetMismatch = makeSnapshot({
    gateEnabled: false,
    config: (mismatchConfig as string).replace('"targets": [\n      "opencode"\n    ]', '"targets": ["opencode", "agents-md"]'),
  });
  const mismatchDecision = evaluatePermissionEvent(
    editEvent(["src/app.ts"]),
    targetMismatch,
  );
  expectDeny(mismatchDecision, "GUARD_CONFIG_INVALID");
  assert.ok(
    mismatchDecision.diagnosticCodes.includes(
      "TARGET_SET_CHANGED_REINSTALL_REQUIRED",
    ),
  );
});

test("roadmap/backlog cross-document validation errors deny gated edits", () => {
  const mismatch = makeSnapshot({
    roadmap: ROADMAP.replace("M1", "M2"),
  });
  const decision = evaluatePermissionEvent(editEvent(["src/app.ts"]), mismatch);
  expectDeny(decision, "GUARD_PLAN_GATE_DENIED");
  assert.ok(decision.diagnosticCodes.includes("ROADMAP_BACKLOG_STAGE_MISMATCH"));
});

test("literal shell action maps the human-only classifier and never path-normalizes", () => {
  const snapshot = makeSnapshot({
    gateEnabled: false,
    config: "{ invalid",
  });
  const denied = evaluatePermissionEvent(
    {
      action: "shell",
      agent: "dogent-executor",
      resources: ["echo before", "npx --no-install dogent sync --force"],
      effect: "ask",
    },
    snapshot,
  );
  expectDeny(denied, "GUARD_HUMAN_ONLY_SHELL");
  assert.equal(denied.category, "human-only-shell");
  assert.equal(denied.command, "sync");
  assert.equal(
    denied.message,
    "dogent: human-only CLI command is denied for agent invocation (sync)",
  );

  const benign = evaluatePermissionEvent(
    {
      action: "shell",
      agent: "build",
      resources: ["npx --no-install dogent status", "echo dogent sync"],
      effect: "ask",
    },
    snapshot,
  );
  assert.equal(benign, null);
});

test("literal shell action maps shell-safety deny-only decisions", () => {
  const snapshot = makeSnapshot({
    gateEnabled: false,
    config: "{ invalid",
  });

  const disk = evaluatePermissionEvent(
    {
      action: "shell",
      agent: "dogent-executor",
      resources: ["echo ok", "mkfs.ext4 /dev/sdz"],
      effect: "allow",
    },
    snapshot,
  );
  expectDeny(disk, "SHELL_DISK_FORMAT");
  assert.equal(disk.category, "shell-safety");
  assert.deepEqual(disk.diagnosticCodes, []);
  assert.ok(!("command" in disk));
  assert.equal(
    disk.message,
    "dogent: shell command is denied by Shell Command Safety (SHELL_DISK_FORMAT)",
  );

  const raw = evaluatePermissionEvent(
    {
      action: "shell",
      agent: "build",
      resources: ["dd if=/dev/zero of=./image.bin", "dd of=/dev/sdz if=/dev/zero"],
      effect: "ask",
    },
    snapshot,
  );
  expectDeny(raw, "SHELL_RAW_DEVICE_WRITE");
  assert.equal(raw.category, "shell-safety");
  assert.equal(
    raw.message,
    "dogent: shell command is denied by Shell Command Safety (SHELL_RAW_DEVICE_WRITE)",
  );

  for (const resources of [
    ["git status"],
    ["dd if=/dev/zero of=/dev/null"],
    ["echo mkfs.ext4 /dev/sdz"],
  ]) {
    const benign = evaluatePermissionEvent(
      {
        action: "shell",
        agent: "dogent-executor",
        resources,
        effect: "allow",
      },
      snapshot,
    );
    assert.equal(benign, null, resources.join(" "));
  }
});

test("non-edit and non-shell actions are no-ops and never return allow or ask", () => {
  const snapshot = makeSnapshot();
  for (const action of ["bash", "read", "write", "custom", undefined]) {
    const event = { action, resources: ["anything"], agent: "custom" };
    const before = JSON.stringify(event);
    assert.equal(evaluatePermissionEvent(event, snapshot), null);
    assert.equal(JSON.stringify(event), before);
  }

  const events: unknown[] = [
    editEvent(["src/app.ts"], GUARD_AGENTS.executor),
    editEvent(["src/app.ts"], GUARD_AGENTS.planner),
    editEvent([".dogent/approvals.json"], GUARD_AGENTS.executor),
    editEvent(["../outside"], GUARD_AGENTS.executor),
    { action: "shell", resources: ["dogent sync"], agent: "build" },
    { action: "shell", resources: ["dogent status"], agent: "build" },
    null,
    "not-an-event",
  ];
  for (const event of events) {
    const decision = evaluatePermissionEvent(event, snapshot);
    if (decision !== null) {
      assert.equal(decision.effect, "deny");
      assert.ok(!("effect" in decision) || decision.effect === "deny");
      assert.notEqual(decision.effect, "allow");
      assert.notEqual(decision.effect, "ask");
    }
  }
});

test("does not mutate events or snapshots", () => {
  const snapshot = makeSnapshot();
  const event = editEvent(["src/app.ts"], GUARD_AGENTS.executor);
  const eventBefore = JSON.stringify(event);
  const snapshotBefore = JSON.stringify(snapshot);
  assert.equal(evaluatePermissionEvent(event, snapshot), null);
  assert.equal(JSON.stringify(event), eventBefore);
  assert.equal(JSON.stringify(snapshot), snapshotBefore);
});

test("protected path set builder normalizes static and lock-derived entries", () => {
  const set = buildProtectedPathSet(null);
  assert.ok(set.files.includes("dogent.config.json"));
  assert.ok(!set.files.includes("AGENTS.md"));
  assert.ok(!set.files.includes(".gitignore"));
  assert.ok(set.directories.includes(".dogent"));
  assert.ok(!set.directories.includes(".opencode/skills"));
  assert.ok(set.directories.includes("docs/plans"));

  const classification = classifyProtectedPath("src/app.ts", set);
  assert.deepEqual(classification, {
    denied: false,
    ruleId: null,
    protectedPath: null,
    message: null,
  });
  const invalid = classifyProtectedPath("../escape", set);
  assert.equal(invalid.denied, true);
  assert.equal(invalid.ruleId, "GUARD_INVALID_RESOURCE");
});
