import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { discoverCliProject } from "../../src/cli.js";
import { resolveContainedPath, resolveRoot } from "../../src/io/fs-safe.js";
import { resolveWorkspace } from "../../src/opencode-plugin/workspace.js";

const HASH = "a".repeat(64);

function tempDir(prefix = "dogent-root-parity-"): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

function write(root: string, relativePath: string, content: string): void {
  const absolute = join(root, relativePath);
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, content);
}

function buildConfig(): string {
  return `${JSON.stringify(
    {
      version: 1,
      workflow: {
        mode: "staged",
        gate: { enabled: true },
        verificationTimeoutMs: 600000,
      },
      agents: { targets: ["opencode"] },
      opencode: { config: "opencode.jsonc" },
      skills: { preset: "curated" },
      guard: { enabled: false, auditLog: false },
    },
    null,
    2,
  )}\n`;
}

function buildLock(): string {
  return `${JSON.stringify(
    {
      lockfileVersion: 1,
      packageVersion: "0.0.0",
      configVersion: 1,
      targets: ["opencode"],
      artifacts: [
        {
          path: ".opencode/dogent/plugin/index.js",
          kind: "plugin-bundle",
          sha256: HASH,
          source: "dist/opencode-plugin/index.js",
        },
      ],
      managedBlocks: [{ path: ".gitignore", id: "dogent-gitignore", sha256: HASH }],
      managedConfigEntries: [
        {
          path: "opencode.jsonc",
          kind: "plugin-registration",
          value: "./.opencode/dogent/plugin",
        },
      ],
      orphanedArtifacts: [],
    },
    null,
    2,
  )}\n`;
}

/** Minimal installed workspace: root markers plus a consistent config/lock pair. */
function installProject(root: string): void {
  write(root, "dogent.config.json", buildConfig());
  write(root, "dogent.lock.json", buildLock());
  write(root, "opencode.jsonc", '{\n  "plugins": ["./.opencode/dogent/plugin"]\n}\n');
}

function cliRoot(start: string): string {
  const discovered = discoverCliProject(start);
  assert.equal(discovered.ok, true);
  if (!discovered.ok) throw new Error("unreachable");
  return discovered.project.root;
}

test("CLI and plugin resolve the same nearest root from root and nested starts", () => {
  const root = tempDir();
  installProject(root);
  const nested = join(root, "packages/app/src");
  mkdirSync(nested, { recursive: true });

  for (const start of [root, nested]) {
    assert.equal(cliRoot(start), root);
    const plugin = resolveWorkspace(start);
    assert.equal(plugin.ok, true, JSON.stringify(plugin));
    if (!plugin.ok) continue;
    assert.equal(plugin.root, root);
    assert.equal(plugin.sessionDirectory, realpathSync(start));
  }
});

test("a nearer installation wins for both, and sibling worktrees stay independent", () => {
  const outer = tempDir();
  installProject(outer);
  const inner = join(outer, "worktree-a");
  const sibling = join(outer, "worktree-b");
  installProject(inner);
  installProject(sibling);

  const deep = join(inner, "src/deep");
  mkdirSync(deep, { recursive: true });
  assert.equal(cliRoot(deep), inner);
  const fromInner = resolveWorkspace(deep);
  assert.equal(fromInner.ok, true);
  if (fromInner.ok) assert.equal(fromInner.root, inner);

  assert.equal(cliRoot(sibling), sibling);
  const fromSibling = resolveWorkspace(sibling);
  assert.equal(fromSibling.ok, true);
  if (fromSibling.ok) assert.equal(fromSibling.root, sibling);
});

test("an incomplete nearest candidate fails closed in both instead of using the outer root", () => {
  const outer = tempDir();
  installProject(outer);
  const broken = join(outer, "broken");
  write(broken, "dogent.config.json", buildConfig());
  const deep = join(broken, "src");
  mkdirSync(deep, { recursive: true });

  const discovered = discoverCliProject(deep);
  assert.equal(discovered.ok, true);
  if (!discovered.ok) return;
  assert.equal(discovered.project.boundary.kind, "incomplete");
  assert.equal(discovered.project.root, broken);
  assert.equal(discovered.project.install, null);
  assert.ok(
    discovered.project.diagnostics.some(
      (item) => item.code === "INCOMPLETE_OR_INVALID_INSTALLATION",
    ),
  );

  const plugin = resolveWorkspace(deep);
  assert.equal(plugin.ok, false);
  if (!plugin.ok) assert.equal(plugin.code, "WORKSPACE_INCOMPLETE");
});

test("no installation: CLI reports the start and the plugin fails closed", () => {
  const start = tempDir();
  const discovered = discoverCliProject(start);
  assert.equal(discovered.ok, true);
  if (!discovered.ok) return;
  assert.equal(discovered.project.boundary.kind, "none");
  assert.equal(discovered.project.root, start);

  const plugin = resolveWorkspace(start);
  assert.equal(plugin.ok, false);
  if (!plugin.ok) assert.equal(plugin.code, "WORKSPACE_NOT_INSTALLED");
});

test("a symlinked start resolves to the same real workspace for both", () => {
  const root = tempDir();
  installProject(root);
  const nested = join(root, "nested");
  mkdirSync(nested, { recursive: true });
  const link = join(root, "link");
  symlinkSync(nested, link);

  assert.equal(cliRoot(link), root);
  const plugin = resolveWorkspace(link);
  assert.equal(plugin.ok, true);
  if (plugin.ok) {
    assert.equal(plugin.root, root);
    assert.equal(plugin.sessionDirectory, nested);
  }
});

test("a symlink leaving the workspace never shares its installation", () => {
  const root = tempDir();
  installProject(root);
  const outside = tempDir("dogent-root-parity-outside-");
  installProject(outside);
  const link = join(root, "escape");
  symlinkSync(outside, link);

  // The real location, not the link's parent, decides for both.
  assert.equal(cliRoot(link), outside);
  const plugin = resolveWorkspace(link);
  assert.equal(plugin.ok, true);
  if (plugin.ok) {
    assert.equal(plugin.root, outside);
    assert.notEqual(plugin.root, root);
  }
});

test("contained-path resolution rejects symlink components and targets that escape", () => {
  const root = tempDir();
  const resolved = resolveRoot(root);
  assert.equal(resolved.ok, true);
  if (!resolved.ok) return;
  const outsideDir = tempDir("dogent-root-parity-target-");
  write(outsideDir, "outside.txt", "outside\n");
  symlinkSync(join(outsideDir, "outside.txt"), join(root, "file-link"));
  symlinkSync(outsideDir, join(root, "dir-link"));

  for (const relative of ["file-link", "dir-link/outside.txt"]) {
    const contained = resolveContainedPath(resolved.value, relative, {
      forWrite: true,
    });
    assert.equal(contained.ok, false, `${relative} must be rejected`);
  }
  write(root, "inside.txt", "inside\n");
  const inside = resolveContainedPath(resolved.value, "inside.txt", {
    forWrite: true,
  });
  assert.equal(inside.ok, true);
  if (inside.ok) assert.equal(inside.value, join(root, "inside.txt"));
});
