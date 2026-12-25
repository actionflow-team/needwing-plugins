import assert from "node:assert/strict";
import { chmod, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { ConfigError, configPath, deleteConfig, describeConfig, legacyConfigPath, loadConfig, parseConfig, saveConfig } from "../lib/config.js";
import { HANDLE, KEY } from "./support/fake-af.mjs";
import { scratch } from "./support/fixture.mjs";

const CONFIG = {
  version: 1, origin: "https://needwing.ai", device_id: "dev_1", key: KEY, receiver: "codex-laptop", receiver_generation: 2,
  handles: [HANDLE], host: "codex", thread: { id: "thr_1", title: "Needwing" }, device_name: "laptop", paired_at: "2026-12-08T00:00:00.000Z",
};

test("the file lives under XDG_CONFIG_HOME/needwing and is written 0600 in a 0700 directory", async (t) => {
  const dir = await scratch(t);
  const path = configPath({ XDG_CONFIG_HOME: dir });
  assert.equal(path, join(dir, "needwing", "mesh.json"));
  await saveConfig(path, CONFIG);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.equal((await stat(join(dir, "needwing"))).mode & 0o777, 0o700);
  assert.deepEqual(await loadConfig(path), CONFIG);
  await saveConfig(path, { ...CONFIG, receiver_generation: 3 });
  assert.equal((await loadConfig(path)).receiver_generation, 3, "rewrites atomically");
});

test("NEEDWING_MESH_CONFIG overrides the path (the old NEEDWING_RECEIVER_CONFIG still works); no file means no pairing", async (t) => {
  const dir = await scratch(t);
  assert.equal(configPath({ NEEDWING_MESH_CONFIG: "/x/y.json", XDG_CONFIG_HOME: dir }), "/x/y.json");
  assert.equal(configPath({ NEEDWING_RECEIVER_CONFIG: "/x/old.json", XDG_CONFIG_HOME: dir }), "/x/old.json");
  assert.equal(configPath({ NEEDWING_MESH_CONFIG: "/x/y.json", NEEDWING_RECEIVER_CONFIG: "/x/old.json" }), "/x/y.json");
  assert.equal(await loadConfig(join(dir, "none.json")), undefined);
});

test("a file other users can read is refused, and an error never contains the key", async (t) => {
  const dir = await scratch(t);
  const path = join(dir, "mesh.json");
  await writeFile(path, JSON.stringify(CONFIG), { mode: 0o644 });
  await chmod(path, 0o644);
  await assert.rejects(loadConfig(path), (error) => error instanceof ConfigError && /chmod 600/.test(error.message) && !error.message.includes(KEY));
  await chmod(path, 0o600);
  await writeFile(path, JSON.stringify({ ...CONFIG, key: "afw_short" }));
  await assert.rejects(loadConfig(path), (error) => error instanceof ConfigError && !error.message.includes("afw_short"));
  await writeFile(path, "{ not json");
  await assert.rejects(loadConfig(path), /not valid JSON/);
});

test("parseConfig is closed: every field is checked", () => {
  assert.deepEqual(parseConfig(CONFIG), CONFIG);
  for (const [field, value] of [["version", 2], ["origin", "ftp://x"], ["receiver", "bad name"], ["receiver_generation", 0], ["handles", []], ["handles", ["nope"]], ["host", "vim"], ["thread", { id: "" , title: "x" }]]) {
    assert.throws(() => parseConfig({ ...CONFIG, [field]: value }), ConfigError, field);
  }
});

test("a pairing from before Needwing 7 keeps working: its `agents` are read as handles", async (t) => {
  const path = join(await scratch(t), "mesh.json");
  const { handles, ...rest } = CONFIG;
  await writeFile(path, JSON.stringify({ ...rest, agents: handles }), { mode: 0o600 });
  const loaded = await loadConfig(path);
  assert.deepEqual(loaded, CONFIG);
  await saveConfig(path, loaded);
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), CONFIG);
});

test("describeConfig hides the key; deleteConfig reports whether there was a file", async (t) => {
  assert.equal(describeConfig(CONFIG).key, "stored");
  assert.equal(JSON.stringify(describeConfig(CONFIG)).includes(KEY), false);
  const dir = await scratch(t);
  const path = join(dir, "a", "mesh.json");
  await mkdir(join(dir, "a"));
  await saveConfig(path, CONFIG);
  assert.equal(await deleteConfig(path), true);
  assert.equal(await deleteConfig(path), false);
});

test("the old receiver.json is picked up and moved to mesh.json (0600 file, 0700 directory), once", async (t) => {
  const dir = await scratch(t);
  const env = { XDG_CONFIG_HOME: dir };
  const path = configPath(env);
  const legacy = legacyConfigPath(env);
  assert.equal(legacy, join(dir, "needwing", "receiver.json"));
  await mkdir(join(dir, "needwing"), { mode: 0o755 });
  await writeFile(legacy, JSON.stringify(CONFIG), { mode: 0o600 });
  assert.deepEqual(await loadConfig(path, legacy), CONFIG);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.equal((await stat(join(dir, "needwing"))).mode & 0o777, 0o700, "the directory is tightened too");
  await assert.rejects(stat(legacy), { code: "ENOENT" }, "the old file is gone");
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), CONFIG);
  assert.deepEqual(await loadConfig(path, legacy), CONFIG, "the second load reads mesh.json");
});

test("a legacy file other users can read is refused and left where it is; mesh.json wins when both exist", async (t) => {
  const dir = await scratch(t);
  const env = { XDG_CONFIG_HOME: dir };
  const path = configPath(env);
  const legacy = legacyConfigPath(env);
  await mkdir(join(dir, "needwing"), { mode: 0o700 });
  await writeFile(legacy, JSON.stringify(CONFIG), { mode: 0o644 });
  await chmod(legacy, 0o644);
  await assert.rejects(loadConfig(path, legacy), (error) => error instanceof ConfigError && /chmod 600/.test(error.message) && !error.message.includes(KEY));
  await stat(legacy);
  await assert.rejects(stat(path), { code: "ENOENT" }, "nothing was written");
  await chmod(legacy, 0o600);
  await saveConfig(path, { ...CONFIG, receiver_generation: 5 });
  assert.equal((await loadConfig(path, legacy)).receiver_generation, 5);
  await stat(legacy);
});

test("an explicit path has no legacy fallback", () => {
  assert.equal(legacyConfigPath({ NEEDWING_MESH_CONFIG: "/x/y.json" }), undefined);
  assert.equal(legacyConfigPath({ NEEDWING_RECEIVER_CONFIG: "/x/y.json" }), undefined);
});

test("migrating an Antigravity pairing forgets the stored session (it lives in the old folder); a Codex thread stays", async (t) => {
  const dir = await scratch(t);
  const env = { XDG_CONFIG_HOME: dir };
  const path = configPath(env);
  const legacy = legacyConfigPath(env);
  await mkdir(join(dir, "needwing"), { mode: 0o700 });
  await writeFile(legacy, JSON.stringify({ ...CONFIG, host: "antigravity", thread: { id: "sess-old", title: "Needwing" } }), { mode: 0o600 });
  const moved = await loadConfig(path, legacy);
  assert.deepEqual(moved.thread, { id: "", title: "Needwing" });
  assert.equal(moved.host, "antigravity");
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")).thread, { id: "", title: "Needwing" }, "written that way, and it parses back");
  assert.deepEqual((await loadConfig(path, legacy)).thread, { id: "", title: "Needwing" });
  await rm(path);
  await writeFile(legacy, JSON.stringify(CONFIG), { mode: 0o600 });
  assert.deepEqual((await loadConfig(path, legacy)).thread, CONFIG.thread, "Codex keeps its thread");
});

test("an empty thread id is only valid for Antigravity", () => {
  assert.doesNotThrow(() => parseConfig({ ...CONFIG, host: "antigravity", thread: { id: "", title: "Needwing" } }));
  assert.throws(() => parseConfig({ ...CONFIG, thread: { id: "", title: "Needwing" } }), ConfigError);
});
