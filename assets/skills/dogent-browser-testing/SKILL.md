---
name: dogent-browser-testing
description: Tests local web applications with Playwright, covering server lifecycle, selectors, waits, assertions and screenshot or log evidence. Use when verifying browser behavior of a local app.
---

## When to use

Use when a change must be verified in a real browser, or when a browser test
fails and its evidence needs interpretation.

## Inputs

- The local app, its start command and expected behavior.
- Current official Playwright documentation for the version in use.
- The acceptance criteria that define success.

## Procedure

1. Start the app in a controlled way (fixed command, port and environment) and
   wait until it is actually ready; stop it in a cleanup step.
2. Write the test from user-visible behavior: role and accessible-name
   selectors first, then stable attributes. Avoid brittle CSS and sleeps.
3. Use assertions that wait for the expected state instead of fixed delays.
4. Capture a screenshot and relevant console or network logs at the point of
   failure, and on success only when the plan asks for one capture.
5. Report only what was observed: what the browser showed, what the assertion
   proved and what remains inferred. When evidence is missing, stale or partial,
   mark the result inconclusive or failed instead of passed.

## Checks

- The server is stopped and the port is released after each run.
- Selectors are user-facing and stable.
- A screenshot or log is evidence of what was observed, not proof of behavior
  that was not exercised.
- No screenshot, log or result is fabricated; insufficient evidence is not
  reported as success.
- No secrets or personal data appear in captured artifacts.

## Output

Test command, pass/fail counts, failure artifacts (file paths) and a short
interpretation of the evidence.

## Stop conditions

Stop when the app cannot start, the environment is not local or controlled, or
the expected behavior is ambiguous.
