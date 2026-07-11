import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Diagnostic } from "../core/diagnostics.js";

export interface ResolvedGitPackSource {
  locator: string;
  requestedRef: string;
  commit: string;
  sourceDir: string;
  cleanup: () => void;
}

interface GitResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error: string | null;
}

function diag(code: string, message: string, remediation: string, path: string | null = null): Diagnostic {
  return { code, category: "project-skills", severity: "error", message, remediation, path, line: null };
}

function runGit(args: readonly string[], cwd: string): GitResult {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    timeout: 60_000,
    maxBuffer: 2 * 1024 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    error: result.error ? result.error.message : null,
  };
}

function sanitize(text: string): string {
  // Remove URLs with possible userinfo and long noisy lines; keep a short hint.
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
    .map((l) => l.replace(/[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/\s]*@/g, "<redacted>@"))
    .map((l) => (l.length > 200 ? `${l.slice(0, 200)}…` : l));
  return lines.slice(0, 3).join(" | ");
}


function isCommitSha(ref: string): boolean {
  return /^[0-9a-f]{40}$/.test(ref) || /^[0-9a-f]{64}$/.test(ref);
}

export function resolveGitPackSource(input: {
  locator: string;
  ref: string;
}): { ok: true; value: ResolvedGitPackSource } | { ok: false; diagnostics: Diagnostic[] } {
  const locator = input.locator;
  const ref = input.ref.trim();
  if (locator.trim().length === 0) {
    return { ok: false, diagnostics: [diag("PACK_SOURCE_INVALID", "Git source locator is required.", "Pass a Git repository locator.")] };
  }
  if (ref.length === 0) {
    return { ok: false, diagnostics: [diag("PACK_GIT_REF_REQUIRED", "Git pack source requires an explicit --ref <commit-or-tag>.", "Re-run with --ref <commit-or-tag>.", null)] };
  }
  if (/[\u0000-\u001f\u007f]/.test(locator) || /[\u0000-\u001f\u007f]/.test(ref)) {
    return { ok: false, diagnostics: [diag("PACK_SOURCE_INVALID", "Git source locator/ref contains invalid control characters.", "Use a valid Git locator and ref.", null)] };
  }
  if (/[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/?#\s]*@/.test(locator)) {
    return { ok: false, diagnostics: [diag("PACK_SOURCE_INVALID", "Git locator must not embed credentials/userinfo.", "Use a credential helper or SSH agent instead of embedding credentials in the URL.", null)] };
  }

  let tempDir: string;
  try {
    tempDir = mkdtempSync(join(tmpdir(), "dogent-pack-git-"));
  } catch {
    return { ok: false, diagnostics: [diag("PACK_GIT_TEMP_FAILED", "Cannot create a temporary directory for Git pack fetch.", "Check temporary directory permissions and retry.")] };
  }
  const cleanup = (): void => {
    try { rmSync(tempDir, { recursive: true, force: true }); } catch { /* best effort */ }
  };

  const clone = runGit(["clone", "--no-checkout", "--quiet", locator, tempDir + "/repo"], tempDir);
  const repoDir = join(tempDir, "repo");
  if (clone.status !== 0) {
    cleanup();
    return { ok: false, diagnostics: [diag("PACK_GIT_FETCH_FAILED", `Cannot fetch pack source from Git.`, "Check repository access and that the locator is correct. Authentication must be provided by your Git credential helper or SSH agent.", null)] };
  }
  const checkout = runGit(["checkout", "--detach", "--force", ref], repoDir);
  if (checkout.status !== 0) {
    // try fetch tag/ref then checkout
    const fetch = runGit(["fetch", "--depth", "1", "--no-tags", "origin", ref], repoDir);
    const checkout2 = fetch.status === 0 ? runGit(["checkout", "--detach", "--force", "FETCH_HEAD"], repoDir) : checkout;
    if (checkout2.status !== 0) {
      cleanup();
      return { ok: false, diagnostics: [diag("PACK_GIT_REF_INVALID", `Cannot resolve or checkout Git ref '${ref}'.`, "Use an existing commit SHA or tag from the pack repository.", null)] };
    }
  }
  const rev = runGit(["rev-parse", "HEAD"], repoDir);
  const commit = rev.stdout.trim();
  if (rev.status !== 0 || !isCommitSha(commit)) {
    cleanup();
    return { ok: false, diagnostics: [diag("PACK_GIT_REF_INVALID", `Cannot resolve Git ref '${ref}' to an exact commit SHA.`, "Use a commit SHA or tag that resolves to a commit.", null)] };
  }

  return {
    ok: true,
    value: {
      locator,
      requestedRef: ref,
      commit,
      sourceDir: join(tempDir, "repo"),
      cleanup,
    },
  };
}
