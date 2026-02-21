import {
  getNodeValue,
  type Node,
  type ParseError,
  parseTree,
  printParseErrorCode,
} from "jsonc-parser";
import type { Diagnostic } from "../diagnostics.js";
import { sortDiagnostics } from "../diagnostics.js";
import { normalizeProjectPath, resolveConfigRelativePath } from "../paths.js";
import type { LockManagedConfigEntry } from "./lock.js";

export const OPENCODE_CONFIG_DIAGNOSTIC_CODES = [
  "OPENCODE_CONFIG_INVALID_UTF8",
  "OPENCODE_CONFIG_INVALID_JSONC",
  "OPENCODE_CONFIG_ROOT_NOT_OBJECT",
  "OPENCODE_CONFIG_PLUGINS_NOT_ARRAY",
  "OPENCODE_CONFIG_PLUGIN_ENTRY_INVALID",
  "OPENCODE_CONFIG_PLUGIN_DUPLICATE",
  "OPENCODE_CONFIG_PLUGIN_UNOWNED_CONFLICT",
  "OPENCODE_CONFIG_PLUGIN_OBJECT_CONFLICT",
] as const;

export type OpenCodeConfigDiagnosticCode =
  (typeof OPENCODE_CONFIG_DIAGNOSTIC_CODES)[number];

export interface OpenCodePluginObjectEntry {
  readonly package: string;
  readonly options?: Readonly<Record<string, unknown>>;
}

export type OpenCodePluginEntry = string | OpenCodePluginObjectEntry;

export interface ClassifiedPluginEntry {
  /** Zero-based position in the parsed `plugins` array. */
  index: number;
  /** Validated entry shape; unrelated fields are preserved as supplied. */
  value: OpenCodePluginEntry;
  /** Project-root-relative target when this entry resolves inside the root. */
  resolvedPath: string | null;
  /** True when this entry targets the local Dōgent plugin directory. */
  targetsLocalPlugin: boolean;
  /** True only for the exact string entry proven owned by a valid lock record. */
  managed: boolean;
  /** 1-based source line of the entry in the config document. */
  line: number | null;
}

export type PluginRegistrationStatus =
  | "unregistered"
  | "managed"
  | "managed-drift"
  | "managed-missing"
  | "user-owned-conflict"
  | "object-conflict"
  | "duplicate";

export interface PluginRegistrationClassification {
  status: PluginRegistrationStatus;
  /** Indexes of all valid entries targeting the local Dōgent plugin path. */
  matchingIndexes: readonly number[];
  /** Exact config-relative value recorded in the lock, when one exists. */
  lockValue: string | null;
}

export interface OpenCodeConfigClassification {
  pluginsPresent: boolean;
  entries: readonly ClassifiedPluginEntry[];
  registration: PluginRegistrationClassification;
}

export interface OpenCodeConfigClassifyOptions {
  /** Project-relative selected config path; defaults to `opencode.jsonc`. */
  path?: string | null;
  /** Project-relative local Dōgent plugin directory. */
  localPluginPath?: string;
  /** Validated lock records; records for other config paths are ignored. */
  managedConfigEntries?: readonly LockManagedConfigEntry[];
}

export interface OpenCodeConfigClassifyResult {
  /** Present when the document shape is valid, even for ownership conflicts. */
  classification: OpenCodeConfigClassification | null;
  /** Deterministic canonical order (spec §9.1). */
  diagnostics: Diagnostic[];
}

const DEFAULT_CONFIG_PATH = "opencode.jsonc";
const DEFAULT_LOCAL_PLUGIN_PATH = ".opencode/dogent/plugin";
const PARSE_OPTIONS = {
  allowTrailingComma: true,
  disallowComments: false,
} as const;
const ALLOWED_OBJECT_KEYS = new Set(["package", "options"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasOwn(record: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function lineAt(text: string, offset: number): number {
  let line = 1;
  const limit = Math.min(offset, text.length);
  for (let index = 0; index < limit; index += 1) {
    if (text.charCodeAt(index) === 0x0a) line += 1;
  }
  return line;
}

function diagnostic(
  code: OpenCodeConfigDiagnosticCode,
  message: string,
  remediation: string,
  path: string,
  line: number | null,
): Diagnostic {
  return {
    code,
    category: "configuration",
    severity: "error",
    message,
    remediation,
    path,
    line,
  };
}

function findProperty(
  root: Node,
  key: string,
): { property: Node; value: Node | undefined } | null {
  if (root.type !== "object") return null;
  for (const property of root.children ?? []) {
    const keyNode = property.children?.[0];
    if (keyNode?.value === key) {
      return { property, value: property.children?.[1] };
    }
  }
  return null;
}

function entryLine(
  pluginsNode: Node | undefined,
  index: number,
  text: string,
): number | null {
  const child = pluginsNode?.children?.[index];
  return child === undefined ? null : lineAt(text, child.offset);
}

function validateEntry(
  value: unknown,
): OpenCodePluginEntry | null {
  if (typeof value === "string") {
    return value.trim().length === 0 ? null : value;
  }
  if (!isPlainObject(value)) return null;
  for (const key of Object.keys(value)) {
    if (!ALLOWED_OBJECT_KEYS.has(key)) return null;
  }
  if (!hasOwn(value, "package")) return null;
  const pkg = value.package;
  if (typeof pkg !== "string" || pkg.trim().length === 0) return null;
  if (hasOwn(value, "options") && !isPlainObject(value.options)) return null;
  if (hasOwn(value, "options")) {
    return {
      package: pkg,
      options: value.options as Readonly<Record<string, unknown>>,
    };
  }
  return { package: pkg };
}

function decodeSource(
  input: string | Uint8Array,
  configPath: string,
): { ok: true; text: string } | { ok: false; diagnostic: Diagnostic } {
  if (typeof input === "string") return { ok: true, text: input };
  try {
    return {
      ok: true,
      text: new TextDecoder("utf-8", { fatal: true }).decode(input),
    };
  } catch {
    return {
      ok: false,
      diagnostic: diagnostic(
        "OPENCODE_CONFIG_INVALID_UTF8",
        "OpenCode config is not valid UTF-8.",
        "Re-encode the OpenCode config file as UTF-8.",
        configPath,
        null,
      ),
    };
  }
}

/**
 * Classifies the shape of an OpenCode config document and the ownership of
 * Dōgent's local plugin registration without modifying the document.
 *
 * The classifier is pure: it parses JSONC from the supplied text, resolves
 * config-relative plugin paths with the shared path helpers and compares the
 * result with validated lock records supplied by the caller.
 */
export function classifyOpenCodeConfig(
  input: string | Uint8Array,
  options: OpenCodeConfigClassifyOptions = {},
): OpenCodeConfigClassifyResult {
  const rawPath = options.path ?? DEFAULT_CONFIG_PATH;
  const normalizedConfig = normalizeProjectPath(rawPath, {
    path: rawPath,
    category: "configuration",
  });
  if (!normalizedConfig.ok) {
    return {
      classification: null,
      diagnostics: sortDiagnostics(normalizedConfig.diagnostics),
    };
  }
  const configPath = normalizedConfig.path;

  const rawLocalPluginPath =
    options.localPluginPath ?? DEFAULT_LOCAL_PLUGIN_PATH;
  const normalizedLocalPlugin = normalizeProjectPath(rawLocalPluginPath, {
    path: configPath,
    category: "configuration",
  });
  if (!normalizedLocalPlugin.ok) {
    return {
      classification: null,
      diagnostics: sortDiagnostics(normalizedLocalPlugin.diagnostics),
    };
  }
  const localPluginPath = normalizedLocalPlugin.path;

  const decoded = decodeSource(input, configPath);
  if (!decoded.ok) {
    return {
      classification: null,
      diagnostics: [decoded.diagnostic],
    };
  }
  const text = decoded.text;

  const parseErrors: ParseError[] = [];
  const root = parseTree(text, parseErrors, PARSE_OPTIONS);
  const diagnostics: Diagnostic[] = parseErrors.map((error) =>
    diagnostic(
      "OPENCODE_CONFIG_INVALID_JSONC",
      `invalid JSONC: ${printParseErrorCode(error.error)}`,
      "Fix the JSONC syntax; comments are allowed but tokens must be valid.",
      configPath,
      lineAt(text, error.offset),
    ),
  );
  if (parseErrors.length > 0 || root === undefined) {
    return {
      classification: null,
      diagnostics: sortDiagnostics(diagnostics),
    };
  }
  if (root.type !== "object") {
    diagnostics.push(
      diagnostic(
        "OPENCODE_CONFIG_ROOT_NOT_OBJECT",
        `document root must be a JSON object, found ${root.type}`,
        "Use a JSON object as the OpenCode config root.",
        configPath,
        lineAt(text, root.offset),
      ),
    );
    return {
      classification: null,
      diagnostics: sortDiagnostics(diagnostics),
    };
  }

  const document = getNodeValue(root) as Record<string, unknown>;
  const pluginsPresent = hasOwn(document, "plugins");
  let rawPlugins: unknown = undefined;
  let pluginsNode: Node | undefined;
  if (pluginsPresent) {
    const found = findProperty(root, "plugins");
    pluginsNode = found?.value;
    rawPlugins = document.plugins;
    if (!Array.isArray(rawPlugins)) {
      diagnostics.push(
        diagnostic(
          "OPENCODE_CONFIG_PLUGINS_NOT_ARRAY",
          "'plugins' must be absent or an array.",
          "Set 'plugins' to an array or remove it; objects and scalar values are not coerced.",
          configPath,
          found?.property.offset === undefined
            ? null
            : lineAt(text, found.property.offset),
        ),
      );
      return {
        classification: null,
        diagnostics: sortDiagnostics(diagnostics),
      };
    }
  }

  const entries: ClassifiedPluginEntry[] = [];
  const structuralDiagnostics: Diagnostic[] = [];
  const rawEntries = Array.isArray(rawPlugins) ? rawPlugins : [];
  for (let index = 0; index < rawEntries.length; index += 1) {
    const line = entryLine(pluginsNode, index, text);
    const value = validateEntry(rawEntries[index]);
    if (value === null) {
      structuralDiagnostics.push(
        diagnostic(
          "OPENCODE_CONFIG_PLUGIN_ENTRY_INVALID",
          `plugins[${index}] is not a valid plugin entry.`,
          "Use a non-empty string or an object with a non-empty 'package' string and an optional 'options' object.",
          configPath,
          line,
        ),
      );
      continue;
    }
    const specifier = typeof value === "string" ? value : value.package;
    const resolved = resolveConfigRelativePath(configPath, specifier, {
      path: configPath,
      category: "configuration",
    });
    const resolvedPath = resolved.ok ? resolved.path : null;
    entries.push({
      index,
      value,
      resolvedPath,
      targetsLocalPlugin: resolvedPath === localPluginPath,
      managed: false,
      line,
    });
  }

  if (structuralDiagnostics.length > 0) {
    return {
      classification: null,
      diagnostics: sortDiagnostics([...diagnostics, ...structuralDiagnostics]),
    };
  }

  const lockRecord = (options.managedConfigEntries ?? []).find((record) => {
    if (record.kind !== "plugin-registration") return false;
    const normalized = normalizeProjectPath(record.path);
    return normalized.ok && normalized.path === configPath;
  });
  const lockValue = lockRecord?.value ?? null;

  const matchingIndexes = entries
    .filter((entry) => entry.targetsLocalPlugin)
    .map((entry) => entry.index);
  const matchingEntries = entries.filter((entry) => entry.targetsLocalPlugin);

  let status: PluginRegistrationStatus;
  if (matchingEntries.length > 1) {
    status = "duplicate";
    diagnostics.push(
      diagnostic(
        "OPENCODE_CONFIG_PLUGIN_DUPLICATE",
        "Multiple OpenCode plugin entries target the local Dōgent plugin path.",
        "Keep exactly one Dōgent plugin registration and remove duplicate entries.",
        configPath,
        matchingEntries[0]?.line ?? null,
      ),
    );
  } else if (matchingEntries.length === 1) {
    const entry = matchingEntries[0] as (typeof matchingEntries)[number];
    if (typeof entry.value !== "string") {
      status = "object-conflict";
      diagnostics.push(
        diagnostic(
          "OPENCODE_CONFIG_PLUGIN_OBJECT_CONFLICT",
          "An object plugin entry targets the local Dōgent plugin path.",
          "Remove the object entry; Dōgent registers only its exact local path string entry.",
          configPath,
          entry.line,
        ),
      );
    } else if (lockValue === null) {
      status = "user-owned-conflict";
      diagnostics.push(
        diagnostic(
          "OPENCODE_CONFIG_PLUGIN_UNOWNED_CONFLICT",
          "A pre-existing plugin entry targets the local Dōgent plugin path without lock ownership.",
          "Remove the untracked entry or establish a valid managed installation; do not adopt it.",
          configPath,
          entry.line,
        ),
      );
    } else if (entry.value === lockValue) {
      status = "managed";
      entry.managed = true;
    } else {
      status = "managed-drift";
    }
  } else {
    status = lockValue === null ? "unregistered" : "managed-missing";
  }

  return {
    classification: {
      pluginsPresent,
      entries,
      registration: {
        status,
        matchingIndexes,
        lockValue,
      },
    },
    diagnostics: sortDiagnostics(diagnostics),
  };
}
