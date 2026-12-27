// A deploy drops any binding that wrangler.jsonc does not list, so every
// binding the Worker reads must be declared there.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const config = JSON.parse(
  readFileSync(join(ROOT, "wrangler.jsonc"), "utf8").replace(/^\s*\/\/.*$/gm, "")
);

const used = new Set();
for (const dir of ["worker", "functions"]) {
  for (const file of readdirSync(join(ROOT, dir), { recursive: true })) {
    if (!file.endsWith(".js")) continue;
    const src = readFileSync(join(ROOT, dir, file), "utf8");
    for (const [, name] of src.matchAll(/\benv\.(\w+_KV|AI|SEB|ASSETS)\b/g)) used.add(name);
  }
}

test("wrangler.jsonc declares every binding the Worker reads", () => {
  const declared = [
    config.assets.binding,
    config.ai.binding,
    ...config.kv_namespaces.map((n) => n.binding),
    ...config.send_email.map((e) => e.name),
  ];
  assert.deepEqual(declared.sort(), [...used].sort());
});

test("each KV binding has its own real namespace id", () => {
  const ids = config.kv_namespaces.map((n) => n.id);
  for (const id of ids) assert.match(id, /^[0-9a-f]{32}$/);
  assert.equal(new Set(ids).size, ids.length);
});
