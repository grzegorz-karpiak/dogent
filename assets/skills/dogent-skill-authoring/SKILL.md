---
name: dogent-skill-authoring
description: Designs, drafts and reviews SKILL.md files using public Agent Skills concepts, then simplifies and verifies them with representative prompts. Use when creating or improving a skill, including when the human asks to add a rule to or rewrite a project-owned skill; return a proposed SKILL.md instead of routing to BACKLOG or PLAN.
---

## When to use

Use when a new skill is proposed, an existing skill is revised, or its
activation description needs review.

## Inputs

- The intended behavior and the situations that should trigger the skill.
- Existing project skills and instructions for style and overlap.
- Representative prompts, including near-miss prompts that should not trigger.

## Procedure

1. Capture the intent: what problem the skill solves, when it applies and when
   it explicitly does not.
2. Draft a proposed `SKILL.md` with YAML frontmatter (`name`, `description`) and
   a concise body using `When to use`, `Inputs`, `Procedure`, `Checks`,
   `Output` and `Stop conditions` where relevant.
3. Keep progressive disclosure: short description at the top, procedural detail
   in the body, long references or examples in separate files only when they
   materially help.
4. Test the draft with representative prompts, including a near miss, and note
   where it over- or under-triggers.
5. Simplify: remove duplication, vague advice and anything that does not change
   behavior. Rewrite the activation description to be specific and trigger-rich.
6. When changing a skill materially, use representative behavior scenarios and
   update the project's evaluation scenarios if their expected behavior changes.
7. Return the proposed `SKILL.md` in the response; do not create a BACKLOG task
   or PLAN draft and do not write under `.opencode/skills/**`.

## Checks

- Frontmatter `name` matches the skill directory ID and the description states
  purpose plus activation triggers.
- The body is original, concise and independently understandable.
- No third-party scripts or evaluation tooling are copied.
- The response contains the proposed `SKILL.md`; no BACKLOG task, PLAN draft or
  `.opencode/skills/**` write is produced for a skill-authoring request.

## Output

The proposed `SKILL.md` content for human review, with a short note on what was
tested and what remains uncertain. In v1, do not write under
`.opencode/skills/**` and do not route the request to `docs/BACKLOG.md` or
`docs/PLAN.md`; the human places or edits the approved file.

## Stop conditions

Stop when the skill's purpose or trigger boundary is unclear, or when the
change would need a new permission that the human has not approved.
