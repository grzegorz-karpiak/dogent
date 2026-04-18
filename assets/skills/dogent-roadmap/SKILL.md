---
name: dogent-roadmap
description: Facilitates ROADMAP discussion and updates docs/ROADMAP.md with stages whose outcomes express user/product value and whose exit criteria are observable. Use when creating or refining the project roadmap or reviewing stage advancement.
---

## When to use

Use when the human asks to create, refine or review `docs/ROADMAP.md`, or when a
stage may be advanced.

## Inputs

- The current `docs/ROADMAP.md`, active `docs/BACKLOG.md` and any `docs/PLAN.md`.
- The human's intent for the product or project.
- Relevant project instructions and verified facts about the current state.

## Procedure

1. Read the existing roadmap and the active stage before proposing changes.
2. For missing context, use `dogent-clarify` when it is available; otherwise ask
   the human directly. Do not guess at business intent.
3. Propose stages whose outcomes describe user/product value, not just task
   completion. Give every stage exit criteria another person can observe.
4. Consider relevant non-functional qualities (security, reliability,
   performance, accessibility, operability) where the stage touches them.
5. Discuss and refine with the human, then write the agreed result to
   `docs/ROADMAP.md`.

## Checks

- Each stage has a clear outcome and observable exit criteria.
- Stage order and dependencies are explicit.
- No code, tests or configuration were edited.

## Before advancing a stage

Review whether the stage outcome and exit criteria were actually achieved and
whether material follow-up risks remain. All task checkboxes being done is not
proof of product success.

## Output

The updated roadmap and a short summary of what changed and why.

## Stop conditions

Stop when the human's intent is unclear, when a decision belongs to the human,
or when the request would require editing code.
