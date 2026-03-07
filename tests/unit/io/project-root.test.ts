import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  PERMANENT_MARKERS,
  PROJECT_ROOT_DIAGNOSTIC_CODES,
  RECOVERY_MARKERS,
  discoverProjectBoundary,
  type ProjectBoundaryResult,
} from "../../../src/io/project-root.js";

function tempRoot(): string {
  return realpathSync(mkdtempSync(join(tmpdir(), "dogent-root-")));
}

function mark(dir: string, name: string): void {
  mkdirSync(join(dir, name, ".."), { recursive: true });
  writeFileSync(join(dir, name), "{}");
}

function expectOk(result: ProjectBoundaryResult) {
  if (!result.ok) {
    throw new Error(`expected ok, got ${result.diagnostics.map((d) => d.code).join(",")}`);
  }
  return result.boundary;
}

function expectCode(result: ProjectBoundaryResult, code: string): void {
  if (result.ok) {
    throw new Error(`expected ${code}, got ok`);
  }
  assert.equal(result.diagnostics[0].code, code);
}

test("exposes the permanent and recovery marker lists", () => {
  assert.deepEqual(PERMANENT_MARKERS, ["dogent.config.json", "dogent.lock.json"]);
  assert.deepEqual(RECOVERY_MARKERS, [".dogent/transactions", ".dogent/cli.lock"]);
  assert.deepEqual(PROJECT_ROOT_DIAGNOSTIC_CODES, [
    "PROJECT_ROOT_INVALID",
    "PROJECT_ROOT_NOT_FOUND",
    "PROJECT_ROOT_NOT_DIRECTORY",
    "PROJECT_ROOT_IO_ERROR",
  ]);
});

test("rejects invalid, missing and non-directory start paths", () => {
  const root = tempRoot();
  try {
    expectCode(discoverProjectBoundary(""), "PROJECT_ROOT_INVALID");
    expectCode(discoverProjectBoundary("relative/path"), "PROJECT_ROOT_INVALID");
    expectCode(discoverProjectBoundary(join(root, "missing")), "PROJECT_ROOT_NOT_FOUND");
    const file = join(root, "file.txt");
    writeFileSync(file, "x");
    expectCode(discoverProjectBoundary(file), "PROJECT_ROOT_NOT_DIRECTORY");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("returns none with the resolved start directory when no marker exists", () => {
  const root = tempRoot();
  try {
    const child = join(root, "a/b");
    mkdirSync(child, { recursive: true });
    const boundary = expectOk(discoverProjectBoundary(child));
    assert.equal(boundary.kind, "none");
    assert.equal(boundary.root, child);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("finds an installed root with both permanent markers from a nested start", () => {
  const root = tempRoot();
  try {
    mark(root, "dogent.config.json");
    mark(root, "dogent.lock.json");
    const child = join(root, "packages/app/src");
    mkdirSync(child, { recursive: true });
    const boundary = expectOk(discoverProjectBoundary(child));
    assert.equal(boundary.kind, "installed");
    assert.equal(boundary.root, root);
    assert.deepEqual(boundary.markers, {
      config: true,
      lock: true,
      transactions: false,
      cliLock: false,
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("stops at a nearer incomplete installation instead of falling back", () => {
  const root = tempRoot();
  try {
    mark(root, "dogent.config.json");
    mark(root, "dogent.lock.json");
    const inner = join(root, "inner");
    mkdirSync(inner);
    mark(inner, "dogent.config.json");
    const deep = join(inner, "deep");
    mkdirSync(deep);
    const boundary = expectOk(discoverProjectBoundary(deep));
    assert.equal(boundary.kind, "incomplete");
    assert.equal(boundary.root, inner);
    assert.equal(boundary.markers.config, true);
    assert.equal(boundary.markers.lock, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("stops at the nearest installed root even when an outer installation exists", () => {
  const root = tempRoot();
  try {
    mark(root, "dogent.config.json");
    mark(root, "dogent.lock.json");
    const inner = join(root, "inner");
    mkdirSync(inner);
    writeFileSync(join(inner, "dogent.lock.json"), "{}");
    mark(inner, "dogent.config.json");
    const boundary = expectOk(discoverProjectBoundary(inner));
    assert.equal(boundary.kind, "installed");
    assert.equal(boundary.root, inner);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("install mode ignores recovery markers; recovery mode stops at a recovery-only boundary", () => {
  const root = tempRoot();
  try {
    mark(root, "dogent.config.json");
    mark(root, "dogent.lock.json");
    const inner = join(root, "inner");
    mkdirSync(join(inner, ".dogent/transactions"), { recursive: true });
    const install = expectOk(discoverProjectBoundary(inner));
    assert.equal(install.kind, "installed");
    assert.equal(install.root, root);

    const recovery = expectOk(
      discoverProjectBoundary(inner, { includeRecoveryMarkers: true }),
    );
    assert.equal(recovery.kind, "recovery-only");
    assert.equal(recovery.root, inner);
    assert.equal(recovery.markers.transactions, true);
    assert.equal(recovery.markers.config, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("recovery mode does not skip a nearer recovery-only marker for an outer installation", () => {
  const root = tempRoot();
  try {
    mark(root, "dogent.config.json");
    mark(root, "dogent.lock.json");
    const inner = join(root, "inner");
    mkdirSync(join(inner, ".dogent"), { recursive: true });
    writeFileSync(join(inner, ".dogent/cli.lock"), "{}");
    mkdirSync(join(inner, "sub"));
    const boundary = expectOk(
      discoverProjectBoundary(join(inner, "sub"), { includeRecoveryMarkers: true }),
    );
    assert.equal(boundary.kind, "recovery-only");
    assert.equal(boundary.root, inner);
    assert.equal(boundary.markers.cliLock, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a permanent marker wins over recovery markers in the same directory", () => {
  const root = tempRoot();
  try {
    mark(root, "dogent.config.json");
    mark(root, "dogent.lock.json");
    mkdirSync(join(root, ".dogent/transactions"), { recursive: true });
    writeFileSync(join(root, ".dogent/cli.lock"), "{}");
    const boundary = expectOk(
      discoverProjectBoundary(root, { includeRecoveryMarkers: true }),
    );
    assert.equal(boundary.kind, "installed");
    assert.equal(boundary.markers.transactions, true);
    assert.equal(boundary.markers.cliLock, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("resolves a symlinked start directory to its real path", () => {
  const root = tempRoot();
  const outside = tempRoot();
  try {
    mark(outside, "dogent.config.json");
    mark(outside, "dogent.lock.json");
    mkdirSync(join(root, "real"), { recursive: true });
    symlinkSync(outside, join(root, "link"));
    const boundary = expectOk(discoverProjectBoundary(join(root, "link")));
    assert.equal(boundary.kind, "installed");
    assert.equal(boundary.root, outside);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});
