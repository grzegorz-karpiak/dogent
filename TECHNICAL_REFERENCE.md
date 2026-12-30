# Dōgent Technical Reference

This document contains detailed technical information about the Dōgent CLI, configuration, workflow state, and OpenCode integration. For the product overview and getting started guide, see [README.md](README.md). For the protection boundary and known limitations, see [SECURITY.md](SECURITY.md).

## Workflow and Task Lifecycle

Dōgent organizes work around three workflow documents:

- `docs/ROADMAP.md` — project direction, split into stages with outcomes and exit criteria.
- `docs/BACKLOG.md` — ordered tasks for the active stage. Task lines use the machine-readable format with `Files:` and `Test:` fields.
- `docs/PLAN.md` — the active task plan. It contains planning and verification fields such as context, goal, approach, acceptance criteria, scope, steps, verification, definition of done, assumptions, risks, and open questions.

Typical lifecycle:

1. Plan the next queue-head task and draft `docs/PLAN.md`.
2. Validate the plan and resolve blocking open questions.
3. Record explicit human approval with `dogent plan approve <task-id>`. Approval is tied to the task and plan content.
4. Start execution with `dogent plan start`.
5. Execute the approved task in small, reviewable steps.
6. Run the declared verification and prepare a completion report for human review.
7. Authorize closure and run `dogent task done [<task-id>]`. `task done` re-runs verification before closing the task and archiving the plan.
8. When the current stage is complete, advance with `dogent stage next`.

If requirements, scope, risks, or assumptions change, revise the plan (`dogent plan revise <task-id>`) and obtain a new approval before continuing. `dogent plan discard <task-id>` removes an abandoned draft and its approval record.

Task states in the backlog are `[ ]` pending, `[~]` in progress, `[!]` blocked (human-owned), and `[x]` done.

## OpenCode TUI

Quickstart: `install/init -> start OpenCode -> /dogent`.

With the OpenCode target installed, `/dogent` is the single public TUI entry point. No-arg `/dogent` shows state-aware next actions (read-only). Supported actions: `help`, `status`, `roadmap`, `backlog`, `plan`, `clarify`, `execute`, `approve`, `start`, `done`. Planner/executor actions are routed safely; deterministic actions (`approve`, `start`, `done`) require explicit confirmation and do not mutate on cancel. CLI commands remain supported.

## CLI Reference

| Command                          | Purpose                                                                        |
| -------------------------------- | ------------------------------------------------------------------------------ |
| `dogent init`                    | Install the workflow into a project; read-only no-op when already installed.   |
| `dogent sync`                    | Reconcile the installed project with the currently installed package.          |
| `dogent check`                   | Validate config, lock, workflow documents, managed assets, and project skills. |
| `dogent doctor`                  | Diagnose installation problems and suggest repairs.                            |
| `dogent status`                  | Show the active stage, queue head, plan state, and next action.                |
| `dogent recover`                 | Roll back or clean up an interrupted transaction, or break a stale lock.       |
| `dogent plan approve <task-id>`  | Record the human approval of the draft plan.                                   |
| `dogent plan revise <task-id>`   | Reopen an approved or in-progress plan as a draft.                             |
| `dogent plan discard <task-id>`  | Drop a plan and its approval record.                                           |
| `dogent plan start`              | Mark the approved plan in progress.                                            |
| `dogent task done [<task-id>]`   | Re-run verification, close the task, and archive the plan.                     |
| `dogent stage next [<stage-id>]` | Advance to the next stage when the current one is complete.                    |

Global flags:

- `--cwd <dir>` — change the project-discovery start directory.
- `--json` — emit one machine-readable JSON response on stdout.
- `--version` — print the package version.
- `--help` — print usage.

Exit codes:

- `0` — success.
- `1` — blocked by a workflow refusal (diagnostics explain why).
- `2` — usage or runtime error.

With `--json`, every command returns one compact JSON document whose status and exit code follow the same mapping.

## Configuration

`dogent init` writes `dogent.config.json`.

Key rules:

- The target set is immutable for an installation. `dogent check` reports a mismatch and `dogent sync` refuses with `TARGET_SET_CHANGED_REINSTALL_REQUIRED`.
- Unknown keys are validation errors.
- `workflow.gate.enabled` controls only the OpenCode plugin’s approved-plan edit gate.
- `guard.enabled` and `guard.auditLog` control only the optional sanitized audit log.
- With `agents-md` only, Dōgent does not install OpenCode plugin assets, skills, agents, or commands, and `opencode` must be `{}`.

Both targets (default profile):

```json
{
	"version": 1,
	"workflow": {
		"mode": "staged",
		"gate": { "enabled": true },
		"verificationTimeoutMs": 600000
	},
	"agents": { "targets": ["opencode", "agents-md"] },
	"opencode": { "config": "opencode.jsonc" },
	"skills": { "preset": "curated" },
	"guard": { "enabled": false, "auditLog": false }
}
```

OpenCode only:

```json
{
	"version": 1,
	"workflow": {
		"mode": "staged",
		"gate": { "enabled": true },
		"verificationTimeoutMs": 600000
	},
	"agents": { "targets": ["opencode"] },
	"opencode": { "config": "opencode.jsonc" },
	"skills": { "preset": "curated" },
	"guard": { "enabled": false, "auditLog": false }
}
```

AGENTS.md only:

```json
{
	"version": 1,
	"workflow": {
		"mode": "staged",
		"gate": { "enabled": false },
		"verificationTimeoutMs": 600000
	},
	"agents": { "targets": ["agents-md"] },
	"opencode": {},
	"skills": { "preset": "curated" },
	"guard": { "enabled": false, "auditLog": false }
}
```

Replace `opencode.jsonc` with the selected OpenCode config path if a different config file was chosen during initialization.

## Shared Approvals

`.dogent/approvals.json` is committed project state. Every clone that receives the commit honors the same approval record.

An approval record stores:

- task ID,
- plan hash,
- approval timestamp.

The plan hash detects a changed plan. It does not prove who approved the plan. Any process with sufficient filesystem access can rewrite a consistent record, so approvals are shared workflow state, not authenticated identity.

## Ownership, Sync, and Recovery

`dogent.lock.json` records which files Dōgent created and their last known hashes.

`dogent sync` reconciles three inputs: the lock, the bytes on disk, and the currently installed package. It updates unchanged managed files, reports local modifications as conflicts (with a backup under `--force`), restores missing owned files, and reports or prunes orphans.

State-changing commands run in a journaled transaction with a CLI lock and durable backups under `.dogent/backups/`. If a command is interrupted, `dogent recover` rolls the transaction back or cleans it up, and `dogent doctor` explains what it found.

The CLI lock serializes cooperating Dōgent CLI processes only. It does not block agents, editors, scripts, or MCP tools.

## OpenCode Guardrails

When the `opencode` target is installed, the Dōgent plugin adds a deny-only permission hook.

Agent scope:

- Dōgent workflow/approval rules apply only to managed agents (`dogent-planner`, `dogent-executor`).
- Native OpenCode agents keep base OpenCode permissions and receive no Dōgent workflow override or permission grant.
- Subagent permission events are classified by the invoking child agent identity only; missing/malformed/unsafe identity fails closed.
- Managed planner may edit workflow docs (`ROADMAP.md`, `BACKLOG.md`, `PLAN.md`) only when OpenCode base permission allows; managed executor may edit ordinary project files only when OpenCode base permission allows.
- With `workflow.gate.enabled`, a managed executor also needs a valid approved or in-progress plan before editing ordinary project files.
- Universal Dōgent protection covers Dōgent-owned assets/state/config, generated and pack-managed assets, locks/approvals, managed config entries and protected ancestors. `AGENTS.md`, `.gitignore` and unowned Project Skills are user-owned surfaces outside the universal denylist.

The hook only ever adds a denial. It never allows what OpenCode would otherwise ask about or deny.

For the full security boundary and known limitations, see [SECURITY.md](SECURITY.md).

## Project Skills

Project-owned skills live in `.opencode/skills/<id>/SKILL.md`.

Rules:

- IDs must not begin with `dogent-` (reserved for official Dōgent skills).
- Project skills are user-owned: Dōgent validates them, preserves them byte-for-byte, and never adds them to the lock.
- `dogent init` and `dogent sync` never modify project skills.
- Unowned Project Skills are outside the universal Dōgent denylist; managed Dōgent agents remain restricted by generated frontmatter/role rules.
