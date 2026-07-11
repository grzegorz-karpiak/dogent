import type { Diagnostic, DiagnosticCategory } from "../diagnostics.js";
import { sortDiagnostics } from "../diagnostics.js";
import { normalizeProjectPath } from "../paths.js";
import { parseYamlFrontmatter } from "../yaml-frontmatter.js";

export const DOGENT_SKILL_PREFIX = "dogent-";

export const PROJECT_SKILLS_DIAGNOSTIC_CODES = [
  "PROJECT_SKILL_ID_INVALID",
  "PROJECT_SKILL_RESERVED_NAMESPACE",
  "PROJECT_SKILL_DUPLICATE_ID",
  "PROJECT_SKILL_MISSING_FILE",
  "PROJECT_SKILL_FRONTMATTER_INVALID",
  "PROJECT_SKILL_NAME_MISMATCH",
  "PROJECT_SKILL_PATH_ESCAPE",
] as const;

export type ProjectSkillsDiagnosticCode =
  (typeof PROJECT_SKILLS_DIAGNOSTIC_CODES)[number];

const PROJECT_SKILL_ID_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const MAX_PROJECT_SKILL_ID_LENGTH = 64;

export interface ProjectSkillSupportingFile {
  /** Path relative to the skill directory (POSIX separators). */
  path: string;
  /** Project-relative resolved path from the I/O adapter, when available. */
  resolvedPath?: string | null;
}

export interface ProjectSkillFileInput {
  id: string;
  /** Exact `SKILL.md` source text; never rewritten. */
  content: string;
  /** Project-relative document path attached to diagnostics. */
  path?: string | null;
  supportingFiles?: readonly (string | ProjectSkillSupportingFile)[];
}

export interface ParsedProjectSkill {
  id: string;
  path: string;
  name: string;
  description: string;
  /** Validated YAML metadata; the source bytes remain untouched. */
  frontmatter: Readonly<Record<string, unknown>>;
  /** Exact original `SKILL.md` bytes as provided. */
  source: string;
  supportingFiles: readonly string[];
}

export interface ProjectSkillParseResult {
  /** Present only when the file passed all validation. */
  skill: ParsedProjectSkill | null;
  /** Deterministic canonical order (spec §9.1). */
  diagnostics: Diagnostic[];
}

export interface ProjectSkillDirectoryEntry {
  /** Immediate child name under `.opencode/skills/`. */
  name: string;
  kind: "directory" | "file" | "symlink" | "other";
  /** Project-relative resolved path from the I/O adapter. */
  resolvedPath?: string | null;
  /** Exact `SKILL.md` source when the file exists; null/undefined when missing. */
  skillMd?: string | null;
  skillMdResolvedPath?: string | null;
  supportingFiles?: readonly (string | ProjectSkillSupportingFile)[];
}

export interface ProjectSkillsSnapshot {
  /** Direct children of `.opencode/skills/` as enumerated by the I/O adapter. */
  entries: readonly ProjectSkillDirectoryEntry[];
}

export interface ProjectSkillsValidationOptions {
  /** Official `dogent-*` IDs owned by the lock; excluded from project skills. */
  ownedOfficialIds?: readonly string[];
}

export interface ProjectSkillsValidationResult {
  skills: ParsedProjectSkill[];
  diagnostics: Diagnostic[];
}

function skillPath(id: string): string {
  return `.opencode/skills/${id}/SKILL.md`;
}

function skillDiagnostic(
  code: string,
  category: DiagnosticCategory,
  message: string,
  remediation: string,
  path: string | null,
  line: number | null = null,
): Diagnostic {
  return {
    code,
    category,
    severity: "error",
    message,
    remediation,
    path,
    line,
  };
}

function diagnostic(
  code: ProjectSkillsDiagnosticCode,
  message: string,
  remediation: string,
  path: string | null,
  line: number | null = null,
): Diagnostic {
  return skillDiagnostic(code, "project-skills", message, remediation, path, line);
}

export function isValidProjectSkillId(id: string): boolean {
  return (
    id.length >= 1 &&
    id.length <= MAX_PROJECT_SKILL_ID_LENGTH &&
    PROJECT_SKILL_ID_PATTERN.test(id)
  );
}

function resolveRegisteredPath(
  resolvedPath: string | null | undefined,
): string | null {
  if (resolvedPath === null || resolvedPath === undefined) return null;
  const normalized = normalizeProjectPath(resolvedPath);
  return normalized.ok ? normalized.path : null;
}

function escapesProjectRoot(resolvedPath: string | null | undefined): boolean {
  if (resolvedPath === null || resolvedPath === undefined) return false;
  return resolveRegisteredPath(resolvedPath) === null;
}

interface FrontmatterSlice {
  yaml: string;
  lines: readonly string[];
}

function extractFrontmatter(content: string): FrontmatterSlice | null {
  if (content.startsWith("\uFEFF")) return null;

  const lines: string[] = [];
  let start = 0;
  let lineIndex = 0;
  let closingStart = -1;
  let yamlStart = -1;
  let yamlEnd = -1;

  while (start <= content.length) {
    const lf = content.indexOf("\n", start);
    const end = lf === -1 ? content.length : lf;
    const contentEnd =
      end > start && content.charCodeAt(end - 1) === 0x0d ? end - 1 : end;
    const text = content.slice(start, contentEnd);

    if (lineIndex === 0) {
      if (text !== "---" || lf === -1) return null;
      yamlStart = lf + 1;
    } else if (text === "---") {
      closingStart = start;
      yamlEnd = start > 0 && content.charCodeAt(start - 1) === 0x0a
        ? start - 1
        : start;
      if (start > 0 && content.charCodeAt(start - 2) === 0x0d && yamlEnd === start - 1) {
        yamlEnd = start - 2;
      }
      lines.push(text);
      break;
    }
    lines.push(text);
    if (lf === -1) break;
    lineIndex += 1;
    start = lf + 1;
  }

  if (closingStart === -1 || yamlStart === -1) return null;
  if (yamlEnd < yamlStart) yamlEnd = yamlStart;
  return {
    yaml: content.slice(yamlStart, yamlEnd),
    lines: lines.slice(1, -1),
  };
}

function shiftLines(
  diagnostics: readonly Diagnostic[],
  offset: number,
): Diagnostic[] {
  return sortDiagnostics(
    diagnostics.map((item) =>
      item.line === null ? item : { ...item, line: item.line + offset },
    ),
  );
}

function findKeyLine(lines: readonly string[], key: string): number | null {
  const quoted = [`"${key}"`, `'${key}'`];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (line === undefined) continue;
    if (line.startsWith(`${key}:`) || quoted.some((name) => line.startsWith(`${name}:`))) {
      return index + 2;
    }
  }
  return null;
}

function normalizeSupportingFile(
  file: string | ProjectSkillSupportingFile,
): ProjectSkillSupportingFile {
  return typeof file === "string" ? { path: file } : file;
}

export interface SkillSupportingFilesOptions {
  /** Canonical root-relative skill directory used in diagnostic paths. */
  directory: string;
  files?: readonly (string | ProjectSkillSupportingFile)[];
  /** Diagnostic code for escaping or invalid supporting-file paths. */
  escapeCode: string;
  category: DiagnosticCategory;
  /** Human-readable root name used in messages, e.g. `project root`. */
  rootLabel: string;
}

export interface SkillSupportingFilesResult {
  files: string[];
  diagnostics: Diagnostic[];
}

export function validateSkillSupportingFiles(
  options: SkillSupportingFilesOptions,
): SkillSupportingFilesResult {
  const paths: string[] = [];
  const diagnostics: Diagnostic[] = [];
  const { directory, files, escapeCode, category, rootLabel } = options;
  if (files === undefined) return { files: paths, diagnostics };

  for (const raw of files) {
    const file = normalizeSupportingFile(raw);
    const normalized = normalizeProjectPath(file.path);
    if (!normalized.ok) {
      diagnostics.push(
        skillDiagnostic(
          escapeCode,
          category,
          `supporting file path '${file.path}' escapes the skill directory`,
          "Keep supporting files inside the skill directory using relative paths without '..'.",
          `${directory}/${file.path}`,
        ),
      );
      continue;
    }
    const fullPath = `${directory}/${normalized.path}`;
    if (normalized.path === "." || fullPath === directory) {
      diagnostics.push(
        skillDiagnostic(
          escapeCode,
          category,
          `supporting file path '${file.path}' must name a file below the skill directory`,
          "Reference a file inside the skill directory, for example 'references/notes.md'.",
          `${directory}/${normalized.path}`,
        ),
      );
      continue;
    }
    if (escapesProjectRoot(file.resolvedPath)) {
      diagnostics.push(
        skillDiagnostic(
          escapeCode,
          category,
          `supporting file '${file.path}' resolves outside the ${rootLabel}`,
          `Replace the symlink or path with one that stays inside the ${rootLabel}.`,
          fullPath,
        ),
      );
      continue;
    }
    paths.push(normalized.path);
  }
  return { files: paths, diagnostics };
}

function validateSupportingFiles(
  id: string,
  files: readonly (string | ProjectSkillSupportingFile)[] | undefined,
): SkillSupportingFilesResult {
  return validateSkillSupportingFiles({
    directory: `.opencode/skills/${id}`,
    files,
    escapeCode: "PROJECT_SKILL_PATH_ESCAPE",
    category: "project-skills",
    rootLabel: "project root",
  });
}

export interface SkillDocumentValidationOptions {
  content: string;
  expectedName: string;
  path: string;
  category: DiagnosticCategory;
  frontmatterInvalidCode: string;
  nameMismatchCode: string;
  /** Phrase inserted in the mismatch message, e.g. `path-derived skill ID`. */
  nameSourceLabel: string;
}

export interface ValidatedSkillDocument {
  name: string;
  description: string;
  frontmatter: Record<string, unknown>;
}

export interface SkillDocumentValidationResult {
  document: ValidatedSkillDocument | null;
  diagnostics: Diagnostic[];
}

export function validateSkillDocument(
  options: SkillDocumentValidationOptions,
): SkillDocumentValidationResult {
  const diagnostics: Diagnostic[] = [];
  const slice = extractFrontmatter(options.content);
  if (slice === null) {
    diagnostics.push(
      skillDiagnostic(
        options.frontmatterInvalidCode,
        options.category,
        "SKILL.md must start with a YAML frontmatter block delimited by '---' lines.",
        "Start the file with '---' at byte zero and close the frontmatter with '---'.",
        options.path,
      ),
    );
    return { document: null, diagnostics: sortDiagnostics(diagnostics) };
  }

  const yaml = parseYamlFrontmatter(slice.yaml, {
    path: options.path,
    category: options.category,
    requiredStringFields: ["name", "description"],
  });
  if (!yaml.ok) {
    return {
      document: null,
      diagnostics: sortDiagnostics(shiftLines(yaml.diagnostics, 1)),
    };
  }

  const name = yaml.value.name;
  const description = yaml.value.description;
  if (typeof name !== "string" || name !== options.expectedName) {
    diagnostics.push(
      skillDiagnostic(
        options.nameMismatchCode,
        options.category,
        `frontmatter name must equal the ${options.nameSourceLabel} '${options.expectedName}'.`,
        `Set frontmatter 'name' to '${options.expectedName}'.`,
        options.path,
        findKeyLine(slice.lines, "name"),
      ),
    );
  }

  if (diagnostics.length > 0 || typeof name !== "string" || typeof description !== "string") {
    return { document: null, diagnostics: sortDiagnostics(diagnostics) };
  }

  return {
    document: {
      name,
      description,
      frontmatter: Object.assign(Object.create(null), yaml.value) as Record<string, unknown>,
    },
    diagnostics: [],
  };
}

export function parseProjectSkill(
  input: ProjectSkillFileInput,
): ProjectSkillParseResult {
  const diagnostics: Diagnostic[] = [];
  const path = input.path ?? skillPath(input.id);

  if (input.id.startsWith(DOGENT_SKILL_PREFIX)) {
    diagnostics.push(
      diagnostic(
        "PROJECT_SKILL_RESERVED_NAMESPACE",
        `project skill ID '${input.id}' uses the reserved '${DOGENT_SKILL_PREFIX}*' namespace.`,
        "Rename the skill directory with a non-reserved project-specific ID.",
        path,
      ),
    );
    return { skill: null, diagnostics: sortDiagnostics(diagnostics) };
  }

  if (!isValidProjectSkillId(input.id)) {
    diagnostics.push(
      diagnostic(
        "PROJECT_SKILL_ID_INVALID",
        `project skill ID '${input.id}' does not match the portable kebab-case grammar.`,
        "Use 1-64 lowercase letters/digits separated by single hyphens.",
        path,
      ),
    );
    return { skill: null, diagnostics: sortDiagnostics(diagnostics) };
  }

  const supporting = validateSupportingFiles(input.id, input.supportingFiles);
  diagnostics.push(...supporting.diagnostics);

  const documentResult = validateSkillDocument({
    content: input.content,
    expectedName: input.id,
    path,
    category: "project-skills",
    frontmatterInvalidCode: "PROJECT_SKILL_FRONTMATTER_INVALID",
    nameMismatchCode: "PROJECT_SKILL_NAME_MISMATCH",
    nameSourceLabel: "path-derived skill ID",
  });
  diagnostics.push(...documentResult.diagnostics);

  if (diagnostics.length > 0 || documentResult.document === null) {
    return { skill: null, diagnostics: sortDiagnostics(diagnostics) };
  }

  const document = documentResult.document;
  return {
    skill: {
      id: input.id,
      path,
      name: document.name,
      description: document.description,
      frontmatter: document.frontmatter,
      source: input.content,
      supportingFiles: supporting.files,
    },
    diagnostics: [],
  };
}

export function validateProjectSkills(
  snapshot: ProjectSkillsSnapshot,
  options: ProjectSkillsValidationOptions = {},
): ProjectSkillsValidationResult {
  const diagnostics: Diagnostic[] = [];
  const skills: ParsedProjectSkill[] = [];
  const ownedOfficial = new Set(options.ownedOfficialIds ?? []);
  const seenNames = new Set<string>();

  for (const entry of snapshot.entries) {
    if (entry.kind !== "directory" && entry.kind !== "symlink") continue;
    const directory = `.opencode/skills/${entry.name}`;

    if (seenNames.has(entry.name)) {
      diagnostics.push(
        diagnostic(
          "PROJECT_SKILL_DUPLICATE_ID",
          `duplicate project skill ID '${entry.name}'.`,
          "Keep exactly one direct child directory for each project skill ID.",
          directory,
        ),
      );
      continue;
    }
    seenNames.add(entry.name);

    if (escapesProjectRoot(entry.resolvedPath)) {
      diagnostics.push(
        diagnostic(
          "PROJECT_SKILL_PATH_ESCAPE",
          `skill directory '${entry.name}' resolves outside the project root.`,
          "Remove the symlink or point it at a directory inside the project root.",
          directory,
        ),
      );
      continue;
    }

    if (entry.name.startsWith(DOGENT_SKILL_PREFIX)) {
      if (ownedOfficial.has(entry.name)) continue;
      diagnostics.push(
        diagnostic(
          "PROJECT_SKILL_RESERVED_NAMESPACE",
          `unowned '${entry.name}' uses the reserved '${DOGENT_SKILL_PREFIX}*' namespace.`,
          "Remove or rename the directory; official Dōgent skill IDs are owned by the lock.",
          directory,
        ),
      );
      continue;
    }

    if (!isValidProjectSkillId(entry.name)) {
      diagnostics.push(
        diagnostic(
          "PROJECT_SKILL_ID_INVALID",
          `project skill directory '${entry.name}' does not match the portable kebab-case grammar.`,
          "Rename the directory to 1-64 lowercase letters/digits separated by single hyphens.",
          directory,
        ),
      );
      continue;
    }

    if (typeof entry.skillMd !== "string") {
      diagnostics.push(
        diagnostic(
          "PROJECT_SKILL_MISSING_FILE",
          `project skill '${entry.name}' is missing SKILL.md.`,
          `Add ${directory}/SKILL.md with YAML frontmatter.`,
          `${directory}/SKILL.md`,
        ),
      );
      continue;
    }

    const entryDiagnostics: Diagnostic[] = [];
    if (escapesProjectRoot(entry.skillMdResolvedPath)) {
      entryDiagnostics.push(
        diagnostic(
          "PROJECT_SKILL_PATH_ESCAPE",
          `SKILL.md for '${entry.name}' resolves outside the project root.`,
          "Replace the symlink or path with one that stays inside the project root.",
          `${directory}/SKILL.md`,
        ),
      );
    }

    const parsed = parseProjectSkill({
      id: entry.name,
      content: entry.skillMd,
      path: `${directory}/SKILL.md`,
      supportingFiles: entry.supportingFiles,
    });
    entryDiagnostics.push(...parsed.diagnostics);
    if (entryDiagnostics.length === 0 && parsed.skill !== null) {
      skills.push(parsed.skill);
    } else {
      diagnostics.push(...entryDiagnostics);
    }
  }

  skills.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { skills, diagnostics: sortDiagnostics(diagnostics) };
}
