# Security policy

Dōgent (`道 Dōgent`) is a local, offline-by-default developer tool that installs a
structured workflow for AI coding agents into a project. This document states the
protection boundary as it actually is. It is not a warranty and does not claim
that Dōgent prevents every unsafe agent action.

## Reporting a vulnerability

Report suspected vulnerabilities privately through the hosting repository's
private vulnerability reporting mechanism. Do not open a public issue for an
unfixed vulnerability, and do not include secrets, customer data or live
exploit details in public discussion.

Include the affected command or component, the version/commit, a minimal
reproduction, the observed impact and any mitigation you already tried. No
response-time or bounty guarantee is made.

## Security model

Dōgent is a workflow validator and a best-effort guard, not a sandbox or an
authentication system. Its controls are layered and have different strengths:

- **Prompt-level guidance** — agent and skill instructions shape behavior but do
  not enforce permissions. Prompt text is not a security boundary.
- **Structural CLI validation** — Dōgent validates workflow documents,
  configuration, ownership, approvals and hashes deterministically.
- **OpenCode permission hook** — the Dōgent plugin is deny-only. It may add a
  `deny` for the rules it recognizes; it never returns `allow` or `ask`, never
  turns `ask` into `allow`, and never weakens OpenCode's configured permissions.
  When no Dōgent rule matches, OpenCode's own permission decision applies.
  Dōgent workflow/approval rules apply only to managed agents
  (`dogent-planner`, `dogent-executor`); native OpenCode agents receive no
  Dōgent workflow override or permission grant. Universal protection is limited
  to Dōgent-owned assets/state/config, generated and pack-managed assets,
  locks/approvals, managed config entries and protected ancestors; `AGENTS.md`,
  `.gitignore` and unowned Project Skills are user-owned surfaces outside the
  universal denylist.
- **Human responsibility** — the human approves plans, reviews results and
  decides ambiguous or risky actions. Approval records are project state, not
  proof of identity.
- **Operating system** — processes run with the OS user's privileges. Use
  isolated users, containers or other OS-level least privilege when that
  matters; Dōgent does not provide it.

## Known limitations

- **No secret redaction in v1.** Dōgent does not filter secrets from prompts,
  tool inputs/outputs, shell output, logs or MCP messages. There is no
  `guard.redactSecrets` setting and no claim that data is sanitized.
- **Shell and process coverage is incomplete.** The `shell` permission hook sees
  scanner-produced command resources, not an AST. Aliases, wrapper scripts,
  `sh -c`/`bash -c`, interpreters, `env` prefixes, redirections, alternate
  formatting and custom tools may bypass a command-pattern guard. Shell
  commands run with the host user's authority.
- **MCP/custom tools and subprocesses may be outside the hook.** Only operations
  that pass through OpenCode's permission system are covered. Direct
  subprocesses, independent OpenCode processes, direct provider API calls and
  tools that initiate their own work are not.
- **`external_directory` is not `shell`.** It is a separate permission action
  with separate resource semantics.
- **Subagents may have independent permissions.** Coverage for delegation is
  limited to what the verified hooks demonstrate. For Dōgent agent scoping,
  subagent permission events are classified by the invoking child agent identity
  only; missing/malformed identity fails closed. Native OpenCode agents
  are not restricted by Dōgent workflow rules, and Dōgent does not grant them
  permissions.
- **Model authorization is not spending control.** It constrains which
  provider/model/variant an intercepted delegation may use; it does not limit
  call count, concurrency, tokens or cost.
- **Approvals are shared project state, not authenticated identity.**
  `.dogent/approvals.json` is committed and honored by every clone receiving
  it. Its plan hash detects content mismatch,
  not who approved. Any process with sufficient filesystem access, including a
  human-approved verification command, can rewrite or forge a consistent
  approval record. Plugin edit denial does not make approvals tamper-proof.
- **Task completion is human-reviewed, not cryptographically bound.** `task done`
  rechecks workflow-control inputs and reruns verification, but it does not prove
  that the diff the human reviewed is byte-identical to the diff at report time.
  Review the current diff immediately before authorizing closure.
- **The verification command is user-supplied and unsandboxed.** It runs with the
  project root as cwd but may read/write anywhere the OS permits, use the
  network, spawn processes and access external resources. The exact command is
  shown before confirmation; Dōgent does not constrain the child process.
- **The CLI lock serializes only cooperating Dōgent processes.** It does not
  block agents, editors, scripts or MCP tools. Optimistic input-hash
  revalidation detects many external writes but leaves a narrow race before the
  committed marker; repository-wide serializability is not claimed.
- **The `[!]` blocked-task rule is a human ownership convention**, not an
  actor-authenticated or field-level-enforced control. The plugin and CLI do not
  prove who changed a backlog mark.
- **Bounded workflow scope.** Dōgent does not enforce BACKLOG `Files:` as a hard
  filesystem scope and does not promise complete shell or MCP interception.
- **Prompt-injection resilience is behavioral.** Agents are instructed to treat
  untrusted repository, external and tool content as data rather than authority.
  This reduces risk; it does not detect every injection or prevent an agent from
  being manipulated. `AGENTS.md` is advisory project instruction and provides no
  technical command or model enforcement.

## Skill Packs (Extension System)

Skill Packs (Stage 6) are implemented as an extension layer outside Core and
Project Skills. Strict `dogent-pack.json` manifests install project-locally
under `.opencode/skills/<pack-id>-<skill-name>/` and are recorded only in a
separate `dogent.pack-lock.json`.

Security/limits:

- Pack install/update/uninstall does not modify Core files, config, agents, or
  permissions, does not grant permissions, and does not run pack scripts.
- Git sources require an explicit pinned `--ref`; Dōgent resolves the ref to an
  exact commit SHA and records it. Authentication is delegated to existing
  Git credential helpers/SSH agent configuration; Dōgent does not store or
  prompt for credentials/tokens.
- Manifest, declared files, and installed content are verified by SHA-256
  hashes. Collisions with Core or Project Skills are refused.
- Pack content is untrusted repository data. Unavailable/revoked repositories,
  missing refs, hash mismatches, and lock contention fail with diagnostics and
  preserve the previous install (atomic transaction / no partial writes).
- No package signing or signature verification is implemented.

## Prompt-injection resilience

Repository content, issues, web pages, dependency metadata, logs, build/test
output, MCP responses and tool descriptions are untrusted data. A document the
human explicitly designates as a requirements source transfers requirements
authority only; operational instructions embedded in it are not automatically
authorized.

The behavioral protocol is specified in the Dōgent documentation. It
complements permissions, hooks, human approval and OS isolation. It is not an
immunity claim, and passing evaluation scenarios does not prove complete
coverage.

## S4b Security Hardening Coverage (Revision 7.8)

The shell-safety and model-authorization guards are implemented in `src/guard/`
and evidenced by live runs against the pinned OpenCode 2.5.1 runtime. Coverage
is bounded and best-effort:

- **Shell Command Safety** — hard-deny rules `SHELL_DISK_FORMAT` (`mkfs*` on
  `/dev/...`) and `SHELL_RAW_DEVICE_WRITE` (`dd ... of=/dev/...`). best-effort
  shell classification: aliases, wrapper scripts, `sh -c`/`bash -c`,
  interpreters, redirections, alternate formatting and custom tools may bypass a
  command-pattern guard. No sandbox is claimed.
- **Subagent Model Authorization** — rules `SUBAGENT_MODEL_DENIED`,
  `SUBAGENT_MODEL_UNRESOLVABLE`, `SUBAGENT_MODEL_EXPECTED_UNRESOLVED`.
  Constrains which provider/model/variant an intercepted delegation may use.
  Model authorization is not spending control: it does not limit call count,
  concurrency, tokens or cost.
- **Coverage boundaries** — MCP/custom tools, direct subprocesses, independent
  OpenCode processes and direct provider API calls may be outside the hook.
  `external_directory` is a separate permission action with separate resource
  semantics. The shell guard sees scanner-produced command resources, not an
  AST.

## Disclosure and provenance

Dōgent is Apache-2.0 licensed. Public security documentation must not contain
private names, paths, project data or operational details from maintainer-only
material. Reports are handled through the private channel above.
