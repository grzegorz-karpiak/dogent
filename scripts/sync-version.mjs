import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const pkgPath = join(root, "package.json");
const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
const version = pkg.version;
if (typeof version !== "string" || version.length === 0) {
  throw new Error("package.json version is missing");
}

function updateJsonVersion(path) {
  if (!existsSync(path)) return false;
  const data = JSON.parse(readFileSync(path, "utf8"));
  if (data.version === version) return false;
  data.version = version;
  writeFileSync(path, JSON.stringify(data, null, 2) + "\n");
  return true;
}

function updateReadmeBadge(path) {
  if (!existsSync(path)) return false;
  const text = readFileSync(path, "utf8");
  const badge = `https://img.shields.io/badge/version-${version.replace(/-/g, "--")}-blue`;
  let next = text.replace(
    /https:\/\/img\.shields\.io\/badge\/version-[^)]*-blue/g,
    badge,
  );
  // Keep the inline "public beta (`x.y.z`)" mention in sync when present.
  next = next.replace(/public beta \(`[^`]+`\)/g, `public beta (\`${version}\`)`);
  // Keep package-hosted asset URLs pinned to the published package version.
  next = next.replace(
    /https:\/\/cdn\.jsdelivr\.net\/npm\/@grzegorz-karpiak\/dogent@[^/]+\/assets\//g,
    `https://cdn.jsdelivr.net/npm/@grzegorz-karpiak/dogent@${version}/assets/`,
  );
  if (next === text) return false;
  writeFileSync(path, next);
  return true;
}

const changed = [];
const pluginManifest = "assets/opencode-plugin/package.json";
if (updateJsonVersion(join(root, pluginManifest))) changed.push(pluginManifest);
if (updateReadmeBadge(join(root, "README.md"))) changed.push("README.md");

console.log(`sync-version: ${version}`);
for (const file of changed) console.log(`  updated ${file}`);
if (changed.length === 0) console.log("  no changes");
