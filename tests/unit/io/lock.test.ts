import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Diagnostic } from "../../../src/core/diagnostics.js";
import type { FsResult } from "../../../src/io/fs-safe.js";
import {
  LOCK_DIAGNOSTIC_CODES,
  LOCK_PATH,
  LOCK_STALE_AFTER_MS,
  acquireCliLock,
  breakStaleCliLock,
  inspectCliLock,
  releaseCliLock,
  type CliLockRecord,
  type LockState,
} from "../../../src/io/lock.js";

const NOW = Date.parse("2026-12-19T12:00:00.000Z");

function tempRoot(): string {
  return realpathSync(mkdtempSync(join(tmpdir(), "dogent-lock-")));
}

function expectOk<T>(result: FsResult<T>): T {
  if (!result.ok) {
    throw new Error(`expected ok, got ${result.diagnostics.map((d) => d.code).join(",")}`);
  }
  return result.value;
}

function expectCode<T>(result: FsResult<T>, code: string): void {
  if (result.ok) {
    throw new Error(`expected ${code}, got ok`);
  }
  assert.equal(result.diagnostics[0].code, code);
}

function writeRecord(root: string, record: unknown): void {
  mkdirSync(join(root, ".dogent"), { recursive: true });
  writeFileSync(join(root, LOCK_PATH), `${JSON.stringify(record)}\n`);
}

function record(overrides: Partial<CliLockRecord> = {}): CliLockRecord {
  return {
    pid: 4242,
    hostname: "host-a",
    startedAt: new Date(NOW).toISOString(),
    command: "sync",
    ...overrides,
  };
}

function inspect(
  root: string,
  options: {
    now?: number;
    alive?: (pid: number) => boolean;
    hostname?: string;
  } = {},
) {
  return inspectCliLock(root, {
    hostname: options.hostname ?? "host-a",
    now: () => options.now ?? NOW,
    isPidAlive: options.alive ?? (() => true),
  });
}

test("exposes the lock path, stale threshold and closed diagnostic codes", () => {
  assert.equal(LOCK_PATH, ".dogent/cli.lock");
  assert.equal(LOCK_STALE_AFTER_MS, 30_000);
  assert.deepEqual(LOCK_DIAGNOSTIC_CODES, [
    "LOCK_ACTIVE",
    "LOCK_STALE",
    "LOCK_FOREIGN",
    "LOCK_UNKNOWN",
    "LOCK_OWNERSHIP",
    "LOCK_IO_ERROR",
  ]);
});

test("acquire creates an exclusive lock record and release removes only its own lock", () => {
  const root = tempRoot();
  try {
    const handle = expectOk(
      acquireCliLock(root, {
        command: "sync",
        transactionId: "tx-1",
        hostname: "host-a",
        pid: 1234,
        now: () => NOW,
      }),
    );
    const raw = readFileSync(join(root, LOCK_PATH), "utf8");
    assert.equal(raw.endsWith("\n"), true);
    const parsed = JSON.parse(raw) as CliLockRecord;
    assert.deepEqual(parsed, {
      pid: 1234,
      hostname: "host-a",
      startedAt: new Date(NOW).toISOString(),
      command: "sync",
      transactionId: "tx-1",
    });
    assert.equal(handle.relativePath, LOCK_PATH);
    assert.equal(handle.pid, 1234);

    const second = acquireCliLock(root, {
      command: "check",
      hostname: "host-a",
      pid: 5678,
      now: () => NOW,
      isPidAlive: () => true,
    });
    expectCode(second, "LOCK_ACTIVE");

    expectOk(releaseCliLock(root, handle));
    assert.equal(existsSync(join(root, LOCK_PATH)), false);

    const again = expectOk(
      acquireCliLock(root, { command: "check", hostname: "host-a", pid: 5678, now: () => NOW }),
    );
    expectOk(releaseCliLock(root, again));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("release refuses to remove a lock changed by another process", () => {
  const root = tempRoot();
  try {
    const handle = expectOk(
      acquireCliLock(root, { command: "sync", hostname: "host-a", pid: 1234, now: () => NOW }),
    );
    writeRecord(root, {
      ...record({ pid: 1234, hostname: "host-a", command: "sync" }),
      pid: 9999,
    });
    expectCode(releaseCliLock(root, handle), "LOCK_OWNERSHIP");
    assert.equal(existsSync(join(root, LOCK_PATH)), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("inspect classifies missing, active, stale, foreign and unknown locks", () => {
  const root = tempRoot();
  try {
    assert.equal(expectOk(inspect(root)).state, "none");

    writeRecord(root, record());
    assert.equal(expectOk(inspect(root, { alive: () => true })).state, "active");

    const dead = record({ startedAt: new Date(NOW - LOCK_STALE_AFTER_MS + 1).toISOString() });
    writeRecord(root, dead);
    assert.equal(expectOk(inspect(root, { alive: () => false })).state, "active");

    const stale = record({ startedAt: new Date(NOW - LOCK_STALE_AFTER_MS).toISOString() });
    writeRecord(root, stale);
    const staleInfo = expectOk(inspect(root, { alive: () => false }));
    assert.equal(staleInfo.state, "stale");
    assert.equal(staleInfo.record?.pid, 4242);

    writeRecord(root, record({ hostname: "host-b" }));
    assert.equal(expectOk(inspect(root, { alive: () => false })).state, "foreign");

    writeFileSync(join(root, LOCK_PATH), "{not json");
    assert.equal(expectOk(inspect(root)).state, "unknown");

    writeRecord(root, { pid: 4242, hostname: "host-a", startedAt: "not-a-date", command: "sync" });
    assert.equal(expectOk(inspect(root)).state, "unknown");

    rmSync(join(root, LOCK_PATH));
    symlinkSync(join(root, "missing-target"), join(root, LOCK_PATH));
    assert.equal(expectOk(inspect(root)).state, "unknown");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("stale lock requires confirmed dead PID and age >= 30s and is never auto-removed", () => {
  const root = tempRoot();
  try {
    writeRecord(root, record({ startedAt: new Date(NOW - 60_000).toISOString() }));
    const acquire = acquireCliLock(root, {
      command: "check",
      hostname: "host-a",
      pid: 777,
      now: () => NOW,
      isPidAlive: (pid) => pid !== 4242,
    });
    expectCode(acquire, "LOCK_STALE");
    assert.equal(existsSync(join(root, LOCK_PATH)), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("breakStaleCliLock removes only confirmed same-host stale locks with force", () => {
  const root = tempRoot();
  try {
    const options = { hostname: "host-a", now: () => NOW, isPidAlive: () => false };
    assert.equal(expectOk(breakStaleCliLock(root, { force: true, ...options })).state, "none");

    writeRecord(root, record({ startedAt: new Date(NOW - 60_000).toISOString() }));
    expectCode(breakStaleCliLock(root, { force: false, ...options }), "LOCK_STALE");
    assert.equal(existsSync(join(root, LOCK_PATH)), true);

    const broken = expectOk(breakStaleCliLock(root, { force: true, ...options }));
    assert.equal(broken.removed, true);
    assert.equal(broken.state, "stale");
    assert.equal(existsSync(join(root, LOCK_PATH)), false);

    writeRecord(root, record({ startedAt: new Date(NOW - 60_000).toISOString() }));
    expectCode(
      breakStaleCliLock(root, { force: true, ...options, isPidAlive: () => true }),
      "LOCK_ACTIVE",
    );

    writeRecord(root, record({ hostname: "host-b", startedAt: new Date(NOW - 60_000).toISOString() }));
    expectCode(breakStaleCliLock(root, { force: true, ...options }), "LOCK_FOREIGN");

    writeFileSync(join(root, LOCK_PATH), "broken");
    expectCode(breakStaleCliLock(root, { force: true, ...options }), "LOCK_UNKNOWN");
    assert.equal(existsSync(join(root, LOCK_PATH)), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("acquire refuses symlinked lock paths and escaping .dogent directories", () => {
  const root = tempRoot();
  const outside = tempRoot();
  try {
    mkdirSync(join(root, ".dogent"));
    symlinkSync(outside, join(root, ".dogent", "cli.lock"));
    const result = acquireCliLock(root, {
      command: "sync",
      hostname: "host-a",
      pid: 1234,
      now: () => NOW,
    });
    if (result.ok) {
      throw new Error("expected failure");
    }
    const codes = result.diagnostics.map((d: Diagnostic) => d.code);
    assert.equal(codes.includes("FS_ESCAPE") || codes.includes("FS_SYMLINK"), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("inspect returns invalid root diagnostics instead of a false lock state", () => {
  const result = inspectCliLock(join(tmpdir(), "dogent-lock-missing-root-xyz"), {
    hostname: "host-a",
    now: () => NOW,
    isPidAlive: () => true,
  });
  assert.equal(result.ok, false);
});

test("lock state union remains closed", () => {
  const states: LockState[] = ["none", "active", "stale", "foreign", "unknown"];
  assert.equal(new Set(states).size, 5);
});
