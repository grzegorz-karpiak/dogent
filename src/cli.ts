import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  type CommandStatus,
  type CommonResponse,
  createErrorResponse,
  createOkResponse,
  createResponse,
  type ExitCode,
  serializeResponse,
  usageDiagnostic,
} from "./cli/response.js";
import { createCheckCommand } from "./commands/check.js";
import { createDoctorCommand } from "./commands/doctor.js";
import { createInitCommand } from "./commands/init.js";
import { createPackInstallCommand } from "./commands/pack-install.js";
import { createPackUninstallCommand } from "./commands/pack-uninstall.js";
import { createPackUpdateCommand } from "./commands/pack-update.js";
import { createPlanApproveCommand } from "./commands/plan-approve.js";
import { createPlanDiscardCommand } from "./commands/plan-discard.js";
import { createPlanReviseCommand } from "./commands/plan-revise.js";
import { createPlanStartCommand } from "./commands/plan-start.js";
import { createRecoverCommand } from "./commands/recover.js";
import { createStageNextCommand } from "./commands/stage-next.js";
import { createStatusCommand } from "./commands/status.js";
import { createSyncCommand } from "./commands/sync.js";
import { createTaskDoneCommand } from "./commands/task-done.js";
import type { Diagnostic } from "./core/diagnostics.js";
import type { ParsedConfig } from "./core/parsers/config.js";
import type { Lockfile } from "./core/parsers/lock.js";
import { validateProject } from "./core/validation.js";
import { readFileSafe, resolveRoot } from "./io/fs-safe.js";
import {
  discoverProjectBoundary,
  type ProjectBoundary,
} from "./io/project-root.js";

const CONFIG_PATH = "dogent.config.json";
const LOCK_PATH = "dogent.lock.json";

export const USAGE_TEXT = `dogent - deterministic workflow CLI for coding agents

Usage:
  dogent <command> [options]
  dogent --version
  dogent --help

Commands:
  init
  sync
  check
  recover
  doctor
  status
  plan approve <task-id>
  plan revise <task-id>
  plan discard <task-id>
  plan start
  task done [<task-id>]
  stage next [<stage-id>]
  pack install <source> [--ref <commit-or-tag>]
  pack update <pack-id> <source> [--ref <commit-or-tag>]
  pack uninstall <pack-id>

Global flags:
  --cwd <dir>   Change the project-discovery start directory
  --json        Emit one machine-readable JSON response on stdout
  --version     Print the package version
  --help, -h    Show this help
`;

export type DiscoveryMode = "installed" | "init" | "recover";

export interface InstalledProject {
  config: ParsedConfig;
  lock: Lockfile;
}

export interface DiscoveredProject {
  mode: DiscoveryMode;
  boundary: ProjectBoundary;
  startDir: string;
  root: string;
  install: InstalledProject | null;
  diagnostics: Diagnostic[];
}

export type DiscoverCliProjectResult =
  | { ok: true; project: DiscoveredProject }
  | { ok: false; diagnostics: Diagnostic[] };

export interface CommandContext {
  command: string;
  args: readonly string[];
  json: boolean;
  cwd: string;
  project: DiscoveredProject;
}

export interface CommandHandlerResult<T = Record<string, unknown>> {
  status: CommandStatus;
  data: T;
  diagnostics?: readonly Diagnostic[];
  human?: string;
}

export type CommandHandler = (
  context: CommandContext,
) => Promise<CommandHandlerResult> | CommandHandlerResult;

export interface CommandRegistration {
  name: string;
  discovery?: DiscoveryMode;
  handler: CommandHandler;
}

export type CommandRegistry = readonly CommandRegistration[];

export const DEFAULT_COMMAND_REGISTRY: CommandRegistry = [
  createInitCommand(),
  createSyncCommand(),
  createCheckCommand(),
  createDoctorCommand(),
  createStatusCommand(),
  createRecoverCommand(),
  createPlanApproveCommand(),
  createPlanReviseCommand(),
  createPlanDiscardCommand(),
  createPlanStartCommand(),
  createTaskDoneCommand(),
  createStageNextCommand(),
  createPackInstallCommand(),
  createPackUpdateCommand(),
  createPackUninstallCommand(),
];

export interface CliRunOptions {
  cwd?: string;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  registry?: CommandRegistry;
  version?: string;
}

export interface CliRunResult<T = unknown> {
  exitCode: ExitCode;
  response: CommonResponse<T>;
  json: boolean;
}

function installationDiagnostic(
  path: string | null,
  message: string,
  line: number | null = null,
): Diagnostic {
  return {
    code: "INCOMPLETE_OR_INVALID_INSTALLATION",
    category: "installation",
    severity: "error",
    message,
    remediation:
      "Restore valid dogent.config.json and dogent.lock.json files, or run dogent doctor for guidance; init will not overwrite a partial installation.",
    path,
    line,
  };
}

function readDiscoveryFile(
  root: string,
  relativePath: string,
  diagnostics: Diagnostic[],
): Uint8Array | null {
  const result = readFileSafe(root, relativePath);
  if (result.ok) return result.value;
  const first = result.diagnostics[0];
  if (first.code === "FS_NOT_FOUND" || first.code === "FS_NOT_REGULAR_FILE") {
    diagnostics.push(
      installationDiagnostic(
        relativePath,
        `Invalid Dōgent installation: ${relativePath} is missing or not a regular file.`,
      ),
    );
  } else {
    diagnostics.push(...result.diagnostics);
  }
  return null;
}

function loadInstalledProject(
  root: string,
  diagnostics: Diagnostic[],
): InstalledProject | null {
  const configBytes = readDiscoveryFile(root, CONFIG_PATH, diagnostics);
  const lockBytes = readDiscoveryFile(root, LOCK_PATH, diagnostics);
  if (configBytes === null || lockBytes === null) return null;

  const validation = validateProject({
    config: configBytes,
    lock: lockBytes,
    roadmap: null,
    backlog: null,
  });
  const relevant = validation.diagnostics.filter(
    (diagnostic) =>
      diagnostic.category === "installation" ||
      diagnostic.category === "configuration" ||
      diagnostic.path === CONFIG_PATH ||
      diagnostic.path === LOCK_PATH,
  );
  if (relevant.length > 0) {
    for (const diagnostic of relevant) {
      diagnostics.push(
        installationDiagnostic(
          diagnostic.path ?? CONFIG_PATH,
          `Invalid Dōgent installation: ${diagnostic.message}`,
          diagnostic.line,
        ),
      );
    }
    return null;
  }
  if (
    validation.configuration.config === null ||
    validation.configuration.lock === null
  ) {
    diagnostics.push(
      installationDiagnostic(
        CONFIG_PATH,
        "Invalid Dōgent installation: config and lock could not be validated.",
      ),
    );
    return null;
  }
  return {
    config: validation.configuration.config,
    lock: validation.configuration.lock,
  };
}

/**
 * Shared CLI project discovery on top of the nearest-boundary helper.
 *
 * Root-path failures return `ok: false`; an incomplete or invalid installation
 * stops at the nearest candidate and is reported through `project.diagnostics`
 * without ever searching above it.
 */
export function discoverCliProject(
  startDir: string,
  mode: DiscoveryMode = "installed",
): DiscoverCliProjectResult {
  const boundaryResult = discoverProjectBoundary(startDir, {
    includeRecoveryMarkers: mode === "recover",
  });
  if (!boundaryResult.ok) {
    return { ok: false, diagnostics: boundaryResult.diagnostics };
  }
  const boundary = boundaryResult.boundary;
  const resolvedStart = resolveRoot(startDir);
  const start = resolvedStart.ok ? resolvedStart.value : boundary.root;
  const diagnostics: Diagnostic[] = [];
  let install: InstalledProject | null = null;

  if (boundary.kind === "incomplete") {
    const missing = boundary.markers.config ? LOCK_PATH : CONFIG_PATH;
    diagnostics.push(
      installationDiagnostic(
        missing,
        `Incomplete Dōgent installation: ${missing} is missing.`,
      ),
    );
  } else if (boundary.kind === "installed") {
    install = loadInstalledProject(boundary.root, diagnostics);
  } else if (boundary.kind === "none" && mode === "installed") {
    diagnostics.push(
      installationDiagnostic(
        null,
        `No Dōgent installation was found from '${start}'.`,
      ),
    );
  }

  return {
    ok: true,
    project: {
      mode,
      boundary,
      startDir: start,
      root: boundary.root,
      install,
      diagnostics,
    },
  };
}

interface ParsedGlobalArgs {
  ok: true;
  json: boolean;
  help: boolean;
  version: boolean;
  cwd: string;
  rest: string[];
}

interface FailedGlobalArgs {
  ok: false;
  json: boolean;
  diagnostics: Diagnostic[];
}

function parseGlobalArgs(
  argv: readonly string[],
  baseCwd: string,
): ParsedGlobalArgs | FailedGlobalArgs {
  const json = argv.includes("--json");
  let help = false;
  let version = false;
  let cwdRaw: string | null = null;
  const rest: string[] = [];

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === "--json") continue;
    if (token === "--help" || token === "-h") {
      help = true;
      continue;
    }
    if (token === "--version") {
      version = true;
      continue;
    }
    if (token === "--cwd") {
      if (cwdRaw !== null) {
        return {
          ok: false,
          json,
          diagnostics: [
            usageDiagnostic(
              "USAGE_INVALID_ARGUMENT",
              "Flag '--cwd' may only be supplied once.",
              "Pass a single --cwd <dir> value.",
            ),
          ],
        };
      }
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("-")) {
        return {
          ok: false,
          json,
          diagnostics: [
            usageDiagnostic(
              "USAGE_MISSING_VALUE",
              "Flag '--cwd' requires a directory argument.",
              "Pass --cwd <dir> with an existing directory.",
            ),
          ],
        };
      }
      cwdRaw = value;
      index += 1;
      continue;
    }
    if (rest.length === 0 && token.startsWith("-")) {
      return {
        ok: false,
        json,
        diagnostics: [
          usageDiagnostic(
            "USAGE_UNKNOWN_FLAG",
            `Unknown flag '${token}'.`,
            "Run dogent --help to list supported flags.",
          ),
        ],
      };
    }
    rest.push(token);
  }

  if (cwdRaw !== null && cwdRaw.length === 0) {
    return {
      ok: false,
      json,
      diagnostics: [
        usageDiagnostic(
          "USAGE_INVALID_ARGUMENT",
          "Flag '--cwd' requires a non-empty directory path.",
          "Pass --cwd <dir> with an existing directory.",
        ),
      ],
    };
  }

  return {
    ok: true,
    json,
    help,
    version,
    cwd: cwdRaw === null ? resolve(baseCwd) : resolve(baseCwd, cwdRaw),
    rest,
  };
}

function findPackageVersion(): string {
  let directory = dirname(fileURLToPath(import.meta.url));
  for (let depth = 0; depth < 6; depth += 1) {
    try {
      const parsed = JSON.parse(
        readFileSync(join(directory, "package.json"), "utf8"),
      ) as { name?: unknown; version?: unknown };
      if ((parsed.name === "dogent" || parsed.name === "@grzegorz-karpiak/dogent") && typeof parsed.version === "string") {
        return parsed.version;
      }
    } catch {
      // Continue upward until the package manifest is found.
    }
    const parent = dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  return "0.0.0";
}

function formatHumanDiagnostic(diagnostic: Diagnostic): string {
  const location =
    diagnostic.path === null
      ? diagnostic.line === null
        ? ""
        : ` (line ${diagnostic.line})`
      : ` (${diagnostic.path}${diagnostic.line === null ? "" : `:${diagnostic.line}`})`;
  const remediation =
    diagnostic.remediation === null ? "" : `  ${diagnostic.remediation}\n`;
  return `${diagnostic.severity} ${diagnostic.code}: ${diagnostic.message}${location}\n${remediation}`;
}

function emitFailure<T>(
  command: string,
  diagnostics: readonly Diagnostic[],
  json: boolean,
  stdout: (text: string) => void,
  stderr: (text: string) => void,
  data: T = {} as T,
): CliRunResult<T> {
  const response = createErrorResponse(command, diagnostics, data);
  if (json) {
    stdout(serializeResponse(response));
  } else {
    stderr(response.diagnostics.map(formatHumanDiagnostic).join(""));
  }
  return { exitCode: response.exitCode, response, json };
}

function resolveCommand(
  registry: CommandRegistry,
  rest: readonly string[],
): { registration: CommandRegistration; args: string[] } | null {
  if (rest.length === 0) return null;
  const first = rest[0];
  if (rest.length >= 2 && !rest[1].startsWith("-")) {
    const twoToken = `${first} ${rest[1]}`;
    const match = registry.find((entry) => entry.name === twoToken);
    if (match !== undefined) {
      return { registration: match, args: rest.slice(2) };
    }
  }
  const match = registry.find((entry) => entry.name === first);
  if (match !== undefined) {
    return { registration: match, args: rest.slice(1) };
  }
  return null;
}

export async function runCli(
  argv: readonly string[],
  options: CliRunOptions = {},
): Promise<CliRunResult> {
  const stdout =
    options.stdout ?? ((text: string) => process.stdout.write(text));
  const stderr =
    options.stderr ?? ((text: string) => process.stderr.write(text));
  const baseCwd = options.cwd ?? process.cwd();
  const parsed = parseGlobalArgs(argv, baseCwd);
  if (!parsed.ok) {
    return emitFailure("cli", parsed.diagnostics, parsed.json, stdout, stderr);
  }

  if (parsed.help) {
    const data = { usage: USAGE_TEXT };
    if (parsed.json) {
      const response = createOkResponse("cli", data);
      stdout(serializeResponse(response));
      return { exitCode: 0, response, json: true };
    }
    stdout(USAGE_TEXT);
    return {
      exitCode: 0,
      response: createOkResponse("cli", data),
      json: false,
    };
  }

  if (parsed.version) {
    const data = { version: options.version ?? findPackageVersion() };
    if (parsed.json) {
      const response = createOkResponse("cli", data);
      stdout(serializeResponse(response));
      return { exitCode: 0, response, json: true };
    }
    stdout(`dogent ${data.version}\n`);
    return {
      exitCode: 0,
      response: createOkResponse("cli", data),
      json: false,
    };
  }

  if (parsed.rest.length === 0) {
    return emitFailure(
      "cli",
      [
        usageDiagnostic(
          "USAGE_MISSING_COMMAND",
          "No command was provided.",
          "Run dogent --help to list available commands.",
        ),
      ],
      parsed.json,
      stdout,
      stderr,
    );
  }

  if (parsed.rest[0].startsWith("-")) {
    return emitFailure(
      "cli",
      [
        usageDiagnostic(
          "USAGE_UNKNOWN_FLAG",
          `Unknown flag '${parsed.rest[0]}'.`,
          "Run dogent --help to list supported flags.",
        ),
      ],
      parsed.json,
      stdout,
      stderr,
    );
  }

  const registry = options.registry ?? DEFAULT_COMMAND_REGISTRY;
  const resolved = resolveCommand(registry, parsed.rest);
  if (resolved === null) {
    const label =
      parsed.rest.length >= 2 && !parsed.rest[1].startsWith("-")
        ? `${parsed.rest[0]} ${parsed.rest[1]}`
        : parsed.rest[0];
    return emitFailure(
      "cli",
      [
        usageDiagnostic(
          "USAGE_UNKNOWN_COMMAND",
          `Unknown or unavailable command '${label}'.`,
          "Run dogent --help to list available commands.",
        ),
      ],
      parsed.json,
      stdout,
      stderr,
    );
  }

  const { registration, args } = resolved;
  const discovery = registration.discovery ?? "installed";
  const discovered = discoverCliProject(parsed.cwd, discovery);
  if (!discovered.ok) {
    return emitFailure(
      registration.name,
      discovered.diagnostics,
      parsed.json,
      stdout,
      stderr,
    );
  }

  let outcome: CommandHandlerResult;
  try {
    outcome = await registration.handler({
      command: registration.name,
      args,
      json: parsed.json,
      cwd: parsed.cwd,
      project: discovered.project,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return emitFailure(
      registration.name,
      [
        {
          code: "CLI_INTERNAL_ERROR",
          category: "usage",
          severity: "error",
          message: `Command '${registration.name}' failed: ${message}`,
          remediation: "Report this error with the command that failed.",
          path: null,
          line: null,
        },
      ],
      parsed.json,
      stdout,
      stderr,
    );
  }

  const response = createResponse(
    registration.name,
    outcome.status,
    outcome.data,
    outcome.diagnostics ?? [],
  );
  if (parsed.json) {
    stdout(serializeResponse(response));
  } else {
    if (outcome.human !== undefined) stdout(outcome.human);
    if (
      response.diagnostics.length > 0 &&
      (outcome.human === undefined || outcome.status !== "ok")
    ) {
      stderr(response.diagnostics.map(formatHumanDiagnostic).join(""));
    }
  }
  return { exitCode: response.exitCode, response, json: parsed.json };
}

const invokedPath =
  process.argv[1] === undefined
    ? null
    : pathToFileURL(resolve(process.argv[1])).href;
if (invokedPath !== null && import.meta.url === invokedPath) {
  const result = await runCli(process.argv.slice(2));
  process.exitCode = result.exitCode;
}
