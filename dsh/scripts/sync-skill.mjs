#!/usr/bin/env node
/**
 * Copy the public Needwing skill into this package, and check that the copy
 * still matches. The source is the same tree the other host plugins ship.
 *
 *   node dsh/scripts/sync-skill.mjs          write dsh/skill/
 *   node dsh/scripts/sync-skill.mjs --check  exit 1 when the copy drifted
 */
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { cp } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const packageRoot = resolve(here, "..");
const repoRoot = resolve(packageRoot, "..");
const source = resolve(repoRoot, "plugins/needwing/skills/needwing");
const dest = resolve(packageRoot, "skill");
const pinPath = join(dest, "pin.json");
const check = process.argv[2] === "--check";

if (process.argv.length !== (check ? 3 : 2)) {
  console.error("usage: node dsh/scripts/sync-skill.mjs [--check]");
  process.exit(2);
}

function fail(message) {
  console.error(`sync-skill: ${message}`);
  process.exit(1);
}

function filesUnder(dir) {
  const found = [];
  const walk = (current) => {
    for (const name of readdirSync(current)) {
      const path = join(current, name);
      const info = lstatSync(path);
      if (info.isSymbolicLink()) fail(`refusing a symlink at ${relative(repoRoot, path)}`);
      if (info.isDirectory()) walk(path);
      else found.push(relative(dir, path).split(sep).join("/"));
    }
  };
  if (existsSync(dir)) walk(dir);
  found.sort();
  return found;
}

function hashFiles(dir, files) {
  const hash = createHash("sha256");
  for (const file of files) {
    hash.update(file);
    hash.update("\0");
    hash.update(readFileSync(join(dir, file)));
    hash.update("\0");
  }
  return hash.digest("hex");
}

if (!existsSync(join(source, "SKILL.md"))) fail(`source skill is missing at ${source}`);

const sourceFiles = filesUnder(source);
if (sourceFiles.length === 0) fail("source skill is empty");
const sha256 = hashFiles(source, sourceFiles);
const bundle = JSON.parse(readFileSync(join(source, "plugin-bundle.json"), "utf8"));
const pin = {
  source: "plugins/needwing/skills/needwing",
  plugin: bundle.plugin,
  skill: bundle.skill,
  sha256,
  files: sourceFiles,
};

if (check) {
  if (!existsSync(pinPath)) fail("dsh/skill/pin.json is missing; run sync-skill.mjs");
  const recorded = JSON.parse(readFileSync(pinPath, "utf8"));
  const destFiles = filesUnder(dest).filter((file) => file !== "pin.json");
  const problems = [];
  if (JSON.stringify(recorded) !== JSON.stringify(pin)) problems.push("pin.json does not match the source tree");
  if (destFiles.join("\n") !== sourceFiles.join("\n")) {
    problems.push(`copied files differ\n  source: ${sourceFiles.join(", ")}\n  copy: ${destFiles.join(", ")}`);
  } else if (hashFiles(dest, destFiles) !== sha256) problems.push("copied bytes differ from the source");
  if (problems.length > 0) fail(problems.join("\n"));
  console.log(`sync-skill: ok ${bundle.skill} ${sha256.slice(0, 12)} (${sourceFiles.length} files)`);
} else {
  rmSync(dest, { recursive: true, force: true });
  await cp(source, dest, { recursive: true, dereference: true });
  writeFileSync(pinPath, `${JSON.stringify(pin, null, 2)}\n`);
  console.log(`sync-skill: wrote dsh/skill ${bundle.skill} ${sha256.slice(0, 12)} (${sourceFiles.length} files)`);
}
