export const SHELL_SAFETY_RULE_IDS = [
  "SHELL_DISK_FORMAT",
  "SHELL_RAW_DEVICE_WRITE",
] as const;

export type ShellSafetyRuleId = (typeof SHELL_SAFETY_RULE_IDS)[number];

export const SHELL_SAFETY_CATEGORY = "shell-safety" as const;

export interface ShellSafetyDenyDecision {
  effect: "deny";
  ruleId: ShellSafetyRuleId;
  category: typeof SHELL_SAFETY_CATEGORY;
  message: string;
}

const DISK_FORMAT_PATTERN = /^mkfs(?:\.[a-z0-9]+)?\s+[^\n]*["']?\/dev\//;
const DD_PREFIX_PATTERN = /^dd\s/;
const DD_DEVICE_PATTERN = /\sof=["']?\/dev\/([^\s"']*)/g;

const EXEMPT_STREAM_DEVICES = new Set([
  "null",
  "zero",
  "full",
  "random",
  "urandom",
  "stdin",
  "stdout",
  "stderr",
  "tty",
]);

const RULE_MESSAGES: Record<ShellSafetyRuleId, string> = {
  SHELL_DISK_FORMAT:
    "dogent: shell command is denied by Shell Command Safety (SHELL_DISK_FORMAT)",
  SHELL_RAW_DEVICE_WRITE:
    "dogent: shell command is denied by Shell Command Safety (SHELL_RAW_DEVICE_WRITE)",
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isRawDeviceWrite(resource: string): boolean {
  const newline = resource.indexOf("\n");
  const line = newline === -1 ? resource : resource.slice(0, newline);
  if (!DD_PREFIX_PATTERN.test(line)) return false;

  const pattern = new RegExp(DD_DEVICE_PATTERN.source, "g");
  for (let match = pattern.exec(line); match !== null; match = pattern.exec(line)) {
    const device = match[1] ?? "";
    if (!EXEMPT_STREAM_DEVICES.has(device)) return true;
  }
  return false;
}

/**
 * Classifies one shell resource against the fixed §12.6 hard-deny rules.
 * Matching is case-sensitive and anchored at the start of the resource, with
 * no shell parsing, path normalization or I/O.
 */
export function classifyShellSafetyResource(
  resource: unknown,
): ShellSafetyRuleId | undefined {
  if (typeof resource !== "string") return undefined;
  if (DISK_FORMAT_PATTERN.test(resource)) return "SHELL_DISK_FORMAT";
  if (isRawDeviceWrite(resource)) return "SHELL_RAW_DEVICE_WRITE";
  return undefined;
}

/**
 * Evaluates a permission event for the literal `shell` action. It returns a
 * constant-message deny decision when any resource matches and `undefined`
 * otherwise, leaving base permissions authoritative. Inputs are never mutated
 * and unexpected internal failures produce no decision.
 */
export function evaluateShellSafety(
  event: unknown,
): ShellSafetyDenyDecision | undefined {
  try {
    if (!isRecord(event) || event.action !== "shell") return undefined;
    const resources = event.resources;
    if (!Array.isArray(resources)) return undefined;

    for (const resource of resources) {
      const ruleId = classifyShellSafetyResource(resource);
      if (ruleId !== undefined) {
        return {
          effect: "deny",
          ruleId,
          category: SHELL_SAFETY_CATEGORY,
          message: RULE_MESSAGES[ruleId],
        };
      }
    }
    return undefined;
  } catch {
    return undefined;
  }
}
