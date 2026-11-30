/** What one device-token response means. No codes or tokens are copied into the message. */
export type DevicePoll =
  | { kind: "pending"; intervalSeconds: number }
  | { kind: "slow-down"; intervalSeconds: number }
  | { kind: "denied" }
  | { kind: "expired" }
  | { kind: "tokens" }
  | { kind: "failed" };

export function interpretDevicePoll(status: number, body: unknown, fallbackInterval: number): DevicePoll {
  if (status === 200) return { kind: "tokens" };
  const error = body !== null && typeof body === "object" ? (body as { error?: unknown; interval?: unknown }).error : undefined;
  const code = typeof error === "string" ? error : "";
  if (code === "authorization_pending") return { kind: "pending", intervalSeconds: fallbackInterval };
  if (code === "slow_down") {
    const interval = (body as { interval?: unknown }).interval;
    const seconds = typeof interval === "number" && Number.isSafeInteger(interval) && interval > fallbackInterval
      ? interval : fallbackInterval + 5;
    return { kind: "slow-down", intervalSeconds: seconds };
  }
  if (code === "access_denied") return { kind: "denied" };
  if (code === "expired_token") return { kind: "expired" };
  return { kind: "failed" };
}
