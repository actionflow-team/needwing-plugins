#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, matchesGlob, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

const packageRoot = fileURLToPath(new URL("../", import.meta.url));
const tempRoot = resolve(process.env.NEEDWING_CHECK_TMP ?? tmpdir());
const release = /^\d+\.\d+\.\d+(?:-[\da-z.-]+)?$/i;

function command(executable, args, options = {}) {
  const result = spawnSync(executable, args, {
    encoding: "utf8",
    timeout: 300_000,
    stdio: ["ignore", "pipe", "pipe"],
    ...options,
  });
  if (result.error) throw new Error(`${executable} ${args[0]}: ${result.error.message}`);
  if (result.status !== 0) {
    const output = (result.stderr || result.stdout).trim().slice(-2500);
    throw new Error(`${executable} ${args[0]} failed (${result.signal ?? result.status})\n${output}`);
  }
  return result.stdout.trim();
}

function getDsh(spec, options) {
  if (spec === "installed") return "dsh";

  const npmOptions = { cwd: options.cwd, env: { ...process.env, TMPDIR: tempRoot } };
  const version = release.test(spec) ? spec :
    JSON.parse(command("npm", ["view", `@deepseek-ai/dsh@${spec}`, "version", "--json"], npmOptions));
  if (typeof version !== "string" || !release.test(version)) {
    throw new Error(`Expected a single DSH release for ${spec}`);
  }

  const prefix = join(tempRoot, "dshver", version);
  const bin = join(prefix, "node_modules/.bin/dsh");
  if (!existsSync(bin)) {
    console.log(`check-install: installing DSH ${version}`);
    mkdirSync(prefix, { recursive: true });
    command("npm", ["install", "--prefix", prefix, "--no-audit", "--no-fund",
      "--save-exact", `@deepseek-ai/dsh@${version}`], npmOptions);
  }
  if (command(bin, ["--version"], options) !== version) {
    throw new Error(`Unexpected DSH version under ${prefix}`);
  }
  return bin;
}

function verifyTarball(entry, manifest, tarball, scratch) {
  const files = new Set(entry.files.map(({ path }) => path));
  const extracted = join(scratch, "unpacked");
  mkdirSync(extracted);
  command("tar", ["-xzf", tarball, "-C", extracted]);
  const problems = [];
  const client = manifest.exports["./client"].replace(/^\.\//, "");
  for (const file of files) {
    if (file.split("/").some((part) => /^(test|tests|__tests__|control\.json)$/.test(part))) {
      problems.push(`unexpected test file: ${file}`);
    }
    const npmMetadata = /^(?:package\.json|(?:readme|licen[cs]e|copying)(?:\.[^/]*)?)$/i.test(file);
    const allowlisted = manifest.files.some((pattern) =>
      matchesGlob(file, pattern) || file.startsWith(`${pattern.replace(/\/$/, "")}/`));
    if (!npmMetadata && !allowlisted) problems.push(`file outside package.json files: ${file}`);

    if (file.endsWith(".map")) problems.push(`source map: ${file}`);
    if (/\.[cm]?js$|\.d\.ts$/.test(file)) {
      const source = readFileSync(join(extracted, "package", file), "utf8");
      if (file === client && /af-|actionflow/i.test(source)) problems.push("internal project name in browser export");
      if (/sourceMappingURL\s*=/.test(source)) problems.push(`source map directive: ${file}`);
      if (/control\.json|NEEDWING_BELL_HOLD_AFTER_JOURNAL|\/__test\//.test(source)) {
        problems.push(`test seam in shipped code: ${file}`);
      }
    }
  }

  const pin = JSON.parse(readFileSync(join(packageRoot, "skill/pin.json"), "utf8"));
  for (const required of [manifest.main, client, "dsh.bundle.patch", "skill/pin.json",
    ...pin.files.map((file) => `skill/${file}`)]) {
    if (!files.has(required)) problems.push(`missing from tarball: ${required}`);
  }
  if (problems.length) throw new Error(problems.join("\n"));
  console.log(`check-install: verified ${files.size} packed files`);
}

// Load an independent observer alongside the installed bundle. DSH keeps
// Cordis info logs in memory, and a web server can start with an inactive plugin.
function writeProbe(scratch) {
  const patch = join(scratch, "verify.yml");
  writeFileSync(patch, "- insert:\n    - id: needwing-install-check\n      name: ./verify.mjs\n");
  writeFileSync(join(scratch, "verify.mjs"), `
    import { readFile } from "node:fs/promises";
    import { join } from "node:path";

    export const inject = ["commands", "tools", "skills"];
    export function apply(ctx) {
      ctx.effect(() => {
        const timer = setInterval(async () => {
          // An undefined scope views global registrations without creating a session.
          if (!ctx.commands.find(undefined, "needwing") || !ctx.commands.find(undefined, "nw") ||
            !ctx.tools.get("needwing_connect")) return;
          clearInterval(timer);
          try {
            const skill = await ctx.skills.get("needwing");
            if (!skill?.content || skill.resourceBase?.kind !== "directory") {
              throw new Error("bundled Needwing skill is missing");
            }
            await readFile(join(skill.resourceBase.path, "references/account.md"), "utf8");
            console.log("Needwing registrations verified");
          } catch (error) {
            console.error("Needwing registration check: " + error.message);
          }
        }, 100);
        return () => clearInterval(timer);
      });
    }
  `);
  return patch;
}

async function boot(dsh, patch, options) {
  const child = spawn(dsh, ["--profile", "web", "--patch", patch, "--host", "127.0.0.1",
    "--port", "0", "--no-open"], {
    ...options,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let mounted = false;
  let ready = false;
  let output = "";
  let finish;
  const loaded = new Promise((resolveLoaded, reject) => {
    finish = resolveLoaded;
    child.once("error", reject);
    child.once("exit", (code, signal) => reject(new Error(`web profile exited (${signal ?? code})`)));
  });
  const collect = (chunk) => {
    output = (output + chunk).slice(-16000);
    mounted ||= output.includes("Needwing registrations verified");
    ready ||= /(?:^|\n)dsh web: https?:\/\/127\.0\.0\.1:\d+/.test(output);
    if (mounted && ready) finish();
  };
  child.stdout.setEncoding("utf8").on("data", collect);
  child.stderr.setEncoding("utf8").on("data", collect);
  const closed = new Promise((resolveClosed) => child.once("close", resolveClosed));

  try {
    await Promise.race([loaded, delay(60_000, undefined, { ref: false }).then(() => {
      throw new Error("timed out waiting for web readiness and the Needwing command, tool, and skill");
    })]);
  } catch (error) {
    // The web readiness line can carry a local authentication token.
    const diagnostics = output.replace(/dsh web: https?:\/\/[^\s]+/g, "dsh web: [URL redacted]");
    throw new Error(`${error.message}\n${diagnostics.trim().slice(-2500)}`);
  } finally {
    if (child.pid !== undefined) {
      for (const signal of ["SIGTERM", "SIGKILL"]) {
        try {
          process.kill(-child.pid, signal);
        } catch (error) {
          if (error.code !== "ESRCH") throw error;
          break;
        }
        if (signal === "SIGTERM") await Promise.race([closed, delay(1500)]);
      }
    }
    await closed;
  }
}

async function check(spec) {
  const scratch = mkdtempSync(join(tempRoot, "needwing-check-"));
  try {
    const home = join(scratch, "dsh-home");
    mkdirSync(home);
    // Run away from the checkout so DSH cannot load any of its environment files.
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      /^(PATH|LANG|LC_\w+|HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY|NODE_EXTRA_CA_CERTS|SSL_CERT_FILE)$/i.test(key)));
    Object.assign(env, {
      HOME: scratch,
      TMPDIR: scratch,
      DSH_HOME: home,
      NEEDWING_ORIGIN: "http://127.0.0.1:9",
    });
    const options = { cwd: scratch, env };
    const manifest = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8"));

    const npmOptions = { cwd: packageRoot, env: { ...process.env, TMPDIR: tempRoot } };
    if (!manifest.scripts?.prepack) {
      command(process.execPath, ["node_modules/typescript/bin/tsc", "-p", "tsconfig.json"], npmOptions);
    }
    const [entry] = JSON.parse(command("npm", ["pack", "--json", "--pack-destination", scratch], npmOptions));
    const tarball = join(scratch, entry.filename);
    verifyTarball(entry, manifest, tarball, scratch);

    const dsh = getDsh(spec, options);
    const version = command(dsh, ["--version"], options);
    console.log(`check-install: adding ${entry.filename} to DSH ${version}`);
    command(dsh, ["plugin", "--profile", "web", "add", tarball], options);
    await boot(dsh, writeProbe(scratch), options);
    console.log(`check-install: Needwing mounted and web profile ready on DSH ${version}`);
  } finally {
    rmSync(scratch, { force: true, recursive: true });
  }
}

const spec = process.argv[2];
if (process.argv.length !== 3 || !/^[\da-z][\da-z.-]*$/i.test(spec)) {
  console.error("Usage: node dsh/scripts/check-install.mjs <dsh-version|installed>");
  process.exitCode = 2;
} else {
  try {
    await check(spec);
  } catch (error) {
    console.error(`check-install: ${error.message}`);
    process.exitCode = 1;
  }
}
