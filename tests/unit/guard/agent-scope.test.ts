import assert from "node:assert/strict";
import test from "node:test";
import {
  AGENT_SCOPES,
  MANAGED_AGENT_IDS,
  classifyAgentScope,
} from "../../../src/guard/agent-scope.js";

test("exposes the closed agent-scope classification set", () => {
  assert.deepEqual(AGENT_SCOPES, ["planner", "executor", "native", "unresolved"]);
  assert.deepEqual(MANAGED_AGENT_IDS, {
    planner: "dogent-planner",
    executor: "dogent-executor",
  });
});

test("classifies exact managed IDs as planner/executor only", () => {
  assert.equal(classifyAgentScope("dogent-planner"), "planner");
  assert.equal(classifyAgentScope("dogent-executor"), "executor");
  assert.equal(classifyAgentScope("DOGENT-PLANNER"), "native");
  assert.equal(classifyAgentScope("dogent-planner "), "unresolved");
  assert.equal(classifyAgentScope("dogent-executor\n"), "unresolved");
});

test("classifies other safe runtime IDs as native", () => {
  for (const agent of ["build", "plan", "custom-agent", "a", "A1._-z", "0agent"]) {
    assert.equal(classifyAgentScope(agent), "native", agent);
  }
});

test("fails closed to unresolved for missing, malformed or unsafe IDs", () => {
  const unsafe: unknown[] = [
    undefined,
    null,
    "",
    " ",
    "bad agent",
    "bad/agent",
    "../escape",
    "agent\nname",
    "a".repeat(65),
    42,
    true,
    {},
    [],
    Symbol("dogent-planner"),
  ];
  for (const value of unsafe) {
    assert.equal(classifyAgentScope(value), "unresolved", String(value));
  }
});

test("classifier is pure and does not mutate input objects", () => {
  const boxed = Object("dogent-planner");
  const before = JSON.stringify({ value: String(boxed) });
  assert.equal(classifyAgentScope(boxed), "unresolved");
  assert.equal(JSON.stringify({ value: String(boxed) }), before);
});
