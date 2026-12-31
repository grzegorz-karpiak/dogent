# 道 Dōgent

<p align="center">
  <img src="https://cdn.jsdelivr.net/npm/@grzegorz-karpiak/dogent@0.1.0-beta.1/assets/logo.svg" width="88" alt="Dōgent — 道">
</p>

<p align="center"><strong>The Way of the Agent</strong></p>

---

<p align="center">
  <img src="https://img.shields.io/badge/version-0.1.0--beta.1-blue" alt="Version">
  <img src="https://img.shields.io/badge/license-Apache--2.0-green" alt="License">
  <img src="https://img.shields.io/badge/node-%3E%3D22-brightgreen" alt="Node.js >= 22">
</p>

_A structured, human-guided workflow for AI coding agents._

Turn project goals into ordered tasks, approved plans and verified results - one deliberate step at a time.

<p align="center">
  <img
    src="https://cdn.jsdelivr.net/npm/@grzegorz-karpiak/dogent@0.1.0-beta.1/assets/dogent-workflow.png"
    alt="Dōgent - human-guided AI coding workflow"
    width="100%"
  />
</p>

**Understand first. Plan deliberately. Approve explicitly. Execute methodically. Verify before completion.**

AI coding agents can generate code, but effective software development also needs project context, deliberate planning, explicit decisions, and reliable verification. Dōgent provides a structured, human-guided workflow that keeps this work traceable from project direction to verified completion. The agent does the work. The human owns the decisions. Dōgent keeps the process on track.

Dōgent is a local, offline-by-default developer tool. OpenCode (V2) is the first full integration; the core workflow documents follow the public `AGENTS.md` standard. It requires Node.js 22 or newer and is licensed under Apache-2.0.

## Quick start

1. Install: `pnpm add -D @grzegorz-karpiak/dogent` (or `npm install -D @grzegorz-karpiak/dogent`)
2. Initialize in your project: `pnpm exec dogent init` (or `npx --no-install dogent init`)
3. Start OpenCode in the project and run `/dogent`

## Why Dōgent

Code generation is fast, but unstructured agent work can drift: context gets lost, plans stay implicit, decisions are made silently, and "done" becomes a claim instead of evidence.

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

- `docs/ROADMAP.md` — project direction: stages with outcomes and exit criteria.
- `docs/BACKLOG.md` — queued work: ordered tasks, each with `Files:` and `Test:` fields.
- `docs/PLAN.md` — the active task plan: context, approach, acceptance criteria, scope, steps, verification, and related planning fields.

The workflow follows seven stages:

1. **Understand and gather context.** Understand the task, objectives, and constraints. Inspect relevant project context and distinguish facts, assumptions, and unknowns.
2. **Analyze and prepare a plan.** Evaluate alternatives and define the scope, approach, acceptance criteria, and verification for the next task.
3. **Validate and approve the plan.** Confirm the plan is complete and ready for review. The human gives explicit approval for the exact task and plan content through the Dōgent workflow.
4. **Execute incrementally.** Implement the approved task in small, reviewable steps within the intended scope.
5. **Test and verify.** Run the declared checks and evaluate observed results against the acceptance criteria.
6. **Review and authorize completion.** The human reviews the result and authorizes task closure according to the workflow.
7. **Record decisions and advance.** Preserve relevant decisions and move the project forward to the next task or stage.

Some stages are agent work (analysis, planning, execution), some are human decisions (approval, review, closure authorization), and some are deterministic Dōgent CLI checks (validation, approval matching, verification before closure). Not every conceptual stage is a separate automated runtime action.

For the detailed lifecycle and CLI behavior, see [TECHNICAL_REFERENCE.md](TECHNICAL_REFERENCE.md).

## What Makes Dōgent Different

### Explicit approval

Implementation does not proceed on an unreviewed plan. Dōgent records human approval for a specific task and plan content. If the plan changes, the approval is no longer valid.

### Bounded execution

The planner and executor roles are separated. With the OpenCode integration, Dōgent adds deny-only guardrails that limit workflow-document and project-file edits by role and protect Dōgent-owned assets. When assumptions, scope, or requirements change, the workflow requires reassessment instead of silent drift.

### Verified completion

Task completion is tied to declared verification. `dogent task done` re-runs the task's verification command before closing the task and archiving the plan. A reported result is not treated as completion without that verification step.

## Core Capabilities

### Agent Workflow

- **OpenCode integration.** Two primary agents: `dogent-planner` for roadmap, backlog, and plan work, and `dogent-executor` for approved implementation work.
- **Workflow command.** A single OpenCode `/dogent` TUI command for status and guided workflow actions (roadmap, backlog, planning, clarification, execution, approval, and task completion).
- **Staged workflow documents.** A shared loop over `docs/ROADMAP.md`, `docs/BACKLOG.md`, and `docs/PLAN.md` with explicit task states.
- **Incremental execution.** Approved tasks are implemented in small, reviewable steps with declared verification.

### Human Control

- **Explicit plan approval.** Implementation starts only from a human-approved plan.
- **Approval tied to plan content.** Approval records are bound to the task and exact plan content; changed plans require new approval.
- **Revision and reassessment.** Plans can be revised or discarded, and changed assumptions or scope require reassessment before continuing.
- **Verification before closure.** `dogent task done` re-runs the declared verification command before closing a task.
- **Human-reviewed completion.** The human reviews the result and authorizes closure.

### Project Lifecycle and Reliability

- **Safe installation and synchronization.** `dogent init` installs managed workflow assets, and `dogent sync` reconciles an installed project with the current package.
- **Managed ownership tracking.** Dōgent tracks managed files and preserves local modifications as conflicts.
- **Transactional recovery.** State-changing commands use journaled operations, durable backups, and a CLI lock for cooperating Dōgent processes.
- **Diagnostics and status.** `dogent check`, `dogent doctor`, `dogent status`, and `dogent recover` support inspection and recovery.

### OpenCode Integration and Skills

- **Role-based guardrails.** The OpenCode plugin adds deny-only boundaries between planner and executor responsibilities.
- **Curated Dōgent skills.** The package ships bundled `dogent-*` skills for common workflow and engineering tasks.
- **Project-owned skills.** Projects can keep their own skills in `.opencode/skills/`; Dōgent validates and preserves them without claiming ownership.
- **Configurable workflow controls.** Project configuration controls targets, workflow mode, gate behavior, verification timeout, and optional audit logging.

## Getting Started

### Prerequisites

- Node.js 22 or newer
- A project where you want to install the Dōgent workflow

### Install

```bash
pnpm add -D @grzegorz-karpiak/dogent
pnpm exec dogent --version
```

Or with npm:

```bash
npm install -D @grzegorz-karpiak/dogent
npx dogent --version
```

For the remaining commands, use `npx dogent` instead of `pnpm exec dogent` when installing with npm.

### Initialize a project

```bash
pnpm exec dogent init
pnpm exec dogent check
pnpm exec dogent status
```

`dogent init` installs the workflow into the current project. When a project is already installed, it is a read-only no-op that reports drift.

With OpenCode, start OpenCode in the project and use the single `/dogent` command:

- `/dogent` - show state-aware next actions (read-only).
- `/dogent status` - show workflow status.
- `/dogent roadmap|backlog|plan|clarify|execute` — run the requested workflow action (routed to the right Dōgent agent).
- `/dogent approve|start|done` - deterministic workflow transitions (confirmation required where applicable).

Quickstart: `install/init -> start OpenCode -> /dogent`.

With the `agents-md` target only, ask your coding agent to review the managed `AGENTS.md` block, create or refine `docs/ROADMAP.md`, and populate `docs/BACKLOG.md`.

### Upgrade an installed project

After a package upgrade:

```bash
pnpm update @grzegorz-karpiak/dogent
pnpm exec dogent sync
```

`dogent init` never overwrites an installed project; it reports drift and points to `check` and `sync`.

## Commands

Common commands:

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

Global flags: `--cwd <dir>`, `--json`, `--version`, `--help`. Exit codes: `0` success, `1` workflow refusal, `2` usage/runtime error.

See [TECHNICAL_REFERENCE.md](TECHNICAL_REFERENCE.md#cli-reference) for full command details.

## Configuration

`dogent init` writes `dogent.config.json`. The target set is immutable for an installation.

Default configuration (both targets):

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

Use `agents.targets` to select `opencode`, `agents-md`, or both. Unknown keys are validation errors. See [TECHNICAL_REFERENCE.md](TECHNICAL_REFERENCE.md#configuration) for all configuration modes and rules.

## Shared Approvals

`.dogent/approvals.json` is committed project state. Each approval record stores the task ID, plan hash, and approval timestamp. The hash detects a changed plan; it does not prove who approved it. See [TECHNICAL_REFERENCE.md](TECHNICAL_REFERENCE.md#shared-approvals).

## Ownership, Sync, and Recovery

`dogent.lock.json` tracks managed files and their hashes. `dogent sync` reconciles the lock, disk, and installed package, preserving local modifications as conflicts. State-changing commands use journaled transactions and durable backups; `dogent recover` and `dogent doctor` support recovery. See [TECHNICAL_REFERENCE.md](TECHNICAL_REFERENCE.md#ownership-sync-and-recovery).

## OpenCode Guardrails

When the `opencode` target is installed, the Dōgent plugin adds a deny-only permission hook. Dōgent workflow/approval rules apply only to managed agents (`dogent-planner`, `dogent-executor`): planner edits workflow docs only, executor edits ordinary project files only (and needs an approved/in-progress plan when the gate is enabled). Native OpenCode agents keep base OpenCode permissions and receive no Dōgent workflow override or permission grant.

Dōgent universal protection covers Dōgent-owned assets/state/config, generated and pack-managed assets, locks/approvals, managed config entries and protected ancestors. `AGENTS.md`, `.gitignore` and unowned Project Skills are user-owned surfaces outside that universal denylist; managed-agent instructions/frontmatter still restrict managed agents as configured. The hook never allows what OpenCode would otherwise deny. See [TECHNICAL_REFERENCE.md](TECHNICAL_REFERENCE.md#opencode-guardrails) and [SECURITY.md](SECURITY.md).

## Project Skills

Project-owned skills live in `.opencode/skills/<id>/SKILL.md`. IDs must not begin with `dogent-`. Dōgent validates and preserves project skills byte-for-byte and never adds them to the lock. Unowned Project Skills are user-owned surfaces (not universally denied by the Dōgent guard), while managed Dōgent agents remain restricted by their generated frontmatter/role rules. See [TECHNICAL_REFERENCE.md](TECHNICAL_REFERENCE.md#project-skills).

## Technical Details

Detailed technical behavior is documented in [TECHNICAL_REFERENCE.md](TECHNICAL_REFERENCE.md):

- [Workflow and task lifecycle](TECHNICAL_REFERENCE.md#workflow-and-task-lifecycle)
- [CLI reference](TECHNICAL_REFERENCE.md#cli-reference)
- [Configuration](TECHNICAL_REFERENCE.md#configuration)
- [Shared approvals](TECHNICAL_REFERENCE.md#shared-approvals)
- [Ownership, sync, and recovery](TECHNICAL_REFERENCE.md#ownership-sync-and-recovery)
- [OpenCode guardrails](TECHNICAL_REFERENCE.md#opencode-guardrails)
- [Project skills](TECHNICAL_REFERENCE.md#project-skills)

## Documentation

- **Getting started:** [Getting Started](#getting-started)
- **Workflow overview:** [How Dōgent Works](#how-dōgent-works)
- **Commands and configuration:** [Commands](#commands) and [Configuration](#configuration)
- **Technical reference:** [TECHNICAL_REFERENCE.md](TECHNICAL_REFERENCE.md)
- **Security and limitations:** [SECURITY.md](SECURITY.md)

## Project Status and Limitations

Dōgent is in public beta (`0.1.0-beta.1`). It is a workflow validator and a best-effort guard, not a sandbox and not an authentication system.

- Dōgent does not redact secrets from prompts, tool input or output, shell output, logs, or MCP messages.
- Shell and process coverage is incomplete; commands run with the host user's authority.
- MCP servers, custom tools, and independent subprocesses may bypass the hook.
- Approvals are shared project state, not proof of identity, and the CLI lock serializes only cooperating processes.
- Task completion is human-reviewed, not cryptographically bound; the verification command is user-supplied and unsandboxed.
- Prompt-injection resilience is behavioral guidance, not a guarantee.

See [SECURITY.md](SECURITY.md) for the full protection boundary, reporting channel, and known limitations.

## License

Apache-2.0.
