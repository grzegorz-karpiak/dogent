import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const CLI = fileURLToPath(new URL("../../dist-test/src/cli.js", import.meta.url));
const BIN = fileURLToPath(new URL("../../bin/dogent.js", import.meta.url));

const { discoverCliProject, runCli } = await import(
  new URL("../../dist-test/src/cli.js", import.meta.url).href
);

function run(script, args, cwd) {
  return spawnSync(process.execPath, [script, ...args], {
    cwd,
    encoding: "utf8",
  });
}

function tempDir(prefix = "dogent-cli-") {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

function writeValidInstall(root) {
  writeFileSync(
    join(root, "dogent.config.json"),
    `${JSON.stringify({
      version: 1,
      workflow: {
        mode: "staged",
        gate: { enabled: true },
        verificationTimeoutMs: 600000,
      },
      agents: { targets: ["opencode", "agents-md"] },
      opencode: { config: "opencode.jsonc" },
      skills: { preset: "curated" },
      guard: { enabled: false, auditLog: false },
    })}\n`,
  );
  writeFileSync(
    join(root, "dogent.lock.json"),
    `${JSON.stringify({
      lockfileVersion: 1,
      packageVersion: "0.0.0",
      configVersion: 1,
      targets: ["opencode", "agents-md"],
      artifacts: [],
      managedBlocks: [
        { path: "AGENTS.md", id: "dogent", sha256: "a".repeat(64) },
        { path: ".gitignore", id: "dogent-gitignore", sha256: "b".repeat(64) },
      ],
      managedConfigEntries: [
        {
          path: "opencode.jsonc",
          kind: "plugin-registration",
          value: "./.opencode/dogent/plugin",
        },
      ],
      orphanedArtifacts: [],
    })}\n`,
  );
}

function parseSingleJson(text) {
  assert.ok(text.endsWith("\n"));
  assert.equal(text.trimEnd().includes("\n"), false);
  return JSON.parse(text);
}

test("bin and compiled CLI expose version in human and JSON modes", () => {
  const expectedVersion = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")).version;
  for (const script of [BIN, CLI]) {
    const human = run(script, ["--version"], process.cwd());
    assert.equal(human.status, 0);
    assert.equal(human.stderr, "");
    assert.match(human.stdout, /^dogent \d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?\n$/);
    assert.equal(human.stdout, `dogent ${expectedVersion}\n`);

    const json = run(script, ["--version", "--json"], process.cwd());
    assert.equal(json.status, 0);
    assert.equal(json.stderr, "");
    const response = parseSingleJson(json.stdout);
    assert.deepEqual(response, {
      schemaVersion: 1,
      command: "cli",
      status: "ok",
      exitCode: 0,
      data: { version: expectedVersion },
      diagnostics: [],
    });
  }
});

test("help flags print usage text and a common JSON response when requested", () => {
  for (const flag of ["--help", "-h"]) {
    const human = run(CLI, [flag], process.cwd());
    assert.equal(human.status, 0);
    assert.equal(human.stderr, "");
    assert.match(human.stdout, /Usage:/);
    assert.match(human.stdout, /plan approve/);
    assert.match(human.stdout, /--cwd <dir>/);
  }

  const json = run(CLI, ["--json", "--help"], process.cwd());
  assert.equal(json.status, 0);
  assert.equal(json.stderr, "");
  const response = parseSingleJson(json.stdout);
  assert.equal(response.command, "cli");
  assert.equal(response.status, "ok");
  assert.equal(response.exitCode, 0);
  assert.deepEqual(response.diagnostics, []);
  assert.equal(typeof response.data.usage, "string");
  assert.match(response.data.usage, /Usage:/);
});

test("usage failures exit 2 with stable usage diagnostics and valid JSON anywhere", () => {
  const cases = [
    { args: ["bogus", "--json"], code: "USAGE_UNKNOWN_COMMAND" },
    { args: ["--json", "bogus"], code: "USAGE_UNKNOWN_COMMAND" },
    { args: ["--json"], code: "USAGE_MISSING_COMMAND" },
    { args: ["--bogus", "--json"], code: "USAGE_UNKNOWN_FLAG" },
    { args: ["--json", "--cwd"], code: "USAGE_MISSING_VALUE" },
    { args: ["--cwd", "--json"], code: "USAGE_MISSING_VALUE" },
  ];

  for (const { args, code } of cases) {
    const result = run(CLI, args, process.cwd());
    assert.equal(result.status, 2, `${args.join(" ")} exit`);
    assert.equal(result.stderr, "", `${args.join(" ")} stderr`);
    const response = parseSingleJson(result.stdout);
    assert.equal(response.schemaVersion, 1);
    assert.equal(response.command, "cli");
    assert.equal(response.status, "error");
    assert.equal(response.exitCode, 2);
    assert.deepEqual(response.data, {});
    assert.ok(response.diagnostics.length >= 1);
    for (const item of response.diagnostics) {
      assert.deepEqual(Object.keys(item), [
        "code",
        "category",
        "severity",
        "message",
        "remediation",
        "path",
        "line",
      ]);
      assert.equal(item.category, "usage");
      assert.equal(item.severity, "error");
      assert.equal(typeof item.remediation, "string");
      assert.ok(item.remediation.length > 0);
    }
    assert.ok(response.diagnostics.some((item) => item.code === code));
  }

  const human = run(CLI, ["bogus"], process.cwd());
  assert.equal(human.status, 2);
  assert.equal(human.stdout, "");
  assert.match(human.stderr, /USAGE_UNKNOWN_COMMAND/);
});

test("injected command registry receives discovery context and common output behavior", async () => {
  const root = tempDir();
  try {
    writeValidInstall(root);
    const nested = join(root, "packages", "app");
    mkdirSync(nested, { recursive: true });
    let stdout = "";
    let stderr = "";
    const registry = [
      {
        name: "fake",
        discovery: "installed",
        handler(context) {
          return {
            status: "ok",
            data: {
              root: context.project.root,
              start: context.project.startDir,
              targets: context.project.install?.config.agents.targets ?? null,
            },
            human: "fake done\n",
          };
        },
      },
    ];
    const result = await runCli(["fake", "--json"], {
      cwd: nested,
      registry,
      stdout: (text) => {
        stdout += text;
      },
      stderr: (text) => {
        stderr += text;
      },
    });
    assert.equal(result.exitCode, 0);
    assert.equal(stderr, "");
    const response = parseSingleJson(stdout);
    assert.equal(response.command, "fake");
    assert.equal(response.status, "ok");
    assert.deepEqual(response.data, {
      root,
      start: nested,
      targets: ["opencode", "agents-md"],
    });

    stdout = "";
    stderr = "";
    const human = await runCli(["fake"], {
      cwd: nested,
      registry,
      stdout: (text) => {
        stdout += text;
      },
      stderr: (text) => {
        stderr += text;
      },
    });
    assert.equal(human.exitCode, 0);
    assert.equal(stdout, "fake done\n");
    assert.equal(stderr, "");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("discovery uses nearest-boundary rules and stops at incomplete installations", () => {
  const root = tempDir();
  try {
    writeValidInstall(root);
    const nested = join(root, "packages", "app");
    mkdirSync(nested, { recursive: true });

    const installed = discoverCliProject(nested, "installed");
    assert.equal(installed.ok, true);
    assert.equal(installed.project.root, root);
    assert.equal(installed.project.boundary.kind, "installed");
    assert.ok(installed.project.install !== null);
    assert.deepEqual(installed.project.diagnostics, []);

    const inner = join(root, "inner");
    mkdirSync(join(inner, "deep"), { recursive: true });
    writeFileSync(join(inner, "dogent.config.json"), "{}\n");
    const incomplete = discoverCliProject(join(inner, "deep"), "installed");
    assert.equal(incomplete.ok, true);
    assert.equal(incomplete.project.root, inner);
    assert.equal(incomplete.project.boundary.kind, "incomplete");
    assert.equal(incomplete.project.install, null);
    assert.ok(
      incomplete.project.diagnostics.some(
        (item) => item.code === "INCOMPLETE_OR_INVALID_INSTALLATION",
      ),
    );

    const malformed = discoverCliProject(join(inner, "deep"), "init");
    assert.equal(malformed.project.root, inner);
    assert.equal(malformed.project.install, null);
    assert.ok(
      malformed.project.diagnostics.some(
        (item) => item.code === "INCOMPLETE_OR_INVALID_INSTALLATION",
      ),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("recovery discovery stops at nearest recovery-only candidate while normal discovery ignores it", () => {
  const root = tempDir();
  try {
    writeValidInstall(root);
    const inner = join(root, "sub");
    mkdirSync(join(inner, ".dogent", "transactions"), { recursive: true });
    const deep = join(inner, "deep");
    mkdirSync(deep);

    const normal = discoverCliProject(deep, "installed");
    assert.equal(normal.project.root, root);
    assert.equal(normal.project.boundary.kind, "installed");

    const recovery = discoverCliProject(deep, "recover");
    assert.equal(recovery.project.root, inner);
    assert.equal(recovery.project.boundary.kind, "recovery-only");
    assert.equal(recovery.project.install, null);
    assert.deepEqual(recovery.project.diagnostics, []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("init discovery returns the selected start as clean target when no marker exists", () => {
  const root = tempDir();
  try {
    const start = join(root, "nested");
    mkdirSync(start);
    const result = discoverCliProject(start, "init");
    assert.equal(result.ok, true);
    assert.equal(result.project.root, start);
    assert.equal(result.project.boundary.kind, "none");
    assert.equal(result.project.install, null);
    assert.deepEqual(result.project.diagnostics, []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("invalid cwd and invalid config produce stable installation errors", async () => {
  const root = tempDir();
  try {
    writeValidInstall(root);
    writeFileSync(join(root, "dogent.config.json"), "{not json");
    const invalid = discoverCliProject(root, "installed");
    assert.equal(invalid.ok, true);
    assert.equal(invalid.project.install, null);
    assert.equal(invalid.project.root, root);
    assert.equal(
      invalid.project.diagnostics[0].code,
      "INCOMPLETE_OR_INVALID_INSTALLATION",
    );

    const missingStart = discoverCliProject(join(root, "missing"), "installed");
    assert.equal(missingStart.ok, false);
    assert.equal(missingStart.diagnostics[0].code, "PROJECT_ROOT_NOT_FOUND");

    let stdout = "";
    let stderr = "";
    const result = await runCli(["fake", "--cwd", join(root, "missing"), "--json"], {
      cwd: root,
      registry: [
        {
          name: "fake",
          discovery: "installed",
          handler: () => ({ status: "ok", data: {} }),
        },
      ],
      stdout: (text) => {
        stdout += text;
      },
      stderr: (text) => {
        stderr += text;
      },
    });
    assert.equal(result.exitCode, 2);
    assert.equal(stderr, "");
    const response = parseSingleJson(stdout);
    assert.equal(response.status, "error");
    assert.equal(response.diagnostics[0].code, "PROJECT_ROOT_NOT_FOUND");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
