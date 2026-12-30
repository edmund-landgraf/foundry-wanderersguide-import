import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf]);

function foundryManifestPaths() {
  const paths = ["module.json"];
  for (const name of readdirSync(join(root, "manifests"))) {
    if (name.endsWith(".json")) paths.push(join("manifests", name));
  }
  const modulesDir = join(root, "modules");
  if (existsSync(modulesDir)) {
    for (const name of readdirSync(modulesDir, { withFileTypes: true })) {
      if (!name.isDirectory()) continue;
      const rel = join("modules", name.name, "module.json");
      if (existsSync(join(root, rel))) paths.push(rel);
    }
  }
  return paths;
}

test("Foundry manifests are UTF-8 JSON without a BOM", () => {
  const paths = foundryManifestPaths();
  assert.ok(paths.includes("module.json"));
  assert.ok(paths.some((p) => p.startsWith("manifests/") || p.startsWith("manifests\\")));
  for (const rel of paths) {
    const buf = readFileSync(join(root, rel));
    assert.equal(buf.subarray(0, 3).equals(UTF8_BOM), false, `${rel} starts with a UTF-8 BOM`);
    const text = buf.toString("utf8");
    assert.equal(text.charCodeAt(0) === 0xfeff, false, `${rel} starts with U+FEFF`);
    assert.doesNotThrow(() => JSON.parse(text), `${rel} is not valid JSON`);
  }
});

test("release packaging writes Foundry manifests as UTF-8 without a BOM", () => {
  const script = readFileSync(join(root, "tools/release-module.ps1"), "utf8");
  assert.match(script, /UTF8Encoding \$false/);
  assert.match(script, /0xEF/);
  assert.match(script, /WriteAllBytes/);
  assert.doesNotMatch(script, /Set-Content[^\n]*-Encoding\s+utf8/i);
  assert.doesNotMatch(script, /Out-File[^\n]*-Encoding\s+utf8/i);
});
