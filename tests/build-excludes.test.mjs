// Repo tooling must not be published as site content.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const TOOLING = ["tests", "scripts", "docs", "worker", "package.json", "package-lock.json"];

test("_config.yml excludes repo tooling from the build", () => {
  const cfg = readFileSync(join(ROOT, "_config.yml"), "utf8");
  const block = cfg.split(/^exclude:\s*$/m)[1] || "";
  const listed = new Set([...block.matchAll(/^\s+-\s+(\S+)\s*$/gm)].map((m) => m[1]));
  for (const t of TOOLING) assert.ok(listed.has(t), `exclude is missing ${t}`);
});

test("a fresh build does not publish repo tooling", { skip: !process.env.SITE_DIR && "set SITE_DIR to a fresh build" }, () => {
  for (const t of TOOLING) assert.ok(!existsSync(join(process.env.SITE_DIR, t)), `${t} is published in the build`);
});
