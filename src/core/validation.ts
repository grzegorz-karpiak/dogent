import type { Diagnostic, DiagnosticCategory, DiagnosticSeverity } from "./diagnostics.js";
import { sortDiagnostics } from "./diagnostics.js";
import type { ArchiveEntry } from "./parsers/archive.js";
import type { ParsedBacklog } from "./parsers/backlog.js";
import { parseConfig, type ConfigTarget, type ParsedConfig } from "./parsers/config.js";
import {
  parseLock,
  type Lockfile,
} from "./parsers/lock.js";
import {
  parseManagedBlock,
  type ParsedManagedBlock,
} from "./parsers/managed-block.js";
import {
  classifyOpenCodeConfig,
  type OpenCodeConfigClassification,
} from "./parsers/opencode-config.js";
import {
  PACK_LOCK_FILE,
  parsePackLock,
  validatePackState,
  type PackLock,
  type PackStateSnapshot,
} from "./parsers/pack-lock.js";
import { parseRoadmap, type ParsedRoadmap } from "./parsers/roadmap.js";
import {
  validateProjectSkills,
  type ParsedProjectSkill,
  type ProjectSkillsSnapshot,
} from "./parsers/project-skills.js";
import {
  evaluateWorkflowState,
  type WorkflowPaths,
  type WorkflowState,
} from "./state-machine.js";

export const VALIDATION_DIAGNOSTIC_CODES = [
  "INCOMPLETE_OR_INVALID_INSTALLATION",
  "VALIDATION_ROADMAP_MISSING",
  "VALIDATION_BACKLOG_MISSING",
  "TARGET_SET_CHANGED_REINSTALL_REQUIRED",
  "OPENCODE_CONFIG_PATH_MISMATCH",
  "OPENCODE_CONFIG_PLUGIN_MISSING",
  "OPENCODE_CONFIG_PLUGIN_DRIFT",
  "ROADMAP_BACKLOG_STAGE_MISMATCH",
  "ROADMAP_NO_ACTIVE_STAGE",
  "ROADMAP_TERMINAL_BACKLOG_REQUIRED",
  "ROADMAP_TERMINAL_BACKLOG_TASKS",
  "ROADMAP_TERMINAL_ACTIVE_PLAN",
] as const;

export type ValidationDiagnosticCode = (typeof VALIDATION_DIAGNOSTIC_CODES)[number];

export interface CoreManagedBlockInput {
  agentsMd?: string | Uint8Array | null;
  gitignore?: string | Uint8Array | null;
}

export interface CoreValidationInput {
  /** Raw `dogent.config.json` bytes, or null when the file is missing. */
  config: string | Uint8Array | null;
  /** Raw `dogent.lock.json` bytes, or null when the file is missing. */
  lock: string | Uint8Array | null;
  /** Raw `dogent.pack-lock.json` bytes, or null/undefined when absent. */
  packLock?: string | Uint8Array | null;
  /** Live pack-owned file snapshot; omitted when the adapter did not inspect packs. */
  packState?: PackStateSnapshot;
  /** Raw `docs/ROADMAP.md` bytes, or null when the file is missing. */
  roadmap: string | null;
  /** Raw `docs/BACKLOG.md` bytes, or null when the file is missing. */
  backlog: string | null;
  /** Raw active `docs/PLAN.md` bytes, or null when absent. */
  activePlan?: string | null;
  /** Raw `.dogent/approvals.json` bytes, or null when absent. */
  approvals?: string | null;
  archives?: readonly ArchiveEntry[];
  /** Loaded managed-block documents; omitted when the adapter did not read them. */
  managedBlocks?: CoreManagedBlockInput;
  /** Project Skills snapshot loaded only when the opencode target is selected. */
  projectSkills?: ProjectSkillsSnapshot;
  /** Raw selected OpenCode config, or null when it was not loaded. */
  opencodeConfig?: string | Uint8Array | null;
  paths?: WorkflowPaths;
}

export interface CoreValidationResult {
  valid: boolean;
  /** Canonical §9.1 order across every delegated parser and cross-document check. */
  diagnostics: Diagnostic[];
  configuration: {
    config: ParsedConfig | null;
    lock: Lockfile | null;
  };
  roadmap: ParsedRoadmap | null;
  workflow: WorkflowState | null;
  /** Canonical target set only when config and lock agree. */
  targets: readonly ConfigTarget[] | null;
  managedBlocks: {
    agentsMd: ParsedManagedBlock | null;
    gitignore: ParsedManagedBlock | null;
  };
  opencodeConfig: OpenCodeConfigClassification | null;
  projectSkills: ParsedProjectSkill[];
  packLock: PackLock | null;
}

const CONFIG_PATH = "dogent.config.json";
const LOCK_PATH = "dogent.lock.json";
const ROADMAP_PATH = "docs/ROADMAP.md";
const BACKLOG_PATH = "docs/BACKLOG.md";
const PLAN_PATH = "docs/PLAN.md";

function diagnostic(
  code: ValidationDiagnosticCode,
  category: DiagnosticCategory,
  message: string,
  remediation: string,
  path: string | null,
  line: number | null = null,
  severity: DiagnosticSeverity = "error",
): Diagnostic {
  return { code, category, severity, message, remediation, path, line };
}

function sameTargets(
  left: readonly ConfigTarget[],
  right: readonly ConfigTarget[],
): boolean {
  return (
    left.length === right.length &&
    left.every((target, index) => target === right[index])
  );
}

function ownedOfficialSkillIds(lock: Lockfile): string[] {
  const ids: string[] = [];
  for (const artifact of lock.artifacts) {
    if (artifact.kind !== "skill") continue;
    const match = /^\.opencode\/skills\/([^/]+)\/SKILL\.md$/.exec(artifact.path);
    if (match !== null) ids.push(match[1]);
  }
  return ids;
}

function checkRoadmapBacklog(
  roadmap: ParsedRoadmap,
  backlog: ParsedBacklog,
  activePlanPresent: boolean,
  diagnostics: Diagnostic[],
): void {
  const activeStages = roadmap.stages.filter(
    (stage) => stage.status === "in-progress",
  );
  const allDone =
    roadmap.stages.length > 0 &&
    roadmap.stages.every((stage) => stage.status === "done");

  if (activeStages.length === 1) {
    const active = activeStages[0];
    if (backlog.stage !== active.id) {
      diagnostics.push(
        diagnostic(
          "ROADMAP_BACKLOG_STAGE_MISMATCH",
          "workflow",
          `BACKLOG Stage '${backlog.stage}' does not match ROADMAP active stage '${active.id}'.`,
          `Set BACKLOG 'Stage:' to '${active.id}' or update the active ROADMAP stage.`,
          BACKLOG_PATH,
        ),
      );
    }
    return;
  }

  if (allDone) {
    if (backlog.stage !== "complete") {
      diagnostics.push(
        diagnostic(
          "ROADMAP_TERMINAL_BACKLOG_REQUIRED",
          "workflow",
          "Every ROADMAP stage is done, so BACKLOG must use 'Stage: complete'.",
          "Complete the stage transition so BACKLOG contains 'Stage: complete'.",
          BACKLOG_PATH,
        ),
      );
    }
    if (backlog.tasks.length > 0) {
      diagnostics.push(
        diagnostic(
          "ROADMAP_TERMINAL_BACKLOG_TASKS",
          "workflow",
          "Terminal BACKLOG must not contain task lines.",
          "Archive and clear tasks through the stage transition; do not hand-edit terminal state.",
          BACKLOG_PATH,
        ),
      );
    }
    if (activePlanPresent) {
      diagnostics.push(
        diagnostic(
          "ROADMAP_TERMINAL_ACTIVE_PLAN",
          "workflow",
          "A terminal project must not have an active PLAN.",
          "Finish or discard the active PLAN through the CLI before finishing the project.",
          PLAN_PATH,
        ),
      );
    }
    return;
  }

  diagnostics.push(
    diagnostic(
      "ROADMAP_NO_ACTIVE_STAGE",
      "workflow",
      "ROADMAP has no in-progress stage while the project is not complete.",
      "Mark exactly one current stage 'in-progress' or finish the stage transition.",
      ROADMAP_PATH,
    ),
  );
}

/**
 * Shared pure validation entry point (spec §7.5, §9.1).
 *
 * Accepts loaded document content, delegates to the existing core parsers,
 * state machine, archive validators, Project Skills validator and OpenCode
 * classifier, then aggregates every diagnostic in canonical order. It never
 * performs filesystem I/O, reads a clock, or spawns processes.
 */
export function validateProject(input: CoreValidationInput): CoreValidationResult {
  const diagnostics: Diagnostic[] = [];

  let config: ParsedConfig | null = null;
  if (input.config === null) {
    diagnostics.push(
      diagnostic(
        "INCOMPLETE_OR_INVALID_INSTALLATION",
        "installation",
        "dogent.config.json is missing.",
        "Run init for a clean project or restore the committed config file.",
        CONFIG_PATH,
      ),
    );
  } else {
    const parsed = parseConfig(input.config, { path: CONFIG_PATH });
    diagnostics.push(...parsed.diagnostics);
    config = parsed.config;
  }

  let lock: Lockfile | null = null;
  if (input.lock === null) {
    diagnostics.push(
      diagnostic(
        "INCOMPLETE_OR_INVALID_INSTALLATION",
        "installation",
        "dogent.lock.json is missing.",
        "Run init for a clean project or restore the committed lockfile.",
        LOCK_PATH,
      ),
    );
  } else {
    const parsed = parseLock(input.lock, { path: LOCK_PATH });
    diagnostics.push(...parsed.diagnostics);
    lock = parsed.lock;
  }

  let packLock: PackLock | null = null;
  if (input.packLock !== undefined && input.packLock !== null) {
    const parsedPackLock = parsePackLock(input.packLock, {
      path: PACK_LOCK_FILE,
    });
    diagnostics.push(...parsedPackLock.diagnostics);
    packLock = parsedPackLock.lock;
  }
  const packOwnedSkillIds = new Set<string>();
  if (packLock !== null) {
    for (const pack of packLock.packs) {
      for (const skill of pack.skills) packOwnedSkillIds.add(skill.id);
    }
    const packValidation = validatePackState({
      lock: packLock,
      snapshot: input.packState,
      coreLock: lock,
      projectSkills: input.projectSkills,
    });
    diagnostics.push(...packValidation.diagnostics);
  }

  let targets: readonly ConfigTarget[] | null = null;
  let opencodeConfigPathConsistent = false;
  if (config !== null && lock !== null) {
    if (sameTargets(config.agents.targets, lock.targets)) {
      targets = config.agents.targets;
      opencodeConfigPathConsistent = true;
    } else {
      diagnostics.push(
        diagnostic(
          "TARGET_SET_CHANGED_REINSTALL_REQUIRED",
          "configuration",
          `Config targets [${config.agents.targets.join(", ")}] differ from lock targets [${lock.targets.join(", ")}].`,
          "Restore the immutable target set; v1 does not migrate target profiles.",
          CONFIG_PATH,
        ),
      );
    }

    if (opencodeConfigPathConsistent && targets?.includes("opencode")) {
      const configuredPath = config.opencode.config ?? null;
      const lockPath =
        lock.managedConfigEntries.find(
          (entry) => entry.kind === "plugin-registration",
        )?.path ?? null;
      if (configuredPath !== lockPath) {
        opencodeConfigPathConsistent = false;
        diagnostics.push(
          diagnostic(
            "OPENCODE_CONFIG_PATH_MISMATCH",
            "configuration",
            `Config opencode.config '${configuredPath ?? "none"}' does not match lock registration path '${lockPath ?? "none"}'.`,
            "Restore the selected OpenCode config path; v1 does not migrate it.",
            CONFIG_PATH,
          ),
        );
      }
    }
  }

  let roadmap: ParsedRoadmap | null = null;
  if (input.roadmap === null) {
    diagnostics.push(
      diagnostic(
        "VALIDATION_ROADMAP_MISSING",
        "workflow",
        "docs/ROADMAP.md is missing.",
        "Restore or create the roadmap through init or the roadmap workflow.",
        ROADMAP_PATH,
      ),
    );
  } else {
    const parsed = parseRoadmap(input.roadmap, { path: ROADMAP_PATH });
    diagnostics.push(...parsed.diagnostics);
    roadmap = parsed.roadmap;
  }

  let workflow: WorkflowState | null = null;
  if (input.backlog === null) {
    diagnostics.push(
      diagnostic(
        "VALIDATION_BACKLOG_MISSING",
        "workflow",
        "docs/BACKLOG.md is missing.",
        "Restore or create the backlog through init or the backlog workflow.",
        BACKLOG_PATH,
      ),
    );
  } else {
    workflow = evaluateWorkflowState(
      {
        activePlan: input.activePlan ?? null,
        backlog: input.backlog,
        approvals: input.approvals ?? null,
        archives: input.archives ?? [],
      },
      input.paths,
    );
    diagnostics.push(...workflow.diagnostics);
  }

  if (
    roadmap !== null &&
    workflow !== null &&
    workflow.backlog !== null
  ) {
    checkRoadmapBacklog(
      roadmap,
      workflow.backlog,
      (input.activePlan ?? null) !== null,
      diagnostics,
    );
  }

  let opencodeConfig: OpenCodeConfigClassification | null = null;
  if (
    targets?.includes("opencode") &&
    config !== null &&
    lock !== null &&
    opencodeConfigPathConsistent &&
    input.opencodeConfig !== undefined &&
    input.opencodeConfig !== null
  ) {
    const configPath = config.opencode.config ?? "";
    const classified = classifyOpenCodeConfig(input.opencodeConfig, {
      path: configPath,
      managedConfigEntries: lock.managedConfigEntries,
    });
    diagnostics.push(...classified.diagnostics);
    opencodeConfig = classified.classification;
    if (opencodeConfig !== null) {
      const status = opencodeConfig.registration.status;
      if (status === "managed-drift") {
        const firstIndex = opencodeConfig.registration.matchingIndexes[0];
        const entry = opencodeConfig.entries.find(
          (item) => item.index === firstIndex,
        );
        diagnostics.push(
          diagnostic(
            "OPENCODE_CONFIG_PLUGIN_DRIFT",
            "configuration",
            "The Dōgent plugin registration differs from the lock-recorded value.",
            "Restore the exact lock-proven plugin registration through sync.",
            configPath,
            entry?.line ?? null,
          ),
        );
      } else if (status === "managed-missing") {
        diagnostics.push(
          diagnostic(
            "OPENCODE_CONFIG_PLUGIN_MISSING",
            "configuration",
            "The Dōgent plugin registration is missing from the OpenCode config.",
            "Restore the managed registration through sync or a fresh install.",
            configPath,
          ),
        );
      } else if (
        status === "unregistered" &&
        opencodeConfig.registration.lockValue !== null
      ) {
        diagnostics.push(
          diagnostic(
            "OPENCODE_CONFIG_PLUGIN_MISSING",
            "configuration",
            "The Dōgent plugin registration is missing from the OpenCode config.",
            "Restore the managed registration through sync or a fresh install.",
            configPath,
          ),
        );
      }
    }
  }

  let projectSkills: ParsedProjectSkill[] = [];
  if (
    targets?.includes("opencode") &&
    lock !== null &&
    input.projectSkills !== undefined
  ) {
    const skillsSnapshot =
      packOwnedSkillIds.size === 0
        ? input.projectSkills
        : {
            entries: input.projectSkills.entries.filter(
              (entry) => !packOwnedSkillIds.has(entry.name),
            ),
          };
    const validated = validateProjectSkills(skillsSnapshot, {
      ownedOfficialIds: ownedOfficialSkillIds(lock),
    });
    diagnostics.push(...validated.diagnostics);
    projectSkills = validated.skills;
  }

  let parsedAgentsBlock: ParsedManagedBlock | null = null;
  let parsedGitignoreBlock: ParsedManagedBlock | null = null;
  if (lock !== null && input.managedBlocks !== undefined) {
    for (const block of lock.managedBlocks) {
      if (block.id === "dogent") {
        if (targets?.includes("agents-md") !== true) continue;
        const parsed = parseManagedBlock(
          input.managedBlocks.agentsMd ?? "",
          { id: "dogent", required: true },
        );
        diagnostics.push(...parsed.diagnostics);
        parsedAgentsBlock = parsed.block;
      } else if (block.id === "dogent-gitignore") {
        const parsed = parseManagedBlock(
          input.managedBlocks.gitignore ?? "",
          { id: "dogent-gitignore", required: true },
        );
        diagnostics.push(...parsed.diagnostics);
        parsedGitignoreBlock = parsed.block;
      }
    }
  }

  const sorted = sortDiagnostics(diagnostics);
  return {
    valid: sorted.every((item) => item.severity !== "error"),
    diagnostics: sorted,
    configuration: { config, lock },
    roadmap,
    workflow,
    targets,
    managedBlocks: {
      agentsMd: parsedAgentsBlock,
      gitignore: parsedGitignoreBlock,
    },
    opencodeConfig,
    projectSkills,
    packLock,
  };
}
