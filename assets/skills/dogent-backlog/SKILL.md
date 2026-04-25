---
name: dogent-backlog
description: Turns the active ROADMAP stage into ordered BACKLOG tasks using the exact task grammar with Files and Test fields. Use when populating or refining docs/BACKLOG.md for the active stage.
---

## When to use

Use when the active stage needs ordered tasks in `docs/BACKLOG.md`, or when
existing tasks need scope, ordering or verification details.

## Inputs

- The active stage and its outcome in `docs/ROADMAP.md`.
- The current `docs/BACKLOG.md` and any active `docs/PLAN.md`.
- Verified paths and commands from the repository.

## Procedure

1. Read the active stage outcome and the current backlog.
2. Split the stage into tasks that are independently plannable,
   implementable, reviewable and verifiable.
3. Relate every task to the stage outcome and order them by dependency.
4. Write each line in the exact contract:
   `- [ ] [T-XXX] Deliverable | Files: path, path | Test: command`.
5. Validate that every listed path and command is real or will be created by
   that task, and that the test actually proves the deliverable.
6. Resolve missing scope or verification details with `dogent-clarify` when it
   is available; otherwise ask the human directly.

## Checks

- IDs are unique and ordered.
- Unfinished tasks carry the machine-readable tail.
- Never set or clear `[!]` without explicit human direction; report the blocker and ask.
- Tasks stay small enough for one reviewable diff.
- No acceptance criteria are added to the BACKLOG grammar; those belong in
  `docs/PLAN.md`.
- No code was edited.

## Output

The updated backlog and a short summary of added, reordered or refined tasks.

## Stop conditions

Stop when the stage outcome is unclear, when a task cannot be verified, or when
the request would require editing code.
