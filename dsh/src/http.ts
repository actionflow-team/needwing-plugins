import { createRequire } from "node:module";
import { proxyRouteFor } from "@deepseek-ai/dsh-http-proxy";
import { NeedwingError } from "./copy.js";

const require = createRequire(import.meta.url);
export const pluginVersion: string = require("../package.json").version;
// Host DSH packages in one release share the runtime version.
const dshVersion: string = require("@deepseek-ai/dsh-llm/package.json").version;
export const userAgent = `needwing-dsh/${pluginVersion} (dsh/${dshVersion})`;

export interface ProxyDecision {
  readonly proxied: boolean;
  readonly host: string;
}

/**
 * Outbound fetch for this plugin.
 *
 * `dsh-http-proxy` installs one process dispatcher before plugins load, and
 * Node's global `fetch` uses it. `proxyRouteFor` is the same decision that
 * dispatcher makes: a proxied URL keeps using that dispatcher, and a bypass
 * (loopback, or no proxy) stays direct. This function does not construct its
 * own undici Agent, which would skip the policy.
 */
export function decideRoute(url: URL, routeFor: (url: URL) => { proxied: boolean }): ProxyDecision {
  return { proxied: routeFor(url).proxied, host: url.host };
}

export function proxiedFetch(input: string | URL, init?: RequestInit): Promise<Response> {
  const url = typeof input === "string" ? new URL(input) : input;
  proxyRouteFor(url);
  const headers = new Headers(init?.headers);
  headers.set("user-agent", userAgent);
  return fetch(url, { ...init, headers, redirect: "error" });
}

export function linkedUrl(value: unknown, origin: string): string | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const url = new URL(value, origin);
    return url.origin === origin && !url.username && !url.password ? url.href : undefined;
  } catch {
    return undefined;
  }
}

export function boundedSignal(signal?: AbortSignal, timeout = 10_000): AbortSignal {
  const deadline = AbortSignal.timeout(timeout);
  return signal ? AbortSignal.any([signal, deadline]) : deadline;
}

export async function serviceSupported(origin: string, signal: AbortSignal): Promise<boolean> {
  const response = await proxiedFetch(`${origin}/v4/connect/version`, { signal: boundedSignal(signal) });
  if (!response.ok) throw new NeedwingError("unavailable");
  const result = await response.json() as { service?: unknown };
  if (typeof result?.service !== "string" || !/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?$/.test(result.service)) {
    throw new NeedwingError("unavailable");
  }
  // The 5.x service carries the Needwing 4.0.0 client surface (the tools and routes this plugin was written against).
  return result.service.startsWith("5.");
}
