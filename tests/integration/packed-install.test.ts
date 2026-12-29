import assert from "node:assert/strict";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const NPM = process.platform === "win32" ? "npm.cmd" : "npm";
const OK_COMMAND = `"${process.execPath}" -e "process.exit(0)"`;
const COMMAND_TIMEOUT_MS = 180_000;

interface CommandResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error: Error | undefined;
}

function tempDir(prefix: string): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

function write(root: string, relativePath: string, content: string): void {
  const absolute = join(root, relativePath);
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, content);
}

function read(root: string, relativePath: string): string {
  return readFileSync(join(root, relativePath), "utf8");
}

function bounded(text: string): string {
  return text.length <= 4000 ? text : `${text.slice(0, 2000)}\n...\n${text.slice(-2000)}`;
}

function run(
  command: string,
  args: readonly string[],
  cwd: string,
): CommandResult {
  const result: SpawnSyncReturns<string> = spawnSync(command, args, {
    cwd,
    encoding: "utf8",
    timeout: COMMAND_TIMEOUT_MS,
    maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, NO_COLOR: "1" },
  });
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    error: result.error,
  };
}

function describeCommand(
  command: string,
  args: readonly string[],
  result: CommandResult,
): string {
  return [
    `$ ${command} ${args.join(" ")}`,
    `status: ${String(result.status)}`,
    result.error ? `error: ${result.error.message}` : "",
    `stdout:\n${bounded(result.stdout)}`,
    `stderr:\n${bounded(result.stderr)}`,
  ]
    .filter((line) => line !== "")
    .join("\n");
}

interface CliResponse<T> {
  schemaVersion: number;
  command: string;
  status: string;
  exitCode: number;
  data: T;
  diagnostics: unknown[];
}

function runCliJson<T>(
  bin: string,
  cwd: string,
  args: readonly string[],
): { response: CliResponse<T> } {
  const fullArgs = [bin, ...args];
  const result = run(process.execPath, fullArgs, cwd);
  assert.equal(
    result.status,
    0,
    describeCommand(process.execPath, fullArgs, result),
  );
  assert.equal(result.stderr, "", `unexpected stderr for ${args.join(" ")}`);
  assert.ok(
    result.stdout.endsWith("\n"),
    `JSON output for ${args.join(" ")} must end with LF`,
  );
  assert.equal(
    result.stdout.trimEnd().includes("\n"),
    false,
    `JSON output for ${args.join(" ")} must be one document`,
  );
  const response = JSON.parse(result.stdout) as CliResponse<T>;
  assert.equal(response.status, "ok", JSON.stringify(response));
  assert.equal(response.exitCode, 0, JSON.stringify(response));
  assert.deepEqual(response.diagnostics, [], JSON.stringify(response));
  return { response };
}

function draftPlan(taskId: string, command: string): string {
  return [
    "# Plan",
    "",
    `Task: ${taskId}`,
    "Status: draft",
    "",
    "## Context",
    "- Packed-install end-to-end fixture.",
    "",
    "## Goal",
    "Complete the packed-install workflow.",
    "",
    "## Approach",
    "- Run the exact verification command through the installed CLI.",
    "",
    "## Acceptance Criteria",
    "- [AC-1] The task closes only after verification.",
    "",
    "## Scope",
    "- In: the fresh temporary project.",
    "- Out: unrelated projects.",
    "",
    "## Steps",
    "1. Verify.",
    "2. Close.",
    "",
    "## Verification",
    `Command: ${command}`,
    "Expected: exit code 0.",
    "Criterion checks:",
    "- AC-1: verification exits 0 before closure.",
    "",
    "## Definition of Done",
    "- The task is archived and the final stage completes.",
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

test(
  "packed tarball install completes init through final-stage completion",
  { timeout: 600_000 },
  () => {
    const workspace = tempDir("dogent-packed-install-");
    const packageJsonBefore = readFileSync(join(REPO_ROOT, "package.json"), "utf8");
    const packageLockPath = join(REPO_ROOT, "package-lock.json");
    const packageLockBefore = existsSync(packageLockPath)
      ? readFileSync(packageLockPath, "utf8")
      : null;

    try {
      const packDir = join(workspace, "pack");
      mkdirSync(packDir);

      const pack = run(
        NPM,
        ["pack", "--json", "--pack-destination", packDir],
        REPO_ROOT,
      );
      assert.equal(
        pack.status,
        0,
        describeCommand(NPM, ["pack", "--json"], pack),
      );
      const packOutput = JSON.parse(pack.stdout) as
        | Array<{ filename?: string }>
        | Record<string, { filename?: string }>;
      const packEntries = Array.isArray(packOutput)
        ? packOutput
        : Object.values(packOutput);
      assert.equal(packEntries.length, 1, "npm pack must report one tarball");
      const packedFilename = packEntries[0]?.filename;
      if (typeof packedFilename !== "string") {
        assert.fail("npm pack did not report a tarball filename");
      }
      const tarball = join(packDir, basename(packedFilename));
      assert.equal(existsSync(tarball), true, `missing tarball ${tarball}`);
      assert.match(basename(tarball), /\.tgz$/);

      const listing = run("tar", ["-tzf", tarball], workspace);
      assert.equal(
        listing.status,
        0,
        describeCommand("tar", ["-tzf", tarball], listing),
      );
      const entries = listing.stdout.split("\n").filter((line) => line !== "");
      for (const required of [
        "package/package.json",
        "package/bin/dogent.js",
        "package/dist/cli.js",
        "package/assets/templates/agents-md-block.md",
      ]) {
        assert.equal(
          entries.includes(required),
          true,
          `tarball is missing ${required}`,
        );
      }
      for (const forbidden of [
        "package/tests/",
        "package/docs/",
        "package/node_modules/",
      ]) {
        assert.equal(
          entries.some((entry) => entry.startsWith(forbidden)),
          false,
          `tarball must not contain ${forbidden}`,
        );
      }

      const toolDir = join(workspace, "tool");
      mkdirSync(toolDir);
      const installArgs = [
        "install",
        tarball,
        "--prefix",
        toolDir,
        "--ignore-scripts",
        "--no-package-lock",
        "--no-save",
        "--no-audit",
        "--no-fund",
        "--prefer-offline",
      ];
      const install = run(NPM, installArgs, toolDir);
      assert.equal(
        install.status,
        0,
        describeCommand(NPM, installArgs, install),
      );

      const installedBin = join(
        toolDir,
        "node_modules",
        "@grzegorz-karpiak",
        "dogent",
        "bin",
        "dogent.js",
      );
      assert.equal(existsSync(installedBin), true, "installed bin is missing");
      assert.equal(
        existsSync(join(toolDir, "node_modules", "@grzegorz-karpiak", "dogent", "dist", "cli.js")),
        true,
        "installed production CLI is missing",
      );
      assert.equal(
        existsSync(join(toolDir, "node_modules", "@grzegorz-karpiak", "dogent", "dist-test")),
        false,
        "packed install must not contain dist-test",
      );

      const expectedVersion = (
        JSON.parse(packageJsonBefore) as { version: string }
      ).version;
      const version = runCliJson<{ version: string }>(
        installedBin,
        toolDir,
        ["--version", "--json"],
      );
      assert.equal(version.response.data.version, expectedVersion);

      const project = join(workspace, "project");
      mkdirSync(project);
      const init = runCliJson<unknown>(installedBin, project, [
        "init",
        "--yes",
        "--json",
      ]);
      assert.equal(init.response.command, "init");
      for (const created of [
        "dogent.config.json",
        "dogent.lock.json",
        "docs/ROADMAP.md",
        "docs/BACKLOG.md",
        "AGENTS.md",
        ".gitignore",
        "opencode.jsonc",
        ".opencode/dogent/plugin/index.js",
      ]) {
        assert.equal(
          existsSync(join(project, created)),
          true,
          `init did not create ${created}`,
        );
      }

      write(
        project,
        "docs/ROADMAP.md",
        [
          "# Roadmap",
          "",
          "## M1 — Packed install milestone",
          "Status: in-progress",
          "Outcome: Prove the installed package completes the workflow.",
          "Exit criteria:",
          "- The packed installation completes the final stage.",
          "",
        ].join("\n"),
      );
      write(
        project,
        "docs/BACKLOG.md",
        [
          "# Backlog",
          "",
          "Stage: M1",
          "",
          `- [ ] [T-001] Complete the packed-install workflow | Files: docs/PLAN.md | Test: ${OK_COMMAND}`,
          "",
        ].join("\n"),
      );
      write(project, "docs/PLAN.md", draftPlan("T-001", OK_COMMAND));

      const approved = runCliJson<{ taskId: string }>(installedBin, project, [
        "plan",
        "approve",
        "T-001",
        "--yes",
        "--json",
      ]);
      assert.equal(approved.response.data.taskId, "T-001");
      assert.match(read(project, ".dogent/approvals.json"), /T-001/);

      const started = runCliJson<{ status: string }>(installedBin, project, [
        "plan",
        "start",
        "--yes",
        "--json",
      ]);
      assert.equal(started.response.data.status, "in-progress");
      assert.match(read(project, "docs/BACKLOG.md"), /- \[~\] \[T-001\]/);

      const done = runCliJson<{
        taskId: string;
        closed: boolean;
        snapshot: { unchanged: boolean };
        verification: { exitCode: number };
      }>(installedBin, project, ["task", "done", "T-001", "--yes", "--json"]);
      assert.equal(done.response.data.taskId, "T-001");
      assert.equal(done.response.data.closed, true);
      assert.equal(done.response.data.snapshot.unchanged, true);
      assert.equal(done.response.data.verification.exitCode, 0);
      assert.equal(existsSync(join(project, "docs/PLAN.md")), false);
      assert.match(read(project, "docs/plans/T-001.md"), /Status: done/);
      assert.match(read(project, "docs/BACKLOG.md"), /- \[x\] \[T-001\]/);

      const next = runCliJson<{
        projectCompleted: boolean;
        toStage: string | null;
      }>(installedBin, project, ["stage", "next", "--yes", "--json"]);
      assert.equal(next.response.data.projectCompleted, true);
      assert.equal(next.response.data.toStage, null);
      assert.match(read(project, "docs/ROADMAP.md"), /Status: done/);
      assert.equal(read(project, "docs/BACKLOG.md"), "# Backlog\n\nStage: complete\n");

      const check = runCliJson<{
        frozen: boolean;
        packageVersion: { matches: boolean };
        managedArtifacts: { missing: number; modified: number };
      }>(installedBin, project, ["check", "--json"]);
      assert.equal(check.response.data.frozen, false);
      assert.equal(check.response.data.packageVersion.matches, true);
      assert.equal(check.response.data.managedArtifacts.missing, 0);
      assert.equal(check.response.data.managedArtifacts.modified, 0);

      assert.equal(
        readFileSync(join(REPO_ROOT, "package.json"), "utf8"),
        packageJsonBefore,
        "packed-install test must not modify package.json",
      );
      if (packageLockBefore !== null) {
        assert.equal(
          readFileSync(packageLockPath, "utf8"),
          packageLockBefore,
          "packed-install test must not modify package-lock.json",
        );
      }
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  },
);
