import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const manifest = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
);

test("package manifest declares the Node.js ESM package baseline", () => {
  assert.equal(manifest.name, "dogent");
  assert.equal(manifest.version, "0.0.0");
  assert.equal(manifest.type, "module");
  assert.equal(manifest.engines?.node, ">=22");
  assert.equal(
    manifest.scripts?.["test:unit"],
    "node --test tests/bootstrap.test.mjs",
  );
});

test("package manifest defines no postinstall script", () => {
  assert.equal(manifest.scripts?.postinstall, undefined);
});
