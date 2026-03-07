import assert from "node:assert/strict";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

const { runCli } = await import(new URL("../../src/cli.js", import.meta.url).href);
const { createInitCommand } = await import(
  new URL("../../src/commands/init.js", import.meta.url).href
);
const { createSyncCommand } = await import(
  new URL("../../src/commands/sync.js", import.meta.url).href
);
const { stageTransaction } = await import(
  new URL("../../src/io/transaction.js", import.meta.url).href
);

const AGENTS_BLOCK = [
  "<!-- dogent:begin -->",
  "## Dōgent",
  "",
  "- Fixture rule.",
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

const SKILL_IDS = [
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
];
const AGENT_IDS = ["dogent-planner", "dogent-executor"];
const COMMAND_IDS = [
  "dogent-roadmap",
  "dogent-backlog",
  "dogent-plan",
  "dogent-execute",
  "dogent-clarify",
];

const NOW_MS = Date.parse("2026-12-20T10:00:00.000Z");

function tempDir(prefix: string): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

function write(path: string, content: string | Uint8Array): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

function snapshot(root: string): Record<string, string> {
  const result: Record<string, string> = {};
  const visit = (relative: string): void => {
    const absolute = relative === "" ? root : join(root, relative);
    const entries = readdirSync(absolute, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const entry of entries) {
      const child = relative === "" ? entry.name : `${relative}/${entry.name}`;
      const path = join(root, child);
      const info = lstatSync(path);
      if (info.isSymbolicLink()) {
        result[child] = "symlink";
      } else if (info.isDirectory()) {
        result[child] = "dir";
        visit(child);
      } else {
        result[child] = `file:${readFileSync(path).toString("base64")}`;
      }
    }
  };
  visit("");
  return result;
}

interface FixtureOptions {
  version?: string;
  skillBodySuffix?: string;
  removedSkills?: readonly string[];
}
function packageFixture(prefix: string, options: FixtureOptions = {}): string {
  const version = options.version ?? "1.0.0";
  const root = tempDir(prefix);
  write(
    join(root, "package.json"),
    `${JSON.stringify({ name: "dogent", version, type: "module" })}\n`,
  );
  write(join(root, "assets/templates/agents-md-block.md"), AGENTS_BLOCK);
  write(join(root, "assets/templates/gitignore-block.txt"), GITIGNORE_BLOCK);
  const suffix = options.skillBodySuffix ?? "";
  for (const id of SKILL_IDS) {
    if (options.removedSkills?.includes(id)) continue;
    write(
      join(root, `assets/skills/${id}/SKILL.md`),
      `---\nname: ${id}\ndescription: Fixture skill ${id}.\n---\nFixture body${suffix}.\n`,
    );
  }
  for (const id of AGENT_IDS) {
    write(
      join(root, `assets/agents/${id}.md`),
      `---\ndescription: "Fixture ${id}."\nmode: primary\n---\nFixture body${suffix}.\n`,
    );
  }
  for (const id of COMMAND_IDS) {
    write(
      join(root, `assets/commands/${id}.md`),
      `---\ndescription: "Fixture ${id}."\n---\nRequest: $ARGUMENTS${suffix}\n`,
    );
  }
  write(
    join(root, "assets/opencode-plugin/package.json"),
    `${JSON.stringify({
      name: "dogent-opencode-plugin",
      version,
      type: "module",
      exports: { ".": "./index.js" },
    })}\n`,
  );
  write(
    join(root, "dist/opencode-plugin/index.js"),
    `export default function fixture${suffix}() {}\n`,
  );
  return root;
}

function tokenSequence(): () => string {
  let index = 0;
  return () => `tok${index++}`;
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
  args: readonly string[],
  options: Record<string, unknown> = {},
): Promise<{ exitCode: number; response: any }> {
  const version = options.packageVersion as string | undefined;
  const result = await runCli(["sync", ...args], {
    cwd: root,
    registry: [
      createSyncCommand({
        packageRoot: pkg,
        packageVersion: version,
        now: () => NOW_MS,
        randomToken: tokenSequence(),
        isInteractive: false,
        ...options,
      }),
    ],
    stdout: () => {},
    stderr: () => {},
  });
  return { exitCode: result.exitCode, response: result.response as any };
}

const TRANSITION_KEYS = [
  "updated",
  "newAssets",
  "restoredMissing",
  "alreadyCurrent",
  "removedToOrphans",
  "removedUpstreamAndMissing",
  "orphaned",
  "reintroduced",
  "prunedOrphans",
  "forcedRestores",
  "configEntriesUpdated",
  "configEntriesAlreadyCurrent",
  "configEntriesForcedRestores",
] as const;

function assertDisjoint(data: any): void {
  const seen = new Set<string>();
  for (const key of TRANSITION_KEYS) {
    for (const path of data[key]) {
      assert.equal(seen.has(path), false, `${path} appears in multiple arrays (${key})`);
      seen.add(path);
    }
  }
}

test("sync is a no-op on an unchanged install and dry-run writes nothing", async () => {
  const pkg = packageFixture("dogent-sync-noop-pkg-");
  const root = tempDir("dogent-sync-noop-");
  const init = await runInit(root, pkg);
  assert.equal(init.exitCode, 0, JSON.stringify(init.response));
  const before = snapshot(root);

  const dry = await runSync(root, pkg, ["--dry-run", "--json"]);
  assert.equal(dry.exitCode, 0, JSON.stringify(dry.response));
  assert.equal(dry.response.status, "ok");
  assert.equal(dry.response.data.dryRun, true);
  assert.deepEqual(dry.response.data.updated, []);
  assert.deepEqual(dry.response.data.backups, []);
  assert.deepEqual(snapshot(root), before);

  const result = await runSync(root, pkg, ["--json"]);
  assert.equal(result.exitCode, 0, JSON.stringify(result.response));
  assert.equal(result.response.status, "ok");
  assert.equal(result.response.data.dryRun, false);
  assert.deepEqual(result.response.data.packageVersion, {
    previous: "1.0.0",
    current: "1.0.0",
  });
  assert.deepEqual(result.response.data.updated, []);
  assert.deepEqual(result.response.data.conflicts, []);
  assertDisjoint(result.response.data);
  assert.deepEqual(snapshot(root), before);
});

test("sync cleanly updates managed artifacts, restores missing files and respects already-current", async () => {
  const pkg1 = packageFixture("dogent-sync-v1-", { version: "1.0.0" });
  const pkg2 = packageFixture("dogent-sync-v2-", {
    version: "2.0.0",
    skillBodySuffix: " v2",
  });
  const root = tempDir("dogent-sync-upgrade-");
  assert.equal((await runInit(root, pkg1)).exitCode, 0);

  const updatedPath = ".opencode/skills/dogent-roadmap/SKILL.md";
  const alreadyPath = ".opencode/commands/dogent-roadmap.md";
  const missingPath = ".opencode/agents/dogent-executor.md";
  const oldUpdatedBytes = readFileSync(join(root, updatedPath));
  write(join(root, alreadyPath), readFileSync(join(pkg2, "assets/commands/dogent-roadmap.md")));
  rmSync(join(root, missingPath));

  const beforeDry = snapshot(root);
  const dry = await runSync(root, pkg2, ["--dry-run", "--json"], {
    packageVersion: "2.0.0",
  });
  assert.equal(dry.exitCode, 0, JSON.stringify(dry.response));
  assert.equal(dry.response.data.dryRun, true);
  assert.deepEqual(snapshot(root), beforeDry);

  const result = await runSync(root, pkg2, ["--json"], {
    packageVersion: "2.0.0",
  });
  assert.equal(result.exitCode, 0, JSON.stringify(result.response));
  const data = result.response.data;
  assert.equal(data.dryRun, false);
  assert.ok(data.updated.includes(updatedPath));
  assert.ok(data.alreadyCurrent.includes(alreadyPath));
  assert.ok(data.restoredMissing.includes(missingPath));
  assert.equal(data.updated.includes(alreadyPath), false);
  assertDisjoint(data);
  assert.deepEqual(data.packageVersion, { previous: "1.0.0", current: "2.0.0" });
  assert.equal(
    readFileSync(join(root, updatedPath), "utf8"),
    readFileSync(join(pkg2, "assets/skills/dogent-roadmap/SKILL.md"), "utf8"),
  );
  assert.ok(
    readFileSync(join(root, missingPath), "utf8").includes("Fixture body v2"),
  );
  assert.ok(data.backups.length >= 1);
  for (const backup of data.backups) {
    assert.ok(backup.startsWith(".dogent/backups/"));
    assert.equal(lstatSync(join(root, backup)).isFile(), true);
  }
  assert.ok(
    data.backups.some((path: string) => {
      const bytes = readFileSync(join(root, path));
      return bytes.equals(oldUpdatedBytes);
    }),
  );
  const lock = JSON.parse(readFileSync(join(root, "dogent.lock.json"), "utf8"));
  assert.equal(lock.packageVersion, "2.0.0");
  assert.equal(
    lock.artifacts.find((a: any) => a.path === updatedPath).sha256.length,
    64,
  );
  assert.deepEqual(dry.response.data.updated, data.updated);
  assert.deepEqual(dry.response.data.backups, data.backups);
});

test("sync refuses drift with zero writes and force restores only after confirmation and backup", async () => {
  const pkg = packageFixture("dogent-sync-force-pkg-", { version: "1.0.0" });
  const root = tempDir("dogent-sync-force-");
  assert.equal((await runInit(root, pkg)).exitCode, 0);
  const driftPath = ".opencode/skills/dogent-backlog/SKILL.md";
  const original = readFileSync(join(root, driftPath));
  write(join(root, driftPath), "locally modified\n");
  const before = snapshot(root);

  const blocked = await runSync(root, pkg, ["--json"]);
  assert.equal(blocked.exitCode, 1, JSON.stringify(blocked.response));
  assert.equal(blocked.response.status, "blocked");
  assert.ok(blocked.response.data.conflicts.includes(driftPath));
  assert.ok(
    blocked.response.diagnostics.some((d: any) => d.code === "SYNC_LOCAL_DRIFT"),
  );
  assert.deepEqual(snapshot(root), before);

  const noYes = await runSync(root, pkg, ["--force", "--json"]);
  assert.equal(noYes.exitCode, 2, JSON.stringify(noYes.response));
  assert.ok(
    noYes.response.diagnostics.some(
      (d: any) => d.code === "SYNC_CONFIRMATION_REQUIRED",
    ),
  );
  assert.deepEqual(snapshot(root), before);

  const forced = await runSync(root, pkg, ["--force", "--yes", "--json"]);
  assert.equal(forced.exitCode, 0, JSON.stringify(forced.response));
  assert.ok(forced.response.data.forcedRestores.includes(driftPath));
  assert.equal(forced.response.data.updated.includes(driftPath), false);
  assertDisjoint(forced.response.data);
  assert.deepEqual(readFileSync(join(root, driftPath)), original);
  const backup = forced.response.data.backups.find((path: string) =>
    path.includes("SKILL.md"),
  );
  assert.ok(backup);
  assert.equal(readFileSync(join(root, backup), "utf8"), "locally modified\n");
});

test("sync force restores plugin registration drift while preserving comments and unrelated entries", async () => {
  const pkg = packageFixture("dogent-sync-config-pkg-", { version: "1.0.0" });
  const root = tempDir("dogent-sync-config-");
  assert.equal((await runInit(root, pkg)).exitCode, 0);
  const configPath = "opencode.jsonc";
  const drifted = [
    "{",
    "  // keep this comment",
    '  "theme": "dark",',
    '  "plugins": ["./user-plugin", "./.opencode/dogent/plugin-old"]',
    "}",
    "",
  ].join("\n");
  write(join(root, configPath), drifted);
  const before = snapshot(root);

  const blocked = await runSync(root, pkg, ["--json"]);
  assert.equal(blocked.exitCode, 1, JSON.stringify(blocked.response));
  assert.ok(blocked.response.data.conflicts.includes(configPath));
  assert.deepEqual(snapshot(root), before);

  const forced = await runSync(root, pkg, ["--force", "--yes", "--json"]);
  assert.equal(forced.exitCode, 0, JSON.stringify(forced.response));
  assert.ok(forced.response.data.configEntriesForcedRestores.includes(configPath));
  const restored = readFileSync(join(root, configPath), "utf8");
  assert.ok(restored.includes("// keep this comment"));
  assert.ok(restored.includes('"theme": "dark"'));
  assert.ok(restored.includes('"./user-plugin"'));
  assert.ok(restored.includes('"./.opencode/dogent/plugin"'));
  assert.ok(forced.response.data.backups.some((p: string) => p.includes("opencode.jsonc")));
  const backup = forced.response.data.backups.find((p: string) =>
    p.includes("opencode.jsonc"),
  );
  assert.equal(readFileSync(join(root, backup), "utf8"), drifted);
});

test("sync handles orphan creation, retention, reintroduction and pruning", async () => {
  const pkg1 = packageFixture("dogent-sync-orphan-v1-", { version: "1.0.0" });
  const retiredId = "dogent-clarify";
  const retiredPath = `.opencode/skills/${retiredId}/SKILL.md`;
  const pkg2 = packageFixture("dogent-sync-orphan-v2-", {
    version: "2.0.0",
    removedSkills: [retiredId],
  });
  const root = tempDir("dogent-sync-orphan-");
  assert.equal((await runInit(root, pkg1)).exitCode, 0);
  const oldBytes = readFileSync(join(root, retiredPath));

  const createOrphan = await runSync(root, pkg2, ["--json"], {
    packageVersion: "2.0.0",
  });
  assert.equal(createOrphan.exitCode, 0, JSON.stringify(createOrphan.response));
  assert.ok(createOrphan.response.data.removedToOrphans.includes(retiredPath));
  assert.equal(lstatSync(join(root, retiredPath)).isFile(), true);
  const lockAfterOrphan = JSON.parse(
    readFileSync(join(root, "dogent.lock.json"), "utf8"),
  );
  assert.equal(lockAfterOrphan.artifacts.some((a: any) => a.path === retiredPath), false);
  const orphanRecord = lockAfterOrphan.orphanedArtifacts.find(
    (o: any) => o.path === retiredPath,
  );
  assert.equal(orphanRecord.orphanedInPackageVersion, "2.0.0");
  assert.equal(orphanRecord.orphanedAt, new Date(NOW_MS).toISOString());

  const retain = await runSync(root, pkg2, ["--json"], {
    packageVersion: "2.0.0",
  });
  assert.equal(retain.exitCode, 0, JSON.stringify(retain.response));
  assert.ok(retain.response.data.orphaned.includes(retiredPath));
  assert.ok(
    retain.response.diagnostics.some((d: any) => d.code === "SYNC_ORPHAN_UNCHANGED"),
  );
  assert.deepEqual(readFileSync(join(root, retiredPath)), oldBytes);
  const lockRetained = JSON.parse(
    readFileSync(join(root, "dogent.lock.json"), "utf8"),
  );
  assert.deepEqual(
    lockRetained.orphanedArtifacts.find((o: any) => o.path === retiredPath),
    orphanRecord,
  );

  const pkg3 = packageFixture("dogent-sync-orphan-v3-", {
    version: "3.0.0",
    skillBodySuffix: " v3",
  });
  const reintroduce = await runSync(root, pkg3, ["--json"], {
    packageVersion: "3.0.0",
  });
  assert.equal(reintroduce.exitCode, 0, JSON.stringify(reintroduce.response));
  assert.ok(reintroduce.response.data.reintroduced.includes(retiredPath));
  assert.equal(
    readFileSync(join(root, retiredPath), "utf8"),
    readFileSync(join(pkg3, `assets/skills/${retiredId}/SKILL.md`), "utf8"),
  );
  const lockReadopted = JSON.parse(
    readFileSync(join(root, "dogent.lock.json"), "utf8"),
  );
  assert.ok(lockReadopted.artifacts.some((a: any) => a.path === retiredPath));
  assert.equal(
    lockReadopted.orphanedArtifacts.some((o: any) => o.path === retiredPath),
    false,
  );

  const pkg4 = packageFixture("dogent-sync-orphan-v4-", {
    version: "4.0.0",
    removedSkills: [retiredId],
  });
  assert.equal(
    (await runSync(root, pkg4, ["--json"], { packageVersion: "4.0.0" })).exitCode,
    0,
  );
  unlinkSync(join(root, retiredPath));
  const prune = await runSync(root, pkg4, ["--json"], { packageVersion: "4.0.0" });
  assert.equal(prune.exitCode, 0, JSON.stringify(prune.response));
  assert.ok(prune.response.data.prunedOrphans.includes(retiredPath));
  const lockPruned = JSON.parse(
    readFileSync(join(root, "dogent.lock.json"), "utf8"),
  );
  assert.equal(
    lockPruned.orphanedArtifacts.some((o: any) => o.path === retiredPath),
    false,
  );
});

test("sync rejects reintroduced orphan drift even with force", async () => {
  const pkg1 = packageFixture("dogent-sync-orphan-drift-v1-", { version: "1.0.0" });
  const retiredId = "dogent-clarify";
  const retiredPath = `.opencode/skills/${retiredId}/SKILL.md`;
  const pkg2 = packageFixture("dogent-sync-orphan-drift-v2-", {
    version: "2.0.0",
    removedSkills: [retiredId],
  });
  const root = tempDir("dogent-sync-orphan-drift-");
  assert.equal((await runInit(root, pkg1)).exitCode, 0);
  assert.equal(
    (await runSync(root, pkg2, ["--json"], { packageVersion: "2.0.0" })).exitCode,
    0,
  );
  write(join(root, retiredPath), "manual orphan edit\n");
  const before = snapshot(root);
  const pkg3 = packageFixture("dogent-sync-orphan-drift-v3-", {
    version: "3.0.0",
    skillBodySuffix: " v3",
  });
  const result = await runSync(root, pkg3, ["--force", "--yes", "--json"], {
    packageVersion: "3.0.0",
  });
  assert.equal(result.exitCode, 1, JSON.stringify(result.response));
  assert.ok(result.response.data.conflicts.includes(retiredPath));
  assert.ok(
    result.response.diagnostics.some(
      (d: any) => d.code === "ORPHAN_REINTRODUCED_LOCAL_DRIFT",
    ),
  );
  assert.deepEqual(snapshot(root), before);
});

test("sync conflicts on non-regular targets and reserved dogent skill namespaces with zero writes", async () => {
  const pkg1 = packageFixture("dogent-sync-conflict-v1-", { version: "1.0.0" });
  const root = tempDir("dogent-sync-conflict-");
  assert.equal((await runInit(root, pkg1)).exitCode, 0);
  const target = ".opencode/skills/dogent-test-first/SKILL.md";
  rmSync(join(root, target));
  mkdirSync(join(root, target));
  write(join(root, target, "nested"), "file\n");
  const beforeNonRegular = snapshot(root);
  const nonRegular = await runSync(root, pkg1, ["--force", "--yes", "--json"]);
  assert.equal(nonRegular.exitCode, 1, JSON.stringify(nonRegular.response));
  assert.ok(nonRegular.response.data.conflicts.includes(target));
  assert.deepEqual(snapshot(root), beforeNonRegular);

  const root2 = tempDir("dogent-sync-namespace-");
  assert.equal((await runInit(root2, pkg1)).exitCode, 0);
  mkdirSync(join(root2, ".opencode/skills/dogent-unowned"), { recursive: true });
  const beforeNamespace = snapshot(root2);
  const namespace = await runSync(root2, pkg1, ["--force", "--yes", "--json"]);
  assert.equal(namespace.exitCode, 1, JSON.stringify(namespace.response));
  assert.ok(
    namespace.response.diagnostics.some(
      (d: any) => d.code === "RESERVED_DOGENT_SKILL_NAMESPACE_COLLISION",
    ),
  );
  assert.deepEqual(snapshot(root2), beforeNamespace);
});

test("sync reconciles new assets, unowned collisions and managed blocks with range-preserving force", async () => {
  const pkg1 = packageFixture("dogent-sync-block-v1-", { version: "1.0.0" });
  const root = tempDir("dogent-sync-block-");
  assert.equal((await runInit(root, pkg1)).exitCode, 0);

  // Treat an existing package artifact as newly shipped by removing its lock ownership.
  const newAsset = ".opencode/agents/dogent-executor.md";
  const lock = JSON.parse(readFileSync(join(root, "dogent.lock.json"), "utf8"));
  lock.artifacts = lock.artifacts.filter((a: any) => a.path !== newAsset);
  write(join(root, "dogent.lock.json"), `${JSON.stringify(lock)}\n`);
  unlinkSync(join(root, newAsset));
  // Remove a block to verify missing restoration.
  rmSync(join(root, ".gitignore"));
  // Drift inside the AGENTS managed block while preserving user bytes outside.
  const userPrefix = "User instructions.\n\n";
  const agentsBefore = readFileSync(join(root, "AGENTS.md"), "utf8");
  write(
    join(root, "AGENTS.md"),
    `${userPrefix}<!-- dogent:begin -->\n## drifted\n<!-- dogent:end -->\n`,
  );

  const blocked = await runSync(root, pkg1, ["--json"]);
  assert.equal(blocked.exitCode, 1, JSON.stringify(blocked.response));
  assert.ok(blocked.response.data.conflicts.includes("AGENTS.md"));
  assert.equal(blocked.response.data.newAssets.includes(newAsset), false);
  assert.equal(dirExists(join(root, ".gitignore")), false);
  assert.equal(dirExists(join(root, newAsset)), false);
  assert.equal(readFileSync(join(root, "AGENTS.md"), "utf8"), `${userPrefix}<!-- dogent:begin -->\n## drifted\n<!-- dogent:end -->\n`);

  // Fresh root to test success path with new asset, missing block and forced block restore.
  const root2 = tempDir("dogent-sync-block-ok-");
  assert.equal((await runInit(root2, pkg1)).exitCode, 0);
  const lock2 = JSON.parse(readFileSync(join(root2, "dogent.lock.json"), "utf8"));
  lock2.artifacts = lock2.artifacts.filter((a: any) => a.path !== newAsset);
  write(join(root2, "dogent.lock.json"), `${JSON.stringify(lock2)}\n`);
  unlinkSync(join(root2, newAsset));
  rmSync(join(root2, ".gitignore"));
  write(
    join(root2, "AGENTS.md"),
    `${userPrefix}<!-- dogent:begin -->\n## drifted\n<!-- dogent:end -->\n`,
  );
  const result = await runSync(root2, pkg1, ["--force", "--yes", "--json"]);
  assert.equal(result.exitCode, 0, JSON.stringify(result.response));
  assert.ok(result.response.data.newAssets.includes(newAsset));
  assert.ok(result.response.data.restoredMissing.includes(".gitignore"));
  assert.ok(result.response.data.forcedRestores.includes("AGENTS.md"));
  assertDisjoint(result.response.data);
  assert.equal(readFileSync(join(root2, newAsset), "utf8"), readFileSync(join(pkg1, "assets/agents/dogent-executor.md"), "utf8"));
  assert.equal(readFileSync(join(root2, ".gitignore"), "utf8"), GITIGNORE_BLOCK);
  assert.equal(
    readFileSync(join(root2, "AGENTS.md"), "utf8"),
    `${userPrefix}${AGENTS_BLOCK}`,
  );
  assert.ok(result.response.data.backups.some((p: string) => p.includes("AGENTS.md")));

  // Unowned existing destination for a newly shipped asset is never adopted, even with force.
  const root3 = tempDir("dogent-sync-collision-");
  assert.equal((await runInit(root3, pkg1)).exitCode, 0);
  const lock3 = JSON.parse(readFileSync(join(root3, "dogent.lock.json"), "utf8"));
  lock3.artifacts = lock3.artifacts.filter((a: any) => a.path !== newAsset);
  write(join(root3, "dogent.lock.json"), `${JSON.stringify(lock3)}\n`);
  write(join(root3, newAsset), "user content\n");
  const before = snapshot(root3);
  const collision = await runSync(root3, pkg1, ["--force", "--yes", "--json"]);
  assert.equal(collision.exitCode, 1, JSON.stringify(collision.response));
  assert.ok(collision.response.data.conflicts.includes(newAsset));
  assert.ok(
    collision.response.diagnostics.some(
      (d: any) => d.code === "UNOWNED_NEW_ASSET_COLLISION",
    ),
  );
  assert.deepEqual(snapshot(root3), before);
  assert.notEqual(agentsBefore.length, 0);
});

test("sync dry-run blocks on lock or pending transaction while normal sync recovers pending transactions", async () => {
  const pkg = packageFixture("dogent-sync-recovery-pkg-", { version: "1.0.0" });
  const root = tempDir("dogent-sync-recovery-");
  assert.equal((await runInit(root, pkg)).exitCode, 0);
  const target = ".opencode/skills/dogent-roadmap/SKILL.md";
  const original = readFileSync(join(root, target), "utf8");
  const staged = stageTransaction(root, {
    command: "fake",
    targets: [{ path: target, content: "interrupted write\n" }],
    transactionId: "fake-pending",
    now: () => NOW_MS,
  });
  assert.equal(staged.ok, true);
  const beforeDry = snapshot(root);
  const dry = await runSync(root, pkg, ["--dry-run", "--json"]);
  assert.equal(dry.exitCode, 2, JSON.stringify(dry.response));
  assert.ok(
    dry.response.diagnostics.some((d: any) => d.code === "SYNC_RECOVERY_REQUIRED"),
  );
  assert.deepEqual(snapshot(root), beforeDry);

  const result = await runSync(root, pkg, ["--json"]);
  assert.equal(result.exitCode, 0, JSON.stringify(result.response));
  assert.equal(readFileSync(join(root, target), "utf8"), original);
  assert.equal(dirExists(join(root, ".dogent/transactions/fake-pending")), false);
});

function dirExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

test("sync rejects usage errors and malformed managed-block markers even with force", async () => {
  const pkg = packageFixture("dogent-sync-usage-pkg-", { version: "1.0.0" });
  const root = tempDir("dogent-sync-usage-");
  assert.equal((await runInit(root, pkg)).exitCode, 0);
  const before = snapshot(root);
  const badFlag = await runSync(root, pkg, ["--bogus", "--json"]);
  assert.equal(badFlag.exitCode, 2, JSON.stringify(badFlag.response));
  assert.ok(
    badFlag.response.diagnostics.some((d: any) => d.code === "USAGE_UNKNOWN_FLAG"),
  );
  assert.deepEqual(snapshot(root), before);

  const gitignore = readFileSync(join(root, ".gitignore"), "utf8");
  write(join(root, ".gitignore"), gitignore.replace("# dogent:end\n", ""));
  const beforeMalformed = snapshot(root);
  const malformed = await runSync(root, pkg, ["--force", "--yes", "--json"]);
  assert.equal(malformed.exitCode, 1, JSON.stringify(malformed.response));
  assert.ok(malformed.response.data.conflicts.includes(".gitignore"));
  assert.deepEqual(snapshot(root), beforeMalformed);
});

test("sync respects agents-md target isolation and does not touch AGENTS.md when omitted", async () => {
  const pkg = packageFixture("dogent-sync-agents-pkg-", { version: "1.0.0" });
  const root = tempDir("dogent-sync-agents-");
  const init = await runInit(root, pkg, ["--targets", "opencode", "--yes", "--json"]);
  assert.equal(init.exitCode, 0, JSON.stringify(init.response));
  write(join(root, "AGENTS.md"), "project owned agents\n");
  const before = readFileSync(join(root, "AGENTS.md"));
  const result = await runSync(root, pkg, ["--json"]);
  assert.equal(result.exitCode, 0, JSON.stringify(result.response));
  assert.deepEqual(readFileSync(join(root, "AGENTS.md")), before);
});

test("sync rejects target set mismatch with zero writes", async () => {
  const pkg = packageFixture("dogent-sync-target-pkg-", { version: "1.0.0" });
  const root = tempDir("dogent-sync-target-");
  assert.equal((await runInit(root, pkg)).exitCode, 0);
  const config = JSON.parse(readFileSync(join(root, "dogent.config.json"), "utf8"));
  config.agents.targets = ["agents-md"];
  config.opencode = {};
  config.workflow.gate.enabled = false;
  write(join(root, "dogent.config.json"), `${JSON.stringify(config, null, 2)}\n`);
  const before = snapshot(root);
  const result = await runSync(root, pkg, ["--force", "--yes", "--json"]);
  assert.equal(result.exitCode, 1, JSON.stringify(result.response));
  assert.ok(
    result.response.diagnostics.some(
      (d: any) => d.code === "TARGET_SET_CHANGED_REINSTALL_REQUIRED",
    ),
  );
  assert.deepEqual(snapshot(root), before);
});
