import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { compareDiagnostics, type Diagnostic } from "../../../src/core/diagnostics.js";
import {
  validateProject,
  VALIDATION_DIAGNOSTIC_CODES,
  type CoreValidationInput,
  type CoreValidationResult,
} from "../../../src/core/validation.js";

interface ExpectedDiagnostic {
  code: string;
  category: string;
  severity: string;
  path: string | null;
  line: number | null;
}

interface ParityCase {
  name: string;
  input: CoreValidationInput;
  expected: {
    valid: boolean;
    diagnostics: ExpectedDiagnostic[];
  };
}

interface ParityFixture {
  version: number;
  description: string;
  cases: ParityCase[];
}

const fixture: ParityFixture = JSON.parse(
  readFileSync(
    new URL("../../../../tests/fixtures/parity/cases.json", import.meta.url),
    "utf8",
  ),
) as ParityFixture;

function project(diagnostic: Diagnostic): ExpectedDiagnostic {
  return {
    code: diagnostic.code,
    category: diagnostic.category,
    severity: diagnostic.severity,
    path: diagnostic.path,
    line: diagnostic.line,
  };
}

function describe(result: CoreValidationResult): string {
  return result.diagnostics.map((diagnostic) => diagnostic.code).join(", ") || "none";
}

test("exposes the closed validation diagnostic code list", () => {
  for (const code of [
    "INCOMPLETE_OR_INVALID_INSTALLATION",
    "TARGET_SET_CHANGED_REINSTALL_REQUIRED",
    "OPENCODE_CONFIG_PATH_MISMATCH",
    "OPENCODE_CONFIG_PLUGIN_DRIFT",
    "OPENCODE_CONFIG_PLUGIN_MISSING",
    "ROADMAP_BACKLOG_STAGE_MISMATCH",
    "ROADMAP_TERMINAL_BACKLOG_REQUIRED",
    "ROADMAP_TERMINAL_BACKLOG_TASKS",
    "ROADMAP_TERMINAL_ACTIVE_PLAN",
    "ROADMAP_NO_ACTIVE_STAGE",
  ]) {
    assert.ok(
      (VALIDATION_DIAGNOSTIC_CODES as readonly string[]).includes(code),
      `missing validation code ${code}`,
    );
  }
});

test("the shared parity fixture is versioned and complete", () => {
  assert.equal(fixture.version, 1);
  assert.ok(fixture.description.length > 0);
  assert.ok(fixture.cases.length > 0);
  const names = new Set<string>();
  for (const parityCase of fixture.cases) {
    assert.ok(!names.has(parityCase.name), `duplicate case '${parityCase.name}'`);
    names.add(parityCase.name);
  }
  for (const required of [
    "valid-full-installation",
    "valid-agents-md-only-ignores-agents-and-skills-inputs",
    "valid-terminal-project",
    "invalid-target-set-config-lock-mismatch",
    "invalid-opencode-config-path-mismatch",
    "invalid-roadmap-backlog-stage-mismatch",
    "invalid-terminal-backlog-must-be-complete-and-empty",
    "invalid-terminal-backlog-with-active-plan",
    "invalid-managed-agents-block-missing",
    "invalid-opencode-plugin-registration-drift",
    "invalid-reserved-project-skill-id",
    "invalid-diagnostics-are-sorted-canonically",
    "invalid-missing-config-and-lock",
  ]) {
    assert.ok(names.has(required), `missing parity case '${required}'`);
  }
});

for (const parityCase of fixture.cases) {
  test(`parity: ${parityCase.name}`, () => {
    const result = validateProject(parityCase.input);
    assert.equal(
      result.valid,
      parityCase.expected.valid,
      `expected valid=${parityCase.expected.valid}, got ${result.valid} (${describe(result)})`,
    );
    assert.deepEqual(
      result.diagnostics.map(project),
      parityCase.expected.diagnostics,
      `diagnostic mismatch: ${describe(result)}`,
    );
    for (const diagnostic of result.diagnostics) {
      assert.ok(diagnostic.message.length > 0, diagnostic.code);
      assert.ok(
        diagnostic.remediation !== null && diagnostic.remediation.length > 0,
        diagnostic.code,
      );
    }
  });
}

test("diagnostics are always in canonical §9.1 order", () => {
  const validCase = fixture.cases.find((item) => item.name === "valid-full-installation");
  assert.ok(validCase !== undefined);
  const result = validateProject({
    ...validCase.input,
    roadmap: "# Roadmap\n\n## M1 — First milestone\nStatus: in-progress\nOutcome: Deliver the first milestone.\nExit criteria:\n- First milestone works.\n\n# Extra\n",
    managedBlocks: {
      agentsMd: "# Project\n\n<!-- dogent:begin -->\n## Dōgent\n<!-- dogent:end -->\n",
      gitignore: "node_modules/\n",
    },
    projectSkills: {
      entries: [
        { name: "dogent-reserved", kind: "directory", skillMd: "unused" },
      ],
    },
  });

  assert.ok(result.diagnostics.length >= 3);
  assert.deepEqual(result.diagnostics, [...result.diagnostics].sort(compareDiagnostics));
  assert.equal(result.valid, false);
});

test("returns delegated parse results and canonical targets for valid input", () => {
  const validCase = fixture.cases.find((item) => item.name === "valid-full-installation");
  assert.ok(validCase !== undefined);
  const result = validateProject(validCase.input);
  assert.equal(result.valid, true);
  assert.ok(result.configuration.config !== null);
  assert.ok(result.configuration.lock !== null);
  assert.ok(result.roadmap !== null);
  assert.ok(result.workflow !== null);
  assert.deepEqual(result.targets, ["opencode", "agents-md"]);
  assert.equal(result.workflow.valid, true);
  assert.equal(result.opencodeConfig?.registration.status, "managed");
});

test("does not claim targets when config and lock disagree", () => {
  const mismatchCase = fixture.cases.find(
    (item) => item.name === "invalid-target-set-config-lock-mismatch",
  );
  assert.ok(mismatchCase !== undefined);
  const result = validateProject(mismatchCase.input);
  assert.equal(result.targets, null);
  assert.equal(result.opencodeConfig, null);
});

test("treats a missing managed-block document as missing when the lock owns the block", () => {
  const validCase = fixture.cases.find((item) => item.name === "valid-full-installation");
  assert.ok(validCase !== undefined);
  const input: CoreValidationInput = {
    ...validCase.input,
    managedBlocks: {
      agentsMd: null,
      gitignore: validCase.input.managedBlocks?.gitignore ?? null,
    },
  };
  const result = validateProject(input);
  assert.equal(result.valid, false);
  assert.deepEqual(
    result.diagnostics.map((item) => [item.code, item.path]),
    [["MANAGED_BLOCK_MISSING", "AGENTS.md"]],
  );
});

test("validates managed blocks only when the lock owns them", () => {
  const agentOnly = fixture.cases.find(
    (item) => item.name === "valid-agents-md-only-ignores-agents-and-skills-inputs",
  );
  assert.ok(agentOnly !== undefined);
  const result = validateProject({
    ...agentOnly.input,
    managedBlocks: { agentsMd: null, gitignore: ".gitignore without markers\n" },
  });
  assert.equal(result.valid, false);
  assert.deepEqual(
    result.diagnostics.map((item) => [item.code, item.path]),
    [["MANAGED_BLOCK_MISSING", ".gitignore"]],
  );
});
