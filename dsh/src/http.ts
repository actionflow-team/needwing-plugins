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
  headers.set("Needwing-Client", `dsh/${pluginVersion}; skill=${CLIENT_CONTRACT}`);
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

const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
/** The oldest service contract this plugin works with. */
const OLDEST_SERVICE_CONTRACT = [7, 0, 0, undefined] as const;
/**
 * The newest client contract this plugin speaks: the version of the bundled `skill/client.py` (a test keeps them equal). A service whose
 * minimum is above it needs a newer plugin. Raise it with each Skill sync, and publish at least a day before the service raises its minimum.
 */
export const CLIENT_CONTRACT = "7.0.0";

function parseSemver(value: unknown): readonly [number, number, number, string | undefined] | undefined {
  if (typeof value !== "string") return undefined;
  const match = SEMVER.exec(value);
  if (!match) return undefined;
  return [Number(match[1]), Number(match[2]), Number(match[3]), match[4]];
}

function compareSemver(
  a: readonly [number, number, number, string | undefined],
  b: readonly [number, number, number, string | undefined],
): number {
  for (const i of [0, 1, 2] as const) {
    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  }
  if (a[3] === b[3]) return 0;
  if (a[3] === undefined) return 1;
  if (b[3] === undefined) return -1;
  return a[3] < b[3] ? -1 : 1;
}

export type ServiceVersionStatus = "ok" | "service_old" | "plugin_old";

export async function checkServiceVersion(origin: string, signal: AbortSignal): Promise<ServiceVersionStatus> {
  const response = await proxiedFetch(`${origin}/v4/connect/version`, { signal: boundedSignal(signal) });
  if (!response.ok) throw new NeedwingError("unavailable");
  const result = await response.json() as {
    service?: unknown;
    client?: { current?: unknown; minimum?: unknown };
  };
  const service = parseSemver(result?.service);
  if (!service) throw new NeedwingError("unavailable");
  if (service[0] < OLDEST_SERVICE_CONTRACT[0]) return "service_old";
  if (service[0] > OLDEST_SERVICE_CONTRACT[0]) return "plugin_old";
  const current = parseSemver(result.client?.current);
  if (!current || compareSemver(current, OLDEST_SERVICE_CONTRACT) < 0) return "service_old";
  if (result.client?.minimum !== undefined) {
    const minimum = parseSemver(result.client.minimum);
    if (!minimum) return "service_old";
    if (compareSemver(minimum, parseSemver(CLIENT_CONTRACT)!) > 0) return "plugin_old";
  }
  return "ok";
}

export async function serviceSupported(origin: string, signal: AbortSignal): Promise<boolean> {
  return await checkServiceVersion(origin, signal) === "ok";
}
