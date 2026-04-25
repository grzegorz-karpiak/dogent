import assert from "node:assert/strict";
import test from "node:test";
import {
  HUMAN_ONLY_COMMANDS,
  classifyHumanOnlyResource,
  evaluateShellDecision,
  evaluateShellPermission,
} from "../../../src/guard/shell.js";

const BASE_ARGS: Record<string, string> = {
  "plan approve": "plan approve T-001",
  "plan revise": "plan revise T-001",
  "plan discard": "plan discard T-001",
  recover: "recover",
  init: "init",
  sync: "sync",
  "stage next": "stage next",
};

const FLAGGED_ARGS: Record<string, string> = {
  "plan approve": "plan approve T-001 --yes",
  "plan revise": "plan revise T-001 --yes",
  "plan discard": "plan discard T-001 --force --yes",
  recover: "recover --dry-run --force --json",
  init: "init --dry-run --json --yes",
  sync: "sync --force --yes --json",
  "stage next": "stage next --dry-run --yes --json",
};

const AGENT_IDENTITIES: Array<string | undefined> = [
  undefined,
  "dogent-planner",
  "dogent-executor",
  "planner",
  "executor",
  "build",
  "custom",
];

test("exposes the exact human-only command set", () => {
  assert.deepEqual([...HUMAN_ONLY_COMMANDS], [
    "plan approve",
    "plan revise",
    "plan discard",
    "recover",
    "init",
    "sync",
    "stage next",
  ]);
});

for (const command of HUMAN_ONLY_COMMANDS) {
  const base = BASE_ARGS[command];
  const flagged = FLAGGED_ARGS[command];

  test(`classify npx canonical: ${command}`, () => {
    assert.equal(
      classifyHumanOnlyResource(`npx --no-install dogent ${base}`),
      command,
    );
  });
  test(`classify direct: ${command}`, () => {
    assert.equal(classifyHumanOnlyResource(`dogent ${base}`), command);
  });
  test(`classify npx flagged: ${command}`, () => {
    assert.equal(
      classifyHumanOnlyResource(`npx --no-install dogent ${flagged}`),
      command,
    );
  });
  test(`classify direct flagged: ${command}`, () => {
    assert.equal(classifyHumanOnlyResource(`dogent ${flagged}`), command);
  });
  test(`classify whitespace: ${command}`, () => {
    assert.equal(
      classifyHumanOnlyResource(`  npx   --no-install\tdogent   ${base}   `),
      command,
    );
  });
  test(`classify leading global flag: ${command}`, () => {
    assert.equal(
      classifyHumanOnlyResource(`dogent --json ${base}`),
      command,
    );
  });

  for (const agent of AGENT_IDENTITIES) {
    test(`evaluate deny agent=${agent ?? "missing"}: ${command}`, () => {
      const event =
        agent === undefined
          ? {
              action: "shell",
              resources: [`npx --no-install dogent ${base}`],
              effect: "ask",
            }
          : {
              action: "shell",
              resources: [`npx --no-install dogent ${base}`],
              agent,
              effect: "ask",
            };
      const decision = evaluateShellPermission(event);
      assert.equal(decision?.effect, "deny");
      assert.equal(decision?.command, command);
      assert.equal(
        decision?.message,
        `dogent: human-only CLI command is denied for agent invocation (${command})`,
      );
      assert.equal(decision?.ruleId, "GUARD_HUMAN_ONLY_SHELL");
      assert.equal(decision?.category, "human-only-shell");
    });
  }
}

const NEGATIVE_COMMANDS = [
  "npx --no-install dogent plan start",
  "dogent plan start",
  "dogent status",
  "dogent check",
  "dogent task done T-001",
  "dogent task done T-001 --yes",
  "dogent doctor",
  "dogent --version",
  "dogent",
  "echo sync",
  "echo npx --no-install dogent sync",
  "mydogent sync",
  "dogentx sync",
  "dogent syncing",
  "dogent plan approval",
  "dogent plan approvals",
  "npx --no-install notdogent sync",
  "npx --no-install dogent-sync",
  'sh -c "npx --no-install dogent sync"',
  "env X=1 npx --no-install dogent sync",
  "node -e \"require('child_process').execSync('npx --no-install dogent sync')\"",
  "./wrap.sh",
  "./alias-wrap.sh",
  "d sync",
  "alias d='npx --no-install dogent'; d sync",
];

for (const resource of NEGATIVE_COMMANDS) {
  test(`classify negative: ${resource}`, () => {
    assert.equal(classifyHumanOnlyResource(resource), undefined);
  });
}

test("classify rejects non-string resources", () => {
  assert.equal(classifyHumanOnlyResource(undefined), undefined);
  assert.equal(classifyHumanOnlyResource(null), undefined);
  assert.equal(classifyHumanOnlyResource(42), undefined);
});

for (const command of HUMAN_ONLY_COMMANDS) {
  const base = BASE_ARGS[command];

  test(`bash action untouched: ${command}`, () => {
    const event = {
      action: "bash",
      resources: [`npx --no-install dogent ${base}`],
      agent: "build",
      effect: "allow",
    };
    const before = JSON.stringify(event);
    assert.equal(evaluateShellPermission(event), undefined);
    assert.equal(JSON.stringify(event), before);
  });

  test(`compound resources deny: ${command}`, () => {
    const decision = evaluateShellPermission({
      action: "shell",
      resources: ["echo benign", `npx --no-install dogent ${base}`],
      agent: "build",
      effect: "ask",
    });
    assert.equal(decision?.command, command);
  });
}

test("edit action and non-matching shell events return no decision without mutation", () => {
  const editEvent = {
    action: "edit",
    resources: ["src/app.ts"],
    agent: "build",
    effect: "allow",
  };
  const editBefore = JSON.stringify(editEvent);
  assert.equal(evaluateShellPermission(editEvent), undefined);
  assert.equal(JSON.stringify(editEvent), editBefore);

  const benignEvent = {
    action: "shell",
    resources: [
      "npx --no-install dogent plan start",
      "npx --no-install dogent status",
      "npx --no-install dogent check",
      "npx --no-install dogent task done T-001",
      "echo dogent sync",
    ],
    agent: "build",
    effect: "ask",
  };
  const benignBefore = JSON.stringify(benignEvent);
  assert.equal(evaluateShellPermission(benignEvent), undefined);
  assert.equal(JSON.stringify(benignEvent), benignBefore);
});

test("derived message never includes raw resource text", () => {
  const decision = evaluateShellPermission({
    action: "shell",
    resources: ["dogent sync --token super-secret-value"],
    agent: "build",
  });
  assert.ok(decision !== undefined);
  assert.ok(!decision.message.includes("super-secret-value"));
  assert.equal(decision.message.includes("sync"), true);
});

test("combined shell decision covers human-only and shell-safety rules deterministically", () => {
  const humanOnly = evaluateShellDecision({
    action: "shell",
    resources: ["npx --no-install dogent sync"],
    agent: "build",
    effect: "ask",
  });
  assert.equal(humanOnly?.ruleId, "GUARD_HUMAN_ONLY_SHELL");
  assert.equal(humanOnly?.category, "human-only-shell");

  const diskFormat = evaluateShellDecision({
    action: "shell",
    resources: ["echo ok", "mkfs.ext4 /dev/sdz"],
    agent: "dogent-executor",
    effect: "allow",
  });
  assert.deepEqual(diskFormat, {
    effect: "deny",
    ruleId: "SHELL_DISK_FORMAT",
    category: "shell-safety",
    message:
      "dogent: shell command is denied by Shell Command Safety (SHELL_DISK_FORMAT)",
  });

  const rawWrite = evaluateShellDecision({
    action: "shell",
    resources: ["dd if=/dev/zero of=/dev/sdz bs=1M"],
    agent: "dogent-executor",
    effect: "ask",
  });
  assert.equal(rawWrite?.ruleId, "SHELL_RAW_DEVICE_WRITE");
  assert.equal(rawWrite?.category, "shell-safety");

  const both = evaluateShellDecision({
    action: "shell",
    resources: ["mkfs.ext4 /dev/sdz", "npx --no-install dogent sync"],
    agent: "dogent-executor",
    effect: "allow",
  });
  assert.equal(both?.ruleId, "GUARD_HUMAN_ONLY_SHELL");
});

test("combined shell decision leaves benign, malformed and non-shell events without a decision", () => {
  const benign = {
    action: "shell",
    resources: ["git status", "dd if=/dev/zero of=/dev/null"],
    agent: "dogent-executor",
    effect: "allow",
  };
  const benignBefore = JSON.stringify(benign);
  assert.equal(evaluateShellDecision(benign), undefined);
  assert.equal(JSON.stringify(benign), benignBefore);

  for (const event of [
    null,
    undefined,
    "shell",
    42,
    [],
    { action: "shell" },
    { action: "shell", resources: null },
    { action: "shell", resources: "mkfs.ext4 /dev/sdz" },
    { action: "shell", resources: [42, null] },
    { action: "edit", resources: ["mkfs.ext4 /dev/sdz"] },
    { action: "bash", resources: ["mkfs.ext4 /dev/sdz"] },
  ]) {
    const before = JSON.stringify(event);
    assert.equal(evaluateShellDecision(event), undefined);
    assert.equal(JSON.stringify(event), before);
  }

  const matched = evaluateShellDecision({
    action: "shell",
    resources: ["dd if=image of=/dev/sdz", "mkfs.ext4 /dev/sdz"],
    agent: "dogent-executor",
    effect: "allow",
  });
  assert.equal(matched?.effect, "deny");
  assert.notEqual(matched?.effect, "allow");
  assert.notEqual(matched?.effect, "ask");
});
