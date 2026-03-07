import { spawnSync } from "node:child_process";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type { Diagnostic, DiagnosticCategory } from "../core/diagnostics.js";
import { sortDiagnostics } from "../core/diagnostics.js";
import { validateProject } from "../core/validation.js";
import { readFileSafe } from "../io/fs-safe.js";
import { packageRootFrom, readPackageVersion } from "../io/manifest.js";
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

const PLUGIN_MANIFEST_PATH = ".opencode/dogent/plugin/package.json";

export interface DoctorData {
  [key: string]: unknown;
  node: { version: string; supported: boolean };
  git: { available: boolean };
  opencode: {
    targetEnabled: boolean;
    binaryAvailable: boolean | null;
    configPath: string | null;
    pluginVersion: string | null;
  };
  workflow: {
    gateEnabled: boolean;
    guardEnabled: boolean;
    auditLogEnabled: boolean;
    activeStage: string | null;
    activePlanStatus:
      | "none"
      | "draft"
      | "approved"
      | "in-progress"
      | "invalid"
      | null;
  };
  recovery: {
    pending: boolean;
    lockState: "none" | "active" | "stale" | "foreign" | "unknown";
  };
}

export type CommandProbe = (command: string, args: readonly string[]) => boolean;

export interface CreateDoctorCommandOptions {
  now?: () => number;
  nodeVersion?: string;
  probeCommand?: CommandProbe;
  packageVersion?: string;
  packageRoot?: string;
}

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

function emptyData(): DoctorData {
  return {
    node: { version: "", supported: false },
    git: { available: false },
    opencode: {
      targetEnabled: false,
      binaryAvailable: null,
      configPath: null,
      pluginVersion: null,
    },
    workflow: {
      gateEnabled: false,
      guardEnabled: false,
      auditLogEnabled: false,
      activeStage: null,
      activePlanStatus: null,
    },
    recovery: { pending: false, lockState: "none" },
  };
}

function defaultProbe(command: string, args: readonly string[]): boolean {
  const result = spawnSync(command, [...args], {
    stdio: "ignore",
    timeout: 5000,
  });
  return result.error === undefined && result.status === 0;
}

function parseNodeVersion(version: string): number | null {
  const match = /^v?(\d+)\./.exec(version);
  if (match === null) return null;
  return Number.parseInt(match[1], 10);
}

function nodeSupported(version: string): boolean {
  const major = parseNodeVersion(version);
  return major !== null && major >= 22;
}

function resolveInstalledVersion(options: CreateDoctorCommandOptions): string {
  if (options.packageVersion !== undefined) return options.packageVersion;
  const root =
    options.packageRoot ??
    packageRootFrom(dirname(fileURLToPath(import.meta.url))) ??
    null;
  if (root === null) return "";
  return readPackageVersion(root) ?? "";
}

function pluginVersionFrom(root: string): string | null {
  const read = readFileSafe(root, PLUGIN_MANIFEST_PATH);
  if (!read.ok) return null;
  try {
    const parsed = JSON.parse(read.value.toString("utf8")) as {
      version?: unknown;
    };
    return typeof parsed.version === "string" && parsed.version.length > 0
      ? parsed.version
      : null;
  } catch {
    return null;
  }
}

function humanDoctorSummary(
  data: DoctorData,
  diagnostics: readonly Diagnostic[],
): string {
  const lines = [
    "Dōgent doctor",
    `Node: ${data.node.version} (${data.node.supported ? "supported" : "unsupported"})`,
    `Git: ${data.git.available ? "available" : "unavailable"}`,
    `OpenCode: ${
      data.opencode.targetEnabled
        ? `target enabled, binary ${data.opencode.binaryAvailable === true ? "available" : "unavailable"}, config ${data.opencode.configPath ?? "none"}, plugin ${data.opencode.pluginVersion ?? "unknown"}`
        : "target disabled"
    }`,
    `Workflow: gate ${data.workflow.gateEnabled ? "enabled" : "disabled"}, guard ${data.workflow.guardEnabled ? "enabled" : "disabled"}, active stage ${data.workflow.activeStage ?? "none"}, plan ${data.workflow.activePlanStatus ?? "unknown"}`,
    `Recovery: pending ${data.recovery.pending ? "yes" : "no"}, lock ${data.recovery.lockState}`,
  ];
  if (diagnostics.length > 0) {
    lines.push("Diagnostics:");
    for (const item of diagnostics) {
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
    `Findings: ${diagnostics.length} (${errors.length} errors, ${warnings.length} warnings).`,
  );
  const next = errors[0] ?? diagnostics[0];
  lines.push(`Next: ${next?.remediation ?? "No action required."}`);
  return `${lines.join("\n")}\n`;
}

function runDoctor(
  context: CommandContext,
  options: CreateDoctorCommandOptions,
): CommandHandlerResult<DoctorData> {
  if (context.args.length > 0) {
    const arg = context.args[0];
    const item = arg.startsWith("-")
      ? usageDiagnostic(
          "USAGE_UNKNOWN_FLAG",
          `Unknown flag '${arg}' for doctor.`,
          "Run dogent --help to list supported flags.",
        )
      : usageDiagnostic(
          "USAGE_INVALID_ARGUMENT",
          `Unexpected argument '${arg}' for doctor.`,
          "Run dogent --help to list supported flags.",
        );
    return { status: "error", data: emptyData(), diagnostics: [item] };
  }

  const data = emptyData();
  const diagnostics: Diagnostic[] = [];
  const probe = options.probeCommand ?? defaultProbe;
  const nodeVersion = options.nodeVersion ?? process.version;
  const supported = nodeSupported(nodeVersion);
  data.node = { version: nodeVersion, supported };
  if (!supported) {
    diagnostics.push(
      diagnostic(
        "DOCTOR_NODE_UNSUPPORTED",
        "installation",
        "error",
        `Node.js '${nodeVersion}' is not supported; Dōgent requires Node.js 22 or newer.`,
        "Install Node.js 22 or newer and re-run dogent doctor.",
        null,
      ),
    );
  }

  const gitAvailable = probe("git", ["--version"]);
  data.git = { available: gitAvailable };
  if (!gitAvailable) {
    diagnostics.push(
      diagnostic(
        "DOCTOR_GIT_UNAVAILABLE",
        "installation",
        "warning",
        "Git is not available on PATH.",
        "Install git if your workflow relies on version control; Dōgent commands do not require it.",
        null,
      ),
    );
  }

  const root = context.project.root;
  const recovery = probeRecovery(root, options.now);
  data.recovery = {
    pending: recovery.pending,
    lockState: recovery.lockState,
  };
  diagnostics.push(...recovery.diagnostics);

  const boundaryKind = context.project.boundary.kind;
  if (boundaryKind === "recovery-only") {
    diagnostics.push(
      diagnostic(
        "DOCTOR_RECOVERY_ONLY",
        "recovery",
        "error",
        "The nearest Dōgent boundary contains recovery state only and is not a valid installation.",
        "Run npx --no-install dogent recover, then re-run dogent doctor.",
        ".dogent",
      ),
    );
  } else if (recovery.pending || recovery.lockState !== "none" || recovery.inspectFailed) {
    diagnostics.push(
      diagnostic(
        "DOCTOR_RECOVERY_REQUIRED",
        "recovery",
        "error",
        recovery.lockState !== "none"
          ? `A CLI lock (${recovery.lockState}) prevents reliable diagnostics.`
          : "A pending transaction prevents reliable diagnostics.",
        recovery.lockState === "stale"
          ? "Run npx --no-install dogent recover --force after confirming no other Dōgent process is running."
          : "Run npx --no-install dogent recover, then re-run dogent doctor.",
        recovery.lockState !== "none" ? ".dogent/cli.lock" : ".dogent/transactions",
      ),
    );
  }

  if (boundaryKind === "none") {
    diagnostics.push(
      diagnostic(
        "INCOMPLETE_OR_INVALID_INSTALLATION",
        "installation",
        "error",
        "No Dōgent installation was found.",
        "Run dogent init on a clean project or check --cwd.",
        null,
      ),
    );
  } else {
    const snapshot = loadProjectSnapshot(root);
    const validation = validateProject({
      config: snapshot.config,
      lock: snapshot.lock,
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
        snapshot.opencodeConfigPath !== null
          ? snapshot.opencodeConfig
          : undefined,
    });
    diagnostics.push(...snapshot.diagnostics, ...validation.diagnostics);
    const config = validation.configuration.config;
    const lock = validation.configuration.lock;
    const targets = validation.targets;
    const targetEnabled = targets?.includes("opencode") ?? false;

    let binaryAvailable: boolean | null = null;
    if (targetEnabled) {
      binaryAvailable = probe("opencode", ["--version"]);
      if (!binaryAvailable) {
        diagnostics.push(
          diagnostic(
            "DOCTOR_OPENCODE_BINARY_UNAVAILABLE",
            "configuration",
            "warning",
            "The OpenCode binary is not available on PATH.",
            "Install the OpenCode CLI to use slash commands; Dōgent CLI commands still work without it.",
            null,
          ),
        );
      }
    }

    let pluginVersion =
      targetEnabled || snapshot.opencodeConfigPath !== null
        ? pluginVersionFrom(root)
        : null;
    if (
      targetEnabled &&
      snapshot.opencodeConfigPath !== null &&
      pluginVersion === null
    ) {
      const manifest = readFileSafe(root, PLUGIN_MANIFEST_PATH);
      if (manifest.ok) {
        diagnostics.push(
          diagnostic(
            "DOCTOR_PLUGIN_MANIFEST_INVALID",
            "managed-assets",
            "error",
            `Plugin manifest '${PLUGIN_MANIFEST_PATH}' is missing a valid version field.`,
            "Restore the copied plugin manifest through npx --no-install dogent sync.",
            PLUGIN_MANIFEST_PATH,
          ),
        );
      }
    }

    data.opencode = {
      targetEnabled,
      binaryAvailable,
      configPath:
        config?.opencode.config ?? snapshot.opencodeConfigPath ?? null,
      pluginVersion,
    };

    const activeStage =
      validation.roadmap?.stages.find(
        (stage) => stage.status === "in-progress",
      )?.id ?? null;
    data.workflow = {
      gateEnabled: config?.workflow.gate.enabled ?? false,
      guardEnabled: config?.guard.enabled ?? false,
      auditLogEnabled: config?.guard.auditLog ?? false,
      activeStage,
      activePlanStatus: validation.workflow?.planStatus ?? null,
    };

    if (lock !== null) {
      for (const artifact of lock.artifacts) {
        const state = inspectLiveArtifact(root, artifact.path, artifact.sha256);
        if (state.kind === "valid") continue;
        diagnostics.push(...state.diagnostics);
        diagnostics.push(
          diagnostic(
            state.kind === "missing"
              ? "DOCTOR_TARGET_ASSET_MISSING"
              : state.kind === "non-regular"
                ? "DOCTOR_TARGET_ASSET_NON_REGULAR"
                : "DOCTOR_TARGET_ASSET_DRIFT",
            "managed-assets",
            "error",
            state.kind === "missing"
              ? `Managed artifact '${artifact.path}' is missing.`
              : state.kind === "non-regular"
                ? `Managed artifact '${artifact.path}' is occupied by a non-regular entry.`
                : `Managed artifact '${artifact.path}' differs from its lock hash.`,
            "Run npx --no-install dogent sync to reconcile managed assets, or review drift before using --force.",
            artifact.path,
          ),
        );
      }
      const installed = resolveInstalledVersion(options);
      if (installed === "" || installed !== lock.packageVersion) {
        diagnostics.push(
          diagnostic(
            "DOCTOR_PACKAGE_VERSION_MISMATCH",
            "managed-assets",
            "warning",
            `Installed package version '${installed === "" ? "unknown" : installed}' differs from lock packageVersion '${lock.packageVersion}'.`,
            "Run npx --no-install dogent sync after reviewing the package update.",
            "dogent.lock.json",
          ),
        );
      }
    }
  }

  const sorted = sortDiagnostics(diagnostics);
  const hasErrors = sorted.some((item) => item.severity === "error");
  const blockingRecovery =
    boundaryKind === "recovery-only" ||
    recovery.pending ||
    recovery.lockState !== "none" ||
    recovery.inspectFailed;
  const status = !supported || blockingRecovery
    ? "error"
    : hasErrors
      ? "blocked"
      : "ok";
  return {
    status,
    data,
    diagnostics: sorted,
    human: humanDoctorSummary(data, sorted),
  };
}

export function createDoctorCommand(
  options: CreateDoctorCommandOptions = {},
): CommandRegistration {
  return {
    name: "doctor",
    discovery: "recover",
    handler: (context) => runDoctor(context, options),
  };
}
