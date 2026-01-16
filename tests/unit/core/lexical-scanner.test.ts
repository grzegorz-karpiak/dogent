import assert from "node:assert/strict";
import test from "node:test";
import {
  LEXICAL_SCANNER_DIAGNOSTIC_CODES,
  LEXICAL_STATES,
  type LexicalScanResult,
  type LexicalSpan,
  scanWorkflowMarkdown,
} from "../../../src/core/lexical-scanner.js";

const PATH = "docs/PLAN.md";

function scan(input: string): LexicalScanResult {
  return scanWorkflowMarkdown(input, { path: PATH });
}

function doc(lines: string[]): string {
  return lines.join("\n");
}

function statesAtEnd(result: LexicalScanResult): string[] {
  return result.lines.map((line) => line.stateAtEnd);
}

function allSpans(result: LexicalScanResult): LexicalSpan[] {
  return result.lines.flatMap((line) => line.spans);
}

function diagnosticCodes(result: LexicalScanResult): string[] {
  return result.diagnostics.map((diagnostic) => diagnostic.code);
}

test("exposes the closed lexical state and diagnostic code lists", () => {
  assert.deepEqual(LEXICAL_STATES, ["normal", "html-comment", "fenced-code", "inline-code"]);
  assert.deepEqual(LEXICAL_SCANNER_DIAGNOSTIC_CODES, [
    "WORKFLOW_UNCLOSED_FENCE",
    "WORKFLOW_UNCLOSED_INLINE_CODE",
    "WORKFLOW_UNCLOSED_HTML_COMMENT",
  ]);
});

test("keeps a fenced block wholly inside an HTML comment inert", () => {
  const result = scan(doc(["<!--", "```ts", "const x = 1;", "```", "```", "-->"]));
  assert.deepEqual(statesAtEnd(result), [
    "html-comment",
    "html-comment",
    "html-comment",
    "html-comment",
    "html-comment",
    "normal",
  ]);
  assert.equal(result.diagnostics.length, 0);
  assert.ok(allSpans(result).every((span) => span.state === "html-comment"));
  assert.deepEqual(result.lines[0].spans, [
    { line: 1, startColumn: 0, endColumn: 4, state: "html-comment" },
  ]);
  assert.deepEqual(result.lines[5].spans, [
    { line: 6, startColumn: 0, endColumn: 3, state: "html-comment" },
  ]);
});

test("keeps inline backticks wholly inside an HTML comment inert", () => {
  const input = "<!-- `code` ``` ~~~ -->";
  const result = scan(input);
  assert.deepEqual(statesAtEnd(result), ["normal"]);
  assert.deepEqual(allSpans(result), [
    { line: 1, startColumn: 0, endColumn: input.length, state: "html-comment" },
  ]);
});

test("keeps comment delimiters inside a fence inert", () => {
  const result = scan(doc(["```", "<!-- not a comment", "-->", "```"]));
  assert.deepEqual(statesAtEnd(result), ["fenced-code", "fenced-code", "fenced-code", "normal"]);
  assert.equal(result.diagnostics.length, 0);
  assert.ok(allSpans(result).every((span) => span.state === "fenced-code"));
});

test("keeps comment delimiters inside inline code inert", () => {
  const result = scan("`<!--`");
  assert.deepEqual(statesAtEnd(result), ["normal"]);
  assert.deepEqual(allSpans(result), [
    { line: 1, startColumn: 0, endColumn: 6, state: "inline-code" },
  ]);
});

test("recognizes a comment opener on an indented line and carries it", () => {
  const result = scan(doc(["    <!-- note", "    -->", "after"]));
  assert.deepEqual(result.lines.map((line) => line.indentedCode), [true, false, false]);
  assert.deepEqual(statesAtEnd(result), ["html-comment", "normal", "normal"]);
  assert.deepEqual(result.lines[0].spans, [
    { line: 1, startColumn: 4, endColumn: 13, state: "html-comment" },
  ]);
  assert.deepEqual(result.lines[1].spans, [
    { line: 2, startColumn: 0, endColumn: 7, state: "html-comment" },
  ]);
});

test("does not recognize fence or inline openers on an indented line", () => {
  const result = scan(doc(["    ```", "\t`x`"]));
  assert.deepEqual(result.lines.map((line) => line.indentedCode), [true, true]);
  assert.deepEqual(statesAtEnd(result), ["normal", "normal"]);
  assert.deepEqual(allSpans(result), []);
  assert.equal(result.diagnostics.length, 0);
});

test("masks comments precisely when they sit next to real tasks", () => {
  const input = doc(["- [ ] real task <!-- note", "- [x] masked task", "--> - [ ] real again"]);
  const result = scan(input);
  assert.deepEqual(statesAtEnd(result), ["html-comment", "html-comment", "normal"]);
  assert.deepEqual(result.lines[0].spans, [
    { line: 1, startColumn: 16, endColumn: 25, state: "html-comment" },
  ]);
  assert.deepEqual(result.lines[1].spans, [
    { line: 2, startColumn: 0, endColumn: 17, state: "html-comment" },
  ]);
  assert.deepEqual(result.lines[2].spans, [
    { line: 3, startColumn: 0, endColumn: 3, state: "html-comment" },
  ]);
});

test("requires a closing fence of the same marker and at least the opener length", () => {
  const result = scan(doc(["````", "```", "~~~~", "`````"]));
  assert.deepEqual(statesAtEnd(result), ["fenced-code", "fenced-code", "fenced-code", "normal"]);
  assert.equal(result.diagnostics.length, 0);
});

test("closes tilde fences only with a long enough tilde run", () => {
  const result = scan(doc(["~~~", "```", "~~~~"]));
  assert.deepEqual(statesAtEnd(result), ["fenced-code", "fenced-code", "normal"]);
});

test("requires a closing fence with only whitespace after it", () => {
  const result = scan(doc(["```", "``` not a closer", "```   "]));
  assert.deepEqual(statesAtEnd(result), ["fenced-code", "fenced-code", "normal"]);
  assert.equal(result.diagnostics.length, 0);
});

test("carries inline-code state across lines and matches the run length exactly", () => {
  const result = scan(doc(["``a", "`b", "c``"]));
  assert.deepEqual(statesAtEnd(result), ["inline-code", "inline-code", "normal"]);
  assert.deepEqual(allSpans(result), [
    { line: 1, startColumn: 0, endColumn: 3, state: "inline-code" },
    { line: 2, startColumn: 0, endColumn: 2, state: "inline-code" },
    { line: 3, startColumn: 0, endColumn: 3, state: "inline-code" },
  ]);
});

test("does not open a fence while inline code is active", () => {
  const result = scan(doc(["`x", "```", "y`"]));
  assert.deepEqual(statesAtEnd(result), ["inline-code", "inline-code", "normal"]);
  assert.ok(allSpans(result).every((span) => span.state === "inline-code"));
  assert.equal(result.diagnostics.length, 0);
});

test("lets a fence opener consume the whole line including comment-like info text", () => {
  const result = scan(doc(["``` <!--", "still fence", "```"]));
  assert.deepEqual(statesAtEnd(result), ["fenced-code", "fenced-code", "normal"]);
  assert.ok(allSpans(result).every((span) => span.state === "fenced-code"));
});

test("the first state-opening token masks later delimiters on the line", () => {
  const commentFirst = scan("text <!-- `code` --> tail");
  assert.deepEqual(allSpans(commentFirst), [
    { line: 1, startColumn: 5, endColumn: 20, state: "html-comment" },
  ]);
  assert.deepEqual(statesAtEnd(commentFirst), ["normal"]);

  const inlineFirst = scan("`code <!-- fence`");
  assert.deepEqual(allSpans(inlineFirst), [
    { line: 1, startColumn: 0, endColumn: 17, state: "inline-code" },
  ]);
});

test("resumes normal scanning after a comment closes mid-line", () => {
  const result = scan("<!-- c --> `x`");
  assert.deepEqual(allSpans(result), [
    { line: 1, startColumn: 0, endColumn: 10, state: "html-comment" },
    { line: 1, startColumn: 11, endColumn: 14, state: "inline-code" },
  ]);
  assert.deepEqual(statesAtEnd(result), ["normal"]);
});

test("handles CRLF input without shifting line numbers", () => {
  const result = scan("```\r\ncode\r\n```\r\n");
  assert.deepEqual(statesAtEnd(result), ["fenced-code", "fenced-code", "normal"]);
  assert.equal(result.diagnostics.length, 0);
});

test("reports an unclosed fence at its opening line and leaves the rest opaque", () => {
  const result = scan(doc(["text", "```", "code", "more"]));
  assert.deepEqual(statesAtEnd(result), ["normal", "fenced-code", "fenced-code", "fenced-code"]);
  assert.deepEqual(diagnosticCodes(result), ["WORKFLOW_UNCLOSED_FENCE"]);
  const [diagnostic] = result.diagnostics;
  assert.equal(diagnostic.line, 2);
  assert.equal(diagnostic.path, PATH);
  assert.equal(diagnostic.category, "workflow");
  assert.equal(diagnostic.severity, "error");
});

test("reports an unclosed inline-code span at its opening line", () => {
  const result = scan(doc(["ok", "`open", "```"]));
  assert.deepEqual(statesAtEnd(result), ["normal", "inline-code", "inline-code"]);
  assert.deepEqual(diagnosticCodes(result), ["WORKFLOW_UNCLOSED_INLINE_CODE"]);
  assert.equal(result.diagnostics[0].line, 2);
});

test("reports an unclosed HTML comment at its opening line", () => {
  const result = scan(doc(["a", "<!--", "b", "c"]));
  assert.deepEqual(diagnosticCodes(result), ["WORKFLOW_UNCLOSED_HTML_COMMENT"]);
  assert.equal(result.diagnostics[0].line, 2);
  assert.ok(result.lines.slice(1).every((line) => line.stateAtEnd === "html-comment"));
});
