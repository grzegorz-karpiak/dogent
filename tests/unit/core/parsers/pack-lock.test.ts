import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { runCli } from "../../../../src/cli.js";
import { createCheckCommand } from "../../../../src/commands/check.js";
import {
  sortDiagnostics,
  type Diagnostic,
} from "../../../../src/core/diagnostics.js";
import type { Lockfile } from "../../../../src/core/parsers/lock.js";
import { parseManagedBlock } from "../../../../src/core/parsers/managed-block.js";
import {
  PACK_COLLISION_DIAGNOSTIC_CODES,
  PACK_LOCK_DIAGNOSTIC_CODES,
  PACK_LOCK_FILE,
  PACK_LOCKFILE_VERSION,
  PACK_STATE_DIAGNOSTIC_CODES,
  computePackContentSha256,
  parsePackLock,
  validatePackState,
  type PackFileRecord,
  type PackLock,
  type PackLockParseOptions,
  type PackStateSnapshot,
} from "../../../../src/core/parsers/pack-lock.js";
import {
  validateProject,
  type CoreValidationInput,
} from "../../../../src/core/validation.js";
import { canonicalTextHash } from "../../../../src/io/manifest.js";
import { loadPackState } from "../../../../src/io/pack-state.js";

const SKILL_PATH = ".opencode/skills/backend-api-design";
const SKILL_MD_PATH = `${SKILL_PATH}/SKILL.md`;
const REFERENCE_PATH = `${SKILL_PATH}/references/api.md`;
const SKILL_MD =
  "---\n" +
  "name: backend-api-design\n" +
  "description: Designs backend APIs.\n" +
  "---\n\n" +
  "## When to use\nUse for API design.\n";
const REFERENCE = "API notes.\r\nSecond line.\r\n";

interface FixtureSource {
  kind: string;
  locator: string;
  commit?: string;
}

interface FixtureSkill {
  id: string;
  path: string;
  files: PackFileRecord[];
}

interface FixturePack {
  id: string;
  manifestVersion: number;
  version: string;
  source: FixtureSource;
  manifestSha256: string;
  contentSha256: string;
  skills: FixtureSkill[];
}

interface FixtureLock {
  lockfileVersion: number;
  packs: FixturePack[];
}

function sha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function setField(target: object, key: string, value: unknown): void {
  (target as Record<string, unknown>)[key] = value;
}

function deleteField(target: object, key: string): void {
  delete (target as Record<string, unknown>)[key];
}

function makePack(
  packId: string,
  skillName: string,
  source: FixtureSource = { kind: "local", locator: `packs/${packId}` },
): FixturePack {
  const skillId = `${packId}-${skillName}`;
  const skillPath = `.opencode/skills/${skillId}`;
  const files: PackFileRecord[] = [
    { path: `${skillPath}/SKILL.md`, sha256: sha256(SKILL_MD) },
    {
      path: `${skillPath}/references/api.md`,
      sha256: sha256(REFERENCE),
    },
  ];
  return {
    id: packId,
    manifestVersion: 1,
    version: "0.1.0",
    source,
    manifestSha256: sha256("manifest bytes\n"),
    contentSha256: computePackContentSha256(files),
    skills: [{ id: skillId, path: skillPath, files }],
  };
}

function basePack(): FixturePack {
  return makePack("backend", "api-design");
}

function baseLock(): FixtureLock {
  return { lockfileVersion: 1, packs: [basePack()] };
}

function mutatedLock(mutator: (lock: FixtureLock) => void): string {
  const lock = cloneJson(baseLock());
  mutator(lock);
  return JSON.stringify(lock);
}

function assertCanonical(diagnostics: readonly Diagnostic[]): void {
  assert.deepEqual(diagnostics, sortDiagnostics(diagnostics));
  for (const diagnostic of diagnostics) {
    assert.equal(diagnostic.category, "project-skills");
    assert.equal(diagnostic.severity, "error");
    assert.equal(diagnostic.line, null);
    assert.ok(diagnostic.message.length > 0);
    assert.ok(
      diagnostic.remediation !== null && diagnostic.remediation.length > 0,
    );
    assert.ok(diagnostic.path !== null);
  }
}

function codesOf(diagnostics: readonly Diagnostic[]): string[] {
  return diagnostics.map((diagnostic) => diagnostic.code);
}

function assertRejected(
  input: string | Uint8Array,
  expectedCode: string,
  options?: PackLockParseOptions,
): Diagnostic[] {
  const result = parsePackLock(input, options);
  assert.equal(result.lock, null);
  assert.ok(
    codesOf(result.diagnostics).includes(expectedCode),
    `expected ${expectedCode}, got ${codesOf(result.diagnostics).join(", ")}`,
  );
  assertCanonical(result.diagnostics);
  return result.diagnostics;
}

function parsedBaseLock(): PackLock {
  const parsed = parsePackLock(JSON.stringify(baseLock()));
  if (parsed.lock === null) {
    throw new Error(codesOf(parsed.diagnostics).join(", "));
  }
  return parsed.lock;
}

function validSnapshot(lock: PackLock): PackStateSnapshot {
  const files = lock.packs.flatMap((pack) =>
    pack.skills.flatMap((skill) =>
      skill.files.map((file) => ({
        path: file.path,
        kind: "file" as const,
        sha256: file.sha256,
      })),
    ),
  );
  return { files, unexpectedFiles: [] };
}

function packProjectFiles(lock: FixtureLock): Record<string, string> {
  const contents: Record<string, string> = {};
  for (const pack of lock.packs) {
    for (const skill of pack.skills) {
      contents[`${skill.path}/SKILL.md`] = SKILL_MD;
      contents[`${skill.path}/references/api.md`] = REFERENCE;
    }
  }
  return contents;
}

function writePackProject(
  root: string,
  lock: FixtureLock,
  contents: Record<string, string>,
): void {
  writeFileSync(join(root, PACK_LOCK_FILE), `${JSON.stringify(lock, null, 2)}\n`);
  for (const [relativePath, content] of Object.entries(contents)) {
    const absolute = join(root, relativePath);
    mkdirSync(dirname(absolute), { recursive: true });
    writeFileSync(absolute, content);
  }
}

function tempRoot(prefix: string): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

function writeInstalledProject(root: string): void {
  const fixturePath = new URL(
    "../../../../../tests/fixtures/parity/cases.json",
    import.meta.url,
  );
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
  const parityCase = fixture.cases.find(
    (item) => item.name === "valid-full-installation",
  );
  if (parityCase === undefined) throw new Error("missing parity fixture");
  const input = parityCase.input;
  mkdirSync(join(root, "docs"), { recursive: true });
  writeFileSync(join(root, "dogent.config.json"), input.config);
  writeFileSync(join(root, "docs/ROADMAP.md"), input.roadmap);
  writeFileSync(join(root, "docs/BACKLOG.md"), input.backlog);
  const agentsMd = input.managedBlocks?.agentsMd;
  const gitignore = input.managedBlocks?.gitignore;
  if (typeof agentsMd !== "string" || typeof gitignore !== "string") {
    throw new Error("missing parity managed blocks");
  }
  writeFileSync(join(root, "AGENTS.md"), agentsMd);
  writeFileSync(join(root, ".gitignore"), gitignore);
  if (typeof input.opencodeConfig === "string") {
    writeFileSync(join(root, "opencode.jsonc"), input.opencodeConfig);
  }
  if (typeof input.activePlan === "string") {
    writeFileSync(join(root, "docs/PLAN.md"), input.activePlan);
  }
  if (typeof input.approvals === "string") {
    mkdirSync(join(root, ".dogent"), { recursive: true });
    writeFileSync(join(root, ".dogent/approvals.json"), input.approvals);
  }
  const lock = JSON.parse(input.lock) as {
    managedBlocks: Array<{ id: string; sha256: string }>;
  };
  for (const block of lock.managedBlocks) {
    const id = block.id === "dogent" ? "dogent" : "dogent-gitignore";
    const content = id === "dogent" ? agentsMd : gitignore;
    const parsed = parseManagedBlock(content, { id, required: true });
    if (parsed.block === null) throw new Error("invalid parity managed block");
    const hashed = canonicalTextHash(parsed.block.block);
    if (!hashed.ok) throw new Error("invalid parity block encoding");
    block.sha256 = hashed.sha256;
  }
  writeFileSync(
    join(root, "dogent.lock.json"),
    `${JSON.stringify(lock, null, 2)}\n`,
  );
}

function baseValidationInput(): CoreValidationInput {
  const fixturePath = new URL(
    "../../../../../tests/fixtures/parity/cases.json",
    import.meta.url,
  );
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
  const parityCase = fixture.cases.find(
    (item) => item.name === "valid-full-installation",
  );
  if (parityCase === undefined) throw new Error("missing parity fixture");
  const input = parityCase.input;
  return {
    config: input.config,
    lock: input.lock,
    roadmap: input.roadmap,
    backlog: input.backlog,
    activePlan: input.activePlan ?? null,
    approvals: input.approvals ?? null,
    archives: [],
    managedBlocks: input.managedBlocks,
    opencodeConfig: input.opencodeConfig ?? null,
  };
}

interface CheckResponse {
  status: string;
  data: {
    checkedDocuments: string[];
    managedArtifacts: { valid: number; missing: number; modified: number };
    packageVersion: { installed: string; locked: string; matches: boolean };
    frozen: boolean;
  };
  diagnostics: Diagnostic[];
}

async function runCheck(root: string): Promise<{
  exitCode: number;
  response: CheckResponse;
}> {
  const result = await runCli(["check", "--json"], {
    cwd: root,
    registry: [createCheckCommand({ packageVersion: "0.0.0" })],
    stdout: () => {},
    stderr: () => {},
  });
  return {
    exitCode: result.exitCode,
    response: result.response as unknown as CheckResponse,
  };
}

test("pack lock constants and diagnostic code lists are closed", () => {
  assert.equal(PACK_LOCK_FILE, "dogent.pack-lock.json");
  assert.equal(PACK_LOCKFILE_VERSION, 1);
  assert.deepEqual([...PACK_LOCK_DIAGNOSTIC_CODES], [
    "PACK_LOCK_KEY_MISSING",
    "PACK_LOCK_KEY_UNKNOWN",
    "PACK_LOCK_VERSION_INVALID",
    "PACK_LOCK_PACKS_INVALID",
    "PACK_LOCK_ENTRY_INVALID",
    "PACK_LOCK_ID_INVALID",
    "PACK_LOCK_ID_RESERVED",
    "PACK_LOCK_ID_DUPLICATE",
    "PACK_LOCK_MANIFEST_VERSION_INVALID",
    "PACK_LOCK_VERSION_VALUE_INVALID",
    "PACK_LOCK_SOURCE_INVALID",
    "PACK_LOCK_SOURCE_LOCATOR_INVALID",
    "PACK_LOCK_SOURCE_COMMIT_INVALID",
    "PACK_LOCK_SHA256_INVALID",
    "PACK_LOCK_CONTENT_HASH_MISMATCH",
    "PACK_LOCK_SKILLS_INVALID",
    "PACK_LOCK_SKILL_ENTRY_INVALID",
    "PACK_LOCK_SKILL_ID_INVALID",
    "PACK_LOCK_SKILL_ID_RESERVED",
    "PACK_LOCK_SKILL_ID_DUPLICATE",
    "PACK_LOCK_SKILL_PATH_INVALID",
    "PACK_LOCK_SKILL_PATH_MISMATCH",
    "PACK_LOCK_SKILL_PATH_DUPLICATE",
    "PACK_LOCK_FILES_INVALID",
    "PACK_LOCK_FILE_ENTRY_INVALID",
    "PACK_LOCK_FILE_PATH_INVALID",
    "PACK_LOCK_FILE_PATH_OUTSIDE_SKILL",
    "PACK_LOCK_FILE_PATH_DUPLICATE",
    "PACK_LOCK_FILE_PATH_OVERLAP",
    "PACK_LOCK_SKILL_MD_MISSING",
  ]);
  assert.deepEqual([...PACK_STATE_DIAGNOSTIC_CODES], [
    "PACK_STATE_FILE_MISSING",
    "PACK_STATE_FILE_MODIFIED",
    "PACK_STATE_FILE_NON_REGULAR",
    "PACK_STATE_FILE_READ_ERROR",
    "PACK_STATE_UNEXPECTED_FILE",
    "PACK_STATE_CONTENT_HASH_MISMATCH",
  ]);
  assert.deepEqual([...PACK_COLLISION_DIAGNOSTIC_CODES], [
    "PACK_COLLISION_CORE_ARTIFACT",
    "PACK_COLLISION_PROJECT_SKILL",
  ]);
});

test("computePackContentSha256 hashes canonical sorted path/hash lines", () => {
  const first = "1".repeat(64);
  const second = "2".repeat(64);
  const expected = createHash("sha256")
    .update(`a/file.md\u0000${first}\nb/SKILL.md\u0000${second}\n`, "utf8")
    .digest("hex");
  const files = [
    { path: "b/SKILL.md", sha256: second },
    { path: "a/file.md", sha256: first },
  ];
  assert.equal(computePackContentSha256(files), expected);
  assert.equal(computePackContentSha256([...files].reverse()), expected);
  assert.equal(computePackContentSha256([]), sha256(""));
});

test("parses valid local, git, empty and multi-pack lockfiles", () => {
  const parsed = parsePackLock(JSON.stringify(baseLock()));
  assert.deepEqual(parsed.diagnostics, []);
  assert.ok(parsed.lock !== null);
  assert.equal(parsed.lock.lockfileVersion, 1);
  assert.equal(parsed.lock.packs.length, 1);
  assert.equal(parsed.lock.packs[0]?.id, "backend");
  assert.deepEqual(parsed.lock.packs[0]?.source, {
    kind: "local",
    locator: "packs/backend",
  });
  assert.deepEqual(parsed.lock.packs[0]?.skills[0]?.files, [
    { path: SKILL_MD_PATH, sha256: sha256(SKILL_MD) },
    { path: REFERENCE_PATH, sha256: sha256(REFERENCE) },
  ]);

  const fromBytes = parsePackLock(
    new TextEncoder().encode(JSON.stringify(baseLock())),
    { path: "packs/custom.pack-lock.json" },
  );
  assert.deepEqual(fromBytes, parsed);

  const git40 = cloneJson(baseLock());
  git40.packs[0]!.source = {
    kind: "git",
    locator: "git@github.com:org/backend.git",
    commit: "a".repeat(40),
  };
  const parsedGit = parsePackLock(JSON.stringify(git40));
  assert.ok(parsedGit.lock !== null);
  assert.deepEqual(parsedGit.lock.packs[0]?.source, git40.packs[0]!.source);

  const git64 = cloneJson(baseLock());
  git64.packs[0]!.source = {
    kind: "git",
    locator: "https://github.com/org/backend.git",
    commit: "b".repeat(64),
  };
  assert.ok(parsePackLock(JSON.stringify(git64)).lock !== null);

  const absoluteLocal = cloneJson(baseLock());
  absoluteLocal.packs[0]!.source = {
    kind: "local",
    locator: "/opt/packs/backend",
  };
  assert.ok(parsePackLock(JSON.stringify(absoluteLocal)).lock !== null);

  const empty = parsePackLock(
    JSON.stringify({ lockfileVersion: 1, packs: [] }),
  );
  assert.deepEqual(empty, {
    lock: { lockfileVersion: 1, packs: [] },
    diagnostics: [],
  });

  const multi = parsePackLock(
    JSON.stringify({
      lockfileVersion: 1,
      packs: [makePack("zeta", "tools"), makePack("alpha", "docs")],
    }),
  );
  assert.ok(multi.lock !== null);
  assert.deepEqual(
    multi.lock.packs.map((pack) => pack.id),
    ["alpha", "zeta"],
  );

  const maxLength = parsePackLock(
    JSON.stringify({
      lockfileVersion: 1,
      packs: [makePack("a".repeat(30), "b".repeat(33))],
    }),
  );
  assert.ok(maxLength.lock !== null);
  assert.equal(maxLength.lock.packs[0]?.skills[0]?.id.length, 64);
});

test("delegates strict JSON errors with the pack lock path and category", () => {
  const duplicate =
    '{"lockfileVersion":1,"lockfileVersion":1,"packs":[]}';
  const result = parsePackLock(duplicate, {
    path: "packs/custom.pack-lock.json",
  });
  assert.equal(result.lock, null);
  assert.ok(codesOf(result.diagnostics).includes("STRICT_JSON_DUPLICATE_KEY"));
  assert.equal(result.diagnostics[0]?.path, "packs/custom.pack-lock.json");
  assert.equal(result.diagnostics[0]?.category, "project-skills");
  assert.deepEqual(result.diagnostics, sortDiagnostics(result.diagnostics));
  for (const diagnostic of result.diagnostics) {
    assert.equal(diagnostic.severity, "error");
    assert.ok(diagnostic.message.length > 0);
    assert.ok(
      diagnostic.remediation !== null && diagnostic.remediation.length > 0,
    );
  }
});

test("rejects root, pack and nested schema violations", () => {
  assertRejected(
    '{"lockfileVersion":2,"packs":[]}',
    "PACK_LOCK_VERSION_INVALID",
  );
  assertRejected(
    '{"lockfileVersion":1}',
    "PACK_LOCK_KEY_MISSING",
  );
  assertRejected(
    '{"lockfileVersion":1,"packs":[],"extra":true}',
    "PACK_LOCK_KEY_UNKNOWN",
  );
  assertRejected(
    '{"lockfileVersion":1,"packs":{}}',
    "PACK_LOCK_PACKS_INVALID",
  );
  assertRejected(
    '{"lockfileVersion":1,"packs":[null]}',
    "PACK_LOCK_ENTRY_INVALID",
  );
  assertRejected(
    mutatedLock((lock) => {
      deleteField(lock.packs[0]!, "version");
    }),
    "PACK_LOCK_KEY_MISSING",
  );
  assertRejected(
    mutatedLock((lock) => {
      setField(lock.packs[0]!, "unexpected", true);
    }),
    "PACK_LOCK_KEY_UNKNOWN",
  );
  assertRejected(
    mutatedLock((lock) => {
      setField(lock.packs[0]!, "manifestVersion", 2);
    }),
    "PACK_LOCK_MANIFEST_VERSION_INVALID",
  );
  assertRejected(
    mutatedLock((lock) => {
      setField(lock.packs[0]!, "version", "1.2");
    }),
    "PACK_LOCK_VERSION_VALUE_INVALID",
  );
});

test("validates local and git source constraints", () => {
  assertRejected(
    mutatedLock((lock) => {
      lock.packs[0]!.source = {
        kind: "local",
        locator: "packs/backend",
        commit: "a".repeat(40),
      };
    }),
    "PACK_LOCK_KEY_UNKNOWN",
  );
  for (const locator of [
    "../outside",
    "packs/../outside",
    "packs\\backend",
    "./packs/backend",
    "packs/./backend",
    "packs//backend",
    "packs/backend/",
    "/",
    "C:/packs/backend",
    "packs/\u0000bad",
    "packs/\nbad",
  ]) {
    assertRejected(
      mutatedLock((lock) => {
        lock.packs[0]!.source = { kind: "local", locator };
      }),
      "PACK_LOCK_SOURCE_LOCATOR_INVALID",
    );
  }
  assertRejected(
    mutatedLock((lock) => {
      lock.packs[0]!.source = { kind: "svn", locator: "repo" };
    }),
    "PACK_LOCK_SOURCE_INVALID",
  );
  assertRejected(
    mutatedLock((lock) => {
      setField(lock.packs[0]!, "source", "packs/backend");
    }),
    "PACK_LOCK_SOURCE_INVALID",
  );
  assertRejected(
    mutatedLock((lock) => {
      lock.packs[0]!.source = {
        kind: "git",
        locator: "https://github.com/org/backend.git",
      };
    }),
    "PACK_LOCK_KEY_MISSING",
  );
  for (const commit of [
    `${"ABC".repeat(13)}A`,
    "a".repeat(39),
    "g".repeat(40),
    "a".repeat(41),
  ]) {
    assertRejected(
      mutatedLock((lock) => {
        lock.packs[0]!.source = {
          kind: "git",
          locator: "https://github.com/org/backend.git",
          commit,
        };
      }),
      "PACK_LOCK_SOURCE_COMMIT_INVALID",
    );
  }
  for (const locator of [
    "https://user:pass@github.com/org/backend.git",
    "https://token@github.com/org/backend.git",
    "ssh://git@github.com/org/backend.git",
    "https://github.com/org/backend.git\n",
    "https://github.com/org/\u0000backend.git",
  ]) {
    assertRejected(
      mutatedLock((lock) => {
        lock.packs[0]!.source = {
          kind: "git",
          locator,
          commit: "a".repeat(40),
        };
      }),
      "PACK_LOCK_SOURCE_LOCATOR_INVALID",
    );
  }
});

test("validates pack IDs, hashes and content hash integrity", () => {
  for (const id of ["dogent", "core"]) {
    assertRejected(
      mutatedLock((lock) => {
        lock.packs[0]!.id = id;
      }),
      "PACK_LOCK_ID_RESERVED",
    );
  }
  for (const id of ["", "Backend", "1backend", "back_end", "backend--x"]) {
    assertRejected(
      mutatedLock((lock) => {
        lock.packs[0]!.id = id;
      }),
      "PACK_LOCK_ID_INVALID",
    );
  }
  assertRejected(
    JSON.stringify({
      lockfileVersion: 1,
      packs: [
        makePack("backend", "api-design"),
        makePack("backend", "other-skill"),
      ],
    }),
    "PACK_LOCK_ID_DUPLICATE",
  );
  for (const field of ["manifestSha256", "contentSha256"] as const) {
    assertRejected(
      mutatedLock((lock) => {
        setField(lock.packs[0]!, field, "A".repeat(64));
      }),
      "PACK_LOCK_SHA256_INVALID",
    );
    assertRejected(
      mutatedLock((lock) => {
        setField(lock.packs[0]!, field, "a".repeat(63));
      }),
      "PACK_LOCK_SHA256_INVALID",
    );
  }
  assertRejected(
    mutatedLock((lock) => {
      lock.packs[0]!.contentSha256 = "0".repeat(64);
    }),
    "PACK_LOCK_CONTENT_HASH_MISMATCH",
  );
});

test("validates installed skill IDs, ownership paths and files", () => {
  assertRejected(
    mutatedLock((lock) => {
      lock.packs[0]!.skills[0]!.id = "dogent-roadmap";
      lock.packs[0]!.skills[0]!.path = ".opencode/skills/dogent-roadmap";
    }),
    "PACK_LOCK_SKILL_ID_RESERVED",
  );
  assertRejected(
    mutatedLock((lock) => {
      lock.packs[0]!.skills[0]!.id = "other-api-design";
      lock.packs[0]!.skills[0]!.path = ".opencode/skills/other-api-design";
      lock.packs[0]!.skills[0]!.files = lock.packs[0]!.skills[0]!.files.map(
        (file) => ({
          ...file,
          path: file.path.replace(SKILL_PATH, ".opencode/skills/other-api-design"),
        }),
      );
      lock.packs[0]!.contentSha256 = computePackContentSha256(
        lock.packs[0]!.skills[0]!.files,
      );
    }),
    "PACK_LOCK_SKILL_ID_INVALID",
  );
  assertRejected(
    JSON.stringify({
      lockfileVersion: 1,
      packs: [makePack("a".repeat(30), "b".repeat(34))],
    }),
    "PACK_LOCK_SKILL_ID_INVALID",
  );
  assertRejected(
    mutatedLock((lock) => {
      lock.packs[0]!.skills.push(
        cloneJson(lock.packs[0]!.skills[0]!),
      );
    }),
    "PACK_LOCK_SKILL_ID_DUPLICATE",
  );
  assertRejected(
    mutatedLock((lock) => {
      setField(
        lock.packs[0]!.skills[0]!,
        "path",
        ".opencode/skills/other",
      );
    }),
    "PACK_LOCK_SKILL_PATH_MISMATCH",
  );
  assertRejected(
    mutatedLock((lock) => {
      setField(lock.packs[0]!.skills[0]!, "path", `${SKILL_PATH}/`);
    }),
    "PACK_LOCK_SKILL_PATH_INVALID",
  );
  assertRejected(
    mutatedLock((lock) => {
      setField(lock.packs[0]!.skills[0]!, "files", {});
    }),
    "PACK_LOCK_FILES_INVALID",
  );
  assertRejected(
    mutatedLock((lock) => {
      lock.packs[0]!.skills[0]!.files.push(
        null as unknown as PackFileRecord,
      );
    }),
    "PACK_LOCK_FILE_ENTRY_INVALID",
  );
  assertRejected(
    mutatedLock((lock) => {
      setField(lock.packs[0]!.skills[0]!.files[0]!, "path", `./${SKILL_MD_PATH}`);
    }),
    "PACK_LOCK_FILE_PATH_INVALID",
  );
  assertRejected(
    mutatedLock((lock) => {
      lock.packs[0]!.skills[0]!.files[1]!.path = ".opencode/skills/other/SKILL.md";
      lock.packs[0]!.contentSha256 = computePackContentSha256(
        lock.packs[0]!.skills[0]!.files,
      );
    }),
    "PACK_LOCK_FILE_PATH_OUTSIDE_SKILL",
  );
  assertRejected(
    mutatedLock((lock) => {
      lock.packs[0]!.skills[0]!.files.push(
        cloneJson(lock.packs[0]!.skills[0]!.files[1]!),
      );
      lock.packs[0]!.contentSha256 = computePackContentSha256(
        lock.packs[0]!.skills[0]!.files,
      );
    }),
    "PACK_LOCK_FILE_PATH_DUPLICATE",
  );
  assertRejected(
    mutatedLock((lock) => {
      const nestedPath = `${REFERENCE_PATH}/nested.md`;
      lock.packs[0]!.skills[0]!.files.push({
        path: nestedPath,
        sha256: sha256("nested"),
      });
      lock.packs[0]!.contentSha256 = computePackContentSha256(
        lock.packs[0]!.skills[0]!.files,
      );
    }),
    "PACK_LOCK_FILE_PATH_OVERLAP",
  );
  assertRejected(
    mutatedLock((lock) => {
      lock.packs[0]!.skills[0]!.files = [
        lock.packs[0]!.skills[0]!.files[1]!,
      ];
      lock.packs[0]!.contentSha256 = computePackContentSha256(
        lock.packs[0]!.skills[0]!.files,
      );
    }),
    "PACK_LOCK_SKILL_MD_MISSING",
  );
  assertRejected(
    mutatedLock((lock) => {
      lock.packs[0]!.skills[0]!.files = [];
      lock.packs[0]!.contentSha256 = computePackContentSha256([]);
    }),
    "PACK_LOCK_SKILL_MD_MISSING",
  );
  assertRejected(
    mutatedLock((lock) => {
      deleteField(lock.packs[0]!.skills[0]!.files[0]!, "sha256");
    }),
    "PACK_LOCK_KEY_MISSING",
  );
  assertRejected(
    mutatedLock((lock) => {
      setField(lock.packs[0]!.skills[0]!.files[0]!, "extra", true);
    }),
    "PACK_LOCK_KEY_UNKNOWN",
  );
});

test("validatePackState accepts a matching snapshot and reports drift canonically", () => {
  const lock = parsedBaseLock();
  assert.deepEqual(
    validatePackState({ lock, snapshot: validSnapshot(lock) }),
    { diagnostics: [] },
  );
  assert.deepEqual(validatePackState({ lock: null }), { diagnostics: [] });

  const missing = validSnapshot(lock);
  missing.files = missing.files.filter(
    (file) => file.path !== SKILL_MD_PATH,
  );
  const missingResult = validatePackState({ lock, snapshot: missing });
  assert.deepEqual(codesOf(missingResult.diagnostics), [
    "PACK_STATE_FILE_MISSING",
  ]);
  assertCanonical(missingResult.diagnostics);

  const modified = validSnapshot(lock);
  modified.files.find((file) => file.path === SKILL_MD_PATH)!.sha256 =
    sha256("changed");
  const modifiedResult = validatePackState({ lock, snapshot: modified });
  assert.deepEqual(codesOf(modifiedResult.diagnostics), [
    "PACK_STATE_CONTENT_HASH_MISMATCH",
    "PACK_STATE_FILE_MODIFIED",
  ]);
  assert.deepEqual(
    modifiedResult.diagnostics.map((item) => item.path),
    [SKILL_PATH, SKILL_MD_PATH],
  );
  assertCanonical(modifiedResult.diagnostics);

  const nonRegular = validSnapshot(lock);
  nonRegular.files.find((file) => file.path === REFERENCE_PATH)!.kind =
    "non-regular";
  const nonRegularResult = validatePackState({ lock, snapshot: nonRegular });
  assert.deepEqual(codesOf(nonRegularResult.diagnostics), [
    "PACK_STATE_FILE_NON_REGULAR",
  ]);

  const readError = validSnapshot(lock);
  readError.files.find((file) => file.path === REFERENCE_PATH)!.kind = "error";
  const readErrorResult = validatePackState({ lock, snapshot: readError });
  assert.deepEqual(codesOf(readErrorResult.diagnostics), [
    "PACK_STATE_FILE_READ_ERROR",
  ]);

  const unexpected = validSnapshot(lock);
  unexpected.unexpectedFiles = [
    `${SKILL_PATH}/extra.md`,
    SKILL_MD_PATH,
    `${SKILL_PATH}/dir`,
  ];
  const unexpectedResult = validatePackState({ lock, snapshot: unexpected });
  assert.deepEqual(
    unexpectedResult.diagnostics.map((item) => [item.code, item.path]),
    [
      ["PACK_STATE_UNEXPECTED_FILE", `${SKILL_PATH}/dir`],
      ["PACK_STATE_UNEXPECTED_FILE", `${SKILL_PATH}/extra.md`],
    ],
  );
  assertCanonical(unexpectedResult.diagnostics);
});

test("validatePackState reports Core artifact and Project Skills collisions", () => {
  const lock = parsedBaseLock();
  const coreLock: Lockfile = {
    lockfileVersion: 1,
    packageVersion: "0.0.0",
    configVersion: 1,
    targets: ["opencode", "agents-md"],
    artifacts: [
      {
        path: SKILL_MD_PATH,
        kind: "skill",
        sha256: "a".repeat(64),
        source: "assets/skills/backend-api-design/SKILL.md",
      },
      {
        path: ".opencode/agents/dogent-planner.md",
        kind: "agent",
        sha256: "b".repeat(64),
        source: "assets/agents/dogent-planner.md",
      },
    ],
    managedBlocks: [],
    managedConfigEntries: [],
    orphanedArtifacts: [],
  };
  const coreCollision = validatePackState({
    lock,
    snapshot: validSnapshot(lock),
    coreLock,
  });
  assert.deepEqual(codesOf(coreCollision.diagnostics), [
    "PACK_COLLISION_CORE_ARTIFACT",
  ]);
  assert.equal(coreCollision.diagnostics[0]?.path, SKILL_MD_PATH);
  assertCanonical(coreCollision.diagnostics);

  const matchingEntry = {
    name: "backend-api-design",
    kind: "directory" as const,
    resolvedPath: SKILL_PATH,
    skillMd: SKILL_MD,
    skillMdResolvedPath: SKILL_MD_PATH,
    supportingFiles: [
      { path: "references/api.md", resolvedPath: REFERENCE_PATH },
    ],
  };
  assert.deepEqual(
    validatePackState({
      lock,
      snapshot: validSnapshot(lock),
      projectSkills: { entries: [matchingEntry] },
    }),
    { diagnostics: [] },
  );

  const existingProjectSkill = {
    name: "backend-api-design",
    kind: "directory" as const,
    resolvedPath: SKILL_PATH,
    skillMd: SKILL_MD,
    skillMdResolvedPath: SKILL_MD_PATH,
    supportingFiles: [
      { path: "references/other.md", resolvedPath: `${SKILL_PATH}/references/other.md` },
    ],
  };
  const projectCollision = validatePackState({
    lock,
    snapshot: validSnapshot(lock),
    projectSkills: { entries: [existingProjectSkill] },
  });
  assert.deepEqual(codesOf(projectCollision.diagnostics), [
    "PACK_COLLISION_PROJECT_SKILL",
  ]);
  assert.equal(
    projectCollision.diagnostics[0]?.path,
    ".opencode/skills/backend-api-design",
  );
  assertCanonical(projectCollision.diagnostics);

  for (const mismatched of [
    {
      ...matchingEntry,
      kind: "symlink" as const,
    },
    {
      ...matchingEntry,
      resolvedPath: ".opencode/skills/elsewhere",
    },
    {
      ...matchingEntry,
      supportingFiles: [
        {
          path: "references/api.md",
          resolvedPath: ".opencode/skills/elsewhere/references/api.md",
        },
      ],
    },
    {
      ...matchingEntry,
      skillMd: null,
    },
  ]) {
    const result = validatePackState({
      lock,
      snapshot: validSnapshot(lock),
      projectSkills: { entries: [mismatched] },
    });
    assert.ok(
      codesOf(result.diagnostics).includes("PACK_COLLISION_PROJECT_SKILL"),
    );
    assertCanonical(result.diagnostics);
  }
});

test("loadPackState handles missing lock, exact-byte hashes and valid files", () => {
  const root = tempRoot("dogent-pack-state-valid-");
  try {
    const missing = loadPackState(root);
    assert.deepEqual(missing, {
      lock: null,
      snapshot: { files: [], unexpectedFiles: [] },
      checkedDocuments: [],
      diagnostics: [],
    });

    const lock = baseLock();
    writePackProject(root, lock, packProjectFiles(lock));
    const loaded = loadPackState(root);
    assert.ok(loaded.lock !== null);
    assert.deepEqual(Buffer.from(loaded.lock), readFileSync(join(root, PACK_LOCK_FILE)));
    assert.deepEqual(loaded.diagnostics, []);
    assert.deepEqual(loaded.snapshot.unexpectedFiles, []);
    assert.deepEqual(loaded.snapshot.files, [
      {
        path: SKILL_MD_PATH,
        kind: "file",
        sha256: sha256(SKILL_MD),
      },
      {
        path: REFERENCE_PATH,
        kind: "file",
        sha256: sha256(Buffer.from(REFERENCE, "utf8")),
      },
    ]);
    assert.notEqual(
      loaded.snapshot.files[1]?.sha256,
      sha256(REFERENCE.replace(/\r\n/g, "\n")),
    );
    assert.deepEqual(loaded.checkedDocuments, [
      SKILL_MD_PATH,
      REFERENCE_PATH,
      PACK_LOCK_FILE,
    ]);

    const parsed = parsePackLock(loaded.lock);
    assert.ok(parsed.lock !== null);
    assert.deepEqual(
      validatePackState({ lock: parsed.lock, snapshot: loaded.snapshot }),
      { diagnostics: [] },
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("loadPackState detects modified, unexpected, symlinked and non-regular entries", () => {
  const root = tempRoot("dogent-pack-state-drift-");
  try {
    const lock = baseLock();
    writePackProject(root, lock, packProjectFiles(lock));
    writeFileSync(join(root, `${SKILL_PATH}/extra.md`), "extra\n");
    mkdirSync(join(root, `${SKILL_PATH}/empty-dir`), { recursive: true });
    writeFileSync(join(root, SKILL_MD_PATH), `${SKILL_MD}changed\n`);

    const loaded = loadPackState(root);
    assert.deepEqual(loaded.snapshot.unexpectedFiles, [
      `${SKILL_PATH}/empty-dir`,
      `${SKILL_PATH}/extra.md`,
    ]);
    assert.equal(
      loaded.snapshot.files.find((file) => file.path === SKILL_MD_PATH)?.sha256,
      sha256(`${SKILL_MD}changed\n`),
    );
    if (loaded.lock === null) throw new Error("expected pack lock bytes");
    const parsed = parsePackLock(loaded.lock);
    assert.ok(parsed.lock !== null);
    const validated = validatePackState({
      lock: parsed.lock,
      snapshot: loaded.snapshot,
    });
    const codes = codesOf(validated.diagnostics);
    assert.ok(codes.includes("PACK_STATE_FILE_MODIFIED"));
    assert.ok(codes.includes("PACK_STATE_CONTENT_HASH_MISMATCH"));
    assert.ok(codes.includes("PACK_STATE_UNEXPECTED_FILE"));
    assertCanonical(validated.diagnostics);

    rmSync(join(root, SKILL_MD_PATH), { force: true });
    const outside = join(root, "outside.md");
    writeFileSync(outside, "outside bytes\n");
    symlinkSync(outside, join(root, SKILL_MD_PATH));
    const withSymlink = loadPackState(root);
    const symlinkState = withSymlink.snapshot.files.find(
      (file) => file.path === SKILL_MD_PATH,
    );
    assert.equal(symlinkState?.kind, "non-regular");
    assert.equal(symlinkState?.sha256, null);

    rmSync(join(root, REFERENCE_PATH), { force: true });
    mkdirSync(join(root, REFERENCE_PATH), { recursive: true });
    const withDirectory = loadPackState(root);
    assert.equal(
      withDirectory.snapshot.files.find(
        (file) => file.path === REFERENCE_PATH,
      )?.kind,
      "non-regular",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("loadPackState never follows a symlinked pack lock or skill directory", () => {
  const root = tempRoot("dogent-pack-state-links-");
  const outside = tempRoot("dogent-pack-state-outside-");
  try {
    const lock = baseLock();
    const lockJson = `${JSON.stringify(lock, null, 2)}\n`;
    writeFileSync(join(outside, "dogent.pack-lock.json"), lockJson);
    symlinkSync(
      join(outside, "dogent.pack-lock.json"),
      join(root, PACK_LOCK_FILE),
    );

    const linkedLock = loadPackState(root);
    assert.equal(linkedLock.lock, null);
    assert.deepEqual(linkedLock.snapshot, { files: [], unexpectedFiles: [] });
    assert.deepEqual(codesOf(linkedLock.diagnostics), [
      "PACK_STATE_FILE_NON_REGULAR",
    ]);
    assert.equal(linkedLock.diagnostics[0]?.path, PACK_LOCK_FILE);
    assert.deepEqual(linkedLock.checkedDocuments, [PACK_LOCK_FILE]);
    assertCanonical(linkedLock.diagnostics);

    rmSync(join(root, PACK_LOCK_FILE));
    writeFileSync(join(root, PACK_LOCK_FILE), lockJson);
    const outsideSkill = join(outside, "skill-target");
    mkdirSync(outsideSkill, { recursive: true });
    writeFileSync(join(outsideSkill, "SKILL.md"), SKILL_MD);
    mkdirSync(join(root, ".opencode/skills"), { recursive: true });
    symlinkSync(outsideSkill, join(root, SKILL_PATH));

    const linkedSkill = loadPackState(root);
    assert.ok(linkedSkill.lock !== null);
    assert.deepEqual(
      linkedSkill.snapshot.files.map((file) => [file.path, file.kind, file.sha256]),
      [
        [SKILL_MD_PATH, "non-regular", null],
        [REFERENCE_PATH, "non-regular", null],
      ],
    );
    assert.deepEqual(linkedSkill.snapshot.unexpectedFiles, []);
    const parsed = parsePackLock(linkedSkill.lock);
    assert.ok(parsed.lock !== null);
    const diagnostics = validatePackState({
      lock: parsed.lock,
      snapshot: linkedSkill.snapshot,
    }).diagnostics;
    assert.deepEqual(codesOf(diagnostics), [
      "PACK_STATE_FILE_NON_REGULAR",
      "PACK_STATE_FILE_NON_REGULAR",
    ]);
    assertCanonical(diagnostics);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("validateProject wires pack lock, pack state, exclusions and collisions", () => {
  const base = baseValidationInput();
  const lock = parsedBaseLock();
  const packLockJson = JSON.stringify(baseLock());
  const matchingEntry = {
    name: "backend-api-design",
    kind: "directory" as const,
    resolvedPath: SKILL_PATH,
    skillMd: SKILL_MD,
    skillMdResolvedPath: SKILL_MD_PATH,
    supportingFiles: [
      { path: "references/api.md", resolvedPath: REFERENCE_PATH },
    ],
  };

  const baseline = validateProject(base);
  assert.equal(baseline.valid, true);
  assert.equal(baseline.packLock, null);

  const withPack = validateProject({
    ...base,
    packLock: packLockJson,
    packState: validSnapshot(lock),
    projectSkills: { entries: [matchingEntry] },
  });
  assert.equal(withPack.valid, true, codesOf(withPack.diagnostics).join(", "));
  assert.ok(withPack.packLock !== null);
  assert.equal(withPack.packLock.packs[0]?.id, "backend");
  assert.deepEqual(withPack.projectSkills, []);

  const collision = validateProject({
    ...base,
    packLock: packLockJson,
    packState: validSnapshot(lock),
    projectSkills: {
      entries: [
        {
          ...matchingEntry,
          supportingFiles: [
            {
              path: "references/other.md",
              resolvedPath: `${SKILL_PATH}/references/other.md`,
            },
          ],
        },
      ],
    },
  });
  assert.equal(collision.valid, false);
  assert.deepEqual(codesOf(collision.diagnostics), [
    "PACK_COLLISION_PROJECT_SKILL",
  ]);
  assert.deepEqual(collision.projectSkills, []);

  const driftSnapshot = validSnapshot(lock);
  driftSnapshot.files.find((file) => file.path === SKILL_MD_PATH)!.sha256 =
    sha256("drifted");
  const drift = validateProject({
    ...base,
    packLock: packLockJson,
    packState: driftSnapshot,
  });
  assert.equal(drift.valid, false);
  assert.deepEqual(codesOf(drift.diagnostics), [
    "PACK_STATE_CONTENT_HASH_MISMATCH",
    "PACK_STATE_FILE_MODIFIED",
  ]);

  const withoutSnapshot = validateProject({
    ...base,
    packLock: packLockJson,
    projectSkills: { entries: [] },
  });
  assert.equal(withoutSnapshot.valid, true);
  assert.ok(withoutSnapshot.packLock !== null);

  const invalidLock = validateProject({
    ...base,
    packLock: "{\"lockfileVersion\":1,\"packs\":[],\"extra\":true}",
  });
  assert.equal(invalidLock.valid, false);
  assert.equal(invalidLock.packLock, null);
  assert.ok(codesOf(invalidLock.diagnostics).includes("PACK_LOCK_KEY_UNKNOWN"));

  const lockObject = JSON.parse(base.lock as string) as {
    artifacts: Array<Record<string, unknown>>;
  };
  lockObject.artifacts.push({
    path: SKILL_MD_PATH,
    kind: "skill",
    sha256: "a".repeat(64),
    source: "assets/skills/backend-api-design/SKILL.md",
  });
  const coreCollision = validateProject({
    ...base,
    lock: JSON.stringify(lockObject),
    packLock: packLockJson,
    packState: validSnapshot(lock),
    projectSkills: { entries: [] },
  });
  assert.equal(coreCollision.valid, false);
  assert.ok(
    codesOf(coreCollision.diagnostics).includes(
      "PACK_COLLISION_CORE_ARTIFACT",
    ),
  );
});

test("check loads pack state, blocks drift and preserves CheckData keys", async () => {
  const root = tempRoot("dogent-pack-check-");
  try {
    writeInstalledProject(root);
    const lock = baseLock();
    writePackProject(root, lock, packProjectFiles(lock));

    const ok = await runCheck(root);
    assert.equal(ok.exitCode, 0, JSON.stringify(ok.response.diagnostics));
    assert.equal(ok.response.status, "ok");
    assert.deepEqual(Object.keys(ok.response.data).sort(), [
      "checkedDocuments",
      "frozen",
      "managedArtifacts",
      "packageVersion",
    ]);
    assert.ok(ok.response.data.checkedDocuments.includes(PACK_LOCK_FILE));
    assert.ok(ok.response.data.checkedDocuments.includes(SKILL_MD_PATH));
    assert.ok(ok.response.data.checkedDocuments.includes(REFERENCE_PATH));
    assert.deepEqual(ok.response.diagnostics, []);

    writeFileSync(join(root, SKILL_MD_PATH), `${SKILL_MD}drifted\n`);
    const drift = await runCheck(root);
    assert.equal(drift.exitCode, 1);
    assert.equal(drift.response.status, "blocked");
    assert.deepEqual(Object.keys(drift.response.data).sort(), [
      "checkedDocuments",
      "frozen",
      "managedArtifacts",
      "packageVersion",
    ]);
    const codes = codesOf(drift.response.diagnostics);
    assert.ok(codes.includes("PACK_STATE_FILE_MODIFIED"));
    assert.ok(codes.includes("PACK_STATE_CONTENT_HASH_MISMATCH"));
    assert.ok(
      drift.response.data.checkedDocuments.includes(PACK_LOCK_FILE),
    );
    assert.ok(drift.response.data.checkedDocuments.includes(SKILL_MD_PATH));
    assertCanonical(drift.response.diagnostics);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
