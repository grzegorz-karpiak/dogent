---
name: dogent-test-first
description: Derives tests from PLAN acceptance criteria before implementation, covers edge cases and regressions, and shows observed failing output before the minimal fix. Use when implementing behavior that must be correct.
---

## When to use

Use when a task implements business rules, edge cases or a bugfix regression
where a test can express the expected behavior before the code exists.

## Inputs

- The approved PLAN and its Acceptance Criteria IDs.
- Existing tests, fixtures and the declared verification command.
- The observed current behavior.

## Procedure

1. Translate each acceptance criterion into one or more assertions with
   expected values derived from the requirement, not from the current code.
2. Add edge cases: empty, boundary, invalid input, ordering and error paths
   relevant to the change.
3. Run the tests and show the observed failing output.
4. Implement the minimum change that satisfies the tests.
5. Re-run the same tests and the declared verification; show the actual result.
6. If test-first is unsuitable (documentation-only or mechanical changes),
   define an alternative evidence method and explain why it is sufficient.

## Checks

- Assertions reflect accepted behavior, not implementation assumptions.
- A test can fail for the right reason (no vacuous assertions).
- No existing assertion was weakened or deleted to make the change pass.
- The regression test would fail on the pre-change code.

## Output

The failing-then-passing evidence, the final test counts and any uncovered
criterion.

## Stop conditions

Stop when a criterion is ambiguous, an existing test contradicts the
requirement, or satisfying the test requires an unapproved scope, dependency or
architecture change; the human decides which direction is authoritative.
