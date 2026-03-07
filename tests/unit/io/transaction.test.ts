import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { FsResult } from "../../../src/io/fs-safe.js";
import {
  BACKUP_DIR,
  BACKUP_DIAGNOSTIC_CODES,
  allocateBackupPath,
  createBackupFile,
} from "../../../src/io/backup.js";
import {
  TRANSACTION_STATES,
  TRANSACTIONS_DIR,
  applyTransaction,
  inspectPendingTransactions,
  recoverTransactions,
  stageTransaction,
  type TransactionHandle,
  type TransactionJournal,
} from "../../../src/io/transaction.js";

const NOW = Date.parse("2026-12-19T12:00:00.000Z");

function tempRoot(): string {
  return realpathSync(mkdtempSync(join(tmpdir(), "dogent-tx-")));
}

function sha256(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

function expectOk<T>(result: FsResult<T>): T {
  if (!result.ok) {
    throw new Error(`expected ok, got ${result.diagnostics.map((d) => d.code).join(",")}`);
  }
  return result.value;
}

function expectCode<T>(result: FsResult<T>, code: string): void {
  if (result.ok) {
    throw new Error(`expected ${code}, got ok`);
  }
  assert.equal(result.diagnostics[0].code, code);
}

function write(root: string, relativePath: string, content: string): void {
  const absolute = join(root, relativePath);
  mkdirSync(join(absolute, ".."), { recursive: true });
  writeFileSync(absolute, content);
}

function read(root: string, relativePath: string): string {
  return readFileSync(join(root, relativePath), "utf8");
}

function readJournal(root: string, handle: TransactionHandle): TransactionJournal {
  return JSON.parse(read(root, `${handle.transactionDir}/journal.json`)) as TransactionJournal;
}

function writeJournal(root: string, handle: TransactionHandle, journal: TransactionJournal): void {
  write(root, `${handle.transactionDir}/journal.json`, `${JSON.stringify(journal)}\n`);
}

function stage(
  root: string,
  targets: Array<{ path: string; content: string | null }>,
  overrides: { transactionId?: string; command?: string; readOnlyPaths?: string[] } = {},
) {
  return stageTransaction(root, {
    command: overrides.command ?? "sync",
    targets,
    readOnlyPaths: overrides.readOnlyPaths,
    transactionId: overrides.transactionId,
    now: () => NOW,
  });
}

test("exposes transaction constants and backup helpers", () => {
  assert.deepEqual(TRANSACTION_STATES, ["prepared", "applying", "committed"]);
  assert.equal(TRANSACTIONS_DIR, ".dogent/transactions");
  assert.equal(BACKUP_DIR, ".dogent/backups");
  assert.deepEqual(BACKUP_DIAGNOSTIC_CODES, ["BACKUP_CONFLICT", "BACKUP_IO_ERROR"]);
});

test("staging writes a prepared journal with staged bytes and old snapshots without touching targets", () => {
  const root = tempRoot();
  try {
    write(root, "docs/PLAN.md", "old plan\n");
    const handle = expectOk(
      stage(
        root,
        [
          { path: "docs/PLAN.md", content: "new plan\n" },
          { path: "docs/NEW.md", content: "created\n" },
        ],
        { transactionId: "tx-1" },
      ),
    );
    assert.equal(handle.transactionId, "tx-1");
    assert.equal(handle.transactionDir, ".dogent/transactions/tx-1");
    assert.equal(read(root, "docs/PLAN.md"), "old plan\n");
    assert.equal(existsSync(join(root, "docs/NEW.md")), false);

    const journal = readJournal(root, handle);
    assert.equal(journal.schemaVersion, 1);
    assert.equal(journal.transactionId, "tx-1");
    assert.equal(journal.command, "sync");
    assert.equal(journal.createdAt, new Date(NOW).toISOString());
    assert.equal(journal.state, "prepared");
    assert.equal(journal.targets.length, 2);

    const existing = journal.targets[0];
    assert.equal(existing.path, "docs/PLAN.md");
    assert.equal(existing.oldExisted, true);
    assert.equal(existing.oldHash, sha256("old plan\n"));
    assert.equal(existing.stagedHash, sha256("new plan\n"));
    assert.equal(existing.backupHash, sha256("old plan\n"));
    assert.ok(existing.stagedPath);
    assert.ok(existing.backupPath);
    assert.equal(read(root, existing.stagedPath), "new plan\n");
    assert.equal(read(root, existing.backupPath), "old plan\n");

    const created = journal.targets[1];
    assert.equal(created.oldExisted, false);
    assert.equal(created.oldHash, null);
    assert.equal(created.backupPath, null);
    assert.equal(created.stagedHash, sha256("created\n"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("apply commits updates, creates, deletes and durable backups then cleans the journal", () => {
  const root = tempRoot();
  try {
    write(root, "docs/PLAN.md", "old plan\n");
    write(root, "docs/OLD.md", "delete me\n");
    const backup = expectOk(
      allocateBackupPath(root, {
        sourcePath: "docs/OLD.md",
        transactionId: "tx-happy",
        now: () => NOW,
        randomToken: () => "abc123",
      }),
    );
    assert.equal(backup.relativePath.startsWith(`${BACKUP_DIR}/`), true);
    assert.equal(backup.relativePath.includes(".."), false);

    const handle = expectOk(
      stage(
        root,
        [
          { path: "docs/PLAN.md", content: "new plan\n" },
          { path: "docs/NEW.md", content: "created\n" },
          { path: "docs/OLD.md", content: null },
          { path: backup.relativePath, content: "delete me\n" },
        ],
        { transactionId: "tx-happy" },
      ),
    );
    expectOk(applyTransaction(root, handle));
    assert.equal(read(root, "docs/PLAN.md"), "new plan\n");
    assert.equal(read(root, "docs/NEW.md"), "created\n");
    assert.equal(existsSync(join(root, "docs/OLD.md")), false);
    assert.equal(read(root, backup.relativePath), "delete me\n");
    assert.equal(existsSync(join(root, handle.transactionDir)), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("backup helpers allocate unique paths and never overwrite existing bytes", () => {
  const root = tempRoot();
  try {
    let counter = 0;
    const randomToken = (): string => {
      counter += 1;
      return `tok${counter}`;
    };
    const allocate = () =>
      expectOk(
        allocateBackupPath(root, {
          sourcePath: "docs/PLAN.md",
          transactionId: "tx-backup",
          now: () => NOW,
          randomToken,
        }),
      );
    const first = allocate();
    const second = allocate();
    assert.notEqual(first.relativePath, second.relativePath);
    const created = expectOk(createBackupFile(root, first.relativePath, "exact\r\nbytes"));
    assert.equal(created.sha256, sha256("exact\r\nbytes"));
    assert.equal(readFileSync(join(root, created.path)).toString("utf8"), "exact\r\nbytes");
    expectCode(createBackupFile(root, first.relativePath, "replacement"), "BACKUP_CONFLICT");
    assert.equal(read(root, first.relativePath), "exact\r\nbytes");
    expectCode(createBackupFile(root, "docs/not-a-backup.txt", "x"), "BACKUP_IO_ERROR");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("stage rejects invalid targets: duplicate paths, delete of missing file and existing backup path", () => {
  const root = tempRoot();
  try {
    write(root, "docs/A.md", "a");
    expectCode(
      stage(root, [
        { path: "docs/A.md", content: "1" },
        { path: "docs/A.md", content: "2" },
      ]),
      "TRANSACTION_INVALID",
    );
    expectCode(stage(root, [{ path: "docs/MISSING.md", content: null }]), "TRANSACTION_INVALID");
    expectCode(stage(root, [{ path: "../escape.md", content: "x" }]), "PATH_TRAVERSAL");
    write(root, ".dogent/backups/existing.bak", "keep");
    expectCode(
      stage(root, [{ path: ".dogent/backups/existing.bak", content: "overwrite" }]),
      "TRANSACTION_INVALID",
    );
    assert.equal(read(root, ".dogent/backups/existing.bak"), "keep");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("apply refuses changed read-only inputs or targets with WORKFLOW_INPUT_CHANGED_DURING_OPERATION", () => {
  const root = tempRoot();
  try {
    write(root, "docs/PLAN.md", "plan");
    write(root, "docs/ROADMAP.md", "roadmap");
    const first = expectOk(
      stage(root, [{ path: "docs/PLAN.md", content: "new" }], {
        transactionId: "tx-ro",
        readOnlyPaths: ["docs/ROADMAP.md"],
      }),
    );
    write(root, "docs/ROADMAP.md", "changed");
    expectCode(applyTransaction(root, first), "WORKFLOW_INPUT_CHANGED_DURING_OPERATION");
    assert.equal(read(root, "docs/PLAN.md"), "plan");
    assert.equal(existsSync(join(root, first.transactionDir)), false);

    write(root, "docs/ROADMAP.md", "roadmap");
    const second = expectOk(
      stage(root, [{ path: "docs/PLAN.md", content: "new" }], {
        transactionId: "tx-target",
        readOnlyPaths: ["docs/ROADMAP.md"],
      }),
    );
    write(root, "docs/PLAN.md", "manual edit");
    expectCode(applyTransaction(root, second), "WORKFLOW_INPUT_CHANGED_DURING_OPERATION");
    assert.equal(read(root, "docs/PLAN.md"), "manual edit");
    assert.equal(existsSync(join(root, second.transactionDir)), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("apply failure mid-transaction rolls back old files and removes newly created backups", () => {
  const root = tempRoot();
  try {
    write(root, "docs/PLAN.md", "old plan\n");
    write(root, "docs/OLD.md", "old bytes\n");
    const backup = expectOk(
      allocateBackupPath(root, {
        sourcePath: "docs/OLD.md",
        transactionId: "tx-fail",
        now: () => NOW,
        randomToken: () => "fail01",
      }),
    );
    const handle = expectOk(
      stage(
        root,
        [
          { path: "docs/PLAN.md", content: "new plan\n" },
          { path: backup.relativePath, content: "old bytes\n" },
        ],
        { transactionId: "tx-fail" },
      ),
    );
    const result = applyTransaction(root, handle, {
      hooks: {
        afterReplace: (index) => {
          if (index === 1) throw new Error("injected failure");
        },
      },
    });
    if (result.ok) throw new Error("expected injected failure");
    assert.equal(read(root, "docs/PLAN.md"), "old plan\n");
    assert.equal(existsSync(join(root, backup.relativePath)), false);
    assert.equal(existsSync(join(root, handle.transactionDir)), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("apply preserves journal and reports conflict when rollback would overwrite a manual edit", () => {
  const root = tempRoot();
  try {
    write(root, "docs/A.md", "old A\n");
    write(root, "docs/B.md", "old B\n");
    const handle = expectOk(
      stage(
        root,
        [
          { path: "docs/A.md", content: "new A\n" },
          { path: "docs/B.md", content: "new B\n" },
        ],
        { transactionId: "tx-conflict" },
      ),
    );
    const result = applyTransaction(root, handle, {
      hooks: {
        afterReplace: (index) => {
          if (index === 0) write(root, "docs/A.md", "manual A\n");
          if (index === 1) throw new Error("injected failure");
        },
      },
    });
    expectCode(result, "TRANSACTION_CONFLICT");
    assert.equal(read(root, "docs/A.md"), "manual A\n");
    assert.equal(read(root, "docs/B.md"), "new B\n");
    assert.equal(existsSync(join(root, handle.transactionDir, "journal.json")), true);
    const journal = readJournal(root, handle);
    assert.equal(journal.state, "applying");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("recovery rolls back partial uncommitted transactions and supports dry-run", () => {
  const root = tempRoot();
  try {
    write(root, "docs/A.md", "old A\n");
    write(root, "docs/B.md", "old B\n");
    const backup = expectOk(
      allocateBackupPath(root, {
        sourcePath: "docs/A.md",
        transactionId: "tx-recover",
        now: () => NOW,
        randomToken: () => "rec001",
      }),
    );
    const handle = expectOk(
      stage(
        root,
        [
          { path: "docs/A.md", content: "new A\n" },
          { path: "docs/B.md", content: "new B\n" },
          { path: backup.relativePath, content: "old A\n" },
        ],
        { transactionId: "tx-recover" },
      ),
    );
    const journal = readJournal(root, handle);
    journal.state = "applying";
    writeJournal(root, handle, journal);
    write(root, "docs/A.md", "new A\n");
    write(root, backup.relativePath, "old A\n");

    const dry = expectOk(recoverTransactions(root, { dryRun: true }));
    assert.equal(dry.dryRun, true);
    assert.deepEqual(dry.transactionsRolledBack, ["tx-recover"]);
    assert.equal(read(root, "docs/A.md"), "new A\n");
    assert.equal(existsSync(join(root, backup.relativePath)), true);
    assert.equal(existsSync(join(root, handle.transactionDir)), true);

    const real = expectOk(recoverTransactions(root, { dryRun: false }));
    assert.deepEqual(real.transactionsRolledBack, ["tx-recover"]);
    assert.deepEqual(real.conflicts, []);
    assert.equal(read(root, "docs/A.md"), "old A\n");
    assert.equal(read(root, "docs/B.md"), "old B\n");
    assert.equal(existsSync(join(root, backup.relativePath)), false);
    assert.equal(existsSync(join(root, handle.transactionDir)), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("recovery conflict in any target prevents every rollback write and preserves evidence", () => {
  const root = tempRoot();
  try {
    write(root, "docs/A.md", "old A\n");
    write(root, "docs/B.md", "old B\n");
    const handle = expectOk(
      stage(
        root,
        [
          { path: "docs/A.md", content: "new A\n" },
          { path: "docs/B.md", content: "new B\n" },
        ],
        { transactionId: "tx-conflict-preflight" },
      ),
    );
    const journal = readJournal(root, handle);
    journal.state = "applying";
    writeJournal(root, handle, journal);
    write(root, "docs/A.md", "new A\n");
    write(root, "docs/B.md", "manual B\n");

    const report = expectOk(recoverTransactions(root, { dryRun: false }));
    assert.deepEqual(report.transactionsRolledBack, []);
    assert.equal(report.conflicts.length, 1);
    assert.equal(report.conflicts[0]?.includes("docs/B.md"), true);
    assert.equal(read(root, "docs/A.md"), "new A\n");
    assert.equal(read(root, "docs/B.md"), "manual B\n");
    assert.equal(existsSync(join(root, handle.transactionDir, "journal.json")), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("recovery cleans committed transactions only after verifying every new hash", () => {
  const root = tempRoot();
  try {
    write(root, "docs/A.md", "old A\n");
    const handle = expectOk(
      stage(root, [{ path: "docs/A.md", content: "new A\n" }], { transactionId: "tx-committed" }),
    );
    const journal = readJournal(root, handle);
    journal.state = "committed";
    writeJournal(root, handle, journal);
    write(root, "docs/A.md", "new A\n");

    const mismatch = (() => {
      write(root, "docs/A.md", "tampered\n");
      return expectOk(recoverTransactions(root, { dryRun: false }));
    })();
    assert.deepEqual(mismatch.transactionsCleaned, []);
    assert.equal(mismatch.conflicts.length, 1);
    assert.equal(existsSync(join(root, handle.transactionDir, "journal.json")), true);

    write(root, "docs/A.md", "new A\n");
    const dry = expectOk(recoverTransactions(root, { dryRun: true }));
    assert.deepEqual(dry.transactionsCleaned, ["tx-committed"]);
    assert.equal(existsSync(join(root, handle.transactionDir)), true);

    const cleaned = expectOk(recoverTransactions(root, { dryRun: false }));
    assert.deepEqual(cleaned.transactionsCleaned, ["tx-committed"]);
    assert.equal(read(root, "docs/A.md"), "new A\n");
    assert.equal(existsSync(join(root, handle.transactionDir)), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("recovery fails closed on malformed or symlinked journals and inspection reports pending work", () => {
  const root = tempRoot();
  try {
    mkdirSync(join(root, ".dogent/transactions/tx-bad"), { recursive: true });
    write(root, ".dogent/transactions/tx-bad/journal.json", "{broken");
    const report = expectOk(recoverTransactions(root, { dryRun: false }));
    assert.equal(report.conflicts.length, 1);
    assert.equal(report.conflicts[0]?.includes("tx-bad"), true);
    assert.equal(read(root, ".dogent/transactions/tx-bad/journal.json"), "{broken");

    rmSync(join(root, ".dogent/transactions/tx-bad"), { recursive: true, force: true });
    write(root, "target.json", "{}");
    mkdirSync(join(root, ".dogent/transactions/tx-link"), { recursive: true });
    symlinkSync(join(root, "target.json"), join(root, ".dogent/transactions/tx-link/journal.json"));
    const linkReport = expectOk(recoverTransactions(root, { dryRun: false }));
    assert.equal(linkReport.conflicts.length, 1);
    const pending = expectOk(inspectPendingTransactions(root));
    assert.equal(pending.pending, true);
    assert.equal(pending.transactions.length, 1);
    assert.equal(pending.transactions[0]?.state, "invalid");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("inspection treats verified committed journals as non-blocking but mismatches as pending", () => {
  const root = tempRoot();
  try {
    write(root, "docs/A.md", "old A\n");
    const handle = expectOk(
      stage(root, [{ path: "docs/A.md", content: "new A\n" }], { transactionId: "tx-inspect" }),
    );
    const journal = readJournal(root, handle);
    journal.state = "committed";
    writeJournal(root, handle, journal);

    const pendingBefore = expectOk(inspectPendingTransactions(root));
    assert.equal(pendingBefore.pending, true);

    write(root, "docs/A.md", "new A\n");
    const verified = expectOk(inspectPendingTransactions(root));
    assert.equal(verified.pending, false);
    assert.equal(verified.transactions[0]?.state, "committed");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
