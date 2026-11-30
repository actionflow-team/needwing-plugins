import { randomUUID } from "node:crypto";
import { chmod, mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export function pluginStateDir(): string {
  const override = testMode() ? process.env.NEEDWING_STATE_DIR : undefined;
  if (override !== undefined && override.length > 0) return override;
  const home = process.env.DSH_HOME || join(homedir(), ".dsh");
  return join(home, "needwing");
}

export async function readJson<T>(path: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export function testMode(): boolean {
  return process.env.NODE_ENV === "test" && process.env.NEEDWING_TEST_MODE === "1";
}

export function testNumber(name: string, fallback: number, minimum = 0): number {
  const raw = testMode() ? process.env[name] : undefined;
  const value = raw ? Number(raw) : NaN;
  return Number.isSafeInteger(value) && value >= minimum ? value : fallback;
}

export async function privateDirectory(path: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o700 });
  await chmod(path, 0o700);
}

export async function writeJson(path: string, value: unknown, durable = false): Promise<void> {
  const parent = dirname(path);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    const file = await open(temporary, "wx", 0o600);
    try {
      await file.writeFile(`${JSON.stringify(value, null, 2)}\n`);
      if (durable) await file.sync();
    } finally {
      await file.close();
    }
    await rename(temporary, path);
    if (durable) {
      const folder = await open(parent, "r");
      try {
        await folder.sync();
      } finally {
        await folder.close();
      }
    }
  } finally {
    await rm(temporary, { force: true });
  }
}
