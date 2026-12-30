import assert from "node:assert/strict";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const { runCli } = await import(new URL("../../src/cli.js", import.meta.url).href);
const { createInitCommand } = await import(
  new URL("../../src/commands/init.js", import.meta.url).href
);
const { handlePermissionEvent } = await import(
  new URL("../../src/opencode-plugin/hook.js", import.meta.url).href
);
const { acquireCliLock, releaseCliLock } = await import(
  new URL("../../src/io/lock.js", import.meta.url).href
);
const {
  inspectPendingTransactions,
  recoverTransactions,
  stageTransaction,
} = await import(new URL("../../src/io/transaction.js", import.meta.url).href);

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const PACKAGE_VERSION = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version as string;

function tempDir(prefix: string): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

function writeFile(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

function realAssetPackage(): string {
  const root = tempDir("dogent-plugin-trust-pkg-");
  cpSync(join(ROOT, "assets"), join(root, "assets"), { recursive: true });
  writeFile(join(root, "package.json"), `${JSON.stringify({ name: "@grzegorz-karpiak/dogent", version: PACKAGE_VERSION, type: "module" })}\n`);
  writeFile(join(root, "dist/opencode-plugin/index.js"), "export default function fixture() {}\n");
  writeFile(join(root, "dist/opencode-plugin/tui.js"), "export default function tuiFixture() {}\n");
  return root;
}

async function installedProject(): Promise<string> {
  const pkg = realAssetPackage();
  const root = tempDir("dogent-plugin-trust-project-");
  writeFile(join(root, "opencode.jsonc"), "{}\n");
  const result = await runCli(["init", "--yes", "--json"], {
    cwd: root,
    registry: [createInitCommand({ packageRoot: pkg })],
    stdout: () => {},
    stderr: () => {},
  });
  assert.equal(result.exitCode, 0, JSON.stringify(result.response));
  // Ordinary executor edits are the unit under test, not the approved-PLAN gate.
  const configPath = join(root, "dogent.config.json");
  const config = JSON.parse(readFileSync(configPath, "utf8"));
  config.workflow.gate.enabled = false;
  writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`);
  return root;
}

function editEvent(): { action: string; agent: string; resources: string[]; effect: string; message?: string } {
  return {
    action: "edit",
    agent: "dogent-executor",
    resources: ["src/app.ts"],
    effect: "allow",
  };
}

function outcome(root: string): { effect: string; message?: string } {
  const event = editEvent();
  handlePermissionEvent(event, root);
  return { effect: event.effect, message: event.message };
}

function treeSnapshot(directory: string): Record<string, string> {
  const result: Record<string, string> = {};
  const visit = (current: string, prefix: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const relative = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      const absolute = join(current, entry.name);
      if (entry.isDirectory()) {
        result[`${relative}/`] = "dir";
        visit(absolute, relative);
      } else {
        result[relative] = readFileSync(absolute).toString("base64");
      }
    }
  };
  visit(directory, "");
  return result;
}

test("a real CLI lock and staged journal deny edits without running recovery", async () => {
  const root = await installedProject();
  assert.equal(outcome(root).effect, "allow");

  const lock = acquireCliLock(root, { command: "sync" });
  assert.equal(lock.ok, true, JSON.stringify(lock));
  if (!lock.ok) return;
  const locked = outcome(root);
  assert.equal(locked.effect, "deny");
  assert.ok((locked.message ?? "").length > 0);
  assert.equal(readFileSync(join(root, ".dogent/cli.lock"), "utf8").length > 0, true);

  const released = releaseCliLock(root, lock.value);
  assert.equal(released.ok, true, JSON.stringify(released));
  assert.equal(outcome(root).effect, "allow");

  const staged = stageTransaction(root, {
    command: "sync",
    targets: [{ path: "src/app.ts", content: "export const value = 1;\n" }],
  });
  assert.equal(staged.ok, true, JSON.stringify(staged));
  if (!staged.ok) return;
  const transactionDir = join(root, staged.value.transactionDir);
  const before = treeSnapshot(transactionDir);
  const journalDenied = outcome(root);
  assert.equal(journalDenied.effect, "deny");
  assert.deepEqual(treeSnapshot(transactionDir), before);
  const pending = inspectPendingTransactions(root);
  assert.equal(pending.ok, true);
  if (pending.ok) assert.equal(pending.value.pending, true);

  const recovered = recoverTransactions(root);
  assert.equal(recovered.ok, true, JSON.stringify(recovered));
  if (recovered.ok) {
    assert.deepEqual(recovered.value.transactionsRolledBack, [staged.value.transactionId]);
  }
  assert.equal(outcome(root).effect, "allow");
});

test("a verified committed journal allows edits until a target drifts, then recovery refuses", async () => {
  const root = await installedProject();
  const content = "export const value = 2;\n";
  const staged = stageTransaction(root, {
    command: "sync",
    targets: [{ path: "src/app.ts", content }],
  });
  assert.equal(staged.ok, true, JSON.stringify(staged));
  if (!staged.ok) return;

  // Reproduce a crash after replacements and the durable committed marker but
  // before cleanup: target equals stagedHash, journal state is committed.
  writeFile(join(root, "src/app.ts"), content);
  const journalPath = join(root, staged.value.transactionDir, "journal.json");
  const journal = JSON.parse(readFileSync(journalPath, "utf8"));
  journal.state = "committed";
  writeFile(journalPath, `${JSON.stringify(journal, null, 2)}\n`);

  assert.equal(outcome(root).effect, "allow");

  writeFile(join(root, "src/app.ts"), "manual change after commit\n");
  assert.equal(outcome(root).effect, "deny");

  const recovered = recoverTransactions(root);
  assert.equal(recovered.ok, true, JSON.stringify(recovered));
  if (recovered.ok) {
    assert.equal(recovered.value.conflicts.length > 0, true);
    assert.deepEqual(recovered.value.transactionsCleaned, []);
  }
  assert.equal(
    readdirSync(join(root, ".dogent/transactions")).includes(staged.value.transactionId),
    true,
  );
});
