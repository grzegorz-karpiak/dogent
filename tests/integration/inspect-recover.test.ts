import assert from "node:assert/strict";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { hostname as osHostname, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { runCli } from "../../src/cli.js";
import {
  createCheckCommand,
  type CreateCheckCommandOptions,
} from "../../src/commands/check.js";
import {
  createDoctorCommand,
  type CreateDoctorCommandOptions,
} from "../../src/commands/doctor.js";
import { createInitCommand } from "../../src/commands/init.js";
import {
  createRecoverCommand,
  type CreateRecoverCommandOptions,
} from "../../src/commands/recover.js";
import {
  createStatusCommand,
  type CreateStatusCommandOptions,
} from "../../src/commands/status.js";
import { computePlanApprovalHash } from "../../src/core/plan-hash.js";
import { serializeApprovals } from "../../src/core/serializers/approvals.js";
import {
  serializeApprovedPlan,
  serializeInProgressPlan,
} from "../../src/core/serializers/workflow.js";
import {
  stageTransaction,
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

const NOW_MS = Date.parse("2026-12-20T10:00:00.000Z");
const TEST_COMMAND =
  "npm run test:integration -- dist-test/tests/integration/inspect-recover.test.js";
const CLI = "npx --no-install dogent";

function tempDir(prefix: string): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

function write(root: string, relativePath: string, content: string): void {
  const absolute = join(root, relativePath);
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, content);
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

async function initProject(
  prefix: string,
  targets?: readonly string[],
): Promise<{ root: string; pkg: string }> {
  const pkg = packageFixture(`${prefix}-pkg-`);
  const root = tempDir(`${prefix}-`);
  const args = ["--yes", "--json"];
  if (targets !== undefined) args.push("--targets", targets.join(","));
  const result = await runCli(["init", ...args], {
    cwd: root,
    registry: [createInitCommand({ packageRoot: pkg })],
    stdout: () => {},
    stderr: () => {},
  });
  assert.equal(result.exitCode, 0, JSON.stringify(result.response));
  return { root, pkg };
}

interface CliOutcome {
  exitCode: number;
  response: any;
}

async function runWith(
  registration: ReturnType<typeof createCheckCommand>,
  root: string,
  args: readonly string[],
): Promise<CliOutcome> {
  const result = await runCli([registration.name, ...args], {
    cwd: root,
    registry: [registration],
    stdout: () => {},
    stderr: () => {},
  });
  return { exitCode: result.exitCode, response: result.response as any };
}

async function runCheck(
  root: string,
  args: readonly string[] = ["--json"],
  options: CreateCheckCommandOptions = {},
): Promise<CliOutcome> {
  return runWith(
    createCheckCommand({ now: () => NOW_MS, packageVersion: "1.0.0", ...options }),
    root,
    args,
  );
}

async function runDoctor(
  root: string,
  args: readonly string[] = ["--json"],
  options: CreateDoctorCommandOptions = {},
): Promise<CliOutcome> {
  return runWith(
    createDoctorCommand({
      now: () => NOW_MS,
      nodeVersion: "v22.15.0",
      probeCommand: () => true,
      packageVersion: "1.0.0",
      ...options,
    }),
    root,
    args,
  );
}

async function runStatus(
  root: string,
  args: readonly string[] = ["--json"],
  options: CreateStatusCommandOptions = {},
): Promise<CliOutcome> {
  return runWith(
    createStatusCommand({ now: () => NOW_MS, ...options }),
    root,
    args,
  );
}

async function runRecover(
  root: string,
  args: readonly string[] = ["--json"],
  options: CreateRecoverCommandOptions = {},
): Promise<CliOutcome> {
  return runWith(
    createRecoverCommand({ now: () => NOW_MS, ...options }),
    root,
    args,
  );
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
    "- In: src/commands/check.ts.",
    "- Out: filesystem writes.",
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
        `- [${task.status}] [${task.id}] Task ${task.id} | Files: src/commands/check.ts | Test: ${task.test ?? TEST_COMMAND}`,
    ),
    "",
  ];
  write(root, "docs/BACKLOG.md", lines.join("\n"));
}

function writeApprovedPlan(
  root: string,
  draft: string,
  status: "approved" | "in-progress" = "approved",
  approvedAt = "2026-12-20T09:00:00Z",
): string {
  const hashResult = computePlanApprovalHash(draft);
  if (!hashResult.ok) throw new Error("fixture draft must be hashable");
  const approved = serializeApprovedPlan(draft, {
    approvedAt,
    approvedHash: hashResult.hash,
  });
  const planText = status === "in-progress" ? serializeInProgressPlan(approved) : approved;
  write(root, "docs/PLAN.md", planText);
  write(
    root,
    ".dogent/approvals.json",
    serializeApprovals({
      version: 1,
      approvals: [
        { taskId: "T-001", planHash: hashResult.hash, approvedAt },
      ],
    }),
  );
  return planText;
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

test("check passes on a valid install, warns on package mismatch, promotes with --frozen and writes nothing", async () => {
  const { root } = await initProject("dogent-check-valid-");
  const before = snapshot(root);

  const ok = await runCheck(root);
  assert.equal(ok.exitCode, 0, JSON.stringify(ok.response));
  assert.equal(ok.response.status, "ok");
  assert.equal(ok.response.data.frozen, false);
  assert.deepEqual(ok.response.data.packageVersion, {
    installed: "1.0.0",
    locked: "1.0.0",
    matches: true,
  });
  assert.equal(ok.response.data.managedArtifacts.missing, 0);
  assert.equal(ok.response.data.managedArtifacts.modified, 0);
  assert.ok(ok.response.data.managedArtifacts.valid > 0);
  assert.ok(ok.response.data.checkedDocuments.includes("dogent.config.json"));
  assert.ok(ok.response.data.checkedDocuments.includes("dogent.lock.json"));
  assert.ok(ok.response.data.checkedDocuments.includes("docs/ROADMAP.md"));
  assert.ok(ok.response.data.checkedDocuments.includes("docs/BACKLOG.md"));
  assert.ok(ok.response.data.checkedDocuments.includes("AGENTS.md"));
  assert.ok(ok.response.data.checkedDocuments.includes(".gitignore"));
  assert.ok(ok.response.data.checkedDocuments.includes("opencode.jsonc"));
  assert.deepEqual(ok.response.diagnostics, []);
  assert.deepEqual(snapshot(root), before);

  const warning = await runCheck(root, ["--json"], { packageVersion: "1.1.0" });
  assert.equal(warning.exitCode, 0, JSON.stringify(warning.response));
  assert.equal(warning.response.status, "ok");
  assert.deepEqual(warning.response.data.packageVersion, {
    installed: "1.1.0",
    locked: "1.0.0",
    matches: false,
  });
  const mismatch = warning.response.diagnostics.find(
    (item: any) => item.code === "CHECK_PACKAGE_VERSION_MISMATCH",
  );
  assert.ok(mismatch);
  assert.equal(mismatch.severity, "warning");

  const frozen = await runCheck(root, ["--frozen", "--json"], {
    packageVersion: "1.1.0",
  });
  assert.equal(frozen.exitCode, 1, JSON.stringify(frozen.response));
  assert.equal(frozen.response.status, "blocked");
  assert.equal(frozen.response.data.frozen, true);
  assert.equal(
    frozen.response.diagnostics.find(
      (item: any) => item.code === "CHECK_PACKAGE_VERSION_MISMATCH",
    ).severity,
    "error",
  );
  assert.deepEqual(snapshot(root), before);
});

test("check reports drift, missing artifacts, managed-block drift and plugin registration drift together", async () => {
  const { root } = await initProject("dogent-check-drift-");
  const lock = JSON.parse(
    readFileSync(join(root, "dogent.lock.json"), "utf8"),
  ) as { artifacts: unknown[] };
  const totalArtifacts = lock.artifacts.length;

  write(
    root,
    ".opencode/skills/dogent-roadmap/SKILL.md",
    `${readFileSync(join(root, ".opencode/skills/dogent-roadmap/SKILL.md"), "utf8")}drift\n`,
  );
  unlinkSync(join(root, ".opencode/agents/dogent-executor.md"));
  write(
    root,
    ".gitignore",
    GITIGNORE_BLOCK.replace("/.dogent/backups/", "/.dogent/backups-drift/"),
  );
  write(
    root,
    "opencode.jsonc",
    readFileSync(join(root, "opencode.jsonc"), "utf8").replace(
      "./.opencode/dogent/plugin",
      "./.opencode/./dogent/plugin",
    ),
  );
  const before = snapshot(root);

  const result = await runCheck(root);
  assert.equal(result.exitCode, 1, JSON.stringify(result.response));
  assert.equal(result.response.status, "blocked");
  assert.deepEqual(result.response.data.managedArtifacts, {
    valid: totalArtifacts - 2,
    missing: 1,
    modified: 1,
  });
  const codes = diagnosticCodes(result.response);
  assert.ok(codes.includes("CHECK_MANAGED_ARTIFACT_MODIFIED"));
  assert.ok(codes.includes("CHECK_MANAGED_ARTIFACT_MISSING"));
  assert.ok(codes.includes("CHECK_MANAGED_BLOCK_DRIFT"));
  assert.ok(codes.includes("OPENCODE_CONFIG_PLUGIN_DRIFT"));
  assert.ok(
    result.response.diagnostics.some(
      (item: any) =>
        item.code === "CHECK_MANAGED_ARTIFACT_MODIFIED" &&
        item.severity === "error" &&
        item.path === ".opencode/skills/dogent-roadmap/SKILL.md",
    ),
  );
  assert.deepEqual(snapshot(root), before);

  write(root, "opencode.jsonc", '{\n  "plugins": ["./user-plugin"]\n}\n');
  const missingPlugin = await runCheck(root);
  assert.equal(missingPlugin.exitCode, 1, JSON.stringify(missingPlugin.response));
  assert.equal(missingPlugin.response.status, "blocked");
  assert.ok(diagnosticCodes(missingPlugin.response).includes("OPENCODE_CONFIG_PLUGIN_MISSING"));
});

test("check treats retained orphans as warnings and --frozen as errors", async () => {
  const { root } = await initProject("dogent-check-orphan-");
  const lockPath = join(root, "dogent.lock.json");
  const lock = JSON.parse(readFileSync(lockPath, "utf8")) as any;
  const orphanPath = ".opencode/agents/dogent-executor.md";
  const index = lock.artifacts.findIndex((item: any) => item.path === orphanPath);
  assert.ok(index >= 0);
  const artifact = lock.artifacts[index];
  lock.artifacts.splice(index, 1);
  lock.orphanedArtifacts.push({
    path: artifact.path,
    kind: artifact.kind,
    previousSource: artifact.source,
    lastKnownHash: "f".repeat(64),
    orphanedInPackageVersion: "2.0.0",
    orphanedAt: new Date(NOW_MS).toISOString(),
  });
  write(root, "dogent.lock.json", `${JSON.stringify(lock, null, 2)}\n`);
  const before = snapshot(root);

  const normal = await runCheck(root);
  assert.equal(normal.exitCode, 0, JSON.stringify(normal.response));
  assert.equal(normal.response.status, "ok");
  const orphan = normal.response.diagnostics.find(
    (item: any) => item.code === "CHECK_ORPHANED_ARTIFACT",
  );
  assert.ok(orphan);
  assert.equal(orphan.severity, "warning");
  assert.equal(orphan.path, orphanPath);
  assert.equal(typeof orphan.remediation, "string");
  assert.ok(orphan.remediation.length > 0);
  assert.deepEqual(snapshot(root), before);

  const frozen = await runCheck(root, ["--frozen", "--json"]);
  assert.equal(frozen.exitCode, 1, JSON.stringify(frozen.response));
  assert.equal(frozen.response.status, "blocked");
  assert.equal(
    frozen.response.diagnostics.find(
      (item: any) => item.code === "CHECK_ORPHANED_ARTIFACT",
    ).severity,
    "error",
  );
  assert.deepEqual(snapshot(root), before);
});

test("check, doctor and status fail with exit 2 on pending transactions and active locks without writes", async () => {
  const { root } = await initProject("dogent-recovery-block-");

  writeLock(
    root,
    lockRecord({
      pid: process.pid,
      startedAt: new Date(NOW_MS).toISOString(),
    }),
  );
  const withLock = snapshot(root);

  const checkLock = await runCheck(root);
  assert.equal(checkLock.exitCode, 2, JSON.stringify(checkLock.response));
  assert.equal(checkLock.response.status, "error");
  assert.ok(diagnosticCodes(checkLock.response).includes("CHECK_RECOVERY_REQUIRED"));
  assert.equal(
    checkLock.response.diagnostics.find(
      (item: any) => item.code === "CHECK_RECOVERY_REQUIRED",
    ).path,
    ".dogent/cli.lock",
  );

  const doctorLock = await runDoctor(root);
  assert.equal(doctorLock.exitCode, 2, JSON.stringify(doctorLock.response));
  assert.equal(doctorLock.response.status, "error");
  assert.ok(diagnosticCodes(doctorLock.response).includes("DOCTOR_RECOVERY_REQUIRED"));
  assert.deepEqual(doctorLock.response.data.recovery, {
    pending: false,
    lockState: "active",
  });

  const statusLock = await runStatus(root);
  assert.equal(statusLock.exitCode, 2, JSON.stringify(statusLock.response));
  assert.equal(statusLock.response.status, "error");
  assert.ok(diagnosticCodes(statusLock.response).includes("STATUS_RECOVERY_REQUIRED"));
  assert.equal(
    statusLock.response.data.nextAction.value,
    `${CLI} recover`,
  );
  assert.deepEqual(snapshot(root), withLock);

  unlinkSync(join(root, ".dogent/cli.lock"));
  stageFixtureTransaction(root, "tx-pending-inspect", [
    { path: "work/new.txt", content: "staged\n" },
  ]);
  const withTransaction = snapshot(root);

  const checkPending = await runCheck(root);
  assert.equal(checkPending.exitCode, 2, JSON.stringify(checkPending.response));
  assert.ok(diagnosticCodes(checkPending.response).includes("CHECK_RECOVERY_REQUIRED"));

  const doctorPending = await runDoctor(root);
  assert.equal(doctorPending.exitCode, 2, JSON.stringify(doctorPending.response));
  assert.equal(doctorPending.response.data.recovery.pending, true);
  assert.ok(diagnosticCodes(doctorPending.response).includes("DOCTOR_RECOVERY_REQUIRED"));

  const statusPending = await runStatus(root);
  assert.equal(statusPending.exitCode, 2, JSON.stringify(statusPending.response));
  assert.equal(statusPending.response.data.nextAction.value, `${CLI} recover`);
  assert.ok(diagnosticCodes(statusPending.response).includes("STATUS_RECOVERY_REQUIRED"));
  assert.deepEqual(snapshot(root), withTransaction);
});

test("doctor reports the healthy environment, dependency warnings and unsupported Node versions", async () => {
  const { root } = await initProject("dogent-doctor-healthy-");
  const before = snapshot(root);

  const healthy = await runDoctor(root, ["--json"], {
    probeCommand: (command) => command === "git" || command === "opencode",
  });
  assert.equal(healthy.exitCode, 0, JSON.stringify(healthy.response));
  assert.equal(healthy.response.status, "ok");
  assert.deepEqual(healthy.response.data, {
    node: { version: "v22.15.0", supported: true },
    git: { available: true },
    opencode: {
      targetEnabled: true,
      binaryAvailable: true,
      configPath: "opencode.jsonc",
      pluginVersion: "1.0.0",
    },
    workflow: {
      gateEnabled: true,
      guardEnabled: false,
      auditLogEnabled: false,
      activeStage: "M1",
      activePlanStatus: "none",
    },
    recovery: { pending: false, lockState: "none" },
  });
  assert.deepEqual(healthy.response.diagnostics, []);
  assert.deepEqual(snapshot(root), before);

  const warnings = await runDoctor(root, ["--json"], {
    probeCommand: () => false,
  });
  assert.equal(warnings.exitCode, 0, JSON.stringify(warnings.response));
  assert.equal(warnings.response.status, "ok");
  assert.equal(warnings.response.data.git.available, false);
  assert.equal(warnings.response.data.opencode.binaryAvailable, false);
  const codes = diagnosticCodes(warnings.response);
  assert.ok(codes.includes("DOCTOR_GIT_UNAVAILABLE"));
  assert.ok(codes.includes("DOCTOR_OPENCODE_BINARY_UNAVAILABLE"));
  assert.equal(
    warnings.response.diagnostics.find(
      (item: any) => item.code === "DOCTOR_OPENCODE_BINARY_UNAVAILABLE",
    ).severity,
    "warning",
  );

  const unsupported = await runDoctor(root, ["--json"], {
    nodeVersion: "v20.11.0",
  });
  assert.equal(unsupported.exitCode, 2, JSON.stringify(unsupported.response));
  assert.equal(unsupported.response.status, "error");
  assert.equal(unsupported.response.data.node.supported, false);
  assert.equal(unsupported.response.data.node.version, "v20.11.0");
  assert.ok(diagnosticCodes(unsupported.response).includes("DOCTOR_NODE_UNSUPPORTED"));
  assert.deepEqual(snapshot(root), before);
});

test("doctor handles the agents-md-only profile and invalid plugin manifests", async () => {
  const { root } = await initProject("dogent-doctor-agents-", ["agents-md"]);
  const before = snapshot(root);
  const result = await runDoctor(root);
  assert.equal(result.exitCode, 0, JSON.stringify(result.response));
  assert.equal(result.response.status, "ok");
  assert.deepEqual(result.response.data.opencode, {
    targetEnabled: false,
    binaryAvailable: null,
    configPath: null,
    pluginVersion: null,
  });
  assert.equal(result.response.data.workflow.gateEnabled, false);
  assert.equal(result.response.data.workflow.activeStage, "M1");
  assert.deepEqual(snapshot(root), before);

  const { root: brokenRoot } = await initProject("dogent-doctor-plugin-");
  write(brokenRoot, ".opencode/dogent/plugin/package.json", "{broken");
  const snapshotBefore = snapshot(brokenRoot);
  const broken = await runDoctor(brokenRoot);
  assert.equal(broken.exitCode, 1, JSON.stringify(broken.response));
  assert.equal(broken.response.status, "blocked");
  assert.equal(broken.response.data.opencode.pluginVersion, null);
  const codes = diagnosticCodes(broken.response);
  assert.ok(codes.includes("DOCTOR_TARGET_ASSET_DRIFT"));
  assert.ok(codes.includes("DOCTOR_PLUGIN_MANIFEST_INVALID"));
  assert.deepEqual(snapshot(brokenRoot), snapshotBefore);
});

test("status derives target-aware empty, queue-head and blocked actions for both profiles", async () => {
  for (const profile of [
    { name: "opencode", targets: ["opencode", "agents-md"] as const, enabled: true },
    { name: "agents-md", targets: ["agents-md"] as const, enabled: false },
  ]) {
    const { root } = await initProject(`dogent-status-${profile.name}-`, profile.targets);
    const before = snapshot(root);

    const empty = await runStatus(root);
    assert.equal(empty.exitCode, 0, JSON.stringify(empty.response));
    assert.equal(empty.response.status, "ok");
    assert.deepEqual(empty.response.data.stage, {
      id: "M1",
      title: "First milestone",
      status: "in-progress",
    });
    assert.deepEqual(empty.response.data.tasks, {
      done: 0,
      total: 0,
      blocked: false,
    });
    assert.equal(empty.response.data.nextTask, null);
    assert.deepEqual(empty.response.data.plan, {
      status: "none",
      taskId: null,
      valid: true,
      reason: null,
    });
    assert.deepEqual(empty.response.data.gate, { enabled: profile.enabled });
    assert.deepEqual(empty.response.data.targets, [...profile.targets]);
    assert.deepEqual(empty.response.data.archives, { count: 0 });
    if (profile.name === "opencode") {
      assert.equal(empty.response.data.nextAction.kind, "slash-command");
      assert.equal(empty.response.data.nextAction.value, "/dogent-backlog");
    } else {
      assert.equal(empty.response.data.nextAction.kind, "instruction");
      assert.equal(
        JSON.stringify(empty.response.data.nextAction).includes("/dogent"),
        false,
      );
      assert.match(empty.response.data.nextAction.value, /BACKLOG\.md/);
    }
    assert.deepEqual(snapshot(root), before);

    writeBacklog(root, [{ id: "T-001", status: " " }]);
    const planned = await runStatus(root);
    assert.equal(planned.exitCode, 0, JSON.stringify(planned.response));
    assert.deepEqual(planned.response.data.nextTask, {
      id: "T-001",
      status: "todo",
    });
    if (profile.name === "opencode") {
      assert.equal(planned.response.data.nextAction.kind, "slash-command");
      assert.equal(planned.response.data.nextAction.value, "/dogent-plan");
    } else {
      assert.equal(planned.response.data.nextAction.kind, "instruction");
      assert.equal(
        JSON.stringify(planned.response.data.nextAction).includes("/dogent"),
        false,
      );
      assert.match(planned.response.data.nextAction.value, /PLAN\.md/);
    }

    writeBacklog(root, [{ id: "T-001", status: "!" }]);
    const blocked = await runStatus(root);
    assert.equal(blocked.exitCode, 0, JSON.stringify(blocked.response));
    assert.equal(blocked.response.data.nextTask.status, "blocked");
    assert.equal(blocked.response.data.tasks.blocked, true);
    assert.equal(blocked.response.data.nextAction.kind, "instruction");
    assert.equal(
      JSON.stringify(blocked.response.data.nextAction).includes("/dogent"),
      false,
    );
    assert.equal(
      blocked.response.data.nextAction.value.includes("plan approve"),
      false,
    );
  }
});

test("status reports draft, open-question, approved, in-progress and invalid plan states", async () => {
  const { root } = await initProject("dogent-status-plans-");
  writeBacklog(root, [{ id: "T-001", status: " " }]);

  const draft = buildDraft();
  write(root, "docs/PLAN.md", draft);
  const draftStatus = await runStatus(root);
  assert.equal(draftStatus.exitCode, 0, JSON.stringify(draftStatus.response));
  assert.equal(draftStatus.response.status, "ok");
  assert.deepEqual(draftStatus.response.data.plan, {
    status: "draft",
    taskId: "T-001",
    valid: true,
    reason: null,
  });
  assert.deepEqual(draftStatus.response.data.nextAction, {
    kind: "cli-command",
    value: `${CLI} plan approve T-001`,
    purpose: "Approve the draft PLAN for the queue-head task.",
  });

  const questionsDraft = buildDraft({ openQuestions: "- Which API should we use?" });
  write(root, "docs/PLAN.md", questionsDraft);
  const open = await runStatus(root);
  assert.equal(open.exitCode, 0, JSON.stringify(open.response));
  assert.equal(open.response.status, "ok");
  assert.deepEqual(open.response.data.plan, {
    status: "draft",
    taskId: "T-001",
    valid: false,
    reason: "OPEN_QUESTIONS",
  });
  assert.equal(open.response.data.nextAction.kind, "instruction");
  assert.equal(
    JSON.stringify(open.response.data.nextAction).includes("plan approve"),
    false,
  );
  const warning = open.response.diagnostics.find(
    (item: any) => item.code === "STATUS_OPEN_QUESTIONS",
  );
  assert.ok(warning);
  assert.equal(warning.severity, "warning");

  writeApprovedPlan(root, draft, "approved");
  const approved = await runStatus(root);
  assert.equal(approved.exitCode, 0, JSON.stringify(approved.response));
  assert.deepEqual(approved.response.data.plan, {
    status: "approved",
    taskId: "T-001",
    valid: true,
    reason: null,
  });
  assert.deepEqual(approved.response.data.nextAction, {
    kind: "cli-command",
    value: `${CLI} plan start`,
    purpose: "Start the approved PLAN.",
  });

  writeApprovedPlan(root, draft, "in-progress");
  writeBacklog(root, [{ id: "T-001", status: "~" }]);
  const inProgress = await runStatus(root);
  assert.equal(inProgress.exitCode, 0, JSON.stringify(inProgress.response));
  assert.deepEqual(inProgress.response.data.plan, {
    status: "in-progress",
    taskId: "T-001",
    valid: true,
    reason: null,
  });
  assert.deepEqual(inProgress.response.data.nextTask, {
    id: "T-001",
    status: "in-progress",
  });
  assert.equal(inProgress.response.data.nextAction.kind, "slash-command");
  assert.equal(inProgress.response.data.nextAction.value, "/dogent-execute");

  const { root: agentsRoot } = await initProject(
    "dogent-status-plans-agents-",
    ["agents-md"],
  );
  writeBacklog(agentsRoot, [{ id: "T-001", status: "~" }]);
  writeApprovedPlan(agentsRoot, draft, "in-progress");
  const agentsProgress = await runStatus(agentsRoot);
  assert.equal(agentsProgress.exitCode, 0, JSON.stringify(agentsProgress.response));
  assert.equal(agentsProgress.response.data.nextAction.kind, "instruction");
  assert.equal(
    JSON.stringify(agentsProgress.response.data.nextAction).includes("/dogent"),
    false,
  );
  assert.match(agentsProgress.response.data.nextAction.value, /PLAN/i);

  writeApprovedPlan(root, draft, "approved");
  write(
    root,
    ".dogent/approvals.json",
    serializeApprovals({
      version: 1,
      approvals: [
        {
          taskId: "T-001",
          planHash: "0".repeat(64),
          approvedAt: "2026-12-20T09:00:00Z",
        },
      ],
    }),
  );
  const invalid = await runStatus(root);
  assert.equal(invalid.exitCode, 1, JSON.stringify(invalid.response));
  assert.equal(invalid.response.status, "blocked");
  assert.equal(invalid.response.data.plan.status, "approved");
  assert.equal(invalid.response.data.plan.valid, false);
  assert.equal(invalid.response.data.plan.reason, "WORKFLOW_APPROVAL_MISMATCH");
  assert.deepEqual(invalid.response.data.nextAction, {
    kind: "cli-command",
    value: `${CLI} plan revise T-001`,
    purpose: "Repair the PLAN approval state before approving again.",
  });

  writeBacklog(root, [{ id: "T-001", status: " " }]);
  write(root, "docs/PLAN.md", "# Plan\n\nnot a valid plan\n");
  const unparseable = await runStatus(root);
  assert.equal(unparseable.exitCode, 1, JSON.stringify(unparseable.response));
  assert.equal(unparseable.response.data.plan.status, "invalid");
  assert.equal(unparseable.response.data.plan.valid, false);
  assert.equal(typeof unparseable.response.data.plan.reason, "string");
  assert.deepEqual(unparseable.response.data.nextAction, {
    kind: "cli-command",
    value: `${CLI} plan discard T-001`,
    purpose: "Discard the structurally invalid draft PLAN before planning again.",
  });
});

test("status returns the exact terminal state and null next action for both profiles", async () => {
  for (const profile of [
    { name: "opencode", targets: ["opencode", "agents-md"] as const, enabled: true },
    { name: "agents-md", targets: ["agents-md"] as const, enabled: false },
  ]) {
    const { root } = await initProject(
      `dogent-status-terminal-${profile.name}-`,
      profile.targets,
    );
    write(
      root,
      "docs/ROADMAP.md",
      [
        "# Roadmap",
        "",
        "## M1 — First milestone",
        "Status: done",
        "Outcome: Deliver the milestone.",
        "Exit criteria:",
        "- Milestone accepted.",
        "",
      ].join("\n"),
    );
    write(root, "docs/BACKLOG.md", "# Backlog\n\nStage: complete\n\n");
    const before = snapshot(root);

    const terminal = await runStatus(root);
    assert.equal(terminal.exitCode, 0, JSON.stringify(terminal.response));
    assert.equal(terminal.response.status, "ok");
    assert.deepEqual(terminal.response.data.stage, {
      id: null,
      title: null,
      status: "complete",
    });
    assert.deepEqual(terminal.response.data.tasks, {
      done: 0,
      total: 0,
      blocked: false,
    });
    assert.equal(terminal.response.data.nextTask, null);
    assert.deepEqual(terminal.response.data.plan, {
      status: "none",
      taskId: null,
      valid: true,
      reason: null,
    });
    assert.equal(terminal.response.data.gate.enabled, profile.enabled);
    assert.deepEqual(terminal.response.data.targets, [...profile.targets]);
    assert.deepEqual(terminal.response.data.archives, { count: 0 });
    assert.equal(terminal.response.data.nextAction, null);
    assert.deepEqual(terminal.response.diagnostics, []);
    assert.deepEqual(snapshot(root), before);
  }
});

test("recover rolls back uncommitted transactions, cleans committed ones and honors dry-run", async () => {
  const { root } = await initProject("dogent-recover-ok-");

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

  const beforeDry = snapshot(root);
  const dry = await runRecover(root, ["--dry-run", "--json"]);
  assert.equal(dry.exitCode, 0, JSON.stringify(dry.response));
  assert.equal(dry.response.status, "ok");
  assert.deepEqual(dry.response.data, {
    dryRun: true,
    transactionsRolledBack: ["tx-rollback"],
    transactionsCleaned: ["tx-committed"],
    lock: { state: "none", path: null },
    conflicts: [],
  });
  assert.deepEqual(snapshot(root), beforeDry);

  const real = await runRecover(root);
  assert.equal(real.exitCode, 0, JSON.stringify(real.response));
  assert.equal(real.response.status, "ok");
  assert.deepEqual(real.response.data, {
    dryRun: false,
    transactionsRolledBack: ["tx-rollback"],
    transactionsCleaned: ["tx-committed"],
    lock: { state: "none", path: null },
    conflicts: [],
  });
  assert.equal(readFileSync(join(root, "work/a.txt"), "utf8"), "old A\n");
  assert.equal(readFileSync(join(root, "work/b.txt"), "utf8"), "old B\n");
  assert.equal(existsSync(join(root, "work/new.txt")), false);
  assert.equal(readFileSync(join(root, "work/c.txt"), "utf8"), "new C\n");
  assert.equal(existsSync(join(root, ".dogent/transactions/tx-rollback")), false);
  assert.equal(existsSync(join(root, ".dogent/transactions/tx-committed")), false);

  stageFixtureTransaction(root, "tx-conflict", [
    { path: "work/a.txt", content: "new A\n" },
    { path: "work/b.txt", content: "new B\n" },
  ]);
  const conflictJournal = readJournal(root, "tx-conflict");
  conflictJournal.state = "applying";
  writeJournal(root, "tx-conflict", conflictJournal);
  write(root, "work/a.txt", "new A\n");
  write(root, "work/b.txt", "manual B\n");
  const beforeConflict = snapshot(root);

  const conflict = await runRecover(root);
  assert.equal(conflict.exitCode, 1, JSON.stringify(conflict.response));
  assert.equal(conflict.response.status, "blocked");
  assert.equal(conflict.response.data.dryRun, false);
  assert.deepEqual(conflict.response.data.transactionsRolledBack, []);
  assert.deepEqual(conflict.response.data.transactionsCleaned, []);
  assert.equal(conflict.response.data.conflicts.length, 1);
  assert.ok(conflict.response.data.conflicts[0].includes("work/b.txt"));
  assert.ok(diagnosticCodes(conflict.response).includes("RECOVER_CONFLICT"));
  assert.equal(readFileSync(join(root, "work/a.txt"), "utf8"), "new A\n");
  assert.equal(readFileSync(join(root, "work/b.txt"), "utf8"), "manual B\n");
  assert.deepEqual(snapshot(root), beforeConflict);
});

test("recover enforces lock states and breaks stale locks only with --force and no dry-run mutation", async () => {
  const { root } = await initProject("dogent-recover-lock-");

  writeLock(root, lockRecord());
  const staleBefore = snapshot(root);
  const stale = await runRecover(root);
  assert.equal(stale.exitCode, 1, JSON.stringify(stale.response));
  assert.equal(stale.response.status, "blocked");
  assert.deepEqual(stale.response.data.lock, {
    state: "stale",
    path: ".dogent/cli.lock",
  });
  assert.ok(
    diagnosticCodes(stale.response).includes("RECOVER_STALE_LOCK_REQUIRES_FORCE"),
  );
  assert.deepEqual(snapshot(root), staleBefore);

  const staleDry = await runRecover(root, ["--force", "--dry-run", "--json"]);
  assert.equal(staleDry.exitCode, 0, JSON.stringify(staleDry.response));
  assert.equal(staleDry.response.status, "ok");
  assert.equal(staleDry.response.data.dryRun, true);
  assert.deepEqual(staleDry.response.data.lock, {
    state: "stale",
    path: ".dogent/cli.lock",
  });
  assert.equal(existsSync(join(root, ".dogent/cli.lock")), true);
  assert.deepEqual(snapshot(root), staleBefore);

  const staleForce = await runRecover(root, ["--force", "--json"]);
  assert.equal(staleForce.exitCode, 0, JSON.stringify(staleForce.response));
  assert.equal(staleForce.response.status, "ok");
  assert.deepEqual(staleForce.response.data.lock, { state: "none", path: null });
  assert.equal(existsSync(join(root, ".dogent/cli.lock")), false);

  writeLock(
    root,
    lockRecord({
      pid: process.pid,
      startedAt: new Date(NOW_MS).toISOString(),
    }),
  );
  const activeBefore = snapshot(root);
  const active = await runRecover(root, ["--force", "--json"]);
  assert.equal(active.exitCode, 2, JSON.stringify(active.response));
  assert.equal(active.response.status, "error");
  assert.deepEqual(active.response.data.lock, {
    state: "active",
    path: ".dogent/cli.lock",
  });
  assert.ok(diagnosticCodes(active.response).includes("RECOVER_LOCK_BLOCKED"));
  assert.deepEqual(snapshot(root), activeBefore);

  writeLock(root, lockRecord({ hostname: "other-host.invalid" }));
  const foreignBefore = snapshot(root);
  const foreign = await runRecover(root, ["--force", "--json"]);
  assert.equal(foreign.exitCode, 2, JSON.stringify(foreign.response));
  assert.deepEqual(foreign.response.data.lock, {
    state: "foreign",
    path: ".dogent/cli.lock",
  });
  assert.deepEqual(snapshot(root), foreignBefore);

  write(root, ".dogent/cli.lock", "{not json\n");
  const unknownBefore = snapshot(root);
  const unknown = await runRecover(root);
  assert.equal(unknown.exitCode, 2, JSON.stringify(unknown.response));
  assert.deepEqual(unknown.response.data.lock, {
    state: "unknown",
    path: ".dogent/cli.lock",
  });
  assert.deepEqual(snapshot(root), unknownBefore);
});

test("recovery-only boundaries support doctor and recover but block normal inspect commands", async () => {
  const root = tempDir("dogent-recovery-only-");
  stageFixtureTransaction(root, "tx-only", [
    { path: "work/new.txt", content: "created\n" },
  ]);
  const journal = readJournal(root, "tx-only");
  journal.state = "applying";
  writeJournal(root, "tx-only", journal);
  write(root, "work/new.txt", "created\n");
  const before = snapshot(root);

  const doctor = await runDoctor(root);
  assert.equal(doctor.exitCode, 2, JSON.stringify(doctor.response));
  assert.equal(doctor.response.status, "error");
  assert.ok(diagnosticCodes(doctor.response).includes("DOCTOR_RECOVERY_ONLY"));
  assert.equal(doctor.response.data.recovery.pending, true);
  assert.deepEqual(snapshot(root), before);

  const check = await runCheck(root);
  assert.equal(check.exitCode, 1, JSON.stringify(check.response));
  assert.equal(check.response.status, "blocked");

  const status = await runStatus(root);
  assert.equal(status.exitCode, 1, JSON.stringify(status.response));
  assert.equal(status.response.status, "blocked");
  assert.deepEqual(snapshot(root), before);

  const recover = await runRecover(root);
  assert.equal(recover.exitCode, 0, JSON.stringify(recover.response));
  assert.deepEqual(recover.response.data.transactionsRolledBack, ["tx-only"]);
  assert.equal(existsSync(join(root, "work/new.txt")), false);
  assert.equal(existsSync(join(root, ".dogent/transactions/tx-only")), false);
});
