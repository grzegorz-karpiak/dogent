# Dōgent

Dōgent (`道 Dōgent`) is a local, offline-by-default developer tool that installs a
structured, verifiable workflow for AI coding agents into a project and adds
guardrails around their work. OpenCode (V2) is the first full integration; the
core workflow documents follow the public `AGENTS.md` standard.

This package is pre-release: no version has been published yet. It requires
Node.js 22 or newer and is licensed under Apache-2.0.

## Responsibilities

Dōgent separates three responsibilities:

- **Agent** - does the work: reads the project, proposes and implements changes,
  runs checks and reports results.
- **Human** - makes the decisions: approves plans, reviews diffs and completion
  reports, and decides ambiguous or risky actions.
- **Dōgent** - structures the process: validates workflow documents
  deterministically, records ownership and guards which files agents may edit.

Dōgent does not replace the agent's work or the human's decision; it makes both
explicit and checkable.

## Workflow

The methodology is one loop over three workflow documents:

- `docs/ROADMAP.md` - where the project is going: stages with an outcome and
  exit criteria.
- `docs/BACKLOG.md` - what is queued: one task per line with `Files:` and
  `Test:` fields.
- `docs/PLAN.md` - how the next task is done: context, goal, approach,
  acceptance criteria, scope, steps, verification, definition of done,
  assumptions, risks and open questions.

The loop:

1. Plan the queue-head task from the backlog.
2. Approve it as the human: `dogent plan approve <task-id>`.
3. Start it: `dogent plan start`.
4. Execute it with the executor agent.
5. Verify: the plan's verification command runs and a completion report is
   presented.
6. Review the diff and authorize closure; `dogent task done` re-runs
   verification and archives the plan.
7. Advance with `dogent stage next` when every task of the stage is done.

Task marks: `[ ]` pending, `[~]` in progress, `[!]` blocked (a human-owned
decision), `[x]` done. Only a human sets or clears `[!]`.

## Install

```bash
npm install --save-dev dogent
npx --no-install dogent --version
```

Node.js 22 or newer is required. Dōgent runs locally and makes no network calls
of its own.

## Quick start

```bash
npx --no-install dogent init
npx --no-install dogent check
npx --no-install dogent status
```

`dogent init` installs the workflow into the current project: configuration,
ownership lock, approvals file, managed blocks and - when the OpenCode target
is selected - agents, commands, skills, plugin and plugin registration. Run it
again on an installed project and it is a read-only no-op that reports drift.

With OpenCode, continue with the slash commands:

- `/dogent-roadmap` - refine the roadmap.
- `/dogent-backlog` - queue the next tasks.
- `/dogent-plan` - draft the plan for the queue-head task.
- `/dogent-execute` - execute an approved plan.
- `/dogent-clarify` - resolve ambiguity before deciding.

With the `agents-md` target only, ask your coding agent to review the managed
`AGENTS.md` block, create or refine `docs/ROADMAP.md` and populate
`docs/BACKLOG.md`.

## Commands

| Command | Purpose |
|---|---|
| `dogent init` | Install the workflow into a project; read-only no-op when already installed. |
| `dogent sync` | Reconcile the installed project with the currently installed package. |
| `dogent check` | Validate config, lock, workflow documents, managed assets and project skills. |
| `dogent doctor` | Diagnose installation problems and suggest repairs. |
| `dogent status` | Show the active stage, queue head, plan state and next action. |
| `dogent recover` | Roll back or clean up an interrupted transaction, or break a stale lock. |
| `dogent plan approve <task-id>` | Record the human approval of the draft plan. |
| `dogent plan revise <task-id>` | Reopen an approved or in-progress plan as a draft. |
| `dogent plan discard <task-id>` | Drop a plan and its approval record. |
| `dogent plan start` | Mark the approved plan in progress. |
| `dogent task done [<task-id>]` | Re-run verification, close the task and archive the plan. |
| `dogent stage next [<stage-id>]` | Advance to the next stage when the current one is complete. |

Global flags: `--cwd <dir>` changes the project-discovery start directory,
`--json` emits one machine-readable JSON response on stdout, `--version` prints
the package version and `--help` prints usage.

Exit codes: `0` success, `1` blocked by a workflow refusal (the diagnostics
explain why), `2` usage or runtime error. With `--json`, every command returns
one compact JSON document whose status and exit code follow the same mapping.

## Configuration

`dogent init` writes `dogent.config.json`. The target set is immutable for an
installation: `check` reports a mismatch and `sync` refuses with
`TARGET_SET_CHANGED_REINSTALL_REQUIRED`. Replace `opencode.jsonc` in the
examples below if `init` selected a different OpenCode config path.

Both targets (default profile):

```json
{
  "version": 1,
  "workflow": { "mode": "staged", "gate": { "enabled": true }, "verificationTimeoutMs": 600000 },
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
  "workflow": { "mode": "staged", "gate": { "enabled": true }, "verificationTimeoutMs": 600000 },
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
  "workflow": { "mode": "staged", "gate": { "enabled": false }, "verificationTimeoutMs": 600000 },
  "agents": { "targets": ["agents-md"] },
  "opencode": {},
  "skills": { "preset": "curated" },
  "guard": { "enabled": false, "auditLog": false }
}
```

With `agents-md` only there is no OpenCode plugin, skills, agents or commands,
and `opencode` must be `{}`. `workflow.gate.enabled` controls only the OpenCode
plugin's approved-plan edit gate; `guard.enabled` and `guard.auditLog` control
only the optional sanitized audit log. Unknown keys are validation errors,
never silently ignored.

## Project Skills

Project-owned skills live in `.opencode/skills/<id>/SKILL.md`. Their IDs must
not begin with `dogent-`, which is reserved for the official skills. They are
user-owned: Dōgent validates them, preserves them byte-for-byte and never adds
them to the lock; `init` and `sync` never modify them, and both Dōgent agents
are denied edits to them.

## Skill Packs (Extension System)

Skill Packs (Stage 6) add domain skills from a local directory or a Git
repository using a strict `dogent-pack.json` manifest. Packs install
project-locally under `.opencode/skills/<pack-id>-<skill-name>/` and are
tracked only in a separate `dogent.pack-lock.json`; Core files, config, agents,
permissions, and Project Skills are never changed.

CLI:

```bash
dogent pack install <source> [--ref <commit-or-tag>] [--yes] [--json]
dogent pack update <pack-id> <source> [--ref <commit-or-tag>] [--yes] [--json]
dogent pack uninstall <pack-id> [--yes] [--json]
```

Git sources require an explicit pinned `--ref`; Dōgent resolves it to an exact
commit SHA and records it in `dogent.pack-lock.json`. Git authentication is
delegated to the user's existing credential helper/SSH agent; Dōgent does not
store credentials or tokens. Pack content is untrusted repository data and is
verified by SHA-256 manifest/content/file hashes. On unavailable/revoked
sources, bad refs, collisions, or lock contention, commands fail with
diagnostics and leave the previous install unchanged (no partial writes).

## Shared approvals

`.dogent/approvals.json` is committed project state: every clone that receives
the commit honors the same approval record. A record holds the task ID, the
plan hash and the approval timestamp. The plan hash detects a changed plan; it
does not prove who approved it. Any process with sufficient filesystem access
can rewrite a consistent record, so approvals are shared state, not
authenticated identity.

## Ownership, sync and upgrades

`dogent.lock.json` records exactly which files Dōgent created and their last
known hashes. `dogent sync` reconciles three inputs - the lock, the bytes on
disk and the currently installed package - and updates unchanged managed files,
reports local modifications as conflicts (with a backup under `--force`),
restores missing owned files and reports or prunes orphans.

After a package upgrade:

```bash
npm update dogent
npx --no-install dogent sync
```

`dogent init` never overwrites an installed project; it reports drift and
points to `check` and `sync`.

## Recovery and diagnostics

State-changing commands run in a journaled transaction with a CLI lock and
durable backups under `.dogent/backups/`. If a command is interrupted,
`dogent recover` rolls the transaction back or cleans it up, and `dogent doctor`
explains what it found. The CLI lock serializes cooperating Dōgent CLI
processes only; it does not block agents, editors, scripts or MCP tools.

## OpenCode guardrails

When the `opencode` target is installed, the Dōgent plugin adds a deny-only
permission hook:

- the planner agent edits workflow documents (`docs/ROADMAP.md`,
  `docs/BACKLOG.md`, `docs/PLAN.md`) and not ordinary project files;
- the executor agent edits ordinary project files and not workflow documents;
- both agents are denied edits to Dōgent-owned assets, configuration, lock and
  state paths, and to Project Skills;
- with `workflow.gate.enabled`, an agent also needs a valid approved or
  in-progress plan before editing ordinary project files.

The hook only ever adds a denial; it never allows what OpenCode would otherwise
ask about or deny.

## Limitations

Dōgent is a workflow validator and a best-effort guard. It is not a sandbox and
not an authentication system.

- v1 does not redact secrets from prompts, tool input or output, shell output,
  logs or MCP messages.
- Shell and process coverage is incomplete; commands run with the host user's
  authority.
- MCP servers, custom tools and independent subprocesses may bypass the hook.
- Approvals are shared project state, not proof of identity, and the CLI lock
  serializes only cooperating processes, leaving a narrow race before the
  commit marker.
- Task completion is human-reviewed, not cryptographically bound; the
  verification command is user-supplied and unsandboxed.
- Prompt-injection resilience is behavioral guidance, not a guarantee.

See [SECURITY.md](SECURITY.md) for the full protection boundary, the reporting
channel and every known limitation.

## License

Apache-2.0.
