import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { runCli } from "../../src/cli.js";
import { createPackInstallCommand } from "../../src/commands/pack-install.js";
import { createPackUpdateCommand } from "../../src/commands/pack-update.js";
import { createPackUninstallCommand } from "../../src/commands/pack-uninstall.js";
import { createCheckCommand } from "../../src/commands/check.js";
import { parseManagedBlock } from "../../src/core/parsers/managed-block.js";
import { canonicalTextHash } from "../../src/io/manifest.js";

const AGENTS_BLOCK = [
  "<!-- dogent:begin -->",
  "## Dōgent",
  "<!-- dogent:end -->",
  "",
].join("\n");
const GITIGNORE_BLOCK = [
  "# dogent:begin",
  "/.dogent/backups/",
  "/.dogent/transactions/",
  "/.dogent/cli.lock",
  "/.dogent/audit.log",
  "# dogent:end",
  "",
].join("\n");

function tempDir(prefix: string): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

function write(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

function writeInstalledProject(root: string): void {
  let fixturePath = new URL("../../../tests/fixtures/parity/cases.json", import.meta.url);
  try { readFileSync(fixturePath); } catch { fixturePath = new URL("../fixtures/parity/cases.json", import.meta.url); }
  const fixture = JSON.parse(readFileSync(fixturePath, "utf8")) as {
    cases: Array<{
      name: string;
      input: {
        config: string;
        lock: string;
        roadmap: string;
        backlog: string;
        activePlan?: string | null;
        approvals?: string | null;
        managedBlocks?: { agentsMd?: string | null; gitignore?: string | null };
        opencodeConfig?: string | null;
      };
    }>;
  };
  const parityCase = fixture.cases.find((item) => item.name === "valid-full-installation");
  if (!parityCase) throw new Error("missing parity fixture");
  const input = parityCase.input;
  mkdirSync(join(root, "docs"), { recursive: true });
  writeFileSync(join(root, "dogent.config.json"), input.config);
  writeFileSync(join(root, "docs/ROADMAP.md"), input.roadmap);
  writeFileSync(join(root, "docs/BACKLOG.md"), input.backlog);
  writeFileSync(join(root, "AGENTS.md"), input.managedBlocks?.agentsMd ?? AGENTS_BLOCK);
  writeFileSync(join(root, ".gitignore"), input.managedBlocks?.gitignore ?? GITIGNORE_BLOCK);
  if (typeof input.opencodeConfig === "string") {
    writeFileSync(join(root, "opencode.jsonc"), input.opencodeConfig);
  }
  if (typeof input.activePlan === "string") writeFileSync(join(root, "docs/PLAN.md"), input.activePlan);
  if (typeof input.approvals === "string") {
    mkdirSync(join(root, ".dogent"), { recursive: true });
    writeFileSync(join(root, ".dogent/approvals.json"), input.approvals);
  }
  const lock = JSON.parse(input.lock) as {
    managedBlocks: Array<{ id: string; sha256: string }>;
  };
  for (const block of lock.managedBlocks) {
    const id = block.id === "dogent" ? "dogent" : "dogent-gitignore";
    const content = id === "dogent" ? (input.managedBlocks?.agentsMd ?? AGENTS_BLOCK) : (input.managedBlocks?.gitignore ?? GITIGNORE_BLOCK);
    const parsed = parseManagedBlock(content, { id, required: true });
    if (parsed.block === null) throw new Error("invalid parity managed block");
    const hashed = canonicalTextHash(parsed.block.block);
    if (!hashed.ok) throw new Error("invalid parity block encoding");
    block.sha256 = hashed.sha256;
  }
  writeFileSync(join(root, "dogent.lock.json"), `${JSON.stringify(lock, null, 2)}\n`);
}

function makeLocalPack(root: string): string {
  const pack = join(root, "backend-pack");
  write(join(pack, "dogent-pack.json"), JSON.stringify({
    manifestVersion: 1,
    id: "backend",
    version: "0.1.0",
    skills: [{ name: "api-design", path: "skills/api-design/SKILL.md" }],
  }, null, 2) + "\n");
  write(join(pack, "skills/api-design/SKILL.md"), [
    "---",
    "name: backend-api-design",
    "description: Designs backend APIs.",
    "---",
    "",
    "## When to use",
    "Use for API design.",
    "",
  ].join("\n"));
  write(join(pack, "skills/api-design/references/api.md"), "API notes.\n");
  return pack;
}

async function runInstall(projectRoot: string, source: string, extraArgs: string[] = []) {
  return runCli(["pack", "install", source, "--yes", "--json", ...extraArgs], {
    cwd: projectRoot,
    registry: [createPackInstallCommand()],
    stdout: () => {},
    stderr: () => {},
  });
}

async function runUpdate(projectRoot: string, packId: string, source: string, extraArgs: string[] = []) {
  return runCli(["pack", "update", packId, source, "--yes", "--json", ...extraArgs], {
    cwd: projectRoot,
    registry: [createPackUpdateCommand()],
    stdout: () => {},
    stderr: () => {},
  });
}

async function runUninstall(projectRoot: string, packId: string, extraArgs: string[] = []) {
  return runCli(["pack", "uninstall", packId, "--yes", "--json", ...extraArgs], {
    cwd: projectRoot,
    registry: [createPackUninstallCommand()],
    stdout: () => {},
    stderr: () => {},
  });
}

test("pack install installs a local pack atomically and records ownership", async () => {
  const root = tempDir("dogent-pack-install-ok-");
  const sourceRoot = tempDir("dogent-pack-source-ok-");
  try {
    writeInstalledProject(root);
    const source = makeLocalPack(sourceRoot);
    const result = await runInstall(root, source);
    assert.equal(result.exitCode, 0, JSON.stringify(result.response));
    assert.equal(result.response.status, "ok");
    const data = result.response.data as { packId: string; installedSkills: string[] };
    assert.equal(data.packId, "backend");
    assert.deepEqual(data.installedSkills, ["backend-api-design"]);

    const installedSkill = join(root, ".opencode/skills/backend-api-design/SKILL.md");
    const installedRef = join(root, ".opencode/skills/backend-api-design/references/api.md");
    assert.match(readFileSync(installedSkill, "utf8"), /name: backend-api-design/);
    assert.equal(readFileSync(installedRef, "utf8"), "API notes.\n");

    const lock = JSON.parse(readFileSync(join(root, "dogent.pack-lock.json"), "utf8")) as {
      lockfileVersion: number;
      packs: Array<{ id: string; source: { kind: string; locator: string }; skills: Array<{ id: string; path: string; files: Array<{ path: string; sha256: string }> }> }>;
    };
    assert.equal(lock.lockfileVersion, 1);
    assert.equal(lock.packs.length, 1);
    assert.equal(lock.packs[0]?.id, "backend");
    assert.equal(lock.packs[0]?.source.kind, "local");
    assert.equal(lock.packs[0]?.skills[0]?.path, ".opencode/skills/backend-api-design");
    assert.ok(lock.packs[0]?.skills[0]?.files.some((f) => f.path === ".opencode/skills/backend-api-design/SKILL.md"));

    const check = await runCli(["check", "--json"], {
      cwd: root,
      registry: [createCheckCommand({ packageVersion: "0.0.0" })],
      stdout: () => {},
      stderr: () => {},
    });
    assert.equal(check.exitCode, 0, JSON.stringify(check.response.diagnostics));
    assert.equal(check.response.status, "ok");
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(sourceRoot, { recursive: true, force: true });
  }
});

test("pack install refuses collisions with existing Project Skills and leaves no partial writes", async () => {
  const root = tempDir("dogent-pack-install-collision-");
  const sourceRoot = tempDir("dogent-pack-source-collision-");
  try {
    writeInstalledProject(root);
    const source = makeLocalPack(sourceRoot);
    write(join(root, ".opencode/skills/backend-api-design/SKILL.md"), "---\nname: backend-api-design\ndescription: local\n---\n\n## When to use\nx\n");
    const before = readFileSync(join(root, ".opencode/skills/backend-api-design/SKILL.md"), "utf8");

    const result = await runInstall(root, source);
    assert.notEqual(result.exitCode, 0);
    assert.equal(result.response.status, "blocked");
    assert.equal(readFileSync(join(root, ".opencode/skills/backend-api-design/SKILL.md"), "utf8"), before);
    assert.equal(existsSync(join(root, "dogent.pack-lock.json")), false);

    // existing unrelated project skill is preserved
    write(join(root, ".opencode/skills/my-local/SKILL.md"), "---\nname: my-local\ndescription: local\n---\n\n## When to use\nx\n");
    // install a different pack id but conflicting skill path only possible via same id; normal install should preserve unrelated
    const result2 = await runInstall(root, source);
    assert.notEqual(result2.exitCode, 0);
    assert.equal(readFileSync(join(root, ".opencode/skills/my-local/SKILL.md"), "utf8"), "---\nname: my-local\ndescription: local\n---\n\n## When to use\nx\n");
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(sourceRoot, { recursive: true, force: true });
  }
});

test("pack install refuses invalid source manifest/symlinks with no partial writes", async () => {
  const root = tempDir("dogent-pack-install-invalid-");
  const sourceRoot = tempDir("dogent-pack-source-invalid-");
  try {
    writeInstalledProject(root);
    const source = makeLocalPack(sourceRoot);
    // make manifest invalid
    writeFileSync(join(source, "dogent-pack.json"), "{\n  \"manifestVersion\": 1,\n  \"id\": \"backend\",\n  \"version\": \"0.1.0\",\n  \"skills\": [],\n  \"extra\": true\n}\n");
    const result = await runInstall(root, source);
    assert.notEqual(result.exitCode, 0);
    assert.equal(existsSync(join(root, "dogent.pack-lock.json")), false);
    assert.equal(existsSync(join(root, ".opencode/skills/backend-api-design/SKILL.md")), false);

    // symlink in source
    const source2 = makeLocalPack(join(sourceRoot, "pack2"));
    rmSync(join(source2, "skills/api-design/references/api.md"));
    symlinkSync(join(source2, "skills/api-design/SKILL.md"), join(source2, "skills/api-design/references/api.md"));
    const result2 = await runInstall(root, source2);
    assert.notEqual(result2.exitCode, 0);
    assert.equal(existsSync(join(root, "dogent.pack-lock.json")), false);
    assert.equal(existsSync(join(root, ".opencode/skills/backend-api-design")), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(sourceRoot, { recursive: true, force: true });
  }
});

test("pack install requires --yes in json/non-interactive mode and returns usage error for missing source", async () => {
  const root = tempDir("dogent-pack-install-usage-");
  try {
    writeInstalledProject(root);
    const result = await runCli(["pack", "install", "--json"], {
      cwd: root,
      registry: [createPackInstallCommand()],
      stdout: () => {},
      stderr: () => {},
    });
    assert.equal(result.exitCode, 2);
    assert.equal(result.response.status, "error");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("pack update replaces owned files atomically and preserves previous install on invalid update", async () => {
  const root = tempDir("dogent-pack-update-");
  const sourceRoot = tempDir("dogent-pack-update-src-");
  try {
    writeInstalledProject(root);
    const source = makeLocalPack(sourceRoot);
    const install = await runInstall(root, source);
    assert.equal(install.exitCode, 0, JSON.stringify(install.response));

    // change source: remove old file and add new files
    rmSync(join(source, "skills/api-design/references/api.md"));
    write(join(source, "skills/api-design/references/extra.md"), "extra\n");
    write(join(source, "skills/api-design/references/api-v2.md"), "API notes v2.\n");
    const update = await runUpdate(root, "backend", source);
    assert.equal(update.exitCode, 0, JSON.stringify(update.response));
    assert.equal(update.response.status, "ok");
    assert.equal(existsSync(join(root, ".opencode/skills/backend-api-design/references/api.md")), false);
    assert.equal(readFileSync(join(root, ".opencode/skills/backend-api-design/references/api-v2.md"), "utf8"), "API notes v2.\n");
    assert.equal(readFileSync(join(root, ".opencode/skills/backend-api-design/references/extra.md"), "utf8"), "extra\n");

    const lock = JSON.parse(readFileSync(join(root, "dogent.pack-lock.json"), "utf8")) as { packs: Array<{ id: string; contentSha256: string; skills: Array<{ files: Array<{ path: string }> }> }> };
    assert.equal(lock.packs[0]?.id, "backend");
    assert.ok(lock.packs[0]?.skills[0]?.files.some((f) => f.path.endsWith("references/extra.md")));

    // invalid update: manifest id mismatch should fail and keep previous install
    const badSource = makeLocalPack(join(sourceRoot, "bad"));
    write(join(badSource, "dogent-pack.json"), JSON.stringify({ manifestVersion: 1, id: "other", version: "0.1.0", skills: [{ name: "api-design", path: "skills/api-design/SKILL.md" }] }, null, 2) + "\n");
    const bad = await runUpdate(root, "backend", badSource);
    assert.notEqual(bad.exitCode, 0);
    assert.equal(existsSync(join(root, ".opencode/skills/backend-api-design/references/api.md")), false);
    assert.equal(readFileSync(join(root, ".opencode/skills/backend-api-design/references/api-v2.md"), "utf8"), "API notes v2.\n");
    const lockAfter = JSON.parse(readFileSync(join(root, "dogent.pack-lock.json"), "utf8")) as { packs: Array<{ id: string }> };
    assert.deepEqual(lockAfter.packs.map((p) => p.id), ["backend"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(sourceRoot, { recursive: true, force: true });
  }
});

test("pack uninstall removes only owned files and preserves unrelated project skills", async () => {
  const root = tempDir("dogent-pack-uninstall-");
  const sourceRoot = tempDir("dogent-pack-uninstall-src-");
  try {
    writeInstalledProject(root);
    write(join(root, ".opencode/skills/my-local/SKILL.md"), "---\nname: my-local\ndescription: local\n---\n\n## When to use\nx\n");
    const source = makeLocalPack(sourceRoot);
    const install = await runInstall(root, source);
    assert.equal(install.exitCode, 0, JSON.stringify(install.response));

    const uninstall = await runUninstall(root, "backend");
    assert.equal(uninstall.exitCode, 0, JSON.stringify(uninstall.response));
    assert.equal(uninstall.response.status, "ok");
    assert.equal(existsSync(join(root, ".opencode/skills/backend-api-design/SKILL.md")), false);
    assert.equal(existsSync(join(root, ".opencode/skills/backend-api-design/references/api.md")), false);
    assert.equal(readFileSync(join(root, ".opencode/skills/my-local/SKILL.md"), "utf8"), "---\nname: my-local\ndescription: local\n---\n\n## When to use\nx\n");

    const lock = JSON.parse(readFileSync(join(root, "dogent.pack-lock.json"), "utf8")) as { packs: unknown[] };
    assert.deepEqual(lock.packs, []);

    const check = await runCli(["check", "--json"], {
      cwd: root,
      registry: [createCheckCommand({ packageVersion: "0.0.0" })],
      stdout: () => {},
      stderr: () => {},
    });
    assert.equal(check.exitCode, 0, JSON.stringify(check.response.diagnostics));
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(sourceRoot, { recursive: true, force: true });
  }
});
