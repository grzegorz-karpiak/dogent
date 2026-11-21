import { build } from "esbuild";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const DEFAULT_OUTFILE = join(ROOT, "dist/opencode-plugin/index.js");
const ENTRY_POINT = "src/opencode-plugin/index.ts";
const MANIFEST_PATH = "assets/opencode-plugin/package.json";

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

function isAllowedDependencyInput(input) {
  if (ALLOWED_DEPENDENCY_INPUT_PREFIXES.some((prefix) => input.startsWith(prefix))) {
    return true;
  }
  // pnpm layout: node_modules/.pnpm/<name>@.../node_modules/<name>/...
  return (
    input.startsWith("node_modules/.pnpm/") &&
    (input.includes("/node_modules/yaml/") || input.includes("/node_modules/jsonc-parser/"))
  );
}

function isAllowedInput(input) {
  return (
    ALLOWED_INPUT_PREFIXES.some((prefix) => input.startsWith(prefix)) ||
    isAllowedDependencyInput(input)
  );
}

const BUILTINS = new Set([
  ...builtinModules,
  ...builtinModules.map((name) => `node:${name}`),
]);

function isAllowedExternal(specifier) {
  return (
    specifier === "@opencode/plugin" ||
    specifier === "effect" ||
    specifier.startsWith("effect/") ||
    specifier.startsWith("node:") ||
    BUILTINS.has(specifier)
  );
}

function fail(message) {
  process.stderr.write(`build-plugin: ${message}\n`);
  process.exit(1);
}

function parseArgs(argv) {
  let outfile = DEFAULT_OUTFILE;
  let metafilePath = null;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--outfile" || arg === "--metafile") {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("--")) {
        fail(`${arg} requires a path`);
      }
      if (arg === "--outfile") outfile = isAbsolute(value) ? value : resolve(process.cwd(), value);
      else metafilePath = isAbsolute(value) ? value : resolve(process.cwd(), value);
      index += 1;
    } else {
      fail(`unknown argument '${arg}'`);
    }
  }
  return { outfile, metafilePath };
}

function validateManifest() {
  const rootManifest = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  const manifest = JSON.parse(readFileSync(join(ROOT, MANIFEST_PATH), "utf8"));
  const expected = {
    name: "dogent-opencode-plugin",
    version: rootManifest.version,
    type: "module",
    exports: { ".": "./index.js" },
  };
  const keys = Object.keys(manifest).sort();
  const expectedKeys = Object.keys(expected).sort();
  if (JSON.stringify(keys) !== JSON.stringify(expectedKeys)) {
    fail(
      `${MANIFEST_PATH} must contain exactly ${expectedKeys.join(", ")}; got ${keys.join(", ")}`,
    );
  }
  for (const key of expectedKeys) {
    if (JSON.stringify(manifest[key]) !== JSON.stringify(expected[key])) {
      fail(
        `${MANIFEST_PATH} field '${key}' must be ${JSON.stringify(expected[key])}; got ${JSON.stringify(manifest[key])}`,
      );
    }
  }
}

function normalizeInput(input) {
  return input.split(sep).join("/");
}

function normalizeBundledPath(value) {
  return value
    .replace(/node_modules\/\.pnpm\/yaml@[^/]+\/node_modules\/yaml\//g, "node_modules/yaml/")
    .replace(/node_modules\/\.pnpm\/jsonc-parser@[^/]+\/node_modules\/jsonc-parser\//g, "node_modules/jsonc-parser/");
}

function normalizeMetafile(metafile) {
  const inputs = {};
  for (const [key, value] of Object.entries(metafile.inputs ?? {})) {
    inputs[normalizeBundledPath(key)] = value;
  }
  const outputs = {};
  for (const [key, value] of Object.entries(metafile.outputs ?? {})) {
    const normalizedOutput = { ...value };
    if (value.inputs) {
      const outInputs = {};
      for (const [ik, iv] of Object.entries(value.inputs)) {
        outInputs[normalizeBundledPath(ik)] = iv;
      }
      normalizedOutput.inputs = outInputs;
    }
    outputs[normalizeBundledPath(key)] = normalizedOutput;
  }
  return { ...metafile, inputs, outputs };
}

function validateMetafile(metafile) {
  const inputs = Object.keys(metafile.inputs ?? {});
  if (inputs.length === 0) fail("metafile contains no bundle inputs");
  for (const input of inputs) {
    const normalized = normalizeInput(relative(ROOT, resolve(ROOT, input)));
    if (
      normalized.startsWith("..") ||
      !isAllowedInput(normalized)
    ) {
      fail(`bundle input '${input}' is outside the allowed Dōgent source set`);
    }
  }

  const outputs = Object.entries(metafile.outputs ?? {});
  if (outputs.length !== 1) {
    fail(`expected exactly one bundle output; got ${outputs.length}`);
  }
  for (const [outputPath, output] of outputs) {
    for (const imported of output.imports ?? []) {
      if (!imported.external) {
        fail(`output '${outputPath}' bundles non-external import '${imported.path}'`);
      }
      if (!isAllowedExternal(imported.path)) {
        fail(`unexpected external import '${imported.path}'`);
      }
    }
    if (!(output.imports ?? []).some((imported) => imported.path === "@opencode/plugin")) {
      fail("bundle must keep '@opencode/plugin' as an external import");
    }
  }
}

async function main() {
  const { outfile, metafilePath } = parseArgs(process.argv.slice(2));
  validateManifest();

  let result;
  try {
    result = await build({
      absWorkingDir: ROOT,
      entryPoints: [ENTRY_POINT],
      outfile,
      bundle: true,
      write: true,
      format: "esm",
      platform: "node",
      target: "node22",
      // Prefer the ESM entry of pinned runtime deps (jsonc-parser/yaml) so the
      // self-contained bundle has no UMD dynamic requires.
      mainFields: ["module", "main"],
      // yaml@2.9.1 ships CJS for Node; provide a real require so its builtin
      // requires resolve in the ESM bundle without bundling host code.
      banner: {
        js: 'import { createRequire as __dogentCreateRequire } from "node:module"; const require = __dogentCreateRequire(import.meta.url);',
      },
      external: ["@opencode/plugin", "effect", "effect/*"],
      metafile: true,
      logLevel: "silent",
    });
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }

  const metafile = normalizeMetafile(result.metafile);
  validateMetafile(metafile);

  const bundle = normalizeBundledPath(readFileSync(outfile, "utf8"));
  writeFileSync(outfile, bundle, "utf8");

  if (metafilePath !== null) {
    mkdirSync(dirname(metafilePath), { recursive: true });
    writeFileSync(metafilePath, `${JSON.stringify(metafile, null, 2)}\n`, "utf8");
  }
}

await main();
