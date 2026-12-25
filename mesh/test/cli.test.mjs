import assert from "node:assert/strict";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { EXIT, runCli } from "../lib/cli.js";
import { loadConfig, saveConfig } from "../lib/config.js";
import { HANDLE, KEY, lane, reply, startFakeAf } from "./support/fake-af.mjs";
import { fakeHost, wakes } from "./support/fake-adapter.mjs";
import { scratch, until } from "./support/fixture.mjs";

const instant = { now: () => Date.now(), sleep: async () => undefined };
const FAST = { waitMs: 20, gapMs: [4, 8], backoffBaseMs: 5, backoffCapMs: 20, holdMinMs: 5, holdMaxMs: 50, holdJitter: 0 };

async function setup(t, scripts) {
  const dir = await scratch(t);
  const server = await startFakeAf(t, scripts);
  const out = [];
  const err = [];
  const env = { XDG_CONFIG_HOME: dir };
  const io = { out: (text) => out.push(text), err: (text) => err.push(text) };
  const path = join(dir, "needwing", "mesh.json");
  return { dir, server, out, err, env, io, path, text: () => [...out, ...err].join("\n") };
}
const paired = (server, extra = {}) => ({
  version: 1, origin: server.origin, device_id: "dev_1", key: KEY, receiver: "codex-box", receiver_generation: 1,
  handles: [HANDLE], host: "codex", thread: { id: "thr_1", title: "Needwing" }, paired_at: "2026-12-08T00:00:00.000Z", ...extra,
});

test("pair: detects the host, makes a new Needwing thread, shows the code, stores the pairing 0600 and never prints the key", async (t) => {
  const s = await setup(t, { token: () => reply(200, { access_token: KEY, token_type: "Bearer", device_id: "dev_7", handles: [HANDLE], receiver_generation: 2 }) });
  const host = fakeHost();
  const code = await runCli(["pair", "--origin", s.server.origin, "--name", "my-laptop"], { env: s.env, io: s.io, clock: instant, createAdapter: () => host, hostname: () => "box" });
  assert.equal(code, EXIT.ok);
  const config = await loadConfig(s.path);
  assert.deepEqual({ ...config, paired_at: undefined }, {
    version: 1, origin: s.server.origin, device_id: "dev_7", key: KEY, receiver: "codex-box", receiver_generation: 2, handles: [HANDLE],
    host: "codex", thread: { id: "thr_new", title: "Needwing" }, device_name: "my-laptop", paired_at: undefined,
  });
  assert.equal((await stat(s.path)).mode & 0o777, 0o600);
  assert.deepEqual(s.server.calls.device[0].form, { client_id: "needwing-agent", kind: "watch", device_name: "my-laptop", receiver: "codex-box" });
  assert.match(s.text(), /BCDF-GHJK/);
  assert.match(s.text(), /needwing\.test\/activate/);
  assert.equal(s.text().includes(KEY), false, "the key is never printed");
  assert.equal(s.text().includes("existing thread is reused"), false, "a new thread needs no warning");
  assert.ok(host.calls.some((c) => c.call === "detect"));
  assert.equal(host.closed, 1);
});

test("pair --thread reuses an existing thread and warns that its policy persists", async (t) => {
  const s = await setup(t);
  const host = fakeHost();
  const code = await runCli(["pair", "--origin", s.server.origin, "--host", "codex", "--thread", "thr_mine"], { env: s.env, io: s.io, clock: instant, createAdapter: () => host });
  assert.equal(code, EXIT.ok);
  assert.match(s.err.join("\n"), /existing thread is reused/);
  assert.match(s.err.join("\n"), /needwing_inbox, needwing_inbox_ack, needwing_send/);
  assert.deepEqual((await loadConfig(s.path)).thread, { id: "thr_mine", title: "Needwing" });
  assert.deepEqual(host.calls.find((c) => c.call === "chooseThread").choice, { existingId: "thr_mine" });
});

test("pairing again keeps the receiver name (the next generation supersedes the old device) and reuses its thread with the warning", async (t) => {
  const s = await setup(t);
  await saveConfig(s.path, paired(s.server));
  const host = fakeHost();
  assert.equal(await runCli(["pair", "--origin", s.server.origin], { env: s.env, io: s.io, clock: instant, createAdapter: () => host, hostname: () => "other-box" }), EXIT.ok);
  assert.equal(s.server.calls.device[0].form.receiver, "codex-box");
  assert.match(s.err.join("\n"), /existing thread is reused/);
  assert.equal((await loadConfig(s.path)).thread.id, "thr_1");
});

test("T26o: the reuse warning for Codex says the thread's earlier context is visible to unattended turns", async (t) => {
  const s = await setup(t);
  assert.equal(await runCli(["pair", "--origin", s.server.origin, "--host", "codex", "--thread", "thr_mine"], { env: s.env, io: s.io, clock: instant, createAdapter: () => fakeHost() }), EXIT.ok);
  const text = s.err.join("\n");
  assert.match(text, /earlier context/i);
  assert.match(text, /needwing_send/);
  assert.match(text, /pre-approved/);
});

test("the Codex pairing note about other MCP servers and web_search is printed for a NEW thread and for a reused one, and not for Antigravity", async (t) => {
  const note = (text) => {
    assert.match(text, /other MCP servers/i);
    assert.match(text, /~\/\.codex\/config\.toml/);
    assert.match(text, /web_search/);
    assert.match(text, /unattended/i);
  };
  const fresh = await setup(t);
  assert.equal(await runCli(["pair", "--origin", fresh.server.origin, "--host", "codex"], { env: fresh.env, io: fresh.io, clock: instant, createAdapter: () => fakeHost() }), EXIT.ok);
  assert.equal(fresh.err.join("\n").includes("existing thread is reused"), false, "a new thread has no reuse warning");
  note(fresh.err.join("\n"));

  const reused = await setup(t);
  assert.equal(await runCli(["pair", "--origin", reused.server.origin, "--host", "codex", "--thread", "thr_mine"], { env: reused.env, io: reused.io, clock: instant, createAdapter: () => fakeHost() }), EXIT.ok);
  note(reused.err.join("\n"));
  assert.equal(reused.err.join("\n").split("web_search").length - 1, 1, "said once, not twice");

  const agy = await setup(t);
  assert.equal(await runCli(["pair", "--origin", agy.server.origin, "--host", "antigravity"], { env: agy.env, io: agy.io, clock: instant, createAdapter: () => fakeHost() }), EXIT.ok);
  assert.equal(agy.err.join("\n").includes("web_search"), false);
});

test("T26o: the reuse warning for Antigravity says only Needwing Mesh's own workspace session is accepted, and why", async (t) => {
  const s = await setup(t);
  assert.equal(await runCli(["pair", "--origin", s.server.origin, "--host", "antigravity", "--thread", "sess_mine"], { env: s.env, io: s.io, clock: instant, createAdapter: () => fakeHost() }), EXIT.ok);
  const text = s.err.join("\n");
  assert.match(text, /Needwing Mesh's own (empty )?workspace/);
  assert.match(text, /without asking/);
  assert.doesNotMatch(text, /read-only sandbox/, "that is the Codex wording; agy has no such sandbox policy to keep");
});

test("T26o: pairing with an Antigravity session in a project is refused with exit 6, a plain explanation, and nothing stored", async (t) => {
  const s = await setup(t);
  const refused = Object.assign(new Error("policy_refused"), { code: "policy_refused" });
  const code = await runCli(["pair", "--origin", s.server.origin, "--host", "antigravity", "--thread", "proj"], { env: s.env, io: s.io, clock: instant, createAdapter: () => fakeHost({ chooseError: refused }) });
  assert.equal(code, EXIT.hostConfig);
  assert.match(s.err.join("\n"), /not in Needwing Mesh's (own )?workspace/);
  assert.match(s.err.join("\n"), /without --thread/);
  assert.equal(s.server.calls.device.length, 0, "the owner is not asked to approve a device that cannot be used");
  assert.equal(await loadConfig(s.path), undefined);
});

test("--help, -h and help print the usage on stdout and exit 0; --version prints the package version", async () => {
  const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  for (const argv of [["--help"], ["-h"], ["help"], ["pair", "--help"], ["pair", "-h"]]) {
    const out = [];
    const err = [];
    assert.equal(await runCli(argv, { env: {}, io: { out: (x) => out.push(x), err: (x) => err.push(x) } }), EXIT.ok, argv.join(" "));
    assert.match(out.join("\n"), /needwing-mesh pair/, argv.join(" "));
    assert.deepEqual(err, [], `${argv.join(" ")}: nothing on stderr`);
  }
  for (const argv of [["--version"], ["-v"], ["version"]]) {
    const out = [];
    assert.equal(await runCli(argv, { env: {}, io: { out: (x) => out.push(x), err: () => undefined } }), EXIT.ok, argv.join(" "));
    assert.deepEqual(out, [pkg.version], argv.join(" "));
  }
  const err = [];
  assert.equal(await runCli(["--bogus"], { env: {}, io: { out: () => undefined, err: (x) => err.push(x) } }), EXIT.usage, "an unknown option is still a usage error");
});

test("pair: a denied code stores nothing; no usable host and a bad --host fail before the owner is bothered", async (t) => {
  const s = await setup(t, { token: () => reply(400, { error: "access_denied" }) });
  const host = fakeHost();
  assert.equal(await runCli(["pair", "--origin", s.server.origin, "--host", "codex"], { env: s.env, io: s.io, clock: instant, createAdapter: () => host }), EXIT.failed);
  assert.equal(await loadConfig(s.path), undefined);
  assert.match(s.err.join("\n"), /denied/);

  const none = fakeHost({ detect: { available: false, reason: "not_installed" } });
  const t2 = await setup(t);
  assert.equal(await runCli(["pair", "--origin", t2.server.origin], { env: t2.env, io: t2.io, clock: instant, createAdapter: () => none }), EXIT.hostUnavailable);
  assert.equal(t2.server.calls.device.length, 0, "no device flow without a host");
  assert.match(t2.err.join("\n"), /codex: not_installed; antigravity: not_installed/);

  const t3 = await setup(t);
  assert.equal(await runCli(["pair", "--host", "vim"], { env: t3.env, io: t3.io, createAdapter: () => fakeHost() }), EXIT.usage);
});

test("run: warms the host with detect() first, then reserves and wakes; the key is sent only as a bearer and never printed", async (t) => {
  const s = await setup(t, {
    watch: (call) => reply(200, { handles: [lane(HANDLE, "1.1", { changed: call.cursor?.[HANDLE] !== "1.1" })] }),
    reserve: () => reply(200, { decision: "grant", handle: HANDLE, wake_id: "wk_cli" }),
  });
  await saveConfig(s.path, paired(s.server));
  const host = fakeHost();
  const controller = new AbortController();
  const running = runCli(["run"], { env: s.env, io: s.io, createAdapter: () => host, timing: FAST, signal: controller.signal });
  await until(() => wakes(host).length === 1);
  assert.equal(host.calls[0].call, "detect", "detect() before the first watch");
  assert.ok(host.calls[0].at <= s.server.calls.watch[0].at);
  assert.equal(wakes(host)[0].request.wakeId, "wk_cli");
  controller.abort();
  assert.equal(await running, EXIT.ok);
  assert.equal(host.closed, 1, "clean shutdown closes the adapter");
  assert.equal(s.text().includes(KEY), false);
});

test("run: an unusable host stops at startup with the reason and never starts the lease", async (t) => {
  const s = await setup(t);
  await saveConfig(s.path, paired(s.server));
  const host = fakeHost({ detect: { available: false, reason: "not_signed_in" } });
  assert.equal(await runCli(["run"], { env: s.env, io: s.io, createAdapter: () => host, timing: FAST }), EXIT.hostUnavailable);
  assert.equal(s.server.calls.watch.length, 0);
  assert.match(s.err.join("\n"), /not_signed_in/);
  assert.equal(host.closed, 1);
});

test("run: not paired, fenced out, a revoked key and a gone thread have their own message and exit code", async (t) => {
  const a = await setup(t);
  assert.equal(await runCli(["run"], { env: a.env, io: a.io, createAdapter: () => fakeHost() }), EXIT.failed);
  assert.match(a.err.join("\n"), /not paired/);

  const fenced = await setup(t, { watch: () => reply(200, { handles: [lane(HANDLE, "2.1")] }), reserve: () => reply(200, { decision: "fenced_out", handle: HANDLE }) });
  await saveConfig(fenced.path, paired(fenced.server));
  assert.equal(await runCli(["run"], { env: fenced.env, io: fenced.io, createAdapter: () => fakeHost(), timing: FAST }), EXIT.fencedOut);
  assert.match(fenced.err.join("\n"), /pair again/i);

  const revoked = await setup(t, { watch: () => reply(401, { error: { code: "invalid_watch_key" } }) });
  await saveConfig(revoked.path, paired(revoked.server));
  assert.equal(await runCli(["run"], { env: revoked.env, io: revoked.io, createAdapter: () => fakeHost(), timing: FAST }), EXIT.keyRevoked);

  const gone = await setup(t, { watch: () => reply(200, { handles: [lane(HANDLE, "3.1")] }), reserve: () => reply(200, { decision: "grant", handle: HANDLE, wake_id: "wk" }) });
  await saveConfig(gone.path, paired(gone.server));
  assert.equal(await runCli(["run"], { env: gone.env, io: gone.io, createAdapter: () => fakeHost({ outcomes: [{ kind: "failed", reason: "thread_gone" }] }), timing: FAST }), EXIT.hostConfig);
});

test("status shows the pairing without the key, as text and as JSON; unpair removes the file and points at the account page", async (t) => {
  const s = await setup(t);
  assert.equal(await runCli(["status"], { env: s.env, io: s.io }), EXIT.ok);
  assert.match(s.out.join("\n"), /Not paired/);
  await saveConfig(s.path, paired(s.server, { device_name: "laptop" }));
  s.out.length = 0;
  assert.equal(await runCli(["status"], { env: s.env, io: s.io }), EXIT.ok);
  assert.match(s.out.join("\n"), /codex-box \(generation 1\)/);
  assert.match(s.out.join("\n"), new RegExp(HANDLE));
  assert.equal(s.out.join("\n").includes(KEY), false);
  s.out.length = 0;
  assert.equal(await runCli(["status", "--json"], { env: s.env, io: s.io }), EXIT.ok);
  const json = JSON.parse(s.out.join("\n"));
  assert.equal(json.key, "stored");
  assert.equal(s.out.join("\n").includes(KEY), false);
  s.out.length = 0;
  assert.equal(await runCli(["unpair"], { env: s.env, io: s.io }), EXIT.ok);
  assert.equal(await loadConfig(s.path), undefined);
  assert.match(s.out.join("\n"), /remove it there/);
  assert.equal(await readFile(s.path).catch(() => "gone"), "gone");
});

test("usage: no command, an unknown command and an unknown option", async (t) => {
  const s = await setup(t);
  assert.equal(await runCli([], { env: s.env, io: s.io }), EXIT.ok);
  assert.equal(await runCli(["frobnicate"], { env: s.env, io: s.io }), EXIT.usage);
  assert.equal(await runCli(["pair", "--bogus"], { env: s.env, io: s.io }), EXIT.usage);
  assert.equal(await runCli(["pair", "--origin"], { env: s.env, io: s.io }), EXIT.usage);
});

test("a pairing from the preview build (receiver.json) is found by status and removed by unpair", async (t) => {
  const s = await setup(t);
  const legacy = join(s.dir, "needwing", "receiver.json");
  await saveConfig(legacy, paired(s.server));
  assert.equal(await runCli(["status"], { env: s.env, io: s.io }), EXIT.ok);
  assert.match(s.out.join("\n"), /Paired:/);
  assert.equal(await readFile(s.path, "utf8").then(() => "moved", () => "missing"), "moved");
  assert.equal(await readFile(legacy).catch(() => "gone"), "gone");
  // unpair also clears a legacy file that was never migrated (no mesh.json yet)
  assert.equal(await runCli(["unpair"], { env: s.env, io: s.io }), EXIT.ok);
  assert.equal(await readFile(s.path).catch(() => "gone"), "gone");
  await saveConfig(legacy, paired(s.server));
  s.out.length = 0;
  assert.equal(await runCli(["unpair"], { env: s.env, io: s.io }), EXIT.ok);
  assert.match(s.out.join("\n"), /Removed /);
  assert.equal(await readFile(legacy).catch(() => "gone"), "gone");
});

const AGY_PAIRED = (server, thread) => paired(server, { host: "antigravity", thread });

test("run: a stored Antigravity session from the old folder is replaced by a fresh one, saved, and said once", async (t) => {
  const s = await setup(t, {});
  await saveConfig(s.path, AGY_PAIRED(s.server, { id: "sess-old", title: "Needwing" }));
  const host = fakeHost({ replaceLegacySession: async (stored) => ({ id: "sess-new", title: stored.title }) });
  const stop = new AbortController();
  stop.abort();
  assert.equal(await runCli(["run"], { env: s.env, io: s.io, createAdapter: () => host, signal: stop.signal, timing: FAST }), EXIT.ok);
  assert.deepEqual(host.calls.filter((c) => c.call === "replaceLegacySession").map((c) => c.stored), [{ id: "sess-old", title: "Needwing" }]);
  assert.equal((await loadConfig(s.path)).thread.id, "sess-new");
  assert.equal(s.err.filter((line) => /mesh\/antigravity-workspace/.test(line)).length, 1, "said once");
  // the next run finds nothing to replace and stays quiet
  s.err.length = 0;
  const again = fakeHost({ replaceLegacySession: async () => undefined });
  await runCli(["run"], { env: s.env, io: s.io, createAdapter: () => again, signal: stop.signal, timing: FAST });
  assert.equal((await loadConfig(s.path)).thread.id, "sess-new");
  assert.equal(s.err.filter((line) => /mesh\/antigravity-workspace/.test(line)).length, 0);
});

test("run: a migrated Antigravity pairing (no session id yet) gets one on the first run; status says so before", async (t) => {
  const s = await setup(t, {});
  await saveConfig(join(s.dir, "needwing", "receiver.json"), paired(s.server, { host: "antigravity", thread: { id: "sess-old", title: "My title" } }));
  assert.equal(await runCli(["status"], { env: s.env, io: s.io }), EXIT.ok);
  assert.match(s.out.join("\n"), /no session yet/);
  const host = fakeHost({ replaceLegacySession: async (stored) => ({ id: "sess-1", title: stored.title }) });
  const stop = new AbortController();
  stop.abort();
  assert.equal(await runCli(["run"], { env: s.env, io: s.io, createAdapter: () => host, signal: stop.signal, timing: FAST }), EXIT.ok);
  assert.deepEqual((await loadConfig(s.path)).thread, { id: "sess-1", title: "My title" });
});

test("run: a Codex pairing is not touched, and an Antigravity host that cannot make a session stops with an error", async (t) => {
  const s = await setup(t, {});
  await saveConfig(s.path, paired(s.server));
  const host = fakeHost();
  const stop = new AbortController();
  stop.abort();
  await runCli(["run"], { env: s.env, io: s.io, createAdapter: () => host, signal: stop.signal, timing: FAST });
  assert.equal(host.calls.some((c) => c.call === "replaceLegacySession"), false);
  assert.equal((await loadConfig(s.path)).thread.id, "thr_1");
  await saveConfig(s.path, AGY_PAIRED(s.server, { id: "sess-old", title: "Needwing" }));
  const broken = fakeHost({ replaceLegacySession: async () => { throw Object.assign(new Error("x"), { code: "host_unavailable" }); } });
  assert.equal(await runCli(["run"], { env: s.env, io: s.io, createAdapter: () => broken, signal: stop.signal, timing: FAST }), EXIT.hostUnavailable);
  assert.equal((await loadConfig(s.path)).thread.id, "sess-old", "nothing was changed");
  assert.equal(host.closed >= 1 && broken.closed >= 1, true);
});

test("pair again after a migration does not try to reuse the dropped session", async (t) => {
  const s = await setup(t, { token: () => reply(200, { access_token: KEY, token_type: "Bearer", device_id: "dev_7", handles: [HANDLE], receiver_generation: 2 }) });
  await saveConfig(s.path, AGY_PAIRED(s.server, { id: "", title: "Needwing" }));
  const host = fakeHost();
  host.kind = "antigravity";
  const code = await runCli(["pair", "--host", "antigravity"], { env: s.env, io: s.io, createAdapter: () => host, clock: instant });
  assert.equal(code, EXIT.ok, s.text());
  assert.equal(host.calls.find((c) => c.call === "chooseThread").choice.existingId, undefined);
});
