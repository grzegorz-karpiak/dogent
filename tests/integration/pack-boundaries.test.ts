import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { runCli } from "../../src/cli.js";
import { createPackInstallCommand } from "../../src/commands/pack-install.js";
import { createCheckCommand } from "../../src/commands/check.js";
import { parseManagedBlock } from "../../src/core/parsers/managed-block.js";
import { canonicalTextHash } from "../../src/io/manifest.js";
import { buildProtectedPathSet, classifyProtectedPath } from "../../src/guard/protected-paths.js";

function tempDir(prefix: string): string { return realpathSync(mkdtempSync(join(tmpdir(), prefix))); }
function write(path: string, content: string): void { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, content); }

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

function makePack(root: string, packId = "backend", skillName = "api-design"): string {
  const pack = join(root, `${packId}-pack`);
  write(join(pack, "dogent-pack.json"), `${JSON.stringify({ manifestVersion: 1, id: packId, version: "0.1.0", skills: [{ name: skillName, path: `skills/${skillName}/SKILL.md` }] }, null, 2)}\n`);
  write(join(pack, `skills/${skillName}/SKILL.md`), `---\nname: ${packId}-${skillName}\ndescription: Pack skill.\n---\n\n## When to use\nUse it.\n`);
  return pack;
}

test("pack boundaries: project skills preserved, core untouched, namespaced/discoverable, v1 no-pack ok", async () => {
  const root = tempDir("dogent-pack-boundaries-");
  const src = tempDir("dogent-pack-boundaries-src-");
  try {
    writeInstalledProject(root);

    // v1/no-pack baseline
    const before = await runCli(["check", "--json"], { cwd: root, registry: [createCheckCommand()], stdout: () => {}, stderr: () => {} });
    assert.equal(before.exitCode, 0, JSON.stringify(before.response?.diagnostics));

    // Project Skill (user-owned) must not be adopted/overwritten
    const projectSkillPath = join(root, ".opencode/skills/my-skill/SKILL.md");
    const projectSkill = "---\nname: my-skill\ndescription: User skill.\n---\n\n## When to use\nUser-owned.\n";
    write(projectSkillPath, projectSkill);

    const coreBefore = {
      agents: readFileSync(join(root, "AGENTS.md"), "utf8"),
      gitignore: readFileSync(join(root, ".gitignore"), "utf8"),
      config: readFileSync(join(root, "dogent.config.json"), "utf8"),
      lock: readFileSync(join(root, "dogent.lock.json"), "utf8"),
      opencode: readFileSync(join(root, "opencode.jsonc"), "utf8"),
    };

    const pack = makePack(src, "backend", "api-design");
    const install = await runCli(["pack", "install", pack, "--yes", "--json"], { cwd: root, registry: [createPackInstallCommand()], stdout: () => {}, stderr: () => {} });
    assert.equal(install.exitCode, 0, JSON.stringify(install.response?.diagnostics));

    // namespaced + discoverable
    assert.equal(existsSync(join(root, ".opencode/skills/backend-api-design/SKILL.md")), true);
    const check = await runCli(["check", "--json"], { cwd: root, registry: [createCheckCommand()], stdout: () => {}, stderr: () => {} });
    assert.equal(check.exitCode, 0, JSON.stringify(check.response?.diagnostics));

    // project skill preserved byte-for-byte
    assert.equal(readFileSync(projectSkillPath, "utf8"), projectSkill);

    // core files untouched
    assert.equal(readFileSync(join(root, "AGENTS.md"), "utf8"), coreBefore.agents);
    assert.equal(readFileSync(join(root, ".gitignore"), "utf8"), coreBefore.gitignore);
    assert.equal(readFileSync(join(root, "dogent.config.json"), "utf8"), coreBefore.config);
    assert.equal(readFileSync(join(root, "dogent.lock.json"), "utf8"), coreBefore.lock);
    assert.equal(readFileSync(join(root, "opencode.jsonc"), "utf8"), coreBefore.opencode);

    // collision with existing Project Skill is refused and does not overwrite
    const colliding = makePack(join(src, "c"), "my", "skill"); // would install as my-skill
    const collision = await runCli(["pack", "install", colliding, "--yes", "--json"], { cwd: root, registry: [createPackInstallCommand()], stdout: () => {}, stderr: () => {} });
    assert.notEqual(collision.exitCode, 0);
    assert.equal(readFileSync(projectSkillPath, "utf8"), projectSkill);
    assert.equal(existsSync(join(root, ".opencode/skills/my-skill/references")), false);

    // pack lock is protected path
    const pset = buildProtectedPathSet(null);
    const packLockClass = classifyProtectedPath("dogent.pack-lock.json", pset);
    assert.equal(packLockClass.denied, true);

    // D-39: user-owned surfaces are not universally protected by the guard set.
    assert.equal(classifyProtectedPath("AGENTS.md", pset).denied, false);
    assert.equal(classifyProtectedPath(".gitignore", pset).denied, false);
    assert.equal(classifyProtectedPath(".opencode/skills/my-skill/SKILL.md", pset).denied, false);

    // Pack-managed skills remain protected when the pack lock is known.
    const packLock = JSON.parse(readFileSync(join(root, "dogent.pack-lock.json"), "utf8"));
    const psetWithPack = buildProtectedPathSet(null, packLock);
    assert.equal(classifyProtectedPath(".opencode/skills/backend-api-design/SKILL.md", psetWithPack).denied, true);
    assert.equal(classifyProtectedPath(".opencode/skills/backend-api-design", psetWithPack).denied, true);
    // Unowned project skill remains unprotected even when a pack-managed skill exists.
    assert.equal(classifyProtectedPath(".opencode/skills/my-skill/SKILL.md", psetWithPack).denied, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(src, { recursive: true, force: true });
  }
});
