import { createHash } from "node:crypto";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import type { Context } from "@deepseek-ai/cordis";
import type { UserMessage } from "@deepseek-ai/dsh-llm";
import { enqueueFollowup, hasFollowup } from "./bell.js";
import { NeedwingError } from "./copy.js";
import { readJson, writeJson } from "./state.js";

interface ReadReceipt {
  session: string;
  messageId: UserMessage["id"];
  state: "reserved" | "accepted" | "saved";
  recovered?: true;
}

function receiptDirectory(dir: string, connection: string): string {
  return join(dir, "read-requests", createHash("sha256").update(connection).digest("hex"));
}

export function clearReadRequests(dir: string, connection: string): Promise<void> {
  return rm(receiptDirectory(dir, connection), { force: true, recursive: true });
}

export type GuiReadResult = "readQueued" | "readSaving" | "readUncertain";

/** The caller holds the connection's grant lock throughout admission and save. */
export async function saveGuiRead(
  ctx: Context, dir: string, connection: string, session: string, requestId: string,
  agent: Parameters<typeof enqueueFollowup>[1], notice: { text: string; summary: string },
): Promise<GuiReadResult> {
  const path = join(receiptDirectory(dir, connection), requestId + ".json");
  let receipt = await readJson<ReadReceipt>(path);
  if (receipt && receipt.session !== session) throw new NeedwingError("sessionMissing");
  let found = false;
  if (receipt) {
    try { found = hasFollowup(agent, receipt.messageId); }
    catch { return "readUncertain"; }
    if (receipt.state === "saved") return found ? "readQueued" : "readUncertain";
    // A reservation without an event could have crossed the admission
    // boundary before the host stopped. A second recovery is ambiguous too.
    if (!found && (receipt.state === "reserved" || receipt.recovered)) return "readUncertain";
  }
  let accepted = found;
  const recovering = !!receipt && !found;
  const save = async (messageId: UserMessage["id"], state: ReadReceipt["state"], recovered = receipt?.recovered) => {
    receipt = { session, messageId, state, ...(recovered ? { recovered } : {}) };
    await writeJson(path, receipt, true);
  };
  try {
    const flushed = await enqueueFollowup(ctx, agent, notice, receipt?.messageId, async (id) => {
      await save(id, "reserved", recovering ? true : undefined);
      return true;
    }, async (id) => {
      accepted = true;
      await save(id, "accepted");
    });
    if (!accepted) throw new NeedwingError("busy");
    if (!flushed) return "readSaving";
    if (!hasFollowup(agent, receipt!.messageId)) return "readUncertain";
    await save(receipt!.messageId, "saved");
    return "readQueued";
  } catch (error) {
    if (!accepted) throw error;
    return "readSaving";
  }
}
