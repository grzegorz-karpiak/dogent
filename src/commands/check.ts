import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type { Diagnostic, DiagnosticCategory } from "../core/diagnostics.js";
import { sortDiagnostics } from "../core/diagnostics.js";
import { parseManagedBlock } from "../core/parsers/managed-block.js";
import { validateProject } from "../core/validation.js";
import { canonicalTextHash, packageRootFrom, readPackageVersion } from "../io/manifest.js";
import { loadPackState } from "../io/pack-state.js";
import {
  inspectLiveArtifact,
  loadProjectSnapshot,
  probeRecovery,
} from "../io/project-snapshot.js";
import type {
  CommandContext,
  CommandHandlerResult,
  CommandRegistration,
} from "../cli.js";
import { usageDiagnostic } from "../cli/response.js";

export interface CheckData {
  [key: string]: unknown;
  checkedDocuments: string[];
  managedArtifacts: { valid: number; missing: number; modified: number };
  packageVersion: { installed: string; locked: string; matches: boolean };
  frozen: boolean;
}

export interface CreateCheckCommandOptions {
  now?: () => number;
  packageVersion?: string;
  packageRoot?: string;
}

interface ParsedCheckArgs {
  frozen: boolean;
}

const CATEGORY_ORDER: readonly DiagnosticCategory[] = [
  "installation",
  "configuration",
  "workflow",
  "managed-assets",
  "project-skills",
  "recovery",
  "security",
  "usage",
];

const CATEGORY_LABELS: Readonly<Record<DiagnosticCategory, string>> = {
  installation: "Installation",
  configuration: "Configuration",
  workflow: "Workflow",
  "managed-assets": "Managed assets",
  "project-skills": "Project Skills",
  recovery: "Recovery",
  security: "Security",
  usage: "Usage",
};

function diagnostic(
  code: string,
  category: DiagnosticCategory,
  severity: Diagnostic["severity"],
  message: string,
  remediation: string,
  path: string | null,
  line: number | null = null,
): Diagnostic {
  return { code, category, severity, message, remediation, path, line };
}

function emptyData(
  frozen: boolean,
  installed = "",
  locked = "",
): CheckData {
  return {
    checkedDocuments: [],
    managedArtifacts: { valid: 0, missing: 0, modified: 0 },
    packageVersion: {
      installed,
      locked,
      matches: installed !== "" && installed === locked,
    },
    frozen,
  };
}

function parseFlags(
  args: readonly string[],
): { ok: true; value: ParsedCheckArgs } | { ok: false; diagnostics: Diagnostic[] } {
  let frozen = false;
  for (const arg of args) {
    if (arg === "--frozen") {
      frozen = true;
      continue;
    }
    if (arg.startsWith("-")) {
      return {
        ok: false,
        diagnostics: [
          usageDiagnostic(
            "USAGE_UNKNOWN_FLAG",
            `Unknown flag '${arg}' for check.`,
            "Run dogent --help to list supported flags.",
          ),
        ],
      };
    }
    return {
      ok: false,
      diagnostics: [
        usageDiagnostic(
          "USAGE_INVALID_ARGUMENT",
          `Unexpected argument '${arg}' for check.`,
          "Run dogent --help to list supported flags.",
        ),
      ],
    };
  }
  return { ok: true, value: { frozen } };
}

function resolveInstalledVersion(options: CreateCheckCommandOptions): string {
  if (options.packageVersion !== undefined) return options.packageVersion;
  const root =
    options.packageRoot ??
    packageRootFrom(dirname(fileURLToPath(import.meta.url))) ??
    null;
  if (root === null) return "";
  return readPackageVersion(root) ?? "";
}

function humanCheckSummary(
  data: CheckData,
  diagnostics: readonly Diagnostic[],
): string {
  const lines: string[] = ["Dōgent check"];
  for (const category of CATEGORY_ORDER) {
    const items = diagnostics.filter((item) => item.category === category);
    if (items.length === 0) continue;
    lines.push(`${CATEGORY_LABELS[category]}:`);
    for (const item of items) {
      const location =
        item.path === null
          ? ""
          : ` (${item.path}${item.line === null ? "" : `:${item.line}`})`;
      lines.push(`- ${item.severity} ${item.code}: ${item.message}${location}`);
      if (item.remediation !== null) lines.push(`  ${item.remediation}`);
    }
  }
  const errors = diagnostics.filter((item) => item.severity === "error");
  const warnings = diagnostics.filter((item) => item.severity === "warning");
  lines.push(
    `Checked documents: ${data.checkedDocuments.length}; managed artifacts: ${data.managedArtifacts.valid} valid, ${data.managedArtifacts.missing} missing, ${data.managedArtifacts.modified} modified.`,
  );
  lines.push(
    `Findings: ${diagnostics.length} (${errors.length} errors, ${warnings.length} warnings).`,
  );
  const next = errors[0] ?? diagnostics[0];
  lines.push(
    `Next: ${next?.remediation ?? "No action required."}`,
  );
  return `${lines.join("\n")}\n`;
}

function runCheck(
  context: CommandContext,
  options: CreateCheckCommandOptions,
): CommandHandlerResult<CheckData> {
  const parsed = parseFlags(context.args);
  const installed = resolveInstalledVersion(options);
  if (!parsed.ok) {
    return {
      status: "error",
      data: emptyData(false, installed),
      diagnostics: parsed.diagnostics,
    };
  }
  const frozen = parsed.value.frozen;
  const root = context.project.root;

  if (context.project.boundary.kind !== "installed") {
    const diagnostics =
      context.project.diagnostics.length > 0
        ? context.project.diagnostics
        : [
            diagnostic(
              "INCOMPLETE_OR_INVALID_INSTALLATION",
              "installation",
              "error",
              "No valid Dōgent installation was found.",
              "Run dogent init on a clean project or restore dogent.config.json and dogent.lock.json.",
              null,
            ),
          ];
    return {
      status: "blocked",
      data: emptyData(frozen, installed),
      diagnostics: sortDiagnostics(diagnostics),
      human: humanCheckSummary(emptyData(frozen, installed), diagnostics),
    };
  }

  const probe = probeRecovery(root, options.now);
  if (probe.lockState !== "none" || probe.pending || probe.inspectFailed) {
    const path = probe.lockState !== "none" ? ".dogent/cli.lock" : ".dogent/transactions";
    const diagnostics = sortDiagnostics([
      ...probe.diagnostics,
      diagnostic(
        "CHECK_RECOVERY_REQUIRED",
        "recovery",
        "error",
        probe.lockState !== "none"
          ? `A CLI lock (${probe.lockState}) prevents a trustworthy read.`
          : "A pending transaction prevents a trustworthy read.",
        "Run npx --no-install dogent recover before retrying check.",
        path,
      ),
    ]);
    return {
      status: "error",
      data: emptyData(frozen, installed),
      diagnostics,
      human: humanCheckSummary(emptyData(frozen, installed), diagnostics),
    };
  }

  const snapshot = loadProjectSnapshot(root);
  const packState = loadPackState(root);
  const validation = validateProject({
    config: snapshot.config,
    lock: snapshot.lock,
    packLock: packState.lock,
    packState: packState.snapshot,
    roadmap: snapshot.roadmap,
    backlog: snapshot.backlog,
    activePlan: snapshot.activePlan,
    approvals: snapshot.approvals,
    archives: snapshot.archives,
    managedBlocks: {
      agentsMd: snapshot.agentsMd,
      gitignore: snapshot.gitignore,
    },
    projectSkills: snapshot.projectSkills,
    opencodeConfig:
      snapshot.opencodeConfigPath !== null ? snapshot.opencodeConfig : undefined,
  });

  const diagnostics: Diagnostic[] = [
    ...snapshot.diagnostics,
    ...packState.diagnostics,
    ...validation.diagnostics,
  ];
  const config = validation.configuration.config;
  const lock = validation.configuration.lock;
  const targets = validation.targets;

  let valid = 0;
  let missing = 0;
  let modified = 0;

  if (lock !== null) {
    for (const artifact of lock.artifacts) {
      const state = inspectLiveArtifact(root, artifact.path, artifact.sha256);
      diagnostics.push(...state.diagnostics);
      if (state.kind === "valid") {
        valid += 1;
      } else if (state.kind === "missing") {
        missing += 1;
        diagnostics.push(
          diagnostic(
            "CHECK_MANAGED_ARTIFACT_MISSING",
            "managed-assets",
            "error",
            `Managed artifact '${artifact.path}' is missing.`,
            "Run npx --no-install dogent sync to restore missing managed assets.",
            artifact.path,
          ),
        );
      } else {
        modified += 1;
        diagnostics.push(
          diagnostic(
            state.kind === "non-regular"
              ? "CHECK_MANAGED_ARTIFACT_NON_REGULAR"
              : "CHECK_MANAGED_ARTIFACT_MODIFIED",
            "managed-assets",
            "error",
            state.kind === "non-regular"
              ? `Managed artifact '${artifact.path}' is occupied by a non-regular entry.`
              : state.kind === "error"
                ? `Managed artifact '${artifact.path}' cannot be read.`
                : `Managed artifact '${artifact.path}' differs from its lock hash.`,
            "Review local changes, then run npx --no-install dogent sync --force after backup if the drift should be replaced.",
            artifact.path,
          ),
        );
      }
    }

    const expectedBlocks: Array<{ id: "dogent" | "dogent-gitignore"; path: string }> = [
      { id: "dogent-gitignore", path: ".gitignore" },
      ...(targets?.includes("agents-md") === true
        ? [{ id: "dogent" as const, path: "AGENTS.md" }]
        : []),
    ];
    for (const expected of expectedBlocks) {
      const block = lock.managedBlocks.find((item) => item.id === expected.id);
      if (block === undefined) {
        diagnostics.push(
          diagnostic(
            "CHECK_MANAGED_BLOCK_MISSING",
            "managed-assets",
            "error",
            `The lock has no record for the managed block in '${expected.path}'.`,
            "Restore the managed block ownership through npx --no-install dogent sync or a fresh init.",
            expected.path,
          ),
        );
        continue;
      }
      const read = snapshotReadBlock(snapshot, expected.path);
      if (read === null) continue;
      const parsed = parseManagedBlock(read, { id: block.id, required: true });
      const hasBlockError = parsed.diagnostics.some(
        (item) => item.severity === "error",
      );
      if (hasBlockError || parsed.block === null) continue;
      const hashed = canonicalTextHash(parsed.block.block);
      if (!hashed.ok || hashed.sha256 !== block.sha256) {
        diagnostics.push(
          diagnostic(
            "CHECK_MANAGED_BLOCK_DRIFT",
            "managed-assets",
            "error",
            `Managed block '${block.id}' in '${block.path}' differs from its lock hash.`,
            "Review local changes, then run npx --no-install dogent sync --force after backup if the drift should be replaced.",
            block.path,
          ),
        );
      }
    }

    for (const orphan of lock.orphanedArtifacts) {
      const state = inspectLiveArtifact(root, orphan.path);
      const drifted =
        state.kind === "valid" &&
        state.sha256 !== orphan.lastKnownHash;
      diagnostics.push(
        diagnostic(
          "CHECK_ORPHANED_ARTIFACT",
          "managed-assets",
          frozen ? "error" : "warning",
          state.kind === "missing"
            ? `Orphaned artifact '${orphan.path}' is no longer shipped and is already absent.`
            : drifted
              ? `Orphaned artifact '${orphan.path}' is retained but its bytes differ from the last-known hash.`
              : `Orphaned artifact '${orphan.path}' is no longer shipped and is retained.`,
          "Review the orphaned file; sync never deletes orphans. Remove it manually when no longer needed or run dogent sync to prune the record once absent.",
          orphan.path,
        ),
      );
    }

    if (targets?.includes("opencode") === true) {
      const configPath = config?.opencode.config ?? null;
      const lockEntry = lock.managedConfigEntries.find(
        (entry) => entry.kind === "plugin-registration",
      );
      if (configPath === null || configPath.length === 0) {
        diagnostics.push(
          diagnostic(
            "CHECK_OPENCODE_CONFIG_MISSING",
            "configuration",
            "error",
            "The selected OpenCode config path is missing from dogent.config.json.",
            "Restore the selected OpenCode config path or reinstall on a clean project.",
            "dogent.config.json",
          ),
        );
      } else if (lockEntry === undefined) {
        diagnostics.push(
          diagnostic(
            "CHECK_PLUGIN_REGISTRATION_INVALID",
            "configuration",
            "error",
            "The lock has no managed OpenCode plugin registration entry.",
            "Restore the managed plugin registration through npx --no-install dogent sync or a fresh init.",
            configPath,
          ),
        );
      } else if (snapshot.opencodeConfig === null) {
        diagnostics.push(
          diagnostic(
            "CHECK_OPENCODE_CONFIG_MISSING",
            "configuration",
            "error",
            `Selected OpenCode config '${configPath}' is missing or unreadable.`,
            "Restore the selected OpenCode config file or run npx --no-install dogent doctor.",
            configPath,
          ),
        );
      } else if (
        validation.opencodeConfig !== null &&
        validation.opencodeConfig.registration.status !== "managed" &&
        !diagnostics.some(
          (item) =>
            item.severity === "error" &&
            item.path === configPath &&
            item.category === "configuration",
        )
      ) {
        diagnostics.push(
          diagnostic(
            "CHECK_PLUGIN_REGISTRATION_INVALID",
            "configuration",
            "error",
            `The Dōgent plugin registration in '${configPath}' is not in the lock-proven state.`,
            "Restore the managed plugin registration through npx --no-install dogent sync.",
            configPath,
          ),
        );
      }
    }
  }

  const locked = lock?.packageVersion ?? "";
  const matches = installed !== "" && installed === locked;
  if (lock !== null && !matches) {
    diagnostics.push(
      diagnostic(
        "CHECK_PACKAGE_VERSION_MISMATCH",
        "managed-assets",
        frozen ? "error" : "warning",
        `Installed package version '${installed === "" ? "unknown" : installed}' differs from lock packageVersion '${locked}'.`,
        "Run npx --no-install dogent sync after reviewing the package update.",
        "dogent.lock.json",
      ),
    );
  }

  const sorted = sortDiagnostics(diagnostics);
  const checkedDocuments = [
    ...new Set([...snapshot.checkedDocuments, ...packState.checkedDocuments]),
  ].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const data: CheckData = {
    checkedDocuments,
    managedArtifacts: { valid, missing, modified },
    packageVersion: { installed, locked, matches },
    frozen,
  };
  const status = sorted.some((item) => item.severity === "error")
    ? "blocked"
    : "ok";
  return {
    status,
    data,
    diagnostics: sorted,
    human: humanCheckSummary(data, sorted),
  };
}

function snapshotReadBlock(
  snapshot: { agentsMd: string | null; gitignore: string | null },
  path: string,
): string | null {
  return path === "AGENTS.md" ? snapshot.agentsMd : snapshot.gitignore;
}

export function createCheckCommand(
  options: CreateCheckCommandOptions = {},
): CommandRegistration {
  return {
    name: "check",
    discovery: "installed",
    handler: (context) => runCheck(context, options),
  };
}
