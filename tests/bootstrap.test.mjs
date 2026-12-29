import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const manifest = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
);

test("package manifest declares the Node.js ESM package baseline", () => {
  assert.equal(manifest.name, "@grzegorz-karpiak/dogent");
  assert.match(manifest.version, /^\d+\.\d+\.\d+/);
  assert.equal(manifest.type, "module");
  assert.equal(manifest.engines?.node, ">=22");
  assert.match(manifest.scripts?.["test:unit"] ?? "", /^node --test\b/);
});

test("package manifest defines no postinstall script", () => {
  assert.equal(manifest.scripts?.postinstall, undefined);
});
