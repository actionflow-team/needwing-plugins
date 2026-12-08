// Checks the package the way a user gets it: the tarball has what it needs and nothing else, and installing it gives a working
// `needwing-receiver`. Used by CI and by the publish workflow.
//
//   node scripts/check-pack.mjs                  packs the current tree (npm pack runs the build), then checks
//   node scripts/check-pack.mjs --tarball FILE   checks that tarball (the one the publish workflow uploads)
//
// Scratch files go under TMPDIR (os.tmpdir()) and are removed at the end.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const scratch = mkdtempSync(join(tmpdir(), "receiver-pack-"));
const npm = process.platform === "win32" ? "npm.cmd" : "npm";
const run = (command, args, options = {}) => execFileSync(command, args, { encoding: "utf8", ...options });

try {
  const arg = process.argv.indexOf("--tarball");
  let tarball;
  if (arg !== -1) {
    tarball = resolve(process.argv[arg + 1] ?? "");
  } else {
    const [packed] = JSON.parse(run(npm, ["pack", "--json", "--pack-destination", scratch], { cwd: root }));
    tarball = join(scratch, packed.filename);
  }

  const list = run("tar", ["-tzf", tarball]).split("\n").filter(Boolean).map((entry) => entry.replace(/^package\//, ""));
  for (const need of ["package.json", "README.md", "LICENSE", "lib/bin.js", "lib/cli.js", "lib/adapter.js", "lib/adapters/codex.js", "lib/adapters/antigravity.js"]) {
    assert.ok(list.includes(need), `the tarball is missing ${need}`);
  }
  for (const entry of list) {
    assert.ok(!/^(src|test|scripts)\//.test(entry) && !entry.endsWith(".tgz") && entry !== "DEVELOPING.md" && entry !== "tsconfig.json", `the tarball must not contain ${entry}`);
  }
  assert.equal(basename(tarball), `needwing-receiver-${pkg.version}.tgz`, "unexpected tarball name (the install command in the README depends on it)");

  // Install it like the owner will, into a scratch prefix, and run the installed bin.
  const prefix = join(scratch, "prefix");
  run(npm, ["install", "-g", "--prefix", prefix, "--ignore-scripts", "--no-audit", "--no-fund", tarball]);
  const bin = process.platform === "win32" ? join(prefix, "needwing-receiver.cmd") : join(prefix, "bin", "needwing-receiver");
  const env = { ...process.env, NEEDWING_RECEIVER_CONFIG: join(scratch, "none", "receiver.json") };
  const help = run(bin, ["--help"], { env });
  assert.match(help, /needwing-receiver pair/);
  assert.match(help, /needwing-receiver run/);
  const status = run(bin, ["status"], { env });
  assert.match(status, /Not paired/);
  console.log(`installed ${pkg.name}@${pkg.version}: --help and status work`);
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
