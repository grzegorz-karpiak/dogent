import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const { runCli } = await import(new URL("../../src/cli.js", import.meta.url).href);
const { createCheckCommand } = await import(
  new URL("../../src/commands/check.js", import.meta.url).href
);
const { createInitCommand } = await import(
  new URL("../../src/commands/init.js", import.meta.url).href
);
const { createSyncCommand } = await import(
  new URL("../../src/commands/sync.js", import.meta.url).href
);

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const PACKAGE_VERSION = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version as string;

function tempDir(prefix: string): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

function write(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

/** A package root whose assets are the real shipped assets, with a stub bundle. */
function realAssetPackage(): string {
  const root = tempDir("dogent-project-skills-pkg-");
  cpSync(join(ROOT, "assets"), join(root, "assets"), { recursive: true });
  write(
    join(root, "package.json"),
    `${JSON.stringify({ name: "@grzegorz-karpiak/dogent", version: PACKAGE_VERSION, type: "module" })}\n`,
  );
  write(join(root, "dist/opencode-plugin/index.js"), "export default function fixture() {}\n");
  write(join(root, "dist/opencode-plugin/tui.js"), "export default function tuiFixture() {}\n");
  return root;
}

async function runInit(
  root: string,
  pkg: string,
  args: readonly string[] = ["--yes", "--json"],
): Promise<{ exitCode: number; response: any }> {
  const result = await runCli(["init", ...args], {
    cwd: root,
    registry: [createInitCommand({ packageRoot: pkg })],
    stdout: () => {},
    stderr: () => {},
  });
  return { exitCode: result.exitCode, response: result.response as any };
}

async function runSync(
  root: string,
  pkg: string,
): Promise<{ exitCode: number; response: any }> {
  const result = await runCli(["sync", "--json"], {
    cwd: root,
    registry: [
      createSyncCommand({
        packageRoot: pkg,
        packageVersion: PACKAGE_VERSION,
        isInteractive: false,
      }),
    ],
    stdout: () => {},
    stderr: () => {},
  });
  return { exitCode: result.exitCode, response: result.response as any };
}

async function runCheck(
  root: string,
): Promise<{ exitCode: number; response: any }> {
  const result = await runCli(["check", "--json"], {
    cwd: root,
    registry: [createCheckCommand({ packageVersion: PACKAGE_VERSION })],
    stdout: () => {},
    stderr: () => {},
  });
  return { exitCode: result.exitCode, response: result.response as any };
}

function projectSkillDiagnostics(response: any): any[] {
  return response.diagnostics.filter(
    (item: any) => item.category === "project-skills",
  );
}

const VALID_SKILL = [
  "---",
  "name: payments-review",
  "description: Reviews payment-domain changes against documented business rules.",
  "---",
  "",
  "## When to use",
  "Use when a task changes payment flows.",
  "",
].join("\n");

test("project-owned skills are preserved byte-for-byte and never locked", async () => {
  const pkg = realAssetPackage();
  const root = tempDir("dogent-project-skills-preserve-");
  write(join(root, "opencode.jsonc"), "{}\n");
  assert.equal((await runInit(root, pkg)).exitCode, 0);

  const skillMd = join(root, ".opencode/skills/payments-review/SKILL.md");
  const reference = join(root, ".opencode/skills/payments-review/references/domain-model.md");
  write(skillMd, VALID_SKILL);
  write(reference, "Domain model notes.\n");
  const skillBytes = readFileSync(skillMd);
  const referenceBytes = readFileSync(reference);

  const synced = await runSync(root, pkg);
  assert.equal(synced.exitCode, 0, JSON.stringify(synced.response));
  assert.deepEqual(readFileSync(skillMd), skillBytes);
  assert.deepEqual(readFileSync(reference), referenceBytes);
  const lock = JSON.parse(readFileSync(join(root, "dogent.lock.json"), "utf8"));
  assert.equal(
    lock.artifacts.some((artifact: any) => artifact.path.includes("payments-review")),
    false,
  );

  const checked = await runCheck(root);
  assert.equal(checked.exitCode, 0, JSON.stringify(checked.response));
  assert.deepEqual(projectSkillDiagnostics(checked.response), []);
});

test("an unowned reserved dogent-* skill makes clean init fail before durable writes", async () => {
  const pkg = realAssetPackage();
  const root = tempDir("dogent-project-skills-reserved-");
  write(join(root, "opencode.jsonc"), "{}\n");
  const collision = join(root, ".opencode/skills/dogent-roadmap/SKILL.md");
  write(collision, VALID_SKILL);

  const result = await runInit(root, pkg);
  assert.notEqual(result.exitCode, 0);
  assert.equal(
    readFileSync(join(root, ".opencode/skills/dogent-roadmap/SKILL.md"), "utf8"),
    VALID_SKILL,
  );
  for (const durable of ["dogent.config.json", "dogent.lock.json"]) {
    assert.equal(existsSync(join(root, durable)), false, `${durable} must not be written on a refused init`);
  }
});

test("check reports malformed, reserved and escaping project skills", async () => {
  const pkg = realAssetPackage();
  const root = tempDir("dogent-project-skills-invalid-");
  write(join(root, "opencode.jsonc"), "{}\n");
  assert.equal((await runInit(root, pkg)).exitCode, 0);

  const outside = tempDir("dogent-project-skills-outside-");
  write(join(outside, "SKILL.md"), VALID_SKILL);
  write(join(outside, "secret.md"), "outside\n");
  const skills = join(root, ".opencode/skills");
  write(join(skills, "Bad_Id/SKILL.md"), VALID_SKILL);
  mkdirSync(join(skills, "missing-file"), { recursive: true });
  write(
    join(skills, "name-mismatch/SKILL.md"),
    VALID_SKILL.replace("name: payments-review", "name: other-skill"),
  );
  write(join(skills, "dogent-unowned/SKILL.md"), VALID_SKILL);
  symlinkSync(outside, join(skills, "escape-dir"));
  write(join(skills, "escape-support/SKILL.md"), VALID_SKILL);
  mkdirSync(join(skills, "escape-support/references"), { recursive: true });
  symlinkSync(join(outside, "secret.md"), join(skills, "escape-support/references/outside.md"));

  const checked = await runCheck(root);
  const codes = new Set(projectSkillDiagnostics(checked.response).map((item: any) => item.code));
  for (const expected of [
    "PROJECT_SKILL_ID_INVALID",
    "PROJECT_SKILL_MISSING_FILE",
    "PROJECT_SKILL_NAME_MISMATCH",
    "PROJECT_SKILL_RESERVED_NAMESPACE",
    "PROJECT_SKILL_PATH_ESCAPE",
  ]) {
    assert.ok(codes.has(expected), `missing ${expected}: ${[...codes].join(", ")}`);
  }
  assert.equal(checked.response.status, "blocked");
});

test("omitting the opencode target leaves .opencode/skills unvalidated and untouched", async () => {
  const pkg = realAssetPackage();
  const root = tempDir("dogent-project-skills-agents-only-");
  assert.equal(
    (await runInit(root, pkg, ["--targets", "agents-md", "--yes", "--json"])).exitCode,
    0,
  );
  write(join(root, ".opencode/skills/dogent-unowned/SKILL.md"), VALID_SKILL);

  const checked = await runCheck(root);
  assert.deepEqual(projectSkillDiagnostics(checked.response), []);
  assert.equal(
    readFileSync(join(root, ".opencode/skills/dogent-unowned/SKILL.md"), "utf8"),
    VALID_SKILL,
  );
});
