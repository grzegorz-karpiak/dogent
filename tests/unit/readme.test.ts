import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const README = readFileSync(join(ROOT, "README.md"), "utf8");

const REQUIRED_HEADINGS = [
  "# 道 Dōgent",
  "## Why Dōgent",
  "## The Principles of Dōgent",
  "## How Dōgent Works",
  "## What Makes Dōgent Different",
  "## Core Capabilities",
  "## Getting Started",
  "## Commands",
  "## Configuration",
  "## Project Skills",
  "## Shared Approvals",
  "## Ownership, Sync, and Recovery",
  "## OpenCode Guardrails",
  "## Project Status and Limitations",
  "## License",
] as const;

const CLI_COMMANDS = [
  "init",
  "sync",
  "check",
  "recover",
  "doctor",
  "status",
  "plan approve",
  "plan revise",
  "plan discard",
  "plan start",
  "task done",
  "stage next",
] as const;

const GLOBAL_FLAGS = ["--cwd", "--json", "--version", "--help"] as const;

// Maintainer-only material and host paths must never leak into a public README
// that ships inside the npm tarball.
const FORBIDDEN_FRAGMENTS = [
  "docs/initial",
  "docs/TRACEABILITY",
  "docs/DECISIONS",
  "docs/STATE",
  "docs/README",
  "docs/STAGE3_EVIDENCE",
  "docs/SECURITY_EVIDENCE",
  "scripts/plan-check",
  "scripts/ralph",
  "scripts/triage",
  "/home/",
  "/root/",
  "/tmp/",
  "TODO",
  "TBD",
  "<owner>",
  "example.com",
] as const;

const BOTH_TARGETS = {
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
};

const OPENCODE_ONLY = {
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
};

const AGENTS_MD_ONLY = {
  version: 1,
  workflow: {
    mode: "staged",
    gate: { enabled: false },
    verificationTimeoutMs: 600000,
  },
  agents: { targets: ["agents-md"] },
  opencode: {},
  skills: { preset: "curated" },
  guard: { enabled: false, auditLog: false },
};

function jsonExamples(text: string): unknown[] {
  return [...text.matchAll(/^```json\n([\s\S]*?)^```$/gm)].map((match) =>
    JSON.parse(match[1] ?? ""),
  );
}

function sentences(text: string): string[] {
  return text.replace(/\s+/g, " ").split(/(?<=[.!?])\s+/);
}

const NEGATION =
  /\b(?:not|never|no|cannot|without|doesn't|don't|isn't|aren't)\b/i;

function assertOnlyNegated(text: string, claim: RegExp, label: string): void {
  for (const sentence of sentences(text)) {
    if (!claim.test(sentence)) continue;
    assert.match(
      sentence,
      NEGATION,
      `${label}: unnegated protection claim: "${sentence.trim()}"`,
    );
  }
}

test("README documents every required section", () => {
  for (const heading of REQUIRED_HEADINGS) {
    assert.ok(
      README.includes(`${heading}\n`),
      `README.md: missing heading ${heading}`,
    );
  }
});

test("README has a short top Quick start before Why Dōgent with minimum steps", () => {
  const quick = README.indexOf("## Quick start\n");
  const why = README.indexOf("## Why Dōgent\n");
  assert.ok(quick !== -1, "README.md: missing ## Quick start heading");
  assert.ok(why !== -1, "README.md: missing ## Why Dōgent heading");
  assert.ok(quick < why, "README.md: Quick start must appear before Why Dōgent");
  const section = README.slice(quick, why);
  assert.match(section, /install/i, "README.md: Quick start must mention install");
  assert.match(section, /dogent init/, "README.md: Quick start must mention dogent init");
  assert.match(section, /OpenCode/, "README.md: Quick start must mention OpenCode");
  assert.match(section, /\/dogent/, "README.md: Quick start must mention /dogent");
});

test("README lists every CLI command, global flag and the exit-code contract", () => {
  for (const command of CLI_COMMANDS) {
    assert.ok(
      README.includes(`dogent ${command}`),
      `README.md: missing command dogent ${command}`,
    );
  }
  for (const flag of GLOBAL_FLAGS) {
    assert.ok(README.includes(flag), `README.md: missing global flag ${flag}`);
  }
  assert.match(README, /Exit codes:/);
});

test("README carries the three exact target-profile examples", () => {
  const examples = jsonExamples(README);
  assert.equal(
    examples.length,
    3,
    "README.md: expected exactly three json examples",
  );
  assert.deepEqual(examples[0], BOTH_TARGETS);
  assert.deepEqual(examples[1], OPENCODE_ONLY);
  assert.deepEqual(examples[2], AGENTS_MD_ONLY);
});

test("README states the no-secret-redaction limitation and links SECURITY.md", () => {
  assert.match(README, /does not redact secrets/i);
  assert.ok(
    README.includes("SECURITY.md"),
    "README.md: must link SECURITY.md",
  );
});

test("README makes no unnegated protection claim", () => {
  const claims: Array<[RegExp, string]> = [
    [
      /prevents\s+(?:every|all|any)\s+(?:unsafe|dangerous|malicious)/i,
      "prevents every unsafe action",
    ],
    [/\bis\s+(?:a\s+)?sandbox\b/i, "is a sandbox"],
    [/\bredacts?\s+secrets?\b/i, "redacts secrets"],
    [/\btamper-proof\b/i, "tamper-proof"],
    [/\bauthenticated\s+identity\b/i, "authenticated identity"],
    [
      /\bcomplete\s+(?:shell(?:\s+or\s+MCP)?|MCP)\s+interception\b/i,
      "complete shell/MCP interception",
    ],
    [/\brepository-wide\s+serializability\b/i, "repository-wide serializability"],
    [/\bimmune\s+to\s+prompt\s+injection\b/i, "immune to prompt injection"],
    [
      /\bguarantees?\s+(?:complete|full)\s+(?:protection|security|coverage)\b/i,
      "guaranteed complete protection",
    ],
  ];
  for (const [claim, label] of claims) {
    assertOnlyNegated(README, claim, label);
  }
});

test("README references no maintainer-only material, host path or placeholder", () => {
  for (const fragment of FORBIDDEN_FRAGMENTS) {
    assert.ok(
      !README.includes(fragment),
      `README.md: must not contain ${fragment}`,
    );
  }
});
