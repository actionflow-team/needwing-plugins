import { createHash } from "node:crypto";
import { closeSync, existsSync, openSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { InboxRow } from "./gui-state.js";

export const DISPLAY_LIMIT = 100;
const ZERO = "0".repeat(20);
const position = (value: string) => value.padStart(ZERO.length, "0");
const filename = (dir: string) => join(dir, "inbox-index.sqlite");
const empty = { unread: 0, rows: [] };
type DisplayRow = Omit<InboxRow, "pos" | "lane"> & { key: string };
type InboxSnapshot = { unread: number; rows: DisplayRow[] };

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS bucket (
    id INTEGER PRIMARY KEY, connection TEXT NOT NULL, agent TEXT NOT NULL,
    mailbox TEXT NOT NULL, lane TEXT NOT NULL, accepted TEXT NOT NULL,
    UNIQUE (connection, agent, mailbox, lane)
  );
  CREATE TABLE IF NOT EXISTS receipt (
    bucket INTEGER NOT NULL REFERENCES bucket(id) ON DELETE CASCADE,
    pos TEXT NOT NULL, PRIMARY KEY (bucket, pos)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS display (
    bucket INTEGER NOT NULL REFERENCES bucket(id) ON DELETE CASCADE, pos TEXT NOT NULL,
    connection TEXT NOT NULL, agent TEXT NOT NULL, time INTEGER NOT NULL, metadata TEXT NOT NULL,
    PRIMARY KEY (bucket, pos)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS display_recent ON display (connection, agent, time DESC, pos DESC, bucket DESC);
  CREATE TABLE IF NOT EXISTS bell_ingest (
    connection TEXT PRIMARY KEY, generation TEXT NOT NULL, count INTEGER NOT NULL
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS total (
    connection TEXT NOT NULL, agent TEXT NOT NULL, unread INTEGER NOT NULL,
    PRIMARY KEY (connection, agent)
  ) WITHOUT ROWID;
`;

function write<T>(dir: string, operation: (db: DatabaseSync) => T): T {
  const path = filename(dir);
  closeSync(openSync(path, "a", 0o600));
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA busy_timeout=2000; PRAGMA foreign_keys=ON; BEGIN IMMEDIATE");
    try {
      db.exec(SCHEMA);
      const result = operation(db);
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  } finally {
    db.close();
  }
}

type Bucket = { id: number; accepted: string };
function bucket(db: DatabaseSync, connection: string, agent: string, mailbox: string, lane: string): Bucket {
  db.prepare("INSERT OR IGNORE INTO bucket (connection, agent, mailbox, lane, accepted) VALUES (?, ?, ?, ?, ?)")
    .run(connection, agent, mailbox, lane, ZERO);
  return db.prepare("SELECT id, accepted FROM bucket WHERE connection=? AND agent=? AND mailbox=? AND lane=?")
    .get(connection, agent, mailbox, lane) as Bucket;
}

function addTotal(db: DatabaseSync, connection: string, agent: string, delta: number): void {
  if (delta) db.prepare(`
    INSERT INTO total VALUES (?, ?, ?) ON CONFLICT (connection, agent) DO UPDATE SET unread=unread+excluded.unread
  `).run(connection, agent, delta);
}

function append(db: DatabaseSync, connection: string, agent: string, mailbox: string, entries: InboxRow[]): number {
  const buckets = new Map<string, Bucket>();
  const addReceipt = db.prepare("INSERT OR IGNORE INTO receipt VALUES (?, ?)");
  const addDisplay = db.prepare("INSERT INTO display VALUES (?, ?, ?, ?, ?, ?)");
  let added = 0;
  for (const { pos, lane, ...info } of entries) {
    const name = lane ?? "";
    let target = buckets.get(name);
    if (!target) {
      target = bucket(db, connection, agent, mailbox, name);
      buckets.set(name, target);
    }
    const value = position(pos);
    if (value <= target.accepted || !addReceipt.run(target.id, value).changes) continue;
    const key = createHash("sha256").update(JSON.stringify([connection, agent, mailbox, lane, pos])).digest("hex").slice(0, 24);
    addDisplay.run(target.id, value, connection, agent, info.time ?? 0, JSON.stringify({ ...info, key }));
    added++;
  }
  addTotal(db, connection, agent, added);
  if (added) db.prepare(`
    DELETE FROM display WHERE (bucket, pos) IN (
      SELECT bucket, pos FROM display WHERE connection=? AND agent=?
      ORDER BY time DESC, pos DESC, bucket DESC LIMIT -1 OFFSET ?
    )
  `).run(connection, agent, DISPLAY_LIMIT);
  return added;
}

export function indexInboxPage(
  dir: string, connection: string, agent: string | undefined, mailbox: string | undefined, rows: InboxRow[], generation?: string,
): { added: number; bellCount: number } {
  if (!rows.length) return { added: 0, bellCount: generation === undefined ? 0 : indexedBellCount(dir, connection, generation) };
  return write(dir, (db) => {
    const added = append(db, connection, agent ?? "", mailbox ?? "", rows);
    if (generation === undefined) return { added, bellCount: 0 };
    if (added) db.prepare(`
      INSERT INTO bell_ingest VALUES (?, ?, ?) ON CONFLICT (connection) DO UPDATE SET
        count=CASE WHEN generation=excluded.generation THEN count+excluded.count ELSE excluded.count END,
        generation=excluded.generation
    `).run(connection, generation, added);
    return { added, bellCount: bellCount(db, connection, generation) };
  });
}

function bellCount(db: DatabaseSync, connection: string, generation: string): number {
  return Number(db.prepare("SELECT count FROM bell_ingest WHERE connection=? AND generation=?").get(connection, generation)?.count ?? 0);
}

export function indexedBellCount(dir: string, connection: string, generation: string): number {
  const path = filename(dir);
  if (!existsSync(path)) return 0;
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout=2000");
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='bell_ingest'").get()) return 0;
    return bellCount(db, connection, generation);
  } finally {
    db.close();
  }
}

function acknowledge(db: DatabaseSync, connection: string, agent: string, mailbox: string, lane: string, pos: string): void {
  const target = bucket(db, connection, agent, mailbox, lane);
  const accepted = position(pos);
  if (accepted <= target.accepted) return;
  const { changes } = db.prepare("DELETE FROM receipt WHERE bucket=? AND pos <= ?").run(target.id, accepted);
  db.prepare("DELETE FROM display WHERE bucket=? AND pos <= ?").run(target.id, accepted);
  db.prepare("UPDATE bucket SET accepted=? WHERE id=?").run(accepted, target.id);
  addTotal(db, connection, agent, -Number(changes));
}

export function indexAcknowledgment(
  dir: string, connection: string, agent: string | undefined, mailbox: string | undefined, lane: string | undefined, pos: string,
): void {
  write(dir, (db) => acknowledge(db, connection, agent ?? "", mailbox ?? "", lane ?? "", pos));
}

export function clearIndexMailbox(dir: string, connection: string, agent: string | undefined, mailbox: string | undefined): void {
  if (!existsSync(filename(dir))) return;
  write(dir, (db) => {
    const buckets = db.prepare("SELECT id FROM bucket WHERE connection=? AND agent=? AND mailbox=?")
      .all(connection, agent ?? "", mailbox ?? "") as { id: number }[];
    for (const { id } of buckets) {
      const { changes } = db.prepare("DELETE FROM receipt WHERE bucket=?").run(id);
      addTotal(db, connection, agent ?? "", -Number(changes));
      db.prepare("DELETE FROM bucket WHERE id=?").run(id);
    }
  });
}

export function clearIndexConnection(dir: string, connection: string): void {
  if (!existsSync(filename(dir))) return;
  write(dir, (db) => {
    db.prepare("DELETE FROM bucket WHERE connection=?").run(connection);
    db.prepare("DELETE FROM total WHERE connection=?").run(connection);
    db.prepare("DELETE FROM bell_ingest WHERE connection=?").run(connection);
  });
}

export function migrateInboxIndex(
  dir: string, unread: Record<string, InboxRow[]>, acknowledged: Record<string, string>,
): void {
  write(dir, (db) => {
    for (const [key, value] of Object.entries(acknowledged)) {
      const [mailboxKey, lane] = JSON.parse(key);
      const [connection, agent, mailbox] = JSON.parse(mailboxKey);
      acknowledge(db, connection, agent, mailbox, lane ?? "", value);
    }
    for (const [key, rows] of Object.entries(unread)) {
      const [connection, agent, mailbox] = JSON.parse(key);
      append(db, connection, agent, mailbox, rows);
    }
  });
}

/** Maintain a read-only connection so SQLite can report commits by any writer. */
export class InboxProjection {
  private db?: DatabaseSync;
  private cached?: { revision: number; connection: string; agent: string; snapshot: InboxSnapshot };

  constructor(private readonly dir: string) {}

  read(connection: string, agent = ""): InboxSnapshot {
    if (!this.db) {
      const path = filename(this.dir);
      if (!existsSync(path)) return empty;
      const db = new DatabaseSync(path, { readOnly: true });
      db.exec("PRAGMA busy_timeout=2000");
      this.db = db;
    }
    const db = this.db;
    const revision = Number(db.prepare("PRAGMA data_version").get()?.data_version);
    const cached = this.cached;
    if (cached?.revision === revision && cached.connection === connection && cached.agent === agent) return cached.snapshot;
    db.exec("BEGIN");
    try {
      const unread = Number(db.prepare("SELECT unread FROM total WHERE connection=? AND agent=?").get(connection, agent)?.unread ?? 0);
      const rows = db.prepare(`
        SELECT metadata FROM display WHERE connection=? AND agent=? ORDER BY time DESC, pos DESC, bucket DESC LIMIT ?
      `).all(connection, agent, DISPLAY_LIMIT).map(({ metadata }) => JSON.parse(String(metadata)) as DisplayRow);
      db.exec("COMMIT");
      const snapshot = { unread, rows };
      this.cached = { revision, connection, agent, snapshot };
      return snapshot;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  close(): void {
    this.db?.close();
    this.db = undefined;
    this.cached = undefined;
  }
}
