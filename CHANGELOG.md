# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.1.0-beta.1] - 2026-12-31

### Fixed

- `/dogent` onboarding menu and routing context
- Home dispatches route to the required-agent session instead of the active one

### Changed

- Prereleases publish under the default `latest` dist-tag so installs get the newest version
- CONTRIBUTING documents local tarball testing with npm and pnpm

### Removed

- Internal documentation references from committed content

## [0.1.0-beta.0] - 2026-12-31

### Added

- Initial public npm publication as `@grzegorz-karpiak/dogent`
- Scoped package name with explicit beta status
- Structured workflow: ROADMAP → BACKLOG → PLAN → Execute → Verify → Review → Record
- Explicit human approval gate before implementation
- Bounded execution with role-based guardrails
- Verified completion tied to declared verification commands
- Core workflow documents: ROADMAP.md, BACKLOG.md, PLAN.md
- Two primary agents: `dogent-planner`, `dogent-executor`
- OpenCode integration with deny-only guardrails
- Dōgent skills package (11 official skills)
- Project skills extension system
- Role-based permissions (planner vs executor scope)
- Structured planning documents with acceptance criteria
- Incremental execution with reviewable diffs
- Declaration-based verification before task closure
- Security model documentation (protection boundary, limitations)
- Prompt-injection resilience guidance
- Token economy for context management
- Compression for context summarization
- AGENTS.md standard compliance
- Apache-2.0 license
- Node.js 22+ requirement
- Biome linting and TypeScript type checking
- Unit and integration test suites
- GitHub Actions CI workflow
- Detailed technical reference (TECHNICAL_REFERENCE.md)
- Security policy (SECURITY.md)
- CLI reference and configuration documentation
- Roadmap and backlog management tools
- Skill authoring and evaluation framework
- Technical document co-authoring workflow
- Single OpenCode `/dogent` TUI command for guided workflow actions (status/roadmap/backlog/plan/clarify/execute/approve/start/done) with deterministic routing and cancel-safe confirmations
