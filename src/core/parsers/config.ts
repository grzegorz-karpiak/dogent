import type { Diagnostic } from "../diagnostics.js";
import { sortDiagnostics } from "../diagnostics.js";
import { normalizeProjectPath } from "../paths.js";
import { parseStrictJson } from "../strict-json.js";

export const CONFIG_TARGETS = ["opencode", "agents-md"] as const;

export type ConfigTarget = (typeof CONFIG_TARGETS)[number];

export const CONFIG_WORKFLOW_MODES = ["staged"] as const;

export type ConfigWorkflowMode = (typeof CONFIG_WORKFLOW_MODES)[number];

export const CONFIG_SKILLS_PRESETS = ["curated"] as const;

export type ConfigSkillsPreset = (typeof CONFIG_SKILLS_PRESETS)[number];

export const CONFIG_DIAGNOSTIC_CODES = [
  "CONFIG_VERSION_INVALID",
  "CONFIG_MISSING_KEY",
  "CONFIG_UNKNOWN_KEY",
  "CONFIG_TYPE_INVALID",
  "CONFIG_ENUM_INVALID",
  "CONFIG_VALUE_INVALID",
  "CONFIG_TARGET_INVALID",
  "CONFIG_TARGET_DUPLICATE",
  "CONFIG_OPENCODE_CONFIG_REQUIRED",
  "CONFIG_OPENCODE_CONFIG_FORBIDDEN",
  "CONFIG_OPENCODE_CONFIG_INVALID",
  "CONFIG_GATE_FORBIDDEN_WITHOUT_OPENCODE",
  "CONFIG_GUARD_FORBIDDEN_WITHOUT_OPENCODE",
  "CONFIG_AUDIT_LOG_WITHOUT_GUARD",
] as const;

export type ConfigDiagnosticCode = (typeof CONFIG_DIAGNOSTIC_CODES)[number];

export interface ParsedConfig {
  version: 1;
  workflow: {
    mode: ConfigWorkflowMode;
    gate: { enabled: boolean };
    verificationTimeoutMs: number;
  };
  agents: { targets: readonly ConfigTarget[] };
  opencode: { config?: string };
  skills: { preset: ConfigSkillsPreset };
  guard: { enabled: boolean; auditLog: boolean };
}

export interface ConfigParseOptions {
  /** Project-relative document path attached to every diagnostic. */
  path?: string | null;
}

export interface ConfigParseResult {
  /** Present only when no error-severity diagnostic was emitted. */
  config: ParsedConfig | null;
  /** Deterministic canonical order (spec §9.1). */
  diagnostics: Diagnostic[];
}

type Reporter = (
  code: ConfigDiagnosticCode,
  message: string,
  remediation: string,
) => void;

const TOP_LEVEL_KEYS = ["version", "workflow", "agents", "opencode", "skills", "guard"] as const;
const WORKFLOW_KEYS = ["mode", "gate", "verificationTimeoutMs"] as const;
const GATE_KEYS = ["enabled"] as const;
const AGENTS_KEYS = ["targets"] as const;
const SKILLS_KEYS = ["preset"] as const;
const GUARD_KEYS = ["enabled", "auditLog"] as const;
const OPENCODE_KEYS = ["config"] as const;

const MIN_TIMEOUT_MS = 1000;
const MAX_TIMEOUT_MS = 3600000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasOwn(record: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function validateKeys(
  record: Record<string, unknown>,
  allowed: readonly string[],
  required: readonly string[],
  context: string,
  report: Reporter,
): void {
  for (const key of required) {
    if (!hasOwn(record, key)) {
      report(
        "CONFIG_MISSING_KEY",
        `Missing required key '${key}' in ${context}.`,
        `Add '${key}' to ${context} with a valid v1 value.`,
      );
    }
  }
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) {
      report(
        "CONFIG_UNKNOWN_KEY",
        `Unknown key '${key}' in ${context}.`,
        `Remove '${key}' from ${context}; v1 rejects unknown keys.`,
      );
    }
  }
}

function isConfigTarget(value: unknown): value is ConfigTarget {
  return typeof value === "string" && (CONFIG_TARGETS as readonly string[]).includes(value);
}

/**
 * Parses and validates `dogent.config.json` as strict UTF-8 JSON.
 *
 * All keys shown in spec §6 are required; only `opencode.config` is
 * conditional on the selected target set. Schema failures are aggregated and
 * sorted canonically instead of throwing.
 */
export function parseConfig(
  input: string | Uint8Array,
  options: ConfigParseOptions = {},
): ConfigParseResult {
  const path = options.path ?? null;
  const json = parseStrictJson(input, { path, category: "configuration" });
  if (!json.ok) {
    return { config: null, diagnostics: json.diagnostics };
  }

  const diagnostics: Diagnostic[] = [];
  const report: Reporter = (code, message, remediation) => {
    diagnostics.push({
      code,
      category: "configuration",
      severity: "error",
      message,
      remediation,
      path,
      line: null,
    });
  };

  const root = json.value;
  validateKeys(root, TOP_LEVEL_KEYS, TOP_LEVEL_KEYS, "the config root", report);

  if (hasOwn(root, "version") && root.version !== 1) {
    report(
      "CONFIG_VERSION_INVALID",
      "Config version must be the integer 1.",
      "Set 'version' to 1; v1 has no other supported config version.",
    );
  }

  let workflowMode: ConfigWorkflowMode | null = null;
  let gateEnabled: boolean | null = null;
  let verificationTimeoutMs: number | null = null;
  if (hasOwn(root, "workflow")) {
    const workflow = root.workflow;
    if (!isRecord(workflow)) {
      report(
        "CONFIG_TYPE_INVALID",
        "'workflow' must be an object.",
        "Set 'workflow' to an object with mode, gate and verificationTimeoutMs.",
      );
    } else {
      validateKeys(workflow, WORKFLOW_KEYS, WORKFLOW_KEYS, "'workflow'", report);
      if (hasOwn(workflow, "mode")) {
        if (typeof workflow.mode !== "string") {
          report(
            "CONFIG_TYPE_INVALID",
            "'workflow.mode' must be a string.",
            "Set 'workflow.mode' to \"staged\".",
          );
        } else if (workflow.mode !== "staged") {
          report(
            "CONFIG_ENUM_INVALID",
            `Unsupported workflow mode '${workflow.mode}'.`,
            "Set 'workflow.mode' to \"staged\"; v1 supports no other mode.",
          );
        } else {
          workflowMode = "staged";
        }
      }
      if (hasOwn(workflow, "gate")) {
        if (!isRecord(workflow.gate)) {
          report(
            "CONFIG_TYPE_INVALID",
            "'workflow.gate' must be an object.",
            "Set 'workflow.gate' to an object with a boolean 'enabled' key.",
          );
        } else {
          validateKeys(workflow.gate, GATE_KEYS, GATE_KEYS, "'workflow.gate'", report);
          if (hasOwn(workflow.gate, "enabled")) {
            if (typeof workflow.gate.enabled !== "boolean") {
              report(
                "CONFIG_TYPE_INVALID",
                "'workflow.gate.enabled' must be a boolean.",
                "Set 'workflow.gate.enabled' to true or false.",
              );
            } else {
              gateEnabled = workflow.gate.enabled;
            }
          }
        }
      }
      if (hasOwn(workflow, "verificationTimeoutMs")) {
        const timeout = workflow.verificationTimeoutMs;
        if (typeof timeout !== "number") {
          report(
            "CONFIG_TYPE_INVALID",
            "'workflow.verificationTimeoutMs' must be a number.",
            "Set 'workflow.verificationTimeoutMs' to an integer from 1000 through 3600000.",
          );
        } else if (
          !Number.isInteger(timeout) ||
          timeout < MIN_TIMEOUT_MS ||
          timeout > MAX_TIMEOUT_MS
        ) {
          report(
            "CONFIG_VALUE_INVALID",
            `'workflow.verificationTimeoutMs' must be an integer from ${MIN_TIMEOUT_MS} through ${MAX_TIMEOUT_MS}.`,
            `Set 'workflow.verificationTimeoutMs' to an integer within ${MIN_TIMEOUT_MS}-${MAX_TIMEOUT_MS}.`,
          );
        } else {
          verificationTimeoutMs = timeout;
        }
      }
    }
  }

  let targets: ConfigTarget[] | null = null;
  if (hasOwn(root, "agents")) {
    const agents = root.agents;
    if (!isRecord(agents)) {
      report(
        "CONFIG_TYPE_INVALID",
        "'agents' must be an object.",
        "Set 'agents' to an object with a non-empty 'targets' array.",
      );
    } else {
      validateKeys(agents, AGENTS_KEYS, AGENTS_KEYS, "'agents'", report);
      if (hasOwn(agents, "targets")) {
        const rawTargets = agents.targets;
        if (!Array.isArray(rawTargets)) {
          report(
            "CONFIG_TYPE_INVALID",
            "'agents.targets' must be an array.",
            "Set 'agents.targets' to a non-empty array of unique target names.",
          );
        } else if (rawTargets.length === 0) {
          report(
            "CONFIG_TARGET_INVALID",
            "'agents.targets' must not be empty.",
            "Include \"opencode\", \"agents-md\", or both.",
          );
        } else {
          const seen = new Set<ConfigTarget>();
          let targetsValid = true;
          for (const rawTarget of rawTargets) {
            if (!isConfigTarget(rawTarget)) {
              targetsValid = false;
              report(
                "CONFIG_TARGET_INVALID",
                `Unknown agents target '${String(rawTarget)}'.`,
                "Use only \"opencode\" and \"agents-md\".",
              );
              continue;
            }
            if (seen.has(rawTarget)) {
              targetsValid = false;
              report(
                "CONFIG_TARGET_DUPLICATE",
                `Duplicate agents target '${rawTarget}'.`,
                "List each selected target at most once.",
              );
              continue;
            }
            seen.add(rawTarget);
          }
          if (targetsValid) {
            targets = CONFIG_TARGETS.filter((target) => seen.has(target));
          }
        }
      }
    }
  }

  let skillsPreset: ConfigSkillsPreset | null = null;
  if (hasOwn(root, "skills")) {
    const skills = root.skills;
    if (!isRecord(skills)) {
      report(
        "CONFIG_TYPE_INVALID",
        "'skills' must be an object.",
        "Set 'skills' to an object with preset \"curated\".",
      );
    } else {
      validateKeys(skills, SKILLS_KEYS, SKILLS_KEYS, "'skills'", report);
      if (hasOwn(skills, "preset")) {
        if (typeof skills.preset !== "string") {
          report(
            "CONFIG_TYPE_INVALID",
            "'skills.preset' must be a string.",
            "Set 'skills.preset' to \"curated\".",
          );
        } else if (skills.preset !== "curated") {
          report(
            "CONFIG_ENUM_INVALID",
            `Unsupported skills preset '${skills.preset}'.`,
            "Set 'skills.preset' to \"curated\"; v1 supports no other preset.",
          );
        } else {
          skillsPreset = "curated";
        }
      }
    }
  }

  let guardEnabled: boolean | null = null;
  let guardAuditLog: boolean | null = null;
  if (hasOwn(root, "guard")) {
    const guard = root.guard;
    if (!isRecord(guard)) {
      report(
        "CONFIG_TYPE_INVALID",
        "'guard' must be an object.",
        "Set 'guard' to an object with boolean 'enabled' and 'auditLog' keys.",
      );
    } else {
      validateKeys(guard, GUARD_KEYS, GUARD_KEYS, "'guard'", report);
      if (hasOwn(guard, "enabled")) {
        if (typeof guard.enabled !== "boolean") {
          report(
            "CONFIG_TYPE_INVALID",
            "'guard.enabled' must be a boolean.",
            "Set 'guard.enabled' to true or false.",
          );
        } else {
          guardEnabled = guard.enabled;
        }
      }
      if (hasOwn(guard, "auditLog")) {
        if (typeof guard.auditLog !== "boolean") {
          report(
            "CONFIG_TYPE_INVALID",
            "'guard.auditLog' must be a boolean.",
            "Set 'guard.auditLog' to true or false.",
          );
        } else {
          guardAuditLog = guard.auditLog;
        }
      }
    }
  }

  if (guardEnabled === false && guardAuditLog === true) {
    report(
      "CONFIG_AUDIT_LOG_WITHOUT_GUARD",
      "'guard.auditLog' cannot be true when 'guard.enabled' is false.",
      "Set 'guard.auditLog' to false or enable 'guard.enabled'.",
    );
  }

  const opencodeSelected = targets === null ? null : targets.includes("opencode");
  let opencodeConfig: string | null = null;
  if (hasOwn(root, "opencode")) {
    const opencode = root.opencode;
    if (!isRecord(opencode)) {
      report(
        "CONFIG_TYPE_INVALID",
        "'opencode' must be an object.",
        "Set 'opencode' to an object; use {} when the opencode target is omitted.",
      );
    } else {
      validateKeys(opencode, OPENCODE_KEYS, [], "'opencode'", report);
      const hasConfig = hasOwn(opencode, "config");
      if (opencodeSelected === true) {
        if (!hasConfig) {
          report(
            "CONFIG_OPENCODE_CONFIG_REQUIRED",
            "'opencode.config' is required while the opencode target is selected.",
            "Set 'opencode.config' to the selected project-relative OpenCode config path.",
          );
        } else if (typeof opencode.config !== "string") {
          report(
            "CONFIG_TYPE_INVALID",
            "'opencode.config' must be a string.",
            "Set 'opencode.config' to a non-empty project-relative path.",
          );
        } else {
          const normalized = normalizeProjectPath(opencode.config, {
            path,
            category: "configuration",
          });
          if (!normalized.ok) {
            report(
              "CONFIG_OPENCODE_CONFIG_INVALID",
              `'opencode.config' is not a valid project-relative path: ${normalized.diagnostics[0]?.message ?? "invalid path"}`,
              "Provide a non-empty project-relative path without absolute roots, drive prefixes, NUL or '..' segments.",
            );
          } else {
            opencodeConfig = normalized.path;
          }
        }
      } else if (opencodeSelected === false && hasConfig) {
        report(
          "CONFIG_OPENCODE_CONFIG_FORBIDDEN",
          "'opencode.config' must be absent when the opencode target is omitted.",
          "Remove 'opencode.config' and leave 'opencode' as {}.",
        );
      }
    }
  }

  if (opencodeSelected === false) {
    if (gateEnabled === true) {
      report(
        "CONFIG_GATE_FORBIDDEN_WITHOUT_OPENCODE",
        "'workflow.gate.enabled' must be false when the opencode target is omitted.",
        "Set 'workflow.gate.enabled' to false or select the opencode target.",
      );
    }
    if (guardEnabled === true) {
      report(
        "CONFIG_GUARD_FORBIDDEN_WITHOUT_OPENCODE",
        "'guard.enabled' must be false when the opencode target is omitted.",
        "Set 'guard.enabled' to false or select the opencode target.",
      );
    }
  }

  if (diagnostics.length > 0) {
    return { config: null, diagnostics: sortDiagnostics(diagnostics) };
  }

  return {
    config: {
      version: 1,
      workflow: {
        mode: workflowMode as ConfigWorkflowMode,
        gate: { enabled: gateEnabled as boolean },
        verificationTimeoutMs: verificationTimeoutMs as number,
      },
      agents: { targets: targets as ConfigTarget[] },
      opencode: opencodeConfig === null ? {} : { config: opencodeConfig },
      skills: { preset: skillsPreset as ConfigSkillsPreset },
      guard: {
        enabled: guardEnabled as boolean,
        auditLog: guardAuditLog as boolean,
      },
    },
    diagnostics: [],
  };
}
