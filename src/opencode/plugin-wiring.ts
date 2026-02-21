import type { Diagnostic } from "../core/diagnostics.js";
import { sortDiagnostics } from "../core/diagnostics.js";
import { normalizeProjectPath, resolveConfigRelativePath } from "../core/paths.js";

export const DEFAULT_LOCAL_PLUGIN_PATH = ".opencode/dogent/plugin";

export const PLUGIN_WIRING_DIAGNOSTIC_CODES = [
  "PLUGIN_WIRING_PATH_RESOLUTION_FAILED",
] as const;

export type PluginWiringDiagnosticCode =
  (typeof PLUGIN_WIRING_DIAGNOSTIC_CODES)[number];

export interface PluginWiringOptions {
  /** Project-relative local Dōgent plugin directory. */
  localPluginPath?: string;
}

export type PluginWiringResult =
  | { ok: true; value: string }
  | { ok: false; diagnostics: Diagnostic[] };

function resolutionFailure(configPath: string): PluginWiringResult {
  return {
    ok: false,
    diagnostics: [
      {
        code: "PLUGIN_WIRING_PATH_RESOLUTION_FAILED",
        category: "configuration",
        severity: "error",
        message:
          "Could not compute a config-relative path to the local Dōgent plugin directory.",
        remediation:
          "Use project-relative config and plugin paths inside the project root.",
        path: configPath,
        line: null,
      },
    ],
  };
}

function normalizedPaths(
  configPath: string,
  options: PluginWiringOptions,
):
  | { ok: true; configPath: string; localPluginPath: string }
  | { ok: false; diagnostics: Diagnostic[] } {
  const config = normalizeProjectPath(configPath, {
    path: configPath === "" ? null : configPath,
    category: "configuration",
  });
  if (!config.ok) {
    return {
      ok: false,
      diagnostics: sortDiagnostics(config.diagnostics),
    };
  }

  const rawLocalPluginPath =
    options.localPluginPath ?? DEFAULT_LOCAL_PLUGIN_PATH;
  const plugin = normalizeProjectPath(rawLocalPluginPath, {
    path: config.path,
    category: "configuration",
  });
  if (!plugin.ok) {
    return {
      ok: false,
      diagnostics: sortDiagnostics(plugin.diagnostics),
    };
  }

  return {
    ok: true,
    configPath: config.path,
    localPluginPath: plugin.path,
  };
}

/**
 * Computes the plugin registration string relative to the directory
 * containing the selected OpenCode config file.
 */
export function computePluginRegistrationValue(
  configPath: string,
  options: PluginWiringOptions = {},
): PluginWiringResult {
  const normalized = normalizedPaths(configPath, options);
  if (!normalized.ok) return normalized;

  const configDir =
    normalized.configPath === "."
      ? []
      : normalized.configPath.split("/").slice(0, -1);
  const pluginParts =
    normalized.localPluginPath === "."
      ? []
      : normalized.localPluginPath.split("/");

  let common = 0;
  while (
    common < configDir.length &&
    common < pluginParts.length &&
    configDir[common] === pluginParts[common]
  ) {
    common += 1;
  }

  const relativeParts = [
    ...Array.from({ length: configDir.length - common }, () => ".."),
    ...pluginParts.slice(common),
  ];
  if (relativeParts.length === 0) {
    return resolutionFailure(normalized.configPath);
  }

  const relative = relativeParts.join("/");
  const value = relative.startsWith("..") ? relative : `./${relative}`;

  const resolved = resolveConfigRelativePath(
    normalized.configPath,
    value,
    { path: normalized.configPath, category: "configuration" },
  );
  if (!resolved.ok || resolved.path !== normalized.localPluginPath) {
    return resolutionFailure(normalized.configPath);
  }

  return { ok: true, value };
}

/**
 * True when `value` is a config-relative path resolving exactly to the local
 * Dōgent plugin directory inside the project root.
 */
export function isLocalPluginRegistrationValue(
  configPath: string,
  value: string,
  options: PluginWiringOptions = {},
): boolean {
  const normalized = normalizedPaths(configPath, options);
  if (!normalized.ok) return false;
  const resolved = resolveConfigRelativePath(normalized.configPath, value, {
    path: normalized.configPath,
    category: "configuration",
  });
  return resolved.ok && resolved.path === normalized.localPluginPath;
}
