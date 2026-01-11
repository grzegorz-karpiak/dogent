import type { Diagnostic, DiagnosticCategory } from "./diagnostics.js";

export const PATH_DIAGNOSTIC_CODES = [
  "PATH_EMPTY",
  "PATH_NUL",
  "PATH_ABSOLUTE",
  "PATH_URL",
  "PATH_TRAVERSAL",
  "PATH_ESCAPE",
] as const;

export type PathDiagnosticCode = (typeof PATH_DIAGNOSTIC_CODES)[number];

export interface PathOptions {
  /** Project-relative document path attached to every diagnostic. */
  path?: string | null;
  /** Diagnostic category for path failures; defaults to `security`. */
  category?: DiagnosticCategory;
}

export type PathResult =
  | { ok: true; path: string }
  | { ok: false; diagnostics: Diagnostic[] };

const SEGMENT_SEPARATORS = /[\\/]+/;
const WINDOWS_DRIVE = /^[A-Za-z]:/;
const URL_SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:/;
const NUL = "\u0000";

function failure(
  code: PathDiagnosticCode,
  message: string,
  remediation: string,
  options: PathOptions,
): PathResult {
  return {
    ok: false,
    diagnostics: [
      {
        code,
        category: options.category ?? "security",
        severity: "error",
        message,
        remediation,
        path: options.path ?? null,
        line: null,
      },
    ],
  };
}

function segments(input: string): string[] {
  return input.split(SEGMENT_SEPARATORS);
}

function isAbsolute(input: string): boolean {
  return (
    input.startsWith("/") || input.startsWith("\\") || WINDOWS_DRIVE.test(input)
  );
}

function canonical(parts: readonly string[]): string {
  return parts.length === 0 ? "." : parts.join("/");
}

/**
 * Normalizes a project-root-relative path to canonical POSIX form.
 *
 * Backslashes are treated as separators so Windows-style traversal cannot slip
 * through validation; the output always uses `/`. Absolute paths, drive/UNC
 * prefixes, NUL characters and any `..` segment are rejected. The helper is
 * pure: it does not trim, case-fold, Unicode-normalize or resolve symlinks.
 */
export function normalizeProjectPath(
  input: string,
  options: PathOptions = {},
): PathResult {
  if (input.includes(NUL)) {
    return failure(
      "PATH_NUL",
      "Path contains a NUL character.",
      "Remove NUL characters from the path.",
      options,
    );
  }
  if (input.length === 0) {
    return failure(
      "PATH_EMPTY",
      "Path is empty.",
      "Provide a non-empty project-relative path.",
      options,
    );
  }
  if (isAbsolute(input)) {
    return failure(
      "PATH_ABSOLUTE",
      `Path '${input}' is absolute.`,
      "Use a project-root-relative path without a drive, UNC prefix or leading separator.",
      options,
    );
  }

  const parts: string[] = [];
  for (const segment of segments(input)) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      return failure(
        "PATH_TRAVERSAL",
        `Path '${input}' contains a '..' segment.`,
        "Remove '..' segments; use a normalized project-relative path.",
        options,
      );
    }
    parts.push(segment);
  }
  return { ok: true, path: canonical(parts) };
}

/**
 * Resolves the one path value that is relative to the selected OpenCode config
 * directory instead of the project root (`managedConfigEntries[].value`).
 *
 * `configPath` is a project-root-relative config file path. `value` may contain
 * `..`, but the resolved path must stay inside the project root; it is never
 * passed through the project-relative validator. Whether the result equals the
 * managed plugin directory is decided by the caller.
 */
export function resolveConfigRelativePath(
  configPath: string,
  value: string,
  options: PathOptions = {},
): PathResult {
  const config = normalizeProjectPath(configPath, options);
  if (!config.ok) return config;

  if (value.includes(NUL)) {
    return failure(
      "PATH_NUL",
      "Path value contains a NUL character.",
      "Remove NUL characters from the path value.",
      options,
    );
  }
  if (value.length === 0) {
    return failure(
      "PATH_EMPTY",
      "Path value is empty.",
      "Provide a non-empty config-relative path value.",
      options,
    );
  }
  if (isAbsolute(value)) {
    return failure(
      "PATH_ABSOLUTE",
      `Path value '${value}' is absolute.`,
      "Use a path relative to the directory containing the OpenCode config.",
      options,
    );
  }
  if (URL_SCHEME.test(value) || value.includes("://")) {
    return failure(
      "PATH_URL",
      `Path value '${value}' looks like a URL.`,
      "Use a filesystem path, not a URL.",
      options,
    );
  }

  const stack = config.path.split("/").slice(0, -1);
  for (const segment of segments(value)) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (stack.length === 0) {
        return failure(
          "PATH_ESCAPE",
          `Path value '${value}' escapes the project root from '${config.path}'.`,
          "Point the value at a path inside the project root.",
          options,
        );
      }
      stack.pop();
      continue;
    }
    stack.push(segment);
  }

  return { ok: true, path: canonical(stack) };
}

/**
 * True when `candidate` is `directory` itself or a descendant of it.
 *
 * Both inputs are project-relative paths and are normalized first; invalid
 * input returns false. Comparison is by whole segments (so `a/b` does not
 * contain `a/bc`) and case-sensitive: Windows case-insensitive comparison of
 * real paths belongs to the filesystem adapter.
 */
export function isPathWithin(directory: string, candidate: string): boolean {
  const dir = normalizeProjectPath(directory);
  const target = normalizeProjectPath(candidate);
  if (!dir.ok || !target.ok) return false;
  if (dir.path === ".") return true;
  return target.path === dir.path || target.path.startsWith(`${dir.path}/`);
}
