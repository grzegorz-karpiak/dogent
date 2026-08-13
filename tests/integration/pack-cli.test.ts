import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { runCli } from "../../src/cli.js";
import { createPackInstallCommand } from "../../src/commands/pack-install.js";
import { createPackUpdateCommand } from "../../src/commands/pack-update.js";
import { createPackUninstallCommand } from "../../src/commands/pack-uninstall.js";
import { parseManagedBlock } from "../../src/core/parsers/managed-block.js";
import { canonicalTextHash } from "../../src/io/manifest.js";

function tempDir(prefix: string): string { return realpathSync(mkdtempSync(join(tmpdir(), prefix))); }
function write(path: string, content: string): void { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, content); }
function git(cwd: string, args: string[]): string {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr || r.stdout);
  return (r.stdout || "").trim();
}

function writeInstalledProject(root: string): void {
  let fixturePath = new URL("../../../tests/fixtures/parity/cases.json", import.meta.url);
  try { readFileSync(fixturePath); } catch { fixturePath = new URL("../fixtures/parity/cases.json", import.meta.url); }
  // biome-ignore lint/suspicious/noExplicitAny: test fixture shape
  const fixture = JSON.parse(readFileSync(fixturePath, "utf8")) as { cases: Array<{ name: string; input: any }> };
  const found = fixture.cases.find((c) => c.name === "valid-full-installation");
  if (!found) throw new Error("missing fixture");
  const input = found.input;
  mkdirSync(join(root, "docs"), { recursive: true });
  writeFileSync(join(root, "dogent.config.json"), input.config);
  writeFileSync(join(root, "docs/ROADMAP.md"), input.roadmap);
  writeFileSync(join(root, "docs/BACKLOG.md"), input.backlog);
  writeFileSync(join(root, "AGENTS.md"), input.managedBlocks.agentsMd);
  writeFileSync(join(root, ".gitignore"), input.managedBlocks.gitignore);
  if (input.opencodeConfig) writeFileSync(join(root, "opencode.jsonc"), input.opencodeConfig);
  if (input.activePlan) writeFileSync(join(root, "docs/PLAN.md"), input.activePlan);
  if (input.approvals) { mkdirSync(join(root, ".dogent"), { recursive: true }); writeFileSync(join(root, ".dogent/approvals.json"), input.approvals); }
  const lock = JSON.parse(input.lock);
  for (const block of lock.managedBlocks) {
    const id = block.id === "dogent" ? "dogent" : "dogent-gitignore";
    const content = id === "dogent" ? input.managedBlocks.agentsMd : input.managedBlocks.gitignore;
    const parsed = parseManagedBlock(content, { id, required: true });
    if (parsed.block === null) throw new Error("invalid block");
    const hashed = canonicalTextHash(parsed.block.block);
    if (!hashed.ok) throw new Error("invalid hash");
    block.sha256 = hashed.sha256;
  }
  writeFileSync(join(root, "dogent.lock.json"), `${JSON.stringify(lock, null, 2)}\n`);
}

function makeLocalPack(root: string, version = "0.1.0", body = "Use for API design."): string {
  const pack = join(root, `backend-pack-${version}`);
  write(join(pack, "dogent-pack.json"), `${JSON.stringify({ manifestVersion: 1, id: "backend", version, skills: [{ name: "api-design", path: "skills/api-design/SKILL.md" }] }, null, 2)}\n`);
  write(join(pack, "skills/api-design/SKILL.md"), `---\nname: backend-api-design\ndescription: Designs backend APIs.\n---\n\n## When to use\n${body}\n`);
  return pack;
}

function makeRepo(repoRoot: string): void {
  mkdirSync(repoRoot, { recursive: true });
  git(repoRoot, ["init"]);
  git(repoRoot, ["config", "user.email", "test@example.com"]);
  git(repoRoot, ["config", "user.name", "Test"]);
  write(join(repoRoot, "dogent-pack.json"), `${JSON.stringify({ manifestVersion: 1, id: "backend", version: "0.1.0", skills: [{ name: "api-design", path: "skills/api-design/SKILL.md" }] }, null, 2)}\n`);
  write(join(repoRoot, "skills/api-design/SKILL.md"), "---\nname: backend-api-design\ndescription: Designs backend APIs.\n---\n\n## When to use\nUse for API design.\n");
  git(repoRoot, ["add", "."]);
  git(repoRoot, ["commit", "-m", "init"]);
  git(repoRoot, ["tag", "v1"]);
}

function writeActiveLock(root: string): string {
  const lockPath = join(root, ".dogent/cli.lock");
  mkdirSync(dirname(lockPath), { recursive: true });
  writeFileSync(lockPath, `${JSON.stringify({ pid: process.pid, hostname: hostname(), startedAt: new Date().toISOString(), command: "other" })}\n`);
  return lockPath;
}

test("pack cli JSON success/refusal/usage/lock/unavailable-source conformance", async () => {
  const root = tempDir("dogent-pack-cli-");
  const sourceRoot = tempDir("dogent-pack-cli-src-");
  try {
    writeInstalledProject(root);
    const source = makeLocalPack(sourceRoot, "0.1.0", "v1 body");
    const source2 = makeLocalPack(sourceRoot, "0.2.0", "v2 body");

    // install usage
    const installUsage = await runCli(["pack", "install", "--json"], { cwd: root, registry: [createPackInstallCommand()], stdout: () => {}, stderr: () => {} });
    assert.equal(installUsage.exitCode, 2);
    assert.equal(installUsage.response.status, "error");

    // install refusal (no --yes in json)
    const installRefusal = await runCli(["pack", "install", source, "--json"], { cwd: root, registry: [createPackInstallCommand()], stdout: () => {}, stderr: () => {} });
    assert.equal(installRefusal.exitCode, 1);
    assert.equal(installRefusal.response.status, "blocked");
    assert.ok(installRefusal.response.diagnostics.some((d) => d.code === "PACK_INSTALL_CONFIRMATION_REQUIRED"));

    // install success
    const installOk = await runCli(["pack", "install", source, "--yes", "--json"], { cwd: root, registry: [createPackInstallCommand()], stdout: () => {}, stderr: () => {} });
    assert.equal(installOk.exitCode, 0);
    assert.equal(installOk.response.status, "ok");
    assert.equal(installOk.response.command, "pack install");

    // update success
    const updateOk = await runCli(["pack", "update", "backend", source2, "--yes", "--json"], { cwd: root, registry: [createPackUpdateCommand()], stdout: () => {}, stderr: () => {} });
    assert.equal(updateOk.exitCode, 0);
    assert.equal(updateOk.response.status, "ok");
    assert.equal(updateOk.response.command, "pack update");

    // update refusal
    const updateRefusal = await runCli(["pack", "update", "backend", source, "--json"], { cwd: root, registry: [createPackUpdateCommand()], stdout: () => {}, stderr: () => {} });
    assert.equal(updateRefusal.exitCode, 1);
    assert.equal(updateRefusal.response.status, "blocked");

    // uninstall refusal
    const uninstallRefusal = await runCli(["pack", "uninstall", "backend", "--json"], { cwd: root, registry: [createPackUninstallCommand()], stdout: () => {}, stderr: () => {} });
    assert.equal(uninstallRefusal.exitCode, 1);
    assert.equal(uninstallRefusal.response.status, "blocked");

    // lock contention
    const lockPath = writeActiveLock(root);
    const locked = await runCli(["pack", "uninstall", "backend", "--yes", "--json"], { cwd: root, registry: [createPackUninstallCommand()], stdout: () => {}, stderr: () => {} });
    assert.equal(locked.exitCode, 2);
    assert.equal(locked.response.status, "error");
    assert.ok(locked.response.diagnostics.some((d) => d.code === "LOCK_ACTIVE"));
    rmSync(lockPath, { force: true });

    // uninstall success
    const uninstallOk = await runCli(["pack", "uninstall", "backend", "--yes", "--json"], { cwd: root, registry: [createPackUninstallCommand()], stdout: () => {}, stderr: () => {} });
    assert.equal(uninstallOk.exitCode, 0);
    assert.equal(uninstallOk.response.status, "ok");
    assert.equal(uninstallOk.response.command, "pack uninstall");
    const lockAfterUninstall = readFileSync(join(root, "dogent.pack-lock.json"), "utf8");

    // unavailable source (bad ref) - no partial writes / no lock mutation
    const repo = join(sourceRoot, "repo");
    makeRepo(repo);
    const bad = await runCli(["pack", "install", repo, "--ref", "missing", "--yes", "--json"], { cwd: root, registry: [createPackInstallCommand()], stdout: () => {}, stderr: () => {} });
    assert.equal(bad.exitCode, 1);
    assert.equal(bad.response.status, "blocked");
    assert.equal(readFileSync(join(root, "dogent.pack-lock.json"), "utf8"), lockAfterUninstall);
    assert.equal(existsSync(join(root, ".opencode/skills/backend-api-design/SKILL.md")), false);

    // help includes pack commands
    let out = "";
    const help = await runCli(["--help"], { cwd: root, stdout: (t) => { out += t; }, stderr: () => {} });
    assert.equal(help.exitCode, 0);
    assert.match(out, /pack install <source> \[--ref <commit-or-tag>\]/);
    assert.match(out, /pack update <pack-id> <source> \[--ref <commit-or-tag>\]/);
    assert.match(out, /pack uninstall <pack-id>/);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(sourceRoot, { recursive: true, force: true });
  }
});
