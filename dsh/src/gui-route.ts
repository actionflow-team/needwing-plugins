import type {} from "@deepseek-ai/dsh-client-connection";
import type { Context } from "@deepseek-ai/cordis";
import { NeedwingError } from "./copy.js";
import { guiAction } from "./gui-state.js";
import type { NeedwingRuntime } from "./runtime.js";

const PATH = "/api/needwing/gui";
const MAX_REQUEST = 2048;
const HEADERS = { "cache-control": "no-store", "x-content-type-options": "nosniff" };

export function registerGui(ctx: Context, runtime: NeedwingRuntime): void {
  let warned = false;
  const warn = () => {
    if (warned) return;
    warned = true;
    ctx.logger.warn("Needwing browser UI is unavailable on this DSH host. Chat commands and tools are available.");
  };
  try {
    if (typeof ctx.inject !== "function") {
      warn();
      return;
    }
    let injected = false;
    ctx.inject(["connection"], (web) => {
      injected = true;
      try {
        const fetch = web.connection?.fetch;
        if (typeof fetch?.register !== "function") {
          warn();
          return;
        }
        const disposeActions = fetch.register({
          path: PATH,
          methods: ["POST"],
          requestBody: "streaming",
          fetch: (request) => handleGui(request, runtime),
        });
        try {
          fetch.register({
            path: PATH + "/events",
            methods: ["GET"],
            requestBody: "buffered",
            fetch: (request) => handleGui(request, runtime),
          });
        } catch {
          void disposeActions().catch(() => undefined);
          warn();
        }
      } catch {
        warn();
      }
    });
    // A missing service leaves the injected callback waiting. Check once at
    // launcher readiness, after services have had a chance to start.
    const check = () => {
      if (!injected && !ctx.get?.("connection")) warn();
    };
    const ready = ctx.get?.("appReady");
    if (typeof ready?.onReady === "function") ctx.effect(() => ready.onReady(check));
    else check();
  } catch {
    warn();
  }
}

export async function handleGui(request: Request, runtime: Pick<NeedwingRuntime, "subscribeGui" | "guiAction">): Promise<Response> {
  if (request.method === "GET") return eventStream(request, runtime);
  const json = (value: unknown, status = 200) => Response.json(value, { status, headers: HEADERS });
  // The Host admits only authenticated owner Peers here. Require a JSON
  // request so a cross-origin form cannot invoke account mutations.
  if (request.headers.get("content-type")?.split(";")[0] !== "application/json" || !request.body) {
    return json({ error: "invalid" }, 415);
  }
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_REQUEST) {
        void reader.cancel().catch(() => undefined);
        return json({ error: "invalid" }, 413);
      }
      chunks.push(value);
    }
    const input = guiAction(JSON.parse(Buffer.concat(chunks).toString("utf8")));
    if (!input) return json({ error: "invalid" }, 400);
    const result = await runtime.guiAction(input, request.signal);
    return json({ result });
  } catch (error) {
    if (error instanceof SyntaxError) return json({ error: "invalid" }, 400);
    return json({ error: error instanceof NeedwingError ? error.copyKey : "unavailable" }, 409);
  }
}

function eventStream(
  request: Request, runtime: Pick<NeedwingRuntime, "subscribeGui">,
): Response {
  const encoder = new TextEncoder();
  let close = () => {};
  let flush = () => {};
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let latest: string | undefined;
      const send = (frame: string) => {
        // Keep one pending snapshot for a backpressured client.
        latest = frame;
        if ((controller.desiredSize ?? 0) > 0) {
          controller.enqueue(encoder.encode(latest));
          latest = undefined;
        }
      };
      flush = () => { if (latest) send(latest); };
      const unsubscribe = runtime.subscribeGui((snapshot) => {
        if (snapshot === undefined) close();
        else send(`data: ${snapshot}\n\n`);
      });
      const heartbeat = setInterval(() => {
        if (!latest && (controller.desiredSize ?? 0) > 0) controller.enqueue(encoder.encode(": keep-alive\n\n"));
      }, 15_000);
      heartbeat.unref();
      close = () => {
        unsubscribe();
        clearInterval(heartbeat);
        request.signal.removeEventListener("abort", close);
        try { controller.close(); } catch { /* already cancelled */ }
      };
      request.signal.addEventListener("abort", close, { once: true });
      if (request.signal.aborted) close();
    },
    pull() { flush(); },
    cancel() { close(); },
  });
  return new Response(stream, { headers: { ...HEADERS, "content-type": "text/event-stream" } });
}
