import assert from "node:assert/strict";
import test from "node:test";
import {
  BACKLOG_TASK_STATUSES,
  parseBacklog,
  type BacklogParseResult,
} from "../../../../src/core/parsers/backlog.js";

const STARTER = "# Backlog\n\nStage: M1\n";

function backlogWith(...lines: string[]): string {
  return `${["# Backlog", "", "Stage: M1", ...lines].join("\n")}\n`;
}

function codes(result: BacklogParseResult): string[] {
  return result.diagnostics.map((diagnostic) => diagnostic.code);
}

function parseInvalid(input: string, ...expected: string[]): void {
  const result = parseBacklog(input);
  assert.equal(
    result.backlog,
    null,
    `expected null backlog for ${JSON.stringify(expected)}, got ${codes(result)}`,
  );
  for (const code of expected) {
    assert.ok(
      codes(result).includes(code),
      `expected ${code}, got ${codes(result)}`,
    );
  }
}

test("exposes the four task statuses", () => {
  assert.deepEqual(BACKLOG_TASK_STATUSES, [
    "todo",
    "in-progress",
    "blocked",
    "done",
  ]);
});

test("parses the valid starter with no tasks", () => {
  const result = parseBacklog(STARTER);
  assert.deepEqual(result.diagnostics, []);
  assert.deepEqual(result.backlog, { stage: "M1", tasks: [] });
});

test("parses the starter without a trailing newline", () => {
  const result = parseBacklog("# Backlog\n\nStage: M1");
  assert.deepEqual(result.diagnostics, []);
  assert.deepEqual(result.backlog, { stage: "M1", tasks: [] });
});

test("parses the terminal sentinel", () => {
  const result = parseBacklog("# Backlog\n\nStage: complete\n");
  assert.deepEqual(result.diagnostics, []);
  assert.deepEqual(result.backlog, { stage: "complete", tasks: [] });
});

test("parses the spec task grammar", () => {
  const result = parseBacklog(
    backlogWith(
      "- [ ] [T-001] Add project initialization | Files: src/init.ts, test/init.test.ts | Test: npm test -- test/init.test.ts",
    ),
  );
  assert.deepEqual(result.diagnostics, []);
  assert.deepEqual(result.backlog, {
    stage: "M1",
    tasks: [
      {
        id: "T-001",
        status: "todo",
        description: "Add project initialization",
        files: ["src/init.ts", "test/init.test.ts"],
        test: "npm test -- test/init.test.ts",
        line: 4,
      },
    ],
  });
});

test("maps every status token in a valid queue order", () => {
  const result = parseBacklog(
    backlogWith(
      "- [x] [T-1] Done task | Files: a.ts | Test: npm test",
      "- [x] [T-2] Also done | Files: b.ts | Test: npm test",
      "- [~] [T-3] Active task | Files: c.ts | Test: npm test",
      "- [ ] [T-4] Next task | Files: d.ts | Test: npm test",
    ),
  );
  assert.deepEqual(result.diagnostics, []);
  assert.deepEqual(
    result.backlog?.tasks.map((task) => task.status),
    ["done", "done", "in-progress", "todo"],
  );
});

test("allows a blocked queue head followed by todo tasks", () => {
  const result = parseBacklog(
    backlogWith(
      "- [x] [T-1] Done task | Files: a.ts | Test: npm test",
      "- [!] [T-2] Blocked on the owner decision | Files: b.ts | Test: npm test",
      "- [ ] [T-3] Next task | Files: c.ts | Test: npm test",
    ),
  );
  assert.deepEqual(result.diagnostics, []);
  assert.deepEqual(
    result.backlog?.tasks.map((task) => task.status),
    ["done", "blocked", "todo"],
  );
});

test("allows a literal pipe inside the description", () => {
  const result = parseBacklog(
    backlogWith("- [ ] [T-1] Support a | b syntax | Files: a.ts | Test: npm test"),
  );
  assert.deepEqual(result.diagnostics, []);
  assert.equal(result.backlog?.tasks[0].description, "Support a | b syntax");
});

test("keeps pipes and commas inside the Test command", () => {
  const command = "sh -c 'a | b', c";
  const result = parseBacklog(
    backlogWith(`- [ ] [T-1] Run the command | Files: a.ts | Test: ${command}`),
  );
  assert.deepEqual(result.diagnostics, []);
  assert.equal(result.backlog?.tasks[0].test, command);
});

test("treats a Files marker after Test as part of the Test command", () => {
  const result = parseBacklog(
    backlogWith("- [ ] [T-1] Run it | Files: a.ts | Test: grep -n x | Files: y"),
  );
  assert.deepEqual(result.diagnostics, []);
  assert.equal(result.backlog?.tasks[0].test, "grep -n x | Files: y");
});

test("accepts 1-3 spaces of task indentation", () => {
  for (const spaces of [" ", "  ", "   "]) {
    const result = parseBacklog(
      backlogWith(`${spaces}- [ ] [T-1] Indented | Files: a.ts | Test: npm test`),
    );
    assert.deepEqual(result.diagnostics, [], `indent ${spaces.length}`);
    assert.equal(result.backlog?.tasks.length, 1, `indent ${spaces.length}`);
  }
});

test("ignores 4-space and tab-indented code examples", () => {
  const result = parseBacklog(
    backlogWith(
      "    - [ ] [T-1] Four spaces | Files: a.ts | Test: npm test",
      "\t- [ ] [T-2] Tab | Files: a.ts | Test: npm test",
      "  \t- [ ] [T-3] Spaces then tab | Files: a.ts | Test: npm test",
      "    plain indented prose",
    ),
  );
  assert.deepEqual(result.diagnostics, []);
  assert.deepEqual(result.backlog, { stage: "M1", tasks: [] });
});

test("accepts CRLF line endings", () => {
  const result = parseBacklog(
    "# Backlog\r\n\r\nStage: M1\r\n\r\n- [ ] [T-1] Task | Files: a.ts | Test: npm test\r\n",
  );
  assert.deepEqual(result.diagnostics, []);
  assert.equal(result.backlog?.tasks.length, 1);
});

test("normalizes Files paths", () => {
  const result = parseBacklog(
    backlogWith("- [ ] [T-1] Task | Files: src//./a.ts, src/my file.ts | Test: npm test"),
  );
  assert.deepEqual(result.diagnostics, []);
  assert.deepEqual(result.backlog?.tasks[0].files, [
    "src/a.ts",
    "src/my file.ts",
  ]);
});

test("attaches the document path and source line to path diagnostics", () => {
  const result = parseBacklog(
    backlogWith("- [ ] [T-1] Task | Files: /etc/passwd | Test: npm test"),
    { path: "docs/BACKLOG.md" },
  );
  assert.equal(result.backlog, null);
  const diagnostic = result.diagnostics.find((entry) => entry.code === "PATH_ABSOLUTE");
  assert.ok(diagnostic, `expected PATH_ABSOLUTE, got ${codes(result)}`);
  assert.equal(diagnostic.path, "docs/BACKLOG.md");
  assert.equal(diagnostic.line, 4);
});

test("sorts diagnostics by source line", () => {
  const result = parseBacklog(
    backlogWith("Unexpected prose", "- [y] [T-1] Task | Files: a.ts | Test: npm test"),
  );
  assert.deepEqual(result.diagnostics.map((entry) => entry.line), [4, 5]);
});

const INVALID: { name: string; input: string; expected: string[] }[] = [
  { name: "a BOM", input: "\uFEFF# Backlog\n\nStage: M1\n", expected: ["BACKLOG_BOM"] },
  { name: "a wrong title", input: "# Backlogg\n\nStage: M1\n", expected: ["BACKLOG_TITLE"] },
  { name: "a second level-one heading", input: "# Backlog\n\n# Extra\n\nStage: M1\n", expected: ["BACKLOG_TITLE"] },
  { name: "a whitespace-only line before Stage", input: "# Backlog\n   \nStage: M1\n", expected: ["BACKLOG_PREAMBLE"] },
  { name: "prose before Stage", input: "# Backlog\n\nIntro\nStage: M1\n", expected: ["BACKLOG_PREAMBLE"] },
  { name: "a level-two heading before Stage", input: "# Backlog\n\n## Notes\n\nStage: M1\n", expected: ["BACKLOG_PREAMBLE"] },
  { name: "a missing Stage line", input: "# Backlog\n\n", expected: ["BACKLOG_STAGE_MISSING"] },
  { name: "a duplicate Stage line", input: "# Backlog\n\nStage: M1\nStage: M1\n", expected: ["BACKLOG_STAGE_DUPLICATE"] },
  { name: "Stage after the first task", input: "# Backlog\n\n- [ ] [T-1] Task | Files: a.ts | Test: npm test\nStage: M1\n", expected: ["BACKLOG_STAGE_ORDER"] },
  { name: "an invalid Stage ID", input: "# Backlog\n\nStage: 1M\n", expected: ["BACKLOG_STAGE_INVALID"] },
  { name: "a capitalized terminal sentinel", input: "# Backlog\n\nStage: Complete\n", expected: ["BACKLOG_STAGE_INVALID"] },
  { name: "a Stage value with a trailing space", input: "# Backlog\n\nStage: M1 \n", expected: ["BACKLOG_STAGE_INVALID"] },
  { name: "prose after Stage", input: backlogWith("Some text"), expected: ["BACKLOG_CONTENT"] },
  { name: "a whitespace-only line after Stage", input: "# Backlog\n\nStage: M1\n   \n", expected: ["BACKLOG_CONTENT"] },
  { name: "a level-two heading after Stage", input: backlogWith("## Notes"), expected: ["BACKLOG_CONTENT"] },
  { name: "an HTML comment after Stage", input: backlogWith("<!-- note -->"), expected: ["BACKLOG_CONTENT"] },
  { name: "a fenced code block after Stage", input: backlogWith("```", "- [ ] [T-1] Task | Files: a.ts | Test: npm test", "```"), expected: ["BACKLOG_CONTENT"] },
  { name: "a task without a status field", input: backlogWith("- Task | Files: a.ts | Test: npm test"), expected: ["BACKLOG_TASK_SYNTAX"] },
  { name: "an invalid status token", input: backlogWith("- [y] [T-1] Task | Files: a.ts | Test: npm test"), expected: ["BACKLOG_TASK_STATUS"] },
  { name: "a missing task ID", input: backlogWith("- [ ] Task | Files: a.ts | Test: npm test"), expected: ["BACKLOG_TASK_SYNTAX"] },
  { name: "a malformed task ID bracket", input: backlogWith("- [ ] [T-1 Task | Files: a.ts | Test: npm test"), expected: ["BACKLOG_TASK_ID"] },
  { name: "an invalid task ID", input: backlogWith("- [ ] [1T] Task | Files: a.ts | Test: npm test"), expected: ["BACKLOG_TASK_ID"] },
  { name: "a duplicate task ID", input: backlogWith("- [ ] [T-1] First | Files: a.ts | Test: npm test", "- [ ] [T-1] Second | Files: b.ts | Test: npm test"), expected: ["BACKLOG_TASK_DUPLICATE_ID"] },
  { name: "an empty description", input: backlogWith("- [ ] [T-1]  | Files: a.ts | Test: npm test"), expected: ["BACKLOG_TASK_DESCRIPTION"] },
  { name: "a Test delimiter before Files", input: backlogWith("- [ ] [T-1] Task | Test: npm test | Files: a.ts"), expected: ["BACKLOG_FIELD_ORDER"] },
  { name: "a missing Files field", input: backlogWith("- [ ] [T-1] Task | Test: npm test"), expected: ["BACKLOG_FIELD_MISSING"] },
  { name: "a missing Test field", input: backlogWith("- [ ] [T-1] Task | Files: a.ts"), expected: ["BACKLOG_FIELD_MISSING"] },
  { name: "a duplicate Files field", input: backlogWith("- [ ] [T-1] Task | Files: a.ts | Files: b.ts | Test: npm test"), expected: ["BACKLOG_FIELD_DUPLICATE"] },
  { name: "an unknown task field", input: backlogWith("- [ ] [T-1] Task | Files: a.ts | Owner: x | Test: npm test"), expected: ["BACKLOG_FIELD_UNKNOWN"] },
  { name: "an empty Files list", input: backlogWith("- [ ] [T-1] Task | Files:  | Test: npm test"), expected: ["BACKLOG_FILES_EMPTY"] },
  { name: "an empty Files entry", input: backlogWith("- [ ] [T-1] Task | Files: a.ts, ,b.ts | Test: npm test"), expected: ["BACKLOG_FILES_EMPTY"] },
  { name: "an absolute Files path", input: backlogWith("- [ ] [T-1] Task | Files: /etc/passwd | Test: npm test"), expected: ["PATH_ABSOLUTE"] },
  { name: "a traversing Files path", input: backlogWith("- [ ] [T-1] Task | Files: ../a.ts | Test: npm test"), expected: ["PATH_TRAVERSAL"] },
  { name: "a NUL in a Files path", input: backlogWith("- [ ] [T-1] Task | Files: a\u0000b | Test: npm test"), expected: ["PATH_NUL"] },
  { name: "an empty Test command", input: backlogWith("- [ ] [T-1] Task | Files: a.ts | Test:   "), expected: ["BACKLOG_TEST_EMPTY"] },
  { name: "a done task after a todo task", input: backlogWith("- [ ] [T-1] First | Files: a.ts | Test: npm test", "- [x] [T-2] Second | Files: b.ts | Test: npm test"), expected: ["BACKLOG_TASK_ORDER"] },
  { name: "two in-progress tasks", input: backlogWith("- [~] [T-1] First | Files: a.ts | Test: npm test", "- [~] [T-2] Second | Files: b.ts | Test: npm test"), expected: ["BACKLOG_TASK_ORDER"] },
  { name: "a blocked task after an in-progress head", input: backlogWith("- [~] [T-1] First | Files: a.ts | Test: npm test", "- [!] [T-2] Second | Files: b.ts | Test: npm test"), expected: ["BACKLOG_TASK_ORDER"] },
  { name: "an in-progress task after a blocked head", input: backlogWith("- [!] [T-1] First | Files: a.ts | Test: npm test", "- [~] [T-2] Second | Files: b.ts | Test: npm test"), expected: ["BACKLOG_TASK_ORDER"] },
  { name: "an in-progress task after a todo head", input: backlogWith("- [ ] [T-1] First | Files: a.ts | Test: npm test", "- [~] [T-2] Second | Files: b.ts | Test: npm test"), expected: ["BACKLOG_TASK_ORDER"] },
];

for (const { name, input, expected } of INVALID) {
  test(`rejects ${name}`, () => {
    parseInvalid(input, ...expected);
  });
}
