import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import type { CredentialProvider } from "@deepseek-ai/dsh-credentials";
import { asGrant, connectionId, GRANT_KEY } from "./grant.js";
import { readJson, writeJson } from "./state.js";

interface Owner {
  id: string;
  host: string;
  pid: number;
  until: number;
  connection: string;
}

const LEASE_MS = 45_000;

/** The credential provider's cross-process lock also serializes lease claims. */
export class WaiterLease {
  private readonly id = randomUUID();
  private readonly host = hostname();
  private readonly path: string;
  private until = 0;

  constructor(private readonly credentials: CredentialProvider, dir: string) {
    this.path = join(dir, "waiter-lease.json");
  }

  async claim(connection: string): Promise<boolean> {
    if (this.until - Date.now() > LEASE_MS / 2 && await this.owns(connection)) return true;
    let owned = false;
    await this.credentials.modifyRecord(GRANT_KEY, async (record) => {
      const grant = asGrant(record);
      if (!grant || connectionId(grant) !== connection || grant.state !== "signed-in") return;
      const prior = await readJson<Owner>(this.path);
      if (prior && prior.id !== this.id && prior.connection === connection && this.active(prior)) return;
      const until = Date.now() + LEASE_MS;
      await writeJson(this.path, { id: this.id, host: this.host, pid: process.pid, until, connection });
      this.until = until;
      owned = true;
      return undefined;
    });
    return owned;
  }

  async owns(connection: string): Promise<boolean> {
    if (this.until <= Date.now()) return false;
    const owner = await readJson<Owner>(this.path);
    return owner?.id === this.id && owner.connection === connection;
  }

  async release(): Promise<void> {
    if (!this.until) return;
    this.until = 0;
    await this.credentials.modifyRecord(GRANT_KEY, async () => {
      const prior = await readJson<Owner>(this.path);
      if (prior?.id === this.id) await rm(this.path, { force: true });
      return undefined;
    });
  }

  private active(owner: Owner): boolean {
    if (owner.until <= Date.now()) return false;
    if (owner.host !== this.host) return true;
    try {
      process.kill(owner.pid, 0);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code !== "ESRCH";
    }
  }
}
