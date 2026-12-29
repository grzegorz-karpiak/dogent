import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const { runCli } = await import(new URL("../../src/cli.js", import.meta.url).href);
const { createInitCommand } = await import(
  new URL("../../src/commands/init.js", import.meta.url).href
);
const { createSyncCommand } = await import(
  new URL("../../src/commands/sync.js", import.meta.url).href
);
const { sha256Hex } = await import(new URL("../../src/io/manifest.js", import.meta.url).href);

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const PACKAGE_VERSION = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version as string;

function tempDir(prefix: string): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

function write(path: string, content: string | Uint8Array): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

/** A package root whose assets are the real shipped assets, with a stub bundle. */
function realAssetPackage(): string {
  const root = tempDir("dogent-real-assets-pkg-");
  cpSync(join(ROOT, "assets"), join(root, "assets"), { recursive: true });
  write(
    join(root, "package.json"),
    `${JSON.stringify({ name: "@grzegorz-karpiak/dogent", version: PACKAGE_VERSION, type: "module" })}\n`,
  );
  write(
    join(root, "dist/opencode-plugin/index.js"),
    "export default function fixture() {}\n",
  );
  return root;
}

async function runInit(
  root: string,
  pkg: string,
): Promise<{ exitCode: number; response: any }> {
  const result = await runCli(["init", "--yes", "--json"], {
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

function expectedArtifactSources(): Map<string, string> {
  const sources = new Map<string, string>();
  for (const id of [
    "dogent-roadmap",
    "dogent-backlog",
    "dogent-plan-task",
    "dogent-execute-plan",
    "dogent-clarify",
    "dogent-skill-authoring",
    "dogent-technical-docs",
    "dogent-mcp-server-dev",
    "dogent-browser-testing",
    "dogent-test-first",
    "dogent-debug-root-cause",
  ]) {
    sources.set(`.opencode/skills/${id}/SKILL.md`, `assets/skills/${id}/SKILL.md`);
  }
  for (const id of ["dogent-planner", "dogent-executor"]) {
    sources.set(`.opencode/agents/${id}.md`, `assets/agents/${id}.md`);
  }
  for (const id of [
    "dogent-roadmap",
    "dogent-backlog",
    "dogent-plan",
    "dogent-execute",
    "dogent-clarify",
  ]) {
    sources.set(`.opencode/commands/${id}.md`, `assets/commands/${id}.md`);
  }
  sources.set(
    ".opencode/dogent/plugin/package.json",
    "assets/opencode-plugin/package.json",
  );
  sources.set(".opencode/dogent/plugin/index.js", "dist/opencode-plugin/index.js");
  return sources;
}

test("init installs the real asset set and records the exact manifest", async () => {
  const pkg = realAssetPackage();
  const root = tempDir("dogent-real-assets-init-");
  write(join(root, "opencode.jsonc"), "{}\n");
  write(join(root, ".opencode/skills/project-owned/SKILL.md"), "project skill bytes\n");

  const result = await runInit(root, pkg);
  assert.equal(result.exitCode, 0, JSON.stringify(result.response));
  assert.equal(result.response.diagnostics.length, 0);

  const expected = expectedArtifactSources();
  assert.equal(expected.size, 20);
  for (const [destination, source] of expected) {
    assert.deepEqual(
      readFileSync(join(root, destination)),
      readFileSync(join(pkg, source)),
      `${destination} must be a byte copy of ${source}`,
    );
  }
  assert.equal(
    readFileSync(join(root, "AGENTS.md"), "utf8"),
    readFileSync(join(pkg, "assets/templates/agents-md-block.md"), "utf8"),
  );
  assert.match(
    readFileSync(join(root, ".gitignore"), "utf8"),
    /# dogent:begin[\s\S]*# dogent:end/,
  );
  assert.equal(
    readFileSync(join(root, ".opencode/skills/project-owned/SKILL.md"), "utf8"),
    "project skill bytes\n",
  );

  const lock = JSON.parse(readFileSync(join(root, "dogent.lock.json"), "utf8"));
  assert.equal(lock.artifacts.length, expected.size);
  for (const artifact of lock.artifacts) {
    const source = expected.get(artifact.path);
    assert.ok(source !== undefined, `unexpected artifact ${artifact.path}`);
    assert.equal(artifact.source, source);
    assert.equal(
      artifact.sha256,
      sha256Hex(readFileSync(join(pkg, source))),
      `${artifact.path} hash must cover the real asset bytes`,
    );
  }
  assert.equal(
    lock.artifacts.some((artifact: any) => artifact.path.includes("project-owned")),
    false,
  );
});

test("sync reconciles the real asset set after upstream change and local loss", async () => {
  const pkg = realAssetPackage();
  const root = tempDir("dogent-real-assets-sync-");
  write(join(root, "opencode.jsonc"), "{}\n");
  assert.equal((await runInit(root, pkg)).exitCode, 0);

  const updatedPath = ".opencode/skills/dogent-test-first/SKILL.md";
  const updatedSource = join(pkg, "assets/skills/dogent-test-first/SKILL.md");
  const modified = `${readFileSync(updatedSource, "utf8")}\nUpstream refinement.\n`;
  write(updatedSource, modified);
  const missingPath = ".opencode/agents/dogent-executor.md";
  rmSync(join(root, missingPath));

  const result = await runSync(root, pkg);
  assert.equal(result.exitCode, 0, JSON.stringify(result.response));
  const data = result.response.data;
  assert.ok(data.updated.includes(updatedPath));
  assert.ok(data.restoredMissing.includes(missingPath));
  assert.equal(data.updated.includes(missingPath), false);
  assert.equal(readFileSync(join(root, updatedPath), "utf8"), modified);
  assert.deepEqual(
    readFileSync(join(root, missingPath)),
    readFileSync(join(pkg, "assets/agents/dogent-executor.md")),
  );
  const lock = JSON.parse(readFileSync(join(root, "dogent.lock.json"), "utf8"));
  assert.equal(
    lock.artifacts.find((artifact: any) => artifact.path === updatedPath).sha256,
    sha256Hex(Buffer.from(modified, "utf8")),
  );
});
