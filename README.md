# 道 Dōgent

**The Way of the Agent.**

_A structured, human-guided workflow for AI coding agents._

Turn project goals into ordered tasks, approved plans and verified results - one deliberate step at a time.

**Understand first. Plan deliberately. Approve explicitly. Execute methodically. Verify before completion.**

AI coding agents can generate code, but effective software development also needs project context, deliberate planning, explicit decisions, and reliable verification. Dōgent provides a structured, human-guided workflow that keeps this work traceable from project direction to verified completion. The agent does the work. The human owns the decisions. Dōgent keeps the process on track.

Dōgent is a local, offline-by-default developer tool. OpenCode (V2) is the first full integration; the core workflow documents follow the public `AGENTS.md` standard. It requires Node.js 22 or newer and is licensed under Apache-2.0.

## Why Dōgent

Code generation is fast, but unstructured agent work can drift: context gets lost, plans stay implicit, decisions are made silently, and “done” becomes a claim instead of evidence.

Dōgent addresses this by organizing agent work around shared project documents, explicit human approval, and declared verification. The result is a workflow where direction, task scope, implementation intent, and completion evidence remain visible and reviewable.

## The Principles of Dōgent

### 01. Understand

**Understand before acting.**

Establish the project's context, objectives and constraints. Resolve ambiguities, distinguish facts from assumptions, and ask when critical information is missing.

### 02. Plan

**Break complexity into deliberate steps.**

Define the project's direction, organize work into ordered tasks, and prepare one detailed, verifiable plan for the next task.

### 03. Approve

**Human judgment before implementation.**

Every implementation plan requires explicit human approval. Approval is tied to the exact task and plan content; changes invalidate the approval.

### 04. Execute

**Follow the plan with discipline.**

Work on the approved task, respect its intended boundaries, follow the defined steps, and stop when new information invalidates the plan or requires a human decision.

### 05. Verify

**Prove completion before moving forward.**

Run the task's declared verification command and assess the results against its acceptance criteria. Task completion and plan archival require successful verification and the required human review.

> One deliberate step at a time. Every completion must be verified.

## How Dōgent Works

Dōgent organizes work around three workflow documents:

- `docs/ROADMAP.md` - project direction: stages with outcomes and exit criteria.
- `docs/BACKLOG.md` - queued work: ordered tasks, each with `Files:` and `Test:` fields.
- `docs/PLAN.md` - the active task plan: context, goal, approach, acceptance criteria, scope, steps, verification, definition of done, assumptions, risks, and open questions.

The workflow loop:

1. **Understand the task and gather context.** Review the roadmap/backlog, inspect relevant code and constraints, and separate facts, assumptions, and unknowns.
2. **Analyze alternatives and prepare the plan.** Define the next task’s approach, scope, acceptance criteria, and verification.
3. **Validate the plan.** Ensure the plan is structurally complete and ready for review (unresolved blocking questions prevent approval).
4. **Obtain human approval.** The human explicitly approves the exact task plan (`dogent plan approve <task-id>`). A changed plan requires a new approval.
5. **Execute incrementally.** The executor works on the approved task in small, reviewable steps (`dogent plan start`, then execution). If requirements, scope, risks, or assumptions change, execution stops for reassessment and plan revision.
6. **Test and review.** Checks are derived from acceptance criteria; results are reported with observed evidence.
7. **Verify completion.** The declared verification command is run before closure (`dogent task done` re-runs verification).
8. **Conduct human review and authorize closure.** The human reviews the diff/completion report before authorizing task closure.
9. **Record decisions and advance.** Relevant decisions remain in project records; when a stage is complete, advance with `dogent stage next`.

Some steps are human decisions (approval, review/closure authorization, blocker decisions), some are agent work (planning/execution), and some are Dōgent CLI checks (validation, approval matching, verification-before-close). Not every conceptual step is a separate automated runtime action.

## What Makes Dōgent Different

### Explicit approval

Implementation does not proceed on an unreviewed plan. Dōgent records human approval for a specific task and plan content (hash-based). If the plan changes, the approval is no longer valid.

### Bounded execution

The planner and executor roles are separated. The planner prepares workflow documents; the executor works from the approved plan on project files. When the OpenCode integration is installed, Dōgent adds deny-only guardrails that restrict workflow-document/project-file edits by role and protect Dōgent-owned assets. If assumptions, scope, or requirements change, the workflow requires reassessment instead of silently continuing in a different direction.

### Verified completion

Task completion is tied to declared verification. `dogent task done` re-runs the task’s verification command before closing the task and archiving the plan. A reported result is not treated as completion without that verification step.

## Core Capabilities

The current implementation includes:

- **OpenCode (V2) workflow integration.** Two primary agents: `dogent-planner` (plans roadmap/backlog/plan) and `dogent-executor` (executes an approved plan).
- **Slash commands for the workflow.** `/dogent-roadmap`, `/dogent-backlog`, `/dogent-plan`, `/dogent-execute`, and `/dogent-clarify`.
- **Workflow document model.** A staged loop over `docs/ROADMAP.md`, `docs/BACKLOG.md`, and `docs/PLAN.md`, with task states `[ ]`, `[~]`, `[!]`, `[x]` (`[!]` is human-owned).
- **Deterministic CLI workflow controls.** Commands for install/sync/check/diagnostics/status/recovery, plan approval lifecycle, task completion, and stage advancement (see [Commands](#commands)).
- **Approval records.** `.dogent/approvals.json` stores task/plan-hash/timestamp approval state as shared project state; plan content changes invalidate approval.
- **Ownership and safe reconciliation.** `dogent.lock.json` tracks Dōgent-managed files; `dogent sync` reconciles lock, disk state, and package assets; installed projects are not overwritten by `dogent init`.
- **Transactional recovery.** State-changing commands use journaled transactions, durable backups under `.dogent/backups/`, and a CLI lock for cooperating Dōgent processes; `dogent recover` and `dogent doctor` support interrupted or inconsistent states.
- **OpenCode deny-only guardrails (best-effort).** Role-based edit boundaries, protection for Dōgent-owned/config/lock/state/skill paths, optional approved-plan edit gate (`workflow.gate.enabled`), and optional sanitized audit log (`guard.auditLog`).
- **Project-owned skills.** Project skills live in `.opencode/skills/<id>/SKILL.md` (IDs must not start with `dogent-`). Dōgent validates and preserves them; it does not claim ownership of them.
- **Bundled curated Dōgent skills.** The package ships `dogent-*` skills for roadmap/backlog/planning/execution/clarification/testing/debugging/docs/MCP/browser/skill authoring workflows.

## Getting Started

### Prerequisites

- Node.js 22 or newer
- A project where you want to install the Dōgent workflow

### Install

```bash
npm install --save-dev dogent
npx --no-install dogent --version
```

### Initialize a project

```bash
npx --no-install dogent init
npx --no-install dogent check
npx --no-install dogent status
```

`dogent init` installs the workflow into the current project (configuration, ownership lock, approvals file, managed blocks, and-when the OpenCode target is selected-agents, commands, skills, plugin, and plugin registration). Running it again on an installed project is a read-only no-op that reports drift.

With OpenCode, continue with the slash commands:

- `/dogent-roadmap` - refine the roadmap.
- `/dogent-backlog` - queue the next tasks.
- `/dogent-plan` - draft the plan for the queue-head task.
- `/dogent-execute` - execute an approved plan.
- `/dogent-clarify` - resolve ambiguity before deciding.

With the `agents-md` target only, ask your coding agent to review the managed `AGENTS.md` block, create or refine `docs/ROADMAP.md`, and populate `docs/BACKLOG.md`.

### Upgrade an installed project

After a package upgrade:

```bash
npm update dogent
npx --no-install dogent sync
```

`dogent init` never overwrites an installed project; it reports drift and points to `check` and `sync`.

## Commands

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

Global flags: `--cwd <dir>` changes the project-discovery start directory, `--json` emits one machine-readable JSON response on stdout, `--version` prints the package version, and `--help` prints usage.

Exit codes: `0` success, `1` blocked by a workflow refusal (the diagnostics explain why), `2` usage or runtime error. With `--json`, every command returns one compact JSON document whose status and exit code follow the same mapping.

## Configuration

`dogent init` writes `dogent.config.json`. The target set is immutable for an installation: `check` reports a mismatch and `sync` refuses with `TARGET_SET_CHANGED_REINSTALL_REQUIRED`. Replace `opencode.jsonc` in the examples below if `init` selected a different OpenCode config path.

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

With `agents-md` only there is no OpenCode plugin, skills, agents, or commands, and `opencode` must be `{}`. `workflow.gate.enabled` controls only the OpenCode plugin's approved-plan edit gate; `guard.enabled` and `guard.auditLog` control only the optional sanitized audit log. Unknown keys are validation errors, never silently ignored.

## Project Skills

Project-owned skills live in `.opencode/skills/<id>/SKILL.md`. Their IDs must not begin with `dogent-`, which is reserved for official Dōgent skills. Project skills are user-owned: Dōgent validates them, preserves them byte-for-byte, and never adds them to the lock; `init` and `sync` never modify them, and both Dōgent agents are denied edits to them.

## Shared Approvals

`.dogent/approvals.json` is committed project state: every clone that receives the commit honors the same approval record. A record holds the task ID, the plan hash, and the approval timestamp. The plan hash detects a changed plan; it does not prove who approved it. Any process with sufficient filesystem access can rewrite a consistent record, so approvals are shared state, not authenticated identity.

## Ownership, Sync, and Recovery

`dogent.lock.json` records which files Dōgent created and their last known hashes. `dogent sync` reconciles three inputs-the lock, the bytes on disk, and the currently installed package-and updates unchanged managed files, reports local modifications as conflicts (with a backup under `--force`), restores missing owned files, and reports or prunes orphans.

State-changing commands run in a journaled transaction with a CLI lock and durable backups under `.dogent/backups/`. If a command is interrupted, `dogent recover` rolls the transaction back or cleans it up, and `dogent doctor` explains what it found. The CLI lock serializes cooperating Dōgent CLI processes only; it does not block agents, editors, scripts, or MCP tools.

## OpenCode Guardrails

When the `opencode` target is installed, the Dōgent plugin adds a deny-only permission hook:

- the planner agent edits workflow documents (`docs/ROADMAP.md`, `docs/BACKLOG.md`, `docs/PLAN.md`) and not ordinary project files;
- the executor agent edits ordinary project files and not workflow documents;
- both agents are denied edits to Dōgent-owned assets, configuration, lock and state paths, and to project skills;
- with `workflow.gate.enabled`, an agent also needs a valid approved or in-progress plan before editing ordinary project files.

The hook only ever adds a denial; it never allows what OpenCode would otherwise ask about or deny.

## Project Status and Limitations

Dōgent is pre-release and has no published version yet. It is a workflow validator and a best-effort guard, not a sandbox and not an authentication system.

- v1 does not redact secrets from prompts, tool input or output, shell output, logs, or MCP messages.
- Shell and process coverage is incomplete; commands run with the host user's authority.
- MCP servers, custom tools, and independent subprocesses may bypass the hook.
- Approvals are shared project state, not proof of identity, and the CLI lock serializes only cooperating processes.
- Task completion is human-reviewed, not cryptographically bound; the verification command is user-supplied and unsandboxed.
- Prompt-injection resilience is behavioral guidance, not a guarantee.

See [SECURITY.md](SECURITY.md) for the full protection boundary, reporting channel, and known limitations.

## License

Apache-2.0.
