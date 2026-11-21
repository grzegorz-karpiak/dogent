import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const ROOT_MANIFEST = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
const ASSET_MANIFEST_PATH = join(ROOT, "assets/opencode-plugin/package.json");
const BUILD_SCRIPT = join(ROOT, "scripts/build-plugin.mjs");
const DIST_BUNDLE = join(ROOT, "dist/opencode-plugin/index.js");
const ALLOWED_INPUT_PREFIXES = [
  "src/opencode-plugin/",
  "src/core/",
  "src/guard/",
  "src/io/",
  "src/opencode/",
];
// Pinned pure-JS runtime dependencies bundled into the self-contained plugin
// package because the copied target has no node_modules or install step.
const ALLOWED_DEPENDENCY_INPUT_PREFIXES = [
  "node_modules/yaml/",
  "node_modules/jsonc-parser/",
];

function isAllowedDependencyInput(input: string): boolean {
  if (ALLOWED_DEPENDENCY_INPUT_PREFIXES.some((prefix) => input.startsWith(prefix))) {
    return true;
  }
  // pnpm layout: node_modules/.pnpm/<name>@.../node_modules/<name>/...
  return (
    input.startsWith("node_modules/.pnpm/") &&
    (input.includes("/node_modules/yaml/") || input.includes("/node_modules/jsonc-parser/"))
  );
}

function isAllowedInput(input: string): boolean {
  return (
    ALLOWED_INPUT_PREFIXES.some((prefix) => input.startsWith(prefix)) ||
    isAllowedDependencyInput(input)
  );
}
const ALLOWED_EXTERNALS = new Set([
  "@opencode/plugin",
  "effect",
  "node:fs",
  "node:path",
  "node:crypto",
  "node:module",
  "node:url",
]);

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "dogent-plugin-build-"));
}

function isAllowedExternal(specifier: string): boolean {
  return (
    specifier === "@opencode/plugin" ||
    specifier === "effect" ||
    specifier.startsWith("effect/") ||
    specifier.startsWith("node:") ||
    ALLOWED_EXTERNALS.has(specifier) ||
    builtinModules.includes(specifier)
  );
}

test("plugin manifest asset has the exact normative shape and root version", () => {
  const manifest = JSON.parse(readFileSync(ASSET_MANIFEST_PATH, "utf8")) as Record<string, unknown>;
  assert.deepEqual(manifest, {
    name: "dogent-opencode-plugin",
    version: ROOT_MANIFEST.version,
    type: "module",
    exports: { ".": "./index.js" },
  });
});

test("build script produces a deterministic externalized ESM bundle independent of cwd", () => {
  const dir = tempDir();
  try {
    const outfile = join(dir, "dist/index.js");
    const metafilePath = join(dir, "meta.json");
    execFileSync(
      process.execPath,
      [BUILD_SCRIPT, "--outfile", outfile, "--metafile", metafilePath],
      { cwd: dir, encoding: "utf8" },
    );

    assert.ok(existsSync(outfile), "bundle output was not written");
    const bundle = readFileSync(outfile, "utf8");
    assert.match(bundle, /from\s+["']@opencode\/plugin["']/);
    assert.ok(!bundle.includes("Plugin.define = "), "host SDK code was bundled");

    const metafile = JSON.parse(readFileSync(metafilePath, "utf8")) as {
      inputs: Record<string, unknown>;
      outputs: Record<
        string,
        { imports: Array<{ path: string; external?: boolean }>; inputs: Record<string, unknown> }
      >;
    };

    const inputs = Object.keys(metafile.inputs);
    assert.ok(inputs.length > 0);
    for (const input of inputs) {
      assert.ok(
        isAllowedInput(input),
        `unexpected bundle input '${input}'`,
      );
      assert.ok(
        !input.startsWith("node_modules/@opencode/") &&
          !input.startsWith("node_modules/effect/"),
        `host runtime input '${input}'`,
      );
    }

    const outputs = Object.entries(metafile.outputs);
    assert.equal(outputs.length, 1);
    for (const [outputPath, output] of outputs) {
      assert.ok(outputPath.endsWith("index.js"), `unexpected output '${outputPath}'`);
      for (const input of Object.keys(output.inputs)) {
        assert.ok(
          isAllowedInput(input),
          `unexpected output input '${input}'`,
        );
      }
      const externals = output.imports.filter((item) => item.external === true);
      assert.ok(externals.some((item) => item.path === "@opencode/plugin"));
      for (const item of output.imports) {
        assert.equal(item.external, true, `bundled import '${item.path}'`);
        assert.ok(isAllowedExternal(item.path), `unexpected external '${item.path}'`);
      }
    }

    assert.ok(existsSync(DIST_BUNDLE), "run npm run build:plugin before this test");
    assert.deepEqual(readdirSync(join(ROOT, "dist/opencode-plugin")), ["index.js"]);
    assert.equal(
      readFileSync(DIST_BUNDLE, "utf8"),
      bundle,
      "committed build output differs from a fresh build",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("copied plugin package does not resolve host externals standalone", () => {
  const dir = tempDir();
  try {
    mkdirSync(join(dir, "pkg"));
    writeFileSync(join(dir, "pkg/index.js"), readFileSync(DIST_BUNDLE));
    writeFileSync(join(dir, "pkg/package.json"), readFileSync(ASSET_MANIFEST_PATH));
    const entryUrl = pathToFileURL(join(dir, "pkg/index.js")).href;
    const result = spawnSync(
      process.execPath,
      ["--input-type=module", "-e", `import(${JSON.stringify(entryUrl)})`],
      { cwd: join(dir, "pkg"), encoding: "utf8" },
    );
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /ERR_MODULE_NOT_FOUND/);
    assert.match(result.stderr, /@opencode\/plugin/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("built bundle default export is the dogent plugin definition", async () => {
  const module = (await import(pathToFileURL(DIST_BUNDLE).href)) as {
    default?: { id?: unknown; setup?: unknown };
  };
  assert.equal(module.default?.id, "dogent");
  assert.equal(typeof module.default?.setup, "function");
});
