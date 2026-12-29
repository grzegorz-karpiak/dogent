import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";

const root = new URL("../", import.meta.url);
const readJson = (path) => JSON.parse(readFileSync(new URL(path, root), "utf8"));
const manifest = readJson("package.json");

test("package manifest declares the publishable package baseline", () => {
  assert.equal(manifest.name, "@grzegorz-karpiak/dogent");
  assert.equal(manifest.type, "module");
  assert.equal(manifest.engines?.node, ">=22");
  assert.equal(manifest.license, "Apache-2.0");
  assert.deepEqual(manifest.bin, { dogent: "./bin/dogent.js" });
  assert.ok(manifest.files.includes("bin/**"));
  assert.ok(manifest.files.includes("dist/**"));
  assert.ok(!manifest.files.includes("src/**"));
  assert.ok(!manifest.files.includes("tests/**"));
});

test("package scripts expose the stable toolchain interface", () => {
  for (const name of [
    "build",
    "typecheck",
    "build:test",
    "test:unit",
    "test:integration",
    "lint",
  ]) {
    assert.equal(typeof manifest.scripts?.[name], "string", `missing script ${name}`);
  }
  assert.match(manifest.scripts["test:unit"], /node --test/);
  assert.match(manifest.scripts.lint, /biome lint/);
});

test("toolchain dependencies use the current pinned baseline", () => {
  assert.equal(manifest.dependencies?.["jsonc-parser"], "3.3.1");
  assert.equal(manifest.dependencies?.yaml, "2.9.1");
  assert.equal(manifest.devDependencies?.typescript, "7.1.2");
  assert.equal(manifest.devDependencies?.["@types/node"], "26.6.12");
  assert.equal(manifest.devDependencies?.esbuild, "0.28.2");
  assert.equal(manifest.devDependencies?.["@biomejs/biome"], "2.6.11");
  assert.equal(manifest.devDependencies?.["@opencode/plugin"], "2.5.1");
  assert.equal(manifest.devDependencies?.eslint, undefined);
  assert.equal(manifest.devDependencies?.prettier, undefined);
});

test("TypeScript configs and ignore rules are present", () => {
  for (const path of ["tsconfig.json", "tsconfig.build.json", "tsconfig.test.json"]) {
    assert.ok(existsSync(new URL(path, root)), `${path} missing`);
    readJson(path);
  }
  assert.equal(readJson("tsconfig.test.json").compilerOptions.outDir, "dist-test");
  const gitignoreLines = readFileSync(new URL(".gitignore", root), "utf8").split(/\r?\n/);
  for (const entry of ["node_modules/", "dist/", "dist-test/"]) {
    assert.ok(gitignoreLines.includes(entry), `.gitignore missing ${entry}`);
  }
});
