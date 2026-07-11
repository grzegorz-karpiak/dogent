import type { Diagnostic } from "../diagnostics.js";
import { sortDiagnostics } from "../diagnostics.js";
import { normalizeProjectPath } from "../paths.js";
import { parseStrictJson } from "../strict-json.js";
import {
  DOGENT_SKILL_PREFIX,
  type ProjectSkillSupportingFile,
  validateSkillDocument,
  validateSkillSupportingFiles,
} from "./project-skills.js";

export const SKILL_PACK_MANIFEST_FILE = "dogent-pack.json";
export const SKILL_PACK_MANIFEST_VERSION = 1;
export const SKILL_PACK_RESERVED_IDS = ["dogent", "core"] as const;

export const SKILL_PACK_DIAGNOSTIC_CODES = [
  "SKILL_PACK_MANIFEST_KEY_MISSING",
  "SKILL_PACK_MANIFEST_KEY_UNKNOWN",
  "SKILL_PACK_MANIFEST_VERSION_INVALID",
  "SKILL_PACK_ID_INVALID",
  "SKILL_PACK_ID_RESERVED",
  "SKILL_PACK_VERSION_INVALID",
  "SKILL_PACK_SKILLS_INVALID",
  "SKILL_PACK_SKILL_DECLARATION_INVALID",
  "SKILL_PACK_SKILL_NAME_INVALID",
  "SKILL_PACK_SKILL_NAME_DUPLICATE",
  "SKILL_PACK_SKILL_PATH_INVALID",
  "SKILL_PACK_SKILL_PATH_DUPLICATE",
  "SKILL_PACK_INSTALLED_ID_INVALID",
  "SKILL_PACK_INSTALLED_ID_RESERVED",
  "SKILL_PACK_FRONTMATTER_INVALID",
  "SKILL_PACK_NAME_MISMATCH",
  "SKILL_PACK_PATH_ESCAPE",
] as const;

export type SkillPackDiagnosticCode =
  (typeof SKILL_PACK_DIAGNOSTIC_CODES)[number];

const PACK_ID_PATTERN = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const SKILL_NAME_PATTERN = PACK_ID_PATTERN;
const INSTALLED_ID_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const MAX_INSTALLED_SKILL_ID_LENGTH = 64;
const SEMVER_2_PATTERN =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;

const MANIFEST_KEYS = ["manifestVersion", "id", "version", "skills"] as const;
const MANIFEST_KEY_SET = new Set<string>(MANIFEST_KEYS);
const SKILL_DECLARATION_KEYS = ["name", "path"] as const;
const SKILL_DECLARATION_KEY_SET = new Set<string>(SKILL_DECLARATION_KEYS);

export interface SkillPackManifestSkill {
  name: string;
  path: string;
}

export interface ParsedSkillPackManifest {
  manifestVersion: 1;
  id: string;
  version: string;
  skills: readonly SkillPackManifestSkill[];
}

export interface SkillPackManifestOptions {
  /** Pack-relative path attached to diagnostics; defaults to `dogent-pack.json`. */
  path?: string | null;
}

export interface SkillPackManifestResult {
  /** Present only when the manifest passed all validation. */
  manifest: ParsedSkillPackManifest | null;
  /** Deterministic canonical order (spec §9.1). */
  diagnostics: Diagnostic[];
}

export interface SkillPackSkillInput {
  packId: string;
  skillName: string;
  /** Exact `SKILL.md` source text; never rewritten. */
  content: string;
  /** Pack-relative `SKILL.md` path; defaults to the installed path. */
  path?: string | null;
  supportingFiles?: readonly (string | ProjectSkillSupportingFile)[];
}

export interface ParsedSkillPackSkill {
  /** Installed ID: `<pack-id>-<skill-name>`. */
  id: string;
  packId: string;
  skillName: string;
  path: string;
  name: string;
  description: string;
  /** Validated YAML metadata; the source bytes remain untouched. */
  frontmatter: Readonly<Record<string, unknown>>;
  /** Exact original `SKILL.md` bytes as provided. */
  source: string;
  supportingFiles: readonly string[];
}

export interface SkillPackSkillResult {
  /** Present only when the skill passed all validation. */
  skill: ParsedSkillPackSkill | null;
  /** Deterministic canonical order (spec §9.1). */
  diagnostics: Diagnostic[];
}

function packDiagnostic(
  code: SkillPackDiagnosticCode,
  message: string,
  remediation: string,
  path: string | null,
  line: number | null = null,
): Diagnostic {
  return {
    code,
    category: "project-skills",
    severity: "error",
    message,
    remediation,
    path,
    line,
  };
}

export function isValidSkillPackId(id: string): boolean {
  return typeof id === "string" && PACK_ID_PATTERN.test(id);
}

export function isValidSkillPackSkillName(name: string): boolean {
  return typeof name === "string" && SKILL_NAME_PATTERN.test(name);
}

export function isReservedSkillPackId(id: string): boolean {
  return (SKILL_PACK_RESERVED_IDS as readonly string[]).includes(id);
}

export function skillPackInstalledSkillId(
  packId: string,
  skillName: string,
): string {
  return `${packId}-${skillName}`;
}

export function isValidInstalledSkillId(id: string): boolean {
  return (
    typeof id === "string" &&
    id.length >= 1 &&
    id.length <= MAX_INSTALLED_SKILL_ID_LENGTH &&
    INSTALLED_ID_PATTERN.test(id)
  );
}

export function isReservedInstalledSkillId(id: string): boolean {
  return typeof id === "string" && id.startsWith(DOGENT_SKILL_PREFIX);
}

export function isValidSkillPackVersion(version: string): boolean {
  return typeof version === "string" && SEMVER_2_PATTERN.test(version);
}

export function isValidSkillPackSkillPath(path: string): boolean {
  if (typeof path !== "string" || !path.endsWith("/SKILL.md")) return false;
  const normalized = normalizeProjectPath(path);
  return normalized.ok && normalized.path === path;
}

function hasOwn(record: Record<string, unknown>, key: string): boolean {
  return Object.hasOwn(record, key);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseSkillPackManifest(
  input: string | Uint8Array,
  options: SkillPackManifestOptions = {},
): SkillPackManifestResult {
  const path = options.path ?? SKILL_PACK_MANIFEST_FILE;
  const strict = parseStrictJson(input, { path, category: "project-skills" });
  if (!strict.ok) {
    return { manifest: null, diagnostics: strict.diagnostics };
  }

  const root = strict.value;
  const diagnostics: Diagnostic[] = [];

  for (const key of MANIFEST_KEYS) {
    if (!hasOwn(root, key)) {
      diagnostics.push(
        packDiagnostic(
          "SKILL_PACK_MANIFEST_KEY_MISSING",
          `manifest is missing required key '${key}'.`,
          `Add '${key}' to ${SKILL_PACK_MANIFEST_FILE}.`,
          path,
        ),
      );
    }
  }
  for (const key of Object.keys(root)) {
    if (!MANIFEST_KEY_SET.has(key)) {
      diagnostics.push(
        packDiagnostic(
          "SKILL_PACK_MANIFEST_KEY_UNKNOWN",
          `manifest contains unknown key '${key}'.`,
          `Remove '${key}'; only manifestVersion, id, version and skills are allowed.`,
          path,
        ),
      );
    }
  }

  if (hasOwn(root, "manifestVersion")) {
    const manifestVersion = root.manifestVersion;
    if (
      typeof manifestVersion !== "number" ||
      !Number.isInteger(manifestVersion) ||
      manifestVersion !== SKILL_PACK_MANIFEST_VERSION
    ) {
      diagnostics.push(
        packDiagnostic(
          "SKILL_PACK_MANIFEST_VERSION_INVALID",
          "manifestVersion must be the integer 1.",
          "Set 'manifestVersion' to 1.",
          path,
        ),
      );
    }
  }

  let packId: string | null = null;
  let packIdUsable = false;
  if (hasOwn(root, "id")) {
    const id = root.id;
    if (typeof id !== "string" || !isValidSkillPackId(id)) {
      diagnostics.push(
        packDiagnostic(
          "SKILL_PACK_ID_INVALID",
          "pack ID must match the portable pack ID grammar.",
          "Use lowercase letters/digits separated by single hyphens, starting with a letter.",
          path,
        ),
      );
    } else if (isReservedSkillPackId(id)) {
      diagnostics.push(
        packDiagnostic(
          "SKILL_PACK_ID_RESERVED",
          `pack ID '${id}' is reserved.`,
          "Choose a pack ID other than 'dogent' or 'core'.",
          path,
        ),
      );
    } else {
      packId = id;
      packIdUsable = true;
    }
  }

  let version: string | null = null;
  if (hasOwn(root, "version")) {
    const value = root.version;
    if (typeof value !== "string" || !isValidSkillPackVersion(value)) {
      diagnostics.push(
        packDiagnostic(
          "SKILL_PACK_VERSION_INVALID",
          "version must be a SemVer 2.0.0 string.",
          "Use MAJOR.MINOR.PATCH with optional pre-release or build metadata and no leading zeros.",
          path,
        ),
      );
    } else {
      version = value;
    }
  }

  const skills: SkillPackManifestSkill[] = [];
  if (hasOwn(root, "skills")) {
    const rawSkills = root.skills;
    if (!Array.isArray(rawSkills) || rawSkills.length === 0) {
      diagnostics.push(
        packDiagnostic(
          "SKILL_PACK_SKILLS_INVALID",
          "skills must be a non-empty array of { name, path } declarations.",
          "Declare at least one skill with a portable name and a relative '.../SKILL.md' path.",
          path,
        ),
      );
    } else {
      const seenNames = new Set<string>();
      const seenPaths = new Set<string>();
      const checkedInstalledIds = new Set<string>();

      rawSkills.forEach((entry, index) => {
        const label = `skills[${index}]`;
        if (!isPlainRecord(entry)) {
          diagnostics.push(
            packDiagnostic(
              "SKILL_PACK_SKILL_DECLARATION_INVALID",
              `${label} must be an object with only 'name' and 'path'.`,
              "Replace it with an object containing exactly 'name' and 'path'.",
              path,
            ),
          );
          return;
        }

        let declarationValid = true;
        for (const key of SKILL_DECLARATION_KEYS) {
          if (!hasOwn(entry, key)) {
            declarationValid = false;
            diagnostics.push(
              packDiagnostic(
                "SKILL_PACK_SKILL_DECLARATION_INVALID",
                `${label} is missing required key '${key}'.`,
                `Add '${key}' to the skill declaration.`,
                path,
              ),
            );
          }
        }
        for (const key of Object.keys(entry)) {
          if (!SKILL_DECLARATION_KEY_SET.has(key)) {
            declarationValid = false;
            diagnostics.push(
              packDiagnostic(
                "SKILL_PACK_SKILL_DECLARATION_INVALID",
                `${label} contains unknown key '${key}'.`,
                `Remove '${key}'; a skill declaration allows only 'name' and 'path'.`,
                path,
              ),
            );
          }
        }

        let skillName: string | null = null;
        if (hasOwn(entry, "name")) {
          const rawName = entry.name;
          if (typeof rawName !== "string" || !isValidSkillPackSkillName(rawName)) {
            declarationValid = false;
            diagnostics.push(
              packDiagnostic(
                "SKILL_PACK_SKILL_NAME_INVALID",
                `${label}.name must match the portable skill name grammar.`,
                "Use lowercase letters/digits separated by single hyphens, starting with a letter.",
                path,
              ),
            );
          } else if (seenNames.has(rawName)) {
            declarationValid = false;
            diagnostics.push(
              packDiagnostic(
                "SKILL_PACK_SKILL_NAME_DUPLICATE",
                `duplicate skill name '${rawName}' at ${label}.`,
                "Give every declared skill a unique name.",
                path,
              ),
            );
          } else {
            seenNames.add(rawName);
            skillName = rawName;
          }
        }

        let skillPath: string | null = null;
        if (hasOwn(entry, "path")) {
          const rawPath = entry.path;
          if (
            typeof rawPath !== "string" ||
            !isValidSkillPackSkillPath(rawPath)
          ) {
            declarationValid = false;
            diagnostics.push(
              packDiagnostic(
                "SKILL_PACK_SKILL_PATH_INVALID",
                `${label}.path must be a canonical relative POSIX path to a SKILL.md file below the pack root.`,
                "Use a relative path below the pack root that ends in '/SKILL.md' and contains no '.', '..', backslashes or NUL.",
                path,
              ),
            );
          } else if (seenPaths.has(rawPath)) {
            declarationValid = false;
            diagnostics.push(
              packDiagnostic(
                "SKILL_PACK_SKILL_PATH_DUPLICATE",
                `duplicate skill path '${rawPath}' at ${label}.`,
                "Point every skill declaration at a distinct SKILL.md file.",
                path,
              ),
            );
          } else {
            seenPaths.add(rawPath);
            skillPath = rawPath;
          }
        }

        if (packIdUsable && packId !== null && skillName !== null) {
          const installedId = skillPackInstalledSkillId(packId, skillName);
          if (!checkedInstalledIds.has(installedId)) {
            checkedInstalledIds.add(installedId);
            if (isReservedInstalledSkillId(installedId)) {
              declarationValid = false;
              diagnostics.push(
                packDiagnostic(
                  "SKILL_PACK_INSTALLED_ID_RESERVED",
                  `installed skill ID '${installedId}' at ${label} uses the reserved '${DOGENT_SKILL_PREFIX}*' namespace.`,
                  "Choose a pack ID and skill name whose installed ID does not start with 'dogent-'.",
                  path,
                ),
              );
            } else if (!isValidInstalledSkillId(installedId)) {
              declarationValid = false;
              diagnostics.push(
                packDiagnostic(
                  "SKILL_PACK_INSTALLED_ID_INVALID",
                  `installed skill ID '${installedId}' at ${label} must be at most 64 characters and match the portable kebab-case grammar.`,
                  "Shorten the pack ID or skill name so the installed ID is at most 64 characters.",
                  path,
                ),
              );
            }
          }
        }

        if (declarationValid && skillName !== null && skillPath !== null) {
          skills.push({ name: skillName, path: skillPath });
        }
      });
    }
  }

  if (
    diagnostics.length > 0 ||
    packId === null ||
    version === null ||
    skills.length === 0
  ) {
    return { manifest: null, diagnostics: sortDiagnostics(diagnostics) };
  }

  return {
    manifest: {
      manifestVersion: SKILL_PACK_MANIFEST_VERSION,
      id: packId,
      version,
      skills,
    },
    diagnostics: [],
  };
}

export function parseSkillPackSkill(
  input: SkillPackSkillInput,
): SkillPackSkillResult {
  const diagnostics: Diagnostic[] = [];
  const defaultPath = `.opencode/skills/${skillPackInstalledSkillId(input.packId, input.skillName)}/SKILL.md`;
  let identifiersValid = true;

  if (
    typeof input.packId !== "string" ||
    !isValidSkillPackId(input.packId)
  ) {
    identifiersValid = false;
    diagnostics.push(
      packDiagnostic(
        "SKILL_PACK_ID_INVALID",
        `pack ID '${String(input.packId)}' does not match the portable pack ID grammar.`,
        "Use lowercase letters/digits separated by single hyphens, starting with a letter.",
        defaultPath,
      ),
    );
  } else if (isReservedSkillPackId(input.packId)) {
    identifiersValid = false;
    diagnostics.push(
      packDiagnostic(
        "SKILL_PACK_ID_RESERVED",
        `pack ID '${input.packId}' is reserved.`,
        "Choose a pack ID other than 'dogent' or 'core'.",
        defaultPath,
      ),
    );
  }

  if (
    typeof input.skillName !== "string" ||
    !isValidSkillPackSkillName(input.skillName)
  ) {
    identifiersValid = false;
    diagnostics.push(
      packDiagnostic(
        "SKILL_PACK_SKILL_NAME_INVALID",
        `skill name '${String(input.skillName)}' does not match the portable skill name grammar.`,
        "Use lowercase letters/digits separated by single hyphens, starting with a letter.",
        defaultPath,
      ),
    );
  }

  if (!identifiersValid) {
    return { skill: null, diagnostics: sortDiagnostics(diagnostics) };
  }

  const installedId = skillPackInstalledSkillId(input.packId, input.skillName);
  if (isReservedInstalledSkillId(installedId)) {
    diagnostics.push(
      packDiagnostic(
        "SKILL_PACK_INSTALLED_ID_RESERVED",
        `installed skill ID '${installedId}' uses the reserved '${DOGENT_SKILL_PREFIX}*' namespace.`,
        "Choose a pack ID and skill name whose installed ID does not start with 'dogent-'.",
        defaultPath,
      ),
    );
    return { skill: null, diagnostics: sortDiagnostics(diagnostics) };
  }
  if (!isValidInstalledSkillId(installedId)) {
    diagnostics.push(
      packDiagnostic(
        "SKILL_PACK_INSTALLED_ID_INVALID",
        `installed skill ID '${installedId}' must be at most 64 characters and match the portable kebab-case grammar.`,
        "Shorten the pack ID or skill name so the installed ID is at most 64 characters.",
        defaultPath,
      ),
    );
    return { skill: null, diagnostics: sortDiagnostics(diagnostics) };
  }

  let path: string;
  if (input.path !== undefined && input.path !== null) {
    if (typeof input.path !== "string" || !isValidSkillPackSkillPath(input.path)) {
      diagnostics.push(
        packDiagnostic(
          "SKILL_PACK_SKILL_PATH_INVALID",
          "skill path must be a canonical relative POSIX path to a SKILL.md file below the pack root.",
          "Use a relative path below the pack root that ends in '/SKILL.md' and contains no '.', '..', backslashes or NUL.",
          null,
        ),
      );
      return { skill: null, diagnostics: sortDiagnostics(diagnostics) };
    }
    path = input.path;
  } else {
    path = defaultPath;
  }

  const directory = path.slice(0, -"/SKILL.md".length);
  const supporting = validateSkillSupportingFiles({
    directory,
    files: input.supportingFiles,
    escapeCode: "SKILL_PACK_PATH_ESCAPE",
    category: "project-skills",
    rootLabel: "pack root",
  });
  diagnostics.push(...supporting.diagnostics);

  const documentResult = validateSkillDocument({
    content: input.content,
    expectedName: installedId,
    path,
    category: "project-skills",
    frontmatterInvalidCode: "SKILL_PACK_FRONTMATTER_INVALID",
    nameMismatchCode: "SKILL_PACK_NAME_MISMATCH",
    nameSourceLabel: "installed pack skill ID",
  });
  diagnostics.push(...documentResult.diagnostics);

  if (diagnostics.length > 0 || documentResult.document === null) {
    return { skill: null, diagnostics: sortDiagnostics(diagnostics) };
  }

  const document = documentResult.document;
  return {
    skill: {
      id: installedId,
      packId: input.packId,
      skillName: input.skillName,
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
