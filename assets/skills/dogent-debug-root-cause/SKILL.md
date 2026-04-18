---
name: dogent-debug-root-cause
description: Finds the root cause of a failure with small distinguishable hypotheses and the cheapest separating observation, then applies the smallest cause-limited fix. Use when debugging an error, failing test or wrong behavior.
---

## When to use

Use when something fails or behaves unexpectedly and the cause is not yet confirmed.

## Inputs

- The failing command, test or observed behavior with its exact output.
- The relevant code path, environment and recent changes.

## Procedure

1. State the symptom and the expected behavior precisely.
2. Inspect the relevant code path and environment before changing anything.
3. Form a small set of hypotheses that predict different observations.
4. Choose the cheapest safe observation that separates them (a targeted test,
   a log line, a minimal reproduction) and run it.
5. Confirm the cause with actual evidence. A plausible story is not proof.
6. Apply the smallest fix limited to that cause.
7. Add or update a regression test when appropriate and re-run verification.

## Checks

- The fix addresses the confirmed cause, not the visible symptom.
- No error is hidden, no assertion weakened and no fallback added merely to
  suppress the failure.
- The reproduction no longer fails for the right reason.

## Output

Symptom, confirmed cause with evidence, the fix and its verification result,
and any remaining uncertainty.

## Stop conditions

Stop when two corrections on the same issue have failed: record what was
learned and ask the human before trying again.
