import { spawn, type ChildProcess } from "node:child_process";

/** Retained bytes per stream in the final verification report (spec §9.12). */
export const DEFAULT_MAX_OUTPUT_BYTES = 1024 * 1024;

/** Grace period between the termination signal and the forced kill. */
export const DEFAULT_SIGNAL_GRACE_MS = 2_000;

export type TerminateProcessTree = (
  child: ChildProcess,
  signal: NodeJS.Signals,
  platform: NodeJS.Platform,
) => boolean;

export interface ShellCommandOptions {
  command: string;
  cwd: string;
  timeoutMs: number;
  maxOutputBytes?: number;
  env?: NodeJS.ProcessEnv;
  /** Injectable for tests; defaults to `process.platform`. */
  platform?: NodeJS.Platform;
  signalGraceMs?: number;
  /** Called once after spawn with the child PID, when the platform exposes it. */
  onSpawn?: (pid: number | null) => void;
  /**
   * Elapsed-time progress for text mode only. JSON mode passes nothing, so no
   * progress can leak into machine-readable output.
   */
  onProgress?: (elapsedMs: number) => void;
  progressIntervalMs?: number;
  /** Test seam replacing the platform process-tree termination. */
  terminate?: TerminateProcessTree;
}

export interface ShellCommandResult {
  command: string;
  cwd: string;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  terminationConfirmed: boolean | null;
  stdout: string;
  stderr: string;
  outputTruncated: boolean;
  spawnError: string | null;
}

function decodeLossy(bytes: Buffer): string {
  return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
}

function defaultTerminate(
  child: ChildProcess,
  signal: NodeJS.Signals,
  platform: NodeJS.Platform,
): boolean {
  const pid = child.pid;
  if (pid === undefined) return false;
  if (platform === "win32") {
    // Windows has no POSIX process groups; taskkill /T is the platform
    // tree-termination primitive and /F is required to end the shell child.
    try {
      spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
      return true;
    } catch {
      return false;
    }
  }
  try {
    process.kill(-pid, signal);
    return true;
  } catch {
    try {
      child.kill(signal);
      return true;
    } catch {
      return false;
    }
  }
}

interface StreamCapture {
  chunks: Buffer[];
  length: number;
  truncated: boolean;
}

function capture(captureState: StreamCapture, chunk: Buffer, limit: number): void {
  if (captureState.length >= limit) {
    captureState.truncated = true;
    return;
  }
  const room = limit - captureState.length;
  if (chunk.length > room) {
    captureState.chunks.push(chunk.subarray(0, room));
    captureState.length = limit;
    captureState.truncated = true;
    return;
  }
  captureState.chunks.push(chunk);
  captureState.length += chunk.length;
}

/**
 * Runs the exact approved verification command through the platform shell
 * (spec §9.12): no second parser, both streams drained, per-stream retention
 * capped, UTF-8 decoded with replacement, timeout with process-tree
 * termination and an honest `terminationConfirmed` report.
 */
export function runShellCommand(
  options: ShellCommandOptions,
): Promise<ShellCommandResult> {
  const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  const platform = options.platform ?? process.platform;
  const graceMs = options.signalGraceMs ?? DEFAULT_SIGNAL_GRACE_MS;
  const terminate = options.terminate ?? defaultTerminate;

  return new Promise<ShellCommandResult>((resolvePromise) => {
    const stdout: StreamCapture = { chunks: [], length: 0, truncated: false };
    const stderr: StreamCapture = { chunks: [], length: 0, truncated: false };
    let child: ChildProcess;
    let settled = false;
    let timedOut = false;
    let terminationConfirmed: boolean | null = null;
    let exitCode: number | null = null;
    let exitSignal: NodeJS.Signals | null = null;
    let spawnError: string | null = null;
    const startedAt = Date.now();
    let timeoutTimer: NodeJS.Timeout | null = null;
    let progressTimer: NodeJS.Timeout | null = null;
    let killTimer: NodeJS.Timeout | null = null;
    let confirmTimer: NodeJS.Timeout | null = null;

    const clearTimers = (): void => {
      if (timeoutTimer !== null) clearTimeout(timeoutTimer);
      if (progressTimer !== null) clearInterval(progressTimer);
      if (killTimer !== null) clearTimeout(killTimer);
      if (confirmTimer !== null) clearTimeout(confirmTimer);
    };

    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimers();
      resolvePromise({
        command: options.command,
        cwd: options.cwd,
        exitCode,
        signal: exitSignal,
        timedOut,
        terminationConfirmed: timedOut ? terminationConfirmed : null,
        stdout: decodeLossy(Buffer.concat(stdout.chunks)),
        stderr: decodeLossy(Buffer.concat(stderr.chunks)),
        outputTruncated: stdout.truncated || stderr.truncated,
        spawnError,
      });
    };

    try {
      child = spawn(options.command, {
        shell: true,
        cwd: options.cwd,
        env: options.env ?? process.env,
        detached: platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (error) {
      spawnError = error instanceof Error ? error.message : String(error);
      finish();
      return;
    }

    options.onSpawn?.(child.pid ?? null);

    child.stdout?.on("data", (chunk: Buffer) => {
      capture(stdout, chunk, maxOutputBytes);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      capture(stderr, chunk, maxOutputBytes);
    });
    child.on("error", (error: Error) => {
      spawnError = error.message;
      // A failed spawn has no running process to wait for; `close` is not
      // guaranteed on every platform, so settle here. Later kill errors keep
      // the running child's lifecycle intact.
      if (child.pid === undefined) finish();
    });
    child.on("exit", (code, signal) => {
      exitCode = code;
      exitSignal = signal;
      if (timedOut && terminationConfirmed === null) {
        terminationConfirmed = true;
      }
    });
    child.on("close", (code, signal) => {
      if (exitCode === null && exitSignal === null) {
        exitCode = code;
        exitSignal = signal;
      }
      if (timedOut && terminationConfirmed === null) {
        terminationConfirmed = true;
      }
      finish();
    });

    if (options.onProgress !== undefined) {
      progressTimer = setInterval(() => {
        options.onProgress?.(Date.now() - startedAt);
      }, options.progressIntervalMs ?? 1_000);
      progressTimer.unref();
    }

    timeoutTimer = setTimeout(() => {
      timedOut = true;
      if (!terminate(child, "SIGTERM", platform)) {
        terminationConfirmed = false;
        return;
      }
      killTimer = setTimeout(() => {
        terminate(child, "SIGKILL", platform);
        confirmTimer = setTimeout(() => {
          // The OS never confirmed the child stopped within the bounded wait.
          terminationConfirmed = false;
          finish();
        }, graceMs);
        confirmTimer.unref();
      }, graceMs);
      killTimer.unref();
    }, options.timeoutMs);
    timeoutTimer.unref();
  });
}
