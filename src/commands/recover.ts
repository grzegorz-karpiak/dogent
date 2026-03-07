import type { Diagnostic } from "../core/diagnostics.js";
import { sortDiagnostics } from "../core/diagnostics.js";
import {
  breakStaleCliLock,
  inspectCliLock,
  type CliLockOptions,
  type LockState,
} from "../io/lock.js";
import { recoverTransactions } from "../io/transaction.js";
import type {
  CommandContext,
  CommandHandlerResult,
  CommandRegistration,
} from "../cli.js";
import { usageDiagnostic } from "../cli/response.js";

export interface RecoverData {
  [key: string]: unknown;
  dryRun: boolean;
  transactionsRolledBack: string[];
  transactionsCleaned: string[];
  lock: { state: LockState; path: string | null };
  conflicts: string[];
}

export interface CreateRecoverCommandOptions {
  now?: () => number;
}

const LOCK_PATH = ".dogent/cli.lock";
const TRANSACTIONS_DIR = ".dogent/transactions";

function diagnostic(
  code: string,
  severity: Diagnostic["severity"],
  message: string,
  remediation: string,
  path: string | null,
): Diagnostic {
  return {
    code,
    category: "recovery",
    severity,
    message,
    remediation,
    path,
    line: null,
  };
}

function emptyData(dryRun: boolean): RecoverData {
  return {
    dryRun,
    transactionsRolledBack: [],
    transactionsCleaned: [],
    lock: { state: "none", path: null },
    conflicts: [],
  };
}

function parseFlags(
  args: readonly string[],
): { ok: true; value: { dryRun: boolean; force: boolean } } | { ok: false; diagnostics: Diagnostic[] } {
  let dryRun = false;
  let force = false;
  for (const arg of args) {
    if (arg === "--dry-run") {
      dryRun = true;
      continue;
    }
    if (arg === "--force") {
      force = true;
      continue;
    }
    const item = arg.startsWith("-")
      ? usageDiagnostic(
          "USAGE_UNKNOWN_FLAG",
          `Unknown flag '${arg}' for recover.`,
          "Run dogent --help to list supported flags.",
        )
      : usageDiagnostic(
          "USAGE_INVALID_ARGUMENT",
          `Unexpected argument '${arg}' for recover.`,
          "Run dogent --help to list supported flags.",
        );
    return { ok: false, diagnostics: [item] };
  }
  return { ok: true, value: { dryRun, force } };
}

function humanRecoverSummary(data: RecoverData): string {
  const lines = [
    "Dōgent recover",
    `Dry run: ${data.dryRun ? "yes" : "no"}`,
    `Lock: ${data.lock.state}${data.lock.path === null ? "" : ` (${data.lock.path})`}`,
    `Transactions rolled back: ${
      data.transactionsRolledBack.length === 0
        ? "none"
        : data.transactionsRolledBack.join(", ")
    }`,
    `Transactions cleaned: ${
      data.transactionsCleaned.length === 0
        ? "none"
        : data.transactionsCleaned.join(", ")
    }`,
  ];
  if (data.conflicts.length > 0) {
    lines.push(`Conflicts: ${data.conflicts.join("; ")}`);
    lines.push(
      "Next: inspect the journal under .dogent/transactions/ and resolve each conflict manually.",
    );
  } else {
    lines.push("Next: no recovery action required.");
  }
  return `${lines.join("\n")}\n`;
}

function runRecover(
  context: CommandContext,
  options: CreateRecoverCommandOptions,
): CommandHandlerResult<RecoverData> {
  const parsed = parseFlags(context.args);
  if (!parsed.ok) {
    return {
      status: "error",
      data: emptyData(false),
      diagnostics: parsed.diagnostics,
    };
  }
  const { dryRun, force } = parsed.value;
  const root = context.project.root;
  const lockOptions: CliLockOptions =
    options.now === undefined ? {} : { now: options.now };

  const inspection = inspectCliLock(root, lockOptions);
  if (!inspection.ok) {
    return {
      status: "error",
      data: emptyData(dryRun),
      diagnostics: inspection.diagnostics,
    };
  }
  let lockState: LockState = inspection.value.state;

  if (lockState === "active" || lockState === "foreign" || lockState === "unknown") {
    const diagnostics = [
      diagnostic(
        "RECOVER_LOCK_BLOCKED",
        "error",
        lockState === "active"
          ? "An active CLI lock belongs to a running Dōgent process."
          : lockState === "foreign"
            ? "A CLI lock from another host blocks recovery."
            : "The CLI lock is unreadable or malformed.",
        lockState === "active"
          ? "Wait for the active command to finish and re-run npx --no-install dogent recover."
          : lockState === "foreign"
            ? "Confirm no other host is using this project before removing .dogent/cli.lock manually."
            : "Inspect .dogent/cli.lock and remove it manually only after confirming no Dōgent process is running.",
        LOCK_PATH,
      ),
    ];
    const data = emptyData(dryRun);
    data.lock = { state: lockState, path: LOCK_PATH };
    return {
      status: "error",
      data,
      diagnostics,
      human: humanRecoverSummary(data),
    };
  }

  if (lockState === "stale") {
    if (!force) {
      const data = emptyData(dryRun);
      data.lock = { state: "stale", path: LOCK_PATH };
      const diagnostics = [
        diagnostic(
          "RECOVER_STALE_LOCK_REQUIRES_FORCE",
          "error",
          "A stale CLI lock from a confirmed-absent same-host PID remains.",
          "Re-run npx --no-install dogent recover --force after confirming no other Dōgent process is running.",
          LOCK_PATH,
        ),
      ];
      return {
        status: "blocked",
        data,
        diagnostics,
        human: humanRecoverSummary(data),
      };
    }
    if (!dryRun) {
      const broken = breakStaleCliLock(root, { ...lockOptions, force: true });
      if (!broken.ok || !broken.value.removed) {
        const data = emptyData(dryRun);
        data.lock = { state: lockState, path: LOCK_PATH };
        const diagnostics = broken.ok
          ? [
              diagnostic(
                "RECOVER_LOCK_BLOCKED",
                "error",
                "The stale CLI lock could not be removed.",
                "Inspect .dogent/cli.lock and filesystem permissions, then retry.",
                LOCK_PATH,
              ),
            ]
          : broken.diagnostics;
        return {
          status: "error",
          data,
          diagnostics,
          human: humanRecoverSummary(data),
        };
      }
      lockState = "none";
    }
  }

  const recovered = recoverTransactions(root, { dryRun });
  if (!recovered.ok) {
    return {
      status: "error",
      data: emptyData(dryRun),
      diagnostics: recovered.diagnostics,
    };
  }
  const report = recovered.value;
  const diagnostics: Diagnostic[] = report.conflicts.map((conflict) =>
    diagnostic(
      "RECOVER_CONFLICT",
      "error",
      `Recovery conflict: ${conflict}`,
      "Inspect the journal under .dogent/transactions/ and resolve the unexpected change manually; recover never overwrites it.",
      TRANSACTIONS_DIR,
    ),
  );
  const data: RecoverData = {
    dryRun,
    transactionsRolledBack: [...report.transactionsRolledBack].sort(),
    transactionsCleaned: [...report.transactionsCleaned].sort(),
    lock: { state: lockState, path: lockState === "none" ? null : LOCK_PATH },
    conflicts: [...report.conflicts].sort(),
  };
  const sorted = sortDiagnostics(diagnostics);
  return {
    status: sorted.some((item) => item.severity === "error") ? "blocked" : "ok",
    data,
    diagnostics: sorted,
    human: humanRecoverSummary(data),
  };
}

export function createRecoverCommand(
  options: CreateRecoverCommandOptions = {},
): CommandRegistration {
  return {
    name: "recover",
    discovery: "recover",
    handler: (context) => runRecover(context, options),
  };
}
