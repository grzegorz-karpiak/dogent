import { createHash } from "node:crypto";
import {
  lstatSync,
  readFileSync,
  readdirSync,
  rmdirSync,
  type Stats,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  CommandContext,
  CommandHandlerResult,
  CommandRegistration,
} from "../cli.js";
import { usageDiagnostic } from "../cli/response.js";
import {
  sortDiagnostics,
  type Diagnostic,
  type DiagnosticCategory,
  type DiagnosticSeverity,
} from "../core/diagnostics.js";
import { normalizeProjectPath } from "../core/paths.js";
import { parseBacklog } from "../core/parsers/backlog.js";
import type { ConfigTarget } from "../core/parsers/config.js";
import type {
  LockArtifact,
  LockArtifactKind,
  Lockfile,
  LockManagedBlock,
} from "../core/parsers/lock.js";
import { parseManagedBlock } from "../core/parsers/managed-block.js";
import {
  classifyOpenCodeConfig,
} from "../core/parsers/opencode-config.js";
import { parseRoadmap } from "../core/parsers/roadmap.js";
import { CANONICAL_EMPTY_APPROVALS } from "../core/serializers/approvals.js";
import { serializeLock } from "../core/serializers/lock.js";
import {
  readFileSafe,
  resolveContainedPath,
  resolveRoot,
  type FsResult,
} from "../io/fs-safe.js";
import {
  acquireCliLock,
  inspectCliLock,
  releaseCliLock,
  type CliLockHandle,
} from "../io/lock.js";
import {
  applyTransaction,
  inspectPendingTransactions,
  stageTransaction,
  type TransactionTarget,
} from "../io/transaction.js";
import {
  discoverOpenCodeConfig,
  editOpenCodeConfigPluginRegistration,
  OPENCODE_CONFIG_CANDIDATES,
} from "../opencode/config-edit.js";
import {
  computePluginRegistrationValue,
  DEFAULT_LOCAL_PLUGIN_PATH,
} from "../opencode/plugin-wiring.js";

const CONFIG_PATH = "dogent.config.json";
const LOCK_PATH = "dogent.lock.json";
const APPROVALS_PATH = ".dogent/approvals.json";
const ROADMAP_PATH = "docs/ROADMAP.md";
const BACKLOG_PATH = "docs/BACKLOG.md";
const PLAN_PATH = "docs/PLAN.md";
const AGENTS_PATH = "AGENTS.md";
const GITIGNORE_PATH = ".gitignore";
const DEFAULT_TIMEOUT_MS = 600000;

const TEMPLATE_AGENTS = "assets/templates/agents-md-block.md";
const TEMPLATE_GITIGNORE = "assets/templates/gitignore-block.txt";

const SKILL_IDS = [
  "dogent-roadmap",
  "dogent-backlog",
  "dogent-plan-task",
  "dogent-execute-plan",
  "dogent-clarify",
  "dogent-skill-authoring",
  "dogent-technical-docs",
  "dogent-mcp-server-dev",
  "dogent-browser-testing",
  "dogent-test-first",
  "dogent-debug-root-cause",
] as const;
const AGENT_IDS = ["dogent-planner", "dogent-executor"] as const;
const COMMAND_IDS = [
  "dogent-roadmap",
  "dogent-backlog",
  "dogent-plan",
  "dogent-execute",
  "dogent-clarify",
] as const;

interface ExpectedAsset {
  path: string;
  kind: LockArtifactKind;
  source: string;
}

const EXPECTED_OPENCODE_ASSETS: readonly ExpectedAsset[] = [
  ...SKILL_IDS.map((id) => ({
    path: `.opencode/skills/${id}/SKILL.md`,
    kind: "skill" as const,
    source: `assets/skills/${id}/SKILL.md`,
  })),
  ...AGENT_IDS.map((id) => ({
    path: `.opencode/agents/${id}.md`,
    kind: "agent" as const,
    source: `assets/agents/${id}.md`,
  })),
  ...COMMAND_IDS.map((id) => ({
    path: `.opencode/commands/${id}.md`,
    kind: "command" as const,
    source: `assets/commands/${id}.md`,
  })),
  {
    path: ".opencode/dogent/plugin/package.json",
    kind: "plugin-manifest",
    source: "assets/opencode-plugin/package.json",
  },
  {
    path: ".opencode/dogent/plugin/index.js",
    kind: "plugin-bundle",
    source: "dist/opencode-plugin/index.js",
  },
];

export interface PackageAsset {
  path: string;
  kind: LockArtifactKind;
  source: string;
  content: Uint8Array;
}

export interface PackageTemplates {
  agentsMd: string;
  gitignore: string;
}

export interface InitAssetProvider {
  loadTemplates(): FsResult<PackageTemplates>;
  loadOpenCodeAssets(): FsResult<readonly PackageAsset[]>;
}

export interface CreateInitCommandOptions {
  packageRoot?: string;
  packageVersion?: string;
  now?: () => number;
  assetProvider?: InitAssetProvider;
}

export interface InitNextAction {
  kind: "cli-command" | "slash-command" | "instruction";
  value: string;
  purpose: string;
}

export interface InitData {
  [key: string]: unknown;
  projectRoot: string;
  targets: string[];
  opencodeConfigPath: string | null;
  dryRun: boolean;
  created: string[];
  preserved: string[];
  conflicts: string[];
  nextActions: InitNextAction[];
}

interface ParsedInitArgs {
  targets?: ConfigTarget[];
  opencodeConfig?: string;
  workflowMode: "staged";
  yes: boolean;
  dryRun: boolean;
}

interface CleanPlan {
  data: InitData;
  diagnostics: Diagnostic[];
  writes: TransactionTarget[];
  readOnlyPaths: string[];
  targets: readonly ConfigTarget[];
  opencodeConfigPath: string | null;
}

function diagnostic(
  code: string,
  category: DiagnosticCategory,
  severity: DiagnosticSeverity,
  message: string,
  remediation: string,
  path: string | null = null,
  line: number | null = null,
): Diagnostic {
  return {
    code,
    category,
    severity,
    message,
    remediation,
    path,
    line,
  };
}

function sortUnique(paths: Iterable<string>): string[] {
  return [...new Set(paths)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function errorCode(error: unknown): string | null {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : null;
  }
  return null;
}

function isFailure<T>(result: FsResult<T>): result is { ok: false; diagnostics: Diagnostic[] } {
  return !result.ok;
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function canonicalTextHash(
  input: string | Uint8Array,
): { ok: true; sha256: string } | { ok: false } {
  let text: string;
  if (typeof input === "string") {
    text = input;
  } else {
    try {
      text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(input);
    } catch {
      return { ok: false };
    }
  }
  const normalized = text.replace(/\r\n/g, "\n");
  return { ok: true, sha256: sha256Hex(Buffer.from(normalized, "utf8")) };
}

function normalizeTemplate(
  input: Uint8Array,
): { ok: true; text: string; bytes: Buffer; hash: string } | { ok: false } {
  if (
    input.length >= 3 &&
    input[0] === 0xef &&
    input[1] === 0xbb &&
    input[2] === 0xbf
  ) {
    return { ok: false };
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(input);
  } catch {
    return { ok: false };
  }
  text = text.replace(/\r\n/g, "\n");
  if (text.length === 0) return { ok: false };
  if (!text.endsWith("\n")) text += "\n";
  const bytes = Buffer.from(text, "utf8");
  return { ok: true, text, bytes, hash: sha256Hex(bytes) };
}

function readUtf8File(path: string): Uint8Array | null {
  try {
    return readFileSync(path);
  } catch {
    return null;
  }
}

function packageRootFrom(startDirectory: string): string | null {
  let directory = startDirectory;
  for (let depth = 0; depth < 8; depth += 1) {
    const manifest = readUtf8File(join(directory, "package.json"));
    if (manifest !== null) {
      try {
        const parsed = JSON.parse(Buffer.from(manifest).toString("utf8")) as {
          name?: unknown;
        };
        if (parsed.name === "dogent") return directory;
      } catch {
        // Keep searching upward.
      }
    }
    const parent = dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  return null;
}

function readPackageVersion(packageRoot: string): string | null {
  const manifest = readUtf8File(join(packageRoot, "package.json"));
  if (manifest === null) return null;
  try {
    const parsed = JSON.parse(Buffer.from(manifest).toString("utf8")) as {
      name?: unknown;
      version?: unknown;
    };
    if (parsed.name !== "dogent" || typeof parsed.version !== "string" || parsed.version.length === 0) {
      return null;
    }
    return parsed.version;
  } catch {
    return null;
  }
}

function packageFailure(path: string, message: string): FsResult<never> {
  return {
    ok: false,
    diagnostics: [
      diagnostic(
        "INIT_PACKAGE_ASSET_ERROR",
        "managed-assets",
        "error",
        message,
        "Reinstall the package or restore its shipped assets; init does not invent missing package assets.",
        path,
      ),
    ],
  };
}

function createDefaultAssetProvider(
  packageRoot: string,
  packageVersion: string | null,
): InitAssetProvider {
  return {
    loadTemplates(): FsResult<PackageTemplates> {
      const agentsRaw = readUtf8File(join(packageRoot, TEMPLATE_AGENTS));
      if (agentsRaw === null) {
        return packageFailure(
          TEMPLATE_AGENTS,
          `Package template '${TEMPLATE_AGENTS}' is missing or unreadable.`,
        );
      }
      const gitignoreRaw = readUtf8File(join(packageRoot, TEMPLATE_GITIGNORE));
      if (gitignoreRaw === null) {
        return packageFailure(
          TEMPLATE_GITIGNORE,
          `Package template '${TEMPLATE_GITIGNORE}' is missing or unreadable.`,
        );
      }
      const agents = normalizeTemplate(new Uint8Array(agentsRaw));
      if (!agents.ok) {
        return packageFailure(
          TEMPLATE_AGENTS,
          `Package template '${TEMPLATE_AGENTS}' is not valid non-empty UTF-8 text.`,
        );
      }
      const gitignore = normalizeTemplate(new Uint8Array(gitignoreRaw));
      if (!gitignore.ok) {
        return packageFailure(
          TEMPLATE_GITIGNORE,
          `Package template '${TEMPLATE_GITIGNORE}' is not valid non-empty UTF-8 text.`,
        );
      }
      return {
        ok: true,
        value: { agentsMd: agents.text, gitignore: gitignore.text },
      };
    },
    loadOpenCodeAssets(): FsResult<readonly PackageAsset[]> {
      const assets: PackageAsset[] = [];
      for (const expected of EXPECTED_OPENCODE_ASSETS) {
        const raw = readUtf8File(join(packageRoot, expected.source));
        if (raw === null) {
          return packageFailure(
            expected.source,
            `Package asset '${expected.source}' is missing or unreadable.`,
          );
        }
        if (expected.kind === "plugin-manifest" && packageVersion !== null) {
          try {
            const parsed = JSON.parse(Buffer.from(raw).toString("utf8")) as {
              version?: unknown;
            };
            if (parsed.version !== packageVersion) {
              return packageFailure(
                expected.source,
                `Package plugin manifest version does not match root package version '${packageVersion}'.`,
              );
            }
          } catch {
            return packageFailure(
              expected.source,
              "Package plugin manifest is not valid JSON.",
            );
          }
        }
        assets.push({
          path: expected.path,
          kind: expected.kind,
          source: expected.source,
          content: new Uint8Array(raw),
        });
      }
      return { ok: true, value: assets };
    },
  };
}

function parseFlags(
  args: readonly string[],
): { ok: true; value: ParsedInitArgs } | { ok: false; diagnostics: Diagnostic[] } {
  let targets: ConfigTarget[] | undefined;
  let opencodeConfig: string | undefined;
  let workflowSeen = false;
  let targetsSeen = false;
  let configSeen = false;
  let yes = false;
  let dryRun = false;
  const diagnostics: Diagnostic[] = [];

  const fail = (code: string, message: string, remediation: string): void => {
    diagnostics.push(
      diagnostic(code, "usage", "error", message, remediation),
    );
  };

  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    if (token === "--json") continue;
    if (token === "--yes") {
      yes = true;
      continue;
    }
    if (token === "--dry-run") {
      dryRun = true;
      continue;
    }
    if (token === "--force") {
      fail(
        "INIT_FORCE_FORBIDDEN",
        "init has no --force mode.",
        "Use sync --force for lock-proven managed-artifact repair; init never overwrites existing files.",
      );
      continue;
    }
    if (token === "--targets" || token === "--opencode-config" || token === "--workflow") {
      const value = args[index + 1];
      if (value === undefined || value.startsWith("--")) {
        fail(
          "USAGE_MISSING_VALUE",
          `Flag '${token}' requires a value.`,
          `Pass '${token} <value>' or run dogent --help.`,
        );
        continue;
      }
      index += 1;
      if (token === "--targets") {
        if (targetsSeen) {
          fail("USAGE_INVALID_ARGUMENT", "Flag '--targets' may only be supplied once.", "Pass --targets once.");
          continue;
        }
        targetsSeen = true;
        const parts = value.split(",").map((part) => part.trim());
        if (
          parts.length === 0 ||
          parts.some((part) => part.length === 0) ||
          new Set(parts).size !== parts.length ||
          parts.some((part) => part !== "opencode" && part !== "agents-md")
        ) {
          fail(
            "INIT_TARGETS_INVALID",
            `Invalid --targets value '${value}'.`,
            "Use a non-empty unique subset of opencode,agents-md.",
          );
          continue;
        }
        targets = (["opencode", "agents-md"] as const).filter((target) =>
          parts.includes(target),
        );
      } else if (token === "--opencode-config") {
        if (configSeen) {
          fail("USAGE_INVALID_ARGUMENT", "Flag '--opencode-config' may only be supplied once.", "Pass --opencode-config once.");
          continue;
        }
        configSeen = true;
        opencodeConfig = value;
      } else {
        if (workflowSeen) {
          fail("USAGE_INVALID_ARGUMENT", "Flag '--workflow' may only be supplied once.", "Pass --workflow once.");
          continue;
        }
        workflowSeen = true;
        if (value !== "staged") {
          fail(
            "INIT_WORKFLOW_UNSUPPORTED",
            `Unsupported workflow mode '${value}'.`,
            "Only --workflow staged is supported in v1.",
          );
        }
      }
      continue;
    }
    if (token.startsWith("-")) {
      diagnostics.push(
        usageDiagnostic(
          "USAGE_UNKNOWN_FLAG",
          `Unknown flag '${token}'.`,
          "Run dogent --help to list supported flags.",
        ),
      );
      continue;
    }
    diagnostics.push(
      usageDiagnostic(
        "USAGE_INVALID_ARGUMENT",
        `Unexpected positional argument '${token}'.`,
        "Run dogent init with flags only.",
      ),
    );
  }

  const selectedTargets: ConfigTarget[] = targets ?? ["opencode", "agents-md"];
  if (opencodeConfig !== undefined && !selectedTargets.includes("opencode")) {
    fail(
      "INIT_OPENCODE_CONFIG_FLAG_FORBIDDEN",
      "--opencode-config is invalid when the opencode target is not selected.",
      "Remove --opencode-config or include opencode in --targets.",
    );
  }

  if (diagnostics.length > 0) {
    return { ok: false, diagnostics: sortDiagnostics(diagnostics) };
  }
  return {
    ok: true,
    value: {
      targets: selectedTargets,
      workflowMode: "staged",
      yes,
      dryRun,
      ...(opencodeConfig === undefined ? {} : { opencodeConfig }),
    },
  };
}

function nextActionsFor(targets: readonly ConfigTarget[]): InitNextAction[] {
  if (targets.includes("opencode")) {
    return [
      {
        kind: "cli-command",
        value: "npx --no-install dogent check",
        purpose: "Validate the installed workflow and managed assets.",
      },
      {
        kind: "cli-command",
        value: "npx --no-install dogent status",
        purpose: "Inspect the current workflow status and next actions.",
      },
      {
        kind: "slash-command",
        value: "/dogent-roadmap",
        purpose: "Review or refine docs/ROADMAP.md.",
      },
      {
        kind: "slash-command",
        value: "/dogent-backlog",
        purpose: "Review or populate the active stage backlog.",
      },
    ];
  }
  return [
    {
      kind: "instruction",
      value: "Ask the coding agent to review AGENTS.md and confirm the managed Dōgent guidance.",
      purpose: "Verify the tool-neutral working agreement.",
    },
    {
      kind: "instruction",
      value: "Ask the coding agent to create or refine docs/ROADMAP.md for the active stage.",
      purpose: "Define the active stage outcome and observable exit criteria.",
    },
    {
      kind: "instruction",
      value: "Ask the coding agent to populate docs/BACKLOG.md with ordered tasks.",
      purpose: "Queue independently plannable and verifiable tasks.",
    },
  ];
}

function emptyData(
  projectRoot: string,
  targets: readonly string[],
  opencodeConfigPath: string | null,
  dryRun: boolean,
): InitData {
  return {
    projectRoot,
    targets: [...targets],
    opencodeConfigPath,
    dryRun,
    created: [],
    preserved: [],
    conflicts: [],
    nextActions: nextActionsFor(targets as readonly ConfigTarget[]),
  };
}

type EntryInspection =
  | { ok: true; exists: false }
  | { ok: true; exists: true; info: Stats }
  | { ok: false; diagnostics: Diagnostic[] };

function inspectEntry(root: string, relativePath: string): EntryInspection {
  const resolved = resolveContainedPath(root, relativePath, { forWrite: true });
  if (!resolved.ok) return { ok: false, diagnostics: resolved.diagnostics };
  try {
    const info = lstatSync(resolved.value);
    return { ok: true, exists: true, info };
  } catch (error) {
    if (errorCode(error) === "ENOENT") return { ok: true, exists: false };
    return {
      ok: false,
      diagnostics: [
        diagnostic(
          "INIT_PATH_ERROR",
          "security",
          "error",
          `Cannot inspect '${relativePath}'.`,
          "Check filesystem permissions and retry.",
          relativePath,
        ),
      ],
    };
  }
}

function rawEntryExists(root: string, relativePath: string): boolean {
  const normalized = normalizeProjectPath(relativePath);
  if (!normalized.ok) return false;
  try {
    lstatSync(join(root, normalized.path));
    return true;
  } catch {
    return false;
  }
}

function readRegularFile(
  root: string,
  relativePath: string,
): { ok: true; exists: false; bytes: null } | { ok: true; exists: true; bytes: Buffer } | { ok: false; diagnostics: Diagnostic[] } {
  const inspected = inspectEntry(root, relativePath);
  if (!inspected.ok) return inspected;
  if (!inspected.exists) {
    return { ok: true, exists: false, bytes: null };
  }
  if (!inspected.info.isFile()) {
    return {
      ok: false,
      diagnostics: [
        diagnostic(
          "INIT_PATH_CONFLICT",
          "installation",
          "error",
          `Path '${relativePath}' exists but is not a regular file.`,
          "Preserve or remove the non-regular entry before running init.",
          relativePath,
        ),
      ],
    };
  }
  const read = readFileSafe(root, relativePath);
  if (!read.ok) return { ok: false, diagnostics: read.diagnostics };
  return { ok: true, exists: true, bytes: read.value };
}

function appendManagedBlock(existing: Buffer, block: Buffer): Buffer {
  if (existing.length === 0) return Buffer.from(block);
  const endsWithLf = existing[existing.length - 1] === 0x0a;
  const separator = endsWithLf ? Buffer.from("\n", "utf8") : Buffer.from("\n\n", "utf8");
  return Buffer.concat([existing, separator, block]);
}

function buildConfig(
  targets: readonly ConfigTarget[],
  opencodeConfigPath: string | null,
): string {
  const opencodeSelected = targets.includes("opencode");
  return `${JSON.stringify(
    {
      version: 1,
      workflow: {
        mode: "staged",
        gate: { enabled: opencodeSelected },
        verificationTimeoutMs: DEFAULT_TIMEOUT_MS,
      },
      agents: { targets: [...targets] },
      opencode: opencodeSelected
        ? { config: opencodeConfigPath as string }
        : {},
      skills: { preset: "curated" },
      guard: { enabled: false, auditLog: false },
    },
    null,
    2,
  )}\n`;
}

const ROADMAP_OUTCOME = "Describe the concrete user or product outcome.";
const ROADMAP_EXIT_CRITERION = "- An observable result that demonstrates the outcome.";

function defaultRoadmap(stageId: string, title: string): string {
  return `# Roadmap\n\n## ${stageId} — ${title}\nStatus: in-progress\nOutcome: ${ROADMAP_OUTCOME}\nExit criteria:\n${ROADMAP_EXIT_CRITERION}\n`;
}

function starterBacklog(stage: string): string {
  return `# Backlog\n\nStage: ${stage}\n\n`;
}

function validateProviderAssets(
  assets: readonly PackageAsset[],
): { ok: true; assets: readonly PackageAsset[] } | { ok: false; diagnostics: Diagnostic[] } {
  const diagnostics: Diagnostic[] = [];
  const expected = new Map(EXPECTED_OPENCODE_ASSETS.map((asset) => [asset.path, asset]));
  const seen = new Set<string>();
  if (assets.length !== EXPECTED_OPENCODE_ASSETS.length) {
    diagnostics.push(
      diagnostic(
        "INIT_PACKAGE_ASSET_ERROR",
        "managed-assets",
        "error",
        `Package asset set must contain exactly ${EXPECTED_OPENCODE_ASSETS.length} files, found ${assets.length}.`,
        "Restore the package's shipped OpenCode assets.",
        null,
      ),
    );
  }
  for (const asset of assets) {
    const wanted = expected.get(asset.path);
    if (wanted === undefined) {
      diagnostics.push(
        diagnostic(
          "INIT_PACKAGE_ASSET_ERROR",
          "managed-assets",
          "error",
          `Unexpected packaged OpenCode asset destination '${asset.path}'.`,
          "Restore the package's shipped OpenCode asset manifest.",
          asset.path,
        ),
      );
      continue;
    }
    if (seen.has(asset.path)) {
      diagnostics.push(
        diagnostic(
          "INIT_PACKAGE_ASSET_ERROR",
          "managed-assets",
          "error",
          `Duplicate packaged OpenCode asset destination '${asset.path}'.`,
          "Restore a unique package asset manifest.",
          asset.path,
        ),
      );
    }
    seen.add(asset.path);
    if (asset.kind !== wanted.kind || asset.source !== wanted.source) {
      diagnostics.push(
        diagnostic(
          "INIT_PACKAGE_ASSET_ERROR",
          "managed-assets",
          "error",
          `Packaged OpenCode asset '${asset.path}' has inconsistent kind or source metadata.`,
          "Restore the package's shipped OpenCode asset manifest.",
          asset.path,
        ),
      );
    }
    if (!canonicalTextHash(asset.content).ok) {
      diagnostics.push(
        diagnostic(
          "INIT_PACKAGE_ASSET_ERROR",
          "managed-assets",
          "error",
          `Packaged OpenCode asset '${asset.source}' is not valid UTF-8 text.`,
          "Restore the package's shipped OpenCode assets.",
          asset.source,
        ),
      );
    }
  }
  for (const wanted of EXPECTED_OPENCODE_ASSETS) {
    if (!seen.has(wanted.path)) {
      diagnostics.push(
        diagnostic(
          "INIT_PACKAGE_ASSET_ERROR",
          "managed-assets",
          "error",
          `Packaged OpenCode asset '${wanted.source}' is missing.`,
          "Restore the package's shipped OpenCode assets.",
          wanted.source,
        ),
      );
    }
  }
  if (diagnostics.length > 0) {
    return { ok: false, diagnostics: sortDiagnostics(diagnostics) };
  }
  return { ok: true, assets };
}

function preflightClean(
  root: string,
  args: ParsedInitArgs,
  targets: readonly ConfigTarget[],
  packageVersion: string,
  provider: InitAssetProvider,
  heldLock: CliLockHandle | null = null,
): CleanPlan {
  const diagnostics: Diagnostic[] = [];
  const conflicts = new Set<string>();
  const created = new Set<string>();
  const preserved = new Set<string>();
  const writes: TransactionTarget[] = [];
  const readOnlyPaths = new Set<string>();
  const opencodeSelected = targets.includes("opencode");
  const agentsSelected = targets.includes("agents-md");
  let opencodeConfigPath: string | null = null;

  const addConflict = (
    path: string,
    item: Diagnostic,
    extra?: Diagnostic,
  ): void => {
    conflicts.add(path);
    diagnostics.push(item);
    if (extra !== undefined) diagnostics.push(extra);
  };

  const addPathDiagnostics = (items: readonly Diagnostic[]): void => {
    for (const item of items) {
      diagnostics.push(item);
      if (item.path !== null) conflicts.add(item.path);
    }
  };

  // Permanent markers or partial Dōgent state make this a non-clean candidate.
  for (const marker of [CONFIG_PATH, LOCK_PATH]) {
    const inspected = inspectEntry(root, marker);
    if (!inspected.ok) {
      addPathDiagnostics(inspected.diagnostics);
    } else if (inspected.exists) {
      addConflict(
        marker,
        diagnostic(
          "INIT_PARTIAL_STATE",
          "installation",
          "error",
          `Dōgent state marker '${marker}' exists without a clean bootstrap state.`,
          "Run dogent doctor and restore or recover the existing installation; init will not reconstruct it.",
          marker,
        ),
      );
    }
  }
  for (const marker of [APPROVALS_PATH, ".dogent/transactions", ".dogent/cli.lock"]) {
    if (marker === ".dogent/cli.lock" && heldLock !== null) continue;
    const inspected = inspectEntry(root, marker);
    if (!inspected.ok) {
      addPathDiagnostics(inspected.diagnostics);
    } else if (inspected.exists) {
      addConflict(
        marker,
        diagnostic(
          "INIT_PARTIAL_STATE",
          "recovery",
          "error",
          `Partial Dōgent state '${marker}' is present; clean init refuses to overwrite it.`,
          "Inspect the state and run dogent recover or dogent doctor before initializing.",
          marker,
        ),
      );
    }
  }

  const templatesResult = provider.loadTemplates();
  let templates: PackageTemplates | null = null;
  if (!templatesResult.ok) {
    addPathDiagnostics(templatesResult.diagnostics);
  } else {
    templates = templatesResult.value;
  }
  let agentsBlock: Buffer | null = null;
  let agentsBlockHash: string | null = null;
  let gitignoreBlock: Buffer | null = null;
  let gitignoreBlockHash: string | null = null;
  if (templates !== null) {
    const agentsNormalized = normalizeTemplate(Buffer.from(templates.agentsMd, "utf8"));
    const gitignoreNormalized = normalizeTemplate(Buffer.from(templates.gitignore, "utf8"));
    if (!agentsNormalized.ok) {
      addPathDiagnostics([
        diagnostic(
          "INIT_PACKAGE_ASSET_ERROR",
          "managed-assets",
          "error",
          "AGENTS.md managed-block template is not valid non-empty UTF-8 text.",
          "Restore the package's shipped template assets.",
          TEMPLATE_AGENTS,
        ),
      ]);
    } else {
      agentsBlock = agentsNormalized.bytes;
      agentsBlockHash = agentsNormalized.hash;
    }
    if (!gitignoreNormalized.ok) {
      addPathDiagnostics([
        diagnostic(
          "INIT_PACKAGE_ASSET_ERROR",
          "managed-assets",
          "error",
          ".gitignore managed-block template is not valid non-empty UTF-8 text.",
          "Restore the package's shipped template assets.",
          TEMPLATE_GITIGNORE,
        ),
      ]);
    } else {
      gitignoreBlock = gitignoreNormalized.bytes;
      gitignoreBlockHash = gitignoreNormalized.hash;
    }
  }

  // .gitignore managed block is always inspected and tracked.
  if (gitignoreBlock !== null) {
    const existing = readRegularFile(root, GITIGNORE_PATH);
    if (!existing.ok) {
      for (const item of existing.diagnostics) addConflict(GITIGNORE_PATH, item);
    } else {
      if (existing.exists) {
        const parsed = parseManagedBlock(existing.bytes, { id: "dogent-gitignore" });
        if (parsed.diagnostics.length > 0) {
          for (const item of parsed.diagnostics) addConflict(GITIGNORE_PATH, item);
        } else if (parsed.block !== null) {
          addConflict(
            GITIGNORE_PATH,
            diagnostic(
              "INIT_UNOWNED_MANAGED_BLOCK",
              "managed-assets",
              "error",
              "A Dōgent managed block already exists in .gitignore without a valid lock proving ownership.",
              "Preserve the entry and remove it manually, or restore a valid installed project.",
              GITIGNORE_PATH,
            ),
          );
        } else {
          preserved.add(GITIGNORE_PATH);
          writes.push({
            path: GITIGNORE_PATH,
            content: appendManagedBlock(existing.bytes, gitignoreBlock),
          });
        }
      } else {
        created.add(GITIGNORE_PATH);
        writes.push({ path: GITIGNORE_PATH, content: gitignoreBlock });
      }
    }
  }

  // AGENTS.md is inspected only when the agents-md target is selected.
  if (agentsSelected && agentsBlock !== null) {
    const existing = readRegularFile(root, AGENTS_PATH);
    if (!existing.ok) {
      for (const item of existing.diagnostics) addConflict(AGENTS_PATH, item);
    } else {
      if (existing.exists) {
        const parsed = parseManagedBlock(existing.bytes, { id: "dogent" });
        if (parsed.diagnostics.length > 0) {
          for (const item of parsed.diagnostics) addConflict(AGENTS_PATH, item);
        } else if (parsed.block !== null) {
          addConflict(
            AGENTS_PATH,
            diagnostic(
              "INIT_UNOWNED_MANAGED_BLOCK",
              "managed-assets",
              "error",
              "A Dōgent managed block already exists in AGENTS.md without a valid lock proving ownership.",
              "Preserve the entry and remove it manually, or restore a valid installed project.",
              AGENTS_PATH,
            ),
          );
        } else if (existing.bytes.length === 0) {
          created.add(AGENTS_PATH);
          writes.push({ path: AGENTS_PATH, content: agentsBlock });
        } else {
          preserved.add(AGENTS_PATH);
          writes.push({
            path: AGENTS_PATH,
            content: appendManagedBlock(existing.bytes, agentsBlock),
          });
        }
      } else {
        created.add(AGENTS_PATH);
        writes.push({ path: AGENTS_PATH, content: agentsBlock });
      }
    }
  }

  // Workflow document starters.
  const roadmap = readRegularFile(root, ROADMAP_PATH);
  const backlog = readRegularFile(root, BACKLOG_PATH);
  const plan = readRegularFile(root, PLAN_PATH);
  for (const [path, result] of [
    [ROADMAP_PATH, roadmap],
    [BACKLOG_PATH, backlog],
    [PLAN_PATH, plan],
  ] as const) {
    if (!result.ok) {
      for (const item of result.diagnostics) addConflict(path, item);
    } else if (result.exists) {
      readOnlyPaths.add(path);
    }
  }
  if (roadmap.ok && backlog.ok && plan.ok) {
    const hasPlan = plan.exists;
    if (hasPlan && (!roadmap.exists || !backlog.exists)) {
      const missing = !roadmap.exists ? ROADMAP_PATH : BACKLOG_PATH;
      conflicts.add(missing);
      diagnostics.push(
        diagnostic(
          "INIT_PLAN_REQUIRES_STARTERS",
          "workflow",
          "error",
          "An active docs/PLAN.md exists while a workflow starter document is missing.",
          "Restore the missing workflow document manually; init will not synthesize a counterpart for a preserved PLAN.",
          PLAN_PATH,
        ),
      );
    } else if (!roadmap.exists && !backlog.exists) {
      writeStarter(created, writes, ROADMAP_PATH, defaultRoadmap("M1", "First milestone"));
      writeStarter(created, writes, BACKLOG_PATH, starterBacklog("M1"));
    } else if (roadmap.exists && !backlog.exists) {
      if (roadmap.bytes === null) {
        // Existence was established above; unreachable in practice.
      } else {
        const parsed = parseRoadmap(roadmap.bytes.toString("utf8"), { path: ROADMAP_PATH });
        if (parsed.roadmap === null || parsed.diagnostics.some((d) => d.severity === "error")) {
          diagnostics.push(...parsed.diagnostics);
          conflicts.add(ROADMAP_PATH);
        } else {
          const active = parsed.roadmap.stages.filter((stage) => stage.status === "in-progress");
          const allDone = parsed.roadmap.stages.every((stage) => stage.status === "done");
          let stage: string | null = null;
          if (active.length === 1) {
            stage = active[0].id;
          } else if (allDone) {
            stage = "complete";
          }
          if (stage === null) {
            conflicts.add(ROADMAP_PATH);
            diagnostics.push(
              diagnostic(
                "INIT_STARTER_STAGE_AMBIGUOUS",
                "workflow",
                "error",
                "ROADMAP has no unambiguous active or terminal stage for a new BACKLOG starter.",
                "Make exactly one stage in-progress or mark every stage done before running init.",
                ROADMAP_PATH,
              ),
            );
          } else {
            preserved.add(ROADMAP_PATH);
            writeStarter(created, writes, BACKLOG_PATH, starterBacklog(stage));
          }
        }
      }
    } else if (!roadmap.exists && backlog.exists) {
      if (backlog.bytes !== null) {
        const parsed = parseBacklog(backlog.bytes.toString("utf8"), { path: BACKLOG_PATH });
        if (parsed.backlog === null || parsed.diagnostics.some((d) => d.severity === "error")) {
          diagnostics.push(...parsed.diagnostics);
          conflicts.add(BACKLOG_PATH);
        } else if (parsed.backlog.stage === "complete") {
          conflicts.add(BACKLOG_PATH);
          diagnostics.push(
            diagnostic(
              "INIT_STARTER_TERMINAL_BACKLOG",
              "workflow",
              "error",
              "BACKLOG uses terminal 'Stage: complete', so a matching active ROADMAP cannot be created.",
              "Restore the terminal ROADMAP manually or reset the backlog state through the workflow.",
              BACKLOG_PATH,
            ),
          );
        } else if (!/^[A-Za-z][A-Za-z0-9_-]*$/.test(parsed.backlog.stage)) {
          conflicts.add(BACKLOG_PATH);
          diagnostics.push(
            diagnostic(
              "INIT_STARTER_STAGE_AMBIGUOUS",
              "workflow",
              "error",
              "BACKLOG Stage value is not an unambiguous stage ID.",
              "Set BACKLOG Stage: to a valid stage ID before running init.",
              BACKLOG_PATH,
            ),
          );
        } else {
          preserved.add(BACKLOG_PATH);
          writeStarter(
            created,
            writes,
            ROADMAP_PATH,
            defaultRoadmap(parsed.backlog.stage, "Active stage"),
          );
        }
      }
    } else {
      if (roadmap.exists) preserved.add(ROADMAP_PATH);
      if (backlog.exists) preserved.add(BACKLOG_PATH);
      if (plan.exists) preserved.add(PLAN_PATH);
    }
    if (roadmap.exists && roadmap.bytes !== null && roadmap.ok) {
      // readOnlyPaths already contains the path above.
    }
  }

  let artifacts: LockArtifact[] = [];
  let projectAssets: readonly PackageAsset[] = [];
  let managedBlocks: LockManagedBlock[] = [];
  let managedConfigEntry:
    | { path: string; kind: "plugin-registration"; value: string }
    | null = null;
  let opencodeConfigWrite: TransactionTarget | null = null;

  if (opencodeSelected) {
    const assetsResult = provider.loadOpenCodeAssets();
    if (!assetsResult.ok) {
      addPathDiagnostics(assetsResult.diagnostics);
    } else {
      const validated = validateProviderAssets(assetsResult.value);
      if (!validated.ok) {
        addPathDiagnostics(validated.diagnostics);
      } else {
        projectAssets = validated.assets;
      }
    }

    const discovered = discoverOpenCodeConfig({
      exists: (candidate) => rawEntryExists(root, candidate),
      explicitPath: args.opencodeConfig ?? null,
    });
    if (discovered.selection === null) {
      addPathDiagnostics(discovered.diagnostics);
      if (
        discovered.diagnostics.some(
          (item) => item.code === "OPENCODE_CONFIG_MULTIPLE_CANDIDATES",
        )
      ) {
        for (const candidate of OPENCODE_CONFIG_CANDIDATES) {
          if (rawEntryExists(root, candidate)) conflicts.add(candidate);
        }
      } else if (args.opencodeConfig !== undefined) {
        const normalized = normalizeProjectPath(args.opencodeConfig);
        if (normalized.ok) conflicts.add(normalized.path);
      }
    } else {
      opencodeConfigPath = discovered.selection.configPath;
      const registryValue = computePluginRegistrationValue(opencodeConfigPath, {
        localPluginPath: DEFAULT_LOCAL_PLUGIN_PATH,
      });
      if (!registryValue.ok) {
        addPathDiagnostics(registryValue.diagnostics);
        conflicts.add(opencodeConfigPath);
      } else {
        managedConfigEntry = {
          path: opencodeConfigPath,
          kind: "plugin-registration",
          value: registryValue.value,
        };
      }

      const existingConfig = readRegularFile(root, opencodeConfigPath);
      if (!existingConfig.ok) {
        for (const item of existingConfig.diagnostics) addConflict(opencodeConfigPath, item);
      } else {
        const sourceText = existingConfig.exists
          ? existingConfig.bytes
          : Buffer.from("{}\n", "utf8");
        const edited = editOpenCodeConfigPluginRegistration(sourceText, {
          path: opencodeConfigPath,
          localPluginPath: DEFAULT_LOCAL_PLUGIN_PATH,
          managedConfigEntries: [],
          operation: "ensure",
        });
        if (edited.diagnostics.length > 0 || edited.text === null) {
          for (const item of edited.diagnostics.length > 0 ? edited.diagnostics : [
            diagnostic(
              "OPENCODE_CONFIG_EDIT_FAILED",
              "configuration",
              "error",
              `Could not prepare OpenCode config '${opencodeConfigPath}'.`,
              "Fix the JSONC configuration or remove the conflicting plugin registration.",
              opencodeConfigPath,
            ),
          ]) {
            addConflict(opencodeConfigPath, item);
          }
        } else {
          if (existingConfig.exists) {
            preserved.add(opencodeConfigPath);
          } else {
            created.add(opencodeConfigPath);
          }
          opencodeConfigWrite = {
            path: opencodeConfigPath,
            content: edited.text,
          };
        }
      }
    }

    // Every managed .opencode target must be absent on clean bootstrap.
    for (const asset of EXPECTED_OPENCODE_ASSETS) {
      const inspected = inspectEntry(root, asset.path);
      if (!inspected.ok) {
        for (const item of inspected.diagnostics) addConflict(asset.path, item);
      } else if (inspected.exists) {
        addConflict(
          asset.path,
          diagnostic(
            "UNOWNED_NEW_ASSET_COLLISION",
            "managed-assets",
            "error",
            `Target managed path '${asset.path}' already exists without a valid Dōgent lock.`,
            "Preserve the existing entry and remove or relocate it before running init.",
            asset.path,
          ),
        );
      }
    }
    const pluginDirectory = inspectEntry(root, ".opencode/dogent/plugin");
    if (!pluginDirectory.ok) {
      for (const item of pluginDirectory.diagnostics) addConflict(".opencode/dogent/plugin", item);
    } else if (pluginDirectory.exists) {
      addConflict(
        ".opencode/dogent/plugin",
        diagnostic(
          "UNOWNED_NEW_ASSET_COLLISION",
          "managed-assets",
          "error",
          "Pre-existing .opencode/dogent/plugin content is an unowned plugin installation.",
          "Preserve the existing plugin directory and remove it or restore a valid installation before init.",
          ".opencode/dogent/plugin",
        ),
      );
    }

    const skillsDir = inspectEntry(root, ".opencode/skills");
    if (!skillsDir.ok) {
      for (const item of skillsDir.diagnostics) addConflict(".opencode/skills", item);
    } else if (skillsDir.exists) {
      if (!skillsDir.info.isDirectory()) {
        addConflict(
          ".opencode/skills",
          diagnostic(
            "INIT_PATH_CONFLICT",
            "installation",
            "error",
            "'.opencode/skills' exists but is not a directory.",
            "Preserve or remove the conflicting entry before init.",
            ".opencode/skills",
          ),
        );
      } else {
        const skillsAbs = resolveContainedPath(root, ".opencode/skills", {
          forWrite: true,
        });
        if (!skillsAbs.ok) {
          for (const item of skillsAbs.diagnostics) addConflict(".opencode/skills", item);
        } else {
          let entries: string[];
          try {
            entries = readdirSync(skillsAbs.value).sort();
          } catch {
            entries = [];
            addConflict(
              ".opencode/skills",
              diagnostic(
                "INIT_PATH_ERROR",
                "security",
                "error",
                "Cannot read '.opencode/skills'.",
                "Check filesystem permissions and retry.",
                ".opencode/skills",
              ),
            );
          }
          for (const name of entries) {
            const childPath = `.opencode/skills/${name}`;
            if (name.startsWith("dogent-")) {
              addConflict(
                childPath,
                diagnostic(
                  "RESERVED_DOGENT_SKILL_NAMESPACE_COLLISION",
                  "project-skills",
                  "error",
                  `Reserved Dōgent skill namespace entry '${childPath}' exists without lock ownership.`,
                  "Preserve the entry and remove or rename it before running init.",
                  childPath,
                ),
              );
            } else {
              preserved.add(childPath);
            }
          }
        }
      }
    }

    if (projectAssets.length > 0 && opencodeConfigPath !== null && managedConfigEntry !== null) {
      artifacts = projectAssets
        .map((asset) => {
          const hashed = canonicalTextHash(asset.content);
          return {
            path: asset.path,
            kind: asset.kind,
            sha256: hashed.ok ? hashed.sha256 : "",
            source: asset.source,
          };
        })
        .filter((artifact) => artifact.sha256.length === 64);
      writes.push(
        ...projectAssets.map((asset) => ({
          path: asset.path,
          content: asset.content,
        })),
      );
      for (const asset of projectAssets) created.add(asset.path);
      if (opencodeConfigWrite !== null) writes.push(opencodeConfigWrite);
    }
  }

  if (gitignoreBlockHash !== null) {
    managedBlocks.push({
      path: GITIGNORE_PATH,
      id: "dogent-gitignore",
      sha256: gitignoreBlockHash,
    });
  }
  if (agentsSelected && agentsBlockHash !== null) {
    managedBlocks.unshift({
      path: AGENTS_PATH,
      id: "dogent",
      sha256: agentsBlockHash,
    });
  }

  const hasErrors = diagnostics.some((item) => item.severity === "error");
  if (!hasErrors) {
    const configText = buildConfig(targets, opencodeConfigPath);
    const lockText = serializeLock({
      lockfileVersion: 1,
      packageVersion,
      configVersion: 1,
      targets,
      artifacts,
      managedBlocks,
      managedConfigEntries: managedConfigEntry === null ? [] : [managedConfigEntry],
      orphanedArtifacts: [],
    });
    writes.push(
      { path: CONFIG_PATH, content: configText },
      { path: LOCK_PATH, content: lockText },
      { path: APPROVALS_PATH, content: CANONICAL_EMPTY_APPROVALS },
    );
    created.add(CONFIG_PATH);
    created.add(LOCK_PATH);
    created.add(APPROVALS_PATH);
  }

  const data: InitData = {
    projectRoot: root,
    targets: [...targets],
    opencodeConfigPath,
    dryRun: args.dryRun,
    created: hasErrors ? [] : sortUnique(created),
    preserved: sortUnique(preserved),
    conflicts: sortUnique(conflicts),
    nextActions: nextActionsFor(targets),
  };
  return {
    data,
    diagnostics: sortDiagnostics(diagnostics),
    writes: hasErrors ? [] : writes,
    readOnlyPaths: [...readOnlyPaths],
    targets,
    opencodeConfigPath,
  };
}

function writeStarter(
  created: Set<string>,
  writes: TransactionTarget[],
  path: string,
  content: string,
): void {
  created.add(path);
  writes.push({ path, content });
}

function humanSummary(data: InitData, installedNoop: boolean): string {
  const lines: string[] = [];
  lines.push(
    installedNoop
      ? `Dōgent is already installed at ${data.projectRoot}; init made no changes.`
      : `Dōgent initialized at ${data.projectRoot}${data.dryRun ? " (dry-run)" : ""}.`,
  );
  lines.push(`Targets: ${data.targets.join(", ")}`);
  lines.push(
    `OpenCode config: ${data.opencodeConfigPath === null ? "not installed" : data.opencodeConfigPath}`,
  );
  if (data.created.length > 0) {
    lines.push(`Created: ${data.created.join(", ")}`);
  }
  if (data.preserved.length > 0) {
    lines.push(`Preserved: ${data.preserved.join(", ")}`);
  }
  if (data.conflicts.length > 0) {
    lines.push(`Conflicts: ${data.conflicts.join(", ")}`);
  }
  lines.push("Next actions:");
  for (const action of data.nextActions) {
    lines.push(`- ${action.value} — ${action.purpose}`);
  }
  return `${lines.join("\n")}\n`;
}

function checkInstalledState(
  root: string,
  config: {
    agents: { targets: readonly ConfigTarget[] };
    opencode: { config?: string };
  },
  lock: Lockfile,
): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  const drift = (path: string, message: string): void => {
    diagnostics.push(
      diagnostic(
        "INIT_INSTALLED_DRIFT",
        "managed-assets",
        "error",
        message,
        "Run npx --no-install dogent check for details and use dogent sync to reconcile lock-proven drift.",
        path,
      ),
    );
  };
  for (const artifact of lock.artifacts) {
    const read = readFileSafe(root, artifact.path);
    if (!read.ok) {
      drift(artifact.path, `Managed artifact '${artifact.path}' is missing or unreadable.`);
      continue;
    }
    const hashed = canonicalTextHash(read.value);
    if (!hashed.ok || hashed.sha256 !== artifact.sha256) {
      drift(artifact.path, `Managed artifact '${artifact.path}' has drifted from its lock hash.`);
    }
  }
  for (const block of lock.managedBlocks) {
    const read = readFileSafe(root, block.path);
    if (!read.ok) {
      drift(block.path, `Managed block file '${block.path}' is missing or unreadable.`);
      continue;
    }
    const parsed = parseManagedBlock(read.value, { id: block.id, required: true });
    if (parsed.block === null || parsed.diagnostics.length > 0) {
      drift(block.path, `Managed block '${block.id}' in '${block.path}' is missing or malformed.`);
      continue;
    }
    const hashed = canonicalTextHash(parsed.block.block);
    if (!hashed.ok || hashed.sha256 !== block.sha256) {
      drift(block.path, `Managed block '${block.id}' in '${block.path}' has drifted.`);
    }
  }
  if (config.agents.targets.includes("opencode")) {
    const configPath = config.opencode.config ?? "";
    const read = readFileSafe(root, configPath);
    if (!read.ok) {
      drift(configPath, `Selected OpenCode config '${configPath}' is missing or unreadable.`);
    } else {
      const classified = classifyOpenCodeConfig(read.value, {
        path: configPath,
        managedConfigEntries: lock.managedConfigEntries,
      });
      if (
        classified.classification === null ||
        classified.diagnostics.length > 0 ||
        classified.classification.registration.status !== "managed"
      ) {
        drift(
          configPath,
          `OpenCode plugin registration in '${configPath}' is missing, modified or inconsistent.`,
        );
      }
    }
    if (lock.managedConfigEntries.length === 0) {
      drift(configPath, "Lock has no managed OpenCode plugin registration entry.");
    }
  }
  return sortDiagnostics(diagnostics);
}

async function runInit(
  context: CommandContext,
  options: CreateInitCommandOptions,
): Promise<CommandHandlerResult<InitData>> {
  const parsed = parseFlags(context.args);
  const defaultData = emptyData(
    context.project.root,
    parsed.ok && parsed.value.targets !== undefined ? parsed.value.targets : [],
    null,
    parsed.ok ? parsed.value.dryRun : false,
  );
  if (!parsed.ok) {
    return {
      status: "error",
      data: defaultData,
      diagnostics: parsed.diagnostics,
    };
  }
  const args = parsed.value;
  const targets = args.targets ?? (["opencode", "agents-md"] as const);
  const root = context.project.root;
  const dryRun = args.dryRun;

  const providerRoot =
    options.packageRoot ??
    packageRootFrom(dirname(fileURLToPath(import.meta.url))) ??
    null;
  if (providerRoot === null) {
    return {
      status: "error",
      data: emptyData(root, targets, null, dryRun),
      diagnostics: [
        diagnostic(
          "INIT_PACKAGE_ASSET_ERROR",
          "managed-assets",
          "error",
          "Could not locate the Dōgent package root for shipped assets.",
          "Reinstall Dōgent so its package assets are available.",
          null,
        ),
      ],
    };
  }
  const packageVersion =
    options.packageVersion ?? readPackageVersion(providerRoot);
  if (packageVersion === null) {
    return {
      status: "error",
      data: emptyData(root, targets, null, dryRun),
      diagnostics: [
        diagnostic(
          "INIT_PACKAGE_ASSET_ERROR",
          "managed-assets",
          "error",
          "Could not read the installed Dōgent package version.",
          "Reinstall Dōgent so package.json is valid.",
          "package.json",
        ),
      ],
    };
  }
  const provider =
    options.assetProvider ??
    createDefaultAssetProvider(providerRoot, packageVersion);

  const boundaryKind = context.project.boundary.kind;
  if (boundaryKind === "incomplete") {
    return {
      status: "blocked",
      data: {
        ...emptyData(root, [], null, dryRun),
        conflicts: sortUnique(
          context.project.diagnostics
            .map((item) => item.path)
            .filter((path): path is string => path !== null),
        ),
      },
      diagnostics: sortDiagnostics(context.project.diagnostics),
    };
  }

  if (boundaryKind === "installed") {
    const install = context.project.install;
    if (install === null) {
      return {
        status: "blocked",
        data: {
          ...emptyData(root, [], null, dryRun),
          conflicts: sortUnique(
            context.project.diagnostics
              .map((item) => item.path)
              .filter((path): path is string => path !== null),
          ),
        },
        diagnostics: sortDiagnostics(context.project.diagnostics),
      };
    }
    const config = install.config;
    const lock = install.lock;
    const installedTargets = config.agents.targets;
    const installedConfigPath = config.opencode.config ?? null;
    const data = emptyData(root, installedTargets, installedConfigPath, dryRun);

    const lockInspection = inspectCliLock(root);
    if (!lockInspection.ok || lockInspection.value.state !== "none") {
      return {
        status: "error",
        data: {
          ...data,
          conflicts: lockInspection.ok ? [".dogent/cli.lock"] : data.conflicts,
        },
        diagnostics: [
          ...(lockInspection.ok ? [] : lockInspection.diagnostics),
          diagnostic(
            "INIT_RECOVERY_REQUIRED",
            "recovery",
            "error",
            "A CLI lock prevents a trustworthy read of the installed project; init is read-only.",
            "Run npx --no-install dogent recover (or doctor for guidance) before retrying init.",
            ".dogent/cli.lock",
          ),
        ],
      };
    }
    const pending = inspectPendingTransactions(root);
    if (!pending.ok || pending.value.pending) {
      return {
        status: "error",
        data: {
          ...data,
          conflicts: [".dogent/transactions"],
        },
        diagnostics: [
          ...(pending.ok ? [] : pending.diagnostics),
          diagnostic(
            "INIT_RECOVERY_REQUIRED",
            "recovery",
            "error",
            "Pending transaction state prevents a trustworthy read; init is read-only.",
            "Run npx --no-install dogent recover before retrying init.",
            ".dogent/transactions",
          ),
        ],
      };
    }

    const mismatchDiagnostics: Diagnostic[] = [];
    if (args.targets !== undefined) {
      const requested = args.targets;
      if (
        requested.length !== installedTargets.length ||
        requested.some((target, index) => target !== installedTargets[index])
      ) {
        mismatchDiagnostics.push(
          diagnostic(
            "INIT_INSTALLED_TARGET_MISMATCH",
            "configuration",
            "error",
            `Requested targets [${requested.join(", ")}] do not match the installed immutable target set [${installedTargets.join(", ")}].`,
            "Restore the installed target set in config/lock; v1 does not migrate target profiles.",
            CONFIG_PATH,
          ),
        );
      }
    }
    if (args.opencodeConfig !== undefined) {
      if (!installedTargets.includes("opencode")) {
        mismatchDiagnostics.push(
          diagnostic(
            "INIT_INSTALLED_CONFIG_MISMATCH",
            "configuration",
            "error",
            "--opencode-config was supplied but the installed target set omits opencode.",
            "Remove --opencode-config; the installed project has no OpenCode config.",
            CONFIG_PATH,
          ),
        );
      } else {
        const normalized = normalizeProjectPath(args.opencodeConfig);
        if (!normalized.ok || normalized.path !== installedConfigPath) {
          mismatchDiagnostics.push(
            diagnostic(
              "INIT_INSTALLED_CONFIG_MISMATCH",
              "configuration",
              "error",
              `Requested OpenCode config '${args.opencodeConfig}' does not match the installed immutable config path '${installedConfigPath ?? "none"}'.`,
              "Use the installed config path; v1 does not migrate the OpenCode config path.",
              CONFIG_PATH,
            ),
          );
        }
      }
    }
    if (mismatchDiagnostics.length > 0) {
      return {
        status: "blocked",
        data: {
          ...data,
          conflicts: sortUnique(
            mismatchDiagnostics
              .map((item) => item.path)
              .filter((path): path is string => path !== null),
          ),
        },
        diagnostics: sortDiagnostics(mismatchDiagnostics),
      };
    }

    const drift = checkInstalledState(root, config, lock);
    if (drift.length > 0) {
      return {
        status: "blocked",
        data: {
          ...data,
          conflicts: sortUnique(
            drift
              .map((item) => item.path)
              .filter((path): path is string => path !== null),
          ),
          nextActions: nextActionsFor(installedTargets),
        },
        diagnostics: drift,
      };
    }

    const info = diagnostic(
      "INIT_ALREADY_INSTALLED",
      "installation",
      "info",
      "Dōgent is already installed and valid; init is a read-only no-op.",
      "Use dogent check or dogent sync for drift reporting and managed-asset reconciliation.",
      null,
    );
    const noopData: InitData = {
      ...data,
      created: [],
      preserved: [],
      conflicts: [],
    };
    return {
      status: "ok",
      data: noopData,
      diagnostics: [info],
      human: humanSummary(noopData, true),
    };
  }

  // boundaryKind === "none": clean-bootstrap candidate.
  const first = preflightClean(root, args, targets, packageVersion, provider);
  const hasFirstErrors = first.diagnostics.some((item) => item.severity === "error");
  if (hasFirstErrors) {
    return {
      status: "blocked",
      data: first.data,
      diagnostics: first.diagnostics,
      human: humanSummary(first.data, false),
    };
  }
  if (dryRun) {
    return {
      status: "ok",
      data: first.data,
      diagnostics: first.diagnostics,
      human: humanSummary(first.data, false),
    };
  }

  const dogentDirectoryBefore = inspectEntry(root, ".dogent");
  const preexistedDogent =
    dogentDirectoryBefore.ok && dogentDirectoryBefore.exists;

  const cleanupTransientDogent = (): Diagnostic[] => {
    if (preexistedDogent) return [];
    const leftovers: Diagnostic[] = [];
    const dogentPath = join(root, ".dogent");
    try {
      rmdirSync(join(dogentPath, "transactions"));
    } catch (error) {
      const code = errorCode(error);
      if (code !== "ENOENT" && code !== "ENOTEMPTY") {
        leftovers.push(
          diagnostic(
            "INIT_CLEANUP_FAILED",
            "recovery",
            "error",
            `Could not remove transient directory '${join(".dogent", "transactions")}'.`,
            "Inspect and remove the leftover transient directory manually.",
            ".dogent/transactions",
          ),
        );
      }
    }
    try {
      rmdirSync(dogentPath);
    } catch (error) {
      const code = errorCode(error);
      if (code !== "ENOENT" && code !== "ENOTEMPTY") {
        leftovers.push(
          diagnostic(
            "INIT_CLEANUP_FAILED",
            "recovery",
            "error",
            "Could not remove the transient '.dogent' parent directory.",
            "Inspect and remove the leftover transient directory manually.",
            ".dogent",
          ),
        );
      } else if (code === "ENOTEMPTY") {
        leftovers.push(
          diagnostic(
            "INIT_CLEANUP_FAILED",
            "recovery",
            "error",
            "Transient '.dogent' directory is not empty after a failed init preflight.",
            "Inspect and remove the leftover transient directory manually.",
            ".dogent",
          ),
        );
      }
    }
    return leftovers;
  };

  const lockResult = acquireCliLock(root, {
    command: "init",
    ...(options.now === undefined ? {} : { now: options.now }),
  });
  if (!lockResult.ok) {
    const cleanup = cleanupTransientDogent();
    return {
      status: cleanup.length > 0 ? "error" : "blocked",
      data: {
        ...first.data,
        created: [],
        conflicts: sortUnique([
          ...first.data.conflicts,
          ...lockResult.diagnostics
            .map((item) => item.path)
            .filter((path): path is string => path !== null),
        ]),
      },
      diagnostics: [...first.diagnostics, ...lockResult.diagnostics, ...cleanup],
    };
  }
  const lockHandle: CliLockHandle = lockResult.value;

  const second = preflightClean(root, args, targets, packageVersion, provider, lockHandle);
  const secondErrors = second.diagnostics.some((item) => item.severity === "error");
  if (secondErrors) {
    const released = releaseCliLock(root, lockHandle);
    const cleanup = cleanupTransientDogent();
    const extra = [...(released.ok ? [] : released.diagnostics), ...cleanup];
    return {
      status: extra.length > 0 ? "error" : "blocked",
      data: second.data,
      diagnostics: [...second.diagnostics, ...extra],
      human: humanSummary(second.data, false),
    };
  }

  const staged = stageTransaction(root, {
    command: "init",
    targets: second.writes,
    readOnlyPaths: second.readOnlyPaths,
    ...(options.now === undefined ? {} : { now: options.now }),
  });
  if (!staged.ok) {
    const released = releaseCliLock(root, lockHandle);
    const cleanup = cleanupTransientDogent();
    return {
      status: "error",
      data: { ...second.data, created: [] },
      diagnostics: [
        ...staged.diagnostics,
        ...(released.ok ? [] : released.diagnostics),
        ...cleanup,
      ],
    };
  }
  const applied = applyTransaction(root, staged.value);
  if (!applied.ok) {
    const released = releaseCliLock(root, lockHandle);
    return {
      status: "error",
      data: { ...second.data, created: [] },
      diagnostics: [
        ...applied.diagnostics,
        ...(released.ok ? [] : released.diagnostics),
      ],
    };
  }

  const successData: InitData = {
    ...second.data,
    created: sortUnique(second.data.created),
    preserved: sortUnique(second.data.preserved),
    conflicts: [],
  };
  const released = releaseCliLock(root, lockHandle);
  if (!released.ok) {
    return {
      status: "error",
      data: successData,
      diagnostics: [...second.diagnostics, ...released.diagnostics],
    };
  }
  return {
    status: "ok",
    data: successData,
    diagnostics: sortDiagnostics(second.diagnostics),
    human: humanSummary(successData, false),
  };
}

export function createInitCommand(
  options: CreateInitCommandOptions = {},
): CommandRegistration {
  return {
    name: "init",
    discovery: "init",
    handler: (context: CommandContext) => runInit(context, options),
  };
}

export const initCommand: CommandRegistration = createInitCommand();
