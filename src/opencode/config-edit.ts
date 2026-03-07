import {
  applyEdits,
  modify,
  parseTree,
  type FormattingOptions,
  type JSONPath,
  type ParseError,
} from "jsonc-parser";
import type { Diagnostic } from "../core/diagnostics.js";
import { sortDiagnostics } from "../core/diagnostics.js";
import { normalizeProjectPath } from "../core/paths.js";
import type { LockManagedConfigEntry } from "../core/parsers/lock.js";
import {
  classifyOpenCodeConfig,
  type OpenCodeConfigClassification,
} from "../core/parsers/opencode-config.js";
import { computePluginRegistrationValue } from "./plugin-wiring.js";

export const OPENCODE_CONFIG_CANDIDATES = [
  "opencode.json",
  "opencode.jsonc",
  ".opencode/opencode.json",
  ".opencode/opencode.jsonc",
] as const;

export const OPENCODE_CONFIG_DISCOVERY_DIAGNOSTIC_CODES = [
  "OPENCODE_CONFIG_MULTIPLE_CANDIDATES",
  "OPENCODE_CONFIG_OVERRIDE_NOT_EXISTING",
] as const;

export type OpenCodeConfigDiscoveryDiagnosticCode =
  (typeof OPENCODE_CONFIG_DISCOVERY_DIAGNOSTIC_CODES)[number];

export const OPENCODE_CONFIG_EDIT_DIAGNOSTIC_CODES = [
  "OPENCODE_CONFIG_EDIT_MANAGED_MISSING",
  "OPENCODE_CONFIG_EDIT_MANAGED_DRIFT",
  "OPENCODE_CONFIG_EDIT_MANAGED_VALUE_MISMATCH",
  "OPENCODE_CONFIG_EDIT_NOT_OWNED",
  "OPENCODE_CONFIG_EDIT_FAILED",
] as const;

export type OpenCodeConfigEditDiagnosticCode =
  (typeof OPENCODE_CONFIG_EDIT_DIAGNOSTIC_CODES)[number];

export type OpenCodeConfigEditOperation = "ensure" | "update" | "restore";

export interface OpenCodeConfigDiscoveryOptions {
  /** Pure existence probe for project-relative paths. */
  exists: (projectRelativePath: string) => boolean;
  /** Optional `--opencode-config` override. */
  explicitPath?: string | null;
}

export interface OpenCodeConfigSelection {
  configPath: string;
  exists: boolean;
  explicit: boolean;
}

export interface OpenCodeConfigDiscoveryResult {
  selection: OpenCodeConfigSelection | null;
  diagnostics: Diagnostic[];
}

export interface EditOpenCodeConfigOptions {
  /** Project-relative selected config path. */
  path: string;
  /** Project-relative local Dōgent plugin directory. */
  localPluginPath?: string;
  /** Validated lock records; records for other config paths are ignored. */
  managedConfigEntries?: readonly LockManagedConfigEntry[];
  operation: OpenCodeConfigEditOperation;
}

export interface EditOpenCodeConfigResult {
  /** Edited JSONC text, or `null` when the edit was refused. */
  text: string | null;
  changed: boolean;
  /** Classification of the input document before the edit. */
  classification: OpenCodeConfigClassification | null;
  diagnostics: Diagnostic[];
}

const PARSE_OPTIONS = {
  allowTrailingComma: true,
  disallowComments: false,
} as const;

function diagnostic(
  code: string,
  message: string,
  remediation: string,
  path: string | null,
  line: number | null = null,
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

/**
 * Selects the OpenCode config path from the four supported locations or an
 * explicit project-relative override. Filesystem access is delegated to the
 * supplied existence probe.
 */
export function discoverOpenCodeConfig(
  options: OpenCodeConfigDiscoveryOptions,
): OpenCodeConfigDiscoveryResult {
  const existing = OPENCODE_CONFIG_CANDIDATES.filter((candidate) =>
    options.exists(candidate),
  );

  const explicit = options.explicitPath;
  if (explicit !== null && explicit !== undefined) {
    const normalized = normalizeProjectPath(explicit, {
      path: explicit === "" ? null : explicit,
      category: "configuration",
    });
    if (!normalized.ok) {
      return {
        selection: null,
        diagnostics: sortDiagnostics(normalized.diagnostics),
      };
    }

    if (
      existing.length > 0 &&
      !(existing as readonly string[]).includes(normalized.path)
    ) {
      return {
        selection: null,
        diagnostics: [
          diagnostic(
            "OPENCODE_CONFIG_OVERRIDE_NOT_EXISTING",
            `Explicit OpenCode config path '${normalized.path}' does not match any existing candidate (${existing.join(", ")}).`,
            "Select one of the existing candidates; do not create a second config beside an existing candidate.",
            normalized.path,
          ),
        ],
      };
    }

    return {
      selection: {
        configPath: normalized.path,
        exists: options.exists(normalized.path),
        explicit: true,
      },
      diagnostics: [],
    };
  }

  if (existing.length === 0) {
    return {
      selection: {
        configPath: "opencode.jsonc",
        exists: false,
        explicit: false,
      },
      diagnostics: [],
    };
  }

  if (existing.length === 1) {
    const configPath = existing[0] as (typeof OPENCODE_CONFIG_CANDIDATES)[number];
    return {
      selection: { configPath, exists: true, explicit: false },
      diagnostics: [],
    };
  }

  return {
    selection: null,
    diagnostics: [
      diagnostic(
        "OPENCODE_CONFIG_MULTIPLE_CANDIDATES",
        `Multiple OpenCode config candidates exist: ${existing.join(", ")}.`,
        "Pass --opencode-config selecting one of the existing candidates.",
        null,
      ),
    ],
  };
}

function detectFormattingOptions(text: string): FormattingOptions {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const match = /^[ \t]+/m.exec(text);
  const indent = match?.[0] ?? "  ";
  if (indent.startsWith("\t")) {
    return { tabSize: 1, insertSpaces: false, eol };
  }
  return {
    tabSize: indent.length > 0 ? indent.length : 2,
    insertSpaces: true,
    eol,
  };
}

function applyJsoncEdit(
  text: string,
  path: JSONPath,
  value: unknown,
  options: FormattingOptions,
): string | null {
  const edits = modify(text, path, value, { formattingOptions: options });
  const updated = applyEdits(text, edits);
  const parseErrors: ParseError[] = [];
  const root = parseTree(updated, parseErrors, PARSE_OPTIONS);
  if (parseErrors.length > 0 || root === undefined || root.type !== "object") {
    return null;
  }
  return updated;
}

function removeJsoncArrayEntry(
  text: string,
  index: number,
  options: FormattingOptions,
): string | null {
  const edits = modify(text, ["plugins", index], undefined, {
    formattingOptions: options,
  });
  const updated = applyEdits(text, edits);
  const parseErrors: ParseError[] = [];
  const root = parseTree(updated, parseErrors, PARSE_OPTIONS);
  if (parseErrors.length > 0 || root === undefined || root.type !== "object") {
    return null;
  }
  return updated;
}

function decodeSource(source: string | Uint8Array): string | null {
  if (typeof source === "string") return source;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(source);
  } catch {
    return null;
  }
}

function findEntry(
  classification: OpenCodeConfigClassification,
  index: number,
) {
  return classification.entries.find((entry) => entry.index === index);
}

function editFailure(
  classification: OpenCodeConfigClassification | null,
  code: string,
  message: string,
  remediation: string,
  path: string,
): EditOpenCodeConfigResult {
  return {
    text: null,
    changed: false,
    classification,
    diagnostics: [diagnostic(code, message, remediation, path)],
  };
}

/**
 * Adds (for `init` / `ensure`) or updates (for clean `sync` / `update`) the
 * single local Dōgent plugin registration in an OpenCode JSONC config while
 * preserving comments, unrelated entries and unrelated bytes.
 */
export function editOpenCodeConfigPluginRegistration(
  source: string | Uint8Array,
  options: EditOpenCodeConfigOptions,
): EditOpenCodeConfigResult {
  const text = decodeSource(source);
  if (text === null) {
    const classified = classifyOpenCodeConfig(source, {
      path: options.path,
      localPluginPath: options.localPluginPath,
      managedConfigEntries: options.managedConfigEntries,
    });
    return {
      text: null,
      changed: false,
      classification: null,
      diagnostics: sortDiagnostics(classified.diagnostics),
    };
  }

  const classified = classifyOpenCodeConfig(text, {
    path: options.path,
    localPluginPath: options.localPluginPath,
    managedConfigEntries: options.managedConfigEntries,
  });
  if (classified.classification === null) {
    return {
      text: null,
      changed: false,
      classification: null,
      diagnostics: sortDiagnostics(classified.diagnostics),
    };
  }
  const classification = classified.classification;
  if (options.operation === "restore") {
    if (classified.diagnostics.length > 0 && classification === null) {
      return {
        text: null,
        changed: false,
        classification: null,
        diagnostics: sortDiagnostics(classified.diagnostics),
      };
    }
    const lockValue = classification.registration.lockValue;
    if (lockValue === null) {
      return editFailure(
        classification,
        "OPENCODE_CONFIG_EDIT_NOT_OWNED",
        "No lock-proven OpenCode plugin registration can be restored.",
        "Restore the lock entry or run init on a clean project.",
        options.path,
      );
    }
    const formatting = detectFormattingOptions(text);
    let updated = text;
    const matching = [...classification.registration.matchingIndexes].sort(
      (a, b) => b - a,
    );
    for (const index of matching) {
      const removed = removeJsoncArrayEntry(updated, index, formatting);
      if (removed === null) {
        return editFailure(
          classification,
          "OPENCODE_CONFIG_EDIT_FAILED",
          "Could not remove a conflicting plugin registration during restore.",
          "Check the JSONC structure and retry; the original document was not modified.",
          options.path,
        );
      }
      updated = removed;
    }
    const restored = classification.pluginsPresent
      ? applyJsoncEdit(updated, ["plugins", -1], lockValue, formatting)
      : applyJsoncEdit(updated, ["plugins"], [lockValue], formatting);
    if (restored === null) {
      return editFailure(
        classification,
        "OPENCODE_CONFIG_EDIT_FAILED",
        "Could not restore the lock-proven plugin registration.",
        "Check the JSONC structure and retry; the original document was not modified.",
        options.path,
      );
    }
    const verified = classifyOpenCodeConfig(restored, {
      path: options.path,
      localPluginPath: options.localPluginPath,
      managedConfigEntries: options.managedConfigEntries,
    });
    if (
      verified.classification === null ||
      verified.diagnostics.length > 0 ||
      verified.classification.registration.status !== "managed"
    ) {
      return editFailure(
        classification,
        "OPENCODE_CONFIG_EDIT_FAILED",
        "Restored OpenCode config does not contain the single managed plugin registration.",
        "Check the JSONC structure and retry; the original document was not modified.",
        options.path,
      );
    }
    return {
      text: restored,
      changed: restored !== text,
      classification,
      diagnostics: [],
    };
  }
  if (classified.diagnostics.length > 0) {
    return {
      text: null,
      changed: false,
      classification,
      diagnostics: sortDiagnostics(classified.diagnostics),
    };
  }

  const computed = computePluginRegistrationValue(options.path, {
    localPluginPath: options.localPluginPath,
  });
  if (!computed.ok) {
    return {
      text: null,
      changed: false,
      classification,
      diagnostics: sortDiagnostics(computed.diagnostics),
    };
  }
  const expected = computed.value;
  const status = classification.registration.status;
  const matchingIndex = classification.registration.matchingIndexes[0];
  const formatting = detectFormattingOptions(text);

  if (options.operation === "ensure") {
    if (status === "unregistered") {
      const updated = classification.pluginsPresent
        ? applyJsoncEdit(
            text,
            ["plugins", -1],
            expected,
            formatting,
          )
        : applyJsoncEdit(text, ["plugins"], [expected], formatting);
      if (updated === null) {
        return editFailure(
          classification,
          "OPENCODE_CONFIG_EDIT_FAILED",
          "Could not apply a comment-preserving plugin registration edit.",
          "Check the JSONC structure and retry; the original document was not modified.",
          options.path,
        );
      }
      return {
        text: updated,
        changed: true,
        classification,
        diagnostics: [],
      };
    }
    if (status === "managed") {
      const entry =
        matchingIndex === undefined
          ? undefined
          : findEntry(classification, matchingIndex);
      if (entry?.value === expected) {
        return {
          text,
          changed: false,
          classification,
          diagnostics: [],
        };
      }
      return editFailure(
        classification,
        "OPENCODE_CONFIG_EDIT_MANAGED_VALUE_MISMATCH",
        "Managed plugin registration differs from the expected config-relative path.",
        "Run sync to update the lock-proven registration; init does not rewrite it.",
        options.path,
      );
    }
    if (status === "managed-drift") {
      return editFailure(
        classification,
        "OPENCODE_CONFIG_EDIT_MANAGED_DRIFT",
        "Managed plugin registration was modified locally.",
        "Restore the exact lock-recorded entry or run sync --force after confirmation.",
        options.path,
      );
    }
    if (status === "managed-missing") {
      return editFailure(
        classification,
        "OPENCODE_CONFIG_EDIT_MANAGED_MISSING",
        "The lock records a managed plugin registration that is missing from the config.",
        "Restore the managed registration or run sync --force after confirmation.",
        options.path,
      );
    }
  } else {
    if (status === "managed") {
      const entry =
        matchingIndex === undefined
          ? undefined
          : findEntry(classification, matchingIndex);
      if (entry?.value === expected) {
        return {
          text,
          changed: false,
          classification,
          diagnostics: [],
        };
      }
      if (entry === undefined) {
        return editFailure(
          classification,
          "OPENCODE_CONFIG_EDIT_FAILED",
          "Could not locate the managed plugin registration to update.",
          "Re-run check and repair the registration state.",
          options.path,
        );
      }
      const updated = applyJsoncEdit(
        text,
        ["plugins", entry.index],
        expected,
        formatting,
      );
      if (updated === null) {
        return editFailure(
          classification,
          "OPENCODE_CONFIG_EDIT_FAILED",
          "Could not apply a comment-preserving plugin registration edit.",
          "Check the JSONC structure and retry; the original document was not modified.",
          options.path,
        );
      }
      return {
        text: updated,
        changed: true,
        classification,
        diagnostics: [],
      };
    }
    if (status === "unregistered") {
      return editFailure(
        classification,
        "OPENCODE_CONFIG_EDIT_NOT_OWNED",
        "No managed plugin registration exists to update.",
        "Use ensure during init or add the managed registration through init.",
        options.path,
      );
    }
    if (status === "managed-drift") {
      return editFailure(
        classification,
        "OPENCODE_CONFIG_EDIT_MANAGED_DRIFT",
        "Managed plugin registration was modified locally.",
        "Restore the exact lock-recorded entry or run sync --force after confirmation.",
        options.path,
      );
    }
    if (status === "managed-missing") {
      return editFailure(
        classification,
        "OPENCODE_CONFIG_EDIT_MANAGED_MISSING",
        "The lock records a managed plugin registration that is missing from the config.",
        "Restore the managed registration or run sync --force after confirmation.",
        options.path,
      );
    }
  }

  return editFailure(
    classification,
    "OPENCODE_CONFIG_EDIT_FAILED",
    "Plugin registration cannot be edited in the current ownership state.",
    "Resolve the reported plugin registration conflict first.",
    options.path,
  );
}
