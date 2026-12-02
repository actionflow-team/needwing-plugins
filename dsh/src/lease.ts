import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import type { CredentialKey, CredentialProvider, CredentialRecord } from "@deepseek-ai/dsh-credentials";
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
interface LeaseRecord {
  name: string;
  key: CredentialKey;
  matches(record: CredentialRecord | undefined, connection: string): boolean;
}

/** The credential provider's cross-process lock also serializes lease claims. */
export class WaiterLease {
  private readonly id = randomUUID();
  private readonly host = hostname();
  private readonly path: string;
  private until = 0;

  constructor(private readonly credentials: CredentialProvider, dir: string, private readonly record: LeaseRecord = {
    name: "waiter",
    key: GRANT_KEY,
    matches(record, connection) {
      const grant = asGrant(record);
      return grant?.state === "signed-in" && connectionId(grant) === connection;
    },
  }) {
    this.path = join(dir, `${record.name}-lease.json`);
  }

  async claim(connection: string): Promise<boolean> {
    if (this.until - Date.now() > LEASE_MS / 2 && await this.owns(connection)) return true;
    let owned = false;
    await this.credentials.modifyRecord(this.record.key, async (record) => {
      if (!this.record.matches(record, connection)) return;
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
    await this.credentials.modifyRecord(this.record.key, async () => {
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
