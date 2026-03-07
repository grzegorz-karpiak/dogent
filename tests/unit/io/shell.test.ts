import assert from "node:assert/strict";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import {
  DEFAULT_MAX_OUTPUT_BYTES,
  runShellCommand,
} from "../../../src/io/shell.js";

const NODE = `"${process.execPath}"`;

function run(command: string, overrides: Partial<Parameters<typeof runShellCommand>[0]> = {}) {
  return runShellCommand({
    command,
    cwd: process.cwd(),
    timeoutMs: 5_000,
    ...overrides,
  });
}

test("captures the exact command, cwd, both streams and a zero exit", async () => {
  const result = await run(`${NODE} -e "process.stdout.write('out'); process.stderr.write('err')"`, {
    cwd: process.cwd(),
  });
  assert.equal(result.exitCode, 0);
  assert.equal(result.signal, null);
  assert.equal(result.stdout, "out");
  assert.equal(result.stderr, "err");
  assert.equal(result.timedOut, false);
  assert.equal(result.terminationConfirmed, null);
  assert.equal(result.spawnError, null);
  assert.equal(result.command, `${NODE} -e "process.stdout.write('out'); process.stderr.write('err')"`);
  assert.equal(result.cwd, process.cwd());
});

test("reports a non-zero child exit code", async () => {
  const result = await run("exit 3");
  assert.equal(result.exitCode, 3);
  assert.equal(result.signal, null);
  assert.equal(result.timedOut, false);
});

test("reports the terminating signal", async () => {
  const result = await run("kill -TERM $$");
  assert.equal(result.exitCode, null);
  assert.equal(result.signal, "SIGTERM");
});

test("retains at most the cap per stream and keeps draining", async () => {
  const result = await run(
    `${NODE} -e "process.stdout.write('a'.repeat(64)); process.stderr.write('b'.repeat(64))"`,
    { maxOutputBytes: 8 },
  );
  assert.equal(result.stdout.length, 8);
  assert.equal(result.stderr.length, 8);
  assert.equal(result.outputTruncated, true);
  assert.equal(DEFAULT_MAX_OUTPUT_BYTES, 1024 * 1024);
});

test("decodes invalid UTF-8 with replacement characters", async () => {
  const result = await run(`${NODE} -e "process.stdout.write(Buffer.from([0xff, 0xfe]))"`);
  assert.equal(result.stdout, "\uFFFD\uFFFD");
});

test("reports a spawn failure without a running child", async () => {
  const result = await run("echo should-not-run", {
    cwd: join(tmpdir(), "dogent-shell-missing-dir-12345"),
  });
  assert.notEqual(result.spawnError, null);
  assert.equal(result.exitCode, null);
});

test("times out, terminates the process tree and confirms termination", async () => {
  const started = Date.now();
  const result = await run("exec sleep 5", {
    timeoutMs: 100,
    signalGraceMs: 200,
  });
  assert.equal(result.timedOut, true);
  assert.equal(result.terminationConfirmed, true);
  assert.ok(Date.now() - started < 3_000);
});

test("reports unconfirmed termination when the OS never confirms the kill", async () => {
  let pid: number | null = null;
  const result = await run("exec sleep 0.6", {
    timeoutMs: 50,
    signalGraceMs: 60,
    onSpawn: (spawned) => {
      pid = spawned;
    },
    terminate: () => true,
  });
  try {
    assert.equal(result.timedOut, true);
    assert.equal(result.terminationConfirmed, false);
  } finally {
    if (pid !== null) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // already gone
      }
    }
  }
});

test("selects the Windows termination branch through the platform hook", async () => {
  const calls: Array<{ signal: NodeJS.Signals; platform: NodeJS.Platform }> = [];
  const result = await run("exec sleep 5", {
    platform: "win32",
    timeoutMs: 50,
    signalGraceMs: 500,
    terminate: (child, signal, platform) => {
      calls.push({ signal, platform });
      child.kill(signal);
      return true;
    },
  });
  assert.equal(result.timedOut, true);
  assert.equal(result.terminationConfirmed, true);
  assert.deepEqual(calls[0], { signal: "SIGTERM", platform: "win32" });
});

test("emits elapsed-time progress only when a callback is supplied", async () => {
  const elapsed: number[] = [];
  const withProgress = await run("exec sleep 0.15", {
    onProgress: (ms) => elapsed.push(ms),
    progressIntervalMs: 10,
  });
  assert.equal(withProgress.exitCode, 0);
  assert.ok(elapsed.length >= 2);

  const withoutProgress = await run("exec sleep 0.05");
  assert.equal(withoutProgress.exitCode, 0);
});
