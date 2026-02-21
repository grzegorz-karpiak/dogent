import assert from "node:assert/strict";
import test from "node:test";
import { sortDiagnostics, type Diagnostic } from "../../../../src/core/diagnostics.js";
import {
  MANAGED_BLOCK_DIAGNOSTIC_CODES,
  MANAGED_BLOCK_IDS,
  MANAGED_BLOCK_MARKERS,
  parseManagedBlock,
  type ManagedBlockId,
} from "../../../../src/core/parsers/managed-block.js";

const AGENTS_PATH = "AGENTS.md";
const GITIGNORE_PATH = ".gitignore";

const AGENTS_BLOCK =
  "<!-- dogent:begin -->\n" +
  "## Dōgent\n" +
  "\n" +
  "- Follow `docs/ROADMAP.md`.\n" +
  "<!-- dogent:end -->\n";

const GITIGNORE_BLOCK =
  "# dogent:begin\n" +
  "/.dogent/backups/\n" +
  "/.dogent/transactions/\n" +
  "/.dogent/cli.lock\n" +
  "/.dogent/audit.log\n" +
  "# dogent:end\n";

function codesOf(diagnostics: readonly Diagnostic[]): string[] {
  return diagnostics.map((diagnostic) => diagnostic.code);
}

function assertDiagnosticsAreCanonical(diagnostics: readonly Diagnostic[]): void {
  assert.deepEqual(diagnostics, sortDiagnostics(diagnostics));
  for (const diagnostic of diagnostics) {
    assert.equal(diagnostic.severity, "error");
    assert.equal(diagnostic.category, "managed-assets");
    assert.ok(diagnostic.message.length > 0);
    assert.ok(diagnostic.remediation !== null && diagnostic.remediation.length > 0);
  }
}

function assertRejected(
  result: ReturnType<typeof parseManagedBlock>,
  path: string,
  expectedCode: string,
): Diagnostic[] {
  assert.equal(result.block, null);
  assert.ok(result.diagnostics.length > 0);
  assert.ok(
    codesOf(result.diagnostics).includes(expectedCode),
    `expected ${expectedCode}, got ${codesOf(result.diagnostics).join(", ")}`,
  );
  for (const diagnostic of result.diagnostics) {
    assert.equal(diagnostic.path, path);
  }
  assertDiagnosticsAreCanonical(result.diagnostics);
  return result.diagnostics;
}

test("block IDs map to canonical paths and marker lines", () => {
  assert.deepEqual(MANAGED_BLOCK_IDS, ["dogent", "dogent-gitignore"]);
  assert.deepEqual(MANAGED_BLOCK_MARKERS, {
    dogent: {
      path: AGENTS_PATH,
      begin: "<!-- dogent:begin -->",
      end: "<!-- dogent:end -->",
    },
    "dogent-gitignore": {
      path: GITIGNORE_PATH,
      begin: "# dogent:begin",
      end: "# dogent:end",
    },
  });
  assert.deepEqual([...MANAGED_BLOCK_DIAGNOSTIC_CODES], [
    "MANAGED_BLOCK_INVALID_UTF8",
    "MANAGED_BLOCK_MISSING",
    "MANAGED_BLOCK_UNBALANCED",
    "MANAGED_BLOCK_DUPLICATED",
    "MANAGED_BLOCK_ORDER_INVALID",
    "MANAGED_BLOCK_MALFORMED_MARKER",
  ]);
});

test("parses managed-only AGENTS.md block at byte zero", () => {
  const result = parseManagedBlock(AGENTS_BLOCK, { id: "dogent" });
  assert.deepEqual(result, {
    block: {
      id: "dogent",
      path: AGENTS_PATH,
      prefix: "",
      block: AGENTS_BLOCK,
      suffix: "",
      startLine: 1,
      endLine: 5,
    },
    diagnostics: [],
  });
});

test("parses managed-only .gitignore block", () => {
  const result = parseManagedBlock(GITIGNORE_BLOCK, { id: "dogent-gitignore" });
  assert.deepEqual(result, {
    block: {
      id: "dogent-gitignore",
      path: GITIGNORE_PATH,
      prefix: "",
      block: GITIGNORE_BLOCK,
      suffix: "",
      startLine: 1,
      endLine: 6,
    },
    diagnostics: [],
  });
});

test("extracts the inclusive marker range and preserves surrounding bytes", () => {
  const prefix = "User intro\r\nline two\r\n";
  const block =
    "<!-- dogent:begin -->\r\n" +
    "## Dōgent\r\n" +
    "<!-- dogent:end -->\r\n";
  const suffix = "\r\nuser tail without final newline";
  const input = `${prefix}${block}${suffix}`;

  const result = parseManagedBlock(input, { id: "dogent" });
  assert.deepEqual(result.diagnostics, []);
  assert.ok(result.block !== null);
  if (result.block === null) return;
  assert.equal(result.block.prefix, prefix);
  assert.equal(result.block.block, block);
  assert.equal(result.block.suffix, suffix);
  assert.equal(result.block.startLine, 3);
  assert.equal(result.block.endLine, 5);
  assert.equal(
    result.block.prefix + result.block.block + result.block.suffix,
    input,
  );
});

test("appended blocks keep prefix without final LF and suffix after closing marker", () => {
  const prefix = "user line without final LF\n\n";
  const suffix = "trailing user text\n";
  const input = `${prefix}${GITIGNORE_BLOCK}${suffix}`;
  const result = parseManagedBlock(input, {
    id: "dogent-gitignore",
  });
  assert.deepEqual(result.diagnostics, []);
  assert.ok(result.block !== null);
  if (result.block === null) return;
  assert.equal(result.block.prefix, prefix);
  assert.equal(result.block.block, GITIGNORE_BLOCK);
  assert.equal(result.block.suffix, suffix);
  assert.equal(result.block.startLine, 3);
  assert.equal(result.block.endLine, 8);
});

test("accepts a closing marker at EOF without a final LF", () => {
  const input = "<!-- dogent:begin -->\n## Dōgent\n<!-- dogent:end -->";
  const result = parseManagedBlock(input, { id: "dogent" });
  assert.deepEqual(result.diagnostics, []);
  assert.ok(result.block !== null);
  assert.equal(result.block.block, input);
  assert.equal(result.block.suffix, "");
  assert.equal(result.block.endLine, 3);
});

test("returns absent without diagnostics when optional block markers are missing", () => {
  for (const id of MANAGED_BLOCK_IDS) {
    for (const input of ["", "user content\n", "user\r\ncontent"]) {
      const result = parseManagedBlock(input, { id });
      assert.deepEqual(result, { block: null, diagnostics: [] });
      assertDiagnosticsAreCanonical(result.diagnostics);
    }
  }
});

test("required mode reports a missing block with canonical diagnostics", () => {
  for (const id of MANAGED_BLOCK_IDS) {
    const result = parseManagedBlock("user content\n", { id, required: true });
    assert.equal(result.block, null);
    const path = MANAGED_BLOCK_MARKERS[id as ManagedBlockId].path;
    assert.equal(result.diagnostics.length, 1);
    const [diagnostic] = result.diagnostics;
    assert.equal(diagnostic.code, "MANAGED_BLOCK_MISSING");
    assert.equal(diagnostic.path, path);
    assert.equal(diagnostic.line, null);
    assertDiagnosticsAreCanonical(result.diagnostics);
  }

  const present = parseManagedBlock(AGENTS_BLOCK, {
    id: "dogent",
    required: true,
  });
  assert.deepEqual(present.diagnostics, []);
  assert.ok(present.block !== null);
});

test("reports unbalanced markers with source lines", () => {
  const beginOnly = parseManagedBlock("intro\n<!-- dogent:begin -->\n", {
    id: "dogent",
  });
  let diagnostics = assertRejected(beginOnly, AGENTS_PATH, "MANAGED_BLOCK_UNBALANCED");
  assert.equal(diagnostics[0].line, 2);

  const endOnly = parseManagedBlock("a\nb\n# dogent:end\n", {
    id: "dogent-gitignore",
  });
  diagnostics = assertRejected(endOnly, GITIGNORE_PATH, "MANAGED_BLOCK_UNBALANCED");
  assert.equal(diagnostics[0].line, 3);
});

test("reports reversed markers at the closing marker line", () => {
  const input =
    "intro\n" +
    "<!-- dogent:end -->\n" +
    "<!-- dogent:begin -->\n";
  const result = parseManagedBlock(input, { id: "dogent" });
  const diagnostics = assertRejected(result, AGENTS_PATH, "MANAGED_BLOCK_ORDER_INVALID");
  assert.equal(diagnostics.length, 1);
  assert.equal(diagnostics[0].line, 2);
});

test("reports each duplicate marker occurrence", () => {
  const input =
    "# dogent:begin\n" +
    "first\n" +
    "# dogent:end\n" +
    "# dogent:begin\n" +
    "second\n" +
    "# dogent:end\n";
  const result = parseManagedBlock(input, { id: "dogent-gitignore" });
  const diagnostics = assertRejected(result, GITIGNORE_PATH, "MANAGED_BLOCK_DUPLICATED");
  assert.deepEqual(
    diagnostics.map((diagnostic) => [diagnostic.code, diagnostic.line]),
    [
      ["MANAGED_BLOCK_DUPLICATED", 4],
      ["MANAGED_BLOCK_DUPLICATED", 6],
    ],
  );
});

test("reports malformed marker-like lines", () => {
  const cases: Array<{ id: ManagedBlockId; input: string; lines: number[] }> = [
    {
      id: "dogent",
      input: " <!-- dogent:begin -->\n<!-- dogent:end -->\n",
      lines: [1],
    },
    {
      id: "dogent",
      input: "<!-- dogent:begin --> extra\n<!-- dogent:end -->\n",
      lines: [1],
    },
    {
      id: "dogent",
      input: "# dogent:begin\n# dogent:end\n",
      lines: [1, 2],
    },
    {
      id: "dogent",
      input: "Use <!-- dogent:begin --> in the guide.\n",
      lines: [1],
    },
    {
      id: "dogent-gitignore",
      input: "<!-- dogent:begin -->\n<!-- dogent:end -->\n",
      lines: [1, 2],
    },
    {
      id: "dogent-gitignore",
      input: "ok\n# dogent:begin \n# dogent:end\n",
      lines: [2],
    },
  ];

  for (const testCase of cases) {
    const result = parseManagedBlock(testCase.input, { id: testCase.id });
    const path = MANAGED_BLOCK_MARKERS[testCase.id].path;
    const diagnostics = assertRejected(result, path, "MANAGED_BLOCK_MALFORMED_MARKER");
    assert.deepEqual(
      diagnostics
        .filter((diagnostic) => diagnostic.code === "MANAGED_BLOCK_MALFORMED_MARKER")
        .map((diagnostic) => diagnostic.line),
      testCase.lines,
    );
  }
});

test("rejects invalid UTF-8 bytes and preserves a valid BOM in the prefix", () => {
  const invalid = parseManagedBlock(new Uint8Array([0xff, 0xfe, 0x00]), {
    id: "dogent",
  });
  const diagnostics = assertRejected(invalid, AGENTS_PATH, "MANAGED_BLOCK_INVALID_UTF8");
  assert.equal(diagnostics.length, 1);
  assert.equal(diagnostics[0].line, null);

  const bytes = new TextEncoder().encode(`\uFEFFintro\n${AGENTS_BLOCK}`);
  const valid = parseManagedBlock(bytes, { id: "dogent" });
  assert.deepEqual(valid.diagnostics, []);
  assert.ok(valid.block !== null);
  assert.equal(valid.block.prefix, "\uFEFFintro\n");
  assert.equal(valid.block.block, AGENTS_BLOCK);
});

test("a BOM glued to the opening marker makes the marker line malformed", () => {
  const result = parseManagedBlock(
    "\uFEFF<!-- dogent:begin -->\n<!-- dogent:end -->\n",
    { id: "dogent" },
  );
  const diagnostics = assertRejected(result, AGENTS_PATH, "MANAGED_BLOCK_MALFORMED_MARKER");
  assert.deepEqual(diagnostics.map((diagnostic) => diagnostic.line), [1]);
});

test("treats modified content inside well-formed markers as structural drift", () => {
  const input =
    "<!-- dogent:begin -->\n" +
    "user-edited body\n" +
    "<!-- dogent:end -->\n";
  const result = parseManagedBlock(input, { id: "dogent" });
  assert.deepEqual(result.diagnostics, []);
  assert.ok(result.block !== null);
  assert.equal(result.block.block, input);
});

test("reports malformed lines in stable source-line order across calls", () => {
  const input =
    "<!-- dogent:begin --> x\n" +
    "body\n" +
    "<!-- dogent:end --> y\n";
  const first = parseManagedBlock(input, { id: "dogent" });
  const second = parseManagedBlock(input, { id: "dogent" });
  const diagnostics = assertRejected(first, AGENTS_PATH, "MANAGED_BLOCK_MALFORMED_MARKER");
  assert.deepEqual(
    diagnostics.map((diagnostic) => diagnostic.line),
    [1, 3],
  );
  assert.deepEqual(second, first);
});
