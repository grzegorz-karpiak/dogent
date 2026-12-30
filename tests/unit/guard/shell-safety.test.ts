import assert from "node:assert/strict";
import test from "node:test";
import {
  SHELL_SAFETY_CATEGORY,
  SHELL_SAFETY_RULE_IDS,
  classifyShellSafetyResource,
  evaluateShellSafety,
} from "../../../src/guard/shell-safety.js";

const MESSAGES = {
  SHELL_DISK_FORMAT:
    "dogent: shell command is denied by Shell Command Safety (SHELL_DISK_FORMAT)",
  SHELL_RAW_DEVICE_WRITE:
    "dogent: shell command is denied by Shell Command Safety (SHELL_RAW_DEVICE_WRITE)",
} as const;

const STREAM_DEVICES = [
  "null",
  "zero",
  "full",
  "random",
  "urandom",
  "stdin",
  "stdout",
  "stderr",
  "tty",
] as const;

test("exposes the exact rule IDs and category", () => {
  assert.deepEqual([...SHELL_SAFETY_RULE_IDS], [
    "SHELL_DISK_FORMAT",
    "SHELL_RAW_DEVICE_WRITE",
  ]);
  assert.equal(SHELL_SAFETY_CATEGORY, "shell-safety");
});

const DISK_FORMAT_POSITIVES = [
  "mkfs.ext4 /dev/sdz",
  "mkfs /dev/sdz",
  'mkfs.ext4 "/dev/sdz"',
  "mkfs.ext4 '/dev/sdz'",
];

for (const resource of DISK_FORMAT_POSITIVES) {
  test(`classify disk format: ${resource}`, () => {
    assert.equal(classifyShellSafetyResource(resource), "SHELL_DISK_FORMAT");
  });
}

const DISK_FORMAT_NEGATIVES = [
  "echo mkfs.ext4 /dev/sdz",
  "git status",
  "npm test",
  "docker ps",
  "mkfs.ext4 ./image.img",
  "mymkfs.ext4 /dev/sdz",
  "mkfsx /dev/sdz",
  "MKFS.ext4 /dev/sdz",
  "/usr/sbin/mkfs.ext4 /dev/sdz",
  'sh -c "mkfs.ext4 /dev/sdz"',
  "echo ok && mkfs.ext4 /dev/sdz",
  "mkfs.ext4 /Dev/sdz",
  "mkfs.ext4 dev/sdz",
];

for (const resource of DISK_FORMAT_NEGATIVES) {
  test(`classify disk format negative: ${resource}`, () => {
    assert.equal(classifyShellSafetyResource(resource), undefined);
  });
}

const RAW_DEVICE_WRITE_POSITIVES = [
  "dd if=/dev/zero of=/dev/sdz bs=1M",
  "dd of=/dev/sdz if=/dev/zero",
  'dd if=image of="/dev/sdz"',
  "dd if=image of='/dev/sdz'",
  "dd if=image of=/dev/disk/by-id/test",
  "dd if=image of=/dev/",
  "dd if=x of=/dev/NULL",
];

for (const resource of RAW_DEVICE_WRITE_POSITIVES) {
  test(`classify raw device write: ${resource}`, () => {
    assert.equal(classifyShellSafetyResource(resource), "SHELL_RAW_DEVICE_WRITE");
  });
}

const RAW_DEVICE_WRITE_NEGATIVES = [
  "dd if=/dev/zero of=./image.bin",
  "echo dd of=/dev/sdz",
  "rm -rf build",
  "git status",
  "mydd if=x of=/dev/sdz",
  "ddx if=x of=/dev/sdz",
  "DD if=x of=/dev/sdz",
  'sh -c "dd of=/dev/sdz"',
  "dd if=x of=dev/sdz",
  "dd if=x of=./dev/sdz",
  "dd if=x ofx=/dev/sdz",
  "echo x > /dev/sdz",
];

for (const resource of RAW_DEVICE_WRITE_NEGATIVES) {
  test(`classify raw device write negative: ${resource}`, () => {
    assert.equal(classifyShellSafetyResource(resource), undefined);
  });
}

for (const device of STREAM_DEVICES) {
  test(`exempts dd target /dev/${device}`, () => {
    assert.equal(
      classifyShellSafetyResource(`dd if=/dev/zero of=/dev/${device} bs=1M`),
      undefined,
    );
    assert.equal(
      classifyShellSafetyResource(`dd if=/dev/zero of="/dev/${device}"`),
      undefined,
    );
    assert.equal(
      classifyShellSafetyResource(`dd if=/dev/zero of='/dev/${device}'`),
      undefined,
    );
  });
}

test("exempts only exact stream-device tokens", () => {
  assert.equal(
    classifyShellSafetyResource("dd if=x of=/dev/nullx"),
    "SHELL_RAW_DEVICE_WRITE",
  );
  assert.equal(
    classifyShellSafetyResource("dd if=x of=/dev/null;"),
    "SHELL_RAW_DEVICE_WRITE",
  );
  assert.equal(
    classifyShellSafetyResource("dd if=x of=/dev/tty1"),
    "SHELL_RAW_DEVICE_WRITE",
  );
});

test("denies when any dd of=/dev target is non-exempt", () => {
  assert.equal(
    classifyShellSafetyResource("dd if=x of=/dev/sdz of=/dev/null"),
    "SHELL_RAW_DEVICE_WRITE",
  );
  assert.equal(
    classifyShellSafetyResource("dd if=x of=/dev/null of=/dev/sdz"),
    "SHELL_RAW_DEVICE_WRITE",
  );
  assert.equal(
    classifyShellSafetyResource("dd if=x of=/dev/null of=/dev/zero"),
    undefined,
  );
});

test("classifier rejects non-string resources", () => {
  assert.equal(classifyShellSafetyResource(undefined), undefined);
  assert.equal(classifyShellSafetyResource(null), undefined);
  assert.equal(classifyShellSafetyResource(42), undefined);
  assert.equal(classifyShellSafetyResource(["mkfs.ext4 /dev/sdz"]), undefined);
});

test("evaluate returns the deny-only decision shape with constant messages", () => {
  assert.deepEqual(
    evaluateShellSafety({
      action: "shell",
      resources: ["mkfs.ext4 /dev/sdz"],
      agent: "build",
      effect: "allow",
    }),
    {
      effect: "deny",
      ruleId: "SHELL_DISK_FORMAT",
      category: "shell-safety",
      message: MESSAGES.SHELL_DISK_FORMAT,
    },
  );
  assert.deepEqual(
    evaluateShellSafety({
      action: "shell",
      resources: ["dd if=/dev/zero of=/dev/sdz bs=1M"],
    }),
    {
      effect: "deny",
      ruleId: "SHELL_RAW_DEVICE_WRITE",
      category: "shell-safety",
      message: MESSAGES.SHELL_RAW_DEVICE_WRITE,
    },
  );
});

test("evaluate denies a compound resource list when any resource matches", () => {
  assert.equal(
    evaluateShellSafety({
      action: "shell",
      resources: ["echo ok", "mkfs.ext4 /dev/sdz"],
    })?.ruleId,
    "SHELL_DISK_FORMAT",
  );
  assert.equal(
    evaluateShellSafety({
      action: "shell",
      resources: ["git status", "dd if=image of=/dev/sdz"],
    })?.ruleId,
    "SHELL_RAW_DEVICE_WRITE",
  );
  assert.equal(
    evaluateShellSafety({
      action: "shell",
      resources: ["dd if=image of=/dev/sdz", "mkfs.ext4 /dev/sdz"],
    })?.ruleId,
    "SHELL_RAW_DEVICE_WRITE",
  );
  assert.equal(
    evaluateShellSafety({
      action: "shell",
      resources: ["mkfs.ext4 /dev/sdz", "dd if=image of=/dev/sdz"],
    })?.ruleId,
    "SHELL_DISK_FORMAT",
  );
});

test("evaluate ignores non-shell actions and malformed events without mutation", () => {
  for (const action of ["bash", "edit", "external_directory", ""]) {
    const event = { action, resources: ["mkfs.ext4 /dev/sdz"] };
    const before = JSON.stringify(event);
    assert.equal(evaluateShellSafety(event), undefined);
    assert.equal(JSON.stringify(event), before);
  }

  for (const event of [
    null,
    undefined,
    "shell",
    42,
    [],
    { action: "shell" },
    { action: "shell", resources: null },
    { action: "shell", resources: "mkfs.ext4 /dev/sdz" },
    { action: "shell", resources: [] },
    { action: "shell", resources: [42, null, undefined] },
  ]) {
    const before = JSON.stringify(event);
    assert.equal(evaluateShellSafety(event), undefined);
    assert.equal(JSON.stringify(event), before);
  }

  const mixed = {
    action: "shell",
    resources: ["echo ok", 42, "mkfs.ext4 /dev/sdz"],
    agent: "build",
    effect: "ask",
  };
  const mixedBefore = JSON.stringify(mixed);
  assert.equal(evaluateShellSafety(mixed)?.ruleId, "SHELL_DISK_FORMAT");
  assert.equal(JSON.stringify(mixed), mixedBefore);
});

test("messages are constant and never leak resource text or secrets", () => {
  const first = evaluateShellSafety({
    action: "shell",
    resources: ["mkfs.ext4 /dev/sdz --token super-secret-value"],
  });
  const second = evaluateShellSafety({
    action: "shell",
    resources: ['mkfs.ext4 "/dev/other"'],
  });
  assert.equal(first?.message, MESSAGES.SHELL_DISK_FORMAT);
  assert.equal(second?.message, MESSAGES.SHELL_DISK_FORMAT);
  assert.ok(!first?.message.includes("super-secret-value"));
  assert.ok(!first?.message.includes("/dev/sdz"));
});

test("shell-safety denial is agent-independent (applies to every identity)", () => {
  const resources = ["mkfs.ext4 /dev/sdz"];
  const agents = ["dogent-planner", "dogent-executor", "build", "custom-agent", undefined, "", "bad agent"];
  for (const agent of agents) {
    const event = agent === undefined
      ? { action: "shell", resources, effect: "ask" }
      : { action: "shell", agent, resources, effect: "ask" };
    const decision = evaluateShellSafety(event);
    assert.equal(decision?.ruleId, "SHELL_DISK_FORMAT", String(agent));
    assert.equal(decision?.category, "shell-safety");
  }
});

test("classifier is deterministic and silent", () => {
  const event = { action: "shell", resources: ["dd if=x of=/dev/sdz"] };
  const original = {
    log: console.log,
    info: console.info,
    warn: console.warn,
    error: console.error,
    debug: console.debug,
  };
  const calls: unknown[][] = [];
  const capture = (...args: unknown[]) => {
    calls.push(args);
  };
  console.log = capture;
  console.info = capture;
  console.warn = capture;
  console.error = capture;
  console.debug = capture;
  try {
    const first = evaluateShellSafety(event);
    const second = evaluateShellSafety(event);
    assert.deepEqual(first, second);
    assert.deepEqual(first, {
      effect: "deny",
      ruleId: "SHELL_RAW_DEVICE_WRITE",
      category: "shell-safety",
      message: MESSAGES.SHELL_RAW_DEVICE_WRITE,
    });
  } finally {
    console.log = original.log;
    console.info = original.info;
    console.warn = original.warn;
    console.error = original.error;
    console.debug = original.debug;
  }
  assert.equal(calls.length, 0);
});
