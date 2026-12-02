import { createHash } from "node:crypto";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import type { Context } from "@deepseek-ai/cordis";
import type { UserMessage } from "@deepseek-ai/dsh-llm";
import { enqueueFollowup } from "./bell.js";
import { NeedwingError } from "./copy.js";
import { readJson, writeJson } from "./state.js";

interface ReadReceipt {
  session: string;
  messageId: UserMessage["id"];
  state: "reserved" | "accepted" | "saved";
}

function receiptDirectory(dir: string, connection: string): string {
  return join(dir, "read-requests", createHash("sha256").update(connection).digest("hex"));
}

export function clearReadRequests(dir: string, connection: string): Promise<void> {
  return rm(receiptDirectory(dir, connection), { force: true, recursive: true });
}

/** The caller holds the connection's grant lock throughout admission and save. */
export async function saveGuiRead(
  ctx: Context, dir: string, connection: string, session: string, requestId: string,
  agent: Parameters<typeof enqueueFollowup>[1], notice: { text: string; summary: string },
): Promise<"readQueued" | "readSaving"> {
  const path = join(receiptDirectory(dir, connection), requestId + ".json");
  let receipt = await readJson<ReadReceipt>(path);
  if (receipt && receipt.session !== session) throw new NeedwingError("sessionMissing");
  if (receipt?.state === "saved") return "readQueued";
  let accepted = receipt?.state === "accepted";
  const save = async (messageId: UserMessage["id"], state: ReadReceipt["state"]) => {
    receipt = { session, messageId, state };
    await writeJson(path, receipt, true);
  };
  try {
    const flushed = accepted
      ? await ctx.sessions.flush(agent.session)
      : await enqueueFollowup(ctx, agent, notice, receipt?.messageId, async (id) => {
        await save(id, "reserved");
        return true;
      }, async (id) => {
        accepted = true;
        await save(id, "accepted");
      });
    if (!accepted) throw new NeedwingError("busy");
    if (!flushed) return "readSaving";
    await save(receipt!.messageId, "saved");
    return "readQueued";
  } catch (error) {
    if (!accepted) throw error;
    return "readSaving";
  }
}
