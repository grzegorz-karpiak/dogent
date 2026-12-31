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
const DIST_TUI_BUNDLE = join(ROOT, "dist/opencode-plugin/tui.js");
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
  "@opencode/plugin/tui",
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
    specifier === "@opencode/plugin/tui" ||
    specifier.startsWith("@opencode/plugin") ||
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
    exports: { ".": "./index.js", "./tui": "./tui.js" },
  });
});

test("build script produces deterministic externalized ESM bundles independent of cwd", () => {
  const dir = tempDir();
  try {
    const outdir = join(dir, "dist");
    const metafilePath = join(dir, "meta.json");
    execFileSync(
      process.execPath,
      [BUILD_SCRIPT, "--outdir", outdir, "--metafile", metafilePath],
      { cwd: dir, encoding: "utf8" },
    );

    const serverOut = join(outdir, "index.js");
    const tuiOut = join(outdir, "tui.js");
    assert.ok(existsSync(serverOut), "server bundle output was not written");
    assert.ok(existsSync(tuiOut), "tui bundle output was not written");
    const serverBundle = readFileSync(serverOut, "utf8");
    const tuiBundle = readFileSync(tuiOut, "utf8");
    assert.match(serverBundle, /from\s+["']@opencode\/plugin["']/);
    assert.match(tuiBundle, /id:\s*["']dogent["']/);
    assert.match(tuiBundle, /dogent\.command/);
    assert.ok(!serverBundle.includes("Plugin.define = "), "host SDK code was bundled (server)");

    const metafile = JSON.parse(readFileSync(metafilePath, "utf8")) as {
      outputs: Array<{
        name: string;
        metafile: {
          inputs: Record<string, unknown>;
          outputs: Record<string, { imports: Array<{ path: string; external?: boolean }>; inputs: Record<string, unknown> }>;
        };
      }>;
    };
    assert.equal(metafile.outputs.length, 2);
    const byName = new Map(metafile.outputs.map((o) => [o.name, o.metafile]));
    for (const [name, requiredExternal] of [["server", "@opencode/plugin"], ["tui", null]] as const) {
      const meta = byName.get(name);
      assert.ok(meta, `missing metafile for ${name}`);
      const inputs = Object.keys(meta.inputs);
      assert.ok(inputs.length > 0);
      for (const input of inputs) {
        assert.ok(isAllowedInput(input), `unexpected bundle input '${input}'`);
        assert.ok(
          !input.startsWith("node_modules/@opencode/") && !input.startsWith("node_modules/effect/"),
          `host runtime input '${input}'`,
        );
      }
      const outputs = Object.entries(meta.outputs);
      assert.equal(outputs.length, 1);
      for (const [outputPath, output] of outputs) {
        assert.ok(outputPath.endsWith(".js"), `unexpected output '${outputPath}'`);
        for (const input of Object.keys(output.inputs)) {
          assert.ok(isAllowedInput(input), `unexpected output input '${input}'`);
        }
        const externals = output.imports.filter((item) => item.external === true);
        if (requiredExternal !== null) {
          assert.ok(externals.some((item) => item.path === requiredExternal));
        }
        for (const item of output.imports) {
          assert.equal(item.external, true, `bundled import '${item.path}'`);
          assert.ok(isAllowedExternal(item.path), `unexpected external '${item.path}'`);
        }
      }
    }

    assert.ok(existsSync(DIST_BUNDLE), "run npm run build:plugin before this test");
    assert.ok(existsSync(DIST_TUI_BUNDLE), "run npm run build:plugin before this test");
    assert.deepEqual(readdirSync(join(ROOT, "dist/opencode-plugin")).sort(), ["index.js", "tui.js"]);
    assert.equal(readFileSync(DIST_BUNDLE, "utf8"), serverBundle, "committed server build output differs from a fresh build");
    assert.equal(readFileSync(DIST_TUI_BUNDLE, "utf8"), tuiBundle, "committed tui build output differs from a fresh build");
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

test("built server bundle default export is the dogent plugin definition", async () => {
  const module = (await import(pathToFileURL(DIST_BUNDLE).href)) as {
    default?: { id?: unknown; setup?: unknown };
  };
  assert.equal(module.default?.id, "dogent");
  assert.equal(typeof module.default?.setup, "function");
});

test("built tui bundle default export is the dogent TUI plugin definition", async () => {
  const module = (await import(pathToFileURL(DIST_TUI_BUNDLE).href)) as {
    default?: { id?: unknown; setup?: unknown };
  };
  assert.equal(module.default?.id, "dogent");
  assert.equal(typeof module.default?.setup, "function");
});

test("built tui plugin registers a global dogent slash command layer", async () => {
  const module = (await import(pathToFileURL(DIST_TUI_BUNDLE).href)) as {
    default?: { setup?: (ctx: unknown) => Promise<void> };
  };
  const layers: unknown[] = [];
  const ctx = {
    keymap: {
      layer(factory: () => unknown) {
        layers.push(factory());
      },
    },
  };
  await module.default?.setup?.(ctx);
  assert.equal(layers.length, 1);
  const layer = layers[0] as {
    mode?: unknown;
    commands?: Array<{ id?: unknown; slash?: { name?: unknown; arguments?: unknown } }>;
  };
  assert.equal(layer.mode, "global");
  assert.equal(layer.commands?.length, 1);
  assert.equal(layer.commands?.[0]?.id, "dogent.command");
  assert.deepEqual(layer.commands?.[0]?.slash, { name: "dogent", arguments: true });
});
