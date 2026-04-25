---
name: dogent-technical-docs
description: Co-authors technical documents such as specs, decision records and READMEs while separating facts, proposals, assumptions and open questions. Use when writing or reviewing technical documentation.
---

## When to use

Use when writing or reviewing a specification, decision record, README,
architecture note or any technical document that must stay consistent with
`docs/ROADMAP.md`, `docs/BACKLOG.md` and `docs/PLAN.md`.

## Inputs

- Existing project documents and the decision they must reflect.
- Verified code, commands or external sources for factual claims.
- The audience and the decision the document should support.

## Procedure

1. Read the authoritative project documents first and note contradictions
   instead of silently reconciling them.
2. Separate clearly labeled sections: authoritative facts, proposed decisions,
   assumptions and unresolved questions.
3. For an ADR, record the question, the decision, the alternatives, the material
   consequences and trade-offs, and the conditions that should trigger
   reconsideration.
4. Attribute decisions only when the source supports it. Never invent business
   rationale or claim the human decided something they did not.
5. Use original examples and wording; keep the document aligned with ROADMAP,
   BACKLOG and PLAN status.
6. Review for stale claims and update the document when reality departs from it.

## Checks

- Facts are traceable to a source; proposals are marked as proposals.
- Assumptions and open questions are visible, not buried in prose.
- Open questions are recorded rather than resolved by guessing.
- No decision is attributed to the human without evidence.

## Output

The document (or a proposed patch) plus a short list of open questions and the
assumptions it relies on.

## Stop conditions

Stop when the source of truth is contradictory and the human must decide which
document wins.
