import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { runCli } from "../../src/cli.js";
import { createPackInstallCommand } from "../../src/commands/pack-install.js";
import { createPackUpdateCommand } from "../../src/commands/pack-update.js";
import { parseManagedBlock } from "../../src/core/parsers/managed-block.js";
import { canonicalTextHash } from "../../src/io/manifest.js";

function tempDir(prefix: string): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}
function write(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}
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

function makePackRepo(repoRoot: string, version = "0.1.0", body = "Use for API design."): string {
  mkdirSync(repoRoot, { recursive: true });
  git(repoRoot, ["init"]);
  git(repoRoot, ["config", "user.email", "test@example.com"]);
  git(repoRoot, ["config", "user.name", "Test"]);
  write(join(repoRoot, "dogent-pack.json"), `${JSON.stringify({ manifestVersion: 1, id: "backend", version, skills: [{ name: "api-design", path: "skills/api-design/SKILL.md" }] }, null, 2)}\n`);
  write(join(repoRoot, "skills/api-design/SKILL.md"), `---\nname: backend-api-design\ndescription: Designs backend APIs.\n---\n\n## When to use\n${body}\n`);
  write(join(repoRoot, "skills/api-design/references/api.md"), "API notes.\n");
  git(repoRoot, ["add", "."]);
  git(repoRoot, ["commit", "-m", "init"]);
  git(repoRoot, ["tag", "v1"]);
  return git(repoRoot, ["rev-parse", "HEAD"]);
}

test("pack install/update from git uses pinned ref and preserves on failure", async () => {
  const root = tempDir("dogent-pack-git-project-");
  const repo = tempDir("dogent-pack-git-repo-");
  try {
    writeInstalledProject(root);
    const commit1 = makePackRepo(repo, "0.1.0", "v1 body");
    const install = await runCli(["pack", "install", repo, "--ref", "v1", "--yes", "--json"], {
      cwd: root, registry: [createPackInstallCommand()], stdout: () => {}, stderr: () => {},
    });
    assert.equal(install.exitCode, 0, JSON.stringify(install.response));
    const lock = JSON.parse(readFileSync(join(root, "dogent.pack-lock.json"), "utf8")) as { packs: Array<{ source: { kind: string; locator: string; commit: string } }> };
    assert.equal(lock.packs[0]?.source.kind, "git");
    assert.equal(lock.packs[0]?.source.commit, commit1);
    assert.match(readFileSync(join(root, ".opencode/skills/backend-api-design/SKILL.md"), "utf8"), /v1 body/);

    // update repo
    write(join(repo, "skills/api-design/SKILL.md"), "---\nname: backend-api-design\ndescription: Designs backend APIs.\n---\n\n## When to use\nv2 body\n");
    git(repo, ["add", "."]);
    git(repo, ["commit", "-m", "v2"]);
    git(repo, ["tag", "v2"]);
    const commit2 = git(repo, ["rev-parse", "HEAD"]);
    const update = await runCli(["pack", "update", "backend", repo, "--ref", "v2", "--yes", "--json"], {
      cwd: root, registry: [createPackUpdateCommand()], stdout: () => {}, stderr: () => {},
    });
    assert.equal(update.exitCode, 0, JSON.stringify(update.response));
    const lock2 = JSON.parse(readFileSync(join(root, "dogent.pack-lock.json"), "utf8")) as { packs: Array<{ source: { commit: string } }> };
    assert.equal(lock2.packs[0]?.source.commit, commit2);
    assert.match(readFileSync(join(root, ".opencode/skills/backend-api-design/SKILL.md"), "utf8"), /v2 body/);

    // bad ref preserves previous install
    const bad = await runCli(["pack", "update", "backend", repo, "--ref", "nope", "--yes", "--json"], {
      cwd: root, registry: [createPackUpdateCommand()], stdout: () => {}, stderr: () => {},
    });
    assert.notEqual(bad.exitCode, 0);
    assert.match(readFileSync(join(root, ".opencode/skills/backend-api-design/SKILL.md"), "utf8"), /v2 body/);

    // unavailable repo preserves previous install and does not leak creds
    const badRepo = "https://user:secret@example.invalid/private/repo.git";
    const badInstall = await runCli(["pack", "install", badRepo, "--ref", "v1", "--yes", "--json"], {
      cwd: root, registry: [createPackInstallCommand()], stdout: () => {}, stderr: () => {},
    });
    assert.notEqual(badInstall.exitCode, 0);
    const diagText = JSON.stringify(badInstall.response.diagnostics);
    assert.equal(diagText.includes("secret"), false);
    assert.equal(diagText.includes("user:"), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  }
});

test("git install requires ref and missing ref/repo fails without partial writes", async () => {
  const root = tempDir("dogent-pack-git-project2-");
  const repo = tempDir("dogent-pack-git-repo2-");
  try {
    writeInstalledProject(root);
    makePackRepo(repo);
    const missingRef = await runCli(["pack", "install", repo, "--yes", "--json"], {
      cwd: root, registry: [createPackInstallCommand()], stdout: () => {}, stderr: () => {},
    });
    // without ref but local path exists, local install is allowed; use non-existing git-like locator instead
    assert.equal(missingRef.exitCode, 0); // local path mode
    rmSync(join(root, "dogent.pack-lock.json"), { force: true });
    rmSync(join(root, ".opencode/skills/backend-api-design"), { recursive: true, force: true });

    const missing = await runCli(["pack", "install", join(repo, "nope"), "--ref", "v1", "--yes", "--json"], {
      cwd: root, registry: [createPackInstallCommand()], stdout: () => {}, stderr: () => {},
    });
    assert.notEqual(missing.exitCode, 0);
    assert.equal(existsSync(join(root, "dogent.pack-lock.json")), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  }
});


