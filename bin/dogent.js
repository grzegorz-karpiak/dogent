#!/usr/bin/env node
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const candidates = [
  join(packageRoot, "dist", "cli.js"),
  join(packageRoot, "dist-test", "src", "cli.js"),
];
const entry = candidates.find((candidate) => existsSync(candidate));

if (entry === undefined) {
  process.stderr.write("dogent: built CLI not found. Run npm run build.\n");
  process.exitCode = 2;
} else {
  const { runCli } = await import(pathToFileURL(entry).href);
  const result = await runCli(process.argv.slice(2));
  process.exitCode = result.exitCode;
}
