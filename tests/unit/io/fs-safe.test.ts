import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  FS_DIAGNOSTIC_CODES,
  ensureDirectorySafe,
  readFileSafe,
  resolveContainedPath,
  resolveRoot,
  writeFileAtomicSafe,
  type FsResult,
} from "../../../src/io/fs-safe.js";

function tempRoot(): string {
  return mkdtempSync(join(tmpdir(), "dogent-fs-safe-"));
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

test("exposes the closed filesystem diagnostic code list", () => {
  assert.deepEqual(FS_DIAGNOSTIC_CODES, [
    "FS_NOT_FOUND",
    "FS_NOT_DIRECTORY",
    "FS_NOT_REGULAR_FILE",
    "FS_SYMLINK",
    "FS_ESCAPE",
    "FS_IO_ERROR",
  ]);
});

test("resolveRoot resolves an existing directory and rejects invalid roots", () => {
  const root = tempRoot();
  try {
    assert.equal(expectOk(resolveRoot(root)), root);
    expectCode(resolveRoot("relative/path"), "FS_IO_ERROR");
    expectCode(resolveRoot(join(root, "missing")), "FS_NOT_FOUND");
    const file = join(root, "file.txt");
    writeFileSync(file, "x");
    expectCode(resolveRoot(file), "FS_NOT_DIRECTORY");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("resolveContainedPath rejects absolute paths, traversal and escapes", () => {
  const root = tempRoot();
  try {
    expectCode(resolveContainedPath(root, "/etc/passwd"), "PATH_ABSOLUTE");
    expectCode(resolveContainedPath(root, "../outside"), "PATH_TRAVERSAL");
    expectCode(resolveContainedPath(root, "a/../../outside"), "PATH_TRAVERSAL");
    assert.equal(expectOk(resolveContainedPath(root, "a/b.txt")), join(root, "a/b.txt"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("resolveContainedPath rejects symlinks that escape the root", () => {
  const root = tempRoot();
  const outside = tempRoot();
  try {
    symlinkSync(outside, join(root, "escape"));
    expectCode(resolveContainedPath(root, "escape/file.txt"), "FS_ESCAPE");
    writeFileSync(join(outside, "f"), "x");
    symlinkSync(join(outside, "f"), join(root, "link"));
    expectCode(resolveContainedPath(root, "link"), "FS_ESCAPE");
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("resolveContainedPath allows an in-root directory symlink but rejects final symlinks", () => {
  const root = tempRoot();
  try {
    mkdirSync(join(root, "real"));
    writeFileSync(join(root, "real", "f.txt"), "hello");
    symlinkSync(join(root, "real"), join(root, "alias"));
    assert.equal(expectOk(resolveContainedPath(root, "alias/f.txt")), join(root, "alias/f.txt"));
    symlinkSync(join(root, "real", "f.txt"), join(root, "final"));
    expectCode(resolveContainedPath(root, "final"), "FS_SYMLINK");
    expectCode(resolveContainedPath(root, "final", { forWrite: true }), "FS_SYMLINK");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("resolveContainedPath rejects a non-directory parent component", () => {
  const root = tempRoot();
  try {
    writeFileSync(join(root, "file"), "x");
    expectCode(resolveContainedPath(root, "file/child"), "FS_NOT_DIRECTORY");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("readFileSafe reads regular files and refuses symlinks and directories", () => {
  const root = tempRoot();
  try {
    writeFileSync(join(root, "f.txt"), "hello");
    assert.equal(expectOk(readFileSafe(root, "f.txt")).toString("utf8"), "hello");
    expectCode(readFileSafe(root, "missing.txt"), "FS_NOT_FOUND");
    mkdirSync(join(root, "dir"));
    expectCode(readFileSafe(root, "dir"), "FS_NOT_REGULAR_FILE");
    symlinkSync(join(root, "f.txt"), join(root, "link.txt"));
    expectCode(readFileSafe(root, "link.txt"), "FS_SYMLINK");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("writeFileAtomicSafe writes bytes, replaces files and creates safe parents", () => {
  const root = tempRoot();
  try {
    assert.equal(expectOk(writeFileAtomicSafe(root, "nested/dir/f.txt", "one")), join(root, "nested/dir/f.txt"));
    assert.equal(readFileSync(join(root, "nested/dir/f.txt"), "utf8"), "one");
    expectOk(writeFileAtomicSafe(root, "nested/dir/f.txt", Buffer.from("two")));
    assert.equal(readFileSync(join(root, "nested/dir/f.txt"), "utf8"), "two");
    assert.deepEqual(
      expectOk(readFileSafe(root, "nested/dir/f.txt")).toString("utf8"),
      "two",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("writeFileAtomicSafe refuses symlink targets and symlink escapes", () => {
  const root = tempRoot();
  const outside = tempRoot();
  try {
    writeFileSync(join(root, "real.txt"), "old");
    symlinkSync(join(root, "real.txt"), join(root, "link.txt"));
    expectCode(writeFileAtomicSafe(root, "link.txt", "new"), "FS_SYMLINK");
    assert.equal(readFileSync(join(root, "real.txt"), "utf8"), "old");
    symlinkSync(outside, join(root, "escape"));
    expectCode(writeFileAtomicSafe(root, "escape/f.txt", "new"), "FS_ESCAPE");
    assert.equal(existsSync(join(outside, "f.txt")), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("ensureDirectorySafe creates directories and rejects conflicting entries", () => {
  const root = tempRoot();
  try {
    assert.equal(expectOk(ensureDirectorySafe(root, "a/b")), join(root, "a/b"));
    writeFileSync(join(root, "file"), "x");
    expectCode(ensureDirectorySafe(root, "file/sub"), "FS_NOT_DIRECTORY");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
