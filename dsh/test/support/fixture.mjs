import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";

export async function scratch(t, beforeCleanup) {
  const root = await mkdtemp(join(tmpdir(), "needwing-unit-"));
  t.after(async () => {
    try { await beforeCleanup?.(); }
    finally { await rm(root, { force: true, recursive: true }); }
  });
  const work = join(root, "work");
  const dir = join(root, "state");
  await Promise.all([mkdir(work), mkdir(dir, { mode: 0o700 })]);
  return { dir, work, root };
}

export const json = (value, status = 200, headers = {}) => Response.json(value, { status, headers });

export async function until(read, timeout = 4_000) {
  const expires = performance.now() + timeout;
  do {
    const value = await read();
    if (value) return value;
    await wait(10);
  } while (performance.now() < expires);
  throw new Error("Timed out waiting for the expected test state");
}

export class MemoryCredentials {
  #records = new Map();
  #writes = Promise.resolve();

  async readRecord(key) { return this.#records.get(key); }

  modifyRecord(key, mutate) {
    const run = this.#writes.then(async () => {
      const current = this.#records.get(key);
      const next = await mutate(current);
      if (next !== undefined) this.#records.set(key, next);
      return next ?? current;
    });
    this.#writes = run.catch(() => {});
    return run;
  }

  deleteRecord(key) {
    const run = this.#writes.then(() => { this.#records.delete(key); });
    this.#writes = run.catch(() => {});
    return run;
  }
}
